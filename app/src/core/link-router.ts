// Pure picker-first external link routing for Bulkhead (decision D36).
//
// Core invariant: Bulkhead NEVER auto-matches incoming external links by default. Multi-tenant
// partner URLs (admin.microsoft.com, entra.microsoft.com, dash.cloudflare.com, docs.google.com)
// belong to many Spaces, so every external link opens the Space Picker unless the user explicitly
// opted in to a host rule ("Always open <host> in this Space").
//
// Pure: no Electron, no Node, no DOM.

import type { LinkRule } from './types.ts';

export const MAX_EXTERNAL_URL_LENGTH = 8192;
export const MAX_LINK_HOST_LENGTH = 253;
export const MAX_EXTERNAL_LINK_QUEUE = 50;

// Shared multi-tenant sign-in / SSO hosts that must NEVER be auto-routed by saved link rules:
// saving a rule for one of these would silently route every client tenant's sign-in link to a single Space.
export const SHARED_SIGNIN_HOSTS: ReadonlySet<string> = new Set([
  'login.microsoftonline.com',
  'login.live.com',
  'login.windows.net',
  'sts.windows.net',
  'accounts.google.com',
  'appleid.apple.com',
  'idmsa.apple.com',
]);

// Synthetic runtime-only Space ID for one-click "Open in Incognito" (never written to config.yaml
// and never colliding with user Space IDs, which forbid "@").
export const EPHEMERAL_INCOGNITO_SPACE_ID = 'incognito@ephemeral';

export type NormalizedExternalUrl = {
  url: string;
  host: string;
};

export type PickerSpaceInput = {
  id: string;
  name: string;
  color: string;
  icon?: string | null;
  iconBackground?: string | null;
  incognito?: boolean;
  privacyLockExempt?: boolean;
  ghostedExpiresAt?: string | null;
  // Optional authoritative Privacy Lock visibility flag (e.g. Searchable Group working set).
  // When omitted, privacyLockExempt alone governs visibility under Privacy Lock.
  allowedUnderPrivacyLock?: boolean;
};

export type LinkResolution =
  | { action: 'reject'; reason: 'invalid_url' }
  | { action: 'open'; url: string; host: string; spaceId: string }
  | {
      action: 'pick';
      url: string;
      host: string;
      lockedRuleSuppressed: boolean;
      bypassedRule: boolean;
      staleRuleSpaceId: string | null;
      sharedSignInHost: boolean;
    };

const CTRL_RE = /[\u0000-\u001f\u007f]/;

// Normalizes an exact hostname (lowercase, strips trailing dots). Rejects wildcards (*).
export function normalizeLinkHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_LINK_HOST_LENGTH || CTRL_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  if (
    trimmed.includes('*') ||
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('@')
  ) {
    return null;
  }
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (parsed.username || parsed.password || parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host || host.includes('*')) return null;
    return host;
  } catch {
    return null;
  }
}

export function isSharedSignInHost(rawHost: unknown): boolean {
  const host = normalizeLinkHost(rawHost);
  return host !== null && SHARED_SIGNIN_HOSTS.has(host);
}

// Returns true when an existing rule for `rawHost` targets a Space currently hidden under Privacy Lock.
export function isRuleTargetHiddenByPrivacyLock(
  rules: readonly LinkRule[] | undefined,
  rawHost: string,
  spaces: readonly PickerSpaceInput[],
  privacyLocked: boolean,
): boolean {
  if (!privacyLocked) return false;
  const host = normalizeLinkHost(rawHost);
  if (!host) return false;
  const existing = (rules ?? []).find((r) => normalizeLinkHost(r.host) === host);
  if (!existing) return false;
  const target = spaces.find((s) => s.id === existing.space);
  if (!target) return false;
  return !isAllowedInPrivacyLock(target);
}

// Strictly validates an incoming OS / external URL: only http: and https: with a non-empty host.
export function normalizeExternalUrl(raw: unknown): NormalizedExternalUrl | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXTERNAL_URL_LENGTH || CTRL_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return null;
  return { url: parsed.href, host };
}

