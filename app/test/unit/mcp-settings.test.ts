// MCP's two settings in the product logic: they are this Mac's own (never the config's, never
// a command's from the window), they are on the disk before anything acts on them, and while
// an agent can't connect as they stand it holds nothing it can reach.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../../src/browser/state.ts';
import { parseCommand } from '../../src/browser/shell-state.ts';
import { DEFAULT_MCP } from '../../src/core/listen.ts';
import { agentConfig, agentHarness, bridgeHarness } from './agent-harness.ts';

const OFF = 'MCP is off (turn it on in the Agents menu)';
const LOCAL = { remote: false, how: 'MCP' };
const view = (h: ReturnType<typeof agentHarness>, agent: string) => h.browser.shellState().agents.find((a) => a.id === agent)!;

test('the two settings: on the disk before anything hears of them, and each change said once', async () => {
  const h = agentHarness();
  await h.start();
  // Nothing saved: as it comes.
  assert.deepEqual(h.browser.mcp(), DEFAULT_MCP);
  assert.equal(h.state.data.mcp, undefined);
  assert.deepEqual(h.browser.shellState().mcp, { on: true, listenOn: ['this_mac', 'zerotier', 'tailscale'] });

  // Off. By the time anyone hears of it, it is saved and the save is on the disk.
  let heard: { saved: unknown; dirty: boolean } | null = null;
  const stop = h.browser.onAgentEvent((e) => {
    if (e.type === 'listen') heard = { saved: structuredClone(h.state.data.mcp), dirty: h.state.dirty };
  });
  const flushed = h.state.flushed;
  h.events.length = 0;
  h.browser.setMcp(false);
  assert.deepEqual(heard, { saved: { on: false, listenOn: ['this_mac', 'zerotier', 'tailscale'] }, dirty: false });
  assert.equal(h.state.flushed, flushed + 1);
  assert.deepEqual(h.events, [{ type: 'listen' }]);
  assert.deepEqual(h.browser.mcp(), { on: false, listenOn: ['this_mac', 'zerotier', 'tailscale'] });
  assert.deepEqual(h.browser.shellState().mcp, { on: false, listenOn: ['this_mac', 'zerotier', 'tailscale'] });
  assert.equal(h.browser.shellState().notice, 'MCP is off. Every agent is disconnected, and nothing listens until you turn it on again.');
  assert.ok(h.logs.includes('[agent] MCP turned off: every agent is disconnected and nothing listens'));
  // Said again, nothing happens again.
  h.browser.setMcp(false);
  assert.equal(h.state.flushed, flushed + 1);
  assert.equal(h.events.length, 1);

  // A network is chosen while it is off: kept, and said to wait for MCP to be on.
  h.browser.setMcpListen('private_lan', true);
  assert.deepEqual(h.state.data.mcp, { on: false, listenOn: ['this_mac', 'zerotier', 'tailscale', 'private_lan'] });
  assert.equal(h.state.flushed, flushed + 2);
  assert.equal(h.browser.shellState().notice, 'MCP listens on This Mac, ZeroTier, Tailscale and Private LAN (when it is on; it is off). On a private LAN, anything on that network can reach the port; only an agent you have paired gets past it.');
  // Networks are kept in the order they are listed in, whatever order they were chosen in.
  h.browser.setMcpListen('zerotier', false);
  h.browser.setMcpListen('zerotier', true);
  assert.deepEqual(h.browser.mcp().listenOn, ['this_mac', 'zerotier', 'tailscale', 'private_lan']);
  // Something that isn't one of the networks is no choice at all.
  const before = h.state.flushed;
  for (const name of ['all', '*', '0.0.0.0', 'lan', '', 'Private LAN']) h.browser.setMcpListen(name as never, true);
  assert.equal(h.state.flushed, before);
  assert.deepEqual(h.browser.mcp().listenOn, ['this_mac', 'zerotier', 'tailscale', 'private_lan']);

  // On again, and every network taken off: on, and nowhere.
  h.browser.setMcp(true);
  assert.equal(h.browser.shellState().notice, 'MCP is on. It listens on This Mac, ZeroTier, Tailscale and Private LAN, and only while there is an agent to listen for.');
  for (const n of ['this_mac', 'zerotier', 'tailscale', 'private_lan'] as const) h.browser.setMcpListen(n, false);
  assert.deepEqual(h.state.data.mcp, { on: true, listenOn: [] });
  assert.equal(h.browser.shellState().notice, 'MCP listens on no network, so no agent can connect.');
  stop();
});

