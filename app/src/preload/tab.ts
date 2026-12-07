// Preload for every page, in every frame of it (isolated world). It does three things.
//
// 1. After a sleep, it puts the page's sessionStorage back before the page's own scripts run: a
//    new page starts without it, and sign-in libraries keep tokens there (MSAL, used by Microsoft
//    365, does by default). The main process answers only once per wake, only for the tab's top
//    frame, and only for the origin Electron reports for that frame, not one the page claims.
//    Proven in spike S4.
// 2. It tells the main process while the page is using the camera, the microphone or a screen
//    share, so a call in a hidden tab is never frozen or put to sleep. Chromium has no event for
//    this, so each frame's own getUserMedia and getDisplayMedia are watched, including frames
//    embedded from other sites, which is where a call often lives. The page can't learn
//    anything from that, and the most it could do by lying is keep itself awake.
// 3. It asks the main process before the page's own print() goes ahead (and the same by its
//    older name, document.execCommand('print')). The Mac's print panel is modal for the whole
//    app, so a page that only an agent is at (lent, and not one you have taken control of)
//    doesn't get one: its print() does nothing. Everywhere else print() is what it always was.
//    This stops a page that prints by itself, an agent that clicks Print, and an agent's script
//    that calls print() in the page, in the page and in every frame of it that was loaded. It
//    is not a wall against a script that sets out to raise the panel. Two ways round it are
//    known and left open, since closing them would mean altering far more of every page: a
//    frame made by script and never loaded has the browser's own print() (Electron runs no
//    preload there), and so has a script world an agent makes for itself.

import { contextBridge, ipcRenderer } from 'electron';
import { watchBadge, watchMedia } from './hooks.ts';

// This preload runs in every frame of a page. Only the top frame asks for its sessionStorage; an
// embedded frame would never be answered, and shouldn't pay for asking.
let top = false;
try {
  top = window.top === window;
} catch {}
if (top) {
  const items = ipcRenderer.sendSync('bulkhead:restore-session') as Record<string, string> | null;
  if (items) {
    try {
      if (!sessionStorage.length) for (const k of Object.keys(items)) sessionStorage.setItem(k, items[k]!);
    } catch {}
  }
}

// Runs in the page's own world (sent over as source text: nothing from outside its body).
function watchCapture(report: (live: number) => void): void {
  const md = (globalThis as any).navigator?.mediaDevices;
  if (!md) return;
  let live = 0;
  const seen = new WeakSet<object>();
  const watch = (track: any): void => {
    if (!track || seen.has(track)) return;
    seen.add(track);
    live += 1;
    report(live);
    let over = false;
    const end = (): void => {
      if (over) return;
      over = true;
      live -= 1;
      report(live);
    };
    track.addEventListener('ended', end);
    const stop = track.stop.bind(track);
    track.stop = () => {
      stop();
      end();
    };
  };
  // A frame that is going away (navigated, or taken out of the page) has let its tracks go.
  globalThis.addEventListener('pagehide', () => {
    if (live > 0) {
      live = 0;
      report(0);
    }
  });
  // The two functions are stood in for where the browser defines them, on the prototype, by a
  // Proxy around the original that hands the page the original's own result. A page that checks
  // whether its browser has been altered (sign-in pages do) finds nothing of ours on
  // navigator.mediaDevices, and functions that still read as built in.
  const proto = Object.getPrototypeOf(md);
  for (const name of ['getUserMedia', 'getDisplayMedia']) {
    const desc = proto && Object.getOwnPropertyDescriptor(proto, name);
    const original = desc?.value;
    if (typeof original !== 'function') continue;
    const standIn = new Proxy(original, {
      apply(target: any, self: unknown, args: unknown[]) {
        const result: any = Reflect.apply(target, self, args);
        // Ours runs before any handler the page adds, so a track is watched before the page has it.
        try {
          result.then(
            (stream: any) => {
              for (const track of stream.getTracks()) watch(track);
            },
            () => {},
          );
        } catch {}
        return result;
      },
    });
    Object.defineProperty(proto, name, { ...desc, value: standIn });
  }
}

