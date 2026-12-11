// Test control port. Compiled only into the test bundle (dist-test): the release bundle has no
// trace of it. It lets the end-to-end test drive the app the way the shell does, and look at what
// exists: pages, processes, cookies' names, the shell's own DOM.

import { BrowserWindow, Menu, nativeTheme, app, type MenuItem, type MenuItemConstructorOptions, type WebContents } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Browser } from '../browser/browser.ts';
import type { StateStore } from '../browser/state.ts';
import { parseCommand } from '../browser/shell-state.ts';
import type { ConfigStore } from '../config/store.ts';
import { listenPlan, presentNetworks, type ListenNetwork, type Present } from '../core/listen.ts';
import type { ElectronEngine } from '../engine-electron/engine.ts';
import type { AgentServices } from './agents.ts';
import { memoryReport } from './footprint.ts';
import type { OverlayController } from './overlay.ts';
import { autoAnswer } from './ui.ts';

type Deps = {
  out: string;
  parent: number | null;
  browser: Browser;
  engine: ElectronEngine;
  shell: WebContents;
  overlay: OverlayController;
  state: StateStore;
  config: ConfigStore;
  agents: AgentServices | null;
  menuItems: (kind: string, id: string | null) => Promise<MenuItemConstructorOptions[]>;
  askedMenu: () => { kind: string; id: string | null } | null;
  // The networks the test says this Mac is on, or null for the ones it is really on.
  setNetworks: (list: Present[] | null) => void;
  setImportHome: (dir: string | null) => void;
  quit: () => void;
};

// A menu as the test sees it: what a person would read, and whether they could choose it.
// `mark` is set where the item carries the template mark as its picture.
type MenuLine = { label: string; enabled: boolean; checked?: boolean; mark?: boolean; submenu?: MenuLine[] };

function describe(items: MenuItemConstructorOptions[]): MenuLine[] {
  return items
    .filter((i) => i.type !== 'separator' && i.visible !== false)
    .map((i) => ({ label: String(i.label ?? i.role ?? ''), enabled: i.enabled !== false, ...(i.type === 'checkbox' || i.type === 'radio' ? { checked: Boolean(i.checked) } : {}), ...(i.icon ? { mark: true } : {}), ...(Array.isArray(i.submenu) ? { submenu: describe(i.submenu) } : {}) }));
}

// The same, of a menu that is already built: the menu bar as it stands.
function describeBuilt(items: MenuItem[]): MenuLine[] {
  return items
    .filter((i) => i.type !== 'separator' && i.visible)
    .map((i) => ({ label: i.label, enabled: i.enabled, ...(i.type === 'checkbox' || i.type === 'radio' ? { checked: i.checked } : {}), ...(i.submenu ? { submenu: describeBuilt(i.submenu.items) } : {}) }));
}

