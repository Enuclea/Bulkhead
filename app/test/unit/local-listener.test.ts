// The listener for agents on this Mac, over real sockets: it is there only while an agent has a
// token, it answers only to a token, and a web page can't use it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { WebSocket } from 'ws';
import { LocalListener, type Minted } from '../../src/agent/local.ts';
import type { SavedToken } from '../../src/browser/state.ts';
import { agentConfig, bridgeHarness, type BridgeHarness } from './agent-harness.ts';

type Got = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };

function setup(h: BridgeHarness, port = 0) {
  const tokens = {
    all: (): Record<string, SavedToken> | undefined => h.state.data.tokens,
    set: (agent: string, token: SavedToken | null): void => {
      const all = (h.state.data.tokens ??= {});
      if (token) all[agent] = token;
      else delete all[agent];
      h.state.touch();
      h.state.flush();
    },
  };
  const listener = new LocalListener({ bridge: h.bridge, mcp: h.mcp, host: h.browser, tokens, port, log: (source, message) => h.logs.push(`[${source}] ${message}`), now: h.now });
  return listener;
}

// One request, with exactly the headers given (a Host of the caller's choosing included).
function request(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers, ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}) }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

// A CDP client over a real WebSocket.
function socket(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers, perMessageDeflate: false });
  const got: any[] = [];
  let closed: { code: number; reason: string } | null = null;
  let status = 0;
  ws.on('message', (data) => got.push(JSON.parse(String(data))));
  ws.on('close', (code, reason) => (closed = { code, reason: reason.toString() }));
  ws.on('unexpected-response', (_req, res) => {
    status = res.statusCode ?? 0;
    res.resume();
  });
  ws.on('error', () => {});
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(done(), 'timed out');
  };
  let seq = 0;
  return {
    ws,
    got,
    open: () => until(() => ws.readyState === ws.OPEN || status !== 0 || closed !== null),
    refusedWith: async (): Promise<number> => {
      await until(() => status !== 0 || closed !== null);
      return status;
    },
    send: async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
      const id = ++seq;
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      await until(() => got.some((m) => m.id === id));
      return got.find((m) => m.id === id);
    },
    closed: async (): Promise<{ code: number; reason: string }> => {
      await until(() => closed !== null);
      return closed!;
    },
    isOpen: () => ws.readyState === ws.OPEN,
  };
}

