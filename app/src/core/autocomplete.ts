// Strictly local, per-Space inline address-bar autocomplete.
// Pure module: no Electron, no Node, no network calls.
//
// Security & privacy invariants:
// - Accepts only http:// and https:// URLs.
// - Rejects URLs with embedded userinfo (user:pass@) and control/format/whitespace characters.
// - Strips ?query and #hash completely, strips path-borne secrets (matrix params like ;jsessionid,
//   encoded query/delimiter smuggling like %3F/%23/%3B/%3D, sensitive auth/webhook/invite/reset
//   paths, and high-entropy/token-like path segments) down to bare origin, and never stores page
//   titles so OAuth codes, session tokens, webhooks, and magic links never land on disk.
// - Ranks strictly within one Space's own candidates: promoted Apps > open/sleeping tabs >
//   frecency-ranked per-Space visit history, with host-first completion before deeper paths.

import { displayUrl } from './address.ts';

export type SavedVisit = {
  url: string;
  at: number;
  count: number;
};

export type AutocompleteSource = 'app' | 'tab' | 'history';

export type AutocompleteEntry = {
  // Normalized, sanitized full http(s) URL (no query, no hash, no userinfo).
  url: string;
  // Display form shown in the address bar (https:// stripped, bare-origin trailing / stripped).
  display: string;
  // Lowercase host[:port] for host/www matching.
  host: string;
  source: AutocompleteSource;
  score: number;
};

export type AutocompleteInput = {
  apps: readonly string[];
  tabs: readonly string[];
  history: readonly SavedVisit[];
  now: number;
};

export const MAX_HISTORY = 300;
export const MAX_AUTOCOMPLETE_ENTRIES = 150;
export const MAX_HISTORY_URL = 2048;

const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/;
const FORMAT_CHAR = /\p{Cf}/u;
const HTTP_SCHEME = /^https?:\/\//i;
const DISALLOWED_SCHEME = /^(javascript|data|file|about|vbscript|blob|chrome|devtools|view-source):/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENCODED_DELIM = /%(?:3f|23|3b|3d)/i;
const SENSITIVE_PATH_SEGMENT =
  /^(?:services|webhooks?|reset|reset[-_]?password|password[-_]?reset|forgot[-_]?password|magic|magic[-_]?link|invites?|invitations?|accept[-_]?invite|oauth2?|callback|sso|saml|verify[-_]?email|confirm[-_]?email|email[-_]?verify|activate|unsubscribe|tokens?|sessions?|signin[-_]?link|login[-_]?link|auth[-_]?callback|one[-_]?time|ott|otp)$/i;
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JWT_LIKE_SEGMENT = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

