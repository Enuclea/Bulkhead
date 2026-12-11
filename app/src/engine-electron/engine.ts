// The engine adapter for Electron: partitions, views, the lifecycle mechanisms and extensions.
// Everything Electron-specific about web content lives in this folder, behind src/engine/engine.ts.
//
// To change the Electron distribution (castlabs' ECS for Widevine, decision D13), change the
// `electron` dependency in package.json; see distribution.ts for the one runtime hook it needs.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BaseWindow, BrowserWindow, WebContentsView, screen as electronScreen, desktopCapturer, ipcMain, nativeImage, net, session, webFrameMain, type Certificate, type DownloadItem, type Session, type WebContents, type WebFrameMain } from 'electron';
import type { ActionState, ContextMenuInfo, DebugChannel, DownloadState, Engine, EngineDownload, EngineEvents, EngineView, ExtensionHandle, GuardStop, NavState, PageFacts, Partition, PartitionOptions, Rect, SessionItems, SignInRequest, SleepSnapshot, ViewEvents, ViewGuard } from '../engine/engine.ts';
import { hostOf, isAllowedUrl } from '../core/address.ts';
import { mayVisit, siteAllowed } from '../core/sites.ts';
import { evaluateSiteFenceRequest } from '../core/site-fence.ts';
import { clampBadge, TrailingBadgeLimiter } from '../core/counts.ts';
import { clampVolume, isMediaAction, sanitizeReport, TrailingMediaLimiter, type MediaAction, type MediaReport } from '../core/media.ts';
import { errorName, isPrivateCertServer, maySetAside, secureServerOf, serverOf } from '../core/certificates.ts';
import { formatPopupTitle, sanitizePopupOptions } from '../core/popups.ts';
import { HintMemory, hintValues, takesHints, withHints } from '../core/client-hints.ts';
import { withoutHints } from '../core/user-agent.ts';
import { afterEmit } from './after-emit.ts';
import { routeFrames } from './extensions/bridge.ts';
import { SpaceExtensions } from './extensions/host.ts';
import { extensionOrigin } from './extensions/bridge.ts';
import * as life from './lifecycle.ts';
import { cookieFile, restoreSessionCookies, saveSessionCookies, type CookieCodec } from './session-cookies.ts';

export type PermissionPort = {
  // A remembered answer for this space and origin, or null if there is none.
  check(spaceId: string, origin: string, permission: string): boolean | null;
  // Asks the user. Resolves true to allow.
  request(spaceId: string, origin: string, permission: string): Promise<boolean>;
  // Cancels any open native permission sheets for this space/partition without remembering an answer.
  cancel?(spaceId: string): void;
};

export type ElectronEngineOptions = {
  window: () => BrowserWindow | null;
  preloads: { tab: string; extension: string };
  // Folders searched for native-messaging host manifests, ours first.
  hostDirs: string[];
  log: (source: string, message: string, extra?: unknown) => void;
  permissions: PermissionPort;
  // A page asked to stay when you navigated away or reloaded. True to leave anyway.
  confirmLeave: () => boolean;
  // Where each space's session cookies are kept across a restart, and how they're encrypted.
  sessionCookies: { dir: string; codec: CookieCodec } | null;
  // How far a page's corners are rounded, in points (core/frame.ts). Without it they're square.
  pageRadius?: number;
  // Whether the app may take the keyboard and come forward right now. Without it, always. A test
  // run says no, so that it never takes the keys of whoever is at the Mac.
  takesKeyboard?: () => boolean;
  // How long a question from a page in an agent's hands waits for the agent's answer. A test
  // run makes it short.
  dialogWaitMs?: number;
  // The user agent that names Bulkhead, and which pages are told it instead of Chrome's
  // (core/user-agent.ts). Without it every page is told Chrome's.
  ownName?: { userAgent: string; to: (url: string) => boolean };
  // Called whenever arrange() attaches or updates native child views in the main window so
  // main-owned topmost overlays (notices, site prompts) stay strictly above page WebContentsViews.
  onArranged?: () => void;
};

// What the engine keeps about one tab's page load in flight, to name Bulkhead to the right pages.
type Naming = {
  // The Referer the load went out with, to carry over if the load has to be started again.
  referrer: string | null;
  // It was redirected in a way that keeps its method and body (307, 308), so it can't be started
  // again as a plain load.
  keepsBody: boolean;
  // A redirect was stopped and is being started again as a load of its own.
  restarting: boolean;
};

// A request for a user name and password that is waiting for its answer.
type PendingSignIn = {
  // The same server asking for the same thing: one answer serves every request with this key.
  key: string;
  host: string;
  realm: string;
  proxy: boolean;
  insecure: boolean;
  // It is the page itself being loaded that needs the answer, not something inside a page.
  forMain: boolean;
  callback: (user?: string, password?: string) => void;
};

type InternalFetchEntry = {
  view: ElectronView;
  fallbackSites: readonly string[] | null;
};

type PartitionRecord = Partition & {
  session: Session;
  options: PartitionOptions;
  extensions: SpaceExtensions;
  // Which details about the browser each site has asked to be sent (core/client-hints.ts).
  hints: HintMemory;
  // Certificates accepted here although they can't be checked: server → the one certificate.
  trusted: Map<string, string>;
  // The servers a page has actually been let through to on such a certificate, this session.
  overridden: Set<string>;
  // Whether a host only allows connections that can be checked, as far as it's been asked.
  strict: Map<string, boolean>;
  // Uploads in flight, by request.
  uploading: Map<number, ElectronView>;
  // In-flight browser-internal session.fetch owners keyed by initial URL (FIFO) and bound by
  // Chromium request ID across redirect hops so un-warped favicons never trigger H6 while
  // site-fenced views' favicons stay strictly inside their owning guard's sites.
  internalFetches: Map<string, InternalFetchEntry[]>;
  internalFetchById: Map<number, InternalFetchEntry>;
  // Resolves when the partition may load pages: after an incognito wipe and proxy setup.
  ready: Promise<void>;
};

// Granted without asking: they can't reach your data or devices.
const ALWAYS = new Set(['fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write', 'mediaKeySystem', 'background-sync', 'speaker-selection']);
const NEVER = new Set(['unknown']);

// A request counts as an upload when it sends a file, a blob, or a body this large.
const UPLOAD_BYTES = 256 * 1024;
const UPLOAD_METHODS = new Set(['POST', 'PUT', 'PATCH']);
// Only the kinds of request a page uploads with: a form (a frame load) or a script's request
// (`xhr`, which covers fetch too). Images, scripts, styles and fonts aren't watched.
const UPLOAD_FILTER = { urls: ['<all_urls>'], types: ['mainFrame', 'subFrame', 'xhr'] as ('mainFrame' | 'subFrame' | 'xhr')[] };

const originOf = (url: string | undefined | null): string => {
  try {
    return new URL(String(url)).origin;
  } catch {
    return '';
  }
};

const headerOf = (headers: Record<string, string[]> | undefined, name: string): string | null => {
  if (!headers) return null;
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return headers[k]!.join(', ');
  return null;
};

const roundRect = (r: Rect): Rect => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.max(0, Math.round(r.width)), height: Math.max(0, Math.round(r.height)) });

/* ---------- a page in an agent's hands ---------- */

// Guarded request types for held pages live in core/site-fence.ts.

// Where a held page may go. A data: page inside a frame is the embedding page's own writing, and
// what it asks for is still checked; as a page of its own it is nothing an agent needs.
const mayGo = (guard: ViewGuard, url: string, mainFrame: boolean): boolean => {
  if (mainFrame && /^(?:blob|data|filesystem):/i.test(url)) return false;
  return /^data:/i.test(url) ? !mainFrame : mayVisit(guard.sites, url);
};
// A guard with no list of sites: anywhere on the web, and nowhere else.
const ON_THE_WEB: ViewGuard = { sites: null };
// Whether a frame's address is off the web: in practice an extension's own page, which is the
// one thing off the web that a web page can have in a frame. Chromium's own page for a frame
// that failed to load isn't counted; there is nothing in it.
const offWeb = (url: string): boolean => Boolean(url) && !/^chrome-error:/i.test(url) && !mayGo(ON_THE_WEB, url, false);

// A held page that isn't shown is set aside: put in a window of its own that is never shown.
// It can't be seen or clicked there, it is no part of your window, and it keeps drawing: a view
// that lies wholly outside its window is hidden by Electron and drawn about once a second, one
// that lies inside a window is drawn in full even when that window is never on the screen
// (measured; see the notes on the agent bridge in docs/architecture.md).
//
// How long a question from a held page (confirm(), a page asking to be left) waits for the agent
// to answer it before it is answered no.
const DIALOG_WAIT_MS = 60_000;

// What Electron tells its own page object when a page calls alert() or confirm(), and how the
// answer goes back. Not part of Electron's documented surface (see ownDialogs).
type DialogInfo = { dialogType?: string; messageText?: string };
type DialogAnswer = (ok: boolean, text: string) => void;
type DialogListener = (info: DialogInfo, answer: DialogAnswer) => void;

