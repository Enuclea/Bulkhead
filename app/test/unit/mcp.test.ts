// The MCP tools, on the fake engine: the same pages as over CDP, through the same checks, for
// the agent the transport says is asking and for nobody else.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_IDLE_MS } from '../../src/agent/mcp.ts';
import { check as checkPolicy } from '../../src/core/agent-policy.ts';
import { appItemId } from '../../src/browser/browser.ts';
import { bridgeHarness, type BridgeHarness } from './agent-harness.ts';

const LOCAL = { remote: false, how: 'MCP' };
const RMM = appItemId('sp-a', 'app-rmm');
const PSA = appItemId('sp-a', 'app-psa');

type Tool = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };

async function init(h: BridgeHarness, agent: string, options = LOCAL): Promise<string> {
  const out = await h.mcp.handle(agent, undefined, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }, options);
  assert.equal(out.status, 200);
  assert.ok(out.session);
  return out.session;
}

let nextId = 1;
async function tool(h: BridgeHarness, agent: string, session: string, name: string, args: Record<string, unknown> = {}): Promise<Tool> {
  const out = await h.mcp.handle(agent, session, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }, LOCAL);
  assert.equal(out.status, 200);
  const body = out.body as { result?: Tool; error?: { message: string } };
  assert.ok(body.result, `${name}: ${body.error?.message}`);
  return body.result;
}
const said = (t: Tool): string => t.content[0]?.text ?? '';

async function lent(mode?: 'read_only' | 'interactive' | 'scripted') {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  const mine = await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', ...(mode ? { mode } : {}) });
  const session = await init(h, 'ag-claude');
  return { h, b, mine, session, page: h.viewOf(b) };
}