// Extracts the first valid external http(s) URL from process argv (e.g. second-instance or cold launch).
export function extractExternalUrlFromArgv(argv: readonly string[]): string | null {
  for (const token of argv) {
    if (typeof token !== 'string') continue;
    const trimmed = token.trim();
    if (!trimmed || trimmed.startsWith('-')) continue;
    if (!/^https?:\/\//i.test(trimmed)) continue;
    const normalized = normalizeExternalUrl(trimmed);
    if (normalized) return normalized.url;
  }
  return null;
}

function isAllowedInPrivacyLock(space: PickerSpaceInput): boolean {
  if (space.allowedUnderPrivacyLock !== undefined) return Boolean(space.allowedUnderPrivacyLock);
  return Boolean(space.privacyLockExempt);
}

// Spaces shown in the Space Picker: never Ghosted Spaces, and under Privacy Lock ONLY
// privacy_lock_exempt (and allowed) Spaces so hidden client names are never leaked.
export function visiblePickerSpaces<T extends PickerSpaceInput>(spaces: readonly T[], privacyLocked: boolean): T[] {
  return spaces.filter((s) => {
    if (s.ghostedExpiresAt) return false;
    if (privacyLocked && !isAllowedInPrivacyLock(s)) return false;
    return true;
  });
}

// Resolves an incoming external URL strictly via explicit opt-in rules.
// Never auto-matches by app URLs, history, or heuristics.
export function resolveExternalLink(input: {
  url: unknown;
  rules: readonly LinkRule[];
  spaces: readonly PickerSpaceInput[];
  privacyLocked: boolean;
  bypassRules?: boolean;
}): LinkResolution {
  const normalized = normalizeExternalUrl(input.url);
  if (!normalized) return { action: 'reject', reason: 'invalid_url' };

  const sharedSignInHost = isSharedSignInHost(normalized.host);
  if (sharedSignInHost) {
    return {
      action: 'pick',
      url: normalized.url,
      host: normalized.host,
      lockedRuleSuppressed: false,
      bypassedRule: false,
      staleRuleSpaceId: null,
      sharedSignInHost: true,
    };
  }

  const matched = input.rules.find((r) => normalizeLinkHost(r.host) === normalized.host) ?? null;

  if (input.bypassRules) {
    return {
      action: 'pick',
      url: normalized.url,
      host: normalized.host,
      lockedRuleSuppressed: false,
      bypassedRule: matched !== null,
      staleRuleSpaceId: null,
      sharedSignInHost: false,
    };
  }

  if (!matched) {
    return {
      action: 'pick',
      url: normalized.url,
      host: normalized.host,
      lockedRuleSuppressed: false,
      bypassedRule: false,
      staleRuleSpaceId: null,
      sharedSignInHost: false,
    };
  }

  const target = input.spaces.find((s) => s.id === matched.space) ?? null;
  // Never auto-route to deleted, Ghosted, or incognito Spaces.
  if (!target || Boolean(target.ghostedExpiresAt) || Boolean(target.incognito)) {
    return {
      action: 'pick',
      url: normalized.url,
      host: normalized.host,
      lockedRuleSuppressed: false,
      bypassedRule: false,
      staleRuleSpaceId: matched.space,
      sharedSignInHost: false,
    };
  }

  // Under Privacy Lock, never silently switch into or reveal a non-exempt Space.
  if (input.privacyLocked && !isAllowedInPrivacyLock(target)) {
    return {
      action: 'pick',
      url: normalized.url,
      host: normalized.host,
      lockedRuleSuppressed: true,
      bypassedRule: false,
      staleRuleSpaceId: null,
      sharedSignInHost: false,
    };
  }

  return {
    action: 'open',
    url: normalized.url,
    host: normalized.host,
    spaceId: target.id,
  };
}

// Saves or replaces an explicit host -> space rule (canonical lowercase host).
// Never saves rules for shared multi-tenant sign-in hosts or wildcard patterns.
export function upsertLinkRule(rules: readonly LinkRule[] | undefined, rawHost: string, spaceId: string): LinkRule[] {
  const host = normalizeLinkHost(rawHost);
  if (!host || !spaceId || isSharedSignInHost(host)) return [...(rules ?? [])];
  const next: LinkRule[] = [];
  let replaced = false;
  for (const r of rules ?? []) {
    const existingHost = normalizeLinkHost(r.host);
    if (existingHost === host) {
      if (!replaced) {
        next.push({ host, space: spaceId });
        replaced = true;
      }
      continue;
    }
    next.push({ host: existingHost ?? r.host, space: r.space });
  }
  if (!replaced) next.push({ host, space: spaceId });
  return next;
}

// Deletes an explicit host rule.
export function removeLinkRule(rules: readonly LinkRule[] | undefined, rawHost: string): LinkRule[] {
  const host = normalizeLinkHost(rawHost);
  if (!host) return [...(rules ?? [])];
  return (rules ?? [])
    .filter((r) => normalizeLinkHost(r.host) !== host)
    .map((r) => ({ host: normalizeLinkHost(r.host) ?? r.host, space: r.space }));
}

// Splits a validated URL into prefix, highlighted hostname, and suffix for phishing-safe display.
// Masks embedded URL passwords (user:••••@) so credentials are never shown in clear on screen.
export function splitUrlForDisplay(rawUrl: string): { prefix: string; host: string; suffix: string } {
  try {
    const u = new URL(rawUrl);
    const userinfo = u.username || u.password ? `${u.username}${u.password ? ':••••' : ''}@` : '';
    const prefix = `${u.protocol}//${userinfo}`;
    const host = u.hostname;
    const port = u.port ? `:${u.port}` : '';
    const pathPart = u.pathname === '/' && !u.search && !u.hash ? '' : `${u.pathname}${u.search}${u.hash}`;
    return { prefix, host, suffix: `${port}${pathPart}` };
  } catch {
    return { prefix: '', host: rawUrl, suffix: '' };
  }
}

// Returns the full URL string with any embedded password masked for tooltips and shell state.
export function redactUrlForDisplay(rawUrl: string): string {
  const parts = splitUrlForDisplay(rawUrl);
  return `${parts.prefix}${parts.host}${parts.suffix}`;
}
