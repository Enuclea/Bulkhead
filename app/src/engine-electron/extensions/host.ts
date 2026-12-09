// One space's extensions: loading them into the space's session, the native-messaging bridge, the
// Chrome APIs Electron lacks (webNavigation, window focus), and the toolbar button with its popup.
//
// Electron loads extensions per session, so each open space runs its own instance of 1Password.
// Each instance connects to the 1Password app through the bridge and follows the app's single
// lock, the way several Chrome profiles do (decision D2, spike S1).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, webFrameMain, type Extension, type Session, type WebContents } from 'electron';
import type { ActionState, ExtensionHandle, ExtensionTabResult } from '../../engine/engine.ts';
import { NativeMessagingBridge, type Diag } from './bridge.ts';
import { optionsPageUrl, resolveExtensionUrl, toChromeTab } from './extension-urls.ts';
import { lockStateFromIconPath } from './onepassword.ts';
import { wireWebNavigation, type FrameLike, type NavDetails } from './web-navigation.ts';

type ActionLayer = { icon?: string; title?: string; badge?: string; badgeColor?: string; lock?: 'locked' | 'unlocked' };

type Loaded = {
  ext: Extension;
  origin: string;
  permissions: Set<string>;
  global: ActionLayer;
  tabs: Map<number, ActionLayer>;
  defaults: ActionLayer | null;
  workerSeen: boolean;
};

type TabLookups = ReturnType<typeof wireWebNavigation>;

type Options = {
  spaceId: string;
  session: Session;
  hostDirs: string[];
  log: (message: string, extra?: unknown) => void;
  changed: () => void;
  window: () => BrowserWindow | null;
  // Whether a popup may come forward and take the keyboard. Without it, always.
  takesKeyboard?: () => boolean;
  // Extension-initiated tab operations, always scoped strictly to this space's partition.
  openTab?: (req: { extensionId: string; url: string; active: boolean }) => Promise<ExtensionTabResult | null>;
  updateTab?: (req: { extensionId: string; tabId: number; url?: string; active?: boolean }) => Promise<ExtensionTabResult | null>;
  closeTab?: (req: { extensionId: string; tabId: number }) => Promise<boolean>;
  // Keeps chrome.windows focus state accurate when an extension popup gains/loses focus.
  onPopupFocus?: (focused: boolean) => void;
};

const MAX_ICON_BYTES = 512 * 1024;

function largestEntry(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  const sizes = Object.keys(v).map(Number).filter((n) => !Number.isNaN(n)).sort((a, b) => b - a);
  return sizes.length ? (v as Record<number, unknown>)[sizes[0]!] : undefined;
}

export class SpaceExtensions {
  readonly bridge: NativeMessagingBridge;
  private readonly opts: Options;
  private readonly loaded = new Map<string, Loaded>(); // by extension origin
  private readonly tabs = new Map<number, TabLookups>(); // webContents id (the extension's tabId)
  private readonly typed = new WeakSet<WebContents>();
  private readonly reported = new Set<string>();
  private popup: (BrowserWindow & { __extensionId?: string }) | null = null;
  private closed = false;

