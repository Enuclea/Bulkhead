import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMediaView } from '../../src/browser/media.ts';
import { STEADY_MS, clampVolume, effectiveMuted, isSteadySource, pickTarget, sanitizeReport, TrailingMediaLimiter } from '../../src/core/media.ts';

test('sanitizeReport strips bidi/control/zero-width chars, caps length, enforces enums, and trusts main-process frame', () => {
  const dirty = sanitizeReport(
    {
      title: 'Track\u202eOne\u200b\n\x07' + 'x'.repeat(600),
      artist: '  Artist\r\nName  ',
      album: 123,
      state: 'playing',
      actions: ['play', 'pause', 'evilaction', 'play', 'nexttrack'],
      hasSession: 1,
      frame: 'top',
    },
    'sub',
  );
  assert.ok(dirty);
  assert.equal(dirty.frame, 'sub', 'frame must come from main-process argument, not renderer payload');
  assert.equal(dirty.state, 'playing');
  assert.equal(dirty.hasSession, true);
  assert.deepEqual(dirty.actions, ['play', 'pause', 'nexttrack']);
  assert.equal(dirty.artist, 'Artist Name');
  assert.equal(dirty.album, '');
  assert.equal(dirty.title.includes('\u202e'), false);
  assert.equal(dirty.title.includes('\u200b'), false);
  assert.equal(dirty.title.includes('\x07'), false);
  assert.ok(dirty.title.length <= 120, `title length ${dirty.title.length}`);

  // Invalid shapes and bad state enums return null.
  assert.equal(sanitizeReport(null), null);
  assert.equal(sanitizeReport([]), null);
  assert.equal(sanitizeReport({ state: 'buffering' }), null);
  assert.equal(sanitizeReport({ state: 42 }), null);
});

test('pickTarget honors pin, recency of playing, grace of paused, and active-space tiebreak', () => {
  const now = 10_000;
  const sources = [
    { id: 'a', space: 'sp-a', state: 'playing' as const, startedAt: 1000, pausedAt: null, graceUntil: null },
    { id: 'b', space: 'sp-b', state: 'playing' as const, startedAt: 2000, pausedAt: null, graceUntil: null },
  ];
  assert.equal(pickTarget(sources, null, 'sp-a', now), 'b', 'most recently started playing wins');
  assert.equal(pickTarget(sources, 'a', 'sp-b', now), 'a', 'pinned source wins while eligible');

  // Equal timestamps tiebreak to active space.
  const tied = [
    { id: 'a', space: 'sp-a', state: 'playing' as const, startedAt: 2000, pausedAt: null, graceUntil: null },
    { id: 'b', space: 'sp-b', state: 'playing' as const, startedAt: 2000, pausedAt: null, graceUntil: null },
  ];
  assert.equal(pickTarget(tied, null, 'sp-b', now), 'b');
  assert.equal(pickTarget(tied, null, 'sp-a', now), 'a');

  // Paused sources: within grace is picked; expired grace is dropped.
  const paused = [
    { id: 'old', space: 'sp-a', state: 'paused' as const, startedAt: 1000, pausedAt: 5000, graceUntil: 9000 },
    { id: 'fresh', space: 'sp-b', state: 'paused' as const, startedAt: 1000, pausedAt: 8000, graceUntil: 12000 },
  ];
  assert.equal(pickTarget(paused, 'old', 'sp-a', now), 'fresh', 'expired pinned source is dropped');
  assert.equal(pickTarget(paused, null, 'sp-a', 15_000), null, 'all expired -> null');
});

test('effectiveMuted and clampVolume', () => {
  assert.equal(effectiveMuted({ global: false, space: false }), false);
  assert.equal(effectiveMuted({ global: true, space: false }), true);
  assert.equal(effectiveMuted({ global: false, space: true }), true);
  assert.equal(effectiveMuted({ global: true, space: true }), true);

  assert.equal(clampVolume(-0.5), 0);
  assert.equal(clampVolume(1.5), 1);
  assert.equal(clampVolume(0.3), 0.3);
  assert.equal(clampVolume(NaN), null);
  assert.equal(clampVolume(Infinity), null);
  assert.equal(clampVolume('0.5'), null);
});

test('TrailingMediaLimiter caps burst rate at 20/s and delivers final state on trailing edge', async () => {
  const seen: string[] = [];
  const lim = new TrailingMediaLimiter({ capacity: 20, ratePerSec: 20, onEmit: (r) => seen.push(r.title) });
  try {
    for (let i = 1; i <= 30; i++) {
      lim.push({ title: `T${i}`, artist: '', album: '', state: i === 30 ? 'paused' : 'playing', actions: [], hasSession: true, frame: 'top' });
    }
    assert.equal(seen.length, 20);
    assert.equal(seen.at(-1), 'T20');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(seen.length, 21);
    assert.equal(seen.at(-1), 'T30');
  } finally {
    lim.dispose();
  }
});

test('sanitizeReport preserves hasPlayingElement and main-process subframe origin', () => {
  const sub = sanitizeReport({ title: 'Clip', state: 'playing', hasSession: true, hasPlayingElement: true }, 'sub', 'embed.example:8443');
  assert.ok(sub);
  assert.equal(sub.frame, 'sub');
  assert.equal(sub.hasPlayingElement, true);
  assert.equal(sub.origin, 'embed.example:8443');

  const silent = sanitizeReport({ title: 'Ad', state: 'playing', hasSession: true }, 'sub', 'ad.example');
  assert.ok(silent);
  assert.equal(silent.hasPlayingElement, false);
});

