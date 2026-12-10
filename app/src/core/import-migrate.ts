// Pure Import & Migrate engine: canonical source parsers (Wavebox, Chrome/Chromium, Safari plist XML,
// Netscape bookmarks.html), URL deduplication, Link Engine -> sites mapping, sandbox state model,
// non-destructive config merge preserving existing Space IDs & order, 30-day Ghosted holding Space,
// expiry cleanup, and YAML preview rendering.
//
// Pure: no Electron, no Node. Safe to import from main process, shell UI, and unit tests.

import { SPACE_COLORS, abbreviation } from './layout.ts';
import { MAX_SITES, sitePattern } from './sites.ts';
import { isGroupEntry, isSeparatorEntry, isSpacesEntry, type AppDef, type AppGroupDef, type Config, type RailEntry, type SpaceDef } from './types.ts';

export type ImportSourceKind = 'wavebox' | 'chrome' | 'safari' | 'bookmarks';

export type ImportItem = {
  id: string;
  name: string;
  url: string;
  sites: string[];
  isTab: boolean;
};

export type ImportProfile = {
  srcId: string;
  name: string;
  color: string;
  apps: ImportItem[];
  tabs: ImportItem[];
};

export type DetectedSource = {
  kind: ImportSourceKind;
  label: string;
  detail: string;
  available: boolean;
  needsExportFile?: boolean;
  hint?: string;
  profileHints?: string[];
  profiles: ImportProfile[];
};

export type SandboxApp = {
  id: string;
  name: string;
  url: string;
  mode: 'return' | 'follow';
  sites?: string[];
  srcId?: string;
  srcItemId?: string;
  imported?: boolean;
  fromWholeProfile?: boolean;
};

export type SandboxAppGroup = {
  id: string;
  name: string;
  locked: boolean;
  apps: SandboxApp[];
  srcId?: string;
  fromWholeProfile?: boolean;
  expiresAt?: string;
};

export type SandboxSpace = {
  id: string;
  name: string;
  color: string;
  icon?: string;
  iconBackground?: string;
  isNew?: boolean;
  isGhostedSpace?: boolean;
  expiresAt?: string;
  itemCount?: number;
  existingApps: SandboxApp[];
  appGroups: SandboxAppGroup[];
};

export type SandboxSection = {
  groupId?: string;
  section: string;
  spaces: SandboxSpace[];
};

export type HydratedImportItem = ImportItem & {
  placedIn: string | null;
  ghosted: boolean;
};

export type HydratedImportProfile = {
  srcId: string;
  name: string;
  color: string;
  promotedToSpaceId: string | null;
  ghosted: boolean;
  expiresAt?: string;
  apps: HydratedImportItem[];
  tabs: HydratedImportItem[];
};

export const GHOST_HOLD_DAYS = 30;
export const HOLDING_SECTION_NAME = 'Holding';
export const IMPORTED_GROUP_NAME = 'Imported';
const GHOST_SPACE_COLOR = '#818c97';
const MAX_LABEL_LEN = 48;

export const IMPORT_PALETTE = [
  '#7f99ef',
  '#5cb572',
  '#00b3cb',
  '#ab8be3',
  '#be9a2a',
  '#df7a9b',
  '#44a8e7',
  '#d98941',
  ...SPACE_COLORS,
];

/* ---------- URL, site pattern & ID helpers ---------- */

export function isHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function normUrl(url: string): string {
  try {
    const u = new URL(url.trim());
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    const pathname = u.pathname.replace(/\/+$/, '').toLowerCase();
    const port = u.port ? `:${u.port}` : '';
    const search = u.search || '';
    return `${host}${port}${pathname}${search}`;
  } catch {
    return (url || '').trim().toLowerCase();
  }
}

export function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url || '';
  }
}

export function cleanName(raw: unknown, fallbackUrl: string): string {
  const s = typeof raw === 'string' ? raw.replace(/[\r\n\t]+/g, ' ').trim() : '';
  const chosen = s || hostOfUrl(fallbackUrl) || 'App';
  return chosen.slice(0, MAX_LABEL_LEN);
}

// Normalizes a Wavebox Link Engine / trafficcontrolrule urlPattern into a Bulkhead `sites:` host
// pattern validated by core/sites.ts `sitePattern()`. Returns null for invalid or non-web rules.
export function normalizeWaveboxSite(rawPattern: unknown): string | null {
  if (typeof rawPattern !== 'string') return null;
  let t = rawPattern.trim().toLowerCase();
  if (!t || t === '*' || t === '*://*/*') return null;
  // Strip wildcard scheme (*://) or regex anchors/escapes if present.
  t = t.replace(/^\*:\/\//, '');
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(t)) {
    if (!/^https?:\/\//.test(t)) return null;
    t = t.replace(/^https?:\/\//, '');
  }
  // Drop path/query/wildcard suffixes after the authority.
  const slash = t.indexOf('/');
  if (slash >= 0) t = t.slice(0, slash);
  t = t.replace(/^\*+\./, '').replace(/^\*+/, '').replace(/\*+$/, '');
  // Drop port if present (keep IPv6 brackets intact).
  if (!t.startsWith('[')) {
    const colon = t.indexOf(':');
    if (colon >= 0) t = t.slice(0, colon);
  }
  if (!t || t.includes('*')) return null;
  return sitePattern(t);
}

export function normalizeSiteList(patterns: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const p of patterns) {
    const site = normalizeWaveboxSite(p);
    if (site && !out.includes(site)) out.push(site);
    if (out.length >= MAX_SITES) break;
  }
  return out;
}

// Collects every identifier in a Config (lowercased) so newly minted IDs never collide with any
// existing Space, rail group, separator, template, app group, app, extension, or agent ID.
export function collectConfigIds(config: Config): Set<string> {
  const used = new Set<string>();
  const add = (id: unknown): void => {
    if (typeof id === 'string' && id) used.add(id.toLowerCase());
  };
  for (const ext of config.extensions ?? []) add(ext.id);
  for (const ag of config.agents ?? []) add(ag.id);
  for (const tpl of config.templates ?? []) {
    add(tpl.id);
    for (const a of tpl.apps ?? []) add(a.id);
  }
  for (const entry of config.rail ?? []) {
    if (isGroupEntry(entry)) add(entry.group.id);
    else if (isSeparatorEntry(entry)) add(entry.separator);
  }
  for (const sp of config.spaces ?? []) {
    add(sp.id);
    for (const a of sp.apps ?? []) add(a.id);
    for (const g of sp.app_groups ?? []) {
      add(g.id);
      for (const a of g.apps ?? []) add(a.id);
    }
    for (const cg of sp.companion_groups ?? []) {
      add(cg.id);
      for (const a of cg.apps ?? []) add(a.id);
    }
  }
  return used;
}

export function slugId(prefix: string, name: string, usedLower: Set<string>): string {
  const safePrefix = prefix.toLowerCase().replace(/[^a-z0-9]/g, '') || 'id';
  const body = (name || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44) || 'item';
  let base = `${safePrefix}-${body}`;
  if (base.length > 56) base = base.slice(0, 56).replace(/-+$/, '');
  let candidate = base;
  let n = 2;
  while (usedLower.has(candidate.toLowerCase())) {
    candidate = `${base}-${n++}`;
  }
  usedLower.add(candidate.toLowerCase());
  return candidate;
}

/* ---------- 30-Day Ghosted Holding Space helpers ---------- */

export function isGhostedSpaceDef(space: SpaceDef | undefined | null): boolean {
  return Boolean(space?.ghosted_expires_at);
}

export function ghostExpiryDate(nowMs = Date.now(), days = GHOST_HOLD_DAYS): string {
  return new Date(nowMs + days * 86_400_000).toISOString().slice(0, 10);
}

function expiryTimestamp(expiresAt: string | undefined): number {
  if (!expiresAt) return Number.NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) return Date.parse(`${expiresAt}T23:59:59.999Z`);
  return Date.parse(expiresAt);
}

export function maxExpiryDate(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const ta = expiryTimestamp(a);
  const tb = expiryTimestamp(b);
  if (Number.isNaN(ta)) return b;
  if (Number.isNaN(tb)) return a;
  return tb > ta ? b : a;
}

