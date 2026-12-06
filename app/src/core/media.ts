// Pure media metadata sanitization, target picking, mute composition, and rate limiting.
// Pure: no Electron, no Node.

import { plainText } from './plain.ts';

export const MEDIA_ACTIONS = [
  'play',
  'pause',
  'previoustrack',
  'nexttrack',
  'seekbackward',
  'seekforward',
  'stop',
] as const;
export type MediaAction = (typeof MEDIA_ACTIONS)[number];

export const MEDIA_STATES = ['playing', 'paused', 'none'] as const;
export type MediaPlaybackState = (typeof MEDIA_STATES)[number];

export type MediaReport = {
  title: string;
  artist: string;
  album: string;
  state: MediaPlaybackState;
  actions: MediaAction[];
  hasSession: boolean;
  hasPlayingElement?: boolean;
  frame: 'top' | 'sub';
  origin?: string;
};

const ACTION_SET: ReadonlySet<string> = new Set(MEDIA_ACTIONS);
const STATE_SET: ReadonlySet<string> = new Set(MEDIA_STATES);
const MAX_RAW_STRING = 512;
const MAX_LABEL = 120;

export function isMediaAction(v: unknown): v is MediaAction {
  return typeof v === 'string' && ACTION_SET.has(v);
}

export function clampVolume(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function cleanField(v: unknown): string {
  if (typeof v !== 'string') return '';
  return plainText(v.slice(0, MAX_RAW_STRING), MAX_LABEL);
}

// Validates and sanitizes an untrusted page->main media report. `frame` comes from main-process
// senderFrame inspection, never from the renderer payload.
export function sanitizeReport(raw: unknown, frame: 'top' | 'sub' = 'top', origin?: string): MediaReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== 'string' || !STATE_SET.has(r.state)) return null;
  const actions: MediaAction[] = [];
  if (Array.isArray(r.actions)) {
    const seen = new Set<string>();
    for (const a of r.actions) {
      if (isMediaAction(a) && !seen.has(a)) {
        seen.add(a);
        actions.push(a);
      }
    }
  }
  const cleanOrigin = origin ? cleanField(origin) : '';
  return {
    title: cleanField(r.title),
    artist: cleanField(r.artist),
    album: cleanField(r.album),
    state: r.state as MediaPlaybackState,
    actions,
    hasSession: Boolean(r.hasSession),
    hasPlayingElement: Boolean(r.hasPlayingElement),
    frame,
    ...(cleanOrigin ? { origin: cleanOrigin } : {}),
  };
}

// Continuous playback duration (ms) before a non-MediaSession audio source qualifies as a steady
// stream rather than a transient notification ding.
export const STEADY_MS = 4000;

export function effectiveMuted(m: { global: boolean; space: boolean; soloedOut?: boolean }): boolean {
  return Boolean(m.global || m.space || m.soloedOut);
}

export type MediaPickSource = {
  id: string;
  space: string;
  state: 'playing' | 'paused';
  startedAt: number;
  pausedAt: number | null;
  graceUntil: number | null;
  hasSession?: boolean;
  playingSince?: number | null;
  steady?: boolean;
};

// A source is a steady stream if it has an active playing MediaSession, was already steady before
// pausing, or has been playing continuously for at least steadyMs (4s). Legacy callers that omit
// hasSession, playingSince, and steady are treated as steady.
export function isSteadySource(
  s: Pick<MediaPickSource, 'state' | 'hasSession' | 'playingSince' | 'steady'>,
  now: number,
  steadyMs = STEADY_MS,
): boolean {
  if (s.steady === true) return true;
  if (s.hasSession && s.state === 'playing') return true;
  if (s.state === 'playing' && s.playingSince !== undefined && s.playingSince !== null && now - s.playingSince >= steadyMs) {
    return true;
  }
  if (s.steady === undefined && s.hasSession === undefined && s.playingSince === undefined) return true;
  return false;
}

