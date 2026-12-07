// Tokens for agents on this Mac: one per agent, shown once, kept only as a salted hash.
//
// A token is 256 random bits, so nothing about it can be guessed and a fast hash is enough to
// keep it: what is saved can't be turned back into it, and a copy of the saved state opens
// nothing. Making a new token for an agent replaces the old one, which stops working at once.
//
// No Electron.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SavedToken } from '../browser/state.ts';

export const TOKEN_PREFIX = 'bhl1_';
const TOKEN_RE = /^bhl1_[A-Za-z0-9_-]{43}$/;

export function hashToken(token: string, salt: string): string {
  return createHash('sha256').update(salt).update('\n').update(token).digest('base64url');
}

// A new token, and what to keep of it.
export function mintToken(now: number): { token: string; saved: SavedToken } {
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const salt = randomBytes(16).toString('base64url');
  return { token, saved: { hash: hashToken(token, salt), salt, madeAt: now } };
}

// The agent a token is for, or null. Every saved token is tried, each compared in constant
// time, so how long this takes says nothing about which agent a wrong token nearly was.
export function agentForToken(token: unknown, saved: Record<string, SavedToken> | undefined): string | null {
  if (typeof token !== 'string' || !TOKEN_RE.test(token) || !saved) return null;
  let found: string | null = null;
  for (const agent of Object.keys(saved)) {
    const s = saved[agent];
    if (!s || typeof s.hash !== 'string' || typeof s.salt !== 'string' || !s.hash) continue;
    const mine = Buffer.from(hashToken(token, s.salt));
    const theirs = Buffer.from(s.hash);
    if (mine.length === theirs.length && timingSafeEqual(mine, theirs)) found = agent;
  }
  return found;
}
