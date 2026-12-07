// Measures the footprint budgets (decision D6, spike S5) on the installed app.
//
//   node scripts/footprint.mjs [path to Bulkhead.app]      (default: /Applications/Bulkhead.app)
//
// It starts the release build three times on throwaway data folders, with no tabs open:
//   1. twelve spaces in the config, no extensions      the bare shell
//   2. two spaces in the config, no extensions         the same with ten fewer spaces: what do
//                                                      unopened spaces cost?
//   3. twelve spaces, with 1Password                   what one open space with 1Password adds
// and reads each process's memory the way Activity Monitor does (macOS's "physical footprint",
// from `top`). The release build has no test port, so processes are found by their data folder.
// The window shows on screen for about a minute and a half in all.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appPath = path.resolve(process.argv[2] ?? '/Applications/Bulkhead.app');
const exe = path.join(appPath, 'Contents', 'MacOS', 'Bulkhead');
if (!fs.existsSync(exe)) {
  console.error(`${appPath} isn't there. Build and install it first: ./scripts/mac-build.sh`);
  process.exit(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SETTLE_MS = Number(process.env.FOOTPRINT_SETTLE_MS ?? 20000);
const COLORS = ['#5e8ff0', '#e2a84f', '#46b98f', '#e27c6b', '#d672b2', '#67b7cc', '#b590f2', '#8fb354', '#e0736f', '#818c97'];
const ONEPASSWORD = 'aeblfdkhhhdcdjpifhhbdiojplfjncoa';

function config(spaces, withOnePassword) {
  const ids = Array.from({ length: spaces }, (_, i) => `sp-${i + 1}`);
  return [
    'version: 1',
    withOnePassword ? `extensions:\n  - { id: ext-1password, name: 1Password, mode: carry_along, store_id: ${ONEPASSWORD} }` : 'extensions: []',
    `rail:\n  - spaces: [${ids.join(', ')}]`,
    'spaces:',
    ...ids.map((id, i) => `  - { id: ${id}, name: "Client ${i + 1}", color: "${COLORS[i % COLORS.length]}" }`),
    '',
  ].join('\n');
}

// Parses `top -l 1 -stats pid,mem`: the MEM column is the physical footprint.
function footprints(pids) {
  const argv = ['-l', '1', '-stats', 'pid,mem'];
  for (const pid of pids) argv.push('-pid', String(pid));
  const unit = { B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024 };
  const out = {};
  for (const line of execFileSync('top', argv, { encoding: 'utf8' }).split('\n')) {
    const m = /^\s*(\d+)\s+([\d.]+)([BKMG])[+-]?\s*$/.exec(line);
    if (m) out[m[1]] = Number(m[2]) * unit[m[3]];
  }
  return out;
}

function processes(dataDir, mainPid) {
  const rows = [];
  for (const line of execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[2];
    if (pid !== mainPid && !cmd.includes(dataDir)) continue;
    let role = 'main';
    const type = /--type=([a-z-]+)/.exec(cmd)?.[1];
    if (type === 'gpu-process') role = 'gpu';
    else if (type === 'utility') role = `utility (${/--utility-sub-type=([\w.]+)/.exec(cmd)?.[1]?.split('.').slice(-1)[0] ?? 'other'})`;
    else if (type === 'renderer') role = 'renderer';
    else if (type) role = type;
    rows.push({ pid, role });
  }
  // With no tabs open, the first renderer is the shell UI and any other is an extension's worker.
  const renderers = rows.filter((r) => r.role === 'renderer').sort((a, b) => a.pid - b.pid);
  renderers.forEach((r, i) => (r.role = i === 0 ? 'shell UI' : 'extension'));
  return rows;
}

async function measure(label, spaces, withOnePassword) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-footprint-'));
  const cfg = path.join(dir, 'bulkhead.config.yaml');
  fs.writeFileSync(cfg, config(spaces, withOnePassword));
  const data = path.join(dir, 'data');
  const child = spawn(exe, [`--user-data-dir=${data}`, `--config=${cfg}`], { stdio: 'ignore' });
  const exited = new Promise((r) => child.once('exit', r));
  const log = path.join(data, 'logs', 'bulkhead.log');
  const ready = withOnePassword ? /shows (LOCKED|UNLOCKED)|Native host has exited|couldn't be loaded/ : /\[app\] ready/;
  for (let i = 0; i < 120 && !(fs.existsSync(log) && ready.test(fs.readFileSync(log, 'utf8'))); i++) await sleep(500);
  await sleep(SETTLE_MS);
  // Three samples a few seconds apart; the middle one of each process.
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const rows = processes(data, child.pid);
    const fp = footprints(rows.map((r) => r.pid));
    samples.push(rows.map((r) => ({ ...r, mb: fp[r.pid] ?? 0 })));
    await sleep(3000);
  }
  const last = samples[samples.length - 1];
  const rows = last.map((r) => {
    const all = samples.map((s) => s.find((x) => x.pid === r.pid)?.mb).filter((v) => v !== undefined).sort((a, b) => a - b);
    return { role: r.role, mb: all[Math.floor(all.length / 2)] };
  });
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  child.kill('SIGTERM');
  await exited;
  fs.rmSync(dir, { recursive: true, force: true });
  const sum = (pred) => Math.round(rows.filter(pred).reduce((a, r) => a + r.mb, 0));
  const result = {
    label,
    spaces,
    processes: rows.length,
    main: sum((r) => r.role === 'main'),
    shell: sum((r) => r.role === 'shell UI'),
    gpu: sum((r) => r.role === 'gpu'),
    utility: sum((r) => r.role.startsWith('utility')),
    extension: sum((r) => r.role === 'extension'),
    total: sum(() => true),
    onePassword: /shows (LOCKED|UNLOCKED)/.test(text) ? 'connected' : withOnePassword ? 'not connected' : 'not loaded',
    rows: rows.map((r) => `${r.role} ${Math.round(r.mb)}`).join(', '),
  };
  result.base = result.main + result.shell + result.gpu + result.utility;
  console.log(`${label}: ${result.total} MB in ${result.processes} processes (${result.rows})`);
  return result;
}

