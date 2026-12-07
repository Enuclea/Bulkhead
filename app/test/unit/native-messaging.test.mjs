// Ported from spike S1 (spikes/s1-1password/test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nm from '../../src/engine-electron/extensions/native-messaging.ts';

const ECHO = path.join(import.meta.dirname, '..', 'e2e', 'fixtures', 'host.cjs');
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-nm-test-'));

test('encode and decode round-trip, delivered one byte at a time', () => {
  const messages = [{ a: 1 }, 'text', [1, 2, 3], { nested: { ü: 'ünïcødé' } }];
  const got = [];
  const d = new nm.MessageDecoder((m) => got.push(m), (e) => assert.fail(e));
  const wire = Buffer.concat(messages.map(nm.encodeMessage));
  for (const byte of wire) d.push(Buffer.from([byte]));
  assert.deepEqual(got, messages);
});

test('decoder refuses host messages over 1 MB', () => {
  let err = null;
  const d = new nm.MessageDecoder(() => {}, (e) => (err = e));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(nm.MAX_FROM_HOST + 1);
  d.push(header);
  assert.ok(err instanceof RangeError);
});

test('host names follow Chrome rules', () => {
  for (const ok of ['com.1password.1password', 'a', 'a_b.c9']) assert.ok(nm.isValidHostName(ok), ok);
  for (const bad of ['', 'Com.Example', '.a', 'a.', 'a..b', 'a-b', '../x', 'a/b']) assert.ok(!nm.isValidHostName(bad), bad);
});

test('resolveHost: found, forbidden, not found, and invalid manifests skipped', () => {
  const dir = tmp();
  const write = (name, m) => fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(m));
  write('com.ok', { name: 'com.ok', type: 'stdio', path: ECHO, allowed_origins: [ORIGIN] });
  write('com.other', { name: 'com.other', type: 'stdio', path: ECHO, allowed_origins: ['chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/'] });
  write('com.relative', { name: 'com.relative', type: 'stdio', path: 'echo-host.js', allowed_origins: [ORIGIN] });
  write('com.misnamed', { name: 'com.something.else', type: 'stdio', path: ECHO, allowed_origins: [ORIGIN] });

  const ok = nm.resolveHost('com.ok', ORIGIN, [dir]);
  assert.equal(ok.hostPath, ECHO);
  assert.equal(nm.resolveHost('com.other', ORIGIN, [dir]).error, nm.ERRORS.FORBIDDEN);
  assert.equal(nm.resolveHost('com.relative', ORIGIN, [dir]).error, nm.ERRORS.NOT_FOUND);
  assert.equal(nm.resolveHost('com.misnamed', ORIGIN, [dir]).error, nm.ERRORS.NOT_FOUND);
  assert.equal(nm.resolveHost('com.absent', ORIGIN, [dir]).error, nm.ERRORS.NOT_FOUND);
  assert.equal(nm.resolveHost('../etc/passwd', ORIGIN, [dir]).error, nm.ERRORS.INVALID_NAME);
});

test('resolveHost: an earlier folder that allows us wins over a later one', () => {
  const a = tmp();
  const b = tmp();
  fs.writeFileSync(path.join(a, 'com.x.json'), JSON.stringify({ name: 'com.x', type: 'stdio', path: '/bin/false', allowed_origins: [] }));
  fs.writeFileSync(path.join(b, 'com.x.json'), JSON.stringify({ name: 'com.x', type: 'stdio', path: ECHO, allowed_origins: [ORIGIN] }));
  assert.equal(nm.resolveHost('com.x', ORIGIN, [a, b]).hostPath, ECHO);
});

test('hostSearchDirs on macOS: our folder, then known browser folders, Google Chrome first, no folder walk', () => {
  const home = '/Users/test';
  const as = path.join(home, 'Library', 'Application Support');
  const dirs = nm.hostSearchDirs({ home, platform: 'darwin', extra: ['/ours'] });
  assert.equal(dirs[0], '/ours');
  assert.equal(dirs[1], path.join(as, 'Google', 'Chrome', 'NativeMessagingHosts'));
  assert.ok(dirs.includes(path.join(as, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts')));
  assert.ok(dirs.includes(path.join(as, 'Microsoft Edge', 'NativeMessagingHosts')));
  assert.ok(dirs.slice(1).every((d) => d.endsWith('NativeMessagingHosts')));
});

test('hostSearchDirs on Linux walks ~/.config two levels deep, Chrome first', () => {
  const home = tmp();
  for (const p of ['chromium', 'google-chrome', 'BraveSoftware/Brave-Browser', 'a/b/c/TooDeep']) {
    fs.mkdirSync(path.join(home, '.config', p, 'NativeMessagingHosts'), { recursive: true });
  }
  const saved = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  try {
    const dirs = nm.hostSearchDirs({ home, platform: 'linux' });
    assert.equal(dirs[0], path.join(home, '.config', 'google-chrome', 'NativeMessagingHosts'));
    assert.ok(dirs.includes(path.join(home, '.config', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts')));
    assert.ok(!dirs.some((d) => d.includes('TooDeep')));
  } finally {
    if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved;
  }
});

test('NativeHostPort: round-trip with a real host process, origin passed as argv[1]', async () => {
  const port = new nm.NativeHostPort({ hostPath: ECHO, origin: ORIGIN }).start();
  const reply = await new Promise((resolve, reject) => {
    port.once('message', resolve);
    port.once('disconnect', (i) => reject(new Error(i.error)));
    port.post({ hello: 'world' });
  });
  assert.deepEqual(reply, { echo: { hello: 'world' }, origin: ORIGIN });
  const closed = new Promise((resolve) => port.once('disconnect', resolve));
  port.post({ exitNow: true });
  const info = await closed;
  assert.equal(info.error, nm.ERRORS.EXITED);
  assert.equal(info.code, 3);
});

test('NativeHostPort: a missing host binary reports a communication error', async () => {
  const port = new nm.NativeHostPort({ hostPath: '/nonexistent/host', origin: ORIGIN }).start();
  const info = await new Promise((resolve) => port.once('disconnect', resolve));
  assert.equal(info.error, nm.ERRORS.FAILED);
});

test('NativeHostPort: disconnect() from the extension side ends the host without an event', async () => {
  const port = new nm.NativeHostPort({ hostPath: ECHO, origin: ORIGIN }).start();
  let fired = false;
  port.on('disconnect', () => (fired = true));
  await new Promise((resolve) => {
    port.once('message', resolve);
    port.post({ ping: 1 });
  });
  const exited = new Promise((resolve) => port.child.once('exit', resolve));
  port.disconnect();
  await exited;
  assert.equal(fired, false);
});