export async function startControl(deps: Deps): Promise<void> {
  const { browser, engine, shell } = deps;
  // A test app must not outlive its test. The test runs it in its own process group, so stopping
  // the test (Ctrl+C, a time limit) doesn't reach it: quit as soon as the test process is gone.
  if (deps.parent) {
    setInterval(() => {
      try {
        process.kill(deps.parent!, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') app.exit(0);
      }
    }, 1000).unref();
  }
  const contents = (id: string): WebContents => {
    const v = browser.viewOf(String(id));
    if (!v) throw new Error(`item ${id} has no live page`);
    return engine.webContentsOf(v);
  };
  const services = (): AgentServices => {
    if (!deps.agents) throw new Error('agents have not started');
    return deps.agents;
  };
  const handlers: Record<string, (msg: any) => unknown> = {
    state: () => ({ ...browser.inspectAll(), shell: browser.shellState(), activeSpace: browser.activeSpaceId() }),
    visibleWindows: () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible()).map((w) => ({ id: w.id, title: w.getTitle() })),
    command: async ({ command }) => {
      const cmd = parseCommand(command);
      if (!cmd) throw new Error(`not a valid command: ${JSON.stringify(command)}`);
      await browser.dispatch(cmd);
      return true;
    },
    settle: async () => {
      await browser.settle();
      return true;
    },
    // Runs in the shell UI (routing overlay-only selectors to the floating overlay view so existing
    // notice & site-prompt DOM assertions keep working transparently).
    evalShell: ({ js }) => {
      const code = String(js);
      const isOverlayQuery =
        /data-k=["'](?:site-prompt|site-prompts|sp-allow|sp-remember|sp-deny|sp-agent|sp-title|sp-site|sp-types|sp-policy|capture-copy|mark-up|capture-show|download-open|download-show|notice|notice-dismiss)["']/.test(code) &&
        !/data-k=["'](?:stage|companion-stage)["']/.test(code);
      const target = isOverlayQuery ? deps.overlay.webContents : shell;
      return target.executeJavaScript(code, true);
    },
    evalOverlay: ({ js }) => deps.overlay.webContents.executeJavaScript(String(js), true),
    overlayInfo: () => deps.overlay.info(),
    captureWindow: async ({ file }) => {
      const win = BrowserWindow.fromWebContents(shell);
      if (!win || win.isDestroyed()) return false;
      const outFile = String(file);
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      const content = win.getContentBounds();
      const baseImg = await shell.capturePage();
      const layers: { dataUrl: string; x: number; y: number; width: number; height: number }[] = [
        { dataUrl: baseImg.toDataURL(), x: 0, y: 0, width: content.width, height: content.height },
      ];
      for (const child of win.contentView.children) {
        const wc = (child as { webContents?: WebContents }).webContents;
        if (!wc || wc.isDestroyed()) continue;
        const b = child.getBounds();
        if (b.width <= 0 || b.height <= 0) continue;
        let dataUrl: string | null = null;
        try {
          const img = await wc.capturePage();
          if (!img.isEmpty()) dataUrl = img.toDataURL();
        } catch {}
        if (!dataUrl) {
          // On inactive / screen-locked macOS displays, child WebContentsView.capturePage() can
          // throw UnknownVizError; CDP Page.captureScreenshot composites cleanly with alpha.
          const dbg = wc.debugger;
          const wasAttached = dbg.isAttached();
          try {
            if (!wasAttached) dbg.attach('1.3');
            const isOverlay = wc === deps.overlay.webContents;
            const shot = (await dbg.sendCommand('Page.captureScreenshot', {
              format: 'png',
              ...(isOverlay ? { omitBackground: true } : {}),
            })) as { data?: string };
            if (shot?.data) dataUrl = `data:image/png;base64,${shot.data}`;
          } catch {} finally {
            if (!wasAttached && dbg.isAttached()) {
              try {
                dbg.detach();
              } catch {}
            }
          }
        }
        if (dataUrl) layers.push({ dataUrl, x: b.x, y: b.y, width: b.width, height: b.height });
      }
      const compositeUrl = await shell.executeJavaScript(
        `(async (w, h, layers) => {
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          const c = document.createElement('canvas');
          c.width = Math.round(w * dpr);
          c.height = Math.round(h * dpr);
          const ctx = c.getContext('2d');
          ctx.scale(dpr, dpr);
          for (const l of layers) {
            const img = await new Promise((res, rej) => {
              const i = new Image();
              i.onload = () => res(i);
              i.onerror = rej;
              i.src = l.dataUrl;
            });
            ctx.drawImage(img, l.x, l.y, l.width, l.height);
          }
          return c.toDataURL('image/png');
        })(${content.width}, ${content.height}, ${JSON.stringify(layers)})`,
      );
      const b64 = String(compositeUrl).replace(/^data:image\/png;base64,/, '');
      fs.writeFileSync(outFile, Buffer.from(b64, 'base64'));
      return { width: content.width, height: content.height, layers: layers.length };
    },
    // Runs in a page. A frozen page never answers, so refuse instead of hanging.
    evalItem: ({ id, js, gesture }) => {
      const info = browser.info(String(id));
      if (!info || info.state !== 'awake') throw new Error(`item ${id} is ${info?.state ?? 'gone'}`);
      return contents(id).executeJavaScript(String(js), Boolean(gesture));
    },
    // Runs in a frame embedded in a page, found by part of its address.
    evalFrame: ({ id, urlPart, js, gesture }) => {
      const frame = contents(id).mainFrame.framesInSubtree.find((f) => f.parent && f.url.includes(String(urlPart)));
      if (!frame) throw new Error(`item ${id} has no frame at ${urlPart}`);
      return frame.executeJavaScript(String(js), Boolean(gesture));
    },
    click: ({ id, x = 8, y = 8 }) => {
      const wc = contents(id);
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      return true;
    },
    typeText: ({ id, text }) => {
      const wc = contents(id);
      wc.focus();
      for (const ch of String(text ?? '')) {
        wc.sendInputEvent({ type: 'keyDown', keyCode: ch });
        wc.sendInputEvent({ type: 'char', keyCode: ch });
        wc.sendInputEvent({ type: 'keyUp', keyCode: ch });
      }
      return true;
    },
    type: async ({ id, selector, text }) => {
      const wc = contents(id);
      await wc.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).focus()`);
      wc.insertText(String(text));
      return true;
    },
    // A drag with the mouse, as Chromium itself handles one: press on one thing in the shell and
    // move, and if that starts a drag, carry what it holds to another thing and drop it. Answers
    // with what the drag carried, or null when pressing and moving started none. Chromium decides
    // whether a drag starts, which is the part a made-up drag event can't check.
    mouseDrag: async ({ from, to }) => {
      const centre = (sel: string): Promise<{ x: number; y: number }> =>
        shell.executeJavaScript(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('nothing at ' + ${JSON.stringify(sel)}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      const a = await centre(String(from));
      const b = await centre(String(to));
      const dbg = shell.debugger;
      dbg.attach('1.3');
      let carried: { items: { mimeType: string }[] } | null = null;
      const onMessage = (_e: unknown, method: string, params: { data: typeof carried }): void => {
        if (method === 'Input.dragIntercepted') carried = params.data;
      };
      dbg.on('message', onMessage);
      const mouse = (type: string, x: number, y: number, buttons: number) => dbg.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
      try {
        await dbg.sendCommand('Input.setInterceptDrags', { enabled: true });
        await mouse('mousePressed', a.x, a.y, 1);
        for (let i = 1; i <= 5; i++) await mouse('mouseMoved', a.x + i * 2, a.y + i * 3, 1);
        await new Promise((r) => setTimeout(r, 250));
        if (carried) for (const type of ['dragEnter', 'dragOver', 'drop']) await dbg.sendCommand('Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: carried });
        await mouse('mouseReleased', b.x, b.y, 0);
      } finally {
        dbg.off('message', onMessage);
        dbg.detach();
      }
      return (carried as { items: { mimeType: string }[] } | null)?.items.map((i) => i.mimeType) ?? null;
    },
    // Where the page is drawn in the window.
    bounds: ({ id }) => {
      const v = browser.viewOf(String(id));
      if (!v) throw new Error(`item ${id} has no live page`);
      return engine.boundsOf(v);
    },
    history: ({ id }) => {
      const h = contents(id).navigationHistory;
      return { urls: h.getAllEntries().map((e) => e.url), index: h.getActiveIndex() };
    },
    // Names only: the test compares which cookies a space has, never their values.
    cookieNames: async ({ id }) => (await contents(id).session.cookies.get({})).map((c) => c.name).sort(),
    alive: ({ pid }) => {
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch {
        return false;
      }
    },
    memory: () => memoryReport(app.getAppMetrics(), new Map([[shell.getOSProcessId(), 'shell UI'], [deps.overlay.webContents.getOSProcessId(), 'overlay UI'], ...engine.processRoles()])),
    sessions: () => engine.bridgeStats(),
    answer: ({ confirm, permission, downloads, clipboard }) => {
      autoAnswer.confirm = typeof confirm === 'boolean' ? confirm : null;
      autoAnswer.permission = typeof permission === 'boolean' ? permission : null;
      autoAnswer.downloads = typeof downloads === 'string' ? downloads : null;
      autoAnswer.clipboard = typeof clipboard === 'string' ? clipboard : null;
      return true;
    },
    // Draws the app as the Mac's light or dark appearance would, without changing the Mac's.
    appearance: ({ scheme }) => {
      nativeTheme.themeSource = scheme === 'light' || scheme === 'dark' ? scheme : 'system';
      browser.setOsDark(nativeTheme.shouldUseDarkColors);
      return true;
    },
    // Drives Browser.setOsDark directly without touching nativeTheme.themeSource.
    osDark: ({ dark }) => {
      browser.setOsDark(Boolean(dark));
      return browser.resolvedTheme();
    },
    windowBg: () => BrowserWindow.fromWebContents(shell)?.getBackgroundColor() ?? null,
    dockBadge: () => app.dock?.getBadge?.() ?? '',
    mutedOf: ({ id }) => contents(String(id)).isAudioMuted(),
    osPidOf: ({ id }) => contents(String(id)).getOSProcessId(),
    warmCounted: () => {
      browser.warmCounted();
      return true;
    },
    nextIconFile: ({ file }) => {
      autoAnswer.iconFile = file === undefined ? undefined : file === null ? null : String(file);
      return true;
    },
    pressure: ({ on }) => {
      browser.setMemoryPressure(Boolean(on));
      return true;
    },
    // Pictures of the shell and of the page in front. They are separate layers in the window, so
    // they come as two files.
    screenshot: async ({ dir }) => {
      fs.mkdirSync(String(dir), { recursive: true });
      fs.writeFileSync(`${dir}/shell.png`, (await shell.capturePage()).toPNG());
      const v = browser.activeView();
      if (v) fs.writeFileSync(`${dir}/page.png`, (await engine.webContentsOf(v).capturePage()).toPNG());
      return true;
    },
    // A native menu can't be read or clicked from outside, so the test asks for what it holds and
    // chooses an item by the labels on the way to it.
    menu: async ({ kind, id }) => describe(await deps.menuItems(String(kind), typeof id === 'string' ? id : null)),
    // The last menu the shell asked for. The test bundle doesn't show it: a native menu would wait
    // for a click that never comes.
    askedMenu: () => deps.askedMenu(),
    menuClick: async ({ kind, id, path: labels }) => {
      let items = await deps.menuItems(String(kind), typeof id === 'string' ? id : null);
      let found: MenuItemConstructorOptions | undefined;
      for (const label of labels as string[]) {
        found = items.find((i) => i.visible !== false && String(i.label ?? '').startsWith(label));
        if (!found) throw new Error(`the ${kind} menu has no "${label}" (it has: ${items.map((i) => i.label).filter(Boolean).join(' | ')})`);
        items = Array.isArray(found.submenu) ? found.submenu : [];
      }
      if (!found || found.enabled === false || typeof found.click !== 'function') throw new Error(`"${(labels as string[]).join(' > ')}" can't be chosen`);
      (found.click as () => void)();
      return true;
    },
    // The menu bar as it is now, one menu of it: what the Bulkhead and Agents menus really hold.
    barMenu: ({ menu }) => describeBuilt(Menu.getApplicationMenu()?.items.find((i) => i.label === menu)?.submenu?.items ?? []),
    // Chooses an item of the menu bar as it is now, by the labels on the way to it. It is the
    // built item that is clicked, as it is when a person chooses it.
    barClick: ({ menu, path: labels }) => {
      let items = Menu.getApplicationMenu()?.items.find((i) => i.label === menu)?.submenu?.items ?? [];
      let found: MenuItem | undefined;
      for (const label of labels as string[]) {
        found = items.find((i) => i.visible && i.label.startsWith(label));
        if (!found) throw new Error(`the ${menu} menu in the menu bar has no "${label}" (it has: ${items.map((i) => i.label).filter(Boolean).join(' | ')})`);
        items = found.submenu?.items ?? [];
      }
      if (!found || !found.enabled) throw new Error(`"${(labels as string[]).join(' > ')}" can't be chosen`);
      (found.click as () => void)();
      return true;
    },
    paths: () => ({ userData: app.getPath('userData'), config: deps.config.file, state: deps.state.file }),
    windowSize: ({ width, height }) => {
      const win = BrowserWindow.fromWebContents(shell);
      if (!win) return null;
      if (typeof width === 'number' && typeof height === 'number') win.setSize(width, height);
      const [w, h] = win.getSize();
      return { width: w, height: h };
    },
    /* --- MCP: whether agents can connect, and where Bulkhead listens for them --- */
    // As it is set, as it was saved, and what the menus are told of it.
    mcp: () => ({ settings: browser.mcp(), saved: deps.state.data.mcp ?? null, status: services().mcpStatus() }),
    // What a menu's two choices do, without the menu.
    setMcp: ({ on }) => {
      browser.setMcp(Boolean(on));
      return browser.mcp();
    },
    setMcpListen: ({ network, on }) => {
      browser.setMcpListen(network as ListenNetwork, Boolean(on));
      return browser.mcp();
    },
    // Says which networks this Mac is to be taken to be on (null: the ones it is really on),
    // and has the listeners follow at once rather than at their next look.
    networks: ({ list }) => {
      deps.setNetworks(Array.isArray(list) ? (list as Present[]) : null);
      services().remote.tick();
      return true;
    },
    setImportHome: ({ dir }) => {
      deps.setImportHome(typeof dir === 'string' ? dir : null);
      return true;
    },
    // The networks this Mac is really on, and where MCP as it is set would listen on them.
    // Nothing is opened by asking.
    realNetworks: () => {
      const present = presentNetworks(os.networkInterfaces());
      return { present, plan: listenPlan(browser.mcp(), present) };
    },
    /* --- agents: what the menus do that a test can't read off a dialog --- */
    // A new token for an agent on this Mac, as "New Token…" makes one: the token and where to
    // use it, or why not.
    agentToken: ({ agent }) => services().local.mint(String(agent)),
    agentRevoke: async ({ agent }) => {
      await services().local.revoke(String(agent));
      return true;
    },
    // A pairing code for an agent on another machine, as "Pair…" makes one, and taking it back
    // as "Cancel the Code" does.
    pair: ({ agent }) => services().remote.pairingCode(String(agent)),
    cancelPair: ({ agent }) => {
      services().remote.cancelCode(String(agent));
      return true;
    },
    unpair: ({ agent }) => browser.setPairing(String(agent), null),
    // A page's real id in the debugging protocol: what an agent would have to name to reach a
    // page that isn't its own.
    targetId: ({ id }) => {
      const v = browser.viewOf(String(id));
      if (!v) throw new Error(`item ${id} has no live page`);
      return engine.targetId(v);
    },
    // Who could connect and who is connected, and what is lent.
    agents: () => ({
      local: services().local.address(),
      remote: services().remote.listening(),
      remoteOn: services().remote.listeningOn(),
      mcp: browser.mcp(),
      waiting: services().remote.waiting(),
      connected: services().remote.connected(),
      list: browser.agentList(),
      grants: browser.grantList(),
      killSwitch: services().killSwitch,
      tokens: Object.keys(deps.state.data.tokens ?? {}),
      pairings: Object.keys(deps.state.data.pairings ?? {}),
    }),
    activity: ({ space }) => browser.activityLog(typeof space === 'string' ? space : undefined),
    activityCsv: ({ space }) => browser.activityCsv(typeof space === 'string' ? space : undefined),
    // What stops clicks and keys reaching a page while an agent drives it, as the engine has it.
    shieldOf: ({ id }) => {
      const v = browser.viewOf(String(id));
      if (!v) throw new Error(`item ${id} has no live page`);
      return engine.shieldState(v);
    },
    // A click where a person would click on a page that is covered: it lands on what lies over
    // the page, as the Mac would deliver it. False when nothing covers the page.
    pressShield: ({ id }) => {
      const v = browser.viewOf(String(id));
      if (!v) throw new Error(`item ${id} has no live page`);
      const cover = engine.coverContentsOf(v);
      if (!cover) return false;
      cover.sendInputEvent({ type: 'mouseDown', x: 40, y: 40, button: 'left', clickCount: 1 });
      cover.sendInputEvent({ type: 'mouseUp', x: 40, y: 40, button: 'left', clickCount: 1 });
      return true;
    },
    // The script contexts and the frames the bridge knows in a page an agent is attached to,
    // and which of them the agent may see.
    // Whether a page's own print() would bring up the print panel, as the engine decides it.
    printAllowed: ({ id }) => {
      const view = browser.viewOf(String(id));
      return view ? engine.printAllowed(view) : null;
    },
    agentContexts: ({ id }) => services().bridge.contextsSeen(String(id)),
    agentChildren: ({ id }) => services().bridge.childrenSeen(String(id)),
    quit: () => {
      setTimeout(deps.quit, 20);
      return true;
    },
  };
  const token = crypto.randomBytes(24).toString('hex');
  let port = 0;
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    const host = req.headers.host ?? '';
    if (req.headers.origin || req.headers['sec-fetch-site'] || host !== `127.0.0.1:${port}` || auth !== `Bearer ${token}`) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', async () => {
      try {
        const msg = JSON.parse(body || '{}');
        const handler = handlers[msg.cmd];
        if (!handler) throw new Error(`no such command: ${msg.cmd}`);
        const result = await handler(msg);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: result ?? null }));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message }));
      }
    });
  });
  port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
  fs.writeFileSync(deps.out, JSON.stringify({ controlPort: port, token, pid: process.pid }), { mode: 0o600 });
}
