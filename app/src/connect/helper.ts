// The helper, put together: the pinned connection to Bulkhead, and the endpoints on this
// machine that an agent uses. One of these runs for each agent paired here.
//
// Node only: no Electron.

import { Link, pair, type LinkOptions } from './link.ts';
import { HelperMcp } from './mcp.ts';
import { HelperServer } from './server.ts';
import { DEFAULT_LISTEN, newToken, readState, writeState, type HelperState } from './state.ts';

export type Endpoints = { mcp: string; cdp: string; token: string };

export function endpoints(state: Pick<HelperState, 'listen' | 'token'>, port: number = state.listen): Endpoints {
  return { mcp: `http://127.0.0.1:${port}/mcp`, cdp: `http://127.0.0.1:${port}/agent/${state.token}`, token: state.token };
}

// Uses a pairing code and saves what came of it. A pairing made before under the same name is
// replaced only once the new one has worked; its token and port are kept, so what the agent
// was told about this machine stays true.
export async function pairAndSave(file: string, code: string, options: { listen?: number; now?: () => number; timeoutMs?: number; host?: string; port?: number } = {}): Promise<HelperState> {
  let before: HelperState | null = null;
  try {
    before = readState(file);
  } catch {
    // What is there can't be used. It is replaced.
  }
  const paired = await pair(code, { timeoutMs: options.timeoutMs, host: options.host, port: options.port });
  const state: HelperState = {
    v: 1,
    host: paired.host,
    port: paired.port,
    key: paired.identity.key,
    cert: paired.identity.cert,
    bulkhead: paired.bulkhead,
    agent: paired.agent,
    token: before?.token ?? newToken(),
    listen: options.listen ?? before?.listen ?? DEFAULT_LISTEN,
    pairedAt: (options.now ?? Date.now)(),
  };
  writeState(file, state);
  return state;
}

export type Running = { link: Link; server: HelperServer; mcp: HelperMcp; port: number; stop(): Promise<void> };

// Starts serving on this machine and starts trying to reach Bulkhead. Rejects when the local
// port can't be had.
export async function startHelper(
  state: HelperState,
  options: { log: (message: string) => void; version: string; host?: string; port?: number; listen?: number; link?: Partial<LinkOptions> },
): Promise<Running> {
  let name = state.agent;
  const link = new Link({
    host: options.host ?? state.host,
    port: options.port ?? state.port,
    key: state.key,
    cert: state.cert,
    bulkhead: state.bulkhead,
    log: options.log,
    ...options.link,
    onUp: (agent) => {
      if (agent) name = agent;
      options.link?.onUp?.(agent);
    },
  });
  const mcp = new HelperMcp({ link, agent: () => name, version: options.version });
  const server = new HelperServer({ link, mcp, token: state.token, port: options.listen ?? state.listen, log: options.log });
  const at = await server.listen();
  const tick = setInterval(() => mcp.tick(), 60_000);
  tick.unref();
  link.start();
  return {
    link,
    server,
    mcp,
    port: at.port,
    stop: async () => {
      clearInterval(tick);
      link.stop();
      await server.close();
    },
  };
}
