import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPopupTitle, sanitizePopupOptions } from "../../src/core/popups.ts";

const WORK_AREA = { x: 0, y: 25, width: 1440, height: 875 };

test("H1: sanitizePopupOptions strips spoofable BrowserWindow flags and clamps geometry to work area", () => {
  const safe = sanitizePopupOptions(
    {
      width: 5000,
      height: 50,
      x: -500,
      y: 2000,
      frame: false,
      alwaysOnTop: true,
      transparent: true,
      fullscreen: true,
      fullscreenable: true,
      kiosk: true,
      skipTaskbar: true,
      titleBarStyle: "hidden",
      autoHideMenuBar: true,
      webPreferences: { nodeIntegration: true },
    },
    WORK_AREA,
  );
  assert.equal(safe.width, 1440);
  assert.equal(safe.height, 200);
  assert.equal(safe.x, 0);
  assert.equal(safe.y, 25 + 875 - 200);
  assert.equal(safe.frame, true);
  assert.equal(safe.alwaysOnTop, false);
  assert.equal(safe.transparent, false);
  assert.equal(safe.fullscreen, false);
  assert.equal(safe.fullscreenable, false);
  assert.equal(safe.kiosk, false);
  assert.equal(safe.skipTaskbar, false);
  assert.equal(safe.autoHideMenuBar, false);
  assert.equal("webPreferences" in safe, false);
  assert.equal("titleBarStyle" in safe, false);
});

test("H1: formatPopupTitle always surfaces the real origin and prevents title spoofing", () => {
  assert.equal(formatPopupTitle("https://login.microsoftonline.com/common/oauth2", "Sign in"), "https://login.microsoftonline.com — Sign in");
  assert.equal(formatPopupTitle("https://evil.example/fake", "https://login.microsoftonline.com"), "https://evil.example — https://login.microsoftonline.com");
  assert.equal(formatPopupTitle("about:blank", ""), "about:blank");
  assert.equal(formatPopupTitle("https://app.example/a", "Line1\nLine2"), "https://app.example — Line1 Line2");
});
