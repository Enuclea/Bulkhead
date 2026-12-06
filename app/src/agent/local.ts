// Where agents on this Mac connect: one listener on 127.0.0.1, for CDP and for MCP.
//
// The rules kept here:
// - It listens on the loopback address only, and only while some agent on this Mac has a
//   token. With no token there is nobody who could connect, and nothing listens.
// - It listens only while MCP is on and set to listen on This Mac (core/listen.ts). When that
//   stops being so, the port closes and everyone connected is disconnected before the change
//   has finished being made, and every request is asked the same question again.
// - Every request says who it is with a token (in the Authorization header, or in the path for
//   clients that can only be given an address). The token decides the agent; nothing else in
//   the request does.
// - A web page can't use it: a request that carries an Origin, or that a browser marks as
//   fetched by a page, is refused, and so is one addressed to any name but this listener's own
//   (so a page can't reach it by pointing a host name at 127.0.0.1).
// - Whatever is wrong with a request, the answer is the same 404 with nothing in it.
//
// No Electron.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { SavedToken } from '../browser/state.ts';
import { barredBy } from '../core/listen.ts';
import { MAX_MESSAGE, type AgentBridge } from './bridge.ts';
import type { BridgeHost, Pipe } from './host.ts';
import type { McpServer } from './mcp.ts';
import { agentForToken, mintToken } from './tokens.ts';

export const LOCAL_PORT = 9333;
const HOST = '127.0.0.1';
const MAX_BODY = 4 * 1024 * 1024;
// A client that reads this slowly isn't keeping up; it is dropped rather than buffered for.
const MAX_BUFFERED = 256 * 1024 * 1024;
const MAX_CONNECTIONS = 64;

export type TokenStore = {
  all(): Record<string, SavedToken> | undefined;
  // Keeps a token's hash, or with null forgets it. Written to disk before this returns.
  set(agent: string, token: SavedToken | null): void;
};

export type LocalDeps = {
  bridge: AgentBridge;
  mcp: McpServer;
  host: BridgeHost;
  tokens: TokenStore;
  port?: number;
  log: (source: string, message: string) => void;
  now?: () => number;
  // Told when it starts or stops listening.
  onChange?: () => void;
};

export type Minted = { token: string; port: number; cdp: string; mcp: string };

type Who = { agent: string; rest: string; prefix: string };

export class LocalListener {
  private readonly deps: LocalDeps;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  private server: http.Server | null = null;
  private port: number | null = null;
  private work: Promise<void> = Promise.resolve();
  private refusals = 0;
  private refusalsSince = 0;
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(deps: LocalDeps) {
    this.deps = deps;
    this.unsubscribe = deps.host.onAgentEvent((e) => {
      // An agent added, removed or changed: whether anything should listen may have changed.
      if (e.type === 'agents') void this.sync();
      if (e.type !== 'listen') return;
      // MCP was turned off, or no longer listens on This Mac. Before this returns the port is
      // closed and nobody is connected; whatever else is under way comes after.
      const why = this.barred();
      if (why) {
        for (const a of this.deps.host.agentList()) if (!a.remote) this.deps.bridge.dropAgent(a.id, why);
        const stopped = this.stop(why);
        this.work = this.work.then(() => stopped);
      }
      void this.sync();
    });
  }

  private log(message: string): void {
    this.deps.log('agents', message);
  }

  private isLocal(agent: string): boolean {
    return this.deps.host.agentList().some((a) => a.id === agent && !a.remote);
  }

  // Why nothing may listen on this Mac as MCP is set (it is off, or This Mac isn't one of its
  // networks), or null when it may.
  barred(): string | null {
    return barredBy(this.deps.host.mcp(), false)?.why ?? null;
  }

  // Whether anyone could connect: MCP listens on this Mac, and an agent here has a token.
  wanted(): boolean {
    const saved = this.deps.tokens.all();
    return !this.closed && !this.barred() && Boolean(saved) && Object.keys(saved!).some((id) => this.isLocal(id));
  }

