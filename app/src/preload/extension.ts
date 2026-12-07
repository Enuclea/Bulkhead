// Preload for extension contexts: the background service worker and extension pages (popup,
// options, offscreen documents). Registered on every space's session for both kinds of context;
// it does nothing anywhere but under chrome-extension:.
//
// Electron exposes chrome.runtime.connectNative and sendNativeMessage, but they always fail. This
// replaces them with ones backed by the main-process bridge, so the real 1Password extension can
// reach the 1Password app and follow its single lock (decision D2, spike S1).

import { contextBridge, ipcRenderer } from 'electron';
import { installActionHooks, installApiShims, installNativeMessagingPolyfill } from './extension-world.ts';
import { suppressWorkerBadge } from './hooks.ts';

// In a frame preload, `location` is visible here. In a service-worker preload this world has no
// `location`, so ask the worker's own world for its URL.
function contextUrl(): string {
  try {
    if (globalThis.location && globalThis.location.href) return String(globalThis.location.href);
  } catch {}
  try {
    return String(contextBridge.executeInMainWorld({ func: () => (globalThis.location ? globalThis.location.href : '') }) || '');
  } catch {
    return '';
  }
}

type BridgeEvent = Record<string, unknown>;

function setup(): void {
  const listeners: ((evt: BridgeEvent) => void)[] = [];
  ipcRenderer.on('nm:event', (_e, evt: BridgeEvent) => {
    for (const fn of listeners) {
      try {
        fn(evt);
      } catch {}
    }
  });

  // The main process attaches a worker's IPC when the worker starts; retry briefly until it has.
  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    for (let i = 0; i < 60; i++) {
      try {
        return await ipcRenderer.invoke(channel, ...args);
      } catch (e) {
        if (!/No handler registered/i.test(String((e as Error)?.message))) throw e;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    throw new Error(`No handler registered for ${channel}`);
  };

  contextBridge.exposeInMainWorld('__bulkheadNativeMessaging', {
    connect: (portId: string, name: string) => invoke('nm:connect', portId, name),
    post: (portId: string, message: unknown) => ipcRenderer.send('nm:post', portId, message),
    disconnect: (portId: string) => ipcRenderer.send('nm:disconnect', portId),
    sendOnce: (name: string, message: unknown) => invoke('nm:sendOnce', name, message),
    onEvent: (fn: (evt: BridgeEvent) => void) => {
      listeners.push(fn);
    },
    diag: (entry: unknown) => {
      invoke('nm:diag', entry).catch(() => {});
    },
    query: (what: string, args: unknown) => invoke('nm:query', what, args),
  });

  let result: Record<string, unknown>;
  try {
    result = contextBridge.executeInMainWorld({ func: installNativeMessagingPolyfill }) as Record<string, unknown>;
    if (result && result.installed) {
      result.stubbed = (contextBridge.executeInMainWorld({ func: installApiShims }) as { stubbed: string[] }).stubbed;
      result.actionHooks = (contextBridge.executeInMainWorld({ func: installActionHooks }) as { hooked: number }).hooked;
    }
  } catch (e) {
    result = { installed: false, reason: `executeInMainWorld failed: ${(e as Error).message}` };
  }
  invoke('nm:diag', { kind: 'polyfill', result }).catch(() => {});
}

// Pages' frames now run preloads too (the tab preload watches for calls in embedded frames). An
// extension's frame embedded in a web page, such as 1Password's inline menu, is left exactly as
// it was when spike S1 proved it: this sets up only service workers and top-level extension pages.
function topLevel(): boolean {
  try {
    return typeof window === 'undefined' || window.top === window;
  } catch {
    return false;
  }
}

// Every service worker in every space (web and extension alike) gets its Badging API suppressed
// in its main world so self.navigator.setAppBadge can never leak to the macOS Dock (D29).
if (typeof window === 'undefined') {
  try {
    contextBridge.executeInMainWorld({ func: suppressWorkerBadge });
  } catch {}
}

if (topLevel() && contextUrl().startsWith('chrome-extension:')) {
  try {
    setup();
  } catch (e) {
    // Report setup failures even if the bridge API couldn't be exposed.
    const reason = `preload threw: ${e instanceof Error && e.stack ? e.stack : String(e)}`;
    const report = (n: number): void => {
      ipcRenderer.invoke('nm:diag', { kind: 'polyfill', result: { installed: false, reason } }).catch(() => {
        if (n > 0) setTimeout(() => report(n - 1), 100);
      });
    };
    report(30);
  }
}
