// An engine with no browser in it, for testing the product logic. It records what it was asked
// to do, and a test moves its pages along by hand (finishLoad, play, closeSelf).

import type { ActionState, DebugChannel, DownloadState, Engine, EngineDownload, EngineEvents, EngineView, ExtensionHandle, MediaAction, NavState, PageFacts, Partition, PartitionOptions, Rect, SleepSnapshot, ViewEvents, ViewGuard } from '../../src/engine/engine.ts';

// A page's debugging channel with no page behind it. It records what was sent; a test says what
// each command answers (`answers`), and sends events from the page by hand (`event`).
export class FakeChannel implements DebugChannel {
  closed = false;
  closedFor = '';
  readonly sent: { method: string; params: Record<string, unknown>; session: string | undefined }[] = [];
  private readonly view: FakeView;
  private readonly events = new Set<(method: string, params: unknown, session: string | undefined) => void>();
  private readonly closers = new Set<(reason: string) => void>();

  constructor(view: FakeView) {
    this.view = view;
  }

  async send(method: string, params: Record<string, unknown> = {}, session?: string): Promise<unknown> {
    if (this.closed) throw new Error('the page is no longer available');
    this.sent.push({ method, params, session });
    const answer = this.view.answers.get(method);
    const result = answer ? await answer(params, session) : {};
    // A command still on its way when the channel ends is dropped, as the real one's is. Unless
    // a test says the answer had already been made: then it arrives all the same.
    if (this.closed && !this.view.lateAnswers) throw new Error('target closed while handling command');
    return result;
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

  end(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closedFor = reason;
    this.events.clear();
    if (this.view.channel === this) this.view.channel = null;
    for (const l of [...this.closers]) l(reason);
    this.closers.clear();
  }

  // The page says something.
  event(method: string, params: unknown = {}, session?: string): void {
    for (const l of [...this.events]) l(method, params, session);
  }

  // The names of the commands sent, in order.
  methods(): string[] {
    return this.sent.map((s) => s.method);
  }
}

// A download a test moves along by hand: more bytes, then an ending.
export class FakeDownload implements EngineDownload {
  readonly spaceId: string;
  readonly view: EngineView | null;
  readonly url: string;
  readonly filename: string;
  // What the product decided: where it goes, or which folder the Save dialog would start in.
  savedTo = '';
  askedIn = '';
  cancelled = false;
  private now: DownloadState = 'progressing';
  private got = 0;
  private readonly size: number;
  private readonly listeners: (() => void)[] = [];

  constructor(spaceId: string, view: EngineView | null, url: string, filename: string, size: number) {
    this.spaceId = spaceId;
    this.view = view;
    this.url = url;
    this.filename = filename;
    this.size = size;
  }

  file(): string {
    return this.savedTo;
  }

  state(): DownloadState {
    return this.now;
  }

  received(): number {
    return this.got;
  }

  total(): number {
    return this.size;
  }

  saveTo(file: string): void {
    this.savedTo = file;
  }

  askIn(dir: string): void {
    this.askedIn = dir;
  }

  cancel(): void {
    this.cancelled = true;
    this.end('cancelled');
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  progress(bytes: number): void {
    this.got = bytes;
    for (const l of this.listeners) l();
  }

  end(state: DownloadState): void {
    this.now = state;
    if (state === 'completed' && this.size) this.got = this.size;
    for (const l of this.listeners) l();
  }
}

export class FakeView implements EngineView {
  static next = 1;
  readonly id = FakeView.next++;
  readonly partition: Partition;
  entries: { url: string; title: string }[] = [];
  index = -1;
  destroyed = false;
  muted = false;
  audible = false;
  volume = 1;
  readonly mediaActions: MediaAction[] = [];
  readonly mediaActionOpts: ({ fallbackOnly?: boolean } | undefined)[] = [];
  frozen = false;
  bounds: Rect | null = null;
  focused = 0;
  // What the page would say when asked to close: true means it asks to stay.
  refusesClose = false;
  facts: PageFacts = { at: 0, session: null, form: false, unloadListener: false };
  // Find in page: every search asked of this page, and whether its marks were cleared.
  finds: { text: string; forward: boolean; next: boolean }[] = [];
  findStopped = 0;
  // In an agent's hands: what the product asked of the engine for this page.
  guard: ViewGuard | null = null;
  held: { width: number; height: number } | null = null;
  shielded = false;
  windows = 0;
  // The debugging channel that is open, every one that ever was, and what commands answer.
  channel: FakeChannel | null = null;
  readonly channels: FakeChannel[] = [];
  readonly answers = new Map<string, (params: Record<string, unknown>, session: string | undefined) => unknown>();
  // An answer that was made before the channel closed is still handed over after it.
  lateAnswers = false;
  // How many times the page's id was read from the page (it is read once).
  idReads = 0;
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();

