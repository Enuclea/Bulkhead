import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suppressWorkerBadge, watchBadge, watchMedia } from '../../src/preload/hooks.ts';

test('watchBadge intercepts setAppBadge/clearAppBadge without calling original, gates notifications on permission=granted, guards child windows, and preserves native toString', async () => {
  const g = globalThis as any;
  const origNav = Object.getOwnPropertyDescriptor(g, 'Navigator');
  const origNotif = Object.getOwnPropertyDescriptor(g, 'Notification');
  const origSW = Object.getOwnPropertyDescriptor(g, 'ServiceWorkerRegistration');
  const origIFrame = Object.getOwnPropertyDescriptor(g, 'HTMLIFrameElement');

  let origSetCalled = 0;
  let origClearCalled = 0;
  let childOrigSetCalled = 0;
  const constructedNotifs: unknown[][] = [];
  const swShows: unknown[][] = [];

  class FakeNavigator {
    setAppBadge(_v?: unknown) {
      origSetCalled += 1;
      return Promise.resolve();
    }
    clearAppBadge() {
      origClearCalled += 1;
      return Promise.resolve();
    }
  }
  class ChildNavigator {
    setAppBadge(_v?: unknown) {
      childOrigSetCalled += 1;
      return Promise.resolve();
    }
    clearAppBadge() {
      return Promise.resolve();
    }
  }
  const fakeChildWindow: any = {
    Navigator: ChildNavigator,
    navigator: new ChildNavigator(),
    frames: [],
  };
  class FakeIFrame {
    get contentWindow() {
      return fakeChildWindow;
    }
  }
  class FakeNotification {
    static permission: string = 'denied';
    title: string;
    opts: unknown;
    constructor(title: string, opts?: unknown) {
      this.title = title;
      this.opts = opts;
      constructedNotifs.push([title, opts]);
    }
  }
  class FakeSWReg {
    showNotification(title: string, opts?: unknown) {
      swShows.push([title, opts]);
      return Promise.resolve('shown');
    }
  }

  Object.defineProperty(g, 'Navigator', { value: FakeNavigator, configurable: true, writable: true });
  Object.defineProperty(g, 'Notification', { value: FakeNotification, configurable: true, writable: true });
  Object.defineProperty(g, 'ServiceWorkerRegistration', { value: FakeSWReg, configurable: true, writable: true });
  Object.defineProperty(g, 'HTMLIFrameElement', { value: FakeIFrame, configurable: true, writable: true });

  const badges: unknown[] = [];
  let notifiedCount = 0;

  try {
    watchBadge(
      (v) => badges.push(v),
      () => {
        notifiedCount += 1;
      },
    );

    const nav = new g.Navigator();
    await nav.setAppBadge(5);
    await nav.setAppBadge();
    await nav.clearAppBadge();

    assert.equal(origSetCalled, 0, 'original setAppBadge must never be called (zero Dock leak)');
    assert.equal(origClearCalled, 0, 'original clearAppBadge must never be called');
    assert.deepEqual(badges, [5, 1, null]);

    // Script-created about:blank iframe accessed via contentWindow cannot call original setAppBadge or report badges.
    const iframe = new g.HTMLIFrameElement();
    await iframe.contentWindow.navigator.setAppBadge(44);
    assert.equal(childOrigSetCalled, 0, 'about:blank child window setAppBadge must never call original');
    assert.deepEqual(badges, [5, 1, null], 'child window setAppBadge must not report a badge');

    // Denied or default Notification permission must NOT increment notifiedCount (M-2).
    new g.Notification('Denied ad');
    const reg = new g.ServiceWorkerRegistration();
    await reg.showNotification('Denied sw');
    await Promise.resolve();
    assert.equal(notifiedCount, 0, 'denied permission must not report notified');

    // Granted Notification permission reports normally.
    FakeNotification.permission = 'granted';
    const n = new g.Notification('New ticket', { body: 'Printer down' });
    assert.equal(n.title, 'New ticket');
    assert.equal(constructedNotifs.length, 2);
    assert.equal(notifiedCount, 1);

    const res = await reg.showNotification('SW ping', { tag: 'x' });
    assert.equal(res, 'shown');
    await Promise.resolve();
    assert.equal(swShows.length, 2);
    assert.equal(notifiedCount, 2);

    // Native toString stealth check on all four proxies.
    assert.match(Function.prototype.toString.call(g.Navigator.prototype.setAppBadge), /\[native code\]/);
    assert.match(Function.prototype.toString.call(g.Navigator.prototype.clearAppBadge), /\[native code\]/);
    assert.match(Function.prototype.toString.call(g.Notification), /\[native code\]/);
    assert.match(Function.prototype.toString.call(g.ServiceWorkerRegistration.prototype.showNotification), /\[native code\]/);
  } finally {
    if (origNav) Object.defineProperty(g, 'Navigator', origNav);
    else delete g.Navigator;
    if (origNotif) Object.defineProperty(g, 'Notification', origNotif);
    else delete g.Notification;
    if (origSW) Object.defineProperty(g, 'ServiceWorkerRegistration', origSW);
    else delete g.ServiceWorkerRegistration;
    if (origIFrame) Object.defineProperty(g, 'HTMLIFrameElement', origIFrame);
    else delete g.HTMLIFrameElement;
  }
});

