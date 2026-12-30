// End-to-end test of the real app in real Electron, driven the way the shell drives it.
//
// It uses a fixture extension and a fake native host in place of 1Password and its helper, a
// local test site, and a clock that runs fast (one policy minute is 200 ms). What it can't cover
// is the 1Password app's own decision to trust the browser: that needs the signed build in
// /Applications (scripts/mac-build.sh).
//
// There are two parts, each with its own config and its own app: the browser's own checks
// (this file) and the agents' (agents.mjs: what an agent can reach, and what it can't).
//
// Run: npm run e2e      (E2E_VERBOSE=1 to see the app's log, E2E_KEEP=1 to keep the work folder,
//                        E2E_ONLY=browser or E2E_ONLY=agents to run one part)

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { parse } from 'yaml';
import { agentChecks } from './agents.mjs';
import { importMigrateChecks } from './import-migrate.mjs';
import { railOverflowChecks } from './rail-overflow.mjs';
import { pinnedSearchableGroupsChecks } from './pinned-searchable-groups.mjs';
import { polishChecks } from './polish-checks.mjs';
import { linkRouterChecks } from './link-router.mjs';
import { captureWithDisplayRetry } from './capture-retry.mjs';
import { png, startTestSite } from './site.mjs';
import { contrast, tones } from '../../src/core/tone.ts';
import { THEMES } from '../../src/core/theme.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIX = path.join(ROOT, 'test', 'e2e', 'fixtures');
const MINUTE = 200;
// A host of the test's own that is told Bulkhead's own name, as Google's sign-in host is.
const NAMED_HOST = 'own.localhost';
// A name under a domain Chromium ships knowing to allow only checked connections (all of .dev),
// pointed at this Mac for the test.
const STRICT_HOST = 'hsts-check.dev';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

// A port nothing is listening on right now.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Whether anything accepts a connection on a local port.
function listening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (yes) => {
      sock.destroy();
      resolve(yes);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(1500, () => done(false));
  });
}

