// Bulkhead's main process: the window, and the wiring between the product logic (src/browser),
// the engine adapter (src/engine-electron), the config file and the shell UI.

import { app, BrowserWindow, clipboard, ClipboardItem, dialog, globalShortcut, ipcMain, nativeTheme, net, safeStorage, screen, shell } from 'electron';
import { inspectImportedConfig, sanitizeImportedConfig } from '../core/import-safety.ts';
import fs from 'node:fs';
import path from 'node:path';
import { Browser } from '../browser/browser.ts';
import { StateStore } from '../browser/state.ts';
import { parseCommand, type BuildInfo } from '../browser/shell-state.ts';
import { ConfigStore } from '../config/store.ts';
import { ONEPASSWORD_STORE_ID, resolveDefaults, validateConfig } from '../config/schema.ts';
import { mergeConfig } from '../core/layout.ts';
import { PAGE_RADIUS } from '../core/frame.ts';
import { THEMES, resolveTheme, type ThemeName, type ThemePref } from '../core/theme.ts';
import { drivingSwitches } from '../core/switches.ts';
import { MAX_EXTERNAL_LINK_QUEUE, extractExternalUrlFromArgv, normalizeExternalUrl } from '../core/link-router.ts';
import { NAMED_HOSTS, chromeUserAgent, namesItselfTo, ownUserAgent } from '../core/user-agent.ts';
import { ElectronEngine } from '../engine-electron/engine.ts';
import { distributionName, whenDistributionReady } from '../engine-electron/distribution.ts';
import { ExtensionStore } from '../engine-electron/extensions/store.ts';
import { hostSearchDirs } from '../engine-electron/extensions/native-messaging.ts';
import { ONEPASSWORD_HOST, hasOnePasswordManifest, writeOnePasswordManifest } from '../engine-electron/extensions/onepassword.ts';
import { activityFile } from './activity-file.ts';
import type { Present, RemoteNetwork } from '../core/listen.ts';
import { startAgents, type AgentServices } from './agents.ts';
import { Logger } from './log.ts';
import { PressureWatcher, readPressureLevel } from './memory-pressure.ts';
import { installMenus } from './menus.ts';
import { OverlayController } from './overlay.ts';
import { createIconResolver, importIconFile, pickIconDialog } from './icons.ts';
import { detectLocalSources, parseSourceBuffer, parseSourceFileFromDisk } from './import-sources.ts';
import { authenticatePrivacyUnlock, lockOnePassword } from './privacy-lock.ts';
import { autoAnswer, confirm, confirmLeave, permissionPort } from './ui.ts';

declare const __BUILD__: BuildInfo;
declare const __E2E__: boolean;

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (const a of argv) {
    const m = /^--([a-z0-9-]+)(?:=(.*))?$/i.exec(a);
    if (m) out[m[1]!] = m[2] === undefined ? true : m[2];
  }
  return out;
}

const args = parseArgs(process.argv);
const arg = (name: string): string | null => (typeof args[name] === 'string' ? (args[name] as string) : null);

// A debugging port or pipe would let whoever started Bulkhead drive it: every page, every
// sign-in. They come off Chromium's command line here, before Chromium has acted on them
// (core/switches.ts). Only the test bundle can be told to keep them, for looking into a build.
const refusedSwitches = __E2E__ && args['allow-remote-debugging'] ? [] : drivingSwitches(process.argv.slice(1));
for (const name of refusedSwitches) app.commandLine.removeSwitch(name);

app.setName('Bulkhead');
// A second copy of the data, for tests and for trying a build without touching the real one.
if (arg('user-data-dir')) app.setPath('userData', path.resolve(arg('user-data-dir')!));

// Present as plain Chrome: some sites and extensions treat "Electron" in the user agent as an
// unsupported browser. The request headers that say the same thing (client hints), which Electron
// leaves half-done, are filled in for each space by the engine: see core/client-hints.ts. The few
// hosts that ask a browser to name itself are told Bulkhead's own name: see core/user-agent.ts.
app.userAgentFallback = chromeUserAgent(process.versions.chrome!);

// The test bundle uses Chromium's pretend camera and microphone, so a test of "a call keeps its
// tab awake" touches no real device and raises no macOS prompt.
if (__E2E__) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}

// Every renderer sandboxed, including the processes started only for an extension's service
// worker. Electron runs service-worker preloads only in sandboxed renderers.
app.enableSandbox();

const build: BuildInfo = { ...__BUILD__, engine: `${distributionName()} ${process.versions.electron} · Chromium ${process.versions.chrome}` };

// The hosts told Bulkhead's own name instead of Chrome's, and that name. A test names a host of
// its own, since it can't be Google's.
const namedHosts = __E2E__ && arg('named-hosts') ? arg('named-hosts')!.split(',').filter(Boolean) : NAMED_HOSTS;
const ownName = {
  userAgent: ownUserAgent({ version: build.version, build: build.commit, chromium: process.versions.chrome! }),
  to: (url: string): boolean => namesItselfTo(url, namedHosts),
};

let logger: Logger | null = null;
const log = (source: string, message: string, extra?: unknown): void => logger?.log(source, message, extra);

// Nothing may put an "Uncaught Exception" dialog on screen: not a closed output pipe, and not a
// page or window that went away while the app was quitting. Errors go to the log instead.
process.on('uncaughtException', (e) => log('error', `uncaught: ${e?.stack ?? e}`));
process.on('unhandledRejection', (e) => log('error', `unhandled rejection: ${e instanceof Error ? e.stack : String(e)}`));