export function isGhostedSpaceExpired(expiresAt: string | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const ts = expiryTimestamp(expiresAt);
  if (Number.isNaN(ts)) return false;
  return /^\d{4}-\d{2}-\d{2}$/.test(expiresAt) ? nowMs > ts : nowMs >= ts;
}

export function ghostedSpaceItemCount(space: SpaceDef): number {
  const loose = space.apps?.length ?? 0;
  const grouped = (space.app_groups ?? []).reduce((sum, g) => sum + (g.apps?.length ?? 0), 0);
  return loose + grouped;
}

export function pruneExpiredGhostedSpaces(
  config: Config,
  nowMs = Date.now(),
): { config: Config; removedIds: string[]; removedGroupIds: string[]; changed: boolean } {
  const expiredSpaceIds = new Set<string>();
  const removedGroupIds: string[] = [];
  let changed = false;
  const next = structuredClone(config);

  for (const sp of next.spaces) {
    if (!isGhostedSpaceDef(sp)) continue;
    const origGroups = sp.app_groups ?? [];
    const origLoose = sp.apps ?? [];
    const survivingGroups: AppGroupDef[] = [];
    for (const g of origGroups) {
      const eff = g.ghosted_expires_at ?? sp.ghosted_expires_at;
      if (isGhostedSpaceExpired(eff, nowMs)) {
        removedGroupIds.push(g.id);
      } else {
        survivingGroups.push(g);
      }
    }
    const groupsChanged = survivingGroups.length !== origGroups.length;
    const survivingLoose = isGhostedSpaceExpired(sp.ghosted_expires_at, nowMs) ? [] : origLoose;
    const looseChanged = survivingLoose.length !== origLoose.length;

    const hasRemainingItems = survivingGroups.some((g) => (g.apps?.length ?? 0) > 0) || survivingLoose.length > 0;
    if ((!hasRemainingItems && (origGroups.length > 0 || origLoose.length > 0)) || (!origGroups.length && !origLoose.length && isGhostedSpaceExpired(sp.ghosted_expires_at, nowMs))) {
      expiredSpaceIds.add(sp.id);
      changed = true;
    } else if (groupsChanged || looseChanged) {
      sp.app_groups = survivingGroups;
      sp.apps = survivingLoose;
      let latest: string | undefined;
      for (const g of survivingGroups) latest = maxExpiryDate(latest, g.ghosted_expires_at);
      if (latest) sp.ghosted_expires_at = latest;
      changed = true;
    }
  }

  if (!changed) return { config, removedIds: [], removedGroupIds: [], changed: false };
  if (expiredSpaceIds.size) {
    next.spaces = next.spaces.filter((sp) => !expiredSpaceIds.has(sp.id));
    next.rail = removeSpacesFromRail(next.rail, expiredSpaceIds);
  }
  return { config: next, removedIds: [...expiredSpaceIds], removedGroupIds, changed: true };
}

export function removeGhostedSpacesFromConfig(config: Config): { config: Config; removedIds: string[] } {
  const ghostIds = new Set(config.spaces.filter(isGhostedSpaceDef).map((s) => s.id));
  if (!ghostIds.size) return { config, removedIds: [] };
  const next = structuredClone(config);
  next.spaces = next.spaces.filter((s) => !ghostIds.has(s.id));
  next.rail = removeSpacesFromRail(next.rail, ghostIds);
  return { config: next, removedIds: [...ghostIds] };
}

function removeSpacesFromRail(rail: RailEntry[], idsToRemove: Set<string>): RailEntry[] {
  const out: RailEntry[] = [];
  for (const entry of rail) {
    if (isSeparatorEntry(entry)) {
      out.push(entry);
      continue;
    }
    const hadRemoved = entry.spaces.some((id) => idsToRemove.has(id));
    const remaining = entry.spaces.filter((id) => !idsToRemove.has(id));
    if (isGroupEntry(entry)) {
      // Drop the Holding rail group automatically when its Ghosted space is removed/expired and empty.
      if (
        hadRemoved &&
        remaining.length === 0 &&
        (entry.group.id === 'grp-holding' || entry.group.name.toLowerCase() === HOLDING_SECTION_NAME.toLowerCase())
      ) {
        continue;
      }
      out.push({ ...entry, spaces: remaining });
      continue;
    }
    if (remaining.length) out.push({ ...entry, spaces: remaining });
  }
  return out;
}

/* ---------- Source Parsers (strictly pure / read-only) ---------- */

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Wavebox 158+ Preferences (`wavebox.partitions2.info`) — extracts profile names only.
export function parseWaveboxPreferences(prefsObj: unknown): { profileNames: string[] } {
  if (!isRecord(prefsObj)) return { profileNames: [] };
  const wb = isRecord(prefsObj.wavebox) ? prefsObj.wavebox : null;
  const p2 = wb && isRecord(wb.partitions2) ? wb.partitions2 : null;
  const info = p2 && isRecord(p2.info) ? p2.info : null;
  if (!info) return { profileNames: [] };
  const names: string[] = [];
  for (const [key, val] of Object.entries(info)) {
    if (isRecord(val) && typeof val.name === 'string' && val.name.trim()) {
      names.push(val.name.trim());
    } else if (typeof key === 'string' && key.trim()) {
      names.push(key.trim());
    }
  }
  return { profileNames: [...new Set(names)] };
}

