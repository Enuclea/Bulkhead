// The MCP server: the same pages an agent reaches over CDP, as a handful of task-level tools.
//
// Written by hand against the protocol (JSON-RPC 2.0, the Streamable HTTP shape), so that the
// app takes on no dependency for it. Every tool that touches a page sends ordinary debugging
// commands through the bridge, one at a time, so a tool can do exactly what its agent could do
// by hand and nothing more: the lending's mode, who is driving, and the allowed sites are all
// checked there, not here.
//
// The agent a call is for comes from the transport. A session id only says which conversation
// it is; one made for one agent is nothing to another.
//
// No Electron.

import { randomBytes } from 'node:crypto';
import { redactText } from '../core/agent-policy.ts';
import { MCP_MAX_BATCH as MAX_BATCH, MCP_SERVER, MCP_TOOLS as TOOLS, mcpInstructions, mcpVersion } from '../core/mcp-tools.ts';
import { blockedStatusMessage, formatBlockedSites } from '../browser/agents.ts';
import { AgentBridge, Refused } from './bridge.ts';
import type { BridgeHost } from './host.ts';
import { renderSnapshot, type AxNode } from './snapshot.ts';

// A conversation nobody has used for this long is over.
export const MCP_IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 16;
const MAX_TYPED = 10_000;

type Session = { id: string; agent: string; how: string; remote: boolean; at: number; tag: unknown };
type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type ToolResult = { content: Content[]; isError?: boolean };
type Args = Record<string, unknown>;

// A tool could not do what was asked, and says why to the agent.
class ToolError extends Error {}

