// Remote warp, Bulkhead's side: where an agent on another machine connects (decisions D7, D8).
//
// The rules kept here:
// - Nothing listens unless there is a reason to: a pairing code is waiting to be used, or an
//   agent on another machine holds something. When neither is so, the port is closed.
// - It listens only where MCP is set to (core/listen.ts, decision D22): on this Mac's
//   addresses on the networks chosen there, one listener for each address and never one on
//   all addresses. A network that isn't chosen is never listened on, and nothing stands in
//   for one that isn't there: no other network, and not this Mac's own loopback address. With
//   MCP off nothing listens at all. When a setting changes, whatever may no longer listen is
//   closed, and whoever was connected through it is disconnected, before the change has
//   finished being made.
// - Each listener speaks TLS 1.3 and asks every client for a certificate. Who a client is is
//   decided the moment the handshake ends, from its certificate's fingerprint alone, before
//   anything it sent is looked at:
//     a paired agent that holds something    is let in
//     a paired agent that holds nothing      is hung up on: nothing is read, nothing is said
//     anyone else, while a code is waiting   may send one small message, the code's secret
//     anyone else                            is hung up on, and counted
//   The handshake itself has proved that the client holds the certificate's key.
// - A pairing code is used once, works for 90 seconds, and Bulkhead keeps only its hash. It
//   pairs the agent it was made for: which agent is never the helper's to say.
// - Five failures within a minute cancel every unused code, and with nothing lent that closes
//   the listener.
// - A connection lasts while its agent is paired with that same key and holds something, and
//   while Bulkhead still listens where it came in. The product logic is asked again for
//   everything that arrives.
//
// What travels is length-prefixed JSON (link/frames.ts): CDP messages for the bridge, MCP
// requests for the MCP server. There is no HTTP and no WebSocket on this port.
//
// No Electron.