// What covers a page while only an agent may drive it: a page of its own that takes your clicks
// and keys and does nothing with them. No scripts, nothing loaded from anywhere, nothing to talk
// to. Input sent over the debugging channel never passes through it. Proven in spike S3.
const SHIELD_PARTITION = 'bulkhead-shield';
const SHIELD_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(
  `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;height:100%;background:transparent;cursor:not-allowed}</style>`,
)}`;

// A page's debugging channel: the page's one debugger attachment, for as long as it lasts.
class ElectronChannel implements DebugChannel {
  closed = false;
  // Whoever has the channel asked to be told what the page does (Page.enable): they hear of a
  // question the page asks, and can answer it.
  hearsPage = false;
  // The engine is holding the page's Page domain switched on for a reason of its own (see
  // keepChooser). Whoever has the channel can't switch it off meanwhile, and hears what the
  // domain reports only if they asked to. `pageOurs` says the engine has switched it on at
  // some point on this channel, so it may be on without anyone having asked.
  private pageKept = false;
  private pageOurs = false;
  private readonly wc: WebContents;
  private readonly ended: (channel: ElectronChannel) => void;
  private readonly events = new Set<(method: string, params: unknown, session: string | undefined) => void>();
  private readonly closers = new Set<(reason: string) => void>();
  private readonly onMessage = (_e: unknown, method: string, params: unknown, sessionId?: string): void => {
    // The page's own reports are for whoever asked for them, and the engine may have the domain
    // on without anyone having asked. (A screencast's frames are asked for by starting one, and
    // come whether the domain is on or not.)
    if (!sessionId && this.pageOurs && !this.hearsPage && method.startsWith('Page.') && !method.startsWith('Page.screencast')) return;
    for (const l of [...this.events]) {
      try {
        l(method, params, sessionId || undefined);
      } catch (e) {
        console.error(e);
      }
    }
  };
  private readonly onDetach = (_e: unknown, reason: string): void => this.end(reason || 'detached');

  constructor(wc: WebContents, ended: (channel: ElectronChannel) => void) {
    this.wc = wc;
    this.ended = ended;
    wc.debugger.on('message', this.onMessage);
    wc.debugger.on('detach', this.onDetach);
  }

  send(method: string, params?: Record<string, unknown>, session?: string): Promise<unknown> {
    if (this.closed || this.wc.isDestroyed()) return Promise.reject(new Error('the page is no longer available'));
    if (!session && method === 'Page.enable') this.hearsPage = true;
    else if (!session && method === 'Page.disable') {
      this.hearsPage = false;
      // Switching the domain off would take with it what the engine set through it (measured:
      // the file chooser comes back, and stays back when the domain is switched on again). So
      // it is answered as done, and from here on the caller hears nothing of the page.
      if (this.pageKept) return Promise.resolve({});
    }
    return this.wc.debugger.sendCommand(method, params ?? {}, session);
  }

  // Keeps a file field's chooser off the screen, or lets it be again. Chromium's switch for it
  // only works while the Page domain is on (measured), so the engine switches that on itself
  // and holds it on for as long as the switch is.
  async keepChooser(on: boolean): Promise<void> {
    if (this.closed || this.wc.isDestroyed()) return;
    if (on) {
      // Said before anything is sent: a request to switch the domain off that arrives while
      // this is on its way must not be passed on.
      this.pageKept = true;
      this.pageOurs = true;
      await this.wc.debugger.sendCommand('Page.enable', {});
    }
    await this.wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: on });
    if (!on) this.pageKept = false;
  }

  onEvent(listener: (method: string, params: unknown, session: string | undefined) => void): void {
    this.events.add(listener);
  }

  onClosed(listener: (reason: string) => void): void {
    this.closers.add(listener);
  }

  close(): void {
    this.end('closed');
  }

  // Ends it, once. The debugger is detached first, which drops whatever was on its way to the
  // page; only then is anyone told.
  end(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.events.clear();
    if (!this.wc.isDestroyed()) {
      this.wc.debugger.off('message', this.onMessage);
      this.wc.debugger.off('detach', this.onDetach);
      try {
        if (this.wc.debugger.isAttached()) this.wc.debugger.detach();
      } catch {}
    }
    this.ended(this);
    for (const l of [...this.closers]) {
      try {
        l(reason);
      } catch (e) {
        console.error(e);
      }
    }
    this.closers.clear();
  }
}

class ElectronView implements EngineView {
  readonly id: number;
  readonly partition: Partition;
  readonly view: WebContentsView;
  readonly wc: WebContents;
  // In your window; or set aside, in the window that is never shown (a held page that isn't shown).
  shown = false;
  aside = false;
  // A close is in progress that lets the page object; the generic leave-page prompt stays out of it.
  asking = false;
  // Set during forced security reloads (H4 Return, H5 Take Control) so beforeunload cannot prompt or cancel.
  forceUnload = false;
  pendingSession: SessionItems | null = null;
  // The last mouse press on the page, to know what was held when a link asked for a new tab.
  lastClick: { at: number; meta: boolean; shift: boolean } | null = null;
  capturing = false;
  // Live camera, microphone and screen-share tracks, by frame: a call is often in a frame
  // embedded from another site.
  readonly captureFrames = new Map<number, number>();
  // A frame was allowed the camera or microphone and no frame has reported a live track yet.
  // Until one does, the grant itself counts as "in a call": the weaker signal, on the safe side.
  captureGranted = false;
  downloads = 0;
  uploads = 0;
  // Per-view rate limiters: 10/s badge coalescer, 20/s media-session coalescer, 10/s notified bucket.
  readonly badgeLimiter: TrailingBadgeLimiter;
  readonly mediaLimiter: TrailingMediaLimiter;
  readonly rate = { notified: { tokens: 10, at: 0 } };
  // Current global volume scalar applied to HTMLMediaElements in this view's frames (0..1).
  volume = 1;
  // Last frameTreeNodeId that owns active media (prefers top frame; subframe only when really audible).
  mediaFrameId: number | null = null;
  topMedia: MediaReport | null = null;
  subMedia: { frameId: number; report: MediaReport } | null = null;
  subPending: { frameId: number; report: MediaReport } | null = null;
  // How many times a page load here was stopped at a redirect and started again under the other
  // user agent (see introduce).
  restarts = 0;
  // The address of the page load in flight, redirects followed. Null when none is.
  mainLoad: string | null = null;
  // Requests for a user name and password waiting for an answer. The first is the one shown.
  signIns: PendingSignIn[] = [];
  // Where the view is shown in the window, or null while it isn't.
  bounds: Rect | null = null;
  // In an agent's hands (see Engine.guard, hold, shield).
  guard: ViewGuard | null = null;
  held: { width: number; height: number } | null = null;
  shielded = false;
  // Whether the page's file choosers are being kept off the screen (see Engine.keepChooser),
  // and the last change to that, so that changes are made one after another.
  chooserKept = false;
  chooserTurn: Promise<void> = Promise.resolve();
  // Done once what was in the page as it came into an agent's hands, and isn't on the web, has
  // been emptied (see Engine.emptyOffWeb). No agent is given a channel to the page before.
  cleared: Promise<void> = Promise.resolve();
  // The page that covers this one while it's shielded, and whether it's in the window.
  cover: WebContentsView | null = null;
  coverShown = false;
  // The debugging channel an agent has open, and the page's id in that protocol once read.
  channel: ElectronChannel | null = null;
  targetId: string | null = null;
  // A question the page asked while only an agent could answer it, still waiting.
  dialog: { answer: DialogAnswer; kind: string; timer: ReturnType<typeof setTimeout> } | null = null;
  // Uses of the page's debugger, one after another: a page has one debugger.
  debugging: Promise<void> = Promise.resolve();
  // Windows of their own that this page (or one of those windows) opened and that are still open.
  readonly windows = new Set<BrowserWindow>();
  private interacted = false;
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  private readonly rec: PartitionRecord;
  private readonly mayFocus: () => boolean;

  constructor(rec: PartitionRecord, view: WebContentsView, mayFocus: () => boolean) {
    this.mayFocus = mayFocus;
    this.rec = rec;
    this.partition = rec;
    this.view = view;
    this.wc = view.webContents;
    this.id = this.wc.id;
    this.badgeLimiter = new TrailingBadgeLimiter({
      onEmit: (n) => {
        if (!this.isDestroyed()) this.emit('badge', n);
      },
    });
    this.mediaLimiter = new TrailingMediaLimiter({
      onEmit: (r) => {
        if (!this.isDestroyed()) this.emit('media-session', r);
      },
    });
  }

  on<K extends keyof ViewEvents>(event: K, listener: ViewEvents[K]): void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
  }

  off<K extends keyof ViewEvents>(event: K, listener: ViewEvents[K]): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit<K extends keyof ViewEvents>(event: K, ...args: Parameters<ViewEvents[K]>): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) {
      try {
        l(...args);
      } catch (e) {
        console.error(e);
      }
    }
  }

  async load(url: string, options?: { force?: boolean }): Promise<void> {
    await this.rec.ready;
    if (this.wc.isDestroyed()) return;
    if (options?.force) this.forceUnload = true;
    this.rec.extensions.noteTyped(this.wc);
    const restarts = this.restarts;
    try {
      await this.wc.loadURL(url);
    } catch (e) {
      // Stopped at a redirect and started again by the engine: still on its way, not failed.
      if (this.restarts !== restarts && /ERR_FAILED/.test((e as Error).message)) return;
      throw e;
    }
  }

  back(): void {
    if (!this.wc.isDestroyed() && this.wc.navigationHistory.canGoBack()) this.wc.navigationHistory.goBack();
  }

  forward(): void {
    if (!this.wc.isDestroyed() && this.wc.navigationHistory.canGoForward()) this.wc.navigationHistory.goForward();
  }

  reload(options?: { force?: boolean }): void {
    if (!this.wc.isDestroyed()) {
      if (options?.force) this.forceUnload = true;
      this.wc.reload();
    }
  }

  stop(): void {
    if (!this.wc.isDestroyed()) this.wc.stop();
  }

  url(): string {
    return this.wc.isDestroyed() ? '' : this.wc.getURL();
  }

  title(): string {
    return this.wc.isDestroyed() ? '' : this.wc.getTitle();
  }

  nav(): NavState {
    if (this.wc.isDestroyed()) return { url: '', canGoBack: false, canGoForward: false };
    const h = this.wc.navigationHistory;
    return { url: this.wc.getURL(), canGoBack: h.canGoBack(), canGoForward: h.canGoForward() };
  }

  focus(): void {
    // A shielded page never has the keyboard: what you type must not land in it.
    if (this.shielded) return;
    // Electron brings the app forward to do this, so it's only done when that's allowed.
    if (!this.wc.isDestroyed() && this.mayFocus()) this.wc.focus();
  }

  isDestroyed(): boolean {
    return this.wc.isDestroyed();
  }

  pid(): number | null {
    try {
      return this.wc.isDestroyed() ? null : this.wc.getOSProcessId() || null;
    } catch {
      return null;
    }
  }

  noteInput(): void {
    if (this.interacted) return;
    this.interacted = true;
    this.emit('interacted');
  }

  resetInput(): void {
    this.interacted = false;
  }
}

// A name the site suggested, as a file's name and nothing more.
const fileName = (name: string): string => path.basename(name.replace(/[\u0000-\u001f\u007f]/g, '')).replace(/^\.+/, '') || 'download';

// macOS checks an app or a script that came from the internet before it first runs, and knows
// one by this mark on the file. Chrome's downloads carry it; Electron's don't, so it's put on
// here, before anything is told the download has finished.
function markFromInternet(file: string, done: (problem: string | null) => void): void {
  if (process.platform !== 'darwin') return done(null);
  const value = `0081;${Math.floor(Date.now() / 1000).toString(16).padStart(8, '0')};Bulkhead;`;
  execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, file], { timeout: 5000 }, (e) => done(e ? e.message : null));
}

class ElectronDownload implements EngineDownload {
  readonly spaceId: string;
  readonly view: EngineView | null;
  readonly url: string;
  readonly filename: string;
  private readonly item: DownloadItem;
  private readonly log: (message: string) => void;
  // The last known facts: the item itself can be gone once the download has ended.
  private last: { file: string; state: DownloadState; received: number; total: number };
  // It has arrived and is being marked as from the internet: not announced as finished until it is.
  private marking = false;

  constructor(spaceId: string, view: EngineView | null, item: DownloadItem, log: (message: string) => void) {
    this.spaceId = spaceId;
    this.view = view;
    this.item = item;
    this.log = log;
    this.url = item.getURL();
    this.filename = fileName(item.getFilename());
    this.last = { file: '', state: 'progressing', received: 0, total: item.getTotalBytes() };
  }

  private read(): { file: string; state: DownloadState; received: number; total: number } {
    try {
      const state = this.item.getState();
      this.last = { file: this.item.getSavePath(), state: this.marking && state === 'completed' ? 'progressing' : state, received: this.item.getReceivedBytes(), total: this.item.getTotalBytes() };
    } catch {}
    return this.last;
  }

  file(): string {
    return this.read().file;
  }

  state(): DownloadState {
    return this.read().state;
  }

  received(): number {
    return this.read().received;
  }

  total(): number {
    return this.read().total;
  }

  saveTo(file: string): void {
    this.item.setSavePath(file);
  }

  askIn(dir: string): void {
    this.item.setSaveDialogOptions({ defaultPath: path.join(dir, this.filename) });
  }

  cancel(): void {
    try {
      this.item.cancel();
    } catch {}
  }

  onChange(listener: () => void): void {
    this.item.on('updated', () => {
      this.read();
      listener();
    });
    this.item.once('done', (_e, state) => {
      this.marking = state === 'completed';
      const file = this.read().file;
      const finish = (): void => {
        this.marking = false;
        this.read();
        this.last = { ...this.last, state };
        listener();
      };
      if (state !== 'completed' || !file) return finish();
      markFromInternet(file, (problem) => {
        if (problem) this.log(`couldn't mark ${path.basename(file)} as downloaded from the internet: ${problem}`);
        finish();
      });
    });
  }
}

export class ElectronEngine implements Engine {
  private readonly opts: ElectronEngineOptions;
  private readonly partitions = new Map<string, PartitionRecord>();
  private readonly bySession = new WeakMap<Session, PartitionRecord>();
  private readonly views = new Map<number, ElectronView>();
  // User-opened popup BrowserWindow webContentsId -> owning view (so un-guarded OAuth/SSO popups never fall into H6).
  private readonly popupOwners = new Map<number, ElectronView>();
  // Spaces currently concealed by Privacy Lock: permission prompts, JS dialogs, print sheets, and
  // sized popup windows are suppressed while hidden; existing popups are hidden and restored on unlock.
  private readonly hiddenSpaces = new Set<string>();
  private readonly hiddenPopups = new Set<BrowserWindow>();
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  private readonly favicons = new Map<string, string | null>();
  private lastFocus: number | null = null;
  private quitting = false;
  // The session the shields' pages live in has been locked down.
  private shieldSession = false;
  private defaultVolume = 1;
  // The window pages in an agent's hands are set aside in while they aren't shown (see arrange).
  private asideWin: BaseWindow | null = null;
  // Said once: this Electron hands a page's alert() to the app some other way (see ownDialogs).
  private dialogsWarned = false;
  private readonly naming = new Map<number, Naming>();
  // What this browser says about itself in request headers: the same as a page's own script is told.
  private readonly hintValues = hintValues({
    chromium: process.versions.chrome ?? '0',
    platform: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
    platformVersion: process.getSystemVersion(),
    arch: process.arch === 'arm64' || process.arch === 'arm' ? 'arm' : 'x86',
    bitness: process.arch === 'ia32' || process.arch === 'arm' ? '32' : '64',
  });

  constructor(opts: ElectronEngineOptions) {
    this.opts = opts;
    routeFrames(ipcMain, (ses) => this.bySession.get(ses)?.extensions.bridge);
    // The tab preload, in every frame of a page, reports how many camera, microphone and
    // screen-share tracks that frame holds.
    ipcMain.on('bulkhead:capture', (e, live) => {
      const v = this.views.get(e.sender.id);
      const frame = e.senderFrame;
      if (!v || !frame) return;
      const n = Math.max(0, Math.floor(Number(live) || 0));
      if (n > 0) {
        v.captureFrames.set(frame.frameTreeNodeId, n);
        v.captureGranted = false; // a frame is counting its own tracks now: that's the better signal
      } else v.captureFrames.delete(frame.frameTreeNodeId);
      this.updateCapture(v);
    });
    // The tab preload asks this on every page load; it gets an answer only right after a wake.
    ipcMain.on('bulkhead:restore-session', (e) => {
      const v = this.views.get(e.sender.id);
      let items: Record<string, string> | null = null;
      if (v) {
        items = life.sessionFor(v.pendingSession, e.senderFrame);
        if (items) v.pendingSession = null;
      }
      e.returnValue = items;
    });
    // The tab preload asks this before a page's own print() goes ahead. The Mac's print panel
    // is modal for the whole app: its windows take nothing until someone closes the panel.
    // (Measured: it comes up on the screen even from the window that is never shown, the page
    // stops answering, and the app can't so much as quit.) A page that only an agent is at
    // doesn't get one. What this covers and what it doesn't is in the preload (preload/tab.ts).
    ipcMain.on('bulkhead:may-print', (e) => {
      const v = this.views.get(e.sender.id);
      const senderSpace = v?.partition.spaceId ?? this.bySession.get(e.sender.session)?.spaceId;
      if (senderSpace && this.hiddenSpaces.has(senderSpace)) {
        e.returnValue = false;
        return;
      }
      const ok = this.mayPrint(v);
      if (v && !ok) this.stopped(v, 'print', originOf(e.senderFrame?.url || v.wc.getURL()), 'the page asked for the print panel');
      e.returnValue = ok;
    });
    // Web Badging API from the main frame only: subframes and cross-origin iframes are ignored.
    // Rate-limited at 10/s with trailing-edge coalescing so rapid bursts always land on the final value.
    ipcMain.on('bulkhead:badge', (e, raw) => {
      const v = this.views.get(e.sender.id);
      if (!v || v.isDestroyed()) return;
      if (!e.senderFrame || e.senderFrame !== v.wc.mainFrame) return;
      const n = raw === null ? null : clampBadge(raw);
      if (raw !== null && n === null) return;
      v.badgeLimiter.push(n);
    });
    // Notifications count from the main frame only (subframes and cross-origin ad iframes ignored).
    ipcMain.on('bulkhead:notified', (e) => {
      const v = this.views.get(e.sender.id);
      if (!v || v.isDestroyed()) return;
      if (!e.senderFrame || e.senderFrame !== v.wc.mainFrame) return;
      if (!this.allowRate(v, 'notified')) return;
      v.emit('notified');
    });
    // Initial volume queried synchronously by preload-tab so autoplay starts at Bulkhead's global volume.
    ipcMain.on('bulkhead:initial-volume', (e) => {
      const v = this.views.get(e.sender.id);
      e.returnValue = v && !v.isDestroyed() ? v.volume : this.defaultVolume;
    });
    // MediaSession & HTMLMediaElement reports from any frame of this view, validated & rate-limited (20/s).
    // - Playing top frame always wins.
    // - Subframes with empty/opaque origins (e.g. data:, sandboxed null) are refused.
    // - Incumbent actively playing subframe cannot be hijacked by another subframe.
    // - New subframe claims require an audible playing HTMLMediaElement AND wc.isCurrentlyAudible()
    //   (held in subPending until audio-state-changed reports audible).
    ipcMain.on('bulkhead:media', (e, raw) => {
      const v = this.views.get(e.sender.id);
      if (!v || v.isDestroyed() || !e.senderFrame) return;
      const isTop = e.senderFrame === v.wc.mainFrame;
      let origin = '';
      if (!isTop) {
        const rawOrigin = typeof e.senderFrame.origin === 'string' ? e.senderFrame.origin : '';
        // Refuse opaque origins (data:, sandboxed iframes without allow-same-origin) outright.
        if (rawOrigin === 'null') return;
        if (rawOrigin) {
          try {
            origin = new URL(rawOrigin).host || rawOrigin;
          } catch {
            origin = rawOrigin;
          }
        } else if (typeof e.senderFrame.url === 'string') {
          try {
            const u = new URL(e.senderFrame.url);
            if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.host;
          } catch {}
        }
        if (!origin) return;
      }
      const report = sanitizeReport(raw, isTop ? 'top' : 'sub', origin || undefined);
      if (!report) return;
      const topPlaying = (r: MediaReport | null): boolean =>
        Boolean(r && (r.hasPlayingElement || r.state === 'playing'));
      const topActive = (r: MediaReport | null): boolean =>
        Boolean(r && (r.hasPlayingElement || r.state === 'playing' || (r.hasSession && r.state !== 'none')));
      const subAlive = (frameId: number): boolean =>
        v.wc.mainFrame.framesInSubtree.some((f) => f.frameTreeNodeId === frameId);
      const subIncumbentPlaying = (): boolean =>
        Boolean(v.subMedia && v.subMedia.report.hasPlayingElement && v.subMedia.report.state === 'playing' && subAlive(v.subMedia.frameId));

      if (isTop) {
        v.topMedia = report;
        if (topPlaying(report) || !subIncumbentPlaying()) {
          v.mediaFrameId = e.senderFrame.frameTreeNodeId;
          v.mediaLimiter.push(report);
        } else if (v.subMedia) {
          v.mediaFrameId = v.subMedia.frameId;
          v.mediaLimiter.push(v.subMedia.report);
        }
        return;
      }

      // Subframe report: never override an actively playing top frame.
      const frameId = e.senderFrame.frameTreeNodeId;
      if (topPlaying(v.topMedia)) return;
      const sameSub = v.subMedia?.frameId === frameId;
      if (sameSub) {
        if (report.state === 'none' && !report.hasPlayingElement) {
          v.subMedia = null;
          if (v.subPending && subAlive(v.subPending.frameId) && v.wc.isCurrentlyAudible()) {
            v.subMedia = v.subPending;
            v.subPending = null;
            v.mediaFrameId = v.subMedia.frameId;
            v.mediaLimiter.push(v.subMedia.report);
          } else if (topActive(v.topMedia)) {
            v.mediaFrameId = v.wc.mainFrame.frameTreeNodeId;
            v.mediaLimiter.push(v.topMedia!);
          } else {
            v.mediaFrameId = null;
            v.mediaLimiter.push(report);
          }
          return;
        }
        v.subMedia = { frameId, report };
        v.mediaFrameId = frameId;
        v.mediaLimiter.push(report);
        return;
      }

      // Different subframe attempting to claim the bar.
      if (!report.hasPlayingElement) {
        if (v.subPending?.frameId === frameId) v.subPending = null;
        return;
      }
      // Keep the incumbent actively playing subframe; reject challengers.
      if (subIncumbentPlaying()) return;
      // Gate new subframe claims on Chromium reporting real audible output.
      if (!v.wc.isCurrentlyAudible()) {
        v.subPending = { frameId, report };
        return;
      }
      v.subPending = null;
      v.subMedia = { frameId, report };
      v.mediaFrameId = frameId;
      v.mediaLimiter.push(report);
    });
  }