// A tool stopped where it was, because its conversation ended while it was at work.
class Ended extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const KEYS = new Map<string, { key: string; code: string; vk: number; text?: string }>([
  ['Enter', { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }],
  ['Tab', { key: 'Tab', code: 'Tab', vk: 9 }],
  ['Escape', { key: 'Escape', code: 'Escape', vk: 27 }],
  ['Backspace', { key: 'Backspace', code: 'Backspace', vk: 8 }],
  ['Delete', { key: 'Delete', code: 'Delete', vk: 46 }],
  ['Space', { key: ' ', code: 'Space', vk: 32, text: ' ' }],
  ['ArrowUp', { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }],
  ['ArrowDown', { key: 'ArrowDown', code: 'ArrowDown', vk: 40 }],
  ['ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }],
  ['ArrowRight', { key: 'ArrowRight', code: 'ArrowRight', vk: 39 }],
  ['Home', { key: 'Home', code: 'Home', vk: 36 }],
  ['End', { key: 'End', code: 'End', vk: 35 }],
  ['PageUp', { key: 'PageUp', code: 'PageUp', vk: 33 }],
  ['PageDown', { key: 'PageDown', code: 'PageDown', vk: 34 }],
]);

export type McpReply = { status: number; body?: unknown; session?: string };

// A conversation that isn't there: never begun, ended, or another agent's. The client starts over.
const GONE: McpReply = { status: 404, body: rpcError(null, -32600, 'No such session; send initialize again.') };

export class McpServer {
  private readonly bridge: AgentBridge;
  private readonly host: BridgeHost;
  private readonly version: string;
  private readonly log: (source: string, message: string) => void;
  private readonly now: () => number;
  private readonly sessions = new Map<string, Session>();

  constructor(deps: { bridge: AgentBridge; host: BridgeHost; version: string; log: (source: string, message: string) => void; now?: () => number }) {
    this.bridge = deps.bridge;
    this.host = deps.host;
    this.version = deps.version;
    this.log = deps.log;
    this.now = deps.now ?? Date.now;
    // The kill switch, a replaced token, an unpairing: the conversations end with the connections.
    deps.bridge.onDrop((agent) => this.endAgent(agent));
  }

  /* ---------- conversations ---------- */

  sessionCount(agent?: string): number {
    return agent ? [...this.sessions.values()].filter((s) => s.agent === agent).length : this.sessions.size;
  }

  private open(agent: string, options: { remote: boolean; how: string; tag?: unknown }): Session | null {
    const def = this.host.agentList().find((a) => a.id === agent);
    if (!def || def.remote !== options.remote || (def.remote && !def.paired)) return null;
    // With MCP off, or not listening where this agent is, nobody starts a conversation as it.
    if (this.host.agentBarred(agent)) return null;
    // The oldest gives way: a client that keeps starting over doesn't pile them up.
    const mine = [...this.sessions.values()].filter((s) => s.agent === agent).sort((a, b) => a.at - b.at);
    while (mine.length >= MAX_SESSIONS) this.end(mine.shift()!.id);
    const session: Session = { id: randomBytes(18).toString('base64url'), agent, how: options.how, remote: options.remote, at: this.now(), tag: options.tag };
    this.sessions.set(session.id, session);
    this.host.agentLinked(agent, 1, options.how);
    return session;
  }

  end(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    this.host.agentLinked(s.agent, -1, s.how);
    if (!this.sessionCount(s.agent)) this.bridge.release(s.agent);
    return true;
  }

  // Ends one conversation, for the agent it belongs to and nobody else.
  endFor(agent: string, id: unknown): boolean {
    const s = typeof id === 'string' ? this.sessions.get(id) : undefined;
    return Boolean(s && s.agent === agent && this.end(s.id));
  }

  endAgent(agent: string | null): void {
    for (const s of [...this.sessions.values()]) if (agent === null || s.agent === agent) this.end(s.id);
  }

  // Ends the conversations a transport opened (a connection from another machine that dropped).
  endTagged(tag: unknown): void {
    for (const s of [...this.sessions.values()]) if (s.tag === tag) this.end(s.id);
  }

  tick(): void {
    const now = this.now();
    for (const s of [...this.sessions.values()]) if (now - s.at >= MCP_IDLE_MS) this.end(s.id);
  }

  /* ---------- the protocol ---------- */

  // One request body from an agent the transport has identified. Answers as HTTP would.
  async handle(agent: string, sessionId: unknown, body: unknown, options: { remote: boolean; how: string; tag?: unknown }): Promise<McpReply> {
    const batch = Array.isArray(body);
    const messages: unknown[] = batch ? (body as unknown[]) : [body];
    if (!messages.length || messages.length > MAX_BATCH) return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
    let session: Session | null = null;
    let opened = false;
    if (messages.some((m) => isObject(m) && m.method === 'initialize')) {
      session = this.open(agent, options);
      if (!session) return { status: 403, body: rpcError(null, -32600, 'This agent may not connect this way.') };
      opened = true;
    } else {
      if (typeof sessionId !== 'string' || !sessionId) return { status: 400, body: rpcError(null, -32600, 'Mcp-Session-Id is missing; send initialize first.') };
      const found = this.sessions.get(sessionId);
      // Unknown, ended, or another agent's: the same answer, and the client starts over.
      if (!found || found.agent !== agent || found.remote !== options.remote) return GONE;
      session = found;
      session.at = this.now();
    }
    const replies: unknown[] = [];
    // The conversation can end while a request in it is being answered: the kill switch, MCP
    // turned off, a token replaced or taken away. From then on nothing more of the request is
    // done (a tool under way stops at the step it is on: see `live`), and nothing it had
    // found out is given back.
    const live = session;
    const ended = (): boolean => this.sessions.get(live.id) !== live;
    for (const m of messages) {
      if (ended()) return GONE;
      const reply = await this.one(session, m);
      if (reply) replies.push(reply);
    }
    if (ended()) return GONE;
    if (!replies.length) return { status: 202, ...(opened ? { session: session.id } : {}) };
    return { status: 200, body: batch ? replies : replies[0], ...(opened ? { session: session.id } : {}) };
  }

  private async one(session: Session, m: unknown): Promise<unknown | null> {
    if (!isObject(m) || m.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid Request');
    const id = m.id;
    const hasId = typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
    if (typeof m.method !== 'string') return hasId || id === undefined ? null : rpcError(null, -32600, 'Invalid Request');
    // A notification gets no answer, whatever it is.
    if (!hasId) return id === undefined ? null : rpcError(null, -32600, 'Invalid Request');
    const params = isObject(m.params) ? m.params : {};
    switch (m.method) {
      case 'initialize': {
        const name = this.host.agentList().find((a) => a.id === session.agent)?.name ?? 'an agent';
        return rpcResult(id, {
          protocolVersion: mcpVersion(params.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...MCP_SERVER, version: this.version },
          instructions: mcpInstructions(name),
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: TOOLS });
      case 'tools/call': {
        const name = params.name;
        const args = isObject(params.arguments) ? params.arguments : {};
        if (typeof name !== 'string' || !TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, 'Unknown tool');
        return rpcResult(id, await this.tool(session, name, args));
      }
      default:
        return rpcError(id, -32601, 'Method not found');
    }
  }

  /* ---------- the tools ---------- */

  // Asked before every step of a tool. A conversation that has ended does nothing more: a
  // tool that was waiting (for a page to open, or for an answer from one) when its token was
  // replaced or taken away, at the kill switch, or when MCP was turned off, stops there.
  // The agent may still hold the page, so nothing else would stop it. What the tool had
  // already done stays done.
  private live(session: Session): void {
    if (this.sessions.get(session.id) !== session) throw new Ended();
  }

  // One command to a page of the conversation's agent, while the conversation lasts.
  private call(session: Session, tab: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    this.live(session);
    return this.bridge.call(session.agent, tab, method, params);
  }

  private async tool(session: Session, name: string, args: Args): Promise<ToolResult> {
    const agent = session.agent;
    try {
      this.live(session);
      switch (name) {
        case 'list_tabs':
          return this.listTabs(agent);
        case 'snapshot':
          return await this.snapshot(session, args);
        case 'act':
          return await this.act(session, args);
        case 'navigate':
          return await this.navigate(session, args);
        case 'set_status': {
          const no = this.host.agentStatus(agent, args.status);
          if (no) throw new ToolError(no);
          return ok(`Status: ${String(args.status)}.`);
        }
        case 'notify':
        case 'request_user': {
          const out = this.host.agentPost(agent, { text: args.text, item: args.tab, needsYou: name === 'request_user' });
          if ('refused' in out) throw new ToolError(out.refused);
          if (name === 'request_user') return ok('The user has been asked. The line stays in front of them until they deal with it. If they take control of the tab, wait: your actions are refused (USER_IN_CONTROL) until they hand it back.');
          return ok(out.shown ? 'Shown on the agent line.' : 'It will be shown in a few seconds (one line at a time; a newer one replaces it).');
        }
        case 'hand_back':
          return await this.handBack(session, args);
        default:
          throw new ToolError('no such tool');
      }
    } catch (e) {
      // Nobody hears this: the request is answered as one for a conversation that isn't there.
      if (e instanceof Ended) return { content: [{ type: 'text', text: 'This conversation has ended.' }], isError: true };
      if (e instanceof ToolError || e instanceof Refused) return { content: [{ type: 'text', text: e.message }], isError: true };
      this.log('mcp', `${name} for ${agent} failed: ${(e as Error).message}`);
      return { content: [{ type: 'text', text: 'Bulkhead could not do that.' }], isError: true };
    }
  }

  private listTabs(agent: string): ToolResult {
    const tabs = this.host.agentTargets(agent).map((t) => ({
      tab: t.item,
      title: t.title || t.name,
      url: redactText(t.url),
      space: t.own ? null : t.spaceName,
      yours: t.own,
      state: t.open ? (t.loading ? 'loading' : 'open') : 'closed',
      mode: t.mode,
      driving: t.controller === 'agent' ? 'you' : 'user',
      ...(t.sites ? { sites: t.sites } : {}),
      ...(t.note ? { asked: t.note } : {}),
      ...(t.blocked?.length
        ? {
            blocked: t.blocked.map((b) => ({
              site: b.site,
              types: b.types,
              status: b.status === 'pending' ? 'permission_requested' : b.status,
              message: blockedStatusMessage(b.status),
            })),
          }
        : {}),
    }));
    if (!tabs.length) return ok('You have no tabs. Nothing is lent to you right now; with navigate and new_tab you can open one of your own, if this agent has a space of its own.');
    return ok(JSON.stringify({ tabs }, null, 1));
  }

  private tab(args: Args, key = 'tab'): string {
    const tab = args[key];
    if (typeof tab !== 'string' || !tab) throw new ToolError(`\`${key}\` is needed: a tab named by list_tabs`);
    return tab;
  }

  // The page behind a tab's name, opened first if it is an app of what's lent that isn't open.
  private async ready(session: Session, tab: string): Promise<void> {
    const agent = session.agent;
    this.live(session);
    const target = this.host.agentTargets(agent).find((t) => t.item === tab);
    if (!target) throw new ToolError('no such tab');
    if (target.open) return;
    const no = await this.host.agentOpen(agent, tab);
    if (no) throw new ToolError(no);
    for (let i = 0; i < 60 && !this.host.agentHold(agent, tab); i++) {
      await sleep(50);
      this.live(session);
    }
    this.live(session);
    if (!this.host.agentHold(agent, tab)) throw new ToolError("the tab couldn't be opened");
  }

  private async settle(agent: string, tab: string): Promise<void> {
    await sleep(60);
    for (let i = 0; i < 150 && this.host.agentHold(agent, tab)?.target.loading; i++) await sleep(100);
  }

  private describe(agent: string, tab: string): string {
    const t = this.host.agentHold(agent, tab)?.target;
    if (!t) return 'The tab is no longer yours.';
    const blocked = formatBlockedSites(t.blocked);
    return `Tab: ${tab}\nTitle: ${t.title}\nURL: ${redactText(t.url)}\nLent: ${t.own ? 'your own tab' : t.mode}${t.controller === 'user' ? '\nThe user is driving this tab (USER_IN_CONTROL): you can read it, not act on it.' : ''}${blocked ? `\n${blocked}` : ''}`;
  }

  private async snapshot(session: Session, args: Args): Promise<ToolResult> {
    const agent = session.agent;
    const tab = this.tab(args);
    await this.ready(session, tab);
    const tree = await this.call(session, tab, 'Accessibility.getFullAXTree', {});
    this.live(session);
    const nodes = isObject(tree) && Array.isArray(tree.nodes) ? (tree.nodes as AxNode[]) : [];
    const refs = this.bridge.refs(agent, tab);
    const target = this.host.agentHold(agent, tab)?.target;
    if (!refs || !target) throw new ToolError('no such tab');
    // An agent that may not run scripts doesn't get what addresses carry either.
    const snap = renderSnapshot(nodes, target.mode === 'scripted' ? undefined : redactText);
    refs.clear();
    for (const [ref, node] of snap.refs) refs.set(ref, node);
    const content: Content[] = [{ type: 'text', text: `${this.describe(agent, tab)}\n\n${snap.text || '(the page shows nothing yet)'}` }];
    if (args.screenshot === true) {
      const shot = await this.call(session, tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 60 });
      if (isObject(shot) && typeof shot.data === 'string') content.push({ type: 'image', data: shot.data, mimeType: 'image/jpeg' });
    }
    return { content };
  }

  private async act(session: Session, args: Args): Promise<ToolResult> {
    const agent = session.agent;
    const tab = this.tab(args);
    await this.ready(session, tab);
    const call = (method: string, params: Record<string, unknown>): Promise<unknown> => this.call(session, tab, method, params);
    const node = (): number => {
      const ref = args.ref;
      const id = typeof ref === 'string' ? this.bridge.refs(agent, tab)?.get(ref) : undefined;
      if (id === undefined) throw new ToolError('no such ref on this tab; take a new snapshot and use a ref from it');
      return id;
    };
    const point = async (): Promise<{ x: number; y: number }> => {
      const backendNodeId = node();
      await call('DOM.scrollIntoViewIfNeeded', { backendNodeId });
      const got = await call('DOM.getContentQuads', { backendNodeId });
      const quad = isObject(got) && Array.isArray(got.quads) ? got.quads[0] : null;
      if (!Array.isArray(quad) || quad.length < 8 || quad.some((n) => typeof n !== 'number')) throw new ToolError("that isn't visible on the page");
      const q = quad as number[];
      return { x: Math.round((q[0]! + q[2]! + q[4]! + q[6]!) / 4), y: Math.round((q[1]! + q[3]! + q[5]! + q[7]!) / 4) };
    };
    const press = async (name: string): Promise<void> => {
      const key = KEYS.get(name);
      if (!key) throw new ToolError(`\`key\` is one of ${[...KEYS.keys()].join(', ')}; for letters and words use type`);
      const base = { key: key.key, code: key.code, windowsVirtualKeyCode: key.vk, nativeVirtualKeyCode: key.vk };
      await call('Input.dispatchKeyEvent', { type: key.text ? 'keyDown' : 'rawKeyDown', ...base, ...(key.text ? { text: key.text } : {}) });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };
    const click = async (count: number): Promise<void> => {
      const at = await point();
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
      for (let n = 1; n <= count; n++) {
        await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: n });
        await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: n });
      }
    };
    switch (args.action) {
      case 'click':
        await click(1);
        break;
      case 'double_click':
        await click(2);
        break;
      case 'hover':
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...(await point()) });
        break;
      case 'type': {
        const text = args.text;
        if (typeof text !== 'string' || text.length > MAX_TYPED) throw new ToolError(`\`text\` is needed, at most ${MAX_TYPED} characters`);
        if (args.ref !== undefined) await call('DOM.focus', { backendNodeId: node() });
        if (text) await call('Input.insertText', { text });
        if (args.submit === true) await press('Enter');
        break;
      }
      case 'press':
        await press(typeof args.key === 'string' ? args.key : '');
        break;
      case 'scroll': {
        let at: { x: number; y: number };
        if (args.ref !== undefined) at = await point();
        else {
          const m = await call('Page.getLayoutMetrics', {});
          const v = isObject(m) && isObject(m.cssVisualViewport) ? m.cssVisualViewport : {};
          const w = typeof v.clientWidth === 'number' ? v.clientWidth : 1280;
          const h = typeof v.clientHeight === 'number' ? v.clientHeight : 800;
          at = { x: Math.round(w / 2), y: Math.round(h / 2) };
        }
        const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-20000, Math.min(20000, v)) : d);
        await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: num(args.dx, 0), deltaY: num(args.dy, 600) });
        break;
      }
      default:
        throw new ToolError('`action` is one of click, double_click, hover, type, press, scroll');
    }
    await this.settle(agent, tab);
    return ok(`Done.\n${this.describe(agent, tab)}\nTake a snapshot to see what changed.`);
  }

  private async navigate(session: Session, args: Args): Promise<ToolResult> {
    const agent = session.agent;
    if (args.new_tab === true) {
      const made = this.host.agentNewTab(agent, args.url, args.beside);
      if ('refused' in made) throw new ToolError(made.refused);
      for (let i = 0; i < 60 && !this.host.agentHold(agent, made.item); i++) await sleep(50);
      await this.settle(agent, made.item);
      return ok(`Opened.\n${this.describe(agent, made.item)}`);
    }
    const tab = this.tab(args);
    await this.ready(session, tab);
    const action = args.action === undefined ? (args.url === undefined ? 'open' : 'goto') : args.action;
    if (action === 'goto') {
      if (typeof args.url !== 'string' || !args.url) throw new ToolError('`url` is needed');
      const out = await this.call(session, tab, 'Page.navigate', { url: args.url });
      if (isObject(out) && typeof out.errorText === 'string' && out.errorText) throw new ToolError(`the page didn't load: ${out.errorText}`);
    } else if (action === 'reload') await this.call(session, tab, 'Page.reload', {});
    else if (action === 'back' || action === 'forward') {
      const h = await this.call(session, tab, 'Page.getNavigationHistory', {});
      const entries = isObject(h) && Array.isArray(h.entries) ? h.entries : [];
      const at = isObject(h) && typeof h.currentIndex === 'number' ? h.currentIndex : -1;
      const entry = entries[at + (action === 'back' ? -1 : 1)];
      if (!isObject(entry) || typeof entry.id !== 'number') throw new ToolError(`there is nothing to go ${action} to`);
      await this.call(session, tab, 'Page.navigateToHistoryEntry', { entryId: entry.id });
    } else if (action !== 'open') throw new ToolError('`action` is one of goto, back, forward, reload');
    await this.settle(agent, tab);
    return ok(this.describe(agent, tab));
  }

  private async handBack(session: Session, args: Args): Promise<ToolResult> {
    const agent = session.agent;
    if (args.tab === undefined || args.tab === null) {
      const n = this.host.agentHandBack(agent);
      if (typeof n !== 'number') throw new ToolError(n.refused);
      return ok(n ? 'Everything you were lent has gone back to the user.' : 'You had nothing on loan.');
    }
    const tab = this.tab(args);
    const target = this.host.agentTargets(agent).find((t) => t.item === tab);
    if (!target) throw new ToolError('no such tab');
    if (target.own) {
      const no = await this.host.agentClose(agent, tab);
      if (no) throw new ToolError(no);
      return ok('Closed.');
    }
    const n = this.host.agentHandBack(agent, tab);
    if (typeof n !== 'number') throw new ToolError(n.refused);
    return ok('It has gone back to the user.');
  }
}

function rpcResult(id: unknown, result: unknown): unknown {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: unknown, code: number, message: string): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
