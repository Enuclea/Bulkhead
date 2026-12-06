// Starts the test bundle with a throwaway data folder and a small layout, opens a few pages, and
// saves pictures of the window: the rail and app bar, rearranging, the appearance panel, tiles.
// For looking at the shell while working on it:
//   node scripts/build.mjs --e2e && node scripts/demo.mjs <output folder> [--keep-open]

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] ?? 'demo-shots');
const keepOpen = process.argv.includes('--keep-open');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-demo-'));
const config = path.join(dir, 'bulkhead.config.yaml');
fs.writeFileSync(
  config,
  `version: 1
templates:
  - id: tpl-m365
    name: M365
    apps:
      - { id: app-admin, name: Admin center, url: "https://admin.microsoft.com/", mode: return, icon: shield }
      - { id: app-entra, name: Entra, url: "https://entra.microsoft.com/", mode: follow, icon: people }
      - { id: app-azure, name: Azure, url: "https://portal.azure.com/#@{{tenant.domain}}/", mode: return, icon: cloud }
rail:
  - group: { id: grp-internal, name: Internal }
    spaces: [sp-ops, sp-personal]
  - separator: sep-1
  - group: { id: grp-clients, name: Clients }
    spaces: [sp-contoso, sp-fabrikam, sp-northwind]
  - separator: sep-2
  - spaces: [sp-scratch]
spaces:
  - { id: sp-ops, name: Internal Ops, color: "#5e8ff0", icon: building }
  - { id: sp-personal, name: Personal, color: "#e2a84f", icon: "🏡" }
  - id: sp-contoso
    name: Contoso
    color: "#46b98f"
    variables: { tenant.domain: contoso.onmicrosoft.com }
    templates: [tpl-m365]
    apps:
      - { id: app-ex, name: Example, url: "https://example.com/", mode: return }
      - { id: app-mail, name: Mail, url: "https://example.com/mail", mode: follow, icon: mail }
    app_groups:
      - id: ag-ref
        name: Reference
        apps:
          - { id: app-wiki, name: Wikipedia, url: "https://en.wikipedia.org/wiki/Bulkhead_(partition)", mode: follow }
          - { id: app-iana, name: IANA, url: "https://www.iana.org/help/example-domains", mode: follow }
          - { id: app-tix, name: Tickets, url: "https://example.com/tickets", mode: follow, icon: ticket }
  - { id: sp-fabrikam, name: Fabrikam, color: "#a6ff00", templates: [tpl-m365] }
  - { id: sp-northwind, name: Northwind Traders, color: "#101a6b", icon: truck }
  - { id: sp-scratch, name: Scratch, color: "#818c97", incognito: true }
`,
);
const out = path.join(dir, 'e2e.json');
const child = spawn(electron, [path.join(root, 'dist-test', 'main.cjs'), `--user-data-dir=${path.join(dir, 'data')}`, `--config=${config}`, `--e2e-out=${out}`, `--e2e-parent=${process.pid}`], { stdio: 'ignore', detached: true });
const exited = new Promise((r) => child.once('exit', r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
while (!fs.existsSync(out)) await sleep(100);
const { controlPort } = JSON.parse(fs.readFileSync(out, 'utf8'));
const ctl = async (cmd, params = {}) => {
  const r = await (await fetch(`http://127.0.0.1:${controlPort}/`, { method: 'POST', body: JSON.stringify({ cmd, ...params }) })).json();
  if (r.error) throw new Error(r.error);
  return r.result;
};
const command = (c) => ctl('command', { command: c });
const loaded = async () => {
  for (let i = 0; i < 100; i++) {
    const a = (await ctl('state')).shell.active;
    if (a && !a.loading && a.state === 'awake' && a.title) return;
    await sleep(100);
  }
};

// Each picture is two files: shell.png (the window's own UI) and page.png (the page in front).
const shot = async (name) => {
  await sleep(600);
  await ctl('screenshot', { dir: path.join(outDir, name) });
};
await command({ type: 'select-space', id: 'sp-contoso' });
// Open two apps so their sites' own icons are on the app bar.
await command({ type: 'open-app', id: 'app:sp-contoso:app-iana' });
await loaded();
await command({ type: 'open-app', id: 'app:sp-contoso:app-wiki' });
await loaded();
await command({ type: 'new-tab', url: 'https://example.com/' });
await loaded();
await command({ type: 'new-tab', url: 'https://en.wikipedia.org/wiki/Compartment_(ship)' });
await loaded();
await sleep(800);
await shot('1-rail-and-app-bar');
await command({ type: 'arrange', on: true });
await shot('2-rearranging');
await command({ type: 'arrange', on: false });
await command({ type: 'look', kind: 'space', id: 'sp-contoso' });
await shot('3-colour-and-icon-panel');
await command({ type: 'look', kind: 'app', id: 'app:sp-contoso:app-admin' });
await shot('4-app-icon-panel');
await command({ type: 'look-close' });
await command({ type: 'rail-mode', mode: 'tiles' });
await shot('5-rail-as-tiles');
await command({ type: 'rail-mode', mode: 'list' });
// A loud colour and a dark one: each tints the side bar and the frame around the page, and
// neither paints them.
await command({ type: 'select-space', id: 'sp-fabrikam' });
await command({ type: 'new-tab', url: 'https://example.com/' });
await loaded();
await shot('6-a-lime-green-space');
await command({ type: 'select-space', id: 'sp-northwind' });
await command({ type: 'new-tab', url: 'https://example.com/' });
await loaded();
await shot('7-a-dark-blue-space');
console.log(`pictures in ${outDir}`);
if (keepOpen) console.log('left open: quit it with ⌘Q');
else {
  await ctl('quit');
  await exited;
  fs.rmSync(dir, { recursive: true, force: true });
}