function isTokenLikeSegment(rawSegment: string): boolean {
  if (!rawSegment) return false;
  if (rawSegment.includes(';') || rawSegment.includes('=') || ENCODED_DELIM.test(rawSegment)) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return true;
  }
  if (/[;=/?#]/.test(decoded)) return true;
  if (UUID_SEGMENT.test(decoded) || JWT_LIKE_SEGMENT.test(decoded)) return true;

  // Check contiguous runs without hyphens:
  // - >= 16 hex chars, OR
  // - >= 16 [A-Za-z0-9_] chars mixing letters and digits, OR
  // - >= 24 [A-Za-z0-9_] chars mixing uppercase and lowercase (random base64url/webhook token).
  const runs = decoded.split(/[^A-Za-z0-9_]+/);
  for (const run of runs) {
    if (run.length >= 16 && /^[0-9a-f]+$/i.test(run)) return true;
    if (run.length >= 16 && /[A-Za-z]/.test(run) && /[0-9]/.test(run)) return true;
    if (run.length >= 24 && /[A-Z]/.test(run) && /[a-z]/.test(run)) return true;
  }

  // Hyphenated token (e.g. 7f3c-9a1b-2c3d-4e5f or T000-B000-XXXX1234):
  // >= 16 chars of [A-Za-z0-9_-] mixing letters and digits where at least 2 hyphen-separated
  // parts themselves mix letters and digits (preserves ordinary date slugs like 2026-12-07-release-notes).
  if (decoded.length >= 16 && /^[A-Za-z0-9_-]+$/.test(decoded) && /[A-Za-z]/.test(decoded) && /[0-9]/.test(decoded)) {
    const parts = decoded.split('-').filter(Boolean);
    const mixedParts = parts.filter((p) => /[A-Za-z]/.test(p) && /[0-9]/.test(p));
    if (mixedParts.length >= 2) return true;
  }

  return false;
}

function hasPathSecret(pathname: string): boolean {
  if (!pathname || pathname === '/') return false;
  if (pathname.includes(';') || ENCODED_DELIM.test(pathname)) return true;
  const segments = pathname.split('/').filter(Boolean);
  for (const seg of segments) {
    if (isTokenLikeSegment(seg)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return true;
    }
    if (SENSITIVE_PATH_SEGMENT.test(decoded)) return true;
  }
  return false;
}

const SOURCE_BASE: Record<AutocompleteSource, number> = {
  app: 3_000_000,
  tab: 2_000_000,
  history: 1_000_000,
};

const HOST_FIRST_BONUS = 500;

function hasAuthorityAt(url: string): boolean {
  const rest = url.replace(HTTP_SCHEME, '');
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  return authority.includes('@');
}

// Sanitizes a URL for per-Space visit history & autocomplete:
// - Strictly http:// or https://
// - Rejects userinfo (user:pass@), control chars, whitespace, and Unicode Cf format chars
// - Strips ?query and #hash completely
// - Downgrades to bare origin when the path carries matrix params (;jsessionid), encoded
//   query/fragment/param delimiters (%3F/%23/%3B/%3D), sensitive auth/webhook/reset/magic/invite
//   segments, or token-like segments (UUIDs, JWTs, hex/alphanumeric credentials)
// - Normalizes bare-origin trailing slash (https://example.com/ -> https://example.com)
export function sanitizeHistoryUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_HISTORY_URL) return null;
  if (CONTROL_OR_SPACE.test(trimmed) || FORMAT_CHAR.test(raw)) return null;
  if (!HTTP_SCHEME.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return null;
    if (parsed.username || parsed.password || hasAuthorityAt(trimmed)) return null;
    parsed.search = '';
    parsed.hash = '';
    const href = parsed.pathname === '/' || hasPathSecret(parsed.pathname) ? parsed.origin : parsed.href;
    if (href.length > MAX_HISTORY_URL) return null;
    return href;
  } catch {
    return null;
  }
}

export function frecencyScore(visit: Pick<SavedVisit, 'at' | 'count'>, now: number): number {
  const count = Number.isFinite(visit.count) && visit.count > 0 ? visit.count : 1;
  const ageMs = Math.max(0, now - (Number.isFinite(visit.at) ? visit.at : 0));
  const ageDays = ageMs / DAY_MS;
  const freqWeight = Math.log2(count + 1);
  const recencyWeight = 1 / (1 + ageDays / 14);
  return freqWeight * (0.4 + 0.6 * recencyWeight);
}

// Records a sanitized visit into a per-Space history list and evicts lowest-frecency entries
// above `maxEntries`. Intentionally stores only sanitized URL, timestamp, and count (never
// page titles, which may reflect query tokens or private subjects).
export function recordVisit(
  history: readonly SavedVisit[],
  rawUrl: string,
  now: number,
  maxEntries: number = MAX_HISTORY,
): SavedVisit[] {
  const url = sanitizeHistoryUrl(rawUrl);
  if (!url) return history as SavedVisit[];
  const next = history.map((v) => ({ ...v }));
  const existing = next.find((v) => v.url === url);
  if (existing) {
    existing.count = Math.min(1_000_000, Math.max(1, Math.floor(existing.count)) + 1);
    existing.at = now;
  } else {
    next.push({
      url,
      at: now,
      count: 1,
    });
  }
  if (next.length > maxEntries) {
    next.sort((a, b) => frecencyScore(b, now) - frecencyScore(a, now) || b.at - a.at);
    next.length = maxEntries;
  }
  return next;
}

