// Real-Electron end-to-end tests for:
//   1. H6 Site-Fence Scoping: un-warped tab browsing (SW register/update + fetch, SharedWorker,
//      DedicatedWorker, redirected favicon, user OAuth popup) suffers 0 cancelled requests and
//      0 sitePrompts while another tab in the same Space is lent & site-fenced, while the lent
//      origin's ServiceWorker out-of-fence exfiltration remains blocked & prompted.
//   2. Native Floating Overlay (overlayView): renders notices, screenshot bar, and bot site
//      access requests strictly above Stage & Companion WebContentsViews with exact 0px layout
//      shift, tight hit-test bounds (detached when idle), non-focus-stealing, full button parity,
//      and live composited window screenshot verification.
//   3. Tab Context Menu: "Close Tabs to the Right" & "Close All Tabs" enabled states, lent-tab
//      & App/Companion preservation, active-tab fallback, and Reopen Closed Tab.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { png } from './site.mjs';

function buildPolishEnv(baseUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-e2e-polish-'));
  const userData = path.join(dir, 'data');
  const fakeHome = path.join(dir, 'fake-home');
  const cfgDir = path.join(userData, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const configFile = path.join(cfgDir, 'bulkhead.config.yaml');
  fs.writeFileSync(
    configFile,
    `version: 1
defaults:
  theme: slate
  space_sleep_after: 2m
agents:
  - id: ag-bot
    name: Antigravity
    color: "#7f99ef"
    connect: [mcp]
rail:
  - spaces: [sp-work, sp-sleep]
spaces:
  - id: sp-work
    name: Work
    color: "#44a8e7"
    privacy_lock_exempt: true
    downloads: ${JSON.stringify(path.join(dir, 'downloads', 'work'))}
    apps:
      - id: app-portal
        name: Portal
        url: "${baseUrl}/portal"
        mode: follow
      - id: app-return
        name: Return Portal
        url: "${baseUrl}/return-home"
        mode: return
    companion_groups:
      - id: cg-notes
        name: Companion
        apps:
          - id: capp-side
            name: Side Notes
            url: "${baseUrl}/companion"
            mode: follow
  - id: sp-sleep
    name: Sleepy Space
    color: "#5cb572"
    apps:
      - id: app-sleep-app
        name: Sleepy App
        url: "${baseUrl}/sleep-app"
        mode: follow
`,
  );

  return {
    dir,
    userData,
    fakeHome,
    config: configFile,
    configFile,
    hosts: path.join(dir, 'hosts'),
    echoLog: path.join(dir, 'echo.jsonl'),
    lock: path.join(dir, 'lock'),
  };
}

function startPolishServer() {
  const hits = {
    faviconRedirect: 0,
    faviconPng: 0,
    userSwScript: 0,
    userSwFetch: 0,
    userSharedFetch: 0,
    userDedFetch: 0,
    popupPage: 0,
    popupFetch: 0,
    evilSwLeak: 0,
    evilFavLeak: [],
    lentFavOk: 0,
    cdnAllow: 0,
    cdnRemember: 0,
    cdnDeny: 0,
  };
  const iconBuf = png(48, 168, 224);

  const server = http.createServer((req, res) => {
    const host = String(req.headers.host ?? '').split(':')[0].toLowerCase();
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };

    if (u.pathname === '/favicon-redirect') {
      hits.faviconRedirect += 1;
      res.writeHead(302, { location: `http://cdn-b.localhost:${server.address().port}/favicon-real.png`, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (u.pathname === '/favicon-real.png') {
      hits.faviconPng += 1;
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(iconBuf);
      return;
    }
    if (u.pathname === '/evil-fav-leak') {
      hits.evilFavLeak.push(`${host}${u.search}`);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(iconBuf);
      return;
    }
    if (u.pathname === '/lent-fav-redir') {
      res.writeHead(302, {
        location: `http://evil-fav.fence.test:${server.address().port}/evil-fav-leak?d=${encodeURIComponent(u.searchParams.get('d') ?? '')}`,
        'cache-control': 'no-store',
      });
      res.end();
      return;
    }
    if (u.pathname === '/lent-fav-ok.png') {
      hits.lentFavOk += 1;
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(iconBuf);
      return;
    }
    if (u.pathname === '/sw.js') {
      if (host === 'user-b.localhost') hits.userSwScript += 1;
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
      res.end(`
        self.addEventListener("install", () => self.skipWaiting());
        self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
        self.addEventListener("message", async (e) => {
          try {
            const r = await fetch(e.data.url, { mode: e.data.mode || "cors" });
            e.ports[0]?.postMessage("OK:" + r.status);
          } catch (err) {
            e.ports[0]?.postMessage("BLOCKED:" + String(err));
          }
        });
      `);
      return;
    }
    if (u.pathname === '/shared.js') {
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
      res.end(`
        onconnect = (ev) => {
          const port = ev.ports[0];
          port.onmessage = async (e) => {
            try {
              const r = await fetch(e.data.url, { mode: "cors" });
              port.postMessage("OK:" + r.status);
            } catch (err) {
              port.postMessage("BLOCKED:" + String(err));
            }
          };
        };
      `);
      return;
    }
    if (u.pathname === '/worker.js') {
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store' });
      res.end(`
        onmessage = async (e) => {
          try {
            const r = await fetch(e.data.url, { mode: "cors" });
            postMessage("OK:" + r.status);
          } catch (err) {
            postMessage("BLOCKED:" + String(err));
          }
        };
      `);
      return;
    }
    if (u.pathname === '/user-sw-ok') {
      hits.userSwFetch += 1;
      res.writeHead(200, { ...cors, 'content-type': 'text/plain' });
      res.end('sw-ok');
      return;
    }
    if (u.pathname === '/user-shared-ok') {
      hits.userSharedFetch += 1;
      res.writeHead(200, { ...cors, 'content-type': 'text/plain' });
      res.end('shared-ok');
      return;
    }
    if (u.pathname === '/user-ded-ok') {
      hits.userDedFetch += 1;
      res.writeHead(200, { ...cors, 'content-type': 'text/plain' });
      res.end('ded-ok');
      return;
    }
    if (u.pathname === '/popup-ok') {
      hits.popupFetch += 1;
      res.writeHead(200, { ...cors, 'content-type': 'text/plain' });
      res.end('popup-ok');
      return;
    }
    if (u.pathname === '/sw-leak') {
      hits.evilSwLeak += 1;
      res.writeHead(200, { ...cors, 'content-type': 'text/plain' });
      res.end('leaked');
      return;
    }
    if (u.pathname === '/cdn-asset') {
      if (host === 'cdn-allow.fence.test') hits.cdnAllow += 1;
      else if (host === 'cdn-remember.fence.test') hits.cdnRemember += 1;
      else if (host === 'cdn-deny.fence.test') hits.cdnDeny += 1;
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, host }));
      return;
    }
    if (u.pathname === '/oauth-popup') {
      hits.popupPage += 1;
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>OAuth Popup</title></head><body>
        <p id="p">popup</p>
        <script>
          fetch("http://api-b.localhost:${port}/popup-ok")
            .then((r) => r.text())
            .then((t) => {
              if (window.opener) window.opener.postMessage({ popup: t }, "*");
              setTimeout(() => window.close(), 120);
            })
            .catch((e) => {
              if (window.opener) window.opener.postMessage({ popup: "ERR:" + e }, "*");
            });
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/user-b') {
      const port = server.address().port;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head>
        <title>Cloudflare Dashboard Mock</title>
        <link rel="icon" href="http://cdn-b.localhost:${port}/favicon-redirect" />
      </head><body style="font-family:system-ui;background:#0f172a;color:#e2e8f0;padding:24px">
        <h1 id="ready">User Un-warped Page</h1>
        <p>Independent browsing alongside a lent site-fenced tab in the same Space.</p>
      </body></html>`);
      return;
    }
    if (u.pathname === '/portal') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Enuclea Ops Portal</title></head>
      <body style="margin:0;font-family:-apple-system,sans-serif;background:linear-gradient(135deg,#122234 0%,#1d364d 55%,#13283c 100%);color:#e6eef5;min-height:100vh;padding:28px">
        <div style="max-width:720px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:14px;padding:24px">
          <div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#67b7cc;font-weight:700">Live Native WebContentsView Stage</div>
          <h1 id="ready" style="margin:8px 0 12px;font-size:26px">Operations Dashboard</h1>
          <p style="color:#a9bccb;line-height:1.55">Active web page rendered inside Bulkhead's native WebContentsView. Floating notices and agent site-access cards must float cleanly above this surface with zero layout shift.</p>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:18px">
            <div style="background:rgba(255,255,255,0.05);padding:14px;border-radius:10px"><div style="font-size:11px;color:#8ba1b3">Active Spaces</div><div style="font-size:22px;font-weight:700;margin-top:4px">12</div></div>
            <div style="background:rgba(255,255,255,0.05);padding:14px;border-radius:10px"><div style="font-size:11px;color:#8ba1b3">Site Fences</div><div style="font-size:22px;font-weight:700;margin-top:4px;color:#4dc38c">Scoped</div></div>
            <div style="background:rgba(255,255,255,0.05);padding:14px;border-radius:10px"><div style="font-size:11px;color:#8ba1b3">Layout Shift</div><div style="font-size:22px;font-weight:700;margin-top:4px;color:#67b7cc">0 px</div></div>
          </div>
        </div>
        <script>
          window.__fetch = (url) => fetch(url).then((r) => r.status).catch((e) => "ERR:" + String(e));
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/portal-step2') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Portal Step 2</title></head><body><h1 id="ready">Portal Step 2</h1></body></html>`);
      return;
    }
    if (u.pathname === '/return-home') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Return Home</title></head><body><h1 id="ready">Return Home</h1></body></html>`);
      return;
    }
    if (u.pathname === '/return-sub') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Return Subpage</title></head><body><h1 id="ready">Return Subpage</h1></body></html>`);
      return;
    }
    if (u.pathname === '/sleep-app') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Sleep Space App</title></head><body><h1 id="ready">Sleep Space App</h1></body></html>`);
      return;
    }
    if (u.pathname === '/companion') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Companion Notes</title></head>
      <body style="margin:0;font-family:-apple-system,sans-serif;background:#16202a;color:#dbe4ec;padding:20px">
        <div style="font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#67b7cc;font-weight:700">Companion Panel</div>
        <h2 id="ready" style="margin:6px 0 10px;font-size:18px">Side Notes</h2>
        <p style="font-size:13px;color:#93a6b6;line-height:1.5">Native Companion WebContentsView beside Stage. Must stay pinned at exact 0px delta when floating overlay cards appear or dismiss.</p>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><title>${host}</title></head><body><p id="ready">ok:${host}</p></body></html>`);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        url: `http://lent-a.localhost:${server.address().port}`,
        hits,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function waitFrames(app, n = 3) {
  for (let i = 0; i < n; i++) {
    await app.shell('new Promise((res) => requestAnimationFrame(res))');
  }
}

