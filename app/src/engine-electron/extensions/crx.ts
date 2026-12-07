// Chrome Web Store CRX3 handling: download, cryptographically verify RSA/ECDSA proofs (including
// Chromium's pinned Web Store publisher key), unpack via /usr/bin/unzip, inject the verified
// developer public key into manifest.json, and hash the unpacked directory for tamper detection.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// Chromium components/crx_file/crx_verifier.cc kSignatureContext ("CRX3 SignedData\0").
const CRX3_SIGNED_DATA_PREFIX = Buffer.from("CRX3 SignedData\0", "latin1");

// Chromium components/crx_file/crx_verifier.cc kPublisherKeyHash (Chrome Web Store publisher SPKI SHA-256).
export const CHROME_WEB_STORE_PUBLISHER_KEY_HASH =
  "61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf";

/** Chromium extension ID: first 16 bytes of SHA-256 over the key, hex digits mapped 0-f -> a-p. */
export function idFromBytes(bytes16: Uint8Array): string {
  return [...Buffer.from(bytes16).subarray(0, 16).toString("hex")]
    .map((c) => String.fromCharCode(97 + parseInt(c, 16)))
    .join("");
}

export function idFromPublicKey(der: Uint8Array): string {
  return idFromBytes(crypto.createHash("sha256").update(der).digest());
}

export function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0;
  let mul = 1;
  for (;;) {
    if (pos >= buf.length) throw new Error("Truncated varint in CRX header");
    const b = buf[pos++]!;
    result += (b & 0x7f) * mul;
    if (!(b & 0x80)) return [result, pos];
    mul *= 128;
    if (mul > 2 ** 49) throw new Error("Varint too long in CRX header");
  }
}

type ProtoField = { field: number; bytes?: Buffer; value?: number };

