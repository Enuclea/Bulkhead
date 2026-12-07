// Display-surface retry & skip helper for macOS E2E screenshot checks.
// Keeps real capture failures loud while retrying once (~500 ms) and cleanly skipping when
// macOS reports no active capture surface (display asleep, locked, or covered).

export const DISPLAY_SURFACE_SKIP_REASON =
  'macOS display surface not available for capture (display asleep, locked, or covered)';

const DISPLAY_SURFACE_RE = /current display surface not available for capture/i;
const CAPTURE_FAILED_RE = /^The screenshot couldn't be taken:/;

export function isDisplaySurfaceUnavailable(notice) {
  return typeof notice === 'string' && DISPLAY_SURFACE_RE.test(notice);
}

export function isCaptureFailureNotice(notice) {
  return typeof notice === 'string' && (CAPTURE_FAILED_RE.test(notice) || DISPLAY_SURFACE_RE.test(notice));
}

/**
 * Triggers a screenshot capture and waits for completion.
 * - If macOS reports "Current display surface not available for capture" (or screenLocked flips true),
 *   dismisses the notice, waits retryDelayMs (default 500 ms), and retries once.
 * - If the retry still hits display-surface unavailability (or screenLocked), dismisses the notice
 *   and returns { status: 'skip', reason: DISPLAY_SURFACE_SKIP_REASON, attempts: 2 }.
 * - Any other error or unexplained timeout throws immediately so real bugs are never masked.
 */
export async function captureWithDisplayRetry({
  label,
  trigger,
  isCaptured,
  getNotice,
  dismissNotice,
  isScreenLocked,
  sleep,
  timeoutMs = 8000,
  pollMs = 50,
  retryDelayMs = 500,
}) {
  const waitOnce = async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await isCaptured()) return { ok: true, notice: null, timedOut: false };
      const notice = await getNotice();
      if (isCaptureFailureNotice(notice)) return { ok: false, notice, timedOut: false };
      await sleep(pollMs);
    }
    if (await isCaptured()) return { ok: true, notice: null, timedOut: false };
    return { ok: false, notice: await getNotice(), timedOut: true };
  };

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt === 2 && isScreenLocked()) {
      return { status: 'skip', reason: DISPLAY_SURFACE_SKIP_REASON, attempts: attempt };
    }
    await trigger();
    const res = await waitOnce();
    if (res.ok) return { status: 'ok', attempts: attempt };

    const unavailable = isDisplaySurfaceUnavailable(res.notice) || isScreenLocked();
    if (!unavailable) {
      const base = res.timedOut ? `timed out waiting for ${label}` : `${label} failed`;
      throw new Error(`${base}; the app says: ${res.notice}`);
    }

    await dismissNotice();
    if (attempt === 1) {
      await sleep(retryDelayMs);
      continue;
    }
    return { status: 'skip', reason: DISPLAY_SURFACE_SKIP_REASON, attempts: attempt };
  }
  return { status: 'skip', reason: DISPLAY_SURFACE_SKIP_REASON, attempts: 2 };
}