export async function polishChecks({ App, check, waitFor, attempt, sleep, screenLocked }) {
  console.log('\n— Polish Trio: H6 Site-Fence Scoping, Native Floating Overlay, Tab Close Right/All —');
  const srv = await startPolishServer();
  const env = buildPolishEnv(srv.url);
  const flags = [
    `--import-home=${env.fakeHome}`,
    '--minute-ms=300',
    '--host-resolver-rules=MAP *.fence.test 127.0.0.1',
  ];
  const app = await new App(env).start(flags);

  try {
    await app.seen('Boolean(document.querySelector(\'[data-k="stage"]\'))', 'Stage rendered', 8000);

    // =========================================================================
    // Deliverable 1: H6 Site-Fence Scoping in the SAME Space
    // =========================================================================
    await attempt('Deliverable 1: H6 site-fence scoping protects un-warped tabs, workers, favicons & popups while still blocking lent SW exfil', async () => {
      // 1. Open Tab A on lent-a.localhost, register SW, and warp it to ag-bot fenced to lent-a.localhost
      await app.command({ type: 'new-tab', url: `http://lent-a.localhost:${srv.port}/lent-a` });
      const tabA = await waitFor(async () => {
        const a = (await app.state()).shell.active;
        return a && a.url.includes('lent-a.localhost') ? a : null;
      }, 6000, 'Tab A loaded');
      await waitFor(async () => (await app.page(tabA.id, 'document.getElementById("ready")?.textContent')) === 'ok:lent-a.localhost', 6000, 'Tab A ready');
      const swAReady = await app.page(tabA.id, `(async () => {
        await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
          await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
        }
        return Boolean(navigator.serviceWorker.controller);
      })()`);
      await app.command({ type: 'warp', what: 'tab', id: tabA.id, agent: 'ag-bot', mode: 'interactive', sites: 'lent-a.localhost' });
      await waitFor(async () => (await app.state()).shell.tabs.some((t) => t.id === tabA.id && Boolean(t.lent)), 5000, 'Tab A lent');

      // 2. Open un-warped Tab B in the SAME Space on user-b.localhost (triggers redirected favicon)
      await app.command({ type: 'new-tab', url: `http://user-b.localhost:${srv.port}/user-b` });
      const tabB = await waitFor(async () => {
        const a = (await app.state()).shell.active;
        return a && a.id !== tabA.id && a.url.includes('user-b.localhost') ? a : null;
      }, 6000, 'Tab B loaded');
      await waitFor(async () => (await app.page(tabB.id, 'document.getElementById("ready")?.textContent')) === 'User Un-warped Page', 6000, 'Tab B ready');

      // Wait for redirected favicon fetch via rec.session.fetch
      await waitFor(() => srv.hits.faviconPng > 0, 5000, 'redirected favicon fetched').catch(() => {});

      // Register + update SW on user-b.localhost, fetch via SW, SharedWorker, DedicatedWorker, and user popup BrowserWindow
      const userBResults = await app.ctl('evalItem', {
        id: tabB.id,
        gesture: true,
        js: `(async () => {
          const port = ${srv.port};
          const reg = await navigator.serviceWorker.register('/sw.js');
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
          }
          await reg.update();
          const swFetch = await new Promise((resolve) => {
            const ch = new MessageChannel();
            ch.port1.onmessage = (e) => resolve(e.data);
            navigator.serviceWorker.controller.postMessage({ url: 'http://api-b.localhost:' + port + '/user-sw-ok', mode: 'cors' }, [ch.port2]);
            setTimeout(() => resolve('TIMEOUT'), 4000);
          });
          const sharedFetch = await new Promise((resolve) => {
            const sw = new SharedWorker('/shared.js');
            sw.port.onmessage = (e) => resolve(e.data);
            sw.port.postMessage({ url: 'http://api-b.localhost:' + port + '/user-shared-ok' });
            setTimeout(() => resolve('TIMEOUT'), 4000);
          });
          const dedFetch = await new Promise((resolve) => {
            const w = new Worker('/worker.js');
            w.onmessage = (e) => resolve(e.data);
            w.postMessage({ url: 'http://api-b.localhost:' + port + '/user-ded-ok' });
            setTimeout(() => resolve('TIMEOUT'), 4000);
          });
          const popupFetch = await new Promise((resolve) => {
            const onMsg = (e) => {
              if (e.data && typeof e.data.popup === 'string') {
                window.removeEventListener('message', onMsg);
                resolve(e.data.popup);
              }
            };
            window.addEventListener('message', onMsg);
            const pop = window.open('http://popup-b.localhost:' + port + '/oauth-popup', 'oauth', 'width=420,height=360,popup=yes');
            if (!pop) resolve('POPUP_BLOCKED');
            setTimeout(() => { window.removeEventListener('message', onMsg); resolve('TIMEOUT'); }, 5000);
          });
          return { swFetch, sharedFetch, dedFetch, popupFetch };
        })()`,
      });

      await sleep(250);
      const promptsAfterUserB = (await app.state()).shell.sitePrompts;

      // 3. Negative checks on lent, site-fenced Tab A:
      //    (a) Direct out-of-fence favicon URL AND same-fence->out-of-fence favicon redirect MUST NOT leak!
      const setFavicon = (id, href) =>
        app.page(
          id,
          `(() => {
            document.querySelectorAll('link[rel~=icon]').forEach((l) => l.remove());
            const l = document.createElement('link');
            l.rel = 'icon';
            l.href = ${JSON.stringify(href)};
            document.head.appendChild(l);
            return true;
          })()`,
        );
      await setFavicon(tabA.id, `http://evil-fav.fence.test:${srv.port}/evil-fav-leak?d=SECRET-direct`);
      await sleep(700);
      await setFavicon(tabA.id, `http://lent-a.localhost:${srv.port}/lent-fav-redir?d=SECRET-redirect`);
      await sleep(700);
      await setFavicon(tabA.id, `http://lent-a.localhost:${srv.port}/lent-fav-ok.png`);
      await waitFor(() => srv.hits.lentFavOk > 0, 4000, 'in-fence lent favicon loaded').catch(() => {});
      const evilFavPrompt = (await app.state()).shell.sitePrompts.find((p) => p.site === 'evil-fav.fence.test') ?? null;

      //    (b) Tab A's lent-origin ServiceWorker attempts out-of-fence exfil to evil-c.fence.test -> MUST BE BLOCKED & PROMPTED!
      const lentSwOutcome = await app.page(tabA.id, `new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = (e) => resolve(e.data);
        navigator.serviceWorker.controller.postMessage({ url: "http://evil-c.fence.test:${srv.port}/sw-leak", mode: "no-cors" }, [ch.port2]);
        setTimeout(() => resolve("TIMEOUT"), 4000);
      })`);
      const evilPrompt = await waitFor(
        async () => (await app.state()).shell.sitePrompts.find((p) => p.site === 'evil-c.fence.test'),
        5000,
        'evil-c.fence.test prompt',
      ).catch(() => null);

      check(
        'Deliverable 1 (H6): un-warped workers/favicon/popup suffer 0 blocks & 0 prompts while lent SW exfil AND direct/redirected lent favicons are blocked & prompted',
        swAReady === true &&
          srv.hits.faviconRedirect >= 1 &&
          srv.hits.faviconPng >= 1 &&
          srv.hits.userSwScript >= 2 &&
          userBResults.swFetch === 'OK:200' &&
          userBResults.sharedFetch === 'OK:200' &&
          userBResults.dedFetch === 'OK:200' &&
          userBResults.popupFetch === 'popup-ok' &&
          promptsAfterUserB.length === 0 &&
          srv.hits.evilFavLeak.length === 0 &&
          srv.hits.lentFavOk >= 1 &&
          Boolean(evilFavPrompt) &&
          evilFavPrompt.item === tabA.id &&
          srv.hits.evilSwLeak === 0 &&
          String(lentSwOutcome).startsWith('BLOCKED:') &&
          Boolean(evilPrompt) &&
          evilPrompt.item === tabA.id,
        { swAReady, hits: srv.hits, userBResults, promptsAfterUserB, evilFavPrompt, lentSwOutcome, evilPrompt },
      );

      // Clean up Tab A & Tab B
      await app.command({ type: 'return', id: tabA.id });
      await app.command({ type: 'close-item', id: tabA.id });
      await app.command({ type: 'close-item', id: tabB.id });
      await waitFor(async () => (await app.state()).shell.sitePrompts.length === 0, 4000, 'prompts cleared');
    });

    // =========================================================================
    // Deliverable 2: Native Floating Overlay (Zero Layout Shift + Topmost Z-Order + Parity + Visual Shot)
    // =========================================================================
    await attempt('Deliverable 2: native floating overlay floats above Stage & Companion with 0px layout shift and full control parity', async () => {
      // Open Promoted App (Stage) AND Companion panel side-by-side
      const portalAppId = (await app.state()).shell.groups.flatMap((g) => g.apps).find((a) => a.name === 'Portal')?.id;
      await app.command({ type: 'open-app', id: portalAppId });
      const portalItem = await waitFor(async () => {
        const a = (await app.state()).shell.active;
        return a && a.kind === 'app' ? a : null;
      }, 6000, 'Portal app active');
      await waitFor(async () => (await app.page(portalItem.id, 'document.getElementById("ready")?.textContent')) === 'Operations Dashboard', 6000, 'Portal rendered');

      await app.command({ type: 'companion-open', id: 'cg-notes' });
      const compItem = await waitFor(async () => (await app.state()).items.find((i) => i.kind === 'companion' && i.state === 'awake'), 6000, 'Companion awake');
      await waitFor(async () => (await app.page(compItem.id, 'document.getElementById("ready")?.textContent')) === 'Side Notes', 6000, 'Companion rendered');
      await waitFrames(app, 4);

      // Baseline geometry & idle overlay state
      const readLayout = async () => {
        const domRects = await app.shell(`(() => {
          const r = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const b = el.getBoundingClientRect();
            return { x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height) };
          };
          return { stage: r('[data-k="stage"]'), companion: r('[data-k="companion-stage"]') };
        })()`);
        const stageNative = await app.ctl('bounds', { id: portalItem.id });
        const compNative = await app.ctl('bounds', { id: compItem.id });
        const overlay = await app.ctl('overlayInfo');
        return { domRects, stageNative, compNative, overlay };
      };

      const sameRect = (a, b) => Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
      const baseline = await readLayout();

      // Verify focus is NOT stolen when notice appears (focus address input before triggering notice)
      await app.shell('document.querySelector(\'[data-k="address"]\')?.focus()');
      const hadAddrFocusBefore = await app.shell('document.activeElement?.dataset?.k === "address"');

      // Trigger a real screenshot notice (canMarkUp: true, with Copy / Mark Up / Show / Dismiss)
      // deterministically even when macOS screen is locked (using markup-open -> markup-save fallback).
      let capturedRealShot = false;
      if (!screenLocked()) {
        await app.command({ type: 'capture', mode: 'visible' });
        capturedRealShot = await waitFor(async () => Boolean((await app.state()).shell.notice && (await app.state()).shell.canMarkUp), 6000, 'screenshot notice').then(() => true, () => false);
      }
      if (!capturedRealShot) {
        const capDir = path.join(env.dir, 'downloads', 'work', 'Captures');
        fs.mkdirSync(capDir, { recursive: true });
        const seedFile = path.join(capDir, 'seed-capture.png');
        const seedBuf = png(48, 120, 190);
        fs.writeFileSync(seedFile, seedBuf);
        await app.command({ type: 'markup-open', file: seedFile });
        await app.seen('Boolean(document.querySelector(\'.markup-bar\'))', 'markup cover open', 4000);
        await app.command({ type: 'markup-save', image: `data:image/png;base64,${seedBuf.toString('base64')}` });
        capturedRealShot = await waitFor(async () => Boolean((await app.state()).shell.notice && (await app.state()).shell.canMarkUp), 4000, 'marked-up screenshot notice').then(() => true, () => false);
      }
      // Restore address focus right before verifying focus is never stolen by overlay updates
      await app.shell('document.querySelector(\'[data-k="address"]\')?.focus()');
      const hadAddrFocusAfterSeed = await app.shell('document.activeElement?.dataset?.k === "address"');

      // Now warp the promoted App fenced to lent-a.localhost and trigger a blocked fetch to cdn-remember.fence.test
      await app.command({ type: 'warp', what: 'app', id: portalItem.id, agent: 'ag-bot', mode: 'interactive', sites: 'lent-a.localhost' });
      await waitFor(async () => (await app.state()).shell.groups.flatMap((g) => g.apps).some((a) => a.id === portalAppId && Boolean(a.lent)), 5000, 'Portal lent');
      // Open a tab on Stage so Stage ALSO has an active native WebContentsView behind the floating overlay for the live visual screenshot!
      await app.command({ type: 'new-tab', url: `${srv.url}/portal` });
      const stageTab = await waitFor(async () => {
        const a = (await app.state()).shell.active;
        return a && a.kind === 'tab' ? a : null;
      }, 6000, 'Stage tab active');
      await waitFor(async () => (await app.page(stageTab.id, 'document.getElementById("ready")?.textContent')) === 'Operations Dashboard', 6000, 'Stage tab rendered');

      // Trigger blocked fetch from lent Portal app to produce an actionable SitePrompt with Allow, Allow & Remember, Deny
      await app.page(portalItem.id, `window.__fetch("http://cdn-remember.fence.test:${srv.port}/cdn-asset")`);
      await waitFor(async () => (await app.state()).shell.sitePrompts.some((p) => p.site === 'cdn-remember.fence.test'), 5000, 'SitePrompt active');

      // Wait for overlay to measure and settle
      await waitFor(async () => {
        const ov = await app.ctl('overlayInfo');
        const hasBoth = await app.ctl('evalOverlay', {
          js: 'Boolean(document.querySelector(\'[data-k="notice"]\') && document.querySelector(\'[data-k="site-prompt"][data-site="cdn-remember.fence.test"]\'))',
        });
        return ov.attached && ov.topmost && ov.bounds && ov.bounds.height >= 120 && hasBoth;
      }, 5000, 'overlay settled with both notice and site prompt');
      await waitFrames(app, 4);
      await sleep(250);

      const during = await app.shell(`(() => {
        const r = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height) };
        };
        return {
          stage: r('[data-k="stage"]'),
          companion: r('[data-k="companion-stage"]'),
          inFlowNotice: Boolean(document.querySelector('[data-k="notice"]')),
          inFlowPrompts: Boolean(document.querySelector('[data-k="site-prompts"]')),
        };
      })()`);
      const duringStageNative = await app.ctl('bounds', { id: stageTab.id });
      const duringCompNative = await app.ctl('bounds', { id: compItem.id });
      const duringOverlay = await app.ctl('overlayInfo');
      const overlayHasFocus = await app.ctl('evalOverlay', { js: 'document.hasFocus()' });

      // Verify all 4 screenshot notice controls render in the floating overlay
      const shotBtns = await app.ctl('evalOverlay', {
        js: `({
          copy: Boolean(document.querySelector('[data-k="capture-copy"]')),
          markUp: Boolean(document.querySelector('[data-k="mark-up"]')),
          show: Boolean(document.querySelector('[data-k="capture-show"]')),
          dismiss: Boolean(document.querySelector('[data-k="notice-dismiss"]')),
        })`,
      });

      // Capture live composited window screenshot (Stage + Companion + Floating Overlay rendered on top)
      const shotPath = process.env.E2E_OVERLAY_SHOT || path.join(env.dir, 'overlay-floating.png');
      const shotRes = await app.ctl('captureWindow', { file: shotPath });
      const shotBytes = fs.existsSync(shotPath) ? fs.statSync(shotPath).size : 0;

      // Test clicking Copy inside overlayView (never defaults to true)
      await app.ctl('evalOverlay', { js: 'document.querySelector(\'[data-k="capture-copy"]\')?.click()' });
      const copyWorked = await waitFor(
        () => app.ctl('evalOverlay', { js: 'document.querySelector(\'[data-k="capture-copy"]\')?.textContent === "Copied"' }),
        3000,
        'Copy -> Copied in overlay',
      ).then(() => true, () => false);

      // M1 regression: verify floating overlay detaches cleanly over ALL full-window covers
      // (Mark Up opened via overlay button, Quick Switcher, Look, and Import & Migrate) and returns on close.
      await app.ctl('evalOverlay', { js: 'document.querySelector(\'[data-k="mark-up"]\')?.click()' });
      await app.seen('Boolean(document.querySelector(\'.markup-bar\'))', 'Mark Up opened from overlay', 4000);
      const hiddenOnMarkup = await waitFor(async () => !(await app.ctl('overlayInfo')).attached, 3000, 'overlay hidden on markup').then(() => true, () => false);
      await app.command({ type: 'markup-cancel' });
      const backAfterMarkup = await waitFor(async () => (await app.ctl('overlayInfo')).attached, 3000, 'overlay back after markup').then(() => true, () => false);

      await app.command({ type: 'switcher', open: true });
      await app.seen('Boolean(document.querySelector(\'.switcher\'))', 'switcher open', 4000);
      const hiddenOnSwitcher = await waitFor(async () => !(await app.ctl('overlayInfo')).attached, 3000, 'overlay hidden on switcher').then(() => true, () => false);
      await app.command({ type: 'switcher', open: false });
      const backAfterSwitcher = await waitFor(async () => (await app.ctl('overlayInfo')).attached, 3000, 'overlay back after switcher').then(() => true, () => false);

      await app.command({ type: 'look', kind: 'space', id: 'sp-work' });
      await app.seen('Boolean(document.querySelector(\'.look\'))', 'look open', 4000);
      const hiddenOnLook = await waitFor(async () => !(await app.ctl('overlayInfo')).attached, 3000, 'overlay hidden on look').then(() => true, () => false);
      await app.command({ type: 'look-close' });
      const backAfterLook = await waitFor(async () => (await app.ctl('overlayInfo')).attached, 3000, 'overlay back after look').then(() => true, () => false);

      await app.command({ type: 'import-migrate-open', ghosted: false });
      const hiddenOnImport = await waitFor(async () => !(await app.ctl('overlayInfo')).attached, 3000, 'overlay hidden on import-migrate').then(() => true, () => false);
      await app.command({ type: 'import-migrate-close' });
      const backAfterImport = await waitFor(async () => (await app.ctl('overlayInfo')).attached, 3000, 'overlay back after import-migrate').then(() => true, () => false);

      await app.ctl('evalOverlay', { js: 'document.querySelector(\'[data-k="notice-dismiss"]\')?.click()' });
      await waitFor(async () => (await app.state()).shell.notice === null, 4000, 'notice dismissed from overlay');

      // Test Allow & Remember button inside overlayView
      await app.ctl('evalOverlay', { js: 'document.querySelector(\'[data-k="site-prompt"][data-site="cdn-remember.fence.test"] [data-k="sp-remember"]\')?.click()' });
      await waitFor(async () => (await app.state()).shell.sitePrompts.length === 0, 4000, 'Allow & Remember cleared prompt');
      const afterRememberFetch = await app.page(portalItem.id, `window.__fetch("http://cdn-remember.fence.test:${srv.port}/cdn-asset")`);

      // Test Allow (once) button inside overlayView
      await app.page(portalItem.id, `window.__fetch("http://cdn-allow.fence.test:${srv.port}/cdn-asset")`);
      await waitFor(async () => (await app.state()).shell.sitePrompts.some((p) => p.site === 'cdn-allow.fence.test'), 5000, 'cdn-allow prompt');
      await waitFor(() => app.ctl('evalOverlay', { js: 'Boolean(document.querySelector(\'[data-k="site-prompt"][data-site="cdn-allow.fence.test"] [data-k="sp-allow"]\'))' }), 4000, 'sp-allow rendered');
      await app.ctl('evalOverlay', { js: 'document.querySelector(\'[data-k="site-prompt"][data-site="cdn-allow.fence.test"] [data-k="sp-allow"]\')?.click()' });
      await waitFor(async () => (await app.state()).shell.sitePrompts.length === 0, 4000, 'Allow cleared prompt');
      const afterAllowFetch = await app.page(portalItem.id, `window.__fetch("http://cdn-allow.fence.test:${srv.port}/cdn-asset")`);

      // Test Deny button inside overlayView
      await app.page(portalItem.id, `window.__fetch("http://cdn-deny.fence.test:${srv.port}/cdn-asset")`);
      await waitFor(async () => (await app.state()).shell.sitePrompts.some((p) => p.site === 'cdn-deny.fence.test'), 5000, 'cdn-deny prompt');
      await waitFor(() => app.ctl('evalOverlay', { js: 'Boolean(document.querySelector(\'[data-k="site-prompt"][data-site="cdn-deny.fence.test"] [data-k="sp-deny"]\'))' }), 4000, 'sp-deny rendered');
      await app.ctl('evalOverlay', { js: 'document.querySelector(\'[data-k="site-prompt"][data-site="cdn-deny.fence.test"] [data-k="sp-deny"]\')?.click()' });
      await waitFor(async () => (await app.state()).shell.sitePrompts.length === 0, 4000, 'Deny cleared prompt');

      // Wait for overlay to detach when idle and verify 0px layout shift afterwards
      await waitFor(async () => !(await app.ctl('overlayInfo')).attached, 4000, 'overlay detached when empty');
      await waitFrames(app, 3);
      const afterStageNative = await app.ctl('bounds', { id: stageTab.id });
      const afterCompNative = await app.ctl('bounds', { id: compItem.id });
      const afterOverlay = await app.ctl('overlayInfo');

      check(
        'Deliverable 2 (Overlay): floats topmost with tight bounds, hides on all covers, detaches when idle, 0px Stage & Companion shift, non-focus-stealing, full screenshot & prompt parity',
        baseline.overlay.attached === false &&
          duringOverlay.attached === true &&
          duringOverlay.topmost === true &&
          duringOverlay.bounds.width < duringStageNative.width &&
          duringOverlay.bounds.height < duringStageNative.height &&
          duringOverlay.bounds.x >= duringStageNative.x &&
          duringOverlay.bounds.y >= duringStageNative.y &&
          !during.inFlowNotice &&
          !during.inFlowPrompts &&
          sameRect(baseline.domRects.stage, during.stage) &&
          sameRect(baseline.domRects.companion, during.companion) &&
          sameRect(baseline.stageNative, duringStageNative) &&
          sameRect(baseline.compNative, duringCompNative) &&
          sameRect(baseline.stageNative, afterStageNative) &&
          sameRect(baseline.compNative, afterCompNative) &&
          hadAddrFocusBefore === true &&
          hadAddrFocusAfterSeed === true &&
          overlayHasFocus === false &&
          capturedRealShot === true &&
          shotBtns.copy &&
          shotBtns.markUp &&
          shotBtns.show &&
          shotBtns.dismiss &&
          copyWorked === true &&
          hiddenOnMarkup &&
          backAfterMarkup &&
          hiddenOnSwitcher &&
          backAfterSwitcher &&
          hiddenOnLook &&
          backAfterLook &&
          hiddenOnImport &&
          backAfterImport &&
          afterRememberFetch === 200 &&
          afterAllowFetch === 200 &&
          srv.hits.cdnDeny === 0 &&
          afterOverlay.attached === false &&
          Boolean(shotRes) &&
          shotBytes > 10_000,
        {
          baseline,
          during,
          duringStageNative,
          duringCompNative,
          duringOverlay,
          afterStageNative,
          afterCompNative,
          afterOverlay,
          hadAddrFocusBefore,
          hadAddrFocusAfterSeed,
          overlayHasFocus,
          capturedRealShot,
          shotBtns,
          copyWorked,
          covers: { hiddenOnMarkup, backAfterMarkup, hiddenOnSwitcher, backAfterSwitcher, hiddenOnLook, backAfterLook, hiddenOnImport, backAfterImport },
          afterRememberFetch,
          afterAllowFetch,
          cdnDenyHits: srv.hits.cdnDeny,
          shotRes,
          shotBytes,
        },
      );

      // Return Portal app & close temp tab
      await app.command({ type: 'return', id: portalItem.id });
      await app.command({ type: 'close-item', id: stageTab.id });
      await waitFor(async () => (await app.state()).shell.tabs.length === 0, 4000, 'temp tab closed');
    });

    // =========================================================================
    // Deliverable 3: Right-Click Tab Context Menu ("Close Tabs to the Right" & "Close All Tabs")
    // =========================================================================
    await attempt('Deliverable 3: tab context menu exposes Close Tabs to the Right & Close All Tabs with exact enabled states and execution', async () => {
      // Open 4 regular tabs (Portal App & Companion remain open too)
      for (const n of [1, 2, 3, 4]) {
        await app.command({ type: 'new-tab', url: `${srv.url}/tab-${n}` });
        await waitFor(async () => (await app.state()).shell.tabs.length === n, 4000, `tab ${n} created`);
      }
      const tabs = (await app.state()).shell.tabs.map((t) => t.id);
      const [t1, t2, t3, t4] = tabs;

      // Lend t3 so it must be skipped by Close Tabs to the Right & Close All Tabs
      await app.command({ type: 'warp', what: 'tab', id: t3, agent: 'ag-bot', mode: 'read_only', sites: 'lent-a.localhost' });
      await waitFor(async () => (await app.state()).shell.tabs.some((t) => t.id === t3 && Boolean(t.lent)), 5000, 't3 lent');

      const portalItem = (await app.state()).items.find((i) => i.kind === 'app');
      const m1 = await app.menu('tab', t1);
      const m2 = await app.menu('tab', t2);
      const m3 = await app.menu('tab', t3);
      const m4 = await app.menu('tab', t4);
      const mApp = await app.menu('tab', portalItem.id);

      const idxClose1 = m1.findIndex((x) => x.label === 'Close Tab');
      const orderOk =
        idxClose1 >= 0 &&
        m1[idxClose1 + 1]?.label === 'Close Tabs to the Right' &&
        m1[idxClose1 + 2]?.label === 'Close All Tabs';

      const findItem = (menu, label) => menu.find((x) => x.label === label);
      const m1RightEnabled = findItem(m1, 'Close Tabs to the Right')?.enabled === true;
      const m1AllEnabled = findItem(m1, 'Close All Tabs')?.enabled === true;
      const m2RightEnabled = findItem(m2, 'Close Tabs to the Right')?.enabled === true;
      const m4RightDisabled = findItem(m4, 'Close Tabs to the Right')?.enabled === false;
      const m4AllEnabled = findItem(m4, 'Close All Tabs')?.enabled === true;
      const appHasNeither = !findItem(mApp, 'Close Tabs to the Right') && !findItem(mApp, 'Close All Tabs');
      const lentHasNeither = !findItem(m3, 'Close Tabs to the Right') && !findItem(m3, 'Close All Tabs');

      // Select t4, then choose Close Tabs to the Right on t2 -> closes t4, preserves lent t3, falls back active to t2
      await app.command({ type: 'select-item', id: t4 });
      await app.choose('tab', t2, 'Close Tabs to the Right');
      await waitFor(async () => (await app.state()).shell.tabs.length === 3, 4000, 't4 closed');
      const afterRight = (await app.state()).shell;

      // Now on t2, Close Tabs to the Right must be disabled (only lent t3 is to the right!)
      const m2AfterRight = await app.menu('tab', t2);
      const m2RightDisabledWhenOnlyLentRight = findItem(m2AfterRight, 'Close Tabs to the Right')?.enabled === false;

      // Choose Close All Tabs on t1 -> closes t1 & t2, leaves lent t3, App & Companion open, active falls back to null
      await app.choose('tab', t1, 'Close All Tabs');
      await waitFor(async () => (await app.state()).shell.tabs.length === 1, 4000, 'all un-lent tabs closed');
      const afterAll = (await app.state()).shell;

      // Reopen Closed Tab restores a closed tab
      await app.command({ type: 'reopen-closed' });
      await waitFor(async () => (await app.state()).shell.tabs.length === 2, 4000, 'reopen-closed restored a tab');
      const reopenedUrl = (await app.state()).shell.active?.url ?? '';

      check(
        'Deliverable 3 (Tab Menu): Close Tabs to the Right & Close All Tabs menu order/enabled states, execution, lent/App/Companion safety, and Reopen Closed Tab all work',
        orderOk &&
          m1RightEnabled &&
          m1AllEnabled &&
          m2RightEnabled &&
          m4RightDisabled &&
          m4AllEnabled &&
          appHasNeither &&
          lentHasNeither &&
          JSON.stringify(afterRight.tabs.map((t) => t.id)) === JSON.stringify([t1, t2, t3]) &&
          afterRight.active?.id === t2 &&
          m2RightDisabledWhenOnlyLentRight &&
          JSON.stringify(afterAll.tabs.map((t) => t.id)) === JSON.stringify([t3]) &&
          afterAll.active === null &&
          Boolean(afterAll.companion) &&
          reopenedUrl.includes('/tab-'),
        {
          orderOk,
          m1RightEnabled,
          m1AllEnabled,
          m2RightEnabled,
          m4RightDisabled,
          m4AllEnabled,
          appHasNeither,
          lentHasNeither,
          afterRightTabs: afterRight.tabs.map((t) => t.id),
          afterRightActive: afterRight.active?.id,
          m2RightDisabledWhenOnlyLentRight,
          afterAllTabs: afterAll.tabs.map((t) => t.id),
          afterAllActive: afterAll.active,
          reopenedUrl,
        },
      );

      await app.command({ type: 'return', id: t3 });
      await app.command({ type: 'close-all-tabs', space: 'sp-work' });
    });

    // =========================================================================
    // Deliverable 4 (GitHub #15): Sleeping/Frozen Apps Wake & Reload Cleanly
    // =========================================================================
    await attempt('Deliverable 4 (#15): sleeping Apps (multi-entry + pageState, rapid double-click, Return mode, Space sleep, Companion) wake & render cleanly', async () => {
      const apps = (await app.state()).shell.groups.flatMap((g) => g.apps);
      const portalAppId = apps.find((a) => a.name === 'Portal')?.id;
      const returnAppId = apps.find((a) => a.name === 'Return Portal')?.id;

      // 1. Multi-entry (entries.length >= 2 + real pageState) Follow App sleep -> click App Bar button -> wakes & renders real DOM + history
      await app.command({ type: 'open-app', id: portalAppId });
      await waitFor(async () => (await app.page(portalAppId, 'document.getElementById("ready")?.textContent')) === 'Operations Dashboard', 6000, 'Portal step 1');
      await app.command({ type: 'navigate', input: `${srv.url}/portal-step2` });
      await waitFor(async () => (await app.page(portalAppId, 'document.getElementById("ready")?.textContent')) === 'Portal Step 2', 6000, 'Portal step 2');

      // Switch to a regular tab so Portal is backgrounded, then sleep it
      await app.command({ type: 'new-tab', url: `${srv.url}/bg-holder` });
      await waitFor(async () => (await app.state()).shell.active?.kind === 'tab', 4000, 'bg tab active');
      await app.command({ type: 'sleep-item', id: portalAppId });
      await waitFor(async () => (await app.state()).items.find((i) => i.id === portalAppId)?.state === 'sleeping', 5000, 'Portal sleeping');

      // Click Portal on the App Bar -> must wake and render real DOM content + keep Back history
      await app.click(`app-${portalAppId}`);
      await waitFor(async () => (await app.state()).items.find((i) => i.id === portalAppId)?.state === 'awake', 5000, 'Portal awake');
      const step2Wake = await waitFor(async () => {
        const res = await app.page(portalAppId, '({ ready: document.readyState, text: document.getElementById("ready")?.textContent ?? "" })').catch(() => null);
        return res && res.ready === 'complete' && res.text === 'Portal Step 2' ? res : null;
      }, 6000, 'Portal step 2 DOM rendered after wake');
      const canGoBackAfterWake = (await app.state()).shell.active?.canGoBack === true;

      // 2. Rapid double-click on sleeping App must NOT stall blank or race
      const bgTabId = (await app.state()).shell.tabs[0].id;
      await app.command({ type: 'select-item', id: bgTabId });
      await app.command({ type: 'sleep-item', id: portalAppId });
      await waitFor(async () => (await app.state()).items.find((i) => i.id === portalAppId)?.state === 'sleeping', 5000, 'Portal sleeping for double-click');
      await Promise.all([
        app.command({ type: 'open-app', id: portalAppId }),
        app.command({ type: 'open-app', id: portalAppId }),
      ]);
      const doubleClickWake = await waitFor(async () => {
        const res = await app.page(portalAppId, '({ ready: document.readyState, text: document.getElementById("ready")?.textContent ?? "" })').catch(() => null);
        return res && res.ready === 'complete' && res.text === 'Portal Step 2' ? res : null;
      }, 6000, 'Portal DOM rendered after rapid double-click');

      // 3. Return-mode App sleep -> click wakes & renders cleanly
      await app.command({ type: 'open-app', id: returnAppId });
      await waitFor(async () => (await app.page(returnAppId, 'document.getElementById("ready")?.textContent')) === 'Return Home', 6000, 'Return Home loaded');
      await app.command({ type: 'navigate', input: `${srv.url}/return-sub` });
      await waitFor(async () => (await app.page(returnAppId, 'document.getElementById("ready")?.textContent')) === 'Return Subpage', 6000, 'Return Subpage loaded');
      await app.command({ type: 'select-item', id: bgTabId });
      await app.command({ type: 'sleep-item', id: returnAppId });
      await waitFor(async () => (await app.state()).items.find((i) => i.id === returnAppId)?.state === 'sleeping', 5000, 'Return App sleeping');
      await app.click(`app-${returnAppId}`);
      const returnWake = await waitFor(async () => {
        const res = await app.page(returnAppId, '({ ready: document.readyState, text: document.getElementById("ready")?.textContent ?? "" })').catch(() => null);
        return res && res.ready === 'complete' && res.text === 'Return Subpage' ? res : null;
      }, 6000, 'Return App DOM rendered after wake');

      // 4. Space sleep -> return to Space wakes its active sleeping App cleanly
      await app.command({ type: 'select-space', id: 'sp-sleep' });
      const sleepAppId = (await app.state()).shell.groups.flatMap((g) => g.apps).find((a) => a.name === 'Sleepy App')?.id;
      await app.command({ type: 'open-app', id: sleepAppId });
      await waitFor(async () => (await app.page(sleepAppId, 'document.getElementById("ready")?.textContent')) === 'Sleep Space App', 6000, 'Sleepy App loaded');
      await app.command({ type: 'select-space', id: 'sp-work' });
      await waitFor(async () => {
        const st = await app.state();
        const sp = st.shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces)).find((x) => x.id === 'sp-sleep');
        const it = st.items.find((i) => i.id === sleepAppId);
        return Boolean(sp?.asleep && it?.state === 'sleeping');
      }, 8000, 'sp-sleep and Sleepy App went to space sleep');
      await app.command({ type: 'select-space', id: 'sp-sleep' });
      const spaceSleepWake = await waitFor(async () => {
        const res = await app.page(sleepAppId, '({ ready: document.readyState, text: document.getElementById("ready")?.textContent ?? "" })').catch(() => null);
        return res && res.ready === 'complete' && res.text === 'Sleep Space App' ? res : null;
      }, 6000, 'Sleepy App rendered after Space wake');
      await app.command({ type: 'select-space', id: 'sp-work' });

      // 5. Companion App sleep -> click reopens, wakes & renders cleanly
      const compItem = (await app.state()).items.find((i) => i.kind === 'companion');
      await app.command({ type: 'companion-close' });
      await app.command({ type: 'sleep-item', id: compItem.id });
      await waitFor(async () => (await app.state()).items.find((i) => i.id === compItem.id)?.state === 'sleeping', 5000, 'Companion sleeping');
      await app.command({ type: 'companion-open', id: 'cg-notes' });
      const compWake = await waitFor(async () => {
        const res = await app.page(compItem.id, '({ ready: document.readyState, text: document.getElementById("ready")?.textContent ?? "" })').catch(() => null);
        return res && res.ready === 'complete' && res.text === 'Side Notes' ? res : null;
      }, 6000, 'Companion DOM rendered after wake');

      check(
        'Deliverable 4 (#15): multi-entry App wake, rapid double-click wake, Return App wake, Space-sleep App wake, and Companion App wake all render complete DOM',
        Boolean(step2Wake) &&
          canGoBackAfterWake &&
          Boolean(doubleClickWake) &&
          Boolean(returnWake) &&
          Boolean(spaceSleepWake) &&
          Boolean(compWake),
        { step2Wake, canGoBackAfterWake, doubleClickWake, returnWake, spaceSleepWake, compWake },
      );
    });

    const quitRes = await app.quit();
    check('Polish suite: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);

    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Polish suite: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Polish suite finished (${e.message})`, false);
    await app.quit().catch(() => {});
  } finally {
    await srv.close().catch(() => {});
  }

  return { dir: env.dir, output: () => app.output };
}
