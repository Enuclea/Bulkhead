// The helper's endpoints on the agent's own machine: CDP and MCP on 127.0.0.1, the same shape
// as Bulkhead's own for agents on the Mac.
//
// The rules kept here:
// - It listens on the loopback address only.
// - Every request presents the helper's token (in the Authorization header, or in the path for
//   clients that can only be given an address), so only a program that can read this agent's
//   saved state can use it: another user of this machine, or a page in a browser here, can't.
// - A web page can't use it either way: a request that carries an Origin, or that a browser
//   marks as fetched by a page, is refused, and so is one addressed to any name but this
//   listener's own.
// - Whatever is wrong with who is asking, the answer is the same 404 with nothing in it.
// - There is nothing behind it until something is lent: no pages, and no CDP to connect to.
//
// Node only: no Electron.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { sameSecret } from '../link/identity.ts';
import type { Link } from './link.ts';
import type { HelperMcp } from './mcp.ts';

const HOST = '127.0.0.1';
const MAX_BODY = 4 * 1024 * 1024;
// The largest CDP message carried either way, as in Bulkhead.
const MAX_MESSAGE = 32 * 1024 * 1024;
const MAX_BUFFERED = 256 * 1024 * 1024;
const NOTHING = 'Nothing is lent to this agent right now.';

export type HelperServerDeps = {
  link: Link;
  mcp: HelperMcp;
  token: string;
  port: number;
  log: (message: string) => void;
  now?: () => number;
};

type Who = { rest: string; prefix: string };

export class HelperServer {
  private readonly deps: HelperServerDeps;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  private server: http.Server | null = null;
  private port = 0;
  private refusals = 0;
  private refusalsSince = 0;

  constructor(deps: HelperServerDeps) {
    this.deps = deps;
  }

  address(): { host: string; port: number } | null {
    return this.server ? { host: HOST, port: this.port } : null;
  }

  // Starts listening. Rejects when the port can't be had.
  listen(): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.onRequest(req, res).catch((e: Error) => {
          this.deps.log(`a request failed: ${e.message}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      server.maxConnections = 64;
      server.headersTimeout = 10_000;
      server.requestTimeout = 150_000;
      server.keepAliveTimeout = 5_000;
      server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
      server.on('clientError', (_e, socket) => socket.destroy());
      server.on('error', (e: Error) => {
        if (this.server === server) this.deps.log(`the listener on this machine: ${e.message}`);
        else reject(new Error(`can't listen on ${HOST}:${this.deps.port}: ${e.message}`));
      });
      server.listen(this.deps.port, HOST, () => {
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
        resolve({ host: HOST, port: this.port });
      });
    });
  }

  close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    for (const ws of this.wss.clients) ws.terminate();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  /* ---------- who is asking ---------- */

  private who(req: http.IncomingMessage): Who | null {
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
    if (!sameSecret(token, this.deps.token)) return this.refused("it didn't present this helper's token");
    const rest = (inPath ? (inPath[2] ?? '/') : path).replace(/\/+$/, '') || '/';
    return { rest, prefix: inPath ? `/agent/${token}` : '' };
  }

  // Every refusal is logged, a few a minute at most, and never with what was sent.
  private refused(why: string): null {
    const now = (this.deps.now ?? Date.now)();
    if (now - this.refusalsSince > 60_000) {
      this.refusalsSince = now;
      this.refusals = 0;
    }
    if (++this.refusals <= 5) this.deps.log(`refused a connection on this machine: ${why}`);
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
    const { rest, prefix } = who;
    const { link } = this.deps;
    if (req.method === 'GET' && rest === '/json/version') {
      const version = link.up ? await link.version() : null;
      if (!version) return send(503, { error: NOTHING }, { 'retry-after': '3' });
      return send(200, { ...version, webSocketDebuggerUrl: `ws://${HOST}:${this.port}${prefix}/devtools/browser/bulkhead` });
    }
    if (req.method === 'GET' && (rest === '/json/list' || rest === '/json')) return send(200, link.up ? await link.list() : []);
    if (rest === '/mcp') {
      const session = req.headers['mcp-session-id'];
      if (req.method === 'DELETE') return send(this.deps.mcp.end(session) ? 204 : 404);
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
      const reply = await this.deps.mcp.handle(session, body);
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
    if (!this.deps.link.up) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 3\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
  }

  private accept(ws: WebSocket): void {
    const channel = this.deps.link.openCdp({
      message: (text) => {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > MAX_BUFFERED) return ws.terminate();
        ws.send(text);
      },
      closed: (why) => {
        if (ws.readyState === ws.OPEN) ws.close(1008, why.slice(0, 100));
      },
    });
    if (!channel) return ws.close(1008, NOTHING);
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return ws.close(1003, 'text only');
      channel.send(Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8'));
    });
    ws.on('close', () => channel.close());
    ws.on('error', () => channel.close());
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