  constructor(opts: Options) {
    this.opts = opts;
    this.bridge = new NativeMessagingBridge({ dirs: opts.hostDirs, log: (message, extra) => opts.log(`bridge: ${message}`, extra) });
    this.bridge.on('diag', (d: Diag) => this.onDiag(d));
    this.bridge.on('change', () => opts.changed());
    const lookup = (fn: 'getFrame' | 'getAllFrames') => (d: { tabId?: number; frameId?: number } | null) => {
      const tab = d && typeof d.tabId === 'number' ? this.tabs.get(d.tabId) : undefined;
      return tab ? tab[fn](d) : null;
    };
    this.bridge.setQuery('webnav-getFrame', lookup('getFrame'));
    this.bridge.setQuery('webnav-getAllFrames', lookup('getAllFrames'));
    this.bridge.setQuery('runtime-openOptionsPage', async (_args, origin) => {
      const entry = this.loaded.get(origin);
      if (!entry) return { error: 'Extension is not loaded in this Space.' };
      const url = optionsPageUrl(entry.ext.manifest as Record<string, unknown>, entry.origin);
      if (!url) return { error: 'This extension does not declare an options page.' };
      if (!this.opts.openTab) return { error: 'Unable to open options page.' };
      if (this.popup && !this.popup.isDestroyed() && this.popup.__extensionId === entry.ext.id) this.closePopup();
      const tab = await this.opts.openTab({ extensionId: entry.ext.id, url, active: true });
      return tab ? { ok: true, tab: toChromeTab(tab) } : { error: 'Could not open options page.' };
    });
    this.bridge.setQuery('tabs-create', async (args: { url?: unknown; active?: unknown } | null, origin) => {
      const entry = this.loaded.get(origin);
      if (!entry || !this.opts.openTab) return { error: 'Unable to create tab.' };
      let url = '';
      if (args && args.url !== undefined && args.url !== null && args.url !== '') {
        const resolved = resolveExtensionUrl(args.url, entry.origin);
        if (!resolved) return { error: 'Disallowed URL for extension tab.' };
        url = resolved;
      }
      const active = args?.active !== false;
      if (active && this.popup && !this.popup.isDestroyed() && this.popup.__extensionId === entry.ext.id) this.closePopup();
      const tab = await this.opts.openTab({ extensionId: entry.ext.id, url, active });
      return tab ? { tab: toChromeTab(tab) } : { error: 'Could not create tab.' };
    });
    this.bridge.setQuery('tabs-update', async (args: { tabId?: unknown; url?: unknown; active?: unknown } | null, origin) => {
      const entry = this.loaded.get(origin);
      if (!entry || !this.opts.updateTab) return { error: 'Unable to update tab.' };
      const tabId = typeof args?.tabId === 'number' && Number.isInteger(args.tabId) ? args.tabId : -1;
      if (tabId <= 0) return { error: 'Invalid tabId.' };
      let url: string | undefined;
      if (args && args.url !== undefined) {
        const resolved = resolveExtensionUrl(args.url, entry.origin);
        if (!resolved) return { error: 'Disallowed URL for extension tab.' };
        url = resolved;
      }
      const active = typeof args?.active === 'boolean' ? args.active : undefined;
      const tab = await this.opts.updateTab({ extensionId: entry.ext.id, tabId, url, active });
      return tab ? { tab: toChromeTab(tab) } : { error: 'Tab not found in this Space.' };
    });
    this.bridge.setQuery('tabs-remove', async (args: { tabIds?: unknown } | null, origin) => {
      const entry = this.loaded.get(origin);
      if (!entry || !this.opts.closeTab) return { error: 'Unable to close tab.' };
      const raw = args?.tabIds;
      const ids = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];
      for (const id of ids) {
        if (typeof id === 'number' && Number.isInteger(id) && id > 0) {
          await this.opts.closeTab({ extensionId: entry.ext.id, tabId: id });
        }
      }
      return { ok: true };
    });
    this.bridge.setQuery('windows-create', async (args: { url?: unknown; focused?: unknown; type?: unknown } | null, origin) => {
      const entry = this.loaded.get(origin);
      if (!entry || !this.opts.openTab) return { error: 'Unable to create window.' };
      const rawUrls = args?.url === undefined ? [] : Array.isArray(args.url) ? args.url : [args.url];
      const tabs = [];
      let first = true;
      for (const raw of rawUrls) {
        const resolved = resolveExtensionUrl(raw, entry.origin);
        if (!resolved) continue;
        const active = first && args?.focused !== false;
        first = false;
        if (active && this.popup && !this.popup.isDestroyed() && this.popup.__extensionId === entry.ext.id) this.closePopup();
        const tab = await this.opts.openTab({ extensionId: entry.ext.id, url: resolved, active });
        if (tab) tabs.push(toChromeTab(tab));
      }
      return {
        window: {
          id: 1,
          focused: args?.focused !== false,
          top: 0,
          left: 0,
          width: 1280,
          height: 800,
          incognito: false,
          type: typeof args?.type === 'string' ? args.type : 'normal',
          state: 'normal',
          alwaysOnTop: false,
          tabs,
        },
      };
    });

