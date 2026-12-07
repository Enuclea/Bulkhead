// Remote warp, Bulkhead's side, over real TLS sockets: nothing listens without a reason, a
// pairing code works once, who gets in is decided at the handshake, and a connection lasts
// exactly as long as its agent holds something.

import { test as plain, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { MAX_LINKS } from '../../src/agent/bridge.ts';
import { FAILURES, REMOTE_PORT } from '../../src/agent/remote.ts';
import { pair } from '../../src/connect/link.ts';
import { PAIRING_TTL_MS, decodePairingCode, encodePairingCode } from '../../src/core/pairing.ts';
import { MAX_FRAME, encodeFrame, type Frame } from '../../src/link/frames.ts';
import { createIdentity, fingerprintOf, type TlsIdentity } from '../../src/link/identity.ts';
import { LINK_PROTOCOL, QUIET_MS } from '../../src/link/protocol.ts';
import { agentConfig } from './agent-harness.ts';
import { canConnect, canListen, cdpOver, door, mcpOver, remoteHarness, sleep, until, type Door } from './remote-harness.ts';

// These use real sockets. One that would wait for ever fails instead.
const test = (name: string, fn: (t: TestContext) => Promise<void> | void): Promise<void> => plain(name, { timeout: 30_000 }, fn);

function setup(t: TestContext, options: Parameters<typeof remoteHarness>[0] = {}) {
  const h = remoteHarness(options);
  t.after(() => h.remote.close());
  const knock = (id: TlsIdentity | null, o?: Parameters<typeof door>[2]): Door => {
    const d = door(h.port(), id, o);
    t.after(() => d.end());
    return d;
  };
  return { h, knock };
}

const links = (h: ReturnType<typeof remoteHarness>, agent: string): number => h.browser.agentList().find((a) => a.id === agent)?.links ?? -1;
const targets = async (c: ReturnType<typeof cdpOver>): Promise<string[]> => ((await c.send('Target.getTargets')).result.targetInfos as { targetId: string }[]).map((x) => x.targetId);

test('nothing listens until there is a reason to, and it stops when the reason is gone', async (t) => {
  const { h } = setup(t);
  await h.start();
  await h.remote.sync();
  assert.equal(h.remote.wanted(), false);
  assert.equal(h.remote.listening(), null);

  // Something lent to an agent on this Mac is no reason.
  await h.lend('ag-claude', 'https://one.contoso.test/');
  assert.equal(h.remote.listening(), null);

  // Nor is a pairing by itself.
  h.key('ag-atlas');
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);

  // Something lent to a paired agent on another machine is: it listens, on the one address.
  const b = await h.lend('ag-atlas', 'https://two.contoso.test/');
  const at = h.remote.listening();
  assert.equal(at?.host, '127.0.0.1');
  assert.ok(await canConnect(at!.port));
  assert.ok(h.logs.some((l) => /^\[remote\] listening for agents on other machines at 127\.0\.0\.1:\d+ \(Tailscale; TLS 1\.3, both certificates pinned\)$/.test(l)));

  // It comes back, and the port is closed.
  await h.run({ type: 'return', id: b });
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
  assert.equal(await canConnect(at!.port), false);

  // A pairing code is a reason for as long as it waits: until it is cancelled...
  const offer = await h.remote.pairingCode('ag-nightly');
  assert.ok('code' in offer);
  assert.ok(await canConnect(offer.port));
  h.remote.cancelCode('ag-nightly');
  await h.remote.sync();
  assert.equal(await canConnect(offer.port), false);
  // ...or runs out.
  const second = await h.remote.pairingCode('ag-nightly');
  assert.ok('code' in second);
  h.advance(PAIRING_TTL_MS + 1);
  h.remote.tick();
  await h.remote.sync();
  assert.deepEqual(h.remote.waiting(), []);
  assert.equal(h.remote.listening(), null);

  // The kill switch closes it, whatever it was open for.
  await h.lend('ag-atlas', 'https://three.contoso.test/');
  assert.ok('code' in (await h.remote.pairingCode('ag-nightly')));
  const open = h.port();
  h.browser.killSwitch();
  await h.remote.sync();
  assert.deepEqual(h.remote.waiting(), []);
  assert.equal(h.remote.listening(), null);
  assert.equal(await canConnect(open), false);

  // And once Bulkhead is closing, nothing opens it again.
  await h.remote.close();
  assert.deepEqual(await h.remote.pairingCode('ag-nightly'), { refused: 'Bulkhead is closing' });
  assert.equal(h.remote.listening(), null);
});