  constructor(partition: Partition) {
    this.partition = partition;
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
    if (event === 'audible') this.audible = Boolean(args[0]);
    for (const l of [...(this.listeners.get(event) ?? [])]) l(...args);
  }

  forceLoads: string[] = [];
  async load(url: string, options?: { force?: boolean }): Promise<void> {
    if (options?.force) this.forceLoads.push(url);
    this.entries = [...this.entries.slice(0, this.index + 1), { url, title: `Title of ${url}` }];
    this.index = this.entries.length - 1;
    this.emit('loading', true);
    this.emit('navigated', this.nav());
    this.emit('title', this.title());
    this.emit('loading', false);
  }

  back(): void {
    if (this.index > 0) this.index -= 1;
    this.emit('navigated', this.nav());
  }

  forward(): void {
    if (this.index < this.entries.length - 1) this.index += 1;
    this.emit('navigated', this.nav());
  }

  reloads = 0;
  forceReloads = 0;
  reload(options?: { force?: boolean }): void {
    this.reloads += 1;
    if (options?.force) this.forceReloads += 1;
  }

  stop(): void {}

  url(): string {
    return this.entries[this.index]?.url ?? '';
  }

  title(): string {
    return this.entries[this.index]?.title ?? '';
  }

  nav(): NavState {
    return { url: this.url(), canGoBack: this.index > 0, canGoForward: this.index < this.entries.length - 1 };
  }

  focus(): void {
    this.focused += 1;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  pid(): number | null {
    return this.destroyed ? null : 1000 + this.id;
  }

  // The page's id in the debugging protocol: 32 capital hex digits, as Chromium's are.
  get targetId(): string {
    return this.id.toString(16).toUpperCase().padStart(32, 'F');
  }

  // The page closes itself, as window.close() does.
  closeSelf(): void {
    this.destroyed = true;
    this.channel?.end('the page closed');
    this.emit('closed');
  }
}

export class FakeEngine implements Engine {
  readonly partitions = new Map<string, Partition & { options: PartitionOptions }>();
  readonly views: FakeView[] = [];
  readonly wiped: string[] = [];
  readonly extensions = new Map<string, string[]>();
  readonly popups: string[] = [];
  readonly optionsOpened: string[] = [];
  readonly hiddenSpaces = new Set<string>();
  popupsClosed = 0;
  // Certificates the product said to accept: "space server" → fingerprint. And the views a test
  // says were let through on one.
  readonly trusted = new Map<string, string>();
  readonly letThrough = new Set<EngineView>();
  private readonly listeners = new Map<string, Set<(...args: any[]) => void>>();

  partition(spaceId: string, options: PartitionOptions = {}): Partition {
    let p = this.partitions.get(spaceId);
    if (!p) this.partitions.set(spaceId, (p = { spaceId, name: `persist:space-${spaceId}`, options }));
    return p;
  }

  hasPartition(spaceId: string): boolean {
    return this.partitions.has(spaceId);
  }

  async wipePartition(spaceId: string): Promise<void> {
    this.wiped.push(spaceId);
  }

