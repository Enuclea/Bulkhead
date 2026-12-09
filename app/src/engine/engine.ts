// The engine adapter: everything the product asks of the browser engine, and nothing more.
//
// The product logic (src/browser) only ever sees these types. Electron implements them in
// src/engine-electron. A move to another engine (decision D5) or to another Electron distribution
// (castlabs' ECS for Widevine, decision D13) replaces that folder, not the product.
//
// Pure types: this file may not import Electron or Node.

import type { MediaAction, MediaReport } from '../core/media.ts';
export type { MediaAction, MediaReport };

export type Rect = { x: number; y: number; width: number; height: number };

export type PartitionOptions = {
  // Incognito: storage is wiped when the space closes and again at startup.
  wipeOnClose?: boolean;
  proxy?: string;
};

// A space's identity: its own cookies, storage, cache and permissions.
export interface Partition {
  readonly spaceId: string;
  // Stable name derived from the space's id, never its display name.
  readonly name: string;
}

export type NavEntry = { url: string; title: string; pageState?: string };

export type SessionItems = { origin: string; items: Record<string, string> };

// What a sleeping tab keeps. `session` is held in memory only and never written to disk.
export type SleepSnapshot = {
  entries: NavEntry[];
  index: number;
  url: string;
  title: string;
  session: SessionItems | null;
  sleptAt: number;
};

// What a page would lose by sleeping, read just before freezing (a frozen page runs nothing).
export type PageFacts = { at: number; session: SessionItems | null; form: boolean; unloadListener: boolean };

export type NavState = { url: string; canGoBack: boolean; canGoForward: boolean };

export type OpenRequest = {
  url: string;
  // 'tab': a link or script asked for a new tab. 'popup': a sized window, such as a sign-in popup.
  kind: 'tab' | 'popup';
  background: boolean;
  // Whether ⌘ or ⇧ was held on the click that asked, when a click did.
  modifiers?: { meta: boolean; shift: boolean };
  // The engine has already created the page so it keeps its opener when one exists. Null for a
  // popup the engine shows itself.
  view: EngineView | null;
  // Whether the new page actually has a live browsing-context opener (window.opener !== null).
  // Omitted defaults fail-closed to true so callers that cannot check still link families.
  linked?: boolean;
};

export type ContextMenuInfo = {
  x: number;
  y: number;
  linkURL: string;
  srcURL: string;
  mediaType: string;
  selectionText: string;
  isEditable: boolean;
  misspelledWord: string;
  suggestions: string[];
  canCopy: boolean;
  canPaste: boolean;
  canCut: boolean;
  canSelectAll: boolean;
};

// A server, or a proxy on the way to it, asked for a user name and password: the browser's own
// sign-in box, which some firewalls and routers use in place of a sign-in page.
export type SignInRequest = {
  // Who is asking, as the connection knows it ("fw.example:8443"): never what a page says.
  host: string;
  // What the server calls what it is protecting. The server's own words, so shown as a quote.
  realm: string;
  // It is the proxy asking, not the site.
  proxy: boolean;
  // The connection isn't encrypted: what's typed is sent in the clear.
  insecure: boolean;
  answer(user: string, password: string): void;
  cancel(): void;
};

// A page load was refused because its server's certificate can't be checked.
export type CertificateProblem = {
  url: string;
  // The server, as the connection knows it: "fw.example:8443".
  server: string;
  // Chromium's name for what is wrong: "ERR_CERT_AUTHORITY_INVALID".
  error: string;
  // The certificate the server showed.
  fingerprint: string;
  subject: string;
  issuer: string;
  // Seconds since 1970.
  validFrom: number;
  validTo: number;
  // The site only allows connections that can be checked (HSTS), so nothing may be set aside.
  strict: boolean;
};

