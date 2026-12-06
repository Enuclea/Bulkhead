// Verifies E2E screenshot display-surface retry/skip logic so transient macOS compositor blips
// retry once, unavailable display surfaces skip cleanly, and real capture failures still throw.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISPLAY_SURFACE_SKIP_REASON,
  captureWithDisplayRetry,
  isCaptureFailureNotice,
  isDisplaySurfaceUnavailable,
} from '../e2e/capture-retry.mjs';

test('display-surface helper detects macOS unavailable-surface notices narrowly', () => {
  assert.equal(isDisplaySurfaceUnavailable("The screenshot couldn't be taken: Current display surface not available for capture"), true);
  assert.equal(isDisplaySurfaceUnavailable('Current display surface not available for capture'), true);
  assert.equal(isDisplaySurfaceUnavailable("The screenshot couldn't be taken: permission denied"), false);
  assert.equal(isDisplaySurfaceUnavailable(null), false);
  assert.equal(isCaptureFailureNotice("The screenshot couldn't be taken: disk full"), true);
  assert.equal(isCaptureFailureNotice('Screenshot copied to the clipboard and saved to /tmp/a.png'), false);
});

test('captureWithDisplayRetry succeeds immediately on first attempt without sleeping', async () => {
  let triggers = 0;
  let sleeps = 0;
  let dismissed = 0;
  const res = await captureWithDisplayRetry({
    label: 'the screenshot',
    trigger: async () => { triggers += 1; },
    isCaptured: () => triggers >= 1,
    getNotice: async () => null,
    dismissNotice: async () => { dismissed += 1; },
    isScreenLocked: () => false,
    sleep: async () => { sleeps += 1; },
    timeoutMs: 200,
    pollMs: 1,
    retryDelayMs: 5,
  });
  assert.deepEqual(res, { status: 'ok', attempts: 1 });
  assert.equal(triggers, 1);
  assert.equal(sleeps, 0);
  assert.equal(dismissed, 0);
});

test('captureWithDisplayRetry retries once after transient display-surface error and succeeds', async () => {
  let triggers = 0;
  let notice = null;
  let dismissed = 0;
  const delays = [];
  const res = await captureWithDisplayRetry({
    label: 'the screenshot',
    trigger: async () => {
      triggers += 1;
      notice = triggers === 1 ? "The screenshot couldn't be taken: Current display surface not available for capture" : null;
    },
    isCaptured: () => triggers >= 2,
    getNotice: async () => notice,
    dismissNotice: async () => {
      dismissed += 1;
      notice = null;
    },
    isScreenLocked: () => false,
    sleep: async (ms) => { delays.push(ms); },
    timeoutMs: 200,
    pollMs: 1,
    retryDelayMs: 500,
  });
  assert.deepEqual(res, { status: 'ok', attempts: 2 });
  assert.equal(triggers, 2);
  assert.equal(dismissed, 1);
  assert.deepEqual(delays, [500]);
});

test('captureWithDisplayRetry skips cleanly after retry still reports display surface unavailable', async () => {
  let triggers = 0;
  let notice = null;
  let dismissed = 0;
  const res = await captureWithDisplayRetry({
    label: 'the screenshot',
    trigger: async () => {
      triggers += 1;
      notice = "The screenshot couldn't be taken: Current display surface not available for capture";
    },
    isCaptured: () => false,
    getNotice: async () => notice,
    dismissNotice: async () => {
      dismissed += 1;
      notice = null;
    },
    isScreenLocked: () => false,
    sleep: async () => {},
    timeoutMs: 200,
    pollMs: 1,
    retryDelayMs: 500,
  });
  assert.deepEqual(res, { status: 'skip', reason: DISPLAY_SURFACE_SKIP_REASON, attempts: 2 });
  assert.equal(triggers, 2);
  assert.equal(dismissed, 2);
});

test('captureWithDisplayRetry skips if screenLocked flips true after first failure', async () => {
  let triggers = 0;
  let locked = false;
  let notice = null;
  const res = await captureWithDisplayRetry({
    label: 'the screenshot',
    trigger: async () => {
      triggers += 1;
      notice = "The screenshot couldn't be taken: Current display surface not available for capture";
      locked = true;
    },
    isCaptured: () => false,
    getNotice: async () => notice,
    dismissNotice: async () => { notice = null; },
    isScreenLocked: () => locked,
    sleep: async () => {},
    timeoutMs: 200,
    pollMs: 1,
    retryDelayMs: 500,
  });
  assert.deepEqual(res, { status: 'skip', reason: DISPLAY_SURFACE_SKIP_REASON, attempts: 2 });
  assert.equal(triggers, 1);
});

test('captureWithDisplayRetry throws loudly on real non-display-surface capture errors (never masked)', async () => {
  let triggers = 0;
  await assert.rejects(
    () =>
      captureWithDisplayRetry({
        label: 'the screenshot',
        trigger: async () => { triggers += 1; },
        isCaptured: () => false,
        getNotice: async () => "The screenshot couldn't be taken: permission denied",
        dismissNotice: async () => {},
        isScreenLocked: () => false,
        sleep: async () => {},
        timeoutMs: 200,
        pollMs: 1,
        retryDelayMs: 500,
      }),
    /the screenshot failed; the app says: The screenshot couldn't be taken: permission denied/,
  );
  assert.equal(triggers, 1, 'must not retry or skip real errors');
});

test('captureWithDisplayRetry throws on unexplained timeout when screen is unlocked', async () => {
  let triggers = 0;
  await assert.rejects(
    () =>
      captureWithDisplayRetry({
        label: 'the screenshot',
        trigger: async () => { triggers += 1; },
        isCaptured: () => false,
        getNotice: async () => null,
        dismissNotice: async () => {},
        isScreenLocked: () => false,
        sleep: async () => new Promise((r) => setTimeout(r, 1)),
        timeoutMs: 10,
        pollMs: 2,
        retryDelayMs: 5,
      }),
    /timed out waiting for the screenshot; the app says: null/,
  );
  assert.equal(triggers, 1);
});
