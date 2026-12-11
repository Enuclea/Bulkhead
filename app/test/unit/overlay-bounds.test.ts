// Unit tests for floating overlay bounds & clamping math.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeOverlayBounds, computeOverlayLimits, shouldShowOverlay } from '../../src/core/overlay-bounds.ts';

test('overlay anchors in the upper-right of the stage area with tight bounds', () => {
  const win = { width: 1360, height: 900 };
  const stage = { x: 214, y: 120, width: 800, height: 760 };
  const b = computeOverlayBounds(win, stage, { width: 340, height: 92 });
  assert.equal(b.width, 340);
  assert.equal(b.height, 92);
  // Right edge sits 12px inside stage right (214 + 800 - 12 = 1002 -> x = 662)
  assert.equal(b.x, 662);
  // Top edge sits 10px below stage top (120 + 10 = 130)
  assert.equal(b.y, 130);
});

test('overlay shifts left cleanly when Companion panel narrows the stage, and clamps on short/narrow windows', () => {
  const win = { width: 760, height: 480 };
  const stage = { x: 214, y: 118, width: 280, height: 350 };
  const lim = computeOverlayLimits(win, stage);
  assert.ok(lim.maxWidth <= 260, `maxWidth ${lim.maxWidth} should respect narrow stage`);
  assert.ok(lim.maxHeight <= Math.round(350 * 0.78), `maxHeight ${lim.maxHeight} should cap at 78% of stage height`);

  const b = computeOverlayBounds(win, stage, { width: 900, height: 900 });
  assert.ok(b.x >= 8 && b.x + b.width <= win.width - 8, 'clamped horizontally inside window');
  assert.ok(b.y >= 8 && b.y + b.height <= win.height - 8, 'clamped vertically inside window');
  assert.ok(b.height <= lim.maxHeight, 'height capped to enable internal scroll');
});

test('overlay falls back cleanly when stage rect is unavailable', () => {
  const b = computeOverlayBounds({ width: 1000, height: 700 }, null, { width: 320, height: 80 });
  assert.equal(b.width, 320);
  assert.equal(b.height, 80);
  assert.equal(b.x, 1000 - 12 - 320);
  assert.equal(b.y, 88);
});

test('shouldShowOverlay hides the floating overlay whenever any full-stage cover is active', () => {
  assert.equal(shouldShowOverlay({ notice: null, sitePrompts: [] }), false);
  assert.equal(shouldShowOverlay({ notice: 'Saved screenshot', sitePrompts: [] }), true);
  assert.equal(shouldShowOverlay({ notice: null, sitePrompts: [{ site: 'a.test' }] }), true);

  for (const cover of ['switcher', 'region', 'markup', 'look', 'importMigrate'] as const) {
    assert.equal(
      shouldShowOverlay({
        notice: 'Saved screenshot',
        sitePrompts: [{ site: 'a.test' }],
        [cover]: { active: true },
      }),
      false,
      `overlay must hide while ${cover} cover is active`,
    );
  }
});
