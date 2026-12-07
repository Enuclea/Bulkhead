// What a Chromium browser tells a site about itself in request headers ("client hints"): which
// browser and version, on what platform.
//
// Chromium sends three of them (Sec-CH-UA, -Mobile, -Platform) with every request to a secure
// site, and the detailed ones (full version, architecture, platform version...) to a site that
// asked for them with an Accept-CH response header. Electron leaves this half-done: a page load
// carries none of them, a script's request carries only the three, and what a site asks for is
// never remembered. A site then sees a browser whose user agent says Chrome but which doesn't
// answer the way Chrome does. (Google's sign-in page asks for nine of the detailed ones. This is
// not what makes it refuse a sign-in as "may not be secure", or not all of it: it refused one
// account before this was added and still did after. docs/roadmap.md has the rest.)
//
// This fills the gap with the same values Chromium already gives a page's own script through
// navigator.userAgentData, so the headers and the script agree. Bulkhead reports itself as what it
// is, a Chromium of this version: nothing here claims to be Google Chrome.
//
// Pure: no Electron, no Node, no DOM. The engine adapter does the wiring.

export type Brand = { brand: string; version: string };

export type BrowserFacts = {
  // Chromium's full version, e.g. "156.0.8078.109".
  chromium: string;
  platform: 'macOS' | 'Windows' | 'Linux';
  // The operating system's version, e.g. "27.2.1".
  platformVersion: string;
  arch: 'arm' | 'x86';
  bitness: '64' | '32';
};

// Sent with every request to a secure site.
export const BASIC = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'] as const;

// Sent only to a site that asked. Listed in the order Chrome puts them on a page load.
const ON_A_PAGE_LOAD = [
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-full-version',
  'sec-ch-ua-arch',
  'sec-ch-ua-platform',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-model',
  'sec-ch-ua-bitness',
  'sec-ch-ua-wow64',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-form-factors',
] as const;

// The order Chrome puts them on a script's request, where the user agent sits among them.
const ON_A_SCRIPT_REQUEST = [
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-platform',
  'sec-ch-ua',
  'sec-ch-ua-bitness',
  'sec-ch-ua-model',
  'sec-ch-ua-mobile',
  'sec-ch-ua-form-factors',
  'sec-ch-ua-wow64',
  'sec-ch-ua-arch',
  'sec-ch-ua-full-version',
  'user-agent',
  'sec-ch-ua-platform-version',
] as const;

export type Hint = (typeof ON_A_PAGE_LOAD)[number];

const BASIC_SET = new Set<string>(BASIC);
const KNOWN = new Set<string>(ON_A_PAGE_LOAD);

/* ---------- the values ---------- */

// Chromium adds a made-up brand to the list so sites don't come to depend on its exact contents.
// Which one, and where, is fixed by the major version (user_agent_utils.cc, GenerateBrandVersionList
// for a build without a product brand of its own). Checked against what Chromium 156 reports.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];

export function brands(chromium: string, full = false): Brand[] {
  const major = Math.max(0, parseInt(chromium, 10) || 0);
  const made = GREASE_VERSIONS[major % GREASE_VERSIONS.length]!;
  const grease: Brand = {
    brand: `Not${GREASE_CHARS[major % GREASE_CHARS.length]}A${GREASE_CHARS[(major + 1) % GREASE_CHARS.length]}Brand`,
    version: full ? `${made}.0.0.0` : made,
  };
  const real: Brand = { brand: 'Chromium', version: full ? chromium : String(major) };
  return major % 2 === 0 ? [grease, real] : [real, grease];
}

const quoted = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const brandList = (list: Brand[]): string => list.map((b) => `${quoted(b.brand)};v=${quoted(b.version)}`).join(', ');

// Chromium always gives the platform version three parts.
function threeParts(version: string): string {
  const parts = version.split('.').filter((p) => /^\d+$/.test(p));
  while (parts.length < 3) parts.push('0');
  return parts.slice(0, 3).join('.');
}

export function hintValues(facts: BrowserFacts): Record<Hint, string> {
  return {
    'sec-ch-ua': brandList(brands(facts.chromium)),
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-full-version': quoted(facts.chromium),
    'sec-ch-ua-arch': quoted(facts.arch),
    'sec-ch-ua-platform': quoted(facts.platform),
    'sec-ch-ua-platform-version': quoted(threeParts(facts.platformVersion)),
    'sec-ch-ua-model': '""',
    'sec-ch-ua-bitness': quoted(facts.bitness),
    'sec-ch-ua-wow64': '?0',
    'sec-ch-ua-full-version-list': brandList(brands(facts.chromium, true)),
    'sec-ch-ua-form-factors': '"Desktop"',
  };
}

/* ---------- what a site asked for ---------- */

// Hints go only to a secure site: https, or a page on this machine.
export function takesHints(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') return true;
    if (u.protocol !== 'http:') return false;
    const host = u.hostname;
    return host === 'localhost' || host.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(host) || host === '[::1]';
  } catch {
    return false;
  }
}

// The detailed hints an Accept-CH header asks for, as lower-case header names. The basic three
// are sent regardless, and anything this doesn't know how to answer is left out.
export function parseAcceptCh(value: string): Hint[] {
  const asked = new Set<string>();
  for (const part of value.split(',')) {
    const name = part.trim().toLowerCase();
    if (KNOWN.has(name) && !BASIC_SET.has(name)) asked.add(name);
  }
  return ON_A_PAGE_LOAD.filter((h) => asked.has(h));
}