test('where it listens: only where MCP is set to, never on a private LAN that wasn\'t chosen, and never on this Mac\'s own address in its place', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  assert.equal(REMOTE_PORT, 9334);

  // This Mac is on a LAN and on nothing else, and MCP is as it comes: a LAN isn't one of its
  // networks. Something is lent to an agent on another machine, and nothing listens for it:
  // not on the LAN, and not on this Mac's own loopback address instead.
  h.networks.list = [{ network: 'private_lan', address: '127.0.0.1', name: 'en0' }];
  const a = await h.lend('ag-atlas', 'https://one.contoso.test/');
  assert.equal(h.remote.wanted(), true);
  assert.equal(h.remote.listening(), null);
  assert.deepEqual(h.remote.listeningOn(), []);
  assert.ok(!h.logs.some((l) => l.startsWith('[remote] listening')));
  // The window is told why, once, and what would have to be chosen. It isn't chosen for you.
  const why = "this Mac isn't on ZeroTier or Tailscale right now; it is on Private LAN (127.0.0.1), which MCP isn't set to listen on";
  assert.deepEqual(h.notices, [`Nothing is listening for Atlas: ${why}.`]);
  h.remote.tick();
  await h.remote.sync();
  assert.equal(h.notices.length, 1);
  // A pairing code isn't made either, for the same reason.
  assert.deepEqual(await h.remote.pairingCode('ag-nightly'), { refused: `Bulkhead can't listen for it: ${why}` });
  assert.deepEqual(h.remote.waiting(), []);
  assert.equal(h.remote.listening(), null);

  // The LAN is chosen, at this Mac: now it listens there.
  h.browser.setMcpListen('private_lan', true);
  await h.remote.sync();
  const at = h.remote.listening();
  assert.equal(at?.host, '127.0.0.1');
  assert.deepEqual(h.remote.listeningOn(), [{ host: '127.0.0.1', port: at!.port, network: 'private_lan' }]);
  assert.ok(h.logs.some((l) => /^\[remote\] listening for agents on other machines at 127\.0\.0\.1:\d+ \(Private LAN; TLS 1\.3, both certificates pinned\)$/.test(l)));
  const d = knock(atlas);
  await d.wait('hello');
  const cdp = cdpOver(d, 1);
  assert.deepEqual(await targets(cdp), [h.viewOf(a).targetId]);

  // Taken off the list again: the port is closed and the helper is disconnected before the
  // choice has finished being made. Nothing is waited for.
  h.browser.setMcpListen('private_lan', false);
  assert.equal(h.remote.listening(), null);
  assert.deepEqual(h.remote.connected(), []);
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.equal(links(h, 'ag-atlas'), 0);
  await d.closed;
  // The helper is told that the address it came in by is closed, and no more than that: not
  // which networks this Mac is on, nor its addresses on them. Those are said here, in the log.
  assert.deepEqual(d.frames.at(-1), { t: 'bye', why: 'Bulkhead no longer listens on 127.0.0.1' });
  assert.ok(!JSON.stringify(d.frames).includes('Private LAN'));
  assert.ok(h.logs.includes(`[remote] stopped listening on 127.0.0.1:${at!.port}: ${why}`));
  assert.equal(await canConnect(at!.port), false);
  // What was lent is still lent: this is about who can connect, not about what they hold.
  assert.equal(h.browser.grantList().length, 1);

  // On an overlay network, it listens there. When that network leaves this Mac, the listener
  // closes and nothing takes its place; when it comes back, so does the listener.
  h.networks.list = [{ network: 'tailscale', address: '127.0.0.1', name: 'utun9' }];
  h.remote.tick();
  await h.remote.sync();
  const overlay = h.remote.listening();
  assert.ok(overlay);
  const up = knock(atlas);
  await up.wait('hello');
  h.networks.list = [{ network: 'private_lan', address: '127.0.0.1', name: 'en0' }];
  h.remote.tick();
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
  assert.equal(await canConnect(overlay.port), false);
  await up.closed;
  assert.deepEqual(up.frames.at(-1), { t: 'bye', why: 'Bulkhead no longer listens on 127.0.0.1' });
  assert.ok(!JSON.stringify(up.frames).includes('Private LAN'));
  assert.equal(h.notices.at(-1), `Nothing is listening for Atlas: ${why}.`);
  h.networks.list = [];
  h.remote.tick();
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
  assert.equal(h.notices.at(-1), "Nothing is listening for Atlas: this Mac isn't on ZeroTier or Tailscale right now.");
  h.networks.list = [{ network: 'zerotier', address: '127.0.0.1', name: 'feth7' }];
  h.remote.tick();
  await h.remote.sync();
  assert.deepEqual(h.remote.listeningOn().map((x) => [x.host, x.network]), [['127.0.0.1', 'zerotier']]);

  // No network at all chosen for other machines: nothing, however many there are.
  h.browser.setMcpListen('zerotier', false);
  h.browser.setMcpListen('tailscale', false);
  assert.equal(h.remote.listening(), null);
  assert.deepEqual(h.browser.mcp(), { on: true, listenOn: ['this_mac'] });
  assert.deepEqual(await h.remote.pairingCode('ag-nightly'), { refused: "Bulkhead can't listen for it: MCP isn't set to listen on any network (choose one under MCP Listen On in the Agents menu)" });
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
});

