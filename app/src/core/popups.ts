// Popup window option hardening and origin title formatting (pure: no Electron, no Node).

export type WorkArea = { x: number; y: number; width: number; height: number };

export type SafePopupOptions = {
  width: number;
  height: number;
  x?: number;
  y?: number;
  frame: true;
  alwaysOnTop: false;
  transparent: false;
  fullscreen: false;
  fullscreenable: false;
  kiosk: false;
  skipTaskbar: false;
  resizable: true;
  movable: true;
  autoHideMenuBar: false;
};

const MIN_W = 240;
const MIN_H = 200;
const DEFAULT_W = 540;
const DEFAULT_H = 680;

function finiteInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

// Builds BrowserWindow popup options strictly from an allowlist: clamps dimensions and position to
// the display work area and forces standard framed, non-always-on-top window chrome so pages can
// never spawn frameless or always-on-top spoofing overlays.
export function sanitizePopupOptions(raw: Record<string, unknown>, workArea: WorkArea): SafePopupOptions {
  const maxW = Math.max(MIN_W, Math.round(workArea.width));
  const maxH = Math.max(MIN_H, Math.round(workArea.height));
  const reqW = finiteInt(raw.width) ?? DEFAULT_W;
  const reqH = finiteInt(raw.height) ?? DEFAULT_H;
  const width = Math.min(maxW, Math.max(MIN_W, reqW));
  const height = Math.min(maxH, Math.max(MIN_H, reqH));

  const out: SafePopupOptions = {
    width,
    height,
    frame: true,
    alwaysOnTop: false,
    transparent: false,
    fullscreen: false,
    fullscreenable: false,
    kiosk: false,
    skipTaskbar: false,
    resizable: true,
    movable: true,
    autoHideMenuBar: false,
  };

  const reqX = finiteInt(raw.x);
  const reqY = finiteInt(raw.y);
  if (reqX !== null) {
    out.x = Math.min(workArea.x + maxW - width, Math.max(workArea.x, reqX));
  }
  if (reqY !== null) {
    out.y = Math.min(workArea.y + maxH - height, Math.max(workArea.y, reqY));
  }
  return out;
}

// Always surfaces the popup real origin in its title bar so a site cannot spoof another site.
export function formatPopupTitle(url: string, pageTitle?: string): string {
  let origin = "about:blank";
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") origin = u.origin;
  } catch {}
  const cleanTitle = (pageTitle ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
  if (!cleanTitle || cleanTitle === origin || cleanTitle === url) return origin;
  return `${origin} — ${cleanTitle}`;
}