test('buildMediaView always prefixes subframe labels (Embedded frame fallback) and renders backstopMuted as paused', () => {
  const view = buildMediaView({
    candidates: [
      {
        item: 't1',
        space: 's1',
        spaceName: 'Work',
        color: '#fff',
        app: null,
        icon: null,
        pageTitle: 'Host',
        audible: true,
        mediaPlaying: true,
        media: {
          report: { title: 'Opaque Clip', artist: '', album: '', state: 'playing', actions: [], hasSession: true, hasPlayingElement: true, frame: 'sub' },
          startedAt: 100,
          pausedAt: null,
        },
        soundEndedAt: null,
        lent: false,
      },
      {
        item: 't2',
        space: 's1',
        spaceName: 'Work',
        color: '#fff',
        app: null,
        icon: null,
        pageTitle: 'Tainted Tab',
        audible: true,
        mediaPlaying: true,
        media: {
          report: { title: 'Looping Track', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, hasPlayingElement: true, frame: 'top' },
          startedAt: 200,
          pausedAt: null,
        },
        soundEndedAt: null,
        lent: false,
        backstopMuted: true,
      },
    ],
    pinned: null,
    activeSpace: 's1',
    now: 500,
    graceMs: 180_000,
    volume: 1,
    muted: false,
  });
  assert.equal(view.sources.find((s) => s.item === 't1')?.title, 'Embedded frame · Opaque Clip');
  assert.equal(view.sources.find((s) => s.item === 't2')?.state, 'paused');
});

test('Pass 3F: steady-stream priority prevents transient <4s dings from hijacking music, drops ghost dings, promotes >=4s streams, and supports soloedOut', () => {
  assert.equal(STEADY_MS, 4000);
  assert.equal(effectiveMuted({ global: false, space: false, soloedOut: false }), false);
  assert.equal(effectiveMuted({ global: false, space: false, soloedOut: true }), true);
  assert.equal(effectiveMuted({ global: false, space: true, soloedOut: false }), true);

  const now = 20_000;
  // MediaSession playing qualifies immediately as steady; non-MediaSession <4s is transient.
  assert.equal(isSteadySource({ state: 'playing', hasSession: true, playingSince: now - 100 }, now), true);
  assert.equal(isSteadySource({ state: 'playing', hasSession: false, playingSince: now - 300 }, now), false);
  assert.equal(isSteadySource({ state: 'playing', hasSession: false, playingSince: now - 4000 }, now), true);

  // 1. Steady music playing + newer 0.3s ding -> steady music stays target!
  const withDing = [
    { id: 'music', space: 'sp-b', state: 'playing' as const, startedAt: 10_000, pausedAt: null, graceUntil: null, hasSession: true, playingSince: 10_000, steady: true },
    { id: 'ding', space: 'sp-a', state: 'playing' as const, startedAt: 19_700, pausedAt: null, graceUntil: null, hasSession: false, playingSince: 19_700, steady: false },
  ];
  assert.equal(pickTarget(withDing, null, 'sp-a', now), 'music', 'transient <4s ding must not hijack steady stream');

  // 2. Once non-MediaSession stream sustains >=4s continuous play, it qualifies as steady and promotes!
  assert.equal(pickTarget(withDing, null, 'sp-a', 19_700 + STEADY_MS), 'ding', 'sustained >=4s stream promotes cleanly');

  // 3. Steady paused-within-grace stream is also not hijacked by a transient <4s ding.
  const pausedSteadyPlusDing = [
    { id: 'music', space: 'sp-b', state: 'paused' as const, startedAt: 10_000, pausedAt: 18_000, graceUntil: 138_000, hasSession: true, playingSince: null, steady: true },
    { id: 'ding', space: 'sp-a', state: 'playing' as const, startedAt: 19_700, pausedAt: null, graceUntil: null, hasSession: false, playingSince: 19_700, steady: false },
  ];
  assert.equal(pickTarget(pausedSteadyPlusDing, null, 'sp-a', now), 'music', 'paused-within-grace steady stream beats transient ping');

  // 4. When nothing steady exists, transient playing source is picked; once it stops before 4s, buildMediaView drops it immediately (no ghost ding).
  const onlyDing = buildMediaView({
    candidates: [
      {
        item: 'ding',
        space: 'sp-a',
        spaceName: 'Alpha',
        color: '#46b98f',
        app: 'Chat',
        icon: null,
        pageTitle: 'Chat',
        audible: true,
        mediaPlaying: false,
        media: { report: null, startedAt: 19_700, pausedAt: null, playingSince: 19_700, wasSteady: false },
        soundEndedAt: null,
        lent: false,
      },
    ],
    pinned: null,
    activeSpace: 'sp-a',
    now,
    graceMs: 120_000,
    volume: 1,
    muted: false,
    solo: false,
  });
  assert.equal(onlyDing.target, 'ding');

  const dingStopped = buildMediaView({
    candidates: [
      {
        item: 'ding',
        space: 'sp-a',
        spaceName: 'Alpha',
        color: '#46b98f',
        app: 'Chat',
        icon: null,
        pageTitle: 'Chat',
        audible: false,
        mediaPlaying: false,
        media: { report: null, startedAt: 19_700, pausedAt: 20_000, playingSince: null, wasSteady: false },
        soundEndedAt: 20_000,
        lent: false,
      },
    ],
    pinned: null,
    activeSpace: 'sp-a',
    now: 20_100,
    graceMs: 120_000,
    volume: 1,
    muted: false,
    solo: false,
  });
  assert.equal(dingStopped.sources.length, 0, 'transient <4s ding dropped immediately on stop with no ghost entry');
  assert.equal(dingStopped.target, null);
});