// Whether the app may take the keyboard and come forward right now. Always, except in a test
// run: Electron brings the whole app to the front when asked to put the cursor in a page, and a
// test doing that takes the keys of whoever is typing at the Mac. A test only keeps the keyboard
// it was given: when one of its windows was clicked into.
const handsOff = __E2E__ && Boolean(arg('e2e-out'));
const mayTakeKeyboard = (): boolean => !handsOff || BrowserWindow.getFocusedWindow() !== null;

let win: BrowserWindow | null = null;
let overlay: OverlayController | null = null;
let browser: Browser | null = null;
let engine: ElectronEngine | null = null;
let config: ConfigStore | null = null;
let state: StateStore | null = null;
// Where agents connect: the bridge, the MCP tools and the two listeners.
let agents: AgentServices | null = null;
let quitting = false;
let finished = false;
let dockGuard: ReturnType<typeof setInterval> | null = null;
const SILENCE_HOTKEY = 'Control+Alt+Command+M';
let silenceRegistered = false;
// In a test run, the last menu the shell asked for, in place of showing it.
let askedMenu: { kind: string; id: string | null } | null = null;
// In a test run, the networks the test says this Mac is on (null: the ones it is really on).
// A test has only this Mac's own loopback address to listen on, and a real one would have
// macOS ask whether to let connections in; so the test says which network that address is
// to be taken for. Nothing outside the test bundle can say so: `--test-networks` is read
// only there, as `tailscale:127.0.0.1,private_lan:127.0.0.1`.
let testNetworks: Present[] | null = null;
if (__E2E__ && arg('test-networks')) {
  testNetworks = arg('test-networks')!
    .split(',')
    .filter(Boolean)
    .map((part) => ({ network: part.slice(0, part.indexOf(':')) as RemoteNetwork, address: part.slice(part.indexOf(':') + 1), name: 'test' }));
}
let testImportHome: string | null = __E2E__ && arg('import-home') ? path.resolve(arg('import-home')!) : null;
// In E2E test builds, simulate default-browser status without mutating Dan's real macOS Launch Services.
let testDefaultBrowser: { http: boolean; https: boolean } | null = __E2E__ ? { http: false, https: false } : null;
// Cold-launch queue for macOS open-url events or CLI URLs received before Browser & shell are ready.
let appStarted = false;
const pendingExternalUrls: { url: string; bypassRules: boolean }[] = [];

const liveWindow = (): BrowserWindow | null => (win && !win.isDestroyed() ? win : null);

function bringWindowFront(): void {
  const w = liveWindow();
  if (!w) return;
  if (w.isMinimized()) w.restore();
  if (handsOff) {
    // Keep E2E test runs hands-off so they never steal Dan's keyboard focus.
    w.showInactive();
  } else {
    w.show();
    w.focus();
  }
}

function handleExternalUrl(rawUrl: string, bypassRules = false): { queued?: boolean; action?: 'reject' | 'open' | 'pick'; spaceId?: string } {
  const normalized = normalizeExternalUrl(rawUrl);
  if (!normalized) {
    log('link-router', 'ignored non-http(s) or malformed external URL');
    return { action: 'reject' };
  }
  if (!appStarted || !browser) {
    if (pendingExternalUrls.length >= MAX_EXTERNAL_LINK_QUEUE) {
      log('link-router', `dropped external URL: startup queue full (${MAX_EXTERNAL_LINK_QUEUE})`);
      return { action: 'reject' };
    }
    pendingExternalUrls.push({ url: normalized.url, bypassRules });
    return { queued: true };
  }
  const res = browser.receiveExternalLink(normalized.url, { bypassRules });
  if (res.action !== 'reject') bringWindowFront();
  return res;
}

function drainPendingExternalUrls(): void {
  if (!appStarted || !browser) return;
  while (pendingExternalUrls.length > 0) {
    const next = pendingExternalUrls.shift()!;
    const res = browser.receiveExternalLink(next.url, { bypassRules: next.bypassRules });
    if (res.action !== 'reject') bringWindowFront();
  }
}

// Register macOS open-url BEFORE app.whenReady() so cold-launch URLs are never dropped.
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleExternalUrl(url, false);
});

const coldArgUrl = extractExternalUrlFromArgv(process.argv.slice(1));
if (coldArgUrl) pendingExternalUrls.push({ url: coldArgUrl, bypassRules: Boolean(args['bypass-link-rules']) });

// One running copy per data folder. Isolated E2E test runs (--user-data-dir) skip the single-instance
// lock so automated tests never collide with a running Bulkhead instance.
const isolatedTestInstance = __E2E__ && Boolean(arg('user-data-dir'));
if (!isolatedTestInstance && !app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', (_event, argv) => {
    bringWindowFront();
    const url = extractExternalUrlFromArgv(argv.slice(1));
    if (url) handleExternalUrl(url, argv.includes('--bypass-link-rules'));
  });
  void app.whenReady().then(start).catch((e) => {
    log('error', `startup failed: ${e?.stack ?? e}`);
    app.exit(1);
  });
}

