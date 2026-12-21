// Initial BrowserWindow bounds resolution with display work-area clamping.
// Keeps initial window dimensions within the target display's visible workArea so macOS
// does not asynchronously shrink an oversized window after first layout (which would cause
// a visible resize flash and cross narrow-width responsive breakpoints mid-startup).

export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayGeometry {
  bounds: DisplayRect;
  workArea?: DisplayRect;
}

export interface SavedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export interface WindowBoundsResult {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export const DEFAULT_WINDOW_SIZE = { width: 1360, height: 900 } as const;
export const MIN_WINDOW_SIZE = { width: 760, height: 480 } as const;

function clampToWorkArea(
  width: number,
  height: number,
  workArea?: DisplayRect,
): { width: number; height: number } {
  const w = Math.max(MIN_WINDOW_SIZE.width, Math.round(width));
  const h = Math.max(MIN_WINDOW_SIZE.height, Math.round(height));
  if (!workArea || !(workArea.width > 0) || !(workArea.height > 0)) {
    return { width: w, height: h };
  }
  return {
    width: Math.min(w, Math.max(MIN_WINDOW_SIZE.width, Math.floor(workArea.width))),
    height: Math.min(h, Math.max(MIN_WINDOW_SIZE.height, Math.floor(workArea.height))),
  };
}

export function resolveInitialWindowBounds(
  saved: SavedWindowBounds | undefined,
  displays: readonly DisplayGeometry[],
  primaryWorkArea?: DisplayRect,
): WindowBoundsResult {
  if (!saved || !(saved.width >= 400) || !(saved.height >= 300)) {
    return clampToWorkArea(DEFAULT_WINDOW_SIZE.width, DEFAULT_WINDOW_SIZE.height, primaryWorkArea);
  }
  if (saved.x === undefined || saved.y === undefined) {
    return clampToWorkArea(saved.width, saved.height, primaryWorkArea);
  }
  // Only where a display still is: an unplugged monitor mustn't leave the window off screen.
  const matched = displays.find(
    (d) =>
      saved.x! < d.bounds.x + d.bounds.width - 80 &&
      saved.x! + saved.width > d.bounds.x + 80 &&
      saved.y! >= d.bounds.y - 10 &&
      saved.y! < d.bounds.y + d.bounds.height - 80,
  );
  if (matched) {
    const fitted = clampToWorkArea(saved.width, saved.height, matched.workArea ?? primaryWorkArea);
    return { x: saved.x, y: saved.y, width: fitted.width, height: fitted.height };
  }
  return clampToWorkArea(saved.width, saved.height, primaryWorkArea);
}