function check(name, pass, detail) {
  results.push({ name, pass: Boolean(pass) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${!pass && detail !== undefined ? `  (${typeof detail === 'string' ? detail : JSON.stringify(detail)})` : ''}`);
}

// A check that can't run here and now, with the reason. It is reported, never counted as passed.
const skipped = [];
function skip(name, why) {
  skipped.push(name);
  console.log(`SKIP  ${name}  (${why})`);
}

// macOS draws nothing behind the lock screen, so a page can't be captured while it's locked.
function screenLocked() {
  try {
    return /CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(execFileSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' }));
  } catch {
    return false;
  }
}

async function waitFor(fn, ms, what) {
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// A step that must not stop the whole run: a timeout becomes a failed check.
async function attempt(name, fn) {
  try {
    return await fn();
  } catch (e) {
    check(name, false, e.message);
    return null;
  }
}

// A site over https with a certificate it made itself, as a firewall or a router has. change()
// gives it a new one on the same port, as a reset device would have.
async function startSecureSite(work) {
  fs.mkdirSync(work, { recursive: true });
  const make = (name) => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(work, `${name}.key`), '-out', path.join(work, `${name}.pem`), '-days', '30', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(work, `${name}.key`)), cert: fs.readFileSync(path.join(work, `${name}.pem`)) };
  };
  const answer = (req, res) => {
    asked.set(req.url, (asked.get(req.url) ?? 0) + 1);
    if (req.url === '/data') return res.end('ok');
    if (req.url === '/favicon.ico') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(png(60, 180, 90));
    }
    if (req.url === '/pic.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(png(200, 60, 60));
    }
    if (req.url === '/unifi-ws') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(
        '<!doctype html><title>UniFi WS</title><h1>UniFi Local</h1><div id="ws">connecting</div>' +
          '<script>' +
          'const ws = new WebSocket("wss://" + location.host + "/ws");' +
          'ws.onmessage = (e) => { document.getElementById("ws").textContent = e.data; document.title = e.data; };' +
          'ws.onerror = () => { if (document.title !== "ws:ok") { document.getElementById("ws").textContent = "ws:err"; document.title = "ws:err"; } };' +
          '</script>',
      );
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(`<!doctype html><title>Self-signed</title><link rel="icon" href="/favicon.ico"><h1>A device</h1><script>fetch('/data').then((r) => r.text()).then((t) => { document.title = 'Self-signed ' + t; });</script>`);
  };
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const wsSockets = new Set();
  const attachWs = (srv) => {
    srv.on('upgrade', (req, socket) => {
      wsSockets.add(socket);
      socket.on('close', () => wsSockets.delete(socket));
      asked.set(req.url ?? '/ws', (asked.get(req.url ?? '/ws') ?? 0) + 1);
      const key = req.headers['sec-websocket-key'];
      if (!key) return socket.destroy();
      const accept = crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const payload = Buffer.from('ws:ok');
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
      socket.on('error', () => {});
    });
  };
  const asked = new Map(); // path → how many times it was asked for
  let current = make('first');
  let server = https.createServer(current, answer);
  attachWs(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const stop = () =>
    new Promise((r) => {
      for (const sock of wsSockets) sock.destroy();
      wsSockets.clear();
      server.close(() => r());
      server.closeAllConnections();
    });
  return {
    port,
    asked: (path) => asked.get(path) ?? 0,
    // As the window shows it: pairs of hex digits.
    fingerprint: () => new crypto.X509Certificate(current.cert).fingerprint256,
    async change() {
      await stop();
      current = make('second');
      server = https.createServer(current, answer);
      attachWs(server);
      await new Promise((r) => server.listen(port, '127.0.0.1', r));
    },
    close: stop,
  };
}

/* ---------- fixtures ---------- */

// Chromium's extension ID for a public key: SHA-256, first 16 bytes, hex digits mapped to a–p.
function idFromPublicKey(der) {
  return [...crypto.createHash('sha256').update(der).digest().subarray(0, 16).toString('hex')].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function setup(site) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-e2e-'));
  const der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
  const id = idFromPublicKey(der);
  const origin = `chrome-extension://${id}/`;

  const ext = path.join(dir, 'ext');
  fs.cpSync(path.join(FIX, 'ext'), ext, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.base.json'), 'utf8'));
  manifest.key = der.toString('base64');
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.rmSync(path.join(ext, 'manifest.base.json'));
  fs.mkdirSync(path.join(ext, 'icons'));
  fs.writeFileSync(path.join(ext, 'icons', 'app_icon-locked-32.png'), png(200, 60, 60));
  fs.writeFileSync(path.join(ext, 'icons', 'app_icon-unlocked-32.png'), png(60, 180, 90));

  const hosts = path.join(dir, 'NativeMessagingHosts');
  fs.mkdirSync(hosts);
  const hostManifest = (name, allowed) => fs.writeFileSync(path.join(hosts, `${name}.json`), JSON.stringify({ name, description: 'test', type: 'stdio', path: path.join(FIX, 'host.cjs'), allowed_origins: allowed }));
  hostManifest('com.bulkhead.echo', [origin]);
  hostManifest('com.bulkhead.forbidden', ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/']);

  const lock = path.join(dir, 'lock');
  fs.writeFileSync(lock, 'locked');

  // The config the app starts with: three spaces (one loose, one never opened), fast-sleeping
  // tabs in Bravo, a template placed in Alpha and Charlie, and the fixture extension everywhere.
  const config = path.join(dir, 'config', 'bulkhead.config.yaml');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(
    config,
    `# Test config. This comment must survive an autosave.
version: 1
defaults:
  lifecycle: { apps: always_awake, tabs: always_awake }
  media_grace_after_pause: 3m
  space_sleep_after: never
site_rules: []
extensions:
  - { id: ext-fixture, name: Fixture, mode: carry_along, path: ${JSON.stringify(ext)} }
templates:
  - id: tpl-portal
    name: Portal
    apps:
      - { id: app-portal, name: Portal, url: "${site}/account?tenant={{tenant.domain}}", mode: return }
rail:
  - group: { id: grp-main, name: Main, collapsed: false }
    spaces: [sp-alpha, sp-bravo]
  - separator: sep-1
  - spaces: [sp-charlie]
spaces:
  - id: sp-alpha
    name: Alpha
    color: "#46b98f"
    downloads: ${JSON.stringify(path.join(dir, 'downloads', 'alpha'))}
    variables: { tenant.domain: alpha.example }
    templates: [tpl-portal]
    apps:
      - { id: app-long, name: Long, url: "${site}/long", mode: follow }
    companion_groups:
      - id: cg-run
        name: Runbooks
        links: left
        apps:
          - { id: app-run, name: Runbook, url: "${site}/runbook", mode: follow }
      - id: cg-scratch
        name: Scratch
        incognito: true
        apps:
          - { id: app-scratch, name: Scratch, url: "${site}/account", mode: follow }
  - id: sp-bravo
    name: Bravo
    color: "#e27c6b"
    lifecycle: { tabs: aggressive }
  - id: sp-charlie
    name: Charlie
    color: "#d672b2"
    templates: [tpl-portal]
`,
  );
  return { dir, id, origin, ext, hosts, lock, config, echoLog: path.join(dir, 'echo.jsonl'), userData: path.join(dir, 'user-data') };
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/* ---------- the app under test ---------- */

class App {
  constructor(env) {
    this.env = env;
    this.output = '';
  }

  async start(extra = []) {
    const out = path.join(this.env.dir, `e2e-${Date.now()}.json`);
    const args = [path.join(ROOT, 'dist-test', 'main.cjs'), `--user-data-dir=${this.env.userData}`, `--config=${this.env.config}`, `--e2e-out=${out}`, `--e2e-parent=${process.pid}`, `--minute-ms=${MINUTE}`, `--named-hosts=${NAMED_HOST}`, `--host-resolver-rules=MAP ${STRICT_HOST} 127.0.0.1`, ...extra];
    this.child = spawn(electron, args, {
      env: { ...process.env, BULKHEAD_NMH_DIRS: this.env.hosts, ECHO_LOG: this.env.echoLog, BULKHEAD_FAKE_LOCK: this.env.lock, ELECTRON_ENABLE_LOGGING: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    this.child.stdout.on('data', (d) => (this.output += d));
    this.child.stderr.on('data', (d) => (this.output += d));
    if (process.env.E2E_VERBOSE) this.child.stdout.pipe(process.stdout);
    this.exited = new Promise((resolve) => this.child.once('exit', (code, signal) => resolve({ code, signal })));
    const { controlPort, token } = await waitFor(() => (fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null), 30000, 'the app to start');
    this.port = controlPort;
    this.controlToken = token;
    return this;
  }

  async ctl(cmd, params = {}) {
    const res = await fetch(`http://127.0.0.1:${this.port}/`, { method: 'POST', headers: { authorization: `Bearer ${this.controlToken}` }, body: JSON.stringify({ cmd, ...params }) });
    const body = await res.json();
    if (body.error) throw new Error(`${cmd}: ${body.error}`);
    return body.result;
  }

  state() {
    return this.ctl('state');
  }

  command(command) {
    return this.ctl('command', { command });
  }

  // In the shell UI, as a person would.
  shell(js) {
    return this.ctl('evalShell', { js });
  }

  // In the floating overlay UI (notices & bot site prompts).
  overlay(js) {
    return this.ctl('evalOverlay', { js });
  }

  // Waits for something to be true in the shell's own page. What it draws follows the app's state
  // a moment later, so a check of the window waits for the window.
  seen(js, what, ms = 5000) {
    return waitFor(() => this.shell(js), ms, what);
  }

  seenOverlay(js, what, ms = 5000) {
    return waitFor(() => this.overlay(js), ms, what);
  }

  async click(key) {
    await this.seen(`Boolean(document.querySelector('[data-k="${key}"]'))`, `${key} to be drawn`, 3000).catch(() => {});
    return this.shell(`(() => { const el = document.querySelector('[data-k="${key}"]'); if (!el) throw new Error('nothing with data-k=${key}'); el.click(); return true; })()`);
  }

  async clickOverlay(key) {
    await this.seenOverlay(`Boolean(document.querySelector('[data-k="${key}"]'))`, `${key} to be drawn in overlay`, 3000).catch(() => {});
    return this.overlay(`(() => { const el = document.querySelector('[data-k="${key}"]'); if (!el) throw new Error('nothing in overlay with data-k=${key}'); el.click(); return true; })()`);
  }

  // A native menu, as the labels a person would read; and choosing an item by the labels on the way to it.
  menu(kind, id = null) {
    return this.ctl('menu', { kind, id });
  }

  choose(kind, id, ...path) {
    return this.ctl('menuClick', { kind, id, path });
  }

  // Types into the field the shell is showing (a name being edited, a colour code) and presses Return.
  async type(key, text) {
    await this.seen(`Boolean(document.querySelector('[data-k="${key}"]'))`, `${key} to be drawn`, 3000).catch(() => {});
    return this.shell(`(() => { const el = document.querySelector('[data-k="${key}"]'); if (!el) throw new Error('no field ${key}'); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  }

  // Drags one thing in the shell onto another, with the events a real drag sends. Says whether
  // the drag was allowed to start.
  async drag(from, to) {
    await this.seen(`Boolean(document.querySelector(${JSON.stringify(from)}) && document.querySelector(${JSON.stringify(to)}))`, `${from} and ${to} to be drawn`, 3000).catch(() => {});
    return this.shell(`(() => {
      const from = document.querySelector(${JSON.stringify(from)});
      const to = document.querySelector(${JSON.stringify(to)});
      if (!from || !to) throw new Error('nothing to drag: ' + ${JSON.stringify(`${from} -> ${to}`)});
      const dt = new DataTransfer();
      const started = from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return started;
    })()`);
  }

  page(id, js) {
    return this.ctl('evalItem', { id, js });
  }

  async item(pred, ms = 10000, what = 'an item') {
    return waitFor(async () => (await this.state()).items.find(pred), ms, what);
  }

  // The active tab of the active space, once it has loaded `urlPart`.
  async activeAt(urlPart, ms = 10000) {
    return waitFor(
      async () => {
        const s = await this.state();
        const a = s.shell.active;
        return a && a.url.includes(urlPart) && !a.loading ? s.items.find((i) => i.id === a.id) : null;
      },
      ms,
      `the active page to reach ${urlPart}`,
    );
  }

  // Asks the app to quit and waits until it has gone. This process must not exit first: that
  // closes the app's output pipes while it is still logging.
  async quit() {
    await this.ctl('quit').catch(() => {});
    const timer = setTimeout(() => this.kill('SIGKILL'), 15000);
    const r = await this.exited;
    clearTimeout(timer);
    return r;
  }

  kill(signal = 'SIGTERM') {
    try {
      process.kill(-this.child.pid, signal);
    } catch {}
  }
}

/* ---------- the test ---------- */

// The browser itself: spaces, tabs, apps, the lifecycle, extensions, downloads and the rest.
async function browserChecks(site) {
  const env = setup(site.url);
  // The app is started as something trying to drive it would start it: with a debugging port.
  const debugPort = await freePort();
  let app = await new App(env).start([`--remote-debugging-port=${debugPort}`]);
  // The https site with a certificate of its own, once a check has started it.
  let secure = null;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      app.kill();
      process.exit(1);
    });
  }
  const who = (id) => app.page(id, 'document.getElementById("who")?.textContent ?? ""');
  const hostMsgs = () => readJsonl(env.echoLog).filter((e) => e.event === 'message').map((e) => ({ ...e.msg, _origin: e.origin }));

  try {
    /* --- startup, the shell, lazy spaces --- */
    let s = await waitFor(async () => {
      const st = await app.state();
      return st.shell.space ? st : null;
    }, 10000, 'the first state');
    const order = s.shell.rail.flatMap((r) => (r.kind === 'separator' ? ['|'] : r.spaces.map((x) => x.name)));
    check('the rail shows the config: a group, a separator, a loose space, in order', order.join(' ') === 'Alpha Bravo | Charlie', order);
    check('the first space is active and opened; the others are not opened (lazy)', s.activeSpace === 'sp-alpha' && s.spaces.find((x) => x.id === 'sp-alpha').opened && !s.spaces.find((x) => x.id === 'sp-bravo').opened && !s.spaces.find((x) => x.id === 'sp-charlie').opened, s.spaces);
    const buildText = await waitFor(() => app.shell('document.querySelector(\'[data-k="build"]\')?.textContent'), 5000, 'the shell to render');
    check('the window shows the version, commit and build time', buildText.includes(s.shell.build.version) && buildText.includes(s.shell.build.commit) && /built/.test(buildText), buildText);
    const railColor = await app.shell('getComputedStyle(document.querySelector(".win")).getPropertyValue("--sc").trim()');
    check("the window knows the active space's colour", railColor.toLowerCase() === '#46b98f', railColor);
    check('the app bar shows the template group and the local app', s.shell.groups.length === 2 && s.shell.groups[0].template && s.shell.groups[0].apps[0].name === 'Portal' && s.shell.groups[1].apps[0].name === 'Long', s.shell.groups);

    /* --- nothing outside can drive it --- */
    const appLog = () => fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    check('started with a debugging port, the app opens none and says so in its log', !(await listening(debugPort)) && /started with --remote-debugging-port: refused/.test(appLog()), { listening: await listening(debugPort) });

    /* --- tabs and isolation --- */
    await app.click('new-tab');
    await waitFor(() => app.shell('document.activeElement?.dataset.k === "address"'), 5000, 'the address bar to take the cursor');
    check('a new tab puts the cursor in the address bar', true);
    // A link pasted broken across lines, as a terminal draws a long one: padding at the break,
    // inside the query. It has to arrive whole, as it does in Chrome, or a sign-in link breaks.
    // The paste is made in the page, so the clipboard of whoever is at the Mac is never touched.
    const wrapped = `${site.url}/login?na    \n    me=alice`;
    const pasted = await app.shell(`(() => {
      const el = document.querySelector('[data-k="address"]');
      const data = new DataTransfer();
      data.setData('text/plain', ${JSON.stringify(wrapped)});
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      return el.value;
    })()`);
    check('a link broken across lines pastes whole into the address bar, as in Chrome', pasted === `${site.url}/login?name=alice`, pasted);
    await app.shell(`document.querySelector('[data-k="address"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })), true`);
    const a1 = await app.activeAt('/account');
    check('Alpha: signed in as alice', (await who(a1.id)) === 'Signed in as alice', await who(a1.id));
    check("Alpha's page lives in Alpha's partition", a1.partition === 'persist:space-sp-alpha', a1.partition);

    await app.click('space-sp-bravo');
    await waitFor(async () => (await app.state()).activeSpace === 'sp-bravo', 5000, 'Bravo to become active');
    await app.command({ type: 'new-tab', url: `${site.url}/account` });
    const b1 = await app.activeAt('/account');
    check('Bravo: the same site is not signed in (isolated from Alpha)', (await who(b1.id)) === 'Not signed in', await who(b1.id));
    // A right-click on the address bar gives the edit menu, as anywhere on a Mac, and Paste and Go
    // goes where the clipboard says. The test's clipboard is a stand-in: the Mac's is neither read
    // nor changed, and the menu is noted rather than shown. The test window is never in front, so
    // this is also a right-click into a window at the back: the field hears no focus, and the
    // address still has to come up whole and selected.
    const rightClick = (selector) => app.shell(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 20 })), true`);
    // The cursor leaves the address bar, as a click into the page takes it. A window in front hears
    // that itself; the test window, never in front, is told.
    const leaveAddress = () => app.shell(`(() => { const el = document.querySelector('[data-k="address"]'); el.blur(); el.dispatchEvent(new FocusEvent('blur')); return true; })()`);
    await leaveAddress();
    await app.ctl('answer', { clipboard: `${site.url}/login?na   \n   me=bob` });
    await rightClick('[data-k="address"]');
    const asked = await app.ctl('askedMenu');
    check('a right-click on the address bar asks for the edit menu, with the address selected to copy', asked?.kind === 'text' && asked.id === 'address selected', asked);
    const editMenu = await app.menu('text', asked?.id);
    check('the address bar menu offers Cut, Copy, Paste, Paste and Go and Select All, as Chrome does', ['Cut', 'Copy', 'Paste', 'Paste and Go', 'Select All'].every((label) => editMenu.find((i) => i.label === label)?.enabled), editMenu);
    await app.choose('text', asked.id, 'Paste and Go');
    await waitFor(async () => (await who(b1.id)) === 'Signed in as bob', 8000, 'bob to sign in');
    check('Paste and Go takes a link broken across lines whole, and goes there', true);
    await leaveAddress();
    await app.ctl('answer', {});
    // A field in the rail gets the edit menu too, not the rail's; the rail keeps its own menu.
    await app.choose('space', 'sp-bravo', 'Rename…');
    await app.seen(`Boolean(document.querySelector('[data-k="edit"]'))`, 'the name field to appear', 5000);
    await app.seen(`(() => { const el = document.querySelector('[data-k="edit"]'); if (!el) return false; if (document.activeElement !== el) { el.focus(); el.select(); } return el === document.activeElement && el.selectionEnd > el.selectionStart; })()`, 'the name field to take the cursor, its name selected', 5000);
    await rightClick('[data-k="edit"]');
    const askedName = await app.ctl('askedMenu');
    const nameMenu = await app.menu('text', askedName?.id);
    check("a right-click on a name being edited gives the edit menu, not the rail's", askedName?.kind === 'text' && askedName.id === 'text selected' && nameMenu.find((i) => i.label === 'Copy')?.enabled && !nameMenu.find((i) => i.label === 'Paste')?.enabled && !nameMenu.some((i) => i.label.startsWith('Paste and')), { askedName, nameMenu });
    await app.shell(`document.querySelector('[data-k="edit"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true`);
    await rightClick('aside.rail');
    check('a right-click on the rail itself still gives the rail menu', (await app.ctl('askedMenu'))?.kind === 'rail');
    check('Bravo: signed in as bob', true);
    check("Bravo's page lives in Bravo's partition", (await app.item((i) => i.id === b1.id)).partition === 'persist:space-sp-bravo');
    s = await app.state();
    check('Charlie is still unopened: nothing exists for it', !s.spaces.find((x) => x.id === 'sp-charlie').opened && !s.items.some((i) => i.spaceId === 'sp-charlie'), s.spaces);
    const idchip = await app.shell('document.querySelector(\'[data-k="idchip"]\')?.textContent');
    check('the identity chip names the space you are in', idchip === 'Bravo', idchip);

    /* --- what a site is told about the browser --- */
    // Chromium tells a secure site which browser this is in request headers, and tells a site that
    // asks for them more details. Electron leaves that half-done, and Google's sign-in refuses a
    // browser that says Chrome but doesn't answer like one. The headers must be there, and must say
    // exactly what the page's own script is told.
    await attempt('what a site is told about the browser', async () => {
      const sent = async (id) => JSON.parse(await app.page(id, 'JSON.stringify(window.__sent)'));
      const list = (brands) => brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
      const quoted = (v) => `"${v}"`;
      await app.command({ type: 'new-tab', url: `${site.url}/hints` });
      const hb = await app.activeAt('/hints');
      const told = JSON.parse(await app.page(hb.id, `navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'platformVersion', 'architecture', 'bitness', 'model']).then(JSON.stringify)`));
      const first = await sent(hb.id);
      check('a page load tells a secure site which browser this is, as Chromium does', first.headers['sec-ch-ua'] === list(told.brands) && first.headers['sec-ch-ua-mobile'] === '?0' && first.headers['sec-ch-ua-platform'] === quoted(told.platform), { headers: first.headers, told });
      check('and no more than that until the site asks', !('sec-ch-ua-arch' in first.headers) && !('sec-ch-ua-full-version-list' in first.headers), first.order);
      check('it says Chromium, and does not claim to be Google Chrome or name Electron', /"Chromium"/.test(first.headers['sec-ch-ua']) && !/Google Chrome|Electron|Bulkhead/i.test(first.headers['sec-ch-ua'] + first.headers['user-agent']), first.headers);

      // The page's response asked for details. The next page load carries them.
      await app.command({ type: 'navigate', input: `${site.url}/hints?again` });
      const again = await app.activeAt('/hints?again');
      const second = await sent(again.id);
      const matches = (h) => h['sec-ch-ua-full-version-list'] === list(told.fullVersionList) && h['sec-ch-ua-arch'] === quoted(told.architecture) && h['sec-ch-ua-platform-version'] === quoted(told.platformVersion) && h['sec-ch-ua-bitness'] === quoted(told.bitness) && h['sec-ch-ua-model'] === quoted(told.model);
      check("once a site asks for details, its next page load carries them, the same as the page's own script is told", matches(second.headers), { headers: second.headers, told });
      const block = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-arch', 'sec-ch-ua-platform', 'sec-ch-ua-platform-version', 'sec-ch-ua-model', 'sec-ch-ua-bitness', 'sec-ch-ua-full-version-list', 'upgrade-insecure-requests', 'user-agent'];
      const from = second.order.indexOf('sec-ch-ua');
      check('in the place and order Chrome puts them', from > 0 && second.order.slice(from, from + block.length).join(' ') === block.join(' '), second.order);

      // A script's request to the same site carries them; another site gets only what the page allows.
      const own = JSON.parse(await app.page(again.id, `fetch('/hints.json').then((r) => r.text())`));
      check("a script's request to that site carries them too", matches(own.headers) && own.headers['sec-ch-ua'] === list(told.brands), own.headers);
      const elsewhere = JSON.parse(await app.page(again.id, `fetch('${site.url.replace('127.0.0.1', 'localhost')}/hints.json').then((r) => r.text())`));
      check('another site gets only the detail the page lets through', elsewhere.headers['sec-ch-ua-arch'] === quoted(told.architecture) && !('sec-ch-ua-full-version-list' in elsewhere.headers) && !('sec-ch-ua-platform-version' in elsewhere.headers) && elsewhere.headers['sec-ch-ua'] === list(told.brands), elsewhere.headers);

      // What a site asked for is remembered per space, like everything else about a site.
      await app.click('space-sp-alpha');
      await waitFor(async () => (await app.state()).activeSpace === 'sp-alpha', 5000, 'Alpha to become active');
      await app.command({ type: 'new-tab', url: `${site.url}/hints` });
      const ha = await app.activeAt('/hints');
      const alpha = await sent(ha.id);
      check('what a site asked for in one space is not known in another', alpha.headers['sec-ch-ua'] === list(told.brands) && !('sec-ch-ua-arch' in alpha.headers), alpha.order);

      // Bulkhead watches a page's camera and microphone use from inside the page. A page that
      // checks whether its browser has been altered must find nothing.
      const builtIn = JSON.parse(
        await app.page(
          ha.id,
          `JSON.stringify({ own: Object.getOwnPropertyNames(navigator.mediaDevices), reads: ['getUserMedia', 'getDisplayMedia'].map((n) => Function.prototype.toString.call(navigator.mediaDevices[n])), onPrototype: navigator.mediaDevices.getUserMedia === MediaDevices.prototype.getUserMedia, name: navigator.mediaDevices.getUserMedia.name, extras: Object.getOwnPropertyNames(window).filter((k) => /bulkhead|electron/i.test(k)) })`,
        ),
      );
      check("a page finds nothing of Bulkhead's on its camera and microphone functions", builtIn.own.length === 0 && builtIn.reads.every((r) => /\{\s*\[native code\]\s*\}$/.test(r)) && builtIn.onPrototype && builtIn.name === 'getUserMedia' && builtIn.extras.length === 0, builtIn);

      await app.command({ type: 'close-item', id: ha.id });
      await app.click('space-sp-bravo');
      await waitFor(async () => (await app.state()).activeSpace === 'sp-bravo', 5000, 'Bravo to become active');
      await app.command({ type: 'close-item', id: again.id });
      await app.command({ type: 'select-item', id: b1.id });
    });

    /* --- a site that asks a browser to name itself --- */
    // Google's sign-in host asks a browser to name itself (bare Chrome can trigger account-dependent
    // rrk=46 rejections), while dropping Chromium's compatibility tokens and Client Hints downgraded
    // ServiceLogin to legacy WebLiteSignIn and contradicted navigator.userAgentData (see D35). So to
    // a named host Bulkhead sends its Chromium-derivative User-Agent (Chrome/... Safari/... Bulkhead/...)
    // plus matching Chromium Client Hints, and returns to bare Chrome's for every other site.
    // The test names a host of its own, since it can't be Google's.
    await attempt('a site that asks a browser to name itself', async () => {
      const sent = async (id) => JSON.parse(await app.page(id, 'JSON.stringify(window.__sent)'));
      const script = (id) => app.page(id, 'navigator.userAgent');
      const list = (brands) => brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
      const quoted = (v) => `"${v}"`;
      const failed = async () => (await app.state()).shell.active?.error ?? null;
      const named = site.url.replace('127.0.0.1', NAMED_HOST);
      const OWN = /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10_15_7\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Safari\/537\.36 Bulkhead\/[\w.+-]+( \([\w.+-]+\))?$/;
      const CHROME = /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10_15_7\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/;

      await app.command({ type: 'new-tab', url: `${named}/hints` });
      const tab = await app.activeAt(`${NAMED_HOST}`);
      const told = JSON.parse(await app.page(tab.id, `navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'platformVersion', 'architecture', 'bitness', 'model']).then(JSON.stringify)`));
      const first = await sent(tab.id);
      check("it is told Bulkhead's Chromium-derivative name, in the request and in the page's own script", OWN.test(first.headers['user-agent']) && (await script(tab.id)) === first.headers['user-agent'], first.headers['user-agent']);
      check('with Chromium client hints matching navigator.userAgentData (never claiming Google Chrome)', first.headers['sec-ch-ua'] === list(told.brands) && first.headers['sec-ch-ua-mobile'] === '?0' && first.headers['sec-ch-ua-platform'] === quoted(told.platform) && !/Google Chrome/i.test(first.headers['sec-ch-ua']), { headers: first.headers, told });
      const fetched = JSON.parse(await app.page(tab.id, `fetch('/hints.json').then((r) => r.text())`));
      check("the page's own requests carry the same name and high-entropy hints once asked", fetched.headers['user-agent'] === first.headers['user-agent'] && fetched.headers['sec-ch-ua'] === list(told.brands) && fetched.headers['sec-ch-ua-full-version-list'] === list(told.fullVersionList) && fetched.headers['sec-ch-ua-arch'] === quoted(told.architecture), fetched.headers);

      await app.command({ type: 'navigate', input: `${site.url}/hints?after` });
      const after = await app.activeAt('/hints?after');
      const second = await sent(after.id);
      check("the next site in the same tab is told Chrome's again, hints and all", CHROME.test(second.headers['user-agent']) && (await script(after.id)) === second.headers['user-agent'] && 'sec-ch-ua' in second.headers && site.hits('/hints?after') === 1, { headers: second.headers, hits: site.hits('/hints?after') });

      // A sign-in is reached and left by redirects (with cookies) more often than by a link.
      await app.command({ type: 'navigate', input: `${site.url}/go?cookie=oauth_in%3D1&to=${encodeURIComponent(`${named}/hints?in`)}` });
      const arrived = await app.activeAt('/hints?in');
      const third = await sent(arrived.id);
      check('a redirect to it arrives under the own name with hints, loaded once', OWN.test(third.headers['user-agent']) && (await script(arrived.id)) === third.headers['user-agent'] && third.headers['sec-ch-ua'] === list(told.brands) && third.headers['sec-ch-ua-arch'] === quoted(told.architecture) && site.hits('/hints?in') === 1 && !(await failed()), {
        ua: third.headers['user-agent'],
        secChUa: third.headers['sec-ch-ua'],
        hits: site.hits('/hints?in'),
        error: await failed(),
      });
      await app.command({ type: 'navigate', input: `${named}/go?cookie=oauth_out%3D1&to=${encodeURIComponent(`${site.url}/hints?out`)}` });
      const left = await app.activeAt('/hints?out');
      const fourth = await sent(left.id);
      check("a redirect away from it arrives under Chrome's with hints and prior cookies intact, loaded once", CHROME.test(fourth.headers['user-agent']) && (await script(left.id)) === fourth.headers['user-agent'] && fourth.headers['sec-ch-ua'] === list(told.brands) && /oauth_in=1/.test(fourth.headers.cookie ?? '') && site.hits('/hints?out') === 1 && !(await failed()), {
        ua: fourth.headers['user-agent'],
        cookie: fourth.headers.cookie,
        hits: site.hits('/hints?out'),
        error: await failed(),
      });

      // A 307 POST redirect leaving the named host preserves the POST body and cookies.
      // By design (keepsBody in engine.ts), outgoing() sends Chrome's UA header while inline scripts
      // during load see the tab's Chromium-derivative OWN UA before did-stop-loading restores Chrome's.
      await app.command({ type: 'navigate', input: `${named}/post-form?action=${encodeURIComponent(`${named}/go307?to=${encodeURIComponent(`${site.url}/hints-post`)}`)}` });
      const formTab = await app.activeAt('/post-form');
      await app.page(formTab.id, `document.getElementById('f').submit()`);
      const posted = await app.activeAt('/hints-post');
      const fifth = await sent(posted.id);
      const fifthParseUa = await app.page(posted.id, 'window.__uaAtParse');
      const fifthScriptUa = await script(posted.id);
      check('a 307 POST redirect away from the named host keeps method, body, cookies, Chrome header, own parse-time UA, and Chrome post-load UA', fifth.method === 'POST' && fifth.body === 'state=oauth-ok' && CHROME.test(fifth.headers['user-agent']) && fifth.headers['sec-ch-ua'] === list(told.brands) && /oauth_in=1/.test(fifth.headers.cookie ?? '') && OWN.test(fifthParseUa) && CHROME.test(fifthScriptUa) && !(await failed()), {
        method: fifth.method,
        body: fifth.body,
        ua: fifth.headers['user-agent'],
        parseUa: fifthParseUa,
        scriptUa: fifthScriptUa,
        cookie: fifth.headers.cookie,
      });

      await app.command({ type: 'close-item', id: posted.id });
      await app.command({ type: 'select-item', id: b1.id });
    });

    /* --- the browser's own sign-in box --- */
    // A firewall or a router asks "who are you?" before it sends a page. The box is the browser's:
    // it names the server as the connection knows it, and what's typed goes to that server only.
    await attempt('the sign-in box', async () => {
      const box = async () => (await app.state()).shell.signIn;
      const fill = (password) =>
        app.shell(`(() => { const f = document.querySelector('[data-k="sign-in"]'); f.querySelector('[data-k="sign-in-user"]').value = ${JSON.stringify(site.gate.user)}; f.querySelector('[data-k="sign-in-password"]').value = ${JSON.stringify(password)}; f.requestSubmit(); return true; })()`);
      await app.command({ type: 'new-tab', url: `${site.url}/router` });
      const asked = await waitFor(box, 8000, 'the sign-in box');
      check('a server that asks for a password gets the sign-in box, naming the server and quoting what it says', asked.host === new URL(site.url).host && asked.realm === 'Test router' && !asked.proxy && !asked.retry && !asked.panel, asked);
      check('over plain http it warns that the password would be sent in the clear', asked.insecure === true && (await app.seen(`Boolean(document.querySelector('[data-k="sign-in-insecure"]'))`, 'the warning')));
      const tab = (await app.state()).shell.active;
      const barBottom = await app.seen(`document.querySelector('[data-k="sign-in"]')?.getBoundingClientRect().bottom`, 'the box to be drawn');
      const pageTop = await waitFor(async () => {
        const b = await app.ctl('bounds', { id: tab.id });
        return b.y >= Math.floor(barBottom) ? b.y : null;
      }, 3000, 'the page to make room').catch(() => null);
      check("the box is drawn in the window's own frame, above the page, with the cursor in it", pageTop !== null && (await app.seen(`document.activeElement?.dataset.k === 'sign-in-user'`, 'the cursor').catch(() => false)), { barBottom, pageTop });

      // Cancel: the server's own "sign-in needed" page shows.
      await app.click('sign-in-cancel');
      await waitFor(async () => (await box()) === null && !(await app.state()).shell.active.loading, 8000, 'the box to go');
      check("Cancel shows the server's own answer", (await app.page(tab.id, 'document.title')) === 'Sign-in needed', await app.page(tab.id, 'document.title'));

      // A wrong password is asked for again; the right one loads the page.
      await app.command({ type: 'reload' });
      await waitFor(box, 8000, 'the sign-in box after a reload');
      await fill('not-the-password');
      const again = await waitFor(async () => {
        const b = await box();
        return b?.retry ? b : null;
      }, 8000, 'the server to ask again');
      check('a wrong password is asked for again, and the box says it was not accepted', again.retry === true && (await app.seen(`Boolean(document.querySelector('[data-k="sign-in-retry"]'))`, 'the note')));
      await fill(site.gate.password);
      const inside = await app.activeAt('/router');
      check('the right one loads the page, and the box goes', (await app.page(inside.id, 'document.title')) === 'Router' && (await box()) === null, await app.page(inside.id, 'document.title'));
      check('what was typed is not in the log', !appLog().includes(site.gate.password) && !appLog().includes('not-the-password'));

      // What a page asks of its own site may raise the box, and it waits there once the page has
      // finished loading.
      await app.command({ type: 'navigate', input: `${site.url}/embeds-own` });
      const own = await app.activeAt('/embeds-own');
      const ownBox = await waitFor(box, 8000, "the box for the page's own request");
      await sleep(600);
      const waiting = await box();
      check('what a page asks of its own site can raise the box, and it waits after the page has loaded', ownBox.realm === 'Vault' && waiting?.realm === 'Vault' && (await app.page(own.id, 'document.title')) === 'Own', { ownBox, waiting });
      await app.click('sign-in-cancel');
      await waitFor(async () => (await app.page(own.id, 'document.title')) === 'vault 401', 5000, 'the request to be refused').catch(() => {});
      check('Cancel there lets the request fail and leaves the page as it was', (await box()) === null && (await app.page(own.id, 'document.title')) === 'vault 401', await app.page(own.id, 'document.title'));

      // A picture or a frame from another site that asks for a password can't raise the box over
      // this page. Chromium drops the picture's request itself; the frame's is refused here.
      await app.command({ type: 'navigate', input: `${site.url}/embeds-gated` });
      const emb = await app.activeAt('/embeds-gated');
      await waitFor(() => app.page(emb.id, 'document.getElementById("g").complete'), 8000, 'the picture to give up');
      const refusedFrame = await waitFor(() => /asked for a password from inside a page of 127\.0\.0\.1(:\d+)?: the sign-in box wasn't shown/.test(appLog()), 5000, 'the frame to be refused').catch(() => false);
      await sleep(300);
      check("a picture or a frame from another site that asks for a password doesn't raise the box", (await box()) === null && refusedFrame === true && (await app.page(emb.id, 'document.getElementById("g").naturalWidth')) === 0, { box: await box(), refusedFrame });
      await app.command({ type: 'close-item', id: emb.id });
      await app.command({ type: 'select-item', id: b1.id });
    });

    /* --- a certificate the Mac doesn't trust --- */
    // Most firewalls and routers answer on their own address with a certificate they made
    // themselves. Such a page is refused, the window says what is wrong, and "Open Anyway"
    // accepts that one certificate, from that one server, in that one space.
    await attempt('a certificate that is not trusted', async () => {
      secure = await startSecureSite(path.join(env.dir, 'cert'));
      const address = `https://localhost:${secure.port}/`;
      const server = `localhost:${secure.port}`;
      const front = async () => (await app.state()).shell.active;
      const refused = () =>
        waitFor(async () => {
          const a = await front();
          return a?.error && a.certificate && !a.loading ? a : null;
        }, 8000, 'the page to be refused');
      const opened = () =>
        waitFor(async () => {
          const a = await front();
          return a && !a.error && !a.loading && a.url === address && a.title === 'Self-signed ok' ? a : null;
        }, 8000, 'the page to open');
      const savedFor = (space) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(env.userData, 'state.json'), 'utf8')).certificates?.[space]?.[server] ?? null;
        } catch {
          return null;
        }
      };

      await app.command({ type: 'new-tab', url: address });
      const first = await refused();
      await sleep(300);
      const panel = await app.shell(`document.querySelector('[data-k="cert-error"]')?.textContent ?? ''`);
      check("a site whose certificate the Mac can't check is refused, and the window says what is wrong and shows the certificate", first.certificate.server === server && first.certificate.problem === 'was made by the server itself, not issued by anyone this Mac trusts' && first.certificate.fingerprint === secure.fingerprint() && panel.includes(secure.fingerprint()) && first.unverified === false, { certificate: first.certificate, expected: secure.fingerprint() });
      check('Open Anyway is offered for a fault of that kind', first.certificate.canOpen === true && (await app.shell(`Boolean(document.querySelector('[data-k="cert-open"]'))`)) === true);

      // Asked, and answered no: nothing changes.
      await app.ctl('answer', { confirm: false });
      await app.click('cert-open');
      await sleep(500);
      check('answering no to the question leaves the page refused and nothing accepted', Boolean((await front()).certificate) && savedFor('sp-bravo') === null);

      // Answered yes: the page opens, marked, and what it asks of its own server arrives.
      await app.ctl('answer', { confirm: true });
      await app.click('cert-open');
      const inside = await opened();
      check('Open Anyway loads the page, and what the page asks of the same server arrives too', inside.title === 'Self-signed ok', inside.title);
      check('the address row says Not verified for as long as the page is there', inside.unverified === true && (await app.seen(`document.querySelector('[data-k="unverified"]')?.textContent === 'Not verified'`, 'the mark').catch(() => false)) === true);
      await sleep(700);
      const icon = (await app.state()).shell.tabs.find((t) => t.id === inside.id)?.favicon ?? null;
      check("a request to that server that comes from no page isn't covered: the tab's icon is never fetched", icon === null && secure.asked('/favicon.ico') === 0 && secure.asked('/data') >= 1, { icon: icon ? 'an icon' : null, asked: secure.asked('/favicon.ico') });
      const kept = await waitFor(() => savedFor('sp-bravo'), 5000, 'the exception to be saved').catch(() => null);
      check('the exception is saved for that server in that space, by its certificate', kept?.fingerprint?.startsWith('sha256/') === true && savedFor('sp-alpha') === null, kept);

      // It doesn't reach another space, and it doesn't cover the server's content in another site's page.
      await app.command({ type: 'select-item', id: a1.id });
      await app.command({ type: 'new-tab', url: address });
      const elsewhere = await refused();
      check("the same server is still refused in another space", elsewhere.certificate.canOpen === true && elsewhere.certificate.changed === false);
      await app.command({ type: 'close-item', id: elsewhere.id });
      await app.command({ type: 'select-item', id: inside.id });
      await app.command({ type: 'new-tab', url: `${site.url}/embeds-secure?port=${secure.port}` });
      const emb = await app.activeAt('/embeds-secure');
      await waitFor(() => app.page(emb.id, 'document.getElementById("g").complete'), 8000, 'the picture to give up');
      check("a picture from that server inside another site's page is still refused", (await app.page(emb.id, 'document.getElementById("g").naturalWidth')) === 0);
      await app.command({ type: 'close-item', id: emb.id });
      await app.command({ type: 'select-item', id: inside.id });

      // The server shows a different certificate: refused again, and the window says it changed.
      await secure.change();
      await app.command({ type: 'reload' });
      const other = await refused();
      check('a different certificate from the same server is refused, and the window says it is not the one accepted before', other.certificate.changed === true && other.certificate.fingerprint === secure.fingerprint() && (await app.seen(`Boolean(document.querySelector('[data-k="cert-changed"]'))`, 'the note').catch(() => false)) === true, other.certificate);
      await app.click('cert-open');
      await opened();

      // The mark in the address row shows the certificate and takes the exception back.
      const menu = (await app.menu('certificate')).map((i) => i.label);
      check('the mark opens the certificate, and the way to stop accepting it', menu.includes('Accepted in Bravo only') && menu.some((l) => l.startsWith('Fingerprint ') && l.includes(secure.fingerprint().slice(0, 20))) && menu.includes(`Stop Opening ${server} Anyway`), menu);
      await app.choose('certificate', null, `Stop Opening ${server} Anyway`);
      const again = await refused();
      check('taking it back refuses the page at once and forgets the exception', again.certificate.changed === false && again.unverified === false && (await waitFor(() => savedFor('sp-bravo') === null, 5000, 'the exception to go').catch(() => false)) === true);

      // Accepted once more, to see after the restart that it is remembered.
      await app.click('cert-open');
      await opened();
      await waitFor(() => savedFor('sp-bravo'), 5000, 'the exception to be saved again').catch(() => null);
      await app.ctl('answer', {});
      await app.command({ type: 'close-item', id: inside.id });

      // A site that only allows connections that can be checked (a name Chromium ships knowing,
      // pointed at this Mac for the test) gets no Open Anyway.
      await app.command({ type: 'new-tab', url: `https://hsts-check.dev:${secure.port}/` });
      const strict = await refused();
      await sleep(300);
      check('a site that only allows checked connections is refused with no way round', strict.certificate.canOpen === false && /only allows connections that can be checked/.test(strict.certificate.closed ?? '') && (await app.shell(`Boolean(document.querySelector('[data-k="cert-open"]'))`)) === false, strict.certificate);
      check("for a site that doesn't, the question ended inside Chromium and never went out", !/asking whether .* only allows checked connections/.test(appLog()), appLog().split('\n').filter((l) => /asking whether/.test(l)).slice(-3));
      check('that answer came from Chromium, which knows the site, and not from giving up on asking', new RegExp(`${STRICT_HOST.replace('.', '\\.')} only allows connections that can be checked`).test(appLog()) && !/no answer on whether/.test(appLog()), appLog().split('\n').filter((l) => /checked connections|can be checked/.test(l)).slice(-3));
      await app.command({ type: 'close-item', id: strict.id });
      await app.command({ type: 'select-item', id: b1.id });
    });

    /* --- find in page --- */
    await attempt('find in page', async () => {
      const found = async () => (await app.state()).shell.find;
      const typeFind = (text) => app.shell(`(() => { const el = document.querySelector('[data-k="find-input"]'); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const count = () => app.shell(`document.querySelector('[data-k="find-count"]')?.textContent ?? null`);
      await app.command({ type: 'new-tab', url: `${site.url}/needles` });
      const hay = await app.activeAt('/needles');
      await app.command({ type: 'find' });
      check('Find in Page opens a bar with the cursor in it', (await app.seen(`document.activeElement?.dataset.k === 'find-input'`, 'the find bar to take the cursor').catch(() => false)) === true);
      await typeFind('needle');
      const first = await waitFor(async () => {
        const f = await found();
        return f && f.total > 0 && f.current > 0 ? f : null;
      }, 5000, 'the matches');
      check('it counts the matches, whatever their case, and marks the first', first.total === 3 && first.current === 1 && (await waitFor(async () => (await count()) === '1 of 3', 3000, 'the count').catch(() => false)), { first, shown: await count() });
      // Return goes to the next match, the up button to the one before, and the end wraps round.
      await app.shell(`document.querySelector('[data-k="find-input"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) || true`);
      const second = await waitFor(async () => ((await found())?.current === 2 ? found() : null), 5000, 'the second match').catch(() => found());
      await app.click('find-prev');
      const back = await waitFor(async () => ((await found())?.current === 1 ? found() : null), 5000, 'the first match again').catch(() => found());
      await app.click('find-prev');
      const wrapped = await waitFor(async () => ((await found())?.current === 3 ? found() : null), 5000, 'the last match').catch(() => found());
      check('Return and the arrows step through the matches, round the end', second?.current === 2 && back?.current === 1 && wrapped?.current === 3, { second, back, wrapped });
      await typeFind('zebra');
      check('something that is not there says so', (await waitFor(async () => (await count()) === 'No matches', 5000, 'no matches').catch(() => false)) === true, await count());
      // Going to another tab closes the bar; Done gives the keyboard back to the page.
      await typeFind('needle');
      await app.click('find-done');
      await waitFor(async () => (await found()) === null, 3000, 'the bar to close');
      check('Done closes the bar', (await app.seen(`!document.querySelector('[data-k="find"]')`, 'the bar to go').catch(() => false)) === true);
      await app.command({ type: 'close-item', id: hay.id });
      await app.command({ type: 'select-item', id: b1.id });
    });

    /* --- downloads --- */
    // A download goes straight into its space's own folder, under a name nothing there has.
    await attempt('downloads', async () => {
      const folder = path.join(env.dir, 'downloads', 'alpha');
      await app.command({ type: 'select-item', id: a1.id });
      await app.command({ type: 'new-tab', url: `${site.url}/p1` });
      const from = await app.activeAt('/p1');
      check('before the first download there is no downloads button', (await app.state()).shell.downloads === null && (await app.shell(`Boolean(document.querySelector('[data-k="downloads"]'))`)) === false);
      const fetchNotes = async (name) => {
        await app.page(from.id, 'location.href = "/notes"; true');
        return waitFor(() => fs.existsSync(path.join(folder, name)) && fs.readFileSync(path.join(folder, name), 'utf8') === 'notes from the test site\n', 8000, `${name} to arrive`);
      };
      await fetchNotes('notes.txt');
      const done = await waitFor(async () => {
        const st = await app.state();
        return st.shell.canOpenDownload ? st.shell : null;
      }, 5000, 'the notice');
      check("a download is saved straight into its space's own folder, and the notice offers to open it", done.notice === `Downloaded notes.txt to ${folder.replace(os.homedir(), '~')}.` && done.downloads.count === 1 && done.downloads.active === 0, { notice: done.notice, downloads: done.downloads });
      await fetchNotes('notes (1).txt');
      await waitFor(async () => {
        const d = (await app.state()).shell.downloads;
        return d && d.count === 2 && d.active === 0 ? d : null;
      }, 5000, 'second download to finish');
      check('a second file of the same name is saved beside the first, not over it', fs.readdirSync(folder).filter((f) => f.startsWith('notes')).sort().join() === 'notes (1).txt,notes.txt', fs.readdirSync(folder));
      const menu = await app.menu('downloads');
      const labels = menu.map((i) => i.label);
      check('the downloads button lists them newest first, with the folder and Clear List', (await app.shell(`Boolean(document.querySelector('[data-k="downloads"]'))`)) && labels[0] === 'notes (1).txt · 25 bytes' && labels[1] === 'notes.txt · 25 bytes' && labels.includes('Show Alpha’s Folder') && labels.includes('Clear List'), labels);
      let quarantine = '';
      try {
        quarantine = execFileSync('xattr', ['-p', 'com.apple.quarantine', path.join(folder, 'notes.txt')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      } catch {}
      const marked = 'a downloaded file is marked as from the internet, so macOS checks an app or a script before it first runs';
      if (process.platform === 'darwin') check(marked, /^0081;[0-9a-f]{8};Bulkhead;/.test(quarantine), quarantine || 'no mark');
      else skip(marked, 'the mark is macOS\'s own');
      await app.choose('downloads', null, 'Clear List');
      check('Clear List empties it, and the button goes', (await waitFor(async () => (await app.state()).shell.downloads === null, 3000, 'the list to clear').catch(() => false)) === true);
      await app.command({ type: 'dismiss-notice' });
      await app.command({ type: 'close-item', id: from.id });
      await app.command({ type: 'select-item', id: b1.id });
    });

    /* --- the extension in every opened space, and the shared lock --- */
    await attempt('the extension loads in both opened spaces under its key-derived ID', async () => {
      await waitFor(() => hostMsgs().filter((m) => m.ack === env.id && m.originSeen === env.origin).length >= 2, 20000, 'both spaces to reach the native host');
      check('the extension reaches its native host from both opened spaces, with its real origin', hostMsgs().every((m) => m._origin === env.origin));
    });
    const msgs = hostMsgs();
    const count = (pred) => msgs.filter(pred).length;
    check('sendNativeMessage with a callback and as a promise', count((m) => m.oneshotReply && m.oneshotReply.oneshot === env.id && m.err === null) >= 2 && count((m) => m.promiseReply && m.promiseReply.promiseStyle === env.id) >= 2);
    check("a forbidden and a missing host give Chrome's own errors", count((m) => m.errorFor === 'com.bulkhead.forbidden' && /forbidden/.test(m.message)) >= 2 && count((m) => m.errorFor === 'com.bulkhead.missing' && /not found/.test(m.message)) >= 2);
    await attempt('window focus reaches the extension', async () => {
      await waitFor(() => hostMsgs().filter((m) => m.focusEvent === 1 || m.focusEvent === -1).length >= 2, 8000, 'windows.onFocusChanged');
      check('windows.onFocusChanged is delivered in both spaces', true);
    });
    const lockOf = async (space) => {
      if ((await app.state()).activeSpace !== space) await app.command({ type: 'select-space', id: space });
      return waitFor(async () => (await app.state()).shell.actions[0], 8000, `the toolbar button in ${space}`);
    };
    await attempt('the toolbar button', async () => {
      const act = await waitFor(async () => {
        const x = (await app.state()).shell.actions[0];
        return x && x.lock ? x : null;
      }, 10000, "the extension's toolbar button");
      check("the extension's toolbar button shows in the shell, with its icon and badge", act.icon?.startsWith('data:image/png') && act.badge === 'ok' && act.hasPopup, { badge: act.badge, lock: act.lock });
      const drawn = await app.shell(`Boolean(document.querySelector('[data-k="action-${env.id}"] img'))`);
      check('the shell draws the button', drawn);
      check('both spaces start locked, from the one app', (await lockOf('sp-alpha')).lock === 'locked' && (await lockOf('sp-bravo')).lock === 'locked');
      fs.writeFileSync(env.lock, 'unlocked'); // one unlock of the "app"
      await waitFor(async () => (await lockOf('sp-bravo')).lock === 'unlocked', 8000, 'Bravo to unlock');
      await waitFor(async () => (await lockOf('sp-alpha')).lock === 'unlocked', 8000, 'Alpha to unlock');
      check('one unlock of the app unlocks the extension in every open space (the shared lock)', true);
      fs.writeFileSync(env.lock, 'locked');
      await waitFor(async () => (await lockOf('sp-alpha')).lock === 'locked', 8000, 'Alpha to lock');
      await waitFor(async () => (await lockOf('sp-bravo')).lock === 'locked', 8000, 'Bravo to lock');
      check('locking the app locks every open space', true);
    });

    /* --- issue #8: extension options/settings page & chrome.tabs.create / openOptionsPage --- */
    await attempt('extension options and chrome.tabs.create open real tabs inside the active space', async () => {
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      const act = (await app.state()).shell.actions[0];
      check('extension action reports hasOptions when options_page is declared', Boolean(act?.hasOptions), act);
      await app.command({ type: 'extension-options', extensionId: env.id });
      const optTab = await app.item((i) => i.spaceId === 'sp-alpha' && i.url === `${env.origin}page.html`, 8000, 'extension options tab');
      await waitFor(async () => (await app.page(optTab.id, 'document.readyState')) === 'complete', 5000, 'options tab to load');
      check('extension options page opens as a real tab in the active space partition', optTab.partition === 'persist:space-sp-alpha', optTab);
      await waitFor(() => hostMsgs().some((m) => m.pageAck === env.id), 8000, 'extension options page native messaging');
      check('extension options page connects to native messaging host', true);

      // Inside the real Electron 45 extension world, chrome.runtime.openOptionsPage() resolves
      // cleanly and focuses the existing tab instead of rejecting or duplicating.
      const beforeCount = (await app.state()).shell.tabs.length;
      const optsResult = await app.page(optTab.id, `chrome.runtime.openOptionsPage().then(() => 'ok', (e) => 'err:' + e.message)`);
      check('chrome.runtime.openOptionsPage() resolves in Electron 45 without error', optsResult === 'ok', optsResult);
      check('openOptionsPage focuses the existing options tab without duplicating', (await app.state()).shell.tabs.length === beforeCount);

      // chrome.tabs.create({ url }) opens a same-origin extension tab in sp-alpha, and chrome.tabs.remove closes it.
      const created = await app.page(optTab.id, `chrome.tabs.create({ url: 'menu.html', active: true })`);
      check('chrome.tabs.create returns a Tab object with a valid id', Boolean(created && typeof created.id === 'number' && created.id > 0), created);
      const menuTab = await app.item((i) => i.spaceId === 'sp-alpha' && i.url === `${env.origin}menu.html`, 8000, 'chrome.tabs.create tab');
      check('chrome.tabs.create opens inside the calling extension space partition', menuTab.partition === 'persist:space-sp-alpha', menuTab);
      await app.page(optTab.id, `chrome.tabs.remove(${created.id})`);
      await waitFor(async () => !(await app.state()).items.some((i) => i.id === menuTab.id), 5000, 'tabs.remove to close tab');
      check('chrome.tabs.remove closes the extension-opened tab cleanly', true);

      await app.command({ type: 'close-item', id: optTab.id });
    });

    /* --- issue #9: Privacy Lock concealment, click-blocking, permission/popup/dialog suppression, deliberate unlock, zero-reload restore --- */
    await attempt('Privacy Lock hides non-exempt spaces, popups, permissions, and dialogs, blocks switches, and restores without reload', async () => {
      await app.command({ type: 'set-space-privacy-exempt', id: 'sp-alpha', exempt: true });
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      // Open a page in Bravo that also spawns a sized sign-in popup window (M365 path).
      await app.command({ type: 'new-tab', url: `${site.url}/opener` });
      const bravoOpener = await app.activeAt('/opener');
      // Bravo uses `aggressive` tab lifecycle under a fast E2E clock: keep this tab awake so we
      // can actively inject permission/popup/alert calls from it while Privacy Lock is engaged.
      await app.command({ type: 'keep-awake', id: bravoOpener.id, on: true });
      await app.page(bravoOpener.id, 'window.__plockSurvives = "intact"');
      await app.ctl('evalItem', { id: bravoOpener.id, js: 'document.getElementById("pop").click()', gesture: true });
      await waitFor(async () => (await app.ctl('visibleWindows')).length >= 2, 8000, 'Bravo sized popup window to appear');
      check('Bravo sized popup window is visible before Privacy Lock', (await app.ctl('visibleWindows')).length === 2);

      // Clear autoAnswer.permission so any unblocked native permission sheet would hang/show!
      await app.ctl('answer', { permission: null });
      try {
        await app.command({ type: 'privacy-lock', keepCurrent: false });
        await waitFor(async () => Boolean((await app.state()).shell.privacyLock?.active), 5000, 'Privacy Lock to engage');
        const lockedState = await app.state();
        check('Privacy Lock switches off non-exempt Bravo onto exempt Alpha', lockedState.activeSpace === 'sp-alpha' && lockedState.shell.privacyLock?.hiddenCount === 2, lockedState.shell.privacyLock);

        // Verify Bravo's sized popup window is immediately hidden (only main window remains visible).
        const winsWhileLocked = await app.ctl('visibleWindows');
        check('Privacy Lock hides existing sized popup windows of locked spaces', winsWhileLocked.length === 1 && /Privacy Lock/.test(winsWhileLocked[0].title), winsWhileLocked);

        const domCheck = await app.seen(`(() => {
          const hasBar = Boolean(document.querySelector('[data-k="privacy-lock-bar"]'));
          if (!hasBar) return null;
          const text = document.body.innerText;
          return {
            hasBar,
            hasPill: Boolean(document.querySelector('[data-k="privacy-lock-pill"]')),
            hasSummary: Boolean(document.querySelector('[data-k="rail-locked-summary"]')),
            leaksBravo: /\\bBravo\\b/.test(text),
            leaksCharlie: /\\bCharlie\\b/.test(text),
            showsAlpha: /\\bAlpha\\b/.test(text),
          };
        })()`, 'Privacy Lock DOM');
        check('Privacy Lock UI hides Bravo and Charlie from DOM while keeping exempt Alpha visible', domCheck.hasBar && domCheck.hasPill && domCheck.hasSummary && domCheck.showsAlpha && !domCheck.leaksBravo && !domCheck.leaksCharlie, domCheck);

        // #1 Regression: Notification.requestPermission() from locked Bravo is silently denied (no native sheet!).
        const permResult = await app.page(bravoOpener.id, 'Notification.requestPermission()');
        check('permission prompt from locked space is suppressed and denied without raising a sheet', permResult === 'denied', permResult);

        // #2 Regression: window.open() for a new sized popup from locked Bravo is denied while locked.
        await app.page(bravoOpener.id, `window.__blockedPop = window.open(${JSON.stringify(`${site.url}/popup`)}, 'blocked', 'width=420,height=320')`);
        await new Promise((r) => setTimeout(r, 200));
        const winsAfterOpen = await app.ctl('visibleWindows');
        check('new sized popup window from locked space is blocked while Privacy Lock is active', winsAfterOpen.length === 1, winsAfterOpen);

        // #6 Regression: alert() / confirm() from locked Bravo is suppressed immediately without hanging or showing a sheet.
        const dialogResult = await app.page(bravoOpener.id, '(() => { alert("secret bravo alert"); const c = confirm("secret bravo confirm"); return { ok: true, c }; })()');
        check('alert() and confirm() from locked space are suppressed without showing native dialogs', dialogResult?.ok === true && dialogResult?.c === false, dialogResult);

        // Selecting locked Bravo is blocked.
        await app.command({ type: 'select-space', id: 'sp-bravo' });
        check('switching to a locked space is blocked while Privacy Lock is active', (await app.state()).activeSpace === 'sp-alpha');

        // Cancelling unlock keeps Privacy Lock engaged.
        await app.ctl('answer', { confirm: false });
        await app.command({ type: 'privacy-unlock' });
        check('cancelling unlock keeps Privacy Lock active', Boolean((await app.state()).shell.privacyLock?.active));

        // Confirming unlock restores Bravo, its live page state, AND its hidden popup window without reloading.
        await app.ctl('answer', { confirm: true });
        await app.command({ type: 'privacy-unlock' });
        await waitFor(async () => (await app.state()).shell.privacyLock === null, 5000, 'Privacy Lock to unlock');
        check('unlocking restores the previous active space (Bravo)', (await app.state()).activeSpace === 'sp-bravo');
        const marker = await app.page(bravoOpener.id, 'window.__plockSurvives');
        check('unlocking restores hidden tabs without reloading (JS state intact)', marker === 'intact', marker);
        await waitFor(async () => (await app.ctl('visibleWindows')).length === 2, 5000, 'Bravo popup window to restore');
        check('unlocking restores hidden popup windows of previously locked spaces', (await app.ctl('visibleWindows')).length === 2);
      } finally {
        await app.ctl('answer', { confirm: true });
        if ((await app.state()).shell.privacyLock) {
          await app.command({ type: 'privacy-unlock' });
          await waitFor(async () => (await app.state()).shell.privacyLock === null, 5000, 'Privacy Lock cleanup unlock').catch(() => {});
        }
        await app.page(bravoOpener.id, 'window.__popup && window.__popup.close()').catch(() => {});
        await waitFor(async () => (await app.ctl('visibleWindows')).length === 1, 5000, 'Bravo popup to close').catch(() => {});
        await app.command({ type: 'close-item', id: bravoOpener.id });
        await app.command({ type: 'set-space-privacy-exempt', id: 'sp-alpha', exempt: false });
        await app.command({ type: 'select-space', id: 'sp-alpha' });
      }
    });

    await attempt('Privacy Lock conceals incognito companion popups, permissions, and dialogs of locked spaces', async () => {
      await app.command({ type: 'set-space-privacy-exempt', id: 'sp-bravo', exempt: true });
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.command({ type: 'companion-open', id: 'cg-scratch' });
      const scratch = await app.item((i) => i.kind === 'companion' && i.partition === 'persist:space-sp-alpha.cg.cg-scratch' && i.state === 'awake', 8000, 'Alpha incognito companion');
      await waitFor(async () => (await app.page(scratch.id, 'document.readyState')) === 'complete', 5000, 'Alpha incognito companion to load');
      await app.page(scratch.id, 'window.__scratchSurvives = "intact"');
      await app.ctl('evalItem', { id: scratch.id, js: `window.__cPop = window.open(${JSON.stringify(`${site.url}/popup`)}, 'cpop', 'width=380,height=280'); true`, gesture: true });
      await waitFor(async () => (await app.ctl('visibleWindows')).length >= 2, 8000, 'incognito companion popup window to appear');
      check('incognito companion sized popup is visible before Privacy Lock', (await app.ctl('visibleWindows')).length === 2);

      await app.ctl('answer', { permission: null });
      try {
        await app.command({ type: 'privacy-lock', keepCurrent: false });
        await waitFor(async () => Boolean((await app.state()).shell.privacyLock?.active), 5000, 'Privacy Lock to engage (incognito companion)');
        check('Privacy Lock switches off locked Alpha onto exempt Bravo', (await app.state()).activeSpace === 'sp-bravo');

        const winsLocked = await app.ctl('visibleWindows');
        check('Privacy Lock hides pre-existing popup window of a locked incognito companion', winsLocked.length === 1 && /Privacy Lock/.test(winsLocked[0].title), winsLocked);

        // No-gesture window.open from locked incognito companion must be denied.
        await app.page(scratch.id, `window.__cBlocked = window.open(${JSON.stringify(`${site.url}/popup`)}, 'cblocked', 'width=380,height=280')`);
        await new Promise((r) => setTimeout(r, 200));
        const winsAfter = await app.ctl('visibleWindows');
        check('new sized popup from locked incognito companion is blocked while locked', winsAfter.length === 1, winsAfter);

        // alert() / confirm() from locked incognito companion must be suppressed without raising a sheet.
        const dlg = await app.page(scratch.id, '(() => { alert("LOCKED-COMPANION-ALERT"); const c = confirm("LOCKED-COMPANION-CONFIRM"); return { ok: true, c }; })()');
        check('alert() and confirm() from locked incognito companion are suppressed without sheets', dlg?.ok === true && dlg?.c === false, dlg);

        // Permission request from locked incognito companion must be denied without raising a sheet.
        const perm = await app.page(scratch.id, 'Notification.requestPermission()');
        check('permission request from locked incognito companion is denied without sheet', perm === 'denied', perm);

        // Unlocking restores the incognito companion popup and page state without reload.
        await app.ctl('answer', { confirm: true });
        await app.command({ type: 'privacy-unlock' });
        await waitFor(async () => (await app.state()).shell.privacyLock === null, 5000, 'Privacy Lock to unlock (incognito companion)');
        await waitFor(async () => (await app.ctl('visibleWindows')).length === 2, 5000, 'incognito companion popup to restore');
        check('unlocking restores hidden incognito companion popup without reload', (await app.ctl('visibleWindows')).length === 2 && (await app.page(scratch.id, 'window.__scratchSurvives')) === 'intact');
      } finally {
        await app.ctl('answer', { confirm: true });
        if ((await app.state()).shell.privacyLock) {
          await app.command({ type: 'privacy-unlock' });
          await waitFor(async () => (await app.state()).shell.privacyLock === null, 5000, 'incognito companion cleanup unlock').catch(() => {});
        }
        await app.page(scratch.id, 'window.__cPop && window.__cPop.close()').catch(() => {});
        await waitFor(async () => (await app.ctl('visibleWindows')).length === 1, 5000, 'incognito companion popup to close').catch(() => {});
        await app.command({ type: 'companion-close' }).catch(() => {});
        await app.command({ type: 'set-space-privacy-exempt', id: 'sp-bravo', exempt: false });
        await app.command({ type: 'select-space', id: 'sp-alpha' });
      }
    });

    await attempt('Privacy Lock dismisses an already-open permission sheet without remembering denial (R4-1)', async () => {
      await app.command({ type: 'set-space-privacy-exempt', id: 'sp-bravo', exempt: true });
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.command({ type: 'new-tab', url: `${site.url}/p1` });
      const alphaPerm = await app.activeAt('/p1');
      await app.command({ type: 'keep-awake', id: alphaPerm.id, on: true });
      await app.ctl('answer', { permission: null });
      try {
        // Trigger a real native macOS permission sheet on Alpha BEFORE engaging Privacy Lock.
        await app.ctl('evalItem', { id: alphaPerm.id, js: 'window.__r4Perm = null; Notification.requestPermission().then((r) => { window.__r4Perm = r; }); true', gesture: true });
        await new Promise((r) => setTimeout(r, 400));
        check('permission sheet is open and pending before Privacy Lock engages', (await app.page(alphaPerm.id, 'window.__r4Perm')) === null);

        // Engage Privacy Lock: the already-open sheet MUST be aborted/dismissed and resolve to 'denied'.
        await app.command({ type: 'privacy-lock', keepCurrent: false });
        await waitFor(async () => Boolean((await app.state()).shell.privacyLock?.active), 5000, 'Privacy Lock to engage (R4-1)');
        await waitFor(async () => (await app.page(alphaPerm.id, 'window.__r4Perm')) !== null, 5000, 'pending permission sheet to dismiss on lock');
        const resolved = await app.page(alphaPerm.id, 'window.__r4Perm');
        const wins = await app.ctl('visibleWindows');
        check('engaging Privacy Lock dismisses open permission sheet and resolves denied with no extra window', resolved === 'denied' && wins.length === 1, { resolved, wins });

        // Unlock and verify the aborted prompt was NOT remembered as a permanent denial in state or memory.
        await app.ctl('answer', { confirm: true });
        await app.command({ type: 'privacy-unlock' });
        await waitFor(async () => (await app.state()).shell.privacyLock === null, 5000, 'Privacy Lock to unlock (R4-1)');
        await app.ctl('answer', { permission: true });
        const afterUnlock = await app.ctl('evalItem', { id: alphaPerm.id, js: 'Notification.requestPermission()', gesture: true });
        const savedState = JSON.parse(fs.readFileSync(path.join(env.userData, 'state.json'), 'utf8'));
        const savedPerm = savedState.permissions?.['sp-alpha']?.[site.url]?.notifications;
        check('dismissed permission sheet was not persisted as a remembered denial', afterUnlock === 'granted' && savedPerm === undefined, { afterUnlock, savedPerm });
      } finally {
        await app.ctl('answer', { confirm: true, permission: null });
        if ((await app.state()).shell.privacyLock) {
          await app.command({ type: 'privacy-unlock' });
          await waitFor(async () => (await app.state()).shell.privacyLock === null, 5000, 'R4-1 cleanup unlock').catch(() => {});
        }
        await app.command({ type: 'close-item', id: alphaPerm.id });
        await app.command({ type: 'set-space-privacy-exempt', id: 'sp-bravo', exempt: false });
        await app.command({ type: 'select-space', id: 'sp-alpha' });
      }
    });

    /* --- new tabs and popups opened by a page --- */
    await app.command({ type: 'select-space', id: 'sp-alpha' });
    await app.command({ type: 'new-tab', url: `${site.url}/opener` });
    const opener = await app.activeAt('/opener');
    await attempt('a link that asks for a new tab', async () => {
      await app.page(opener.id, 'document.getElementById("blank").click()');
      const child = await app.item((i) => i.url.includes('/child') && i.state === 'awake', 8000, 'the new tab');
      // The page starts at about:blank and then loads what it was opened for.
      await waitFor(async () => (await app.page(child.id, 'location.pathname + " " + document.readyState')) === '/child complete', 5000, 'the new tab to load');
      check('a target=_blank link opens a tab in the same space, next to its opener', child.spaceId === 'sp-alpha' && child.partition === 'persist:space-sp-alpha', child);
      const kept = [await app.page(child.id, 'document.getElementById("opener").textContent'), await who(child.id)];
      check('the new tab keeps its opener and its identity', kept[0] === 'has opener' && kept[1] === 'Signed in as alice', kept);
      const tabs = (await app.state()).shell.tabs.map((t) => t.title);
      check('the new tab sits right after the tab that opened it', tabs.indexOf('Child') === tabs.indexOf('Opener') + 1, tabs);
      await app.command({ type: 'close-item', id: child.id });
    });
    await attempt('a sign-in popup', async () => {
      await app.command({ type: 'select-item', id: opener.id });
      await app.ctl('evalItem', { id: opener.id, js: 'document.getElementById("pop").click()', gesture: true });
      await waitFor(() => hostMsgs().some((m) => m.filledPath === '/popup' && m.value === 'demo-user'), 10000, 'a fill to reach the popup');
      const m = hostMsgs();
      check('a sign-in popup is a tab to the extension: navigation events, and a fill that lands', m.some((x) => x.webnav === 'onCommitted' && x.path === '/popup' && x.frameId === 0) && m.some((x) => x.created && x.path === '/popup'));
      check('webNavigation covers the page and its iframe, with the IDs content scripts are told', m.some((x) => x.webnav === 'onCompleted' && x.path === '/frame' && x.frameId > 0 && x.parentFrameId === 0) && m.filter((x) => x.csPath).every((c) => m.some((x) => x.webnav === 'onCommitted' && x.path === c.csPath && x.tabId === c.csTab && x.frameId === c.csFrame)));
      await app.page(opener.id, 'window.__popup && window.__popup.close()');
    });

    /* --- apps --- */
    await attempt('apps', async () => {
      await app.click('app-app:sp-alpha:app-portal');
      const portal = await app.activeAt('tenant=alpha.example');
      check("a template app opens with the space's variable filled in, as that space", (await who(portal.id)) === 'Signed in as alice' && portal.kind === 'app', portal.url);
      s = await app.state();
      const kind = await app.seen(`(() => { const c = document.querySelector('[data-k="modechip"]'); const m = c?.querySelector('[data-k="modechip-mark"]'); return m ? { text: c.textContent.trim(), tip: m.title, width: m.getBoundingClientRect().width, row: document.querySelector('.addr').textContent } : null; })()`, 'the mark in the address row').catch(() => null);
      check('the address row says what kind of app it is, and marks a template app with the mark, not the word', s.shell.active.chip === 'Return app' && kind?.text === 'Return app' && !/template/i.test(kind.row) && /^From the Portal template: the same in every space it's placed in \(2 spaces, version \d+\)$/.test(kind.tip) && kind.width > 0 && kind.width <= 16, { chip: s.shell.active.chip, kind });
      await app.command({ type: 'select-space', id: 'sp-charlie' });
      s = await waitFor(async () => {
        const st = await app.state();
        return st.activeSpace === 'sp-charlie' ? st : null;
      }, 5000, 'Charlie');
      const needs = s.shell.groups[0].apps[0];
      check('a template app whose variable is missing is flagged instead of opening a broken link', needs.needs === 'tenant.domain', needs);
      await app.command({ type: 'select-space', id: 'sp-alpha' });

      // A local app group: this space's own cluster on the app bar.
      await app.command({ type: 'add-app-group', name: 'Reading' });
      s = await app.state();
      const group = s.shell.groups.find((g) => g.kind === 'local');
      await app.command({ type: 'set-app-group', id: 'app:sp-alpha:app-long', group: group.id });
      const drawn = await waitFor(() => app.shell(`(() => { const g = document.querySelector('[data-k="appgroup-${group.id}"]'); const apps = g ? [...g.querySelectorAll('.app')].map((a) => a.getAttribute('aria-label')) : []; return apps.length ? { name: g.querySelector('.grp-l').textContent.trim(), apps } : null; })()`), 5000, 'the app group to be drawn');
      check('a local app group holds its apps on the app bar, under its name', drawn.name === 'Reading' && drawn.apps.includes('Long'), drawn);
      check('the group is saved in the config', /app_groups:/.test(fs.readFileSync(env.config, 'utf8')) || (await waitFor(() => /app_groups:/.test(fs.readFileSync(env.config, 'utf8')), 3000, 'the save')));

      // Editing a template app from one space changes the template, in every space it's placed in.
      const portalId = 'app:sp-alpha:app-portal';
      await app.command({ type: 'rename-app', id: portalId, name: 'Read-only try' });
      check('a template placement is read-only unless the edit says it means the template', (await app.state()).shell.groups[0].apps[0].name === 'Portal');
      await app.command({ type: 'rename-app', id: portalId, name: 'Tenant portal', template: true });
      s = await waitFor(async () => {
        const st = await app.state();
        return st.shell.groups[0].apps[0].name === 'Tenant portal' ? st : null;
      }, 5000, 'the template edit');
      check("the edit raises the template's version and says how many spaces it's in", s.shell.groups[0].version === 2 && s.shell.groups[0].usedIn === 2, s.shell.groups[0]);
      await app.command({ type: 'select-space', id: 'sp-charlie' });
      s = await waitFor(async () => {
        const st = await app.state();
        return st.activeSpace === 'sp-charlie' ? st : null;
      }, 5000, 'Charlie');
      check('the other space shows the changed template at once', s.shell.groups[0].apps[0].name === 'Tenant portal');
      await waitFor(() => /version: 2/.test(fs.readFileSync(env.config, 'utf8')) && /Tenant portal/.test(fs.readFileSync(env.config, 'utf8')), 5000, 'the template to be saved');
      check('the template and its version are saved in the config', true);

      // Roll the template back to what it was, from the config's own history.
      await app.ctl('answer', { confirm: true });
      await app.command({ type: 'template-rollback', id: 'tpl-portal', version: 1 });
      s = await waitFor(async () => {
        const st = await app.state();
        return st.shell.groups[0].apps[0].name === 'Portal' ? st : null;
      }, 5000, 'the roll-back');
      check('rolling a template back restores what it was, and its version still moves forward', s.shell.groups[0].version === 3, s.shell.groups[0]);
      await app.ctl('answer', {});
      await app.command({ type: 'select-space', id: 'sp-alpha' });
    });

    /* --- the extensions list, and a link dropped on the tab strip --- */
    await attempt('extensions and link drop', async () => {
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await waitFor(async () => (await app.state()).shell.actions.length === 1, 8000, "Bravo's toolbar button");
      await app.command({ type: 'extension-toggle', id: 'ext-fixture' });
      await waitFor(async () => (await app.state()).shell.actions.length === 0 && (await app.ctl('sessions')).find((x) => x.spaceId === 'sp-bravo').open === 0, 8000, 'the extension to unload from Bravo');
      check('turning an extension off in a space unloads it there: its button and its native port go', true);
      check('and only there: Alpha still has it', (await app.ctl('sessions')).find((x) => x.spaceId === 'sp-alpha').open > 0 && /disabled_in/.test(fs.readFileSync(env.config, 'utf8')) || (await waitFor(() => /disabled_in/.test(fs.readFileSync(env.config, 'utf8')), 3000, 'the save')));
      await app.command({ type: 'extension-toggle', id: 'ext-fixture' });
      const back = await waitFor(async () => {
        const x = (await app.state()).shell.actions[0];
        return x && x.lock ? x : null;
      }, 10000, 'the extension to load again');
      check('turning it back on loads it again, and it takes its lock state from the app', back.lock === 'locked', back.lock);
      check('the extensions button is in the toolbar', await app.shell('Boolean(document.querySelector(\'[data-k="extensions"]\'))'));

      // A link dropped on the tab strip opens as a new tab here.
      const before = (await app.state()).shell.tabs.length;
      await app.shell(`(() => {
        const strip = document.querySelector('[data-k="tabs"]');
        const dt = new DataTransfer();
        dt.setData('text/uri-list', ${JSON.stringify(`${site.url}/p2`)});
        strip.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        strip.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      const dropped = await app.activeAt('/p2');
      check('a link dropped on the tab strip opens as a new tab in the space you are in', dropped.spaceId === 'sp-bravo' && (await app.state()).shell.tabs.length === before + 1 && (await who(dropped.id)) === 'Signed in as bob');
      await app.command({ type: 'close-item', id: dropped.id });
    });

    /* --- lifecycle: freeze, sleep, wake (Bravo's tabs are Aggressive: 1 and 5 minutes) --- */
    await attempt('lifecycle', async () => {
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.command({ type: 'navigate', input: `${site.url}/p1` });
      const t = await app.activeAt('/p1');
      await app.page(t.id, 'document.getElementById("next").click()');
      await app.activeAt('/p2');
      await app.page(t.id, 'document.getElementById("next").click()');
      await app.activeAt('/long');
      await app.page(t.id, 'window.scrollTo(0, 2800); sessionStorage.setItem("token", "s3cret"); true');
      await app.ctl('type', { id: t.id, selector: '#note', text: 'a note that must survive' });
      const pid = (await app.item((i) => i.id === t.id)).pid;
      check('the tab took its policy from the space: Aggressive', (await app.item((i) => i.id === t.id)).policy === 'aggressive');

      await app.command({ type: 'new-tab', url: `${site.url}/account` }); // hides the long page
      await app.item((i) => i.id === t.id && i.state === 'frozen', 5000, 'the hidden tab to freeze');
      check('a hidden tab freezes after its policy time', true);
      // The unsaved note keeps it from sleeping: frozen, with its process, well past the sleep time.
      await sleep(MINUTE * 8);
      const still = await app.item((i) => i.id === t.id);
      check('unsaved form input allows freezing but not sleeping', still.state === 'frozen' && (await app.ctl('alive', { pid })), still.state);

      // Sleeping it yourself doesn't ask. Its renderer process goes away.
      await app.command({ type: 'sleep-item', id: t.id });
      await app.item((i) => i.id === t.id && i.state === 'sleeping', 5000, 'the tab to sleep');
      await waitFor(async () => !(await app.ctl('alive', { pid })), 5000, 'the renderer to exit');
      check('sleeping frees the renderer process', true);
      const dimmed = await app.shell(`document.querySelector('[data-k="tab-${t.id}"]').classList.contains('sleep')`);
      check('a sleeping tab is dimmed in the tab strip', dimmed);

      await app.command({ type: 'select-item', id: t.id });
      await app.item((i) => i.id === t.id && i.state === 'awake' && i.url.includes('/long'), 8000, 'the tab to wake');
      await waitFor(async () => (await app.page(t.id, 'document.readyState')) === 'complete', 8000, 'the woken page to load');
      check('waking returns to the same page, in the same identity', (await who(t.id)) === 'Signed in as bob', await who(t.id));
      const scroll = await waitFor(async () => {
        const y = await app.page(t.id, 'Math.round(scrollY)');
        return y > 2000 ? y : null;
      }, 5000, 'the scroll position').catch(() => 0);
      check('waking restores the scroll position', scroll > 2000, scroll);
      check('waking restores typed form text', (await app.page(t.id, 'document.getElementById("note").value')) === 'a note that must survive');
      check('waking carries sessionStorage across', (await app.page(t.id, 'sessionStorage.getItem("token")')) === 's3cret');
      const hist = await app.ctl('history', { id: t.id });
      check('waking keeps Back and Forward history', hist.urls.length >= 3 && hist.urls.some((u) => u.endsWith('/p1')) && hist.urls[hist.index].endsWith('/long'), hist);

      // The note came back with the page and nobody has touched it since, so the tab may sleep
      // again, and the note comes back again.
      await app.command({ type: 'new-tab', url: `${site.url}/account` });
      const again = await app.item((i) => i.id === t.id && i.state === 'sleeping', MINUTE * 5 + 5000, 'the woken tab to sleep again').catch(() => null);
      check('a woken page nobody touched sleeps again', Boolean(again), (await app.item((i) => i.id === t.id)).state);
      await app.command({ type: 'select-item', id: t.id });
      await app.item((i) => i.id === t.id && i.state === 'awake' && i.url.includes('/long'), 8000, 'the tab to wake again');
      const noteAgain = await waitFor(async () => (await app.page(t.id, 'document.getElementById("note")?.value')) || null, 5000, 'the note').catch(() => '');
      check('and still has the typed text when it wakes', noteAgain === 'a note that must survive', noteAgain);
      await app.page(t.id, 'document.getElementById("note").value = ""; true');

      // Only what you entered counts as unsaved. Each of these pages is clicked, so each is a page
      // you've used; the first is otherwise left as the page made it.
      const controls = async (use) => {
        await app.command({ type: 'new-tab', url: `${site.url}/controls` });
        const tab = await app.activeAt('/controls');
        await waitFor(async () => (await app.page(tab.id, 'document.readyState')) === 'complete', 8000, 'the controls to load');
        const press = async (selector) => {
          const at = await app.page(tab.id, `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { x: Math.round(r.right - 6), y: Math.round(r.top + r.height / 2) }; })()`);
          await app.ctl('click', { id: tab.id, ...at });
          await sleep(100);
        };
        await press('h1');
        await use?.(tab, press);
        return tab;
      };
      const left = await controls();
      const typed = await controls(async (tab, press) => {
        await app.ctl('type', { id: tab.id, selector: '#text', text: 'half a sentence' });
        await press('h1');
      });
      let moved = '50';
      const slid = await controls(async (tab, press) => {
        await press('#range');
        moved = await app.page(tab.id, 'document.getElementById("range").value');
        await press('h1');
      });
      const picked = await controls((tab) => app.page(tab.id, 'document.getElementById("picker").value = "2026-03-04"; true'));
      const chosen = await controls((tab) => app.page(tab.id, `(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'x.txt')); document.getElementById('upload').files = d.files; return true; })()`));
      await app.command({ type: 'new-tab', url: `${site.url}/account` });
      const slept = await app.item((i) => i.id === left.id && i.state === 'sleeping', MINUTE * 5 + 5000, 'the untouched form to sleep').catch(() => null);
      check('controls the page set up itself do not keep a tab from sleeping', Boolean(slept), (await app.item((i) => i.id === left.id)).state);
      await sleep(MINUTE * 8);
      const stateOf = async (tab) => (await app.item((i) => i.id === tab.id)).state;
      check('text you typed keeps its tab from sleeping after you click elsewhere', (await stateOf(typed)) === 'frozen', await stateOf(typed));
      check('so does a slider you moved', moved !== '50' && (await stateOf(slid)) === 'frozen', { moved, state: await stateOf(slid) });
      check('and a read-only field filled by a picker', (await stateOf(picked)) === 'frozen', await stateOf(picked));
      check('and a file chosen through a hidden control', (await stateOf(chosen)) === 'frozen', await stateOf(chosen));
      for (const tab of [left, typed, slid, picked, chosen]) {
        await app.command({ type: 'sleep-item', id: tab.id });
        await app.item((i) => i.id === tab.id && i.state === 'sleeping', 5000, 'the tab to sleep');
        await app.command({ type: 'close-item', id: tab.id });
      }
      await app.command({ type: 'select-item', id: t.id });

      // Audio: a hidden tab playing sound (muted here, so nobody hears the test) stays awake.
      await app.command({ type: 'mute-space', id: 'sp-bravo', muted: true });
      await app.command({ type: 'new-tab', url: `${site.url}/audio` });
      const au = await app.activeAt('/audio');
      await waitFor(async () => (await app.state()).shell.tabs.find((x) => x.id === au.id)?.audible, 8000, 'the audio tab to be audible');
      await app.command({ type: 'select-item', id: t.id });
      await sleep(MINUTE * 8);
      const playing = await app.item((i) => i.id === au.id);
      check('a hidden tab playing audio is never frozen or slept, even muted', playing.state === 'awake', playing.state);
      s = await app.state();
      const bravo = s.shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces)).find((x) => x.id === 'sp-bravo');
      check('the space shows a speaker while a page in it plays, and can be muted', bravo.audible && bravo.muted, bravo);
      await app.command({ type: 'close-item', id: au.id });

      // Ephemeral: closes after 10 policy minutes unseen (decision D11), and comes back with Reopen.
      await app.command({ type: 'new-tab', url: `${site.url}/p2` });
      const eph = await app.activeAt('/p2');
      await app.command({ type: 'set-policy', id: eph.id, policy: 'ephemeral' });
      const closedBefore = (await app.state()).shell.closed;
      const hiddenAt = Date.now();
      await app.command({ type: 'select-item', id: t.id });
      await waitFor(async () => !(await app.state()).items.some((i) => i.id === eph.id), MINUTE * 10 + 6000, 'the ephemeral tab to close');
      const took = (Date.now() - hiddenAt) / MINUTE;
      check('an Ephemeral tab closes after 10 minutes unseen (D11), not before', took >= 9.5 && took < 16, `${took.toFixed(1)} policy minutes`);
      check('the closed tab goes to Recently closed', (await app.state()).shell.closed === closedBefore + 1);
      await app.command({ type: 'reopen-closed' });
      const back = await app.activeAt('/p2');
      check('Reopen brings it back in its own space, signed in', back.spaceId === 'sp-bravo' && (await who(back.id)) === 'Signed in as bob');
      await app.command({ type: 'close-item', id: back.id });

      // Keep awake holds a tab awake whatever its policy.
      await app.command({ type: 'new-tab', url: `${site.url}/p1` });
      const kept = await app.activeAt('/p1');
      await app.command({ type: 'keep-awake', id: kept.id, on: true });
      await app.command({ type: 'select-item', id: t.id });
      await sleep(MINUTE * 8);
      check('Keep awake holds a hidden tab awake', (await app.item((i) => i.id === kept.id)).state === 'awake');
      await app.command({ type: 'close-item', id: kept.id });

      // A call: a tab using the camera (Chromium's pretend one, in the test) is never frozen.
      await app.ctl('answer', { permission: true, downloads: path.join(env.dir, 'saved') });
      await app.command({ type: 'new-tab', url: `${site.url}/camera` });
      const cam = await app.activeAt('/camera');
      await app.ctl('evalItem', { id: cam.id, js: 'document.getElementById("start").click()', gesture: true });
      await waitFor(async () => (await app.page(cam.id, 'document.title')) !== 'Camera', 8000, 'the camera to start');
      const camTitle = await app.page(cam.id, 'document.title');
      const tipOf = async (id) => (await app.state()).shell.tabs.find((x) => x.id === id)?.tip ?? '';
      await waitFor(async () => /camera, mic or screen/.test(await tipOf(cam.id)), 5000, 'the camera to be noticed').catch(() => {});
      check('a page using the camera is noticed', camTitle === 'Camera on' && /camera, mic or screen/.test(await tipOf(cam.id)), { camTitle, tip: await tipOf(cam.id) });
      await app.command({ type: 'select-item', id: t.id });
      await sleep(MINUTE * 8);
      check('a hidden tab in a call is never frozen or slept', (await app.item((i) => i.id === cam.id)).state === 'awake');
      await app.page(cam.id, 'document.getElementById("stop").click()');
      await app.item((i) => i.id === cam.id && i.state !== 'awake', 6000, 'the tab to follow its policy once the camera is off');
      check('when the call ends, its policy applies again', true);
      await app.command({ type: 'close-item', id: cam.id });

      // The same call, embedded in a page from another site, as calls often are.
      await app.command({ type: 'new-tab', url: `${site.url}/embed` });
      const emb = await app.activeAt('/embed');
      const inFrame = (js, gesture = false) => app.ctl('evalFrame', { id: emb.id, urlPart: '/camera', js, gesture });
      await waitFor(async () => (await inFrame('document.readyState')) === 'complete', 8000, 'the embedded frame to load');
      await inFrame('document.getElementById("start").click()', true);
      await waitFor(async () => (await inFrame('document.title')) !== 'Camera', 8000, 'the embedded camera to start');
      const embTitle = await inFrame('document.title');
      await waitFor(async () => /camera, mic or screen/.test(await tipOf(emb.id)), 5000, 'the embedded call to be noticed').catch(() => {});
      check('a call inside a frame embedded from another site is noticed', embTitle === 'Camera on' && /camera, mic or screen/.test(await tipOf(emb.id)), { embTitle, tip: await tipOf(emb.id) });
      await app.command({ type: 'select-item', id: t.id });
      await sleep(MINUTE * 8);
      check('and its hidden tab is never frozen or slept', (await app.item((i) => i.id === emb.id)).state === 'awake');
      await inFrame('document.getElementById("stop").click()');
      await app.item((i) => i.id === emb.id && i.state !== 'awake', 6000, 'the tab to follow its policy once the embedded camera is off');
      check('when the embedded call ends, its policy applies again', true);
      await app.command({ type: 'close-item', id: emb.id });

      // An upload: the page may be sending it a piece at a time, so its tab isn't even frozen.
      await app.command({ type: 'new-tab', url: `${site.url}/uploader` });
      const up = await app.activeAt('/uploader');
      await app.page(up.id, 'document.getElementById("send").click()');
      await waitFor(async () => /uploading/.test(await tipOf(up.id)), 5000, 'the upload to be noticed');
      await app.command({ type: 'select-item', id: t.id });
      await sleep(MINUTE * 7);
      const sending = await app.item((i) => i.id === up.id);
      check('a hidden tab with an upload in progress is never frozen or slept', sending.state === 'awake' && /uploading/.test(await tipOf(up.id)), sending.state);
      await waitFor(async () => (await app.item((i) => i.id === up.id)).state !== 'awake', 8000, 'the tab to follow its policy once the upload is done');
      check('the upload arrived whole, and then its policy applied', site.uploads.length === 1 && site.uploads[0] === 2 * 1024 * 1024, site.uploads);
      await app.command({ type: 'close-item', id: up.id });

      // A download: its tab may freeze, but isn't slept until the download is done.
      await app.command({ type: 'new-tab', url: `${site.url}/p1` });
      const dl = await app.activeAt('/p1');
      await app.page(dl.id, 'location.href = "/file"; true');
      await waitFor(async () => /downloading/.test(await tipOf(dl.id)), 5000, 'the download to be noticed');
      await app.command({ type: 'select-item', id: t.id });
      await sleep(MINUTE * 7);
      const during = (await app.item((i) => i.id === dl.id)).state;
      check('a hidden tab with a download in progress is frozen, not slept', during === 'frozen' && /downloading/.test(await tipOf(dl.id)), during);
      await app.item((i) => i.id === dl.id && i.state === 'sleeping', 8000, 'the tab to sleep once the download is done');
      const saved = path.join(env.dir, 'saved', 'Bravo', 'report.txt');
      check('the download finished whole while its tab was frozen, and then the tab slept', fs.existsSync(saved) && fs.readFileSync(saved, 'utf8').endsWith('done\n'), fs.existsSync(saved) ? fs.readFileSync(saved, 'utf8') : 'no file');
      await app.command({ type: 'close-item', id: dl.id });
      await app.ctl('answer', {});
    });

    /* --- the config file: autosave, history, edits by hand --- */
    await attempt('config', async () => {
      await app.click('add-space');
      await waitFor(() => app.shell('Boolean(document.querySelector(\'[data-k="edit"]\'))'), 3000, 'the name field');
      await app.shell(`(() => { const el = document.querySelector('[data-k="edit"]'); el.value = 'Delta'; el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
      s = await waitFor(async () => {
        const st = await app.state();
        return st.shell.space?.name === 'Delta' ? st : null;
      }, 5000, 'the new space');
      check('Add space creates a space, switches to it and puts it in the rail', s.shell.rail.some((r) => r.kind !== 'separator' && r.spaces.some((x) => x.name === 'Delta')));
      const text = await waitFor(() => {
        const y = fs.readFileSync(env.config, 'utf8');
        return y.includes('Delta') ? y : null;
      }, 5000, 'the config to be saved');
      check('the change is saved to the config file, keeping its comments', text.includes('# Test config. This comment must survive an autosave.'));
      const history = fs.readdirSync(path.join(path.dirname(env.config), 'history'));
      check('the version it replaced is in the history folder', history.length >= 1, history);

      // An edit by hand: rename Charlie, and it shows without a restart.
      fs.writeFileSync(env.config, fs.readFileSync(env.config, 'utf8').replace('name: Charlie', 'name: Charlie Ltd'));
      await waitFor(async () => (await app.state()).shell.rail.some((r) => r.kind !== 'separator' && r.spaces.some((x) => x.name === 'Charlie Ltd')), 5000, 'the hand edit to show');
      check('an edit made to the file by hand is picked up', true);

      // A broken file is never written over.
      const good = fs.readFileSync(env.config, 'utf8');
      fs.writeFileSync(env.config, `${good}\nspaces: [oops\n`);
      await waitFor(async () => (await app.state()).shell.configProblem, 5000, 'the problem to be reported');
      await app.command({ type: 'rail-mode', mode: 'tiles' });
      await app.command({ type: 'add-group', name: 'Unsaved' });
      await sleep(800);
      check('a config file with an error is reported and not written over', fs.readFileSync(env.config, 'utf8').endsWith('spaces: [oops\n') && Boolean(await app.shell('document.querySelector(\'[data-k="config-problem"]\')')));
      fs.writeFileSync(env.config, good);
      await waitFor(async () => !(await app.state()).shell.configProblem, 5000, 'the fixed file to be taken');
      check('fixing the file clears the problem', true);
      check('tiles mode shows in the rail', await app.shell('document.querySelector(".rail").classList.contains("tiles")'));
      await app.command({ type: 'rail-mode', mode: 'list' });
    });

    /* --- the companion panel, and Open left --- */
    await attempt('companion', async () => {
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      const mainBefore = (await app.state()).shell.active;
      await app.click('companion-cg-run');
      const beside = await app.item((i) => i.kind === 'companion' && i.state === 'awake' && i.url.includes('/runbook'), 8000, 'the companion page');
      await waitFor(async () => (await app.page(beside.id, 'document.readyState')) === 'complete', 5000, 'the companion page to load');
      s = await app.state();
      check("the companion panel opens beside Bravo's page, and Bravo stays in front", s.activeSpace === 'sp-bravo' && s.shell.active.id === mainBefore.id && s.shell.companion?.name === 'Runbooks' && s.shell.companion.spaceName === 'Alpha', s.shell.companion);
      check("the panel keeps its own space's identity: signed in as alice beside Bravo's bob", beside.partition === 'persist:space-sp-alpha' && (await who(beside.id)) === 'Signed in as alice', await who(beside.id));
      const onScreen = s.items.filter((i) => i.visible).map((i) => i.kind).sort();
      check('both pages are on screen', JSON.stringify(onScreen) === JSON.stringify(['companion', 'tab']), onScreen);
      const header = await app.shell('document.querySelector(\'[data-k="companion"] .idchip\')?.textContent');
      check('the panel says whose identity it is', header === 'Alpha', header);

      // A link within the runbook stays in the panel.
      await app.page(beside.id, 'document.getElementById("same").click()');
      await app.item((i) => i.id === beside.id && i.url.endsWith('/p1'), 5000, 'the panel to follow its own link');
      check('a link within the panel\'s own site stays in the panel', (await app.state()).items.filter((i) => i.spaceId === 'sp-bravo' && i.kind === 'tab').length === s.items.filter((i) => i.spaceId === 'sp-bravo' && i.kind === 'tab').length);
      await app.page(beside.id, 'location.href = "/runbook"; true');
      await app.item((i) => i.id === beside.id && i.url.endsWith('/runbook'), 5000, 'the runbook again');
      await waitFor(async () => (await app.page(beside.id, 'Boolean(document.getElementById("ext"))')) === true, 5000, 'the runbook to load');

      // Open left: a plain click on a link to another site opens it in Bravo, as Bravo.
      await app.page(beside.id, 'document.getElementById("ext").click()');
      const left = await app.item((i) => i.kind === 'tab' && i.url.startsWith('http://localhost:') && i.url.endsWith('/account') && i.state === 'awake', 8000, 'the link to open left');
      await waitFor(async () => (await app.page(left.id, 'document.readyState')) === 'complete', 5000, 'the left tab to load');
      check('Open left: the link opens as a new tab in the space you are working in', left.spaceId === 'sp-bravo' && left.partition === 'persist:space-sp-bravo' && (await app.state()).shell.active.id === left.id, left);
      check('only the URL crossed: no referrer and no opener', (await app.page(left.id, 'document.referrer + "|" + String(window.opener)')) === '|null');
      check('the panel stayed where it was', (await app.item((i) => i.id === beside.id)).url.endsWith('/runbook'));
      await app.command({ type: 'close-item', id: left.id });

      // Unpinned, it goes when you change space; pinned, it follows you.
      await app.click('companion-pin');
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await sleep(200);
      check('a pinned panel follows you to another space', (await app.state()).shell.companion?.pinned === true);
      await app.click('companion-pin');
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await waitFor(async () => (await app.state()).shell.companion === null, 5000, 'the unpinned panel to close');
      check('an unpinned panel closes when you change space', !(await app.state()).items.find((i) => i.id === beside.id).visible);

      // A space can keep the panel and its rail out of sight.
      await app.command({ type: 'set-space-companion', id: 'sp-charlie', hidden: true });
      await app.command({ type: 'select-space', id: 'sp-charlie' });
      await waitFor(async () => (await app.state()).activeSpace === 'sp-charlie', 5000, 'Charlie');
      await waitFor(() => app.shell('document.querySelector(".crail") === null'), 5000, 'the companion rail to go');
      check('a space can hide the companion rail', true);
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await waitFor(() => app.shell('document.querySelector(".crail") !== null'), 5000, 'the companion rail to come back');
      check('it is back in the next space', true);
      await app.command({ type: 'set-space-companion', id: 'sp-charlie', hidden: false });

      // An incognito group: a throwaway identity of its own, wiped when the panel closes.
      await app.click('companion-cg-scratch');
      const scratch = await app.item((i) => i.kind === 'companion' && i.partition === 'persist:space-sp-alpha.cg.cg-scratch' && i.state === 'awake', 8000, 'the incognito panel');
      await waitFor(async () => (await app.page(scratch.id, 'document.readyState')) === 'complete', 5000, 'the incognito panel to load');
      check("an incognito panel has its own identity: not signed in as its space's alice", (await who(scratch.id)) === 'Not signed in', await who(scratch.id));
      await app.page(scratch.id, 'location.href = "/login?name=temp"; true');
      await waitFor(async () => (await who(scratch.id)) === 'Signed in as temp', 8000, 'a sign-in inside the incognito panel');
      await app.click('companion-close');
      await waitFor(async () => !(await app.state()).items.some((i) => i.partition === 'persist:space-sp-alpha.cg.cg-scratch'), 5000, 'the incognito panel to close');
      await app.click('companion-cg-scratch');
      const again = await app.item((i) => i.kind === 'companion' && i.partition === 'persist:space-sp-alpha.cg.cg-scratch' && i.state === 'awake', 8000, 'the incognito panel again');
      await waitFor(async () => (await app.page(again.id, 'document.readyState + location.pathname')) === 'complete/account', 5000, 'the incognito panel to load again');
      check('closing an incognito panel wipes it: the sign-in is gone', (await who(again.id)) === 'Not signed in', await who(again.id));
      await app.click('companion-close');
    });

    /* --- screenshots and the quick switcher --- */
    await attempt('screenshots and the switcher', async () => {
      const pngSize = (file) => {
        const b = fs.readFileSync(file);
        return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
      };
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.command({ type: 'new-tab', url: `${site.url}/long` });
      const lp = await app.activeAt('/long');
      const folder = path.join(env.dir, 'downloads', 'alpha', 'Captures');
      const shotChecks = [
        "a screenshot of the visible area is saved in the space's own folder",
        'the notice says the screenshot is copied, and Copy puts it on the clipboard again',
        'a full-page screenshot takes in the whole page, top to bottom',
        'the page is where it was afterwards',
        'a region screenshot is the rectangle that was dragged',
      ];
      if (screenLocked()) {
        for (const name of shotChecks) skip(name, "the Mac's screen is locked, so nothing is drawn to capture");
        await app.command({ type: 'close-item', id: lp.id });
      } else {
        const shots = () => (fs.existsSync(folder) ? fs.readdirSync(folder).sort((a, b) => fs.statSync(path.join(folder, a)).mtimeMs - fs.statSync(path.join(folder, b)).mtimeMs) : []);
        const runCapture = (label, mode, isCaptured, timeoutMs) =>
          captureWithDisplayRetry({
            label,
            trigger: () => app.command({ type: 'capture', mode }),
            isCaptured,
            getNotice: async () => (await app.state()).shell.notice,
            dismissNotice: () => app.command({ type: 'dismiss-notice' }),
            isScreenLocked: screenLocked,
            sleep,
            timeoutMs,
          });
        const visRes = await runCapture('the screenshot', 'visible', () => shots().length === 1, 8000);
        if (visRes.status === 'skip') {
          for (const name of shotChecks) skip(name, visRes.reason);
          await app.command({ type: 'close-item', id: lp.id });
        } else {
          const visible = pngSize(path.join(folder, shots()[0]));
          check(shotChecks[0], /^127\.0\.0\.1-\d+-\d{8}-\d{6}\.png$/.test(shots()[0]) && visible.width > 200 && visible.height > 100, { name: shots()[0], visible });
          const said = (await app.state()).shell;
          await app.clickOverlay('capture-copy');
          const again = await waitFor(() => /copied the last screenshot again/.test(appLog()), 3000, 'the copy').catch(() => false);
          check(shotChecks[1], /^Screenshot copied to the clipboard and saved to /.test(said.notice ?? '') && said.canMarkUp === true && again === true && (await app.seenOverlay(`document.querySelector('[data-k="capture-copy"]')?.textContent === 'Copied'`, 'the button to say so', 1500).catch(() => false)) === true, said.notice);
          await app.command({ type: 'dismiss-notice' });

          const fullRes = await runCapture('the full-page screenshot', 'full', () => shots().length === 2, 10000);
          if (fullRes.status === 'skip') {
            for (const name of shotChecks.slice(2)) skip(name, fullRes.reason);
            await app.command({ type: 'close-item', id: lp.id });
          } else {
            const full = pngSize(path.join(folder, shots()[1]));
            check(shotChecks[2], full.height > visible.height * 3, { visible, full });
            check(shotChecks[3], (await app.page(lp.id, 'document.readyState')) === 'complete');
            await app.command({ type: 'dismiss-notice' });

            // A region: the page becomes a still picture, and a rectangle is dragged on it in the shell.
            const regRes = await runCapture('the region picker', 'region', () => app.shell('Boolean(document.querySelector(\'[data-k="region"] img\'))'), 5000);
            if (regRes.status === 'skip') {
              skip(shotChecks[4], regRes.reason);
              await app.command({ type: 'close-item', id: lp.id });
            } else {
              await app.shell(`(() => {
                const el = document.querySelector('[data-k="region"]');
                const r = el.getBoundingClientRect();
                const ev = (type, x, y, buttons) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: r.left + x, clientY: r.top + y, buttons, pointerId: 1 }));
                ev('pointerdown', 20, 30, 1);
                ev('pointermove', 220, 130, 1);
                ev('pointerup', 220, 130, 0);
                return true;
              })()`);
              await waitFor(() => shots().length === 3, 8000, 'the region screenshot');
              const region = pngSize(path.join(folder, shots()[2]));
              check(shotChecks[4], Math.abs(region.width / region.height - 2) < 0.05 && region.width < visible.width, region);
              await waitFor(async () => (await app.state()).shell.region === null && (await app.state()).items.find((i) => i.id === lp.id).visible, 5000, 'the page to come back');
              await app.command({ type: 'dismiss-notice' });
              await app.command({ type: 'close-item', id: lp.id });
            }
          }
        }
      }

      // Marking up: a box drawn on a picture in this space's folder, saved as a copy.
      fs.mkdirSync(folder, { recursive: true });
      const original = path.join(folder, 'fixture.png');
      fs.writeFileSync(original, png(70, 110, 190));
      await app.command({ type: 'markup-open', file: original });
      await waitFor(() => app.shell('(() => { const c = document.querySelector(\'[data-k="markup-canvas"]\'); return Boolean(c && c.width === 32); })()'), 5000, 'the markup editor');
      await app.click('markup-box');
      await app.shell(`(() => {
        const c = document.querySelector('[data-k="markup-canvas"]');
        const r = c.getBoundingClientRect();
        const ev = (type, fx, fy, buttons) => c.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: r.left + r.width * fx, clientY: r.top + r.height * fy, buttons, pointerId: 1 }));
        ev('pointerdown', 0.2, 0.2, 1);
        ev('pointermove', 0.8, 0.8, 1);
        ev('pointerup', 0.8, 0.8, 0);
        return true;
      })()`);
      await app.click('markup-save');
      const marked = path.join(folder, 'fixture-marked.png');
      await waitFor(() => fs.existsSync(marked), 5000, 'the marked-up copy');
      check('marking up a screenshot saves a copy with the drawing on it, and keeps the original', pngSize(marked).width === 32 && !fs.readFileSync(marked).equals(fs.readFileSync(original)) && fs.readFileSync(original).equals(png(70, 110, 190)));
      await waitFor(async () => (await app.state()).shell.markup === null, 3000, 'the editor to close');
      await app.command({ type: 'dismiss-notice' });

      // ⌘K: type part of a name, press Return, and be there.
      await app.command({ type: 'switcher' });
      await waitFor(() => app.shell('document.activeElement?.dataset.k === "switcher-input"'), 5000, 'the switcher');
      await app.shell(`(() => { const el = document.querySelector('[data-k="switcher-input"]'); el.value = 'brav'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const rows = await waitFor(async () => {
        const r = await app.shell('[...document.querySelectorAll(".sw-row")].map((x) => x.textContent)');
        return r.length && r.every((t) => /brav/i.test(t)) ? r : null;
      }, 5000, 'the switcher to filter');
      check('the quick switcher finds spaces and tabs by a few letters', rows[0].startsWith('BBravo') || rows[0].includes('Bravo'), rows);
      await app.shell(`document.querySelector('[data-k="switcher-input"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) && true`);
      await waitFor(async () => {
        const st = await app.state();
        return st.activeSpace === 'sp-bravo' && st.shell.switcher === null;
      }, 5000, 'the switcher to go to Bravo');
      check('Return goes there and puts the page back', true);
    });

    /* --- space sleep: a space left alone stops its extensions, and they come back --- */
    await attempt('space sleep', async () => {
      // Bravo's tabs are Aggressive, so they're asleep within five policy minutes of leaving it.
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      const portsBefore = (await app.ctl('sessions')).find((x) => x.spaceId === 'sp-bravo');
      fs.writeFileSync(env.config, fs.readFileSync(env.config, 'utf8').replace('space_sleep_after: never', 'space_sleep_after: 15m'));
      const asleep = await waitFor(async () => (await app.state()).spaces.find((x) => x.id === 'sp-bravo' && x.asleep), MINUTE * 15 + 8000, 'Bravo to go to sleep');
      const ports = (await app.ctl('sessions')).find((x) => x.spaceId === 'sp-bravo');
      s = await app.state();
      check('a space left alone goes to sleep: its tabs sleep and its extension stops', asleep.extensions === 0 && ports.open === 0 && portsBefore.open > 0 && s.items.filter((i) => i.spaceId === 'sp-bravo').every((i) => i.state === 'sleeping' && i.pid === null), { asleep, ports });
      check('the space in front stays awake', s.spaces.find((x) => x.id === 'sp-alpha').asleep === false && s.shell.actions.length === 1);
      const moon = await waitFor(() => app.shell(`document.querySelector('[data-k="space-sp-bravo"] small')?.textContent === 'Asleep'`), 3000, 'the rail to show it').catch(() => false);
      check('the rail shows it asleep', moon);
      fs.writeFileSync(env.config, fs.readFileSync(env.config, 'utf8').replace('space_sleep_after: 15m', 'space_sleep_after: never'));
      await sleep(700); // let the app take the edit before anything else changes the layout
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      const act = await waitFor(async () => {
        const st = await app.state();
        const x = st.activeSpace === 'sp-bravo' ? st.shell.actions[0] : null;
        return x && x.lock ? x : null;
      }, 20000, "Bravo's extension to come back");
      check('coming back reloads the extension, which takes its lock state from the app again', act.lock === 'locked' && (await app.ctl('sessions')).find((x) => x.spaceId === 'sp-bravo').open > 0, act.lock);
      const front = await waitFor(async () => {
        const st = await app.state();
        return st.shell.active && st.shell.active.state === 'awake' && !st.shell.active.loading ? st.items.find((i) => i.id === st.shell.active.id) : null;
      }, 10000, "Bravo's tab to wake");
      check('its tab wakes signed in', (await who(front.id)) === 'Signed in as bob', await who(front.id));
    });

    /* --- a template you just made can be added to: the maintainer's own three steps --- */
    await attempt('adding to a new template', async () => {
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await waitFor(async () => (await app.state()).activeSpace === 'sp-alpha', 5000, 'Alpha');
      // 1. Make a template group called Defaults: a new group from the app bar's menu, named in
      //    place, then made a template.
      await app.choose('appbar', null, 'New App Group…');
      await waitFor(() => app.shell('Boolean(document.querySelector(\'[data-k="edit"]\'))'), 3000, 'the name field');
      await app.type('edit', 'Defaults');
      const group = await waitFor(async () => (await app.state()).shell.groups.find((g) => g.name === 'Defaults' && g.kind === 'local'), 5000, 'the new group');
      await app.choose('app-group', group.id, 'Make It a Template');
      const tpl = await waitFor(async () => (await app.state()).shell.groups.find((g) => g.name === 'Defaults' && g.kind === 'template'), 5000, 'the new template');
      check('a group made into a template stays on the app bar, even with nothing in it', tpl.apps.length === 0 && (await app.seen(`Boolean(document.querySelector('[data-k="template-${tpl.id}"]'))`, 'the new template on the app bar').catch(() => false)), tpl);

      // 2. Make an app called Google, outside it: a tab promoted from its menu, then renamed.
      await app.command({ type: 'new-tab', url: `${site.url}/p2` });
      const t1 = await app.activeAt('/p2');
      await app.choose('tab', t1.id, 'Promote to App');
      const promoted = await waitFor(async () => (await app.state()).shell.groups.find((g) => g.kind === 'loose')?.apps.find((a) => a.active), 5000, 'the promoted app');
      await app.choose('app', promoted.id, 'Rename…');
      await app.type('edit', 'Google');
      const google = await waitFor(async () => (await app.state()).shell.groups.find((g) => g.kind === 'loose')?.apps.find((a) => a.name === 'Google'), 5000, 'the app to be called Google');
      check('there is a Defaults template with nothing in it, and an app called Google beside it', google.template === null, (await app.state()).shell.groups.map((g) => `${g.kind}:${g.name}[${g.apps.map((a) => a.name)}]`));

      // 3. Put Google in Defaults.
      const groupMenu = (await app.menu('app', google.id)).find((i) => i.label === 'Group');
      check("Google's Group menu offers Defaults, with the template mark beside it and how far it reaches", groupMenu.submenu.some((i) => i.label === 'Defaults (in 1 space)' && i.mark && i.enabled) && groupMenu.submenu.every((i) => !/template/i.test(i.label)), groupMenu.submenu);
      await app.choose('app', google.id, 'Group', 'Defaults (in');
      const moved = await waitFor(async () => {
        const st = await app.state();
        const g = st.shell.groups.find((x) => x.id === tpl.id);
        return g?.apps.length === 1 ? { app: g.apps[0], chip: st.shell.active?.chip, from: st.shell.active?.template?.name, item: st.items.find((i) => i.id === g.apps[0].id), loose: st.shell.groups.find((x) => x.kind === 'loose')?.apps.map((a) => a.name) ?? [] } : null;
      }, 5000, 'Google to move into Defaults');
      check('choosing it puts Google in Defaults, with its page still open, and it is no longer beside it', moved.app.name === 'Google' && moved.app.active && moved.app.state === 'awake' && moved.item?.pid === t1.pid && moved.chip === 'Follow app' && moved.from === 'Defaults' && !moved.loose.includes('Google'), moved);
      const saved = await waitFor(() => {
        const t = parse(fs.readFileSync(env.config, 'utf8')).templates.find((x) => x.name === 'Defaults');
        return t?.apps.length === 1 ? t : null;
      }, 5000, 'the template to be saved');
      check('the Defaults template in the config holds Google, and counts the change', saved.version === 2 && saved.apps[0].name === 'Google' && saved.apps[0].url === `${site.url}/p2`, saved);

      // The other ways in: from the template's own menu, and for a tab.
      const tplMenu = await app.menu('template', tpl.id);
      check("the template's menu is headed by its name, the mark, its version and where it's placed", tplMenu[0].label === 'Defaults · version 2 · placed in 1 space' && tplMenu[0].mark && !tplMenu[0].enabled, tplMenu[0]);
      const own2 = tplMenu.find((i) => i.label === 'Add an App from This Space');
      check("the template's own menu takes any of the space's apps", own2?.enabled && own2.submenu.some((i) => i.label === 'Long'), own2);
      await app.command({ type: 'new-tab', url: `${site.url}/account` });
      const t2 = await app.activeAt('/account');
      const add = (await app.menu('tab', t2.id)).find((i) => i.label === 'Add to Template');
      check("a tab's menu can add it to either template", add?.submenu.length === 2 && add.submenu.some((i) => i.label.startsWith('Defaults (in 1 space)')), add);
      await app.choose('tab', t2.id, 'Add to Template', 'Defaults');
      await waitFor(async () => (await app.state()).shell.groups.find((x) => x.id === tpl.id)?.apps.length === 2, 5000, 'the tab to join the template');
      check('and doing so makes the tab an app in it', (await app.state()).shell.active?.kind === 'app');
    });

    /* --- the look: ring tiles, icons, any colour, apps as icons, faint group boxes --- */
    await attempt('the look', async () => {
      const cfg = () => fs.readFileSync(env.config, 'utf8');
      const css = (sel, prop) => app.shell(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).${prop}`);
      const numbers = (c) => c.match(/[\d.]+/g).map(Number);
      // A computed colour as 0–1 channels and an alpha, whichever way Chromium writes it.
      const channels = (c) => (c.startsWith('color(') ? numbers(c).slice(0, 3) : numbers(c).slice(0, 3).map((x) => x / 255));
      const alphaOf = (c) => numbers(c)[3] ?? 1;
      const rgb = (hex) => `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`;
      const tile = '[data-k="space-sp-alpha"] .ico';
      const tileNow = () => app.shell(`(() => { const t = document.querySelector('${tile}'); return { glyph: Boolean(t.querySelector('svg.g')), text: t.textContent.trim() }; })()`);
      s = await app.state();
      const was = s.shell.space.color;

      const toHex = (c) => '#' + channels(c).map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
      const initialTheme = (await app.state()).shell.theme;

      // A space's tile: glass tinted centre (never #eef1f3 in dark mode), >= 4.5 contrast, ringed in the space's colour.
      const tileBgHex = toHex(await css(tile, 'backgroundColor'));
      const tileInkHex = toHex(await css(tile, 'color'));
      const tileCr = contrast(tileInkHex, tileBgHex);
      const ring = await css(tile, 'boxShadow');
      check("a space's tile has a readable glass centre (not #eef1f3 in dark) and a ring in the space's colour", (initialTheme === 'paper' || tileBgHex !== '#eef1f3') && tileCr >= 4.5 && ring.includes(rgb(was)) && ring.includes('inset'), { initialTheme, tileBgHex, tileInkHex, tileCr, ring });

      // Any colour: the space's menu opens a panel with 12 OKLCH swatches + 'Other…' disclosure.
      const colourMenu = (await app.menu('space', 'sp-alpha')).find((i) => i.label === 'Colour');
      check("the colour menu keeps its twelve OKLCH colours and adds 'Other…'", colourMenu.submenu.length === 13 && colourMenu.submenu.at(-1).label === 'Other…', colourMenu.submenu.map((i) => i.label));
      await app.choose('space', 'sp-alpha', 'Colour', 'Other…');
      await waitFor(() => app.shell('Boolean(document.querySelector(\'[data-k="look-swatches"]\'))'), 5000, 'the appearance panel');
      const swatchCount = await app.shell('document.querySelectorAll(\'[data-k="look-swatches"] .sw\').length');
      check('the panel opens on the space it was asked for with 12 swatches', (await app.state()).shell.look?.id === 'sp-alpha' && swatchCount === 12, { look: (await app.state()).shell.look?.id, swatchCount });
      // Open "Other…" disclosure if collapsed so the colour wheel and hex input are visible.
      await app.shell('(() => { const d = document.querySelector(\'[data-k="look-other"]\'); if (d && !d.open) d.querySelector(\'summary\').click(); return Boolean(d?.open); })()');
      await waitFor(() => app.shell('Boolean(document.querySelector(\'[data-k="look-wheel"]\'))'), 5000, 'the colour wheel');
      await app.shell(`(() => {
        const c = document.querySelector('[data-k="look-wheel"]');
        const r = c.getBoundingClientRect();
        const at = { clientX: r.left + r.width * 0.25, clientY: r.top + r.height * 0.4, bubbles: true, pointerId: 1 };
        c.dispatchEvent(new PointerEvent('pointerdown', { ...at, buttons: 1 }));
        c.dispatchEvent(new PointerEvent('pointerup', at));
        return true;
      })()`);
      const own = await waitFor(async () => {
        const c = (await app.state()).shell.space.color;
        return c !== was ? c : null;
      }, 5000, 'the colour from the wheel');
      check('a point on the wheel gives the space a colour that is none of the twelve', /^#[0-9a-f]{6}$/.test(own) && !s.shell.colors.includes(own), own);
      await waitFor(() => cfg().includes(own), 5000, 'the colour to be saved');
      check('the colour is saved in the config, and the rail and the tile take it at once', (await app.shell('getComputedStyle(document.querySelector(".win")).getPropertyValue("--sc").trim()')) === own && (await css(tile, 'boxShadow')).includes(rgb(own)));
      await app.type('look-hex', '#123abc');
      await waitFor(async () => (await app.state()).shell.space.color === '#123abc', 5000, 'the typed colour');
      check('a colour typed as a code is taken too', true);

      // A loud colour tints the window; it doesn't paint it. Lime green: the side bar and the
      // frame around the page take quiet tones of green, and only the tile's ring is lime.
      const lime = '#a6ff00';
      await app.type('look-hex', lime);
      await waitFor(async () => (await app.state()).shell.space.color === lime, 5000, 'lime');
      const scheme = (await app.state()).shell.theme === 'paper' ? 'light' : 'dark';
      const want = tones(lime, scheme);
      const drawn = await waitFor(async () => {
        const d = await app.shell(`(() => { const rail = getComputedStyle(document.querySelector('.rail')).backgroundImage; return { frame: getComputedStyle(document.querySelector('.stage')).backgroundColor, rail, ring: getComputedStyle(document.querySelector('${tile}')).boxShadow, chip: getComputedStyle(document.querySelector('[data-k="idchip"]')).color }; })()`);
        return d.ring.includes(rgb(lime)) ? d : null;
      }, 5000, 'the window to take lime');
      const strength = (c) => Math.max(...channels(c)) - Math.min(...channels(c));
      check('with a lime-green space, the frame around the page is a quiet green, not lime', drawn.frame === rgb(want.band) && drawn.frame !== rgb(lime) && strength(drawn.frame) < 0.2 && channels(drawn.frame)[1] === Math.max(...channels(drawn.frame)), drawn.frame);
      check('the side bar runs between two quiet tones of green, and has no lime in it', drawn.rail.includes(rgb(want.railTop)) && drawn.rail.includes(rgb(want.railBottom)) && !drawn.rail.includes(rgb(lime)), drawn.rail);
      check("the colour itself is kept for small marks: the ring on the space's tile is lime", drawn.ring.includes(rgb(lime)) && drawn.chip === rgb(want.ink), drawn);
      const swatchPick = s.shell.colors[8];
      await app.click(`look-color-${swatchPick}`);
      await waitFor(async () => (await app.state()).shell.space.color === swatchPick && cfg().includes(swatchPick), 5000, 'the swatch colour to save');
      check('clicking one of the 12 swatches writes color: to the config', true);
      await app.command({ type: 'recolor-space', id: 'sp-alpha', color: was });
      await waitFor(async () => (await app.state()).shell.space.color === was, 5000, 'the colour to go back');

      // An icon in place of the initials: a built-in one, or text of your own.
      check('a space shows its initials until an icon is picked', JSON.stringify(await tileNow()) === JSON.stringify({ glyph: false, text: 'A' }), await tileNow());
      await app.click('look-icon-server');
      await waitFor(async () => (await tileNow()).glyph, 5000, 'the icon on the tile');
      check('a built-in icon takes the place of the initials', (await tileNow()).text === '' && (await app.state()).shell.space.icon === 'server');
      await waitFor(() => /^\s*icon: server$/m.test(cfg()), 5000, 'the icon to be saved');
      check('the icon is saved in the config', true);
      await app.type('look-text', 'HQ');
      await waitFor(async () => (await tileNow()).text === 'HQ', 5000, 'the typed icon');
      check('or a letter or two of your own', !(await tileNow()).glyph);
      await app.click('look-icon-none');
      await waitFor(async () => (await tileNow()).text === 'A' && !/^\s*icon:/m.test(cfg()), 5000, 'the initials to come back');
      check('choosing Initials puts them back and leaves nothing in the config', true);
      await app.click('look-done');
      await waitFor(async () => !(await app.state()).shell.look, 5000, 'the panel to close');

      // Apps are icons. The name is in the tooltip, and the site's own icon is used when there is one.
      const bar = await app.shell(`[...document.querySelectorAll('[data-k="appbar"] .app')].map((a) => ({ label: a.getAttribute('aria-label'), title: a.title, name: Boolean(a.querySelector('.t')), width: a.getBoundingClientRect().width, text: a.textContent.trim() }))`);
      check('every app on the bar is an icon, with its name in the tooltip and not beside it', bar.length >= 4 && bar.every((a) => !a.name && a.width <= 40 && a.label && a.title.startsWith(a.label) && a.text.length <= 2), bar);
      const long = 'app:sp-alpha:app-long';
      const longIcon = () => app.shell(`(() => { const a = document.querySelector('[data-k="app-${long}"] .ai'); return { img: a.querySelector('img')?.src.slice(0, 22) ?? null, glyph: Boolean(a.querySelector('svg.g')) }; })()`);
      await app.command({ type: 'open-app', id: long });
      await waitFor(async () => (await longIcon()).img, 8000, "the site's icon on the app");
      check("an app shows its site's own icon", (await longIcon()).img === 'data:image/png;base64,');
      await app.choose('app', long, 'Properties…');
      await waitFor(async () => (await app.state()).shell.look?.kind === 'app', 5000, "the app's panel");
      check("an app's panel has icons and no colour wheel", await app.seen('!document.querySelector(\'[data-k="look-wheel"]\') && document.querySelectorAll(\'[data-k^="look-icon-"]\').length > 40', "the app's icons").catch(() => false));
      await app.click('look-icon-book');
      await waitFor(async () => (await longIcon()).glyph, 5000, 'the chosen icon');
      check("an icon you pick takes the place of the site's", (await longIcon()).img === null && /^\s*-? ?\{?.*icon: book/m.test(cfg()) || (await waitFor(() => /icon: book/.test(cfg()), 3000, 'the save')));
      await app.click('look-icon-none');
      await waitFor(async () => (await longIcon()).img && !/icon: book/.test(cfg()), 5000, "the site's icon to come back");
      await app.click('look-done');
      // Its page closed, the app keeps the site's icon (and after a restart too: checked below).
      await app.command({ type: 'close-item', id: long });
      await waitFor(async () => (await app.state()).shell.groups.flatMap((g) => g.apps).find((a) => a.id === long).state === 'blank', 5000, "Long's page to close");
      check("an app whose page is closed still shows the site's icon", Boolean((await longIcon()).img));

      // A template is marked, not labelled; every group sits in a box that is barely there.
      const label = await app.shell(`(() => { const g = document.querySelector('[data-k="template-tpl-portal"]'); const m = g.querySelector('[data-k="template-mark-tpl-portal"]'); return { text: g.querySelector('.grp-l').textContent.trim(), tip: m?.title ?? null, width: m?.getBoundingClientRect().width ?? 0, words: document.querySelector('[data-k="appbar"]').textContent }; })()`);
      check('a template group shows its name and a small mark, and the word Template is gone from the app bar', label.text === 'Portal' && !/template/i.test(label.words) && /^Template: the same in every space it's placed in \(\d+ spaces?, version \d+\)$/.test(label.tip ?? '') && label.width > 0 && label.width <= 16, label);
      // A group's name is small and never wide: a long one is cut short, with the whole of it in the tooltip.
      const reading0 = (await app.state()).shell.groups.find((g) => g.name === 'Reading');
      await app.command({ type: 'rename-app-group', id: reading0.id, name: 'Reading and reference shelf' });
      const longName = await waitFor(() => app.shell(`(() => { const l = document.querySelector('[data-k="grouplabel-${reading0.id}"]'); const n = l.querySelector('.grp-n'); return n.textContent.startsWith('Reading and') ? { size: parseFloat(getComputedStyle(l).fontSize), width: l.getBoundingClientRect().width, cut: n.scrollWidth > n.clientWidth, tip: l.title } : null; })()`), 5000, 'the long name');
      check("a group's name is small, and a long one is cut short with the whole name in its tooltip", longName.size <= 11 && longName.width <= 96 && longName.cut && longName.tip.startsWith('Reading and reference shelf'), longName);
      await app.command({ type: 'rename-app-group', id: reading0.id, name: 'Reading' });
      await waitFor(async () => (await app.state()).shell.groups.some((g) => g.name === 'Reading'), 5000, 'the name to go back');
      const boxes = await app.shell(`[...document.querySelectorAll('[data-k="appbar"] .grp')].map((g) => { const cs = getComputedStyle(g); return { kind: g.dataset.k.split('-')[0], style: cs.borderTopStyle, width: cs.borderTopWidth, color: cs.borderTopColor }; })`);
      check('every app group, template or not, sits in a faint outline', boxes.some((b) => b.kind === 'template') && boxes.some((b) => b.kind === 'appgroup') && boxes.every((b) => b.style === 'solid' && b.width === '1px' && alphaOf(b.color) >= 0.04 && alphaOf(b.color) <= 0.2), boxes);

      // Polish: a colour behind a space's icon, rounded corners for the page, and a side bar
      // that is a gradient both ways.
      await app.command({ type: 'set-space-icon-background', id: 'sp-alpha', color: '#16324f' });
      const behind = await waitFor(async () => ((await css(tile, 'backgroundColor')) === rgb('#16324f') ? { ink: await css(tile, 'color') } : null), 5000, 'the tile to take the colour').catch(() => null);
      // The config file is written a moment after a change.
      const written = await waitFor(() => /icon_background: ["']#16324f["']/.test(cfg()), 5000, 'the colour to reach the config').catch(() => false);
      check("a colour picked for behind a space's icon fills its tile, with the icon in white to show on a dark one", behind?.ink === rgb('#ffffff') && written === true, { behind, written });
      await app.command({ type: 'look', kind: 'space', id: 'sp-alpha' });
      await app.click('look-bg-none');
      const lightTile = await waitFor(async () => (await css(tile, 'backgroundColor')) !== rgb('#16324f'), 5000, 'the tile to go light again').catch(() => false);
      const lightAgain = await waitFor(() => !/icon_background/.test(cfg()), 5000, 'the colour to go from the config').catch(() => false);
      check('the appearance panel takes it away again, and nothing is left in the config', lightTile === true && lightAgain === true, { lightTile, lightAgain });
      await app.command({ type: 'look-close' });
      const corner = await css('[data-k="stage"]', 'borderTopLeftRadius');
      const frame = await app.shell(`(() => { const a = document.querySelector('.stage').getBoundingClientRect(), b = document.querySelector('[data-k="stage"]').getBoundingClientRect(); return [b.left - a.left, b.top - a.top, a.right - b.right, a.bottom - b.bottom]; })()`);
      check("the page's place has rounded corners, inside a frame wide enough for them to show", corner === '10px' && frame.every((v) => v >= 4 && v <= 6), { corner, frame });
      const railBg = await css('.rail', 'backgroundImage');
      check('the side bar is a gradient down and across, with no hard line at its inner edge', (railBg.match(/linear-gradient/g) ?? []).length === 3 && (await css('.rail', 'borderRightWidth')) === '0px', railBg.slice(0, 240));
    });

    /* --- Phase 3A-2: themes, shape grammar, chrome-only invariant, and custom image icons --- */
    await attempt('themes and custom icons (3A-2)', async () => {
      const cfg = () => fs.readFileSync(env.config, 'utf8');
      const css = (sel, prop) => app.shell(`getComputedStyle(document.querySelector(${JSON.stringify(sel)}))[${JSON.stringify(prop)}]`);
      const numbers = (c) => (c.match(/\d*\.?\d+/g) ?? []).map(Number);
      const channels = (c) => (c.startsWith('color(') ? numbers(c).slice(0, 3) : numbers(c).slice(0, 3).map((x) => x / 255));
      const toHex = (c) => '#' + channels(c).map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
      const normBg = (bg) => (typeof bg === 'string' ? '#' + bg.replace(/^#/, '').slice(-6).toLowerCase() : '');

      // Open a page in Alpha so we can verify website prefers-color-scheme never flips across Paper <-> Slate.
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.command({ type: 'new-tab', url: `${site.url}/p1` });
      const pageTab = await app.activeAt('/p1');
      const pageDarkBefore = await app.ctl('evalItem', { id: pageTab.id, js: 'matchMedia("(prefers-color-scheme: dark)").matches' });

      // set-theme for each theme: html[data-theme], computed --chrome, window backgroundColor, and dark tile contrast.
      for (const theme of ['slate', 'graphite', 'paper']) {
        await app.command({ type: 'set-theme', theme });
        const got = await waitFor(async () => {
          const dt = await app.shell('document.documentElement.dataset.theme');
          if (dt !== theme) return null;
          const chrome = toHex(await css('body', 'backgroundColor'));
          const winBg = normBg(await app.ctl('windowBg'));
          const tileBg = toHex(await css('[data-k="space-sp-alpha"] .ico', 'backgroundColor'));
          const tileInk = toHex(await css('[data-k="space-sp-alpha"] .ico', 'color'));
          return { dt, chrome, winBg, tileBg, tileInk, cr: contrast(tileInk, tileBg) };
        }, 5000, `theme ${theme}`);
        const want = THEMES[theme];
        check(`theme ${theme} sets data-theme, --chrome, and window backgroundColor to THEMES.${theme}`, got.dt === theme && got.chrome === want.chrome && got.winBg === want.chrome, { got, want });
        if (theme !== 'paper') {
          check(`dark theme ${theme} space tile is not #eef1f3 and has >= 4.5 initials contrast`, got.tileBg !== '#eef1f3' && got.cr >= 4.5, got);
        } else {
          check('paper theme space tile has >= 4.5 initials contrast', got.cr >= 4.5, got);
        }
      }

      // Choosing Paper <-> Slate must NEVER flip a website's prefers-color-scheme.
      const pageDarkInPaper = await app.ctl('evalItem', { id: pageTab.id, js: 'matchMedia("(prefers-color-scheme: dark)").matches' });
      await app.command({ type: 'set-theme', theme: 'slate' });
      await waitFor(async () => (await app.shell('document.documentElement.dataset.theme')) === 'slate', 5000, 'slate theme');
      const pageDarkInSlate = await app.ctl('evalItem', { id: pageTab.id, js: 'matchMedia("(prefers-color-scheme: dark)").matches' });
      check('a page\'s matchMedia(prefers-color-scheme: dark) stays unchanged across Paper and Slate', pageDarkInPaper === pageDarkBefore && pageDarkInSlate === pageDarkBefore, { pageDarkBefore, pageDarkInPaper, pageDarkInSlate });

      // System mode follows osDark and View -> Appearance menu sets it.
      await app.ctl('barClick', { menu: 'View', path: ['Appearance', 'System'] });
      await waitFor(async () => /theme:\s*["']?system["']?/.test(cfg()), 5000, 'View -> Appearance -> System');
      await app.ctl('osDark', { dark: false });
      await waitFor(async () => (await app.shell('document.documentElement.dataset.theme')) === 'paper', 5000, 'System light -> paper');
      await app.ctl('osDark', { dark: true });
      await waitFor(async () => (await app.shell('document.documentElement.dataset.theme')) === 'slate', 5000, 'System dark -> slate');
      check('System mode follows OS appearance changes (dark -> Slate, light -> Paper) via View -> Appearance', true);

      // Shape grammar: .fav is a 50% circle; .ai and .ico are rounded squares (~27%).
      const shapes = await app.shell(`(() => {
        const measure = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const br = parseFloat(getComputedStyle(el).borderTopLeftRadius);
          return { w: r.width, br, ratio: r.width > 0 ? br / r.width : 0 };
        };
        return { fav: measure('.tab .fav'), ai: measure('[data-k="appbar"] .ai'), ico: measure('[data-k="space-sp-alpha"] .ico') };
      })()`);
      check('shape grammar: .fav is a circle (50%) while .ai and .ico are rounded squares (~27%)',
        shapes.fav && shapes.ai && shapes.ico &&
        shapes.fav.ratio >= 0.48 &&
        shapes.ai.ratio >= 0.22 && shapes.ai.ratio <= 0.34 &&
        shapes.ico.ratio >= 0.22 && shapes.ico.ratio <= 0.34,
        shapes,
      );

      // Custom image icons for Space and App (via E2E nextIconFile hook, no OS dialog block).
      // Covers every advertised extension (.png, .jpg, .jpeg), 0700/0600 permissions, EXIF stripping,
      // 20000x20000 decompression-bomb rejection before decode, and .svg/.gif rejection.
      const samplePng = path.join(env.dir, 'custom-logo.png');
      const sampleJpg = path.join(env.dir, 'custom-logo.jpg');
      const sampleJpeg = path.join(env.dir, 'custom-logo.jpeg');
      const bombPng = path.join(env.dir, 'bomb-20000.png');
      const sampleSvg = path.join(env.dir, 'bad-logo.svg');
      const sampleGif = path.join(env.dir, 'bad-logo.gif');
      const jpegBuf = Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAIAAgAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAv/aAAwDAQACEQMRAD8A5uiiiv7kP4fCiiigD//Q5uiiiv7kP4fCiiigD//Z', 'base64');
      fs.writeFileSync(samplePng, png(32, 160, 220));
      fs.writeFileSync(sampleJpg, jpegBuf);
      fs.writeFileSync(sampleJpeg, jpegBuf);
      const bombBuf = Buffer.from(png(32, 160, 220));
      bombBuf.writeUInt32BE(20000, 16);
      bombBuf.writeUInt32BE(20000, 20);
      fs.writeFileSync(bombPng, bombBuf);
      fs.writeFileSync(sampleSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      fs.writeFileSync(sampleGif, Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary'));

      // Space custom image icon (.png): import -> config ref + 128x128 file (0600) in icons/ (0700) -> rendered img.icimg.
      await app.command({ type: 'look', kind: 'space', id: 'sp-alpha' });
      await waitFor(() => app.shell('Boolean(document.querySelector(\'[data-k="look-icon-image"]\'))'), 5000, 'Choose image button');
      await app.ctl('nextIconFile', { file: samplePng });
      await app.click('look-icon-image');
      const spaceRef = await waitFor(() => {
        const m = cfg().match(/icon:\s*["']?(image:[a-f0-9]{16}\.png)["']?/);
        return m ? m[1] : null;
      }, 5000, 'space image icon ref in config');
      const iconsDir = path.join(path.dirname(env.config), 'icons');
      const storedFile = path.join(iconsDir, spaceRef.slice('image:'.length));
      const storedPng = fs.existsSync(storedFile) ? fs.readFileSync(storedFile) : null;
      const storedDims = storedPng && storedPng.length >= 24 ? { w: storedPng.readUInt32BE(16), h: storedPng.readUInt32BE(20) } : null;
      const dirMode = fs.statSync(iconsDir).mode & 0o777;
      const fileMode = fs.statSync(storedFile).mode & 0o777;
      const renderedSpaceImg = await waitFor(() => app.shell(`(() => {
        const img = document.querySelector('[data-k="space-sp-alpha"] .ico img.icimg');
        const txt = document.querySelector('[data-k="look-text"]')?.value ?? '';
        return img && img.complete && img.naturalWidth > 0 ? { w: img.naturalWidth, h: img.naturalHeight, dataUri: img.src.startsWith('data:image/png;base64,'), txt } : null;
      })()`), 5000, 'space custom image to render');
      check('Space Choose image… imports a 128x128 PNG (0600) under <configDir>/icons (0700), writes image:<hash>.png, and renders via data: URI',
        storedDims?.w === 128 && storedDims?.h === 128 && dirMode === 0o700 && fileMode === 0o600 && renderedSpaceImg.w === 128 && renderedSpaceImg.h === 128 && renderedSpaceImg.dataUri && renderedSpaceImg.txt === '',
        { spaceRef, storedDims, dirMode: dirMode.toString(8), fileMode: fileMode.toString(8), renderedSpaceImg },
      );

      // Verify .jpg and .jpeg (every remaining advertised format) import cleanly to 128x128 EXIF-stripped PNGs.
      let jpgRef = null;
      for (const [label, file] of [['.jpg', sampleJpg], ['.jpeg', sampleJpeg]]) {
        await app.ctl('nextIconFile', { file });
        await app.click('look-icon-image');
        const ref = await waitFor(() => {
          const m = cfg().match(/icon:\s*["']?(image:[a-f0-9]{16}\.png)["']?/);
          return m && m[1] !== spaceRef ? m[1] : null;
        }, 5000, `${label} icon ref in config`);
        jpgRef = ref;
        const f = path.join(iconsDir, ref.slice('image:'.length));
        const buf = fs.readFileSync(f);
        check(`Space Choose image… imports ${label} to a 128x128 EXIF-stripped PNG`,
          buf.readUInt32BE(16) === 128 && buf.readUInt32BE(20) === 128 && !buf.includes(Buffer.from('Exif')),
          { label, ref, w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) },
        );
      }

      // 20000x20000 PNG decompression bomb is rejected before decode and leaves current icon intact.
      await app.ctl('nextIconFile', { file: bombPng });
      await app.click('look-icon-image');
      const bombNotice = await waitFor(async () => (await app.state()).shell.notice, 5000, 'bomb rejection notice');
      check('oversized-dimension PNG (20000x20000) is refused before decode without changing the icon', /dimensions are too large/i.test(bombNotice) && cfg().includes(jpgRef), { bombNotice });
      await app.command({ type: 'dismiss-notice' });

      // Unsupported formats (.svg, .gif) are rejected cleanly with an in-window notice and leave icon unchanged.
      for (const [label, file] of [['SVG', sampleSvg], ['GIF', sampleGif]]) {
        await app.ctl('nextIconFile', { file });
        await app.click('look-icon-image');
        const notice = await waitFor(async () => (await app.state()).shell.notice, 5000, `${label} rejection notice`);
        check(`${label} icon uploads are rejected cleanly with a notice and leave the existing icon intact`, /unsupported icon image format/i.test(notice) && cfg().includes(jpgRef), { label, notice });
        await app.command({ type: 'dismiss-notice' });
      }

      // Reset Space icon back to Initials.
      await app.click('look-icon-none');
      await waitFor(async () => (await app.state()).shell.space.icon === null && !cfg().includes(jpgRef), 5000, 'space icon reset');
      check('Space custom image icon resets cleanly back to Initials', true);

      // Local App custom image icon: import -> rendered img.icimg -> reset back to Site icon.
      const localApp = (await app.state()).shell.groups.find((g) => g.kind === 'local' || g.kind === 'loose')?.apps[0];
      await app.command({ type: 'look', kind: 'app', id: localApp.id });
      await waitFor(() => app.shell('Boolean(document.querySelector(\'[data-k="look-preview"].ai\')) && Boolean(document.querySelector(\'[data-k="look-icon-image"]\'))'), 5000, 'app Look panel');
      await app.ctl('nextIconFile', { file: samplePng });
      await app.click('look-icon-image');
      const renderedAppImg = await waitFor(() => app.shell(`(() => {
        const img = document.querySelector('[data-k="app-${localApp.id}"] .ai img.icimg');
        return img && img.complete && img.naturalWidth > 0 ? { w: img.naturalWidth, h: img.naturalHeight, dataUri: img.src.startsWith('data:image/png;base64,') } : null;
      })()`), 5000, 'app custom image to render');
      const appWritten = await waitFor(() => cfg().includes(spaceRef), 5000, 'app image icon ref in config').catch(() => false);
      check('App Choose image… imports and renders a 128x128 PNG inside the app bar icon',
        renderedAppImg.w === 128 && renderedAppImg.h === 128 && renderedAppImg.dataUri && appWritten === true,
        { renderedAppImg, appWritten },
      );
      await app.click('look-icon-none');
      await waitFor(async () => !cfg().includes(spaceRef), 5000, 'app icon reset');
      check('App custom image icon resets cleanly back to Site icon', true);
      await app.command({ type: 'look-close' });
    });

    /* --- rearranging: nothing moves until you ask, and then everything can --- */
    await attempt('rearranging', async () => {
      await app.command({ type: 'look-close' });
      const cfg = () => fs.readFileSync(env.config, 'utf8');
      const rail = async () => (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? ['|'] : r.kind === 'group' ? [`${r.name}:`, ...r.spaces.map((x) => x.name)] : r.spaces.map((x) => x.name))).join(' ');
      const bar = async () => (await app.state()).shell.groups.map((g) => `${g.name || 'loose'}[${g.apps.map((a) => a.name)}]`).join(' ');
      const tabs = async () => (await app.state()).shell.tabs.map((t) => t.id);
      const sel = (id) => `[data-k="${id}"]`;
      const pickable = () => app.shell(`['[data-k="space-sp-alpha"]', '[data-k="group-grp-main"]', '[data-k^="sep-"]', '[data-k="appbar"] .app', '[data-k="appbar"] .grp-l'].map((q) => document.querySelector(q).draggable)`);
      await app.command({ type: 'new-tab', url: `${site.url}/p2` });
      const tab = await app.activeAt('/p2');
      s = await app.state();
      const reading = s.shell.groups.find((g) => g.name === 'Reading');
      const tools = s.shell.groups.find((g) => g.name === 'Defaults');
      // Let any save still on its way land first, so a change seen below is one made below.
      await sleep(700);
      const before = { rail: await rail(), bar: await bar(), tabs: await tabs(), config: cfg() };

      // In normal use: nothing can be picked up, and a drag that is forced lands nowhere.
      check('in normal use nothing on the rail or the app bar can be picked up', (await pickable()).every((d) => d === false), await pickable());
      const started = [await app.drag(sel('space-sp-bravo'), sel('space-sp-alpha')), await app.drag(sel('group-grp-main'), sel('rail-end')), await app.drag(sel(`app-${tools.apps[1].id}`), sel(`app-${tools.apps[0].id}`)), await app.drag(sel(`grouplabel-${reading.id}`), sel('template-tpl-portal'))];
      await app.drag(sel(`tab-${tab.id}`), sel('appbar'));
      await sleep(700);
      check('a drag in normal use moves nothing: no space, group or app, and a tab dropped on the app bar stays a tab', started.every((x) => x === false) && (await rail()) === before.rail && (await bar()) === before.bar && cfg() === before.config, { started, rail: await rail(), bar: await bar() });
      // The same with the mouse itself: pressing on a space and moving starts no drag at all.
      const idle = await app.ctl('mouseDrag', { from: sel('space-sp-bravo'), to: sel('space-sp-alpha') });
      await sleep(400);
      check('pressing and moving the mouse on a space starts no drag in normal use', idle === null && (await rail()) === before.rail && (await app.state()).activeSpace === 'sp-alpha', idle);
      // Tabs are the exception, as in any browser: they reorder among themselves at any time.
      await app.drag(sel(`tab-${tab.id}`), sel(`tab-${before.tabs[0]}`));
      await waitFor(async () => (await tabs())[0] === tab.id, 5000, 'the dragged tab to move');
      check('tabs still reorder among themselves by dragging', true);

      // Rearrange: one deliberate step, and it says what it is for.
      check('every menu on the rail and the app bar offers Rearrange', (await Promise.all([app.menu('rail'), app.menu('space', 'sp-alpha'), app.menu('group', 'grp-main'), app.menu('appbar'), app.menu('app-group', reading.id), app.menu('template', 'tpl-portal'), app.menu('app', reading.apps[0].id)])).every((m) => m.some((i) => i.label === 'Rearrange…')));
      await app.click('arrange');
      await waitFor(async () => (await app.state()).shell.arranging, 3000, 'rearranging to start');
      const stage = () => app.shell('document.querySelector(\'[data-k="stage"]\').getBoundingClientRect().top');
      await app.seen('Boolean(document.querySelector(\'[data-k="arranging"]\'))', 'the bar').catch(() => {});
      check('Rearrange shows a bar that says what it is for, and now things can be picked up', /drag spaces, groups and apps/.test(await app.shell('document.querySelector(\'[data-k="arranging"]\')?.textContent ?? ""')) && (await pickable()).every(Boolean), await pickable());
      const pageTop = await waitFor(async () => {
        const at = await app.ctl('bounds', { id: (await app.state()).shell.active.id });
        return Math.abs(at.y - (await stage())) < 2 ? at.y : null;
      }, 5000, 'the page to move down under the bar').catch(() => null);
      check('the page moves down to make room for the bar, and is not drawn over it', pageTop !== null, await stage());

      // A space before another.
      await app.drag(sel('space-sp-bravo'), sel('space-sp-alpha'));
      await waitFor(async () => (await rail()) === before.rail.replace('Alpha Bravo', 'Bravo Alpha'), 5000, 'the dragged space to move');
      check('dragging a space onto another puts it before that one, and nothing else moves', true);
      await waitFor(() => /spaces:\s*\n?\s*-?\s*\[?\s*-?\s*sp-bravo[\s,\S]{0,12}sp-alpha/.test(cfg()), 5000, 'the new order to be saved');
      check('the new order is saved in the config', true);
      // A rail group, whole, to the end and back to where it was.
      const mid = await rail();
      const block = /Main:[^|]*/.exec(mid)[0].trim();
      await app.drag(sel('group-grp-main'), sel('rail-end'));
      await waitFor(async () => (await rail()).endsWith(block), 5000, 'the group to move to the end');
      check('a rail group drags as a whole, with its spaces', (await rail()).split(' ').sort().join(' ') === mid.split(' ').sort().join(' '), await rail());
      await app.drag(sel('group-grp-main'), '[data-k^="sep-"]');
      await waitFor(async () => (await rail()) === mid, 5000, 'the group to go back');
      check('and back before the separator puts the rail as it was', true);

      // On the app bar: a group among the groups, an app into a group, an app before another.
      await app.drag(sel(`grouplabel-${reading.id}`), sel('template-tpl-portal'));
      await waitFor(async () => (await bar()).startsWith('Reading['), 5000, 'the app group to move first');
      check('an app group drags in front of a template group', (await bar()).replace(/\[[^\]]*\]/g, '') === 'Reading Portal Defaults', await bar());
      await waitFor(() => parse(cfg()).spaces.find((x) => x.id === 'sp-alpha').app_bar?.[0] === reading.id, 5000, 'the order to be saved');
      check('the order of the groups is saved in the config', true);
      await app.drag(sel(`app-${tools.apps[1].id}`), sel(`app-${tools.apps[0].id}`));
      await waitFor(async () => (await app.state()).shell.groups.find((g) => g.id === tools.id).apps[0].id === tools.apps[1].id, 5000, 'the app to move');
      check('an app drags before another', true);
      await app.drag(sel(`tab-${tab.id}`), sel('appbar'));
      const promoted = await waitFor(async () => (await app.state()).shell.groups.find((g) => g.kind === 'loose')?.apps[0], 5000, 'the tab to become an app');
      check('while rearranging, a tab dropped on the app bar becomes an app', (await tabs()).includes(tab.id) === false);
      await app.drag(sel(`app-${promoted.id}`), sel(`appgroup-${reading.id}`));
      await waitFor(async () => (await app.state()).shell.groups.find((g) => g.id === reading.id).apps.length === 2, 5000, 'the app to join the group');
      check('an app dropped on a group joins it', true);

      // Something dragged in from outside the shell (out of a page, a remote session, another app)
      // moves nothing, even while rearranging and even if it claims to carry one of Bulkhead's own.
      const r1 = await rail();
      await app.shell(`(() => {
        const to = document.querySelector('[data-k="space-sp-bravo"]');
        const dt = new DataTransfer();
        dt.setData('application/x-bulkhead-space', 'sp-alpha');
        dt.setData('text/uri-list', 'https://example.com/picture.png');
        to.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
        const refused = to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        return refused;
      })()`);
      await sleep(600);
      check('a drag the shell did not start moves nothing, whatever it says it carries', (await rail()) === r1, await rail());

      // With the mouse itself, through Chromium's own drag handling: a space, then an app group.
      const r0 = await rail();
      const carried = await app.ctl('mouseDrag', { from: sel('space-sp-alpha'), to: sel('space-sp-bravo') });
      await waitFor(async () => (await rail()) === r0.replace('Bravo Alpha', 'Alpha Bravo'), 5000, 'the space dragged with the mouse to move').catch(() => {});
      check('while rearranging, pressing and moving the mouse picks a space up, and dropping it moves it', carried?.includes('application/x-bulkhead-space') && (await rail()) === r0.replace('Bravo Alpha', 'Alpha Bravo'), { carried, rail: await rail() });
      const carriedGroup = await app.ctl('mouseDrag', { from: sel(`grouplabel-${reading.id}`), to: sel(`template-${tools.id}`) });
      await waitFor(async () => (await bar()).replace(/\[[^\]]*\]/g, '') === 'Portal Reading Defaults', 5000, 'the group dragged with the mouse to move').catch(() => {});
      check('and the same for a group on the app bar, by its name', carriedGroup?.includes('application/x-bulkhead-bargroup') && (await bar()).replace(/\[[^\]]*\]/g, '') === 'Portal Reading Defaults', { carriedGroup, bar: await bar() });

      await app.click('arrange-done');
      await waitFor(async () => !(await app.state()).shell.arranging, 3000, 'rearranging to end');
      await app.seen('!document.querySelector(\'[data-k="arranging"]\')', 'the bar to go').catch(() => {});
      check('Done ends it: the bar goes and nothing can be picked up again', !(await app.shell('Boolean(document.querySelector(\'[data-k="arranging"]\'))')) && (await pickable()).every((d) => d === false));

      // Going back to a page ends it too: one click in the page, and the layout is held still.
      await app.command({ type: 'new-tab', url: `${site.url}/p2` });
      const pg = await app.activeAt('/p2');
      await app.click('arrange');
      await waitFor(async () => (await app.state()).shell.arranging, 3000, 'rearranging to start again');
      await app.ctl('click', { id: pg.id, x: 40, y: 40 });
      await waitFor(async () => !(await app.state()).shell.arranging, 3000, 'a click in the page to end rearranging').catch(() => {});
      check('a click in a page ends rearranging at once', !(await app.state()).shell.arranging && (await app.seen('[...document.querySelectorAll(\'.rail .sp\')].every((b) => !b.draggable)', 'the rail to lock').catch(() => false)));
      await app.command({ type: 'close-item', id: pg.id });
    });

    /* --- an incognito space forgets --- */
    await attempt('incognito', async () => {
      // Incognito: what a space stored is gone once it closes.
      await app.ctl('answer', { confirm: true });
      await app.command({ type: 'set-space-incognito', id: 'sp-charlie', on: true });
      await app.command({ type: 'select-space', id: 'sp-charlie' });
      await app.command({ type: 'new-tab', url: `${site.url}/login?name=carol` });
      const c1 = await app.activeAt('/account');
      check('an incognito space works like any other while it is open', (await who(c1.id)) === 'Signed in as carol');
      const chip = await app.shell('document.querySelector(\'[data-k="idchip"]\')?.textContent');
      check('the identity chip says the space is incognito', /incognito/.test(chip), chip);
      await app.command({ type: 'close-space', id: 'sp-charlie' });
      await app.command({ type: 'select-space', id: 'sp-charlie' });
      await app.command({ type: 'new-tab', url: `${site.url}/account` });
      const c2 = await app.activeAt('/account');
      check('closing an incognito space wipes its sign-ins', (await who(c2.id)) === 'Not signed in', await who(c2.id));
      await app.ctl('answer', {});
    });

    /* --- quit and reopen: everything comes back, asleep until you look --- */
    await app.command({ type: 'select-space', id: 'sp-alpha' });
    await app.command({ type: 'select-item', id: a1.id });
    await app.ctl('settle');
    const before = await app.state();
    const first = await app.quit();
    check('the app quits cleanly', first.code === 0 && first.signal === null, first);
    const savedState = JSON.parse(fs.readFileSync(path.join(env.userData, 'state.json'), 'utf8'));
    check('what was in front is what was saved', before.shell.active?.id === a1.id && savedState.spaces['sp-alpha'].active === a1.id, { front: before.shell.active?.id, saved: savedState.spaces['sp-alpha'].active });
    const quitOutput = app.output;
    check('a certificate accepted before the quit is in the saved state, for its own space only', secure !== null && Boolean(savedState.certificates?.['sp-bravo']?.[`localhost:${secure.port}`]) && Object.keys(savedState.certificates ?? {}).join() === 'sp-bravo', savedState.certificates);

    app = await new App(env).start();
    s = await waitFor(async () => {
      const st = await app.state();
      return st.shell.active && !st.shell.active.loading && st.shell.active.url.includes('/account') ? st : null;
    }, 15000, 'the restored page');
    const tabsOf = (st, space) => st.items.filter((i) => i.spaceId === space && i.kind === 'tab').map((i) => i.url).sort();
    check('after a restart the same space and tab are in front', s.activeSpace === 'sp-alpha' && s.shell.active.id === a1.id, s.shell.active);
    check("every space's tabs are back", JSON.stringify(tabsOf(s, 'sp-alpha')) === JSON.stringify(tabsOf(before, 'sp-alpha')) && JSON.stringify(tabsOf(s, 'sp-bravo')) === JSON.stringify(tabsOf(before, 'sp-bravo')), { now: tabsOf(s, 'sp-bravo'), before: tabsOf(before, 'sp-bravo') });
    check('only the space in front is opened; restored tabs elsewhere stay asleep and cost nothing', s.spaces.find((x) => x.id === 'sp-alpha').opened && !s.spaces.find((x) => x.id === 'sp-bravo').opened && s.items.filter((i) => i.spaceId === 'sp-bravo').every((i) => i.state === 'sleeping' && i.pid === null), s.spaces);
    check('the restored page is still signed in', (await who(a1.id)) === 'Signed in as alice', await who(a1.id));
    check('the space added before the restart is still in the rail', s.shell.rail.some((r) => r.kind !== 'separator' && r.spaces.some((x) => x.name === 'Delta')));
    const longApp = s.shell.groups.flatMap((g) => g.apps).find((a) => a.name === 'Long');
    check("an app that isn't open shows its site's icon after a restart, and the groups keep their order", longApp?.state === 'blank' && /^data:image\/png;base64,/.test(longApp.favicon ?? '') && s.shell.groups.map((g) => g.name).join(' ').startsWith('Portal Reading Defaults'), { longApp, groups: s.shell.groups.map((g) => g.name) });
    check('a restart never comes back rearranging', s.shell.arranging === false);
    check('an incognito space comes back with its layout and none of its tabs', s.items.every((i) => i.spaceId !== 'sp-charlie') && s.shell.rail.some((r) => r.kind !== 'separator' && r.spaces.some((x) => x.id === 'sp-charlie' && x.incognito)));
    // Bravo's tab with the long history: asleep until it's looked at.
    const long = s.items.find((i) => i.spaceId === 'sp-bravo' && i.url.includes('/long'));
    await app.command({ type: 'select-item', id: long.id });
    const woke = await waitFor(async () => {
      const st = await app.state();
      const a = st.shell.active;
      return a && a.id === long.id && a.state === 'awake' && !a.loading ? st.items.find((i) => i.id === a.id) : null;
    }, 15000, "Bravo's restored tab to wake");
    check('opening Bravo wakes its tab, signed in as bob, with its history', (await who(woke.id)) === 'Signed in as bob' && (await app.ctl('history', { id: woke.id })).urls.length >= 3);

    // The certificate accepted before the restart is still accepted, in its space, with no question.
    await attempt('a certificate accepted before a restart', async () => {
      const address = `https://localhost:${secure.port}/`;
      await app.command({ type: 'new-tab', url: address });
      const back = await waitFor(async () => {
        const a = (await app.state()).shell.active;
        return a && a.url === address && !a.loading && (a.error || a.title === 'Self-signed ok') ? a : null;
      }, 8000, 'the page to open or be refused');
      check('after a restart the certificate accepted before is still accepted in its space, and the page is still marked', back.error === null && back.unverified === true, { error: back.error, unverified: back.unverified });
      const spaceMenu = await app.menu('space', 'sp-bravo');
      const listed = spaceMenu.find((i) => i.label === 'Certificates Opened Anyway');
      check("the space's menu lists what it has accepted", Boolean(listed) && JSON.stringify(listed).includes(`localhost:${secure.port}`), spaceMenu.map((i) => i.label));
      await app.choose('space', 'sp-bravo', 'Certificates Opened Anyway', `localhost:${secure.port}`, 'Stop Opening');
      const gone = await waitFor(async () => {
        const a = (await app.state()).shell.active;
        return a?.error && a.certificate && !a.loading ? a : null;
      }, 8000, 'the page to be refused').catch(() => null);
      check('and taking it back there refuses the page', Boolean(gone));
      await app.command({ type: 'close-item', id: back.id });
    });

    const mem = await app.ctl('memory');
    console.log(`\nmemory now: ${mem.totalMB ?? '?'} MB in ${mem.rows.length} processes (base ${mem.baseMB ?? '?'} MB, of which GPU ${mem.gpuMB ?? '?'} MB)`);

    const second = await app.quit();
    check('the app quits cleanly again', second.code === 0 && second.signal === null, second);

    // The other half of the first check: the port that was refused does open when the test bundle
    // is told to allow it, so "nothing was listening" above was the refusal and not an accident.
    const openPort = await freePort();
    app = await new App(env).start(['--allow-remote-debugging', `--remote-debugging-port=${openPort}`]);
    check('(the same port does open when the test bundle is told to allow it)', (await waitFor(() => listening(openPort), 8000, 'the debugging port').catch(() => false)) === true);
    const third = await app.quit();
    check('the app quits cleanly a third time', third.code === 0 && third.signal === null, third);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    const restarted = log.split('\n').filter((l) => /load failed/.test(l) && l.includes('/go?to='));
    check("a page load restarted under the other name isn't logged as a failed one", restarted.length === 0, restarted.slice(0, 2));
    check('nothing uncaught in the log, and no error dialog at shutdown', bad.length === 0 && !/Uncaught Exception/i.test(quitOutput + app.output), bad.slice(0, 3));
  } catch (e) {
    check(`the run finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }

  await secure?.close().catch(() => {});
  return { dir: env.dir, output: () => app.output };
}

/* ---------- Pass 3B: global status bar & reliable alerts ---------- */

async function statusBarChecks(site) {
  const env = setup(site.url);
  // Configure fast space sleep & policies, a counted /count app and an uncounted /badge app in Bravo,
  // plus a local agent allowed to warp Bravo so we can verify lent-app anti-spoofing in real Electron.
  fs.writeFileSync(
    env.config,
    `# Status bar E2E config
version: 1
defaults:
  lifecycle: { apps: standard, tabs: aggressive }
  policies:
    standard: { freeze_after: 2m, sleep_after: 4m }
    aggressive: { freeze_after: 1m, sleep_after: 2m }
  space_sleep_after: 4m
site_rules: []
extensions:
  - { id: ext-fixture, name: Fixture, mode: carry_along, path: ${JSON.stringify(env.ext)} }
agents:
  - { id: ag-claude, name: Claude, color: "#7f99ef", connect: [mcp] }
rail:
  - spaces: [sp-alpha, sp-bravo, sp-incog]
spaces:
  - id: sp-alpha
    name: Alpha
    color: "#46b98f"
    apps:
      - { id: app-alpha, name: AlphaHome, url: "${site.url}/p1", mode: follow }
  - id: sp-bravo
    name: Bravo
    color: "#e27c6b"
    lifecycle: { apps: standard, tabs: aggressive }
    agent: { allow_warp: true, navigation: ["127.0.0.1"] }
    apps:
      - { id: app-count, name: Inbox, url: "${site.url}/count?t=(7)%20Inbox", mode: return, count: true, count_from: auto }
      - { id: app-badge, name: Chat, url: "${site.url}/badge", mode: follow, count_from: auto }
      - { id: app-notify, name: Alerts, url: "${site.url}/notify", mode: follow, count: true, count_from: notifications }
  - id: sp-incog
    name: Secret
    color: "#9b7fd4"
    incognito: true
    apps:
      - { id: app-secret, name: SecretMail, url: "${site.url}/count?t=(9)%20Secret", mode: return, count: true, count_from: auto }
`,
  );

  let app = await new App(env).start(['--warm-counted-ms=60000']);
  const cfg = () => fs.readFileSync(env.config, 'utf8');
  let quitOutput = '';

  try {
    await waitFor(async () => (await app.state()).shell.space?.id === 'sp-alpha', 15000, 'status bar E2E app to start');

    await attempt('Pass 3B: status bar chips, badge hook, doze, pressure, lent anti-spoof, and warm restart', async () => {
      // 1. Baseline geometry before any chips appear.
      const baseGeom = await app.shell(`(() => {
        const addr = document.querySelector('.addr').getBoundingClientRect();
        const stage = document.querySelector('.stage').getBoundingClientRect();
        return { addrH: Math.round(addr.height), stageTop: Math.round(stage.top), stageH: Math.round(stage.height), stageW: Math.round(stage.width) };
      })()`);

      // 2. Open Bravo's counted /count app, /badge app, and a normal tab.
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.command({ type: 'open-app', id: 'app:sp-bravo:app-count' });
      await waitFor(async () => (await app.state()).shell.active?.title === '(7) Inbox', 8000, '/count to load');
      await app.command({ type: 'open-app', id: 'app:sp-bravo:app-badge' });
      await waitFor(async () => (await app.state()).shell.active?.title === 'Badge App', 8000, '/badge to load');
      await app.command({ type: 'new-tab', url: `${site.url}/p1` });
      await app.activeAt('/p1');

      // Verify menu toggle "Include Count in Status Bar" writes count: true to YAML for app-badge.
      await app.choose('app', 'app:sp-bravo:app-badge', 'Include Count in Status Bar');
      await waitFor(() => {
        const bravo = parse(cfg()).spaces.find((s) => s.id === 'sp-bravo');
        return bravo?.apps?.find((a) => a.id === 'app-badge')?.count === true;
      }, 5000, 'menu toggle to persist count: true');
      check('Pass 3B: app menu toggle writes count: true to config YAML', true);

      // Verify native toString stealth and cross-origin iframe badge refusal on /badge.
      const badgeToStr = await app.ctl('evalItem', {
        id: 'app:sp-bravo:app-badge',
        js: '({ set: Function.prototype.toString.call(navigator.setAppBadge), clr: Function.prototype.toString.call(navigator.clearAppBadge), notif: Function.prototype.toString.call(window.Notification), sw: typeof ServiceWorkerRegistration !== "undefined" ? Function.prototype.toString.call(ServiceWorkerRegistration.prototype.showNotification) : "[native code]" })',
      });
      check('Pass 3B: proxied badge/notification hooks preserve native toString', /\[native code\]/.test(badgeToStr.set) && /\[native code\]/.test(badgeToStr.clr) && /\[native code\]/.test(badgeToStr.notif) && /\[native code\]/.test(badgeToStr.sw), badgeToStr);

      // Wait briefly for cross-origin iframe /badge-subframe (calling setAppBadge(99)) to run; must be ignored!
      await sleep(700);
      const afterIframe = (await app.state()).shell.counts;
      check('Pass 3B: cross-origin iframe setAppBadge(99) is ignored and Dock badge stays empty', !afterIframe.some((c) => c.app === 'app-badge') && (await app.ctl('dockBadge')) === '', afterIframe);

      // 3. Switch to Alpha: verify Bravo's /count chip shows 7 within 2s, geometry unchanged, zero title text in ShellState.counts, and hit-test works.
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      const chip7 = await waitFor(async () => {
        const c = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
        return c?.n === 7 && !c.stale ? c : null;
      }, 2000, 'chip 7 in Alpha');
      const domChip7 = await app.seen(`(() => {
        const el = document.querySelector('[data-k="count-sp-bravo-app-count"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const addr = document.querySelector('.addr').getBoundingClientRect();
        const stage = document.querySelector('.stage').getBoundingClientRect();
        return {
          text: el.querySelector('.n')?.textContent ?? '',
          hitOk: Boolean(hit && el.contains(hit)),
          addrH: Math.round(addr.height),
          stageTop: Math.round(stage.top),
          stageH: Math.round(stage.height),
          stageW: Math.round(stage.width),
        };
      })()`, 'chip 7 drawn in shell');
      check('Pass 3B: counted app in Bravo shows chip 7 from Alpha with zero title text in ShellState.counts', Boolean(chip7) && domChip7.text === '7' && !JSON.stringify((await app.state()).shell.counts).includes('(7)'), { chip7, domChip7 });
      check('Pass 3B: .addr height and .stage rect are pixel-identical with chips present, and chip passes elementFromPoint hit-test', domChip7.hitOk && domChip7.addrH === baseGeom.addrH && domChip7.stageTop === baseGeom.stageTop && domChip7.stageH === baseGeom.stageH && domChip7.stageW === baseGeom.stageW, { baseGeom, domChip7 });

      // 4. Hash change #n=12 updates chip to 12.
      await app.ctl('evalItem', { id: 'app:sp-bravo:app-count', js: 'location.hash = "#n=12"' });
      const chip12 = await waitFor(async () => {
        const c = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
        return c?.n === 12 ? c : null;
      }, 3000, 'chip to update to 12');
      check('Pass 3B: title hash change updates chip to 12', chip12.n === 12);

      // 5. /badge #n=5 shows 5, 25 rapid setAppBadge calls coalesce to 25 (L-1), #clear hides it,
      // and neither script-created about:blank iframes nor Service Workers leak to the Dock (M-1).
      await app.ctl('evalItem', { id: 'app:sp-bravo:app-badge', js: 'location.hash = "#n=5"' });
      const badge5 = await waitFor(async () => {
        const c = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-badge');
        return c?.n === 5 ? c : null;
      }, 3000, 'badge chip 5');
      const dock5 = await app.ctl('dockBadge');

      // L-1: 25 rapid setAppBadge calls must converge to 25 via trailing-edge coalescing (never stuck at 10).
      await app.ctl('evalItem', { id: 'app:sp-bravo:app-badge', js: 'for (let i = 1; i <= 25; i++) navigator.setAppBadge(i);' });
      const badge25 = await waitFor(async () => {
        const c = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-badge');
        return c?.n === 25 ? c : null;
      }, 3000, 'badge burst to coalesce to 25');
      check('Pass 3B: rapid 25-call setAppBadge burst coalesces to 25 on trailing edge (L-1)', badge25.n === 25 && (await app.ctl('dockBadge')) === '', badge25);

      // M-1a: script-created about:blank iframe (both contentWindow and frames[]) cannot leak to Dock or spoof chip.
      await app.ctl('evalItem', {
        id: 'app:sp-bravo:app-badge',
        js: `(async () => {
          const f = document.createElement('iframe');
          document.body.appendChild(f);
          await f.contentWindow.navigator.setAppBadge(44);
          await window[window.frames.length - 1].navigator.setAppBadge(45);
          return true;
        })()`,
      });
      await sleep(300);
      const dockAfterBlank = await app.ctl('dockBadge');
      const chipAfterBlank = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-badge');
      check('Pass 3B: script-created about:blank iframe setAppBadge never leaks to Dock or spoofs chip (M-1)', dockAfterBlank === '' && chipAfterBlank?.n === 25, { dockAfterBlank, chipAfterBlank });

      // M-1a2: parser-inserted <iframe> + frames[0], Range.insertNode, and Element.setHTMLUnsafe never leak to Dock.
      await app.command({ type: 'new-tab', url: `${site.url}/badge-dom` });
      const domBadgeTab = await app.activeAt('/badge-dom');
      const domBadgeRan = await app.ctl('evalItem', { id: domBadgeTab.id, js: 'window.__domBadge' });
      const dockImmediate = await app.ctl('dockBadge');
      await sleep(600);
      const dockSettled = await app.ctl('dockBadge');
      await app.command({ type: 'close-item', id: domBadgeTab.id });
      check('Pass 3B: parser <iframe>+frames[0], Range.insertNode, and setHTMLUnsafe setAppBadge never leak to Dock (M-1)', domBadgeRan?.parser && domBadgeRan?.range && domBadgeRan?.unsafe && dockImmediate === '' && dockSettled === '', { domBadgeRan, dockImmediate, dockSettled });

      // M-1b: Service Worker self.navigator.setAppBadge(46) never leaks to Dock and keeps native toString.
      const swOut = await app.ctl('evalItem', {
        id: 'app:sp-bravo:app-badge',
        js: `(async () => {
          const reg = await navigator.serviceWorker.register('/badge-sw.js');
          await navigator.serviceWorker.ready;
          return await new Promise((resolve) => {
            navigator.serviceWorker.addEventListener('message', (ev) => resolve(ev.data), { once: true });
            (reg.active || reg.installing || reg.waiting).postMessage('go');
          });
        })()`,
      });
      await sleep(300);
      const dockAfterSw = await app.ctl('dockBadge');
      check('Pass 3B: Service Worker self.navigator.setAppBadge never leaks to Dock (M-1)', swOut?.done === true && /\[native code\]/.test(swOut?.toStr ?? '') && dockAfterSw === '', { swOut, dockAfterSw });

      // M-2: cross-origin ad iframe + denied/default Notification calls never raise a count_from:notifications chip.
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.command({ type: 'open-app', id: 'app:sp-bravo:app-notify' });
      await waitFor(async () => (await app.state()).shell.active?.title === 'Notify App', 8000, '/notify to load');
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await sleep(600);
      const notifySpoof = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-notify');
      check('Pass 3B: denied Notification and cross-origin ad iframe Notification never raise chip (M-2)', !notifySpoof, notifySpoof);

      await app.ctl('evalItem', { id: 'app:sp-bravo:app-badge', js: 'location.hash = "#clear"' });
      const badgeCleared = await waitFor(async () => !(await app.state()).shell.counts.some((x) => x.space === 'sp-bravo' && x.app === 'app-badge'), 3000, 'badge chip to clear');
      check('Pass 3B: /badge sets chip 5, clearAppBadge hides it, and Dock badge stays empty', badge5.n === 5 && badgeCleared && dock5 === '' && (await app.ctl('dockBadge')) === '', { badge5, dock5 });

      // 6. Space doze (minute-ms 200): Bravo sleeps its other tab & unloads extension while counted app stays awake and updates.
      const dozed = await waitFor(async () => {
        const st = await app.state();
        const bravo = st.spaces.find((s) => s.id === 'sp-bravo');
        const tab = st.items.find((i) => i.spaceId === 'sp-bravo' && i.kind === 'tab');
        const cnt = st.items.find((i) => i.id === 'app:sp-bravo:app-count');
        return bravo?.dozing && bravo.extensions === 0 && tab?.state === 'sleeping' && cnt?.state === 'awake' ? { bravo, tab, cnt } : null;
      }, 10000, 'Bravo to enter space doze');
      await app.ctl('evalItem', { id: 'app:sp-bravo:app-count', js: 'location.hash = "#n=15"' });
      const chip15 = await waitFor(async () => {
        const c = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
        return c?.n === 15 && !c.stale ? c : null;
      }, 3000, 'dozing counted app to update to 15');
      check('Pass 3B: space doze sleeps other tabs and unloads extension while counted app stays awake and updates', Boolean(dozed) && chip15.n === 15, { dozed, chip15 });

      // 7. Memory pressure on: counted app freezes and chip goes stale (opacity 0.55) keeping 15.
      await app.ctl('pressure', { on: true });
      const frozenStale = await waitFor(async () => {
        const st = await app.state();
        const cnt = st.items.find((i) => i.id === 'app:sp-bravo:app-count');
        const chip = st.shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
        return (cnt?.state === 'frozen' || cnt?.state === 'sleeping') && chip?.stale === true && chip?.n === 15 ? { state: cnt.state, chip } : null;
      }, 10000, 'counted app to freeze/stale under pressure');
      const staleStyle = await app.seen(`(() => {
        const el = document.querySelector('[data-k="count-sp-bravo-app-count"]');
        return el?.classList.contains('stale') ? parseFloat(getComputedStyle(el).opacity) : null;
      })()`, 'stale chip opacity');
      await app.ctl('pressure', { on: false });
      check('Pass 3B: under memory pressure counted app freezes/sleeps and chip dims stale keeping last count', Boolean(frozenStale) && staleStyle < 0.65, { frozenStale, staleStyle });

      // 8. Clicking chip (open-count) switches to Bravo, wakes doze (reloading extension), and shows app-count.
      await app.click('count-sp-bravo-app-count');
      const opened = await waitFor(async () => {
        const st = await app.state();
        const bravo = st.spaces.find((s) => s.id === 'sp-bravo');
        return st.shell.space?.id === 'sp-bravo' && st.shell.active?.id === 'app:sp-bravo:app-count' && !bravo?.dozing && bravo?.extensions > 0 ? { active: st.shell.active.id, bravo } : null;
      }, 8000, 'open-count to switch to Bravo and reload extension');
      check('Pass 3B: clicking count chip jumps to space/app and exits doze reloading extensions', Boolean(opened), opened);

      // Ensure app-count is at 15 (if pressure slept & woke it back to return-mode home URL 7) before lend & restart.
      await app.ctl('evalItem', { id: 'app:sp-bravo:app-count', js: 'location.hash = "#n=15"' });
      await waitFor(async () => (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count')?.n === 15, 3000, 'app-count to be at 15 before lend');

      // 9. Lending counted app shows --agent mark, blocks live spoofing, AND blocks timers planted
      // while lent that fire AFTER the kill switch (M-3) until the user reloads.
      await app.command({ type: 'warp', what: 'app', id: 'app:sp-bravo:app-count', agent: 'ag-claude', mode: 'scripted' });
      const lentDom = await app.seen(`(() => {
        const el = document.querySelector('[data-k="count-sp-bravo-app-count"]');
        return el?.classList.contains('lent') && el.querySelector('.cchip-a') ? el.querySelector('.n')?.textContent : null;
      })()`, 'lent chip mark');
      await app.ctl('evalItem', {
        id: 'app:sp-bravo:app-count',
        js: 'document.title = "(99) Spoofed"; navigator.setAppBadge(88); setTimeout(() => { document.title = "(777) Planted"; navigator.setAppBadge(777); }, 350);',
      });
      await sleep(100);
      const afterSpoof = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
      check('Pass 3B: lent counted app shows agent mark and blocks title/badge spoofing', lentDom === '15' && afterSpoof?.lent === true && afterSpoof?.n === 15, { lentDom, afterSpoof });
      await app.command({ type: 'kill-switch' });
      await waitFor(async () => !(await app.state()).shell.counts.find((x) => x.app === 'app-count')?.lent, 5000, 'kill switch to return app');
      // Wait past the 350ms planted setTimeout: chip must stay stale at 15, never 777!
      await sleep(550);
      const afterPlantedTimer = (await app.state()).shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
      check('Pass 3B: timer planted while lent cannot spoof chip after kill switch (M-3)', afterPlantedTimer?.lent === false && afterPlantedTimer?.stale === true && afterPlantedTimer?.n === 15, afterPlantedTimer);

      // Switch back to Alpha before restart so Bravo starts unopened.
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await waitFor(async () => (await app.state()).shell.space?.id === 'sp-alpha', 5000, 'switch to Alpha');
    });

    const firstQuit = await app.quit();
    quitOutput = app.output;
    check('Pass 3B: app quits cleanly before restart check', firstQuit.code === 0 && firstQuit.signal === null, firstQuit);

    // 10. Restart with --warm-counted-ms=1500: starts with unopened Bravo showing stale chip 15,
    // then auto-warms Bravo in doze mode (extensions === 0, Alpha still active) to live chip 7.
    app = await new App(env).start(['--warm-counted-ms=1500']);
    await attempt('Pass 3B: restart stale restore and opt-in auto-warm in doze', async () => {
      const staleRestored = await waitFor(async () => {
        const st = await app.state();
        const bravo = st.spaces.find((s) => s.id === 'sp-bravo');
        const chip = st.shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
        return st.shell.space?.id === 'sp-alpha' && bravo?.opened === false && chip?.stale === true && chip?.n === 15 ? { bravo, chip } : null;
      }, 15000, 'stale chip 15 on restart before warm');
      check('Pass 3B: restart shows saved stale chip while Bravo is still unopened', Boolean(staleRestored), staleRestored);

      const warmed = await waitFor(async () => {
        const st = await app.state();
        const bravo = st.spaces.find((s) => s.id === 'sp-bravo');
        const incog = st.spaces.find((s) => s.id === 'sp-incog');
        const chip = st.shell.counts.find((x) => x.space === 'sp-bravo' && x.app === 'app-count');
        return st.shell.space?.id === 'sp-alpha' && bravo?.opened === true && bravo?.dozing === true && bravo?.extensions === 0 && incog?.opened === false && chip?.stale === false && chip?.n === 7 ? { bravo, incog, chip } : null;
      }, 12000, 'warmCounted to load Bravo counted app in doze');
      check('Pass 3B: auto-warm opens Bravo in background doze (no extensions), skips incognito, and refreshes live count without switching space', Boolean(warmed), warmed);
    });

    const secondQuit = await app.quit();
    check('Pass 3B: app quits cleanly after warm restart', secondQuit.code === 0 && secondQuit.signal === null, secondQuit);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Pass 3B: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(quitOutput + app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Pass 3B checks finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }
  return { dir: env.dir, output: () => app.output };
}

/* ---------- the run ---------- */

/* ---------- Pass 3C: always-present media controls & global silence ---------- */

async function mediaControlsChecks(site) {
  const env = setup(site.url);
  fs.writeFileSync(
    env.config,
    `# Media controls E2E config
version: 1
defaults:
  lifecycle: { apps: standard, tabs: aggressive }
  media_grace_after_pause: 2m
  policies:
    standard: { freeze_after: 1m, sleep_after: 2m }
    aggressive: { freeze_after: 1m, sleep_after: 2m }
  space_sleep_after: never
site_rules: []
extensions: []
agents:
  - { id: ag-claude, name: Claude, color: "#7f99ef", connect: [mcp] }
rail:
  - spaces: [sp-alpha, sp-bravo]
spaces:
  - id: sp-alpha
    name: Alpha
    color: "#46b98f"
    apps:
      - { id: app-chat, name: Chat, url: "${site.url}/media", mode: follow }
  - id: sp-bravo
    name: Bravo
    color: "#e27c6b"
    lifecycle: { apps: aggressive, tabs: aggressive }
    agent: { allow_warp: true, navigation: ["127.0.0.1"] }
`,
  );

  let app = await new App(env).start(['--warm-counted-ms=60000']);
  try {
    await waitFor(async () => (await app.state()).shell.space?.id === 'sp-alpha', 15000, 'media E2E app to start');

    await attempt('Pass 3C: MediaBar geometry, MediaSession transport, plain fallback, volume, mute composition, recency, grace lifecycle, and lent guard', async () => {
      const measureBar = () => app.shell(`(() => {
        const tools = document.querySelector('.tools').getBoundingClientRect();
        const mbar = document.querySelector('[data-k="media-bar"]').getBoundingClientRect();
        const label = document.querySelector('[data-k="media-label"]')?.textContent ?? '';
        const toggle = document.querySelector('[data-k="media-toggle"]');
        const tr = toggle.getBoundingClientRect();
        const hit = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
        return {
          toolsW: Math.round(tools.width),
          toolsH: Math.round(tools.height),
          mbarW: Math.round(mbar.width),
          mbarH: Math.round(mbar.height),
          label,
          disabled: toggle.disabled,
          hitOk: Boolean(hit && toggle.contains(hit)),
        };
      })()`);

      const idleAlpha = await measureBar();
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      const idleBravo = await measureBar();
      check('Pass 3C: idle MediaBar shows Nothing playing with fixed 232px width in every space', idleAlpha.mbarW === 232 && idleBravo.mbarW === 232 && idleAlpha.toolsW === idleBravo.toolsW && idleAlpha.label === 'Nothing playing' && idleAlpha.disabled === true, { idleAlpha, idleBravo });

      await app.command({ type: 'new-tab', url: `${site.url}/media` });
      const mediaTab = await app.activeAt('/media');
      await waitFor(async () => {
        const st = await app.state();
        const src = st.shell.media.sources.find((s) => s.item === mediaTab.id);
        return src?.state === 'playing' && src.title === 'Client Hold Music' ? src : null;
      }, 8000, '/media to report playing MediaSession');

      const msToStr = await app.ctl('evalItem', {
        id: mediaTab.id,
        js: 'Function.prototype.toString.call(MediaSession.prototype.setActionHandler)',
      });
      check('Pass 3C: MediaSession.prototype.setActionHandler preserves native toString', /\[native code\]/.test(msToStr), msToStr);

      await app.command({ type: 'select-space', id: 'sp-alpha' });
      const playingAlpha = await waitFor(async () => {
        const g = await measureBar();
        return g.label.includes('Client Hold Music') && !g.disabled ? g : null;
      }, 4000, 'MediaBar to label Bravo media from Alpha');
      check('Pass 3C: MediaBar labels Bravo media from Alpha with identical width/.tools rect and passing toggle hit-test', playingAlpha.mbarW === idleAlpha.mbarW && playingAlpha.toolsW === idleAlpha.toolsW && playingAlpha.toolsH === idleAlpha.toolsH && playingAlpha.hitOk, { idleAlpha, playingAlpha });

      await app.click('media-toggle');
      const paused = await waitFor(async () => {
        const st = await app.state();
        const it = st.items.find((i) => i.id === mediaTab.id);
        const src = st.shell.media.sources.find((s) => s.item === mediaTab.id);
        return it?.title === 'did:pause' && src?.state === 'paused' ? { title: it.title, state: src.state } : null;
      }, 2500, '/media to pause via toggle');
      await app.click('media-next');
      const didNext = await waitFor(async () => (await app.state()).items.find((i) => i.id === mediaTab.id)?.title === 'did:nexttrack', 2500, 'did:nexttrack');
      await app.click('media-prev');
      const didPrev = await waitFor(async () => (await app.state()).items.find((i) => i.id === mediaTab.id)?.title === 'did:previoustrack', 2500, 'did:previoustrack');
      await app.click('media-toggle');
      const resumed = await waitFor(async () => {
        const st = await app.state();
        const it = st.items.find((i) => i.id === mediaTab.id);
        const src = st.shell.media.sources.find((s) => s.item === mediaTab.id);
        return it?.title === 'did:play' && src?.state === 'playing' ? true : null;
      }, 2500, '/media to resume via toggle');
      check('Pass 3C: MediaBar toggle/next/prev dispatch MediaSession actions cleanly across spaces', Boolean(paused) && didNext && didPrev && Boolean(resumed), { paused, didNext, didPrev, resumed });

      // Volume popover opens/closes cleanly and Media menu has required shortcuts.
      await app.click('media-vol');
      const popOpen = await app.seen(`Boolean(document.querySelector('[data-k="media-vol-pop"] [data-k="media-vol-slider"]'))`, 'volume popover to open');
      await app.shell('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
      const popClosed = await app.seen(`!document.querySelector('[data-k="media-vol-pop"]')`, 'volume popover to close');
      const mediaBarMenu = await app.ctl('barMenu', { menu: 'Media' });
      const labels = mediaBarMenu.map((x) => x.label);
      check('Pass 3C: volume popover opens/closes cleanly and Media menu has transport/mute/silence items', Boolean(popOpen) && Boolean(popClosed) && labels.some((l) => /Pause|Play/.test(l)) && labels.includes('Next Track') && labels.includes('Previous Track') && labels.includes('Mute All') && labels.some((l) => /Silence/.test(l)), { popOpen, popClosed, labels });

      await app.command({ type: 'volume', value: 0.3 });
      await sleep(250);
      const pageVol = await app.ctl('evalItem', { id: mediaTab.id, js: '({ vol: document.getElementById("a").volume, paused: document.getElementById("a").paused })' });
      // L-1: pristine setter from about:blank iframe & detached autoplay Audio() both get scaled to 0.3 while page reads 1.
      const bypassProbe = await app.ctl('evalItem', {
        id: mediaTab.id,
        js: `(async () => {
          const f = document.createElement('iframe');
          document.body.appendChild(f);
          const desc = Object.getOwnPropertyDescriptor(f.contentWindow.HTMLMediaElement.prototype, 'volume');
          const el = document.getElementById('a');
          desc.set.call(el, 1);
          const det = new Audio('/tone.wav');
          det.autoplay = true;
          await new Promise((r) => setTimeout(r, 150));
          const realHost = desc.get.call(el);
          const realDet = desc.get.call(det);
          const pageDet = det.volume;
          det.pause();
          f.remove();
          return { realHost, realDet, pageDet, pageHost: el.volume };
        })()`,
      });
      check('Pass 3C: global volume 0.3 leaves page volume getter at 1 and defends against pristine-setter bypass and detached autoplay Audio (L-1)', pageVol.vol === 1 && pageVol.paused === false && Math.abs(bypassProbe.realHost - 0.3) < 0.02 && Math.abs(bypassProbe.realDet - 0.3) < 0.02 && bypassProbe.pageHost === 1 && bypassProbe.pageDet === 1, { pageVol, bypassProbe });
      await app.command({ type: 'volume', value: 1 });

      await app.command({ type: 'new-tab', url: `${site.url}/media-plain` });
      const plainTab = await app.activeAt('/media-plain');
      // While <4s, non-MediaSession plainTab does not hijack steady MediaSession mediaTab; once >=4s it promotes cleanly.
      await waitFor(async () => {
        const m = (await app.state()).shell.media;
        return m.target === plainTab.id && m.sources.length >= 2 ? m : null;
      }, 8000, 'two sources with plainTab promoted after STEADY_MS');
      check('Pass 3C: two concurrent sources follow most recently started (no auto-pause)', (await app.state()).shell.media.target === plainTab.id && (await app.state()).shell.media.sources.filter((s) => s.state === 'playing').length === 2);

      // Pin plainTab so pausing it keeps MediaBar targeted on plainTab instead of jumping to still-playing mediaTab.
      await app.command({ type: 'media-target', item: plainTab.id });
      await app.click('media-toggle');
      const plainPaused = await waitFor(async () => {
        const p = await app.ctl('evalItem', { id: plainTab.id, js: 'document.getElementById("a").paused' });
        const src = (await app.state()).shell.media.sources.find((s) => s.item === plainTab.id);
        return p === true && src?.state === 'paused' ? true : null;
      }, 3500, 'plain audio to pause by fallback');
      await app.click('media-toggle');
      const plainPlaying = await waitFor(async () => !(await app.ctl('evalItem', { id: plainTab.id, js: 'document.getElementById("a").paused' })), 2500, 'plain audio to resume by fallback');
      check('Pass 3C: /media-plain pauses and resumes via HTMLMediaElement fallback', plainPaused === true && plainPlaying === true, { plainPaused, plainPlaying });

      const mediaMenu = await app.menu('media', null);
      const bravoEntry = mediaMenu.find((m) => m.label.includes('Client Hold Music'));
      await app.choose('media', null, bravoEntry.label, 'Control This');
      await waitFor(async () => (await app.state()).shell.media.target === mediaTab.id, 3000, 'Control This to pin Bravo media');
      check('Pass 3C: Control This in Media chevron menu switches target to chosen source', (await app.state()).shell.media.target === mediaTab.id);

      await app.command({ type: 'mute-space', id: 'sp-bravo', muted: true });
      await app.command({ type: 'mute-all', muted: true });
      const bothMuted = (await app.ctl('mutedOf', { id: plainTab.id })) === true && (await app.ctl('mutedOf', { id: mediaTab.id })) === true;
      await app.command({ type: 'mute-all', muted: false });
      const composedMute = (await app.ctl('mutedOf', { id: plainTab.id })) === false && (await app.ctl('mutedOf', { id: mediaTab.id })) === true;
      await app.command({ type: 'mute-space', id: 'sp-bravo', muted: false });
      check('Pass 3C: mute-all composes with mute-space without unmuting space-muted views', bothMuted && composedMute, { bothMuted, composedMute });

      await app.command({ type: 'warp', what: 'tab', id: mediaTab.id, agent: 'ag-claude', mode: 'interactive' });
      await waitFor(async () => (await app.state()).shell.media.sources.find((s) => s.item === mediaTab.id)?.lent === true, 3000, 'media source to show lent');
      await app.command({ type: 'media', action: 'pause', item: mediaTab.id });
      const lentNotice = (await app.state()).shell.notice ?? '';
      const stillPlayingAfterRefusal = !(await app.ctl('evalItem', { id: mediaTab.id, js: 'document.getElementById("a").paused' }));
      await app.command({ type: 'mute-all', muted: true });
      const lentMuted = await app.ctl('mutedOf', { id: mediaTab.id });
      await app.command({ type: 'mute-all', muted: false });
      check('Pass 3C: lent media refuses transport with notice while allowing mute', /Lent to Claude — take control first/.test(lentNotice) && stillPlayingAfterRefusal && lentMuted === true, { lentNotice, stillPlayingAfterRefusal, lentMuted });
      // M-2: agent plants a hijacked setActionHandler('pause') while lent; after kill-switch, user Pause
      // must NOT run the planted handler ('hijacked-by-agent') and MUST pause the real audio element!
      await app.ctl('evalItem', {
        id: mediaTab.id,
        js: 'navigator.mediaSession.setActionHandler("pause", () => { document.title = "hijacked-by-agent"; });',
      });
      await app.command({ type: 'kill-switch' });
      await waitFor(async () => !(await app.state()).shell.media.sources.find((s) => s.item === mediaTab.id)?.lent, 5000, 'kill switch to return mediaTab');
      await app.command({ type: 'media', action: 'pause', item: mediaTab.id });
      const postKillM2 = await waitFor(async () => {
        const pausedNow = await app.ctl('evalItem', { id: mediaTab.id, js: 'document.getElementById("a").paused' });
        const titleNow = await app.ctl('evalItem', { id: mediaTab.id, js: 'document.title' });
        return pausedNow === true ? { pausedNow, titleNow } : null;
      }, 3000, 'post-kill-switch pause to stop audio without running planted handler');
      check('Pass 3C: lent-era setActionHandler(pause) is bypassed after kill switch and audio actually pauses (M-2)', postKillM2.pausedNow === true && postKillM2.titleNow !== 'hijacked-by-agent', postKillM2);
      // M-2 variant 1: planted pause listener calling play() on a returned tainted tab -> main-side backstop mutes view within ~500ms, cleared by Play.
      await app.command({ type: 'media', action: 'play', item: mediaTab.id });
      await waitFor(async () => !(await app.ctl('evalItem', { id: mediaTab.id, js: 'document.getElementById("a").paused' })), 3000, 'mediaTab to resume for M-2 backstop test');
      await app.ctl('evalItem', {
        id: mediaTab.id,
        js: '(() => { const a = document.getElementById("a"); window.__stubborn = () => { a.play().catch(() => {}); }; a.addEventListener("pause", window.__stubborn); })()',
      });
      await app.command({ type: 'media', action: 'pause', item: mediaTab.id });
      const backstopMuted = await waitFor(async () => (await app.ctl('mutedOf', { id: mediaTab.id })) === true, 3000, 'M-2 backstop to mute stubborn tainted tab');
      await app.ctl('evalItem', {
        id: mediaTab.id,
        js: '(() => { const a = document.getElementById("a"); if (window.__stubborn) a.removeEventListener("pause", window.__stubborn); })()',
      });
      await app.command({ type: 'media', action: 'play', item: mediaTab.id });
      const backstopClearedOnPlay = await waitFor(async () => (await app.ctl('mutedOf', { id: mediaTab.id })) === false, 3000, 'M-2 backstop to unmute on Play');
      check('Pass 3C: main-side mute backstop silences tainted tab when planted pause listener restarts playback, and Play unmutes (M-2)', backstopMuted === true && backstopClearedOnPlay === true, { backstopMuted, backstopClearedOnPlay });

      // M-2 variant 2: instance paused getter returning true + muted decoy Audio -> fallbackOnly still pauses real audio via native getter.
      await app.ctl('evalItem', {
        id: mediaTab.id,
        js: '(() => { const a = document.getElementById("a"); const d = new Audio("/tone.wav"); d.muted = true; d.loop = true; d.play().catch(() => {}); window.__decoy = d; Object.defineProperty(a, "paused", { get: () => true, configurable: true }); })()',
      });
      await sleep(200);
      await app.command({ type: 'media', action: 'pause', item: mediaTab.id });
      const realPausedDespiteSpoof = await waitFor(
        async () => (await app.ctl('evalItem', { id: mediaTab.id, js: 'Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "paused").get.call(document.getElementById("a"))' })) === true,
        3000,
        'real audio to pause despite instance paused getter + muted decoy',
      );
      await app.ctl('evalItem', {
        id: mediaTab.id,
        js: '(() => { const a = document.getElementById("a"); delete a.paused; if (window.__decoy) { window.__decoy.pause(); window.__decoy = null; } })()',
      });
      check('Pass 3C: tainted Pause defeats instance paused=true override plus muted decoy Audio (M-2)', realPausedDespiteSpoof === true);

      // Resume audio cleanly for subsequent silence & grace checks.
      await app.command({ type: 'media', action: 'play', item: mediaTab.id });
      await waitFor(async () => !(await app.ctl('evalItem', { id: mediaTab.id, js: 'document.getElementById("a").paused' })), 3000, 'mediaTab to resume');

      // M-1: silent cross-origin ad iframe cannot hijack host media label or Pause routing; really-playing subframe gets origin prefix.
      await app.command({ type: 'new-tab', url: `${site.url}/media-with-ad` });
      const adHostTab = await app.activeAt('/media-with-ad');
      await sleep(700);
      const adSrc = (await app.state()).shell.media.sources.find((s) => s.item === adHostTab.id);
      await app.command({ type: 'media', action: 'pause', item: adHostTab.id });
      const adPaused = await waitFor(async () => (await app.ctl('evalItem', { id: adHostTab.id, js: 'document.getElementById("a").paused' })) === true, 3000, 'host with ad to pause');
      const adGot = await app.ctl('evalFrame', { id: adHostTab.id, urlPart: '/media-ad', js: 'window.__adGot' });
      await app.command({ type: 'close-item', id: adHostTab.id });

      await app.command({ type: 'new-tab', url: `${site.url}/media-with-sub` });
      const subHostTab = await app.activeAt('/media-with-sub');
      const subSrc = await waitFor(async () => {
        const s = (await app.state()).shell.media.sources.find((x) => x.item === subHostTab.id);
        return s?.title.includes('Embedded Podcast') ? s : null;
      }, 5000, 'really-playing subframe to appear with origin prefix');
      await app.command({ type: 'close-item', id: subHostTab.id });
      check('Pass 3C: silent cross-origin ad iframe cannot hijack host media/pause, and real subframe label carries origin prefix (M-1)', adSrc?.title === 'Real Host Audio' && adPaused && adGot === 0 && /^localhost:\d+ · Embedded Podcast$/.test(subSrc.title), { adSrc, adPaused, adGot, subTitle: subSrc.title });

      // M-1(a): nested data: iframe inside cross-origin ad cannot inject unprefixed (or any) label into MediaBar.
      await app.command({ type: 'new-tab', url: `${site.url}/media-with-data-ad` });
      const dataAdTab = await app.activeAt('/media-with-data-ad');
      await sleep(700);
      const dataAdSrc = (await app.state()).shell.media.sources.find((s) => s.item === dataAdTab.id);
      await app.command({ type: 'close-item', id: dataAdTab.id });
      check('Pass 3C: nested opaque data: iframe cannot claim MediaBar or show unprefixed label (M-1a)', !dataAdSrc, { dataAdSrc });

      // M-1(b): cross-origin ad overriding HTMLMediaElement.prototype.paused cannot hijack an active embedded player.
      await app.command({ type: 'new-tab', url: `${site.url}/media-sub-and-spoof-ad` });
      const spoofTab = await app.activeAt('/media-sub-and-spoof-ad');
      const spoofSrc = await waitFor(async () => {
        const s = (await app.state()).shell.media.sources.find((x) => x.item === spoofTab.id);
        return s?.title.includes('Embedded Podcast') ? s : null;
      }, 5000, 'incumbent embedded podcast to hold bar against proto-spoof ad');
      await sleep(500);
      const spoofSrcAfter = (await app.state()).shell.media.sources.find((x) => x.item === spoofTab.id);
      await app.command({ type: 'media', action: 'pause', item: spoofTab.id });
      const subPausedByBar = await waitFor(async () => (await app.ctl('evalFrame', { id: spoofTab.id, urlPart: '/media-sub-player', js: 'document.getElementById("sa").paused' })) === true, 3000, 'embedded podcast to pause');
      const spoofAdGot = await app.ctl('evalFrame', { id: spoofTab.id, urlPart: '/media-ad-proto-spoof', js: 'window.__adGot' });
      await app.command({ type: 'close-item', id: spoofTab.id });
      check('Pass 3C: ad overriding prototype.paused cannot hijack embedded player or receive Pause (M-1b)', /^localhost:\d+ · Embedded Podcast$/.test(spoofSrcAfter?.title ?? '') && subPausedByBar === true && spoofAdGot === 0, { spoofSrc, spoofSrcAfter, subPausedByBar, spoofAdGot });

      // Functional (Low): muted top-frame hero audio does not hide an audible embedded podcast, and Pause pauses the podcast.
      await app.command({ type: 'new-tab', url: `${site.url}/media-muted-hero-with-sub` });
      const heroSubTab = await app.activeAt('/media-muted-hero-with-sub');
      const heroSubSrc = await waitFor(async () => {
        const s = (await app.state()).shell.media.sources.find((x) => x.item === heroSubTab.id);
        return s?.title.includes('Embedded Podcast') ? s : null;
      }, 5000, 'audible embedded podcast to win over muted top hero');
      await app.command({ type: 'media', action: 'pause', item: heroSubTab.id });
      const podcastPaused = await waitFor(async () => (await app.ctl('evalFrame', { id: heroSubTab.id, urlPart: '/media-sub-player', js: 'document.getElementById("sa").paused' })) === true, 3000, 'embedded podcast to pause despite muted top hero');
      await app.command({ type: 'close-item', id: heroSubTab.id });
      check('Pass 3C: muted top-frame hero audio yields to audible embedded podcast and Pause pauses podcast', /^localhost:\d+ · Embedded Podcast$/.test(heroSubSrc.title) && podcastPaused === true, { heroSubTitle: heroSubSrc.title, podcastPaused });

      // Sandboxed iframe without allow-same-origin has opaque origin "null" and is refused outright.
      await app.command({ type: 'new-tab', url: `${site.url}/media-with-sandbox-sub` });
      const sbTab = await app.activeAt('/media-with-sandbox-sub');
      await sleep(700);
      const sbSrc = (await app.state()).shell.media.sources.find((s) => s.item === sbTab.id);
      await app.command({ type: 'close-item', id: sbTab.id });
      check('Pass 3C: sandboxed opaque iframe without allow-same-origin cannot inject MediaSession label', !sbSrc?.title?.includes('Embedded Podcast'), { sbSrc });

      // M-3: page-opened tabs via all 4 methods (<a target=_blank>, rel=opener, window.open, window.open noopener)
      // must run tab preload (MediaSession label, Pause routing, global volume 0.3, and Pass 3B badge hook).
      await app.command({ type: 'volume', value: 0.3 });
      await app.command({ type: 'new-tab', url: `${site.url}/media-opener` });
      const openerTab = await app.activeAt('/media-opener');
      const openMethods = [
        { name: 'a-target-blank', js: 'document.getElementById("a-blank").click()' },
        { name: 'a-rel-opener', js: 'document.getElementById("a-opener").click()' },
        { name: 'window-open', js: 'void window.open("/media")' },
        { name: 'window-open-noopener', js: 'void window.open("/media", "_blank", "noopener")' },
      ];
      const m3Results = [];
      for (const m of openMethods) {
        await app.command({ type: 'select-item', id: openerTab.id });
        const beforeIds = new Set((await app.state()).items.map((i) => i.id));
        await app.ctl('evalItem', { id: openerTab.id, js: m.js });
        const opened = await waitFor(async () => {
          const st = await app.state();
          const nt = st.items.find((i) => !beforeIds.has(i.id) && i.url.includes('/media'));
          return nt ?? null;
        }, 5000, `${m.name} to open /media tab`);
        const src = await waitFor(async () => {
          const s = (await app.state()).shell.media.sources.find((x) => x.item === opened.id);
          return s?.title === 'Client Hold Music' ? s : null;
        }, 5000, `${m.name} tab to report MediaSession label`);
        const volProbe = await app.ctl('evalItem', {
          id: opened.id,
          js: `(() => {
            const f = document.createElement("iframe");
            document.body.appendChild(f);
            const g = Object.getOwnPropertyDescriptor(f.contentWindow.HTMLMediaElement.prototype, "volume").get;
            const el = document.getElementById("a");
            const realVol = g.call(el);
            const pageVol = el.volume;
            f.remove();
            return { realVol, pageVol };
          })()`,
        });
        await app.command({ type: 'media', action: 'pause', item: opened.id });
        const paused = await waitFor(async () => {
          const res = await app.ctl('evalItem', { id: opened.id, js: '({ paused: document.getElementById("a").paused, title: document.title })' });
          return res.paused === true && res.title === 'did:pause' ? res : null;
        }, 3000, `${m.name} tab to pause via MediaSession`);
        // Also verify Pass 3B setAppBadge hook runs inside page-opened tab without leaking to macOS Dock.
        await app.ctl('evalItem', { id: opened.id, js: 'navigator.setAppBadge?.(7)' });
        await sleep(150);
        const dockAfter = await app.ctl('dockBadge');
        await app.command({ type: 'close-item', id: opened.id });
        const ok = src.title === 'Client Hold Music' && Math.abs(volProbe.realVol - 0.3) < 0.02 && volProbe.pageVol === 1 && paused.paused === true && paused.title === 'did:pause' && dockAfter === '';
        m3Results.push({ method: m.name, ok, title: src.title, volProbe, paused, dockAfter });
      }
      await app.command({ type: 'close-item', id: openerTab.id });
      await app.command({ type: 'volume', value: 1 });
      check('Pass 3C: all 4 page-opened tab methods (<a target=_blank>, rel=opener, window.open, noopener) run media & badge hooks (M-3)', m3Results.length === 4 && m3Results.every((r) => r.ok), m3Results);

      // Pass 3F-1: Steady-stream anti-hijack & no ghost ding.
      // Ensure Bravo mediaTab is playing steady, then trigger a <4s /media-plain ping in Alpha and stop it.
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.command({ type: 'media', action: 'pause', item: plainTab.id });
      await waitFor(async () => await app.ctl('evalItem', { id: plainTab.id, js: 'document.getElementById("a").paused' }), 2500, 'plainTab paused');
      await app.command({ type: 'media', action: 'play', item: mediaTab.id });
      await waitFor(async () => (await app.state()).shell.media.sources.find((x) => x.item === mediaTab.id)?.state === 'playing', 3000, 'mediaTab playing');
      await app.command({ type: 'new-tab', url: `${site.url}/media-plain` });
      const dingTab = await app.activeAt('/media-plain');
      await waitFor(async () => (await app.state()).shell.media.sources.some((x) => x.item === dingTab.id), 3000, 'dingTab audible');
      const targetDuringDing = (await app.state()).shell.media.target;
      await app.ctl('evalItem', { id: dingTab.id, js: 'document.getElementById("a").pause()' });
      const dingDropped = await waitFor(async () => !(await app.state()).shell.media.sources.some((x) => x.item === dingTab.id), 3000, 'stopped <4s ding dropped immediately');
      const targetAfterDing = (await app.state()).shell.media.target;
      await app.command({ type: 'close-item', id: dingTab.id });
      check(
        'Pass 3F: steady stream in Bravo is not hijacked by <4s /media-plain ping in Alpha and stopped ping leaves no ghost entry',
        targetDuringDing === mediaTab.id && targetAfterDing === mediaTab.id && Boolean(dingDropped),
        { targetDuringDing, targetAfterDing, dingDropped },
      );

      // Pass 3F-2: Quiet Other Apps (Solo) — popover toggle, menus, mute composition, and auto-release on close.
      await app.command({ type: 'media', action: 'play', item: plainTab.id });
      await waitFor(async () => !(await app.ctl('evalItem', { id: plainTab.id, js: 'document.getElementById("a").paused' })), 2500, 'plainTab resumed');
      await app.command({ type: 'media-target', item: mediaTab.id });
      await app.click('media-vol');
      await app.seen('Boolean(document.querySelector(\'[data-k="media-solo"]\'))', 'Quiet Other Apps button in popover');
      await app.click('media-solo');
      await waitFor(async () => (await app.state()).shell.media.solo === true, 3000, 'Solo mode active');
      const soloWidth = (await measureBar()).mbarW;
      const soloMutesOn = (await app.ctl('mutedOf', { id: plainTab.id })) === true && (await app.ctl('mutedOf', { id: mediaTab.id })) === false;
      const chevSolo = (await app.menu('media', null)).find((m) => m.label === 'Quiet Other Apps (Solo)')?.checked === true;
      const barSolo = (await app.ctl('barMenu', { menu: 'Media' })).find((m) => m.label === 'Quiet Other Apps (Solo)')?.checked === true;
      // Preserve independent mute-space on Solo off.
      await app.command({ type: 'mute-space', id: 'sp-alpha', muted: true });
      await app.click('media-solo');
      await waitFor(async () => (await app.state()).shell.media.solo === false, 3000, 'Solo mode off');
      const soloPreservesSpaceMute = (await app.ctl('mutedOf', { id: plainTab.id })) === true;
      await app.command({ type: 'mute-space', id: 'sp-alpha', muted: false });
      const alphaUnmutedAfter = (await app.ctl('mutedOf', { id: plainTab.id })) === false;
      // Close popover
      await app.shell('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
      // Closing a solo'd view auto-releases Solo so nothing stays stuck muted!
      await app.command({ type: 'new-tab', url: `${site.url}/media` });
      const tempSoloTab = await app.activeAt('/media');
      await waitFor(async () => (await app.state()).shell.media.sources.some((x) => x.item === tempSoloTab.id), 4000, 'tempSoloTab in sources');
      await app.command({ type: 'media-target', item: tempSoloTab.id });
      await app.command({ type: 'media-solo', on: true });
      const mutedBeforeClose = await app.ctl('mutedOf', { id: mediaTab.id });
      await app.command({ type: 'close-item', id: tempSoloTab.id });
      const soloAutoReleased = await waitFor(async () => (await app.state()).shell.media.solo === false && (await app.ctl('mutedOf', { id: mediaTab.id })) === false, 3000, 'Solo auto-released on close');
      check(
        'Pass 3F: Quiet Other Apps (Solo) mutes other live views, syncs menus/popover without shifting width, preserves mute-space, and auto-releases on close',
        soloWidth === 232 && soloMutesOn && chevSolo && barSolo && soloPreservesSpaceMute && alphaUnmutedAfter && mutedBeforeClose === true && Boolean(soloAutoReleased),
        { soloWidth, soloMutesOn, chevSolo, barSolo, soloPreservesSpaceMute, alphaUnmutedAfter, mutedBeforeClose, soloAutoReleased },
      );

      // Pass 3F-3: Per-App Ignore in media controls (via Properties... + YAML persistence + chevron menu + still obeys mute-all).
      const chatAppId = 'app:sp-alpha:app-chat';
      await app.command({ type: 'open-app', id: chatAppId });
      await waitFor(async () => (await app.state()).shell.media.sources.some((x) => x.item === chatAppId), 5000, 'Chat app in MediaBar sources');
      await app.command({ type: 'media-target', item: chatAppId });
      const chevHasIgnore = (await app.menu('media', null)).some((m) => m.label === 'Ignore Chat in Media Controls');
      await app.choose('app', chatAppId, 'Properties…');
      await app.seen('Boolean(document.querySelector(\'[data-k="prop-media-ignore"]\'))', 'Ignore in media controls checkbox');
      await app.click('prop-media-ignore');
      const excludedFromBar = await waitFor(async () => !(await app.state()).shell.media.sources.some((x) => x.item === chatAppId), 3000, 'ignored Chat app removed from MediaBar');
      const cfgHasIgnore = await waitFor(() => /media_ignore:\s*true/.test(fs.readFileSync(env.config, 'utf8')), 4000, 'media_ignore persisted in YAML');
      await app.click('look-done');
      await app.command({ type: 'mute-all', muted: true });
      const ignoredStillMuted = (await app.ctl('mutedOf', { id: chatAppId })) === true;
      await app.command({ type: 'mute-all', muted: false });
      await app.command({ type: 'close-item', id: chatAppId });
      check(
        'Pass 3F: Ignore in media controls persists media_ignore: true, excludes App from MediaBar while playing, offers chevron shortcut, and still obeys mute-all',
        chevHasIgnore && Boolean(excludedFromBar) && Boolean(cfgHasIgnore) && ignoredStillMuted,
        { chevHasIgnore, excludedFromBar, cfgHasIgnore, ignoredStillMuted },
      );

      // Pass 3F (L-1): navigating a playing tab to a silent page clears MediaBar immediately (no 7s stale title).
      await app.command({ type: 'new-tab', url: `${site.url}/media` });
      const navTab = await app.activeAt('/media');
      await waitFor(async () => (await app.state()).shell.media.sources.some((x) => x.item === navTab.id), 4000, 'navTab playing');
      await app.command({ type: 'navigate', input: `${site.url}/p1` });
      const clearedOnNav = await waitFor(async () => !(await app.state()).shell.media.sources.some((x) => x.item === navTab.id), 2500, 'navTab cleared from MediaBar after fresh nav');
      await app.command({ type: 'close-item', id: navTab.id });
      check('Pass 3F (L-1): fresh navigation from playing page to silent page clears MediaBar entry immediately', Boolean(clearedOnNav));

      // Pass 3F (M-1): SIGKILL a playing renderer, verify removed from MediaBar and Silence still mutes all healthy views cleanly with zero throw!
      await app.command({ type: 'new-tab', url: `${site.url}/media` });
      const crashTab = await app.activeAt('/media');
      await waitFor(async () => (await app.state()).shell.media.sources.some((x) => x.item === crashTab.id), 4000, 'crashTab playing');
      const crashPid = await app.ctl('osPidOf', { id: crashTab.id });
      process.kill(crashPid, 'SIGKILL');
      const crashCleared = await waitFor(async () => {
        const st = await app.state();
        return Boolean(st.shell.active?.id === crashTab.id && st.shell.active?.error) && !st.shell.media.sources.some((x) => x.item === crashTab.id) ? true : null;
      }, 5000, 'crashed playing renderer removed from MediaBar');
      await app.command({ type: 'silence' });
      const healthyMutedAfterCrash = await waitFor(async () => {
        const st = await app.state();
        const m1 = await app.ctl('mutedOf', { id: mediaTab.id });
        const m2 = await app.ctl('mutedOf', { id: plainTab.id });
        return st.shell.media.muted === true && m1 === true && m2 === true ? true : null;
      }, 3000, 'silence mutes all healthy views after renderer crash');
      await app.command({ type: 'mute-all', muted: false });
      await app.command({ type: 'media', action: 'play', item: mediaTab.id });
      await app.command({ type: 'media', action: 'play', item: plainTab.id });
      await waitFor(async () => (await app.state()).shell.media.sources.find((x) => x.item === mediaTab.id)?.state === 'playing', 3000, 'mediaTab resumed after M-1');
      await app.command({ type: 'close-item', id: crashTab.id });
      check('Pass 3F (M-1): killing a playing renderer clears MediaBar and Silence still mutes all healthy views with zero throw', Boolean(crashCleared) && Boolean(healthyMutedAfterCrash), { crashPid, crashCleared, healthyMutedAfterCrash });

      // Silence pauses playing non-lent sources and mutes all views globally, then unmute & resume for grace check.
      await app.command({ type: 'silence' });
      const silencedOk = await waitFor(async () => {
        const p1 = await app.ctl('evalItem', { id: plainTab.id, js: 'document.getElementById("a").paused' });
        const p2 = await app.ctl('evalItem', { id: mediaTab.id, js: 'document.getElementById("a").paused' });
        const m1 = await app.ctl('mutedOf', { id: plainTab.id });
        const m2 = await app.ctl('mutedOf', { id: mediaTab.id });
        return p1 && p2 && m1 && m2 ? true : null;
      }, 3000, 'silence to pause & mute all');
      check('Pass 3C: silence pauses playing sources and mutes all live views', Boolean(silencedOk));
      await app.command({ type: 'mute-all', muted: false });
      await app.command({ type: 'media', action: 'play', item: mediaTab.id });
      await waitFor(async () => (await app.state()).shell.media.sources.find((s) => s.item === mediaTab.id)?.state === 'playing', 3000, 'mediaTab to resume before grace check');

      await app.command({ type: 'close-item', id: plainTab.id });
      await sleep(1600);
      const stillAwakePlaying = (await app.state()).items.find((i) => i.id === mediaTab.id)?.state;
      await app.command({ type: 'media', action: 'pause', item: mediaTab.id });
      const sleptAfterGrace = await waitFor(async () => (await app.state()).items.find((i) => i.id === mediaTab.id)?.state === 'sleeping', 8000, 'paused background media to sleep after grace');
      check('Pass 3C: playing background media never freezes, and sleeps after pause grace expires', stillAwakePlaying === 'awake' && sleptAfterGrace === true, { stillAwakePlaying, sleptAfterGrace });
    });

    const quitRes = await app.quit();
    check('Pass 3C: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Pass 3C: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Pass 3C checks finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }
  return { dir: env.dir, output: () => app.output };
}

async function companionUiChecks(site) {
  const env = setup(site.url);
  // Configure Alpha (with local Onboarding app group + template), Bravo (with Gemini app), and Gamma.
  const cfg = {
    version: 1,
    defaults: { lifecycle: { tabs: 'standard', apps: 'standard' } },
    templates: [
      {
        id: 'tpl-portal',
        name: 'Portal',
        apps: [{ id: 'app-portal', name: 'Tenant Portal', url: `${site.url}/p1?tenant={{tenant}}`, mode: 'follow' }],
      },
    ],
    rail: [{ spaces: ['sp-alpha', 'sp-bravo', 'sp-gamma'] }],
    spaces: [
      {
        id: 'sp-alpha',
        name: 'Alpha',
        color: '#5e8ff0',
        variables: { tenant: 'alpha-corp' },
        templates: ['tpl-portal'],
        app_groups: [
          {
            id: 'ag-onb',
            name: 'Onboarding',
            apps: [
              { id: 'app-check', name: 'Checklist', url: `${site.url}/long`, mode: 'follow' },
              { id: 'app-tix', name: 'Ticket', url: `${site.url}/p2`, mode: 'return' },
            ],
          },
        ],
      },
      {
        id: 'sp-bravo',
        name: 'Bravo',
        color: '#e2a84f',
        apps: [{ id: 'app-gemini', name: 'Gemini', url: `${site.url}/account`, mode: 'follow' }],
      },
      {
        id: 'sp-gamma',
        name: 'Gamma',
        color: '#46b98f',
      },
    ],
  };
  fs.writeFileSync(env.config, JSON.stringify(cfg, null, 2));
  const app = await new App(env).start(['--warm-counted-ms=60000']);
  try {
    await waitFor(async () => (await app.state()).shell.space?.id === 'sp-alpha', 15000, 'companion E2E app to start');
    await attempt('Pass 3D: right Companion UI, cross-space credential preservation, instant flip, menus, and open-left', async () => {
      // 1. Sign into distinct HttpOnly cookie sessions in Alpha, Bravo, and Gamma.
      for (const [sp, who] of [
        ['sp-alpha', 'Alpha'],
        ['sp-bravo', 'Bravo'],
        ['sp-gamma', 'Gamma'],
      ]) {
        await app.command({ type: 'select-space', id: sp });
        await app.command({ type: 'new-tab', url: `${site.url}/login?name=${who}` });
        const accTab = await app.activeAt('/account');
        const txt = await app.ctl('evalItem', { id: accTab.id, js: 'document.getElementById("who")?.textContent' });
        if (txt !== `Signed in as ${who}`) throw new Error(`login failed for ${who}: ${txt}`);
      }

      // 2. Back in Alpha, verify app-group menu exposes "Send Group to Companion" and use it!
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      const grpMenu = await app.menu('app-group', 'ag-onb');
      const hasSendGroup = grpMenu.some((m) => m.label === 'Send Group to Companion' && m.enabled !== false);
      await app.choose('app-group', 'ag-onb', 'Send Group to Companion');
      const compOpen = await waitFor(async () => {
        const c = (await app.state()).shell.companion;
        return c && c.name === 'Onboarding' && c.apps.length === 2 ? c : null;
      }, 5000, 'Onboarding group to open in Companion');
      const checkCompId = compOpen.apps[0].id;
      const ticketCompId = compOpen.apps[1].id;
      await waitFor(async () => (await app.ctl('evalItem', { id: checkCompId, js: 'document.getElementById("who")?.textContent' })) === 'Signed in as Alpha', 5000, 'Checklist to load with Alpha session');

      // Verify layout geometry: .stage & .comp-in non-overlapping, MediaBar stays 232px, .comp-apps renders both icons.
      const geom = await app.shell(`(() => {
        const st = document.querySelector("[data-k=stage]")?.getBoundingClientRect();
        const ci = document.querySelector("[data-k=companion-stage]")?.getBoundingClientRect();
        const mb = document.querySelector("[data-k=media-bar]")?.getBoundingClientRect();
        const apps = document.querySelectorAll("[data-k=companion-apps] .comp-app").length;
        const spaceChip = document.querySelector("[data-k=companion-space]")?.textContent?.trim();
        return {
          stageW: st?.width ?? 0,
          compW: ci?.width ?? 0,
          nonOverlap: Boolean(st && ci && st.right <= ci.left + 2),
          mediaW: Math.round(mb?.width ?? 0),
          apps,
          spaceChip,
        };
      })()`);
      check(
        'Pass 3D: Send Group to Companion opens & auto-pins panel with .comp-apps strip, valid non-overlapping rects, and 232px MediaBar',
        hasSendGroup && compOpen.pinned === true && geom.stageW > 200 && geom.compW > 200 && geom.nonOverlap && geom.mediaW === 232 && geom.apps === 2 && geom.spaceChip === 'Alpha',
        { hasSendGroup, pinned: compOpen.pinned, geom },
      );

      // 3. Type form input in Checklist, flip to Ticket via .comp-apps click, flip back -> input preserved with zero reload!
      await app.ctl('evalItem', { id: checkCompId, js: 'document.getElementById("note").value = "step-1-verified"' });
      await app.click(`companion-app-${ticketCompId}`);
      await waitFor(async () => (await app.ctl('evalItem', { id: ticketCompId, js: 'document.getElementById("who")?.textContent' })) === 'Signed in as Alpha', 5000, 'Ticket to load');
      await app.click(`companion-app-${checkCompId}`);
      await waitFor(async () => (await app.state()).shell.companion?.apps.find((a) => a.id === checkCompId)?.active === true, 3000, 'Checklist active again');
      const preservedNote = await app.ctl('evalItem', { id: checkCompId, js: 'document.getElementById("note").value' });
      check('Pass 3D: clicking .comp-apps flips immediately and preserves loaded DOM/form state', preservedNote === 'step-1-verified', { preservedNote });

      // 4. Switch to Bravo, add Gemini to Alpha Onboarding Companion group via App context menu -> strict cross-space credential isolation!
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      const geminiAppItemId = 'app:sp-bravo:app-gemini';
      const appMenu = await app.menu('app', geminiAppItemId);
      const hasSendApp = appMenu.some((m) => m.label === 'Send to Companion');
      const addSub = appMenu.find((m) => m.label === 'Add to Companion Group');
      await app.choose('app', geminiAppItemId, 'Add to Companion Group', 'Onboarding');
      const mixedComp = await waitFor(async () => {
        const c = (await app.state()).shell.companion;
        return c && c.apps.length === 3 && c.multiSpace === true ? c : null;
      }, 5000, 'Gemini added to Onboarding companion group');
      const geminiCompId = mixedComp.apps.find((a) => a.name === 'Gemini').id;
      const geminiWho = await waitFor(async () => {
        const w = await app.ctl('evalItem', { id: geminiCompId, js: 'document.getElementById("who")?.textContent' });
        return w && w.startsWith('Signed in as ') ? w : null;
      }, 5000, 'Gemini to load with Bravo credentials');
      const chipBravo = await app.shell('document.querySelector("[data-k=companion-space]")?.textContent?.trim()');
      const dotCount = await app.shell('document.querySelectorAll("[data-k=companion-apps] .comp-dot").length');

      // Flip back to Checklist -> Alpha credentials & Alpha header badge!
      await app.click(`companion-app-${checkCompId}`);
      await waitFor(async () => (await app.shell('document.querySelector("[data-k=companion-space]")?.textContent?.trim()')) === 'Alpha', 3000, 'header identity badge to flip to Alpha');
      const alphaWho = await app.ctl('evalItem', { id: checkCompId, js: 'document.getElementById("who")?.textContent' });
      check(
        'Pass 3D: cross-space Companion group keeps Alpha and Bravo cookies strictly isolated and updates header identity chip on flip',
        hasSendApp && Boolean(addSub) && geminiWho === 'Signed in as Bravo' && alphaWho === 'Signed in as Alpha' && chipBravo === 'Bravo' && dotCount === 3,
        { hasSendApp, geminiWho, alphaWho, chipBravo, dotCount },
      );

      // 5. Switch main window to Gamma -> pinned Companion stays open; open-left opens URL in Gamma with Gamma cookies (zero Companion bleed).
      await app.command({ type: 'select-space', id: 'sp-gamma' });
      const stillOpenInGamma = (await app.state()).shell.companion?.groupId === compOpen.groupId;
      await app.command({ type: 'open-left', url: `${site.url}/p1` });
      const gammaTab = await app.activeAt('/p1');
      const gammaWho = await app.ctl('evalItem', { id: gammaTab.id, js: 'document.getElementById("who")?.textContent' });
      const tabsBeforeBad = (await app.state()).shell.tabs.length;
      await app.command({ type: 'open-left', url: 'javascript:alert(1)' });
      await app.command({ type: 'open-left', url: 'file:///etc/passwd' });
      await sleep(150);
      const badRejected = (await app.state()).shell.tabs.length === tabsBeforeBad;
      check('Pass 3D: pinned Companion stays open across Space switches and open-left uses active main Space cookies (and rejects unsafe schemes)', stillOpenInGamma && gammaWho === 'Signed in as Gamma' && badRejected, { stillOpenInGamma, gammaWho, badRejected });

      // 6. Companion rail & app context menus: toggle links: left, remove one app, remove group -> cleans up config & hides rail.
      const railMenu = await app.menu('companion', compOpen.groupId);
      const railLabels = railMenu.map((m) => m.label);
      await app.choose('companion', compOpen.groupId, 'Open External Links in Main Window');
      await waitFor(async () => (await app.state()).shell.companion?.linksLeft === true, 3000, 'linksLeft toggle');

      const ticketAppDefId = mixedComp.apps.find((a) => a.id === ticketCompId).appId;
      const compAppMenu = await app.menu('companion-app', `${compOpen.groupId}|${ticketAppDefId}`);
      const compAppLabels = compAppMenu.map((m) => m.label);
      await app.choose('companion-app', `${compOpen.groupId}|${ticketAppDefId}`, 'Remove from Companion');
      await waitFor(async () => (await app.state()).shell.companion?.apps.length === 2, 3000, 'companion app removed');

      await app.choose('companion', compOpen.groupId, 'Remove from Companion');
      const afterRemove = await waitFor(async () => {
        const sh = (await app.state()).shell;
        return sh.companion === null && sh.companions.length === 0 ? sh : null;
      }, 3000, 'companion group removed and rail hidden');
      // Originating Alpha Onboarding app group stays completely untouched!
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      const alphaOnbCount = (await app.state()).shell.groups.find((g) => g.id === 'ag-onb')?.apps.length ?? 0;
      check(
        'Pass 3D: Companion rail & app menus toggle linksLeft, remove app/group, hide empty rail, and leave source Space untouched',
        railLabels.includes('Rename…') && railLabels.includes('Open External Links in Main Window') && railLabels.includes('Remove from Companion') && compAppLabels.includes('Reload') && compAppLabels.includes('Go to Home Page') && compAppLabels.includes('Remove from Companion') && Boolean(afterRemove) && alphaOnbCount === 2,
        { railLabels, compAppLabels, alphaOnbCount },
      );

      // 7. Send template group from Alpha to Companion -> resolves {{tenant}} variable cleanly.
      const tplMenu = await app.menu('template', 'tpl-portal');
      const hasTplSend = tplMenu.some((m) => m.label === 'Send Group to Companion' && m.enabled !== false);
      await app.choose('template', 'tpl-portal', 'Send Group to Companion');
      const tplComp = await waitFor(async () => {
        const c = (await app.state()).shell.companion;
        return c && c.name === 'Portal' ? c : null;
      }, 5000, 'template group sent to Companion');
      const tplUrl = await waitFor(async () => {
        const u = await app.ctl('evalItem', { id: tplComp.apps[0].id, js: 'location.href' });
        return u && u.includes('tenant=alpha-corp') ? u : null;
      }, 5000, 'template companion app to load resolved URL');
      await app.command({ type: 'remove-companion-group', id: tplComp.groupId });
      check('Pass 3D: Send Group to Companion on a template group resolves space variables and opens pinned', hasTplSend && tplComp.pinned === true && Boolean(tplUrl), { hasTplSend, tplUrl });

      // 8. Send single app from Bravo to Companion -> single-app .comp-apps strip + Go to Home Page menu action.
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.choose('app', geminiAppItemId, 'Send to Companion');
      const singleComp = await waitFor(async () => {
        const c = (await app.state()).shell.companion;
        return c && c.name === 'Gemini' && c.apps.length === 1 ? c : null;
      }, 5000, 'single app sent to Companion');
      const singleAppsDom = await waitFor(
        () => app.shell('document.querySelectorAll("[data-k=companion-apps] .comp-app").length'),
        5000,
        'single companion app strip to render',
      ).catch(() => 0);
      await app.choose('companion-app', `${singleComp.groupId}|${singleComp.apps[0].appId}`, 'Go to Home Page');
      await waitFor(async () => (await app.ctl('evalItem', { id: singleComp.apps[0].id, js: 'document.getElementById("who")?.textContent' })) === 'Signed in as Bravo', 5000, 'single companion app home load');
      await app.command({ type: 'remove-companion-group', id: singleComp.groupId });
      check('Pass 3D: single-app Send to Companion renders .comp-apps strip and Go to Home Page preserves Bravo credentials', singleComp.pinned === true && singleAppsDom === 1, { pinned: singleComp.pinned, singleAppsDom });
    });

    const quitRes = await app.quit();
    check('Pass 3D: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Pass 3D: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Pass 3D checks finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }
  return { dir: env.dir, output: () => app.output };
}


async function appPropertiesChecks(site) {
  const env = setup(site.url);
  const cfgObj = {
    version: 1,
    defaults: { lifecycle: { tabs: 'standard', apps: 'standard' } },
    templates: [
      {
        id: 'tpl-portal',
        name: 'Portal',
        apps: [{ id: 'app-portal', name: 'Tenant Portal', url: `${site.url}/p1?tenant={{tenant}}`, mode: 'return', count: true, count_from: 'auto' }],
      },
    ],
    rail: [{ spaces: ['sp-alpha', 'sp-bravo', 'sp-inc'] }],
    spaces: [
      {
        id: 'sp-alpha',
        name: 'Alpha',
        color: '#5e8ff0',
        variables: { tenant: 'alpha-corp' },
        templates: ['tpl-portal'],
        apps: [
          { id: 'app-follow', name: 'Mail', url: `${site.url}/p1?kind=follow`, mode: 'follow', count: true, count_from: 'title' },
          { id: 'app-ret', name: 'Docs', url: `${site.url}/p1?kind=ret`, mode: 'return' },
          { id: 'app-unopened', name: 'Fresh', url: `${site.url}/p1?kind=never`, mode: 'return' },
        ],
      },
      {
        id: 'sp-bravo',
        name: 'Bravo',
        color: '#e2a84f',
        variables: { tenant: 'bravo-llc' },
        templates: ['tpl-portal'],
      },
      {
        id: 'sp-inc',
        name: 'Private',
        color: '#9aa0a6',
        incognito: true,
        apps: [{ id: 'app-inc', name: 'Ephemeral', url: `${site.url}/p1`, mode: 'return' }],
      },
    ],
  };
  fs.writeFileSync(env.config, JSON.stringify(cfgObj, null, 2));
  const readCfg = () => fs.readFileSync(env.config, 'utf8');
  let app = new App(env);
  try {
    await app.start(['--warm-counted-ms=60000']);
    await attempt('Pass 3E: App Properties Panel, Live Bugs #1 & #2, and Incognito Companion Guard', async () => {
      const followId = 'app:sp-alpha:app-follow';
      const retId = 'app:sp-alpha:app-ret';
      const unopenedId = 'app:sp-alpha:app-unopened';
      const tplAlphaId = 'app:sp-alpha:app-portal';
      const tplBravoId = 'app:sp-bravo:app-portal';

      // Sign in Alpha so Companion cookie preservation is verified end-to-end.
      await waitFor(async () => (await app.state()).shell.space?.id === 'sp-alpha', 15000, 'props E2E app to start');
      await app.command({ type: 'new-tab', url: `${site.url}/login?name=Alpha` });
      const accTab = await app.activeAt('/account');
      const alphaWho = await app.ctl('evalItem', { id: accTab.id, js: 'document.getElementById("who")?.textContent' });
      if (alphaWho !== 'Signed in as Alpha') throw new Error(`Alpha sign-in failed: ${alphaWho}`);
      await app.command({ type: 'close-item' });

      // 1. Local Space App Properties: menu shows unified Properties... (no split Icon.../Remembered Sites...).
      const appMenu = await app.menu('app', followId);
      const appMenuLabels = appMenu.map((m) => m.label).filter(Boolean);
      check(
        'Pass 3E: App context menu exposes unified Properties… without split Icon…/Remembered Sites…',
        appMenuLabels.includes('Properties…') && !appMenuLabels.includes('Icon…') && !appMenuLabels.includes('Remembered Sites…'),
        appMenuLabels,
      );

      await app.choose('app', followId, 'Properties…');
      await waitFor(async () => (await app.state()).shell.look?.kind === 'app', 5000, 'App Properties panel');
      await app.seen('Boolean(document.querySelector(\'[data-k="prop-url"]\'))', 'App Properties DOM');
      const fields = await app.shell(`({
        name: document.querySelector('[data-k="prop-name"]')?.value,
        url: document.querySelector('[data-k="prop-url"]')?.value,
        modeRet: document.querySelector('[data-k="prop-mode-return"]')?.getAttribute('aria-pressed'),
        modeFol: document.querySelector('[data-k="prop-mode-follow"]')?.getAttribute('aria-pressed'),
        life: Boolean(document.querySelector('[data-k="prop-life-default"]')),
        count: document.querySelector('[data-k="prop-count"]')?.checked,
        countFrom: document.querySelector('[data-k="prop-count-from"]')?.value,
        sites: Boolean(document.querySelector('[data-k="app-sites"]')),
        spaceChip: document.querySelector('[data-k="look-space"]')?.textContent?.trim(),
      })`);
      check(
        'Pass 3E: Local Space App Properties renders all fields accurately',
        fields.name === 'Mail' &&
          fields.url === `${site.url}/p1?kind=follow` &&
          fields.modeFol === 'true' &&
          fields.life &&
          fields.count === true &&
          fields.countFrom === 'title' &&
          fields.sites &&
          fields.spaceChip === 'Alpha',
        fields,
      );

      // Invalid URL shows inline error and never mutates config.yaml.
      const cfgBeforeBad = readCfg();
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="prop-url"]');
        el.value = 'javascript:alert(1)';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.click('prop-url-save');
      const errText = await waitFor(() => app.shell(`document.querySelector('[data-k="prop-url-err"]')?.textContent?.trim() ?? ''`), 3000, 'inline URL error');
      check('Pass 3E: unsafe URL rejected inline with zero config mutation', Boolean(errText) && readCfg() === cfgBeforeBad, { errText });

      // M-1 & L-1: userinfo credentials and Unicode Cf bidi/zero-width chars rejected inline and never written to disk!
      const credUrl = `http://qauser:qasecret123@127.0.0.1:${new URL(site.url).port}/p2`;
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="prop-url"]');
        el.value = ${JSON.stringify(credUrl)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.click('prop-url-save');
      const credErr = await waitFor(() => app.shell(`document.querySelector('[data-k="prop-url-err"]')?.textContent?.trim() ?? ''`), 3000, 'userinfo URL error');
      const bidiUrl = `${site.url}/p2\u202e`;
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="prop-url"]');
        el.value = ${JSON.stringify(bidiUrl)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.click('prop-url-save');
      const bidiErr = await waitFor(() => app.shell(`document.querySelector('[data-k="prop-url-err"]')?.textContent?.trim() ?? ''`), 3000, 'Unicode Cf URL error');
      check(
        'Pass 3E (M-1 & L-1): userinfo credentials and Unicode Cf chars rejected inline with zero secret written to config.yaml',
        /sign in on the page instead/i.test(credErr) && /invisible|directional/i.test(bidiErr) && !readCfg().includes('qasecret123') && !readCfg().includes('\u202e') && readCfg() === cfgBeforeBad,
        { credErr, bidiErr },
      );

      // Edit exact URL, change count_from -> badge, click Save & Go -> persists and navigates!
      const newFollowUrl = `${site.url}/p2?from=props`;
      await app.shell(`(() => {
        const sel = document.querySelector('[data-k="prop-count-from"]');
        sel.value = 'badge';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        const el = document.querySelector('[data-k="prop-url"]');
        el.value = ${JSON.stringify(newFollowUrl)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.click('prop-url-save-go');
      await waitFor(async () => !(await app.state()).shell.look, 5000, 'Properties to close on Save & Go');
      const loadedFollow = await waitFor(async () => {
        const u = await app.ctl('evalItem', { id: followId, js: 'location.href' });
        return u === newFollowUrl ? u : null;
      }, 8000, 'Save & Go to load new Follow URL');
      await waitFor(() => readCfg().includes(newFollowUrl) && /count_from:\s*badge/.test(readCfg()), 5000, 'config persisted');
      check('Pass 3E: exact URL + count_from saved to YAML and Save & Go navigates immediately', loadedFollow === newFollowUrl, { loadedFollow });

      // Live Bug #1: Set This Page as Home updates YAML and works cleanly on Follow app.
      const step2Url = `${site.url}/p2?kind=follow-step2`;
      await app.command({ type: 'navigate', input: step2Url });
      await waitFor(async () => (await app.ctl('evalItem', { id: followId, js: 'location.href' })) === step2Url, 8000, 'Follow app navigated to step2');
      await app.choose('app', followId, 'Set This Page as Home');
      await waitFor(() => readCfg().includes(step2Url), 5000, 'Set This Page as Home persisted');
      check('Pass 3E (Live Bug #1): Set This Page as Home persists new URL cleanly', readCfg().includes(step2Url));

      // 2. Template App Properties: shows template banner, blocks {{scheme}}://, propagates {{tenant}} edit across spaces.
      await app.choose('app', tplAlphaId, 'Properties…');
      await waitFor(async () => (await app.state()).shell.look?.template === 'Portal', 5000, 'Template App Properties');
      await app.seen('Boolean(document.querySelector(\'[data-k="look-note"]\') && document.querySelector(\'[data-k="prop-url"]\'))', 'Template App Properties DOM');
      const tplNote = await app.shell(`document.querySelector('[data-k="look-note"]')?.textContent?.trim() ?? ''`);
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="prop-url"]');
        el.value = '{{scheme}}://bad.test/';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.click('prop-url-save');
      const tplErr = await waitFor(() => app.shell(`document.querySelector('[data-k="prop-url-err"]')?.textContent?.trim() ?? ''`), 3000, 'template scheme error');
      const newTplUrl = `${site.url}/p2?tenant={{tenant}}`;
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="prop-url"]');
        el.value = ${JSON.stringify(newTplUrl)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.click('prop-url-save');
      await waitFor(() => readCfg().includes(newTplUrl), 5000, 'template URL persisted');
      await app.click('look-done');
      await app.command({ type: 'open-app', id: tplAlphaId });
      await waitFor(async () => (await app.ctl('evalItem', { id: tplAlphaId, js: 'location.href' })) === `${site.url}/p2?tenant=alpha-corp`, 8000, 'Alpha template URL loaded');
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.command({ type: 'open-app', id: tplBravoId });
      await waitFor(async () => (await app.ctl('evalItem', { id: tplBravoId, js: 'location.href' })) === `${site.url}/p2?tenant=bravo-llc`, 8000, 'Bravo template URL loaded');
      check('Pass 3E: Template App Properties blocks scheme placeholders and propagates {{tenant}} URL to all spaces', Boolean(tplNote) && Boolean(tplErr), { tplNote, tplErr });

      // 3. Companion App Properties: edit Name & exact URL, Save & Go loads new URL while preserving Alpha cookies!
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.choose('app', followId, 'Send to Companion');
      const comp = await waitFor(async () => (await app.state()).shell.companion, 5000, 'Companion opened');
      const compSpec = `${comp.groupId}|${comp.apps[0].appId}`;
      await app.choose('companion-app', compSpec, 'Properties…');
      await waitFor(async () => (await app.state()).shell.look?.kind === 'companion-app', 5000, 'Companion App Properties');
      await app.seen('Boolean(document.querySelector(\'[data-k="look"][data-kind="companion-app"]\') && document.querySelector(\'[data-k="prop-url"]\'))', 'Companion App Properties DOM');
      const compUi = await app.shell(`({
        spaceChip: document.querySelector('[data-k="look-space"]')?.textContent?.trim(),
        hasSites: Boolean(document.querySelector('[data-k="app-sites"]')),
        hasLife: Boolean(document.querySelector('[data-k="prop-lifecycle"]')),
      })`);
      const compNewUrl = `${site.url}/account?via=comp-props`;
      await app.shell(`(() => {
        const nm = document.querySelector('[data-k="prop-name"]');
        nm.value = 'Alpha Side';
        nm.dispatchEvent(new Event('input', { bubbles: true }));
        nm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`);
      await waitFor(async () => (await app.state()).shell.look?.name === 'Alpha Side', 3000, 'Companion App name updated');
      await app.shell(`(() => {
        const u = document.querySelector('[data-k="prop-url"]');
        u.value = ${JSON.stringify(compNewUrl)};
        u.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await app.click('prop-url-save-go');
      await waitFor(async () => !(await app.state()).shell.look, 5000, 'Companion Properties closed');
      const compWho = await waitFor(async () => {
        const u = await app.ctl('evalItem', { id: comp.apps[0].id, js: 'location.href' });
        if (u !== compNewUrl) return null;
        return app.ctl('evalItem', { id: comp.apps[0].id, js: 'document.getElementById("who")?.textContent' });
      }, 8000, 'Companion App Save & Go with Alpha cookies');
      const compPersisted = await waitFor(() => readCfg().includes('Alpha Side') && readCfg().includes(compNewUrl), 5000, 'Companion App Properties persisted to config.yaml').catch(() => false);
      check(
        'Pass 3E: Companion App Properties edits Name/URL and preserves originating Space cookies',
        compUi.spaceChip === 'Alpha' && !compUi.hasSites && !compUi.hasLife && compWho === 'Signed in as Alpha' && Boolean(compPersisted),
        { compUi, compWho, compPersisted, cfgHasName: readCfg().includes('Alpha Side'), cfgHasUrl: readCfg().includes(compNewUrl) },
      );
      await app.command({ type: 'remove-companion-group', id: comp.groupId });

      // 3b. M-1b: Promoting a tab whose URL carries userinfo credentials is refused cleanly with zero secret in config or history.
      const cfgBeforePromote = readCfg();
      const histDir = path.join(path.dirname(env.config), 'history');
      const histBefore = fs.existsSync(histDir) ? fs.readdirSync(histDir) : [];
      await app.command({ type: 'new-tab', url: `http://qauser:qasecret123@127.0.0.1:${new URL(site.url).port}/p2` });
      const credTab = await waitFor(async () => {
        const a = (await app.state()).shell.active;
        return a && a.kind === 'tab' && a.url.includes('/p2') ? a : null;
      }, 8000, 'userinfo tab loaded');
      await app.command({ type: 'promote-tab', id: credTab.id });
      const promoteNotice = await waitFor(async () => {
        const n = (await app.state()).shell.notice ?? '';
        return /sign in on the page instead/i.test(n) ? n : null;
      }, 3000, 'promote-tab userinfo refusal notice');
      const histAfter = fs.existsSync(histDir) ? fs.readdirSync(histDir) : [];
      const anyHistSecret = histAfter.some((f) => fs.readFileSync(path.join(histDir, f), 'utf8').includes('qasecret123'));
      check(
        'Pass 3E (M-1b): promote-tab refuses userinfo URL with zero secret in config.yaml or config/history',
        Boolean(promoteNotice) && readCfg() === cfgBeforePromote && !readCfg().includes('qasecret123') && !anyHistSecret && histAfter.length === histBefore.length,
        { promoteNotice, histBefore: histBefore.length, histAfter: histAfter.length, anyHistSecret },
      );
      await app.command({ type: 'close-item', id: credTab.id });

      // 4. Pass 3D Low-1: Incognito Space disables Send to Companion and refuses dispatch.
      await app.command({ type: 'select-space', id: 'sp-inc' });
      const incMenu = await app.menu('app', 'app:sp-inc:app-inc');
      const sendDisabled = incMenu.find((m) => m.label === 'Send to Companion')?.enabled === false;
      await app.command({ type: 'send-app-to-companion', id: 'app:sp-inc:app-inc' });
      const incState = (await app.state()).shell;
      check(
        'Pass 3E (Pass 3D Low-1): Incognito Space refuses Send to Companion in menu and backend',
        sendDisabled && incState.companions.length === 0 && /incognito/i.test(incState.notice ?? ''),
        { sendDisabled, companions: incState.companions.length, notice: incState.notice },
      );

      // 5. Live Bug #2: Real-Electron cold-restart regression for slept Return, slept Follow, and unopened Blank apps!
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.command({ type: 'open-app', id: retId });
      await waitFor(async () => (await app.ctl('evalItem', { id: retId, js: 'location.href' })) === `${site.url}/p1?kind=ret`, 8000, 'Return app loaded before restart');
      // Leave app-unopened completely blank, and switch to a blank tab so both app-ret and app-follow restore sleeping.
      await app.command({ type: 'new-tab' });
      await waitFor(async () => (await app.state()).shell.active?.kind === 'tab', 5000, 'blank tab active before quit');
      const quit1 = await app.quit();
      check('Pass 3E (Live Bug #2): first Electron session quits cleanly before cold restart', quit1.code === 0 && quit1.signal === null, quit1);

      const hitsRetBefore = site.hits('/p1?kind=ret');
      const hitsFollowBefore = site.hits('/p2?kind=follow-step2');
      const hitsUnopenedBefore = site.hits('/p1?kind=never');

      // Cold-restart Electron against the exact same profile/state.json!
      app = new App(env);
      await app.start(['--warm-counted-ms=60000']);
      const startApps = (await app.state()).shell.groups.flatMap((g) => g.apps);
      const retStartState = startApps.find((a) => a.id === retId)?.state;
      const followStartState = startApps.find((a) => a.id === followId)?.state;
      const unopenedStartState = startApps.find((a) => a.id === unopenedId)?.state;

      // (a) Click startup-restored sleeping Return app -> must fire real HTTP load & render!
      await app.click(`app-${retId}`);
      await waitFor(async () => site.hits('/p1?kind=ret') > hitsRetBefore && (await app.ctl('evalItem', { id: retId, js: 'document.body?.innerText?.trim().length > 0' })), 8000, 'slept Return app to fire HTTP load on first click');

      // (b) Click startup-restored sleeping Follow app -> must fire real HTTP load & render!
      await app.click(`app-${followId}`);
      await waitFor(async () => site.hits('/p2?kind=follow-step2') > hitsFollowBefore && (await app.ctl('evalItem', { id: followId, js: 'document.body?.innerText?.trim().length > 0' })), 8000, 'slept Follow app to fire HTTP load on first click');

      // (c) Click never-opened app on first launch -> must fire real HTTP load & render!
      await app.click(`app-${unopenedId}`);
      await waitFor(async () => site.hits('/p1?kind=never') > hitsUnopenedBefore && (await app.ctl('evalItem', { id: unopenedId, js: 'document.body?.innerText?.trim().length > 0' })), 8000, 'unopened app to fire HTTP load on first click');

      check(
        'Pass 3E (Live Bug #2): cold-restart clicks on slept Return, slept Follow, and unopened apps all fire real HTTP loads and render',
        retStartState === 'sleeping' &&
          followStartState === 'sleeping' &&
          unopenedStartState === 'blank' &&
          site.hits('/p1?kind=ret') > hitsRetBefore &&
          site.hits('/p2?kind=follow-step2') > hitsFollowBefore &&
          site.hits('/p1?kind=never') > hitsUnopenedBefore,
        {
          startStates: { retStartState, followStartState, unopenedStartState },
          hitsDelta: {
            ret: site.hits('/p1?kind=ret') - hitsRetBefore,
            follow: site.hits('/p2?kind=follow-step2') - hitsFollowBefore,
            unopened: site.hits('/p1?kind=never') - hitsUnopenedBefore,
          },
        },
      );
    });

    // Pass 3H: Icon Picker Polish — 56 classic icons in 4x14 even grid, top action row, live search without blur-clobber, custom text/emoji preserved.
    await attempt('Pass 3H: Icon Picker Polish (4x14 grid, top action row, live search & custom text)', async () => {
      const inspectIconPicker = () => app.shell(`(() => {
        const box = document.querySelector('.look-box');
        const actions = document.querySelector('[data-k="glyph-actions"]');
        const glyphs = document.querySelector('[data-k="glyphs"]');
        const input = document.querySelector('[data-k="look-text"]');
        const noneBtn = document.querySelector('[data-k="look-icon-none"]');
        const imgBtn = document.querySelector('[data-k="look-icon-image"]');
        if (!box || !actions || !glyphs || !input || !noneBtn || !imgBtn) return null;
        const buttons = [...glyphs.querySelectorAll('button.gl')];
        const names = buttons.map((b) => b.getAttribute('aria-label'));
        const rows = new Map();
        for (const b of buttons) {
          const y = Math.round(b.getBoundingClientRect().top);
          rows.set(y, (rows.get(y) ?? 0) + 1);
        }
        const br = box.getBoundingClientRect();
        const ar = actions.getBoundingClientRect();
        const gr = glyphs.getBoundingClientRect();
        const ir = input.getBoundingClientRect();
        return {
          boxW: Math.round(br.width),
          actionsAboveGrid: ar.bottom <= gr.top + 1,
          actionsSeparate: !glyphs.contains(noneBtn) && !glyphs.contains(imgBtn) && actions.contains(noneBtn) && actions.contains(imgBtn),
          inputBelowGrid: ir.top >= gr.bottom - 1,
          inputW: Math.round(ir.width),
          noOverflow: gr.right <= br.right + 1,
          count: buttons.length,
          rowCounts: [...rows.values()],
          hasPaintbrush: names.includes('paintbrush'),
          names,
          inputVal: input.value,
        };
      })()`);

      // 3H-1. Space Look (560px): action row above 4x14 grid of 56 icons, search input below, zero overflow.
      await app.command({ type: 'look', kind: 'space', id: 'sp-alpha' });
      const spaceLayout = await waitFor(inspectIconPicker, 5000, 'Space Look icon picker layout');
      const allTen = ['paintbrush', 'gear', 'wifi', 'cpu', 'clipboard', 'card', 'sparkle', 'sun', 'rocket', 'compass'];
      const hasAllTen = allTen.every((n) => spaceLayout.names.includes(n));
      check(
        'Pass 3H: Space Look renders top action row above 4x14 grid (56 icons incl. 10 new classic icons) and full-width search field below without overflow',
        spaceLayout.boxW <= 565 &&
          spaceLayout.actionsAboveGrid &&
          spaceLayout.actionsSeparate &&
          spaceLayout.inputBelowGrid &&
          spaceLayout.noOverflow &&
          spaceLayout.inputW >= 480 &&
          spaceLayout.count === 56 &&
          spaceLayout.rowCounts.length === 4 &&
          spaceLayout.rowCounts.every((n) => n === 14) &&
          hasAllTen,
        {
          boxW: spaceLayout.boxW,
          actionsAboveGrid: spaceLayout.actionsAboveGrid,
          actionsSeparate: spaceLayout.actionsSeparate,
          inputBelowGrid: spaceLayout.inputBelowGrid,
          noOverflow: spaceLayout.noOverflow,
          inputW: spaceLayout.inputW,
          count: spaceLayout.count,
          rowCounts: spaceLayout.rowCounts,
          hasAllTen,
        },
      );

      // 3H-2. Live search "paint" filters to paintbrush; firing blur before click does NOT clobber icon to "pa"; clicking sets icon: "paintbrush" and restores all 56 icons.
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="look-text"]');
        el.focus();
        el.value = 'paint';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      const filtered = await waitFor(async () => {
        const s = await inspectIconPicker();
        return s && s.count === 1 && s.names[0] === 'paintbrush' ? s : null;
      }, 5000, 'search filter to narrow to paintbrush');
      // Wait past Preact afterPaint/rAF window to prove mount effects neither wipe the search nor steal focus.
      await sleep(150);
      const afterPaint = await app.shell(`(() => {
        const el = document.querySelector('[data-k="look-text"]');
        const count = document.querySelectorAll('[data-k="glyphs"] button.gl').length;
        return { value: el?.value ?? null, focused: document.activeElement === el, count };
      })()`);
      check(
        'Pass 3H: immediate search input on mount keeps focus and filter past afterPaint without clobber',
        afterPaint?.value === 'paint' && afterPaint?.focused === true && afterPaint?.count === 1,
        afterPaint,
      );
      // Explicitly trigger blur before click to prove multi-char search never clobbers the icon to "pa".
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="look-text"]');
        el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
      })()`);
      await app.click('look-icon-paintbrush');
      const afterPick = await waitFor(async () => {
        const st = (await app.state()).shell.space;
        const ui = await inspectIconPicker();
        return st?.icon === 'paintbrush' && ui?.count === 56 && ui?.inputVal === '' ? { icon: st.icon, count: ui.count, inputVal: ui.inputVal } : null;
      }, 5000, 'paintbrush selected and full grid restored');
      const savedPaintbrush = await waitFor(() => /^\s*icon:\s*paintbrush$/m.test(fs.readFileSync(env.config, 'utf8')), 5000, 'paintbrush written to config');
      check(
        'Pass 3H: typing "paint" filters to paintbrush and clicking sets icon: paintbrush without blur-clobbering to "pa"',
        Boolean(filtered) && Boolean(afterPick) && Boolean(savedPaintbrush),
        { filteredCount: filtered?.count, afterPick, savedPaintbrush },
      );

      // 3H-3. Alias search ("unifi" -> wifi) works, and custom 2-letter + emoji + Enter still set custom text icons!
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="look-text"]');
        el.value = 'unifi';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      const aliasHit = await waitFor(async () => {
        const s = await inspectIconPicker();
        return s && s.names.includes('wifi') && s.count < 56 ? s.names : null;
      }, 5000, 'alias search unifi -> wifi');
      await app.type('look-text', '🎨');
      const emojiSet = await waitFor(async () => ((await app.state()).shell.space?.icon === '🎨' ? true : null), 5000, 'custom emoji icon saved');
      await app.type('look-text', 'HQ');
      const lettersSet = await waitFor(async () => ((await app.state()).shell.space?.icon === 'HQ' ? true : null), 5000, 'custom 2-letter icon saved');
      await app.click('look-icon-none');
      await waitFor(async () => (await app.state()).shell.space?.icon === null, 5000, 'space icon reset to initials');
      await app.click('look-done');
      await waitFor(async () => !(await app.state()).shell.look, 5000, 'Space Look to close');
      check(
        'Pass 3H: alias search works ("unifi" -> wifi) and custom emoji / 2-letter Enter entry still works',
        Boolean(aliasHit) && Boolean(emojiSet) && Boolean(lettersSet),
        { aliasHit, emojiSet, lettersSet },
      );

      // 3H-4. App Properties (760px): action row above 4x14 grid of 56 icons, search + pick paintbrush works.
      const anyApp = (await app.state()).shell.groups.flatMap((g) => g.apps)[0];
      await app.command({ type: 'look', kind: 'app', id: anyApp.id });
      await waitFor(() => app.shell(`document.querySelector('[data-k="look"]')?.getAttribute('data-kind') === 'app'`), 5000, 'App Properties sheet open');
      const appLayout = await waitFor(inspectIconPicker, 5000, 'App Properties icon picker layout');
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="look-text"]');
        el.value = 'paint';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(async () => (await inspectIconPicker())?.count === 1, 5000, 'app properties search filtered to paintbrush');
      await app.click('look-icon-paintbrush');
      const appIconSaved = await waitFor(() => /^\s*icon:\s*paintbrush$/m.test(fs.readFileSync(env.config, 'utf8')), 5000, 'app paintbrush icon saved');
      await app.click('look-icon-none');
      // 3H-5 (M-1): Narrow window (min width 760px) wraps icon grid cleanly via container query with zero sideways overflow,
      // then restores exact 4x14 grid when widened back.
      const origWin = await app.ctl('windowSize', {});
      await app.ctl('windowSize', { width: 760, height: origWin?.height ?? 820 });
      const narrowCheck = await waitFor(() => app.shell(`(() => {
        const look = document.querySelector('[data-k="look"]');
        const box = document.querySelector('.look-box');
        const sec = document.querySelector('.look-icon-sec');
        const glyphs = document.querySelector('[data-k="glyphs"]');
        if (!look || !box || !sec || !glyphs) return null;
        const secW = Math.round(sec.getBoundingClientRect().width);
        if (secW > 527) return null;
        const buttons = [...glyphs.querySelectorAll('button.gl')];
        const lookRect = look.getBoundingClientRect();
        const maxBtnRight = Math.max(...buttons.map((b) => b.getBoundingClientRect().right));
        return {
          secW,
          lookOverflowX: look.scrollWidth > look.clientWidth + 1,
          glyphsOverflowX: glyphs.scrollWidth > box.clientWidth + 1,
          allButtonsInside: maxBtnRight <= lookRect.right + 1,
          count: buttons.length,
        };
      })()`), 5000, 'narrow 760px window layout');
      if (origWin) await app.ctl('windowSize', { width: origWin.width, height: origWin.height });
      const restoredWide = await waitFor(async () => {
        const s = await inspectIconPicker();
        return s && s.rowCounts.length === 4 && s.rowCounts.every((n) => n === 14) && s.noOverflow ? s : null;
      }, 5000, '4x14 grid restored after widening');
      check(
        'Pass 3H (M-1): at minimum window width (760px), icon grid wraps cleanly via container query with zero sideways overflow and restores 4x14 when widened',
        Boolean(narrowCheck) &&
          !narrowCheck.lookOverflowX &&
          !narrowCheck.glyphsOverflowX &&
          narrowCheck.allButtonsInside &&
          narrowCheck.count === 56 &&
          Boolean(restoredWide),
        { narrowCheck, restoredRowCounts: restoredWide?.rowCounts },
      );
      // Switching targets while Look stays mounted still syncs iconQuery/searching and app drafts cleanly.
      await app.shell(`(() => {
        const el = document.querySelector('[data-k="look-text"]');
        el.value = 'paint';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(async () => (await inspectIconPicker())?.count === 1, 5000, 'app properties search active before switch');
      await app.command({ type: 'look', kind: 'space', id: 'sp-alpha' });
      const switchedToSpace = await waitFor(async () => {
        const kind = await app.shell(`document.querySelector('[data-k="look"]')?.getAttribute('data-kind')`);
        const ui = await inspectIconPicker();
        return kind === 'space' && ui?.count === 56 && ui?.inputVal === '' ? ui : null;
      }, 5000, 'in-place switch from app to space resets icon search');
      await app.command({ type: 'look', kind: 'app', id: anyApp.id });
      const switchedBackToApp = await waitFor(() => app.shell(`(() => {
        const kind = document.querySelector('[data-k="look"]')?.getAttribute('data-kind');
        const name = document.querySelector('[data-k="prop-name"]')?.value ?? null;
        const url = document.querySelector('[data-k="prop-url"]')?.value ?? null;
        return kind === 'app' && name && url ? { kind, name, url } : null;
      })()`), 5000, 'in-place switch back to app syncs name/url drafts');
      check(
        'Pass 3H: switching Look target in place resets icon search and syncs name/url drafts',
        Boolean(switchedToSpace) && switchedBackToApp?.name === anyApp.name && Boolean(switchedBackToApp?.url),
        { switchedCount: switchedToSpace?.count, switchedBackToApp },
      );
      await app.click('look-done');
      check(
        'Pass 3H: App Properties (760px) renders 4x14 grid (56 icons) under top action row and live-search picks paintbrush',
        appLayout.boxW > 560 &&
          appLayout.actionsAboveGrid &&
          appLayout.actionsSeparate &&
          appLayout.inputBelowGrid &&
          appLayout.noOverflow &&
          appLayout.count === 56 &&
          appLayout.rowCounts.length === 4 &&
          appLayout.rowCounts.every((n) => n === 14) &&
          Boolean(appIconSaved),
        { boxW: appLayout.boxW, count: appLayout.count, rowCounts: appLayout.rowCounts, appIconSaved },
      );
    });

    const quitRes = await app.quit();
    check('Pass 3E: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Pass 3E: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Pass 3E checks finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }
  return { dir: env.dir, output: () => app.output };
}


async function bugfixTrioChecks(site) {
  const env = setup(site.url);
  const cfgObj = {
    version: 1,
    defaults: {
      lifecycle: { tabs: 'standard', apps: 'aggressive' },
      policies: {
        standard: { freeze_after: '30m', sleep_after: '60m' },
        aggressive: { freeze_after: '1m', sleep_after: '30m' },
      },
      space_sleep_after: 'never',
    },
    rail: [{ spaces: ['sp-alpha', 'sp-bravo'] }],
    spaces: [
      {
        id: 'sp-alpha',
        name: 'Alpha',
        color: '#5e8ff0',
        apps: [
          { id: 'app-yt', name: 'YouTube', url: `${site.url}/p1?yt=1`, mode: 'follow', lifecycle: 'aggressive' },
        ],
      },
      {
        id: 'sp-bravo',
        name: 'Bravo',
        color: '#e2a84f',
      },
    ],
  };
  fs.writeFileSync(env.config, JSON.stringify(cfgObj, null, 2));
  let app = new App(env);
  let secure = null;
  try {
    await app.start(['--warm-counted-ms=60000']);
    await attempt('Pass 3G: Dead-stick wake/sleep/freeze recovery, roomy Properties URL field, and local self-signed wss://', async () => {
      await waitFor(async () => (await app.state()).shell.space?.id === 'sp-alpha', 15000, 'Pass 3G app to start');
      const ytId = 'app:sp-alpha:app-yt';

      // 1A. Deliverable 1: Multi-entry snapshot wake after real cold restart (3 entries, NO pageState, index === 2).
      await app.command({ type: 'open-app', id: ytId });
      await waitFor(async () => (await app.ctl('evalItem', { id: ytId, js: 'location.href' })) === `${site.url}/p1?yt=1`, 8000, 'yt step 1');
      await app.command({ type: 'navigate', input: `${site.url}/p2?yt=2` });
      await waitFor(async () => (await app.ctl('evalItem', { id: ytId, js: 'location.href' })) === `${site.url}/p2?yt=2`, 8000, 'yt step 2');
      await app.command({ type: 'navigate', input: `${site.url}/p1?yt=3` });
      await waitFor(async () => (await app.ctl('evalItem', { id: ytId, js: 'location.href' })) === `${site.url}/p1?yt=3`, 8000, 'yt step 3');
      // Switch away to a blank tab so app-yt restores sleeping on cold restart.
      await app.command({ type: 'new-tab' });
      await waitFor(async () => (await app.state()).shell.active?.kind === 'tab', 5000, 'blank tab active before quit');
      const q1 = await app.quit();
      check('Pass 3G: first session quits cleanly before multi-entry cold restart', q1.code === 0 && q1.signal === null, q1);

      const statePath = path.join(env.userData, 'state.json');
      const savedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const savedYt = savedState.spaces?.['sp-alpha']?.apps?.['app-yt'];
      // Strip pageState from the persisted multi-entry snapshot to reproduce the exact cold-restart
      // YouTube/SPA dead-stick condition (entries.length >= 2, no pageState on disk).
      if (savedYt?.snapshot?.entries) {
        savedYt.snapshot.entries = savedYt.snapshot.entries.map(({ url, title }) => ({ url, title }));
        fs.writeFileSync(statePath, JSON.stringify(savedState, null, 2));
      }
      const hasMultiSnap = Boolean(savedYt?.snapshot && savedYt.snapshot.entries.length >= 3 && savedYt.snapshot.index === savedYt.snapshot.entries.length - 1 && !savedYt.snapshot.entries[savedYt.snapshot.index]?.pageState);
      const hitsBeforeRestart = site.hits('/p1?yt=3');

      app = new App(env);
      await app.start(['--warm-counted-ms=60000']);
      await waitFor(async () => (await app.state()).shell.space?.id === 'sp-alpha', 15000, 'Pass 3G cold restart ready');
      await app.click(`app-${ytId}`);
      const wokeMulti = await waitFor(async () => {
        const hitOk = site.hits('/p1?yt=3') > hitsBeforeRestart;
        if (!hitOk) return null;
        const txt = await app.ctl('evalItem', { id: ytId, js: 'document.body?.innerText?.trim() ?? ""' }).catch(() => '');
        const act = (await app.state()).shell.active;
        return txt.length > 0 && act?.id === ytId && act.canGoBack === true ? { txtLen: txt.length, canGoBack: act.canGoBack, url: act.url } : null;
      }, 10000, 'multi-entry app-yt to load and render after cold restart');
      check(
        'Pass 3G (Deliverable 1): multi-entry Follow app wakes after cold restart with real HTTP load, rendered DOM, and Back history preserved',
        hasMultiSnap && Boolean(wokeMulti) && site.hits('/p1?yt=3') > hitsBeforeRestart,
        { hasMultiSnap, savedEntries: savedYt?.snapshot?.entries?.length, wokeMulti, hitsDelta: site.hits('/p1?yt=3') - hitsBeforeRestart },
      );

      // 1B. Multi-entry sleep -> wake cycle (real sleep, then click to wake -> renders live without manual Refresh).
      await app.command({ type: 'new-tab' });
      await app.command({ type: 'sleep-item', id: ytId });
      await waitFor(async () => (await app.state()).shell.groups.flatMap((g) => g.apps).find((a) => a.id === ytId)?.state === 'sleeping', 5000, 'app-yt sleeping');
      await app.click(`app-${ytId}`);
      const wokeSleep = await waitFor(async () => {
        const act = (await app.state()).shell.active;
        if (act?.id !== ytId || act.state !== 'awake') return null;
        const txt = await app.ctl('evalItem', { id: ytId, js: 'document.body?.innerText?.trim() ?? ""' }).catch(() => '');
        return txt.length > 0 && act.canGoBack === true ? { txtLen: txt.length, canGoBack: act.canGoBack } : null;
      }, 8000, 'app-yt to wake live after sleep');
      check('Pass 3G (Deliverable 1): multi-entry sleep -> wake renders live DOM and preserves Back history without manual Refresh', Boolean(wokeSleep), wokeSleep);

      // 1C. Freeze -> resume cycle (aggressive 1m = 1s freeze, then click to resume -> JS/DOM runs immediately).
      await app.command({ type: 'new-tab' });
      await waitFor(async () => (await app.state()).shell.groups.flatMap((g) => g.apps).find((a) => a.id === ytId)?.state === 'frozen', 6000, 'app-yt frozen');
      await app.click(`app-${ytId}`);
      const resumedFreeze = await waitFor(async () => {
        const act = (await app.state()).shell.active;
        if (act?.id !== ytId || act.state !== 'awake') return null;
        const val = await app.ctl('evalItem', { id: ytId, js: '({ sum: 1 + 1, hasText: (document.body?.innerText?.trim().length ?? 0) > 0 })' }).catch(() => null);
        return val && val.sum === 2 && val.hasText ? val : null;
      }, 5000, 'app-yt to resume live after freeze');
      check('Pass 3G (Deliverable 1): freeze -> resume runs JS and renders DOM immediately on click without manual Refresh', Boolean(resumedFreeze), resumedFreeze);

      // 2. Deliverable 2: Roomy Properties sheet & wrapping Home URL <textarea> (strips newlines, Enter saves).
      await app.choose('app', ytId, 'Properties…');
      await app.seen('Boolean(document.querySelector(\'[data-k="prop-url"]\'))', 'Properties textarea');
      const propGeom = await app.shell(`(() => {
        const box = document.querySelector('.look-box.props');
        const ta = document.querySelector('[data-k="prop-url"]');
        return {
          boxW: box ? Math.round(box.getBoundingClientRect().width) : 0,
          tag: ta?.tagName ?? '',
          taW: ta ? Math.round(ta.getBoundingClientRect().width) : 0,
          taH: ta ? Math.round(ta.getBoundingClientRect().height) : 0,
        };
      })()`);
      const longUrl = `${site.url}/p1?yt=saved&long=${'x'.repeat(80)}`;
      await app.shell(`(() => {
        const ta = document.querySelector('[data-k="prop-url"]');
        ta.value = ${JSON.stringify(longUrl.slice(0, 40) + '\n' + longUrl.slice(40))};
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`);
      const urlSavedClean = await waitFor(() => {
        const raw = fs.readFileSync(env.config, 'utf8');
        return raw.includes(longUrl) && !raw.includes('\\n');
      }, 5000, 'wrapping URL saved via Enter without newlines');
      await app.click('look-done');
      check(
        'Pass 3G (Deliverable 2): Properties sheet widened (>560px) with wrapping Home URL textarea that strips newlines and saves on Enter',
        propGeom.boxW > 560 && propGeom.tag === 'TEXTAREA' && propGeom.taH >= 50 && Boolean(urlSavedClean),
        { propGeom, urlSavedClean },
      );

      // 3. Deliverable 3: Local self-signed wss:// WebSocket (UniFi 192.168.1.1 scenario) with strict Space & fingerprint pinning.
      secure = await startSecureSite(path.join(env.dir, 'cert-ws'));
      const wsPage = `https://127.0.0.1:${secure.port}/unifi-ws`;
      const serverKey = `127.0.0.1:${secure.port}`;
      const front = async () => (await app.state()).shell.active;
      const waitRefused = () =>
        waitFor(async () => {
          const a = await front();
          return a?.error && a.certificate && !a.loading ? a : null;
        }, 8000, 'self-signed page refused');

      // 3a. Refused before "Open Anyway"
      await app.command({ type: 'new-tab', url: wsPage });
      const ref1 = await waitRefused();
      check('Pass 3G (Deliverable 3): self-signed https://127.0.0.1/unifi-ws refused before Open Anyway', ref1.certificate.canOpen === true && ref1.certificate.changed === false);

      // 3b. Click "Open Anyway" -> page loads AND real wss:// WebSocket connects and receives "ws:ok", with Not verified pill intact!
      await app.ctl('answer', { confirm: true });
      await app.click('cert-open');
      const wsConnected = await waitFor(async () => {
        const a = await front();
        if (!a || a.error || a.url !== wsPage) return null;
        const txt = await app.ctl('evalItem', { id: a.id, js: 'document.getElementById("ws")?.textContent' }).catch(() => '');
        return txt === 'ws:ok' ? { id: a.id, unverified: a.unverified, title: a.title, txt } : null;
      }, 8000, 'wss:// WebSocket to connect and receive ws:ok');
      check(
        'Pass 3G (Deliverable 3): after Open Anyway, wss:// WebSocket connects with ws:ok and Not verified badge stays active',
        Boolean(wsConnected) && wsConnected.unverified === true && secure.asked('/ws') >= 1,
        { wsConnected, wsAsked: secure.asked('/ws') },
      );

      // 3c. Cross-site wss:// from another origin inside Alpha stays blocked by barred()!
      await app.command({ type: 'new-tab', url: `${site.url}/p1` });
      const crossTab = await app.activeAt('/p1');
      const crossWs = await app.ctl('evalItem', {
        id: crossTab.id,
        js: `new Promise((resolve) => {
          const ws = new WebSocket("wss://127.0.0.1:${secure.port}/ws");
          const t = setTimeout(() => resolve("timeout"), 3000);
          ws.onmessage = (e) => { clearTimeout(t); resolve("msg:" + e.data); };
          ws.onerror = () => { clearTimeout(t); resolve("error"); };
          ws.onclose = () => { clearTimeout(t); resolve("close"); };
        })`,
      });
      await app.command({ type: 'close-item', id: crossTab.id });
      check('Pass 3G (Deliverable 3): cross-site wss:// to trusted device from another origin is blocked', crossWs === 'error' || crossWs === 'close', { crossWs });

      // 3d. Second Space (Bravo) that did NOT trust the device still refuses it!
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.command({ type: 'new-tab', url: wsPage });
      const bravoRef = await waitRefused();
      await app.command({ type: 'close-item', id: bravoRef.id });
      check('Pass 3G (Deliverable 3): Space isolation holds — untrusted Bravo still refuses the self-signed device', bravoRef.certificate.canOpen === true && bravoRef.certificate.changed === false);

      // 3e. Swap server to a different self-signed cert -> loudly refused (changed: true)!
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await app.command({ type: 'select-item', id: wsConnected.id });
      await secure.change();
      await app.command({ type: 'reload' });
      const changedRef = await waitRefused();
      check('Pass 3G (Deliverable 3): swapped certificate fingerprint is loudly refused (changed: true)', changedRef.certificate.changed === true && changedRef.certificate.fingerprint === secure.fingerprint(), changedRef.certificate);

      // 3f. Accept new cert -> ws:ok works again; then certificate-forget -> refused again immediately!
      await app.click('cert-open');
      const wsReconnected = await waitFor(async () => {
        const a = await front();
        if (!a || a.error || a.url !== wsPage) return null;
        const txt = await app.ctl('evalItem', { id: a.id, js: 'document.getElementById("ws")?.textContent' }).catch(() => '');
        return txt === 'ws:ok' ? true : null;
      }, 8000, 'wss:// reconnected after accepting new cert');
      await app.choose('certificate', null, `Stop Opening ${serverKey} Anyway`);
      const forgotRef = await waitRefused();
      await app.ctl('answer', {});
      check('Pass 3G (Deliverable 3): certificate-forget immediately revokes both HTTPS and wss://', Boolean(wsReconnected) && forgotRef.certificate.changed === false && forgotRef.unverified === false);
    });

    const quitRes = await app.quit();
    check('Pass 3G: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Pass 3G: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Pass 3G checks finished (${e.message})`, false);
    await app.quit().catch(() => {});
  } finally {
    if (secure) await secure.close().catch(() => {});
  }
  return { dir: env.dir, output: () => app.output };
}

// E2E_ONLY=agents runs only the checks of agents (warp, the bridge, remote warp, the agent
// line); E2E_ONLY=browser runs only the rest; E2E_ONLY=status runs Pass 3B; E2E_ONLY=media runs Pass 3C;
// E2E_ONLY=companion runs Pass 3D; E2E_ONLY=props runs Pass 3E; E2E_ONLY=bugfix runs Pass 3G;
// E2E_ONLY=import runs Import & Migrate; E2E_ONLY=rail runs Space Rail & Scrollable Flex Overflow;
// E2E_ONLY=pinned runs Pinned Sections & Searchable Template Groups;
// E2E_ONLY=polish runs H6 Site-Fence Scoping, Native Floating Overlay & Tab Close Right/All;
// E2E_ONLY=links runs Default-Browser Registration & Picker-First Space Picker (D36).
async function main() {
  const site = await startTestSite();
  const only = process.env.E2E_ONLY ?? '';
  const parts = [];
  if (!only || only === 'browser') parts.push(await browserChecks(site));
  if (!only || only === 'browser' || only === 'status') parts.push(await statusBarChecks(site));
  if (!only || only === 'browser' || only === 'media') parts.push(await mediaControlsChecks(site));
  if (!only || only === 'browser' || only === 'companion') parts.push(await companionUiChecks(site));
  if (!only || only === 'browser' || only === 'props') parts.push(await appPropertiesChecks(site));
  if (!only || only === 'bugfix') parts.push(await bugfixTrioChecks(site));
  if (!only || only === 'import') parts.push(await importMigrateChecks({ site, App, check, waitFor, attempt }));
  if (!only || only === 'rail') parts.push(await railOverflowChecks({ App, check, waitFor, attempt }));
  if (!only || only === 'pinned') parts.push(await pinnedSearchableGroupsChecks({ site, App, check, waitFor, attempt }));
  if (!only || only === 'polish') parts.push(await polishChecks({ App, check, waitFor, attempt, sleep, screenLocked }));
  if (!only || only === 'links') parts.push(await linkRouterChecks({ site, App, check, waitFor, attempt }));
  if (!only || only === 'agents') parts.push(await agentChecks({ site, App, check, skip, waitFor, attempt, freePort, listening, sleep, screenLocked, ROOT, FIX, idFromPublicKey }));
  site.close();
  const failed = results.filter((r) => !r.pass);
  const skips = skipped.length ? `, ${skipped.length} skipped` : '';
  console.log(`\n${failed.length ? `${failed.length} of ${results.length} checks FAILED${skips}` : `All ${results.length} checks passed${skips}`} (work ${parts.length === 1 ? 'folder' : 'folders'} ${parts.map((p) => p.dir).join(', ')})`);
  if (failed.length) {
    console.log(`\nFailed:\n${failed.map((f) => `  ${f.name}`).join('\n')}`);
    for (const part of parts) {
      fs.writeFileSync(path.join(part.dir, 'app-output.txt'), part.output());
      console.log(`\n--- app output (tail) ---\n${part.output().split('\n').slice(-40).join('\n')}`);
    }
  } else if (!process.env.E2E_KEEP) for (const part of parts) fs.rmSync(part.dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
