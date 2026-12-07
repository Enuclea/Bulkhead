// The pairing code: what you paste on an agent's machine, once, to pair it (decisions D7 and D8).
//
// It is "bhk1_" followed by base64url JSON with four fields:
//   h  Bulkhead's address        p  its port
//   c  a one-time secret         f  the SHA-256 fingerprint of Bulkhead's TLS certificate
// The code names no agent: which agent it pairs is Bulkhead's to remember, never the code's or
// the helper's to say. Format from spike S3 (spikes/s3-warp/src/remote.js).
//
// Pure: no Electron, no Node. Both ends use it: Bulkhead to make a code, the helper to read one.

export const PAIRING_PREFIX = 'bhk1_';
// 144 random bits as base64url.
export const SECRET_CHARS = 24;
// A SHA-256 as base64url, without padding.
export const FINGERPRINT_CHARS = 43;
// A code works once, and not at all after this long unused.
export const PAIRING_TTL_MS = 90_000;

export type PairingCode = { host: string; port: number; secret: string; fingerprint: string };

const B64URL = /^[A-Za-z0-9_-]+$/;
// A host name, an IPv4 address, or an IPv6 address (as it is written in a certificate or dialled:
// no brackets).
const HOST = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|[0-9A-Fa-f:.]{2,45})$/;

const NOT_A_CODE = "that isn't a Bulkhead pairing code";

function valid(c: PairingCode): boolean {
  return (
    typeof c.host === 'string' &&
    HOST.test(c.host) &&
    Number.isInteger(c.port) &&
    c.port >= 1 &&
    c.port <= 65535 &&
    typeof c.secret === 'string' &&
    c.secret.length === SECRET_CHARS &&
    B64URL.test(c.secret) &&
    typeof c.fingerprint === 'string' &&
    c.fingerprint.length === FINGERPRINT_CHARS &&
    B64URL.test(c.fingerprint)
  );
}

const toB64Url = (text: string): string => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64Url = (text: string): string => atob(text.replace(/-/g, '+').replace(/_/g, '/'));

export function encodePairingCode(code: PairingCode): string {
  if (!valid(code)) throw new Error("a pairing code can't be made from that");
  return PAIRING_PREFIX + toB64Url(JSON.stringify({ h: code.host, p: code.port, c: code.secret, f: code.fingerprint }));
}

// Reads a pasted code. Throws, with words for the person who pasted it, when it isn't one.
export function decodePairingCode(text: string): PairingCode {
  const t = typeof text === 'string' ? text.trim() : '';
  if (!t.startsWith(PAIRING_PREFIX) || t.length > 1024 || !B64URL.test(t.slice(PAIRING_PREFIX.length))) throw new Error(NOT_A_CODE);
  let raw: unknown;
  try {
    raw = JSON.parse(fromB64Url(t.slice(PAIRING_PREFIX.length)));
  } catch {
    throw new Error(NOT_A_CODE);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(NOT_A_CODE);
  const r = raw as Record<string, unknown>;
  const code = { host: r.h, port: r.p, secret: r.c, fingerprint: r.f } as PairingCode;
  if (!valid(code)) throw new Error(NOT_A_CODE);
  return code;
}
