// Pure unread/alert count parsing and formatting for the Phase 3B global status bar.
// Pure: no Electron, no Node, no DOM.

export type CountFrom = 'auto' | 'title' | 'badge' | 'notifications';
export const COUNT_FROMS: readonly CountFrom[] = ['auto', 'title', 'badge', 'notifications'];

export const MAX_COUNT = 99_999;

// Conservative title patterns only:
// - leading "(N)", "(N+)", or "[N]" (Teams, Slack, most PSAs)
// - leading "Inbox (N)" (Gmail)
// Thousands separators allowed; year-like bare 4-digit numbers (1900..2099 without "," or "+")
// such as "(2024) Annual Report" are rejected.
const LEADING_PAREN = /^\s*\((\d{1,3}(?:,\d{3})*|\d{1,5})(\+?)\)(?:\s+|$)/;
const LEADING_BRACKET = /^\s*\[(\d{1,3}(?:,\d{3})*|\d{1,5})(\+?)\](?:\s+|$)/;
const GMAIL_INBOX = /^\s*inbox\s*\((\d{1,3}(?:,\d{3})*|\d{1,5})(\+?)\)(?:\s|$|-)/i;

function parseCountToken(raw: string, plus: string, rejectYear: boolean): number | null {
  const hasComma = raw.includes(',');
  const digits = raw.replaceAll(',', '');
  if (!/^\d{1,5}$/.test(digits)) return null;
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_COUNT) return null;
  if (rejectYear && !hasComma && !plus && digits.length === 4 && n >= 1900 && n <= 2099) return null;
  return n;
}

export function countFromTitle(title: string): number | null {
  if (typeof title !== 'string' || !title) return null;
  for (const [re, rejectYear] of [
    [LEADING_PAREN, true],
    [LEADING_BRACKET, true],
    [GMAIL_INBOX, false],
  ] as const) {
    const m = re.exec(title);
    if (m) return parseCountToken(m[1]!, m[2] ?? '', rejectYear);
  }
  return null;
}

export function clampBadge(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  const n = Math.floor(v);
  return n > MAX_COUNT ? MAX_COUNT : n;
}

export function formatCount(n: number): string {
  const clean = Math.max(0, Math.floor(n));
  return clean > 99 ? '99+' : String(clean);
}

// Per-view badge rate limiter (default 10/s) with trailing-edge coalescing: burst updates emit
// immediately up to capacity, and while throttled only the newest value is retained and delivered
// once a token refills so rapid badge bursts never leave stale intermediate counts.
export class TrailingBadgeLimiter {
  private tokens: number;
  private lastAt = 0;
  private pending: { has: boolean; value: number | null } = { has: false, value: null };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly capacity: number;
  private readonly ratePerSec: number;
  private readonly now: () => number;
  private readonly onEmit: (value: number | null) => void;

  constructor(opts: { capacity?: number; ratePerSec?: number; now?: () => number; onEmit: (value: number | null) => void }) {
    this.capacity = opts.capacity ?? 10;
    this.ratePerSec = opts.ratePerSec ?? 10;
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

  push(value: number | null): void {
    const t = this.now();
    this.refill(t);
    if (this.tokens >= 1 && !this.pending.has) {
      this.tokens -= 1;
      this.onEmit(value);
      return;
    }
    this.pending = { has: true, value };
    if (!this.timer) {
      const waitMs = Math.max(10, Math.ceil(((1 - Math.min(1, this.tokens)) / this.ratePerSec) * 1000));
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.pending.has) return;
        const val = this.pending.value;
        this.pending = { has: false, value: null };
        this.refill(this.now());
        this.tokens = Math.max(0, this.tokens - 1);
        this.onEmit(val);
      }, waitMs);
      this.timer.unref?.();
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = { has: false, value: null };
  }
}
