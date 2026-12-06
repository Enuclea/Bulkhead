// Where agents connect, started with the app: the bridge between an agent and the pages in its
// hands, the MCP tools, the listener for agents on this Mac and the one for agents on other
// machines, and the kill switch's key. Also what the menus need that only the main process can
// do: show a token or a pairing code once, and write a file where you say.
//
// Nothing here decides what an agent may reach. The product logic does (browser/browser.ts),
// asked again by the bridge for every command; this file only starts things and stops them.

import { app, clipboard, dialog, globalShortcut, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentBridge } from '../agent/bridge.ts';
import { LOCAL_PORT, LocalListener, type TokenStore } from '../agent/local.ts';
import { McpServer } from '../agent/mcp.ts';
import { REMOTE_PORT, RemoteWarp } from '../agent/remote.ts';
import type { Browser } from '../browser/browser.ts';
import type { BuildInfo } from '../browser/shell-state.ts';
import type { StateStore } from '../browser/state.ts';
import { LISTEN_NETWORKS, NETWORK_LABELS, presentNetworks, type ListenNetwork, type Present } from '../core/listen.ts';
import type { ElectronEngine } from '../engine-electron/engine.ts';
import { loadOrCreateIdentity, type TlsIdentity } from '../link/identity.ts';

// Command-period is the Mac's "stop". With Control and Option it is nothing else's, as far as
// is known; macOS says when another app already holds it.
export const KILL_SWITCH = 'Control+Alt+Command+.';
export const KILL_SWITCH_KEYS = '⌃⌥⌘.';

export type AgentServicesDeps = {
  browser: Browser;
  engine: ElectronEngine;
  state: StateStore;
  build: BuildInfo;
  userData: string;
  window: () => BrowserWindow | null;
  log: (source: string, message: string) => void;
  // No dialogs and no system-wide shortcut: a test must not put a box on the screen of whoever
  // is at the Mac, or take a key from every app on it.
  quiet: boolean;
  // A test's own ports, and its own account of the networks this Mac is on (null: the real
  // ones). Never set outside the test bundle.
  localPort?: number;
  remotePort?: number;
  networks?: () => Present[] | null;
  remoteTimes?: { ttlMs?: number; pairWaitMs?: number; quietMs?: number };
  // Told when where Bulkhead listens, or could listen, has changed: the menus show it.
  changed?: () => void;
};

export type AgentServices = Awaited<ReturnType<typeof startAgents>>;

// MCP as it is set and as it is at this moment, for the menus: each network, whether it is
// chosen, this Mac's addresses on it, and whether Bulkhead is listening there now.
export type McpStatus = {
  on: boolean;
  networks: { id: ListenNetwork; label: string; chosen: boolean; addresses: string[]; listening: boolean }[];
  // Everywhere something is listening now, in words.
  listening: string[];
};

// The name a helper's saved pairing goes by on the agent's machine, from the agent's name.
function helperName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'default';
}

