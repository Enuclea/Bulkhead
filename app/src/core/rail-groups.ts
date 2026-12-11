// Pure helpers for Pinned Sections & Searchable "Directory" Groups.
// No Electron, no Node: shared by browser state projection, shell UI, and unit tests.

import { parseDuration } from './lifecycle.ts';
import type { Config } from './types.ts';
import { isGroupEntry } from './types.ts';

export const DEFAULT_RECENT_WINDOW = '24h';
export const DEFAULT_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

// Parses a group's `recent_window` duration string into milliseconds.
// Falls back to 24 hours if omitted or invalid.
export function recentWindowMs(recentWindow?: string): number {
  if (!recentWindow) return DEFAULT_RECENT_WINDOW_MS;
  const min = parseDuration(recentWindow);
  if (min === null || !Number.isFinite(min) || min <= 0) return DEFAULT_RECENT_WINDOW_MS;
  return min * 60_000;
}

export function isSpaceRecentlyUsed(lastUsedAt: number | undefined | null, now: number, windowMs: number): boolean {
  if (typeof lastUsedAt !== 'number' || !Number.isFinite(lastUsedAt) || lastUsedAt <= 0) return false;
  return now - lastUsedAt < windowMs;
}

export type WorkingSetInput = {
  active: boolean;
  lent: boolean;
  audible: boolean;
  lastUsedAt?: number | null;
  now: number;
  windowMs: number;
};

// Whether a Space belongs in a Searchable Group's idle working set:
// active, lent to an agent, currently audible, or used within `recent_window`.
export function isSpaceInWorkingSet(input: WorkingSetInput): boolean {
  return input.active || input.lent || input.audible || isSpaceRecentlyUsed(input.lastUsedAt, input.now, input.windowMs);
}

// Case-insensitive substring match against a Space's name or abbreviation.
export function matchesSpaceQuery(space: { name: string; abbr: string }, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return space.name.toLowerCase().includes(q) || space.abbr.toLowerCase().includes(q);
}

export function hasExactSpaceName(spaces: readonly { name: string }[], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  return spaces.some((s) => s.name.trim().toLowerCase() === q);
}

export type PrivacyLockVisibilityInput = {
  activeSpaceId: string | null;
  spaceLastUsedAt: Record<string, number> | undefined;
  lentSpaceIds: ReadonlySet<string>;
  audibleSpaceIds: ReadonlySet<string>;
  now: number;
};

// Computes the set of Space IDs that are currently visible on the rail at the moment
// Privacy Lock engages.
// - For non-searchable groups and loose rail entries: all their Spaces are included
//   (exemption / keptSpaceId still governs whether each Space remains visible).
// - For searchable (`search: true`) groups: ONLY Spaces currently in that group's
//   working set (active, lent, audible, or used within `recent_window`) are included.
//   Any quiet/sleeping Space in a searchable group is excluded even if marked
//   `privacy_lock_exempt`, enforcing Dan's strict Privacy Lock rule: a Space must be
//   BOTH already visible AND exempt/kept to remain visible while Privacy Lock is on.
export function computePrivacyLockVisibleSpaceIds(config: Config, input: PrivacyLockVisibilityInput): Set<string> {
  const visible = new Set<string>();
  for (const entry of config.rail) {
    if (!('spaces' in entry)) continue;
    if (isGroupEntry(entry) && entry.group.search) {
      const windowMs = recentWindowMs(entry.group.recent_window);
      for (const spaceId of entry.spaces) {
        if (
          isSpaceInWorkingSet({
            active: spaceId === input.activeSpaceId,
            lent: input.lentSpaceIds.has(spaceId),
            audible: input.audibleSpaceIds.has(spaceId),
            lastUsedAt: input.spaceLastUsedAt?.[spaceId],
            now: input.now,
            windowMs,
          })
        ) {
          visible.add(spaceId);
        }
      }
    } else {
      for (const spaceId of entry.spaces) visible.add(spaceId);
    }
  }
  return visible;
}

export function isSpaceVisibleUnderPrivacyLock(opts: {
  spaceId: string;
  privacyLockExempt: boolean;
  keptSpaceId: string | null;
  visibleAtLock: ReadonlySet<string>;
}): boolean {
  const exemptOrKept = opts.keptSpaceId === opts.spaceId || opts.privacyLockExempt;
  return exemptOrKept && opts.visibleAtLock.has(opts.spaceId);
}
