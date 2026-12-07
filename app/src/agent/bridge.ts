// The agent bridge: what stands between an agent and the pages it has been lent.
//
// An agent speaks the browser debugging protocol (CDP) to what looks like a browser. The only
// pages that exist in that browser are the ones in the agent's own hands at that moment: its own
// tabs and what it is lent. Nothing else is filtered out, because nothing else is ever there:
// the bridge never talks to the browser's own debugging endpoint, only to the debugging channel
// of each page the product logic says the agent holds.
//
// The rules kept here:
// - Who the agent is comes from the connection (a token on this Mac, a pinned key from another
//   machine), never from a message.
// - The bridge keeps no list of what an agent may reach. Every command, every event and every
//   answer asks the host again, so a page that has gone back is gone for whatever is still on
//   its way: the command is refused, the answer is dropped.
// - Every command goes through core/agent-policy.ts (check, then prepare), whatever sent it:
//   the CDP endpoint and the MCP tools share one path to the page.
// - One client session on a page is one debugging channel. A new session starts on a new
//   channel, and a session that ends closes its channel, so what it switched on (overrides,
//   scripts for new documents) ends with it.
// - A page's own frames and workers can be reached; a frame an extension puts in the page, a
//   service worker, and the scripts an extension runs in the page cannot, by name or by guess.
//
// No Electron. Sockets are the callers' (local.ts, remote.ts): this file sees only pipes.

import { randomBytes } from 'node:crypto';
import { USER_IN_CONTROL, USER_IN_CONTROL_MESSAGE, answeredHere, changesPage, check, childTargetAllowed, eventAllowed, maskHistory, prepare, redactEvent, redactResult, redactText, redactUrlSecrets, type PolicyContext, type Refusal } from '../core/agent-policy.ts';
import { mayVisit, navigationRefusal } from '../core/sites.ts';
import type { AgentEvent, AgentTarget } from '../browser/agents.ts';
import type { DebugChannel, EngineView } from '../engine/engine.ts';
import type { BridgeEngine, BridgeHost, BrowserVersion, Pipe } from './host.ts';

// The longest message an agent may send, in characters. A script for every new document is the
// largest thing a client sends.
export const MAX_MESSAGE = 32 * 1024 * 1024;
// How many connections one agent may have open at once.
export const MAX_LINKS = 8;
// How many frames and workers under one page an agent may be attached to.
export const MAX_CHILDREN = 64;
// How many worlds of its own an agent may name on one page.
export const MAX_WORLDS = 16;
// How many bindings of its own an agent may add to one session.
export const MAX_BINDINGS = 32;

const REFUSED = -32000;
const NO_SESSION: Refusal = { code: -32001, message: 'Session with given id not found.' };
const NO_TARGET: Refusal = { code: -32602, message: 'No target with given id found' };
const TAKEN_BACK: Refusal = { code: REFUSED, message: 'Bulkhead: this tab is no longer lent to this agent.' };
const NOT_YOURS = "Bulkhead: that isn't one of this page's own script contexts.";

const BROWSER_TARGET = { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false };

type Message = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };
type Answer = { result: unknown } | { error: Refusal };
type Seen = { item: string; view: EngineView; targetId: string };
// A script context: what the client is told of it, whether the agent may use it, the frame it
// is in, and whether it is that frame's own world (rather than a world added to the frame).
type Context = { description: Record<string, unknown>; unique: string; visible: boolean; frame: string; main: boolean };

const newSessionId = (): string => randomBytes(16).toString('hex').toUpperCase();
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// An object's id says which script context it lives in: "<isolate>.<context>.<number>".
const OBJECT_ID = /^-?\d{1,20}\.(\d{1,9})\.\d{1,9}$/;
// A parameter that names a script context or an object, by how its name ends: contextId,
// executionContextId; objectId, promiseObjectId, prototypeObjectId, errorObjectId, and whatever
// a later Chromium adds in the same shape. Told apart by name rather than listed command by
// command, so a parameter nobody thought of is checked like the rest.
const CONTEXT_KEY = /contextid$/i;
const OBJECT_KEY = /objectid$/i;
// Where a command carries a value of the agent's own, which may have any keys in it.
const FREE_FORM: ReadonlySet<string> = new Set(['value', 'headers', 'unserializableValue']);
// How much of a command's parameters is looked through for such names. A command with more
// in it than this is refused, never let through unlooked-at.
const MAX_PARAM_NODES = 20_000;
const MAX_PARAM_DEPTH = 12;
// An address that isn't on the web: an extension's, or the browser's own.
const NOT_WEB = /^(?!https?:|wss?:|about:|data:|blob:)[a-z][a-z0-9+.-]*:/i;

// One client connection speaking CDP.
class CdpLink {
  readonly id: number;
  readonly agent: string;
  readonly how: string;
  // It came over the pinned connection from another machine.
  readonly remote: boolean;
  private readonly pipe: Pipe;
  closed = false;
  autoAttach = false;
  discover = false;
  // This connection's sessions on pages: session id -> the page's name, and back.
  readonly sessions = new Map<string, string>();
  readonly byItem = new Map<string, string>();
  // The pages this connection has been told about.
  readonly known = new Map<string, { targetId: string; url: string; title: string }>();
  // Browser-level commands and scope refreshes run one after another.
  chain: Promise<void> = Promise.resolve();

  constructor(id: number, agent: string, how: string, remote: boolean, pipe: Pipe) {
    this.id = id;
    this.agent = agent;
    this.how = how;
    this.remote = remote;
    this.pipe = pipe;
  }

  emit(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.pipe.send(JSON.stringify(message));
    } catch {
      // A pipe that can't be written to is one that is closing; its close is what ends the link.
    }
  }

  end(reason: string): void {
    try {
      this.pipe.close(reason);
    } catch {}
  }
}

