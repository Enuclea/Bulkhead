// Allowed sites: the list a lent page may go to, and the check every way of going there shares.
//
// A list entry is a host name. It covers that host and everything under it, so "microsoft.com"
// and "*.microsoft.com" read the same; nothing else is a pattern. The check is by host only: the
// port, the path and the scheme (among the web's own) don't matter.
//
// The same function answers in all four places a navigation can start (the agent's command, the
// page's own navigation or redirect, a popup, and any other request the page makes), so there is
// one rule and no way round it. Proven in spike S3 (spikes/s3-warp/src/remote.js).
//
// Pure: no Electron, no Node.

const LABEL = '[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?';
const NAME_RE = new RegExp(`^${LABEL}(\\.${LABEL})+$`);
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_RE = /^\[[0-9a-f:.]{2,45}\]$/;

// The longest list a grant may carry. A list this long is a mistake, not a policy.
export const MAX_SITES = 64;

// One entry of a list of sites, as it is kept: a lower-case host, without "*." in front. Null
// when the text isn't a site. A whole address is taken for its host, so a pasted link works.
export function sitePattern(text: string): string | null {
  let t = text.trim().toLowerCase();
  if (!t || t.length > 300) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(t)) {
    try {
      const u = new URL(t);
      if (!WEB.has(u.protocol)) return null;
      t = u.hostname;
    } catch {
      return null;
    }
  } else {
    t = t.replace(/^\*\./, '');
    // A host with a port or a path after it: only the host counts.
    if (!t.startsWith('[')) t = t.replace(/[:/].*$/, '');
    else t = t.replace(/\].*$/, ']');
  }
  t = t.replace(/\.$/, '');
  if (t === 'localhost' || IPV6_RE.test(t)) return t;
  const ip = IPV4_RE.exec(t);
  if (ip) return ip.slice(1).every((n) => Number(n) <= 255) ? t : null;
  // A single label ("com", "internal") would cover a whole top-level domain, or nothing real.
  if (!NAME_RE.test(t) || t.length > 253) return null;
  // And so would a name that is only a country's second level, such as "co.uk".
  return isCountryEnding(t) ? null : t;
}

// A list as typed or as written in the config: entries apart by commas or spaces. Anything that
// isn't a site is left out, and so is a repeat.
export function normalizeSites(input: string | readonly string[]): string[] {
  const parts = typeof input === 'string' ? input.split(/[\s,]+/) : input;
  const out: string[] = [];
  for (const p of parts) {
    const site = typeof p === 'string' ? sitePattern(p) : null;
    if (site && !out.includes(site)) out.push(site);
    if (out.length >= MAX_SITES) break;
  }
  return out;
}

const WEB = new Set(['http:', 'https:', 'ws:', 'wss:']);

function hostAllowed(sites: readonly string[], host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  return sites.some((s) => h === s || (!IPV4_RE.test(s) && !s.startsWith('[') && h.endsWith(`.${s}`)));
}

// Whether a page held to `sites` may load `url`: as its own address, in a frame, or as a request
// it makes. An empty page is always allowed, since every frame and popup starts as one. A blob
// belongs to the site that made it. Everything that isn't the web (file:, data: as an address,
// javascript:, an extension's pages, the browser's own) is refused.
export function siteAllowed(sites: readonly string[], url: string): boolean {
  if (url === 'about:blank' || url === 'about:srcdoc') return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'blob:') {
    // blob:https://host/uuid: the part after "blob:" is the address of the page that made it.
    const inner = url.slice(5);
    return !inner.toLowerCase().startsWith('blob:') && siteAllowed(sites, inner);
  }
  if (!WEB.has(u.protocol)) return false;
  return hostAllowed(sites, u.hostname);
}

