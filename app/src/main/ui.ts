// Native dialogs: confirmations, the leave-page prompt, and site permission prompts.

import { dialog, type BrowserWindow } from 'electron';
import type { PermissionPort } from '../engine-electron/engine.ts';
import type { SavedState } from '../browser/state.ts';

// Tests answer dialogs ahead of time instead of leaving one on screen. `clipboard` stands in for
// the Mac's clipboard where a menu reads it, so a test neither reads nor depends on what's there.
export const autoAnswer: { confirm: boolean | null; permission: boolean | null; downloads: string | null; clipboard: string | null; iconFile: string | null | undefined } = { confirm: null, permission: null, downloads: null, clipboard: null, iconFile: undefined };

type Win = () => BrowserWindow | null;

export async function confirm(win: Win, options: { message: string; detail?: string; confirm: string; danger?: boolean }): Promise<boolean> {
  if (autoAnswer.confirm !== null) return autoAnswer.confirm;
  const w = win();
  const opts = { type: options.danger ? ('warning' as const) : ('question' as const), message: options.message, detail: options.detail, buttons: [options.confirm, 'Cancel'], defaultId: options.danger ? 1 : 0, cancelId: 1 };
  const r = w && !w.isDestroyed() ? await dialog.showMessageBox(w, opts) : await dialog.showMessageBox(opts);
  return r.response === 0;
}

// A page with unsaved changes asked to stay. Synchronous, because the page is waiting.
export function confirmLeave(win: Win): boolean {
  if (autoAnswer.confirm !== null) return autoAnswer.confirm;
  const w = win();
  const opts = { type: 'question' as const, message: 'Leave this page?', detail: 'Changes you made may not be saved.', buttons: ['Leave', 'Stay'], defaultId: 1, cancelId: 1 };
  return (w && !w.isDestroyed() ? dialog.showMessageBoxSync(w, opts) : dialog.showMessageBoxSync(opts)) === 0;
}

const WHAT: Record<string, string> = {
  media: 'use your camera and microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
  'clipboard-read': 'read the clipboard',
  'deprecated-sync-clipboard-read': 'read the clipboard',
  'display-capture': 'share your screen',
  midi: 'use MIDI devices',
  midiSysex: 'use MIDI devices',
  hid: 'connect to HID devices',
  serial: 'connect to serial ports',
  usb: 'connect to USB devices',
  openExternal: 'open a link in another app',
  'idle-detection': 'know when you are away',
  'storage-access': 'use its cookies and site data inside another site',
  'top-level-storage-access': 'use its cookies and site data inside another site',
  fileSystem: 'edit files on this Mac',
  'window-management': 'place windows on your displays',
};

// Asked every time: each one hands something outside the browser.
const NEVER_REMEMBERED = new Set(['openExternal', 'display-capture']);

// Site permissions belong to a space, like everything else a site stores: allowing Contoso's
// portal to use the camera says nothing about any other space.
export function permissionPort(
  win: Win,
  state: { data: SavedState; touch(): void },
  spaceName: (id: string) => string,
  isSpaceAllowed: (id: string) => boolean = () => true,
): PermissionPort {
  const pending = new Map<string, { spaceId: string; controller: AbortController; promise: Promise<boolean> }>();
  return {
    check(spaceId, origin, permission) {
      if (!isSpaceAllowed(spaceId)) return false;
      const d = state.data.permissions[spaceId]?.[origin]?.[permission];
      return d === undefined ? null : d === 'allow';
    },
    request(spaceId, origin, permission) {
      // Never show a native permission prompt (or persist an answer) for a space concealed by Privacy Lock.
      if (!isSpaceAllowed(spaceId)) return Promise.resolve(false);
      if (autoAnswer.permission !== null) return Promise.resolve(autoAnswer.permission);
      const key = `${spaceId} ${origin} ${permission}`;
      const running = pending.get(key);
      if (running) return running.promise;
      const what = WHAT[permission] ?? `use "${permission}"`;
      const w = win();
      const remember = !NEVER_REMEMBERED.has(permission);
      const controller = new AbortController();
      const opts = {
        type: 'question' as const,
        message: `Allow ${origin.replace(/^https?:\/\//, '')} to ${what}?`,
        detail: `In the ${spaceName(spaceId)} space.`,
        buttons: ['Allow', 'Block'],
        defaultId: 1,
        cancelId: 1,
        signal: controller.signal,
        ...(remember ? { checkboxLabel: `Remember for this site in ${spaceName(spaceId)}`, checkboxChecked: true } : {}),
      };
      const promise = (w && !w.isDestroyed() ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts))
        .then((r) => {
          // If dismissed by Privacy Lock (or Space is now concealed), deny without persisting.
          if (controller.signal.aborted || !isSpaceAllowed(spaceId)) return false;
          const allow = r.response === 0;
          if (remember && r.checkboxChecked) {
            ((state.data.permissions[spaceId] ??= {})[origin] ??= {})[permission] = allow ? 'allow' : 'deny';
            state.touch();
          }
          return allow;
        })
        .catch(() => false)
        .finally(() => pending.delete(key));
      pending.set(key, { spaceId, controller, promise });
      return promise;
    },
    cancel(spaceId) {
      for (const entry of pending.values()) {
        if (entry.spaceId === spaceId && !entry.controller.signal.aborted) entry.controller.abort();
      }
    },
  };
}