// Runs in the page's own world, like watchCapture. print() is stood in for where the browser
// defines it, by a Proxy around the original, so it still reads as built in; the original is
// reachable only through the stand-in. Asked each time, since a page is lent and returned
// without loading again. No answer counts as no.
function gatePrint(mayPrint: () => boolean): void {
  const may = (): boolean => {
    try {
      return mayPrint() === true;
    } catch {
      return false;
    }
  };
  let holder: any = globalThis;
  let desc: PropertyDescriptor | undefined;
  while (holder && !(desc = Object.getOwnPropertyDescriptor(holder, 'print'))) holder = Object.getPrototypeOf(holder);
  const original = desc?.value;
  if (holder && typeof original === 'function') {
    const standIn = new Proxy(original, {
      apply(target: any, self: unknown, args: unknown[]) {
        return may() ? Reflect.apply(target, self, args) : undefined;
      },
    });
    Object.defineProperty(holder, 'print', { ...desc, value: standIn });
  }
  // The same panel by its older name. Every other command goes through untouched.
  const doc = (globalThis as any).Document?.prototype;
  const exec = doc && Object.getOwnPropertyDescriptor(doc, 'execCommand');
  if (typeof exec?.value === 'function') {
    const standIn = new Proxy(exec.value, {
      apply(target: any, self: unknown, args: unknown[]) {
        // The command's name is read once, as the browser would read it (it ignores case).
        const rest = args.length ? [`${args[0] as string}`, ...args.slice(1)] : args;
        if (rest.length && (rest[0] as string).toLowerCase() === 'print' && !may()) return false;
        return Reflect.apply(target, self, rest);
      },
    });
    Object.defineProperty(doc, 'execCommand', { ...exec, value: standIn });
  }
}

try {
  contextBridge.executeInMainWorld({ func: watchCapture, args: [(live: number) => ipcRenderer.send('bulkhead:capture', live)] });
} catch {}
try {
  contextBridge.executeInMainWorld({ func: gatePrint, args: [() => ipcRenderer.sendSync('bulkhead:may-print') === true] });
} catch {}
try {
  contextBridge.executeInMainWorld({
    func: watchBadge,
    args: [(v: unknown) => ipcRenderer.send('bulkhead:badge', v), () => ipcRenderer.send('bulkhead:notified')],
  });
} catch {}
try {
  let mediaHandler: ((msg: { type: 'action'; action: string; fallbackOnly?: boolean } | { type: 'volume'; value: number }) => void) | null = null;
  const initVol = Number(ipcRenderer.sendSync('bulkhead:initial-volume'));
  const startVol = Number.isFinite(initVol) && initVol >= 0 && initVol <= 1 ? initVol : 1;
  ipcRenderer.on('bulkhead:media-action', (_e, payload: string | { action: string; fallbackOnly?: boolean }) => {
    try {
      const action = typeof payload === 'string' ? payload : payload?.action;
      const fallbackOnly = typeof payload === 'object' && Boolean(payload?.fallbackOnly);
      if (typeof action === 'string') mediaHandler?.({ type: 'action', action, fallbackOnly });
    } catch {}
  });
  ipcRenderer.on('bulkhead:volume', (_e, value: number) => {
    try {
      mediaHandler?.({ type: 'volume', value });
    } catch {}
  });
  contextBridge.executeInMainWorld({
    func: watchMedia,
    args: [
      (payload: Record<string, unknown>) => ipcRenderer.send('bulkhead:media', payload),
      (fn: (msg: { type: 'action'; action: string; fallbackOnly?: boolean } | { type: 'volume'; value: number }) => void) => {
        mediaHandler = fn;
      },
      startVol,
    ],
  });
} catch {}