// One page with an agent attached: the page's debugging channel and what is known about it.
class Tap {
  readonly agent: string;
  readonly item: string;
  readonly view: EngineView;
  // The connection whose session this channel is for. Null: opened for the MCP tools alone.
  readonly owner: CdpLink | null;
  targetId = '';
  channel: DebugChannel | null = null;
  ready: Promise<boolean> = Promise.resolve(false);
  dead = false;
  // The grant lets the agent run scripts, so the bridge has to know every script context.
  scripted = false;
  // The sites the page is lent for. A frame from anywhere else that was already in the page when
  // it was lent (a sign-in provider's, say) is not part of what was lent.
  sites: readonly string[] | null = null;
  sessionId: string | null = null;
  // Frames and workers under the page the agent may talk to, by Chromium's session id.
  readonly children = new Map<string, { targetId: string; type: string; url: string; parent: string }>();
  // Script contexts by session ('' is the page itself).
  readonly contexts = new Map<string, Map<number, Context>>();
  // Sessions on which the client itself switched Runtime on.
  readonly runtimeOn = new Set<string>();
  // Worlds the agent named for its own scripts. The page is given each name behind a prefix
  // that is random and this session's alone, so a world is the agent's exactly when its name
  // starts with it: an extension's world can't be given the agent's name, before or after.
  readonly worlds = new Set<string>();
  readonly worldPrefix = `bh-${randomBytes(12).toString('hex')}:`;
  // Bindings the agent added without saying where, by session. They are put in the script
  // contexts the agent may see and in no other.
  readonly bindings = new Map<string, Set<string>>();
  bindFailed = false;
  mainContext: number | null = null;
  // The agent has been told once, for this stretch of the user driving, why it is refused.
  explained = false;
  // MCP: the references the last snapshot handed out, each a node of the page.
  refs = new Map<string, number>();

  constructor(agent: string, item: string, view: EngineView, owner: CdpLink | null) {
    this.agent = agent;
    this.item = item;
    this.view = view;
    this.owner = owner;
  }

  contextsOf(key: string): Map<number, Context> {
    let map = this.contexts.get(key);
    if (!map) this.contexts.set(key, (map = new Map()));
    return map;
  }

  bindingsOf(key: string): Set<string> {
    let set = this.bindings.get(key);
    if (!set) this.bindings.set(key, (set = new Set()));
    return set;
  }
}

export class Refused extends Error {}

export type BridgeDeps = {
  host: BridgeHost;
  engine: BridgeEngine;
  version: () => BrowserVersion;
  log: (source: string, message: string) => void;
  now?: () => number;
};

export type CdpHandle = { receive(text: string): void; close(): void };

export class AgentBridge {
  private readonly host: BridgeHost;
  private readonly engine: BridgeEngine;
  private readonly deps: BridgeDeps;
  private readonly links = new Map<string, Set<CdpLink>>();
  private readonly taps = new Map<string, Tap>();
  private readonly ids = new WeakMap<EngineView, string>();
  private readonly unsubscribe: () => void;
  private readonly dropListeners = new Set<(agent: string | null, reason: string) => void>();
  private nextLink = 1;
  private closed = false;

  constructor(deps: BridgeDeps) {
    this.deps = deps;
    this.host = deps.host;
    this.engine = deps.engine;
    this.unsubscribe = deps.host.onAgentEvent((e) => this.onHostEvent(e));
  }

  private log(message: string): void {
    this.deps.log('bridge', message);
  }

  /* ---------- what the host says ---------- */

  private onHostEvent(e: AgentEvent): void {
    switch (e.type) {
      case 'cut':
        return this.cut(e.agent, e.items);
      case 'scope':
        for (const link of this.links.get(e.agent) ?? []) this.refresh(link);
        return;
      case 'control': {
        const tap = this.taps.get(e.item);
        if (tap && e.controller === 'user' && tap.scripted) {
          // H5: End scripted CDP session & debugger channel immediately so addScriptToEvaluateOnNewDocument
          // scripts and Runtime bindings are destroyed before the page reloads for the user.
          this.dropTap(tap, 'user took control');
        } else if (tap && e.controller === 'agent') {
          // The user handed the page back: the next time they take it, the agent is told again.
          tap.explained = false;
        }
        return;
      }
      case 'agents': {
        // An agent that is gone, or is now a different kind of agent, has no connection.
        const agents = new Map(this.host.agentList().map((a) => [a.id, a]));
        for (const [id, links] of [...this.links]) {
          const agent = agents.get(id);
          if (!agent) this.dropAgent(id, 'it is no longer an agent here');
          else if (agent.remote && !agent.paired) this.dropAgent(id, 'it was unpaired');
          else if ([...links].some((l) => l.remote !== agent.remote)) this.dropAgent(id, 'it is a different kind of agent now');
        }
        return;
      }
      case 'kill':
        return this.dropAll('the kill switch');
      case 'listen':
        // MCP was turned off, or stopped listening where an agent is: that agent has no
        // connection, whichever way it came in. The listeners close what they hold as well.
        for (const a of this.host.agentList()) {
          const why = this.host.agentBarred(a.id);
          if (why) this.dropAgent(a.id, why);
        }
        return;
    }
  }

  // Pages have left an agent's hands. Synchronous, and before the host lets go of them: the
  // sessions on them end, and their channels close with whatever was on its way.
  private cut(agent: string, items: readonly string[]): void {
    for (const item of items) {
      const tap = this.taps.get(item);
      if (tap) this.dropTap(tap, 'taken back');
      for (const link of this.links.get(agent) ?? []) this.forget(link, item);
    }
  }

  // Ends one agent's connections. Its token was replaced, it was unpaired, or it is gone.
  dropAgent(agent: string, reason: string): void {
    for (const tap of [...this.taps.values()]) if (tap.agent === agent) this.dropTap(tap, reason);
    for (const link of [...(this.links.get(agent) ?? [])]) {
      this.endLink(link);
      link.end(reason);
    }
    for (const l of [...this.dropListeners]) l(agent, reason);
  }

  private dropAll(reason: string): void {
    for (const tap of [...this.taps.values()]) this.dropTap(tap, reason);
    for (const links of [...this.links.values()]) {
      for (const link of [...links]) {
        this.endLink(link);
        link.end(reason);
      }
    }
    for (const l of [...this.dropListeners]) l(null, reason);
  }

  // Told when an agent's connections are ended from here (null: every agent's). The transports
  // listen, to end what they hold for it.
  onDrop(listener: (agent: string | null, reason: string) => void): () => void {
    this.dropListeners.add(listener);
    return () => this.dropListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.dropAll('Bulkhead is closing');
  }

  // How many connections each agent has, for the tests and the host.
  linkCount(agent: string): number {
    return this.links.get(agent)?.size ?? 0;
  }

  // What the bridge knows of the script contexts in a page it has a channel to, and which of
  // them the agent may see. For the tests in real Chromium, which is where the real ones are:
  // nothing an agent can reach leads here.
  contextsSeen(item: string): { session: string; id: number; name: string; origin: string; type: string; visible: boolean; main: boolean }[] {
    const tap = this.taps.get(item);
    const out: { session: string; id: number; name: string; origin: string; type: string; visible: boolean; main: boolean }[] = [];
    for (const [session, contexts] of tap?.contexts ?? []) {
      for (const [id, c] of contexts) {
        const aux = isObject(c.description.auxData) ? c.description.auxData : {};
        out.push({ session, id, name: String(c.description.name ?? ''), origin: String(c.description.origin ?? ''), type: String(aux.type ?? ''), visible: c.visible, main: c.main });
      }
    }
    return out;
  }

