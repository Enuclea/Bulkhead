import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExtensionStore, type ExtensionRecord } from '../../src/engine-electron/extensions/store.ts';
import { hashUnpackedDir, idFromPublicKey } from '../../src/engine-electron/extensions/crx.ts';

// An unpacked extension that will load under `id`, as a downloaded Web Store one does.
function unpacked(root: string, version: string): { id: string; dir: string; integrity: string } {
  const der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
  const id = idFromPublicKey(der);
  const dir = path.join(root, id, version);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'X', version, key: der.toString('base64') }));
  return { id, dir, integrity: hashUnpackedDir(dir)! };
}

function store(root: string, records: Record<string, ExtensionRecord>) {
  let fetched = 0;
  const s = new ExtensionStore({
    dir: root,
    records: () => records,
    saved: () => {},
    fetch: async () => {
      fetched += 1;
      throw new Error('offline');
    },
    chromeVersion: '156.0.0.0',
    log: () => {},
  });
  return { s, fetched: () => fetched };
}

test('a downloaded extension already on disk is used as it is, without the network', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-ext-test-'));
  const { id, dir, integrity } = unpacked(root, '1.2.3');
  const { s, fetched } = store(root, { [id]: { version: '1.2.3', dir, fetchedAt: Date.now(), integrity } });
  assert.equal(await s.resolve({ id: 'e', name: 'X', mode: 'carry_along', store_id: id }), dir);
  assert.equal(fetched(), 0);
  assert.ok(fs.existsSync(path.join(dir, 'manifest.json')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('tidying old versions never removes the copy in use, however its path is written', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-ext-test-'));
  const { id, dir, integrity } = unpacked(root, '2.0.0');
  const old = path.join(root, id, '1.0.0');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'manifest.json'), '{}');
  // The same folder, written with a doubled slash and a "." in it, as a script might hand it over.
  const odd = `${root}//${id}/./2.0.0`;
  const { s } = store(root, { [id]: { version: '2.0.0', dir: odd, fetchedAt: Date.now(), integrity } });
  assert.equal(await s.resolve({ id: 'e', name: 'X', mode: 'carry_along', store_id: id }), odd);
  assert.ok(fs.existsSync(path.join(dir, 'manifest.json')), 'the copy in use is still there');
  assert.equal(fs.existsSync(old), false, 'the old version is gone');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a copy kept somewhere else is used and nothing around it is touched', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-ext-test-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-ext-else-'));
  const { id, dir, integrity } = unpacked(elsewhere, '3.0.0');
  const neighbour = path.join(elsewhere, id, 'keep-me');
  fs.mkdirSync(neighbour);
  fs.mkdirSync(path.join(root, id), { recursive: true });
  const { s } = store(root, { [id]: { version: '3.0.0', dir, fetchedAt: Date.now(), integrity } });
  assert.equal(await s.resolve({ id: 'e', name: 'X', mode: 'carry_along', store_id: id }), dir);
  assert.ok(fs.existsSync(neighbour));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(elsewhere, { recursive: true, force: true });
});

test('an unpacked folder named in the config is loaded from where it is; a missing one is an error', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-ext-test-'));
  const { dir } = unpacked(root, '1.0.0');
  const { s } = store(root, {});
  assert.equal(await s.resolve({ id: 'a', name: 'Local', mode: 'carry_along', path: dir }), dir);
  await assert.rejects(s.resolve({ id: 'b', name: 'Gone', mode: 'carry_along', path: path.join(root, 'nope') }), /no extension at/);
  assert.equal(await s.resolve({ id: 'c', name: 'No source', mode: 'carry_along' }), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test("H2: a tampered cached extension fails integrity verification and refuses to load from disk", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bulkhead-ext-tamper-"));
  try {
    const { id, dir, integrity } = unpacked(root, "1.0.0");
    fs.writeFileSync(path.join(dir, "injected.js"), "evil();");
    const { s, fetched } = store(root, { [id]: { version: "1.0.0", dir, fetchedAt: Date.now(), integrity } });
    await assert.rejects(s.resolve({ id: "e", name: "X", mode: "carry_along", store_id: id }), /offline/);
    assert.equal(fetched(), 1, "tampered disk copy must trigger verified re-download");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
