import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore } from '../../src/config/store.ts';
import { updateSpace } from '../../src/core/layout.ts';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-config-test-')), 'config', 'bulkhead.config.yaml');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const history = (file: string) => {
  try {
    return fs.readdirSync(path.join(path.dirname(file), 'history')).sort();
  } catch {
    return [];
  }
};

const SAMPLE = `# My layout. Keep this comment.
version: 1
defaults:
  lifecycle: { tabs: aggressive }   # tabs sleep fast
rail:
  - spaces: [a, b]
spaces:
  - { id: a, name: Alpha, color: "#5e8ff0" }
  - { id: b, name: Bravo, color: "#e2a84f" }
`;

test('a missing file is created with the default layout', () => {
  const file = tmp();
  const store = new ConfigStore({ file });
  const r = store.load();
  assert.equal(r.created, true);
  assert.equal(r.problem, null);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^# Bulkhead config/);
  assert.match(text, /store_id: aeblfdkhhhdcdjpifhhbdiojplfjncoa/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // Loading it again reads the same thing back.
  assert.deepEqual(new ConfigStore({ file }).load().config, r.config);
});

test('a save rewrites only what changed, keeps comments elsewhere, and archives the old version', () => {
  const file = tmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SAMPLE);
  const store = new ConfigStore({ file });
  store.load();
  store.update(updateSpace(store.config, 'b', { name: 'Bravo Ltd' }));
  store.flush();
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# My layout\. Keep this comment\./);
  assert.match(text, /# tabs sleep fast/);
  assert.match(text, /Bravo Ltd/);
  assert.equal(history(file).length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), 'history', history(file)[0]!), 'utf8'), SAMPLE);
  // Saving with nothing changed writes nothing and archives nothing.
  store.update(store.config);
  store.flush();
  assert.equal(history(file).length, 1);
});

test('history keeps the newest versions only', async () => {
  const file = tmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SAMPLE);
  const store = new ConfigStore({ file, keep: 3 });
  store.load();
  for (let i = 0; i < 6; i++) {
    store.update(updateSpace(store.config, 'a', { name: `Alpha ${i}` }));
    store.flush();
    await sleep(3); // history names are timestamps
  }
  assert.equal(history(file).length, 3);
});

test('a file with an error is not used and not written over; the last good version runs', () => {
  const file = tmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SAMPLE);
  const first = new ConfigStore({ file });
  first.load();
  first.update(updateSpace(first.config, 'a', { name: 'Alpha Two' }));
  first.flush(); // history now holds SAMPLE

  for (const broken of ['version: 1\nspaces: [oops\n', 'version: 1\nrail: []\nspaces:\n  - { id: "bad id", name: X, color: "#5e8ff0" }\n']) {
    fs.writeFileSync(file, broken);
    const store = new ConfigStore({ file });
    const r = store.load();
    assert.ok(r.problem, 'reports a problem');
    assert.equal(store.blockedBy, r.problem);
    assert.equal(r.config.spaces[0]?.name, 'Alpha', 'runs on the last good version');
    store.update(updateSpace(store.config, 'a', { name: 'Changed while broken' }));
    store.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), broken, 'the broken file is untouched');
  }

  // Replacing it is a deliberate act, and the bad file is kept in history.
  const store = new ConfigStore({ file });
  store.load();
  store.replaceBrokenFile();
  assert.equal(store.blockedBy, null);
  assert.equal(new ConfigStore({ file }).load().problem, null);
  assert.ok(history(file).some((f) => f.includes('.unusable.')));
});