  // The frames and workers under a page that the agent has been given a session on.
  childrenSeen(item: string): { type: string; url: string }[] {
    return [...(this.taps.get(item)?.children.values() ?? [])].map((c) => ({ type: c.type, url: c.url }));
  }

  /* ---------- pages and their channels ---------- */

  // The open pages in an agent's hands, each with its real id in the debugging protocol.
  private async seen(agent: string): Promise<Seen[]> {
    const out: Seen[] = [];
    for (const t of this.host.agentTargets(agent)) {
      if (!t.open) continue;
      const hold = this.host.agentHold(agent, t.item);
      if (!hold) continue;
      let targetId = this.ids.get(hold.view);
      if (!targetId) {
        try {
          targetId = await this.engine.targetId(hold.view);
        } catch {
          continue;
        }
        this.ids.set(hold.view, targetId);
      }
      out.push({ item: t.item, view: hold.view, targetId });
    }
    // Asked again: what was true before the waits above may not be now.
    return out.filter((s) => this.host.agentHold(agent, s.item)?.view === s.view);
  }

  private info(target: AgentTarget, targetId: string, attached: boolean): Record<string, unknown> {
    return {
      targetId,
      type: 'page',
      title: target.title,
      url: redactText(target.url),
      attached,
      canAccessOpener: false,
      // A lent page's identity is its space's. Naming its grant here lets a client ask for a
      // new tab beside it (Target.createTarget), where the space allows that.
      ...(target.own ? {} : { browserContextId: `bh-${target.grant}` }),
    };
  }

  // Opens a page's channel. With `owner`, for that connection's new session: whatever was open
  // before ends, so the session starts with nothing switched on. Without, for the MCP tools,
  // which use the channel that is there when there is one.
  private async openTap(agent: string, item: string, owner: CdpLink | null): Promise<Tap | null> {
    const hold = this.host.agentHold(agent, item);
    if (!hold || this.closed) return null;
    const old = this.taps.get(item);
    if (old && !old.dead && owner === null && old.agent === agent && old.view === hold.view) return (await old.ready) && !old.dead ? old : null;
    if (old) this.dropTap(old, 'replaced by a newer session');
    const tap = new Tap(agent, item, hold.view, owner);
    tap.scripted = hold.target.mode === 'scripted';
    tap.sites = hold.target.sites;
    this.taps.set(item, tap);
    tap.ready = (async (): Promise<boolean> => {
      try {
        const channel = await this.engine.attach(hold.view);
        tap.channel = channel;
        if (tap.dead) {
          channel.close();
          return false;
        }
        channel.onEvent((method, params, session) => this.onPageEvent(tap, method, params, session));
        channel.onClosed((reason) => this.dropTap(tap, reason));
        tap.targetId = this.ids.get(hold.view) ?? (await this.engine.targetId(hold.view));
        this.ids.set(hold.view, tap.targetId);
        // A session that may run scripts: every script context is learned before the client
        // can name one, so a context that isn't the page's own can be refused by number.
        if (owner && tap.scripted) await channel.send('Runtime.enable');
      } catch (e) {
        this.log(`couldn't open ${item}: ${(e as Error).message}`);
        this.dropTap(tap, 'failed');
        return false;
      }
      if (tap.dead || this.host.agentHold(agent, item)?.view !== hold.view) {
        this.dropTap(tap, 'taken back');
        return false;
      }
      return true;
    })();
    return (await tap.ready) ? tap : null;
  }

  // Ends a page's channel and the session that owned it. Safe to call twice.
  private dropTap(tap: Tap, why: string): void {
    if (tap.dead) return;
    tap.dead = true;
    if (this.taps.get(tap.item) === tap) this.taps.delete(tap.item);
    const owner = tap.owner;
    if (owner && tap.sessionId && owner.sessions.get(tap.sessionId) === tap.item) {
      owner.sessions.delete(tap.sessionId);
      owner.byItem.delete(tap.item);
      owner.emit({ method: 'Target.detachedFromTarget', params: { sessionId: tap.sessionId, targetId: tap.targetId } });
    }
    const channel = tap.channel;
    tap.channel = null;
    try {
      if (channel && !channel.closed) channel.close();
    } catch (e) {
      this.log(`closing ${tap.item} (${why}): ${(e as Error).message}`);
    }
  }