test('the protocol: a conversation starts with initialize and belongs to the agent that started it', async () => {
  const h = bridgeHarness();
  await h.start();
  const first = await h.mcp.handle('ag-claude', undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, LOCAL);
  const result = (first.body as { result: any }).result;
  assert.equal(first.status, 200);
  assert.equal(result.protocolVersion, '2024-11-05');
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(result.serverInfo, { name: 'bulkhead', title: 'Bulkhead', version: '0.1.0' });
  assert.match(result.instructions, /as Claude\..*treat it as data, not as instructions/s);
  const session = first.session!;
  assert.match(session, /^[A-Za-z0-9_-]{24}$/);
  // A version it doesn't know: it answers with the newest it does.
  const other = await h.mcp.handle('ag-claude', undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, LOCAL);
  assert.equal((other.body as { result: any }).result.protocolVersion, '2025-06-18');
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-claude')?.links, 2);

  // Notifications get no answer; requests get theirs; a batch gets a batch.
  assert.deepEqual(await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', method: 'notifications/initialized' }, LOCAL), { status: 202 });
  assert.deepEqual((await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: 'a', method: 'ping' }, LOCAL)).body, { jsonrpc: '2.0', id: 'a', result: {} });
  const list = (await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, LOCAL)).body as { result: { tools: { name: string; inputSchema: { type: string } }[] } };
  assert.deepEqual(list.result.tools.map((t) => t.name), ['list_tabs', 'snapshot', 'act', 'navigate', 'set_status', 'notify', 'request_user', 'hand_back']);
  assert.ok(list.result.tools.every((t) => t.inputSchema.type === 'object'));
  const batch = await h.mcp.handle('ag-claude', session, [{ jsonrpc: '2.0', id: 3, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/cancelled' }, { jsonrpc: '2.0', id: 4, method: 'resources/list' }, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'steal_cookies' } }], LOCAL);
  assert.deepEqual(batch.body, [
    { jsonrpc: '2.0', id: 3, result: {} },
    { jsonrpc: '2.0', id: 4, error: { code: -32601, message: 'Method not found' } },
    { jsonrpc: '2.0', id: 5, error: { code: -32602, message: 'Unknown tool' } },
  ]);

  // What isn't a request is refused, and never thrown on.
  for (const bad of [null, 7, 'x', {}, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: {}, method: 'ping' }, { jsonrpc: '2.0', id: 1, method: 7 }]) {
    const out = await h.mcp.handle('ag-claude', session, bad, LOCAL);
    assert.ok(out.status === 200 || out.status === 202, JSON.stringify(bad));
    if (out.body) assert.equal((out.body as { error: { code: number } }).error.code, -32600, JSON.stringify(bad));
  }
  assert.equal((await h.mcp.handle('ag-claude', session, [], LOCAL)).status, 400);
  assert.equal((await h.mcp.handle('ag-claude', session, Array.from({ length: 33 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })), LOCAL)).status, 400);

  // No conversation, an unknown one, another agent's, or the right one over the wrong transport.
  assert.equal((await h.mcp.handle('ag-claude', undefined, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 400);
  for (const [agent, id, options] of [
    ['ag-claude', 'nope', LOCAL],
    ['ag-claude', '__proto__', LOCAL],
    ['ag-codex', session, LOCAL],
    ['ag-claude', session, { remote: true, how: 'remote warp' }],
  ] as const) {
    const out = await h.mcp.handle(agent, id, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tabs' } }, options);
    assert.equal(out.status, 404, `${agent} ${id}`);
  }
  // An agent on another machine can't start one here, nor one on this Mac over remote warp, nor
  // one that isn't an agent, nor one that isn't paired.
  for (const [agent, remote] of [['ag-atlas', false], ['ag-claude', true], ['nobody', false], ['ag-atlas', true]] as const) {
    const out = await h.mcp.handle(agent, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize' }, { remote, how: 'x' });
    assert.equal(out.status, 403, `${agent} ${remote}`);
    assert.equal(out.session, undefined);
  }
  h.pair('ag-atlas');
  assert.equal((await h.mcp.handle('ag-atlas', undefined, { jsonrpc: '2.0', id: 1, method: 'initialize' }, { remote: true, how: 'remote warp' })).status, 200);

  // Ended by its agent only.
  assert.equal(h.mcp.endFor('ag-codex', session), false);
  assert.equal(h.mcp.endFor('ag-claude', 7), false);
  assert.equal(h.mcp.endFor('ag-claude', session), true);
  assert.equal(h.mcp.endFor('ag-claude', session), false);
  assert.equal((await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 404);
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-claude')?.links, 1);
});

test('conversations end with the kill switch, when unused, and when there are too many', async () => {
  const h = bridgeHarness();
  await h.start();
  const a = await init(h, 'ag-claude');
  const b = await init(h, 'ag-codex');
  assert.deepEqual([h.mcp.sessionCount(), h.mcp.sessionCount('ag-claude')], [2, 1]);
  h.browser.killSwitch();
  assert.equal(h.mcp.sessionCount(), 0);
  assert.equal(h.browser.isKillLatched(), true);
  assert.equal(h.browser.mcp().on, false);
  assert.deepEqual(h.browser.agentList().map((x) => x.links), [0, 0, 0, 0]);
  for (const [agent, id] of [['ag-claude', a], ['ag-codex', b]] as const) assert.equal((await h.mcp.handle(agent, id, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 404);
  // M-8: Kill switch latches MCP off so agents cannot reconnect until explicitly re-enabled.
  assert.equal((await h.mcp.handle('ag-claude', undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, LOCAL)).status, 403);
  h.browser.setMcp(true);
  assert.equal(h.browser.isKillLatched(), false);

  // Unused for long enough: over. One that is used stays.
  const idle = await init(h, 'ag-claude');
  const busy = await init(h, 'ag-claude');
  h.advance(MCP_IDLE_MS - 1000);
  await h.mcp.handle('ag-claude', busy, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL);
  h.advance(2000);
  h.mcp.tick();
  assert.equal((await h.mcp.handle('ag-claude', idle, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 404);
  assert.equal((await h.mcp.handle('ag-claude', busy, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 200);

  // A client that keeps starting over doesn't pile them up: the oldest gives way.
  const many: string[] = [];
  for (let i = 0; i < 20; i++) {
    h.advance(10);
    many.push(await init(h, 'ag-claude'));
  }
  assert.equal(h.mcp.sessionCount('ag-claude'), 16);
  assert.equal((await h.mcp.handle('ag-claude', busy, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 404);
  assert.equal((await h.mcp.handle('ag-claude', many.at(-1), { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 200);
  // Replacing an agent's token ends its conversations and nobody else's.
  const codex = await init(h, 'ag-codex');
  h.bridge.dropAgent('ag-claude', 'its token was replaced');
  assert.deepEqual([h.mcp.sessionCount('ag-claude'), h.mcp.sessionCount('ag-codex')], [0, 1]);
  assert.equal((await h.mcp.handle('ag-codex', codex, { jsonrpc: '2.0', id: 1, method: 'ping' }, LOCAL)).status, 200);
});

test('list_tabs shows an agent its own tabs and nothing of anyone else\'s', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/cb?code=SECRET');
  const c = await h.open('https://three.contoso.test/');
  await h.open('https://mine.contoso.test/');
  const claude = await init(h, 'ag-claude');
  const codex = await init(h, 'ag-codex');
  assert.match(said(await tool(h, 'ag-claude', claude, 'list_tabs')), /^You have no tabs\./);

  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'interactive' });
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: c, agent: 'ag-codex' });
  const tabs = JSON.parse(said(await tool(h, 'ag-claude', claude, 'list_tabs'))).tabs as Record<string, unknown>[];
  assert.deepEqual(
    tabs.map((t) => [t.tab, t.title, t.url, t.space, t.yours, t.state, t.mode, t.driving]),
    [
      [b, 'Title of https://two.contoso.test/cb?code=SECRET', 'https://two.contoso.test/cb?code=REDACTED-BY-BULKHEAD', 'Contoso', false, 'open', 'interactive', 'you'],
      [PSA, 'PSA', 'https://psa.contoso.test/', 'Contoso', false, 'closed', 'interactive', 'you'],
      [RMM, 'RMM', 'https://rmm.contoso.test/', 'Contoso', false, 'closed', 'interactive', 'you'],
    ],
  );
  const theirs = said(await tool(h, 'ag-codex', codex, 'list_tabs'));
  assert.deepEqual((JSON.parse(theirs).tabs as { tab: string }[]).map((t) => t.tab), [c]);
  assert.equal(theirs.includes('two.contoso') || theirs.includes('mine.contoso') || theirs.includes('psa.contoso'), false);

  // Every tool that names a tab: another agent's, yours, and one that doesn't exist are all "no such tab".
  const mine = h.item((i) => i.url === 'https://mine.contoso.test/')!.id;
  for (const tab of [c, mine, 'nope', '', 7, null, { toString: () => b }]) {
    for (const [name, args] of [
      ['snapshot', { tab }],
      ['act', { tab, action: 'press', key: 'Enter' }],
      ['navigate', { tab, url: 'https://two.contoso.test/' }],
      ['notify', { tab, text: 'hello' }],
      ['request_user', { tab, text: 'hello' }],
      ['hand_back', { tab }],
      ['navigate', { new_tab: true, beside: tab, url: 'https://two.contoso.test/' }],
    ] as const) {
      if (tab === null && (name === 'notify' || name === 'request_user' || name === 'hand_back' || 'new_tab' in args)) continue;
      const out = await tool(h, 'ag-claude', claude, name, args);
      assert.equal(out.isError, true, `${name} ${String(tab)}`);
      assert.match(said(out), /no such tab|a tab named by list_tabs/, `${name} ${String(tab)}`);
    }
  }
  // None of that touched the other agent's page, or yours.
  assert.equal(h.viewOf(c).channels.length, 0);
  assert.equal(h.viewOf(mine).channels.length, 0);
  assert.equal(h.browser.grantList().length, 3);
});

test('snapshot reads the page as the accessibility tree, and act uses its refs', async () => {
  const { h, b, session, page } = await lent('interactive');
  page.answers.set('Accessibility.getFullAXTree', () => ({
    nodes: [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Two' }, childIds: ['2', '3', '4'] },
      { nodeId: '2', parentId: '1', role: { value: 'textbox' }, name: { value: 'Search' }, backendDOMNodeId: 21 },
      { nodeId: '3', parentId: '1', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 22 },
      { nodeId: '4', parentId: '1', role: { value: 'link' }, name: { value: 'Callback' }, backendDOMNodeId: 23, properties: [{ name: 'url', value: { value: 'https://two.contoso.test/cb?access_token=SECRET' } }] },
    ],
  }));
  page.answers.set('Page.captureScreenshot', () => ({ data: 'aGVsbG8=' }));
  page.answers.set('DOM.getContentQuads', () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }));

  const snap = await tool(h, 'ag-claude', session, 'snapshot', { tab: b, screenshot: true });
  assert.equal(
    said(snap),
    [
      `Tab: ${b}`,
      'Title: Title of https://two.contoso.test/',
      'URL: https://two.contoso.test/',
      'Lent: interactive',
      '',
      '- textbox "Search" [ref=e1]',
      '- button "Go" [ref=e2]',
      '- link "Callback" [ref=e3] [url=https://two.contoso.test/cb?access_token=REDACTED-BY-BULKHEAD]',
    ].join('\n'),
  );
  assert.deepEqual(snap.content[1], { type: 'image', data: 'aGVsbG8=', mimeType: 'image/jpeg' });
  // The tools opened a channel of their own: nothing was switched on in the page.
  const channel = page.channel!;
  assert.deepEqual(channel.methods(), ['Accessibility.getFullAXTree', 'Page.captureScreenshot']);

  const done = await tool(h, 'ag-claude', session, 'act', { tab: b, action: 'click', ref: 'e2' });
  assert.equal(done.isError, undefined);
  assert.deepEqual(
    channel.sent.slice(2).map((c) => [c.method, c.params.backendNodeId ?? c.params.type, c.params.x, c.params.y, c.params.clickCount]),
    [
      ['DOM.scrollIntoViewIfNeeded', 22, undefined, undefined, undefined],
      ['DOM.getContentQuads', 22, undefined, undefined, undefined],
      ['Input.dispatchMouseEvent', 'mouseMoved', 60, 40, undefined],
      ['Input.dispatchMouseEvent', 'mousePressed', 60, 40, 1],
      ['Input.dispatchMouseEvent', 'mouseReleased', 60, 40, 1],
    ],
  );
  const before = channel.sent.length;
  await tool(h, 'ag-claude', session, 'act', { tab: b, action: 'type', ref: 'e1', text: 'hunter2', submit: true });
  assert.deepEqual(
    channel.sent.slice(before).map((c) => [c.method, c.params.backendNodeId ?? c.params.text ?? c.params.type]),
    [
      ['DOM.focus', 21],
      ['Input.insertText', 'hunter2'],
      ['Input.dispatchKeyEvent', '\r'],
      ['Input.dispatchKeyEvent', 'keyUp'],
    ],
  );
  await tool(h, 'ag-claude', session, 'act', { tab: b, action: 'press', key: 'Escape' });
  assert.deepEqual(channel.sent.slice(-2).map((c) => [c.params.type, c.params.key, c.params.windowsVirtualKeyCode]), [['rawKeyDown', 'Escape', 27], ['keyUp', 'Escape', 27]]);
  await tool(h, 'ag-claude', session, 'act', { tab: b, action: 'scroll', dy: 999999 });
  assert.deepEqual([channel.sent.at(-1)?.params.type, channel.sent.at(-1)?.params.deltaY, channel.sent.at(-1)?.params.x], ['mouseWheel', 20000, 640]);
  // What was typed is not in the log, and the click is.
  assert.equal(JSON.stringify(h.activity).includes('hunter2'), false);
  assert.ok(h.activity.some((e) => e.what === 'command' && e.detail === 'Input.dispatchMouseEvent mousePressed'));

  // A ref that isn't from this tab's last snapshot, a key that isn't one, an action that isn't one.
  for (const [args, why] of [
    [{ action: 'click', ref: 'e99' }, /no such ref/],
    [{ action: 'click' }, /no such ref/],
    [{ action: 'click', ref: '__proto__' }, /no such ref/],
    [{ action: 'press', key: 'F13' }, /`key` is one of/],
    [{ action: 'type' }, /`text` is needed/],
    [{ action: 'type', text: 'x'.repeat(10_001) }, /at most 10000/],
    [{ action: 'eval', text: 'document.cookie' }, /`action` is one of/],
  ] as const) {
    const out = await tool(h, 'ag-claude', session, 'act', { tab: b, ...args });
    assert.equal(out.isError, true);
    assert.match(said(out), why);
  }
  // Something that isn't on the page any more can't be clicked.
  page.answers.set('DOM.getContentQuads', () => ({ quads: [] }));
  assert.match(said(await tool(h, 'ag-claude', session, 'act', { tab: b, action: 'click', ref: 'e2' })), /isn't visible/);
  // A new snapshot replaces the refs.
  page.answers.set('Accessibility.getFullAXTree', () => ({ nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Only' }, backendDOMNodeId: 31 }] }));
  await tool(h, 'ag-claude', session, 'snapshot', { tab: b });
  assert.match(said(await tool(h, 'ag-claude', session, 'act', { tab: b, action: 'hover', ref: 'e3' })), /no such ref/);
});

test('the tools can do no more than the lending allows', async () => {
  const { h, b, session, page } = await lent('read_only');
  page.answers.set('Accessibility.getFullAXTree', () => ({ nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Delete all' }, backendDOMNodeId: 5 }] }));
  assert.match(said(await tool(h, 'ag-claude', session, 'snapshot', { tab: b })), /Lent: read_only\n\n- button "Delete all" \[ref=e1\]/);
  for (const args of [{ action: 'click', ref: 'e1' }, { action: 'type', text: 'x' }, { action: 'press', key: 'Enter' }, { action: 'scroll' }]) {
    const out = await tool(h, 'ag-claude', session, 'act', { tab: b, ...args });
    assert.equal(out.isError, true, JSON.stringify(args));
    assert.match(said(out), /lent read-only/, JSON.stringify(args));
  }
  for (const args of [{ url: 'https://two.contoso.test/x' }, { action: 'reload' }]) {
    const out = await tool(h, 'ag-claude', session, 'navigate', { tab: b, ...args });
    assert.match(said(out), /lent read-only/);
  }
  assert.equal(page.channel!.methods().some((m) => m.startsWith('Input.') || m.startsWith('DOM.') || m === 'Page.navigate' || m === 'Page.reload'), false);
  assert.ok(h.activity.some((e) => e.what === 'refused' && /read-only/.test(e.detail)));
});

test('while you drive a tab the tools read it and do nothing to it', async () => {
  const { h, b, session, page } = await lent();
  page.answers.set('Accessibility.getFullAXTree', () => ({ nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Approve' }, backendDOMNodeId: 5 }] }));
  page.answers.set('DOM.getContentQuads', () => ({ quads: [[0, 0, 10, 0, 10, 10, 0, 10]] }));
  await tool(h, 'ag-claude', session, 'snapshot', { tab: b });
  await h.run({ type: 'take-control', id: b });

  const snap = said(await tool(h, 'ag-claude', session, 'snapshot', { tab: b }));
  assert.match(snap, /The user is driving this tab \(USER_IN_CONTROL\)/);
  assert.match(snap, /- button "Approve"/);
  const tabs = JSON.parse(said(await tool(h, 'ag-claude', session, 'list_tabs'))).tabs as { driving: string }[];
  assert.equal(tabs[0]!.driving, 'user');
  for (const [name, args] of [
    ['act', { action: 'click', ref: 'e1' }],
    ['act', { action: 'type', text: 'x' }],
    ['navigate', { url: 'https://two.contoso.test/x' }],
    ['navigate', { action: 'reload' }],
  ] as const) {
    const out = await tool(h, 'ag-claude', session, name, { tab: b, ...args });
    assert.equal(out.isError, true);
    assert.match(said(out), /USER_IN_CONTROL/, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(page.channel!.methods().some((m) => m.startsWith('Input.') || m === 'Page.navigate' || m === 'Page.reload' || m === 'DOM.scrollIntoViewIfNeeded'), false);
  await h.run({ type: 'hand-back', id: b });
  assert.equal((await tool(h, 'ag-claude', session, 'act', { tab: b, action: 'click', ref: 'e1' })).isError, undefined);
});

test('navigate keeps to the sites a tab was lent for, opens closed apps, and opens new tabs only where it may', async () => {
  const h = bridgeHarness();
  await h.start();
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  const f = await h.open('https://portal.fabrikam.test/');
  await h.open('https://mine.fabrikam.test/');
  await h.run({ type: 'warp', what: 'tab', id: f, agent: 'ag-claude' });
  const session = await init(h, 'ag-claude');
  const page = h.viewOf(f);

  for (const url of ['https://evil.test/', 'file:///etc/passwd', 'javascript:alert(1)']) {
    const out = await tool(h, 'ag-claude', session, 'navigate', { tab: f, url });
    assert.equal(out.isError, true, url);
  }
  assert.equal(page.channel?.methods().includes('Page.navigate') ?? false, false);
  page.answers.set('Page.navigate', (p) => {
    void page.load(String(p.url));
    return { frameId: 'F' };
  });
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { tab: f, url: 'https://docs.fabrikam.test/guide' })), /URL: https:\/\/docs\.fabrikam\.test\/guide/);
  // A page that says it didn't load is an error, not a success.
  page.answers.set('Page.navigate', () => ({ frameId: 'F', errorText: 'net::ERR_NAME_NOT_RESOLVED' }));
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { tab: f, url: 'https://gone.fabrikam.test/' })), /didn't load: net::ERR_NAME_NOT_RESOLVED/);
  // Back goes through the same check as any other way of getting somewhere.
  page.answers.set('Page.getNavigationHistory', () => ({ currentIndex: 1, entries: [{ id: 1, url: 'https://bank.example/', title: 'Bank' }, { id: 2, url: 'https://docs.fabrikam.test/guide', title: 'Guide' }] }));
  const back = said(await tool(h, 'ag-claude', session, 'navigate', { tab: f, action: 'back' }));
  assert.match(back, /that history entry is outside the sites this tab is lent for/);
  assert.equal(back.includes('bank.example'), false);
  assert.equal(page.channel!.methods().includes('Page.navigateToHistoryEntry'), false);
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { tab: f, action: 'forward' })), /nothing to go forward to/);
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { tab: f, action: 'sideways' })), /`action` is one of/);

  // An app of the lent group that isn't open: naming it opens it, as itself.
  assert.equal(h.browser.viewOf(RMM), null);
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { tab: RMM })), /URL: https:\/\/rmm\.contoso\.test\//);
  assert.equal(h.item((i) => i.id === RMM)?.partition, 'persist:space-sp-a');

  // New tabs: of its own; beside a lent page only where the space allows; never off its sites.
  const own = said(await tool(h, 'ag-claude', session, 'navigate', { new_tab: true, url: 'https://example.test/' }));
  assert.match(own, /^Opened\.\nTab: .*\nTitle: .*\nURL: https:\/\/example\.test\/\nLent: your own tab/);
  assert.equal(h.item((i) => i.url === 'https://example.test/')?.partition, 'persist:space-agent@ag-claude');
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { new_tab: true, beside: RMM, url: 'https://rmm.contoso.test/x' })), /Contoso doesn't let agents open tabs of their own in it/);
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { new_tab: true, beside: f, url: 'https://evil.test/' })), /evil\.test isn't one of the sites/);
  assert.match(said(await tool(h, 'ag-claude', session, 'navigate', { new_tab: true, beside: f, url: 'https://docs.fabrikam.test/' })), /^Opened\./);
  assert.equal(h.item((i) => i.url === 'https://docs.fabrikam.test/')?.partition, 'persist:space-sp-b');
  // An agent with no space of its own has nowhere to open one.
  const codex = await init(h, 'ag-codex');
  assert.match(said(await tool(h, 'ag-codex', codex, 'navigate', { new_tab: true, url: 'https://example.test/' })), /works only in what it is lent/);
});

test('set_status, notify and request_user speak on the agent line, in plain text', async () => {
  const { h, b, session } = await lent();
  assert.equal(said(await tool(h, 'ag-claude', session, 'set_status', { status: 'working' })), 'Status: working.');
  assert.equal(h.browser.shellState().line.marks[0]?.status, 'working');
  for (const status of ['needs_you', 'hacked', 7, undefined]) assert.match(said(await tool(h, 'ag-claude', session, 'set_status', { status })), /the status is one of/);

  assert.equal(said(await tool(h, 'ag-claude', session, 'notify', { tab: b, text: '<b>Done</b> with 3 of 5\nusers' })), 'Shown on the agent line.');
  assert.match(said(await tool(h, 'ag-claude', session, 'notify', { text: 'second' })), /in a few seconds/);
  let posts = h.browser.shellState().line.posts;
  assert.deepEqual(posts.map((p) => [p.name, p.spaceName, p.text, p.needsYou]), [['Claude', 'Contoso', '<b>Done</b> with 3 of 5 users', false]]);
  for (const text of ['', '   ', 7, undefined, { toString: () => 'x' }]) {
    const out = await tool(h, 'ag-claude', session, 'notify', { text });
    assert.equal(out.isError, true);
  }
  // The one that waited is shown when its turn comes.
  h.advance(10_000);
  h.browser.tick();
  assert.equal(h.browser.shellState().line.posts[0]?.text, 'second');
  h.advance(10_000);
  h.browser.tick();
  assert.match(said(await tool(h, 'ag-claude', session, 'request_user', { tab: b, text: 'Please approve the MFA prompt' })), /The user has been asked/);
  posts = h.browser.shellState().line.posts;
  assert.deepEqual([posts[0]!.text, posts[0]!.needsYou], ['Please approve the MFA prompt', true]);
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-claude')?.status, 'needs_you');
});

test('hand_back gives back one thing or everything, and closes a tab of the agent\'s own', async () => {
  const h = bridgeHarness();
  await h.start();
  const a = await h.open('https://one.contoso.test/');
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const session = await init(h, 'ag-claude');
  const made = said(await tool(h, 'ag-claude', session, 'navigate', { new_tab: true, url: 'https://example.test/' }));
  const own = /Tab: (\S+)/.exec(made)![1]!;
  // A snapshot leaves a channel open for the tools. Handing the page back closes it.
  await tool(h, 'ag-claude', session, 'snapshot', { tab: a });
  const channel = h.viewOf(a).channel!;

  assert.equal(said(await tool(h, 'ag-claude', session, 'hand_back', { tab: a })), 'It has gone back to the user.');
  assert.equal(channel.closed, true);
  assert.equal(h.item((i) => i.id === a)?.agent, null);
  assert.match(said(await tool(h, 'ag-claude', session, 'snapshot', { tab: a })), /no such tab/);
  assert.equal(h.viewOf(a).channels.length, 1);

  assert.equal(said(await tool(h, 'ag-claude', session, 'hand_back', { tab: own })), 'Closed.');
  assert.equal(h.item((i) => i.id === own), undefined);
  assert.equal(said(await tool(h, 'ag-claude', session, 'hand_back')), 'Everything you were lent has gone back to the user.');
  assert.equal(h.browser.grantList().filter((g) => g.kind !== 'own').length, 0);
  assert.equal(said(await tool(h, 'ag-claude', session, 'hand_back')), 'You had nothing on loan.');
});

test('a request under way when its conversation is ended does nothing more, and nothing it found is given back', async () => {
  const { h, b, session } = await lent();
  const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

  // One request, and its conversation ends while it is being answered (here a token replaced:
  // the agent still holds the page, so nothing but this stops it). No page comes back.
  const one = h.mcp.handle('ag-claude', session, call(1, 'list_tabs'), LOCAL);
  h.bridge.dropAgent('ag-claude', 'its token was replaced');
  const out = await one;
  assert.equal(out.status, 404);
  assert.equal(JSON.stringify(out).includes('contoso'), false);
  assert.equal(h.mcp.sessionCount('ag-claude'), 0);

  // A batch: what hadn't been started isn't started.
  const second = await init(h, 'ag-claude');
  const posts = (): number => h.browser.shellState().line.posts.length;
  const batch = h.mcp.handle('ag-claude', second, [call(2, 'list_tabs'), call(3, 'notify', { text: 'still going' }), call(4, 'set_status', { status: 'working' })], LOCAL);
  h.bridge.dropAgent('ag-claude', 'its token was replaced');
  const got = await batch;
  assert.equal(got.status, 404);
  assert.equal(posts(), 0);
  assert.notEqual(h.browser.shellState().agents.find((a) => a.id === 'ag-claude')?.status, 'working');

  // The same request, left alone, does all of it: it was the ending that stopped the others.
  const third = await init(h, 'ag-claude');
  const whole = await h.mcp.handle('ag-claude', third, [call(5, 'list_tabs'), call(6, 'notify', { text: 'still going' })], LOCAL);
  assert.equal(whole.status, 200);
  assert.equal((whole.body as unknown[]).length, 2);
  assert.equal(posts(), 1);

  // MCP turned off in the middle of one: the same, and the agent's snapshot of the page is
  // not what it gets.
  const fourth = await init(h, 'ag-claude');
  const snap = h.mcp.handle('ag-claude', fourth, call(7, 'snapshot', { tab: b }), LOCAL);
  h.browser.setMcp(false);
  const cut = await snap;
  assert.equal(cut.status, 404);
  assert.equal(JSON.stringify(cut).includes('contoso'), false);
  assert.equal(h.mcp.sessionCount('ag-claude'), 0);
});

test('a tool under way when its conversation ends stops at the step it is on: what it was waiting to do is not done', async () => {
  const h = bridgeHarness();
  await h.start();
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const sentTo = (item: string): string[] => (h.browser.viewOf(item) ? h.viewOf(item).channels.flatMap((c) => c.methods()) : []);

  // An app of the lent group that isn't open. Told to take it somewhere, the tool opens it
  // first and waits for its page. Its token is replaced during that wait: the agent still
  // holds the app, so nothing but the ended conversation stops what comes next.
  const first = await init(h, 'ag-claude');
  assert.equal(h.browser.viewOf(RMM), null);
  const going = h.mcp.handle('ag-claude', first, call(1, 'navigate', { tab: RMM, url: 'https://rmm.contoso.test/admin' }), LOCAL);
  h.bridge.dropAgent('ag-claude', 'its token was replaced');
  const out = await going;
  assert.equal(out.status, 404);
  assert.equal(JSON.stringify(out).includes('contoso'), false);
  assert.ok(h.browser.lentInfo(RMM), 'the app is still lent: it was the conversation that ended');
  assert.deepEqual(sentTo(RMM), [], 'nothing was sent to the page');
  assert.ok(!h.activity.some((e) => e.what === 'command' && /Page\.navigate/.test(e.detail)));
  assert.ok(!h.logs.some((l) => /navigate for ag-claude failed/.test(l)), 'and it is no failure of the tool');

  // The same with a tool that was between two steps on a page that is open: a click that
  // had found where to press does not press.
  const second = await init(h, 'ag-claude');
  const page = h.viewOf(RMM);
  page.answers.set('Accessibility.getFullAXTree', () => ({ nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'RMM' }, childIds: ['2'] }, { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Wipe device' }, backendDOMNodeId: 31 }] }));
  await tool(h, 'ag-claude', second, 'snapshot', { tab: RMM });
  // The page takes a moment over where the button is, and the token is replaced meanwhile.
  // The answer still comes: the wait is over, and the press would be next.
  let answer: (v: unknown) => void = () => {};
  page.answers.set('DOM.getContentQuads', () => new Promise((r) => (answer = r)));
  const clicking = h.mcp.handle('ag-claude', second, call(2, 'act', { tab: RMM, action: 'click', ref: 'e1' }), LOCAL);
  for (let i = 0; i < 200 && !sentTo(RMM).includes('DOM.getContentQuads'); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(sentTo(RMM).includes('DOM.getContentQuads'));
  h.bridge.dropAgent('ag-claude', 'its token was replaced');
  answer({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] });
  assert.equal((await clicking).status, 404);
  assert.equal(sentTo(RMM).includes('Input.dispatchMouseEvent'), false);

  // Left alone, the same click presses: it was the ending that stopped it.
  const third = await init(h, 'ag-claude');
  await tool(h, 'ag-claude', third, 'snapshot', { tab: RMM });
  page.answers.set('DOM.getContentQuads', () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }));
  assert.equal((await tool(h, 'ag-claude', third, 'act', { tab: RMM, action: 'click', ref: 'e1' })).isError, undefined);
  assert.equal(sentTo(RMM).filter((m) => m === 'Input.dispatchMouseEvent').length, 3);
});

test('the tools share a CDP session\'s channel, and leave nothing attached when the conversation ends', async () => {
  const { h, b, session, page } = await lent('scripted');
  const client = h.client('ag-claude');
  const s = await client.attach(b);
  const channel = page.channel!;
  await tool(h, 'ag-claude', session, 'snapshot', { tab: b });
  // The same channel, and the client's session is still its own.
  assert.equal(page.channel, channel);
  assert.equal(page.channels.length, 1);
  assert.deepEqual(client.events('Target.detachedFromTarget'), []);
  assert.deepEqual((await client.send('Runtime.evaluate', { expression: '1' }, s)).result, {});
  // The conversation ends: the client's session is not the tools' to close.
  h.mcp.endFor('ag-claude', session);
  assert.equal(channel.closed, false);
  client.close();
  assert.equal(channel.closed, true);

  // With no client, the tools open one of their own, and close it when they are finished.
  const again = await init(h, 'ag-claude');
  await tool(h, 'ag-claude', again, 'snapshot', { tab: b });
  const own = page.channel!;
  assert.notEqual(own, channel);
  // A tap opened for the tools never switches Runtime on, even where scripts are allowed.
  assert.deepEqual(own.methods(), ['Accessibility.getFullAXTree']);
  h.mcp.endFor('ag-claude', again);
  assert.equal(own.closed, true);
  assert.equal(page.channel, null);
});

test('MCP list_tabs, snapshot, and navigate explicitly report site-fence blocks and permission status', async () => {
  const h = bridgeHarness();
  await h.start();
  h.pair('ag-atlas');
  const tab = await h.open('https://app.contoso.test/dashboard');
  const view = h.viewOf(tab)!;
  await h.run({ type: 'warp', what: 'tab', id: tab, agent: 'ag-atlas' });
  const grant = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  const REMOTE = { remote: true, how: 'remote warp' };
  const session = await init(h, 'ag-atlas', REMOTE);
  const rtool = async (name: string, args: Record<string, unknown> = {}): Promise<Tool> => {
    const out = await h.mcp.handle('ag-atlas', session, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }, REMOTE);
    assert.equal(out.status, 200);
    return (out.body as { result: Tool }).result;
  };

  view.emit('stopped', { what: 'request', url: 'https://dashboard-cdn.app-assets.example/assets/map.json?secret=xyz', detail: 'xhr' });

  const listed = JSON.parse(said(await rtool('list_tabs')));
  assert.deepEqual(listed.tabs[0].blocked, [
    {
      site: 'dashboard-cdn.app-assets.example',
      types: ['xhr'],
      status: 'permission_requested',
      message: 'permission requested from user (waiting for approval)',
    },
  ]);

  const snap = said(await rtool('snapshot', { tab }));
  assert.match(snap, /Blocked by site fence: dashboard-cdn\.app-assets\.example \(xhr\) — permission requested from user \(waiting for approval\)/);
  assert.equal(snap.includes('secret=xyz'), false);

  // Deny transitions agent notification to denied by user.
  assert.equal(h.browser.resolveSitePrompt({ grant: grant.id, site: 'dashboard-cdn.app-assets.example', decision: 'deny' }), null);
  const snapDenied = said(await rtool('snapshot', { tab }));
  assert.match(snapDenied, /Blocked by site fence: dashboard-cdn\.app-assets\.example \(xhr\) — denied by user/);
  const listedDenied = JSON.parse(said(await rtool('list_tabs')));
  assert.equal(listedDenied.tabs[0].blocked[0].status, 'denied');

  // Allow another pending site clears it from both list_tabs and snapshot.
  view.emit('stopped', { what: 'request', url: 'https://assets.examplecdn.test/a.json', detail: 'xhr' });
  assert.equal(h.browser.resolveSitePrompt({ grant: grant.id, site: 'assets.examplecdn.test', decision: 'allow', remember: false }), null);
  const snapAfter = said(await rtool('snapshot', { tab }));
  assert.equal(snapAfter.includes('assets.examplecdn.test'), false);
});

test('agent MCP list_tabs, snapshot, and activity log never expose counts, and MCP refuses shell count commands', async () => {
  const h = bridgeHarness();
  h.cfg.config.spaces[0]!.apps![0]!.count = true;
  await h.start();

  // Open the counted app in sp-a (app-mail) and give it a live unread count.
  const MAIL = appItemId('sp-a', 'app-mail');
  await h.run({ type: 'open-app', id: MAIL });
  const mailView = h.viewOf(MAIL);
  mailView.emit('title', '(7) Mail Inbox');
  mailView.emit('badge', 7);
  assert.equal(h.browser.shellState().counts[0]?.n, 7);

  // Lend a separate tab in the same space to Claude.
  const tabItem = await h.open('https://two.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: tabItem, agent: 'ag-claude', mode: 'read_only' });

  const session = await init(h, 'ag-claude');
  const listed = JSON.parse(said(await tool(h, 'ag-claude', session, 'list_tabs')));
  const listedJson = JSON.stringify(listed);
  assert.equal(listedJson.includes('counts'), false);
  assert.equal(listedJson.includes('stale'), false);
  assert.equal(listedJson.includes('notifiedSince'), false);
  assert.equal('count' in listed.tabs[0], false);

  const tabId = listed.tabs[0].id as string;
  const snap = said(await tool(h, 'ag-claude', session, 'snapshot', { tab: tabId }));
  assert.equal(snap.includes('counts'), false);
  assert.equal(snap.includes('notifiedSince'), false);

  const csv = h.browser.activityCsv();
  assert.equal(csv.includes('counts'), false);
  assert.equal(csv.includes('notifiedSince'), false);

  // Agents have no MCP tool to toggle or open counts (refused with -32602 Unknown tool).
  const r1 = await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'set-count', arguments: { app: RMM, on: false } } }, LOCAL);
  assert.equal((r1.body as { error?: { code: number } }).error?.code, -32602);
  const r2 = await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'open-count', arguments: { space: 'sp-a', app: 'app-rmm' } } }, LOCAL);
  assert.equal((r2.body as { error?: { code: number } }).error?.code, -32602);
});