  private allowRate(v: ElectronView, kind: 'notified'): boolean {
    const now = Date.now();
    const b = v.rate[kind];
    if (b.at === 0) b.at = now;
    const elapsed = Math.max(0, (now - b.at) / 1000);
    b.tokens = Math.min(10, b.tokens + elapsed * 10);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  on<K extends keyof EngineEvents>(event: K, listener: EngineEvents[K]): void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
  }

  private emit<K extends keyof EngineEvents>(event: K, ...args: Parameters<EngineEvents[K]>): void {
    for (const l of this.listeners.get(event) ?? []) l(...args);
  }

  private log(source: string, message: string, extra?: unknown): void {
    this.opts.log(source, message, extra);
  }

  private updateCapture(v: ElectronView): void {
    const active = v.captureGranted || v.captureFrames.size > 0;
    if (v.capturing === active || v.isDestroyed()) return;
    v.capturing = active;
    v.emit('capturing', active);
  }

  /* ---------- partitions ---------- */

  partition(spaceId: string, options: PartitionOptions = {}): Partition {
    const existing = this.partitions.get(spaceId);
    if (existing) return existing;
    // The name comes from the space's id, never its display name, so renaming a space never
    // orphans its sign-ins.
    const name = `persist:space-${spaceId}`;
    const ses = session.fromPartition(name);
    // Before anything can start a renderer in this session.
    for (const type of ['service-worker', 'frame'] as const) ses.registerPreloadScript({ type, filePath: this.opts.preloads.extension });
    const rec: PartitionRecord = {
      spaceId,
      name,
      session: ses,
      options,
      extensions: new SpaceExtensions({
        spaceId,
        session: ses,
        hostDirs: this.opts.hostDirs,
        log: (message, extra) => this.log(`ext:${spaceId}`, message, extra),
        changed: () => this.emit('action', spaceId),
        window: this.opts.window,
        takesKeyboard: () => this.opts.takesKeyboard?.() ?? true,
        openTab: (req) =>
          new Promise((resolve) => {
            const ls = this.listeners.get('extension-open-tab');
            if (!ls?.size) return resolve(null);
            let settled = false;
            const done = (tab: Parameters<Parameters<EngineEvents['extension-open-tab']>[0]['resolve']>[0]) => {
              if (settled) return;
              settled = true;
              resolve(tab);
            };
            this.emit('extension-open-tab', { spaceId, ...req, resolve: done });
          }),
        updateTab: (req) =>
          new Promise((resolve) => {
            const ls = this.listeners.get('extension-update-tab');
            if (!ls?.size) return resolve(null);
            let settled = false;
            const done = (tab: Parameters<Parameters<EngineEvents['extension-update-tab']>[0]['resolve']>[0]) => {
              if (settled) return;
              settled = true;
              resolve(tab);
            };
            this.emit('extension-update-tab', { spaceId, ...req, resolve: done });
          }),
        closeTab: (req) =>
          new Promise((resolve) => {
            const ls = this.listeners.get('extension-close-tab');
            if (!ls?.size) return resolve(false);
            let settled = false;
            const done = (ok: boolean) => {
              if (settled) return;
              settled = true;
              resolve(ok);
            };
            this.emit('extension-close-tab', { spaceId, ...req, resolve: done });
          }),
        onPopupFocus: (focused) => {
          if (focused) this.windowFocus(1);
          else this.checkFocus();
        },
      }),
      hints: new HintMemory(),
      trusted: new Map(),
      overridden: new Set(),
      strict: new Map(),
      uploading: new Map(),
      internalFetches: new Map(),
      internalFetchById: new Map(),
      ready: Promise.resolve(),
    };
    this.partitions.set(spaceId, rec);
    this.bySession.set(ses, rec);
    this.setUpSession(rec);
    const steps: Promise<unknown>[] = [];
    // Incognito: a crash can't leave data behind, because it's wiped again before first use.
    if (options.wipeOnClose) steps.push(this.wipe(ses));
    const jar = this.opts.sessionCookies;
    if (jar) {
      const file = cookieFile(jar.dir, spaceId);
      if (options.wipeOnClose) fs.rmSync(file, { force: true });
      else steps.push(restoreSessionCookies(ses, file, jar.codec).then((n) => n && this.log('engine', `${n} session cookies put back in ${spaceId}`)));
    }
    if (options.proxy) steps.push(ses.setProxy({ proxyRules: options.proxy }));
    rec.ready = Promise.all(steps).then(
      () => undefined,
      (e: Error) => this.log('engine', `partition setup for ${spaceId} failed: ${e.message}`),
    );
    return rec;
  }

  hasPartition(spaceId: string): boolean {
    return this.partitions.has(spaceId);
  }

  private async wipe(ses: Session): Promise<void> {
    await ses.clearStorageData();
    await ses.clearCache();
    await ses.clearAuthCache();
    await ses.clearHostResolverCache();
  }

  async wipePartition(spaceId: string): Promise<void> {
    if (this.opts.sessionCookies) fs.rmSync(cookieFile(this.opts.sessionCookies.dir, spaceId), { force: true });
    const rec = this.partitions.get(spaceId);
    if (!rec) return;
    rec.hints = new HintMemory();
    rec.trusted.clear();
    rec.overridden.clear();
    rec.strict.clear();
    this.watchRequests(rec);
    await this.wipe(rec.session);
    rec.session.flushStorageData();
  }