// Wavebox `.waveboxdata` (already gunzipped/parsed JSON object):
// Extracts identity:*, group:*, service:*, servicedata:*, container:*, servicetab:*,
// trafficcontrolrule:* -> sites:, and bookmarks.
export function parseWaveboxData(raw: unknown): ImportProfile[] {
  if (!isRecord(raw)) return [];
  const stores = isRecord(raw.stores) ? raw.stores : {};

  const identities: Record<string, Record<string, unknown>> = {};
  const groups: Record<string, Record<string, unknown>> = {};
  const services: Record<string, Record<string, unknown>> = {};
  const servicedata: Record<string, Record<string, unknown>> = {};
  const containers: Record<string, Record<string, unknown>> = {};
  const servicetabs: Record<string, Record<string, unknown>> = {};
  const rulesByDest: Record<string, string[]> = {};

  for (const [k, v] of Object.entries(stores)) {
    if (!isRecord(v)) continue;
    if (k.startsWith('identity:')) identities[k.slice(9)] = v;
    else if (k.startsWith('group:')) groups[k.slice(6)] = v;
    else if (k.startsWith('service:')) services[k.slice(8)] = v;
    else if (k.startsWith('servicedata:')) servicedata[k.slice(12)] = v;
    else if (k.startsWith('container:')) containers[k.slice(10)] = v;
    else if (k.startsWith('servicetab:')) servicetabs[k.slice(11)] = v;
    else if (k.startsWith('trafficcontrolrule:')) {
      const destId = typeof v.actionDestinationId === 'string' ? v.actionDestinationId : typeof v.destinationId === 'string' ? v.destinationId : '';
      if (!destId) continue;
      const patterns: unknown[] = [];
      if (typeof v.urlPattern === 'string') patterns.push(v.urlPattern);
      if (typeof v.pattern === 'string') patterns.push(v.pattern);
      if (Array.isArray(v.urlPatterns)) patterns.push(...v.urlPatterns);
      const normalized = normalizeSiteList(patterns);
      if (normalized.length) {
        const list = (rulesByDest[destId] ??= []);
        for (const site of normalized) if (!list.includes(site)) list.push(site);
      }
    }
  }

  const out: ImportProfile[] = [];
  let ci = 0;

  const groupIdentityOf = (g: Record<string, unknown>): string =>
    typeof g.identityId === 'string' ? g.identityId : typeof g.containerId === 'string' ? g.containerId : '';

  const serviceIdentityOf = (s: Record<string, unknown>): string => {
    if (typeof s.identityId === 'string' && s.identityId) return s.identityId;
    if (typeof s.groupId === 'string' && groups[s.groupId]) return groupIdentityOf(groups[s.groupId]!);
    return '';
  };

  for (const [iid, ident] of Object.entries(identities)) {
    const idGroups = Object.entries(groups)
      .filter(([, g]) => groupIdentityOf(g) === iid)
      .map(([gid, g]) => ({ gid, g }));
    const idGroupIds = new Set(idGroups.map((x) => x.gid));
    const idServices = Object.entries(services)
      .filter(([, s]) => serviceIdentityOf(s) === iid || (typeof s.groupId === 'string' && idGroupIds.has(s.groupId)))
      .map(([sid, s]) => ({ sid, s }));

    const seen = new Set<string>();
    const apps: ImportItem[] = [];

    for (const { sid, s } of idServices) {
      const svcId = typeof s.id === 'string' ? s.id : sid;
      const sd = servicedata[svcId] ?? servicedata[sid] ?? {};
      const cfg = isRecord(s.configurator) ? s.configurator : {};
      const containerId = typeof s.configuratorId === 'string' ? s.configuratorId : typeof s.containerId === 'string' ? s.containerId : '';
      const cont = containers[containerId] ?? {};
      const url = [cfg.url, cont.url, s.url, sd.url].find((u) => isHttpUrl(u)) as string | undefined;
      if (!url) continue;
      const nu = normUrl(url);
      if (seen.has(nu)) continue;
      seen.add(nu);
      const rawName = s.name || cfg.humanizedType || cont.humanizedType || sd.documentTitle;
      const grpRules = typeof s.groupId === 'string' ? rulesByDest[s.groupId] ?? [] : [];
      const sites = normalizeSiteList([...(rulesByDest[svcId] ?? []), ...(rulesByDest[sid] ?? []), ...grpRules]);
      apps.push({
        id: svcId,
        name: cleanName(rawName, url),
        url: url.trim(),
        sites,
        isTab: false,
      });
    }

    const tabs: ImportItem[] = [];
    const seenTabIds = new Set<string>();
    const pushTab = (tid: string, t: Record<string, unknown> | undefined): void => {
      if (!t || seenTabIds.has(tid)) return;
      seenTabIds.add(tid);
      const url = typeof t.url === 'string' ? t.url.trim() : '';
      if (!isHttpUrl(url)) return;
      const nu = normUrl(url);
      if (seen.has(nu)) return;
      seen.add(nu);
      tabs.push({
        id: typeof t.id === 'string' ? t.id : tid,
        name: cleanName(t.title, url),
        url,
        sites: [],
        isTab: true,
      });
    };

    for (const { gid, g } of idGroups) {
      if (Array.isArray(g.serviceTabs)) {
        for (const tid of g.serviceTabs) {
          if (typeof tid === 'string') pushTab(tid, servicetabs[tid]);
        }
      }
      for (const [tid, t] of Object.entries(servicetabs)) {
        if (t.groupId === gid) pushTab(tid, t);
      }
    }

    if (apps.length || tabs.length) {
      const name = typeof ident.name === 'string' && ident.name.trim() ? ident.name.trim() : iid;
      out.push({
        srcId: `wb-${iid}`,
        name,
        color: IMPORT_PALETTE[ci++ % IMPORT_PALETTE.length]!,
        apps,
        tabs,
      });
    }
  }

  // Extract bookmarks section (`bookmarks.bar`, `bookmarks.other`, `bookmarks.synced`, or array).
  const bm: ImportItem[] = [];
  const bmSeen = new Set<string>();
  const walkBm = (node: unknown): void => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walkBm(item);
      return;
    }
    if (!isRecord(node)) return;
    if (isHttpUrl(node.url)) {
      const nu = normUrl(node.url);
      if (!bmSeen.has(nu)) {
        bmSeen.add(nu);
        bm.push({
          id: `bm-${bm.length}`,
          name: cleanName(node.title || node.name, node.url),
          url: node.url.trim(),
          sites: [],
          isTab: false,
        });
      }
    }
    if (Array.isArray(node.children)) walkBm(node.children);
  };
  if (isRecord(raw.bookmarks)) {
    walkBm(raw.bookmarks.bar);
    walkBm(raw.bookmarks.other);
    walkBm(raw.bookmarks.synced);
  } else if (Array.isArray(raw.bookmarks)) {
    walkBm(raw.bookmarks);
  }
  if (bm.length) {
    out.push({
      srcId: 'wb-bookmarks',
      name: 'Wavebox Bookmarks',
      color: '#be9a2a',
      apps: bm,
      tabs: [],
    });
  }

  out.sort((a, b) => b.apps.length * 10 + b.tabs.length - (a.apps.length * 10 + a.tabs.length));
  return out;
}

// Chrome / Chromium plain JSON `Bookmarks` parser.
export function parseChromeBookmarksJson(raw: unknown, profilePrefix?: string): ImportProfile[] {
  if (!isRecord(raw) || !isRecord(raw.roots)) return [];
  const roots = raw.roots;
  const out: ImportProfile[] = [];
  let ci = 0;

  const prefix = profilePrefix?.trim() ? `${profilePrefix.trim()} — ` : '';
  const safePrefixSlug = (profilePrefix || 'chr').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'chr';

  const walk = (folder: unknown, label: string): void => {
    if (!isRecord(folder) || !Array.isArray(folder.children)) return;
    const apps: ImportItem[] = [];
    const seen = new Set<string>();
    const subs: Record<string, unknown>[] = [];
    for (const ch of folder.children) {
      if (!isRecord(ch)) continue;
      if (ch.type === 'url' && isHttpUrl(ch.url)) {
        const nu = normUrl(ch.url);
        if (seen.has(nu)) continue;
        seen.add(nu);
        apps.push({
          id: `${safePrefixSlug}-${ci}-${apps.length}`,
          name: cleanName(ch.name, ch.url),
          url: ch.url.trim(),
          sites: [],
          isTab: false,
        });
      } else if (ch.type === 'folder') {
        subs.push(ch);
      }
    }
    if (apps.length) {
      out.push({
        srcId: `${safePrefixSlug}-${ci}`,
        name: `${prefix}${label}`,
        color: IMPORT_PALETTE[ci++ % IMPORT_PALETTE.length]!,
        apps,
        tabs: [],
      });
    }
    for (const sub of subs) {
      const subName = typeof sub.name === 'string' && sub.name.trim() ? sub.name.trim() : 'Folder';
      walk(sub, subName);
    }
  };

  if (roots.bookmark_bar) walk(roots.bookmark_bar, 'Bookmarks Bar');
  if (roots.other) walk(roots.other, 'Other Bookmarks');
  if (roots.synced) walk(roots.synced, 'Synced Bookmarks');
  return out;
}

// Decode common XML & HTML entities without DOMParser so parsers stay pure.
export function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

// Minimal recursive-descent XML plist parser for macOS Safari `Bookmarks.plist` (XML1 format).
function parsePlistXmlValue(xml: string, pos: { i: number }): unknown {
  const skipWs = (): void => {
    while (pos.i < xml.length) {
      const rest = xml.slice(pos.i);
      const ws = /^\s+/.exec(rest);
      if (ws) {
        pos.i += ws[0].length;
        continue;
      }
      if (rest.startsWith('<!--')) {
        const end = xml.indexOf('-->', pos.i + 4);
        pos.i = end >= 0 ? end + 3 : xml.length;
        continue;
      }
      if (rest.startsWith('<?') || rest.startsWith('<!')) {
        const end = xml.indexOf('>', pos.i + 2);
        pos.i = end >= 0 ? end + 1 : xml.length;
        continue;
      }
      break;
    }
  };

  const readTag = (): { name: string; closing: boolean; selfClosing: boolean } | null => {
    skipWs();
    if (xml[pos.i] !== '<') return null;
    const end = xml.indexOf('>', pos.i);
    if (end < 0) return null;
    const inside = xml.slice(pos.i + 1, end).trim();
    pos.i = end + 1;
    const closing = inside.startsWith('/');
    const selfClosing = inside.endsWith('/');
    const name = inside.replace(/^\/|\/$/g, '').split(/\s+/)[0]!.toLowerCase();
    return { name, closing, selfClosing };
  };

  const readTextUntilClose = (tagName: string): string => {
    const closeToken = `</${tagName}>`;
    const end = xml.indexOf(closeToken, pos.i);
    if (end < 0) {
      const rem = xml.slice(pos.i);
      pos.i = xml.length;
      return decodeEntities(rem);
    }
    const content = xml.slice(pos.i, end);
    pos.i = end + closeToken.length;
    return decodeEntities(content);
  };

  skipWs();
  const tag = readTag();
  if (!tag) return null;
  if (tag.name === 'plist') {
    const inner = parsePlistXmlValue(xml, pos);
    return inner;
  }
  if (tag.name === 'dict') {
    if (tag.selfClosing) return {};
    const obj: Record<string, unknown> = {};
    while (pos.i < xml.length) {
      skipWs();
      if (xml.slice(pos.i).startsWith('</dict>')) {
        pos.i += 7;
        break;
      }
      const keyTag = readTag();
      if (!keyTag || (keyTag.closing && keyTag.name === 'dict')) break;
      if (keyTag.name !== 'key') continue;
      const key = readTextUntilClose('key');
      obj[key] = parsePlistXmlValue(xml, pos);
    }
    return obj;
  }
  if (tag.name === 'array') {
    if (tag.selfClosing) return [];
    const arr: unknown[] = [];
    while (pos.i < xml.length) {
      skipWs();
      if (xml.slice(pos.i).startsWith('</array>')) {
        pos.i += 8;
        break;
      }
      const val = parsePlistXmlValue(xml, pos);
      if (val === null && xml.slice(pos.i).startsWith('</array>')) {
        pos.i += 8;
        break;
      }
      arr.push(val);
    }
    return arr;
  }
  if (tag.name === 'string' || tag.name === 'date' || tag.name === 'data') {
    return tag.selfClosing ? '' : readTextUntilClose(tag.name);
  }
  if (tag.name === 'integer' || tag.name === 'real') {
    return tag.selfClosing ? 0 : Number(readTextUntilClose(tag.name));
  }
  if (tag.name === 'true') return true;
  if (tag.name === 'false') return false;
  return null;
}