// Endings under which each name belongs to someone else. This is a short list of the common ones,
// not the whole public suffix list. Two kinds:
// - a country's second level ("co.uk"): never a site, so it's refused as an entry
// - a hosting name whose customers each get a name under it ("sharepoint.com"): you may list one
//   if you mean it, but it is never suggested
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'ac', 'edu', 'ne', 'or', 'go', 'mil', 'nom', 'sch', 'ltd', 'plc', 'me']);
const SHARED = new Set([
  'sharepoint.com', 'onmicrosoft.com', 'azurewebsites.net', 'azurestaticapps.net', 'cloudapp.net', 'windows.net', 'core.windows.net', 'blob.core.windows.net', 'file.core.windows.net', 'queue.core.windows.net', 'table.core.windows.net',
  'github.io', 'githubusercontent.com', 'cloudfront.net', 'amazonaws.com', 's3.amazonaws.com', 'execute-api.amazonaws.com', 'on.aws', 'herokuapp.com',
  'web.app', 'firebaseapp.com', 'firebaseio.com', 'appspot.com', 'googleapis.com', 'storage.googleapis.com', 'pages.dev', 'workers.dev', 'r2.dev', 'netlify.app', 'vercel.app', 'onrender.com', 'fly.dev', 'glitch.me', 'supabase.co', 'pipedream.net',
  'blogspot.com', 'myshopify.com', 'zendesk.com', 'atlassian.net', 'service-now.com',
  'force.com', 'lightning.force.com', 'salesforce.com', 'my.salesforce.com', 'my.site.com', 'dynamics.com', 'crm.dynamics.com', 'okta.com', 'oktapreview.com', 'auth0.com',
  'freshdesk.com', 'squarespace.com', 'wixsite.com', 'duckdns.org', 'ngrok.io', 'ngrok.app', 'trycloudflare.com', 'ts.net',
]);

function isCountryEnding(host: string): boolean {
  const labels = host.split('.');
  return labels.length === 2 && labels[1]!.length === 2 && SECOND_LEVEL.has(labels[0]!);
}

// The site to suggest for a page: the name its owner registered, so a page's own sub-sites keep
// working (admin.microsoft.com suggests microsoft.com), but never an ending shared by strangers
// (contoso.sharepoint.com suggests itself). Empty for a page that isn't on the web.
export function suggestSites(url: string): string[] {
  let host: string;
  try {
    const u = new URL(url);
    if (!WEB.has(u.protocol)) return [];
    host = u.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return [];
  }
  if (host === 'localhost' || IPV4_RE.test(host) || host.startsWith('[')) return sitePattern(host) ? [host] : [];
  const labels = host.split('.');
  // How many labels of the host are an ending shared by strangers: at least its last one.
  let ending = 1;
  for (let take = 2; take <= labels.length; take++) {
    const tail = labels.slice(-take).join('.');
    if (isCountryEnding(tail) || SHARED.has(tail) || isSharedMultiTenantHost(tail)) ending = take;
  }
  if (labels.length <= ending) return [];
  const site = sitePattern(labels.slice(-(ending + 1)).join('.'));
  return site ? [site] : [];
}

// For a refusal the agent can act on: which host was refused, and what the list is.
export function siteRefusal(sites: readonly string[], url: string): string {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {}
  const what = host || 'that address';
  return `${what} isn't one of the sites this is lent for (${sites.join(', ') || 'none'})`;
}

// Whether a page in an agent's hands may go to `url`, or ask something of it. With a list, as
// siteAllowed. Without one (an agent on this Mac, in a space that sets no list) anywhere on the
// web, and still nowhere else: not file:, not an extension's pages, not the browser's own.
export function mayVisit(sites: readonly string[] | null, url: string): boolean {
  if (sites) return siteAllowed(sites, url);
  if (url === 'about:blank' || url === 'about:srcdoc') return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'blob:') {
    const inner = url.slice(5);
    return !inner.toLowerCase().startsWith('blob:') && mayVisit(null, inner);
  }
  return WEB.has(u.protocol);
}

// Why an agent may not send a page to `url` by command, or null when it may. An agent's own
// navigation is narrower than a page's: http, https or an empty page, and then the list.
export function navigationRefusal(sites: readonly string[] | null, url: unknown): string | null {
  if (typeof url !== 'string' || !url) return 'an address is needed';
  if (url !== 'about:blank') {
    let protocol = '';
    try {
      protocol = new URL(url).protocol;
    } catch {
      return "that isn't an address";
    }
    if (protocol !== 'http:' && protocol !== 'https:') return `agents can only open http and https addresses, not ${protocol}`;
  }
  if (sites && !siteAllowed(sites, url)) return siteRefusal(sites, url);
  return null;
}