test('MCP off: the port closes and every helper is disconnected at once, nothing opens while it is off, and on again brings it back', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  const a = await h.lend('ag-atlas', 'https://one.contoso.test/');
  const at = h.remote.listening()!;
  const d = knock(atlas);
  await d.wait('hello');
  const cdp = cdpOver(d, 1);
  const attached = await cdp.send('Target.attachToTarget', { targetId: h.viewOf(a).targetId, flatten: true });
  assert.ok(attached.result.sessionId);
  const mcp = await mcpOver(d, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(mcp.status, 200);
  // A pairing code is waiting as well, and a stranger has connected to use it.
  const offer = await h.remote.pairingCode('ag-nightly');
  assert.ok('code' in offer);
  const stranger = knock(createIdentity('bulkhead-connect'));
  assert.equal(await stranger.secure, true);
  await sleep(30);

  const flushed = h.state.flushed;
  h.browser.setMcp(false);
  // All of this is so when the call returns: nothing was waited for.
  assert.equal(h.remote.listening(), null);
  assert.deepEqual(h.remote.connected(), []);
  assert.deepEqual(h.remote.waiting(), []);
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.equal(h.mcp.sessionCount('ag-atlas'), 0);
  assert.equal(links(h, 'ag-atlas'), 0);
  assert.ok(h.viewOf(a).channels.every((c) => c.closed));
  // And it was on the disk first.
  assert.deepEqual(h.state.data.mcp, { on: false, listenOn: ['this_mac', 'zerotier', 'tailscale'] });
  assert.ok(h.state.flushed > flushed);
  await d.closed;
  assert.deepEqual(d.frames.at(-1), { t: 'bye', why: 'MCP is off (turn it on in the Agents menu)' });
  await stranger.closed;
  assert.equal(await canConnect(at.port), false);
  // What was lent stays lent and the pairing stays: only the connections are gone.
  assert.equal(h.browser.grantList().length, 1);
  assert.ok(h.browser.pairing('ag-atlas'));

  // While it is off: no pairing code, no listener whatever is lent, and the agent can reach
  // nothing of what it holds.
  assert.deepEqual(await h.remote.pairingCode('ag-nightly'), { refused: "Bulkhead can't listen for it: MCP is off (turn it on in the Agents menu)" });
  await h.lend('ag-atlas', 'https://two.contoso.test/');
  h.remote.tick();
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
  assert.equal(await canConnect(at.port), false);
  assert.deepEqual(h.browser.agentTargets('ag-atlas'), []);
  assert.equal(h.browser.agentHold('ag-atlas', a), null);
  // The listener says nothing at the window about it: that was said where MCP was turned off,
  // and where the second page was lent.
  assert.deepEqual(h.notices, []);
  assert.match(h.browser.shellState().notice ?? '', /is lent to Atlas, which can't connect: MCP is off/);

  // On again: the listener is back for what is still lent, and the helper gets in as before.
  h.browser.setMcp(true);
  await h.remote.sync();
  assert.ok(h.remote.listening());
  const again = knock(atlas);
  await again.wait('hello');
  assert.equal((await targets(cdpOver(again, 1))).length, 2);
});

test('several networks: a listener for each that is chosen, each closed with its own network, and a code that works by whichever of them a helper comes', async (t) => {
  // Two loopback addresses stand for this Mac's addresses on two networks.
  if (!(await canListen('::1'))) return t.skip('this machine has no second loopback address to listen on');
  const { h } = setup(t, { config: agentConfig((raw) => raw.agents.push({ id: 'ag-far', name: 'Far', connect: ['remote'], machine: 'Server' })) });
  await h.start();
  h.networks.list = [
    { network: 'private_lan', address: '::1', name: 'en0' },
    { network: 'tailscale', address: '127.0.0.1', name: 'utun9' },
  ];
  const atlas = h.key('ag-atlas');
  const nightly = h.key('ag-nightly');
  const a = await h.lend('ag-atlas', 'https://one.contoso.test/');
  await h.lend('ag-nightly', 'https://two.contoso.test/');

  // As it comes, only the overlay is listened on.
  assert.deepEqual(h.remote.listeningOn().map((x) => [x.host, x.network]), [['127.0.0.1', 'tailscale']]);

  // The LAN is chosen as well: a listener for each address, and never one on every address.
  h.browser.setMcpListen('private_lan', true);
  await h.remote.sync();
  const open = h.remote.listeningOn();
  assert.deepEqual(open.map((x) => [x.host, x.network]), [
    ['127.0.0.1', 'tailscale'],
    ['::1', 'private_lan'],
  ]);
  const [tail, lan] = open as [(typeof open)[number], (typeof open)[number]];
  // Each helper comes in by a different one.
  const viaTail = door(tail.port, atlas);
  const viaLan = door(lan.port, nightly, { host: '::1' });
  t.after(() => (viaTail.end(), viaLan.end()));
  await viaTail.wait('hello');
  await viaLan.wait('hello');
  const cdp = cdpOver(viaTail, 1);
  assert.deepEqual(await targets(cdp), [h.viewOf(a).targetId]);
  assert.deepEqual(h.remote.connected().sort(), ['ag-atlas', 'ag-nightly']);

  // A pairing code names the first of them, and says where else Bulkhead is listening.
  const offer = await h.remote.pairingCode('ag-far');
  assert.ok('code' in offer);
  assert.deepEqual([offer.host, offer.port, offer.network], ['127.0.0.1', tail.port, 'Tailscale']);
  assert.deepEqual(offer.also, [{ host: '::1', network: 'Private LAN' }]);
  // A helper that reaches this Mac by the LAN uses the same code there. The pin in the code,
  // not the address, says who it is talking to.
  const paired = await pair(offer.code, { host: '::1', port: lan.port });
  assert.deepEqual([paired.agent, paired.host, paired.port], ['Far', '::1', lan.port]);
  assert.ok(h.browser.pairing('ag-far'));

  // The LAN is taken off the list: its listener closes and whoever came in by it is
  // disconnected, at once. The other listener, and the helper on it, are untouched.
  h.browser.setMcpListen('private_lan', false);
  assert.deepEqual(h.remote.listeningOn().map((x) => x.host), ['127.0.0.1']);
  assert.deepEqual(h.remote.connected(), ['ag-atlas']);
  await viaLan.closed;
  assert.deepEqual(viaLan.frames.at(-1), { t: 'bye', why: 'Bulkhead no longer listens on ::1' });
  assert.equal(await canConnect(lan.port, '::1'), false);
  assert.equal(viaTail.isClosed(), false);
  assert.deepEqual(await targets(cdp), [h.viewOf(a).targetId]);
  // Nightly's helper can still come by the overlay.
  const back = door(tail.port, nightly);
  t.after(() => back.end());
  await back.wait('hello');

  // A code is for the address it names: when Bulkhead stops listening there, it is cancelled.
  h.browser.setMcpListen('private_lan', true);
  await h.remote.sync();
  const second = await h.remote.pairingCode('ag-far');
  assert.ok('code' in second && second.host === '127.0.0.1');
  assert.equal(h.remote.waiting().length, 1);
  h.browser.setMcpListen('tailscale', false);
  assert.deepEqual(h.remote.waiting(), []);
  assert.deepEqual(h.remote.listeningOn().map((x) => [x.host, x.network]), [['::1', 'private_lan']]);
  assert.deepEqual(h.remote.connected(), []);
});

test('pairing: a code works once, for the agent it was made for, and only its hash is kept', async (t) => {
  const { h } = setup(t);
  await h.start();
  for (const [agent, why] of [
    ['ag-claude', /on this Mac/],
    ['nobody', /isn't in the config/],
  ] as const) {
    const no = await h.remote.pairingCode(agent);
    assert.ok('refused' in no && why.test(no.refused), agent);
  }
  assert.equal(h.remote.listening(), null);

  const flushed = h.state.flushed;
  const offer = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in offer);
  const code = decodePairingCode(offer.code);
  assert.deepEqual({ host: code.host, port: code.port, fingerprint: code.fingerprint }, { host: '127.0.0.1', port: h.port(), fingerprint: h.identity.fingerprint });
  assert.equal(offer.expiresAt, h.now() + PAIRING_TTL_MS);
  assert.deepEqual(h.remote.waiting(), [{ agent: 'ag-atlas', expiresAt: offer.expiresAt }]);
  // The secret is in the code and nowhere else.
  assert.ok(!JSON.stringify(h.state.data).includes(code.secret));
  assert.ok(!h.logs.join('\n').includes(code.secret));
  assert.ok(!JSON.stringify(h.browser.shellState()).includes(code.secret));

  const paired = await pair(offer.code);
  assert.equal(paired.agent, 'Atlas');
  assert.equal(fingerprintOf(paired.bulkhead), h.identity.fingerprint);
  assert.deepEqual(h.browser.pairing('ag-atlas'), { fingerprint: paired.identity.fingerprint, pairedAt: h.now() });
  assert.ok(h.state.flushed > flushed, 'the key is saved at once');
  assert.ok(h.activity.some((e) => e.agent === 'ag-atlas' && e.what === 'paired'));
  // Pairing lends nothing, and with the code spent nothing is listening.
  await h.remote.sync();
  assert.deepEqual(h.browser.grantList(), []);
  assert.deepEqual(h.remote.waiting(), []);
  assert.equal(h.remote.listening(), null);
  assert.equal(h.browser.pairing('ag-nightly'), null);

  // Used once: a second helper with the same code gets nothing, even while the listener is
  // open for another agent's code. Which agent a code pairs was never the helper's to say.
  const forNightly = await h.remote.pairingCode('ag-nightly');
  const again = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in forNightly && 'code' in again);
  const second = await pair(again.code);
  assert.notEqual(second.identity.fingerprint, paired.identity.fingerprint, 'every pairing has a new key');
  assert.equal(h.browser.pairing('ag-atlas')?.fingerprint, second.identity.fingerprint);
  await assert.rejects(pair(again.code), /didn't accept the code/);
  assert.equal(h.browser.pairing('ag-atlas')?.fingerprint, second.identity.fingerprint);
  assert.equal(h.browser.pairing('ag-nightly'), null);
  assert.deepEqual(h.refusals(), ['[remote] refused a connection from 127.0.0.1: its pairing code was wrong, used or out of time']);
  const third = await pair(forNightly.code);
  assert.equal(third.agent, 'Nightly');
  assert.equal(h.browser.pairing('ag-nightly')?.fingerprint, third.identity.fingerprint);

  // A new code for an agent takes the place of the one before it.
  const older = await h.remote.pairingCode('ag-atlas');
  const newer = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in older && 'code' in newer);
  assert.equal(h.remote.waiting().length, 1);
  await assert.rejects(pair(older.code), /didn't accept the code/);
  assert.equal((await pair(newer.code)).agent, 'Atlas');
});

test('pairing: a wrong or expired code pairs nothing, and a helper says nothing to a Bulkhead that isn\'t the one in its code', async (t) => {
  const { h } = setup(t);
  await h.start();
  const offer = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in offer);
  const code = decodePairingCode(offer.code);

  // A secret that isn't the code's.
  await assert.rejects(pair(encodePairingCode({ ...code, secret: 'A'.repeat(24) })), /didn't accept the code/);
  assert.equal(h.browser.pairing('ag-atlas'), null);
  assert.equal(h.remote.waiting().length, 1, 'one wrong guess leaves the code waiting');

  // Something else answering at that address, with a certificate that isn't the code's: the
  // helper stops there. The secret never leaves it.
  const impostor = createIdentity('Bulkhead');
  let heard = 0;
  let came = 0;
  const server = tls.createServer({ key: impostor.key, cert: impostor.cert, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.3', ALPNProtocols: [LINK_PROTOCOL] }, (socket) => {
    came += 1;
    socket.on('error', () => {});
    socket.on('data', (c: Buffer) => (heard += c.length));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const there = (server.address() as AddressInfo).port;
  // (It would hear anything that was said to it.)
  const control = door(there, createIdentity('bulkhead-connect'), { first: encodeFrame({ t: 'pair', secret: 'x' }) });
  await until(() => heard > 0, 'the impostor to hear the control');
  control.end();
  assert.equal(came, 1);
  heard = 0;
  await assert.rejects(pair(encodePairingCode({ ...code, port: there })), /isn't the Bulkhead that made this code: its certificate doesn't match the code's\. Nothing was sent to it\./);
  await sleep(50);
  assert.equal(heard, 0);

  // Nothing listening at all.
  server.close();
  await assert.rejects(pair(encodePairingCode({ ...code, port: 1 })), /Nothing answered at 127\.0\.0\.1:1/);
  // Not a code.
  await assert.rejects(pair('hello'), /isn't a Bulkhead pairing code/);

  // Out of time: the right secret, too late.
  h.advance(PAIRING_TTL_MS);
  await assert.rejects(pair(offer.code), /didn't accept the code/);
  assert.equal(h.browser.pairing('ag-atlas'), null);
  assert.deepEqual(h.browser.grantList(), []);
  assert.equal(h.refusals().length, 2);
});

test('pairing: a key is one agent\'s, an agent that leaves the config can\'t be paired, and what was lent under an old key doesn\'t carry over', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  const tab = await h.lend('ag-atlas', 'https://one.contoso.test/');
  assert.equal(h.browser.grantList().length, 1);

  // Atlas's key, used to redeem Nightly's code: it is Atlas's, so it never gets as far as
  // offering a secret. Here it is let in as Atlas; Nightly stays unpaired and its code unspent.
  const offer = await h.remote.pairingCode('ag-nightly');
  assert.ok('code' in offer);
  const d = knock(atlas, { first: encodeFrame({ t: 'pair', secret: decodePairingCode(offer.code).secret }) });
  assert.equal((await d.wait('hello')).agent, 'Atlas');
  await sleep(30);
  assert.equal(h.browser.pairing('ag-nightly'), null);
  assert.equal(h.remote.waiting().length, 1);
  // The product logic holds the same line by itself.
  assert.equal(h.browser.setPairing('ag-nightly', { fingerprint: atlas.fingerprint, pairedAt: 1 }), "that key is already Atlas's");
  assert.equal(h.browser.setPairing('ag-nightly', { fingerprint: '', pairedAt: 1 }), "that isn't a key");
  assert.equal(h.browser.pairing('ag-nightly'), null);

  // Pairing Atlas again: the old key's connection ends, what it held goes back, and the old
  // key is nobody's.
  const again = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in again);
  const fresh = await pair(again.code);
  await d.closed;
  assert.equal(d.frames.at(-1)?.t, 'bye');
  assert.deepEqual(h.browser.grantList(), []);
  assert.equal(h.viewOf(tab).guard, null);
  assert.equal(h.browser.pairing('ag-atlas')?.fingerprint, fresh.identity.fingerprint);
  await h.lend('ag-atlas', 'https://two.contoso.test/');
  // (Nightly's code is still waiting, so a key nobody knows is given its short while to send
  // a secret, and is then hung up on like any stranger.)
  const old = knock(atlas);
  await old.closed;
  assert.equal(old.bytes(), 0);
  assert.equal(h.refusals().at(-1), '[remote] refused a connection from 127.0.0.1: it sent no pairing code in time');

  // An agent taken out of the config while its code waits: the code goes with it.
  assert.equal(h.remote.waiting().length, 1);
  h.cfg.config = agentConfig((raw) => (raw.agents = raw.agents.filter((x: { id: string }) => x.id !== 'ag-nightly')));
  h.browser.configChanged();
  await h.settle();
  assert.deepEqual(h.remote.waiting(), []);
  await assert.rejects(pair(offer.code), /didn't accept the code/);
});

test('who gets in is decided at the handshake: a paired agent holding something, and nobody else', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  const nightly = h.key('ag-nightly');
  await h.lend('ag-nightly', 'https://one.contoso.test/');
  const before = h.activity.length;

  // Paired, and nothing is lent to it: hung up on at the handshake. Not a byte for it, and
  // what it sent is never looked at.
  for (let i = 0; i < FAILURES + 2; i++) {
    const d = knock(atlas, { first: Buffer.concat([encodeFrame({ t: 'cdp.open', c: 1 }), encodeFrame({ t: 'mcp', r: 1, b: { jsonrpc: '2.0', id: 1, method: 'initialize' } }), encodeFrame({ t: 'list', r: 2 })]) });
    assert.equal(await d.secure, true, 'the handshake itself completes');
    await d.closed;
    assert.equal(d.bytes(), 0);
  }
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.equal(h.mcp.sessionCount('ag-atlas'), 0);
  assert.equal(links(h, 'ag-atlas'), 0);
  assert.deepEqual(h.activity.slice(before), [], 'nothing of it reached the activity log');
  // It isn't a failure, however often it tries: its helper is only early. It is noted once.
  assert.deepEqual(h.refusals(), []);
  assert.equal(h.logs.filter((l) => l.includes("Atlas's helper connected from 127.0.0.1 with nothing lent to it, and was turned away")).length, 1);

  // A certificate nobody knows, and none at all.
  const stranger = createIdentity('bulkhead-connect');
  for (const [id, why] of [
    [stranger, "its certificate isn't a paired agent's"],
    [null, 'it showed no certificate'],
  ] as const) {
    const d = knock(id, { first: encodeFrame({ t: 'cdp.open', c: 1 }) });
    await d.closed;
    assert.equal(d.bytes(), 0);
    assert.equal(h.refusals().at(-1), `[remote] refused a connection from 127.0.0.1: ${why}`);
  }
  // A paired key that doesn't speak the protocol, or speaks an older TLS: not a helper.
  const plain = knock(nightly, { alpn: null });
  await plain.closed;
  assert.equal(plain.bytes(), 0);
  assert.equal(h.refusals().at(-1), "[remote] refused a connection from 127.0.0.1: it isn't a Bulkhead helper");
  const web = knock(nightly, { alpn: ['http/1.1', 'h2'] });
  await web.closed;
  assert.equal(web.bytes(), 0);
  const old = knock(nightly, { version: 'TLSv1.2' });
  assert.equal(await old.secure, false, 'TLS 1.2 gets no handshake');
  await old.closed;
  assert.equal(h.refusals().length, 5);
  assert.match(h.refusals().at(-1) ?? '', /didn't get through the TLS handshake/);
  assert.equal(h.remote.connected().length, 0);

  // The paired agent that holds something is let in, and told who it is.
  const d = knock(nightly);
  assert.deepEqual(await d.wait('hello'), { t: 'hello', v: 1, agent: 'Nightly' });
  assert.deepEqual(h.remote.connected(), ['ag-nightly']);
  assert.equal(links(h, 'ag-nightly'), 1);
  assert.ok(h.activity.some((e) => e.agent === 'ag-nightly' && e.what === 'connected' && e.detail === 'remote warp'));
  d.send({ t: 'ping' });
  await d.wait('pong');
});

test('five failures within a minute cancel every waiting code; with nothing lent that closes the listener', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const stranger = createIdentity('bulkhead-connect');
  const offer = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in offer);
  const port = h.port();
  for (let i = 0; i < FAILURES - 1; i++) {
    const d = knock(stranger, { first: encodeFrame({ t: 'pair', secret: String(i).repeat(24) }) });
    await d.closed;
    assert.equal(d.bytes(), 0, 'a wrong guess is answered with nothing');
  }
  await sleep(20);
  assert.equal(h.remote.waiting().length, 1);
  assert.deepEqual(h.notices, []);
  // The fifth.
  const last = knock(stranger, { first: encodeFrame({ t: 'nonsense' }) });
  await last.closed;
  await until(() => h.remote.waiting().length === 0, 'the code to be cancelled');
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
  assert.equal(await canConnect(port), false);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0]!, /refused 5 connections within a minute \(the last from 127\.0\.0\.1\), so the pairing codes that were waiting are cancelled/);
  // The right code is now no use either.
  await assert.rejects(pair(offer.code), /Nothing answered/);
  assert.equal(h.browser.pairing('ag-atlas'), null);

  // While something is lent the listener stays for the agent that holds it, and the codes
  // still go. What failed before a code was made isn't held against it.
  const nightly = h.key('ag-nightly');
  await h.lend('ag-nightly', 'https://one.contoso.test/');
  for (let i = 0; i < FAILURES - 1; i++) await knock(stranger).closed;
  await sleep(20);
  const second = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in second);
  for (let i = 0; i < FAILURES - 1; i++) {
    const d = knock(stranger, { first: Buffer.from('GET / HTTP/1.1\r\n\r\n') });
    await d.closed;
    assert.equal(d.bytes(), 0);
  }
  await sleep(20);
  assert.equal(h.remote.waiting().length, 1, 'four since the code was made');
  // One that says nothing and is hung up on when its time is up; one that says too much.
  const silent = knock(stranger);
  assert.equal(await silent.secure, true);
  await silent.closed;
  await until(() => h.remote.waiting().length === 0, 'the code to be cancelled');
  assert.equal(h.notices.length, 2);
  assert.ok(h.remote.listening(), 'still listening for the agent that holds something');
  const d = knock(nightly);
  assert.equal((await d.wait('hello')).agent, 'Nightly');
  // Everything refused was logged with where it came from, a few a minute at most.
  assert.ok(h.refusals().length <= FAILURES);
  assert.ok(h.refusals().every((l) => l.includes('from 127.0.0.1: ')));
});