const SAFARI_FRIENDLY_TITLES: Record<string, string> = {
  BookmarksBar: 'Safari Favorites',
  BookmarksMenu: 'Safari Bookmarks Menu',
  'com.apple.ReadingList': 'Safari Reading List',
};

export function parseSafariBookmarksPlistXml(xmlText: string): ImportProfile[] {
  const root = parsePlistXmlValue(xmlText, { i: 0 });
  if (!isRecord(root)) return [];
  const out: ImportProfile[] = [];
  let ci = 0;

  const walk = (node: Record<string, unknown>, label: string): void => {
    const children = Array.isArray(node.Children) ? node.Children : [];
    const apps: ImportItem[] = [];
    const seen = new Set<string>();
    const subs: Record<string, unknown>[] = [];

    for (const ch of children) {
      if (!isRecord(ch)) continue;
      const type = typeof ch.WebBookmarkType === 'string' ? ch.WebBookmarkType : '';
      if (type === 'WebBookmarkTypeLeaf' && isHttpUrl(ch.URLString)) {
        const nu = normUrl(ch.URLString);
        if (seen.has(nu)) continue;
        seen.add(nu);
        const uriDict = isRecord(ch.URIDictionary) ? ch.URIDictionary : {};
        apps.push({
          id: `saf-${ci}-${apps.length}`,
          name: cleanName(uriDict.title || ch.Title, ch.URLString),
          url: ch.URLString.trim(),
          sites: [],
          isTab: false,
        });
      } else if (type === 'WebBookmarkTypeList' && Array.isArray(ch.Children)) {
        subs.push(ch);
      }
    }

    if (apps.length) {
      out.push({
        srcId: `saf-${ci}`,
        name: SAFARI_FRIENDLY_TITLES[label] ?? label,
        color: IMPORT_PALETTE[ci++ % IMPORT_PALETTE.length]!,
        apps,
        tabs: [],
      });
    }

    for (const sub of subs) {
      const rawTitle = typeof sub.Title === 'string' && sub.Title.trim() ? sub.Title.trim() : 'Safari Folder';
      walk(sub, rawTitle);
    }
  };

  walk(root, 'Safari Bookmarks');
  return out;
}

// Pure Netscape `bookmarks.html` parser (Firefox, Safari HTML export, Chrome HTML export, generic).
export function parseNetscapeBookmarksHtml(htmlText: string): ImportProfile[] {
  const out: ImportProfile[] = [];
  let ci = 0;

  type FolderBucket = { label: string; apps: ImportItem[]; seen: Set<string> };
  const stack: FolderBucket[] = [];
  const finalized: FolderBucket[] = [];
  let pendingHeading: string | null = null;

  const tokenRe = /<(\/?)(dl|h3|a)\b([^>]*)>([^<]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(htmlText)) !== null) {
    const closing = m[1] === '/';
    const tag = m[2]!.toLowerCase();
    const attrs = m[3] || '';
    const text = m[4] || '';

    if (tag === 'h3' && !closing) {
      const cleaned = decodeEntities(text).replace(/\s+/g, ' ').trim();
      if (cleaned) pendingHeading = cleaned;
    } else if (tag === 'dl' && !closing) {
      const label = pendingHeading || (stack.length === 0 ? 'Imported Bookmarks' : 'Bookmarks');
      pendingHeading = null;
      stack.push({ label, apps: [], seen: new Set() });
    } else if (tag === 'dl' && closing) {
      const popped = stack.pop();
      if (popped && popped.apps.length) finalized.push(popped);
    } else if (tag === 'a' && !closing) {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const rawHref = hrefMatch ? decodeEntities(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '').trim() : '';
      if (!isHttpUrl(rawHref)) continue;
      if (!stack.length) stack.push({ label: 'Imported Bookmarks', apps: [], seen: new Set() });
      const cur = stack[stack.length - 1]!;
      const nu = normUrl(rawHref);
      if (cur.seen.has(nu)) continue;
      cur.seen.add(nu);
      const title = decodeEntities(text).replace(/\s+/g, ' ').trim();
      cur.apps.push({
        id: `bh-${finalized.length + stack.length}-${cur.apps.length}`,
        name: cleanName(title, rawHref),
        url: rawHref,
        sites: [],
        isTab: false,
      });
    }
  }
  while (stack.length) {
    const popped = stack.pop()!;
    if (popped.apps.length) finalized.push(popped);
  }

  for (const bucket of finalized) {
    out.push({
      srcId: `bm-${ci}`,
      name: bucket.label,
      color: IMPORT_PALETTE[ci++ % IMPORT_PALETTE.length]!,
      apps: bucket.apps,
      tabs: [],
    });
  }
  return out;
}

/* ---------- Sandbox State & Merge Engine ---------- */

export function hydrateProfiles(rawList: readonly ImportProfile[]): HydratedImportProfile[] {
  return rawList.map((p, i) => ({
    srcId: p.srcId || `p-${i}`,
    name: p.name || `Profile ${i + 1}`,
    color: p.color || IMPORT_PALETTE[i % IMPORT_PALETTE.length]!,
    promotedToSpaceId: null,
    ghosted: false,
    apps: (p.apps || []).map((a, j) => ({
      ...a,
      id: a.id || `a-${i}-${j}`,
      sites: a.sites ? [...a.sites] : [],
      isTab: false,
      placedIn: null,
      ghosted: false,
    })),
    tabs: (p.tabs || []).map((t, j) => ({
      ...t,
      id: t.id || `t-${i}-${j}`,
      sites: t.sites ? [...t.sites] : [],
      isTab: true,
      placedIn: null,
      ghosted: false,
    })),
  }));
}

// Hydrates held profiles directly from a live `Ghosted` Space's `app_groups` so clicking the
// Ghosted Space on the live rail (even after restarting Bulkhead) shows every held profile ready
// to drag back onto the Sandbox Space Bar.
export function hydrateProfilesFromGhostedSpace(ghostSpace: SpaceDef): HydratedImportProfile[] {
  const groups = ghostSpace.app_groups ?? [];
  const out: HydratedImportProfile[] = [];
  let ci = 0;
  for (const g of groups) {
    if (!g.apps?.length) continue;
    const whole = g.ghosted_whole_profile === true;
    out.push({
      srcId: `held-${g.id}`,
      name: g.name,
      color: IMPORT_PALETTE[ci++ % IMPORT_PALETTE.length]!,
      promotedToSpaceId: null,
      ghosted: whole,
      expiresAt: g.ghosted_expires_at || ghostSpace.ghosted_expires_at,
      apps: g.apps.map((a) => ({
        id: a.id,
        name: a.name,
        url: a.url,
        sites: a.sites ? [...a.sites] : [],
        isTab: false,
        placedIn: null,
        ghosted: !whole,
      })),
      tabs: [],
    });
  }
  if (ghostSpace.apps?.length) {
    out.push({
      srcId: 'held-loose',
      name: 'Held Items',
      color: IMPORT_PALETTE[ci++ % IMPORT_PALETTE.length]!,
      promotedToSpaceId: null,
      ghosted: false,
      expiresAt: ghostSpace.ghosted_expires_at,
      apps: ghostSpace.apps.map((a) => ({
        id: a.id,
        name: a.name,
        url: a.url,
        sites: a.sites ? [...a.sites] : [],
        isTab: false,
        placedIn: null,
        ghosted: true,
      })),
      tabs: [],
    });
  }
  return out;
}