// Which other sites a page lets its hints go to: the ch-ua-* entries of its Permissions-Policy
// header. '*' is every site; otherwise the origins it names. The page's own site needs no entry.
export type Delegation = Map<Hint, '*' | string[]>;

export function parseDelegation(value: string): Delegation {
  const out: Delegation = new Map();
  // Entries are separated by commas that aren't inside a (list) or a "string".
  const entries: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '(') depth += 1;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      entries.push(value.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(value.slice(start));
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq < 0) continue;
    const feature = entry.slice(0, eq).trim().toLowerCase();
    const hint = `sec-${feature}`;
    if (!feature.startsWith('ch-ua') || !KNOWN.has(hint)) continue;
    // Anything after a ';' is a parameter of the entry, not part of its list.
    let list = entry.slice(eq + 1).trim();
    if (list.startsWith('(')) list = list.slice(1, list.lastIndexOf(')') < 0 ? undefined : list.lastIndexOf(')'));
    else list = list.split(';')[0]!.trim();
    const origins: string[] = [];
    let all = false;
    for (const m of list.matchAll(/"((?:[^"\\]|\\.)*)"|([^\s"]+)/g)) {
      if (m[2] === '*') all = true;
      else if (m[1] !== undefined) {
        try {
          origins.push(new URL(m[1]).origin);
        } catch {}
      }
    }
    out.set(hint as Hint, all ? '*' : origins);
  }
  return out;
}

type Site = { asked: Hint[]; delegation: Delegation };

// What each site has asked for, in one space. Chromium keeps this with a profile's site data;
// here it lasts until the app quits, and a space never sees what a site asked of another space.
export class HintMemory {
  private readonly sites = new Map<string, Site>();
  private readonly limit: number;

  constructor(limit = 500) {
    this.limit = limit;
  }

  get size(): number {
    return this.sites.size;
  }

  // From the response to a page load. No Accept-CH header leaves what the site asked before; an
  // empty one withdraws it. The Permissions-Policy is the page's own, so it always replaces.
  learn(origin: string, acceptCh: string | null, permissionsPolicy: string | null): void {
    if (!origin || origin === 'null') return;
    const before = this.sites.get(origin);
    const asked = acceptCh === null ? (before?.asked ?? []) : parseAcceptCh(acceptCh);
    this.sites.delete(origin);
    if (!asked.length) return;
    this.sites.set(origin, { asked, delegation: permissionsPolicy ? parseDelegation(permissionsPolicy) : new Map() });
    // Oldest out first. A site that is still being used is re-added on its next page load.
    while (this.sites.size > this.limit) this.sites.delete(this.sites.keys().next().value!);
  }

  // The detailed hints a request to `origin` carries. `page` is the origin of the page the
  // request belongs to: the same as `origin` for a page load, the top page's for anything inside it.
  detailed(origin: string, page: string | null): Hint[] {
    if (!page) return [];
    const site = this.sites.get(page);
    if (!site) return [];
    if (origin === page) return site.asked;
    return site.asked.filter((h) => {
      const to = site.delegation.get(h);
      return to === '*' || (Array.isArray(to) && to.includes(origin));
    });
  }
}

/* ---------- the headers of one request ---------- */

// The request's headers with the hints it should carry, or null to leave it as it is.
//
// A page load gets the basic three (Electron sends none) and whatever detailed ones the site
// asked for, placed where Chrome puts them. Any other request is touched only if Chromium already
// put the basic ones on it, which is how it says hints belong on this kind of request at all, and
// only to add detailed ones.
export function withHints(headers: Record<string, string>, pageLoad: boolean, detailed: readonly Hint[], values: Record<Hint, string>): Record<string, string> | null {
  const names = Object.keys(headers);
  const lower = names.map((n) => n.toLowerCase());
  const has = (name: string): boolean => lower.includes(name);
  if (pageLoad) {
    const wanted = new Set<string>([...BASIC, ...detailed]);
    const block = ON_A_PAGE_LOAD.filter((h) => wanted.has(h));
    if (block.every((h) => has(h))) return null;
    const out: Record<string, string> = {};
    let at = lower.indexOf('upgrade-insecure-requests');
    if (at < 0) at = lower.indexOf('user-agent');
    if (at < 0) at = 0;
    let placed = false;
    const place = (): void => {
      for (const h of block) out[h] = values[h];
      placed = true;
    };
    names.forEach((name, i) => {
      if (i === at) place();
      if (!wanted.has(lower[i]!)) out[name] = headers[name]!;
    });
    if (!placed) place();
    return out;
  }
  if (!detailed.length || !has('sec-ch-ua')) return null;
  const wanted = new Set<string>([...BASIC, ...detailed]);
  if ([...wanted].every((h) => has(h))) return null;
  const moved = new Set<string>([...wanted, 'user-agent']);
  const uaName = names[lower.indexOf('user-agent')];
  const out: Record<string, string> = {};
  let placed = false;
  names.forEach((name, i) => {
    if (!moved.has(lower[i]!)) {
      out[name] = headers[name]!;
      return;
    }
    if (placed) return;
    placed = true;
    for (const h of ON_A_SCRIPT_REQUEST) {
      if (h === 'user-agent') {
        if (uaName !== undefined) out[uaName] = headers[uaName]!;
      } else if (wanted.has(h)) out[h] = values[h];
    }
  });
  return out;
}
