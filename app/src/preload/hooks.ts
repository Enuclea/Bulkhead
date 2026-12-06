// Pure main-world page & service-worker hooks (sent over via contextBridge.executeInMainWorld as
// source text). Every exported hook function must be completely self-contained (zero external
// references in its body) so Electron can serialize it into the target world and unit tests can
// run it in Node against fake globals with zero Electron dependency.

export function suppressWorkerBadge(): void {
  const g = globalThis as any;
  const proto = g.WorkerNavigator?.prototype ?? (g.navigator ? Object.getPrototypeOf(g.navigator) : null);
  if (!proto) return;
  for (const name of ['setAppBadge', 'clearAppBadge']) {
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (typeof desc?.value === 'function') {
      const standIn = new Proxy(desc.value, {
        apply() {
          return Promise.resolve();
        },
      });
      Object.defineProperty(proto, name, { ...desc, value: standIn });
    }
  }
}

export function watchBadge(
  reportBadge: (v: unknown) => void,
  reportNotified: () => void,
): void {
  const g = globalThis as any;
  const seen = new WeakSet<object>();

  const patchWindow = (win: any, report: ((v: unknown) => void) | null): void => {
    let navProto: any = null;
    try {
      if (!win || typeof win !== 'object') return;
      navProto = win.Navigator?.prototype ?? (win.navigator ? Object.getPrototypeOf(win.navigator) : null);
      if (!navProto) return;
    } catch {
      return;
    }
    if (seen.has(win)) return;
    seen.add(win);

    const setDesc = Object.getOwnPropertyDescriptor(navProto, 'setAppBadge');
    if (typeof setDesc?.value === 'function') {
      const standIn = new Proxy(setDesc.value, {
        apply(_target: any, _self: unknown, args: unknown[]) {
          // Never invoke the original setAppBadge: nothing reaches the macOS Dock.
          if (report) {
            try {
              report(args.length === 0 ? 1 : args[0]);
            } catch {}
          }
          return Promise.resolve();
        },
      });
      Object.defineProperty(navProto, 'setAppBadge', { ...setDesc, value: standIn });
    }
    const clearDesc = Object.getOwnPropertyDescriptor(navProto, 'clearAppBadge');
    if (typeof clearDesc?.value === 'function') {
      const standIn = new Proxy(clearDesc.value, {
        apply() {
          if (report) {
            try {
              report(null);
            } catch {}
          }
          return Promise.resolve();
        },
      });
      Object.defineProperty(navProto, 'clearAppBadge', { ...clearDesc, value: standIn });
    }

    // Synchronously patch dynamically created or parser-inserted same-origin subwindows
    // (about:blank, srcdoc, Range.insertNode, setHTMLUnsafe, frames[n]) so they cannot grab
    // a pristine Navigator.prototype.setAppBadge and leak to the Dock.
    const framesDesc = Object.getOwnPropertyDescriptor(win, 'frames');
    const rawFramesGet = typeof framesDesc?.get === 'function' ? framesDesc.get : null;
    const sweep = (): void => {
      try {
        const frames = rawFramesGet ? rawFramesGet.call(win) : win.frames;
        const len = frames?.length ?? 0;
        for (let i = 0; i < len; i++) {
          try {
            patchWindow(frames[i], null);
          } catch {}
        }
      } catch {}
    };
    if (rawFramesGet && framesDesc?.configurable) {
      const framesStandIn = new Proxy(rawFramesGet, {
        apply(target: any, self: unknown, args: unknown[]) {
          sweep();
          return Reflect.apply(target, self, args);
        },
      });
      Object.defineProperty(win, 'frames', { ...framesDesc, get: framesStandIn });
    }

    const wrapFrameAccessor = (proto: any, prop: string, fromDoc: boolean): void => {
      const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
      if (typeof desc?.get !== 'function') return;
      const getStandIn = new Proxy(desc.get, {
        apply(target: any, self: unknown, args: unknown[]) {
          const val = Reflect.apply(target, self, args);
          try {
            const child = fromDoc ? (val as any)?.defaultView : val;
            if (child) patchWindow(child, null);
          } catch {}
          return val;
        },
      });
      Object.defineProperty(proto, prop, { ...desc, get: getStandIn });
    };

    wrapFrameAccessor(win.HTMLIFrameElement?.prototype, 'contentWindow', false);
    wrapFrameAccessor(win.HTMLIFrameElement?.prototype, 'contentDocument', true);
    wrapFrameAccessor(win.HTMLObjectElement?.prototype, 'contentWindow', false);
    wrapFrameAccessor(win.HTMLObjectElement?.prototype, 'contentDocument', true);

    const wrapAndSweep = (proto: any, prop: string): void => {
      const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
      if (typeof desc?.value !== 'function') return;
      const standIn = new Proxy(desc.value, {
        apply(target: any, self: unknown, args: unknown[]) {
          const res = Reflect.apply(target, self, args);
          sweep();
          return res;
        },
      });
      Object.defineProperty(proto, prop, { ...desc, value: standIn });
    };

    for (const m of ['appendChild', 'insertBefore', 'replaceChild']) wrapAndSweep(win.Node?.prototype, m);
    for (const m of ['append', 'prepend', 'after', 'before', 'replaceWith', 'insertAdjacentElement', 'insertAdjacentHTML', 'setHTMLUnsafe']) wrapAndSweep(win.Element?.prototype, m);
    for (const m of ['setHTMLUnsafe']) wrapAndSweep(win.ShadowRoot?.prototype, m);
    for (const m of ['insertNode', 'surroundContents']) wrapAndSweep(win.Range?.prototype, m);
    for (const m of ['write', 'writeln']) wrapAndSweep(win.Document?.prototype, m);

    for (const prop of ['innerHTML', 'outerHTML']) {
      const desc = win.Element?.prototype && Object.getOwnPropertyDescriptor(win.Element.prototype, prop);
      if (typeof desc?.set !== 'function') continue;
      const setStandIn = new Proxy(desc.set, {
        apply(target: any, self: unknown, args: unknown[]) {
          const res = Reflect.apply(target, self, args);
          sweep();
          return res;
        },
      });
      Object.defineProperty(win.Element.prototype, prop, { ...desc, set: setStandIn });
    }

    const openDesc = Object.getOwnPropertyDescriptor(win, 'open') ?? (win.Window?.prototype && Object.getOwnPropertyDescriptor(win.Window.prototype, 'open'));
    if (typeof openDesc?.value === 'function') {
      const holder = Object.getOwnPropertyDescriptor(win, 'open') ? win : win.Window.prototype;
      const openStandIn = new Proxy(openDesc.value, {
        apply(target: any, self: unknown, args: unknown[]) {
          const child = Reflect.apply(target, self, args);
          try {
            if (child) patchWindow(child, null);
          } catch {}
          return child;
        },
      });
      Object.defineProperty(holder, 'open', { ...openDesc, value: openStandIn });
    }

    sweep();
  };

  patchWindow(g, reportBadge);

  // Proxy window.Notification constructor: call through unchanged, and report ONLY when
  // Notification.permission is 'granted' so denied/default calls cannot spoof counts.
  const notifDesc = Object.getOwnPropertyDescriptor(g, 'Notification');
  if (typeof notifDesc?.value === 'function') {
    const standIn = new Proxy(notifDesc.value, {
      construct(target: any, args: unknown[], newTarget: any) {
        const granted = target?.permission === 'granted';
        const inst = Reflect.construct(target, args, newTarget) as object;
        if (granted) {
          try {
            reportNotified();
          } catch {}
        }
        return inst;
      },
    });
    Object.defineProperty(g, 'Notification', { ...notifDesc, value: standIn });
  }

  // Proxy ServiceWorkerRegistration.prototype.showNotification: call through unchanged,
  // and report ONLY when permission is 'granted' and the call fulfills.
  const swProto = g.ServiceWorkerRegistration?.prototype;
  const showDesc = swProto && Object.getOwnPropertyDescriptor(swProto, 'showNotification');
  if (typeof showDesc?.value === 'function') {
    const standIn = new Proxy(showDesc.value, {
      apply(target: any, self: unknown, args: unknown[]) {
        const granted = g.Notification?.permission === 'granted';
        const res = Reflect.apply(target, self, args);
        if (granted) {
          Promise.resolve(res).then(
            () => {
              try {
                reportNotified();
              } catch {}
            },
            () => {},
          );
        }
        return res;
      },
    });
    Object.defineProperty(swProto, 'showNotification', { ...showDesc, value: standIn });
  }
}

