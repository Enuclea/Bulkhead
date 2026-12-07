// Product-layer media hub tracking and view assembly.
// Pure of Electron: imported by src/browser/browser.ts.

import { STEADY_MS, pickTarget, type MediaPickSource, type MediaReport } from '../core/media.ts';
import { plainText } from '../core/plain.ts';
import type { MediaSourceView, MediaView } from './shell-state.ts';

export type ItemMedia = {
  report: MediaReport | null;
  startedAt: number | null;
  pausedAt: number | null;
  playingSince?: number | null;
  wasSteady?: boolean;
};

export function emptyMedia(): ItemMedia {
  return { report: null, startedAt: null, pausedAt: null, playingSince: null, wasSteady: false };
}

export type MediaCandidate = {
  item: string;
  space: string;
  spaceName: string;
  color: string;
  app: string | null;
  icon: string | null;
  pageTitle: string;
  audible: boolean;
  mediaPlaying: boolean;
  media: ItemMedia;
  soundEndedAt: number | null;
  lent: boolean;
  backstopMuted?: boolean;
  ignored?: boolean;
};

export function buildMediaView(opts: {
  candidates: readonly MediaCandidate[];
  pinned: string | null;
  activeSpace: string | null;
  now: number;
  graceMs: number;
  volume: number;
  muted: boolean;
  solo?: boolean;
  steadyMs?: number;
}): MediaView {
  const steadyMs = opts.steadyMs ?? STEADY_MS;
  const sources: MediaSourceView[] = [];
  const pickList: MediaPickSource[] = [];

  for (const c of opts.candidates) {
    if (c.ignored) continue;
    const rep = c.media.report;
    const backstopMuted = Boolean(c.backstopMuted);
    const hasSession = Boolean(rep?.hasSession);
    const isPlaying = !backstopMuted && (c.audible || c.mediaPlaying || rep?.state === 'playing');
    const playingSince = c.media.playingSince ?? (isPlaying ? c.media.startedAt : null);
    const isSteady = Boolean(
      c.media.wasSteady ||
        (hasSession && (isPlaying || rep?.state === 'paused')) ||
        (isPlaying && playingSince !== null && opts.now - playingSince >= steadyMs),
    );
    const pausedAt = c.media.pausedAt ?? c.soundEndedAt ?? (backstopMuted ? opts.now : null);
    const graceUntil = pausedAt !== null ? pausedAt + opts.graceMs : null;
    // Non-MediaSession pings that stop before STEADY_MS are dropped immediately (no ghost ding).
    const isPausedWithinGrace =
      !isPlaying &&
      (backstopMuted ||
        (isSteady &&
          pausedAt !== null &&
          opts.now <= pausedAt + opts.graceMs &&
          (rep?.state === 'paused' || rep?.hasSession || c.soundEndedAt !== null)));

    if (!isPlaying && !isPausedWithinGrace) continue;

    const state: 'playing' | 'paused' = isPlaying ? 'playing' : 'paused';
    const actions = new Set(rep?.actions ?? []);
    const baseTitle = rep?.title || plainText(c.pageTitle, 120) || c.app || 'Audio';
    const title = rep?.frame === 'sub' ? `${rep.origin || 'Embedded frame'} · ${baseTitle}` : baseTitle;
    const artist = rep?.artist || '';

    sources.push({
      item: c.item,
      space: c.space,
      spaceName: c.spaceName,
      color: c.color,
      app: c.app,
      icon: c.icon,
      title,
      artist,
      state,
      can: {
        prev: actions.has('previoustrack') || !hasSession,
        next: actions.has('nexttrack'),
        seek: actions.has('seekbackward') || actions.has('seekforward') || !hasSession,
      },
      lent: c.lent,
    });

    pickList.push({
      id: c.item,
      space: c.space,
      state,
      startedAt: c.media.startedAt ?? pausedAt ?? opts.now,
      pausedAt,
      graceUntil,
      hasSession,
      playingSince,
      steady: isSteady,
    });
  }

  const target = pickTarget(pickList, opts.pinned, opts.activeSpace, opts.now, steadyMs);
  return {
    sources,
    target,
    volume: opts.volume,
    muted: opts.muted,
    solo: Boolean(opts.solo),
  };
}