// The exact host a blocked request was aimed at (never path, query, fragment, port, or
// credentials, and NEVER widened to a parent domain so a multi-tenant subdomain such as
// attacker.s3.amazonaws.com or x.blob.core.windows.net can never open sibling tenants).
// Returns null for non-web addresses.
export function blockedSiteOf(url: string): { site: string; host: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol === 'blob:') {
    const inner = url.slice(5);
    return inner.toLowerCase().startsWith('blob:') ? null : blockedSiteOf(inner);
  }
  if (!WEB.has(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  const exact = sitePattern(host);
  return exact ? { site: exact, host: exact } : null;
}

const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.home', '.localdomain', '.corp', '.intranet', '.ts.net'];
const REBIND_DOMAINS = ['nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me', 'vcap.me'];
const SHARED_MULTI_TENANT = new Set([
  ...SHARED,
  's3.amazonaws.com',
  's3-accelerate.amazonaws.com',
  'execute-api.amazonaws.com',
  'storage.googleapis.com',
  'googleapis.com',
  'core.windows.net',
  'blob.core.windows.net',
  'on.aws',
  'supabase.co',
  'firebaseio.com',
  'r2.dev',
  'onrender.com',
  'fly.dev',
  'glitch.me',
  'pipedream.net',
]);
const REGIONAL_SHARED_RE = /^(?:s3|s3-website|execute-api|lambda-url)[.-][a-z0-9-]+.(?:amazonaws.com|on.aws)$/;

// Whether a host is a bare multi-tenant shared host (e.g. path-style s3.amazonaws.com,
// storage.googleapis.com, core.windows.net, amazonaws.com) where allowing it would open every
// tenant under it. Specific tenant subdomains (e.g. my-bucket.s3.amazonaws.com) return false.
export function isSharedMultiTenantHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  return SHARED_MULTI_TENANT.has(h) || REGIONAL_SHARED_RE.test(h);
}

function isPrivateIPv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // link-local & cloud IMDS (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function parseIPv6Groups(raw: string): number[] | null {
  const s = raw.toLowerCase();
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const m = IPV4_RE.exec(tok);
        if (!m) return null;
        const octets = m.slice(1).map(Number);
        if (octets.some((n) => n > 255)) return null;
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

// Whether a host points at this machine, the local network, link-local / cloud metadata, or
// private RFC1918/ULA/CGNAT space. Such hosts are never offered a one-click Allow unless the
// space's agent.navigation policy explicitly lists them.
export function isLocalOrPrivateHost(host: string): boolean {
  let h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  // Canonicalize numeric / shorthand IPv4 & IPv6 literals (e.g. 2130706433, 0x7f.1, [::ffff:127.0.0.1]).
  try {
    h = new URL(`http://${h}/`).hostname.toLowerCase().replace(/\.$/, '');
  } catch {}
  if (
    h === 'localhost' ||
    LOCAL_SUFFIXES.some((sfx) => h.endsWith(sfx)) ||
    REBIND_DOMAINS.some((dom) => h === dom || h.endsWith(`.${dom}`))
  ) {
    return true;
  }
  const v4 = IPV4_RE.exec(h);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.some((n) => n > 255)) return true;
    return isPrivateIPv4(nums[0]!, nums[1]!);
  }
  if (h.startsWith('[') && h.endsWith(']')) {
    const g = parseIPv6Groups(h.slice(1, -1));
    if (!g) return true;
    const allZero = g.every((n) => n === 0);
    const loopback = g.slice(0, 7).every((n) => n === 0) && g[7] === 1;
    if (allZero || loopback) return true;
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true; // link-local / site-local
    if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
    // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), and NAT64 well-known (64:ff9b::/96)
    const v4Mapped = g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff;
    const v4Compat = g.slice(0, 6).every((n) => n === 0);
    const nat64 = g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0);
    if (v4Mapped || v4Compat || nat64) return isPrivateIPv4(g[6]! >> 8, g[6]! & 0xff);
  }
  return false;
}