async function started() {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  const c = await h.open('https://three.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  await h.run({ type: 'warp', what: 'tab', id: c, agent: 'ag-codex' });
  const listener = setup(h);
  return { h, b, c, listener };
}

test('nothing listens until an agent on this Mac has a token, and nothing listens once none has', async (t) => {
  const { h, listener } = await started();
  t.after(() => listener.close());
  await listener.sync();
  assert.equal(listener.address(), null);
  assert.equal(listener.wanted(), false);

  // An agent on another machine is paired, never given a token: still nothing.
  const no = await listener.mint('ag-atlas');
  assert.deepEqual(no, { refused: 'only an agent on this Mac connects with a token; an agent on another machine is paired instead' });
  assert.deepEqual(await listener.mint('nobody'), no);
  assert.equal(listener.address(), null);
  assert.deepEqual(h.state.data.tokens ?? {}, {});

  const minted = (await listener.mint('ag-claude')) as Minted;
  assert.match(minted.token, /^bhl1_[A-Za-z0-9_-]{43}$/);
  const at = listener.address()!;
  assert.equal(at.host, '127.0.0.1');
  assert.equal(minted.port, at.port);
  assert.equal(minted.cdp, `http://127.0.0.1:${at.port}/agent/${minted.token}`);
  assert.equal(minted.mcp, `http://127.0.0.1:${at.port}/mcp`);
  assert.equal(await canConnect(at.port), true);
  // What is kept is the hash, written out at once, and the token is in no log.
  assert.deepEqual(Object.keys(h.state.data.tokens!), ['ag-claude']);
  assert.equal(JSON.stringify(h.state.data).includes(minted.token), false);
  assert.equal(h.state.dirty, false);
  assert.equal(h.logs.join('\n').includes(minted.token), false);
  assert.equal(JSON.stringify(h.activity).includes(minted.token), false);

  // The token is taken away: the port is closed, there and then.
  await listener.revoke('ag-claude');
  assert.equal(listener.address(), null);
  assert.equal(await canConnect(at.port), false);
  assert.deepEqual(h.state.data.tokens, {});

  // The only agent with a token leaves the config: the same.
  const again = (await listener.mint('ag-codex')) as Minted;
  assert.equal(await canConnect(again.port), true);
  h.cfg.config = agentConfig((raw) => (raw.agents = raw.agents.filter((a: { id: string }) => a.id !== 'ag-codex')));
  h.browser.configChanged();
  await listener.sync();
  assert.equal(listener.address(), null);
  assert.equal(await canConnect(again.port), false);
});

test('a request is answered only for a token, and the token decides whose pages it sees', async (t) => {
  const { h, b, c, listener } = await started();
  t.after(() => listener.close());
  const claude = (await listener.mint('ag-claude')) as Minted;
  const codex = (await listener.mint('ag-codex')) as Minted;
  const port = claude.port;

  const version = await request(port, 'GET', '/json/version', bearer(claude.token));
  assert.equal(version.status, 200);
  assert.deepEqual(version.json, { Browser: 'Bulkhead/0.1.0 Chrome/156.0.0.0', 'Protocol-Version': '1.3', 'User-Agent': 'Mozilla/5.0 (test)', 'V8-Version': '15.6', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/bulkhead` });
  assert.equal(version.headers['cache-control'], 'no-store');
  // Given in the address (for clients that can only be given one): the socket's address carries it on.
  const viaPath = await request(port, 'GET', `/agent/${claude.token}/json/version/`);
  assert.equal(viaPath.json.webSocketDebuggerUrl, `ws://127.0.0.1:${port}/agent/${claude.token}/devtools/browser/bulkhead`);
  assert.equal((await request(port, 'GET', '/json/version', { ...bearer(claude.token), host: `localhost:${port}` })).status, 200);

  // Each agent's list is its own pages.
  const mine = await request(port, 'GET', '/json/list', bearer(claude.token));
  assert.deepEqual(mine.json.map((p: { id: string; url: string }) => [p.id, p.url]), [[h.viewOf(b).targetId, 'https://two.contoso.test/']]);
  const theirs = await request(port, 'GET', `/agent/${codex.token}/json`);
  assert.deepEqual(theirs.json.map((p: { id: string }) => p.id), [h.viewOf(c).targetId]);

  // Everything else is the same empty 404: no token, a wrong one, the right one in the wrong
  // place, a page asking, another name, an address that isn't one.
  const flipped = claude.token.slice(0, -1) + (claude.token.endsWith('A') ? 'B' : 'A');
  const refusals: [string, string, Record<string, string>][] = [
    ['GET', '/json/version', {}],
    ['GET', '/json/version', bearer(flipped)],
    ['GET', '/json/version', bearer(h.state.data.tokens!['ag-claude']!.hash)],
    ['GET', '/json/version', { authorization: `Basic ${claude.token}` }],
    ['GET', '/json/version', { authorization: claude.token }],
    ['GET', `/json/version?token=${claude.token}`, {}],
    ['GET', `/agent/${flipped}/json/version`, {}],
    ['GET', `/agent/${claude.token.toUpperCase()}/json/version`, {}],
    ['GET', '/json/version', { ...bearer(claude.token), origin: 'https://evil.test' }],
    ['GET', '/json/version', { ...bearer(claude.token), origin: 'null' }],
    ['GET', '/json/version', { ...bearer(claude.token), origin: `http://127.0.0.1:${port}` }],
    ['GET', '/json/version', { ...bearer(claude.token), 'sec-fetch-site': 'cross-site' }],
    ['GET', '/json/version', { ...bearer(claude.token), 'sec-fetch-site': 'same-origin' }],
    ['GET', '/json/version', { ...bearer(claude.token), host: `evil.test:${port}` }],
    ['GET', '/json/version', { ...bearer(claude.token), host: '127.0.0.1' }],
    ['GET', '/json/version', { ...bearer(claude.token), host: `127.0.0.1.evil.test:${port}` }],
    ['GET', '/json/version', { ...bearer(claude.token), host: `[::1]:${port}` }],
    ['GET', `/agent/${claude.token}/json/version`, { origin: 'https://evil.test' }],
    ['GET', '/', bearer(claude.token)],
    ['GET', '/json/new?https://evil.test/', bearer(claude.token)],
    ['PUT', '/json/new?https://evil.test/', bearer(claude.token)],
    ['GET', '/json/activate/x', bearer(claude.token)],
    ['GET', '/json/close/x', bearer(claude.token)],
    ['GET', '/devtools/inspector.html', bearer(claude.token)],
    ['POST', '/json/version', bearer(claude.token)],
    ['GET', `/${'a'.repeat(3000)}`, bearer(claude.token)],
    ['POST', '/mcp', {}],
    ['POST', '/mcp', { ...bearer(claude.token), origin: 'https://evil.test', 'content-type': 'application/json' }],
  ];
  for (const [method, path, headers] of refusals) {
    const out = await request(port, method, path, headers, method === 'POST' || method === 'PUT' ? '{}' : undefined);
    assert.equal(out.status, 404, `${method} ${path.slice(0, 60)} ${JSON.stringify(headers).slice(0, 80)}`);
    assert.equal(out.text, '', `${method} ${path.slice(0, 60)}`);
  }
  // Refusals are in the log, a few at most, and never with what was sent.
  const refused = h.logs.filter((l) => l.includes('refused a connection on this Mac'));
  assert.ok(refused.length > 0 && refused.length <= 5);
  assert.equal(h.logs.join('\n').includes(claude.token) || h.logs.join('\n').includes(flipped), false);

  // A new token for the same agent: the old one is nothing, at once. The other agent's still works.
  const next = (await listener.mint('ag-claude')) as Minted;
  assert.notEqual(next.token, claude.token);
  assert.equal((await request(port, 'GET', '/json/version', bearer(claude.token))).status, 404);
  assert.equal((await request(port, 'GET', '/json/version', bearer(next.token))).status, 200);
  assert.equal((await request(port, 'GET', '/json/version', bearer(codex.token))).status, 200);
});

test('CDP over the socket: the token decides the agent, a page can\'t open one, and a replaced token ends it', async (t) => {
  const { h, b, c, listener } = await started();
  t.after(() => listener.close());
  const claude = (await listener.mint('ag-claude')) as Minted;
  const codex = (await listener.mint('ag-codex')) as Minted;
  const port = claude.port;
  const at = `ws://127.0.0.1:${port}`;

  // Refused before it is a WebSocket at all: no token, a wrong one, a page's, another address.
  const flipped = claude.token.slice(0, -1) + (claude.token.endsWith('A') ? 'B' : 'A');
  for (const [url, headers] of [
    [`${at}/devtools/browser/bulkhead`, {}],
    [`${at}/devtools/browser/bulkhead`, bearer(flipped)],
    [`${at}/agent/${flipped}/devtools/browser/bulkhead`, {}],
    [`${at}/devtools/browser/bulkhead`, { ...bearer(claude.token), origin: 'https://evil.test' }],
    [`${at}/agent/${claude.token}/devtools/browser/bulkhead`, { origin: 'https://evil.test' }],
    [`${at}/devtools/browser/bulkhead`, { ...bearer(claude.token), host: `evil.test:${port}` }],
    [`${at}/devtools/page/${h.viewOf(c).targetId}`, bearer(claude.token)],
    [`${at}/devtools/browser/${'x'.repeat(100)}`, bearer(claude.token)],
    [`${at}/mcp`, bearer(claude.token)],
  ] as const) {
    const s = socket(url, headers);
    assert.equal(await s.refusedWith(), 404, `${url.slice(0, 70)} ${JSON.stringify(headers).slice(0, 60)}`);
    assert.equal(s.isOpen(), false);
  }
  assert.equal(h.bridge.linkCount('ag-claude'), 0);

  const one = socket(`${at}/devtools/browser/bulkhead`, bearer(claude.token));
  const two = socket(`${at}/agent/${codex.token}/devtools/browser/x`);
  await one.open();
  await two.open();
  assert.deepEqual([h.bridge.linkCount('ag-claude'), h.bridge.linkCount('ag-codex')], [1, 1]);
  const mine = (await one.send('Target.getTargets')).result.targetInfos as { targetId: string }[];
  assert.deepEqual(mine.map((x) => x.targetId), [h.viewOf(b).targetId]);
  const theirs = (await two.send('Target.getTargets')).result.targetInfos as { targetId: string }[];
  assert.deepEqual(theirs.map((x) => x.targetId), [h.viewOf(c).targetId]);
  // The other agent's page, by its real id, over a real socket: not there.
  assert.equal((await one.send('Target.attachToTarget', { targetId: h.viewOf(c).targetId, flatten: true })).error.message, 'No target with given id found');
  const attached = await one.send('Target.attachToTarget', { targetId: h.viewOf(b).targetId, flatten: true });
  assert.deepEqual((await one.send('Runtime.evaluate', { expression: '1' }, attached.result.sessionId)).result, {});
  assert.equal((await two.send('Runtime.evaluate', { expression: '1' }, attached.result.sessionId)).error.message, 'Session with given id not found.');

  // The page goes back while the socket is open: the client hears, and the session is over.
  await h.run({ type: 'return', id: b });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(one.got.some((m) => m.method === 'Target.detachedFromTarget' && m.params.sessionId === attached.result.sessionId));
  assert.equal((await one.send('Runtime.evaluate', { expression: '1' }, attached.result.sessionId)).error.message, 'Session with given id not found.');

  // Binary isn't spoken here.
  const bin = socket(`${at}/devtools/browser/bulkhead`, bearer(claude.token));
  await bin.open();
  bin.ws.send(Buffer.from([1, 2, 3]));
  assert.equal((await bin.closed()).code, 1003);

  // A new token for Claude: its socket is closed at once, and Codex's is not.
  await listener.mint('ag-claude');
  assert.deepEqual(await one.closed(), { code: 1008, reason: 'its token was replaced' });
  assert.equal(h.bridge.linkCount('ag-claude'), 0);
  assert.equal(two.isOpen(), true);
  // The kill switch closes what is left.
  h.browser.killSwitch();
  assert.deepEqual(await two.closed(), { code: 1008, reason: 'the kill switch' });
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-codex')?.links, 0);
});

test('MCP over HTTP: one address, a conversation per session id, for the token\'s agent only', async (t) => {
  const { h, b, c, listener } = await started();
  t.after(() => listener.close());
  const claude = (await listener.mint('ag-claude')) as Minted;
  const codex = (await listener.mint('ag-codex')) as Minted;
  const port = claude.port;
  const json = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const post = (token: string, body: unknown, session?: string): Promise<Got> => request(port, 'POST', '/mcp', { ...bearer(token), ...json, ...(session ? { 'mcp-session-id': session } : {}) }, typeof body === 'string' ? body : JSON.stringify(body));

  const first = await post(claude.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-type'], 'application/json');
  const session = String(first.headers['mcp-session-id']);
  assert.match(session, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(first.json.result.serverInfo.name, 'bulkhead');
  assert.equal((await post(claude.token, { jsonrpc: '2.0', method: 'notifications/initialized' }, session)).status, 202);

  const tabs = await post(claude.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_tabs', arguments: {} } }, session);
  const listed = JSON.parse(tabs.json.result.content[0].text).tabs as { tab: string }[];
  assert.deepEqual(listed.map((x) => x.tab), [b]);
  // The other agent's tab, named outright.
  const stolen = await post(claude.token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'snapshot', arguments: { tab: c } } }, session);
  assert.deepEqual([stolen.json.result.isError, stolen.json.result.content[0].text], [true, 'no such tab']);
  assert.equal(h.viewOf(c).channels.length, 0);

  // The conversation is Claude's: Codex's token doesn't get into it, with or without an id.
  assert.equal((await post(codex.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_tabs', arguments: {} } }, session)).status, 404);
  assert.equal((await post(claude.token, { jsonrpc: '2.0', id: 4, method: 'ping' })).status, 400);
  assert.equal((await request(port, 'DELETE', '/mcp', { ...bearer(codex.token), 'mcp-session-id': session })).status, 404);

  // What isn't a request.
  assert.equal((await request(port, 'GET', '/mcp', bearer(claude.token))).status, 405);
  assert.equal((await request(port, 'POST', '/mcp', { ...bearer(claude.token), 'content-type': 'text/plain', 'mcp-session-id': session }, '{}')).status, 415);
  const garbled = await post(claude.token, '{not json', session);
  assert.deepEqual([garbled.status, garbled.json.error.code], [400, -32700]);
  assert.equal((await post(claude.token, 'x'.repeat(4 * 1024 * 1024 + 1), session)).status, 413);

  // Ended by its own agent; then it is nothing.
  assert.equal((await request(port, 'DELETE', '/mcp', { ...bearer(claude.token), 'mcp-session-id': session })).status, 204);
  assert.equal((await post(claude.token, { jsonrpc: '2.0', id: 5, method: 'ping' }, session)).status, 404);
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-claude')?.links, 0);
});

test('a port that something else has is said plainly, and no token is left behind', async (t) => {
  const { h } = await started();
  const squatter = net.createServer();
  await new Promise<void>((r) => squatter.listen(0, '127.0.0.1', () => r()));
  t.after(() => squatter.close());
  const port = (squatter.address() as net.AddressInfo).port;
  const listener = setup(h, port);
  t.after(() => listener.close());
  const out = await listener.mint('ag-claude');
  assert.deepEqual(out, { refused: `port ${port} on this Mac is in use by something else, so agents can't connect` });
  assert.deepEqual(h.state.data.tokens, {});
  assert.equal(listener.address(), null);
  assert.ok(h.logs.some((l) => l.includes(`can't listen on 127.0.0.1:${port}`)));
});

test('MCP off, or not listening on This Mac: the port closes and everyone is cut off at once, no token is made, and on again it is as it was', async (t) => {
  const { h, b, listener } = await started();
  t.after(() => listener.close());
  const OFF = 'MCP is off (turn it on in the Agents menu)';
  const claude = (await listener.mint('ag-claude')) as Minted;
  await listener.mint('ag-codex');
  const port = claude.port;
  const json = { 'content-type': 'application/json' };

  // Connected both ways, with a third connection open and idle.
  const cdp = socket(`ws://127.0.0.1:${port}/devtools/browser/bulkhead`, bearer(claude.token));
  await cdp.open();
  const attached = await cdp.send('Target.attachToTarget', { targetId: h.viewOf(b).targetId, flatten: true });
  assert.ok(attached.result.sessionId);
  const init = await request(port, 'POST', '/mcp', { ...bearer(claude.token), ...json }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  assert.equal(init.status, 200);
  const session = String(init.headers['mcp-session-id']);
  const idle = net.connect({ host: '127.0.0.1', port });
  let idleClosed = false;
  idle.on('close', () => (idleClosed = true));
  idle.on('error', () => {});
  await new Promise((r) => idle.once('connect', r));
  assert.deepEqual([h.bridge.linkCount('ag-claude'), h.mcp.sessionCount('ag-claude')], [1, 1]);

  h.browser.setMcp(false);
  // So when the call returns: nothing listens, and nothing of the agent's connections is left.
  assert.equal(listener.address(), null);
  assert.equal(listener.wanted(), false);
  assert.equal(listener.barred(), OFF);
  assert.deepEqual([h.bridge.linkCount('ag-claude'), h.mcp.sessionCount('ag-claude')], [0, 0]);
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-claude')?.links, 0);
  assert.ok(h.viewOf(b).channels.every((x) => x.closed));
  // The sockets themselves are cut, not left to wind down: the one in use (told why, if the
  // word got out before the cut), and the idle one.
  const end = await cdp.closed();
  assert.ok(end.code === 1006 || (end.code === 1008 && end.reason === OFF), JSON.stringify(end));
  for (let i = 0; i < 400 && !idleClosed; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(idleClosed, true);
  await listener.sync();
  assert.equal(await canConnect(port), false);
  assert.ok(h.logs.includes(`[agents] ${OFF}: nothing is listening on this Mac`));
  // The tokens are still the agents': turning MCP off takes nothing away but the connections.
  assert.deepEqual(Object.keys(h.state.data.tokens!).sort(), ['ag-claude', 'ag-codex']);

  // While it is off no token is made (it would be shown, and not work): what an agent had
  // before is still what it has. Nothing opens.
  const kept = structuredClone(h.state.data.tokens);
  const flushed = h.state.flushed;
  assert.deepEqual(await listener.mint('ag-codex'), { refused: `${OFF}, so an agent on this Mac couldn't connect with it` });
  assert.deepEqual(h.state.data.tokens, kept);
  assert.equal(h.state.flushed, flushed);
  await listener.sync();
  assert.equal(listener.address(), null);
  // Taking one away is never refused.
  await listener.revoke('ag-codex');
  assert.deepEqual(Object.keys(h.state.data.tokens!), ['ag-claude']);
  assert.equal(listener.address(), null);

  // On again: the same token works as before; the conversation that was ended stays ended.
  h.browser.setMcp(true);
  await listener.sync();
  const back = listener.address()!;
  assert.equal((await request(back.port, 'GET', '/json/version', bearer(claude.token))).status, 200);
  assert.equal((await request(back.port, 'POST', '/mcp', { ...bearer(claude.token), ...json, 'mcp-session-id': session }, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))).status, 404);

  // This Mac taken off MCP's networks: the same, for the agents here.
  const again = socket(`ws://127.0.0.1:${back.port}/devtools/browser/bulkhead`, bearer(claude.token));
  await again.open();
  assert.equal(again.isOpen(), true);
  h.browser.setMcpListen('this_mac', false);
  assert.equal(listener.address(), null);
  assert.equal(h.bridge.linkCount('ag-claude'), 0);
  await again.closed();
  await listener.sync();
  assert.equal(await canConnect(back.port), false);
  const no = await listener.mint('ag-claude');
  assert.ok('refused' in no && /^MCP isn't set to listen on This Mac \(choose it under MCP Listen On in the Agents menu\), so an agent on this Mac couldn't connect with it$/.test(no.refused));
  assert.equal(h.browser.lentInfo(b)?.agent, 'ag-claude');
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);

  // Chosen again: back, with what the agent holds.
  h.browser.setMcpListen('this_mac', true);
  await listener.sync();
  const last = listener.address()!;
  const list = await request(last.port, 'GET', '/json/list', bearer(claude.token));
  assert.deepEqual(list.json.map((p: { id: string }) => p.id), [h.viewOf(b).targetId]);
});

test('asked again for every request: with MCP off and a port somehow still open, a request gets the same empty 404 as any other', async (t) => {
  const { h, b } = await started();
  // MCP as this listener is told it is, which a test can change without anything being told:
  // the listener that should have closed is still there, as it would be for a moment if the
  // change and a request arrived together.
  let settings = h.browser.mcp();
  const host = new Proxy(h.browser, {
    get(target, prop) {
      if (prop === 'mcp') return () => settings;
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const tokens = {
    all: (): Record<string, SavedToken> | undefined => h.state.data.tokens,
    set: (agent: string, token: SavedToken | null): void => {
      const all = (h.state.data.tokens ??= {});
      if (token) all[agent] = token;
      else delete all[agent];
    },
  };
  const listener = new LocalListener({ bridge: h.bridge, mcp: h.mcp, host, tokens, port: 0, log: (source, message) => h.logs.push(`[${source}] ${message}`), now: h.now });
  t.after(() => listener.close());
  const claude = (await listener.mint('ag-claude')) as Minted;
  const port = claude.port;
  assert.equal((await request(port, 'GET', '/json/version', bearer(claude.token))).status, 200);

  for (const now of [
    { on: false, listenOn: settings.listenOn },
    { on: true, listenOn: ['zerotier', 'tailscale', 'private_lan'] as const },
    { on: true, listenOn: [] },
  ]) {
    settings = now;
    assert.equal(await canConnect(port), true, 'the port is open: this is the check behind it');
    for (const [method, path, headers, body] of [
      ['GET', '/json/version', bearer(claude.token), undefined],
      ['GET', `/agent/${claude.token}/json/list`, {}, undefined],
      ['POST', '/mcp', { ...bearer(claude.token), 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })],
    ] as const) {
      const out = await request(port, method, path, headers, body);
      assert.deepEqual([out.status, out.text], [404, ''], `${method} ${path.slice(0, 20)} with ${JSON.stringify(now)}`);
    }
    const ws = socket(`ws://127.0.0.1:${port}/devtools/browser/bulkhead`, bearer(claude.token));
    assert.equal(await ws.refusedWith(), 404);
    assert.equal(h.bridge.linkCount('ag-claude'), 0);
    assert.equal(h.mcp.sessionCount('ag-claude'), 0);
  }
  assert.ok(h.logs.some((l) => l === "[agents] refused a connection on this Mac: MCP isn't listening on this Mac"));
  // And the next thing that has it look again closes it.
  await listener.sync();
  assert.equal(listener.address(), null);
  assert.equal(await canConnect(port), false);
  assert.equal(h.viewOf(b).channels.length, 0);
});