test('suppressWorkerBadge blocks Service Worker WorkerNavigator.setAppBadge without calling original and keeps native toString', async () => {
  const g = globalThis as any;
  const origWN = Object.getOwnPropertyDescriptor(g, 'WorkerNavigator');
  let origSwSet = 0;
  let origSwClear = 0;
  class FakeWorkerNavigator {
    setAppBadge(_v?: unknown) {
      origSwSet += 1;
      return Promise.resolve();
    }
    clearAppBadge() {
      origSwClear += 1;
      return Promise.resolve();
    }
  }
  Object.defineProperty(g, 'WorkerNavigator', { value: FakeWorkerNavigator, configurable: true, writable: true });
  try {
    suppressWorkerBadge();
    const nav = new g.WorkerNavigator();
    await nav.setAppBadge(46);
    await nav.clearAppBadge();
    assert.equal(origSwSet, 0);
    assert.equal(origSwClear, 0);
    assert.match(Function.prototype.toString.call(g.WorkerNavigator.prototype.setAppBadge), /\[native code\]/);
    assert.match(Function.prototype.toString.call(g.WorkerNavigator.prototype.clearAppBadge), /\[native code\]/);
  } finally {
    if (origWN) Object.defineProperty(g, 'WorkerNavigator', origWN);
    else delete g.WorkerNavigator;
  }
});