const sizeMB = (p) => Number(execFileSync('du', ['-sm', p], { encoding: 'utf8' }).split('\t')[0]);
const dmg = fs.existsSync(path.join(root, 'release')) ? fs.readdirSync(path.join(root, 'release')).find((f) => f.endsWith('.dmg')) : null;
const build = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(appPath, 'Contents', 'Info.plist')], { encoding: 'utf8' }));

// Behind the lock screen macOS draws nothing, and the GPU process reads lower than in use.
const locked = /CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(execFileSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' }));
if (locked) console.log("Note: the Mac's screen is locked. Nothing is being drawn, so the GPU figure will read low. Measure again unlocked.\n");
console.log(`Measuring ${appPath} (${build.CFBundleShortVersionString}) on macOS ${execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()}\n`);
const bare12 = await measure('bare shell, 12 spaces in the config, 1 opened, no tabs', 12, false);
const bare2 = await measure('bare shell, 2 spaces in the config, 1 opened, no tabs', 2, false);
const withPw = await measure('12 spaces, 1 opened with 1Password, no tabs', 12, true);

let over = 0;
const budget = (name, value, limit, unit = 'MB') => {
  if (value > limit) over += 1;
  console.log(`${value <= limit ? 'PASS' : 'OVER'}  ${name}: ${value} ${unit} (budget ${limit} ${unit})`);
};
console.log('\nBudgets (decision D6):');
if (dmg) budget('DMG download', Math.round(fs.statSync(path.join(root, 'release', dmg)).size / 1048576), 120);
else console.log('----  DMG download: no DMG in release/ (run ./scripts/mac-build.sh)');
budget('Installed app', sizeMB(appPath), 300);
budget('Idle memory, no tabs (main + shell UI + GPU + utility processes)', bare12.base, 250);
console.log(`      of which the GPU process is ${bare12.gpu} MB; without it, ${bare12.base - bare12.gpu} MB`);
const perSpace = (bare12.total - bare2.total) / 10;
const lazy = Math.abs(perSpace) < 1 && bare12.processes === bare2.processes;
if (!lazy) over += 1;
console.log(`${lazy ? 'PASS' : 'OVER'}  A space you haven't opened: ${perSpace.toFixed(1)} MB each (12 spaces ${bare12.total} MB in ${bare12.processes} processes, 2 spaces ${bare2.total} MB in ${bare2.processes}; budget ~0)`);
console.log(`\n1Password in one open space (${withPw.onePassword}): ${withPw.extension} MB in its own process, ${withPw.total - bare12.total} MB more in all; whole app ${withPw.total} MB`);
fs.mkdirSync(path.join(root, 'release'), { recursive: true });
fs.writeFileSync(path.join(root, 'release', 'footprint.json'), JSON.stringify({ screenLocked: locked, app: appPath, version: build.CFBundleShortVersionString, measuredAt: new Date().toISOString(), bare12, bare2, withPw }, null, 2));
// A budget is a limit: over one, this fails, so a script or a build step can rely on it.
process.exitCode = over ? 1 : 0;