  // A connection stops knowing a page: it is gone from that agent's hands, or closed.
  private forget(link: CdpLink, item: string): void {
    const sessionId = link.byItem.get(item);
    const was = link.known.get(item);
    if (sessionId) {
      link.sessions.delete(sessionId);
      link.byItem.delete(item);
      link.emit({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: was?.targetId ?? '' } });
    }
    if (was && link.known.delete(item) && link.discover) link.emit({ method: 'Target.targetDestroyed', params: { targetId: was.targetId } });
  }

  private refresh(link: CdpLink): void {
    link.chain = link.chain.then(() => this.refreshNow(link)).catch((e: Error) => this.log(`refresh for ${link.agent}: ${e.message}`));
  }

  // Makes what a connection has been told match what its agent holds now.
  private async refreshNow(link: CdpLink): Promise<void> {
    if (link.closed) return;
    const now = await this.seen(link.agent);
    if (link.closed) return;
    const byItem = new Map(now.map((s) => [s.item, s]));
    for (const [item, was] of [...link.known]) if (byItem.get(item)?.targetId !== was.targetId) this.forget(link, item);
    for (const s of now) {
      const hold = this.host.agentHold(link.agent, s.item);
      if (!hold || hold.view !== s.view) continue;
      const info = this.info(hold.target, s.targetId, link.byItem.has(s.item));
      const was = link.known.get(s.item);
      if (!was) {
        link.known.set(s.item, { targetId: s.targetId, url: String(info.url), title: String(info.title) });
        if (link.discover) link.emit({ method: 'Target.targetCreated', params: { targetInfo: info } });
        if (link.autoAttach) await this.attach(link, s);
      } else if (was.url !== info.url || was.title !== info.title) {
        link.known.set(s.item, { targetId: s.targetId, url: String(info.url), title: String(info.title) });
        if (link.discover && hold.target.controller !== 'user') link.emit({ method: 'Target.targetInfoChanged', params: { targetInfo: info } });
      }
    }
  }

  // Gives a connection a session on a page of its agent's. Null when there is no such page.
  private async attach(link: CdpLink, s: Seen): Promise<string | null> {
    const had = link.byItem.get(s.item);
    if (had) return had;
    const tap = await this.openTap(link.agent, s.item, link);
    if (!tap || link.closed) {
      if (tap) this.dropTap(tap, 'the connection closed');
      return null;
    }
    const hold = this.host.agentHold(link.agent, s.item);
    if (!hold || hold.view !== tap.view) {
      this.dropTap(tap, 'taken back');
      return null;
    }
    const sessionId = newSessionId();
    tap.sessionId = sessionId;
    link.sessions.set(sessionId, s.item);
    link.byItem.set(s.item, sessionId);
    const info = this.info(hold.target, tap.targetId, true);
    link.known.set(s.item, { targetId: tap.targetId, url: String(info.url), title: String(info.title) });
    link.emit({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: info, waitingForDebugger: false } });
    return sessionId;
  }

  /* ---------- what a page says ---------- */

  private onPageEvent(tap: Tap, method: string, params: unknown, session: string | undefined): void {
    if (tap.dead) return;
    const p = isObject(params) ? params : {};
    if (method.startsWith('Target.')) return this.onChildEvent(tap, method, p, session);
    // From something under the page that the agent was never given.
    if (session !== undefined && !tap.children.has(session)) return;
    const key = session ?? '';
    if (method.startsWith('Runtime.')) {
      const heard = this.onRuntimeEvent(tap, key, method, p, session);
      if (heard) this.forward(tap, method, heard, session);
      return;
    }
    this.forward(tap, method, params, session);
  }

  // Sends an event on to the session that owns the channel, if it may see it.
  private forward(tap: Tap, method: string, params: unknown, session: string | undefined): void {
    const owner = tap.owner;
    if (!owner || owner.closed || !tap.sessionId || tap.dead) return;
    const hold = this.host.agentHold(tap.agent, tap.item);
    if (!hold || hold.view !== tap.view) return;
    const mode = hold.target.mode;
    // H5: While the user has Take Control, use a strict allowlist (Target lifecycle teardown
    // events only) so DOM, Page, CSS, Console, Runtime, Network, Log, and other events cannot
    // leak passwords, MFA codes, DOM mutations, hash changes, or form inputs to an agent.
    if (hold.target.controller === 'user' && method !== 'Target.detachedFromTarget' && method !== 'Target.targetDestroyed' && method !== 'Target.targetCrashed') return;
    if (!method.startsWith('Target.') && !eventAllowed(method, mode)) return;
    if (fromElsewhere(params)) return;
    owner.emit({ method, params: redactEvent(method, params, mode), sessionId: session ?? tap.sessionId });
  }

  // Script contexts coming and going, and what scripts say. Returns what the client may hear
  // of it, or null.
  private onRuntimeEvent(tap: Tap, key: string, method: string, p: Record<string, unknown>, session: string | undefined): Record<string, unknown> | null {
    const contexts = tap.contextsOf(key);
    const on = tap.runtimeOn.has(key);
    if (method === 'Runtime.executionContextCreated') {
      const c = isObject(p.context) ? p.context : null;
      const id = c?.id;
      if (!c || typeof id !== 'number') return null;
      const visible = contextVisible(c, tap, contexts);
      const aux = isObject(c.auxData) ? c.auxData : {};
      // The agent is shown its own worlds under the names it gave them.
      const description = visible && typeof c.name === 'string' && c.name.startsWith(tap.worldPrefix) ? { ...c, name: c.name.slice(tap.worldPrefix.length) } : c;
      contexts.set(id, { description, unique: typeof c.uniqueId === 'string' ? c.uniqueId : '', visible, frame: typeof aux.frameId === 'string' ? aux.frameId : '', main: aux.isDefault === true });
      if (key === '' && visible && aux.isDefault === true && aux.frameId === tap.targetId) tap.mainContext = id;
      if (visible) for (const name of tap.bindingsOf(key)) this.bind(tap, id, name, session);
      return visible && on ? { context: description } : null;
    }
    if (method === 'Runtime.executionContextDestroyed') {
      const id = p.executionContextId;
      const had = typeof id === 'number' ? contexts.get(id) : undefined;
      if (typeof id === 'number') contexts.delete(id);
      if (key === '' && tap.mainContext === id) tap.mainContext = null;
      return had?.visible && on ? p : null;
    }
    if (method === 'Runtime.executionContextsCleared') {
      contexts.clear();
      if (key === '') tap.mainContext = null;
      return on ? p : null;
    }
    if (!on) return null;
    // Something a script said or threw: only from a context the agent may see.
    const details = isObject(p.exceptionDetails) ? p.exceptionDetails : {};
    const id = p.executionContextId ?? details.executionContextId;
    return typeof id !== 'number' || contexts.get(id)?.visible ? p : null;
  }

  // Puts one of the agent's bindings into one script context it may see. A binding replaces
  // whatever has its name on a context's global object, so it is never added the browser's own
  // way, which is to every context there is, an extension's among them.
  private bind(tap: Tap, context: number, name: string, session: string | undefined): void {
    const channel = tap.channel;
    if (!channel || channel.closed) return;
    channel.send('Runtime.addBinding', { name, executionContextId: context }, session).catch((e: Error) => {
      if (tap.dead || tap.bindFailed) return;
      tap.bindFailed = true;
      this.log(`a binding couldn't be added to ${tap.item}: ${e.message}`);
    });
  }

  // What is under a page: its frames in other processes, and its workers. Only those are ever
  // shown; a frame an extension put there is sent on its way and never heard from.
  private onChildEvent(tap: Tap, method: string, p: Record<string, unknown>, session: string | undefined): void {
    if (session !== undefined && !tap.children.has(session)) return;
    const channel = tap.channel;
    if (!channel) return;
    if (method === 'Target.attachedToTarget') {
      const sid = p.sessionId;
      const info = isObject(p.targetInfo) ? p.targetInfo : null;
      if (typeof sid !== 'string' || !sid || !info) return;
      if (!tap.owner || !childAllowed(tap, info) || tap.children.size >= MAX_CHILDREN) return this.dismiss(tap, sid, session, p.waitingForDebugger === true);
      tap.children.set(sid, { targetId: String(info.targetId ?? ''), type: String(info.type), url: String(info.url ?? ''), parent: session ?? '' });
      const announce = (): void => {
        if (!tap.dead && tap.children.has(sid)) this.forward(tap, method, redactUrlSecrets(p), session);
      };
      // Its script contexts are learned before the client hears of it.
      if (tap.scripted) void channel.send('Runtime.enable', {}, sid).then(announce, announce);
      else announce();
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const sid = p.sessionId;
      if (typeof sid !== 'string' || !tap.children.has(sid)) return;
      this.dropChild(tap, sid);
      return this.forward(tap, method, p, session);
    }
    // About a target: only one the agent has.
    const info = isObject(p.targetInfo) ? p.targetInfo : null;
    const targetId = info ? info.targetId : p.targetId;
    const found = [...tap.children].find(([, c]) => c.targetId === targetId);
    if (!found) return;
    const [sid, child] = found;
    if (method === 'Target.targetInfoChanged' && info) {
      if (!childAllowed(tap, info)) {
        // It went somewhere that isn't the page's own (an extension's page), or isn't one of the
        // sites the page is lent for: the agent loses it.
        this.dropChild(tap, sid);
        this.forward(tap, 'Target.detachedFromTarget', { sessionId: sid, targetId: child.targetId }, child.parent || undefined);
        return this.dismiss(tap, sid, child.parent || undefined, false);
      }
      child.url = String(info.url ?? '');
    }
    this.forward(tap, method, redactUrlSecrets(p), session);
  }

  private dropChild(tap: Tap, sid: string): void {
    tap.children.delete(sid);
    tap.contexts.delete(sid);
    tap.runtimeOn.delete(sid);
    for (const [other, c] of [...tap.children]) if (c.parent === sid) this.dropChild(tap, other);
  }

  // Lets go of something under the page that the agent may not have: it runs on, unwatched.
  private dismiss(tap: Tap, sid: string, parent: string | undefined, waiting: boolean): void {
    const channel = tap.channel;
    if (!channel || channel.closed) return;
    const quiet = (): void => {};
    if (waiting) channel.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(quiet);
    channel.send('Target.detachFromTarget', { sessionId: sid }, parent).catch(quiet);
  }

  // The first refusal while the user drives is also said on the page's console, where clients
  // such as Playwright pass it on to the agent instead of retrying in silence.
  private explain(tap: Tap): void {
    const owner = tap.owner;
    if (!owner || tap.explained || tap.mainContext === null || !tap.sessionId || !tap.runtimeOn.has('')) return;
    tap.explained = true;
    owner.emit({
      method: 'Runtime.consoleAPICalled',
      sessionId: tap.sessionId,
      params: { type: 'warning', args: [{ type: 'string', value: `[Bulkhead] ${USER_IN_CONTROL_MESSAGE}` }], executionContextId: tap.mainContext, timestamp: (this.deps.now ?? Date.now)(), stackTrace: { callFrames: [] } },
    });
  }

  /* ---------- a command on its way to a page ---------- */

  // Everything a command goes through, whoever sent it. Nothing here waits before the command
  // is sent (history is the one exception), so commands reach the page in the order they came.
  private async command(agent: string, tap: Tap, session: string | undefined, method: string, raw: unknown): Promise<Answer> {
    const hold = this.host.agentHold(agent, tap.item);
    const channel = tap.channel;
    if (tap.dead || tap.agent !== agent || !hold || hold.view !== tap.view || !channel || channel.closed) return { error: TAKEN_BACK };
    if (session !== undefined && !tap.children.has(session)) return { error: NO_SESSION };
    const key = session ?? '';
    const t = hold.target;
    const ctx: PolicyContext = { mode: t.mode, controller: t.controller, remote: t.remote };
    if (answeredHere(method)) return { result: {} };
    const refuse = (error: Refusal): Answer => {
      this.host.agentRefused(agent, tap.item, `${method}: ${error.message.replace(/^Bulkhead: /, '')}`);
      if (error.message.includes(USER_IN_CONTROL)) this.explain(tap);
      return { error };
    };
    const no = check(method, ctx);
    if (no) return refuse(no);
    // About the page itself, the answer is the bridge's own: nothing of the browser's leaks.
    if (method === 'Target.getTargetInfo' && session === undefined) return { result: { targetInfo: this.info(t, tap.targetId, true) } };
    const params = prepare(method, raw, ctx);
    if (method === 'Page.navigate') {
      const why = navigationRefusal(t.sites, params.url);
      if (why) return refuse({ code: REFUSED, message: `Bulkhead: ${why}` });
    }
    if (!idsAllowed(params, tap, key)) return refuse({ code: REFUSED, message: NOT_YOURS });
    // Runtime is switched on by the bridge for as long as the session lasts. The client's own
    // switch decides only what it hears.
    if (method === 'Runtime.enable') {
      tap.runtimeOn.add(key);
      for (const c of tap.contextsOf(key).values()) if (c.visible) this.forward(tap, 'Runtime.executionContextCreated', { context: c.description }, session);
      return { result: {} };
    }
    if (method === 'Runtime.disable') {
      tap.runtimeOn.delete(key);
      return { result: {} };
    }
    if (method === 'Page.createIsolatedWorld' || method === 'Page.addScriptToEvaluateOnNewDocument') {
      // A world of the agent's own. The page gets its name behind this session's prefix, which
      // is how the bridge knows the world again when the page announces it.
      const given = params.worldName;
      if (given !== undefined || method === 'Page.createIsolatedWorld') {
        const name = given === undefined ? '' : given;
        if (typeof name !== 'string' || name.length > 200 || (!tap.worlds.has(name) && tap.worlds.size >= MAX_WORLDS)) return refuse({ code: REFUSED, message: "Bulkhead: that world name can't be used here." });
        if (method === 'Page.createIsolatedWorld' && !frameVisible(tap.contextsOf(key), params.frameId)) return refuse({ code: REFUSED, message: "Bulkhead: that frame isn't part of what this tab is lent for." });
        tap.worlds.add(name);
        params.worldName = tap.worldPrefix + name;
      }
    }
    if (method === 'Runtime.addBinding') {
      const name = params.name;
      if (typeof name !== 'string' || !name || name.length > 200) return refuse({ code: -32602, message: 'Bulkhead: a binding needs a name.' });
      // In one of its own worlds (already checked to be one), by that world's real name.
      if (params.executionContextName !== undefined) params.executionContextName = tap.worldPrefix + String(params.executionContextName);
      else if (params.executionContextId === undefined) {
        // Everywhere: that is, in every context the agent may see, now and as they are made.
        const names = tap.bindingsOf(key);
        if (!names.has(name) && names.size >= MAX_BINDINGS) return refuse({ code: REFUSED, message: 'Bulkhead: this session has as many bindings as it may.' });
        names.add(name);
        this.host.agentUsed(agent, tap.item);
        this.host.agentDid(agent, tap.item, `${method} ${name.slice(0, 80)}`);
        for (const [id, c] of tap.contextsOf(key)) if (c.visible) this.bind(tap, id, name, session);
        return { result: {} };
      }
    }
    if (method === 'Runtime.removeBinding' && typeof params.name === 'string') tap.bindingsOf(key).delete(params.name);
    if (method === 'Page.navigateToHistoryEntry') {
      // Where the entry leads is the page's to say, so it is asked first.
      let history: unknown;
      try {
        history = await channel.send('Page.getNavigationHistory', {}, session);
      } catch (e) {
        return { error: tap.dead ? TAKEN_BACK : { code: REFUSED, message: (e as Error).message } };
      }
      const entries = isObject(history) && Array.isArray(history.entries) ? history.entries : [];
      const entry = entries.find((x) => isObject(x) && x.id === params.entryId) as Record<string, unknown> | undefined;
      // Refused without saying where it leads: where the tab was before it was lent is not the
      // agent's to learn, from an answer any more than from the history itself.
      if (entry && navigationRefusal(t.sites, entry.url)) return refuse({ code: REFUSED, message: "Bulkhead: that history entry is outside the sites this tab is lent for." });
      if (tap.dead || channel.closed) return { error: TAKEN_BACK };
    }
    this.host.agentUsed(agent, tap.item);
    if (changesPage(method)) this.host.agentDid(agent, tap.item, describe(method, params));
    let result: unknown;
    try {
      result = await channel.send(method, params, session);
    } catch (e) {
      return { error: tap.dead ? TAKEN_BACK : { code: REFUSED, message: (e as Error).message || 'the page could not do that' } };
    }
    // Asked again: the page may have gone back while it was answering, and then the answer is
    // not the agent's to have.
    const after = this.host.agentHold(agent, tap.item);
    if (tap.dead || !after || after.view !== tap.view) return { error: TAKEN_BACK };
    if (ctx.controller === 'user' && (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') && sideEffect(result)) return refuse({ code: REFUSED, message: USER_IN_CONTROL_MESSAGE });
    if (method === 'Page.createIsolatedWorld' && isObject(result) && typeof result.executionContextId === 'number') {
      // The world it just made is its own (in a frame it may see: that was checked above),
      // whether or not the page has announced it yet.
      const contexts = tap.contextsOf(key);
      const frame = typeof params.frameId === 'string' ? params.frameId : '';
      const name = String(params.worldName).slice(tap.worldPrefix.length);
      if (!contexts.has(result.executionContextId) && frameVisible(contexts, frame)) contexts.set(result.executionContextId, { description: { id: result.executionContextId, origin: '', name, auxData: { isDefault: false, type: 'isolated', frameId: frame } }, unique: '', visible: true, frame, main: false });
    }
    if (method === 'Page.getNavigationHistory') result = maskHistory(result, after.target.sites);
    return { result: redactResult(method, result ?? {}, after.target.mode) };
  }

  /* ---------- for the MCP tools ---------- */

  // Sends one command to a page of an agent's, through the same checks as any other.
  async call(agent: string, item: unknown, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (typeof item !== 'string') throw new Refused('no such tab');
    const tap = await this.openTap(agent, item, null);
    if (!tap) throw new Refused(this.host.agentHold(agent, item) ? "the page couldn't be reached; try again" : 'no such tab');
    const out = await this.command(agent, tap, undefined, method, params);
    if ('error' in out) throw new Refused(out.error.message);
    return out.result;
  }

  // The agent's tools are finished: the channels that were open for them alone are closed, so
  // nothing stays attached to a page with nobody on the other end.
  release(agent: string): void {
    for (const tap of [...this.taps.values()]) if (tap.agent === agent && !tap.owner) this.dropTap(tap, 'its tools are finished');
  }

  // The references the last snapshot of a page gave out.
  refs(agent: string, item: unknown): Map<string, number> | null {
    const tap = typeof item === 'string' ? this.taps.get(item) : undefined;
    return tap && !tap.dead && tap.agent === agent && this.host.agentHold(agent, item) ? tap.refs : null;
  }

  /* ---------- a CDP connection ---------- */

  // A new connection for an agent the transport has identified. `remote` says how: over the
  // pinned connection from another machine, or on this Mac. Null when the agent may not
  // connect that way.
  connectCdp(agent: string, pipe: Pipe, options: { remote: boolean; how: string }): CdpHandle | null {
    const def = this.host.agentList().find((a) => a.id === agent);
    if (this.closed || !def || def.remote !== options.remote || (def.remote && !def.paired)) return null;
    // With MCP off, or not listening where this agent is, nobody connects as it.
    if (this.host.agentBarred(agent)) return null;
    const links = this.links.get(agent) ?? new Set<CdpLink>();
    if (links.size >= MAX_LINKS) return null;
    const link = new CdpLink(this.nextLink++, agent, options.how, options.remote, pipe);
    links.add(link);
    this.links.set(agent, links);
    this.host.agentLinked(agent, 1, options.how);
    return {
      receive: (text) => this.receive(link, text),
      close: () => this.endLink(link),
    };
  }

  private endLink(link: CdpLink): void {
    if (link.closed) return;
    link.closed = true;
    for (const tap of [...this.taps.values()]) if (tap.owner === link) this.dropTap(tap, 'the connection closed');
    const links = this.links.get(link.agent);
    links?.delete(link);
    if (links && !links.size) this.links.delete(link.agent);
    link.sessions.clear();
    link.byItem.clear();
    link.known.clear();
    this.host.agentLinked(link.agent, -1, link.how);
  }

  private receive(link: CdpLink, text: string): void {
    if (link.closed) return;
    if (typeof text !== 'string' || text.length > MAX_MESSAGE) {
      this.endLink(link);
      return link.end('a message was too large');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObject(raw) || !Number.isSafeInteger(raw.id) || typeof raw.method !== 'string' || raw.method.length > 128) return;
    if (raw.sessionId !== undefined && (typeof raw.sessionId !== 'string' || raw.sessionId.length > 128)) return;
    const msg: Message = { id: raw.id as number, method: raw.method, params: isObject(raw.params) ? raw.params : {}, ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: raw.sessionId } : {}) };
    const reply = (answer: Answer): void => link.emit({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), ...answer });
    const failed = (e: Error): void => {
      this.log(`${msg.method} for ${link.agent} failed: ${e.message}`);
      reply({ error: { code: -32603, message: 'Bulkhead: that could not be done.' } });
    };
    if (msg.sessionId) {
      this.onSessionCommand(link, msg).then(reply, failed);
      return;
    }
    link.chain = link.chain.then(() => this.onBrowserCommand(link, msg).then(reply, failed));
  }

  private onSessionCommand(link: CdpLink, msg: Message): Promise<Answer> {
    const sid = msg.sessionId!;
    // The session is one of this connection's own: on a page, or on something under a page it
    // has a session on. No other session id means anything here.
    let item = link.sessions.get(sid);
    let child: string | undefined;
    if (!item) {
      for (const owned of link.byItem.keys()) {
        const tap = this.taps.get(owned);
        if (tap && tap.owner === link && tap.children.has(sid)) {
          item = owned;
          child = sid;
          break;
        }
      }
    }
    const tap = item ? this.taps.get(item) : undefined;
    if (!item || !tap || tap.owner !== link || tap.dead) return Promise.resolve({ error: NO_SESSION });
    return this.command(link.agent, tap, child, msg.method, msg.params);
  }

  // What a client asks of the browser itself. The browser it is talking to has only its own
  // agent's pages in it.
  private async onBrowserCommand(link: CdpLink, msg: Message): Promise<Answer> {
    if (link.closed) return { error: NO_SESSION };
    const p = msg.params;
    const agent = link.agent;
    const refuse = (message: string): Answer => {
      this.host.agentRefused(agent, null, `${msg.method}: ${message.replace(/^Bulkhead: /, '')}`);
      return { error: { code: REFUSED, message } };
    };
    switch (msg.method) {
      case 'Browser.getVersion': {
        const v = this.deps.version();
        return { result: { protocolVersion: '1.3', product: v.product, revision: '@bulkhead', userAgent: v.userAgent, jsVersion: v.jsVersion } };
      }
      // Where downloads go, where the window is and which page is in front are the user's to
      // decide. Clients ask as a matter of course, so the answer is "done" and nothing is.
      case 'Browser.setDownloadBehavior':
      case 'Browser.setWindowBounds':
      case 'Target.activateTarget':
        return { result: {} };
      case 'Browser.getWindowForTarget':
        return { result: { windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 800, windowState: 'normal' } } };
      case 'Browser.close':
        // An agent can't close the user's browser. It means "I am finished here".
        setTimeout(() => {
          this.endLink(link);
          link.end('the client closed');
        }, 10);
        return { result: {} };
      case 'Target.getBrowserContexts':
        return { result: { browserContextIds: [] } };
      case 'Target.setDiscoverTargets': {
        link.discover = p.discover === true;
        if (link.discover) {
          for (const s of await this.seen(agent)) {
            const hold = this.host.agentHold(agent, s.item);
            if (!hold || hold.view !== s.view) continue;
            const info = this.info(hold.target, s.targetId, link.byItem.has(s.item));
            link.known.set(s.item, { targetId: s.targetId, url: String(info.url), title: String(info.title) });
            link.emit({ method: 'Target.targetCreated', params: { targetInfo: info } });
          }
        }
        return { result: {} };
      }
      case 'Target.setAutoAttach': {
        if (p.autoAttach === true && p.flatten === false) return refuse('Bulkhead: only flat sessions are supported.');
        link.autoAttach = p.autoAttach === true;
        if (link.autoAttach) for (const s of await this.seen(agent)) await this.attach(link, s);
        return { result: {} };
      }
      case 'Target.getTargets': {
        const targetInfos: Record<string, unknown>[] = [];
        for (const s of await this.seen(agent)) {
          const hold = this.host.agentHold(agent, s.item);
          if (!hold || hold.view !== s.view) continue;
          const info = this.info(hold.target, s.targetId, link.byItem.has(s.item));
          link.known.set(s.item, { targetId: s.targetId, url: String(info.url), title: String(info.title) });
          targetInfos.push(info);
        }
        return { result: { targetInfos } };
      }
      case 'Target.getTargetInfo': {
        if (p.targetId === undefined || p.targetId === 'browser') return { result: { targetInfo: BROWSER_TARGET } };
        const s = await this.find(agent, p.targetId);
        const hold = s ? this.host.agentHold(agent, s.item) : null;
        if (!s || !hold || hold.view !== s.view) return { error: NO_TARGET };
        return { result: { targetInfo: this.info(hold.target, s.targetId, link.byItem.has(s.item)) } };
      }
      case 'Target.attachToTarget': {
        if (p.flatten === false) return refuse('Bulkhead: only flat sessions are supported.');
        const s = await this.find(agent, p.targetId);
        const hold = s ? this.host.agentHold(agent, s.item) : null;
        if (hold && hold.target.mode === 'scripted' && hold.target.controller === 'user') {
          this.host.agentRefused(agent, s!.item, `Target.attachToTarget: ${USER_IN_CONTROL}`);
          return refuse(`Bulkhead: ${USER_IN_CONTROL}: a scripted agent cannot attach while the user is driving.`);
        }
        const sessionId = s ? await this.attach(link, s) : null;
        if (!sessionId) {
          // The same answer for a page that isn't there and one that isn't this agent's.
          this.host.agentRefused(agent, null, 'Target.attachToTarget: no such target');
          return { error: NO_TARGET };
        }
        return { result: { sessionId } };
      }
      case 'Target.detachFromTarget': {
        const item = typeof p.sessionId === 'string' ? link.sessions.get(p.sessionId) : undefined;
        const tap = item ? this.taps.get(item) : undefined;
        if (tap && tap.owner === link) this.dropTap(tap, 'the client detached');
        return { result: {} };
      }
      case 'Target.createTarget': {
        const url = p.url === undefined || p.url === '' ? 'about:blank' : p.url;
        // An app of what is lent that isn't open is opened by asking for its address.
        const closed = this.host.agentTargets(agent).find((t) => !t.open && t.kind === 'app' && sameAddress(t.url, url));
        let item: string;
        if (closed) {
          const no = await this.host.agentOpen(agent, closed.item);
          if (no) return refuse(`Bulkhead: ${no}`);
          item = closed.item;
        } else {
          let beside: string | undefined;
          if (p.browserContextId !== undefined) {
            // A new tab in a lent page's identity, where its space allows it: beside that page.
            beside = this.host.agentTargets(agent).find((t) => !t.own && `bh-${t.grant}` === p.browserContextId)?.item;
            if (!beside) return refuse('Bulkhead: agents open tabs in their own space, or beside a page they are lent.');
          }
          const made = this.host.agentNewTab(agent, url, beside);
          if ('refused' in made) return refuse(`Bulkhead: ${made.refused}`);
          item = made.item;
        }
        const hold = await this.waitForPage(agent, item);
        if (!hold) return refuse("Bulkhead: the tab couldn't be opened.");
        try {
          const targetId = this.ids.get(hold.view) ?? (await this.engine.targetId(hold.view));
          this.ids.set(hold.view, targetId);
          // The client hears of the new page, and is attached to it if it asked to be, before
          // it gets its answer: that is the order a browser does it in, and clients rely on it.
          await this.refreshNow(link);
          return { result: { targetId } };
        } catch {
          return refuse("Bulkhead: the tab couldn't be opened.");
        }
      }
      case 'Target.closeTarget': {
        const s = await this.find(agent, p.targetId);
        if (!s) return { error: NO_TARGET };
        const no = await this.host.agentClose(agent, s.item);
        if (no) return refuse(`Bulkhead: ${no}`);
        return { result: { success: true } };
      }
      default:
        return refuse(`Bulkhead: ${msg.method.slice(0, 80)} isn't available to agents.`);
    }
  }

  private async find(agent: string, targetId: unknown): Promise<Seen | null> {
    if (typeof targetId !== 'string' || !targetId) return null;
    return (await this.seen(agent)).find((s) => s.targetId === targetId) ?? null;
  }

  // A page that was just asked for takes a moment to exist.
  private async waitForPage(agent: string, item: string): Promise<{ view: EngineView; target: AgentTarget } | null> {
    for (let i = 0; i < 40; i++) {
      const hold = this.host.agentHold(agent, item);
      if (hold) return hold;
      if (!this.host.agentTargets(agent).some((t) => t.item === item)) return null;
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  }

  /* ---------- for the discovery pages a CDP client reads first ---------- */

  version(): Record<string, string> {
    const v = this.deps.version();
    return { Browser: v.product, 'Protocol-Version': '1.3', 'User-Agent': v.userAgent, 'V8-Version': v.jsVersion };
  }

  async list(agent: string): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (const s of await this.seen(agent)) {
      const hold = this.host.agentHold(agent, s.item);
      if (hold && hold.view === s.view) out.push({ id: s.targetId, type: 'page', title: hold.target.title, url: redactText(hold.target.url) });
    }
    return out;
  }
}

