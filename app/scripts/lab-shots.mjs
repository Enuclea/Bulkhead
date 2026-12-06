// Dev-only screenshot renderer for the Phase 3A-1 Theme Lab.
// Uses Electron (already a devDependency; zero new deps) to render dist-lab/ pages at DPR 2
// via capturePage() and save high-resolution PNGs to gitignored app/lab/shots/.
//
// Usage:
//   node scripts/lab-shots.mjs [output-dir]

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const selfFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(selfFile), '..');
const distLab = path.join(root, 'dist-lab');

// When invoked via `node scripts/lab-shots.mjs`, ensure dist-lab/ is freshly built and re-exec in Electron.
if (!process.versions.electron) {
  if (!fs.existsSync(path.join(distLab, 'index.html')) || !fs.existsSync(path.join(distLab, 'shell.js'))) {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'build.mjs'), '--lab'], { cwd: root, stdio: 'inherit' });
  }
  const { default: electronPath } = await import('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(electronPath, [selfFile, ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
    env,
  });
  process.exit(res.status ?? 1);
}

// Running inside Electron main process.
const { app, BrowserWindow, screen } = await import('electron');

const TARGET_DPR = 2;
const userArg = process.argv.slice(2).find((a) => !a.startsWith('-'));
const outDir = path.resolve(root, userArg ?? path.join('lab', 'shots'));
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-lab-shots-'));

app.setPath('userData', tmpUserData);
app.commandLine.appendSwitch('force-device-scale-factor', String(TARGET_DPR));
app.on('window-all-closed', (e) => e.preventDefault());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout after ${ms}ms (${label})`)), ms)),
  ]);

function pngDimensions(buf) {
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') return { width: 0, height: 0 };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const SHOTS = [
  {
    name: 'hero-triptych.png',
    file: 'index.html',
    query: '?hero=1',
    width: 1600,
    height: 410,
    expectFrames: 3,
  },
  {
    name: 'theme-slate.png',
    file: 'shell.html',
    query: '?theme=slate',
    width: 1440,
    height: 900,
    expectFrames: 0,
  },
  {
    name: 'theme-graphite.png',
    file: 'shell.html',
    query: '?theme=graphite',
    width: 1440,
    height: 900,
    expectFrames: 0,
  },
  {
    name: 'theme-paper.png',
    file: 'shell.html',
    query: '?theme=paper',
    width: 1440,
    height: 900,
    expectFrames: 0,
  },
  {
    name: 'comparison-sheet.png',
    file: 'index.html',
    query: '',
    width: 1600,
    height: 1220,
    expectFrames: 3,
    autoHeight: true,
  },
  {
    name: 'palette-sheet.png',
    file: 'index.html',
    query: '?palette=1',
    width: 1600,
    height: 780,
    expectFrames: 0,
    autoHeight: true,
  },
];

async function waitForReady(win, expectFrames, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ok = await win.webContents.executeJavaScript(
      `(() => {
        const expected = ${expectFrames};
        if (expected > 0) {
          const ready = Number(document.documentElement.dataset.labReadyCount || '0');
          if (ready < expected) return false;
          const frames = [...document.querySelectorAll('iframe')];
          if (frames.length < expected) return false;
          return frames.every((f) => {
            try { return Boolean(f.contentDocument && f.contentDocument.querySelector('.win')); }
            catch { return true; }
          });
        }
        return Boolean(document.querySelector('.win') || document.querySelector('#palette-body tr'));
      })()`,
    );
    if (ok) return;
    await sleep(50);
  }
  const diag = await win.webContents.executeJavaScript(
    `({ ready: document.documentElement.dataset.labReadyCount || null, hasWin: Boolean(document.querySelector('.win')), rows: document.querySelectorAll('#palette-body tr').length, frames: document.querySelectorAll('iframe').length })`,
  );
  throw new Error(`readiness timeout for ${label}: ${JSON.stringify(diag)}`);
}

async function captureOne(spec, zoomFactor) {
  const winW = Math.round(spec.width * zoomFactor);
  const winH = Math.round(spec.height * zoomFactor);
  const win = new BrowserWindow({
    width: winW,
    height: winH,
    show: false,
    paintWhenInitiallyHidden: true,
    useContentSize: true,
    backgroundColor: '#0b0d10',
    webPreferences: {
      zoomFactor,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.webContents.on('console-message', (e) => {
    if (e.level === 'error') console.error(`[${spec.name} console]`, e.message);
  });

  try {
    const url = `${pathToFileURL(path.join(distLab, spec.file)).href}${spec.query}`;
    await withTimeout(win.loadURL(url), 15_000, `loadURL ${spec.name}`);
    if (zoomFactor !== 1) win.webContents.setZoomFactor(zoomFactor);
    await waitForReady(win, spec.expectFrames, spec.name);

    if (spec.autoHeight) {
      const docHeight = await win.webContents.executeJavaScript(
        'Math.ceil(document.documentElement.scrollHeight)',
      );
      if (docHeight > 0 && docHeight !== spec.height) {
        const clampedCssH = Math.min(docHeight, 2200);
        win.setContentSize(winW, Math.round(clampedCssH * zoomFactor));
        await sleep(250);
      }
    }

    await sleep(250);
    const img = await withTimeout(win.webContents.capturePage(), 15_000, `capturePage ${spec.name}`);
    const png = img.toPNG();
    const px = pngDimensions(png);
    const minWidth = spec.width * TARGET_DPR;
    if (png.length < 4096 || px.width < minWidth || px.height < 200) {
      throw new Error(`captured image for ${spec.name} failed DPR-${TARGET_DPR} check (${px.width}x${px.height}, ${png.length} bytes)`);
    }
    const dest = path.join(outDir, spec.name);
    fs.writeFileSync(dest, png);
    console.log(`saved ${path.relative(root, dest)} (${px.width}x${px.height} px, ${(png.length / 1024).toFixed(1)} KB)`);
  } finally {
    win.destroy();
  }
}

// Never top-level await app.whenReady() in an Electron ESM entry script (deadlocks startup).
app.whenReady().then(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const displayScale = screen.getPrimaryDisplay().scaleFactor || 1;
  // On a 1x headless display, scale window + zoomFactor so capturePage() produces true DPR 2 pixels.
  const zoomFactor = displayScale >= TARGET_DPR ? 1 : TARGET_DPR / displayScale;
  let exitCode = 0;
  try {
    for (const spec of SHOTS) {
      await captureOne(spec, zoomFactor);
    }
  } catch (err) {
    console.error(err);
    exitCode = 1;
  } finally {
    fs.rmSync(tmpUserData, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
