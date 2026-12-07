// bulkhead-connect, the helper on an agent's machine, against a real remote-warp listener over
// TLS: what an agent on that machine sees before, while and after something is lent to it, who
// may use the helper's own endpoints, and what the helper keeps on disk.

import { test as plain, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { WebSocket } from 'ws';
import { cli, type Io } from '../../src/connect/cli.ts';
import { endpoints, pairAndSave, startHelper, type Running } from '../../src/connect/helper.ts';
import { Link, pair, type LinkOptions } from '../../src/connect/link.ts';
import { NOTHING_LENT, NO_TABS } from '../../src/connect/mcp.ts';
import { TOKEN_PREFIX, readState, stateFile, writeState } from '../../src/connect/state.ts';
import { decodePairingCode, encodePairingCode } from '../../src/core/pairing.ts';
import { encodeFrame } from '../../src/link/frames.ts';
import { createIdentity, fingerprintOf } from '../../src/link/identity.ts';
import { LINK_PROTOCOL } from '../../src/link/protocol.ts';
import { canConnect, freePort, remoteHarness, sleep, until } from './remote-harness.ts';

// These use real sockets. One that would wait for ever fails instead.
const test = (name: string, fn: (t: TestContext) => Promise<void> | void): Promise<void> => plain(name, { timeout: 30_000 }, fn);

// A helper in a hurry, so that a test doesn't wait seconds for what takes seconds.
const FAST: Partial<LinkOptions> = { retryMs: 40, strangerMs: 120, wrongMs: 120, strangerAfterMs: 150, connectMs: 3000 };

type Got = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };

// One request, with exactly the headers given (a Host of the caller's choosing included).
function request(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: string): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: { host: `127.0.0.1:${port}`, ...headers, ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}) }, agent: false }, (res) => {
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

// An MCP client of the helper's, as an agent's would be: it keeps the conversation it is given.
function mcpClient(port: number, token: string) {
  let session: string | undefined;
  let id = 0;
  const post = async (body: unknown): Promise<Got> => {
    const out = await request(port, 'POST', '/mcp', { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) }, JSON.stringify(body));
    if (typeof out.headers['mcp-session-id'] === 'string') session = out.headers['mcp-session-id'];
    return out;
  };
  return {
    post,
    session: () => session,
    forget: () => (session = undefined),
    init: () => post({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }),
    call: async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean; status: number; error?: { code: number; message: string } }> => {
      const out = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
      return { text: out.json?.result?.content?.[0]?.text ?? '', isError: out.json?.result?.isError === true, status: out.status, error: out.json?.error };
    },
  };
}