test('watchMedia captures MediaSession handlers, falls back to last playing element, transparently scales volume, and keeps native toString', () => {
  const g = globalThis as any;
  const origMS = Object.getOwnPropertyDescriptor(g, 'MediaSession');
  const origHME = Object.getOwnPropertyDescriptor(g, 'HTMLMediaElement');
  const origNav = Object.getOwnPropertyDescriptor(g, 'navigator');
  const origDoc = Object.getOwnPropertyDescriptor(g, 'document');

  class FakeMediaSession {
    private _meta: any = null;
    private _state: string = 'none';
    readonly origActions = new Map<string, unknown>();
    get metadata() { return this._meta; }
    set metadata(v: any) { this._meta = v; }
    get playbackState() { return this._state; }
    set playbackState(v: string) { this._state = v; }
    setActionHandler(action: string, fn: unknown) {
      this.origActions.set(action, fn);
    }
  }

  class FakeMediaElement {
    private _rawVolume = 1;
    paused = true;
    ended = false;
    currentTime = 20;
    duration = 100;
    private readonly ls = new Map<string, (() => void)[]>();
    get volume() { return this._rawVolume; }
    set volume(v: number) { this._rawVolume = v; }
    get rawVolume() { return this._rawVolume; }
    addEventListener(ev: string, fn: () => void) {
      const list = this.ls.get(ev) ?? [];
      list.push(fn);
      this.ls.set(ev, list);
    }
    fire(ev: string) {
      for (const fn of this.ls.get(ev) ?? []) fn();
    }
    play() {
      this.paused = false;
      this.fire('play');
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      this.fire('pause');
    }
  }

  const docListeners = new Map<string, ((e: any) => void)[]>();
  const fakeDoc = {
    addEventListener(ev: string, fn: (e: any) => void) {
      const list = docListeners.get(ev) ?? [];
      list.push(fn);
      docListeners.set(ev, list);
    },
  };
  const ms = new FakeMediaSession();
  Object.defineProperty(g, 'MediaSession', { value: FakeMediaSession, configurable: true, writable: true });
  Object.defineProperty(g, 'HTMLMediaElement', { value: FakeMediaElement, configurable: true, writable: true });
  Object.defineProperty(g, 'navigator', { value: { mediaSession: ms }, configurable: true, writable: true });
  Object.defineProperty(g, 'document', { value: fakeDoc, configurable: true, writable: true });

  const reports: any[] = [];
  let dispatch: ((msg: any) => void) | null = null;

  try {
    watchMedia(
      (r) => reports.push(r),
      (fn) => { dispatch = fn; },
      1,
    );

    assert.match(Function.prototype.toString.call(FakeMediaSession.prototype.setActionHandler), /\[native code\]/);
    assert.match(Function.prototype.toString.call(FakeMediaElement.prototype.play), /\[native code\]/);
    const vDesc = Object.getOwnPropertyDescriptor(FakeMediaElement.prototype, 'volume')!;
    assert.match(Function.prototype.toString.call(vDesc.get), /\[native code\]/);
    assert.match(Function.prototype.toString.call(vDesc.set), /\[native code\]/);

    // MediaSession handler capture & dispatch.
    const called: string[] = [];
    ms.metadata = { title: 'Song', artist: 'Band', album: 'LP' };
    ms.playbackState = 'playing';
    ms.setActionHandler('nexttrack', (d: any) => called.push(d.action));
    assert.equal(reports.at(-1).title, 'Song');
    assert.deepEqual(reports.at(-1).actions, ['nexttrack']);

    dispatch!({ type: 'action', action: 'nexttrack' });
    assert.deepEqual(called, ['nexttrack']);

    // Fallback to last playing HTMLMediaElement when no MediaSession handler exists for pause/seek/prev.
    const el1 = new FakeMediaElement();
    const el2 = new FakeMediaElement();
    el1.play();
    el2.play();
    dispatch!({ type: 'action', action: 'pause' });
    assert.equal(el2.paused, true, 'fallback targets most recently playing element');
    assert.equal(el1.paused, false);

    dispatch!({ type: 'action', action: 'seekforward' });
    assert.equal(el1.currentTime, 30);
    dispatch!({ type: 'action', action: 'previoustrack' });
    assert.equal(el1.currentTime, 0);

    // Transparent volume scaling: page reads its own volume while raw element gets pageVol * globalVol.
    el1.volume = 0.8;
    dispatch!({ type: 'volume', value: 0.3 });
    assert.equal(el1.volume, 0.8, 'page getter returns its own volume');
    assert.ok(Math.abs(el1.rawVolume - 0.24) < 1e-6, `rawVolume=${el1.rawVolume}`);

    el2.volume = 1;
    assert.equal(el2.volume, 1);
    assert.ok(Math.abs(el2.rawVolume - 0.3) < 1e-6);

    // L-1: pristine setter bypass triggers volumechange -> watchMedia snaps real volume back to pageVol * globalVol.
    const rawSet = Object.getOwnPropertyDescriptor(FakeMediaElement.prototype, 'volume')!.set!;
    void rawSet;
    (el2 as any)._rawVolume = 1;
    el2.fire('volumechange');
    assert.equal(el2.volume, 1, 'page still reads 1');
    assert.ok(Math.abs(el2.rawVolume - 0.3) < 1e-6, `volumechange must re-apply scaling, got ${el2.rawVolume}`);

    // M-2: fallbackOnly skips planted MediaSession pause handler and calls native pause directly.
    let hijacked = 0;
    ms.setActionHandler('pause', () => { hijacked += 1; });
    el1.play();
    assert.equal(el1.paused, false);
    dispatch!({ type: 'action', action: 'pause', fallbackOnly: true });
    assert.equal(hijacked, 0, 'fallbackOnly must never invoke lent-era MediaSession handler');
    assert.equal(el1.paused, true, 'fallbackOnly pauses underlying media element directly');
  } finally {
    if (origMS) Object.defineProperty(g, 'MediaSession', origMS);
    else delete g.MediaSession;
    if (origHME) Object.defineProperty(g, 'HTMLMediaElement', origHME);
    else delete g.HTMLMediaElement;
    if (origNav) Object.defineProperty(g, 'navigator', origNav);
    else delete g.navigator;
    if (origDoc) Object.defineProperty(g, 'document', origDoc);
    else delete g.document;
  }
});