test('a stranger gets one small message and a short while to send it', async (t) => {
  const { h, knock } = setup(t, { remote: { pairWaitMs: 150 } });
  await h.start();
  const stranger = createIdentity('bulkhead-connect');
  const offer = await h.remote.pairingCode('ag-atlas');
  assert.ok('code' in offer);
  const secret = decodePairingCode(offer.code).secret;

  // More than a kilobyte: refused as soon as its length is read.
  const big = knock(stranger, { first: encodeFrame({ t: 'pair', secret, pad: 'x'.repeat(2000) }) });
  await big.closed;
  assert.equal(h.refusals().at(-1), "[remote] refused a connection from 127.0.0.1: what it sent wasn't a pairing code");
  // The secret, in something that isn't a pairing message.
  const odd = knock(stranger, { first: encodeFrame({ t: 'hello', secret }) });
  await odd.closed;
  // Half a message, and then nothing.
  const started = Date.now();
  const half = knock(stranger, { first: encodeFrame({ t: 'pair', secret }).subarray(0, 10) });
  await half.closed;
  assert.ok(Date.now() - started >= 100, 'it was given its short while');
  assert.equal(h.refusals().at(-1), '[remote] refused a connection from 127.0.0.1: it sent no pairing code in time');
  assert.equal(h.browser.pairing('ag-atlas'), null);
  assert.equal(h.remote.waiting().length, 1, 'three failures: the code still waits');

  // The secret in two pieces is still the secret.
  const whole = encodeFrame({ t: 'pair', secret });
  const slow = knock(stranger, { first: whole.subarray(0, 7) });
  await slow.secure;
  slow.raw(whole.subarray(7));
  assert.deepEqual(await slow.wait('paired'), { t: 'paired', agent: 'Atlas' });
  assert.equal(h.browser.pairing('ag-atlas')?.fingerprint, stranger.fingerprint);
});