  address(): { host: string; port: number } | null {
    return this.server && this.port !== null ? { host: HOST, port: this.port } : null;
  }

  // Opens or closes the listener to match whether anyone could connect.
  sync(): Promise<void> {
    this.work = this.work.then(async () => {
      if (this.wanted()) {
        if (!this.server) await this.listen();
      } else if (this.server) await this.stop(this.barred() ?? 'no agent on this Mac has a token');
    });
    return this.work;
  }

  private listen(): Promise<void> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        this.onRequest(req, res).catch((e: Error) => {
          this.log(`a request failed: ${e.message}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.maxConnections = MAX_CONNECTIONS;
      // A request that dawdles is dropped: nothing here is worth holding a connection open for.
      server.headersTimeout = 10_000;
      server.requestTimeout = 30_000;
      server.keepAliveTimeout = 5_000;
      server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
      server.on('clientError', (_e, socket) => socket.destroy());
      // Before it is listening this is "the port is taken"; afterwards, a failure to take one
      // more connection. Neither may bring the app down.
      server.on('error', (e: Error) => {
        this.log(this.server === server ? `the listener for agents on this Mac: ${e.message}` : `can't listen on ${HOST}:${this.deps.port ?? LOCAL_PORT}: ${e.message}`);
        resolve();
      });
      server.listen(this.deps.port ?? LOCAL_PORT, HOST, () => {
        // What was so when it began to open may not be now: it is asked again.
        if (!this.wanted()) {
          server.close(() => resolve());
          return;
        }
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
        this.log(`listening for agents on this Mac at ${HOST}:${this.port}`);
        this.deps.onChange?.();
        resolve();
      });
    });
  }

  // Stops listening. The port is closed and every connection is cut before this returns; what
  // it returns is done once the system has let go of the port.
  private stop(why: string): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = null;
    for (const ws of this.wss.clients) ws.terminate();
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
      this.log(`${why}: nothing is listening on this Mac`);
      this.deps.onChange?.();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    await this.sync();
  }

  // A new token for an agent on this Mac. The one before stops working at once, and whatever
  // was connected with it is disconnected. The token is returned once and kept nowhere.
  async mint(agent: string): Promise<Minted | { refused: string }> {
    if (!this.isLocal(agent)) return { refused: 'only an agent on this Mac connects with a token; an agent on another machine is paired instead' };
    // No token is made that nothing could be done with: it would be shown, and not work.
    const barred = this.barred();
    if (barred) return { refused: `${barred}, so an agent on this Mac couldn't connect with it` };
    const { token, saved } = mintToken((this.deps.now ?? Date.now)());
    this.deps.tokens.set(agent, saved);
    this.deps.bridge.dropAgent(agent, 'its token was replaced');
    await this.sync();
    const at = this.address();
    if (!at) {
      this.deps.tokens.set(agent, null);
      return { refused: `port ${this.deps.port ?? LOCAL_PORT} on this Mac is in use by something else, so agents can't connect` };
    }
    return { token, port: at.port, cdp: `http://${HOST}:${at.port}/agent/${token}`, mcp: `http://${HOST}:${at.port}/mcp` };
  }

  // Takes an agent's token away: it can't connect until it is given a new one.
  async revoke(agent: string): Promise<void> {
    this.deps.tokens.set(agent, null);
    this.deps.bridge.dropAgent(agent, 'its token was taken away');
    await this.sync();
  }

  /* ---------- who is asking ---------- */

  private who(req: http.IncomingMessage): Who | null {
    // Asked for every request: a connection that was open when MCP was turned off gets nothing.
    if (this.barred()) return this.refused("MCP isn't listening on this Mac");
    const from = req.socket.remoteAddress ?? '';
    if (from !== '127.0.0.1' && from !== '::ffff:127.0.0.1') return this.refused(`from ${from || 'nowhere'}`);
    const h = req.headers;
    if (h.origin !== undefined || h['sec-fetch-site'] !== undefined) return this.refused('it came from a web page');
    if (h.host !== `${HOST}:${this.port}` && h.host !== `localhost:${this.port}`) return this.refused('it was addressed to another name');
    const url = req.url ?? '';
    if (url.length > 2048) return this.refused('its address was too long');
    const path = url.split('?')[0]!;
    const inPath = /^\/agent\/([^/]+)(\/.*)?$/.exec(path);
    const bearer = typeof h.authorization === 'string' ? /^Bearer ([^\s]+)$/.exec(h.authorization) : null;
    const token = inPath ? inPath[1] : bearer?.[1];
    const agent = agentForToken(token, this.deps.tokens.all());
    if (!agent || !this.isLocal(agent)) return this.refused('no agent has that token');
    const rest = (inPath ? (inPath[2] ?? '/') : path).replace(/\/+$/, '') || '/';
    return { agent, rest, prefix: inPath ? `/agent/${token}` : '' };
  }

  // Every refusal is logged, a few a minute at most, and never with what was sent.
  private refused(why: string): null {
    const now = (this.deps.now ?? Date.now)();
    if (now - this.refusalsSince > 60_000) {
      this.refusalsSince = now;
      this.refusals = 0;
    }
    if (++this.refusals <= 5) this.log(`refused a connection on this Mac: ${why}`);
    return null;
  }

  /* ---------- HTTP: discovery for CDP clients, and MCP ---------- */

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const who = this.who(req);
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}): void => {
      const text = body === undefined ? '' : JSON.stringify(body);
      res.writeHead(status, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(text ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } : { 'content-length': '0' }), ...headers });
      res.end(text);
    };
    if (!who) {
      req.resume();
      return send(404);
    }
    const { agent, rest, prefix } = who;
    if (req.method === 'GET' && rest === '/json/version') return send(200, { ...this.deps.bridge.version(), webSocketDebuggerUrl: `ws://${HOST}:${this.port}${prefix}/devtools/browser/bulkhead` });
    if (req.method === 'GET' && (rest === '/json/list' || rest === '/json')) return send(200, await this.deps.bridge.list(agent));
    if (rest === '/mcp') {
      const session = req.headers['mcp-session-id'];
      if (req.method === 'DELETE') return send(this.deps.mcp.endFor(agent, session) ? 204 : 404);
      if (req.method !== 'POST') return send(405, undefined, { allow: 'POST, DELETE' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(415);
      const text = await readBody(req);
      if (text === null) return send(413);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const reply = await this.deps.mcp.handle(agent, session, body, { remote: false, how: 'MCP' });
      return send(reply.status, reply.body, reply.session ? { 'mcp-session-id': reply.session } : {});
    }
    req.resume();
    send(404);
  }

  /* ---------- WebSocket: CDP ---------- */

  private onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const who = this.who(req);
    if (!who || !/^\/devtools\/browser\/[A-Za-z0-9_-]{1,64}$/.test(who.rest) || req.method !== 'GET') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, who.agent));
  }

  private accept(ws: WebSocket, agent: string): void {
    const pipe: Pipe = {
      send: (text) => {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > MAX_BUFFERED) return ws.terminate();
        ws.send(text);
      },
      close: (reason) => {
        if (ws.readyState === ws.OPEN) ws.close(1008, reason.slice(0, 100));
      },
    };
    const link = this.deps.bridge.connectCdp(agent, pipe, { remote: false, how: 'CDP' });
    if (!link) return ws.close(1008, 'refused');
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return ws.close(1003, 'text only');
      link.receive(Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8'));
    });
    ws.on('close', () => link.close());
    ws.on('error', () => link.close());
  }
}

// The body of a request, or null when it is too large.
function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        over = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
