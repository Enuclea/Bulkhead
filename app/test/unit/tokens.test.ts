// Tokens for agents on this Mac: random, kept only as a salted hash, one agent each.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN_PREFIX, agentForToken, hashToken, mintToken } from '../../src/agent/tokens.ts';
import type { SavedToken } from '../../src/browser/state.ts';

test('a token is 256 random bits, and what is kept of it cannot be used in its place', () => {
  const a = mintToken(1000);
  const b = mintToken(2000);
  assert.match(a.token, /^bhl1_[A-Za-z0-9_-]{43}$/);
  assert.ok(a.token.startsWith(TOKEN_PREFIX));
  assert.equal(Buffer.from(a.token.slice(TOKEN_PREFIX.length), 'base64url').length, 32);
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.saved.salt, b.saved.salt);
  assert.deepEqual(Object.keys(a.saved).sort(), ['hash', 'madeAt', 'salt']);
  assert.equal(a.saved.madeAt, 1000);
  // Nothing of the token is in what is saved.
  assert.equal(JSON.stringify(a.saved).includes(a.token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 8)), false);
  assert.equal(a.saved.hash, hashToken(a.token, a.saved.salt));
  assert.notEqual(a.saved.hash, hashToken(a.token, b.saved.salt));

  const saved: Record<string, SavedToken> = { 'ag-claude': a.saved, 'ag-codex': b.saved };
  assert.equal(agentForToken(a.token, saved), 'ag-claude');
  assert.equal(agentForToken(b.token, saved), 'ag-codex');
  // The hash, the salt, and the two glued together open nothing.
  for (const guess of [a.saved.hash, a.saved.salt, `${TOKEN_PREFIX}${a.saved.hash}`, `${a.saved.salt}\n${a.token}`]) assert.equal(agentForToken(guess, saved), null, guess);
});

test('anything that is not exactly a saved token is nobody', () => {
  const { token, saved } = mintToken(1);
  const all: Record<string, SavedToken> = { 'ag-claude': saved };
  const flipped = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
  for (const bad of [undefined, null, '', 7, {}, [token], token.slice(0, -1), `${token}A`, ` ${token}`, `${token}\n`, token.toUpperCase(), flipped, 'bhl1_', 'bhl2_' + token.slice(5), 'ag-claude', '__proto__', 'constructor']) {
    assert.equal(agentForToken(bad, all), null, String(bad));
  }
  assert.equal(agentForToken(token, undefined), null);
  assert.equal(agentForToken(token, {}), null);
  // A saved entry that is broken matches nothing, whatever is sent.
  const broken = { a: null, b: { hash: '', salt: '', madeAt: 0 }, c: { hash: 7, salt: 's' }, d: {} } as unknown as Record<string, SavedToken>;
  assert.equal(agentForToken(token, broken), null);
  assert.equal(agentForToken(token, { ...broken, 'ag-claude': saved }), 'ag-claude');
  // A new token for the same agent: the old one is nothing.
  const next = mintToken(2);
  assert.equal(agentForToken(token, { 'ag-claude': next.saved }), null);
  assert.equal(agentForToken(next.token, { 'ag-claude': next.saved }), 'ag-claude');
});