export function configToSandboxSections(config: Config): SandboxSection[] {
  const byId = new Map(config.spaces.map((s) => [s.id, s]));
  const toSandboxSpace = (sp: SpaceDef): SandboxSpace => ({
    id: sp.id,
    name: sp.name,
    color: sp.color,
    icon: sp.icon,
    iconBackground: sp.icon_background,
    isGhostedSpace: isGhostedSpaceDef(sp) || undefined,
    expiresAt: sp.ghosted_expires_at,
    itemCount: isGhostedSpaceDef(sp) ? ghostedSpaceItemCount(sp) : undefined,
    existingApps: (sp.apps ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      url: a.url,
      mode: a.mode,
      sites: a.sites ? [...a.sites] : undefined,
    })),
    appGroups: (sp.app_groups ?? []).map((g) => ({
      id: g.id,
      name: g.name,
      locked: true,
      fromWholeProfile: g.ghosted_whole_profile,
      expiresAt: g.ghosted_expires_at,
      apps: (g.apps ?? []).map((a) => ({
        id: a.id,
        name: a.name,
        url: a.url,
        mode: a.mode,
        sites: a.sites ? [...a.sites] : undefined,
      })),
    })),
  });

  const sections: SandboxSection[] = [];
  const seen = new Set<string>();

  for (const entry of config.rail) {
    if (isSeparatorEntry(entry)) continue;
    const spaces: SandboxSpace[] = [];
    for (const id of entry.spaces) {
      const sp = byId.get(id);
      if (!sp || seen.has(id)) continue;
      seen.add(id);
      spaces.push(toSandboxSpace(sp));
    }
    if (isGroupEntry(entry)) {
      // Keep non-empty rail groups (or empty non-holding groups so users can drop profiles into them).
      sections.push({ groupId: entry.group.id, section: entry.group.name, spaces });
    } else if (spaces.length) {
      sections.push({ section: 'Spaces', spaces });
    }
  }

  const remaining = config.spaces.filter((sp) => !seen.has(sp.id)).map(toSandboxSpace);
  if (remaining.length) sections.push({ section: 'Spaces', spaces: remaining });
  if (!sections.length) sections.push({ section: 'Spaces', spaces: [] });
  return sections;
}

// Auto-ghosts all un-imported profiles (kept fully constructed with all apps/tabs intact) and
// leftover items from partially imported profiles. Mutates a cloned profile array and returns counts.
export function autoGhostUnimportedProfiles(profiles: readonly HydratedImportProfile[]): {
  profiles: HydratedImportProfile[];
  autoProfs: number;
  autoItems: number;
} {
  const next = structuredClone(profiles) as HydratedImportProfile[];
  let autoProfs = 0;
  let autoItems = 0;
  for (const p of next) {
    if (p.ghosted) continue;
    const anyPlaced = Boolean(p.promotedToSpaceId) || p.apps.some((a) => a.placedIn) || p.tabs.some((t) => t.placedIn);
    if (!anyPlaced) {
      const all = [...p.apps, ...p.tabs];
      const rem = all.filter((it) => !it.ghosted).length;
      if (rem > 0) {
        p.ghosted = true;
        autoProfs++;
        autoItems += rem;
      }
    } else {
      for (const a of p.apps) {
        if (!a.placedIn && !a.ghosted) {
          a.ghosted = true;
          autoItems++;
        }
      }
      for (const t of p.tabs) {
        if (!t.placedIn && !t.ghosted) {
          t.ghosted = true;
          autoItems++;
        }
      }
    }
  }
  return { profiles: next, autoProfs, autoItems };
}

export function countUnimported(profiles: readonly HydratedImportProfile[]): { profs: number; items: number } {
  let profs = 0;
  let items = 0;
  for (const p of profiles) {
    if (p.ghosted) continue;
    const anyPlaced = Boolean(p.promotedToSpaceId) || p.apps.some((a) => a.placedIn) || p.tabs.some((t) => t.placedIn);
    if (!anyPlaced) {
      const rem = [...p.apps, ...p.tabs].filter((it) => !it.ghosted).length;
      if (rem) {
        profs++;
        items += rem;
      }
    } else {
      items += p.apps.filter((a) => !a.placedIn && !a.ghosted).length;
      items += p.tabs.filter((t) => !t.placedIn && !t.ghosted).length;
    }
  }
  return { profs, items };
}

export function countGhosted(profiles: readonly HydratedImportProfile[]): { profs: number; items: number; total: number } {
  let profs = 0;
  let items = 0;
  for (const p of profiles) {
    if (p.ghosted) {
      profs++;
      continue;
    }
    for (const a of p.apps) if (a.ghosted) items++;
    for (const t of p.tabs) if (t.ghosted) items++;
  }
  return { profs, items, total: profs + items };
}

// Builds the 30-day `Ghosted` holding Space preview from current profiles.
// Untouched profiles keep ALL apps and tabs intact under their original profile name (`fromWholeProfile: true`).
export function buildGhostedSpace(
  profiles: readonly HydratedImportProfile[],
  opts: {
    dismissed?: boolean;
    includeUnimported?: boolean;
    nowMs?: number;
    existingSpaceId?: string;
    existingExpiresAt?: string;
  } = {},
): SandboxSpace | null {
  if (opts.dismissed) return null;
  const groups: SandboxAppGroup[] = [];
  let itemCount = 0;
  const usedIds = new Set<string>();

  const freshExpiry = ghostExpiryDate(opts.nowMs);
  let latestExpiry: string | undefined;

  for (const p of profiles) {
    const anyPlaced = Boolean(p.promotedToSpaceId) || p.apps.some((a) => a.placedIn) || p.tabs.some((t) => t.placedIn);
    const wholeGhost = p.ghosted || (Boolean(opts.includeUnimported) && !anyPlaced);
    const items: HydratedImportItem[] = wholeGhost
      ? [...p.apps, ...p.tabs].filter((it) => !it.placedIn)
      : [
          ...p.apps.filter((a) => !a.placedIn && (a.ghosted || Boolean(opts.includeUnimported))),
          ...p.tabs.filter((t) => !t.placedIn && (t.ghosted || Boolean(opts.includeUnimported))),
        ];
    if (!items.length) continue;

    const groupExpiry = p.expiresAt || freshExpiry;
    latestExpiry = maxExpiryDate(latestExpiry, groupExpiry);

    groups.push({
      id: slugId('grp-ghost', p.name, usedIds),
      name: p.name,
      locked: false,
      srcId: p.srcId,
      fromWholeProfile: wholeGhost,
      expiresAt: groupExpiry,
      apps: items.map((it) => ({
        id: slugId('app-g', it.name, usedIds),
        name: it.name,
        url: it.url,
        mode: 'follow',
        sites: it.sites?.length ? [...it.sites] : undefined,
        srcId: p.srcId,
        srcItemId: it.id,
        fromWholeProfile: wholeGhost,
      })),
    });
    itemCount += items.length;
  }

  if (!itemCount) return null;
  return {
    id: opts.existingSpaceId || 'sp-ghosted',
    name: 'Ghosted',
    color: GHOST_SPACE_COLOR,
    isGhostedSpace: true,
    expiresAt: maxExpiryDate(opts.existingExpiresAt, latestExpiry) || freshExpiry,
    itemCount,
    existingApps: [],
    appGroups: groups,
  };
}

