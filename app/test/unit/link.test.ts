// What both ends of remote warp share: the framing of messages, and a TLS identity made
// without a certificate library.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, createHash, createPrivateKey } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FrameError, FrameReader, MAX_FRAME, encodeFrame } from '../../src/link/frames.ts';
import { createIdentity, fingerprintOf, loadOrCreateIdentity, readIdentity, samePin, sameSecret, writePrivate } from '../../src/link/identity.ts';

test('frames: a message is its length and then JSON, however the bytes arrive', () => {
  const a = encodeFrame({ t: 'cdp', c: 1, d: '{"id":1}' });
  const b = encodeFrame({ t: 'ping' });
  assert.equal(a.readUInt32BE(0), a.length - 4);
  // Whole, two at once, and a byte at a time.
  assert.deepEqual(new FrameReader().push(a), [{ t: 'cdp', c: 1, d: '{"id":1}' }]);
  assert.deepEqual(new FrameReader().push(Buffer.concat([a, b])), [{ t: 'cdp', c: 1, d: '{"id":1}' }, { t: 'ping' }]);
  const slow = new FrameReader();
  const got: unknown[] = [];
  for (const byte of Buffer.concat([a, b, a])) got.push(...slow.push(Buffer.from([byte])));
  assert.deepEqual(got, [{ t: 'cdp', c: 1, d: '{"id":1}' }, { t: 'ping' }, { t: 'cdp', c: 1, d: '{"id":1}' }]);
  assert.equal(slow.pending, 0);
  // Text outside ASCII survives, split anywhere.
  const text = `na${String.fromCodePoint(0xef)}ve ${String.fromCodePoint(0x1f600)}`;
  const c = encodeFrame({ t: 'cdp', d: text });
  const split = new FrameReader();
  assert.deepEqual([...split.push(c.subarray(0, 9)), ...split.push(c.subarray(9))], [{ t: 'cdp', d: text }]);
});

test('frames: what can\'t be a message is refused, and a length too large is refused before anything is kept', () => {
  const header = (n: number): Buffer => {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(n, 0);
    return h;
  };
  const small = new FrameReader(1024);
  assert.throws(() => small.push(header(1025)), FrameError);
  // The claim alone is enough: none of the message was waited for.
  const big = new FrameReader();
  assert.throws(() => big.push(header(MAX_FRAME + 1)), /too large/);
  assert.throws(() => new FrameReader().push(header(0xffffffff)), /too large/);
  // At the limit it is taken.
  const body = Buffer.from(JSON.stringify({ t: 'x', pad: 'a'.repeat(1024 - 18) }));
  assert.equal(body.length, 1024);
  assert.equal(new FrameReader(1024).push(Buffer.concat([header(body.length), body])).length, 1);
  for (const bad of ['not json', '[1,2]', '"text"', 'null', '{"x":1}', '{"t":7}', '']) {
    const bytes = Buffer.from(bad);
    assert.throws(() => new FrameReader().push(Buffer.concat([header(bytes.length), bytes])), FrameError, bad);
  }
});

test('identity: a P-256 key and a self-signed certificate, known by the SHA-256 of the certificate', () => {
  const id = createIdentity('Bulkhead');
  const cert = new X509Certificate(id.cert);
  assert.equal(cert.subject, 'CN=Bulkhead');
  assert.equal(cert.issuer, 'CN=Bulkhead');
  assert.ok(cert.verify(cert.publicKey), 'it is signed with its own key');
  assert.ok(cert.checkPrivateKey(createPrivateKey(id.key)));
  assert.equal(cert.publicKey.asymmetricKeyType, 'ec');
  assert.equal(cert.publicKey.asymmetricKeyDetails?.namedCurve, 'prime256v1');
  assert.equal(id.fingerprint, createHash('sha256').update(cert.raw).digest('base64url'));
  assert.equal(id.fingerprint.length, 43);
  assert.equal(fingerprintOf(id.cert), id.fingerprint);
  assert.equal(fingerprintOf(cert.raw), id.fingerprint);
  // It doesn't lapse by itself: a pairing is ended by unpairing, not by a date.
  const years = (new Date(cert.validTo).getTime() - Date.now()) / (365 * 24 * 3600 * 1000);
  assert.ok(years > 9 && years < 11, `valid for ${years} years`);
  assert.ok(new Date(cert.validFrom).getTime() < Date.now());
  // Every identity is its own.
  const other = createIdentity('Bulkhead');
  assert.notEqual(other.fingerprint, id.fingerprint);
  assert.notEqual(other.key, id.key);
  // A date past 2049 is written the other way and still read back right.
  const far = new X509Certificate(createIdentity('Later', Date.UTC(2045, 0, 1)).cert);
  assert.equal(new Date(far.validTo).getUTCFullYear(), 2054);

  assert.ok(samePin(id.fingerprint, fingerprintOf(id.cert)));
  assert.ok(!samePin(id.fingerprint, other.fingerprint));
  for (const bad of [undefined, null, '', 7, {}, id.fingerprint.slice(0, -1)]) assert.ok(!sameSecret(bad, id.fingerprint));
  assert.ok(!sameSecret('', ''));
});

test('identity: kept in a file only its owner can read, made once, and made again if the file is no good', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-identity-'));
  try {
    const file = path.join(dir, 'deep', 'remote-identity.json');
    const made = loadOrCreateIdentity(file, 'Bulkhead');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['remote-identity.json']);
    // The same one the next time.
    assert.deepEqual(loadOrCreateIdentity(file, 'Bulkhead'), made);
    assert.deepEqual(readIdentity(file), made);
    // A file someone widened is narrowed again.
    fs.chmodSync(file, 0o644);
    loadOrCreateIdentity(file, 'Bulkhead');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // A key that isn't the certificate's is no identity: a new one is made, and every helper
    // paired with the old one has to pair again (it fails closed).
    const other = createIdentity('Bulkhead');
    fs.writeFileSync(file, JSON.stringify({ key: other.key, cert: made.cert }));
    assert.equal(readIdentity(file), null);
    const again = loadOrCreateIdentity(file, 'Bulkhead');
    assert.notEqual(again.fingerprint, made.fingerprint);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    for (const bad of ['', 'not json', '{}', '{"key":1,"cert":2}']) {
      fs.writeFileSync(file, bad);
      assert.equal(readIdentity(file), null, bad);
    }
    assert.equal(readIdentity(path.join(dir, 'nothing-here.json')), null);
    // writePrivate replaces a file that was there with a wider mode.
    const loose = path.join(dir, 'loose.txt');
    fs.writeFileSync(loose, 'old', { mode: 0o644 });
    writePrivate(loose, 'new');
    assert.equal(fs.readFileSync(loose, 'utf8'), 'new');
    assert.equal(fs.statSync(loose).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