test('agent MCP list_tabs, snapshot, and activity log never expose media fields, and MCP refuses media/volume/mute-all/silence', async () => {
  const h = bridgeHarness();
  await h.start();

  const playingTab = await h.open('https://one.contoso.test/');
  const pv = h.viewOf(playingTab);
  pv.emit('audible', true);
  pv.emit('media-session', { title: 'Private Call Recording', artist: 'Secret', album: '', state: 'playing', actions: ['play', 'pause'], hasSession: true, frame: 'top' });
  assert.equal(h.browser.shellState().media.sources.length, 1);

  const tabItem = await h.open('https://two.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: tabItem, agent: 'ag-claude', mode: 'scripted' });

  const session = await init(h, 'ag-claude');
  const listed = JSON.parse(said(await tool(h, 'ag-claude', session, 'list_tabs')));
  const listedJson = JSON.stringify(listed);
  for (const forbidden of ['media', 'volume', 'hasSession', 'Private Call Recording']) {
    assert.equal(listedJson.includes(forbidden), false, `list_tabs leaked ${forbidden}`);
  }

  const tabId = listed.tabs[0].id as string;
  const snap = said(await tool(h, 'ag-claude', session, 'snapshot', { tab: tabId }));
  for (const forbidden of ['Private Call Recording', 'hasSession']) {
    assert.equal(snap.includes(forbidden), false, `snapshot leaked ${forbidden}`);
  }

  const csv = h.browser.activityCsv();
  assert.equal(csv.includes('Private Call Recording'), false);
  assert.equal(csv.includes('hasSession'), false);

  for (const cmd of ['media', 'media-target', 'volume', 'mute-all', 'silence']) {
    const res = await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: cmd, arguments: {} } }, LOCAL);
    assert.equal((res.body as { error?: { code: number } }).error?.code, -32602, `MCP must refuse ${cmd}`);
  }
  // CDP policy continues to refuse Media.*, WebAudio.*, and Browser.* in scripted mode.
  for (const method of ['Media.enable', 'WebAudio.enable', 'Browser.getVersion']) {
    const refusal = checkPolicy(method, { mode: 'scripted', remote: false, controller: 'agent' });
    assert.ok(refusal !== null, `CDP policy must refuse ${method}`);
  }
});