// Merges sandbox sections + optional 30-day Ghosted holding Space back onto `baseConfig`.
// Strictly non-destructive on existing Spaces: preserves every existing Space ID, order, templates,
// companion_groups, proxy, downloads, agent policy, privacy_lock_exempt, etc.
export function mergeSandboxIntoConfig(
  baseConfig: Config,
  sandboxSections: readonly SandboxSection[],
  ghostSpace: SandboxSpace | null,
  opts: { removeGhosted?: boolean; ghostMode?: 'merge' | 'replace'; nowMs?: number } = {},
): Config {
  const next = structuredClone(baseConfig);
  const usedIds = collectConfigIds(next);
  const ghostMode = opts.ghostMode ?? 'merge';

  const existingGhostSpace = next.spaces.find(isGhostedSpaceDef) ?? null;
  const baseSpaceMap = new Map(next.spaces.map((s) => [s.id, s]));

  // Only release existing Ghosted space IDs when replacing or deleting it; in merge mode we keep
  // existing held groups & app IDs intact so newly appended items never collide with them.
  if (existingGhostSpace && (opts.removeGhosted || ghostMode === 'replace')) {
    usedIds.delete(existingGhostSpace.id.toLowerCase());
    for (const a of existingGhostSpace.apps ?? []) usedIds.delete(a.id.toLowerCase());
    for (const g of existingGhostSpace.app_groups ?? []) {
      usedIds.delete(g.id.toLowerCase());
      for (const a of g.apps ?? []) usedIds.delete(a.id.toLowerCase());
    }
  }

  const toAppDef = (a: SandboxApp, keepExistingId: boolean): AppDef => {
    const id = keepExistingId ? a.id : slugId('app', a.name, usedIds);
    const sites = a.sites?.length ? normalizeSiteList(a.sites) : [];
    const def: AppDef = {
      id,
      name: a.name.trim() || hostOfUrl(a.url) || 'App',
      url: a.url.trim(),
      mode: a.mode === 'return' ? 'return' : 'follow',
    };
    if (sites.length) def.sites = sites;
    return def;
  };

  // Update existing spaces in place & collect newly promoted spaces with exact placement.
  const nextSpaces: SpaceDef[] = [];
  const placedNewSpaces: { spaceId: string; groupId?: string; beforeSpaceId?: string }[] = [];

  for (const sec of sandboxSections) {
    const nonGhost = sec.spaces.filter((sp) => !sp.isGhostedSpace);
    for (let idx = 0; idx < nonGhost.length; idx++) {
      const sbSp = nonGhost[idx]!;
      const orig = baseSpaceMap.get(sbSp.id);
      if (orig) {
        const updated: SpaceDef = structuredClone(orig);
        if (sbSp.name.trim()) updated.name = sbSp.name.trim();

        // Preserve all existing app groups intact and merge/append the `Imported` group cleanly.
        const sbImported = sbSp.appGroups.find((g) => g.name === IMPORTED_GROUP_NAME);
        if (sbImported && sbImported.apps.length > 0) {
          const existingUrls = new Set<string>();
          for (const a of updated.apps ?? []) existingUrls.add(normUrl(a.url));
          for (const g of updated.app_groups ?? []) {
            for (const a of g.apps ?? []) existingUrls.add(normUrl(a.url));
          }
          // Also include template apps placed in this space for dedupe.
          for (const tplId of updated.templates ?? []) {
            const tpl = (next.templates ?? []).find((t) => t.id === tplId);
            for (const a of tpl?.apps ?? []) existingUrls.add(normUrl(a.url));
          }

          updated.app_groups = updated.app_groups ? [...updated.app_groups] : [];
          let targetGroup = updated.app_groups.find((g) => g.name === IMPORTED_GROUP_NAME);
          const newApps: AppDef[] = [];
          for (const a of sbImported.apps) {
            if (!isHttpUrl(a.url)) continue;
            const nu = normUrl(a.url);
            if (existingUrls.has(nu)) continue;
            existingUrls.add(nu);
            newApps.push(toAppDef(a, false));
          }
          if (newApps.length) {
            if (!targetGroup) {
              targetGroup = {
                id: slugId('grp-imp', updated.name, usedIds),
                name: IMPORTED_GROUP_NAME,
                apps: newApps,
              };
              updated.app_groups.push(targetGroup);
            } else {
              targetGroup.apps = [...targetGroup.apps, ...newApps];
            }
          }
        }
        nextSpaces.push(updated);
      } else if (sbSp.isNew) {
        // Newly promoted Space! (Non-new spaces missing from baseConfig were deleted on disk and must never be resurrected.)
        const newSpaceId = slugId('sp', sbSp.name, usedIds);
        const looseApps: AppDef[] = [];
        const seenUrls = new Set<string>();
        for (const a of sbSp.existingApps) {
          if (!isHttpUrl(a.url)) continue;
          const nu = normUrl(a.url);
          if (seenUrls.has(nu)) continue;
          seenUrls.add(nu);
          looseApps.push(toAppDef(a, false));
        }
        const appGroups: AppGroupDef[] = [];
        for (const g of sbSp.appGroups) {
          const grpApps: AppDef[] = [];
          for (const a of g.apps) {
            if (!isHttpUrl(a.url)) continue;
            const nu = normUrl(a.url);
            if (seenUrls.has(nu)) continue;
            seenUrls.add(nu);
            grpApps.push(toAppDef(a, false));
          }
          if (grpApps.length) {
            appGroups.push({
              id: slugId('grp', g.name, usedIds),
              name: g.name,
              apps: grpApps,
            });
          }
        }
        const newSpace: SpaceDef = {
          id: newSpaceId,
          name: sbSp.name.trim() || 'Imported Space',
          color: /^#[0-9a-fA-F]{6}$/.test(sbSp.color) ? sbSp.color : '#67b7cc',
          apps: looseApps,
          ...(appGroups.length ? { app_groups: appGroups } : {}),
        };
        nextSpaces.push(newSpace);

        // Find the next existing space in the same section so insertion order matches the sandbox.
        let beforeSpaceId: string | undefined;
        for (let k = idx + 1; k < nonGhost.length; k++) {
          if (baseSpaceMap.has(nonGhost[k]!.id)) {
            beforeSpaceId = nonGhost[k]!.id;
            break;
          }
        }
        placedNewSpaces.push({ spaceId: newSpaceId, groupId: sec.groupId, beforeSpaceId });
      }
    }
  }

  // Keep any existing non-ghosted spaces from baseConfig that weren't in sandboxSections (safety net).
  const presentIds = new Set(nextSpaces.map((s) => s.id));
  for (const orig of next.spaces) {
    if (!isGhostedSpaceDef(orig) && !presentIds.has(orig.id)) {
      nextSpaces.push(structuredClone(orig));
    }
  }

  // Rebuild rail preserving all existing separators, groups, and existing space order.
  let nextRail: RailEntry[] = structuredClone(next.rail);
  if (existingGhostSpace) {
    nextRail = removeSpacesFromRail(nextRail, new Set([existingGhostSpace.id]));
  }

  for (const placement of placedNewSpaces) {
    let inserted = false;
    if (placement.beforeSpaceId) {
      for (const entry of nextRail) {
        if (isSeparatorEntry(entry)) continue;
        const pos = entry.spaces.indexOf(placement.beforeSpaceId);
        if (pos >= 0) {
          entry.spaces.splice(pos, 0, placement.spaceId);
          inserted = true;
          break;
        }
      }
    }
    if (!inserted && placement.groupId) {
      const grp = nextRail.find((e) => isGroupEntry(e) && e.group.id === placement.groupId);
      if (grp && isGroupEntry(grp)) {
        grp.spaces.push(placement.spaceId);
        inserted = true;
      }
    }
    if (!inserted) {
      const last = nextRail[nextRail.length - 1];
      if (last && isSpacesEntry(last)) last.spaces.push(placement.spaceId);
      else nextRail.push({ spaces: [placement.spaceId] });
    }
  }

  // Handle 30-day Ghosted holding Space.
  const placeInHoldingRail = (ghostId: string): void => {
    const holdGroup = nextRail.find(
      (e) => isGroupEntry(e) && (e.group.id === 'grp-holding' || e.group.name.toLowerCase() === HOLDING_SECTION_NAME.toLowerCase()),
    );
    if (holdGroup && isGroupEntry(holdGroup)) {
      if (!holdGroup.spaces.includes(ghostId)) holdGroup.spaces.push(ghostId);
    } else {
      const holdGroupId = usedIds.has('grp-holding') ? slugId('grp', 'holding', usedIds) : (usedIds.add('grp-holding'), 'grp-holding');
      nextRail.push({ group: { id: holdGroupId, name: HOLDING_SECTION_NAME, collapsed: false }, spaces: [ghostId] });
    }
  };

  if (!opts.removeGhosted) {
    const freshExpiry = ghostExpiryDate(opts.nowMs);
    if (ghostMode === 'replace') {
      if (ghostSpace && ghostSpace.appGroups.some((g) => g.apps.length > 0)) {
        const ghostId = existingGhostSpace ? existingGhostSpace.id : slugId('sp', 'ghosted', usedIds);
        usedIds.add(ghostId.toLowerCase());
        const ghostGroups: AppGroupDef[] = [];
        let latestExpiry: string | undefined;
        for (const g of ghostSpace.appGroups) {
          const validApps: AppDef[] = [];
          for (const a of g.apps) {
            if (!isHttpUrl(a.url)) continue;
            validApps.push(toAppDef(a, false));
          }
          if (validApps.length) {
            const grpExpiry = g.expiresAt || ghostSpace.expiresAt || freshExpiry;
            latestExpiry = maxExpiryDate(latestExpiry, grpExpiry);
            ghostGroups.push({
              id: slugId('grp-ghost', g.name, usedIds),
              name: g.name,
              apps: validApps,
              ...(g.fromWholeProfile ? { ghosted_whole_profile: true } : {}),
              ghosted_expires_at: grpExpiry,
            });
          }
        }
        if (ghostGroups.length) {
          nextSpaces.push({
            id: ghostId,
            name: 'Ghosted',
            color: GHOST_SPACE_COLOR,
            ghosted_expires_at: latestExpiry || ghostSpace.expiresAt || freshExpiry,
            apps: [],
            app_groups: ghostGroups,
          });
          placeInHoldingRail(ghostId);
        }
      }
    } else {
      // Merge mode (default for normal imports): preserve every existing held group/app intact,
      // skip URLs already placed on any non-Ghosted Space (loose apps or app_groups) or already
      // held in Ghosted, append remaining newly ghosted items, and extend expiry only when new
      // items are actually added.
      const existingLooseApps: AppDef[] = existingGhostSpace ? structuredClone(existingGhostSpace.apps ?? []) : [];
      const mergedGroups: AppGroupDef[] = existingGhostSpace
        ? (existingGhostSpace.app_groups ?? []).map((g) => ({
            ...structuredClone(g),
            ghosted_expires_at: g.ghosted_expires_at || existingGhostSpace.ghosted_expires_at,
          }))
        : [];
      const seenGhostUrls = new Set<string>();
      for (const sp of nextSpaces) {
        if (isGhostedSpaceDef(sp)) continue;
        for (const a of sp.apps ?? []) seenGhostUrls.add(normUrl(a.url));
        for (const g of sp.app_groups ?? []) {
          for (const a of g.apps ?? []) seenGhostUrls.add(normUrl(a.url));
        }
      }
      for (const a of existingLooseApps) seenGhostUrls.add(normUrl(a.url));
      for (const g of mergedGroups) {
        for (const a of g.apps ?? []) seenGhostUrls.add(normUrl(a.url));
      }

      let addedNewItems = false;
      let latestAddedExpiry: string | undefined;

      if (ghostSpace) {
        for (const g of ghostSpace.appGroups) {
          const newApps: AppDef[] = [];
          for (const a of g.apps) {
            if (!isHttpUrl(a.url)) continue;
            const nu = normUrl(a.url);
            if (seenGhostUrls.has(nu)) continue;
            seenGhostUrls.add(nu);
            newApps.push(toAppDef(a, false));
          }
          if (!newApps.length) continue;

          addedNewItems = true;
          const grpExpiry = g.expiresAt || freshExpiry;
          latestAddedExpiry = maxExpiryDate(latestAddedExpiry, grpExpiry);

          const isWhole = Boolean(g.fromWholeProfile);
          const matching = mergedGroups.find(
            (eg) => eg.name === g.name && Boolean(eg.ghosted_whole_profile) === isWhole,
          );
          if (matching) {
            matching.apps = [...matching.apps, ...newApps];
            matching.ghosted_expires_at = maxExpiryDate(matching.ghosted_expires_at, grpExpiry);
          } else {
            mergedGroups.push({
              id: slugId('grp-ghost', g.name, usedIds),
              name: g.name,
              apps: newApps,
              ...(isWhole ? { ghosted_whole_profile: true } : {}),
              ghosted_expires_at: grpExpiry,
            });
          }
        }
      }

      const hasGhostContent = mergedGroups.some((g) => g.apps.length > 0) || existingLooseApps.length > 0;
      if (hasGhostContent) {
        const ghostId = existingGhostSpace ? existingGhostSpace.id : slugId('sp', 'ghosted', usedIds);
        usedIds.add(ghostId.toLowerCase());
        let spaceExpiry: string;
        if (existingGhostSpace && !addedNewItems) {
          spaceExpiry = existingGhostSpace.ghosted_expires_at || freshExpiry;
        } else {
          let maxExp = maxExpiryDate(existingGhostSpace?.ghosted_expires_at, latestAddedExpiry || freshExpiry);
          for (const g of mergedGroups) maxExp = maxExpiryDate(maxExp, g.ghosted_expires_at);
          spaceExpiry = maxExp || freshExpiry;
        }
        nextSpaces.push({
          id: ghostId,
          name: 'Ghosted',
          color: GHOST_SPACE_COLOR,
          ghosted_expires_at: spaceExpiry,
          apps: existingLooseApps,
          app_groups: mergedGroups,
        });
        placeInHoldingRail(ghostId);
      }
    }
  }

  next.spaces = nextSpaces;
  next.rail = nextRail;
  return next;
}

