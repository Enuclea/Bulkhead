// A Browser on the fake engine with agents in its config, for the tests of warp, return and the
// agent bridge. Two spaces of yours with policies that differ, two agents on this Mac and two
// on another machine.

import assert from 'node:assert/strict';
import { AgentBridge } from '../../src/agent/bridge.ts';
import { McpServer } from '../../src/agent/mcp.ts';
import { Browser, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState, type SavedState } from '../../src/browser/state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import type { AgentEvent } from '../../src/browser/agents.ts';
import type { Command } from '../../src/browser/shell-state.ts';
import type { Activity } from '../../src/core/activity.ts';
import type { Config } from '../../src/core/types.ts';
import { FakeEngine, type FakeView } from './fake-engine.ts';

export const MIN = 60_000;
export const STAGE = { x: 208, y: 140, width: 1000, height: 700 };

export function agentConfig(edit?: (raw: any) => void): Config {
  const raw = {
    version: 1,
    defaults: { lifecycle: { tabs: 'standard', apps: 'standard' } },
    extensions: [{ id: 'ext-pw', name: 'Passwords', mode: 'carry_along', path: '/ext/pw' }],
    templates: [
      {
        id: 'tpl',
        name: 'M365',
        apps: [
          { id: 'app-admin', name: 'Admin', url: 'https://admin.microsoft.test/', mode: 'return' },
          { id: 'app-entra', name: 'Entra', url: 'https://entra.microsoft.test/', mode: 'return' },
        ],
      },
    ],
    rail: [{ spaces: ['sp-a', 'sp-b', 'sp-locked'] }],
    spaces: [
      {
        id: 'sp-a',
        name: 'Contoso',
        color: '#5e8ff0',
        templates: ['tpl'],
        apps: [{ id: 'app-mail', name: 'Mail', url: 'https://mail.contoso.test/', mode: 'follow' }],
        app_groups: [
          {
            id: 'ag-ops',
            name: 'Ops',
            apps: [
              { id: 'app-psa', name: 'PSA', url: 'https://psa.contoso.test/', mode: 'return' },
              { id: 'app-rmm', name: 'RMM', url: 'https://rmm.contoso.test/', mode: 'return' },
            ],
          },
        ],
        agent: { standing: [{ agent: 'ag-nightly', app: 'app-mail', mode: 'read_only', sites: ['mail.contoso.test'] }] },
      },
      { id: 'sp-b', name: 'Fabrikam', color: '#e2a84f', agent: { navigation: ['fabrikam.test'], new_tabs_in_space_identity: true } },
      { id: 'sp-locked', name: 'Vault', color: '#818c97', agent: { allow_warp: false } },
    ],
    agents: [
      { id: 'ag-claude', name: 'Claude', color: '#b18cf0' },
      { id: 'ag-codex', name: 'Codex', color: '#46b98f', own_identity: false },
      { id: 'ag-atlas', name: 'Atlas', color: '#e27c6b', connect: ['remote'], machine: 'remote host' },
      { id: 'ag-nightly', name: 'Nightly', color: '#67b7cc', connect: ['remote'], machine: 'remote host', remote_mode: 'read_only' },
    ],
  };
  edit?.(raw);
  const { config, issues } = validateConfig(raw);
  assert.deepEqual(
    issues.filter((i) => i.level === 'error'),
    [],
  );
  return config!;
}