    opts.session.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
      if (this.closed) return;
      if (runningStatus === 'starting' || runningStatus === 'running') {
        const worker = opts.session.serviceWorkers.getWorkerFromVersionID(versionId);
        if (worker) {
          for (const l of this.loaded.values()) if (worker.scope.startsWith(l.origin)) l.workerSeen = true;
          this.bridge.attachWorker(worker);
        }
      }
      this.bridge.setWorkerStatus(versionId, runningStatus);
    });
  }

  async load(dir: string): Promise<ExtensionHandle> {
    const ses = this.opts.session;
    const ext = await ses.extensions.loadExtension(dir, { allowFileAccess: false });
    const rawPerms: string[] = [
      ...(Array.isArray(ext.manifest?.permissions) ? ext.manifest.permissions : []),
      ...(Array.isArray(ext.manifest?.optional_permissions) ? ext.manifest.optional_permissions : []),
    ].filter((x): x is string => typeof x === "string");
    const entry: Loaded = { ext, origin: `chrome-extension://${ext.id}/`, permissions: new Set(rawPerms), global: {}, tabs: new Map(), defaults: null, workerSeen: false };
    this.loaded.set(entry.origin, entry);
    // The background worker normally starts by itself on load. If it isn't running a few seconds
    // later (it never started, or a stop meant for an earlier copy of the extension caught it),
    // start it: an extension like 1Password is no use with its worker down.
    const background = (ext.manifest as { background?: { service_worker?: string } }).background;
    if (background?.service_worker) {
      for (const delay of [3000, 9000]) {
        setTimeout(() => {
          if (this.closed || this.loaded.get(entry.origin) !== entry || this.workerRunning(entry.origin)) return;
          ses.serviceWorkers
            .startWorkerForScope(ext.url)
            .then((worker) => this.bridge.attachWorker(worker))
            .catch((e: Error) => this.opts.log(`${ext.name}: background worker did not start: ${e.message}`));
        }, delay).unref();
      }
    }
    this.opts.changed();
    return { id: ext.id, name: ext.name, version: ext.version };
  }

  private workerRunning(origin: string): boolean {
    try {
      return Object.values(this.opts.session.serviceWorkers.getAllRunning()).some((w) => w.scope.startsWith(origin));
    } catch {
      return false;
    }
  }

  // Resolves once none of these extensions has a worker still running. Chromium stops a removed
  // extension's worker a moment after the removal; loading the extension again before that would
  // let the late stop take down the new worker.
  private async stopped(origins: string[]): Promise<void> {
    for (let i = 0; i < 40 && origins.some((o) => this.workerRunning(o)); i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 150));
  }

  // Unloads one extension: its popup and native ports close now, and this resolves when its
  // worker has gone, so a load that follows starts clean.
  async unload(extensionId: string): Promise<void> {
    const origins: string[] = [];
    for (const [origin, l] of this.loaded) {
      if (l.ext.id !== extensionId) continue;
      if (this.popup && !this.popup.isDestroyed() && this.popup.__extensionId === extensionId) this.closePopup();
      this.bridge.closeOrigin(origin);
      try {
        this.opts.session.extensions.removeExtension(extensionId);
      } catch {}
      this.loaded.delete(origin);
      origins.push(origin);
    }
    this.opts.changed();
    if (origins.length && !this.closed) await this.stopped(origins);
  }

  // Grant an extension only permissions explicitly declared in its manifest.json; never
  // auto-grant camera/mic/geolocation/USB/HID/serial or openExternal.
  allowsPermission(origin: string, electronPermission: string): boolean {
    const norm = origin.endsWith("/") ? origin : `${origin}/`;
    const entry = this.loaded.get(norm);
    if (!entry) return false;
    const map: Record<string, string> = {
      "clipboard-read": "clipboardRead",
      "clipboard-sanitized-write": "clipboardWrite",
      notifications: "notifications",
      "idle-detection": "idle",
    };
    const required = map[electronPermission];
    if (!required) return false;
    return entry.permissions.has(required);
  }

  async unloadAll(): Promise<void> {
    const origins = [...this.loaded.keys()];
    this.closePopup();
    this.bridge.closeAll();
    for (const l of this.loaded.values()) {
      this.bridge.closeOrigin(l.origin);
      try {
        this.opts.session.extensions.removeExtension(l.ext.id);
      } catch {}
    }
    this.loaded.clear();
    this.opts.changed();
    if (origins.length && !this.closed) await this.stopped(origins);
  }

  dispose(): void {
    this.closed = true;
    void this.unloadAll();
  }

  /* ---------- tabs: webNavigation and frame lookups ---------- */

  // A page in this space (a tab, an app, or a window a page opened): send its navigations to the
  // extensions and answer frame lookups for it. A sign-in popup is a tab to 1Password too.
  registerTab(wc: WebContents): void {
    if (this.tabs.has(wc.id)) return;
    const id = wc.id;
    const nav = wireWebNavigation(wc as unknown as Parameters<typeof wireWebNavigation>[0], {
      fromId: (processId, routingId) => webFrameMain.fromId(processId, routingId) as unknown as FrameLike | undefined,
      typedNext: () => this.typed.delete(wc),
      emit: (event, details) => this.sendWebNavigation(event, details),
    });
    this.tabs.set(id, nav);
    wc.once('destroyed', () => {
      this.tabs.delete(id);
      for (const l of this.loaded.values()) l.tabs.delete(id);
    });
  }

  // The next main-frame load of this page was typed in the address bar.
  noteTyped(wc: WebContents): void {
    this.typed.add(wc);
  }

  // A page opened another page (a link in a new tab, or a popup).
  noteOpened(source: WebContents, child: WebContents, url: string): void {
    this.sendWebNavigation('onCreatedNavigationTarget', { sourceTabId: source.id, sourceProcessId: source.mainFrame.processId, sourceFrameId: 0, tabId: child.id, url, timeStamp: Date.now() });
  }

  private sendWebNavigation(event: string, details: NavDetails): void {
    if (this.loaded.size) this.bridge.broadcast({ type: 'webnav', event, details });
  }

  // Chrome's windows.onFocusChanged: the window's id when the browser gains focus, -1 when it
  // loses it. 1Password rechecks the app's lock on these.
  focusChanged(windowId: number): void {
    if (this.loaded.size) this.bridge.broadcast({ type: 'window-focus', windowId });
  }

  /* ---------- toolbar button (chrome.action) ---------- */

  private onDiag(d: Diag): void {
    const entry = this.loaded.get(d.origin);
    if (d.kind === 'polyfill') {
      const r = d.result as { installed?: boolean; reason?: string } | undefined;
      const key = `polyfill:${d.origin}:${d.context}:${Boolean(r?.installed)}`;
      if (!this.reported.has(key)) {
        this.reported.add(key);
        this.opts.log(`${entry?.ext.name ?? d.origin}: native messaging ${r?.installed ? 'ready' : `NOT available (${r?.reason ?? 'unknown'})`} in its ${d.context}`);
      }
      // A focus report once the worker is up, so it starts with the right idea of the window.
      if (d.context === 'service-worker' && r?.installed) setTimeout(() => this.focusChanged(BrowserWindow.getFocusedWindow() ? 1 : -1), 500).unref();
    } else if (d.kind === 'action' && entry) {
      this.onAction(entry, d);
    } else if (d.kind === 'stub-call') {
      const key = `stub:${String(d.api)}`;
      if (!this.reported.has(key)) {
        this.reported.add(key);
        this.opts.log(`${entry?.ext.name ?? d.origin} used chrome.${String(d.api)} (a stand-in here: it does nothing)`);
      }
    } else if (d.kind === 'error' || d.kind === 'unhandledrejection') {
      const key = `err:${String(d.message).slice(0, 80)}`;
      if (!this.reported.has(key) && this.reported.size < 200) {
        this.reported.add(key);
        this.opts.log(`${entry?.ext.name ?? d.origin} ${d.kind} in its ${d.context}: ${String(d.message).slice(0, 300)}`);
      }
    }
  }

  // An icon path from the manifest or setIcon, read from inside the extension folder only.
  private iconFile(entry: Loaded, rel: unknown): string | null {
    if (typeof rel !== 'string') return null;
    const root = path.resolve(entry.ext.path);
    const file = path.resolve(root, rel.replace(/^\//, ''));
    if (!file.startsWith(root + path.sep) || !/\.png$/i.test(file)) return null;
    try {
      const buf = fs.readFileSync(file);
      return buf.length <= MAX_ICON_BYTES ? `data:image/png;base64,${buf.toString('base64')}` : null;
    } catch {
      return null;
    }
  }

  private defaults(entry: Loaded): ActionLayer {
    if (entry.defaults) return entry.defaults;
    const m = entry.ext.manifest as { action?: Record<string, unknown>; browser_action?: Record<string, unknown>; icons?: unknown };
    const a = m.action ?? m.browser_action ?? {};
    const iconPath = largestEntry(a.default_icon) ?? largestEntry(m.icons);
    return (entry.defaults = { icon: this.iconFile(entry, iconPath) ?? undefined, title: typeof a.default_title === 'string' ? a.default_title : entry.ext.name, badge: '', badgeColor: '' });
  }

  private onAction(entry: Loaded, d: Diag): void {
    const tabId = Number.isInteger(d.tabId) ? (d.tabId as number) : null;
    let target = entry.global;
    if (tabId !== null) {
      if (!entry.tabs.has(tabId)) entry.tabs.set(tabId, {});
      target = entry.tabs.get(tabId)!;
    }
    if (d.op === 'icon') {
      let icon: string | null = null;
      if (typeof d.png === 'string' && d.png.startsWith('data:image/png;base64,') && d.png.length <= MAX_ICON_BYTES) icon = d.png;
      else if (d.path) icon = this.iconFile(entry, d.path);
      const lock = lockStateFromIconPath(d.path);
      if (lock && lock !== target.lock) {
        target.lock = lock;
        // The shared lock: every open space logs this within moments of the app locking or unlocking.
        if (tabId === null) this.opts.log(`${entry.ext.name} shows ${lock.toUpperCase()}`);
      }
      if (icon) target.icon = icon;
    } else if (d.op === 'badge') {
      target.badge = String(d.text ?? '').slice(0, 8);
    } else if (d.op === 'badgeColor') {
      target.badgeColor = String(d.color ?? '').slice(0, 40);
    } else if (d.op === 'title') {
      target.title = String(d.title ?? '').slice(0, 120);
    }
    this.opts.changed();
  }

  // What the toolbar shows: manifest defaults, then extension-wide values, then the values for the
  // tab on screen (Electron uses the WebContents id as the tab id).
  actions(active: WebContents | null): ActionState[] {
    const out: ActionState[] = [];
    for (const entry of this.loaded.values()) {
      const m = entry.ext.manifest as { action?: { default_popup?: string }; browser_action?: { default_popup?: string } };
      const tab = active && !active.isDestroyed() ? entry.tabs.get(active.id) : undefined;
      const merged: ActionLayer = { ...this.defaults(entry) };
      for (const layer of [entry.global, tab ?? {}]) for (const [k, v] of Object.entries(layer)) if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
      out.push({
        extensionId: entry.ext.id,
        name: entry.ext.name,
        title: merged.title || entry.ext.name,
        icon: merged.icon ?? null,
        badge: merged.badge ?? '',
        badgeColor: merged.badgeColor ?? '',
        hasPopup: Boolean(m.action?.default_popup ?? m.browser_action?.default_popup),
        hasOptions: Boolean(optionsPageUrl(entry.ext.manifest as Record<string, unknown>, entry.origin)),
        lock: merged.lock ?? null,
      });
    }
    return out;
  }

  // For tests and the log: a short fingerprint of each action's icon.
  static iconId(icon: string | null): string | null {
    return icon ? crypto.createHash('sha1').update(icon).digest('hex').slice(0, 8) : null;
  }

  openOptionsPage(extensionId: string): boolean {
    const entry = [...this.loaded.values()].find((l) => l.ext.id === extensionId);
    if (!entry || !this.opts.openTab) return false;
    const url = optionsPageUrl(entry.ext.manifest as Record<string, unknown>, entry.origin);
    if (!url) return false;
    if (this.popup && !this.popup.isDestroyed() && this.popup.__extensionId === extensionId) this.closePopup();
    void this.opts.openTab({ extensionId: entry.ext.id, url, active: true });
    return true;
  }

  // Returns the live lock state reported by any loaded extension (used by Privacy Lock).
  lockStates(): { extensionId: string; name: string; lock: 'locked' | 'unlocked' | null }[] {
    return [...this.loaded.values()].map((l) => ({
      extensionId: l.ext.id,
      name: l.ext.name,
      lock: l.global.lock ?? null,
    }));
  }

  closePopup(): void {
    if (this.popup && !this.popup.isDestroyed()) this.popup.close();
    this.popup = null;
  }

  // Like Chrome's extension popup: anchored under the toolbar button, sized to its content (at most
  // 800×600). It closes when you click back into the browser or press Escape, not on any loss of
  // focus, so the Touch ID prompt from the 1Password app doesn't dismiss it.
  openPopup(extensionId: string, anchor: { right: number; bottom: number }): void {
    const toggledSame = this.popup && !this.popup.isDestroyed() && this.popup.__extensionId === extensionId;
    this.closePopup();
    if (toggledSame) return;
    const entry = [...this.loaded.values()].find((l) => l.ext.id === extensionId);
    const win = this.opts.window();
    if (!entry || !win || win.isDestroyed()) return;
    const m = entry.ext.manifest as { action?: { default_popup?: string }; browser_action?: { default_popup?: string } };
    const page = m.action?.default_popup ?? m.browser_action?.default_popup;
    if (!page) return;
    const content = win.getContentBounds();
    const place = (w: number, h: number) => ({ x: Math.round(content.x + Math.max(8, anchor.right - w)), y: Math.round(content.y + anchor.bottom + 4), width: w, height: h });
    const popup: BrowserWindow & { __extensionId?: string } = new BrowserWindow({
      ...place(360, 480),
      parent: win,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: true,
      webPreferences: { session: this.opts.session, sandbox: true, contextIsolation: true, enablePreferredSizeMode: true },
    });
    popup.__extensionId = extensionId;
    this.popup = popup;
    popup.webContents.on('preferred-size-changed', (_e, size) => {
      if (!popup.isDestroyed()) popup.setBounds(place(Math.min(800, Math.max(25, size.width)), Math.min(600, Math.max(25, size.height))));
    });
    popup.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') this.closePopup();
    });
    // Links and target="_blank" / window.open calls from inside the extension popup (e.g.
    // 1Password Settings or "Open & Fill") open as a real tab in this space's partition.
    popup.webContents.setWindowOpenHandler(({ url }) => {
      const resolved = resolveExtensionUrl(url, entry.origin);
      if (resolved && this.opts.openTab) {
        this.closePopup();
        void this.opts.openTab({ extensionId: entry.ext.id, url: resolved, active: true });
      }
      return { action: 'deny' };
    });
    popup.on('focus', () => this.opts.onPopupFocus?.(true));
    popup.on('blur', () => this.opts.onPopupFocus?.(false));
    popup.once('ready-to-show', () => ((this.opts.takesKeyboard?.() ?? true) ? popup.show() : popup.showInactive()));
    popup.on('closed', () => {
      if (this.popup === popup) this.popup = null;
      this.opts.onPopupFocus?.(false);
    });
    void popup.loadURL(`${entry.ext.url}${String(page).replace(/^\//, '')}`);
  }
}
