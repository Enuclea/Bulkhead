// The MCP endpoint an agent sees on its own machine. It is there whether or not anything is
// lent: the conversation with the agent is the helper's own, so it outlasts every connection
// to Bulkhead, and the tools are listed from the same definitions Bulkhead uses.
//
// A tool call is carried to Bulkhead while something is lent, in a conversation the helper
// opens there for it. While nothing is lent there is no Bulkhead to ask, and the helper says
// so itself: no tabs, and nothing to act on.
//
// Node only: no Electron.

import { randomBytes } from 'node:crypto';
import { MCP_MAX_BATCH, MCP_SERVER, MCP_TOOLS, mcpInstructions, mcpVersion } from '../core/mcp-tools.ts';
import type { Link, McpAnswer } from './link.ts';

const IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 16;

type Session = { id: string; at: number; version: string; upstream: string | null; epoch: number; opening: Promise<string | null> | null };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const rpcResult = (id: unknown, result: unknown): unknown => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string): unknown => ({ jsonrpc: '2.0', id, error: { code, message } });
const text = (t: string, isError = false): unknown => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

export const NO_TABS = 'You have no tabs. Nothing is lent to you right now.';
export const NOTHING_LENT = 'Nothing is lent to you right now, so there is nothing to act on and Bulkhead can\'t be reached. The user lends you a tab from Bulkhead ("Warp to…"); list_tabs shows it once they have.';

export class HelperMcp {
  private readonly link: Link;
  private readonly agent: () => string;
  private readonly version: string;
  private readonly now: () => number;
  private readonly sessions = new Map<string, Session>();

  constructor(deps: { link: Link; agent: () => string; version: string; now?: () => number }) {
    this.link = deps.link;
    this.agent = deps.agent;
    this.version = deps.version;
    this.now = deps.now ?? Date.now;
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  private open(): Session {
    // The oldest gives way: a client that keeps starting over doesn't pile them up.
    const all = [...this.sessions.values()].sort((a, b) => a.at - b.at);
    while (all.length >= MAX_SESSIONS) this.end(all.shift()!.id);
    const session: Session = { id: randomBytes(18).toString('base64url'), at: this.now(), version: mcpVersion(undefined), upstream: null, epoch: 0, opening: null };
    this.sessions.set(session.id, session);
    return session;
  }

  end(id: unknown): boolean {
    const s = typeof id === 'string' ? this.sessions.get(id) : undefined;
    if (!s) return false;
    this.sessions.delete(s.id);
    if (s.upstream && s.epoch === this.link.epoch && this.link.up) this.link.mcpEnd(s.upstream);
    return true;
  }

  tick(): void {
    const now = this.now();
    for (const s of [...this.sessions.values()]) if (now - s.at >= IDLE_MS) this.end(s.id);
  }

  // One request body from a program on this machine. Answers as HTTP would.
  async handle(sessionId: unknown, body: unknown): Promise<McpAnswer> {
    const batch = Array.isArray(body);
    const messages: unknown[] = batch ? (body as unknown[]) : [body];
    if (!messages.length || messages.length > MCP_MAX_BATCH) return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
    let session: Session;
    let opened = false;
    if (messages.some((m) => isObject(m) && m.method === 'initialize')) {
      session = this.open();
      opened = true;
    } else {
      if (typeof sessionId !== 'string' || !sessionId) return { status: 400, body: rpcError(null, -32600, 'Mcp-Session-Id is missing; send initialize first.') };
      const found = this.sessions.get(sessionId);
      if (!found) return { status: 404, body: rpcError(null, -32600, 'No such session; send initialize again.') };
      session = found;
      session.at = this.now();
    }
    const replies: unknown[] = [];
    for (const m of messages) {
      const reply = await this.one(session, m);
      if (reply) replies.push(reply);
    }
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
      case 'initialize':
        session.version = mcpVersion(params.protocolVersion);
        return rpcResult(id, {
          protocolVersion: session.version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...MCP_SERVER, version: this.version },
          instructions: mcpInstructions(this.agent() || 'an agent'),
        });
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: MCP_TOOLS });
      case 'tools/call':
        return this.call(session, id, params);
      default:
        return rpcError(id, -32601, 'Method not found');
    }
  }

  // The conversation in Bulkhead that stands behind this one, opened when it is first needed
  // and again after every reconnection. Null when Bulkhead can't be asked.
  private upstream(session: Session): Promise<string | null> {
    if (!this.link.up) return Promise.resolve(null);
    if (session.upstream && session.epoch === this.link.epoch) return Promise.resolve(session.upstream);
    if (session.opening) return session.opening;
    const epoch = this.link.epoch;
    session.upstream = null;
    session.opening = this.link
      .mcp(undefined, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: session.version, capabilities: {}, clientInfo: { name: 'bulkhead-connect', version: this.version } } })
      .then((answer) => {
        session.opening = null;
        if (!answer || answer.status !== 200 || !answer.session || epoch !== this.link.epoch) return null;
        session.upstream = answer.session;
        session.epoch = epoch;
        return answer.session;
      });
    return session.opening;
  }

  private async call(session: Session, id: unknown, params: Record<string, unknown>): Promise<unknown> {
    const name = params.name;
    if (typeof name !== 'string' || !MCP_TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, 'Unknown tool');
    for (let attempt = 0; attempt < 2; attempt++) {
      const up = await this.upstream(session);
      if (!up) break;
      const answer = await this.link.mcp(up, { jsonrpc: '2.0', id, method: 'tools/call', params });
      if (!answer) {
        if (this.link.up) return rpcError(id, -32000, 'Bulkhead took too long to answer.');
        break;
      }
      // Bulkhead no longer knows the conversation (it ends them when a connection drops, and
      // after a long silence): start another and ask once more.
      if (answer.status === 404) {
        session.upstream = null;
        continue;
      }
      if (answer.status === 200 && isObject(answer.body)) return answer.body;
      return rpcError(id, -32000, answer.status === 429 ? 'Too many requests at once; try again.' : `Bulkhead couldn't answer (${answer.status}).`);
    }
    if (this.link.up) return rpcError(id, -32000, "Bulkhead didn't take the request; try again.");
    return rpcResult(id, name === 'list_tabs' ? text(NO_TABS) : text(NOTHING_LENT, true));
  }
}
