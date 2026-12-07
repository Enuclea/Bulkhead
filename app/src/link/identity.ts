// A TLS identity for remote warp: a P-256 key and a self-signed certificate. Bulkhead has one,
// and each helper on an agent's machine makes its own.
//
// Nobody checks these certificates against an authority. Each side knows the other's by its
// fingerprint (the SHA-256 of the certificate): the helper learns Bulkhead's from the pairing
// code, and Bulkhead records the helper's when the code is redeemed. A certificate proves
// nothing by what it says, only by being the one that was pinned, and the TLS handshake proves
// that whoever presents it holds its key.
//
// Node can't create certificates, so the DER is written out by hand (from spike S3,
// spikes/s3-warp/src/tls-identity.js) rather than taking on a dependency for it.
//
// Both ends use this file. Node only: no Electron.

import { X509Certificate, createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type TlsIdentity = { key: string; cert: string; fingerprint: string };

/* ---------- the little DER there is ---------- */

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  if (n < 0x10000) return Buffer.from([0x82, n >> 8, n & 0xff]);
  throw new Error('too long for a certificate');
}
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...p: Buffer[]): Buffer => tlv(0x30, ...p);
const set = (...p: Buffer[]): Buffer => tlv(0x31, ...p);
const integer = (buf: Buffer): Buffer => tlv(0x02, buf[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
const utf8 = (s: string): Buffer => tlv(0x0c, Buffer.from(s, 'utf8'));
const bitString = (buf: Buffer): Buffer => tlv(0x03, Buffer.from([0]), buf);
const explicit = (n: number, ...p: Buffer[]): Buffer => tlv(0xa0 + n, ...p);
function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number) as [number, number, ...number[]];
  const bytes = [40 * a + b];
  for (let v of rest) {
    const chunk = [v & 0x7f];
    while ((v >>>= 7)) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
function time(d: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, '0');
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  // Dates up to 2049 are written with two digits for the year, later ones with four.
  return y < 2050 ? tlv(0x17, Buffer.from(String(y).slice(2) + rest)) : tlv(0x18, Buffer.from(String(y) + rest));
}

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const DAY = 24 * 60 * 60 * 1000;
// A pinned certificate isn't trusted for its dates. They are set far apart so that a pairing
// doesn't stop working by itself: replacing the certificate means pairing again.
const DAYS = 3650;

const pem = (der: Buffer): string => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;

// The SHA-256 of a certificate, as base64url: the pin.
export function fingerprintOf(cert: Buffer | string): string {
  const der = typeof cert === 'string' ? new X509Certificate(cert).raw : cert;
  return createHash('sha256').update(der).digest('base64url');
}

// Whether two secrets are the same one, compared in constant time whatever their lengths.
export function sameSecret(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

// Whether two pins are the same one.
export const samePin = sameSecret;

export function createIdentity(commonName: string, now: number = Date.now()): TlsIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))), // version 3
    integer(serial),
    ECDSA_SHA256,
    name,
    seq(time(new Date(now - DAY)), time(new Date(now + DAYS * DAY))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const der = seq(tbs, ECDSA_SHA256, bitString(sign('sha256', tbs, privateKey)));
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert: pem(der), fingerprint: fingerprintOf(der) };
}

// Reads a saved identity, or null when the file isn't there or isn't one. The key in it has to
// be the certificate's own.
export function readIdentity(file: string): TlsIdentity | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { key?: unknown; cert?: unknown };
    if (typeof raw.key !== 'string' || typeof raw.cert !== 'string') return null;
    const x509 = new X509Certificate(raw.cert);
    if (!x509.checkPrivateKey(createPrivateKey(raw.key))) return null;
    return { key: raw.key, cert: raw.cert, fingerprint: fingerprintOf(x509.raw) };
  } catch {
    return null;
  }
}

// Writes a file only its owner can read, whole or not at all.
export function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  // The mode given above is cut down by the umask but never widened; this is for a file that
  // was there before with a wider one.
  fs.chmodSync(file, 0o600);
}

// Bulkhead's own identity: read from `file`, or made and saved there the first time.
export function loadOrCreateIdentity(file: string, commonName: string): TlsIdentity {
  const saved = readIdentity(file);
  if (saved) {
    try {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
    } catch {}
    return saved;
  }
  const made = createIdentity(commonName);
  writePrivate(file, JSON.stringify({ key: made.key, cert: made.cert }));
  return made;
}