// Picks the active media bar target with steady-stream priority (D33):
// 1. Pinned source, if still eligible.
// 2. Most recently started steady playing source (never hijacked by a transient <4s ping).
// 3. Most recently paused steady source within grace (so a transient ding never displaces paused music).
// 4. Most recently started transient playing source if nothing steady exists.
// 5. Null when nothing is eligible.
export function pickTarget(
  sources: readonly MediaPickSource[],
  pinned: string | null,
  activeSpace: string | null,
  now: number,
  steadyMs = STEADY_MS,
): string | null {
  const eligible = sources.filter(
    (s) =>
      s.state === 'playing' ||
      (s.state === 'paused' && isSteadySource(s, now, steadyMs) && (s.graceUntil === null || now <= s.graceUntil)),
  );
  if (eligible.length === 0) return null;
  if (pinned && eligible.some((s) => s.id === pinned)) return pinned;

  const cmp = (a: MediaPickSource, b: MediaPickSource, timeOf: (x: MediaPickSource) => number): number => {
    const dt = timeOf(b) - timeOf(a);
    if (dt !== 0) return dt;
    const aAct = activeSpace !== null && a.space === activeSpace ? 1 : 0;
    const bAct = activeSpace !== null && b.space === activeSpace ? 1 : 0;
    return bAct - aAct;
  };

  const steadyPlaying = eligible.filter((s) => s.state === 'playing' && isSteadySource(s, now, steadyMs));
  if (steadyPlaying.length > 0) {
    steadyPlaying.sort((a, b) => cmp(a, b, (x) => x.startedAt));
    return steadyPlaying[0]!.id;
  }

  const steadyPaused = eligible.filter((s) => s.state === 'paused' && isSteadySource(s, now, steadyMs));
  if (steadyPaused.length > 0) {
    steadyPaused.sort((a, b) => cmp(a, b, (x) => x.pausedAt ?? x.startedAt));
    return steadyPaused[0]!.id;
  }

  const transientPlaying = eligible.filter((s) => s.state === 'playing');
  if (transientPlaying.length > 0) {
    transientPlaying.sort((a, b) => cmp(a, b, (x) => x.startedAt));
    return transientPlaying[0]!.id;
  }

  return null;
}

// Per-view 20/s rate limiter with trailing-edge coalescing for MediaReport updates so rapid
// play/pause/metadata bursts never drop the final state.
export class TrailingMediaLimiter {
  private tokens: number;
  private lastAt = 0;
  private pending: MediaReport | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly capacity: number;
  private readonly ratePerSec: number;
  private readonly now: () => number;
  private readonly onEmit: (report: MediaReport) => void;

  constructor(opts: { capacity?: number; ratePerSec?: number; now?: () => number; onEmit: (report: MediaReport) => void }) {
    this.capacity = opts.capacity ?? 20;
    this.ratePerSec = opts.ratePerSec ?? 20;
    this.tokens = this.capacity;
    this.now = opts.now ?? (() => Date.now());
    this.onEmit = opts.onEmit;
  }

  private refill(t: number): void {
    if (this.lastAt === 0) this.lastAt = t;
    const elapsed = Math.max(0, (t - this.lastAt) / 1000);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.ratePerSec);
    this.lastAt = t;
  }

  push(report: MediaReport): void {
    const t = this.now();
    this.refill(t);
    if (this.tokens >= 1 && !this.pending) {
      this.tokens -= 1;
      this.onEmit(report);
      return;
    }
    this.pending = report;
    if (!this.timer) {
      const waitMs = Math.max(10, Math.ceil(((1 - Math.min(1, this.tokens)) / this.ratePerSec) * 1000));
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.pending) return;
        const next = this.pending;
        this.pending = null;
        this.refill(this.now());
        this.tokens = Math.max(0, this.tokens - 1);
        this.onEmit(next);
      }, waitMs);
      this.timer.unref?.();
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }
}