test('a connection lasts exactly as long as its agent holds something: return, the kill switch and unpairing end it at once', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');

  // Return.
  const a = await h.lend('ag-atlas', 'https://one.contoso.test/');
  let d = knock(atlas);
  await d.wait('hello');
  let cdp = cdpOver(d, 1);
  assert.deepEqual(await targets(cdp), [h.viewOf(a).targetId]);
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  const attached = await cdp.send('Target.attachToTarget', { targetId: h.viewOf(a).targetId, flatten: true });
  assert.ok(attached.result.sessionId);
  assert.equal(h.viewOf(a).channels.length, 1);
  await h.run({ type: 'return', id: a });
  // By the time the command is done there is nothing left of the connection in Bulkhead.
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.deepEqual(h.remote.connected(), []);
  assert.equal(links(h, 'ag-atlas'), 0);
  assert.ok(h.viewOf(a).channels.every((c) => c.closed));
  await d.closed;
  // The client was told its session and its page were gone, then goodbye.
  assert.equal(cdp.events('Target.detachedFromTarget').length, 1);
  assert.equal(cdp.events('Target.targetDestroyed').length, 1);
  assert.deepEqual(d.frames.at(-1), { t: 'bye', why: 'nothing is lent to it any more' });
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);

  // The kill switch.
  const b = await h.lend('ag-atlas', 'https://two.contoso.test/');
  d = knock(atlas);
  await d.wait('hello');
  cdp = cdpOver(d, 1);
  await cdp.send('Target.attachToTarget', { targetId: h.viewOf(b).targetId, flatten: true });
  const mcp = await mcpOver(d, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(mcp.status, 200);
  assert.equal(h.mcp.sessionCount('ag-atlas'), 1);
  h.browser.killSwitch();
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.equal(h.mcp.sessionCount('ag-atlas'), 0);
  assert.deepEqual(h.remote.connected(), []);
  assert.deepEqual(h.browser.grantList(), []);
  await d.closed;
  assert.equal(d.frames.at(-1)?.t, 'bye');
  await h.remote.sync();
  assert.equal(h.remote.listening(), null);
  // The pairing outlives the kill switch; M-8 latches MCP off until explicitly re-enabled.
  assert.ok(h.browser.pairing('ag-atlas'));
  assert.equal(h.browser.isKillLatched(), true);
  assert.equal(h.browser.mcp().on, false);
  h.browser.setMcp(true);
  await h.remote.sync();

  // Unpairing: the key is forgotten at once, and what it held goes back.
  const c = await h.lend('ag-atlas', 'https://three.contoso.test/');
  const nightly = h.key('ag-nightly');
  await h.lend('ag-nightly', 'https://four.contoso.test/');
  d = knock(atlas);
  await d.wait('hello');
  assert.equal(h.browser.setPairing('ag-atlas', null), null);
  assert.deepEqual(h.remote.connected(), []);
  assert.equal(h.viewOf(c).guard, null);
  assert.deepEqual(h.browser.remoteHolders(), ['ag-nightly']);
  await d.closed;
  assert.equal(d.frames.at(-1)?.t, 'bye');
  // The listener is still open for Nightly. Atlas's key is now a stranger's.
  await h.remote.sync();
  const after = knock(atlas);
  await after.closed;
  assert.equal(after.bytes(), 0);
  assert.equal(h.refusals().at(-1), "[remote] refused a connection from 127.0.0.1: its certificate isn't a paired agent's");
  const other = knock(nightly);
  await other.wait('hello');
});

