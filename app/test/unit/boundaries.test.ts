// The engine adapter is a seam only if nothing reaches around it. The product logic, the config
// and the shell UI must not know that the engine is Electron (decision D5).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const src = path.join(import.meta.dirname, '..', '..', 'src');

function imports(dir: string): { file: string; from: string }[] {
  const out: { file: string; from: string }[] = [];
  for (const entry of fs.readdirSync(path.join(src, dir), { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+'([^']+)'|import\('([^']+)'\)|require\('([^']+)'\)/g)) out.push({ file: path.relative(src, file), from: (m[1] ?? m[2] ?? m[3])! });
  }
  return out;
}

const layerOf = (file: string, from: string): string => (from.startsWith('.') ? path.relative(src, path.resolve(src, path.dirname(file), from)).split(path.sep)[0]! : from);

test('core and the engine interface are pure: no Electron, no Node, nothing above them', () => {
  for (const { file, from } of [...imports('core'), ...imports('engine')]) {
    assert.ok(!/^(electron|node:)/.test(from), `${file} imports ${from}`);
    assert.ok(['core', 'engine'].includes(layerOf(file, from)), `${file} imports ${from}`);
  }
});

test('the config and the product logic never import Electron or the Electron adapter', () => {
  for (const { file, from } of [...imports('config'), ...imports('browser')]) {
    assert.notEqual(from, 'electron', `${file} imports electron`);
    assert.ok(!['engine-electron', 'main', 'preload', 'shell'].includes(layerOf(file, from)), `${file} imports ${from}`);
  }
});

test('the agent bridge is plain Node on top of the product logic: no Electron, and nothing but the main process reaches into it', () => {
  for (const { file, from } of imports('agent')) {
    assert.ok(/^node:/.test(from) || ['core', 'engine', 'browser', 'agent', 'link', 'ws'].includes(layerOf(file, from)), `${file} imports ${from}`);
  }
  // What an agent may do is decided below the bridge; nothing below it, and nothing in the
  // window, depends on how agents connect.
  for (const dir of ['core', 'engine', 'config', 'browser', 'engine-electron', 'shell', 'preload', 'link', 'connect']) {
    for (const { file, from } of imports(dir)) assert.notEqual(layerOf(file, from), 'agent', `${file} imports ${from}`);
  }
});

test('the helper for an agent\'s machine is a program of its own: it shares only the wire format and the pure core with the app', () => {
  // What both ends of remote warp speak: plain Node, and nothing of either program.
  for (const { file, from } of imports('link')) {
    assert.ok(/^node:/.test(from) || ['core', 'link'].includes(layerOf(file, from)), `${file} imports ${from}`);
  }
  // The helper runs on another machine. It carries none of Bulkhead's product logic, config
  // or engine with it, and the app carries none of the helper.
  for (const { file, from } of imports('connect')) {
    assert.ok(/^node:/.test(from) || ['core', 'link', 'connect', 'ws'].includes(layerOf(file, from)), `${file} imports ${from}`);
  }
  for (const dir of fs.readdirSync(src)) {
    if (dir === 'connect') continue;
    for (const { file, from } of imports(dir)) assert.notEqual(layerOf(file, from), 'connect', `${file} imports ${from}`);
  }
});

test('the shell UI imports only UI libraries and shared types', () => {
  for (const { file, from } of imports('shell')) {
    assert.ok(!/^(electron|node:)/.test(from), `${file} imports ${from}`);
    assert.ok(['preact', 'preact/hooks', '@preact/signals', 'core', 'engine', 'browser', 'shell'].includes(layerOf(file, from)), `${file} imports ${from}`);
  }
});

test('only the Electron adapter and the main process touch Electron', () => {
  for (const dir of fs.readdirSync(src)) {
    const uses = imports(dir).some((i) => i.from === 'electron');
    assert.equal(uses, ['engine-electron', 'main', 'preload'].includes(dir), dir);
  }
});