// Main-world MediaSession + HTMLMediaElement hook (built purely on web standards).
// Records page MediaSession handlers in a private closure Map, tracks <audio>/<video> elements
// (including detached new Audio() and autoplay/src setters), scales HTMLMediaElement.volume
// transparently (re-applying on volumechange against pristine-setter bypasses) while returning
// the page's own volume on reads, reports hasPlayingElement for subframe-hijack defense, and
// supports fallbackOnly dispatch so lent-era MediaSession handlers are skipped after return.
export function watchMedia(
  report: (payload: Record<string, unknown>) => void,
  subscribe: (handler: (msg: { type: 'action'; action: string; fallbackOnly?: boolean } | { type: 'volume'; value: number }) => void) => void,
  initialVolume = 1,
): void {
  const g = globalThis as any;
  const clamp01 = (v: unknown): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1;
    return n < 0 ? 0 : n > 1 ? 1 : n;
  };
  let globalVol = clamp01(initialVolume);
  const handlers = new Map<string, (details?: { action: string }) => void>();
  const pageVolumes = new WeakMap<object, number>();
  const expectedScaled = new WeakMap<object, number>();
  const attachedElements = new WeakSet<object>();
  const tracked = new Set<any>();
  const hasWeakRef = typeof g.WeakRef === 'function';
  let lastElRef: any = null;
  let lastPlayingRef: any = null;
  let sawSession = false;
  let applyingVol = false;

  const wrapRef = (el: any): any => (hasWeakRef ? new g.WeakRef(el) : el);
  const deref = (r: any): any => (r ? (hasWeakRef ? r.deref() : r) : null);

  const mediaProto = g.HTMLMediaElement?.prototype;
  const volDesc = mediaProto && Object.getOwnPropertyDescriptor(mediaProto, 'volume');
  const rawVolGet: ((this: any) => number) | null = typeof volDesc?.get === 'function' ? volDesc.get : null;
  const rawVolSet: ((this: any, v: number) => void) | null = typeof volDesc?.set === 'function' ? volDesc.set : null;
  const playDesc = mediaProto && Object.getOwnPropertyDescriptor(mediaProto, 'play');
  const rawPlay: ((this: any) => any) | null = typeof playDesc?.value === 'function' ? playDesc.value : null;
  const pauseDesc = mediaProto && Object.getOwnPropertyDescriptor(mediaProto, 'pause');
  const rawPause: ((this: any) => void) | null = typeof pauseDesc?.value === 'function' ? pauseDesc.value : null;
  const pausedDesc = mediaProto && Object.getOwnPropertyDescriptor(mediaProto, 'paused');
  const rawPausedGet: ((this: any) => boolean) | null = typeof pausedDesc?.get === 'function' ? pausedDesc.get : null;
  const endedDesc = mediaProto && Object.getOwnPropertyDescriptor(mediaProto, 'ended');
  const rawEndedGet: ((this: any) => boolean) | null = typeof endedDesc?.get === 'function' ? endedDesc.get : null;
  const mutedDesc = mediaProto && Object.getOwnPropertyDescriptor(mediaProto, 'muted');
  const rawMutedGet: ((this: any) => boolean) | null = typeof mutedDesc?.get === 'function' ? mutedDesc.get : null;

  const isElPaused = (el: any): boolean => {
    try {
      return rawPausedGet ? Boolean(rawPausedGet.call(el)) : Boolean(el.paused);
    } catch {
      return true;
    }
  };
  const isElEnded = (el: any): boolean => {
    try {
      return rawEndedGet ? Boolean(rawEndedGet.call(el)) : Boolean(el.ended);
    } catch {
      return false;
    }
  };
  const isElMuted = (el: any): boolean => {
    try {
      return rawMutedGet ? Boolean(rawMutedGet.call(el)) : Boolean(el.muted);
    } catch {
      return false;
    }
  };
  const isElAudibleVolume = (el: any): boolean => {
    try {
      const logicalVol = pageVolumes.has(el)
        ? pageVolumes.get(el)!
        : rawVolGet
          ? Number(rawVolGet.call(el))
          : Number(el.volume ?? 1);
      if (!Number.isFinite(logicalVol) || logicalVol <= 0) return false;
      if (globalVol > 0 && rawVolGet) {
        const realVol = Number(rawVolGet.call(el));
        if (Number.isFinite(realVol) && realVol <= 0) return false;
      }
      return true;
    } catch {
      return true;
    }
  };
  const isAnyPlaying = (el: any): boolean => !isElPaused(el) && !isElEnded(el);
  const isAudiblePlaying = (el: any): boolean => isAnyPlaying(el) && !isElMuted(el) && isElAudibleVolume(el);

  const applyElementVolume = (el: any): void => {
    if (!el || !rawVolGet || !rawVolSet) return;
    try {
      if (!pageVolumes.has(el)) {
        const cur = Number(rawVolGet.call(el));
        pageVolumes.set(el, Number.isFinite(cur) ? cur : 1);
      }
      const pv = pageVolumes.get(el) ?? 1;
      const scaled = Math.max(0, Math.min(1, pv * globalVol));
      expectedScaled.set(el, scaled);
      applyingVol = true;
      try {
        rawVolSet.call(el, scaled);
      } finally {
        applyingVol = false;
      }
    } catch {}
  };

  const trackElement = (el: any): void => {
    if (!el || typeof el !== 'object') return;
    let present = false;
    for (const ref of tracked) {
      const cur = deref(ref);
      if (!cur) tracked.delete(ref);
      else if (cur === el) present = true;
    }
    if (!present) tracked.add(wrapRef(el));
    if (!attachedElements.has(el) && typeof el.addEventListener === 'function') {
      attachedElements.add(el);
      el.addEventListener('play', () => onElEvent(el, 'play'));
      el.addEventListener('pause', () => onElEvent(el, 'pause'));
      el.addEventListener('ended', () => onElEvent(el, 'ended'));
      el.addEventListener('volumechange', () => onVolumeChange(el));
    }
    applyElementVolume(el);
  };

  const onVolumeChange = (el: any): void => {
    if (applyingVol || !el) return;
    if (rawVolGet && rawVolSet) {
      try {
        const cur = Number(rawVolGet.call(el));
        if (Number.isFinite(cur)) {
          const exp = expectedScaled.get(el);
          // If real volume diverged from our scaled value (e.g. pristine setter from about:blank),
          // treat the new value as the page's requested volume and re-apply global scaling.
          if (exp === undefined || Math.abs(cur - exp) > 1e-4) {
            pageVolumes.set(el, Math.max(0, Math.min(1, cur)));
            trackElement(el);
          }
        }
      } catch {}
    }
    // volumechange also fires on muted flips; refresh active/audible reporting.
    if (isAudiblePlaying(el)) lastPlayingRef = wrapRef(el);
    emitSnapshot();
  };

  const allKnownElements = (): any[] => {
    const out: any[] = [];
    const seen = new Set<any>();
    const add = (el: any): void => {
      if (el && typeof el === 'object' && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    };
    for (const ref of tracked) {
      const cur = deref(ref);
      if (!cur) tracked.delete(ref);
      else add(cur);
    }
    try {
      const list = g.document?.querySelectorAll?.('audio,video');
      if (list) for (let i = 0; i < list.length; i++) add(list[i]);
    } catch {}
    return out;
  };

  const hasPlayingElement = (): boolean => {
    for (const el of allKnownElements()) {
      try {
        if (isAudiblePlaying(el)) return true;
      } catch {}
    }
    return false;
  };

  const pickFallbackElement = (): any => {
    const lp = deref(lastPlayingRef);
    if (lp && isAudiblePlaying(lp)) return lp;
    for (const el of allKnownElements()) {
      try {
        if (isAudiblePlaying(el)) return el;
      } catch {}
    }
    if (lp && !isElMuted(lp) && isElAudibleVolume(lp)) return lp;
    const le = deref(lastElRef);
    if (le && !isElMuted(le) && isElAudibleVolume(le)) return le;
    return null;
  };

  const emitSnapshot = (): void => {
    try {
      const ms = g.navigator?.mediaSession;
      const meta = ms?.metadata;
      const title = typeof meta?.title === 'string' ? meta.title.slice(0, 512) : '';
      const artist = typeof meta?.artist === 'string' ? meta.artist.slice(0, 512) : '';
      const album = typeof meta?.album === 'string' ? meta.album.slice(0, 512) : '';
      const msState = ms?.playbackState;
      const knownEls = allKnownElements();
      const playingEl = hasPlayingElement();
      let state: 'playing' | 'paused' | 'none' =
        msState === 'playing' || msState === 'paused' || msState === 'none' ? msState : 'none';
      if (state === 'playing' && knownEls.length > 0 && !playingEl) {
        state = 'paused';
      } else if (state === 'none') {
        const el = pickFallbackElement();
        if (el) state = isAudiblePlaying(el) ? 'playing' : isElEnded(el) ? 'none' : 'paused';
      }
      const hasSession = sawSession || Boolean(meta) || handlers.size > 0 || msState === 'playing' || msState === 'paused';
      report({
        title,
        artist,
        album,
        state,
        actions: Array.from(handlers.keys()),
        hasSession,
        hasPlayingElement: playingEl,
      });
    } catch {}
  };

  const onElEvent = (el: any, kind: 'play' | 'pause' | 'ended'): void => {
    trackElement(el);
    const audibleEl = !isElMuted(el) && isElAudibleVolume(el);
    if (audibleEl) {
      lastElRef = wrapRef(el);
      if (kind === 'play') lastPlayingRef = wrapRef(el);
    }
    emitSnapshot();
  };

  // 1. Proxy MediaSession.prototype (setActionHandler, metadata setter, playbackState setter).
  const msProto = g.MediaSession?.prototype ?? (g.navigator?.mediaSession ? Object.getPrototypeOf(g.navigator.mediaSession) : null);
  if (msProto) {
    const setHDesc = Object.getOwnPropertyDescriptor(msProto, 'setActionHandler');
    if (typeof setHDesc?.value === 'function') {
      const standIn = new Proxy(setHDesc.value, {
        apply(target: any, self: unknown, args: unknown[]) {
          const res = Reflect.apply(target, self, args);
          try {
            const action = String(args[0] ?? '');
            const fn = args[1];
            if (typeof fn === 'function') {
              handlers.set(action, fn as (details?: { action: string }) => void);
              sawSession = true;
            } else {
              handlers.delete(action);
            }
            emitSnapshot();
          } catch {}
          return res;
        },
      });
      Object.defineProperty(msProto, 'setActionHandler', { ...setHDesc, value: standIn });
    }
    for (const prop of ['metadata', 'playbackState']) {
      const desc = Object.getOwnPropertyDescriptor(msProto, prop);
      if (typeof desc?.set !== 'function') continue;
      const setStandIn = new Proxy(desc.set, {
        apply(target: any, self: unknown, args: unknown[]) {
          const res = Reflect.apply(target, self, args);
          try {
            sawSession = true;
            emitSnapshot();
          } catch {}
          return res;
        },
      });
      Object.defineProperty(msProto, prop, { ...desc, set: setStandIn });
    }
  }

  // 2. Proxy HTMLMediaElement.prototype.{volume, play, src, autoplay} & window.Audio constructor.
  if (mediaProto && rawVolGet && rawVolSet) {
    const getStandIn = new Proxy(rawVolGet, {
      apply(target: any, self: any, args: unknown[]) {
        if (self && typeof self === 'object' && pageVolumes.has(self)) return pageVolumes.get(self);
        return Reflect.apply(target, self, args);
      },
    });
    const setStandIn = new Proxy(rawVolSet, {
      apply(target: any, self: any, args: unknown[]) {
        const rawVal = Number(args[0]);
        if (Number.isFinite(rawVal) && rawVal >= 0 && rawVal <= 1 && self && typeof self === 'object') {
          pageVolumes.set(self, rawVal);
          const scaled = Math.max(0, Math.min(1, rawVal * globalVol));
          expectedScaled.set(self, scaled);
          trackElement(self);
          applyingVol = true;
          try {
            return Reflect.apply(target, self, [scaled]);
          } finally {
            applyingVol = false;
          }
        }
        return Reflect.apply(target, self, args);
      },
    });
    Object.defineProperty(mediaProto, 'volume', { ...volDesc, get: getStandIn, set: setStandIn });
  }

  if (mediaProto && rawPlay && playDesc) {
    const playStandIn = new Proxy(rawPlay, {
      apply(target: any, self: any, args: unknown[]) {
        if (self && typeof self === 'object') trackElement(self);
        return Reflect.apply(target, self, args);
      },
    });
    Object.defineProperty(mediaProto, 'play', { ...playDesc, value: playStandIn });
  }

  if (mediaProto) {
    for (const prop of ['src', 'autoplay']) {
      const desc = Object.getOwnPropertyDescriptor(mediaProto, prop);
      if (typeof desc?.set !== 'function') continue;
      const setStandIn = new Proxy(desc.set, {
        apply(target: any, self: any, args: unknown[]) {
          const res = Reflect.apply(target, self, args);
          if (self && typeof self === 'object') trackElement(self);
          return res;
        },
      });
      Object.defineProperty(mediaProto, prop, { ...desc, set: setStandIn });
    }
  }

  const audioDesc = Object.getOwnPropertyDescriptor(g, 'Audio');
  if (typeof audioDesc?.value === 'function') {
    const audioStandIn = new Proxy(audioDesc.value, {
      construct(target: any, args: unknown[], newTarget: any) {
        const inst = Reflect.construct(target, args, newTarget) as object;
        trackElement(inst);
        return inst;
      },
    });
    Object.defineProperty(g, 'Audio', { ...audioDesc, value: audioStandIn });
  }

  // 3. Capture-phase play/pause/ended/volumechange listeners on document.
  if (g.document && typeof g.document.addEventListener === 'function') {
    const isMediaEl = (t: any): boolean =>
      Boolean(t && typeof t === 'object' && typeof t.play === 'function' && typeof t.pause === 'function');
    for (const ev of ['play', 'pause', 'ended'] as const) {
      g.document.addEventListener(
        ev,
        (e: any) => {
          const el = e?.target;
          if (!isMediaEl(el)) return;
          onElEvent(el, ev);
        },
        true,
      );
    }
    g.document.addEventListener(
      'volumechange',
      (e: any) => {
        const el = e?.target;
        if (!isMediaEl(el)) return;
        onVolumeChange(el);
      },
      true,
    );
  }

  // 4. Isolated-world command subscription (zero executeJavaScript from main).
  subscribe((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'volume') {
      globalVol = clamp01(msg.value);
      for (const el of allKnownElements()) trackElement(el);
      return;
    }
    if (msg.type === 'action') {
      const act = msg.action;
      // When fallbackOnly is set (e.g. a tab previously lent to an agent, before user reload),
      // skip page-registered MediaSession handlers completely so lent-era handlers cannot hijack
      // transport, and drive native HTMLMediaElement methods directly.
      if (!msg.fallbackOnly) {
        const h = handlers.get(act);
        if (typeof h === 'function') {
          try {
            h({ action: act });
          } catch {}
          return;
        }
      }
      if (msg.fallbackOnly && (act === 'pause' || act === 'stop')) {
        const els = allKnownElements();
        let pausedAny = false;
        for (const el of els) {
          try {
            if (isAnyPlaying(el)) {
              const audibleEl = !isElMuted(el) && isElAudibleVolume(el);
              if (rawPause) rawPause.call(el);
              else el.pause?.();
              if (audibleEl) lastPlayingRef = wrapRef(el);
              if (act === 'stop' && typeof el.currentTime === 'number') el.currentTime = 0;
              pausedAny = true;
            }
          } catch {}
        }
        if (!pausedAny) {
          const el = pickFallbackElement();
          if (el) {
            try {
              if (rawPause) rawPause.call(el);
              else el.pause?.();
              if (act === 'stop' && typeof el.currentTime === 'number') el.currentTime = 0;
            } catch {}
          }
        }
        emitSnapshot();
        return;
      }
      const el = pickFallbackElement();
      if (!el) return;
      try {
        if (act === 'play') {
          const p = rawPlay ? rawPlay.call(el) : el.play?.();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } else if (act === 'pause') {
          if (rawPause) rawPause.call(el);
          else el.pause?.();
        } else if (act === 'stop') {
          if (rawPause) rawPause.call(el);
          else el.pause?.();
          if (typeof el.currentTime === 'number') el.currentTime = 0;
        } else if (act === 'seekbackward') {
          if (typeof el.currentTime === 'number') el.currentTime = Math.max(0, el.currentTime - 10);
        } else if (act === 'seekforward') {
          if (typeof el.currentTime === 'number') {
            const max = Number.isFinite(el.duration) ? el.duration : Infinity;
            el.currentTime = Math.min(max, el.currentTime + 10);
          }
        } else if (act === 'previoustrack') {
          if (typeof el.currentTime === 'number') el.currentTime = 0;
        }
      } catch {}
    }
  });
}