function* protoFields(buf: Buffer): Generator<ProtoField> {
  let pos = 0;
  while (pos < buf.length) {
    let key: number;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 2) {
      let len: number;
      [len, pos] = readVarint(buf, pos);
      if (pos + len > buf.length) throw new Error("Truncated field in CRX header");
      yield { field, bytes: buf.subarray(pos, pos + len) };
      pos += len;
    } else if (wire === 0) {
      let value: number;
      [value, pos] = readVarint(buf, pos);
      yield { field, value };
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wire} in CRX header`);
    }
  }
}

export type ParseCrx3Options = {
  // Expected SHA-256 hex of the publisher SPKI DER key (defaults to Chrome Web Store publisher key).
  // Pass null only in unit tests that supply self-signed developer CRX3 fixtures.
  requiredPublisherKeyHash?: string | null;
};

/**
 * Parse and cryptographically verify a CRX3 file.
 * Verifies every sha256_with_rsa (field 2) and sha256_with_ecdsa (field 3) AsymmetricKeyProof
 * over CRX3 SignedData\0 || uint32LE(signed_header_data.length) || signed_header_data || zip,
 * confirms a verified proof matches crx_id, and requires a verified publisher key proof.
 */
export function parseCrx3(
  buf: Buffer,
  options: ParseCrx3Options = {},
): { crxId: string; publicKey: Buffer; zip: Buffer; verifiedKeyHashes: string[] } {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "Cr24") throw new Error("Not a CRX file");
  const version = buf.readUInt32LE(4);
  if (version !== 3) throw new Error(`Unsupported CRX version ${version}`);
  const headerSize = buf.readUInt32LE(8);
  if (12 + headerSize > buf.length) throw new Error("Truncated CRX header");
  const header = buf.subarray(12, 12 + headerSize);
  const zip = buf.subarray(12 + headerSize);
  if (zip.length < 4 || zip.readUInt32LE(0) !== 0x04034b50) throw new Error("CRX payload is not a ZIP archive");

  type Proof = { kind: "rsa" | "ecdsa"; publicKey: Buffer; signature: Buffer };
  const proofs: Proof[] = [];
  let signedHeaderData: Buffer | null = null;
  let crxIdBytes: Buffer | null = null;

  for (const f of protoFields(header)) {
    if ((f.field === 2 || f.field === 3) && f.bytes) {
      let pk: Buffer | null = null;
      let sig: Buffer | null = null;
      for (const p of protoFields(f.bytes)) {
        if (p.field === 1 && p.bytes) pk = Buffer.from(p.bytes);
        else if (p.field === 2 && p.bytes) sig = Buffer.from(p.bytes);
      }
      if (!pk || !sig) throw new Error("Incomplete CRX3 proof (missing public_key or signature)");
      proofs.push({ kind: f.field === 2 ? "rsa" : "ecdsa", publicKey: pk, signature: sig });
    } else if (f.field === 10000 && f.bytes) {
      signedHeaderData = Buffer.from(f.bytes);
      for (const s of protoFields(f.bytes)) if (s.field === 1 && s.bytes) crxIdBytes = Buffer.from(s.bytes);
    }
  }
  if (!signedHeaderData || !crxIdBytes) throw new Error("CRX header has no signed_header_data / crx_id");
  if (proofs.length === 0) throw new Error("CRX3 file carries no cryptographic proofs");

  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  const signedPayload = Buffer.concat([CRX3_SIGNED_DATA_PREFIX, lenBuf, signedHeaderData, zip]);

  const verifiedKeys: Buffer[] = [];
  const verifiedKeyHashes: string[] = [];
  for (const proof of proofs) {
    let ok = false;
    try {
      const keyObj = crypto.createPublicKey({ key: proof.publicKey, format: "der", type: "spki" });
      ok = crypto.verify("sha256", signedPayload, keyObj, proof.signature);
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`CRX3 ${proof.kind} signature verification failed`);
    verifiedKeys.push(proof.publicKey);
    verifiedKeyHashes.push(sha256Hex(proof.publicKey));
  }

  const crxId = idFromBytes(crxIdBytes);
  const publicKey = verifiedKeys.find((k) => idFromPublicKey(k) === crxId);
  if (!publicKey) throw new Error("No verified public key in the CRX header matches its crx_id");

  const reqPublisher =
    options.requiredPublisherKeyHash === undefined
      ? CHROME_WEB_STORE_PUBLISHER_KEY_HASH
      : options.requiredPublisherKeyHash;
  if (reqPublisher !== null && !verifiedKeyHashes.includes(reqPublisher.toLowerCase())) {
    throw new Error("CRX3 archive is not signed by the pinned Web Store publisher key");
  }

  return { crxId, publicKey, zip, verifiedKeyHashes };
}

export function readManifest(manifestPath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
}

export function injectKey(manifestPath: string, publicKeyDer: Uint8Array): Record<string, unknown> {
  const manifest = readManifest(manifestPath);
  manifest.key = Buffer.from(publicKeyDer).toString("base64");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return manifest;
}

/** Deterministic SHA-256 hash over every file path and content in an unpacked extension folder. */
export function hashUnpackedDir(dir: string): string | null {
  try {
    const root = fs.realpathSync(dir);
    const files: string[] = [];
    const walk = (cur: string): void => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isSymbolicLink()) throw new Error("Symlink not allowed inside unpacked extension");
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) files.push(path.relative(root, full).split(path.sep).join("/"));
      }
    };
    walk(root);
    files.sort();
    const h = crypto.createHash("sha256");
    for (const rel of files) {
      const content = fs.readFileSync(path.join(root, rel));
      h.update(rel);
      h.update("\0");
      h.update(String(content.length));
      h.update("\0");
      h.update(content);
      h.update("\0");
    }
    return h.digest("hex");
  } catch {
    return null;
  }
}

/** ID an unpacked folder will load under, or null if its manifest has no "key". */
export function idOfUnpacked(dir: string): string | null {
  try {
    const { key } = readManifest(path.join(dir, "manifest.json"));
    return typeof key === "string" && key ? idFromPublicKey(Buffer.from(key, "base64")) : null;
  } catch {
    return null;
  }
}

export function webStoreUrl(id: string, chromeVersion: string): string {
  const x = encodeURIComponent(`id=${id}&uc`);
  return `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${encodeURIComponent(chromeVersion)}&acceptformat=crx2,crx3&x=${x}`;
}

export type FetchLike = (url: string, init?: { redirect?: "follow" }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export async function downloadCrx(id: string, chromeVersion: string, fetchImpl: FetchLike = globalThis.fetch as FetchLike): Promise<Buffer> {
  const res = await fetchImpl(webStoreUrl(id, chromeVersion), { redirect: "follow" });
  if (!res.ok) throw new Error(`Chrome Web Store download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) throw new Error("Chrome Web Store returned an empty file (is the extension ID right?)");
  return buf;
}

/** Unpack a cryptographically verified CRX3 into destDir using /usr/bin/unzip and return its folder hash. */
export async function unpackCrx(
  crxBuf: Buffer,
  destDir: string,
  { expectedId, requiredPublisherKeyHash }: { expectedId?: string; requiredPublisherKeyHash?: string | null } = {},
): Promise<{ id: string; dir: string; version: string; integrity: string }> {
  const { crxId, publicKey, zip } = parseCrx3(crxBuf, { requiredPublisherKeyHash });
  if (expectedId && crxId !== expectedId) throw new Error(`CRX is ${crxId}, expected ${expectedId}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bulkhead-crx-"));
  try {
    const zipPath = path.join(tmp, "ext.zip");
    const out = path.join(tmp, "unpacked");
    fs.writeFileSync(zipPath, zip);
    fs.mkdirSync(out);
    await execFileP("/usr/bin/unzip", ["-q", "-o", zipPath, "-d", out]);
    const manifest = injectKey(path.join(out, "manifest.json"), publicKey);
    const integrity = hashUnpackedDir(out);
    if (!integrity) throw new Error("Unpacked extension failed integrity hashing (unexpected symlink or unreadable file)");
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(out, destDir, { recursive: true });
    return { id: crxId, dir: destDir, version: String(manifest.version ?? ""), integrity };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