test('what was so when a helper connected is asked again for everything it sends, and a quiet or replaced connection ends', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  const a = await h.lend('ag-atlas', 'https://one.contoso.test/');

  // The pairing goes away behind the listener's back (no event tells it so): the next thing
  // the helper sends ends the connection, and is not carried out.
  let d = knock(atlas);
  await d.wait('hello');
  const saved = h.state.data.pairings!['ag-atlas']!;
  delete h.state.data.pairings!['ag-atlas'];
  d.send({ t: 'cdp.open', c: 1 });
  assert.deepEqual(await d.wait('bye'), { t: 'bye', why: 'it was unpaired' });
  await d.closed;
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  h.state.data.pairings!['ag-atlas'] = saved;

  // The same for a key that was swapped for another.
  d = knock(atlas);
  await d.wait('hello');
  h.state.data.pairings!['ag-atlas'] = { ...saved, fingerprint: createIdentity('x').fingerprint };
  d.send({ t: 'list', r: 1 });
  assert.equal((await d.wait('bye')).why, 'it was unpaired');
  await d.closed;
  assert.equal(d.frames.filter((f) => f.t === 'list').length, 0);
  h.state.data.pairings!['ag-atlas'] = saved;

  // The timer finds the same thing without the helper sending anything.
  d = knock(atlas);
  await d.wait('hello');
  delete h.state.data.pairings!['ag-atlas'];
  h.remote.tick();
  await d.closed;
  assert.equal(d.frames.at(-1)?.why, 'it was unpaired');
  h.state.data.pairings!['ag-atlas'] = saved;
  await h.remote.sync();

  // A connection that says nothing for long enough is treated as gone.
  d = knock(atlas);
  await d.wait('hello');
  h.advance(QUIET_MS - 1000);
  h.remote.tick();
  d.send({ t: 'ping' });
  await d.wait('pong');
  h.advance(QUIET_MS - 1000);
  h.remote.tick();
  assert.deepEqual(h.remote.connected(), ['ag-atlas'], 'it was heard from in time');
  h.advance(1000);
  h.remote.tick();
  await d.closed;
  assert.deepEqual(d.frames.at(-1), { t: 'bye', why: 'nothing was heard from it' });
  assert.equal(links(h, 'ag-atlas'), 0);
  assert.equal(h.browser.grantList().length, 1, 'the grant has its grace to wait for the helper');

  // A newer connection from the same helper takes the place of the older one, and the agent
  // was connected throughout.
  const first = knock(atlas);
  await first.wait('hello');
  const cdp = cdpOver(first, 1);
  await cdp.send('Target.attachToTarget', { targetId: h.viewOf(a).targetId, flatten: true });
  const records = h.activity.length;
  const second = knock(atlas);
  await second.wait('hello');
  await first.closed;
  assert.deepEqual(first.frames.at(-1), { t: 'bye', why: 'a newer connection from its helper took its place' });
  assert.deepEqual(h.remote.connected(), ['ag-atlas']);
  assert.equal(links(h, 'ag-atlas'), 1);
  assert.equal(h.bridge.linkCount('ag-atlas'), 0, "the older connection's CDP clients went with it");
  assert.deepEqual(
    h.activity.slice(records).filter((e) => e.what === 'connected' || e.what === 'disconnected'),
    [],
  );
  // The helper going away is a disconnection like any other.
  second.end();
  await until(() => h.remote.connected().length === 0, 'the connection to be gone');
  assert.equal(links(h, 'ag-atlas'), 0);
  assert.ok(h.activity.slice(records).some((e) => e.what === 'disconnected' && e.agent === 'ag-atlas'));
});

