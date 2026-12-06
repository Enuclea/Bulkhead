import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as crx from "../../src/engine-electron/extensions/crx.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bulkhead-crx-test-"));
const varint = (n) => {
  const out = [];
  while (n >= 0x80) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
};
const field = (num, bytes) => Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes]);
const newRsa = () => crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const newEc = () => crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const spki = (pair) => pair.publicKey.export({ type: "spki", format: "der" });

function zipWithManifest(manifest) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, "sw.js"), "// fixture\n");
  const zipPath = path.join(dir, "x.zip");
  execFileSync("/usr/bin/zip", ["-q", "-j", zipPath, path.join(dir, "manifest.json"), path.join(dir, "sw.js")]);
  return fs.readFileSync(zipPath);
}

/** A real cryptographically signed CRX3 archive (store proof + developer proof over CRX3 SignedData). */
function buildCrx(devPair, storePair, zip, { tamperZip = false, badSig = false } = {}) {
  const devDer = spki(devPair);
  const storeDer = spki(storePair);
  const crxIdBytes = crypto.createHash("sha256").update(devDer).digest().subarray(0, 16);
  const signedHeaderData = field(1, crxIdBytes);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  const signedInput = Buffer.concat([Buffer.from("CRX3 SignedData\0", "latin1"), lenBuf, signedHeaderData, zip]);

  const makeProof = (pair) => {
    const der = spki(pair);
    const sig = badSig ? Buffer.from("fake-sig") : crypto.sign("sha256", signedInput, pair.privateKey);
    const tag = pair.publicKey.asymmetricKeyType === "ec" ? 3 : 2;
    return field(tag, Buffer.concat([field(1, der), field(2, sig)]));
  };
  const header = Buffer.concat([makeProof(storePair), makeProof(devPair), field(10000, signedHeaderData)]);
  const pre = Buffer.alloc(12);
  pre.write("Cr24", 0, "latin1");
  pre.writeUInt32LE(3, 4);
  pre.writeUInt32LE(header.length, 8);
  const payload = tamperZip ? Buffer.concat([zip.subarray(0, zip.length - 1), Buffer.from([zip[zip.length - 1] ^ 0xff])]) : zip;
  return Buffer.concat([pre, header, payload]);
}

test("extension IDs are 32 letters a-p derived from the key", () => {
  const id = crx.idFromPublicKey(spki(newRsa()));
  assert.match(id, /^[a-p]{32}$/);
  assert.equal(crx.idFromBytes(Buffer.alloc(16)), "a".repeat(32));
  assert.equal(crx.idFromBytes(Buffer.alloc(16, 0xff)), "p".repeat(32));
});

test("H2: parseCrx3 verifies RSA + ECDSA proofs, picks developer key, pins publisher key, and rejects tampering", () => {
  const dev = newRsa();
  const store = newEc();
  const wrongStore = newEc();
  const zip = zipWithManifest({ manifest_version: 3, name: "x", version: "1.2.3" });
  const storeHash = crx.sha256Hex(spki(store));

  const valid = buildCrx(dev, store, zip);
  const parsed = crx.parseCrx3(valid, { requiredPublisherKeyHash: storeHash });
  assert.equal(parsed.crxId, crx.idFromPublicKey(spki(dev)));
  assert.ok(parsed.publicKey.equals(spki(dev)));
  assert.ok(parsed.zip.equals(zip));

  // Default requires Chromium pinned Web Store publisher key
  assert.throws(() => crx.parseCrx3(valid), /pinned Web Store publisher key/i);
  assert.throws(() => crx.parseCrx3(valid, { requiredPublisherKeyHash: crx.sha256Hex(spki(wrongStore)) }), /pinned Web Store publisher key/i);
  // Fake signature or tampered ZIP must fail cryptographic verification
  assert.throws(() => crx.parseCrx3(buildCrx(dev, store, zip, { badSig: true }), { requiredPublisherKeyHash: storeHash }), /signature verification failed/i);
  assert.throws(() => crx.parseCrx3(buildCrx(dev, store, zip, { tamperZip: true }), { requiredPublisherKeyHash: storeHash }), /signature verification failed/i);
});

test("H2: unpackCrx verifies signature, writes key into manifest.json, and returns folder integrity hash", async () => {
  const dev = newRsa();
  const store = newEc();
  const zip = zipWithManifest({ manifest_version: 3, name: "x", version: "1.2.3" });
  const dest = path.join(tmp(), "ext");
  const r = await crx.unpackCrx(buildCrx(dev, store, zip), dest, {
    expectedId: crx.idFromPublicKey(spki(dev)),
    requiredPublisherKeyHash: crx.sha256Hex(spki(store)),
  });
  assert.equal(r.version, "1.2.3");
  assert.equal(crx.idOfUnpacked(dest), crx.idFromPublicKey(spki(dev)));
  assert.equal(crx.hashUnpackedDir(dest), r.integrity);
  assert.ok(fs.existsSync(path.join(dest, "sw.js")));

  // Modifying a file on disk invalidates the integrity hash
  fs.writeFileSync(path.join(dest, "sw.js"), "// tampered\n");
  assert.notEqual(crx.hashUnpackedDir(dest), r.integrity);
  fs.rmSync(dest, { recursive: true, force: true });
});

test("unpackCrx refuses a CRX for a different extension", async () => {
  const dev = newRsa();
  const store = newEc();
  const zip = zipWithManifest({ manifest_version: 3, name: "x", version: "1" });
  await assert.rejects(
    crx.unpackCrx(buildCrx(dev, store, zip), path.join(tmp(), "e"), {
      expectedId: "a".repeat(32),
      requiredPublisherKeyHash: crx.sha256Hex(spki(store)),
    }),
    /expected/,
  );
});

test("parseCrx3 rejects non-CRX and CRX2 input", () => {
  assert.throws(() => crx.parseCrx3(Buffer.from("PK\u0003\u0004 not a crx")), /Not a CRX/);
  const v2 = Buffer.alloc(16);
  v2.write("Cr24", 0, "latin1");
  v2.writeUInt32LE(2, 4);
  assert.throws(() => crx.parseCrx3(v2), /Unsupported CRX version 2/);
});

test("webStoreUrl asks for a CRX3 for this Chromium version", () => {
  const u = new URL(crx.webStoreUrl("aeblfdkhhhdcdjpifhhbdiojplfjncoa", "140.0.7339.0"));
  assert.equal(u.hostname, "clients2.google.com");
  assert.equal(u.searchParams.get("prodversion"), "140.0.7339.0");
  assert.equal(u.searchParams.get("x"), "id=aeblfdkhhhdcdjpifhhbdiojplfjncoa&uc");
});