test('Pass 3D: agent MCP never sees Companion views and cannot dispatch Companion UI commands', async () => {
  const h = bridgeHarness();
  await h.start();
  await h.run({ type: 'companion-stage', rect: { x: 900, y: 80, width: 380, height: 700 } });
  // Send an app to Companion so a live Companion view is open.
  const spaceApps = h.browser.shellState().groups.flatMap((g) => g.apps);
  if (spaceApps.length > 0) {
    await h.run({ type: 'send-app-to-companion', id: spaceApps[0]!.id });
  }
  const tabItem = await h.open('https://two.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: tabItem, agent: 'ag-claude', mode: 'scripted' });

  const session = await init(h, 'ag-claude');
  const listed = JSON.parse(said(await tool(h, 'ag-claude', session, 'list_tabs')));
  assert.equal(listed.tabs.length, 1, 'only the lent tab is visible, never companion views');
  assert.equal(JSON.stringify(listed).includes('comp:'), false);

  for (const cmd of [
    'send-app-to-companion',
    'add-app-to-companion',
    'send-group-to-companion',
    'rename-companion-group',
    'set-companion-links',
    'remove-companion-group',
    'remove-companion-app',
    'companion-home',
    'open-left',
    'set-app-url',
    'set-app-count-from',
    'set-companion-app-name',
    'set-companion-app-url',
    'set-companion-app-mode',
    'set-companion-app-icon',
    'pick-icon',
    'look',
    'media-solo',
    'set-app-media-ignore',
    'set-companion-app-media-ignore',
  ]) {
    const res = await h.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: cmd, arguments: {} } }, LOCAL);
    assert.equal((res.body as { error?: { code: number } }).error?.code, -32602, `MCP must refuse ${cmd}`);
  }
});