test('with no good version anywhere, a broken file falls back to the default layout', () => {
  const file = tmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{{{{');
  const r = new ConfigStore({ file }).load();
  assert.ok(r.problem);
  assert.equal(r.config.spaces.length, 2);
});

test('an edit made on disk is picked up, and a bad edit is reported without losing the running layout', async () => {
  const file = tmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SAMPLE);
  const store = new ConfigStore({ file });
  store.load();
  const seen: (string | null)[] = [];
  store.watch((r) => seen.push(r.problem));
  try {
    await sleep(50);
    fs.writeFileSync(file, SAMPLE.replace('name: Alpha', 'name: Edited'));
    for (let i = 0; i < 40 && seen.length < 1; i++) await sleep(50);
    assert.deepEqual(seen, [null]);
    assert.equal(store.config.spaces[0]?.name, 'Edited');

    fs.writeFileSync(file, 'version: 1\nspaces: [oops\n');
    for (let i = 0; i < 40 && seen.length < 2; i++) await sleep(50);
    assert.ok(seen[1]);
    assert.equal(store.config.spaces[0]?.name, 'Edited');

    // Fixed back to exactly what it was: the problem clears.
    fs.writeFileSync(file, SAMPLE.replace('name: Alpha', 'name: Edited'));
    for (let i = 0; i < 40 && seen.length < 3; i++) await sleep(50);
    assert.equal(seen[2], null);
    assert.equal(store.blockedBy, null);

    // Our own save doesn't come back as someone else's edit.
    store.update(updateSpace(store.config, 'b', { name: 'Saved here' }));
    store.flush();
    await sleep(500);
    assert.equal(seen.length, 3);
  } finally {
    store.close();
  }
});

test('export writes the layout to another file; import can check a file and replace the layout with it', () => {
  const file = tmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SAMPLE);
  const store = new ConfigStore({ file });
  store.load();
  store.update(updateSpace(store.config, 'a', { name: 'Alpha Exported' }));
  const dest = path.join(path.dirname(file), 'exported.yaml');
  store.exportTo(dest);
  assert.match(fs.readFileSync(dest, 'utf8'), /Alpha Exported/);
  assert.match(fs.readFileSync(dest, 'utf8'), /# My layout\. Keep this comment\./);

  assert.ok(store.check('version: 1\nspaces: [oops\n').problem);
  const incoming = '# From another Mac\nversion: 1\nrail:\n  - spaces: [z]\nspaces:\n  - { id: z, name: Zulu, color: "#46b98f" }\n';
  assert.equal(store.check(incoming).config?.spaces[0]?.name, 'Zulu');
  assert.equal(store.config.spaces.length, 2, 'checking a file takes nothing from it');

  const refused = store.replaceWith('version: 2\n');
  assert.ok(refused.problem);
  assert.equal(store.config.spaces.length, 2);

  const before = history(file).length;
  const r = store.replaceWith(incoming);
  assert.equal(r.problem, null);
  assert.deepEqual(store.config.spaces.map((s) => s.name), ['Zulu']);
  assert.equal(fs.readFileSync(file, 'utf8'), incoming, 'the imported file is kept as it was written, comments and all');
  assert.equal(history(file).length, before + 1, 'what it replaced is in history');
});

test("a template's earlier versions are found in the history folder, newest first", async () => {
  const file = tmp();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `version: 1
templates:
  - id: tpl
    version: 3
    name: M365
    apps:
      - { id: t-admin, name: Admin, url: "https://admin.test/", mode: return }
rail:
  - spaces: [a]
spaces:
  - { id: a, name: Alpha, color: "#5e8ff0", templates: [tpl] }
`,
  );
  const store = new ConfigStore({ file });
  store.load();
  assert.deepEqual(store.templateHistory('tpl'), [], 'nothing earlier yet');
  const { updateTemplate, addTemplateApp } = await import('../../src/core/layout.ts');
  store.update(updateTemplate(store.config, 'tpl', { name: 'M365 Admin' }));
  store.flush();
  await sleep(3);
  store.update(addTemplateApp(store.config, 'tpl', { id: 't-entra', name: 'Entra', url: 'https://entra.test/', mode: 'follow' }));
  store.flush();
  await sleep(3);
  // A change that isn't to the template adds a history file but not a template version.
  store.update(updateSpace(store.config, 'a', { name: 'Alpha Ltd' }));
  store.flush();
  const versions = store.templateHistory('tpl');
  assert.deepEqual(versions.map((v) => [v.version, v.name, v.apps.length]), [[4, 'M365 Admin', 1], [3, 'M365', 1]]);
  assert.ok(versions.every((v) => !Number.isNaN(Date.parse(v.savedAt))), 'each says when it was set aside');
  assert.deepEqual(store.templateHistory('no-such-template'), []);
});
