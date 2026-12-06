// A certificate the Mac doesn't trust: what is wrong with it in plain words, and whether it may
// be set aside for one server.
//
// A site proves who it is with a certificate. Chromium refuses one it can't check, and so does
// Bulkhead. But most firewalls, routers and management cards make their own certificate, which no
// Mac can check, and the person who looks after them still has to reach them. So a refusal of
// that kind can be set aside, deliberately: for one server, for the one certificate it showed,
// in one space. If the server ever shows a different certificate the refusal is back.
//
// Pure: no Electron, no Node, no DOM.

export type CertificateFacts = {
  // Chromium's name for what is wrong, with or without its "net::" in front.
  error: string;
  // The names on the certificate: who it was issued to, and by whom.
  subject: string;
  issuer: string;
  // Seconds since 1970.
  validFrom: number;
  validTo: number;
};

// What a device's own certificate gets wrong. Nothing else may be set aside: not one its issuer
// withdrew, and not one Chromium has a rule of its own against.
const MAY_SET_ASIDE: readonly string[] = ['ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_DATE_INVALID', 'ERR_CERT_COMMON_NAME_INVALID', 'ERR_CERT_WEAK_SIGNATURE_ALGORITHM', 'ERR_CERT_WEAK_KEY', 'ERR_CERT_VALIDITY_TOO_LONG'];

export const errorName = (error: string): string => {
  const bare = error.replace(/^net::/, '');
  return bare.startsWith('CERT_') ? `ERR_${bare}` : bare;
};

export function maySetAside(error: string): boolean {
  return MAY_SET_ASIDE.includes(errorName(error));
}

const day = (seconds: number): string => (Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString().slice(0, 10) : 'an unknown date');

// What is wrong, to finish the sentence "Its certificate …". `now` is in milliseconds.
export function whatIsWrong(facts: CertificateFacts, now: number): string {
  switch (errorName(facts.error)) {
    case 'ERR_CERT_AUTHORITY_INVALID':
      if (facts.subject && facts.subject === facts.issuer) return "was made by the server itself, not issued by anyone this Mac trusts";
      return `was issued by ${facts.issuer || 'someone'} this Mac doesn't trust`;
    case 'ERR_CERT_DATE_INVALID':
      if (facts.validTo * 1000 < now) return `expired on ${day(facts.validTo)}`;
      if (facts.validFrom * 1000 > now) return `isn't valid until ${day(facts.validFrom)}`;
      return "isn't valid today";
    case 'ERR_CERT_COMMON_NAME_INVALID':
      return `was issued for ${facts.subject || 'another name'}, not for this address`;
    case 'ERR_CERT_WEAK_SIGNATURE_ALGORITHM':
    case 'ERR_CERT_WEAK_KEY':
      return 'uses encryption too weak to rely on';
    case 'ERR_CERT_VALIDITY_TOO_LONG':
      return 'is valid for longer than a certificate may be';
    case 'ERR_CERT_REVOKED':
      return 'was withdrawn by whoever issued it';
    default:
      return `has a problem (${errorName(facts.error)})`;
  }
}

export const certificateDay = day;

// The server a secure address is on, as the connection knows it: "fw.example", or
// "fw.example:8443" on a port of its own. Null for anything that isn't https.
export function serverOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.host ? u.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

// Like serverOf, but also covers secure WebSocket (wss://) connections so Space-pinned local
// device certificates (e.g. UniFi OS on 192.168.1.1) work for same-server wss:// handshakes
// while cross-site wss:// requests remain blocked by request guarding.
export function secureServerOf(url: string): string | null {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'wss:') && u.host ? u.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

// A fingerprint as people compare them: pairs of hex digits. Chromium gives "sha256/" and base64.
export function hexFingerprint(fingerprint: string): string {
  const m = /^sha256\/([A-Za-z0-9+/]+=*)$/.exec(fingerprint);
  if (!m) return fingerprint;
  try {
    const bytes = atob(m[1]!);
    return [...bytes].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()).join(':');
  } catch {
    return fingerprint;
  }
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p.startsWith("0")) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true;                          // 10.0.0.0/8 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true;            // 192.168.0.0/16 (RFC 1918)
  if (a === 127) return true;                         // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true;            // 169.254.0.0/16 (link-local)
  if (a === 100 && b >= 64 && b <= 127) return true;  // 100.64.0.0/10 (CGNAT / overlay)
  return false;
}

function parseIpv6(raw: string): number[] | null {
  const s = raw.toLowerCase();
  if (!s || s.includes("%")) return null;
  const doubleCount = s.split("::").length - 1;
  if (doubleCount > 1) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  if (doubleCount === 1) {
    const [leftStr, rightStr] = s.split("::");
    const left = parseSide(leftStr!);
    const right = parseSide(rightStr!);
    if (!left || !right || left.length + right.length >= 8) return null;
    return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  }
  const full = parseSide(s);
  return full && full.length === 8 ? full : null;
}

function isPrivateIpv6(groups: readonly number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  // ::1 loopback
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true;
  // fc00::/7 unique local (ULA)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // ::ffff:a.b.c.d IPv4-mapped
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  // 64:ff9b::a.b.c.d (RFC 6052 well-known NAT64) and 64:ff9b:1::a.b.c.d (RFC 8215 local NAT64)
  if (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0 || g2 === 1) && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  return false;
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Strict TOFU certificate pinning scope: ONLY private IP-literal addresses (RFC 1918, loopback,
// link-local, CGNAT, ULA, IPv6 link-local/loopback, plus private IPv4-mapped/NAT64), single-label
// device names (e.g. localhost, router), *.local, and *.home.arpa. Never public domains or DNS
// rebinding helpers (nip.io, sslip.io, ts.net, .corp, .lan, .internal, 198.18/15, etc.).
export function isPrivateCertHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!clean) return false;
  if (clean.startsWith("[") && clean.endsWith("]")) {
    const groups = parseIpv6(clean.slice(1, -1));
    return groups !== null && isPrivateIpv6(groups);
  }
  if (clean.includes(":")) {
    const groups = parseIpv6(clean);
    return groups !== null && isPrivateIpv6(groups);
  }
  const v4 = parseIpv4(clean);
  if (v4) return isPrivateIpv4(v4);
  if (!clean.includes(".")) return LABEL_RE.test(clean);
  const labels = clean.split(".");
  if (labels.some((l) => !LABEL_RE.test(l))) return false;
  if (labels.length >= 2 && labels[labels.length - 1] === "local") return true;
  if (labels.length >= 3 && labels[labels.length - 2] === "home" && labels[labels.length - 1] === "arpa") return true;
  return false;
}

// Normalizes URL first via URL parser (handles integer/hex/octal IPv4 and IPv6 canonicalization).
export function mayPinCertificateUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "wss:") return false;
    return isPrivateCertHost(u.hostname);
  } catch {
    return false;
  }
}

export function isPrivateCertServer(server: string): boolean {
  if (!server || /[\s/@?#]/.test(server)) return false;
  return mayPinCertificateUrl(`https://${server}/`);
}
