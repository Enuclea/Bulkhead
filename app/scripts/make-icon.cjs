// Draws the app icon and writes build/icon.icns. Run it when the icon's design changes; the .icns
// is committed, so a normal build doesn't need this.
//   npx electron scripts/make-icon.cjs
//
// The icon is the rail in miniature: compartments in the space colours, held apart by bulkheads.

const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="hull" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#232c33"/><stop offset="1" stop-color="#0f1418"/></linearGradient>
    <linearGradient id="shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <filter id="drop" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="14" stdDeviation="18" flood-color="#000" flood-opacity=".32"/></filter>
    <clipPath id="body"><rect x="100" y="100" width="824" height="824" rx="186"/></clipPath>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="186" fill="url(#hull)" filter="url(#drop)"/>
  <g clip-path="url(#body)">
    <rect x="196" y="196" width="292" height="292" rx="58" fill="#5e8ff0"/>
    <rect x="536" y="196" width="292" height="292" rx="58" fill="#46b98f"/>
    <rect x="196" y="536" width="292" height="292" rx="58" fill="#e2a84f"/>
    <rect x="536" y="536" width="292" height="292" rx="58" fill="#e27c6b"/>
    <rect x="100" y="100" width="824" height="824" fill="url(#shine)"/>
  </g>
  <rect x="101.500" y="101.500" width="821" height="821" rx="184.500" fill="none" stroke="#fff" stroke-opacity=".10" stroke-width="3"/>
</svg>`;

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, webPreferences: { offscreen: true } });
  await win.loadURL(`data:text/html,${encodeURIComponent(`<body style="margin:0;background:transparent">${SVG}</body>`)}`);
  await new Promise((r) => setTimeout(r, 300));
  const png = (await win.webContents.capturePage()).resize({ width: 1024, height: 1024 }).toPNG();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-icon-'));
  const master = path.join(tmp, 'icon-1024.png');
  fs.writeFileSync(master, png);
  const set = path.join(tmp, 'icon.iconset');
  fs.mkdirSync(set);
  for (const size of [16, 32, 128, 256, 512]) {
    execFileSync('sips', ['-z', String(size), String(size), master, '--out', path.join(set, `icon_${size}x${size}.png`)], { stdio: 'ignore' });
    execFileSync('sips', ['-z', String(size * 2), String(size * 2), master, '--out', path.join(set, `icon_${size}x${size}@2x.png`)], { stdio: 'ignore' });
  }
  const out = path.join(__dirname, '..', 'build');
  fs.mkdirSync(out, { recursive: true });
  execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(out, 'icon.icns')]);
  fs.copyFileSync(path.join(set, 'icon_256x256.png'), path.join(out, 'icon.png'));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`wrote ${path.join(out, 'icon.icns')}`);
  app.exit(0);
});
