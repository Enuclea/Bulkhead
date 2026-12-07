// Product-layer unread/alert count tracking for opt-in apps in the global status bar.
// Pure of Electron: imported by src/browser/browser.ts to keep browser.ts focused.

import { countFromTitle, type CountFrom } from '../core/counts.ts';
import type { SavedCount } from './state.ts';
import type { CountView } from './shell-state.ts';

export type ItemCount = {
  n: number | null;
  source: 'title' | 'badge' | 'notifications' | null;
  sawBadge: boolean;
  notifiedSince: number;
};

export function emptyCount(): ItemCount {
  return { n: null, source: null, sawBadge: false, notifiedSince: 0 };
}

export function applyTitleCount(cur: ItemCount, title: string, from: CountFrom): { next: ItemCount; changed: boolean } {
  if (from === 'badge' || from === 'notifications') return { next: cur, changed: false };
  if (from === 'auto' && cur.sawBadge) return { next: cur, changed: false };
  const parsed = countFromTitle(title);
  const n = parsed !== null && parsed > 0 ? parsed : null;
  const source = parsed !== null ? ('title' as const) : cur.source;
  if (n === cur.n && source === cur.source) return { next: cur, changed: false };
  return { next: { ...cur, n, source }, changed: true };
}

export function applyBadgeCount(cur: ItemCount, badge: number | null, from: CountFrom): { next: ItemCount; changed: boolean } {
  if (from === 'title' || from === 'notifications') return { next: cur, changed: false };
  const n = badge !== null && badge > 0 ? badge : null;
  if (cur.sawBadge && n === cur.n && cur.source === 'badge') return { next: cur, changed: false };
  return { next: { ...cur, n, source: 'badge', sawBadge: true }, changed: true };
}

export function applyNotified(cur: ItemCount, visible: boolean, from: CountFrom): { next: ItemCount; changed: boolean } {
  if (visible) return { next: cur, changed: false };
  const notifiedSince = Math.min(99_999, cur.notifiedSince + 1);
  if (from === 'notifications') {
    if (cur.n === notifiedSince && cur.source === 'notifications' && cur.notifiedSince === notifiedSince) {
      return { next: cur, changed: false };
    }
    return { next: { ...cur, n: notifiedSince, source: 'notifications', notifiedSince }, changed: true };
  }
  if (cur.notifiedSince === notifiedSince) return { next: cur, changed: false };
  return { next: { ...cur, notifiedSince }, changed: false };
}

export function clearNotifiedOnShow(cur: ItemCount, from: CountFrom): { next: ItemCount; changed: boolean } {
  if (cur.notifiedSince === 0 && !(from === 'notifications' && cur.n !== null)) return { next: cur, changed: false };
  const n = from === 'notifications' ? null : cur.n;
  const changed = n !== cur.n;
  return { next: { ...cur, n, notifiedSince: 0 }, changed };
}

export type CountCandidate = {
  space: string;
  spaceName: string;
  app: string;
  name: string;
  icon: string | null;
  color: string;
  live: boolean;
  liveCount: number | null;
  saved: SavedCount | undefined;
  lent: boolean;
};

// Produces ShellState.counts in deterministic order. Never includes page title text.
export function buildCountViews(candidates: readonly CountCandidate[]): CountView[] {
  const out: CountView[] = [];
  for (const c of candidates) {
    // Lent apps freeze-stale and never show live updates from an agent-driven page.
    const stale = c.lent || !c.live;
    const n = stale ? (c.liveCount ?? c.saved?.n ?? null) : c.liveCount;
    if (n === null || n <= 0) continue;
    out.push({
      space: c.space,
      spaceName: c.spaceName,
      app: c.app,
      name: c.name,
      icon: c.icon,
      color: c.color,
      n,
      stale,
      lent: c.lent,
    });
  }
  return out;
}
