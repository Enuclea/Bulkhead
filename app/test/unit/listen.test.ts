// MCP's two settings, as rules: what is saved is read back no wider than it was written, an
// address is on a network only by what it is and the interface it is on, and Bulkhead listens
// on a network only if that network is chosen. Nothing here falls back to anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LISTEN_ON, DEFAULT_MCP, LISTEN_NETWORKS, MAX_ADDRESSES, NETWORK_LABELS, barredBy, listenList, listenPlan, listed, networkOf, presentNetworks, readMcp, remoteBlocked, type Interfaces, type McpSettings, type Present } from '../../src/core/listen.ts';

const v4 = (address: string, internal = false) => ({ address, family: 'IPv4', internal });
const v6 = (address: string) => ({ address, family: 'IPv6', internal: false });
const on = (...listenOn: McpSettings['listenOn'][number][]): McpSettings => ({ on: true, listenOn });

test('as it comes: on, listening on This Mac and the two overlay networks, and not on a plain LAN', () => {
  assert.deepEqual(LISTEN_NETWORKS, ['this_mac', 'zerotier', 'tailscale', 'private_lan']);
  assert.deepEqual(DEFAULT_MCP, { on: true, listenOn: ['this_mac', 'zerotier', 'tailscale'] });
  assert.ok(!DEFAULT_LISTEN_ON.includes('private_lan'));
  assert.deepEqual(NETWORK_LABELS, { this_mac: 'This Mac', zerotier: 'ZeroTier', tailscale: 'Tailscale', private_lan: 'Private LAN' });
});

test('what was saved is read back no wider than it was written', () => {
  // Nothing saved: the settings as they come.
  assert.deepEqual(readMcp(undefined), DEFAULT_MCP);
  assert.deepEqual(readMcp(null), DEFAULT_MCP);
  // What a menu wrote comes back as it was, in the order the networks are listed in.
  assert.deepEqual(readMcp({ on: true, listenOn: ['private_lan', 'this_mac'] }), { on: true, listenOn: ['this_mac', 'private_lan'] });
  assert.deepEqual(readMcp({ on: false, listenOn: ['tailscale'] }), { on: false, listenOn: ['tailscale'] });
  assert.deepEqual(readMcp({ on: true, listenOn: [] }), { on: true, listenOn: [] });
  // Anything else is read as the narrower setting. On only if it says exactly true...
  for (const value of ['true', 1, 'yes', {}, [], null, undefined]) assert.equal(readMcp({ on: value, listenOn: ['this_mac'] }).on, false, JSON.stringify(value));
  // ...and listening only on networks it names, each once. A missing list is no network, not
  // the networks it comes with.
  assert.deepEqual(readMcp({ on: true }), { on: true, listenOn: [] });
  assert.deepEqual(readMcp({ on: true, listenOn: 'private_lan' }), { on: true, listenOn: [] });
  assert.deepEqual(readMcp({ on: true, listenOn: { private_lan: true } }), { on: true, listenOn: [] });
  assert.deepEqual(readMcp({ on: true, listenOn: ['tailscale', 'tailscale', 'lan', 'all', '*', '0.0.0.0', 7, null, ['private_lan']] }), { on: true, listenOn: ['tailscale'] });
  // Something that isn't a setting at all: off, and nowhere.
  for (const value of ['on', true, 1, [], ['this_mac'], () => 0]) assert.deepEqual(readMcp(value), { on: false, listenOn: [] }, String(value));
  assert.deepEqual(listenList(['private_lan', 'zerotier', 'zerotier', 'nope']), ['zerotier', 'private_lan']);
});