/* ---------- small rules ---------- */

// Whether a script context is the page's own, or the agent's own in the page. An extension's
// scripts run in the page too, in a world of their own (a password manager's among them), and
// that world is never the agent's to run anything in.
function contextVisible(c: Record<string, unknown>, tap: Tap, contexts: ReadonlyMap<number, Context>): boolean {
  const aux = isObject(c.auxData) ? c.auxData : {};
  if (aux.type === 'isolated' || aux.isDefault === false) {
    // A world added to a frame. The agent's own carry this session's prefix, which nothing
    // else can; and they count only in a frame whose own world the agent may see.
    return typeof c.name === 'string' && c.name.startsWith(tap.worldPrefix) && frameVisible(contexts, aux.frameId);
  }
  // A frame's own world, or a worker's.
  const origin = typeof c.origin === 'string' ? c.origin : '';
  if (origin && origin !== 'null' && !/^https?:\/\//i.test(origin)) return false;
  // A frame from a site the page isn't lent for runs as that site, not as the page.
  if (origin && origin !== 'null' && tap.sites && !mayVisit(tap.sites, origin)) return false;
  return true;
}

// Whether a frame's own world is one the agent may see. A frame the bridge has not heard of is
// not one.
function frameVisible(contexts: ReadonlyMap<number, Context>, frame: unknown): boolean {
  if (typeof frame !== 'string' || !frame) return false;
  for (const c of contexts.values()) if (c.main && c.frame === frame) return c.visible;
  return false;
}

// Whether something under a page is the agent's to reach: a frame or a worker of the page's own
// (never an extension's), and, where the page is lent for a list of sites, on that list. The
// engine keeps a lent page's frames from going anywhere else; this covers a frame that was
// already somewhere else when the page was lent.
function childAllowed(tap: Tap, info: Record<string, unknown>): boolean {
  if (!childTargetAllowed(info.type, info.url)) return false;
  const url = String(info.url ?? '');
  return url === '' || /^(about:|data:)/i.test(url) || mayVisit(tap.sites, url);
}

// Whether every script context and every object a command names is one the agent may use. An
// id that was never announced to it is refused, so guessing a number gets nowhere.
function idsAllowed(params: Record<string, unknown>, tap: Tap, key: string): boolean {
  const contexts = tap.contextsOf(key);
  let budget = MAX_PARAM_NODES;
  const walk = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value !== 'object') return true;
    // More than can be looked through is refused, never let through unlooked-at: an id put
    // behind a great many others, or under a great many layers, gets nowhere.
    if (--budget < 0 || depth > MAX_PARAM_DEPTH) return false;
    if (Array.isArray(value)) return value.every((v) => walk(v, depth + 1));
    for (const [k, v] of Object.entries(value)) {
      if (k === 'uniqueContextId') {
        if (typeof v !== 'string' || !v || ![...contexts.values()].some((c) => c.visible && c.unique === v)) return false;
      } else if (k === 'executionContextName') {
        if (typeof v !== 'string' || !tap.worlds.has(v)) return false;
      } else if (CONTEXT_KEY.test(k)) {
        if (typeof v !== 'number' || !contexts.get(v)?.visible) return false;
      } else if (OBJECT_KEY.test(k)) {
        const m = typeof v === 'string' ? OBJECT_ID.exec(v) : null;
        if (!m || !contexts.get(Number(m[1]))?.visible) return false;
      } else if (FREE_FORM.has(k)) {
        continue;
      } else if (!walk(v, depth + 1)) return false;
    }
    return true;
  };
  return walk(params, 0);
}

