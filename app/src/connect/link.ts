// The helper's connection to Bulkhead: pairing, once, and then the pinned connection that
// carries an agent's CDP and MCP for as long as something is lent to it.
//
// The rules kept here:
// - Nothing is sent to anything that hasn't shown the certificate this helper expects. At
//   pairing that is the certificate whose fingerprint is in the code, compared before the
//   secret is sent. Afterwards it is the certificate saved at pairing: it is the only
//   authority the TLS layer is given, and it is compared again by hand, byte for byte, before
//   a word is said. (What the handshake itself shows the other side is this helper's
//   certificate, which is no secret: only its key proves anything, and that never leaves.)
// - This helper never says which agent it is. Bulkhead knows that from its certificate.
// - It keeps trying, a few seconds apart. Most tries find nothing listening, because nothing
//   is lent; that is how it is meant to be.
//
// Node only: no Electron.

import tls from 'node:tls';
import { decodePairingCode } from '../core/pairing.ts';
import { FrameReader, MAX_FRAME, encodeFrame, type Frame } from '../link/frames.ts';
import { createIdentity, fingerprintOf, samePin, type TlsIdentity } from '../link/identity.ts';
import { LINK_PROTOCOL, PING_MS, QUIET_MS } from '../link/protocol.ts';

const MAX_BUFFERED = 256 * 1024 * 1024;
const NOT_THERE = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN', 'ENOTFOUND', 'EADDRNOTAVAIL', 'EAI_AGAIN', 'EPIPE']);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/* ---------- pairing ---------- */

export type Paired = {
  // This helper's new key and certificate.
  identity: TlsIdentity;
  // Bulkhead's certificate, whole, as it was shown and checked against the code's pin.
  bulkhead: string;
  host: string;
  port: number;
  // The name Bulkhead knows this agent by.
  agent: string;
};

// Uses a pairing code, once. A new key is made for every pairing, so a key is never one that
// Bulkhead has seen before. Rejects, with words for the person who ran it, when it didn't work.
// `host` and `port`: where to reach Bulkhead, when that isn't the address the code names (it
// listens on more than one network, and this machine is on another of them). Who answers is
// still checked against the code's pin, so a different address can't mean a different Bulkhead.
export async function pair(codeText: string, options: { timeoutMs?: number; host?: string; port?: number } = {}): Promise<Paired> {
  const code = decodePairingCode(codeText);
  const identity = createIdentity('bulkhead-connect');
  const host = options.host ?? code.host;
  const port = options.port ?? code.port;
  const where = `${host}:${port}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      key: identity.key,
      cert: identity.cert,
      // Bulkhead's certificate is self-signed, so no authority can vouch for it. It is checked
      // against the code's pin below, and nothing is sent until it matches.
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: [LINK_PROTOCOL],
    });
    const done = (error: Error | null, value?: Paired): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => done(new Error(`Bulkhead at ${where} didn't answer in time. Is this machine on the same network as it, and is the code less than 90 seconds old?`)), options.timeoutMs ?? 15_000);
    const reader = new FrameReader(4096);
    socket.on('error', (e: NodeJS.ErrnoException) => done(new Error(NOT_THERE.has(e.code ?? '') ? `Nothing answered at ${where} (${e.code}). The code may have run out (codes last 90 seconds), or this machine can't reach Bulkhead's.` : `Connecting to ${where} failed: ${e.message}`)));
    socket.once('secureConnect', () => {
      const shown = socket.getPeerX509Certificate();
      if (!shown || !samePin(fingerprintOf(shown.raw), code.fingerprint) || socket.getProtocol() !== 'TLSv1.3' || socket.alpnProtocol !== LINK_PROTOCOL) {
        return done(new Error(`What answered at ${where} isn't the Bulkhead that made this code: its certificate doesn't match the code's. Nothing was sent to it.`));
      }
      const bulkhead = shown.toString();
      socket.on('data', (chunk: Buffer) => {
        let frames: Frame[];
        try {
          frames = reader.push(chunk);
        } catch {
          return done(new Error("Bulkhead's answer made no sense."));
        }
        const f = frames[0];
        if (!f) return;
        if (f.t === 'paired' && typeof f.agent === 'string') return done(null, { identity, bulkhead, host, port, agent: f.agent.slice(0, 200) });
        done(new Error(f.t === 'refused' && typeof f.why === 'string' ? `Bulkhead refused to pair: ${f.why.slice(0, 300)}` : "Bulkhead's answer made no sense."));
      });
      socket.write(encodeFrame({ t: 'pair', secret: code.secret }));
    });
    socket.on('close', () => done(new Error("Bulkhead didn't accept the code. It may have been used already, be more than 90 seconds old, or have been cancelled; make a new one in Bulkhead.")));
  });
}

/* ---------- the connection ---------- */