// Defensively sanitizes persisted history loaded from state.json (backward-compatible with
// missing, corrupt, or unsanitized entries).
export function sanitizeSavedHistory(raw: unknown, maxEntries: number = MAX_HISTORY): SavedVisit[] {
  if (!Array.isArray(raw)) return [];
  const byUrl = new Map<string, SavedVisit>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const url = sanitizeHistoryUrl(typeof obj.url === 'string' ? obj.url : '');
    if (!url) continue;
    const at = typeof obj.at === 'number' && Number.isFinite(obj.at) && obj.at >= 0 ? Math.floor(obj.at) : 0;
    const count = typeof obj.count === 'number' && Number.isFinite(obj.count) && obj.count >= 1 ? Math.min(1_000_000, Math.floor(obj.count)) : 1;
    const prev = byUrl.get(url);
    if (prev) {
      prev.count = Math.min(1_000_000, prev.count + count);
      if (at > prev.at) prev.at = at;
    } else {
      byUrl.set(url, { url, at, count });
    }
  }
  const list = [...byUrl.values()];
  if (list.length > maxEntries) {
    const refNow = list.reduce((m, v) => Math.max(m, v.at), 0);
    list.sort((a, b) => frecencyScore(b, refNow) - frecencyScore(a, refNow) || b.at - a.at);
    list.length = maxEntries;
  }
  return list;
}

// Builds bounded, deduplicated, ranked autocomplete candidates for a single Space.
// Synthesizes a bare-origin host entry alongside path URLs so typing a host prefix completes
// cleanly to the host first (while ArrowDown cycles into deeper path matches).
export function autocompleteCandidates(
  input: AutocompleteInput,
  maxEntries: number = MAX_AUTOCOMPLETE_ENTRIES,
): AutocompleteEntry[] {
  const best = new Map<string, AutocompleteEntry>();

  const add = (rawUrl: string, source: AutocompleteSource, baseScore: number): void => {
    const clean = sanitizeHistoryUrl(rawUrl);
    if (!clean) return;
    let parsed: URL;
    try {
      parsed = new URL(clean);
    } catch {
      return;
    }
    const host = parsed.host.toLowerCase();
    const origin = parsed.origin;
    const hasPath = parsed.pathname !== '/' && parsed.pathname !== '';

    const upsert = (url: string, score: number): void => {
      const key = url.toLowerCase();
      const prev = best.get(key);
      if (!prev || score > prev.score) {
        best.set(key, {
          url,
          display: displayUrl(url),
          host,
          source,
          score,
        });
      }
    };

    // Host-first entry (bare origin) gets HOST_FIRST_BONUS within the same source tier.
    upsert(origin, baseScore + HOST_FIRST_BONUS);
    if (hasPath) {
      upsert(clean, baseScore);
    }
  };

  for (const url of input.apps) add(url, 'app', SOURCE_BASE.app);
  for (const url of input.tabs) add(url, 'tab', SOURCE_BASE.tab);
  for (const visit of input.history) {
    const bonus = Math.min(900_000, Math.round(frecencyScore(visit, input.now) * 1000));
    add(visit.url, 'history', SOURCE_BASE.history + bonus);
  }

  const ordered = [...best.values()].sort(
    (a, b) => b.score - a.score || a.display.length - b.display.length || a.display.localeCompare(b.display),
  );
  return ordered.length > maxEntries ? ordered.slice(0, maxEntries) : ordered;
}