test('what was saved is what a new start begins with, read no wider than it was written', async () => {
  // Off stays off.
  const off = agentHarness({ saved: { ...emptyState(), mcp: { on: false, listenOn: ['this_mac', 'private_lan'] } } });
  assert.deepEqual(off.browser.mcp(), { on: false, listenOn: ['this_mac', 'private_lan'] });
  await off.start();
  assert.deepEqual(off.browser.mcp(), { on: false, listenOn: ['this_mac', 'private_lan'] });
  assert.equal(off.browser.agentBarred('ag-claude'), OFF);

  // A saved setting that isn't one: off, and nowhere. Never the settings as they come.
  for (const mcp of [{ on: 'true', listenOn: ['this_mac'] }, { on: true }, { on: true, listenOn: 'private_lan' }, 'on', ['this_mac'], 1]) {
    const h = agentHarness({ saved: { ...emptyState(), mcp: mcp as never } });
    await h.start();
    const got = h.browser.mcp();
    assert.ok(!got.on || got.listenOn.length === 0, JSON.stringify(mcp));
    assert.ok(!got.listenOn.includes('private_lan'), JSON.stringify(mcp));
    assert.ok(h.browser.agentBarred('ag-claude'), JSON.stringify(mcp));
    assert.ok(h.browser.agentBarred('ag-atlas'), JSON.stringify(mcp));
  }
  // A name that isn't a network is dropped, and the rest kept.
  const odd = agentHarness({ saved: { ...emptyState(), mcp: { on: true, listenOn: ['tailscale', 'everything', '0.0.0.0'] } } });
  assert.deepEqual(odd.browser.mcp(), { on: true, listenOn: ['tailscale'] });
});

test('the settings are this Mac\'s: no config sets them and no command from the window changes them', async () => {
  // A config that says something about MCP says it to nobody. (A config can be imported,
  // replaced whole, or shared; what it says must never open a port.)
  const config = agentConfig((raw) => {
    raw.mcp = { on: true, listen_on: ['private_lan'], listenOn: ['private_lan'] };
    raw.defaults.mcp = { on: true, listenOn: ['private_lan'] };
  });
  const h = agentHarness({ config, saved: { ...emptyState(), mcp: { on: false, listenOn: ['this_mac'] } } });
  await h.start();
  assert.deepEqual(h.browser.mcp(), { on: false, listenOn: ['this_mac'] });
  h.browser.configChanged();
  assert.deepEqual(h.browser.mcp(), { on: false, listenOn: ['this_mac'] });
  const fresh = agentHarness({ config });
  await fresh.start();
  assert.deepEqual(fresh.browser.mcp(), DEFAULT_MCP);
  // The config changing under it (an import, an edit on the disk) changes nothing either.
  fresh.cfg.config = agentConfig((raw) => (raw.mcp = { on: false, listenOn: [] }));
  fresh.browser.configChanged();
  assert.deepEqual(fresh.browser.mcp(), DEFAULT_MCP);
  assert.equal(fresh.state.data.mcp, undefined);

  // The window's page can only send commands, and no command is about MCP: whatever it is
  // called and whatever it carries, it isn't a command.
  for (const type of ['mcp', 'set-mcp', 'mcp-on', 'mcp-off', 'mcp-listen', 'set-mcp-listen', 'listen', 'setMcp', 'setMcpListen']) {
    assert.equal(parseCommand({ type, on: true, network: 'private_lan', listenOn: ['private_lan'] }), null, type);
  }
  // And a command that exists doesn't carry it along.
  await h.run({ type: 'kill-switch', mcp: { on: true }, on: true } as never);
  assert.deepEqual(h.browser.mcp(), { on: false, listenOn: ['this_mac'] });
});