test('which network an address is on: by the address and the interface, and none when in doubt', () => {
  // Tailscale: its own range, on a tunnel.
  assert.equal(networkOf('utun4', '100.101.102.103'), 'tailscale');
  assert.equal(networkOf('tailscale0', '100.64.0.1'), 'tailscale');
  assert.equal(networkOf('utun9', '100.127.255.254'), 'tailscale');
  // The same range on an ordinary interface is a carrier's network: nobody's private one.
  assert.equal(networkOf('en0', '100.101.102.103'), null);
  assert.equal(networkOf('pdp_ip0', '100.70.1.1'), null);
  assert.equal(networkOf('bridge100', '100.64.0.1'), null);
  // Just outside the range isn't it.
  assert.equal(networkOf('utun4', '100.63.255.255'), null);
  assert.equal(networkOf('utun4', '100.128.0.1'), null);
  // ZeroTier: by its interface, with a private address.
  assert.equal(networkOf('feth1234', '10.147.20.5'), 'zerotier');
  assert.equal(networkOf('zt0', '172.22.1.9'), 'zerotier');
  assert.equal(networkOf('ztabcdef12', '192.168.193.7'), 'zerotier');
  assert.equal(networkOf('zt0', '8.8.4.4'), null, 'an overlay interface with a public address is no overlay');
  // A private address anywhere else is a private LAN: Wi-Fi, Ethernet, another VPN's tunnel.
  assert.equal(networkOf('en0', '192.168.1.20'), 'private_lan');
  assert.equal(networkOf('en7', '10.0.0.5'), 'private_lan');
  assert.equal(networkOf('en1', '172.16.4.4'), 'private_lan');
  assert.equal(networkOf('en1', '172.31.255.1'), 'private_lan');
  assert.equal(networkOf('utun2', '10.8.0.6'), 'private_lan', 'a private address on some other tunnel is not taken for Tailscale');
  // Everything else is nowhere Bulkhead will listen.
  for (const address of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '11.0.0.1', '0.0.0.0', '169.254.10.10', '127.0.0.1', '255.255.255.255', '224.0.0.1']) assert.equal(networkOf('en0', address), null, address);
  // Nor is anything that isn't a plain IPv4 address.
  for (const address of ['', 'fe80::1', '2001:db8::1', '::1', '::ffff:192.168.1.20', '192.168.1', '192.168.1.20.5', '192.168.1.256', '192.168.1.20 ', ' 10.0.0.1', '10.0.0.1/8', '0x0a.0.0.1', 'localhost']) assert.equal(networkOf('en0', address), null, JSON.stringify(address));
});

test('the networks this Mac is on: its own addresses only, each once, in the order they are listed in', () => {
  const interfaces: Interfaces = {
    lo0: [v4('127.0.0.1', true), v6('::1')],
    en0: [v6('fe80::1'), v4('192.168.1.20'), v6('2001:db8::5')],
    utun4: [v4('100.101.102.103')],
    feth77: [v4('10.147.20.5')],
    en5: [v4('8.8.8.8')],
    awdl0: undefined,
  };
  assert.deepEqual(presentNetworks(interfaces), [
    { network: 'zerotier', address: '10.147.20.5', name: 'feth77' },
    { network: 'tailscale', address: '100.101.102.103', name: 'utun4' },
    { network: 'private_lan', address: '192.168.1.20', name: 'en0' },
  ]);
  assert.deepEqual(presentNetworks({}), []);
  assert.deepEqual(presentNetworks({ lo0: [v4('127.0.0.1', true)] }), [], 'this Mac itself is not a network to listen on for other machines');
  // An internal address is left out whatever it looks like, and so is a family given as a number
  // that isn't 4.
  assert.deepEqual(presentNetworks({ lo9: [v4('192.168.9.9', true)], en0: [{ address: '10.0.0.9', family: 6, internal: false }] }), []);
  assert.deepEqual(presentNetworks({ en0: [{ address: '10.0.0.9', family: 4, internal: false }] }), [{ network: 'private_lan', address: '10.0.0.9', name: 'en0' }]);
  // An address is there once, and a network has a few at most.
  assert.deepEqual(presentNetworks({ en0: [v4('10.0.0.5')], en1: [v4('10.0.0.5')] }).length, 1);
  const many: Interfaces = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`en${i}`, [v4(`10.0.${i}.1`)]]));
  assert.equal(presentNetworks(many).length, MAX_ADDRESSES);
});

