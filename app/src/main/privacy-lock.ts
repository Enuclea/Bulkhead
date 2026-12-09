// Main-process OS integration for Privacy Lock:
//   1. Honest automatic 1Password lock on macOS (never fakes success; reports exact state).
//   2. Deliberate unlock via macOS Touch ID (systemPreferences.promptTouchID) when available,
//      falling back to an explicit confirmation dialog when Touch ID is unavailable.

import { execFile } from 'node:child_process';
import { systemPreferences, type BrowserWindow } from 'electron';
import { ONEPASSWORD_STORE_ID } from '../config/schema.ts';
import type { OnePasswordLockStatus } from '../browser/shell-state.ts';
import type { UiPort } from '../browser/browser.ts';

export type ExtensionLockSample = {
  spaceId: string;
  extensionId: string;
  name: string;
  lock: 'locked' | 'unlocked' | null;
};

export type OnePasswordLockResult = {
  status: OnePasswordLockStatus;
  detail: string;
};

const isOnePassword = (s: ExtensionLockSample): boolean =>
  s.extensionId === ONEPASSWORD_STORE_ID || /1password/i.test(s.name) || s.lock !== null;

function isOnePasswordRunning(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('/usr/bin/pgrep', ['-x', '1Password'], { timeout: 1000 }, (err) => {
      resolve(!err);
    });
  });
}

function sendOnePasswordLockShortcut(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve) => {
    // 1Password 8 macOS default global lock shortcut: Shift+Cmd+L.
    execFile(
      '/usr/bin/osascript',
      ['-e', 'tell application "System Events" to keystroke "l" using {shift down, command down}'],
      { timeout: 1500 },
      (err) => resolve(!err),
    );
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Attempts to lock 1Password honestly without popping Accessibility prompts mid-screen-share.
// Only reports 'locked' or 'already_locked' when confirmed by 1Password's live extension state.
export async function lockOnePassword(opts: {
  lockStates: () => ExtensionLockSample[];
  log: (source: string, message: string) => void;
  isTest?: boolean;
}): Promise<OnePasswordLockResult> {
  const sample = () => opts.lockStates().filter(isOnePassword);
  const initial = sample();
  const initialKnown = initial.filter((s) => s.lock !== null);
  if (initialKnown.length > 0 && initialKnown.every((s) => s.lock === 'locked')) {
    opts.log('privacy-lock', '1Password already locked');
    return { status: 'already_locked', detail: '1Password locked' };
  }

  if (opts.isTest || process.platform !== 'darwin') {
    if (initial.length === 0) return { status: 'none', detail: '1Password not running' };
    return { status: 'manual', detail: 'Lock 1Password manually (⇧⌘L)' };
  }

  const running = await isOnePasswordRunning();
  if (!running && initial.length === 0) {
    opts.log('privacy-lock', '1Password Desktop not running');
    return { status: 'none', detail: '1Password not running' };
  }

  // Check Accessibility trust without prompting (prompt=false) so screen-sharing is never
  // interrupted by a macOS permissions modal.
  const trusted = typeof systemPreferences.isTrustedAccessibilityClient === 'function' && systemPreferences.isTrustedAccessibilityClient(false);
  if (!trusted) {
    opts.log('privacy-lock', 'Accessibility not granted; prompting user to lock 1Password manually');
    return { status: 'manual', detail: 'Lock 1Password manually (⇧⌘L)' };
  }

  const sent = await sendOnePasswordLockShortcut();
  if (!sent) {
    opts.log('privacy-lock', 'System Events shortcut failed; prompting user to lock 1Password manually');
    return { status: 'manual', detail: 'Lock 1Password manually (⇧⌘L)' };
  }

  // Wait up to 900 ms for 1Password extension toolbar state to confirm lock.
  for (let i = 0; i < 9; i++) {
    await sleep(100);
    const now = sample().filter((s) => s.lock !== null);
    if (now.length > 0 && now.every((s) => s.lock === 'locked')) {
      opts.log('privacy-lock', '1Password lock confirmed');
      return { status: 'locked', detail: '1Password locked' };
    }
  }

  opts.log('privacy-lock', '1Password lock was not confirmed after trigger; showing manual reminder');
  return { status: 'manual', detail: 'Lock 1Password manually (⇧⌘L)' };
}

// Deliberate unlock for Privacy Lock:
//   - On macOS: first uses systemPreferences.promptTouchID when Touch ID is available; when Touch ID
//     is unavailable (Mac mini, clamshell mode, no enrolled finger), uses Apple's LocalAuthentication
//     framework (LAContext LAPolicyDeviceOwnerAuthentication = 2) so macOS prompts for the OS login
//     password — preventing a remote-support operator with mouse/keyboard control from clicking through.
//   - Cancelling or failing OS authentication strictly stays locked (never falls through to confirm).
//   - Falls back to an explicit confirmation dialog ONLY in E2E test runs, on non-macOS, or if macOS
//     reports LAPolicyDeviceOwnerAuthentication itself is unavailable (e.g. account with no password).
export type DeviceOwnerAuthOutcome = 'authenticated' | 'denied' | 'unavailable';

// Evaluates macOS LAPolicyDeviceOwnerAuthentication (Touch ID or macOS login password) via JXA
// without adding native addons or third-party dependencies.
export function evaluateMacDeviceOwnerAuth(reason = 'unlock Bulkhead Privacy Lock'): Promise<DeviceOwnerAuthOutcome> {
  if (process.platform !== 'darwin') return Promise.resolve('unavailable');
  const script = `
ObjC.import('Foundation');
ObjC.import('LocalAuthentication');
ObjC.import('stdlib');
const ctx = $.LAContext.alloc.init;
const err = Ref();
// LAPolicyDeviceOwnerAuthentication = 2 (biometrics with macOS login password fallback).
if (!ctx.canEvaluatePolicyError(2, err)) {
  $.exit(2);
}
let done = false;
let ok = false;
ctx.evaluatePolicyLocalizedReasonReply(2, ${JSON.stringify(reason)}, (success, _evalErr) => {
  ok = Boolean(success);
  done = true;
});
const deadline = Date.now() + 120000;
while (!done && Date.now() < deadline) {
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
}
$.exit(ok ? 0 : 1);
`;
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 125_000 }, (err) => {
      if (!err) return resolve('authenticated');
      const code = typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
        ? (err as unknown as { code: number }).code
        : null;
      if (code === 2) return resolve('unavailable');
      resolve('denied');
    });
  });
}