// A page's debugging channel (the Chrome DevTools Protocol), which is how an agent sees and
// drives a page. What may be sent on it is the agent bridge's to decide (core/agent-policy.ts);
// the engine only carries it.
export interface DebugChannel {
  // Sends one command to the page or, with `session`, to a frame or worker under it.
  send(method: string, params?: Record<string, unknown>, session?: string): Promise<unknown>;
  // Every event from the page and from what is under it.
  onEvent(listener: (method: string, params: unknown, session: string | undefined) => void): void;
  // The channel has ended: closed here, taken back by the engine, or the page went away.
  onClosed(listener: (reason: string) => void): void;
  readonly closed: boolean;
  close(): void;
}

// What a page in an agent's hands is held to, whoever starts something in it: the agent, the
// page itself, a redirect, or you.
export type ViewGuard = {
  // The sites it may go to and send requests to. Null: anywhere on the web, and still nowhere
  // else (see core/sites.ts, mayVisit).
  sites: readonly string[] | null;
};

// Something a guard stopped.
export type GuardStop = { what: 'navigation' | 'redirect' | 'request' | 'popup' | 'permission' | 'print' | 'frame'; url: string; detail: string };

export type ViewEvents = {
  navigated: (nav: NavState, freshDocument?: boolean) => void;
  title: (title: string) => void;
  favicon: (dataUrl: string | null) => void;
  loading: (loading: boolean) => void;
  'load-failed': (info: { url: string; code: number; description: string }) => void;
  audible: (audible: boolean) => void;
  media: (playing: boolean) => void;
  // The page is using the camera, the microphone or a screen share, or has stopped.
  capturing: (active: boolean) => void;
  // The page is sending a file or a large body to a server, or has finished.
  uploading: (active: boolean) => void;
  // The page has a download in progress, or its last one has finished.
  downloading: (active: boolean) => void;
  // The first click or key press since the page loaded.
  interacted: () => void;
  // A mouse button, a key or a finger went down in the page: every time, not only the first.
  pressed: () => void;
  // The page asked for another page: a new tab or a popup window.
  open: (request: OpenRequest) => void;
  // The page is about to follow a link or redirect itself (not a load the browser started).
  // Calling prevent() stops it.
  'will-navigate': (request: { url: string; prevent(): void }) => void;
  'context-menu': (info: ContextMenuInfo) => void;
  // The renderer process died.
  gone: (reason: string) => void;
  // The view no longer exists: the page closed itself, or the engine destroyed it.
  closed: () => void;
  focused: () => void;
  'target-url': (url: string) => void;
  // The page's server is asking for a user name and password, or (null) has stopped asking.
  'sign-in': (request: SignInRequest | null) => void;
  // Find in page: which match is marked, of how many.
  found: (result: { current: number; total: number }) => void;
  // The page load in flight was refused over its server's certificate. 'load-failed' says so
  // too; this says what was wrong with it.
  certificate: (problem: CertificateProblem) => void;
  // The view's guard stopped something (see Engine.guard).
  stopped: (stop: GuardStop) => void;
  // A click or a key press landed on the view's shield instead of the page (see Engine.shield).
  'shield-pressed': () => void;
  // The page called navigator.setAppBadge(n) or clearAppBadge() (null). Main frame only.
  badge: (n: number | null) => void;
  // The page constructed a Notification or called showNotification().
  notified: () => void;
  // MediaSession / HTMLMediaElement metadata & playback state (rate-limited, sanitized).
  'media-session': (report: MediaReport) => void;
};

export interface EngineView {
  readonly id: number;
  readonly partition: Partition;
  load(url: string, options?: { force?: boolean }): Promise<void>;
  back(): void;
  forward(): void;
  reload(options?: { force?: boolean }): void;
  stop(): void;
  url(): string;
  title(): string;
  nav(): NavState;
  focus(): void;
  isDestroyed(): boolean;
  // The renderer's OS process, for memory reports. Null when there is none.
  pid(): number | null;
  on<K extends keyof ViewEvents>(event: K, listener: ViewEvents[K]): void;
  off<K extends keyof ViewEvents>(event: K, listener: ViewEvents[K]): void;
}