export type LinkOptions = {
  host: string;
  port: number;
  // This helper's key and certificate, and Bulkhead's certificate, as saved at pairing.
  key: string;
  cert: string;
  bulkhead: string;
  log: (message: string) => void;
  onUp?: (agent: string) => void;
  onDown?: (why: string) => void;
  now?: () => number;
  // How long between tries...
  retryMs?: number;
  // ...after finding out that Bulkhead doesn't know this helper's key...
  strangerMs?: number;
  // ...and after finding something there that isn't the Bulkhead it was paired with.
  wrongMs?: number;
  connectMs?: number;
  pingMs?: number;
  quietMs?: number;
  strangerAfterMs?: number;
};

export type McpAnswer = { status: number; body?: unknown; session?: string };
export type CdpChannel = { send(text: string): void; close(): void };
type CdpEnd = { message(text: string): void; closed(why: string): void };

// Held open this long and then hung up on without a word: Bulkhead was waiting for a pairing
// secret, which it only does for a key it doesn't know. (A key it knows is let in or hung up
// on at once.)
const STRANGER_AFTER_MS = 2000;

export class Link {
  private readonly o: LinkOptions;
  private readonly pin: string;
  private socket: tls.TLSSocket | null = null;
  private live = false;
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;
  private said = '';
  private agentName = '';
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (f: Frame | null) => void; timer: NodeJS.Timeout }>();
  private readonly channels = new Map<number, CdpEnd>();
  // Counts the connections there have been. What Bulkhead knew of an earlier one is gone.
  epoch = 0;

  constructor(options: LinkOptions) {
    this.o = options;
    this.pin = fingerprintOf(options.bulkhead);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  // Says how things stand, once each time that changes.
  private say(key: string, message: string): void {
    if (this.said === key) return;
    this.said = key;
    this.o.log(message);
  }

  // Whether Bulkhead has let this helper in: something is lent to its agent.
  get up(): boolean {
    return this.live;
  }

  get agent(): string {
    return this.agentName;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.socket?.destroy();
  }

  private attempt(): void {
    if (this.stopped || this.socket) return;
    const where = `${this.o.host}:${this.o.port}`;
    let error: NodeJS.ErrnoException | null = null;
    let secureAt = 0;
    let wrong = false;
    let bye = '';
    let heard = this.now();
    let ping: NodeJS.Timeout | null = null;
    const reader = new FrameReader(MAX_FRAME);
    const socket = tls.connect({
      host: this.o.host,
      port: this.o.port,
      key: this.o.key,
      cert: this.o.cert,
      // The one certificate this helper was paired with is the only authority there is, so
      // the connection is dropped on any other before anything is sent over it.
      ca: [this.o.bulkhead],
      rejectUnauthorized: true,
      // It is pinned whole. The name it carries says nothing.
      checkServerIdentity: () => undefined,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: [LINK_PROTOCOL],
    });
    this.socket = socket;
    const connect = setTimeout(() => socket.destroy(), this.o.connectMs ?? 10_000);
    socket.on('error', (e: NodeJS.ErrnoException) => (error = e));
    socket.once('secureConnect', () => {
      // The same check again, by hand: the certificate shown is the pinned one, byte for byte.
      const shown = socket.getPeerX509Certificate()?.raw;
      if (!shown || !samePin(fingerprintOf(shown), this.pin) || socket.getProtocol() !== 'TLSv1.3' || socket.alpnProtocol !== LINK_PROTOCOL) {
        wrong = true;
        return void socket.destroy();
      }
      secureAt = this.now();
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15_000);
      socket.on('data', (chunk: Buffer) => {
        heard = this.now();
        let frames: Frame[];
        try {
          frames = reader.push(chunk);
        } catch {
          bye = 'it sent something that made no sense';
          return void socket.destroy();
        }
        for (const f of frames) {
          if (!this.live) {
            // The first thing Bulkhead says to a helper it lets in, and the only thing it says
            // before anything else.
            if (f.t !== 'hello') continue;
            clearTimeout(connect);
            this.live = true;
            this.epoch += 1;
            this.agentName = typeof f.agent === 'string' ? f.agent.slice(0, 200) : '';
            this.say('up', `connected to Bulkhead at ${where}${this.agentName ? ` as ${this.agentName}` : ''}: something is lent to this agent`);
            ping = setInterval(() => {
              if (this.now() - heard >= (this.o.quietMs ?? QUIET_MS)) {
                bye = 'nothing was heard from Bulkhead';
                return void socket.destroy();
              }
              this.write({ t: 'ping' });
            }, this.o.pingMs ?? PING_MS);
            this.o.onUp?.(this.agentName);
            continue;
          }
          if (f.t === 'bye') bye = typeof f.why === 'string' ? f.why.slice(0, 300) : '';
          else this.onFrame(f);
        }
      });
    });
    socket.on('close', () => {
      clearTimeout(connect);
      if (ping) clearInterval(ping);
      this.socket = null;
      let wait = this.o.retryMs ?? 3000;
      if (this.live) {
        this.live = false;
        const why = bye || 'the connection closed';
        this.say('down', `disconnected from Bulkhead: ${why}`);
        for (const [, w] of this.waiting) {
          clearTimeout(w.timer);
          w.resolve(null);
        }
        this.waiting.clear();
        const channels = [...this.channels.values()];
        this.channels.clear();
        for (const c of channels) c.closed(`Bulkhead: ${why}`);
        this.o.onDown?.(why);
      } else if (wrong || (error && !secureAt && !NOT_THERE.has(error.code ?? ''))) {
        // Something answered, and it isn't the Bulkhead this helper was paired with. Nothing
        // was sent to it.
        const clock = error?.code === 'CERT_NOT_YET_VALID' || error?.code === 'CERT_HAS_EXPIRED';
        this.say(`wrong ${error?.code ?? ''}`, clock ? `Bulkhead's certificate at ${where} isn't valid at this machine's date (${error?.code}): check the clock here` : `what answers at ${where} isn't the Bulkhead this helper was paired with${error ? ` (${error.code ?? error.message})` : ''}. Nothing was sent to it. If Bulkhead was set up again, pair again`);
        wait = this.o.wrongMs ?? 30_000;
      } else if (secureAt && this.now() - secureAt >= (this.o.strangerAfterMs ?? STRANGER_AFTER_MS)) {
        this.say('stranger', `Bulkhead at ${where} doesn't know this helper's key: the agent may have been unpaired, or paired again from somewhere else. Pair again with a new code, or stop this helper`);
        wait = this.o.strangerMs ?? 20_000;
      } else if (secureAt) {
        this.say('early', `Bulkhead at ${where} is there, and nothing is lent to this agent: waiting`);
      } else {
        this.say('nothing', `nothing is listening at ${where}, which is how it is while nothing is lent: waiting`);
      }
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.attempt();
      }, wait);
    });
  }

  private write(frame: Frame): boolean {
    const socket = this.socket;
    if (!socket || !this.live) return false;
    if (socket.writableLength > MAX_BUFFERED) {
      socket.destroy();
      return false;
    }
    try {
      socket.write(encodeFrame(frame));
      return true;
    } catch {
      return false;
    }
  }

  private onFrame(f: Frame): void {
    switch (f.t) {
      case 'cdp': {
        const c = typeof f.c === 'number' ? this.channels.get(f.c) : undefined;
        if (c && typeof f.d === 'string') c.message(f.d);
        return;
      }
      case 'cdp.close': {
        const c = typeof f.c === 'number' ? this.channels.get(f.c) : undefined;
        if (!c) return;
        this.channels.delete(f.c as number);
        c.closed(typeof f.why === 'string' ? f.why.slice(0, 300) : 'Bulkhead closed it');
        return;
      }
      case 'mcp':
      case 'list':
      case 'version': {
        const w = typeof f.r === 'number' ? this.waiting.get(f.r) : undefined;
        if (!w) return;
        this.waiting.delete(f.r as number);
        clearTimeout(w.timer);
        w.resolve(f);
        return;
      }
      default:
        return;
    }
  }

  // Asks Bulkhead something and waits for its answer. Null when there is no connection, when
  // it drops first, or when no answer comes in time.
  private ask(frame: Frame, timeoutMs: number): Promise<Frame | null> {
    const r = this.next++;
    if (!this.write({ ...frame, r })) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(r);
        resolve(null);
      }, timeoutMs);
      this.waiting.set(r, { resolve, timer });
    });
  }

  /* ---------- what the helper's own endpoints use ---------- */

  // A CDP client of the helper's, carried to Bulkhead. Null when nothing is lent.
  openCdp(end: CdpEnd): CdpChannel | null {
    if (!this.live) return null;
    const c = this.next++;
    if (!this.write({ t: 'cdp.open', c })) return null;
    this.channels.set(c, end);
    return {
      send: (text) => {
        if (this.channels.get(c) === end) this.write({ t: 'cdp', c, d: text });
      },
      close: () => {
        if (this.channels.get(c) !== end) return;
        this.channels.delete(c);
        this.write({ t: 'cdp.close', c });
      },
    };
  }

  // One MCP request body, in a conversation Bulkhead knows (or none yet, to start one).
  async mcp(session: string | undefined, body: unknown): Promise<McpAnswer | null> {
    const f = await this.ask({ t: 'mcp', ...(session ? { s: session } : {}), b: body }, 120_000);
    if (!f || typeof f.status !== 'number') return null;
    return { status: f.status, ...(f.body !== undefined ? { body: f.body } : {}), ...(typeof f.session === 'string' ? { session: f.session } : {}) };
  }

  mcpEnd(session: string): void {
    void this.ask({ t: 'mcp.end', s: session }, 5000);
  }

  async list(): Promise<unknown[]> {
    const f = await this.ask({ t: 'list' }, 10_000);
    return f && Array.isArray(f.pages) ? f.pages : [];
  }

  async version(): Promise<Record<string, unknown> | null> {
    const f = await this.ask({ t: 'version' }, 10_000);
    return f && isObject(f.version) ? f.version : null;
  }
}