export async function authenticatePrivacyUnlock(
  _win: () => BrowserWindow | null,
  confirmFn: UiPort['confirm'],
  opts: {
    isTest?: boolean;
    log?: (source: string, message: string) => void;
    deviceOwnerAuth?: (reason: string) => Promise<DeviceOwnerAuthOutcome>;
  } = {},
): Promise<boolean> {
  if (!opts.isTest && process.platform === 'darwin') {
    if (typeof systemPreferences.canPromptTouchID === 'function') {
      let canTouchId = false;
      try {
        canTouchId = systemPreferences.canPromptTouchID();
      } catch {
        canTouchId = false;
      }
      if (canTouchId) {
        try {
          await systemPreferences.promptTouchID('unlock Bulkhead Privacy Lock');
          opts.log?.('privacy-lock', 'unlocked with Touch ID');
          return true;
        } catch (e) {
          opts.log?.('privacy-lock', `Touch ID unlock cancelled or failed: ${(e as Error).message}`);
          return false;
        }
      }
    }
    const auth = opts.deviceOwnerAuth ?? evaluateMacDeviceOwnerAuth;
    const outcome = await auth('unlock Bulkhead Privacy Lock');
    if (outcome === 'authenticated') {
      opts.log?.('privacy-lock', 'unlocked with macOS device-owner authentication');
      return true;
    }
    if (outcome === 'denied') {
      opts.log?.('privacy-lock', 'macOS device-owner authentication cancelled or failed');
      return false;
    }
    opts.log?.('privacy-lock', 'macOS device-owner authentication unavailable; falling back to confirmation dialog');
  }
  const ok = await confirmFn({
    message: 'Unlock Privacy Lock?',
    detail: 'Hidden Spaces and their names will become visible on screen again.',
    confirm: 'Unlock',
  });
  if (ok) opts.log?.('privacy-lock', 'unlocked after confirmation');
  return ok;
}