export function agentHarness(options: { config?: Config; saved?: SavedState; confirm?: boolean | (() => boolean); downloadsBase?: string; graceMs?: number; idleMs?: number; lineMs?: number } = {}) {
  const engine = new FakeEngine();
  let now = 1_000_000;
  let seq = 0;
  const cfg = { config: options.config ?? agentConfig() };
  const config: ConfigPort = {
    get config() {
      return cfg.config;
    },
    blockedBy: null,
    update(next) {
      cfg.config = next;
    },
    replaceBrokenFile() {},
  };
  const state: StatePort & { flushed: number; dirty: boolean } = {
    data: options.saved ?? emptyState(),
    dirty: false,
    flushed: 0,
    touch() {
      this.dirty = true;
    },
    flush() {
      if (this.dirty) this.flushed += 1;
      this.dirty = false;
    },
  };
  const logs: string[] = [];
  const confirms: string[] = [];
  const menus: string[] = [];
  const activity: Activity[] = [];
  const events: AgentEvent[] = [];
  const browser = new Browser({
    engine,
    config,
    state,
    extensions: { resolve: async (def) => def.path ?? null },
    ui: {
      confirm: async (o) => {
        confirms.push(o.message);
        return typeof options.confirm === 'function' ? options.confirm() : (options.confirm ?? true);
      },
      contextMenu: (target) => void menus.push(target.itemId),
    },
    downloadsBase: options.downloadsBase ? () => options.downloadsBase! : undefined,
    build: { version: '0.0.0', commit: 'test', builtAt: '2026-01-01T00:00:00Z', channel: 'test' },
    log: (source, message) => logs.push(`[${source}] ${message}`),
    now: () => now,
    newId: () => `n${++seq}`,
    activity: { append: (e) => void activity.push(e), read: () => activity },
    agentTimes: { graceMs: options.graceMs, idleMs: options.idleMs, lineMs: options.lineMs },
  });
  browser.onAgentEvent((e) => void events.push(e));
  const settle = async () => {
    await browser.settle();
    await new Promise((r) => setImmediate(r));
    await browser.settle();
  };
  const run = async (cmd: Command) => {
    await browser.dispatch(cmd);
    await settle();
  };
  // Lets the clock run, a policy minute at a time, as the host's timer would.
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes * 2; i++) {
      now += MIN / 2;
      browser.tick();
      await browser.settle();
    }
  };
  const items = () => browser.inspectAll().items;
  const item = (pred: (i: ReturnType<Browser['inspectAll']>['items'][number]) => boolean) => items().find(pred);
  const viewOf = (id: string): FakeView => {
    const v = browser.viewOf(id) as FakeView | null;
    assert.ok(v, `no live page for ${id}`);
    return v;
  };
  // Opens a tab at an address in the space in front and returns its id.
  const open = async (url: string): Promise<string> => {
    const before = new Set(items().map((i) => i.id));
    await run({ type: 'new-tab', url });
    const made = items().find((i) => !before.has(i.id) && i.kind === 'tab');
    assert.ok(made, `no tab was made for ${url}`);
    return made.id;
  };
  // Pairs an agent on another machine, as remote warp does once its helper has shown its key.
  const pair = (agent: string): void => {
    assert.equal(browser.setPairing(agent, { fingerprint: `fp-${agent}`, pairedAt: now }), null);
  };
  const start = async (): Promise<void> => {
    browser.start();
    await run({ type: 'stage', rect: STAGE });
  };
  return { browser, engine, cfg, state, logs, confirms, menus, activity, events, run, pass, settle, items, item, viewOf, open, pair, start, advance: (ms: number) => (now += ms), now: () => now };
}

export type AgentHarness = ReturnType<typeof agentHarness>;

type Reply = { id?: number; method?: string; params?: any; result?: any; error?: { code: number; message: string }; sessionId?: string };

// The same, with the agent bridge on top and clients that speak CDP to it through a pipe.
export function bridgeHarness(options: Parameters<typeof agentHarness>[0] = {}) {
  const h = agentHarness(options);
  const bridge = new AgentBridge({
    host: h.browser,
    engine: h.engine,
    version: () => ({ product: 'Bulkhead/0.1.0 Chrome/156.0.0.0', userAgent: 'Mozilla/5.0 (test)', jsVersion: '15.6' }),
    log: (source, message) => h.logs.push(`[${source}] ${message}`),
    now: h.now,
  });
  const mcp = new McpServer({ bridge, host: h.browser, version: '0.1.0', log: (source, message) => h.logs.push(`[${source}] ${message}`), now: h.now });
  const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

  // A client of one agent's. `remote` says how the transport knew it: on this Mac, or by its
  // pinned key from another machine.
  const client = (agent: string, remote = false) => {
    const got: Reply[] = [];
    // What the client saw happen, in order, with what a test wants to know at each moment.
    const watch: ((message: Reply) => void)[] = [];
    let closedFor: string | null = null;
    const handle = bridge.connectCdp(
      agent,
      {
        send: (text) => {
          const message = JSON.parse(text) as Reply;
          got.push(message);
          for (const w of watch) w(message);
        },
        close: (reason) => void (closedFor = reason),
      },
      { remote, how: remote ? 'remote warp' : 'CDP' },
    );
    let seq = 0;
    const post = (method: string, params: Record<string, unknown> = {}, sessionId?: string): number => {
      const id = ++seq;
      assert.ok(handle, `${agent} couldn't connect`);
      handle.receive(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return id;
    };
    const reply = async (id: number): Promise<Reply> => {
      for (let i = 0; i < 400; i++) {
        const found = got.find((m) => m.id === id);
        if (found) return found;
        await turn();
        await h.browser.settle();
      }
      throw new Error(`no reply to command ${id}`);
    };
    const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Reply> => reply(post(method, params, sessionId));
    const events = (method?: string): Reply[] => got.filter((m) => m.id === undefined && (!method || m.method === method));
    // Attaches to the page behind an item and returns the session.
    const attach = async (item: string): Promise<string> => {
      const targetId = (h.browser.viewOf(item) as FakeView).targetId;
      const out = await send('Target.attachToTarget', { targetId, flatten: true });
      assert.ok(out.result?.sessionId, `couldn't attach to ${item}: ${out.error?.message}`);
      return out.result.sessionId as string;
    };
    return { handle, got, watch, post, reply, send, events, attach, raw: (text: string) => handle?.receive(text), close: () => handle?.close(), closedFor: () => closedFor };
  };
  return { ...h, bridge, mcp, client, turn };
}

export type BridgeHarness = ReturnType<typeof bridgeHarness>;
