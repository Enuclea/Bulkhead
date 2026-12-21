// Unit tests for initial BrowserWindow bounds resolution and display work-area clamping.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  resolveInitialWindowBounds,
} from '../../src/core/window-bounds.ts';

test('fresh launch keeps default 1360x900 when primary workArea is large enough', () => {
  const workArea = { x: 0, y: 25, width: 1728, height: 1050 };
  const b = resolveInitialWindowBounds(undefined, [{ bounds: { x: 0, y: 0, width: 1728, height: 1117 }, workArea }], workArea);
  assert.deepEqual(b, { width: DEFAULT_WINDOW_SIZE.width, height: DEFAULT_WINDOW_SIZE.height });
});

test('fresh launch clamps oversized default window to smaller display workArea (e.g. 1024x684)', () => {
  const workArea = { x: 0, y: 25, width: 1024, height: 684 };
  const b = resolveInitialWindowBounds(undefined, [{ bounds: { x: 0, y: 0, width: 1024, height: 768 }, workArea }], workArea);
  assert.deepEqual(b, { width: 1024, height: 684 });
});

test('clamping never shrinks below BrowserWindow minimum dimensions (760x480)', () => {
  const tiny = { x: 0, y: 0, width: 640, height: 400 };
  const b = resolveInitialWindowBounds(undefined, [{ bounds: tiny, workArea: tiny }], tiny);
  assert.deepEqual(b, { width: MIN_WINDOW_SIZE.width, height: MIN_WINDOW_SIZE.height });
});

test('saved bounds on a still-connected display keep position and clamp to that display workArea', () => {
  const primary = { bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 820 } };
  const secondary = { bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: { x: 1440, y: 25, width: 1920, height: 1055 } };
  const kept = resolveInitialWindowBounds({ x: 1500, y: 80, width: 1600, height: 950 }, [primary, secondary], primary.workArea);
  assert.deepEqual(kept, { x: 1500, y: 80, width: 1600, height: 950 });

  const clamped = resolveInitialWindowBounds({ x: 100, y: 40, width: 1600, height: 950 }, [primary, secondary], primary.workArea);
  assert.deepEqual(clamped, { x: 100, y: 40, width: 1440, height: 820 });
});

test('saved bounds on an unplugged monitor drop x/y and clamp to primary workArea', () => {
  const primary = { bounds: { x: 0, y: 0, width: 1024, height: 768 }, workArea: { x: 0, y: 25, width: 1024, height: 684 } };
  const b = resolveInitialWindowBounds({ x: 2000, y: 100, width: 1400, height: 900 }, [primary], primary.workArea);
  assert.deepEqual(b, { width: 1024, height: 684 });
});

test('invalid saved dimensions fall back to clamped default size', () => {
  const workArea = { x: 0, y: 25, width: 1200, height: 750 };
  const b = resolveInitialWindowBounds({ x: 10, y: 10, width: 200, height: 200 }, [], workArea);
  assert.deepEqual(b, { width: 1200, height: 750 });
});