  private setUpSession(rec: PartitionRecord): void {
    const { session: ses, spaceId } = rec;
    const perms = this.opts.permissions;
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      // A space concealed by Privacy Lock (including its incognito companion partitions) may never raise native permission sheets or gain new grants.
      if (this.hiddenSpaces.has(spaceId)) return callback(false);
      const origin = originOf(details.requestingUrl || wc?.getURL());
      // A page in an agent's hands is given nothing, whatever its site was allowed before: not
      // the camera or the clipboard, and not the ones that are otherwise free (full screen could
      // paint over the window, a pointer lock would take your mouse).
      const held = wc ? this.views.get(wc.id) : undefined;
      if (held?.guard) {
        this.stopped(held, 'permission', origin, permission);
        return callback(false);
      }
      if (origin.startsWith('chrome-extension://')) return callback(rec.extensions.allowsPermission(origin, permission));
      if (ALWAYS.has(permission)) return callback(true);
      if (!origin || NEVER.has(permission)) return callback(false);
      // Being allowed the camera or microphone marks the page as in a call until its own frames
      // say otherwise (see captureGranted).
      const decide = (allow: boolean): void => {
        const v = allow && permission === 'media' && wc ? this.views.get(wc.id) : undefined;
        if (v) {
          v.captureGranted = true;
          this.updateCapture(v);
        }
        callback(allow);
      };
      const known = perms.check(spaceId, origin, permission);
      if (known !== null) return decide(known);
      perms.request(spaceId, origin, permission).then(decide, () => decide(false));
    });
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
      if (this.hiddenSpaces.has(spaceId)) return false;
      if (wc && this.views.get(wc.id)?.guard) return false;
      if (requestingOrigin.startsWith('chrome-extension://')) return rec.extensions.allowsPermission(requestingOrigin, permission);
      if (ALWAYS.has(permission)) return true;
      return perms.check(spaceId, originOf(requestingOrigin), permission) === true;
    });
    ses.on('will-download', (_e, item, wc) => {
      const v = wc ? this.views.get(wc.id) : undefined;
      // Where it goes is the product's to say, and it has to be said before this handler returns.
      this.emit('download', new ElectronDownload(spaceId, v ?? null, item, (message) => this.log('download', message)));
      // A page with a download in progress is frozen but never slept: sleeping it would cut the
      // download off.
      if (!v) return;
      v.downloads += 1;
      if (v.downloads === 1) v.emit('downloading', true);
      item.once('done', () => {
        v.downloads = Math.max(0, v.downloads - 1);
        if (v.downloads === 0 && !v.isDestroyed()) v.emit('downloading', false);
      });
    });
    // Client hints. Chromium tells a secure site which browser this is in request headers, and
    // tells a site that asks (Accept-CH) more. Electron sends none of it with a page load and
    // never the detailed ones, so a site sees a user agent that says Chrome from a browser that
    // doesn't answer like one. These two handlers fill the gap, per space: one notes what a
    // page's site asked for, the other adds the headers. See core/client-hints.ts. The second
    // also sees to it that a page told Bulkhead's own name gets that and no hints (see outgoing).
    ses.webRequest.onHeadersReceived((details, callback) => {
      callback({});
      if (details.resourceType !== 'mainFrame') return;
      const naming = details.webContentsId === undefined ? undefined : this.naming.get(details.webContentsId);
      if (naming) naming.keepsBody = (details.statusCode === 307 || details.statusCode === 308) && details.method !== 'GET' && details.method !== 'HEAD';
      if (!takesHints(details.url)) return;
      rec.hints.learn(originOf(details.url), headerOf(details.responseHeaders, 'accept-ch'), headerOf(details.responseHeaders, 'permissions-policy'));
    });
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      let headers: Record<string, string> | null = null;
      try {
        headers = this.outgoing(rec, details);
      } catch {}
      callback(headers ? { requestHeaders: headers } : {});
    });
    // Uploads: a request that sends a file or a large body is watched from start to finish.
    this.watchRequests(rec);
    const uploading = rec.uploading;
    const finished = (details: { id: number }): void => {
      rec.internalFetchById.delete(details.id);
      const v = uploading.get(details.id);
      if (!v) return;
      uploading.delete(details.id);
      v.uploads = Math.max(0, v.uploads - 1);
      if (v.uploads === 0 && !v.isDestroyed()) v.emit('uploading', false);
    };
    ses.webRequest.onCompleted({ urls: ['<all_urls>'] }, finished);
    ses.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, finished);
    // Screen sharing: macOS's own picker chooses what's shared, so a page never sees a list of
    // your windows. Before macOS 15 there is no such picker, and the whole main screen is offered.
    ses.setDisplayMediaRequestHandler(
      (_request, callback) => {
        desktopCapturer.getSources({ types: ['screen'] }).then(
          (sources) => (sources[0] ? callback({ video: sources[0] }) : callback({})),
          () => callback({}),
        );
      },
      { useSystemPicker: true },
    );
  }

  // Every request as it starts, for three things. Uploads are noticed, on the kinds of request a
  // page uploads with. While the space has accepted a certificate that can't be checked, a
  // request to that server is stopped unless it is a page of the server's own or something such
  // a page loads from it (barred). And while a page of the space is in an agent's hands and held
  // to a list of sites, what that page asks of anywhere else is stopped (outside). The last two
  // look at every request, so they are only on while there is such a certificate or such a page.
  private watchRequests(rec: PartitionRecord): void {
    const guarding = rec.trusted.size > 0 || this.heldToSites(rec);
    rec.session.webRequest.onBeforeRequest(guarding ? { urls: ['<all_urls>'] } : UPLOAD_FILTER, (details, callback) => {
      if (guarding && (this.barred(rec, details) || this.outside(rec, details))) return callback({ cancel: true });
      callback({});
      if (!details.uploadData || !UPLOAD_METHODS.has(details.method) || !(UPLOAD_FILTER.types as string[]).includes(details.resourceType)) return;
      const big = details.uploadData.some((d) => d.file || d.blobUUID) || details.uploadData.reduce((n, d) => n + (d.bytes?.length ?? 0), 0) >= UPLOAD_BYTES;
      const v = big && details.webContentsId !== undefined ? this.views.get(details.webContentsId) : undefined;
      if (!v) return;
      rec.uploading.set(details.id, v);
      v.uploads += 1;
      if (v.uploads === 1) v.emit('uploading', true);
    });
  }

  // Whether a request to a server whose certificate was accepted is outside what was accepted.
  // Chromium goes on using a connection it has already made on such a certificate, for anything
  // in the space that asks, without raising the certificate again. So the rule is kept here, on
  // each request: a page of that server may load, and so may what a page of that server loads
  // from it. The server's content inside another site's page may not, nor a request that comes
  // from no page of ours.
  private barred(rec: PartitionRecord, details: { url: string; resourceType: string; webContentsId?: number }): boolean {
    const server = secureServerOf(details.url);
    if (!server || !rec.trusted.has(server) || details.resourceType === 'mainFrame') return false;
    const v = details.webContentsId === undefined ? undefined : this.views.get(details.webContentsId);
    return !v || serverOf(v.url()) !== server;
  }

  private heldToSites(rec: PartitionRecord): boolean {
    for (const v of this.views.values()) if (v.guard?.sites && v.partition.spaceId === rec.spaceId) return true;
    return false;
  }

  // Whether a request comes from a page held to a list of sites and goes somewhere else. This is
  // the last of the four places the list is kept (architecture, "Allowed sites"): it sees a
  // request however it was started, a page load the browser itself began included.
  private heldViewsOfSpace(spaceId: string): ElectronView[] {
    const out: ElectronView[] = [];
    for (const v of this.views.values()) {
      if (v.guard?.sites && v.partition.spaceId === spaceId && !v.isDestroyed()) out.push(v);
    }
    return out;
  }

  private outside(rec: PartitionRecord, details: Electron.OnBeforeRequestListenerDetails): boolean {
    const v = details.webContentsId === undefined ? undefined : this.views.get(details.webContentsId);
    const popupOwner = !v && details.webContentsId !== undefined ? this.popupOwners.get(details.webContentsId) : undefined;
    const held = v ? [] : this.heldViewsOfSpace(rec.spaceId);
    let webContentsUrl: string | undefined;
    if (!v && !popupOwner && details.webContents) {
      try {
        if (!details.webContents.isDestroyed()) webContentsUrl = details.webContents.getURL();
      } catch {}
    }
    let frameUrl: string | undefined;
    if (!v && !popupOwner && details.frame) {
      try {
        frameUrl = details.frame.url;
      } catch {}
    }
    let internalOwnerView: ElectronView | null = null;
    let internalFetchOwner: { id: string; sites: readonly string[] | null } | null = null;
    if (details.webContentsId === undefined) {
      let entry = rec.internalFetchById.get(details.id);
      const noInitiator = (!details.initiatorOrigin || details.initiatorOrigin === 'null') && !details.referrer;
      if (!entry && noInitiator) {
        const queue = rec.internalFetches.get(details.url);
        if (queue && queue.length > 0) {
          entry = queue.shift()!;
          if (!queue.length) rec.internalFetches.delete(details.url);
          rec.internalFetchById.set(details.id, entry);
        }
      }
      if (entry) {
        internalOwnerView = entry.view;
        const sites = entry.view.isDestroyed() ? entry.fallbackSites : (entry.view.guard?.sites ?? null);
        internalFetchOwner = { id: String(entry.view.id), sites };
      }
    }
    const decision = evaluateSiteFenceRequest({
      url: details.url,
      resourceType: details.resourceType,
      webContentsId: details.webContentsId,
      initiatorOrigin: details.initiatorOrigin,
      referrer: details.referrer,
      webContentsUrl,
      frameUrl,
      view: v ? { id: String(v.id), guarded: Boolean(v.guard), sites: v.guard?.sites ?? null } : null,
      popupOwner: popupOwner && !popupOwner.isDestroyed() ? { id: String(popupOwner.id), sites: popupOwner.guard?.sites ?? null } : null,
      internalFetchOwner,
      held: held.map((hv) => ({ id: String(hv.id), sites: hv.guard?.sites ?? [] })),
    });
    if (!decision.block) return false;
    const byId = new Map<string, ElectronView>();
    if (v) byId.set(String(v.id), v);
    if (popupOwner && !popupOwner.isDestroyed()) byId.set(String(popupOwner.id), popupOwner);
    if (internalOwnerView && !internalOwnerView.isDestroyed()) byId.set(String(internalOwnerView.id), internalOwnerView);
    for (const hv of held) byId.set(String(hv.id), hv);
    for (const id of decision.targets) {
      const target = byId.get(id);
      if (target) this.stopped(target, decision.what, details.url, decision.detail);
    }
    return true;
  }

  private stopped(v: ElectronView, what: GuardStop['what'], url: string, detail = ''): void {
    if (!v.isDestroyed()) v.emit('stopped', { what, url, detail });
  }

  // One request's headers as they should go out, or null to leave them as they are. A page load
  // goes out under the name its destination is told (Bulkhead's own or Chrome's), whatever the tab
  // was using when the load began. A request under Bulkhead's own name carries no client hints;
  // any other gets the ones Chromium would send.
  private outgoing(rec: PartitionRecord, details: Electron.OnBeforeSendHeadersListenerDetails): Record<string, string> | null {
    const own = this.opts.ownName;
    let headers = details.requestHeaders;
    let changed = false;
    const ua = Object.keys(headers).find((n) => n.toLowerCase() === 'user-agent');
    if (own && ua) {
      if (details.resourceType === 'mainFrame') {
        const naming = details.webContentsId === undefined ? undefined : this.naming.get(details.webContentsId);
        if (naming) {
          const referer = Object.keys(headers).find((n) => n.toLowerCase() === 'referer');
          naming.referrer = referer ? headers[referer]! : null;
        }
        const usual = rec.session.getUserAgent();
        const want = own.to(details.url) ? own.userAgent : usual;
        // Only ever one of our two for the other: a user agent set some other way is left alone.
        if (headers[ua] !== want && (headers[ua] === own.userAgent || headers[ua] === usual)) {
          headers = { ...headers, [ua]: want };
          changed = true;
        }
      }
      if (headers[ua] === own.userAgent) return withoutHints(headers) ?? (changed ? headers : null);
    }
    return this.hinted(rec, headers, details) ?? (changed ? headers : null);
  }

  // One request's headers with the client hints it should carry, or null to leave it alone.
  private hinted(rec: PartitionRecord, headers: Record<string, string>, details: Electron.OnBeforeSendHeadersListenerDetails): Record<string, string> | null {
    if (!takesHints(details.url)) return null;
    const type = details.resourceType;
    const origin = originOf(details.url);
    if (type === 'mainFrame') return withHints(headers, true, rec.hints.detailed(origin, origin), this.hintValues);
    // Anything inside a page follows what the page on top asked for.
    if (type !== 'subFrame' && rec.hints.size === 0) return null;
    let page: string | null = null;
    try {
      const top = details.frame?.top;
      if (top && top.origin && top.origin !== 'null') page = top.origin;
    } catch {}
    if (!page) page = originOf(details.referrer) || null;
    return withHints(headers, type === 'subFrame', rec.hints.detailed(origin, page), this.hintValues);
  }

  // Which user agent a tab uses follows the page it is loading: Bulkhead's own name for a host
  // that asks a browser to name itself, Chrome's for every other. The request header and what the
  // page's own script reads change together, and the page is loaded once.
  private introduce(rec: PartitionRecord, wc: WebContents): void {
    const own = this.opts.ownName;
    if (!own) return;
    const id = wc.id;
    const naming: Naming = { referrer: null, keepsBody: false, restarting: false };
    this.naming.set(id, naming);
    wc.once('destroyed', () => this.naming.delete(id));
    const follow = (url: string): void => {
      const named = own.to(url);
      const want = named ? own.userAgent : rec.session.getUserAgent();
      if (wc.getUserAgent() === want) return;
      wc.setUserAgent(want);
      if (named) this.log('engine', `a tab in ${rec.spaceId} names Bulkhead to ${new URL(url).hostname}`);
    };
    // The start of a page load is the one moment Chromium lets a tab's user agent change for that
    // load. Changed once the page is there, Chromium loads the page a second time; changed on a
    // redirect, it crashes (Electron 45.5.0).
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      naming.keepsBody = false;
      follow(details.url);
    });
    // So a redirect that crosses from one kind of host to the other is stopped, and started again
    // as a load of its own with the Referer it had. One that carries a form's body along (307,
    // 308) is let through: its header is still right (see outgoing), the page's script is not.
    wc.on('will-redirect', (details) => {
      if (!details.isMainFrame || naming.keepsBody) return;
      if (own.to(details.url) === (wc.getUserAgent() === own.userAgent)) return;
      details.preventDefault();
      naming.restarting = true;
      const view = this.views.get(id);
      if (view) view.restarts += 1;
      const url = details.url;
      const referrer = naming.referrer;
      setImmediate(() => {
        if (!wc.isDestroyed()) void wc.loadURL(url, referrer ? { httpReferrer: referrer } : undefined).catch(() => {});
      });
    });
    // A load that ended without a new page (a download, a load you stopped) leaves the tab on the
    // page it had. Nothing is loading now, so this changes the user agent without a reload.
    wc.on('did-stop-loading', () => {
      if (!wc.isDestroyed() && !wc.isLoading()) follow(wc.getURL());
    });
  }

  /* ---------- views ---------- */

  createView(partition: Partition): EngineView {
    const rec = this.record(partition);
    // The tab preload also runs in frames embedded from other sites (still sandboxed, still
    // isolated, no Node): that is how a call inside an embedded frame is noticed.
    const view = new WebContentsView({ webPreferences: { session: rec.session, sandbox: true, contextIsolation: true, preload: this.opts.preloads.tab, nodeIntegrationInSubFrames: true } });
    return this.wire(rec, view);
  }

  private record(partition: Partition): PartitionRecord {
    const rec = this.partitions.get(partition.spaceId);
    if (!rec) throw new Error(`no partition for space ${partition.spaceId}`);
    return rec;
  }

  private wire(rec: PartitionRecord, view: WebContentsView): ElectronView {
    const v = new ElectronView(rec, view, () => this.opts.takesKeyboard?.() ?? true);
    const wc = v.wc;
    this.views.set(v.id, v);
    if (this.opts.pageRadius) view.setBorderRadius(this.opts.pageRadius);
    rec.extensions.registerTab(wc);
    this.introduce(rec, wc);

    // Which page load is in flight, to know whether a request for a password is the page's own.
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      v.mainLoad = details.url;
      // Whatever was being asked of the page before belongs to a page that is going away.
      this.dropSignIns(v, false);
    });
    wc.on('did-redirect-navigation', (details) => {
      if (details.isMainFrame) v.mainLoad = details.url;
    });
    wc.on('login', (event, details, auth, callback) => this.signIn(v, event, details.url, auth, callback));
    wc.on('certificate-error', (event, url, error, certificate, callback, isMainFrame) => this.certificateError(rec, v, event, url, error, certificate, callback, isMainFrame));
    wc.on('found-in-page', (_e, result) => v.emit('found', { current: result.activeMatchOrdinal, total: result.matches }));

    wc.on('did-navigate', () => {
      v.forceUnload = false;
      // A held page keeps drawing unseen. A page that has just come in starts as its window is,
      // which for a window that is covered or never shown is not drawing; so it is said again.
      if (v.held && !wc.isDestroyed()) wc.setBackgroundThrottling(false);
      // And so is what keeps a file field's chooser off the screen: a page that comes in may be
      // in a new process.
      if (v.held) void this.keepChooser(v);
      const naming = this.naming.get(v.id);
      if (naming) naming.restarting = false;
      v.mainLoad = null;
      v.resetInput();
      // A new page has none of the old one's camera, microphone or screen streams.
      v.captureFrames.clear();
      v.captureGranted = false;
      v.mediaFrameId = null;
      v.topMedia = null;
      v.subMedia = null;
      v.subPending = null;
      this.updateCapture(v);
      v.emit('navigated', v.nav(), true);
    });
    wc.on('did-frame-navigate', (_e, url, _code, _status, isMainFrame, processId, routingId) => {
      if (isMainFrame) return;
      // An embedded frame that went somewhere else has dropped its streams too.
      const frame = webFrameMain.fromId(processId, routingId);
      if (frame) {
        if (v.captureFrames.delete(frame.frameTreeNodeId)) this.updateCapture(v);
        if (v.subPending?.frameId === frame.frameTreeNodeId) v.subPending = null;
        if (v.subMedia?.frameId === frame.frameTreeNodeId) {
          v.subMedia = null;
          v.mediaFrameId = null;
        }
      }
      // A frame that isn't on the web has arrived in a page an agent has. The guard stops any
      // such load that begins while the page is lent, so this one began before. Emptied, as
      // one that was already there is (see emptyOffWeb).
      if (v.guard && offWeb(url)) this.clearOffWeb(v);
    });
    wc.on('did-navigate-in-page', (_e, _url, isMainFrame) => {
      if (isMainFrame) v.emit('navigated', v.nav());
    });
    wc.on('page-title-updated', (_e, title) => v.emit('title', title));
    wc.on('page-favicon-updated', (_e, urls) => void this.favicon(rec, v, urls));
    wc.on('did-start-loading', () => v.emit('loading', true));
    wc.on('did-stop-loading', () => {
      v.mainLoad = null;
      // A page load that was stopped while it waited for a password isn't waiting any more.
      this.dropSignIns(v, true);
      v.emit('loading', false);
      v.emit('navigated', v.nav());
    });
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      if (isMainFrame) v.forceUnload = false;
      // A redirect we stopped to start again under the other name (see introduce) isn't a failure.
      const naming = this.naming.get(v.id);
      if (isMainFrame && code === -2 && naming?.restarting) {
        naming.restarting = false;
        return;
      }
      // -3 is a load you replaced with another one.
      if (isMainFrame && code !== -3) v.emit('load-failed', { url, code, description });
    });
    const promotePendingSub = (): void => {
      if (v.isDestroyed() || !v.subPending || !v.wc.isCurrentlyAudible()) return;
      const topPlaying = Boolean(v.topMedia && (v.topMedia.hasPlayingElement || v.topMedia.state === 'playing'));
      if (topPlaying) return;
      const subAlive = (fid: number): boolean => v.wc.mainFrame.framesInSubtree.some((f) => f.frameTreeNodeId === fid);
      if (v.subMedia && v.subMedia.report.hasPlayingElement && v.subMedia.report.state === 'playing' && subAlive(v.subMedia.frameId)) return;
      if (!subAlive(v.subPending.frameId)) {
        v.subPending = null;
        return;
      }
      v.subMedia = v.subPending;
      v.subPending = null;
      v.mediaFrameId = v.subMedia.frameId;
      v.mediaLimiter.push(v.subMedia.report);
    };
    wc.on('audio-state-changed', (e) => {
      const audible = Boolean(e.audible);
      if (audible) promotePendingSub();
      v.emit('audible', audible);
    });
    wc.on('media-started-playing', () => {
      promotePendingSub();
      v.emit('media', true);
    });
    wc.on('media-paused', () => v.emit('media', false));
    wc.on('input-event', (_e, input) => {
      if (input.type === 'mouseDown' || input.type === 'rawKeyDown' || input.type === 'keyDown' || input.type === 'touchStart') {
        v.noteInput();
        v.emit('pressed');
      }
      if (input.type === 'mouseDown') {
        const held = (input.modifiers ?? []).map((m) => m.toLowerCase());
        v.lastClick = { at: Date.now(), meta: held.some((m) => m === 'meta' || m === 'cmd' || m === 'command'), shift: held.includes('shift') };
      }
    });
    wc.on('will-navigate', (event, legacyUrl) => {
      const details = event as unknown as { url?: string; isMainFrame?: boolean };
      if (details.isMainFrame === false) return;
      v.emit('will-navigate', { url: details.url ?? legacyUrl, prevent: () => event.preventDefault() });
    });
    // A page in an agent's hands goes only where its guard lets it, in every frame, whether the
    // page, a redirect, the agent's script or you started it. A frame an extension would put in
    // the page (a password manager's menu) is stopped here too: it isn't on the web. One that
    // was there already when the page was lent is emptied then (see emptyOffWeb).
    const held = (what: 'navigation' | 'redirect') => (details: { url: string; isMainFrame: boolean; preventDefault(): void }): void => {
      const guard = v.guard;
      if (!guard || mayGo(guard, details.url, details.isMainFrame)) return;
      details.preventDefault();
      this.stopped(v, what, details.url, details.isMainFrame ? 'page' : 'frame');
    };
    wc.on('will-frame-navigate', held('navigation'));
    wc.on('will-redirect', held('redirect'));
    wc.on('focus', () => v.emit('focused'));
    wc.on('update-target-url', (_e, url) => v.emit('target-url', url));
    wc.on('render-process-gone', (_e, details) => {
      if (details.reason !== 'clean-exit') v.emit('gone', details.reason);
    });
    wc.on('context-menu', (_e, p) => {
      const info: ContextMenuInfo = {
        x: p.x,
        y: p.y,
        linkURL: p.linkURL,
        srcURL: p.srcURL,
        mediaType: p.mediaType,
        selectionText: p.selectionText,
        isEditable: p.isEditable,
        misspelledWord: p.misspelledWord,
        suggestions: p.dictionarySuggestions,
        canCopy: p.editFlags.canCopy,
        canPaste: p.editFlags.canPaste,
        canCut: p.editFlags.canCut,
        canSelectAll: p.editFlags.canSelectAll,
      };
      v.emit('context-menu', info);
    });
    // A page with unsaved changes asks to stay when you navigate away or reload. Electron's default
    // is to stay without saying anything; ask, as Chrome does.
    wc.on('will-prevent-unload', (event) => {
      // Forced security reloads (H4 Return, H5 Take Control) must never be blocked or prompted by beforeunload.
      if (v.forceUnload) return event.preventDefault();
      if (v.asking || this.quitting) return;
      // Where only an agent is at the page, the agent sent it somewhere else, and you are not
      // asked about a page you aren't using: it leaves.
      if (!this.yours(v)) return event.preventDefault();
      if (this.opts.confirmLeave()) event.preventDefault();
    });
    this.ownDialogs(v);
    wc.once('destroyed', () => {
      v.badgeLimiter.dispose();
      v.mediaLimiter.dispose();
      this.views.delete(v.id);
      // A held page is in a window even while it isn't shown: it's taken out.
      const win = this.opts.window();
      if (v.shown && v.held && win && !win.isDestroyed()) {
        try {
          win.contentView.removeChildView(v.view);
        } catch {}
      }
      v.shown = false;
      v.bounds = null;
      v.signIns = [];
      // Whatever an agent had of it ends with it.
      v.channel?.end('the page closed');
      this.dropDialog(v);
      const sited = Boolean(v.guard?.sites);
      v.guard = null;
      v.held = null;
      v.shielded = false;
      this.dropCover(v);
      this.takeBack(v);
      this.tidyAside();
      if (sited) this.watchRequests(rec);
      v.emit('closed');
    });
    this.wireOpens(rec, wc, v);
    return v;
  }

  // A server showed a certificate Chromium can't check. Left alone, Electron refuses it, and so
  // does this unless the product has said to accept that very certificate from that very server
  // in this space (trustCertificate). What is let through is narrow:
  //   - a page on that server, and
  //   - what that page loads from the same server.
  // The server's content inside another site's page stays refused, and so does anything whose
  // fault isn't one a device's own certificate has (core/certificates.ts). A refused page load is
  // reported with what was wrong, so the product can say so and offer the exception.
  private certificateError(rec: PartitionRecord, v: ElectronView, event: { preventDefault(): void }, url: string, error: string, certificate: Certificate, callback: (trusted: boolean) => void, isMainFrame: boolean): void {
    const server = secureServerOf(url);
    if (!server) return;
    const accepted = isPrivateCertServer(server) && rec.trusted.get(server) === certificate.fingerprint && maySetAside(error);
    if (accepted && (isMainFrame || server === serverOf(v.url()))) {
      event.preventDefault();
      if (isMainFrame) rec.overridden.add(server);
      // Not answered here: Electron isn't done with this event yet, and answering inside it
      // crashed the browser (after-emit.ts).
      afterEmit(() => callback(true));
      return;
    }
    if (!isMainFrame) return;
    const problem = { url, server, error: errorName(error), fingerprint: certificate.fingerprint, subject: certificate.subjectName, issuer: certificate.issuerName, validFrom: certificate.validStart, validTo: certificate.validExpiry };
    let hostname = '';
    try {
      hostname = new URL(url).hostname;
    } catch {}
    void this.demandsChecked(rec, hostname).then((strict) => {
      if (!v.isDestroyed()) v.emit('certificate', { ...problem, strict });
    });
  }

  // Whether a site only allows connections that can be checked (HSTS): it said so on an earlier
  // visit in this space, or Chromium ships knowing it. Chrome offers no way round a bad
  // certificate on such a site, and Electron doesn't pass that on, so Chromium is asked the one
  // way it answers without touching the network: a plain-http request to the host on a port it
  // never connects to. For such a site Chromium turns the request into https before anything
  // else; for any other it refuses the port. No answer counts as "it does", and is asked again.
  private demandsChecked(rec: PartitionRecord, hostname: string): Promise<boolean> {
    const known = rec.strict.get(hostname);
    if (known !== undefined || !hostname) return Promise.resolve(known ?? true);
    return new Promise((resolve) => {
      let done = false;
      const request = net.request({ url: `http://${hostname}:9/`, session: rec.session, redirect: 'manual', credentials: 'omit' });
      const finish = (strict: boolean, remember: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (remember) rec.strict.set(hostname, strict);
        try {
          request.abort();
        } catch {}
        resolve(strict);
      };
      const timer = setTimeout(() => {
        this.log('engine', `no answer on whether ${hostname} only allows checked connections; treated as if it does`);
        finish(true, false);
      }, 3000);
      request.on('redirect', (_status, _method, to) => {
        const strict = /^https:/i.test(to);
        if (strict) this.log('engine', `${hostname} only allows connections that can be checked: no exception is offered for it`);
        finish(strict, true);
      });
      // Any other site ends in Chromium refusing the port, before a name is looked up or a
      // connection made. Anything else would mean the question went out, and is logged.
      request.on('response', () => {
        this.log('engine', `asking whether ${hostname} only allows checked connections got an answer from the network, which it shouldn't`);
        finish(false, true);
      });
      request.on('error', (e) => {
        if (!/ERR_UNSAFE_PORT/.test(e.message)) this.log('engine', `asking whether ${hostname} only allows checked connections ended in ${e.message}, not in the refusal expected`);
        finish(false, true);
      });
      request.end();
    });
  }

  // The browser's own sign-in box: a server, or the proxy, answered "who are you?" (HTTP
  // authentication). The box is offered for the page being loaded, for what a page loads from its
  // own site, and for the proxy. A picture or frame from another site can't raise it over this
  // one; that request is left to fail, as in Chrome.
  private signIn(v: ElectronView, event: { preventDefault(): void }, url: string, auth: Electron.AuthInfo, callback: (user?: string, password?: string) => void): void {
    const origin = originOf(url);
    const bare = (address: string): string => address.split('#')[0]!;
    // The page load itself is asking, not something a page loads.
    const forMain = v.mainLoad !== null && bare(v.mainLoad) === bare(url);
    const ofLoad = v.mainLoad !== null && originOf(v.mainLoad) === origin;
    if (!auth.isProxy && !ofLoad && origin !== originOf(v.url())) {
      this.log('engine', `${auth.host} asked for a password from inside a page of ${hostOf(v.url()) || 'another site'}: the sign-in box wasn't shown`);
      return;
    }
    event.preventDefault();
    const host = (auth.isProxy ? auth.port === 80 : auth.port === (/^https:/i.test(url) ? 443 : 80)) ? auth.host : `${auth.host}:${auth.port}`;
    v.signIns.push({
      key: `${auth.isProxy ? 'proxy' : 'site'} ${auth.host}:${auth.port} ${auth.realm}`,
      host,
      realm: auth.realm,
      proxy: auth.isProxy,
      // Only "basic" sends the password itself; over plain http anyone on the way can read it.
      insecure: !auth.isProxy && auth.scheme.toLowerCase() === 'basic' && !/^https:/i.test(url),
      forMain,
      callback,
    });
    if (v.signIns.length === 1) this.showSignIn(v);
  }

  // Tells the product which request is waiting, or that none is.
  private showSignIn(v: ElectronView): void {
    if (v.isDestroyed()) return;
    const p = v.signIns[0];
    if (!p) return v.emit('sign-in', null);
    // One answer serves every waiting request from the same server for the same thing.
    const settle = (user?: string, password?: string): void => {
      const same = v.signIns.filter((x) => x.key === p.key);
      if (!same.length) return;
      v.signIns = v.signIns.filter((x) => x.key !== p.key);
      for (const x of same) {
        try {
          if (user === undefined) x.callback();
          else x.callback(user, password ?? '');
        } catch {}
      }
      this.showSignIn(v);
    };
    const request: SignInRequest = { host: p.host, realm: p.realm, proxy: p.proxy, insecure: p.insecure, answer: (user, password) => settle(user, password), cancel: () => settle() };
    v.emit('sign-in', request);
  }

  // Gives up on waiting requests: all of them, or only those for the page load itself.
  private dropSignIns(v: ElectronView, onlyMain: boolean): void {
    const gone = v.signIns.filter((x) => !onlyMain || x.forMain);
    if (!gone.length) return;
    v.signIns = v.signIns.filter((x) => onlyMain && !x.forMain);
    for (const x of gone) {
      try {
        x.callback();
      } catch {}
    }
    this.showSignIn(v);
  }

  // What happens when a page asks for another page. A link or script that wants a new tab gets a
  // tab in the same space. A sized window (a sign-in popup, as Microsoft 365 uses) gets a real
  // window in the same space. Both keep their opener, and both are tabs to extensions: 1Password
  // fills in a sign-in popup like anywhere else.
  private wireOpens(rec: PartitionRecord, wc: WebContents, owner: ElectronView): void {
    wc.setWindowOpenHandler((details) => {
      // A space concealed by Privacy Lock (including its incognito companion partitions) must never open new popups or tabs onto the screen.
      if (this.hiddenSpaces.has(rec.spaceId)) return { action: 'deny' };
      const sameExtensionOrigin = (() => {
        const cur = extensionOrigin(wc.getURL());
        const next = extensionOrigin(details.url);
        return Boolean(cur && next && cur === next);
      })();
      if (details.url !== 'about:blank' && details.url !== '' && !isAllowedUrl(details.url) && !sameExtensionOrigin) return { action: 'deny' };
      // A page in an agent's hands opens only what its guard allows, and never a window of its
      // own: what it opens is a tab, in the same hands, held to the same guard before it loads
      // anything.
      const guard = owner.guard;
      if (guard && details.url !== 'about:blank' && details.url !== '' && !mayGo(guard, details.url, true)) {
        this.stopped(owner, 'popup', details.url);
        return { action: 'deny' };
      }
      const popup = !guard && details.disposition === 'new-window' && /(^|,)\s*(width|height|popup)\s*(=|,|$)/i.test(details.features);
      const tabWebPreferences = {
        session: rec.session,
        sandbox: true,
        contextIsolation: true,
        preload: this.opts.preloads.tab,
        nodeIntegrationInSubFrames: true,
      };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          webPreferences: tabWebPreferences,
        },
        createWindow: (options) => {
          const mergedPrefs = { ...options.webPreferences, ...tabWebPreferences };
          if (popup) {
            const forward = this.opts.takesKeyboard?.() ?? true;
            const display = electronScreen.getDisplayNearestPoint(electronScreen.getCursorScreenPoint());
            const safeOpts = sanitizePopupOptions(options as Record<string, unknown>, display.workArea);
            const attachedWc = (options as unknown as { webContents?: WebContents }).webContents;
            const childOpts: Electron.BrowserWindowConstructorOptions = {
              ...safeOpts,
              title: formatPopupTitle(details.url),
              webPreferences: mergedPrefs,
              parent: undefined,
              ...(forward ? {} : { show: false }),
            };
            if (attachedWc) (childOpts as unknown as { webContents: WebContents }).webContents = attachedWc;
            const child = new BrowserWindow(childOpts);
            if (!forward) child.showInactive();
            const cwc = child.webContents;
            const syncTitle = (pageTitle?: string): void => {
              if (!child.isDestroyed()) child.setTitle(formatPopupTitle(cwc.getURL() || details.url, pageTitle));
            };
            child.on('page-title-updated', (e, title) => {
              e.preventDefault();
              syncTitle(title);
            });
            cwc.on('did-navigate', () => syncTitle(cwc.getTitle()));
            cwc.on('did-navigate-in-page', () => syncTitle(cwc.getTitle()));
            owner.windows.add(child);
            const popupWcId = cwc.id;
            this.popupOwners.set(popupWcId, owner);
            cwc.once('destroyed', () => this.popupOwners.delete(popupWcId));
            child.once('closed', () => {
              owner.windows.delete(child);
              this.hiddenPopups.delete(child);
              this.popupOwners.delete(popupWcId);
            });
            this.suppressHiddenDialogs(cwc, rec.spaceId);
            rec.extensions.registerTab(cwc);
            rec.extensions.noteOpened(wc, cwc, details.url);
            this.introduce(rec, cwc);
            // A popup is part of the browser: focusing it isn't the browser losing focus.
            child.on('focus', () => this.windowFocus(1));
            child.on('blur', () => this.checkFocus());
            this.wireOpens(rec, cwc, owner);
            if (!owner.isDestroyed()) owner.emit('open', { url: details.url, kind: 'popup', background: false, view: null });
            return cwc;
          }
          // The engine made the page already (options.webContents). Only treat it as linked to its
          // opener when Chromium actually kept a live window.opener frame (noopener / modern
          // target="_blank" / ⌘-click leaves child.wc.opener === null).
          const view = new WebContentsView({ webContents: (options as { webContents?: WebContents }).webContents, webPreferences: mergedPrefs });
          const child = this.wire(rec, view);
          child.volume = owner.volume;
          if (owner.guard) this.guard(child, owner.guard);
          rec.extensions.noteOpened(wc, child.wc, details.url);
          const click = owner.lastClick && Date.now() - owner.lastClick.at < 1500 ? { meta: owner.lastClick.meta, shift: owner.lastClick.shift } : undefined;
          const linked = child.wc.opener !== null;
          if (owner.isDestroyed()) setImmediate(() => child.wc.close());
          else owner.emit('open', { url: details.url, kind: 'tab', background: details.disposition === 'background-tab', modifiers: click, view: child, linked });
          return child.wc;
        },
      };
    });
  }

  // Browser-internal fetch through a space's session (e.g. favicons), attributed to its owning
  // view across redirect hops by Chromium request ID so un-warped favicons never trigger H6 while
  // fenced views' favicons stay strictly inside their guard sites.
  private async fetchInternal(rec: PartitionRecord, owner: ElectronView, url: string, init?: RequestInit): Promise<Response> {
    const entry: InternalFetchEntry = { view: owner, fallbackSites: owner.guard?.sites ?? null };
    const queue = rec.internalFetches.get(url);
    if (queue) queue.push(entry);
    else rec.internalFetches.set(url, [entry]);
    try {
      return await rec.session.fetch(url, init);
    } finally {
      const cur = rec.internalFetches.get(url);
      if (cur) {
        const idx = cur.indexOf(entry);
        if (idx >= 0) cur.splice(idx, 1);
        if (!cur.length) rec.internalFetches.delete(url);
      }
    }
  }

  private async decodeFavicon(res: Response): Promise<string | null> {
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok || buf.length === 0 || buf.length > 512 * 1024) return null;
    const img = nativeImage.createFromBuffer(buf);
    if (!img.isEmpty()) return `data:image/png;base64,${img.resize({ width: 32, height: 32, quality: 'best' }).toPNG().toString('base64')}`;
    if (buf.length <= 24 * 1024 && /^image\/(x-icon|vnd\.microsoft\.icon|svg\+xml|gif|webp)$/.test(type)) {
      return `data:${type};base64,${buf.toString('base64')}`;
    }
    return null;
  }

  // Fetches a favicon for a site-fenced view by validating the initial URL and every redirect hop
  // against the view's live guard.sites before any out-of-fence request can leave the browser.
  private async fetchFaviconFenced(rec: PartitionRecord, v: ElectronView, initialUrl: string): Promise<string | null> {
    let current = initialUrl;
    const MAX_REDIRECTS = 5;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (v.isDestroyed()) return null;
      const sites = v.guard?.sites ?? null;
      if (sites && !siteAllowed(sites, current)) {
        this.stopped(v, 'request', current, 'favicon');
        return null;
      }
      let res: Response;
      try {
        res = await this.fetchInternal(rec, v, current, { redirect: 'manual' });
      } catch {
        return null;
      }
      if (res.type === 'opaqueredirect') return null;
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) return null;
        let next: string;
        try {
          next = new URL(loc, current).href;
        } catch {
          return null;
        }
        if (!/^https?:/i.test(next)) return null;
        current = next;
        continue;
      }
      return await this.decodeFavicon(res);
    }
    return null;
  }

  // A site's icon, fetched through the space's own session so the request carries that identity
  // and no other, and shrunk so a hundred tabs' icons stay small in the saved state.
  private async favicon(rec: PartitionRecord, v: ElectronView, urls: string[]): Promise<void> {
    const url = urls.find((u) => /^https?:/i.test(u));
    if (!url || v.isDestroyed()) return;
    if (v.guard?.sites) {
      const data = await this.fetchFaviconFenced(rec, v, url);
      if (!v.isDestroyed()) v.emit('favicon', data);
      return;
    }
    const key = `${rec.spaceId} ${url}`;
    if (!this.favicons.has(key)) {
      let data: string | null = null;
      try {
        const res = await this.fetchInternal(rec, v, url);
        data = await this.decodeFavicon(res);
      } catch {}
      if (this.favicons.size > 500) this.favicons.clear();
      this.favicons.set(key, data);
    }
    if (!v.isDestroyed()) v.emit('favicon', this.favicons.get(key) ?? null);
  }

  place(view: EngineView, bounds: Rect | null): void {
    const v = view as ElectronView;
    v.bounds = bounds && bounds.width > 0 && bounds.height > 0 ? roundRect(bounds) : null;
    // A held page keeps the size it was last shown at, so going to look at it and away again
    // doesn't lay it out twice.
    if (v.bounds && v.held) v.held = { width: v.bounds.width, height: v.bounds.height };
    this.arrange(v);
  }

  // Puts the view where it belongs: in your window where it is shown; or, for a page an agent
  // holds that isn't shown, set aside in the window that is never shown; or nowhere. And its
  // shield over it while it is shown and shielded.
  private arrange(v: ElectronView): void {
    const win = this.opts.window();
    if (!win || win.isDestroyed() || v.wc.isDestroyed()) return;
    if (v.bounds) {
      this.takeBack(v);
      if (!v.shown) win.contentView.addChildView(v.view);
      v.shown = true;
      v.view.setBounds(v.bounds);
    } else {
      if (v.shown) win.contentView.removeChildView(v.view);
      v.shown = false;
      if (v.held) this.setAside(v, v.held);
      else this.takeBack(v);
    }
    if (v.shielded && v.bounds) {
      const cover = this.coverOf(v);
      // Added after the page, so it lies over it. Not added again while it's there: that would
      // lift it over anything opened since.
      if (!v.coverShown) win.contentView.addChildView(cover);
      v.coverShown = true;
      cover.setBounds(v.bounds);
    } else if (v.cover && v.coverShown) {
      win.contentView.removeChildView(v.cover);
      v.coverShown = false;
    }
    this.tidyAside();
    if (v.shown || v.coverShown) this.opts.onArranged?.();
  }

  // The window held pages are set aside in. It is never shown, can't take the keyboard or a
  // click, and is in no list of windows. It is made when the first page is set aside and
  // closed when no page is held any more.
  private asideWindow(): BaseWindow {
    if (this.asideWin && !this.asideWin.isDestroyed()) return this.asideWin;
    const room = new BaseWindow({
      show: false,
      frame: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hiddenInMissionControl: true,
      enableLargerThanScreen: true,
      width: 800,
      height: 600,
    });
    room.excludedFromShownWindowsMenu = true;
    room.setIgnoreMouseEvents(true);
    // Nothing shows it. If something ever does, it is hidden again at once, and the log says so.
    room.on('show', () => {
      this.log('engine', 'the window that keeps lent pages was shown, and is hidden again');
      if (!room.isDestroyed()) room.hide();
    });
    // If it ever goes while pages are in it, they are in no window: the next time each is
    // arranged it is put in a new one.
    room.on('closed', () => {
      if (this.asideWin === room) this.asideWin = null;
      for (const o of this.views.values()) o.aside = false;
    });
    this.asideWin = room;
    return room;
  }

  private setAside(v: ElectronView, size: { width: number; height: number }): void {
    const room = this.asideWindow();
    if (!v.aside) room.contentView.addChildView(v.view);
    v.aside = true;
    v.view.setBounds({ x: 0, y: 0, width: size.width, height: size.height });
    // As large as the largest page in it, so every page there lies wholly inside it; and where
    // your window is, so a page is on the same screen, at the same scale, when you go to look.
    let width = 1;
    let height = 1;
    for (const o of this.views.values()) {
      if (!o.aside || !o.held) continue;
      width = Math.max(width, o.held.width);
      height = Math.max(height, o.held.height);
    }
    const win = this.opts.window();
    const at = win && !win.isDestroyed() ? win.getContentBounds() : room.getBounds();
    const now = room.getBounds();
    if (now.x !== at.x || now.y !== at.y || now.width !== width || now.height !== height) room.setBounds({ x: at.x, y: at.y, width, height });
  }

  // Out of the window that is never shown, if it is in it.
  private takeBack(v: ElectronView): void {
    if (!v.aside) return;
    v.aside = false;
    const room = this.asideWin;
    if (!room || room.isDestroyed()) return;
    try {
      room.contentView.removeChildView(v.view);
    } catch {}
  }

  // Closes the window that is never shown once no page is held: nothing is kept for no reason.
  private tidyAside(): void {
    const room = this.asideWin;
    if (!room) return;
    for (const o of this.views.values()) if (o.held) return;
    this.asideWin = null;
    if (!room.isDestroyed()) room.destroy();
  }

  // The page that covers a shielded one. It is as inert as a page can be: no scripts, nothing it
  // can load, nowhere it can go, nothing it may ask for.
  private coverOf(v: ElectronView): WebContentsView {
    if (v.cover) return v.cover;
    const ses = session.fromPartition(SHIELD_PARTITION);
    if (!this.shieldSession) {
      this.shieldSession = true;
      ses.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }));
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
    }
    const cover = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, javascript: false } });
    cover.setBackgroundColor('#00000000');
    const cwc = cover.webContents;
    cwc.setWindowOpenHandler(() => ({ action: 'deny' }));
    cwc.on('will-navigate', (e) => e.preventDefault());
    // Something dropped on it would otherwise open in it.
    cwc.on('did-navigate', (_e, url) => {
      if (url !== SHIELD_PAGE && !cwc.isDestroyed()) void cwc.loadURL(SHIELD_PAGE).catch(() => {});
    });
    cwc.on('input-event', (_e, input) => {
      if ((input.type === 'mouseDown' || input.type === 'rawKeyDown' || input.type === 'keyDown') && !v.isDestroyed()) v.emit('shield-pressed');
    });
    void cwc.loadURL(SHIELD_PAGE).catch(() => {});
    v.cover = cover;
    return cover;
  }

  private dropCover(v: ElectronView): void {
    const cover = v.cover;
    if (!cover) return;
    v.cover = null;
    const win = this.opts.window();
    if (v.coverShown && win && !win.isDestroyed()) win.contentView.removeChildView(cover);
    v.coverShown = false;
    if (!cover.webContents.isDestroyed()) cover.webContents.close();
  }

  /* ---------- a page in an agent's hands ---------- */

  // Runs something with the page's debugger, one use at a time. With an agent's channel open
  // the debugger is attached already and stays so; otherwise it's attached for the length of
  // the call.
  private debug<T>(v: ElectronView, fn: (send: life.Send) => Promise<T>): Promise<T> {
    const run = (): Promise<T> => {
      if (v.wc.isDestroyed()) return Promise.reject(new Error('the page is gone'));
      if (v.channel) return fn((method, params) => v.wc.debugger.sendCommand(method, params));
      return life.withDebugger(v.wc, fn);
    };
    const result = v.debugging.then(run, run);
    v.debugging = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private debugging(view: EngineView): life.Debugging {
    return (fn) => this.debug(view as ElectronView, fn);
  }

  // Whether you are the one at this page: it is in nobody's hands, or it is in front of you and
  // you have taken control of it.
  private yours(v: ElectronView): boolean {
    return !v.held || (Boolean(v.bounds) && !v.shielded);
  }

  // Whether a page's own print() may bring up the print panel: only where you are at the page.
  // (A page the engine doesn't know is a window of its own in front of you.)
  private mayPrint(v: ElectronView | undefined): boolean {
    if (v && this.hiddenSpaces.has(v.partition.spaceId)) return false;
    return !v || this.yours(v);
  }

  // The same answer, for the end-to-end test to read before it lets a lent page ask.
  printAllowed(view: EngineView): boolean {
    return this.mayPrint(view as ElectronView);
  }

  // A held page counts as the page in front for as long as its channel is open, whatever its
  // window is doing: covered, minimised, behind a locked screen, or never shown at all. This is
  // Chromium's own switch for automation ("emulate a focused page"): every frame of the page,
  // those from other sites too, keeps drawing and taking the agent's input, and the page is
  // told it has the focus. It lasts as long as the debugger stays attached, so it is switched on
  // for every new channel. Without a channel nobody is driving, and what `hold` asks for (no
  // slowing down, said again on every navigation) keeps the page itself drawing.
  private async keepLive(v: ElectronView): Promise<void> {
    if (!v.channel || v.channel.closed || v.wc.isDestroyed()) return;
    try {
      await v.wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: Boolean(v.held) });
    } catch (e) {
      if (v.held && !v.wc.isDestroyed()) this.log('engine', `couldn't keep a lent page in front for its agent: ${(e as Error).message}`);
    }
  }

  // A file field's chooser is a panel of the Mac's on the page's window, for picking from this
  // Mac's files. While an agent is the one driving a page, a click of its on a file field must
  // put no such panel on your screen. (Measured: for a page in the window that is never shown
  // the panel can't come up at all and the field is told "cancelled"; for a page you are
  // watching, it would come up over your window.) So Chromium's own switch for automation is
  // on for as long as an agent drives: no panel is asked for. An agent that listens to the page
  // hears that a chooser was wanted, and one on this Mac that was lent the page with scripts may
  // then name the files itself; for anyone else the click does nothing. Nothing is left waiting
  // in the page either way. The switch is off again the moment you take control, so a file field
  // you click yourself opens the panel as it always did; and it goes with the channel, so a
  // page that has been returned is as it was. An agent can't turn it: the bridge answers its
  // own request for this without sending it (agent-policy.ts), and the channel doesn't pass on
  // a request to switch off the domain it depends on.
  //
  // What it doesn't reach: a file field in a frame from another site, which runs in a process
  // of its own that this channel doesn't speak to. In the window that is never shown that
  // field's panel can't come up either; on a page you are watching, it can.
  private keepChooser(v: ElectronView): Promise<void> {
    const turn = async (): Promise<void> => {
      const channel = v.channel;
      if (!channel || channel.closed || v.wc.isDestroyed()) return;
      // Read when its turn comes: what counts is who is driving now, not who was when this
      // was asked for.
      const on = Boolean(v.held) && v.shielded;
      try {
        await channel.keepChooser(on);
        if (v.channel === channel && !channel.closed) v.chooserKept = on;
      } catch (e) {
        if (on && !channel.closed && !v.wc.isDestroyed()) this.log('engine', `couldn't keep a lent page's file chooser off your screen: ${(e as Error).message}`);
      }
    };
    v.chooserTurn = v.chooserTurn.then(turn, turn);
    return v.chooserTurn;
  }

  // Electron answers a page's alert() and confirm() with a box on the page's window, and the
  // page waits for it. A page that only an agent is at is not yours to answer for, and its window
  // may be the one that is never shown; so its questions get no box. The agent is told, in the
  // debugging protocol's own way (Page.javascriptDialogOpening), and may answer
  // (Page.handleJavaScriptDialog). A question nobody answers in time, or that nobody was told
  // of, is answered no; an alert is closed. (prompt() never gets this far: Electron's pages
  // don't have it.)
  //
  // Electron hands these over through an event that isn't part of its documented surface. If a
  // later Electron does it another way, the log says so once, and the end-to-end test fails.
  private ownDialogs(v: ElectronView): void {
    const wc = v.wc as unknown as { listeners(name: string): DialogListener[]; removeAllListeners(name: string): void; on(name: string, listener: (...args: any[]) => void): void };
    const builtin = wc.listeners('-run-dialog');
    if (builtin.length === 0) {
      if (!this.dialogsWarned) this.log('error', "this Electron doesn't hand a page's alert() and confirm() to the app the way Bulkhead expects: a page in an agent's hands could put a box on your screen");
      this.dialogsWarned = true;
      return;
    }
    wc.removeAllListeners('-run-dialog');
    wc.on('-run-dialog', (info: DialogInfo, answer: DialogAnswer) => {
      // A space concealed by Privacy Lock (including its incognito companion partitions) must never raise modal alert()/confirm() sheets over the window.
      if (this.hiddenSpaces.has(v.partition.spaceId)) {
        const kind = String(info?.dialogType ?? 'alert');
        try {
          answer(kind === 'alert', '');
        } catch {}
        return;
      }
      if (this.yours(v)) {
        for (const l of builtin) l.call(v.wc, info, answer);
        return;
      }
      // One at a time: a page waits for its answer. One left over is answered first.
      this.dropDialog(v, true);
      const kind = String(info?.dialogType ?? 'alert');
      const heard = Boolean(v.channel && !v.channel.closed && v.channel.hearsPage);
      const wait = heard ? (this.opts.dialogWaitMs ?? DIALOG_WAIT_MS) : 0;
      const settle = (): void => {
        if (v.dialog?.answer !== answer) return;
        this.log('agent', `a lent page asked something (${kind}) and ${heard ? "its agent didn't answer in time" : 'nobody was listening'}: answered ${kind === 'alert' ? 'by closing it' : 'no'}`);
        this.dropDialog(v, true);
      };
      v.dialog = { answer, kind, timer: setTimeout(settle, wait) };
    });
    // Chromium takes a question back when the page goes somewhere else. Electron's own listener
    // closes any box of its own; ours stops waiting.
    wc.on('-cancel-dialogs', () => this.dropDialog(v));
  }

  // Stops waiting for an answer to a held page's question; with `answer`, answers it: no, or for
  // an alert, closed. Answering one the agent already answered does nothing.
  private dropDialog(v: ElectronView, answer = false): void {
    const d = v.dialog;
    if (!d) return;
    v.dialog = null;
    clearTimeout(d.timer);
    if (!answer || v.wc.isDestroyed()) return;
    try {
      d.answer(d.kind === 'alert', '');
    } catch {}
  }

  targetId(view: EngineView): Promise<string> {
    const v = view as ElectronView;
    if (v.targetId) return Promise.resolve(v.targetId);
    return this.debug(v, async (send) => {
      v.targetId ??= String((await send('Target.getTargetInfo')).targetInfo.targetId);
      return v.targetId;
    });
  }

  attach(view: EngineView): Promise<DebugChannel> {
    const v = view as ElectronView;
    const open = async (): Promise<DebugChannel> => {
      if (v.wc.isDestroyed()) throw new Error('the page is gone');
      // One channel at a time: the one before ends, and with it everything it had switched on.
      v.channel?.end('replaced');
      const dbg = v.wc.debugger;
      if (dbg.isAttached()) throw new Error('another debugger is attached to this tab');
      dbg.attach('1.3');
      const channel = new ElectronChannel(v.wc, (ended) => {
        if (v.channel !== ended) return;
        v.channel = null;
        // What was switched on for the channel went with it.
        v.chooserKept = false;
      });
      v.channel = channel;
      try {
        v.targetId ??= String(((await dbg.sendCommand('Target.getTargetInfo')) as { targetInfo: { targetId: string } }).targetInfo.targetId);
      } catch (e) {
        channel.end('failed');
        throw e;
      }
      if (channel.closed) throw new Error('the page is no longer available');
      await this.keepLive(v);
      await this.keepChooser(v);
      if (v.guard?.sites) {
        // H6 defense-in-depth: bypass Service Workers on site-fenced lent pages alongside webRequest fencing.
        await dbg.sendCommand('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
      }
      // No agent is given a channel to a page that still has in it what isn't on the web (see
      // emptyOffWeb): looked for once more here, and refused if it can't be emptied.
      await v.cleared;
      if (this.offWebFrames(v).length) await this.emptyOffWeb(v);
      if (channel.closed) throw new Error('the page is no longer available');
      if (this.offWebFrames(v).length) {
        channel.end('failed');
        throw new Error("an extension's frame is still in this page and couldn't be emptied");
      }
      return channel;
    };
    const result = v.debugging.then(open, open);
    v.debugging = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  detach(view: EngineView): void {
    (view as ElectronView).channel?.end('detached');
  }

  guard(view: EngineView, guard: ViewGuard | null): void {
    const v = view as ElectronView;
    if (v.wc.isDestroyed()) return;
    const sited = Boolean(v.guard?.sites);
    v.guard = guard ? { sites: guard.sites ? [...guard.sites] : null } : null;
    // The request watch covers every request only while some page of the space has a list.
    if (sited !== Boolean(v.guard?.sites)) {
      const rec = this.partitions.get(v.partition.spaceId);
      if (rec) this.watchRequests(rec);
    }
    if (v.guard) this.clearOffWeb(v);
  }

  // Empties what isn't on the web out of a guarded page, after whatever emptying is under way.
  private clearOffWeb(v: ElectronView): void {
    const empty = (): Promise<void> => this.emptyOffWeb(v);
    v.cleared = v.cleared.then(empty, empty);
  }

  // The frames of a guarded page that aren't on the web. The guard stops one from loading, so
  // these were there before the page was guarded.
  private offWebFrames(v: ElectronView): WebFrameMain[] {
    if (v.wc.isDestroyed() || !v.guard) return [];
    try {
      return v.wc.mainFrame.framesInSubtree.filter((f) => Boolean(f.parent) && offWeb(f.url));
    } catch {
      return [];
    }
  }

  // An extension's own page that was already in a frame of the page when it came into an
  // agent's hands: a password manager's menu, left open. A pick in it fills from your vault, and
  // nothing marks an agent's click as other than a person's. So each such frame is sent to an
  // empty page. The frame has to do the going itself and may not answer, so it isn't waited
  // for: it is looked for again, a few times, until it is gone. No agent is given a channel to
  // the page meanwhile, or at all while one is still there (see attach). Never rejects.
  private async emptyOffWeb(v: ElectronView): Promise<void> {
    for (let round = 0; round < 4; round++) {
      const frames = this.offWebFrames(v);
      if (!frames.length) return;
      for (const frame of frames) {
        if (round === 0) this.stopped(v, 'frame', frame.url, 'emptied as the page was lent');
        try {
          void frame.executeJavaScript('location.replace("about:blank")').catch(() => {});
        } catch {}
      }
      await new Promise<void>((done) => setTimeout(done, 40 * (round + 1)));
    }
    if (this.offWebFrames(v).length) this.log('engine', "a frame that isn't on the web is still in a lent page and couldn't be emptied: no agent is given a channel to that page");
  }

  hold(view: EngineView, size: { width: number; height: number } | null): void {
    const v = view as ElectronView;
    if (v.wc.isDestroyed()) return;
    const was = Boolean(v.held);
    v.held = size && size.width > 0 && size.height > 0 ? { width: Math.round(size.width), height: Math.round(size.height) } : null;
    if (was !== Boolean(v.held)) {
      // A page that isn't on screen is otherwise slowed down and stops drawing.
      v.wc.setBackgroundThrottling(!v.held);
      void this.keepLive(v);
      void this.keepChooser(v);
      // A question the page was asking an agent is over once the page is yours again.
      if (!v.held) this.dropDialog(v, true);
    }
    this.arrange(v);
  }

  shield(view: EngineView, on: boolean): void {
    const v = view as ElectronView;
    if (v.wc.isDestroyed()) return;
    const was = v.shielded;
    v.shielded = on;
    // Who is driving decides whether a file field may bring up its panel.
    if (was !== on) void this.keepChooser(v);
    // If the page has the keyboard, it goes to the window's own page, or what you type next
    // would still land in the page.
    if (on && v.wc.isFocused() && (this.opts.takesKeyboard?.() ?? true)) {
      const win = this.opts.window();
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.focus();
    }
    this.arrange(v);
    if (!on) {
      this.dropCover(v);
      // You are driving now: a question the page was asking the agent is answered no, so the
      // page isn't stuck on something you can't see.
      this.dropDialog(v, true);
    }
  }

  openWindows(view: EngineView): number {
    return (view as ElectronView).windows.size;
  }

  /* ---------- lifecycle ---------- */

  freeze(view: EngineView): Promise<void> {
    return life.freeze(this.debugging(view));
  }

  resume(view: EngineView): Promise<void> {
    return life.resume(this.debugging(view));
  }

  inspect(view: EngineView): Promise<PageFacts> {
    return life.inspect(this.debugging(view));
  }

  snapshot(view: EngineView, facts: PageFacts | null): SleepSnapshot {
    return life.snapshot((view as ElectronView).wc, facts);
  }

  async close(view: EngineView, options: { ask?: boolean } = {}): Promise<'closed' | 'refused' | 'timeout'> {
    const v = view as ElectronView;
    if (v.wc.isDestroyed()) return 'closed';
    if (options.ask) {
      v.asking = true;
      try {
        return await life.closeAsking(v.wc);
      } finally {
        v.asking = false;
      }
    }
    v.held = null;
    this.place(v, null);
    v.wc.close();
    return 'closed';
  }

  wake(partition: Partition, snap: SleepSnapshot): EngineView {
    const v = this.createView(partition) as ElectronView;
    const rec = this.record(partition);
    // Handed to the tab's preload once, then dropped. See preload/tab.ts.
    v.pendingSession = snap.session;
    const entries = snap.entries.map((e) => ({ url: e.url, title: e.title, ...(e.pageState ? { pageState: e.pageState } : {}) }));
    const index = Math.min(Math.max(0, snap.index), Math.max(0, entries.length - 1));
    const targetUrl = entries[index]?.url || snap.url;
    const hasAllowedTarget = Boolean(targetUrl && isAllowedUrl(targetUrl));
    const simpleLoad = entries.length <= 1 && !entries[0]?.pageState;
    if (!hasAllowedTarget) {
      v.pendingSession = null;
      queueMicrotask(() => {
        if (!v.isDestroyed()) v.emit('loading', false);
      });
      return v;
    }
    void rec.ready
      .then(async () => {
        if (v.wc.isDestroyed()) return;
        if (simpleLoad) {
          await v.wc.loadURL(targetUrl);
          return;
        }
        let restoreDone = false;
        let committed = false;
        let failed = false;
        let recovered = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
        const cleanup = (): void => {
          if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          if (v.wc.isDestroyed()) return;
          v.wc.off('did-navigate', onNavigate);
          v.wc.off('dom-ready', onDomReady);
          v.wc.off('did-fail-load', onFail);
          v.wc.off('did-stop-loading', onStop);
          v.wc.off('destroyed', cleanup);
        };
        const recover = (reason: string): void => {
          if (recovered || committed || failed || v.wc.isDestroyed()) return;
          recovered = true;
          cleanup();
          this.log('engine', `wake restore did not commit (${reason}), falling back to loadURL`);
          void v.wc.loadURL(targetUrl).catch((err: Error) => {
            this.log('engine', `wake fallback loadURL failed: ${err.message}`);
            if (!v.wc.isDestroyed() && !v.wc.isLoading()) v.emit('loading', false);
          });
        };
        const onNavigate = (_e: unknown, url: string): void => {
          if (url && url !== 'about:blank') {
            committed = true;
            cleanup();
          }
        };
        const onDomReady = (): void => {
          const cur = v.wc.getURL();
          if (cur && cur !== 'about:blank') {
            committed = true;
            cleanup();
          }
        };
        const onFail = (_e: unknown, errorCode: number, _desc: string, _url: string, isMainFrame: boolean): void => {
          if (isMainFrame && errorCode !== -3) {
            failed = true;
            cleanup();
          }
        };
        const onStop = (): void => {
          if (restoreDone && !committed && !failed) recover('stopped without commit');
        };
        v.wc.on('did-navigate', onNavigate);
        v.wc.on('dom-ready', onDomReady);
        v.wc.on('did-fail-load', onFail);
        v.wc.on('did-stop-loading', onStop);
        v.wc.on('destroyed', cleanup);
        try {
          await v.wc.navigationHistory.restore({ entries, index });
        } catch (e) {
          cleanup();
          this.log('engine', `wake restore failed, falling back to loadURL: ${(e as Error).message}`);
          if (!v.wc.isDestroyed()) await v.wc.loadURL(targetUrl);
          return;
        }
        restoreDone = true;
        if (v.wc.isDestroyed() || committed || failed) {
          cleanup();
          return;
        }
        if (!v.wc.isLoading()) {
          recover('idle without commit');
        } else {
          // Restore started loading asynchronously; if it stalls without committing a real
          // document or reporting a real error, force loadURL(targetUrl) so the page never hangs blank.
          fallbackTimer = setTimeout(() => {
            if (!committed && !failed && !v.wc.isDestroyed()) recover('timeout without commit');
          }, 4000);
          fallbackTimer.unref();
        }
      })
      .catch((e: Error) => {
        this.log('engine', `wake failed: ${e.message}`);
        if (!v.wc.isDestroyed() && !v.wc.isLoading()) v.emit('loading', false);
      })
      .finally(() => {
        v.pendingSession = null;
      });
    return v;
  }

  setMuted(view: EngineView, muted: boolean): void {
    const v = view as ElectronView;
    if (!v.wc.isDestroyed()) v.wc.setAudioMuted(muted);
  }

  isAudible(view: EngineView): boolean {
    const v = view as ElectronView;
    return !v.isDestroyed() && v.wc.isCurrentlyAudible();
  }

  mediaAction(view: EngineView, action: MediaAction, opts?: { fallbackOnly?: boolean }): void {
    const v = view as ElectronView;
    if (v.isDestroyed() || v.wc.isCrashed() || !isMediaAction(action)) return;
    try {
      let target = v.wc.mainFrame;
      if (!target) return;
      if (v.mediaFrameId !== null) {
        const sub = target.framesInSubtree.find((f) => f.frameTreeNodeId === v.mediaFrameId);
        if (sub) target = sub;
      }
      target.send('bulkhead:media-action', { action, fallbackOnly: Boolean(opts?.fallbackOnly) });
    } catch {}
  }

  setVolume(view: EngineView, volume: number): void {
    const v = view as ElectronView;
    if (v.isDestroyed()) return;
    const clamped = clampVolume(volume);
    if (clamped === null) return;
    this.defaultVolume = clamped;
    v.volume = clamped;
    if (v.wc.isCrashed()) return;
    try {
      for (const frame of v.wc.mainFrame.framesInSubtree) {
        try {
          frame.send('bulkhead:volume', clamped);
        } catch {}
      }
    } catch {}
  }

  trustCertificate(partition: Partition, server: string, fingerprint: string): void {
    const rec = this.partitions.get(partition.spaceId);
    if (!rec) return;
    rec.trusted.set(server, fingerprint);
    this.watchRequests(rec);
  }

  async distrustCertificate(partition: Partition, server: string): Promise<void> {
    const rec = this.partitions.get(partition.spaceId);
    if (!rec) return;
    rec.trusted.delete(server);
    rec.overridden.delete(server);
    this.watchRequests(rec);
    // A connection made on the certificate would go on being used, so they are all closed: the
    // next request has to be shown the certificate again, and is refused.
    await rec.session.closeAllConnections().catch((e: Error) => this.log('engine', `couldn't close ${rec.spaceId}'s connections: ${e.message}`));
  }

  unverified(view: EngineView): boolean {
    const server = serverOf(view.url());
    return Boolean(server && this.partitions.get(view.partition.spaceId)?.overridden.has(server));
  }

  find(view: EngineView, text: string, options: { forward?: boolean; next?: boolean } = {}): void {
    const v = view as ElectronView;
    if (v.wc.isDestroyed() || !text) return;
    // Electron's `findNext` means the opposite of its name: true starts a new search.
    v.wc.findInPage(text, { forward: options.forward !== false, findNext: !options.next });
  }

  stopFind(view: EngineView): void {
    const v = view as ElectronView;
    if (!v.wc.isDestroyed()) v.wc.stopFindInPage('clearSelection');
  }

  async capture(view: EngineView, mode: 'visible' | 'full'): Promise<Uint8Array> {
    const wc = (view as ElectronView).wc;
    if (mode === 'visible') {
      // A page that has only just been shown may not have drawn a frame yet: give it a moment.
      for (let attempt = 0; ; attempt++) {
        try {
          return (await wc.capturePage()).toPNG();
        } catch (e) {
          if (attempt >= 8 || wc.isDestroyed()) throw e;
          await new Promise((r) => setTimeout(r, 150));
        }
      }
    }
    // The whole page: Chromium draws beyond the viewport for the picture, so nothing scrolls.
    return this.debug(view as ElectronView, async (send) => {
      const { cssContentSize } = await send('Page.getLayoutMetrics');
      const clip = { x: 0, y: 0, width: Math.ceil(cssContentSize.width), height: Math.min(Math.ceil(cssContentSize.height), 16000), scale: 1 };
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
      return Buffer.from(data, 'base64');
    });
  }

  crop(png: Uint8Array, rect: Rect): Uint8Array {
    return nativeImage.createFromBuffer(Buffer.from(png)).crop(roundRect(rect)).toPNG();
  }

  /* ---------- extensions ---------- */

  loadExtension(partition: Partition, dir: string): Promise<ExtensionHandle> {
    return this.record(partition).extensions.load(dir);
  }

  async unloadExtension(partition: Partition, extensionId: string): Promise<void> {
    await this.partitions.get(partition.spaceId)?.extensions.unload(extensionId);
  }

  async unloadExtensions(partition: Partition): Promise<void> {
    await this.partitions.get(partition.spaceId)?.extensions.unloadAll();
  }

  actions(spaceId: string, activeView: EngineView | null): ActionState[] {
    const rec = this.partitions.get(spaceId);
    return rec ? rec.extensions.actions(activeView ? (activeView as ElectronView).wc : null) : [];
  }

  openActionPopup(spaceId: string, extensionId: string, anchor: { right: number; bottom: number }): void {
    this.partitions.get(spaceId)?.extensions.openPopup(extensionId, anchor);
  }

  openExtensionOptions(spaceId: string, extensionId: string): boolean {
    return this.partitions.get(spaceId)?.extensions.openOptionsPage(extensionId) ?? false;
  }

  // Suppresses alert()/confirm() on secondary popup BrowserWindows while their partition is hidden.
  private suppressHiddenDialogs(wc: WebContents, spaceId: string): void {
    const raw = wc as unknown as { listeners(name: string): DialogListener[]; removeAllListeners(name: string): void; on(name: string, listener: (...args: any[]) => void): void };
    const builtin = raw.listeners('-run-dialog');
    if (builtin.length === 0) return;
    raw.removeAllListeners('-run-dialog');
    raw.on('-run-dialog', (info: DialogInfo, answer: DialogAnswer) => {
      if (this.hiddenSpaces.has(spaceId)) {
        const kind = String(info?.dialogType ?? 'alert');
        try {
          answer(kind === 'alert', '');
        } catch {}
        return;
      }
      for (const l of builtin) l.call(wc, info, answer);
    });
  }

  setSpaceHidden(spaceId: string, hidden: boolean): void {
    if (hidden) {
      this.hiddenSpaces.add(spaceId);
      this.opts.permissions.cancel?.(spaceId);
      for (const v of this.views.values()) {
        if (v.partition.spaceId !== spaceId) continue;
        this.dropDialog(v, true);
        for (const child of v.windows) {
          if (!child.isDestroyed() && child.isVisible()) {
            child.hide();
            this.hiddenPopups.add(child);
          }
        }
      }
      return;
    }
    this.hiddenSpaces.delete(spaceId);
    for (const v of this.views.values()) {
      if (v.partition.spaceId !== spaceId) continue;
      for (const child of v.windows) {
        if (this.hiddenPopups.delete(child) && !child.isDestroyed()) {
          if (this.opts.takesKeyboard?.() ?? true) child.show();
          else child.showInactive();
        }
      }
    }
  }

  closeActionPopups(): void {
    for (const rec of this.partitions.values()) rec.extensions.closePopup();
  }

  // Returns live lock states reported by loaded extensions across all open spaces.
  extensionLockStates(): { spaceId: string; extensionId: string; name: string; lock: 'locked' | 'unlocked' | null }[] {
    const out: { spaceId: string; extensionId: string; name: string; lock: 'locked' | 'unlocked' | null }[] = [];
    for (const [spaceId, rec] of this.partitions) {
      for (const s of rec.extensions.lockStates()) out.push({ spaceId, ...s });
    }
    return out;
  }

  /* ---------- for the host ---------- */

  // Extensions hear WINDOW_ID_NONE only when none of the app's windows has focus: moving to a
  // sign-in popup or the 1Password popup keeps "window 1" focused, as clicking within Chrome would.
  windowFocus(windowId: number): void {
    if (windowId === this.lastFocus) return;
    this.lastFocus = windowId;
    for (const rec of this.partitions.values()) rec.extensions.focusChanged(windowId);
  }

  checkFocus(): void {
    setTimeout(() => {
      if (!this.quitting && !BrowserWindow.getFocusedWindow()) this.windowFocus(-1);
    }, 50);
  }

  spaceOf(wc: WebContents): string | null {
    return this.bySession.get(wc.session)?.spaceId ?? null;
  }

  // Where a page is drawn in the window, for the end-to-end test to compare with the shell's frame.
  boundsOf(view: EngineView): Rect {
    return (view as ElectronView).view.getBounds();
  }

  webContentsOf(view: EngineView): WebContents {
    return (view as ElectronView).wc;
  }

  // What holds a page in an agent's hands, as the engine has it, for the end-to-end test: where
  // it may go, where it is kept while unseen and whether it keeps drawing there, whether your
  // input is kept off it and by what, and whether a debugging channel is open on it.
  shieldState(view: EngineView): { guard: ViewGuard | null; held: boolean; parked: boolean; inWindow: boolean; aside: { visible: boolean; focused: boolean; holds: number; bounds: Rect } | null; shielded: boolean; covered: boolean; coverAbove: boolean; coverBounds: Rect | null; pageBounds: Rect; coverUrl: string | null; channel: boolean; throttled: boolean; chooserKept: boolean } {
    const v = view as ElectronView;
    const cover = v.cover && !v.cover.webContents.isDestroyed() ? v.cover : null;
    const win = this.opts.window();
    const order = win && !win.isDestroyed() ? win.contentView.children : [];
    const room = this.asideWin && !this.asideWin.isDestroyed() ? this.asideWin : null;
    return {
      guard: v.guard ? { sites: v.guard.sites ? [...v.guard.sites] : null } : null,
      held: Boolean(v.held),
      // Set aside, unseen: in the window that is never shown, and no part of yours.
      parked: v.aside,
      inWindow: order.includes(v.view),
      aside: room ? { visible: room.isVisible(), focused: room.isFocused(), holds: room.contentView.children.length, bounds: room.getBounds() } : null,
      shielded: v.shielded,
      covered: v.coverShown,
      // The cover lies over the page: later among the window's views is nearer the front.
      coverAbove: Boolean(cover && v.coverShown && order.indexOf(cover) > order.indexOf(v.view) && order.indexOf(v.view) >= 0),
      coverBounds: cover && v.coverShown ? cover.getBounds() : null,
      pageBounds: v.view.getBounds(),
      coverUrl: cover ? cover.webContents.getURL() : null,
      channel: Boolean(v.channel && !v.channel.closed),
      throttled: v.wc.isDestroyed() ? true : v.wc.getBackgroundThrottling(),
      // Whether a file field's chooser is being kept off the screen.
      chooserKept: v.chooserKept,
    };
  }

  // The page that lies over a shielded one, for the end-to-end test to click on as you would.
  coverContentsOf(view: EngineView): WebContents | null {
    const v = view as ElectronView;
    return v.cover && v.coverShown && !v.cover.webContents.isDestroyed() ? v.cover.webContents : null;
  }

  // What each renderer process is, for memory reports.
  processRoles(): Map<number, string> {
    const roles = new Map<number, string>();
    for (const v of this.views.values()) {
      const pid = v.pid();
      if (pid) roles.set(pid, `${v.partition.spaceId} page`);
    }
    return roles;
  }

  // The native-messaging health of every open space, for the log.
  bridgeStats(): { spaceId: string; open: number; toHost: number; fromHost: number; errors: number }[] {
    return [...this.partitions.values()].map((rec) => ({ spaceId: rec.spaceId, open: rec.extensions.bridge.stats.open, toHost: rec.extensions.bridge.stats.toHost, fromHost: rec.extensions.bridge.stats.fromHost, errors: rec.extensions.bridge.stats.errors.length }));
  }

  // Writes every open space's session cookies to disk, so a restart (or a crash) keeps you signed
  // in. Called on a timer and at quit.
  async saveSessionCookies(): Promise<void> {
    const jar = this.opts.sessionCookies;
    if (!jar) return;
    for (const rec of this.partitions.values()) {
      if (rec.options.wipeOnClose) continue;
      await rec.ready;
      await saveSessionCookies(rec.session, cookieFile(jar.dir, rec.spaceId), jar.codec).catch((e: Error) => this.log('engine', `couldn't save ${rec.spaceId}'s session cookies: ${e.message}`));
    }
  }

  // Quit: close every native host, so no helper process outlives the app.
  shutdown(): void {
    this.quitting = true;
    for (const rec of this.partitions.values()) rec.extensions.dispose();
    for (const v of this.views.values()) this.dropDialog(v);
    const room = this.asideWin;
    this.asideWin = null;
    if (room && !room.isDestroyed()) room.destroy();
  }
}