async function start(): Promise<void> {
  app.setAppLogsPath();
  logger = new Logger(arg('user-data-dir') ? path.join(app.getPath('userData'), 'logs') : app.getPath('logs'));
  const userData = app.getPath('userData');
  log('app', `Bulkhead ${build.version} (${build.commit}, built ${build.builtAt}, ${build.channel}) on ${build.engine}, macOS ${process.getSystemVersion()} ${process.arch}`);
  log('app', `names itself to ${namedHosts.join(', ')} as: ${ownName.userAgent}`);
  log('app', `data ${userData}`);
  if (refusedSwitches.length) log('app', `started with ${refusedSwitches.map((n) => `--${n}`).join(', ')}: refused, so nothing outside can drive this browser`);
  app.setAboutPanelOptions({ applicationName: 'Bulkhead', applicationVersion: build.version, version: `${build.commit}, built ${build.builtAt.slice(0, 16).replace('T', ' ')} UTC`, credits: build.engine, copyright: 'Enuclea' });

  state = new StateStore({ file: path.join(userData, 'state.json'), log: (m) => log('state', m) });
  state.load();
  config = new ConfigStore({ file: arg('config') ? path.resolve(arg('config')!) : path.join(userData, 'config', 'bulkhead.config.yaml'), log: (m) => log('config', m) });
  const loaded = config.load();
  for (const issue of loaded.issues) log('config', `${issue.level} at ${issue.path || 'the top'}: ${issue.message}`);
  log('config', `${loaded.created ? 'created' : 'loaded'} ${config.file}: ${loaded.config.spaces.length} spaces`);
  purgeRemovedSpaces(userData);

  // Native-messaging hosts: our own folder first, then the browsers 1Password installs into.
  const ownHostDir = path.join(userData, 'NativeMessagingHosts');
  const extra: string[] = [];
  if (__E2E__) extra.push(...(process.env.BULKHEAD_NMH_DIRS ?? '').split(path.delimiter).filter(Boolean));
  const hostDirs = hostSearchDirs({ extra: [...extra, ownHostDir] });
  ensureOnePasswordHost(ownHostDir, hostDirs);

  const bounds = restoredBounds();
  win = new BrowserWindow({
    ...bounds,
    minWidth: 760,
    minHeight: 480,
    title: 'Bulkhead',
    show: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 16 },
    backgroundColor: THEMES[resolveTheme(resolveDefaults(loaded.config).theme, nativeTheme.shouldUseDarkColors)].chrome,
    webPreferences: { preload: path.join(__dirname, 'preload-shell.cjs'), sandbox: true, contextIsolation: true, spellcheck: false },
  });
  if (state.data.window?.maximized) win.maximize();
  const shellContents = win.webContents;
  // The shell is ours alone: it never navigates, and nothing opens from it.
  shellContents.on('will-navigate', (e) => e.preventDefault());
  shellContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  overlay = new OverlayController({
    window: liveWindow,
    preload: path.join(__dirname, 'preload-shell.cjs'),
    htmlFile: path.join(__dirname, 'shell', 'index.html'),
  });
  const ov = overlay;

  engine = new ElectronEngine({
    window: liveWindow,
    preloads: { tab: path.join(__dirname, 'preload-tab.cjs'), extension: path.join(__dirname, 'preload-extension.cjs') },
    hostDirs,
    log,
    permissions: permissionPort(
      liveWindow,
      state,
      (id) => browser?.spaceName(id) ?? id,
      (id) => browser?.isSpaceAllowed(id) ?? true,
    ),
    confirmLeave: () => confirmLeave(liveWindow),
    sessionCookies: { dir: path.join(userData, 'SessionCookies'), codec: cookieCodec() },
    ownName,
    pageRadius: PAGE_RADIUS,
    takesKeyboard: mayTakeKeyboard,
    dialogWaitMs: __E2E__ && arg('agent-dialog-ms') ? Math.max(1, Number(arg('agent-dialog-ms'))) : undefined,
    onArranged: () => ov.raise(),
  });
  const extensions = new ExtensionStore({
    dir: path.join(userData, 'extensions'),
    records: () => state!.data.extensions,
    saved: () => state!.touch(),
    // Electron's network stack, so the Mac's proxy settings apply.
    fetch: (url, init) => net.fetch(url, init),
    chromeVersion: process.versions.chrome!,
    log: (m) => log('extension', m),
  });

  let menus: ReturnType<typeof installMenus> | null = null;
  let minuteMs = 60_000;
  if (__E2E__ && arg('minute-ms')) minuteMs = Math.max(10, Number(arg('minute-ms')));
  // A test runs the waits around agents short, and names its own ports. Only the test bundle
  // reads these.
  const testMs = (name: string): number | undefined => (__E2E__ && arg(name) ? Math.max(1, Number(arg(name))) : undefined);
  const iconsDir = path.join(path.dirname(config.file), 'icons');
  const resolveIcon = createIconResolver(iconsDir);
  browser = new Browser({
    engine,
    config,
    state,
    extensions,
    build,
    log,
    minuteMs,
    osDark: nativeTheme.shouldUseDarkColors,
    // What agents did on whose pages, kept beside the rest of the browser's own state.
    activity: activityFile(path.join(userData, 'agent-activity.jsonl')),
    agentTimes: { graceMs: testMs('agent-grace-ms'), idleMs: testMs('agent-idle-ms'), lineMs: testMs('agent-line-ms') },
    // A space that names no folder of its own gets one under the Mac's Downloads folder. A test
    // names somewhere else, so nothing it does lands in the Downloads of whoever is at the Mac.
    downloadsBase: () => (__E2E__ ? (autoAnswer.downloads ?? path.join(app.getPath('userData'), 'downloads')) : path.join(app.getPath('downloads'), 'Bulkhead')),
    ui: {
      confirm: (options) => confirm(liveWindow, options),
      contextMenu: (target, info) => menus?.page(target, info),
      copyImage: (png) => {
        // The test bundle leaves the clipboard of whoever is at the Mac alone.
        if (!__E2E__) void clipboard.write([new ClipboardItem({ 'image/png': new Blob([Buffer.from(png)], { type: 'image/png' }) })]).catch((e: Error) => log('capture', `couldn't copy the screenshot: ${e.message}`));
      },
      reveal: (file) => {
        if (__E2E__) return log('ui', `would show ${file} in Finder`);
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) void shell.openPath(file);
        else shell.showItemInFolder(file);
      },
      // A downloaded file, opened with whatever the Mac opens it with. macOS checks a downloaded
      // app or script before it runs (the download is marked as from the internet).
      open: (file) => {
        if (__E2E__) return log('ui', `would open ${file}`);
        void shell.openPath(file).then((problem) => problem && log('download', `couldn't open ${path.basename(file)}: ${problem}`));
      },
      pickIcon: async () => {
        if (__E2E__ && autoAnswer.iconFile !== undefined) {
          const picked = autoAnswer.iconFile;
          autoAnswer.iconFile = undefined;
          return picked === null ? null : importIconFile(picked, iconsDir);
        }
        return pickIconDialog(liveWindow(), iconsDir);
      },
      resolveIcon,
      lockOnePassword: () => lockOnePassword({ lockStates: () => engine?.extensionLockStates() ?? [], log, isTest: __E2E__ }),
      authenticateUnlock: () => authenticatePrivacyUnlock(liveWindow, (options) => confirm(liveWindow, options), { isTest: __E2E__, log }),
    },
  });
  const b = browser;
  const eng = engine;

  // The shell is told the whole state, at most every 40 ms.
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFocus = 0;
  let lastTitle = 'Bulkhead';
  let lastPrivacyLocked = false;
  let lastTheme: ThemeName = b.resolvedTheme();
  let lastThemePref: ThemePref = b.themePref();
  const syncTheme = (): void => {
    const resolved = b.resolvedTheme();
    const pref = b.themePref();
    if (resolved !== lastTheme) {
      lastTheme = resolved;
      liveWindow()?.setBackgroundColor(THEMES[resolved].chrome);
    }
    if (pref !== lastThemePref) {
      lastThemePref = pref;
      menus?.refresh();
    }
  };
  // Follow macOS appearance changes for System theme without ever setting nativeTheme.themeSource.
  nativeTheme.on('updated', () => {
    b.setOsDark(nativeTheme.shouldUseDarkColors);
    syncTheme();
  });
  const push = (): void => {
    pushTimer = null;
    if (finished || shellContents.isDestroyed()) return;
    syncTheme();
    const s = b.shellState();
    lastPrivacyLocked = Boolean(s.privacyLock);
    const nextTitle = s.privacyLock ? (s.space ? `Bulkhead — Privacy Lock (${s.space.name})` : 'Bulkhead — Privacy Lock') : 'Bulkhead';
    if (nextTitle !== lastTitle) {
      lastTitle = nextTitle;
      liveWindow()?.setTitle(nextTitle);
    }
    shellContents.send('shell:state', s);
    ov.sync(s);
    if (s.focusAddress + s.focusShell !== lastFocus) {
      lastFocus = s.focusAddress + s.focusShell;
      if (mayTakeKeyboard()) shellContents.focus();
    }
  };
  const schedulePush = (): void => {
    if (finished) return;
    const nowLocked = Boolean(b.shellState().privacyLock);
    if (nowLocked !== lastPrivacyLocked) {
      if (pushTimer) clearTimeout(pushTimer);
      push();
      return;
    }
    if (!pushTimer) pushTimer = setTimeout(push, 40);
  };
  b.subscribe(schedulePush);

  menus = installMenus({
    browser: b,
    window: liveWindow,
    activeContents: () => {
      const v = b.activeView();
      return v ? eng.webContentsOf(v) : null;
    },
    contentsOf: (itemId) => {
      const v = b.viewOf(itemId);
      return v ? eng.webContentsOf(v) : null;
    },
    configFile: config.file,
    logFile: logger.file,
    edit: (kind, id) => {
      if (shellContents.isDestroyed()) return;
      if (mayTakeKeyboard()) shellContents.focus();
      shellContents.send('shell:edit', kind, id);
    },
    searchUrl: () => resolveDefaults(config!.config).searchUrl,
    clipboardText: async () => (__E2E__ ? (autoAnswer.clipboard ?? '') : clipboard.readText()),
    pickFolder: async () => {
      const w = liveWindow();
      if (!w) return null;
      const r = await dialog.showOpenDialog(w, { title: 'Add an Unpacked Extension', message: 'Choose the folder that holds the extension\'s manifest.json', properties: ['openDirectory'] });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    exportConfig: () => void exportConfig(b),
    importConfig: () => void importConfig(b),
    agents: () => agents,
  });

  const fromShell = (e: { sender: Electron.WebContents }): boolean => e.sender === shellContents;
  const fromOverlay = (e: { sender: Electron.WebContents }): boolean => e.sender === ov.webContents;
  // Main-process backstop (D29): Chromium 156 / Electron 45 binds blink.mojom.BadgeService
  // unconditionally with no disable switch; clear app.dock if anything ever slips past renderer hooks.
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setBadge('');
    dockGuard = setInterval(() => {
      if (app.dock?.getBadge()) app.dock.setBadge('');
    }, 500);
    dockGuard.unref();
  }
  // System-wide Silence hotkey (⌃⌥⌘M, Decision #5): pause playback and mute all even when Bulkhead
  // isn't in front. Registered like the D17 kill switch, and never registered in E2E test builds.
  if (!__E2E__) {
    try {
      silenceRegistered = globalShortcut.register(SILENCE_HOTKEY, () => {
        log('media', 'global Silence hotkey (⌃⌥⌘M)');
        void b.dispatch({ type: 'silence' });
      });
    } catch (e) {
      log('media', `Silence hotkey could not be registered: ${(e as Error).message}`);
    }
    if (silenceRegistered) log('media', 'Silence hotkey registered on ⌃⌥⌘M');
    else log('media', '⌃⌥⌘M is held by another app: Silence works from Bulkhead Media menu');
  }
  let warmScheduled = false;
  const warmCountedMs = __E2E__ && arg('warm-counted-ms') ? Math.max(1, Number(arg('warm-counted-ms'))) : 30_000;
  ipcMain.on('shell:ready', (e) => {
    if (fromOverlay(e)) {
      ov.markReady();
      return;
    }
    if (!fromShell(e)) return;
    push();
    if (!warmScheduled) {
      warmScheduled = true;
      setTimeout(() => b.warmCounted(), warmCountedMs).unref();
    }
  });
  ipcMain.on('overlay:size', (e, raw) => {
    if (!fromOverlay(e) || !raw || typeof raw !== 'object') return;
    const width = Number((raw as { width?: unknown }).width);
    const height = Number((raw as { height?: unknown }).height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      ov.setMeasuredSize({ width, height });
    }
  });
  ipcMain.on('shell:command', (e, raw) => {
    if (!fromShell(e) && !fromOverlay(e)) return;
    const cmd = parseCommand(raw);
    if (!cmd) return log('shell', 'ignored a malformed command');
    if (cmd.type === 'stage') ov.setStageRect(cmd.rect);
    void b.dispatch(cmd).catch((err: Error) => log('error', `command ${cmd.type} failed: ${err.stack ?? err}`));
  });
  ipcMain.on('shell:menu', (e, kind, id, at) => {
    if (!fromShell(e) || typeof kind !== 'string' || !at || typeof at.x !== 'number' || typeof at.y !== 'number') return;
    // The test notes what was asked for and shows nothing: a native menu would wait for a click.
    if (handsOff) askedMenu = { kind, id: typeof id === 'string' ? id : null };
    else void menus?.popup(kind, typeof id === 'string' ? id : null, at);
  });

  // Default Browser registration IPC: strictly shell-only.
  const readDefaultBrowserStatus = () => {
    if (__E2E__ && testDefaultBrowser) {
      return {
        isDefault: testDefaultBrowser.http && testDefaultBrowser.https,
        http: testDefaultBrowser.http,
        https: testDefaultBrowser.https,
        platform: process.platform,
      };
    }
    const httpOk = app.isDefaultProtocolClient('http');
    const httpsOk = app.isDefaultProtocolClient('https');
    return { isDefault: httpOk && httpsOk, http: httpOk, https: httpsOk, platform: process.platform };
  };
  ipcMain.handle('settings:default-browser-status', (e) => {
    if (!fromShell(e)) return { isDefault: false, http: false, https: false, platform: process.platform };
    return readDefaultBrowserStatus();
  });
  ipcMain.handle('settings:set-default-browser', (e) => {
    if (!fromShell(e)) return { ok: false, isDefault: false, http: false, https: false, platform: process.platform };
    if (__E2E__ && testDefaultBrowser) {
      testDefaultBrowser = { http: true, https: true };
      return { ok: true, ...readDefaultBrowserStatus() };
    }
    const httpSet = app.setAsDefaultProtocolClient('http');
    const httpsSet = app.setAsDefaultProtocolClient('https');
    const status = readDefaultBrowserStatus();
    log('app', `set default browser requested (http=${httpSet}, https=${httpsSet}, nowDefault=${status.isDefault})`);
    return { ok: httpSet || httpsSet || status.isDefault, ...status };
  });

  // Import & Migrate IPC: strictly shell-only, read-only on external sources, backup-first on apply.
  ipcMain.handle('import:load', (e) => {
    if (!fromShell(e) || !config) return { error: 'unavailable' };
    const homeDir = __E2E__ && testImportHome ? testImportHome : undefined;
    const sources = detectLocalSources(homeDir ? { homeDir } : {});
    return { config: config.config, sources };
  });
  ipcMain.handle('import:pick-file', async (e) => {
    if (!fromShell(e)) return { canceled: true };
    const w = liveWindow();
    if (!w) return { canceled: true };
    const pick = await dialog.showOpenDialog(w, {
      title: 'Open Browser Export or Bookmarks',
      properties: ['openFile'],
      filters: [
        { name: 'Browser Exports & Bookmarks', extensions: ['waveboxdata', 'json', 'html', 'htm', 'plist'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    const file = pick.filePaths[0];
    if (pick.canceled || !file) return { canceled: true };
    try {
      const parsed = parseSourceFileFromDisk(file);
      return { canceled: false, ...parsed };
    } catch (err) {
      return { canceled: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('import:parse-dropped', (e, payload: { name?: unknown; bytes?: unknown }) => {
    if (!fromShell(e)) return { ok: false, error: 'forbidden' };
    if (typeof payload?.name !== 'string' || !(payload.bytes instanceof Uint8Array)) {
      return { ok: false, error: 'invalid file payload' };
    }
    try {
      const parsed = parseSourceBuffer(payload.name, payload.bytes);
      return { ok: true, ...parsed };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('import:apply', (e, payload: { config?: unknown }) => {
    if (!fromShell(e) || !config) return { ok: false, error: 'unavailable' };
    if (b.shellState().privacyLock) return { ok: false, error: 'Unlock Privacy Lock before applying changes.' };
    const checked = validateConfig(payload?.config);
    if (!checked.config) {
      const first = checked.issues.find((i) => i.level === 'error');
      return { ok: false, error: first ? `${first.path || 'config'}: ${first.message}` : 'Invalid merged config.' };
    }
    try {
      const backupFile = config.applyWithBackup(checked.config, 'pre-import');
      b.configChanged();
      const revision = b.shellState().importMigrate?.revision ?? null;
      log('import', `applied Import & Migrate config (${checked.config.spaces.length} spaces)${backupFile ? `, backup ${path.basename(backupFile)}` : ''}`);
      return { ok: true, backupFile, revision };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('import:delete-ghosted', (e) => {
    if (!fromShell(e)) return { ok: false, error: 'forbidden' };
    if (b.shellState().privacyLock) return { ok: false, error: 'Unlock Privacy Lock first.' };
    const removed = b.deleteGhostedSpace();
    const revision = b.shellState().importMigrate?.revision ?? null;
    return { ok: true, removed, revision };
  });
  ipcMain.handle('import:copy-text', (e, text: unknown) => {
    if (!fromShell(e) || typeof text !== 'string') return false;
    if (!__E2E__) clipboard.writeText(text);
    return true;
  });
  ipcMain.handle('import:export-yaml', async (e, yamlText: unknown) => {
    if (!fromShell(e) || typeof yamlText !== 'string') return { ok: false };
    const w = liveWindow();
    if (!w) return { ok: false, canceled: true };
    const r = await dialog.showSaveDialog(w, { title: 'Save Merged Bulkhead Config', defaultPath: 'bulkhead.config.yaml', filters: YAML_FILES });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(r.filePath, yamlText, { mode: 0o600 });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  win.on('focus', () => {
    eng.closeActionPopups();
    eng.windowFocus(1);
  });
  win.on('blur', () => eng.checkFocus());
  const saveBounds = (): void => {
    const w = liveWindow();
    if (!w || !state || w.isFullScreen()) return;
    state.data.window = { ...w.getNormalBounds(), maximized: w.isMaximized() };
    state.touch();
  };
  win.on('resize', () => ov.onWindowResize());
  win.on('resized', () => {
    saveBounds();
    ov.onWindowResize();
  });
  win.on('moved', saveBounds);
  win.on('close', (e) => {
    if (finished) return;
    e.preventDefault();
    void quit();
  });
  win.once('ready-to-show', () => {
    if (__E2E__ && arg('e2e-out')) {
      // macOS hides the pages of a covered window. Keep the test window uncovered, without taking
      // keyboard focus from whoever is at the Mac.
      win!.setAlwaysOnTop(true, 'floating');
      win!.showInactive();
    } else win!.show();
  });

  await win.loadFile(path.join(__dirname, 'shell', 'index.html'));
  await whenDistributionReady((m) => log('engine', m));
  b.start();
  appStarted = true;
  drainPendingExternalUrls();
  push();

  // Agents can connect from here on. Nothing listens unless there is someone it could be for:
  // an agent on this Mac with a token, or an agent on another machine that holds something.
  agents = await startAgents({
    browser: b,
    engine: eng,
    state,
    build,
    userData,
    window: liveWindow,
    log,
    quiet: handsOff,
    localPort: testMs('agent-port'),
    remotePort: testMs('remote-port'),
    networks: __E2E__ ? () => testNetworks : undefined,
    remoteTimes: { ttlMs: testMs('pair-ttl-ms'), pairWaitMs: testMs('pair-wait-ms'), quietMs: testMs('remote-quiet-ms') },
    changed: () => menus?.refresh(),
  });
  menus.refresh();

  config.watch((result) => {
    for (const issue of result.issues) log('config', `${issue.level} at ${issue.path || 'the top'}: ${issue.message}`);
    b.configChanged();
  });
  setInterval(() => b.tick(), Math.min(1000, Math.max(25, Math.round(minuteMs / 8)))).unref();
  // When macOS says memory is short, every policy tightens one step; protections still hold.
  // (Not in the test bundle: a test sets pressure itself, and the Mac's state mustn't change it.)
  if (!__E2E__) {
    const pressure = new PressureWatcher({
      read: readPressureLevel,
      onChange: (on, level) => {
        log('lifecycle', on ? `macOS reports memory pressure (${level})` : 'macOS reports memory pressure back to normal');
        b.setMemoryPressure(on);
      },
    });
    void pressure.check();
    setInterval(() => void pressure.check(), 30_000).unref();
  }
  // Session cookies are also written every two minutes, so a crash doesn't sign you out.
  setInterval(() => void eng.saveSessionCookies(), 120_000).unref();
  // Once a minute: is every space's link to its native hosts (1Password) still alive?
  setInterval(() => {
    for (const s of eng.bridgeStats()) if (s.open || s.errors) log(`ext:${s.spaceId}`, `native ports open ${s.open}, ${s.toHost} to host / ${s.fromHost} from host, ${s.errors} errors so far`);
  }, 60_000).unref();

  if (__E2E__ && arg('e2e-out')) {
    const { startControl } = await import('./e2e-control.ts');
    await startControl({
      out: path.resolve(arg('e2e-out')!),
      parent: Number(arg('e2e-parent')) || null,
      browser: b,
      engine: eng,
      shell: shellContents,
      overlay: ov,
      state,
      config,
      agents,
      menuItems: async (kind, id) => (await menus?.itemsFor(kind, id)) ?? [],
      askedMenu: () => askedMenu,
      setNetworks: (list) => {
        testNetworks = list;
        menus?.refresh();
      },
      setImportHome: (dir) => {
        testImportHome = dir;
      },
      openExternalUrl: (url, bypassRules) => handleExternalUrl(url, bypassRules),
      defaultBrowserStatus: () => readDefaultBrowserStatus(),
      quit: () => void quit(),
    });
  }
  log('app', 'ready');
}

// How session cookies are encrypted at rest: with a key the Mac's Keychain holds for this app.
// The test bundle never touches the Keychain (it runs as an unsigned Electron, and macOS would
// ask the person at the Mac for access); its cookies are test data.
function cookieCodec(): { encrypt(text: string): Buffer; decrypt(data: Buffer): string } {
  if (__E2E__) return { encrypt: (text) => Buffer.from(text, 'utf8'), decrypt: (data) => data.toString('utf8') };
  return { encrypt: (text) => safeStorage.encryptString(text), decrypt: (data) => safeStorage.decryptString(data) };
}

const YAML_FILES = [{ name: 'Bulkhead config', extensions: ['yaml', 'yml'] }];

// Export: the layout as a file, to move to another Mac or hand to a tech. It never holds
// cookies, storage or passwords, because the config never does.
async function exportConfig(b: Browser): Promise<void> {
  const w = liveWindow();
  if (!w || !config) return;
  const r = await dialog.showSaveDialog(w, { title: 'Export Config', defaultPath: 'bulkhead.config.yaml', filters: YAML_FILES });
  if (r.canceled || !r.filePath) return;
  try {
    config.exportTo(r.filePath);
    log('config', 'exported');
  } catch (e) {
    await dialog.showMessageBox(w, { type: 'error', message: "The config couldn't be exported.", detail: (e as Error).message });
  }
  void b;
}

// Import: merge another config into this one (only what isn't here yet), or replace this one.
async function importConfig(b: Browser): Promise<void> {
  const w = liveWindow();
  if (!w || !config) return;
  const pick = await dialog.showOpenDialog(w, { title: 'Import Config', properties: ['openFile'], filters: YAML_FILES });
  const file = pick.filePaths[0];
  if (pick.canceled || !file) return;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    await dialog.showMessageBox(w, { type: 'error', message: "That file couldn't be read.", detail: (e as Error).message });
    return;
  }
  const incoming = config.check(text);
  if (!incoming.config) {
    await dialog.showMessageBox(w, { type: 'error', message: "That file can't be used as a config.", detail: incoming.problem ?? '' });
    return;
  }
  const audit = inspectImportedConfig(incoming.config);
  const consent: { allowStoreExtensions: boolean; allowProxies: boolean; allowDownloads: boolean } = {
    allowStoreExtensions: false,
    allowProxies: false,
    allowDownloads: false,
  };
  if (audit.storeExtensions.length) {
    const list = audit.storeExtensions.map((e) => `• ${e.name} (${e.store_id})`).join('\n');
    const r = await dialog.showMessageBox(w, {
      type: 'warning',
      message: `Install ${audit.storeExtensions.length} Web Store ${audit.storeExtensions.length === 1 ? 'extension' : 'extensions'} from ${path.basename(file)}?`,
      detail: `Extensions run inside every Space. Only allow extensions you recognize:\n\n${list}`,
      buttons: ['Skip Extensions', 'Allow Extensions', 'Cancel Import'],
      defaultId: 0,
      cancelId: 2,
    });
    if (r.response === 2) return;
    consent.allowStoreExtensions = r.response === 1;
  }
  if (audit.proxies.length) {
    const list = audit.proxies.map((p) => `• ${p.spaceName}: ${p.proxy}`).join('\n');
    const r = await dialog.showMessageBox(w, {
      type: 'warning',
      message: `Apply ${audit.proxies.length} proxy ${audit.proxies.length === 1 ? 'setting' : 'settings'} from ${path.basename(file)}?`,
      detail: `Proxies route a Space\'s traffic through another server:\n\n${list}`,
      buttons: ['Skip Proxies', 'Allow Proxies', 'Cancel Import'],
      defaultId: 0,
      cancelId: 2,
    });
    if (r.response === 2) return;
    consent.allowProxies = r.response === 1;
  }
  if (audit.downloads.length) {
    const list = audit.downloads.map((d) => `• ${d.spaceName}: ${d.downloads}`).join('\n');
    const r = await dialog.showMessageBox(w, {
      type: 'warning',
      message: `Apply ${audit.downloads.length} custom download ${audit.downloads.length === 1 ? 'folder' : 'folders'} from ${path.basename(file)}?`,
      detail: `Downloads in these Spaces will save automatically to:\n\n${list}`,
      buttons: ['Skip Download Folders', 'Allow Download Folders', 'Cancel Import'],
      defaultId: 0,
      cancelId: 2,
    });
    if (r.response === 2) return;
    consent.allowDownloads = r.response === 1;
  }
  const safeIncoming = sanitizeImportedConfig(incoming.config, consent);
  const droppedLocal = audit.localPathExtensions.length
    ? ` (${audit.localPathExtensions.length} local path extension${audit.localPathExtensions.length === 1 ? '' : 's'} dropped for safety.)`
    : '';
  const n = safeIncoming.spaces.length;
  const choice = await dialog.showMessageBox(w, {
    type: 'question',
    message: `Import ${n} ${n === 1 ? 'space' : 'spaces'} from ${path.basename(file)}?`,
    detail: `Merge adds the spaces, templates, approved extensions and site rules you don\'t have yet and changes nothing you do have. Replace swaps your whole layout for the file\'s; your current layout is kept in the history folder. Sign-ins are never part of a config.${droppedLocal}`,
    buttons: ['Merge', 'Replace', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
  });
  if (choice.response === 2) return;
  if (choice.response === 1) {
    config.update(safeIncoming);
    config.flush();
  } else {
    const merged = mergeConfig(config.config, safeIncoming);
    const checked = validateConfig(merged.config);
    if (!checked.config) {
      const first = checked.issues.find((i) => i.level === 'error');
      await dialog.showMessageBox(w, { type: 'error', message: "The two configs can't be merged.", detail: first ? `${first.path}: ${first.message}` : '' });
      return;
    }
    config.update(checked.config);
    config.flush();
    log('config', `merged an imported file: ${merged.added.spaces} spaces, ${merged.added.templates} templates, ${merged.added.extensions} extensions, ${merged.added.rules} site rules added`);
  }
  b.configChanged();
}

// Spaces removed in an earlier session: delete what they stored, now that nothing has it open.
function purgeRemovedSpaces(userData: string): void {
  if (!state || !config) return;
  const live = new Set(config.config.spaces.map((s) => s.id));
  for (const id of state.data.purge) {
    if (live.has(id) || !/^[A-Za-z0-9._-]+$/.test(id)) continue;
    for (const name of [`space-${id}`, `space-${id.toLowerCase()}`]) fs.rmSync(path.join(userData, 'Partitions', name), { recursive: true, force: true });
    log('space', `deleted the stored data of removed space ${id}`);
  }
  if (state.data.purge.length) {
    state.data.purge = [];
    state.touch();
  }
}

// 1Password writes its host manifest into each browser's folder. If no browser on this Mac has
// one that allows the extension, write our own, pointing at the helper inside 1Password.app.
function ensureOnePasswordHost(ownHostDir: string, hostDirs: string[]): void {
  if (!config?.config.extensions?.some((x) => x.store_id === ONEPASSWORD_STORE_ID)) return;
  const origin = `chrome-extension://${ONEPASSWORD_STORE_ID}/`;
  const own = path.join(ownHostDir, `${ONEPASSWORD_HOST}.json`);
  fs.rmSync(own, { force: true }); // rewritten below only if no browser has one
  if (hasOnePasswordManifest(hostDirs, origin)) return log('extension', "1Password's helper found through a browser's host manifest");
  const helper = writeOnePasswordManifest(own, origin);
  log('extension', helper ? `no browser had a 1Password host manifest; wrote one pointing at ${helper}` : 'no 1Password helper found: is 1Password 8 installed, with its browser integration on?');
}

function restoredBounds(): { x?: number; y?: number; width: number; height: number } {
  const saved = state?.data.window;
  const fallback = { width: 1360, height: 900 };
  if (!saved || !(saved.width >= 400) || !(saved.height >= 300)) return fallback;
  if (saved.x === undefined || saved.y === undefined) return { width: saved.width, height: saved.height };
  // Only where a display still is: an unplugged monitor mustn't leave the window off screen.
  const visible = screen.getAllDisplays().some((d) => saved.x! < d.bounds.x + d.bounds.width - 80 && saved.x! + saved.width > d.bounds.x + 80 && saved.y! >= d.bounds.y - 10 && saved.y! < d.bounds.y + d.bounds.height - 80);
  return visible ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height } : { width: saved.width, height: saved.height };
}

// Quit: remember what's open, wipe incognito spaces, close every native host, then leave. The
// window stays until that's done, because pages are asked for their history first.
async function quit(): Promise<void> {
  if (quitting) return;
  quitting = true;
  log('app', 'quitting');
  try {
    const w = liveWindow();
    if (w && state && !w.isFullScreen()) state.data.window = { ...w.getNormalBounds(), maximized: w.isMaximized() };
    // Agents first: every connection ends and nothing listens before any page is put away.
    if (agents) await Promise.race([agents.close(), new Promise((r) => setTimeout(r, 3000))]);
    if (engine) await Promise.race([engine.saveSessionCookies(), new Promise((r) => setTimeout(r, 3000))]);
    if (browser) await Promise.race([browser.shutdown(), new Promise((r) => setTimeout(r, 5000))]);
    config?.close();
    state?.touch();
    state?.flush();
    if (silenceRegistered) {
      globalShortcut.unregister(SILENCE_HOTKEY);
      silenceRegistered = false;
    }
    if (dockGuard) {
      clearInterval(dockGuard);
      dockGuard = null;
    }
    overlay?.destroy();
    overlay = null;
    engine?.shutdown();
  } catch (e) {
    log('error', `while quitting: ${e instanceof Error ? e.stack : String(e)}`);
  }
  finished = true;
  log('app', 'quit');
  logger?.close();
  app.quit();
}

app.on('before-quit', (e) => {
  if (finished) return;
  e.preventDefault();
  void quit();
});
app.on('window-all-closed', () => {
  if (finished) app.quit();
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void quit());