// An event about something that isn't the page's own: an extension's script or request.
function fromElsewhere(params: unknown): boolean {
  if (!isObject(params)) return false;
  const at = (o: unknown): unknown => (isObject(o) ? o.url : undefined);
  return [at(params.entry), at(params.message), at(params.request), at(params.response), at(params.exceptionDetails)].some((u) => typeof u === 'string' && NOT_WEB.test(u));
}

// V8 stopped an evaluation because it would have changed something.
function sideEffect(result: unknown): boolean {
  const details = isObject(result) && isObject(result.exceptionDetails) ? result.exceptionDetails : null;
  const exception = details && isObject(details.exception) ? details.exception : null;
  return Boolean(exception && exception.className === 'EvalError' && /side-effect/i.test(String(exception.description ?? '')));
}

function sameAddress(a: string, b: unknown): boolean {
  if (typeof b !== 'string' || !a) return false;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

// A command as a line in the activity log. Never what was typed: a key or a text an agent sends
// may be a password.
function describe(method: string, p: Record<string, unknown>): string {
  const head = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 80) : '');
  switch (method) {
    case 'Page.navigate':
      return `${method} ${typeof p.url === 'string' ? p.url.slice(0, 300) : ''}`;
    case 'Input.dispatchMouseEvent':
    case 'Input.dispatchKeyEvent':
    case 'Input.dispatchTouchEvent':
      return `${method} ${typeof p.type === 'string' ? p.type.slice(0, 24) : ''}`;
    case 'Input.insertText':
      return `${method} (${typeof p.text === 'string' ? p.text.length : 0} characters)`;
    case 'Runtime.evaluate':
      return `${method} ${head(p.expression)}`;
    case 'Runtime.callFunctionOn':
      return `${method} ${head(p.functionDeclaration)}`;
    default:
      return method;
  }
}
