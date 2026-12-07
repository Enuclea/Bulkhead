// Remote warp on the fake engine, over real TLS sockets on 127.0.0.1: Bulkhead's listener on
// one side, and on the other either the real helper or a bare TLS client that can be as
// ill-behaved as a test needs.

import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { RemoteWarp, type RemoteDeps } from '../../src/agent/remote.ts';
import type { Present } from '../../src/core/listen.ts';
import { FrameReader, encodeFrame, type Frame } from '../../src/link/frames.ts';
import { createIdentity, type TlsIdentity } from '../../src/link/identity.ts';
import { LINK_PROTOCOL } from '../../src/link/protocol.ts';
import { bridgeHarness } from './agent-harness.ts';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

// A port nothing is using right now, for a listener that has to come back at the same place.
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

// Whether this machine lets a test listen on an address (its IPv6 loopback, for a second
// address beside 127.0.0.1).
export function canListen(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(0, host, () => s.close(() => resolve(true)));
  });
}

export function canConnect(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

export function remoteHarness(options: Parameters<typeof bridgeHarness>[0] & { remote?: Partial<RemoteDeps> } = {}) {
  const h = bridgeHarness(options);
  const identity = createIdentity('Bulkhead');
  const notices: string[] = [];
  // The networks this Mac is taken to be on. A test has only loopback addresses to listen on,
  // so 127.0.0.1 stands for this Mac's address on a Tailscale network: one MCP listens on as
  // it comes. A test changes the list to be on other networks, or on none.
  const networks: { list: Present[] } = { list: [{ network: 'tailscale', address: '127.0.0.1', name: 'utun9' }] };
  const remote = new RemoteWarp({
    bridge: h.bridge,
    mcp: h.mcp,
    host: h.browser,
    identity: () => identity,
    networks: () => networks.list,
    port: 0,
    log: (source, message) => h.logs.push(`[${source}] ${message}`),
    notice: (text) => notices.push(text),
    now: h.now,
    pairWaitMs: 400,
    ...options.remote,
  });
  // Pairs an agent with a key of its own, as a helper that had used a code would be.
  const key = (agent: string): TlsIdentity => {
    const id = createIdentity('bulkhead-connect');
    assert.equal(h.browser.setPairing(agent, { fingerprint: id.fingerprint, pairedAt: h.now() }), null);
    return id;
  };
  const port = (): number => {
    const at = remote.listening();
    assert.ok(at, 'nothing is listening');
    return at.port;
  };
  // Opens a tab of yours and lends it.
  const lend = async (agent: string, url: string, extra: Record<string, unknown> = {}): Promise<string> => {
    const id = await h.open(url);
    await h.run({ type: 'warp', what: 'tab', id, agent, ...extra } as Parameters<typeof h.run>[0]);
    await remote.sync();
    return id;
  };
  const refusals = (): string[] => h.logs.filter((l) => l.startsWith('[remote] refused a connection'));
  return { ...h, remote, identity, notices, networks, key, port, lend, refusals };
}

export type RemoteHarness = ReturnType<typeof remoteHarness>;

export type Door = {
  frames: Frame[];
  // True once TLS is up; false when the connection ended before that.
  secure: Promise<boolean>;
  closed: Promise<void>;
  isClosed: () => boolean;
  // How many bytes Bulkhead sent, after the handshake.
  bytes: () => number;
  send: (frame: Frame) => void;
  raw: (bytes: Buffer) => void;
  end: () => void;
  wait: (t: string, from?: number) => Promise<Frame>;
  // The TLS sessions Bulkhead offered to be picked up again later, and whether this
  // connection picked one up.
  sessions: () => Buffer[];
  reused: () => boolean;
};

// A bare TLS client at Bulkhead's door. It trusts whatever answers, shows the certificate it
// is given (or none), and can say anything.
export function door(port: number, id: TlsIdentity | null, o: { alpn?: string[] | null; version?: tls.SecureVersion; first?: Buffer; session?: Buffer; host?: string } = {}): Door {
  const frames: Frame[] = [];
  const sessions: Buffer[] = [];
  let bytes = 0;
  let closed = false;
  let reused = false;
  const reader = new FrameReader();
  const socket = tls.connect({
    host: o.host ?? '127.0.0.1',
    port,
    ...(id ? { key: id.key, cert: id.cert } : {}),
    rejectUnauthorized: false,
    ...(o.alpn === null ? {} : { ALPNProtocols: o.alpn ?? [LINK_PROTOCOL] }),
    ...(o.version ? { minVersion: o.version, maxVersion: o.version } : {}),
    ...(o.session ? { session: o.session } : {}),
  });
  socket.on('error', () => {});
  socket.on('session', (s: Buffer) => sessions.push(s));
  socket.once('secureConnect', () => (reused = socket.isSessionReused()));
  const secure = new Promise<boolean>((resolve) => {
    socket.once('secureConnect', () => {
      if (o.first) socket.write(o.first);
      resolve(true);
    });
    socket.once('close', () => resolve(false));
  });
  const closedP = new Promise<void>((resolve) =>
    socket.once('close', () => {
      closed = true;
      resolve();
    }),
  );
  socket.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    try {
      frames.push(...reader.push(chunk));
    } catch {}
  });
  return {
    frames,
    secure,
    // Waiting for a connection to close never waits for ever: one that should have been
    // closed and wasn't is a failure, not a test that hangs.
    get closed() {
      return Promise.race([
        closedP,
        new Promise<void>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('the connection was still open after 5 seconds')), 5000);
          void closedP.then(() => clearTimeout(timer));
        }),
      ]);
    },
    isClosed: () => closed,
    bytes: () => bytes,
    send: (frame) => void socket.write(encodeFrame(frame)),
    raw: (b) => void socket.write(b),
    end: () => socket.destroy(),
    wait: async (t, from = 0) => {
      let found: Frame | undefined;
      await until(() => Boolean((found = frames.slice(from).find((f) => f.t === t))), `a "${t}" message`);
      return found!;
    },
    sessions: () => sessions,
    reused: () => reused,
  };
}

// A CDP client on one channel of a door that Bulkhead has let in.
export function cdpOver(d: Door, c: number) {
  let seq = 0;
  d.send({ t: 'cdp.open', c });
  const messages = (): any[] => d.frames.filter((f) => f.t === 'cdp' && f.c === c).map((f) => JSON.parse(f.d as string));
  const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
    const id = ++seq;
    d.send({ t: 'cdp', c, d: JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) });
    let found: any;
    await until(() => Boolean((found = messages().find((m) => m.id === id))), `the answer to ${method}`);
    return found;
  };
  return { send, messages, events: (method: string): any[] => messages().filter((m) => m.id === undefined && m.method === method) };
}

// One MCP request over a door, and its answer.
let asked = 1000;
export async function mcpOver(d: Door, session: string | undefined, body: unknown): Promise<Frame> {
  const r = ++asked;
  d.send({ t: 'mcp', r, ...(session ? { s: session } : {}), b: body });
  let found: Frame | undefined;
  await until(() => Boolean((found = d.frames.find((f) => f.t === 'mcp' && f.r === r))), 'the answer to an MCP request');
  return found!;
}
