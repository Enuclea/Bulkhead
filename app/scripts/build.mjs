// Bundles the app with esbuild: the main process, the three preloads and the shell UI.
//
//   node scripts/build.mjs          release bundle in dist/
//   node scripts/build.mjs --e2e    test bundle in dist-test/, with the test control port compiled in
//   node scripts/build.mjs --lab    standalone Theme Lab bundle in dist-lab/ (never writes to dist/)
//
// The release bundle has no test control port or lab code at all: `__E2E__` is false there and
// esbuild drops the code behind it. test/unit/budgets.test.ts checks that.

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const e2e = process.argv.includes('--e2e');
const lab = process.argv.includes('--lab');
if (e2e && lab) {
  console.error('build.mjs: --e2e and --lab cannot be combined');
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

// Shown in the window, the About panel and the log, so two builds can always be told apart.
const commit = git('rev-parse', '--short', 'HEAD') || 'unknown';
const dirty = git('status', '--porcelain', '--', '.') !== '';
const buildInfo = {
  version: pkg.version,
  commit: dirty ? `${commit}+` : commit,
  builtAt: new Date().toISOString(),
  channel: lab ? 'lab' : e2e ? 'test' : 'release',
};

const define = {
  __BUILD__: JSON.stringify(buildInfo),
  __E2E__: e2e ? 'true' : 'false',
};

const common = { bundle: true, define, logLevel: 'warning', legalComments: 'none', target: 'es2023' };
const shellBuildOptions = {
  ...common,
  entryPoints: [path.join(root, 'src/shell/app.tsx')],
  platform: 'browser',
  format: 'iife',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: true,
};

const kb = (file) => (fs.statSync(file).size / 1024).toFixed(1);

if (lab) {
  // Standalone Theme Lab output: strictly dist-lab/, never writes to dist/ or dist-test/.
  const labOut = path.join(root, 'dist-lab');
  fs.rmSync(labOut, { recursive: true, force: true });
  fs.mkdirSync(labOut, { recursive: true });

  await Promise.all([
    build({
      ...shellBuildOptions,
      outfile: path.join(labOut, 'shell.js'),
    }),
    build({
      ...common,
      entryPoints: [path.join(root, 'lab/lab-api.ts')],
      outfile: path.join(labOut, 'lab-api.js'),
      platform: 'browser',
      format: 'iife',
    }),
    build({
      ...common,
      entryPoints: [path.join(root, 'lab/lab-page.ts')],
      outfile: path.join(labOut, 'lab-page.js'),
      platform: 'browser',
      format: 'iife',
    }),
  ]);

  fs.copyFileSync(path.join(root, 'src/shell/shell.css'), path.join(labOut, 'shell.css'));
  for (const f of ['index.html', 'shell.html', 'candidate.css', 'lab.css']) {
    fs.copyFileSync(path.join(root, 'lab', f), path.join(labOut, f));
  }

  const shellJs = path.join(labOut, 'shell.js');
  const gz = (zlib.gzipSync(fs.readFileSync(shellJs)).length / 1024).toFixed(1);
  console.log(`built ${path.relative(root, labOut)}/ ${buildInfo.version} (${buildInfo.commit}, lab): shell UI ${kb(shellJs)} KB (${gz} KB gzipped), lab-api ${kb(path.join(labOut, 'lab-api.js'))} KB`);
  process.exit(0);
}

const out = path.join(root, e2e ? 'dist-test' : 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'shell'), { recursive: true });

// `ws` uses these two native add-ons when they are installed. They aren't, and it works without.
const wsExtras = ['bufferutil', 'utf-8-validate'];

await Promise.all([
  build({
    ...common,
    entryPoints: [path.join(root, 'src/main/main.ts')],
    outfile: path.join(out, 'main.cjs'),
    platform: 'node',
    format: 'cjs',
    external: ['electron', ...wsExtras],
    // Drops dead branches (everything behind `__E2E__` in a release build) without renaming
    // anything, so a stack trace in the log still reads like the source.
    minifySyntax: true,
  }),
  // The helper that runs on an agent's machine (decision D8): one file that needs only Node.
  // It ships inside the app so that the app can hand it over when an agent is paired.
  build({
    ...common,
    entryPoints: [path.join(root, 'src/connect/main.ts')],
    outfile: path.join(out, 'bulkhead-connect.cjs'),
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: wsExtras,
    banner: { js: '#!/usr/bin/env node' },
    minifySyntax: true,
  }),
  // Sandboxed preloads: CommonJS, and only `electron` may be required. Not minified: the extension
  // preload hands whole functions to the page's world by their source text.
  build({
    ...common,
    entryPoints: {
      'preload-shell': path.join(root, 'src/preload/shell.ts'),
      'preload-tab': path.join(root, 'src/preload/tab.ts'),
      'preload-extension': path.join(root, 'src/preload/extension.ts'),
    },
    outdir: out,
    outExtension: { '.js': '.cjs' },
    platform: 'browser',
    format: 'cjs',
    external: ['electron'],
  }),
  build({
    ...shellBuildOptions,
    outfile: path.join(out, 'shell', 'shell.js'),
  }),
]);

for (const f of ['index.html', 'shell.css']) fs.copyFileSync(path.join(root, 'src/shell', f), path.join(out, 'shell', f));
fs.writeFileSync(path.join(out, 'build.json'), `${JSON.stringify(buildInfo, null, 2)}\n`);
// The helper is a program in its own right: it can be run by name.
fs.chmodSync(path.join(out, 'bulkhead-connect.cjs'), 0o755);

const shellJs = path.join(out, 'shell', 'shell.js');
const gz = (zlib.gzipSync(fs.readFileSync(shellJs)).length / 1024).toFixed(1);
console.log(`built ${path.relative(root, out)}/ ${buildInfo.version} (${buildInfo.commit}, ${buildInfo.channel}): main ${kb(path.join(out, 'main.cjs'))} KB, shell UI ${kb(shellJs)} KB (${gz} KB gzipped), bulkhead-connect ${kb(path.join(out, 'bulkhead-connect.cjs'))} KB`);