test('MCP off: an agent holds nothing it can reach and nothing it asks for is done; what is lent stays lent', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const own = h.browser.agentNewTab('ag-claude', 'https://own.example.test/');
  assert.ok('item' in own);
  await h.settle();
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item).sort(), [b, own.item].sort());
  const c = h.client('ag-claude');
  const session = await c.attach(b);
  assert.ok(session);
  const mcp = await h.mcp.handle('ag-claude', undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, LOCAL);
  assert.equal(mcp.status, 200);
  assert.equal(h.browser.agentBarred('ag-claude'), null);

  h.browser.setMcp(false);
  // The window says at once that this isn't the kill switch: what is lent hasn't come back.
  assert.equal(h.browser.shellState().notice, 'MCP is off. Every agent is disconnected, and nothing listens until you turn it on again. What is lent stays lent (1 thing). To take it back, return it or use the kill switch.');
  // Its connections are over, both kinds, when the call returns.
  assert.equal(h.bridge.linkCount('ag-claude'), 0);
  assert.equal(c.closedFor(), OFF);
  assert.equal(h.mcp.sessionCount('ag-claude'), 0);
  assert.ok(h.viewOf(b).channels.every((x) => x.closed));
  // And there is no making new ones.
  assert.equal(h.bridge.connectCdp('ag-claude', { send: () => {}, close: () => {} }, { remote: false, how: 'CDP' }), null);
  const again = await h.mcp.handle('ag-claude', undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, LOCAL);
  assert.equal(again.status, 403);
  assert.equal((await h.mcp.handle('ag-claude', mcp.session, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, LOCAL)).status, 404);
  assert.deepEqual(await h.bridge.list('ag-claude'), []);

  // Asked the way the bridge asks, for every command: it holds nothing it can reach...
  assert.equal(h.browser.agentBarred('ag-claude'), OFF);
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
  assert.equal(h.browser.agentHold('ag-claude', b), null);
  assert.equal(h.browser.agentHold('ag-claude', own.item), null);
  // ...and nothing it asks for is done.
  assert.equal(await h.browser.agentOpen('ag-claude', b), 'no such tab');
  assert.equal(await h.browser.agentClose('ag-claude', own.item), 'no such tab');
  assert.deepEqual(h.browser.agentNewTab('ag-claude', 'https://more.example.test/'), { refused: OFF });
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: 'still here' }), { refused: OFF });
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: 'look', item: b, needsYou: true }), { refused: OFF });
  assert.equal(h.browser.agentStatus('ag-claude', 'working'), OFF);
  assert.deepEqual(h.browser.agentHandBack('ag-claude'), { refused: OFF });
  assert.deepEqual(h.browser.agentHandBack('ag-claude', b), { refused: OFF });
  const logged = h.activity.length;
  h.browser.agentUsed('ag-claude', b);
  h.browser.agentDid('ag-claude', b, 'Input.dispatchMouseEvent');
  assert.equal(h.activity.length, logged);
  assert.equal(h.browser.shellState().line.posts.length, 0);
  // Every agent, of either kind.
  for (const agent of ['ag-codex', 'ag-atlas', 'ag-nightly']) assert.equal(h.browser.agentBarred(agent), OFF, agent);

  // What is lent is still lent, and still drawn under the agent; the agent is said to be
  // out of reach, and why.
  assert.equal(h.browser.lentInfo(b)?.agent, 'ag-claude');
  assert.ok(h.items().some((i) => i.id === own.item));
  const claude = view(h, 'ag-claude');
  assert.equal(claude.barred, 'MCP off');
  assert.equal(claude.connected, false);
  assert.match(claude.tip, /Can't connect: MCP is off \(turn it on in the Agents menu\)$/);
  assert.equal(claude.spaces.length, 1);

  // Lending isn't refused while it is off: it is said, before and after, that the agent can't come.
  const d = await h.open('https://four.contoso.test/');
  await h.run({ type: 'warp-ask', what: 'tab', id: d, agent: 'ag-codex' });
  assert.equal(h.browser.shellState().warp?.barred, OFF);
  assert.equal(h.browser.shellState().warp?.refused, null);
  await h.run({ type: 'warp', what: 'tab', id: d, agent: 'ag-codex' });
  assert.equal(h.browser.lentInfo(d)?.agent, 'ag-codex');
  assert.match(h.browser.shellState().notice ?? '', /is lent to Codex, which can't connect: MCP is off \(turn it on in the Agents menu\)\.$/);
  assert.deepEqual(h.browser.agentTargets('ag-codex'), []);

  // On again: what each holds is there to be reached, as before, and the window says that
  // turning it on has put it back within their reach.
  h.browser.setMcp(true);
  assert.equal(h.browser.shellState().notice, 'MCP is on. It listens on This Mac, ZeroTier and Tailscale, and only while there is an agent to listen for. 2 things that are still lent can be reached by their agents again.');
  assert.equal(h.browser.agentBarred('ag-claude'), null);
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item).sort(), [b, own.item].sort());
  assert.deepEqual(h.browser.agentTargets('ag-codex').map((t) => t.item), [d]);
  assert.equal(view(h, 'ag-claude').barred, null);
  await h.run({ type: 'warp-ask', what: 'tab', id: await h.open('https://five.contoso.test/'), agent: 'ag-codex' });
  assert.equal(h.browser.shellState().warp?.barred, null);
  const back = h.client('ag-claude');
  assert.ok(await back.attach(b));
});