// A CDP client of the helper's over a WebSocket. Rejects with the status when it isn't let in.
function cdpClient(port: number, urlPath: string, headers: Record<string, string> = {}) {
  return new Promise<{ send: (method: string, params?: Record<string, unknown>) => Promise<any>; closed: Promise<{ code: number; reason: string }>; close: () => void }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${urlPath}`, { headers });
    const got: any[] = [];
    let seq = 0;
    const closed = new Promise<{ code: number; reason: string }>((r) => ws.once('close', (code, reason) => r({ code, reason: reason.toString('utf8') })));
    ws.on('message', (data) => got.push(JSON.parse(data.toString())));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`status ${res.statusCode}`)));
    ws.once('error', (e) => reject(e));
    ws.once('open', () =>
      resolve({
        send: async (method, params = {}) => {
          const id = ++seq;
          ws.send(JSON.stringify({ id, method, params }));
          let found: any;
          await until(() => Boolean((found = got.find((m) => m.id === id))), `the answer to ${method}`);
          return found;
        },
        closed,
        close: () => ws.terminate(),
      }),
    );
  });
}

// Bulkhead with remote warp at a port that stays the same, and an agent's machine: a folder
// for the helper's saved state, already paired as Atlas.
async function machine(t: TestContext, agent = 'ag-atlas') {
  const port = await freePort();
  const h = remoteHarness({ remote: { port } });
  t.after(() => h.remote.close());
  await h.start();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-connect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = stateFile('atlas', home);
  const offer = await h.remote.pairingCode(agent);
  assert.ok('code' in offer);
  const state = await pairAndSave(file, offer.code);
  await h.remote.sync();
  const logs: string[] = [];
  const start = async (): Promise<Running> => {
    const helper = await startHelper(state, { log: (m) => logs.push(m), version: '0.1.0', listen: 0, link: FAST });
    t.after(() => helper.stop());
    return helper;
  };
  return { h, home, file, state, logs, start, port };
}

test('the helper: nothing behind it until something is lent, the lent page while it is, and nothing again once it goes back', async (t) => {
  const { h, state, logs, start } = await machine(t);
  const helper = await start();
  const at = helper.port;
  const auth = { authorization: `Bearer ${state.token}` };
  const inPath = `/agent/${state.token}`;

  // Nothing is lent. Bulkhead isn't listening at all, and the helper answers for itself:
  // there is no browser to connect to, and no pages.
  assert.equal(h.remote.listening(), null);
  await until(() => logs.some((l) => l.includes('nothing is listening at')), 'the helper to have tried');
  assert.equal(helper.link.up, false);
  const none = await request(at, 'GET', '/json/version', auth);
  assert.equal(none.status, 503);
  assert.deepEqual(none.json, { error: 'Nothing is lent to this agent right now.' });
  assert.deepEqual((await request(at, 'GET', '/json/list', auth)).json, []);
  await assert.rejects(cdpClient(at, `${inPath}/devtools/browser/bulkhead`), /status 503/);
  // MCP is there all the same, with the same tools as when something is lent, and says so.
  const agent = mcpClient(at, state.token);
  const init = await agent.init();
  assert.equal(init.status, 200);
  assert.match(agent.session() ?? '', /^[A-Za-z0-9_-]{24}$/);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.json.result.serverInfo, { name: 'bulkhead', title: 'Bulkhead', version: '0.1.0' });
  assert.match(init.json.result.instructions, /as Atlas\./);
  assert.equal((await agent.post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = await agent.post({ jsonrpc: '2.0', id: 9, method: 'tools/list' });
  assert.deepEqual(tools.json.result.tools.map((x: { name: string }) => x.name), ['list_tabs', 'snapshot', 'act', 'navigate', 'set_status', 'notify', 'request_user', 'hand_back']);
  assert.deepEqual(await agent.call('list_tabs'), { text: NO_TABS, isError: false, status: 200, error: undefined });
  for (const name of ['snapshot', 'act', 'navigate', 'notify', 'request_user', 'set_status', 'hand_back']) assert.deepEqual(await agent.call(name, { tab: 'x', text: 'hi' }), { text: NOTHING_LENT, isError: true, status: 200, error: undefined }, name);
  assert.equal(h.mcp.sessionCount(), 0, 'none of that reached Bulkhead');
  assert.equal(h.activity.filter((e) => e.agent === 'ag-atlas' && e.what !== 'paired').length, 0);

  // Something is lent. Within a moment the helper is let in, and the same endpoints have the
  // page behind them.
  const tab = await h.lend('ag-atlas', 'https://one.contoso.test/');
  await until(() => helper.link.up, 'the helper to be let in');
  assert.equal(helper.link.agent, 'Atlas');
  const target = h.viewOf(tab).targetId;
  const version = await request(at, 'GET', `${inPath}/json/version`);
  assert.equal(version.status, 200);
  assert.deepEqual(version.json, { Browser: 'Bulkhead/0.1.0 Chrome/156.0.0.0', 'Protocol-Version': '1.3', 'User-Agent': 'Mozilla/5.0 (test)', 'V8-Version': '15.6', webSocketDebuggerUrl: `ws://127.0.0.1:${at}${inPath}/devtools/browser/bulkhead` });
  assert.equal((await request(at, 'GET', '/json/version', auth)).json.webSocketDebuggerUrl, `ws://127.0.0.1:${at}/devtools/browser/bulkhead`);
  assert.deepEqual((await request(at, 'GET', '/json/list', auth)).json, [{ id: target, type: 'page', title: 'Title of https://one.contoso.test/', url: 'https://one.contoso.test/' }]);
  const cdp = await cdpClient(at, `${inPath}/devtools/browser/bulkhead`);
  assert.deepEqual(((await cdp.send('Target.getTargets')).result.targetInfos as { targetId: string }[]).map((x) => x.targetId), [target]);
  assert.ok((await cdp.send('Target.attachToTarget', { targetId: target, flatten: true })).result.sessionId);
  assert.equal(h.bridge.linkCount('ag-atlas'), 1);
  // The conversation the agent started before anything was lent now reaches Bulkhead.
  const listed = await agent.call('list_tabs');
  assert.deepEqual((JSON.parse(listed.text).tabs as { tab: string }[]).map((x) => x.tab), [tab]);
  assert.equal(h.mcp.sessionCount('ag-atlas'), 1);
  assert.equal((await agent.call('set_status', { status: 'working' })).isError, false);
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-atlas')?.status, 'working');

  // It goes back. The CDP client is disconnected and told why, and nothing is behind the
  // endpoints again.
  await h.run({ type: 'return', id: tab });
  const end = await cdp.closed;
  assert.equal(end.code, 1008);
  assert.match(end.reason, /nothing is lent to it any more/);
  await until(() => !helper.link.up, 'the helper to be cut off');
  assert.equal((await request(at, 'GET', '/json/version', auth)).status, 503);
  assert.deepEqual((await request(at, 'GET', '/json/list', auth)).json, []);
  assert.deepEqual(await agent.call('list_tabs'), { text: NO_TABS, isError: false, status: 200, error: undefined });
  assert.equal((await agent.call('snapshot', { tab })).text, NOTHING_LENT);
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
  assert.ok(logs.some((l) => l.includes('disconnected from Bulkhead: nothing is lent to it any more')));

  // Lent again: the agent's conversation carries on, without the agent starting over.
  const again = await h.lend('ag-atlas', 'https://two.contoso.test/');
  await until(() => helper.link.up, 'the helper to be let in again');
  assert.deepEqual((JSON.parse((await agent.call('list_tabs')).text).tabs as { tab: string }[]).map((x) => x.tab), [again]);
  // Bulkhead forgetting the conversation (it does after a long silence) is made good as well.
  h.mcp.endAgent('ag-atlas');
  assert.deepEqual((JSON.parse((await agent.call('list_tabs')).text).tabs as { tab: string }[]).map((x) => x.tab), [again]);
  // Several calls at once on a conversation Bulkhead hasn't seen yet start one there, not many.
  h.mcp.endAgent('ag-atlas');
  await Promise.all([agent.call('list_tabs'), agent.call('list_tabs'), agent.call('list_tabs')]);
  assert.equal(h.mcp.sessionCount('ag-atlas'), 1);
  // The agent ending its conversation ends the one in Bulkhead too.
  assert.equal((await request(at, 'DELETE', '/mcp', { ...auth, 'mcp-session-id': agent.session()! })).status, 204);
  await until(() => h.mcp.sessionCount('ag-atlas') === 0, 'the conversation in Bulkhead to end');
  assert.equal((await agent.call('list_tabs')).status, 404);

  // The kill switch, with a CDP client attached.
  const second = await cdpClient(at, `${inPath}/devtools/browser/bulkhead`);
  h.browser.killSwitch();
  assert.equal((await second.closed).code, 1008);
  await until(() => !helper.link.up, 'the helper to be cut off');

  // Stopped, the helper's own port is closed.
  await helper.stop();
  assert.equal(await canConnect(at), false);
});

