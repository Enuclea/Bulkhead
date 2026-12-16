// Pure geometry math for the native floating overlay WebContentsView (notices & site prompts).
// Tightly sizes and anchors the overlay in the upper-right over the Stage area (just below the
// tab strip) while clamping strictly inside the window so clicks everywhere else pass through.
// No Electron, no Node.

import type { Rect } from '../engine/engine.ts';

export type WindowSize = { width: number; height: number };
export type OverlaySize = { width: number; height: number };
export type OverlayVisibilityInput = {
  notice?: string | null;
  sitePrompts?: readonly unknown[] | null;
  switcher?: unknown;
  region?: unknown;
  markup?: unknown;
  look?: unknown;
  importMigrate?: unknown;
  linkPicker?: unknown;
  settings?: unknown;
};
export type OverlayLimits = {
  maxWidth: number;
  maxHeight: number;
  anchorRight: number;
  anchorTop: number;
};

// Floating overlay is shown only when there is a notice or site prompt AND no full-stage shell
// cover (switcher, region capture, Mark Up editor, Look panel, Import & Migrate, Space Picker,
// Settings) is active.
export function shouldShowOverlay(s: OverlayVisibilityInput): boolean {
  const hasContent = Boolean(s.notice || (s.sitePrompts && s.sitePrompts.length > 0));
  if (!hasContent) return false;
  if (s.switcher || s.region || s.markup || s.look || s.importMigrate || s.linkPicker || s.settings) return false;
  return true;
}

const EDGE_MARGIN = 8;
const STAGE_RIGHT_INSET = 12;
const STAGE_TOP_INSET = 10;
const FALLBACK_TOP = 88;
const MAX_CARD_WIDTH = 468;
const MIN_MAX_WIDTH = 240;
const MIN_WIDTH = 160;
const MIN_HEIGHT = 48;
const DEFAULT_WIDTH = 420;
const DEFAULT_HEIGHT = 112;

export function computeOverlayLimits(win: WindowSize, stage: Rect | null): OverlayLimits {
  const winW = Math.max(0, Math.round(win.width));
  const winH = Math.max(0, Math.round(win.height));
  const hasStage = Boolean(stage && stage.width > 40 && stage.height > 40);

  const anchorRight = hasStage
    ? Math.min(winW - EDGE_MARGIN, Math.round(stage!.x + stage!.width - STAGE_RIGHT_INSET))
    : Math.max(EDGE_MARGIN, winW - STAGE_RIGHT_INSET);

  const anchorTop = hasStage
    ? Math.max(EDGE_MARGIN, Math.round(stage!.y + STAGE_TOP_INSET))
    : Math.min(Math.max(EDGE_MARGIN, FALLBACK_TOP), Math.max(EDGE_MARGIN, winH - MIN_HEIGHT - EDGE_MARGIN));

  const availW = hasStage ? Math.round(stage!.width - STAGE_RIGHT_INSET * 2) : winW - EDGE_MARGIN * 2;
  const maxWidth = Math.max(
    Math.min(MIN_MAX_WIDTH, Math.max(MIN_WIDTH, winW - EDGE_MARGIN * 2)),
    Math.min(MAX_CARD_WIDTH, availW, Math.max(MIN_WIDTH, winW - EDGE_MARGIN * 2)),
  );

  const belowTop = Math.max(MIN_HEIGHT, winH - anchorTop - EDGE_MARGIN);
  const stageCap = hasStage ? Math.max(MIN_HEIGHT, Math.round(stage!.height * 0.78)) : belowTop;
  const maxHeight = Math.max(MIN_HEIGHT, Math.min(belowTop, stageCap));

  return { maxWidth, maxHeight, anchorRight, anchorTop };
}

export function computeOverlayBounds(win: WindowSize, stage: Rect | null, measured: OverlaySize | null): Rect {
  const winW = Math.max(0, Math.round(win.width));
  const winH = Math.max(0, Math.round(win.height));
  const limits = computeOverlayLimits({ width: winW, height: winH }, stage);

  const rawW = measured && measured.width > 0 ? Math.ceil(measured.width) : DEFAULT_WIDTH;
  const rawH = measured && measured.height > 0 ? Math.ceil(measured.height) : DEFAULT_HEIGHT;

  const width = Math.max(1, Math.min(limits.maxWidth, Math.max(MIN_WIDTH, rawW), Math.max(1, winW - EDGE_MARGIN * 2)));
  const height = Math.max(1, Math.min(limits.maxHeight, Math.max(MIN_HEIGHT, rawH), Math.max(1, winH - EDGE_MARGIN * 2)));

  const x = Math.max(EDGE_MARGIN, Math.min(Math.max(EDGE_MARGIN, winW - width - EDGE_MARGIN), limits.anchorRight - width));
  const y = Math.max(EDGE_MARGIN, Math.min(Math.max(EDGE_MARGIN, winH - height - EDGE_MARGIN), limits.anchorTop));

  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}
