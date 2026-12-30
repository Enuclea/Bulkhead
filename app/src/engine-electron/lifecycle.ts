// The Electron side of the tab lifecycle: the mechanisms behind freeze, sleep and wake.
// Proven in spike S4 (spikes/s4-lifecycle/src/engine.js).
//
// Freeze: Page.setWebLifecycleState over CDP. The page keeps its memory and process but runs no
//   scripts or timers. The state holds after the debugger detaches, so nothing stays attached and
//   the agent's CDP endpoint never competes for the tab.
// Sleep: destroy the WebContents (its renderer process goes away) and keep a snapshot: the
//   navigation entries with Chromium's saved page state (scroll position, form values), the title,
//   and the page's sessionStorage, which a new WebContents would otherwise start without.
// Wake: a new WebContents in the same partition, so the same identity, restores the entries, and
//   the tab's preload puts the sessionStorage back before the page's own scripts run.
//
// A frozen page can't run the script that reads its sessionStorage or form state (it would never
// return), so those are read just before freezing. Nothing can change them while it's frozen.

import type { WebContents, WebFrameMain } from 'electron';
import type { PageFacts, SessionItems, SleepSnapshot } from '../engine/engine.ts';

const PROTOCOL = '1.3';

export type Send = (method: string, params?: Record<string, unknown>) => Promise<any>;

// Runs something with a page's debugger. The engine decides how: attached for the length of the
// call (withDebugger), or on the channel an agent already has open on that page.
export type Debugging = <T>(fn: (send: Send) => Promise<T>) => Promise<T>;

export async function withDebugger<T>(wc: WebContents, fn: (send: Send) => Promise<T>): Promise<T> {
  if (wc.debugger.isAttached()) throw new Error('another debugger is attached to this tab');
  wc.debugger.attach(PROTOCOL);
  try {
    return await fn((method, params) => wc.debugger.sendCommand(method, params));
  } finally {
    try {
      wc.debugger.detach();
    } catch {}
  }
}

export const freeze = (debug: Debugging): Promise<void> => debug((send) => send('Page.setWebLifecycleState', { state: 'frozen' }));
export const resume = (debug: Debugging): Promise<void> => debug((send) => send('Page.setWebLifecycleState', { state: 'active' }));

// Runs in the page (main world). Returns what a sleep would lose and whether leaving would ask.
const FACTS = `(() => {
  let items = null;
  try {
    items = {};
    for (let i = 0; i < sessionStorage.length; i++) { const k = sessionStorage.key(i); items[k] = sessionStorage.getItem(k); }
  } catch { items = null; }
  // Not as the page's markup would have it. Read off a new element where the default attribute isn't
  // what an untouched control holds: a slider starts at its middle, a color at black.
  const changed = (e) => {
    if (e.tagName === 'SELECT') {
      const all = [...e.options];
      if (e.multiple || e.size > 1) return all.some((o) => o.selected !== o.defaultSelected);
      // With no default marked, a drop-down shows its first choice that isn't disabled.
      const start = all.findLast((o) => o.defaultSelected) ?? all.find((o) => !o.disabled && !o.parentElement.disabled);
      return e.selectedIndex !== (start ? start.index : -1);
    }
    if (e.tagName === 'TEXTAREA') return e.value !== e.defaultValue;
    if (e.type === 'checkbox' || e.type === 'radio') return e.checked !== e.defaultChecked;
    if (e.type === 'file') return e.files.length > 0;
    const fresh = document.createElement('input');
    for (const name of ['type', 'min', 'max', 'step', 'value']) if (e.hasAttribute(name)) fresh.setAttribute(name, e.getAttribute(name));
    return e.value !== fresh.value;
  };
  // By you, not by the page's own script. Chromium marks a control you edited once you leave it
  // (:user-valid or :user-invalid). It doesn't mark a slider, a color, a number's arrows, or a
  // read-only field a picker fills, so those count when you could see them. A chosen file always
  // counts: the control that holds it is often hidden behind a button.
  const yours = (e) =>
    e.type === 'file' ||
    e.matches(':user-valid, :user-invalid') ||
    e === document.activeElement ||
    ((!e.willValidate || e.type === 'range' || e.type === 'color' || e.type === 'number') && e.checkVisibility());
  // A page you never clicked or typed in holds nothing of yours.
  const dirty = navigator.userActivation.hasBeenActive && [...document.querySelectorAll('input, textarea, select')].some((e) => {
    if (e.disabled || e.type === 'hidden' || e.type === 'submit' || e.type === 'button' || e.type === 'password') return false;
    return yours(e) && changed(e);
  });
  return { origin: location.origin, items, form: dirty, onbeforeunload: typeof window.onbeforeunload === 'function' };
})()`;

// Reads the page's facts over CDP, in the page's own world. Whether it has a beforeunload listener
// is noted but isn't a reason to keep it awake: YouTube registers one and never asks. Whether a
// page really asks to stay is found out at sleep time (closeAsking).
export function inspect(debug: Debugging): Promise<PageFacts> {
  return debug(async (send) => {
    const { result: win } = await send('Runtime.evaluate', { expression: 'window' });
    const { listeners } = await send('DOMDebugger.getEventListeners', { objectId: win.objectId });
    const { result } = await send('Runtime.evaluate', { expression: FACTS, returnByValue: true });
    const v = result.value || {};
    const session: SessionItems | null = v.items && Object.keys(v.items).length ? { origin: v.origin, items: v.items } : null;
    return { at: Date.now(), session, form: Boolean(v.form), unloadListener: Boolean(v.onbeforeunload || listeners.some((l: { type: string }) => l.type === 'beforeunload')) };
  });
}

// Closes a tab the way leaving the page would: its beforeunload handlers run, and if the page asks
// to stay, it isn't closed. Resolves 'closed', 'refused', or 'timeout' (the page didn't answer in
// time; it isn't closed). The page must not be frozen, or its handlers can't run.
export function closeAsking(wc: WebContents, ms = 3000): Promise<'closed' | 'refused' | 'timeout'> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: 'closed' | 'refused' | 'timeout'): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Electron doesn't promise to honor a refusal for every kind of view: check it's still there.
      if (r === 'refused') setTimeout(() => resolve(wc.isDestroyed() ? 'closed' : r), 150);
      else resolve(r);
    };
    const timer = setTimeout(() => finish(wc.isDestroyed() ? 'closed' : 'timeout'), ms);
    wc.once('will-prevent-unload', () => finish('refused')); // no preventDefault: the page stays
    wc.once('destroyed', () => finish('closed'));
    wc.close({ waitForBeforeUnload: true });
  });
}

// What a sleeping tab keeps.
export function snapshot(wc: WebContents, facts: PageFacts | null): SleepSnapshot {
  const h = wc.navigationHistory;
  return {
    entries: h.getAllEntries(),
    index: h.getActiveIndex(),
    url: wc.getURL(),
    title: wc.getTitle(),
    session: facts ? facts.session : null,
    sleptAt: Date.now(),
  };
}

// Answers the tab preload's one question after a wake: the sessionStorage to put back, if the
// frame asking is the tab's main frame at the origin the snapshot came from.
export function sessionFor(pending: SessionItems | null, frame: Pick<WebFrameMain, 'parent' | 'origin'> | null): Record<string, string> | null {
  if (!pending || !frame || frame.parent || frame.origin !== pending.origin) return null;
  return pending.items;
}