// Matches a user's typed address-bar prefix against the active Space's candidates.
// Preserves the user's exact typed prefix casing/scheme so inline selection aligns cleanly.
export function matchAutocomplete(input: string, candidates: readonly AutocompleteEntry[]): string[] {
  if (typeof input !== 'string' || !input) return [];
  // Any whitespace means the user is entering a search query, not an address prefix.
  if (/\s/.test(input) || CONTROL_OR_SPACE.test(input) || FORMAT_CHAR.test(input)) return [];
  if (DISALLOWED_SCHEME.test(input)) return [];

  const lower = input.toLowerCase();
  const hasExplicitScheme = HTTP_SCHEME.test(input);
  const results: string[] = [];
  const seen = new Set<string>();

  const pushCompletion = (candidateText: string): void => {
    if (candidateText.length <= input.length) return;
    const completion = input + candidateText.slice(input.length);
    const key = completion.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(completion);
  };

  for (const c of candidates) {
    if (hasExplicitScheme) {
      const fullLower = c.url.toLowerCase();
      if (fullLower.startsWith(lower)) {
        pushCompletion(c.url);
        continue;
      }
      // Also match scheme + www.-stripped host if user typed https://example... for https://www.example...
      const strippedUrl = c.url.replace(/^(https?:\/\/)www\./i, '$1');
      if (strippedUrl.length !== c.url.length && strippedUrl.toLowerCase().startsWith(lower)) {
        pushCompletion(strippedUrl);
      }
      continue;
    }

    // Scheme-less user input: match display form first (https:// already stripped; http:// kept),
    // then scheme-stripped form for http:// hosts (e.g., typing 192.168 matches 192.168.1.1),
    // then www.-stripped form (e.g., typing git matches github.com for www.github.com).
    const displayLower = c.display.toLowerCase();
    if (displayLower.startsWith(lower)) {
      pushCompletion(c.display);
      continue;
    }

    const noScheme = c.url.replace(HTTP_SCHEME, '');
    const noSchemeLower = noScheme.toLowerCase();
    if (noSchemeLower.startsWith(lower)) {
      pushCompletion(noScheme);
      continue;
    }

    if (noSchemeLower.startsWith('www.') && !lower.startsWith('www.')) {
      const noWww = noScheme.slice(4);
      if (noWww.toLowerCase().startsWith(lower)) {
        pushCompletion(noWww);
      }
    }
  }

  return results;
}

export type InlineAutocompleteState = {
  typed: string;
  matches: string[];
  index: number;
};

// Pure state transition for inline typeahead when the user edits the address bar.
// Only completes when the user is appending at the end of the input (never on Backspace/Delete,
// paste, IME composition, or mid-string edits).
export function stepInlineAutocomplete(params: {
  value: string;
  prevTyped: string;
  caretAtEnd: boolean;
  isComposing: boolean;
  isDeletingOrNonAppend: boolean;
  isInsertText?: boolean;
  candidates: readonly AutocompleteEntry[];
}): { displayValue: string; selectionStart: number; selectionEnd: number; state: InlineAutocompleteState | null } {
  const { value, prevTyped, caretAtEnd, isComposing, isDeletingOrNonAppend, isInsertText, candidates } = params;
  const isAppend = !isComposing && !isDeletingOrNonAppend && caretAtEnd && (Boolean(isInsertText) || value.length > prevTyped.length);
  if (!isAppend || !value) {
    return { displayValue: value, selectionStart: value.length, selectionEnd: value.length, state: null };
  }
  const matches = matchAutocomplete(value, candidates);
  if (!matches.length) {
    return { displayValue: value, selectionStart: value.length, selectionEnd: value.length, state: null };
  }
  const best = matches[0]!;
  return {
    displayValue: best,
    selectionStart: value.length,
    selectionEnd: best.length,
    state: { typed: value, matches, index: 0 },
  };
}

// Cycles forward (+1 for ArrowDown) or backward (-1 for ArrowUp) through matching completions
// for the current typed prefix.
export function cycleInlineAutocomplete(
  current: InlineAutocompleteState | null,
  typedFallback: string,
  direction: 1 | -1,
  candidates: readonly AutocompleteEntry[],
): { displayValue: string; selectionStart: number; selectionEnd: number; state: InlineAutocompleteState } | null {
  const typed = current?.typed ?? typedFallback;
  if (!typed) return null;
  const matches = current?.matches.length ? current.matches : matchAutocomplete(typed, candidates);
  if (matches.length === 0) return null;
  if (current && matches.length <= 1) return null;
  const nextIndex = current ? (current.index + direction + matches.length) % matches.length : (direction === 1 ? 0 : matches.length - 1);
  const chosen = matches[nextIndex]!;
  return {
    displayValue: chosen,
    selectionStart: typed.length,
    selectionEnd: chosen.length,
    state: { typed, matches, index: nextIndex },
  };
}