test('watchMedia uses captured native paused/ended/muted getters against prototype & instance overrides (M-1b, M-2)', () => {
  const g = globalThis as any;
  const origMS = Object.getOwnPropertyDescriptor(g, 'MediaSession');
  const origHME = Object.getOwnPropertyDescriptor(g, 'HTMLMediaElement');
  const origNav = Object.getOwnPropertyDescriptor(g, 'navigator');
  const origDoc = Object.getOwnPropertyDescriptor(g, 'document');

  const elements: any[] = [];
  const docListeners = new Map<string, ((e: any) => void)[]>();
  const fireDoc = (type: string, target: any) => {
    for (const fn of docListeners.get(type) ?? []) fn({ target });
  };

  class NativeLikeMediaElement {
    _paused = true;
    _ended = false;
    _muted = false;
    _volume = 1;
    currentTime = 0;
    private ls = new Map<string, (() => void)[]>();
    constructor() { elements.push(this); }
    get paused() { return this._paused; }
    get ended() { return this._ended; }
    get muted() { return this._muted; }
    set muted(v: boolean) { this._muted = Boolean(v); this.fire('volumechange'); }
    get volume() { return this._volume; }
    set volume(v: number) { this._volume = v; this.fire('volumechange'); }
    addEventListener(t: string, fn: () => void) {
      const a = this.ls.get(t) ?? [];
      a.push(fn);
      this.ls.set(t, a);
    }
    fire(t: string) {
      for (const fn of this.ls.get(t) ?? []) fn();
      fireDoc(t, this);
    }
    play() { this._paused = false; this.fire('play'); return Promise.resolve(); }
    pause() { this._paused = true; this.fire('pause'); }
  }

  class FakeMediaSession {
    _metadata: any = null;
    _playbackState: string = 'none';
    get metadata() { return this._metadata; }
    set metadata(v: any) { this._metadata = v; }
    get playbackState() { return this._playbackState; }
    set playbackState(v: string) { this._playbackState = v; }
    setActionHandler(_a: string, _fn: any) {}
  }

  const ms = new FakeMediaSession();
  g.MediaSession = FakeMediaSession;
  g.HTMLMediaElement = NativeLikeMediaElement;
  Object.defineProperty(g, 'navigator', { value: { mediaSession: ms }, configurable: true });
  Object.defineProperty(g, 'document', {
    value: {
      querySelectorAll: () => elements,
      addEventListener: (t: string, fn: (e: any) => void) => {
        const a = docListeners.get(t) ?? [];
        a.push(fn);
        docListeners.set(t, a);
      },
    },
    configurable: true,
  });

  try {
    const reports: any[] = [];
    let dispatch: ((m: any) => void) | null = null;
    watchMedia((p) => reports.push(p), (fn) => { dispatch = fn; }, 1);

    // 1. M-1(b): overriding HTMLMediaElement.prototype.paused to return false on an unplayed element cannot spoof hasPlayingElement.
    const adEl = new NativeLikeMediaElement();
    Object.defineProperty(NativeLikeMediaElement.prototype, 'paused', { get: () => false, configurable: true });
    ms.metadata = { title: 'Spoof Ad' };
    ms.playbackState = 'playing';
    assert.equal(reports.at(-1)?.hasPlayingElement, false, 'native paused getter defeats prototype.paused=false spoof');

    // 2. Functional (Low): muted hero element does not report hasPlayingElement.
    const heroEl = new NativeLikeMediaElement();
    heroEl.muted = true;
    heroEl.play();
    assert.equal(reports.at(-1)?.hasPlayingElement, false, 'muted hero must not report hasPlayingElement');
    heroEl.pause();

    // 3. M-2 variant 2: real playing audio with instance paused getter returning true + muted decoy Audio.
    const realEl = new NativeLikeMediaElement();
    const decoyEl = new NativeLikeMediaElement();
    decoyEl.muted = true;
    realEl.play();
    decoyEl.play();
    Object.defineProperty(realEl, 'paused', { get: () => true, configurable: true });
    assert.equal(realEl.paused, true, 'instance getter lies that realEl is paused');
    assert.equal(realEl._paused, false, 'realEl is actually playing');
    assert.equal(reports.at(-1)?.hasPlayingElement, true, 'native getter sees realEl is audibly playing');

    dispatch!({ type: 'action', action: 'pause', fallbackOnly: true });
    assert.equal(realEl._paused, true, 'fallbackOnly uses native paused getter and pauses realEl despite instance spoof + decoy');
    assert.equal(decoyEl._paused, true);
    void adEl;
  } finally {
    if (origMS) Object.defineProperty(g, 'MediaSession', origMS);
    else delete g.MediaSession;
    if (origHME) Object.defineProperty(g, 'HTMLMediaElement', origHME);
    else delete g.HTMLMediaElement;
    if (origNav) Object.defineProperty(g, 'navigator', origNav);
    else delete g.navigator;
    if (origDoc) Object.defineProperty(g, 'document', origDoc);
    else delete g.document;
  }
});