test('the plan: only chosen networks, never a fallback from one to another, never loopback for other machines', () => {
  const lan: Present = { network: 'private_lan', address: '192.168.1.20', name: 'en0' };
  const tail: Present = { network: 'tailscale', address: '100.101.102.103', name: 'utun4' };
  const zero: Present = { network: 'zerotier', address: '10.147.20.5', name: 'feth77' };

  // As it comes, on a Mac that is only on a LAN: nothing for other machines. Not the LAN, and
  // not this Mac's own address in its place.
  assert.deepEqual(listenPlan(DEFAULT_MCP, [lan]), { local: true, remote: [] });
  assert.deepEqual(listenPlan(DEFAULT_MCP, []), { local: true, remote: [] });
  // The overlay it is on, and only that.
  assert.deepEqual(listenPlan(DEFAULT_MCP, [tail, lan]), { local: true, remote: [tail] });
  assert.deepEqual(listenPlan(DEFAULT_MCP, [zero, tail, lan]), { local: true, remote: [zero, tail] });
  // The LAN when it is chosen, beside whatever else is.
  assert.deepEqual(listenPlan(on('this_mac', 'tailscale', 'private_lan'), [tail, lan]), { local: true, remote: [tail, lan] });
  assert.deepEqual(listenPlan(on('private_lan'), [tail, lan]), { local: false, remote: [lan] });
  // A chosen network that isn't there gives nothing, and nothing stands in for it.
  assert.deepEqual(listenPlan(on('tailscale'), [lan, zero]), { local: false, remote: [] });
  // The order is the order the networks are listed in, whatever order they were found in.
  assert.deepEqual(listenPlan(on('zerotier', 'tailscale', 'private_lan'), [lan, tail, zero]).remote, [zero, tail, lan]);
  // This Mac alone: agents here, and nobody else.
  assert.deepEqual(listenPlan(on('this_mac'), [zero, tail, lan]), { local: true, remote: [] });
  // No network chosen: nothing.
  assert.deepEqual(listenPlan(on(), [zero, tail, lan]), { local: false, remote: [] });
  // Off: nothing, whatever is chosen.
  assert.deepEqual(listenPlan({ on: false, listenOn: [...LISTEN_NETWORKS] }, [zero, tail, lan]), { local: false, remote: [] });

  // Whatever is chosen and whatever is there, the plan never holds an address that isn't on a
  // chosen network.
  const present = [zero, tail, lan];
  for (let bits = 0; bits < 16; bits++) {
    const chosen = LISTEN_NETWORKS.filter((_, i) => bits & (1 << i));
    for (const isOn of [true, false]) {
      const plan = listenPlan({ on: isOn, listenOn: chosen }, present);
      assert.equal(plan.local, isOn && chosen.includes('this_mac'));
      for (const p of plan.remote) assert.ok(isOn && chosen.includes(p.network), `${p.network} with ${chosen.join(',')}`);
      for (const p of plan.remote) assert.notEqual(p.address, '127.0.0.1');
    }
  }
});

test('why an agent can\'t connect, and why nothing listens: said with what to do about it', () => {
  assert.equal(barredBy(DEFAULT_MCP, false), null);
  assert.equal(barredBy(DEFAULT_MCP, true), null);
  // Off bars everyone.
  for (const remote of [true, false]) assert.deepEqual(barredBy({ on: false, listenOn: [...LISTEN_NETWORKS] }, remote), { why: 'MCP is off (turn it on in the Agents menu)', short: 'MCP off' });
  // This Mac not chosen bars agents here and nobody else; no other network chosen bars the
  // agents on other machines and nobody else.
  assert.match(barredBy(on('tailscale'), false)!.why, /isn't set to listen on This Mac/);
  assert.equal(barredBy(on('tailscale'), true), null);
  assert.match(barredBy(on('this_mac'), true)!.why, /isn't set to listen on any network/);
  assert.equal(barredBy(on('this_mac'), false), null);
  assert.ok(barredBy(on(), true) && barredBy(on(), false));

  const lan: Present = { network: 'private_lan', address: '192.168.1.20', name: 'en0' };
  const tail: Present = { network: 'tailscale', address: '100.101.102.103', name: 'utun4' };
  assert.equal(remoteBlocked(DEFAULT_MCP, [tail]), null);
  assert.equal(remoteBlocked(on('private_lan'), [lan]), null);
  assert.equal(remoteBlocked({ on: false, listenOn: ['tailscale'] }, [tail]), 'MCP is off (turn it on in the Agents menu)');
  // On a LAN only, with the LAN not chosen: it says so, and names the LAN as what would have
  // to be chosen. It is never chosen for you.
  assert.equal(remoteBlocked(DEFAULT_MCP, [lan]), "this Mac isn't on ZeroTier or Tailscale right now; it is on Private LAN (192.168.1.20), which MCP isn't set to listen on");
  assert.equal(remoteBlocked(DEFAULT_MCP, []), "this Mac isn't on ZeroTier or Tailscale right now");
  assert.equal(remoteBlocked(on('tailscale'), [lan]), "this Mac isn't on Tailscale right now; it is on Private LAN (192.168.1.20), which MCP isn't set to listen on");
  assert.equal(listed(['a']), 'a');
  assert.equal(listed(['a', 'b']), 'a and b');
  assert.equal(listed(['a', 'b', 'c']), 'a, b and c');
});