  createView(partition: Partition): EngineView {
    const v = new FakeView(partition);
    this.views.push(v);
    return v;
  }

  place(view: EngineView, bounds: Rect | null): void {
    (view as FakeView).bounds = bounds;
  }

  async freeze(view: EngineView): Promise<void> {
    (view as FakeView).frozen = true;
  }

  async resume(view: EngineView): Promise<void> {
    (view as FakeView).frozen = false;
  }

  async inspect(view: EngineView): Promise<PageFacts> {
    return (view as FakeView).facts;
  }

  snapshot(view: EngineView, facts: PageFacts | null): SleepSnapshot {
    const v = view as FakeView;
    return { entries: v.entries.map((e) => ({ ...e, pageState: `state:${e.url}` })), index: v.index, url: v.url(), title: v.title(), session: facts?.session ?? null, sleptAt: 0 };
  }

  async close(view: EngineView, options: { ask?: boolean } = {}): Promise<'closed' | 'refused' | 'timeout'> {
    const v = view as FakeView;
    if (v.destroyed) return 'closed';
    if (options.ask && v.refusesClose) return 'refused';
    v.destroyed = true;
    v.bounds = null;
    v.channel?.end('the page closed');
    v.emit('closed');
    return 'closed';
  }

  async targetId(view: EngineView): Promise<string> {
    const v = view as FakeView;
    if (v.destroyed) throw new Error('the page is gone');
    v.idReads += 1;
    return v.targetId;
  }

  async attach(view: EngineView): Promise<DebugChannel> {
    const v = view as FakeView;
    if (v.destroyed) throw new Error('the page is gone');
    v.channel?.end('replaced');
    const channel = new FakeChannel(v);
    v.channel = channel;
    v.channels.push(channel);
    return channel;
  }

  detach(view: EngineView): void {
    (view as FakeView).channel?.end('detached');
  }

  guard(view: EngineView, guard: ViewGuard | null): void {
    (view as FakeView).guard = guard ? { sites: guard.sites ? [...guard.sites] : null } : null;
  }

  hold(view: EngineView, size: { width: number; height: number } | null): void {
    (view as FakeView).held = size;
  }

  shield(view: EngineView, on: boolean): void {
    (view as FakeView).shielded = on;
  }

  openWindows(view: EngineView): number {
    return (view as FakeView).windows;
  }

  wake(partition: Partition, snapshot: SleepSnapshot): EngineView {
    const v = this.createView(partition) as FakeView;
    v.entries = snapshot.entries.map((e) => ({ url: e.url, title: e.title }));
    v.index = snapshot.index;
    return v;
  }

  setMuted(view: EngineView, muted: boolean): void {
    (view as FakeView).muted = muted;
  }

  isAudible(view: EngineView): boolean {
    const v = view as FakeView;
    return !v.destroyed && v.audible;
  }

  mediaAction(view: EngineView, action: MediaAction, opts?: { fallbackOnly?: boolean }): void {
    (view as FakeView).mediaActions.push(action);
    (view as FakeView).mediaActionOpts.push(opts);
  }

  setVolume(view: EngineView, volume: number): void {
    (view as FakeView).volume = Math.max(0, Math.min(1, volume));
  }

  async capture(view: EngineView, mode: 'visible' | 'full'): Promise<Uint8Array> {
    return new TextEncoder().encode(`png:${mode}:${(view as FakeView).url()}`);
  }

  crop(png: Uint8Array, rect: Rect): Uint8Array {
    return new TextEncoder().encode(`${new TextDecoder().decode(png)}:crop:${rect.x},${rect.y},${rect.width},${rect.height}`);
  }

  async loadExtension(partition: Partition, dir: string): Promise<ExtensionHandle> {
    const list = this.extensions.get(partition.spaceId) ?? [];
    list.push(dir);
    this.extensions.set(partition.spaceId, list);
    return { id: `id-of-${dir}`, name: dir, version: '1.0' };
  }