test('agents on other machines are kept apart, from each other and from everything that isn\'t lent', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  const nightly = h.key('ag-nightly');
  const mine = await h.open('https://mine.contoso.test/');
  const forAtlas = await h.lend('ag-atlas', 'https://atlas.contoso.test/');
  const forNightly = await h.lend('ag-nightly', 'https://nightly.contoso.test/');
  const forClaude = await h.lend('ag-claude', 'https://claude.contoso.test/');
  const id = (item: string): string => h.viewOf(item).targetId;

  const dl = knock(atlas);
  const dn = knock(nightly);
  await dl.wait('hello');
  await dn.wait('hello');
  const l = cdpOver(dl, 1);
  const n = cdpOver(dn, 1);

  // Each sees its own page and nothing else: not the other's, not yours, not a local agent's.
  assert.deepEqual(await targets(l), [id(forAtlas)]);
  assert.deepEqual(await targets(n), [id(forNightly)]);
  for (const other of [forNightly, mine, forClaude]) {
    const out = await l.send('Target.attachToTarget', { targetId: id(other), flatten: true });
    assert.deepEqual(out.error, { code: -32602, message: 'No target with given id found' });
    assert.equal(h.viewOf(other).channels.length, 0);
  }
  // A session of one agent's means nothing on another's connection.
  const session = (await l.send('Target.attachToTarget', { targetId: id(forAtlas), flatten: true })).result.sessionId as string;
  assert.deepEqual((await n.send('Page.reload', {}, session)).error, { code: -32001, message: 'Session with given id not found.' });
  // Saying you are someone else changes nothing: who a connection is comes from its certificate.
  dn.send({ t: 'cdp.open', c: 2, agent: 'ag-atlas' });
  const asAtlas = cdpOver(dn, 3);
  assert.deepEqual(await targets(asAtlas), [id(forNightly)]);
  dn.send({ t: 'list', r: 5, agent: 'ag-atlas' });
  assert.deepEqual(((await dn.wait('list')).pages as { id: string }[]).map((p) => p.id), [id(forNightly)]);
  dl.send({ t: 'version', r: 6 });
  assert.deepEqual((await dl.wait('version')).version, { Browser: 'Bulkhead/0.1.0 Chrome/156.0.0.0', 'Protocol-Version': '1.3', 'User-Agent': 'Mozilla/5.0 (test)', 'V8-Version': '15.6' });
  // An agent on another machine opens nothing of its own.
  assert.ok((await l.send('Target.createTarget', { url: 'https://elsewhere.test/' })).error);

  // The same over MCP: a conversation is its agent's.
  const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } });
  const tabs = (f: Frame): string[] => (JSON.parse((f.body as any).result.content[0].text).tabs as { tab: string }[]).map((x) => x.tab);
  const sl = (await mcpOver(dl, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).session as string;
  const sn = (await mcpOver(dn, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).session as string;
  assert.deepEqual(tabs(await mcpOver(dl, sl, call('list_tabs'))), [forAtlas]);
  assert.deepEqual(tabs(await mcpOver(dn, sn, call('list_tabs'))), [forNightly]);
  assert.equal((await mcpOver(dn, sl, call('list_tabs'))).status, 404, "another agent's conversation");
  for (const other of [forAtlas, mine, forClaude]) {
    const out = (await mcpOver(dn, sn, call('snapshot', { tab: other }))).body as any;
    assert.equal(out.result.isError, true, other);
    assert.equal(h.viewOf(other).channels.filter((c) => !c.closed).length, other === forAtlas ? 1 : 0);
  }
  dn.send({ t: 'mcp.end', r: 77, s: sl });
  await until(() => dn.frames.some((f) => f.t === 'mcp' && f.r === 77), 'the answer');
  assert.equal(dn.frames.find((f) => f.r === 77)?.status, 404);
  assert.equal(h.mcp.sessionCount('ag-atlas'), 1);
  // A conversation started on this Mac is nothing over remote warp, and the other way round.
  const local = await h.mcp.handle('ag-claude', undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { remote: false, how: 'MCP' });
  assert.equal((await mcpOver(dl, local.session, call('list_tabs'))).status, 404);
  assert.equal((await h.mcp.handle('ag-atlas', sl, call('list_tabs'), { remote: false, how: 'MCP' })).status, 404);

  // One going away takes nothing from the other.
  await h.run({ type: 'return', id: forAtlas });
  await dl.closed;
  assert.deepEqual(h.remote.connected(), ['ag-nightly']);
  assert.deepEqual(await targets(n), [id(forNightly)]);
  assert.ok(h.remote.listening());
});