import { constants, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import type { SavedPairing } from '../browser/agents.ts';
import { LISTEN_NETWORKS, NETWORK_LABELS, barredBy, listed, listenPlan, presentNetworks, remoteBlocked, type Present, type RemoteNetwork } from '../core/listen.ts';
import { PAIRING_TTL_MS, SECRET_CHARS, encodePairingCode } from '../core/pairing.ts';
import { FrameError, FrameReader, MAX_FRAME, encodeFrame, type Frame } from '../link/frames.ts';
import { fingerprintOf, samePin, type TlsIdentity } from '../link/identity.ts';
import { LINK_PROTOCOL, PAIR_WAIT_MS, QUIET_MS } from '../link/protocol.ts';
import { MAX_LINKS, type AgentBridge, type CdpHandle } from './bridge.ts';
import type { BridgeHost } from './host.ts';
import type { McpServer } from './mcp.ts';

export const REMOTE_PORT = 9334;
// How a connection from another machine is named in the activity log.
export const HOW = 'remote warp';

// The one message a stranger may send while a pairing code waits: the secret, and little else.
const PAIR_FRAME_MAX = 1024;
const HANDSHAKE_MS = 10_000;
const MAX_STRANGERS = 8;
const MAX_CODES = 4;
const MAX_MCP_AT_ONCE = 16;
const MAX_BUFFERED = 256 * 1024 * 1024;
const MAX_CONNECTIONS = 64;
export const FAILURES = 5;
const FAILURE_WINDOW_MS = 60_000;
// One address may start this many connections in ten seconds. A helper tries every few seconds;
// more than this is a flood, and is dropped before any cryptography is done for it.
const ARRIVALS = 30;
const ARRIVAL_WINDOW_MS = 10_000;

export interface RemoteHost extends BridgeHost {
  // The agents on other machines that hold something right now.
  remoteHolders(): string[];
  pairing(agentId: string): SavedPairing | null;
  setPairing(agentId: string, pairing: SavedPairing | null): string | null;
}

export type RemoteDeps = {
  bridge: AgentBridge;
  mcp: McpServer;
  host: RemoteHost;
  // Bulkhead's key and certificate, made the first time they are needed.
  identity: () => TlsIdentity;
  // This Mac's addresses that could be listened on, each with the network it is on. Asked
  // each time it is decided where to listen. Left out, they are read from the system; only
  // the tests say otherwise.
  networks?: () => Present[];
  port?: number;
  log: (source: string, message: string) => void;
  // Something the person at the window should know.
  notice?: (text: string) => void;
  // Told when it starts or stops listening somewhere.
  onChange?: () => void;
  now?: () => number;
  ttlMs?: number;
  pairWaitMs?: number;
  quietMs?: number;
};

// A pairing code, and the address it names: `network` is what that address is on, and `also`
// is everywhere else Bulkhead is listening, for a helper that reaches this Mac another way.
export type PairingOffer = { code: string; expiresAt: number; host: string; port: number; network: string; also: { host: string; network: string }[] };

// One listener: one address of this Mac, on one of the networks MCP is set to listen on.
type Door = { host: string; port: number; network: RemoteNetwork; server: tls.Server; sockets: Set<Socket> };
// `host`: the address the code names, once it has been given out.
type Code = { agent: string; hash: Buffer; expiresAt: number; timer: NodeJS.Timeout; host: string | null };
type Conn = { agent: string; fingerprint: string; door: Door; socket: tls.TLSSocket; from: string; reader: FrameReader; channels: Map<number, CdpHandle>; mcp: number; heard: number; closed: boolean };

const sha256 = (text: string): Buffer => createHash('sha256').update(text).digest();
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export class RemoteWarp {
  private readonly deps: RemoteDeps;
  private readonly host: RemoteHost;
  private readonly codes = new Map<string, Code>();
  private readonly conns = new Set<Conn>();
  // The listeners that are open, by the address each is on.
  private readonly doors = new Map<string, Door>();
  // Those who may yet send a pairing secret, each with the way to stop waiting for it.
  private readonly strangers = new Map<tls.TLSSocket, { door: Door; forget: () => void }>();
  private readonly arrivals = new Map<string, number[]>();
  private readonly refusals = new Map<string, { since: number; n: number }>();
  private readonly said = new Map<string, number>();
  private work: Promise<void> = Promise.resolve();
  private failures: number[] = [];
  // The reason last given at the window for listening nowhere.
  private told: string | null = null;
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(deps: RemoteDeps) {
    this.deps = deps;
    this.host = deps.host;
    this.unsubscribe = deps.host.onAgentEvent((e) => {
      // The kill switch ends a pairing in progress too: afterwards nothing is listening. So
      // does turning MCP off, or leaving it no network to listen on.
      if (e.type === 'kill' || (e.type === 'listen' && barredBy(this.host.mcp(), true))) for (const agent of [...this.codes.keys()]) this.dropCode(agent);
      // MCP was turned off, or a network was taken off its list: what listened there is
      // closed, and whoever was connected through it is disconnected, before this returns.
      if (e.type === 'listen') this.conform();
      // Whatever changed, a connection whose agent no longer holds anything, or is no longer
      // paired with that key, ends here and now.
      this.enforce(e.type === 'kill' ? 'the kill switch' : null);
      void this.sync();
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(message: string): void {
    this.deps.log('remote', message);
  }

  // Says something to the log at most once a minute for each `key`.
  private logSometimes(key: string, message: string): void {
    const now = this.now();
    if (now - (this.said.get(key) ?? -Infinity) < 60_000) return;
    if (this.said.size > 200) this.said.clear();
    this.said.set(key, now);
    this.log(message);
  }

  /* ---------- what the window can ask ---------- */

  // Everywhere it is listening now, in the order the networks are listed in.
  listeningOn(): { host: string; port: number; network: RemoteNetwork }[] {
    return [...this.doors.values()].sort((a, b) => LISTEN_NETWORKS.indexOf(a.network) - LISTEN_NETWORKS.indexOf(b.network)).map((d) => ({ host: d.host, port: d.port, network: d.network }));
  }

  // The first of those: the address a pairing code names.
  listening(): { host: string; port: number } | null {
    const first = this.listeningOn()[0];
    return first ? { host: first.host, port: first.port } : null;
  }

  // The agents a pairing code is waiting for, with when each code stops working.
  waiting(): { agent: string; expiresAt: number }[] {
    return [...this.codes.values()].map((c) => ({ agent: c.agent, expiresAt: c.expiresAt }));
  }

  connected(): string[] {
    return [...new Set([...this.conns].map((c) => c.agent))];
  }

  // Makes the code to paste on an agent's machine. It works once, for a short while, and pairs
  // this agent and no other. The code is returned once; only its hash is kept.
  async pairingCode(agentId: string): Promise<PairingOffer | { refused: string }> {
    const agent = this.host.agentList().find((a) => a.id === agentId);
    if (!agent) return { refused: "that agent isn't in the config" };
    if (!agent.remote) return { refused: `${agent.name} is an agent on this Mac; it connects with a token, not by pairing` };
    if (this.closed) return { refused: 'Bulkhead is closing' };
    // Said before a code is made, with what to do about it: a code that nothing listens for
    // is no use, and Bulkhead never picks another network to listen on by itself.
    const blocked = this.allowed().why;
    if (blocked) return { refused: `Bulkhead can't listen for it: ${blocked}` };
    if (!this.codes.has(agentId) && this.codes.size >= MAX_CODES) return { refused: 'as many pairing codes are waiting as there may be; use one or let it run out first' };
    let identity: TlsIdentity;
    try {
      identity = this.deps.identity();
    } catch (e) {
      return { refused: `Bulkhead's key for remote warp couldn't be read or made: ${(e as Error).message}` };
    }
    // A new code takes the place of the one before it.
    this.dropCode(agentId);
    const secret = randomBytes(18).toString('base64url');
    const ttl = this.deps.ttlMs ?? PAIRING_TTL_MS;
    const expiresAt = this.now() + ttl;
    const timer = setTimeout(() => {
      if (this.codes.get(agentId)?.timer !== timer) return;
      this.dropCode(agentId);
      this.log(`the pairing code for ${agent.name} ran out unused`);
      void this.sync();
    }, ttl);
    timer.unref();
    const code: Code = { agent: agentId, hash: sha256(secret), expiresAt, timer, host: null };
    this.codes.set(agentId, code);
    // What failed before this code existed wasn't an attempt on it.
    this.failures = [];
    await this.sync();
    const open = this.listeningOn();
    const at = open[0];
    if (!at) {
      this.dropCode(agentId);
      // What MCP allowed a moment ago it may not allow now. Otherwise the port couldn't be had.
      const now = this.allowed().why;
      return { refused: now ? `Bulkhead can't listen for it: ${now}` : `Bulkhead can't listen for it on port ${this.deps.port ?? REMOTE_PORT}; something else may be using that port` };
    }
    // Cancelled while the listener was opening (the kill switch, MCP turned off, or the agent
    // left the config).
    if (this.codes.get(agentId) !== code) return { refused: 'the pairing was cancelled' };
    code.host = at.host;
    const network = NETWORK_LABELS[at.network];
    this.log(`a pairing code was made for ${agent.name}, for ${at.host} (${network}); it works once, for ${Math.round(ttl / 1000)} seconds`);
    return { code: encodePairingCode({ host: at.host, port: at.port, secret, fingerprint: identity.fingerprint }), expiresAt, host: at.host, port: at.port, network, also: open.slice(1).map((d) => ({ host: d.host, network: NETWORK_LABELS[d.network] })) };
  }

  cancelCode(agentId: string): void {
    if (this.dropCode(agentId)) void this.sync();
  }

  private dropCode(agentId: string): boolean {
    const code = this.codes.get(agentId);
    if (!code) return false;
    clearTimeout(code.timer);
    this.codes.delete(agentId);
    return true;
  }

  /* ---------- the listener ---------- */

  // Whether there is anyone to listen for at all.
  wanted(): boolean {
    return !this.closed && (this.codes.size > 0 || this.host.remoteHolders().length > 0);
  }

  // Where MCP lets it listen now: this Mac's addresses on the networks chosen, and when
  // there are none, why.
  private allowed(): { on: Present[]; why: string | null } {
    const settings = this.host.mcp();
    const present = this.deps.networks ? this.deps.networks() : presentNetworks(os.networkInterfaces());
    return { on: listenPlan(settings, present).remote, why: remoteBlocked(settings, present) };
  }

  // Where it should be listening now: nowhere unless there is someone to listen for, and
  // then wherever MCP lets it.
  private target(): { on: Present[]; why: string | null } {
    if (this.closed) return { on: [], why: 'Bulkhead is closing' };
    if (!this.wanted()) return { on: [], why: 'no pairing code is waiting and nothing is lent to an agent on another machine' };
    return this.allowed();
  }

  // Closes every listener that shouldn't be open now, with everyone connected through it.
  // Nothing is waited for: they are closed when this returns.
  private conform(): void {
    const { on, why } = this.target();
    for (const door of [...this.doors.values()]) {
      if (!on.some((at) => at.address === door.host)) this.shut(door, why ?? `${door.host} is no longer an address of this Mac that MCP listens on`);
    }
  }

  // Opens and closes listeners to match: none unless there is someone to listen for, and
  // then one on each address MCP lets it listen on.
  sync(): Promise<void> {
    this.work = this.work.then(async () => {
      this.conform();
      const { on, why } = this.target();
      for (const at of on) if (!this.doors.has(at.address)) await this.open(at);
      this.tell(why);
    });
    return this.work;
  }

  // Says at the window, once for each reason, that something is lent to an agent on another
  // machine and nothing can listen for it because of the networks this Mac is on. (That MCP
  // is off, or has no network chosen, is said where it is set and where things are lent.)
  private tell(why: string | null): void {
    const holders = this.closed ? [] : this.host.remoteHolders();
    if (!why || !holders.length || barredBy(this.host.mcp(), true)) {
      this.told = null;
      return;
    }
    if (this.told === why) return;
    this.told = why;
    const message = `Nothing is listening for ${listed(holders.map((a) => this.nameOf(a)))}: ${why}.`;
    this.log(message);
    this.deps.notice?.(message);
  }

  private open(at: Present): Promise<void> {
    return new Promise((resolve) => {
      let identity: TlsIdentity;
      try {
        identity = this.deps.identity();
      } catch (e) {
        this.logSometimes('identity', `can't listen: ${(e as Error).message}`);
        return resolve();
      }
      const host = at.address;
      const port = this.deps.port ?? REMOTE_PORT;
      const server = tls.createServer({
        key: identity.key,
        cert: identity.cert,
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        // Every client is asked for a certificate. They are self-signed, so there is no chain
        // to check: the handshake proves the client holds the certificate's key, and who that
        // makes it is decided in onSecure, by fingerprint, before anything it sent is looked at.
        requestCert: true,
        rejectUnauthorized: false,
        handshakeTimeout: HANDSHAKE_MS,
        // No picking up an earlier session: every connection shows its certificate again.
        secureOptions: constants.SSL_OP_NO_TICKET,
        ALPNProtocols: [LINK_PROTOCOL],
      });
      const door: Door = { host, port, network: at.network, server, sockets: new Set() };
      server.maxConnections = MAX_CONNECTIONS;
      server.on('connection', (socket: Socket) => {
        // Never let a socket's error go unheard: that would bring the app down.
        socket.on('error', () => {});
        door.sockets.add(socket);
        socket.on('close', () => door.sockets.delete(socket));
        if (this.crowded(socket.remoteAddress ?? '')) socket.destroy();
      });
      server.on('secureConnection', (socket) => this.onSecure(door, socket));
      server.on('tlsClientError', (e: Error, socket: tls.TLSSocket) => {
        const from = socket.remoteAddress ?? 'somewhere';
        socket.destroy();
        if (this.doors.get(host) === door) this.fail(null, from, `it didn't get through the TLS handshake (${e.message})`);
      });
      server.on('error', (e: Error) => {
        this.logSometimes(`listen ${host} ${e.message}`, this.doors.get(host) === door ? `the listener on ${host}: ${e.message}` : `can't listen on ${host}:${port}: ${e.message}`);
        resolve();
      });
      server.listen(port, host, () => {
        // What was so when it began to open may not be now (MCP turned off, this network
        // taken off its list, the pairing cancelled): it is asked again before anyone is let in.
        if (!this.target().on.some((p) => p.address === host)) {
          server.close();
          return resolve();
        }
        door.port = (server.address() as AddressInfo).port;
        this.doors.set(host, door);
        this.log(`listening for agents on other machines at ${host}:${door.port} (${NETWORK_LABELS[door.network]}; TLS 1.3, both certificates pinned)`);
        this.deps.onChange?.();
        resolve();
      });
    });
  }

  // Closes one listener. Its port is closed as this returns, everyone who connected through
  // it is disconnected, and a pairing code that names its address is cancelled.
  private shut(door: Door, why: string): void {
    if (this.doors.get(door.host) !== door) return;
    this.doors.delete(door.host);
    // What a helper is told is about itself alone: that MCP keeps its agent out, or that the
    // address it came in by is closed. Which other networks this Mac is on, and its addresses
    // on them, are for the log and the window here. They are never said to the far end.
    const said = barredBy(this.host.mcp(), true)?.why ?? `Bulkhead no longer listens on ${door.host}`;
    for (const conn of [...this.conns]) if (conn.door === door) this.end(conn, said);
    for (const [socket, stranger] of [...this.strangers]) {
      if (stranger.door !== door) continue;
      stranger.forget();
      socket.destroy();
    }
    for (const code of [...this.codes.values()]) if (code.host === door.host) this.dropCode(code.agent);
    // Whatever is still connected (a handshake under way, a connection being told goodbye)
    // has a moment to finish, and is then cut. Nothing it sends is looked at.
    const left = [...door.sockets];
    door.sockets.clear();
    setTimeout(() => {
      for (const socket of left) socket.destroy();
    }, 1500).unref();
    door.server.close();
    this.log(`stopped listening on ${door.host}:${door.port}: ${why}`);
    this.deps.onChange?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    for (const agent of [...this.codes.keys()]) this.dropCode(agent);
    for (const conn of [...this.conns]) this.end(conn, 'Bulkhead is closing');
    await this.sync();
  }

  // Called now and then by the host's timer: codes that ran out, connections gone quiet, and
  // anything else that should no longer be so.
  tick(): void {
    const now = this.now();
    for (const code of [...this.codes.values()]) if (code.expiresAt <= now) this.dropCode(code.agent);
    const quiet = this.deps.quietMs ?? QUIET_MS;
    for (const conn of [...this.conns]) if (now - conn.heard >= quiet) this.end(conn, 'nothing was heard from it');
    this.enforce(null);
    // An address it listens on may have left this Mac (another network, the overlay went
    // down), and one on a chosen network may have come: the listeners follow.
    void this.sync();
  }

  // Whether one address is starting connections faster than any helper would.
  private crowded(from: string): boolean {
    const now = this.now();
    const recent = (this.arrivals.get(from) ?? []).filter((t) => now - t < ARRIVAL_WINDOW_MS);
    if (this.arrivals.size > 500) this.arrivals.clear();
    if (recent.length >= ARRIVALS) {
      this.arrivals.set(from, recent);
      this.logSometimes(`flood ${from}`, `${from || 'somewhere'} is connecting faster than a helper would; its connections are dropped for a while`);
      return true;
    }
    recent.push(now);
    this.arrivals.set(from, recent);
    return false;
  }

  /* ---------- who gets in ---------- */

  // The paired agents a certificate belongs to. Pairing never lets it be more than one.
  private agentsFor(fingerprint: string): string[] {
    const out: string[] = [];
    for (const a of this.host.agentList()) if (a.remote && a.paired && samePin(this.host.pairing(a.id)?.fingerprint, fingerprint)) out.push(a.id);
    return out;
  }

  private nameOf(agent: string): string {
    return this.host.agentList().find((a) => a.id === agent)?.name ?? agent;
  }

  // The handshake is over and nothing the client sent has been looked at. Who is it?
  private onSecure(door: Door, socket: tls.TLSSocket): void {
    const from = socket.remoteAddress ?? 'somewhere';
    socket.on('error', () => {});
    // The listener it came in through has closed since (or MCP no longer lets anyone in from
    // another machine): it is hung up on, with nothing read.
    if (this.closed || this.doors.get(door.host) !== door || barredBy(this.host.mcp(), true)) return void socket.destroy();
    if (socket.getProtocol() !== 'TLSv1.3' || socket.alpnProtocol !== LINK_PROTOCOL) return this.fail(socket, from, "it isn't a Bulkhead helper");
    const der = socket.getPeerX509Certificate()?.raw;
    if (!der) return this.fail(socket, from, 'it showed no certificate');
    const fingerprint = fingerprintOf(der);
    const known = this.agentsFor(fingerprint);
    if (known.length > 1) return this.fail(socket, from, 'its certificate is saved for more than one agent, so it is trusted for none');
    const agent = known[0];
    if (agent !== undefined) {
      if (this.host.remoteHolders().includes(agent)) return this.accept(door, socket, agent, fingerprint, from);
      // Paired, with nothing lent to it: its helper is only early. It is hung up on here, with
      // nothing read and nothing said, and it isn't counted as a failure.
      socket.destroy();
      this.logSometimes(`early ${agent}`, `${this.nameOf(agent)}'s helper connected from ${from} with nothing lent to it, and was turned away`);
      return;
    }
    if (this.codes.size) return this.pairing(door, socket, fingerprint, from);
    this.fail(socket, from, "its certificate isn't a paired agent's");
  }

  // Someone who isn't known, or a wrong secret. Each is logged with where it came from (a few
  // a minute for one address, then counted), and five within a minute cancel every code.
  private fail(socket: tls.TLSSocket | null, from: string, why: string): void {
    socket?.destroy();
    const now = this.now();
    let seen = this.refusals.get(from);
    if (!seen || now - seen.since >= FAILURE_WINDOW_MS) {
      if (seen && seen.n > FAILURES) this.log(`${seen.n - FAILURES} more connections from ${from} were refused in the minute before`);
      if (this.refusals.size > 200) this.refusals.clear();
      seen = { since: now, n: 0 };
      this.refusals.set(from, seen);
    }
    if (++seen.n <= FAILURES) this.log(`refused a connection from ${from}: ${why}`);
    this.failures = this.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
    this.failures.push(now);
    if (this.failures.length < FAILURES) return;
    this.failures = [];
    if (!this.codes.size) return;
    for (const agent of [...this.codes.keys()]) this.dropCode(agent);
    const message = `Remote warp refused ${FAILURES} connections within a minute (the last from ${from}), so the pairing codes that were waiting are cancelled. If an agent you unpaired still runs bulkhead-connect, stop it there; then make a new code.`;
    this.log(message);
    this.deps.notice?.(message);
    void this.sync();
  }

  // A stranger while a pairing code waits. It may send one small message; if that is the
  // secret of a waiting code, its certificate becomes the key of that code's agent.
  private pairing(door: Door, socket: tls.TLSSocket, fingerprint: string, from: string): void {
    if (this.strangers.size >= MAX_STRANGERS) return this.fail(socket, from, 'too many strangers were already waiting to pair');
    const reader = new FrameReader(PAIR_FRAME_MAX);
    let done = false;
    const finish = (failure: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeAllListeners('data');
      this.strangers.delete(socket);
      if (failure) this.fail(socket, from, failure);
    };
    const timer = setTimeout(() => finish('it sent no pairing code in time'), this.deps.pairWaitMs ?? PAIR_WAIT_MS);
    timer.unref();
    this.strangers.set(socket, { door, forget: () => finish(null) });
    // A certificate nobody knows that came and went without a code: counted like the rest.
    socket.on('close', () => finish('it left without sending a pairing code'));
    socket.on('data', (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = reader.push(chunk);
      } catch {
        return finish("what it sent wasn't a pairing code");
      }
      if (!frames.length) return;
      const frame = frames[0]!;
      const secret = frame.secret;
      if (frame.t !== 'pair' || typeof secret !== 'string' || secret.length !== SECRET_CHARS) return finish("what it sent wasn't a pairing code");
      // Every waiting code is compared, each in constant time.
      const hash = sha256(secret);
      let code: Code | null = null;
      for (const c of this.codes.values()) if (timingSafeEqual(c.hash, hash)) code = c;
      if (!code || code.expiresAt <= this.now()) return finish('its pairing code was wrong, used or out of time');
      finish(null);
      // Spent, whatever happens next.
      this.dropCode(code.agent);
      const name = this.nameOf(code.agent);
      // A key belongs to one agent. (A certificate that is already an agent's never gets this
      // far; this is for two codes redeemed with one key at the same moment.)
      const refused = this.agentsFor(fingerprint).length ? 'that key is already paired, to another agent' : this.host.setPairing(code.agent, { fingerprint, pairedAt: this.now() });
      if (refused) {
        this.log(`pairing ${name} from ${from} didn't happen: ${refused}`);
        socket.end(encodeFrame({ t: 'refused', why: refused }));
      } else {
        this.log(`${name} is paired, from ${from}`);
        socket.end(encodeFrame({ t: 'paired', agent: name }));
      }
      setTimeout(() => socket.destroy(), 2000).unref();
      void this.sync();
    });
  }

  /* ---------- a paired agent's connection ---------- */

  private accept(door: Door, socket: tls.TLSSocket, agent: string, fingerprint: string, from: string): void {
    const older = [...this.conns].filter((c) => c.agent === agent);
    const conn: Conn = { agent, fingerprint, door, socket, from, reader: new FrameReader(MAX_FRAME), channels: new Map(), mcp: 0, heard: this.now(), closed: false };
    this.conns.add(conn);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    this.host.agentLinked(agent, 1, HOW);
    // One helper for each agent: a newer connection takes the place of an older one.
    for (const old of older) this.end(old, 'a newer connection from its helper took its place');
    this.log(`${this.nameOf(agent)}'s helper connected from ${from}`);
    this.send(conn, { t: 'hello', v: 1, agent: this.nameOf(agent) });
    socket.on('data', (chunk: Buffer) => this.onData(conn, chunk));
    socket.on('close', () => this.end(conn, 'its helper disconnected', true));
  }

  // Whether a connection may go on: its agent is still paired with this very key, still
  // holds something, and may still connect as MCP is set, where it came in.
  private valid(conn: Conn): string | null {
    const agent = this.host.agentList().find((a) => a.id === conn.agent);
    if (!agent || !agent.remote) return 'it is no longer an agent on another machine here';
    if (!agent.paired || !samePin(this.host.pairing(conn.agent)?.fingerprint, conn.fingerprint)) return 'it was unpaired';
    const barred = this.host.agentBarred(conn.agent);
    if (barred) return barred;
    if (this.doors.get(conn.door.host) !== conn.door) return `Bulkhead no longer listens on ${conn.door.host}`;
    if (!this.host.remoteHolders().includes(conn.agent)) return 'nothing is lent to it any more';
    return null;
  }

  // Ends every connection that may not go on (with `why` given: every connection there is),
  // and every code for an agent that can no longer be paired.
  private enforce(why: string | null): void {
    for (const conn of [...this.conns]) {
      const reason = why ?? this.valid(conn);
      if (reason) this.end(conn, reason);
    }
    const remote = new Set(this.host.agentList().filter((a) => a.remote).map((a) => a.id));
    for (const agent of [...this.codes.keys()]) if (!remote.has(agent)) this.dropCode(agent);
  }

  private send(conn: Conn, frame: Frame): boolean {
    if (conn.closed) return false;
    if (conn.socket.writableLength > MAX_BUFFERED) {
      this.end(conn, "it wasn't keeping up with what it was sent");
      return false;
    }
    let bytes: Buffer;
    try {
      bytes = encodeFrame(frame);
    } catch (e) {
      // One message too large to send. The connection is fine; that message is lost.
      this.log(`a message for ${this.nameOf(conn.agent)} wasn't sent: ${(e as Error).message}`);
      return false;
    }
    conn.socket.write(bytes);
    return true;
  }

  // Ends a connection: at once for everything that matters (its CDP sessions and MCP
  // conversations are over and nothing more it sends is looked at), and then the socket.
  private end(conn: Conn, why: string, gone = false): void {
    if (conn.closed) return;
    conn.closed = true;
    this.conns.delete(conn);
    conn.socket.removeAllListeners('data');
    for (const handle of [...conn.channels.values()]) handle.close();
    conn.channels.clear();
    this.deps.mcp.endTagged(conn);
    this.host.agentLinked(conn.agent, -1, HOW);
    this.log(`${this.nameOf(conn.agent)}'s helper is disconnected: ${why}`);
    if (gone) return;
    try {
      conn.socket.end(encodeFrame({ t: 'bye', why }));
    } catch {}
    setTimeout(() => conn.socket.destroy(), 1000).unref();
  }

  private onData(conn: Conn, chunk: Buffer): void {
    if (conn.closed) return;
    // Asked again for everything that arrives: what was so when it connected may not be now.
    const no = this.valid(conn);
    if (no) return this.end(conn, no);
    conn.heard = this.now();
    let frames: Frame[];
    try {
      frames = conn.reader.push(chunk);
    } catch (e) {
      return this.end(conn, e instanceof FrameError ? e.message : 'it sent something that made no sense');
    }
    for (const frame of frames) {
      if (conn.closed) return;
      this.onFrame(conn, frame);
    }
  }

  private onFrame(conn: Conn, f: Frame): void {
    const agent = conn.agent;
    switch (f.t) {
      case 'ping':
        this.send(conn, { t: 'pong' });
        return;
      case 'cdp.open': {
        // A CDP client connected to the helper. From here it is a connection like any other:
        // which agent it is comes from this connection's certificate, never from the helper.
        const c = f.c;
        if (!isId(c) || conn.channels.has(c)) return;
        const handle =
          conn.channels.size < MAX_LINKS
            ? this.deps.bridge.connectCdp(
                agent,
                {
                  send: (text) => void this.send(conn, { t: 'cdp', c, d: text }),
                  close: (reason) => {
                    if (conn.channels.delete(c)) this.send(conn, { t: 'cdp.close', c, why: reason });
                  },
                },
                { remote: true, how: HOW },
              )
            : null;
        if (!handle) return void this.send(conn, { t: 'cdp.close', c, why: 'Bulkhead refused the connection' });
        conn.channels.set(c, handle);
        return;
      }
      case 'cdp': {
        const handle = isId(f.c) ? conn.channels.get(f.c) : undefined;
        if (handle && typeof f.d === 'string') handle.receive(f.d);
        return;
      }
      case 'cdp.close': {
        const handle = isId(f.c) ? conn.channels.get(f.c) : undefined;
        if (!handle) return;
        conn.channels.delete(f.c as number);
        handle.close();
        return;
      }
      case 'mcp': {
        const r = f.r;
        if (!isId(r)) return;
        if (conn.mcp >= MAX_MCP_AT_ONCE) return void this.send(conn, { t: 'mcp', r, status: 429 });
        conn.mcp += 1;
        this.deps.mcp
          .handle(agent, f.s, f.b, { remote: true, how: HOW, tag: conn })
          .then(
            (reply) => this.send(conn, { t: 'mcp', r, status: reply.status, ...(reply.body !== undefined ? { body: reply.body } : {}), ...(reply.session ? { session: reply.session } : {}) }),
            (e: Error) => {
              this.log(`an MCP request from ${this.nameOf(agent)} failed: ${e.message}`);
              this.send(conn, { t: 'mcp', r, status: 500 });
            },
          )
          .finally(() => (conn.mcp -= 1));
        return;
      }
      case 'mcp.end':
        if (isId(f.r)) this.send(conn, { t: 'mcp', r: f.r, status: this.deps.mcp.endFor(agent, f.s) ? 204 : 404 });
        return;
      case 'list': {
        const r = f.r;
        if (!isId(r)) return;
        this.deps.bridge.list(agent).then(
          (pages) => this.send(conn, { t: 'list', r, pages }),
          () => this.send(conn, { t: 'list', r, pages: [] }),
        );
        return;
      }
      case 'version':
        if (isId(f.r)) this.send(conn, { t: 'version', r: f.r, version: this.deps.bridge.version() });
        return;
      default:
        // Something a newer helper says that this Bulkhead doesn't know: left alone.
        return;
    }
  }
}