  async unloadExtension(partition: Partition, extensionId: string): Promise<void> {
    const list = (this.extensions.get(partition.spaceId) ?? []).filter((dir) => `id-of-${dir}` !== extensionId);
    if (list.length) this.extensions.set(partition.spaceId, list);
    else this.extensions.delete(partition.spaceId);
  }

  async unloadExtensions(partition: Partition): Promise<void> {
    this.extensions.delete(partition.spaceId);
  }

  actions(spaceId: string): ActionState[] {
    return (this.extensions.get(spaceId) ?? []).map((dir) => ({ extensionId: `id-of-${dir}`, name: dir, title: dir, icon: null, badge: '', badgeColor: '', hasPopup: true, hasOptions: true, lock: null }));
  }

  openActionPopup(spaceId: string, extensionId: string): void {
    this.popups.push(`${spaceId}/${extensionId}`);
  }

  closeActionPopups(): void {
    this.popupsClosed += 1;
  }

  openExtensionOptions(spaceId: string, extensionId: string): boolean {
    const list = this.extensions.get(spaceId) ?? [];
    if (!list.some((dir) => `id-of-${dir}` === extensionId)) return false;
    this.optionsOpened.push(`${spaceId}/${extensionId}`);
    return true;
  }

  setSpaceHidden(spaceId: string, hidden: boolean): void {
    if (hidden) this.hiddenSpaces.add(spaceId);
    else this.hiddenSpaces.delete(spaceId);
  }

  trustCertificate(partition: Partition, server: string, fingerprint: string): void {
    this.trusted.set(`${partition.spaceId} ${server}`, fingerprint);
  }

  async distrustCertificate(partition: Partition, server: string): Promise<void> {
    this.trusted.delete(`${partition.spaceId} ${server}`);
  }

  unverified(view: EngineView): boolean {
    return this.letThrough.has(view);
  }

  find(view: EngineView, text: string, options: { forward?: boolean; next?: boolean } = {}): void {
    (view as FakeView).finds.push({ text, forward: options.forward !== false, next: Boolean(options.next) });
  }

  stopFind(view: EngineView): void {
    (view as FakeView).findStopped += 1;
  }

  on<K extends keyof EngineEvents>(event: K, listener: EngineEvents[K]): void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
  }

  // Simulates an extension asking to open a tab in its space (e.g. chrome.tabs.create / openOptionsPage).
  extensionOpenTab(spaceId: string, extensionId: string, url: string, active = true): Promise<{ id: number; url: string; title: string; active: boolean } | null> {
    return new Promise((resolve) => {
      const ls = this.listeners.get('extension-open-tab');
      if (!ls?.size) return resolve(null);
      for (const l of ls) l({ spaceId, extensionId, url, active, resolve });
    });
  }

  extensionUpdateTab(spaceId: string, extensionId: string, tabId: number, patch: { url?: string; active?: boolean }): Promise<{ id: number; url: string; title: string; active: boolean } | null> {
    return new Promise((resolve) => {
      const ls = this.listeners.get('extension-update-tab');
      if (!ls?.size) return resolve(null);
      for (const l of ls) l({ spaceId, extensionId, tabId, ...patch, resolve });
    });
  }

  extensionCloseTab(spaceId: string, extensionId: string, tabId: number): Promise<boolean> {
    return new Promise((resolve) => {
      const ls = this.listeners.get('extension-close-tab');
      if (!ls?.size) return resolve(false);
      for (const l of ls) l({ spaceId, extensionId, tabId, resolve });
    });
  }

  // A page starts a download, as a click on a file's link does.
  download(view: FakeView | null, spaceId: string, url: string, filename: string, size = 0): FakeDownload {
    const d = new FakeDownload(spaceId, view, url, filename, size);
    for (const l of this.listeners.get('download') ?? []) l(d);
    return d;
  }

  live(): FakeView[] {
    return this.views.filter((v) => !v.destroyed);
  }

  // The view on screen, if any.
  shown(): FakeView | null {
    return this.live().find((v) => v.bounds !== null) ?? null;
  }
}