function isSafePlainYamlString(s: string): boolean {
  if (!s.length) return false;
  // Disallow `:`, `#`, `+`, whitespace, quotes, brackets, braces, `~`, etc.
  if (!/^[A-Za-z0-9._/-]+$/.test(s)) return false;
  // Disallow leading/trailing dot (`.inf`, `.nan`, `.5`, `...`) or leading dash (`-1`, `---`).
  if (/^[.-]|\.$/.test(s)) return false;
  // Disallow YAML boolean / null keywords (1.1 & 1.2).
  if (/^(true|false|null|yes|no|on|off|y|n)$/i.test(s)) return false;
  // Disallow integers, floats, scientific notation (`1e5`, `1E-5`), hex (`0x1F`), octal (`0o17`),
  // binary (`0b101`), and underscored numbers while keeping ISO dates (`2027-01-09`) and durations (`2h`).
  if (/^(?:\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d[\d_]*)?|0[xXoObB][0-9a-fA-F_]+)$/.test(s)) return false;
  return true;
}

function yamlScalar(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return '.nan';
    if (!Number.isFinite(v)) return v > 0 ? '.inf' : '-.inf';
    return String(v);
  }
  const s = String(v);
  return isSafePlainYamlString(s) ? s : JSON.stringify(s);
}

function yamlKey(k: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(k) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(k)
    ? k
    : JSON.stringify(k);
}

