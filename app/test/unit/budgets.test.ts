// The footprint rules that can be checked without running the app (decision D6), and what must
// never be in a release build.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.join(import.meta.dirname, '..', '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(path.relative(dir, path.join(entry.parentPath, entry.name)));
  }
  return out.sort();
}

function snapshotDir(dir: string): Record<string, string> {
  const snap: Record<string, string> = {};
  for (const rel of listFiles(dir)) {
    snap[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
  }
  return snap;
}

before(() => {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'ignore' });
});

test('direct production dependencies: at most 12, all permissively licensed', () => {
  const pkg = JSON.parse(read('package.json'));
  const deps = Object.keys(pkg.dependencies ?? {});
  assert.ok(deps.length <= 12, `${deps.length} dependencies`);
  for (const d of deps) {
    const license = JSON.parse(read(`node_modules/${d}/package.json`)).license;
    assert.match(String(license), /^(MIT|ISC|Apache-2\.0|BSD-2-Clause|BSD-3-Clause)$/, `${d} is ${license}`);
  }
});

test('shell UI JavaScript: at most 250 KB gzipped', () => {
  const gz = zlib.gzipSync(fs.readFileSync(path.join(root, 'dist', 'shell', 'shell.js'))).length;
  assert.ok(gz <= 250 * 1024, `${(gz / 1024).toFixed(1)} KB`);
});

test('the release bundle has no test control port and reads no test settings', () => {
  const main = read('dist/main.cjs');
  for (const marker of ['evalShell', 'startControl', 'BULKHEAD_NMH_DIRS', 'e2e-parent', 'minute-ms', 'allow-remote-debugging']) assert.equal(main.includes(marker), false, marker);
  // Nor anything that could tell it which networks this Mac is on, or choose a menu item for
  // it: in a release build MCP's networks are the Mac's own, and its menus are a person's.
  for (const marker of ['test-networks', 'realNetworks', 'barClick', 'setMcpListen:', 'nextIconFile', 'windowBg', 'themeSource', 'warm-counted-ms', 'dockBadge', 'mutedOf']) assert.equal(main.includes(marker), false, marker);
  assert.match(main, /channel: "release"/);
});

const ALLOWED_DIST_FILES = [
  'build.json',
  'bulkhead-connect.cjs',
  'main.cjs',
  'preload-extension.cjs',
  'preload-shell.cjs',
  'preload-tab.cjs',
  'shell/index.html',
  'shell/shell.css',
  'shell/shell.js',
];

test('the release bundle contains only allowlisted release files, zero Theme Lab markers, and --lab never touches dist/', () => {
  const distDir = path.join(root, 'dist');
  const beforeSnap = snapshotDir(distDir);
  const files = Object.keys(beforeSnap);
  assert.deepEqual(files, ALLOWED_DIST_FILES, 'dist/ must contain only allowlisted release files');
  const labMarkers = ['dist-lab', 'lab-api', 'lab-page', 'candidate.css', 'lab:rail-mode', 'channel: "lab"', 'phase3-lab'];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(distDir, rel), 'utf8');
    for (const marker of labMarkers) {
      assert.equal(content.includes(marker), false, `dist/${rel} contains lab marker ${marker}`);
    }
  }
  // Building --lab must write only to dist-lab/ and leave release dist/ byte-identical.
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build.mjs'), '--lab'], { cwd: root, stdio: 'ignore' });
  const afterSnap = snapshotDir(distDir);
  assert.deepEqual(afterSnap, beforeSnap, 'build.mjs --lab modified dist/');
  const labFiles = listFiles(path.join(root, 'dist-lab'));
  for (const expected of ['index.html', 'shell.html', 'shell.js', 'shell.css', 'lab-api.js', 'lab-page.js', 'candidate.css', 'lab.css']) {
    assert.ok(labFiles.includes(expected), `dist-lab/ missing ${expected}`);
  }
});

test('the extension preload still carries its three functions whole', () => {
  // They are sent to the extension's world as source text, so a bundler must leave them intact.
  const preload = read('dist/preload-extension.cjs');
  for (const fn of ['installNativeMessagingPolyfill', 'installApiShims', 'installActionHooks']) assert.match(preload, new RegExp(`function ${fn}\\(\\) \\{`));
  assert.match(preload, /require\("electron"\)/);
});

test('the build is stamped with a version, a commit and a time', () => {
  const info = JSON.parse(read('dist/build.json'));
  assert.equal(info.version, JSON.parse(read('package.json')).version);
  assert.match(info.commit, /^[0-9a-f]{7,}\+?$|^unknown$/);
  assert.ok(!Number.isNaN(Date.parse(info.builtAt)));
});

test('the shell page allows only its own script and stylesheet', () => {
  const html = read('dist/shell/index.html');
  assert.match(html, /default-src 'none'; script-src 'self'; style-src 'self'; img-src data:/);
  assert.equal(/<script(?![^>]*\bsrc=)/.test(html), false, 'no inline script');
});