// A toolbar button for an extension in one space.
export type ActionState = {
  extensionId: string;
  name: string;
  title: string;
  icon: string | null; // data: URL
  badge: string;
  badgeColor: string;
  hasPopup: boolean;
  hasOptions: boolean;
  // 1Password only: what its icon says about the lock.
  lock: 'locked' | 'unlocked' | null;
};

export interface ExtensionHandle {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}

export type DownloadState = 'progressing' | 'completed' | 'cancelled' | 'interrupted';

// A file a page is downloading.
export interface EngineDownload {
  // The partition it belongs to: a space's id, or a throwaway identity's.
  readonly spaceId: string;
  // The page it started from, when that is one of ours.
  readonly view: EngineView | null;
  readonly url: string;
  // The name the site or the address suggests. The engine has made it safe to use as a file's name.
  readonly filename: string;
  // Where it is being saved. Empty until that's known (the Save dialog is still open).
  file(): string;
  state(): DownloadState;
  received(): number;
  // The size the server gave, or 0 when it gave none.
  total(): number;
  // Where it goes. One of these has to be called while 'download' is being announced; if neither
  // is, the system's Save dialog asks, starting wherever it last was.
  saveTo(file: string): void;
  askIn(dir: string): void;
  cancel(): void;
  // Told on every step: more arrived, it finished, it was cancelled, it broke off.
  onChange(listener: () => void): void;
}

export type ExtensionTabResult = { id: number; url: string; title: string; active: boolean };

export type EngineEvents = {
  // An extension's toolbar button changed in a space.
  action: (spaceId: string) => void;
  // A download is starting. Listeners run before the engine decides where it goes.
  download: (download: EngineDownload) => void;
  // An extension in a space asked to open, update, or close a tab in its own space.
  'extension-open-tab': (request: {
    spaceId: string;
    extensionId: string;
    url: string;
    active: boolean;
    resolve: (tab: ExtensionTabResult | null) => void;
  }) => void;
  'extension-update-tab': (request: {
    spaceId: string;
    extensionId: string;
    tabId: number;
    url?: string;
    active?: boolean;
    resolve: (tab: ExtensionTabResult | null) => void;
  }) => void;
  'extension-close-tab': (request: {
    spaceId: string;
    extensionId: string;
    tabId: number;
    resolve: (ok: boolean) => void;
  }) => void;
};

export interface Engine {
  // Creates the space's partition the first time it's asked for. Nothing exists before that.
  partition(spaceId: string, options?: PartitionOptions): Partition;
  hasPartition(spaceId: string): boolean;
  // Deletes everything the space ever stored. The partition must not have open views.
  wipePartition(spaceId: string): Promise<void>;

  createView(partition: Partition): EngineView;
  // Shows the view at `bounds` in the window, or hides it with null. One view is shown at a time.
  place(view: EngineView, bounds: Rect | null): void;

  freeze(view: EngineView): Promise<void>;
  resume(view: EngineView): Promise<void>;
  inspect(view: EngineView): Promise<PageFacts>;
  snapshot(view: EngineView, facts: PageFacts | null): SleepSnapshot;
  // Closes the view. With `ask`, the page's leave-page handlers run and it may refuse.
  close(view: EngineView, options?: { ask?: boolean }): Promise<'closed' | 'refused' | 'timeout'>;
  // A new view in the same partition with the snapshot's history, scroll position and form text.
  // Returned at once; the page loads into it.
  wake(partition: Partition, snapshot: SleepSnapshot): EngineView;

  setMuted(view: EngineView, muted: boolean): void;
  isAudible(view: EngineView): boolean;
  mediaAction(view: EngineView, action: MediaAction, opts?: { fallbackOnly?: boolean }): void;
  setVolume(view: EngineView, volume: number): void;