test('the networks: This Mac is for agents here, the others for agents on other machines, and each is cut off by its own', async () => {
  const h = bridgeHarness();
  await h.start();
  h.pair('ag-atlas');
  const b = await h.open('https://two.contoso.test/');
  const c = await h.open('https://three.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: c, agent: 'ag-atlas' });
  const here = h.client('ag-claude');
  const there = h.client('ag-atlas', true);
  await here.attach(b);
  await there.attach(c);

  // This Mac taken off: the agent here is cut off, the one elsewhere isn't.
  h.browser.setMcpListen('this_mac', false);
  assert.match(h.browser.agentBarred('ag-claude') ?? '', /^MCP isn't set to listen on This Mac/);
  assert.equal(h.browser.agentBarred('ag-atlas'), null);
  assert.equal(h.bridge.linkCount('ag-claude'), 0);
  assert.match(here.closedFor() ?? '', /isn't set to listen on This Mac/);
  assert.equal(h.bridge.linkCount('ag-atlas'), 1);
  assert.equal(there.closedFor(), null);
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
  assert.deepEqual(h.browser.agentTargets('ag-atlas').map((t) => t.item), [c]);
  assert.equal(view(h, 'ag-claude').barred, 'MCP not on This Mac');
  assert.equal(view(h, 'ag-atlas').barred, null);

  // Back, and every other network taken off: the other way round. Choosing a network says
  // what it puts back within an agent's reach; taking one off puts nothing back, and says so
  // by saying nothing of it.
  assert.equal(h.browser.shellState().notice, 'MCP listens on ZeroTier and Tailscale.');
  h.browser.setMcpListen('this_mac', true);
  assert.equal(h.browser.shellState().notice, 'MCP listens on This Mac, ZeroTier and Tailscale. 1 thing that is still lent can be reached by its agent again.');
  h.browser.setMcpListen('zerotier', false);
  assert.equal(h.browser.shellState().notice, 'MCP listens on This Mac and Tailscale.');
  assert.equal(h.browser.agentBarred('ag-atlas'), null, 'one network for other machines is still chosen');
  assert.equal(h.bridge.linkCount('ag-atlas'), 1);
  h.browser.setMcpListen('tailscale', false);
  assert.match(h.browser.agentBarred('ag-atlas') ?? '', /^MCP isn't set to listen on any network/);
  assert.equal(h.browser.agentBarred('ag-claude'), null);
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.match(there.closedFor() ?? '', /isn't set to listen on any network/);
  assert.deepEqual(h.browser.agentTargets('ag-atlas'), []);
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [b]);
  assert.equal(view(h, 'ag-atlas').barred, 'MCP on no network');
  assert.equal(h.bridge.connectCdp('ag-atlas', { send: () => {}, close: () => {} }, { remote: true, how: 'remote warp' }), null);
  assert.ok(await h.client('ag-claude').attach(b));
});

test('a grant to an agent on another machine that MCP keeps out comes back by itself, and says why', async () => {
  const h = agentHarness({ graceMs: 30_000 });
  await h.start();
  h.pair('ag-atlas');
  const b = await h.open('https://two.contoso.test/');
  h.browser.setMcp(false);
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-atlas' });
  assert.equal(h.browser.lentInfo(b)?.agent, 'ag-atlas');
  await h.pass(1);
  assert.equal(h.browser.lentInfo(b), null);
  assert.match(h.browser.shellState().notice ?? '', /came back from Atlas: MCP is off \(turn it on in the Agents menu\)\.$/);
});
