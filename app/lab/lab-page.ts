// Controller for app/lab/index.html:
// - Applies ?hero=1 (no lab chrome) or ?palette=1 query modes
// - Keeps every 1440x900 shell iframe proportionally scaled to its grid slot
// - Renders the 12-swatch OKLCH palette sheet with real core/tone.ts tones() & contrast()

import { contrast, tones } from '../src/core/tone.ts';
import { CANDIDATE_PALETTE, LAB_THEMES, candidateTileTones } from './fixture.ts';

const params = new URLSearchParams(window.location.search);
if (params.get('hero') === '1') {
  document.documentElement.dataset.hero = '1';
}
if (params.get('palette') === '1') {
  document.documentElement.dataset.palette = '1';
}

function updateFrameScales(): void {
  const boxes = document.querySelectorAll<HTMLElement>('[data-frame-box]');
  for (const box of boxes) {
    const w = box.getBoundingClientRect().width;
    if (w > 0) {
      box.style.setProperty('--frame-scale', String(w / 1440));
    }
  }
}

function renderTokenChips(): void {
  for (const th of LAB_THEMES) {
    const host = document.querySelector<HTMLElement>(`[data-tokens="${th.id}"]`);
    if (!host) continue;
    host.textContent = '';
    const entries: [string, string][] = [
      ['chrome', th.chrome],
      ['rail', th.rail],
      ['web', th.web],
      ['fg', th.fg],
      ['muted', th.muted],
    ];
    for (const [label, hex] of entries) {
      const chip = document.createElement('span');
      chip.className = 'tok-chip';
      const dot = document.createElement('span');
      dot.className = 'tok-dot';
      dot.style.setProperty('--sw', hex);
      const txt = document.createElement('span');
      txt.textContent = `${label} ${hex}`;
      chip.append(dot, txt);
      host.append(chip);
    }
  }
}

function renderPaletteSheet(): void {
  const tbody = document.getElementById('palette-body');
  if (!tbody) return;
  tbody.textContent = '';

  for (const entry of CANDIDATE_PALETTE) {
    const tr = document.createElement('tr');

    const tdSwatch = document.createElement('td');
    const idBox = document.createElement('div');
    idBox.className = 'swatch-id';
    const swChip = document.createElement('span');
    swChip.className = 'swatch-chip';
    swChip.style.setProperty('--sw', entry.hex);
    const swText = document.createElement('div');
    swText.className = 'swatch-text';
    const swStrong = document.createElement('strong');
    swStrong.textContent = `${entry.name} · ${entry.hue}°`;
    const swCode = document.createElement('code');
    swCode.textContent = `${entry.hex} · ${entry.oklch}`;
    swText.append(swStrong, swCode);
    idBox.append(swChip, swText);
    tdSwatch.append(idBox);
    tr.append(tdSwatch);

    for (const th of LAB_THEMES) {
      const td = document.createElement('td');
      const t = tones(entry.hex, th.scheme);
      const tile = candidateTileTones(entry.hex, th.scheme);
      const cr = contrast(tile.tileInk, tile.tile);
      const isLight = th.scheme === 'light';

      const cell = document.createElement('div');
      cell.className = 'theme-cell';
      cell.style.setProperty('--cell-bg', th.chrome);
      cell.style.setProperty('--cell-fg', th.fg);
      cell.style.setProperty('--cell-muted', th.muted);
      cell.style.setProperty('--cell-hair', isLight ? 'rgb(23 32 42 / .12)' : 'rgb(226 232 236 / .10)');
      cell.style.setProperty('--pill-bg', isLight ? 'rgb(23 32 42 / .04)' : 'rgb(255 255 255 / .04)');
      cell.style.setProperty('--cr-fg', isLight ? '#146c43' : '#63d6a0');

      const preview = document.createElement('span');
      preview.className = 'preview-tile';
      preview.textContent = entry.name.slice(0, 2).toUpperCase();
      preview.style.setProperty('--sw', entry.hex);
      preview.style.setProperty('--tile-bg', tile.tile);
      preview.style.setProperty('--tile-ink', tile.tileInk);
      preview.style.setProperty(
        '--tile-sheen',
        isLight
          ? 'linear-gradient(180deg, rgb(255 255 255 / .55), transparent 55%)'
          : 'linear-gradient(180deg, rgb(255 255 255 / .08), transparent 55%)',
      );

      const strips = document.createElement('div');
      strips.className = 'tone-strips';
      const toneItems: [string, string][] = [
        ['rt', t.railTop],
        ['rb', t.railBottom],
        ['bd', t.band],
        ['in', t.ink],
      ];
      for (const [key, hex] of toneItems) {
        const pill = document.createElement('span');
        pill.className = 'tone-pill';
        const dot = document.createElement('i');
        dot.style.setProperty('--sw', hex);
        const label = document.createElement('span');
        label.textContent = `${key} ${hex}`;
        pill.append(dot, label);
        strips.append(pill);
      }

      const badge = document.createElement('span');
      badge.className = 'cr-badge';
      badge.textContent = `${cr.toFixed(1)}:1`;

      cell.append(preview, strips, badge);
      td.append(cell);
      tr.append(td);
    }

    tbody.append(tr);
  }
}

function wireRailModeToggle(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('button[data-rail]');
  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.rail === 'tiles' ? 'tiles' : 'list';
      for (const b of buttons) b.setAttribute('aria-pressed', String(b === btn));
      const frames = document.querySelectorAll<HTMLIFrameElement>('iframe[data-theme-frame]');
      for (const frame of frames) {
        frame.contentWindow?.postMessage({ type: 'lab:rail-mode', mode }, '*');
      }
    });
  }
}

renderTokenChips();
renderPaletteSheet();
wireRailModeToggle();
updateFrameScales();

const ro = new ResizeObserver(updateFrameScales);
ro.observe(document.documentElement);
window.addEventListener('resize', updateFrameScales);

// Track iframe readiness for automated screenshot capture.
const readyThemes = new Set<string>();
window.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as { type?: string; theme?: string } | null;
  if (msg?.type === 'lab:ready' && typeof msg.theme === 'string') {
    readyThemes.add(msg.theme);
    document.documentElement.dataset.labReadyCount = String(readyThemes.size);
  }
});