  // A certificate to accept in this space although it can't be checked: this one, from this
  // server, and no other. The engine then lets a page on that server load, and what that page
  // loads from the same server. Nothing else is covered: not another space, not another
  // certificate, not the server's content inside another site's page.
  trustCertificate(partition: Partition, server: string, fingerprint: string): void;
  // Takes that back. Resolves once the space's open connections are closed, so that the server
  // has to show its certificate again: a connection already made on it would otherwise go on
  // being used. Anything in flight in the space is cut off with them.
  distrustCertificate(partition: Partition, server: string): Promise<void>;
  // The page showing in this view was let through on such a certificate.
  unverified(view: EngineView): boolean;

  // Find in page: marks every match and moves to the first, or with `next` to the one after
  // (or before) the one marked. The view answers with 'found'.
  find(view: EngineView, text: string, options?: { forward?: boolean; next?: boolean }): void;
  // Ends it and clears the marks.
  stopFind(view: EngineView): void;

  // A picture of the page as a PNG: what's showing, or the whole page top to bottom.
  capture(view: EngineView, mode: 'visible' | 'full'): Promise<Uint8Array>;
  // Cuts a rectangle out of a PNG. `rect` is in the picture's own pixels.
  crop(png: Uint8Array, rect: Rect): Uint8Array;

  loadExtension(partition: Partition, dir: string): Promise<ExtensionHandle>;
  // Unloads every extension from a space. Resolves when they have fully stopped, so that loading
  // them again afterwards starts clean.
  unloadExtensions(partition: Partition): Promise<void>;
  // Unloads one extension from a space, by the id it loaded under.
  unloadExtension(partition: Partition, extensionId: string): Promise<void>;
  actions(spaceId: string, activeView: EngineView | null): ActionState[];
  // Opens the extension's popup under its toolbar button; `anchor` is in window coordinates.
  openActionPopup(spaceId: string, extensionId: string, anchor: { right: number; bottom: number }): void;
  // Closes any open extension action popups across all spaces.
  closeActionPopups(): void;
  // Opens the extension's declared options/settings page as a tab in its space.
  openExtensionOptions(spaceId: string, extensionId: string): boolean;
  // Privacy Lock concealment at the engine layer: suppresses permission prompts, native JS dialogs,
  // print panels, and sized popup windows for hidden spaces, hiding existing popups without closing
  // them and restoring them cleanly when unhidden.
  setSpaceHidden(spaceId: string, hidden: boolean): void;

  /* ---------- a page in an agent's hands ---------- */

  // The page's own id in the debugging protocol. Clients such as Playwright rely on it being
  // the real one, so it is read from the page, once.
  targetId(view: EngineView): Promise<string>;
  // Opens the page's debugging channel. A page has one at a time: opening it again ends the one
  // before.
  attach(view: EngineView): Promise<DebugChannel>;
  // Ends the page's debugging channel, if one is open, at once: whatever was on its way is
  // dropped. This is what cuts an agent off.
  detach(view: EngineView): void;
  // Holds the view to a guard, or (null) lets it go. While held:
  //   - it can't go, be redirected or send a request outside the guard, whoever asks
  //   - a page it opens is a tab held to the same guard from its first moment, never a window
  //   - it is given no permission (camera, microphone, location, clipboard, full screen ...),
  //     whatever the site was allowed before
  // The view says 'stopped' for each thing the guard stops.
  guard(view: EngineView, guard: ViewGuard | null): void;
  // With a size, the view keeps drawing while it isn't shown, at that size, so an agent can see
  // and use it. Null stops that.
  hold(view: EngineView, size: { width: number; height: number } | null): void;
  // While on, your clicks and keys don't reach the page: only what comes over its debugging
  // channel does. The view says 'shield-pressed' when you try.
  shield(view: EngineView, on: boolean): void;
  // How many windows of its own the page has open (a sign-in popup is one). They are part of the
  // browser but aren't views, so they can't be lent with the page; the page's scripts can still
  // reach them.
  openWindows(view: EngineView): number;

  on<K extends keyof EngineEvents>(event: K, listener: EngineEvents[K]): void;
}