test('what a connected helper sends is taken apart with care', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  await h.lend('ag-atlas', 'https://one.contoso.test/');
  const header = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n, 0);
    return b;
  };

  // A message that claims to be too large, and one that isn't JSON: the connection ends.
  for (const [bytes, why] of [
    [header(MAX_FRAME + 1), 'a message was too large'],
    [Buffer.concat([header(5), Buffer.from('hello')]), "a message wasn't JSON"],
    [Buffer.concat([header(2), Buffer.from('[]')]), "a message wasn't one of ours"],
  ] as const) {
    const d = knock(atlas);
    await d.wait('hello');
    d.raw(bytes);
    assert.deepEqual(await d.wait('bye'), { t: 'bye', why });
    await d.closed;
  }
  assert.deepEqual(h.remote.connected(), []);

  // Messages of no known kind, or with the wrong things in them, are left alone.
  const d = knock(atlas);
  await d.wait('hello');
  for (const f of [{ t: 'shutdown' }, { t: 'cdp', c: 99, d: '{}' }, { t: 'cdp', c: 'x', d: 1 }, { t: 'cdp.open', c: -1 }, { t: 'cdp.open', c: 1.5 }, { t: 'cdp.open' }, { t: 'cdp.close', c: 99 }, { t: 'mcp' }, { t: 'mcp', r: 'x' }, { t: 'mcp.end' }, { t: 'list' }, { t: 'version', r: 0 }, { t: 'pair', secret: 'x' }, { t: 'hello' }, { t: 'bye' }]) d.send(f);
  d.send({ t: 'ping' });
  await d.wait('pong');
  assert.equal(h.bridge.linkCount('ag-atlas'), 0);
  assert.deepEqual(d.frames.map((f) => f.t), ['hello', 'pong']);

  // A helper carries a handful of CDP clients, not any number.
  for (let c = 1; c <= MAX_LINKS + 2; c++) d.send({ t: 'cdp.open', c });
  d.send({ t: 'cdp.open', c: 1 });
  await until(() => d.frames.filter((f) => f.t === 'cdp.close').length === 2, 'the two too many to be refused');
  assert.equal(h.bridge.linkCount('ag-atlas'), MAX_LINKS);
  assert.deepEqual(d.frames.filter((f) => f.t === 'cdp.close').map((f) => [f.c, f.why]), [
    [MAX_LINKS + 1, 'Bulkhead refused the connection'],
    [MAX_LINKS + 2, 'Bulkhead refused the connection'],
  ]);
  // One of them closing makes room for another.
  d.send({ t: 'cdp.close', c: 1 });
  const late = cdpOver(d, 50);
  assert.equal((await late.send('Browser.getVersion')).result.product, 'Bulkhead/0.1.0 Chrome/156.0.0.0');
  assert.equal(h.bridge.linkCount('ag-atlas'), MAX_LINKS);
  // Something that isn't CDP on a CDP channel is the bridge's to deal with, as for any
  // client: the connection that carries it is none the worse.
  d.send({ t: 'cdp', c: 50, d: 'not json' });
  const mark = d.frames.length;
  d.send({ t: 'ping' });
  await d.wait('pong', mark);
  assert.deepEqual(h.remote.connected(), ['ag-atlas']);

  // An MCP request that isn't one gets an answer that says so, not a crash.
  const bad = await mcpOver(d, undefined, 'just text');
  assert.equal(bad.status, 400);
  const none = await mcpOver(d, 'no-such-conversation', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(none.status, 404);
});

test('an earlier TLS session is no way in: every connection is judged on the certificate it shows, as things stand then', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const atlas = h.key('ag-atlas');
  const nightly = h.key('ag-nightly');
  await h.lend('ag-nightly', 'https://nightly.contoso.test/');
  const tab = await h.lend('ag-atlas', 'https://atlas.contoso.test/');

  // Let in, with something lent. Whatever the TLS layer offers for picking the session up
  // again later is kept, as a client that meant to come back the short way would.
  const first = knock(atlas);
  await first.wait('hello');
  await sleep(60);
  const kept = first.sessions().at(-1);
  first.end();
  await until(() => h.remote.connected().length === 0, 'the connection to be gone');

  // Coming back with it while still holding something: let in, on a full handshake.
  const back = knock(atlas, { session: kept });
  await back.wait('hello');
  assert.equal(back.reused(), false, 'Bulkhead resumes no session');
  back.end();
  await until(() => h.remote.connected().length === 0, 'the connection to be gone');

  // Coming back with it after the tab went back: turned away like any connection of an agent
  // that holds nothing.
  await h.run({ type: 'return', id: tab });
  const late = knock(atlas, { session: kept });
  await late.closed;
  assert.equal(late.bytes(), 0);
  assert.equal(late.reused(), false);
  // And after unpairing: a stranger.
  assert.equal(h.browser.setPairing('ag-atlas', null), null);
  await h.remote.sync();
  const gone = knock(atlas, { session: kept });
  await gone.closed;
  assert.equal(gone.bytes(), 0);
  assert.equal(h.refusals().at(-1), "[remote] refused a connection from 127.0.0.1: its certificate isn't a paired agent's");
  assert.deepEqual(h.remote.connected(), []);
});

test('one address can\'t start connections faster than any helper would', async (t) => {
  const { h, knock } = setup(t);
  await h.start();
  const nightly = h.key('ag-nightly');
  await h.lend('ag-nightly', 'https://nightly.contoso.test/');

  // Thirty within ten seconds get as far as the handshake (each newer one takes the place of
  // the one before, as a helper's reconnection does).
  for (let i = 0; i < 30; i++) {
    const d = knock(nightly);
    await d.wait('hello');
  }
  assert.deepEqual(h.refusals(), []);
  // The next is dropped before any cryptography is done for it.
  const over = knock(nightly);
  assert.equal(await over.secure, false);
  await over.closed;
  assert.equal(over.bytes(), 0);
  assert.ok(h.logs.some((l) => l.includes('127.0.0.1 is connecting faster than a helper would; its connections are dropped for a while')));
  assert.deepEqual(h.remote.connected(), ['ag-nightly'], 'the connection it already has is untouched');
  // Ten seconds on, it may connect again.
  h.advance(10_000);
  const later = knock(nightly);
  assert.equal((await later.wait('hello')).agent, 'Nightly');
});
