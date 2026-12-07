import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodePairingCode, encodePairingCode, FINGERPRINT_CHARS, PAIRING_PREFIX, SECRET_CHARS, type PairingCode } from '../../src/core/pairing.ts';

const code = (over: Partial<PairingCode> = {}): PairingCode => ({ host: '100.64.0.7', port: 9334, secret: 'A'.repeat(SECRET_CHARS), fingerprint: 'f'.repeat(FINGERPRINT_CHARS), ...over });
const raw = (fields: unknown): string => PAIRING_PREFIX + Buffer.from(JSON.stringify(fields)).toString('base64url');

test('a pairing code is bhk1_ and four fields, and reads back as it was written', () => {
  const text = encodePairingCode(code());
  assert.match(text, /^bhk1_[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodePairingCode(text), code());
  // Pasted with space around it.
  assert.deepEqual(decodePairingCode(`  ${text}\n`), code());
  // A host name, and an IPv6 address as it is dialled.
  assert.deepEqual(decodePairingCode(encodePairingCode(code({ host: 'mac-studio.tail1234.ts.net' }))), code({ host: 'mac-studio.tail1234.ts.net' }));
  assert.deepEqual(decodePairingCode(encodePairingCode(code({ host: 'fd7a:115c:a1e0::7' }))), code({ host: 'fd7a:115c:a1e0::7' }));
  // Exactly the four fields, under one-letter names: nothing in it says which agent it pairs.
  const fields = JSON.parse(Buffer.from(text.slice(PAIRING_PREFIX.length), 'base64url').toString()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(fields).sort(), ['c', 'f', 'h', 'p']);
});

test('a code can only be made from a real address, a real port, a whole secret and a whole fingerprint', () => {
  for (const bad of [
    code({ host: '' }),
    code({ host: 'has space.example' }),
    code({ host: 'https://example.com' }),
    code({ host: 'a/b' }),
    code({ host: '-bad.example' }),
    code({ host: 'x'.repeat(300) }),
    code({ port: 0 }),
    code({ port: 65536 }),
    code({ port: 9334.5 }),
    code({ port: Number.NaN }),
    code({ secret: 'short' }),
    code({ secret: 'A'.repeat(SECRET_CHARS + 1) }),
    code({ secret: `${'A'.repeat(SECRET_CHARS - 1)}+` }),
    code({ fingerprint: 'f'.repeat(FINGERPRINT_CHARS - 1) }),
    code({ fingerprint: `${'f'.repeat(FINGERPRINT_CHARS - 1)}=` }),
  ]) {
    assert.throws(() => encodePairingCode(bad), /can't be made/);
  }
});

test('anything that is not a whole pairing code is refused, with words for whoever pasted it', () => {
  const good = { h: '100.64.0.7', p: 9334, c: 'A'.repeat(SECRET_CHARS), f: 'f'.repeat(FINGERPRINT_CHARS) };
  assert.deepEqual(decodePairingCode(raw(good)), code());
  const bad: unknown[] = [
    '',
    'bhk1_',
    'bhk2_abc',
    'hello',
    `x${raw(good)}`,
    `${raw(good)}!`,
    `${raw(good)} extra`,
    raw('text'),
    raw(null),
    raw([good]),
    raw({}),
    raw({ ...good, h: undefined }),
    raw({ ...good, h: 7 }),
    raw({ ...good, h: 'evil.example/path' }),
    raw({ ...good, h: 'user@evil.example' }),
    raw({ ...good, p: '9334' }),
    raw({ ...good, p: -1 }),
    raw({ ...good, p: 70000 }),
    raw({ ...good, c: 'short' }),
    raw({ ...good, c: 7 }),
    raw({ ...good, f: 'short' }),
    raw({ ...good, f: null }),
    `${PAIRING_PREFIX}${'A'.repeat(2000)}`,
    `${PAIRING_PREFIX}not json at all`,
    `${PAIRING_PREFIX}${Buffer.from('{broken').toString('base64url')}`,
    undefined,
    null,
    7,
    {},
  ];
  for (const text of bad) assert.throws(() => decodePairingCode(text as string), /isn't a Bulkhead pairing code/, String(text).slice(0, 40));
});