test('the helper\'s endpoints answer to its token, on this machine, and never to a web page', async (t) => {
  const { h, state, start } = await machine(t);
  const helper = await start();
  const at = helper.port;
  const auth = { authorization: `Bearer ${state.token}` };
  await h.lend('ag-atlas', 'https://one.contoso.test/');
  await until(() => helper.link.up, 'the helper to be let in');
  assert.match(state.token, new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`));

  // With the token: answered.
  assert.equal((await request(at, 'GET', '/json/version', auth)).status, 200);
  assert.equal((await request(at, 'GET', '/json/version', { ...auth, host: `localhost:${at}` })).status, 200);
  const ok = await request(at, 'GET', `/agent/${state.token}/json/list/`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');

  // Without it, with another, with Bulkhead's own kind of token, or in the wrong place: the
  // same empty 404, whatever was asked for.
  const other = `${TOKEN_PREFIX}${'A'.repeat(43)}`;
  for (const [urlPath, headers] of [
    ['/json/version', {}],
    ['/json/version', { authorization: `Bearer ${other}` }],
    ['/json/version', { authorization: state.token }],
    ['/json/version', { authorization: `Basic ${state.token}` }],
    ['/json/version', { authorization: `Bearer ${state.token} x` }],
    [`/agent/${other}/json/version`, {}],
    [`/agent/${state.token.slice(0, -1)}/json/version`, {}],
    [`/json/version?token=${state.token}`, {}],
    ['/mcp', {}],
    ['/', {}],
  ] as const) {
    const out = await request(at, urlPath === '/mcp' ? 'POST' : 'GET', urlPath, { 'content-type': 'application/json', ...headers }, urlPath === '/mcp' ? '{}' : undefined);
    assert.deepEqual([out.status, out.text], [404, ''], `${urlPath} ${JSON.stringify(headers)}`);
  }
  // A page in a browser on this machine, even one that somehow had the token: refused, by its
  // Origin, by the browser's own mark, and by the name it used for the address.
  const fromAPage: Record<string, string>[] = [{ origin: 'https://evil.example' }, { origin: 'null' }, { origin: `http://127.0.0.1:${at}` }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-origin' }, { host: 'evil.example' }, { host: `evil.example:${at}` }, { host: '127.0.0.1' }, { host: `127.0.0.1:${at + 1}` }];
  for (const headers of fromAPage) {
    const out = await request(at, 'GET', '/json/version', { ...auth, ...headers });
    assert.deepEqual([out.status, out.text], [404, ''], JSON.stringify(headers));
    const post = await request(at, 'POST', '/mcp', { ...auth, 'content-type': 'application/json', ...headers }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
    assert.deepEqual([post.status, post.text], [404, ''], JSON.stringify(headers));
  }
  await assert.rejects(cdpClient(at, '/devtools/browser/bulkhead'), /status 404/);
  await assert.rejects(cdpClient(at, `/agent/${other}/devtools/browser/bulkhead`), /status 404/);
  await assert.rejects(cdpClient(at, `/agent/${state.token}/devtools/browser/bulkhead`, { origin: 'https://evil.example' }), /status 404/);
  await assert.rejects(cdpClient(at, `/agent/${state.token}/devtools/page/ABC`), /status 404/);
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.equal(h.mcp.sessionCount(), 0);
  // With the token in a header, the WebSocket is let in too.
  const cdp = await cdpClient(at, '/devtools/browser/bulkhead', auth);
  assert.ok((await cdp.send('Browser.getVersion')).result);
  cdp.close();

  // MCP's own rules, for someone who does have the token.
  const json = { ...auth, 'content-type': 'application/json' };
  assert.deepEqual([(await request(at, 'GET', '/mcp', auth)).status, (await request(at, 'GET', '/mcp', auth)).headers.allow], [405, 'POST, DELETE']);
  assert.equal((await request(at, 'POST', '/mcp', { ...auth, 'content-type': 'text/plain' }, '{}')).status, 415);
  assert.equal((await request(at, 'POST', '/mcp', json, 'not json')).status, 400);
  assert.equal((await request(at, 'POST', '/mcp', json, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status, 400, 'no conversation yet');
  assert.equal((await request(at, 'POST', '/mcp', { ...json, 'mcp-session-id': 'nobody-knows-this-one' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status, 404);
  assert.equal((await request(at, 'DELETE', '/mcp', { ...auth, 'mcp-session-id': 'nobody-knows-this-one' })).status, 404);
  assert.equal((await request(at, 'POST', '/mcp', json, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(4 * 1024 * 1024) }))).status, 413);
  assert.equal((await request(at, 'POST', '/mcp', json, '[]')).status, 400);
  const agent = mcpClient(at, state.token);
  await agent.init();
  const batch = await agent.post([{ jsonrpc: '2.0', id: 3, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/cancelled' }, { jsonrpc: '2.0', id: 4, method: 'resources/list' }, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'steal_cookies' } }, 7]);
  assert.deepEqual(batch.json, [
    { jsonrpc: '2.0', id: 3, result: {} },
    { jsonrpc: '2.0', id: 4, error: { code: -32601, message: 'Method not found' } },
    { jsonrpc: '2.0', id: 5, error: { code: -32602, message: 'Unknown tool' } },
    { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
  ]);
  // A client that keeps starting over doesn't pile conversations up: the oldest gives way.
  const first = agent.session()!;
  for (let i = 0; i < 16; i++) {
    agent.forget();
    await agent.init();
  }
  assert.equal(helper.mcp.sessionCount(), 16);
  assert.equal((await request(at, 'POST', '/mcp', { ...json, 'mcp-session-id': first }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status, 404);
});

test('the helper tells too early from unknown from the wrong Bulkhead, and says nothing to the wrong one', async (t) => {
  const { h, state, logs, start, port } = await machine(t);

  // Paired, with nothing lent to it, while Bulkhead listens for someone else: turned away at
  // the door, and it keeps trying at its usual pace. That is not a failure at Bulkhead's end.
  h.key('ag-nightly');
  await h.lend('ag-nightly', 'https://nightly.contoso.test/');
  const helper = await start();
  await until(() => logs.some((l) => l.includes('is there, and nothing is lent to this agent: waiting')), 'the helper to be turned away');
  await sleep(150);
  assert.equal(helper.link.up, false);
  assert.deepEqual(h.refusals(), []);
  assert.equal(logs.filter((l) => l.includes('nothing is lent to this agent: waiting')).length, 1, 'said once, however often it tries');
  // Lent something, it is in at its next try.
  await h.lend('ag-atlas', 'https://atlas.contoso.test/');
  await until(() => helper.link.up, 'the helper to be let in');
  assert.ok(logs.some((l) => /connected to Bulkhead at 127\.0\.0\.1:\d+ as Atlas/.test(l)));

  // Unpaired in Bulkhead while its helper is still running: now its key is a stranger's. While
  // a pairing code waits, a stranger is held a moment for its secret, and from that the helper
  // knows it isn't known, says so, and tries far less often.
  assert.equal(h.browser.setPairing('ag-atlas', null), null);
  await until(() => !helper.link.up, 'the helper to be cut off');
  assert.ok('code' in (await h.remote.pairingCode('ag-atlas')));
  await until(() => logs.some((l) => l.includes("doesn't know this helper's key")), 'the helper to find out');
  assert.match(logs.at(-1) ?? '', /Pair again with a new code, or stop this helper/);
  await helper.stop();

  // Something else at Bulkhead's address, with another certificate: the helper says nothing
  // to it at all.
  await h.remote.close();
  const impostor = createIdentity('Bulkhead');
  let heard = 0;
  const server = tls.createServer({ key: impostor.key, cert: impostor.cert, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.3', ALPNProtocols: [LINK_PROTOCOL] }, (socket) => {
    socket.on('error', () => {});
    socket.on('data', (c: Buffer) => (heard += c.length));
    // What Bulkhead would say to a helper it lets in.
    socket.write(encodeFrame({ t: 'hello', v: 1, agent: 'Atlas' }));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => server.close());
  const said: string[] = [];
  let ups = 0;
  const link = new Link({ host: '127.0.0.1', port, key: state.key, cert: state.cert, bulkhead: state.bulkhead, log: (m) => said.push(m), onUp: () => (ups += 1), ...FAST });
  t.after(() => link.stop());
  link.start();
  await until(() => said.some((l) => l.includes("isn't the Bulkhead this helper was paired with")), 'the helper to notice');
  await sleep(300);
  assert.equal(link.up, false);
  assert.equal(ups, 0);
  assert.equal(heard, 0);
  assert.equal(link.openCdp({ message: () => {}, closed: () => {} }), null);
  assert.equal(await link.mcp(undefined, {}), null);
  assert.deepEqual(await link.list(), []);
  assert.equal(await link.version(), null);
  assert.equal(said.filter((l) => l.includes("isn't the Bulkhead")).length, 1);
  // Stopped, it tries no more.
  link.stop();
  server.close();
  await sleep(200);
  const before = said.length;
  await sleep(200);
  assert.equal(said.length, before);
});

test('what the helper keeps: one file for each agent, readable by its owner only, with a key that never leaves it', async (t) => {
  const port = await freePort();
  const h = remoteHarness({ remote: { port } });
  t.after(() => h.remote.close());
  await h.start();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-connect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  let running: Running | null = null;
  // Whatever happens below, a helper that was started is stopped: a failure mustn't leave one
  // listening, and the test run waiting on it.
  t.after(async () => {
    await (running as Running | null)?.stop();
  });
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), home, version: '0.1.0 (test)', program: ['/usr/local/bin/node', '/opt/bulkhead/bulkhead-connect.cjs'], running: (r) => (running = r) };
  const run = async (...argv: string[]): Promise<number> => {
    out.length = 0;
    err.length = 0;
    return cli(argv, io);
  };

  // What can't work says so, and changes nothing.
  assert.equal(await run('--version'), 0);
  assert.deepEqual(out, ['bulkhead-connect 0.1.0 (test)']);
  assert.equal(await run('--help'), 0);
  assert.match(out[0]!, /bulkhead-connect pair <code>/);
  assert.equal(await run(), 0);
  for (const [argv, code, why] of [
    [['pair'], 2, /pair needs the code from Bulkhead/],
    [['pair', 'hello'], 1, /isn't a Bulkhead pairing code/],
    [['show'], 2, /nothing is paired here yet/],
    [['run', '--name', 'atlas'], 2, /nothing is paired here as "atlas" yet/],
    [['launchd'], 2, /nothing is paired here yet/],
    [['dance'], 2, /unknown command "dance"/],
    [['show', '--name'], 2, /--name needs a value/],
    [['show', '--name', '../../etc/passwd'], 1, /can't be a name here/],
    [['show', '--colour', 'red'], 2, /unknown option --colour/],
    [['pair', 'bhk1_x', '--port', '99999'], 2, /--port must be a port number/],
  ] as const) {
    assert.equal(await run(...argv), code, argv.join(' '));
    assert.match(err.join('\n'), why, argv.join(' '));
  }
  assert.equal(await run('forget'), 0);
  assert.deepEqual(fs.readdirSync(home), []);

  // Pairing.
  const offer = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in offer);
  const listen = await freePort();
  assert.equal(await run('pair', offer.code, '--name', 'atlas', '--port', String(listen)), 0, err.join('\n'));
  const file = path.join(home, '.bulkhead-connect', 'atlas.json');
  const state = readState(file);
  assert.ok(state);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['atlas.json']);
  assert.deepEqual({ host: state.host, port: state.port, agent: state.agent, listen: state.listen }, { host: '127.0.0.1', port, agent: 'Atlas', listen });
  // The code is spent and is kept nowhere; the key Bulkhead has is this file's certificate's.
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(!saved.includes(decodePairingCode(offer.code).secret));
  assert.ok(!saved.includes(offer.code));
  assert.equal(h.browser.pairing('ag-atlas')?.fingerprint, fingerprintOf(state.cert));
  assert.ok(!JSON.stringify(h.state.data).includes(state.token), "the helper's token is nothing Bulkhead knows");
  const e = endpoints(state);
  assert.match(out[0]!, /Paired with Bulkhead as Atlas \(Bulkhead at 127\.0\.0\.1:\d+\)\./);
  assert.ok(out[0]!.includes(`MCP   ${e.mcp}`) && out[0]!.includes(`Authorization: Bearer ${state.token}`) && out[0]!.includes(`CDP   ${e.cdp}`));
  assert.match(out[0]!, /Start the helper: {3}bulkhead-connect run --name atlas/);

  assert.equal(await run('show', '--name', 'atlas'), 0);
  assert.ok(out[0]!.includes(e.cdp));
  assert.equal(await run('launchd', '--name', 'atlas'), 0);
  assert.match(out[0]!, /<key>Label<\/key><string>com\.enuclea\.bulkhead-connect\.atlas<\/string>/);
  assert.ok(out[0]!.includes('<string>/usr/local/bin/node</string>\n    <string>/opt/bulkhead/bulkhead-connect.cjs</string>\n    <string>run</string>\n    <string>--name</string>\n    <string>atlas</string>'));
  assert.ok(!out[0]!.includes(state.token), 'the service definition carries no secret');

  // A file someone made readable is narrowed again the next time it is read.
  fs.chmodSync(file, 0o644);
  readState(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // Pairing again under the same name: a new key, and the same token and port, so what the
  // agent was told about this machine still holds.
  const second = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in second);
  assert.equal(await run('pair', second.code, '--name', 'atlas'), 0, err.join('\n'));
  const next = readState(file)!;
  assert.notEqual(next.key, state.key);
  assert.notEqual(next.cert, state.cert);
  assert.deepEqual([next.token, next.listen], [state.token, state.listen]);
  assert.equal(h.browser.pairing('ag-atlas')?.fingerprint, fingerprintOf(next.cert));
  // A pairing that fails leaves the one before it as it was.
  assert.equal(await run('pair', second.code, '--name', 'atlas'), 1);
  assert.match(err.join('\n'), /didn't accept the code|Nothing answered/);
  assert.deepEqual(readState(file), next);
  // Another agent on this machine is another name, with a file, a key and a token of its own.
  const forNightly = await h.remote.pairingCode('ag-nightly');
  assert.ok('code' in forNightly);
  assert.equal(await run('pair', forNightly.code, '--name', 'nightly', '--port', String(await freePort())), 0, err.join('\n'));
  const nightly = readState(stateFile('nightly', home))!;
  assert.equal(nightly.agent, 'Nightly');
  assert.notEqual(nightly.token, next.token);
  assert.notEqual(nightly.key, next.key);

  // Running it.
  await h.lend('ag-atlas', 'https://one.contoso.test/');
  const done = run('run', '--name', 'atlas');
  await until(() => running !== null, 'the helper to start');
  const helper = running as unknown as Running;
  assert.equal(helper.port, listen);
  await until(() => helper.link.up, 'the helper to be let in', 8000);
  assert.equal((await request(listen, 'GET', '/json/version', { authorization: `Bearer ${next.token}` })).status, 200);
  assert.equal((await request(listen, 'GET', '/json/version', { authorization: `Bearer ${nightly.token}` })).status, 404, "another agent's token is no use here");
  assert.ok(err.some((l) => /^\d{4}-\d\d-\d\dT.* bulkhead-connect 0\.1\.0 \(test\) for Atlas: serving MCP and CDP on 127\.0\.0\.1:\d+/.test(l)));
  assert.ok(!err.join('\n').includes(next.token), 'the token is not written to the log');
  // A second helper for the same agent can't have the port: it says so and stops.
  assert.equal(await cli(['run', '--name', 'atlas'], { ...io, running: undefined, out: () => {}, err: (s) => err.push(s) }), 1);
  assert.match(err.join('\n'), /can't listen on 127\.0\.0\.1:\d+/);
  await helper.stop();
  assert.equal(await done, 0);
  assert.equal(await canConnect(listen), false);

  // A saved state that isn't one is refused in words, not used.
  writeState(file, { ...next, cert: nightly.cert });
  assert.throws(() => readState(file), /is damaged: its key and certificates don't fit together\. Pair again/);
  for (const bad of ['', 'not json', '{}', JSON.stringify({ ...next, v: 2 }), JSON.stringify({ ...next, token: 'short' }), JSON.stringify({ ...next, port: 0 }), JSON.stringify({ ...next, key: undefined })]) {
    fs.writeFileSync(file, bad);
    assert.throws(() => readState(file), /isn't a saved pairing/, bad);
  }
  assert.equal(await run('run', '--name', 'atlas'), 1);
  assert.match(err.join('\n'), /isn't a saved pairing/);
  // Forgetting deletes this machine's side.
  assert.equal(await run('forget', '--name', 'atlas'), 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readState(file), null);
});

test('pairing at another address than the code names: the helper goes where it is told, and the code\'s pin still says who it is talking to', async (t) => {
  // Bulkhead listens on more than one network, and names one address in a code. A machine
  // that reaches it by another network says so.
  const port = await freePort();
  const h = remoteHarness({ remote: { port } });
  t.after(() => h.remote.close());
  await h.start();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-connect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), home, version: '0.1.0 (test)' };

  const offer = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in offer);
  // The code as it would read had it named an address this machine can't reach.
  const real = decodePairingCode(offer.code);
  const elsewhere = encodePairingCode({ ...real, host: '192.0.2.77', port: 9 });
  assert.equal(await cli(['pair', elsewhere, '--name', 'atlas', '--bulkhead-port', '0'], io), 2);
  assert.match(err.join('\n'), /--bulkhead-port must be a port number/);
  assert.equal(await cli(['pair', elsewhere, '--name', 'atlas', '--bulkhead-host', '127.0.0.1', '--bulkhead-port', String(port)], io), 0, err.join('\n'));
  // What it keeps is where it reached Bulkhead, so that is where the helper goes from now on.
  const state = readState(stateFile('atlas', home));
  assert.deepEqual({ host: state?.host, port: state?.port, agent: state?.agent }, { host: '127.0.0.1', port, agent: 'Atlas' });
  assert.equal(h.browser.pairing('ag-atlas')?.fingerprint, fingerprintOf(state!.cert));
  assert.match(out.join('\n'), /Bulkhead at 127\.0\.0\.1:\d+/);

  // Another address is no way round the pin. A different Bulkhead answers at the address
  // given: it is told nothing, and nothing is paired with it.
  const other = remoteHarness();
  t.after(() => other.remote.close());
  await other.start();
  const theirs = await other.remote.pairingCode('ag-atlas');
  assert.ok('code' in theirs);
  const again = await h.remote.pairingCode('ag-nightly');
  assert.ok('code' in again);
  await assert.rejects(pair(again.code, { host: '127.0.0.1', port: theirs.port, timeoutMs: 3000 }), /isn't the Bulkhead that made this code: its certificate doesn't match the code's\. Nothing was sent to it\./);
  assert.equal(other.browser.pairing('ag-atlas'), null);
  assert.equal(other.browser.pairing('ag-nightly'), null);
  assert.equal(h.browser.pairing('ag-nightly'), null);
  assert.ok(!other.logs.join('\n').includes(decodePairingCode(again.code).secret));
});
