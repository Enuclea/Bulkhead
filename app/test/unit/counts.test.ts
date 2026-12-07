import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampBadge, countFromTitle, formatCount, MAX_COUNT, TrailingBadgeLimiter } from '../../src/core/counts.ts';

test('countFromTitle parses conservative app unread patterns', () => {
  assert.equal(countFromTitle('(3) Inbox'), 3);
  assert.equal(countFromTitle('Inbox (12) - a@b - Gmail'), 12);
  assert.equal(countFromTitle('inbox (4) - Work'), 4);
  assert.equal(countFromTitle('(99+) Chat | Microsoft Teams'), 99);
  assert.equal(countFromTitle('[5] Tickets'), 5);
  assert.equal(countFromTitle('(1,234)'), 1234);
  assert.equal(countFromTitle('(1,234) Messages'), 1234);
  assert.equal(countFromTitle('(0) Inbox'), 0);
  assert.equal(countFromTitle('  (42) Slack'), 42);
});

test('countFromTitle rejects years, mid-title numbers, and oversized values', () => {
  assert.equal(countFromTitle('(2024) Annual Report'), null);
  assert.equal(countFromTitle('(1999) Archive'), null);
  assert.equal(countFromTitle('(2099) Forecast'), null);
  assert.equal(countFromTitle('Chapter (1)'), null);
  assert.equal(countFromTitle('Q(3)'), null);
  assert.equal(countFromTitle('Ticket (45) — Open'), null);
  assert.equal(countFromTitle('(100000) Too Big'), null);
  assert.equal(countFromTitle(''), null);
  assert.equal(countFromTitle('Inbox'), null);
});

test('clampBadge accepts non-negative finite numbers and rejects bad inputs', () => {
  assert.equal(clampBadge(NaN), null);
  assert.equal(clampBadge(-1), null);
  assert.equal(clampBadge(Infinity), null);
  assert.equal(clampBadge(-Infinity), null);
  assert.equal(clampBadge('5'), null);
  assert.equal(clampBadge(undefined), null);
  assert.equal(clampBadge(null), null);
  assert.equal(clampBadge(0), 0);
  assert.equal(clampBadge(5.9), 5);
  assert.equal(clampBadge(1e9), MAX_COUNT);
});

test('formatCount caps display at 99+', () => {
  assert.equal(formatCount(0), '0');
  assert.equal(formatCount(7), '7');
  assert.equal(formatCount(99), '99');
  assert.equal(formatCount(100), '99+');
  assert.equal(formatCount(MAX_COUNT), '99+');
});

test('TrailingBadgeLimiter caps burst rate at 10/s and delivers the newest value on the trailing edge', async () => {
  const seen: (number | null)[] = [];
  const limiter = new TrailingBadgeLimiter({ capacity: 10, ratePerSec: 10, onEmit: (v) => seen.push(v) });
  try {
    for (let i = 1; i <= 25; i++) limiter.push(i);
    // First 10 emit immediately; 11..25 are coalesced so only 25 lands on the trailing edge.
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await new Promise((r) => setTimeout(r, 180));
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 25]);
  } finally {
    limiter.dispose();
  }
});