function toYamlLines(value: unknown, indent = 0): string[] {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (!value.length) return [`${pad}[]`];
    const lines: string[] = [];
    for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined);
        if (!entries.length) {
          lines.push(`${pad}- {}`);
          continue;
        }
        entries.forEach(([k, v], idx) => {
          const prefix = idx === 0 ? `${pad}- ` : `${pad}  `;
          const key = yamlKey(k);
          if (v !== null && typeof v === 'object') {
            if (Array.isArray(v) && v.length === 0) lines.push(`${prefix}${key}: []`);
            else if (!Array.isArray(v) && Object.keys(v).length === 0) lines.push(`${prefix}${key}: {}`);
            else {
              lines.push(`${prefix}${key}:`);
              lines.push(...toYamlLines(v, indent + 4));
            }
          } else {
            lines.push(`${prefix}${key}: ${yamlScalar(v)}`);
          }
        });
      } else if (Array.isArray(item)) {
        lines.push(`${pad}-`);
        lines.push(...toYamlLines(item, indent + 2));
      } else {
        lines.push(`${pad}- ${yamlScalar(item)}`);
      }
    }
    return lines;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (!entries.length) return [`${pad}{}`];
    const lines: string[] = [];
    for (const [k, v] of entries) {
      const key = yamlKey(k);
      if (v !== null && typeof v === 'object') {
        if (Array.isArray(v) && v.length === 0) lines.push(`${pad}${key}: []`);
        else if (!Array.isArray(v) && Object.keys(v).length === 0) lines.push(`${pad}${key}: {}`);
        else {
          lines.push(`${pad}${key}:`);
          lines.push(...toYamlLines(v, indent + 2));
        }
      } else {
        lines.push(`${pad}${key}: ${yamlScalar(v)}`);
      }
    }
    return lines;
  }
  return [`${pad}${yamlScalar(value)}`];
}

export type RebaseSandboxResult = {
  sections: SandboxSection[];
  profiles: HydratedImportProfile[];
  droppedSpaces: string[];
  renamedByDisk: Record<string, string>;
};

// Rebases staged sandbox edits (renames on untouched Spaces, staged Imported apps, and newly
// promoted Spaces) onto a fresh on-disk Config. Follows store.ts's "an edit on disk wins" rule:
// - Spaces renamed on disk take the disk name (even if also renamed in the sandbox).
// - Spaces deleted on disk are removed (never resurrected) and any chips placed into them are unplaced.
// - Staged edits on Spaces untouched on disk (renames, Imported apps) and newly promoted Spaces survive.
export function rebaseSandboxSections(
  prevBase: Config | null,
  nextBase: Config,
  currentSandbox: readonly SandboxSection[],
  currentProfiles: readonly HydratedImportProfile[] = [],
): RebaseSandboxResult {
  const freshSections = configToSandboxSections(nextBase);
  const nextProfiles = structuredClone(currentProfiles) as HydratedImportProfile[];
  const droppedSpaces: string[] = [];
  const renamedByDisk: Record<string, string> = {};

  if (!prevBase) {
    return { sections: freshSections, profiles: nextProfiles, droppedSpaces, renamedByDisk };
  }

  const prevSections = configToSandboxSections(prevBase);
  const prevSpacesById = new Map<string, SandboxSpace>();
  for (const sec of prevSections) {
    for (const sp of sec.spaces) prevSpacesById.set(sp.id, sp);
  }

  const curSpacesById = new Map<string, SandboxSpace>();
  for (const sec of currentSandbox) {
    for (const sp of sec.spaces) curSpacesById.set(sp.id, sp);
  }

  const freshIds = new Set<string>();
  const usedIds = new Set<string>();
  for (const sec of freshSections) {
    for (const sp of sec.spaces) {
      freshIds.add(sp.id);
      usedIds.add(sp.id.toLowerCase());
    }
  }

  // Track spaces deleted on disk so any chips placed into them are returned to incoming.
  const deletedSpaceNames = new Set<string>();
  for (const [id, prevSp] of prevSpacesById) {
    if (prevSp.isGhostedSpace) continue;
    if (!freshIds.has(id)) {
      droppedSpaces.push(id);
      deletedSpaceNames.add(prevSp.name);
      const curSp = curSpacesById.get(id);
      if (curSp && curSp.name !== prevSp.name) deletedSpaceNames.add(curSp.name);
    }
  }

  // Re-apply staged renames (when disk did not rename the same Space) and staged Imported apps.
  for (const sec of freshSections) {
    for (const freshSp of sec.spaces) {
      if (freshSp.isGhostedSpace) continue;
      const prevSp = prevSpacesById.get(freshSp.id);
      const curSp = curSpacesById.get(freshSp.id);
      if (!curSp) continue;

      if (prevSp) {
        const diskRenamed = freshSp.name !== prevSp.name;
        const userRenamed = curSp.name !== prevSp.name;
        if (diskRenamed) {
          renamedByDisk[freshSp.id] = freshSp.name;
          // Update any profile chip badges referencing the old/staged name to the winning disk name.
          for (const p of nextProfiles) {
            for (const a of p.apps) if (a.placedIn === prevSp.name || a.placedIn === curSp.name) a.placedIn = freshSp.name;
            for (const t of p.tabs) if (t.placedIn === prevSp.name || t.placedIn === curSp.name) t.placedIn = freshSp.name;
          }
        } else if (userRenamed) {
          freshSp.name = curSp.name;
        }
      }

      const curImported = curSp.appGroups.find((g) => g.name === IMPORTED_GROUP_NAME && !g.locked);
      const stagedApps = (curImported?.apps ?? []).filter((a) => a.imported);
      if (stagedApps.length) {
        const existingUrls = new Set<string>();
        for (const a of freshSp.existingApps) existingUrls.add(normUrl(a.url));
        for (const g of freshSp.appGroups) for (const a of g.apps) existingUrls.add(normUrl(a.url));
        const toCarry = stagedApps.filter((a) => {
          const nu = normUrl(a.url);
          if (existingUrls.has(nu)) return false;
          existingUrls.add(nu);
          return true;
        });
        if (toCarry.length) {
          let targetGrp = freshSp.appGroups.find((g) => g.name === IMPORTED_GROUP_NAME);
          if (!targetGrp) {
            targetGrp = { id: `grp-imported-${freshSp.id}`, name: IMPORTED_GROUP_NAME, locked: false, apps: [] };
            freshSp.appGroups.push(targetGrp);
          }
          targetGrp.apps.push(...toCarry.map((a) => structuredClone(a)));
        }
      }
    }
  }

  // Re-insert newly promoted Spaces (`isNew: true`) in their matching section and relative position.
  const nonHoldFresh = freshSections.filter((s) => !(s.spaces.length && s.spaces.every((sp) => sp.isGhostedSpace)));
  const fallbackSec = nonHoldFresh[nonHoldFresh.length - 1] ?? freshSections[0];
  for (const curSec of currentSandbox) {
    const nonGhost = curSec.spaces.filter((sp) => !sp.isGhostedSpace);
    for (let idx = 0; idx < nonGhost.length; idx++) {
      const curSp = nonGhost[idx]!;
      if (!curSp.isNew) continue;
      const cloned = structuredClone(curSp);
      if (usedIds.has(cloned.id.toLowerCase())) {
        const oldId = cloned.id;
        cloned.id = slugId('sp', cloned.name, usedIds);
        for (const p of nextProfiles) {
          if (p.promotedToSpaceId === oldId) p.promotedToSpaceId = cloned.id;
        }
      } else {
        usedIds.add(cloned.id.toLowerCase());
      }
      const targetSec =
        (curSec.groupId ? freshSections.find((s) => s.groupId === curSec.groupId) : null) ??
        freshSections.find((s) => !s.groupId && s.section === curSec.section) ??
        fallbackSec;
      if (!targetSec) continue;
      let insertAt = targetSec.spaces.length;
      for (let k = idx + 1; k < nonGhost.length; k++) {
        const anchorIdx = targetSec.spaces.findIndex((sp) => sp.id === nonGhost[k]!.id);
        if (anchorIdx >= 0) {
          insertAt = anchorIdx;
          break;
        }
      }
      targetSec.spaces.splice(insertAt, 0, cloned);
    }
  }

  // Clear `placedIn` on chips that were dropped into a Space that was deleted on disk.
  if (deletedSpaceNames.size) {
    for (const p of nextProfiles) {
      for (const a of p.apps) if (a.placedIn && deletedSpaceNames.has(a.placedIn)) a.placedIn = null;
      for (const t of p.tabs) if (t.placedIn && deletedSpaceNames.has(t.placedIn)) t.placedIn = null;
    }
  }

  return { sections: freshSections, profiles: nextProfiles, droppedSpaces, renamedByDisk };
}

export function renderMergedConfigYaml(config: Config): string {
  const header = '# Bulkhead merged config (existing Spaces & IDs preserved; dropped items grouped in "Imported")\n';
  return `${header}${toYamlLines(config, 0).join('\n')}\n`;
}

export { abbreviation };