export async function startAgents(deps: AgentServicesDeps) {
  const { browser, state, log } = deps;
  const say = (message: string): void => log('agents', message);

  const bridge = new AgentBridge({
    host: browser,
    engine: deps.engine,
    version: () => ({ product: `Bulkhead/${deps.build.version} Chrome/${process.versions.chrome}`, userAgent: app.userAgentFallback, jsVersion: process.versions.v8 }),
    log,
  });
  const mcp = new McpServer({ bridge, host: browser, version: deps.build.version, log });

  // A token is kept as a salted hash and is on the disk before anything is told it exists; one
  // that is taken away is off the disk before this returns.
  const tokens: TokenStore = {
    all: () => state.data.tokens,
    set: (agent, token) => {
      const saved = (state.data.tokens ??= {});
      if (token) saved[agent] = token;
      else delete saved[agent];
      state.touch();
      state.flush();
    },
  };
  const changed = (): void => deps.changed?.();
  const local = new LocalListener({ bridge, mcp, host: browser, tokens, port: deps.localPort, log, onChange: changed });

  // The networks this Mac is on, as MCP's settings name them. They are read from the system
  // at most once a second (the menus ask often); what MCP is set to is never kept like this.
  let read: { at: number; list: Present[] } | null = null;
  const present = (): Present[] => {
    const told = deps.networks?.();
    if (told) return told;
    const now = Date.now();
    if (!read || now < read.at || now - read.at >= 1000) read = { at: now, list: presentNetworks(os.networkInterfaces()) };
    return read.list;
  };

  // Bulkhead's own key for remote warp, made the first time it is needed. A helper pins it when
  // it pairs, so a new one would mean pairing every helper again.
  let identity: TlsIdentity | null = null;
  const remote = new RemoteWarp({
    bridge,
    mcp,
    host: browser,
    identity: () => (identity ??= loadOrCreateIdentity(path.join(deps.userData, 'remote-identity.json'), 'Bulkhead')),
    networks: present,
    port: deps.remotePort,
    log,
    notice: (text) => browser.tell(text),
    onChange: changed,
    ...deps.remoteTimes,
  });

  await local.sync();
  await remote.sync();
  // Quiet connections end, conversations nobody carries on end, codes run out, and the
  // listeners for other machines follow the networks this Mac is on. The menus are told when
  // those change.
  let networksWere = JSON.stringify(present());
  const timer = setInterval(() => {
    remote.tick();
    mcp.tick();
    const networksAre = JSON.stringify(present());
    if (networksAre === networksWere) return;
    networksWere = networksAre;
    changed();
  }, 1000);
  timer.unref();

  // The kill switch works when Bulkhead isn't the app in front, so its key is the whole Mac's.
  let registered = false;
  if (!deps.quiet) {
    try {
      registered = globalShortcut.register(KILL_SWITCH, () => {
        say(`the kill switch (${KILL_SWITCH_KEYS})`);
        browser.killSwitch();
      });
    } catch (e) {
      say(`the kill switch's key couldn't be registered: ${(e as Error).message}`);
    }
    if (registered) say(`the kill switch is on ${KILL_SWITCH_KEYS}, in every app`);
    else {
      say(`${KILL_SWITCH_KEYS} is held by another app: the kill switch works from the Agents menu only`);
      if (browser.agentList().length) browser.tell(`Another app already uses ${KILL_SWITCH_KEYS}, so the kill switch works only from Bulkhead's Agents menu until that app lets go of it.`);
    }
  }

  const win = (): BrowserWindow | null => {
    const w = deps.window();
    return w && !w.isDestroyed() ? w : null;
  };
  const box = (options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> => {
    const w = win();
    return w ? dialog.showMessageBox(w, options) : dialog.showMessageBox(options);
  };
  const nameOf = (agent: string): string => browser.agentList().find((a) => a.id === agent)?.name ?? agent;
  const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  return {
    bridge,
    mcp,
    local,
    remote,
    killSwitch: { keys: KILL_SWITCH_KEYS, accelerator: KILL_SWITCH, registered },
    ports: { local: deps.localPort ?? LOCAL_PORT, remote: deps.remotePort ?? REMOTE_PORT },
    hasToken: (agent: string): boolean => Boolean(state.data.tokens?.[agent]),

    mcpStatus(): McpStatus {
      const settings = browser.mcp();
      const here = present();
      const open = remote.listeningOn();
      const at = local.address();
      return {
        on: settings.on,
        networks: LISTEN_NETWORKS.map((id) => ({
          id,
          label: NETWORK_LABELS[id],
          chosen: settings.listenOn.includes(id),
          addresses: id === 'this_mac' ? ['127.0.0.1'] : here.filter((p) => p.network === id).map((p) => p.address),
          listening: id === 'this_mac' ? Boolean(at) : open.some((d) => d.network === id),
        })),
        listening: [...(at ? [`${at.host}:${at.port} (${NETWORK_LABELS.this_mac})`] : []), ...open.map((d) => `${d.host}:${d.port} (${NETWORK_LABELS[d.network]})`)],
      };
    },

    // A new token for an agent on this Mac, shown once. The one before stops working at once.
    async newToken(agent: string): Promise<void> {
      const minted = await local.mint(agent);
      if ('refused' in minted) return browser.tell(`No token was made: ${minted.refused}.`);
      say(`a new token for ${nameOf(agent)}; its earlier one no longer works`);
      if (deps.quiet) return;
      const mcpCommand = `claude mcp add --transport http bulkhead ${minted.mcp} --header "Authorization: Bearer ${minted.token}"`;
      for (;;) {
        const r = await box({
          type: 'info',
          message: `A new token for ${nameOf(agent)}`,
          detail: `Any token ${nameOf(agent)} had before stopped working just now. This one is shown once: Bulkhead keeps only what it needs to recognise it.\n\nMCP, for Claude Code:\n${mcpCommand}\n\nCDP, for Playwright and the like:\n${minted.cdp}\n\nWith it, ${nameOf(agent)} reaches its own tabs and what you lend it, and nothing else.`,
          buttons: ['Copy MCP Command', 'Copy CDP Address', 'Done'],
          defaultId: 0,
          cancelId: 2,
        });
        if (r.response === 0) clipboard.writeText(mcpCommand);
        else if (r.response === 1) clipboard.writeText(minted.cdp);
        else return;
      }
    },

    async revokeToken(agent: string): Promise<void> {
      await local.revoke(agent);
      say(`${nameOf(agent)}'s token was taken away`);
      browser.tell(`${nameOf(agent)}'s token no longer works. It can't connect until you give it a new one.`);
    },

    // A one-time code for an agent on another machine. Pairing lends nothing.
    async pair(agent: string): Promise<void> {
      const offer = await remote.pairingCode(agent);
      if ('refused' in offer) return browser.tell(`No pairing code was made: ${offer.refused}.`);
      say(`a pairing code for ${nameOf(agent)}, good until ${clock(offer.expiresAt)}`);
      if (deps.quiet) return;
      const where = browser.agentList().find((a) => a.id === agent)?.where ?? 'its machine';
      const command = `node bulkhead-connect.cjs pair ${offer.code} --name ${helperName(nameOf(agent))}`;
      // Bulkhead listens only on the networks chosen under MCP Listen On, and the code names
      // one address on one of them. A helper that reaches this Mac by another of them says so.
      const also = offer.also.length ? `\n\nBulkhead is also listening on ${offer.also.map((a) => `${a.host} (${a.network})`).join(' and ')}. A helper that reaches this Mac that way adds, for example, --bulkhead-host ${offer.also[0]!.host} to the command.` : '';
      const r = await box({
        type: 'info',
        message: `Pair ${nameOf(agent)} (${where})`,
        detail: `On ${where}, where the bulkhead-connect helper is, run:\n\n${command}\n\nThe code works once, for ${nameOf(agent)} only, and until ${clock(offer.expiresAt)}. It names this Mac as ${offer.host}:${offer.port}, its address on ${offer.network}.${also}\n\nPairing lends nothing. Until you warp something to ${nameOf(agent)} there is nothing for it to reach, and Bulkhead isn't listening.`,
        buttons: ['Copy Command', 'Cancel the Code'],
        defaultId: 0,
        cancelId: 1,
      });
      if (r.response === 0) clipboard.writeText(command);
      else remote.cancelCode(agent);
    },

    async unpair(agent: string): Promise<void> {
      if (!deps.quiet) {
        const r = await box({ type: 'warning', message: `Unpair ${nameOf(agent)}?`, detail: `Its key is forgotten at once and everything it holds comes back. Stop bulkhead-connect on its machine as well: left running, it keeps knocking and is turned away each time.`, buttons: ['Unpair', 'Cancel'], defaultId: 1, cancelId: 1 });
        if (r.response !== 0) return;
      }
      remote.cancelCode(agent);
      const no = browser.setPairing(agent, null);
      if (no) browser.tell(`Not unpaired: ${no}.`);
    },

    // The activity log as a file: everything, or what is about one space, as a client's audit
    // trail.
    async exportActivity(space?: string): Promise<void> {
      const w = win();
      if (deps.quiet || !w) return;
      const about = space ? `-${browser.spaceName(space).toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '';
      const r = await dialog.showSaveDialog(w, { title: 'Export Activity Log', defaultPath: `bulkhead-agent-activity${about}-${new Date().toISOString().slice(0, 10)}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] });
      if (r.canceled || !r.filePath) return;
      try {
        fs.writeFileSync(r.filePath, browser.activityCsv(space));
        say('the activity log was exported');
      } catch (e) {
        await box({ type: 'error', message: "The activity log couldn't be exported.", detail: (e as Error).message });
      }
    },

    // The helper for an agent's machine, as a file to take there. It needs only Node.
    async saveHelper(): Promise<void> {
      const w = win();
      if (deps.quiet || !w) return;
      const r = await dialog.showSaveDialog(w, { title: 'Save the bulkhead-connect Helper', defaultPath: 'bulkhead-connect.cjs', message: 'Copy it to the machine your agent runs on. It needs Node 20 or later, and nothing else.' });
      if (r.canceled || !r.filePath) return;
      try {
        fs.writeFileSync(r.filePath, fs.readFileSync(path.join(__dirname, 'bulkhead-connect.cjs')), { mode: 0o755 });
        fs.chmodSync(r.filePath, 0o755);
      } catch (e) {
        await box({ type: 'error', message: "The helper couldn't be saved.", detail: (e as Error).message });
      }
    },

    // Every connection of every agent ends, and nothing listens any more.
    async close(): Promise<void> {
      clearInterval(timer);
      if (registered) globalShortcut.unregister(KILL_SWITCH);
      await remote.close();
      await local.close();
      bridge.close();
    },
  };
}
