// Dedicated transparent topmost WebContentsView overlay for floating notices, screenshot bars,
// and bot site-access prompts. Renders strictly above native Stage & Companion WebContentsViews
// with zero layout shift and zero hit-test area when hidden.

import { WebContentsView, type BrowserWindow, type WebContents } from 'electron';
import type { ShellState } from '../browser/shell-state.ts';
import type { Rect } from '../engine/engine.ts';
import { computeOverlayBounds, computeOverlayLimits, type OverlaySize } from '../core/overlay-bounds.ts';

export type OverlayInfo = {
  attached: boolean;
  visible: boolean;
  bounds: Rect | null;
  zIndex: number;
  childCount: number;
  topmost: boolean;
};

export class OverlayController {
  readonly view: WebContentsView;
  readonly webContents: WebContents;
  private readonly getWindow: () => BrowserWindow | null;
  private attached = false;
  private visible = false;
  private ready = false;
  private stageRect: Rect | null = null;
  private measured: OverlaySize | null = null;
  private lastBounds: Rect | null = null;
  private lastState: ShellState | null = null;

  constructor(opts: { window: () => BrowserWindow | null; preload: string; htmlFile: string }) {
    this.getWindow = opts.window;
    this.view = new WebContentsView({
      webPreferences: {
        preload: opts.preload,
        sandbox: true,
        contextIsolation: true,
        spellcheck: false,
      },
    });
    this.view.setBackgroundColor('#00000000');
    this.webContents = this.view.webContents;
    // Overlay is our own chrome alone: never navigates, never opens windows.
    this.webContents.on('will-navigate', (e) => e.preventDefault());
    this.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    void this.webContents.loadFile(opts.htmlFile, { search: '?overlay=1' }).catch(() => {});
  }

  private winSize(): { width: number; height: number } {
    const win = this.getWindow();
    if (!win || win.isDestroyed()) return { width: 1200, height: 800 };
    const b = win.getContentBounds();
    return { width: b.width, height: b.height };
  }

  private sendLimits(): void {
    if (!this.ready || this.webContents.isDestroyed()) return;
    const limits = computeOverlayLimits(this.winSize(), this.stageRect);
    this.webContents.send('overlay:limits', { maxWidth: limits.maxWidth, maxHeight: limits.maxHeight });
  }

  private applyBounds(): void {
    const win = this.getWindow();
    if (!win || win.isDestroyed() || this.webContents.isDestroyed() || !this.visible) return;
    const next = computeOverlayBounds(this.winSize(), this.stageRect, this.measured);
    if (
      this.lastBounds &&
      this.lastBounds.x === next.x &&
      this.lastBounds.y === next.y &&
      this.lastBounds.width === next.width &&
      this.lastBounds.height === next.height
    ) {
      return;
    }
    this.lastBounds = next;
    this.view.setBounds(next);
  }

  markReady(): void {
    this.ready = true;
    this.sendLimits();
    if (this.lastState && !this.webContents.isDestroyed()) {
      this.webContents.send('shell:state', this.lastState);
    }
  }

  setStageRect(rect: Rect | null): void {
    this.stageRect = rect;
    this.sendLimits();
    if (this.visible) {
      this.applyBounds();
      this.raise();
    }
  }

  onWindowResize(): void {
    this.sendLimits();
    if (this.visible) {
      this.applyBounds();
      this.raise();
    }
  }

  setMeasuredSize(size: OverlaySize): void {
    if (!Number.isFinite(size.width) || !Number.isFinite(size.height)) return;
    if (size.width <= 0 || size.height <= 0) return;
    this.measured = { width: size.width, height: size.height };
    if (this.visible) {
      this.applyBounds();
      this.raise();
    }
  }

  sync(s: ShellState): void {
    this.lastState = s;
    const want = Boolean((s.notice || s.sitePrompts.length > 0) && !s.region);
    if (this.ready && !this.webContents.isDestroyed()) {
      this.sendLimits();
      this.webContents.send('shell:state', s);
    }
    if (!want) {
      this.hide();
      return;
    }
    this.visible = true;
    this.raise();
    this.applyBounds();
  }

  // Ensures the overlay stays strictly at the topmost z-order of win.contentView whenever visible,
  // without ever stealing keyboard focus from the active page or address bar.
  raise(): void {
    if (!this.visible) return;
    const win = this.getWindow();
    if (!win || win.isDestroyed() || this.webContents.isDestroyed()) return;
    const kids = win.contentView.children;
    if (!this.attached || kids[kids.length - 1] !== this.view) {
      win.contentView.addChildView(this.view);
      this.attached = true;
    }
  }

  hide(): void {
    this.visible = false;
    this.measured = null;
    this.lastBounds = null;
    if (!this.attached) return;
    this.attached = false;
    const win = this.getWindow();
    if (win && !win.isDestroyed()) {
      try {
        win.contentView.removeChildView(this.view);
      } catch {}
    }
  }

  info(): OverlayInfo {
    const win = this.getWindow();
    const kids = win && !win.isDestroyed() ? win.contentView.children : [];
    const zIndex = kids.indexOf(this.view);
    const bounds = this.attached && !this.webContents.isDestroyed() ? this.view.getBounds() : null;
    return {
      attached: this.attached,
      visible: this.visible,
      bounds: bounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : null,
      zIndex,
      childCount: kids.length,
      topmost: this.attached && zIndex >= 0 && zIndex === kids.length - 1,
    };
  }

  destroy(): void {
    this.hide();
    if (!this.webContents.isDestroyed()) {
      try {
        this.webContents.close();
      } catch {}
    }
  }
}
