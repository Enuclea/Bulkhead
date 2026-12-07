// Main-process custom raster icon importer & resolver for Spaces and Apps.
// - Never exposes raw filesystem paths to the renderer or agents.
// - Accepts PNG and JPEG only (no SVG), refuses symlinks/FIFOs/non-regular files, enforces 5 MB
//   max file size before reading, probes PNG IHDR / JPEG SOF dimensions and enforces <= 8192x8192
//   BEFORE nativeImage decodes pixels (blocking decompression bombs), center-crops and resizes to
//   128x128 PNG (stripping EXIF/metadata), writes atomically (0600) into <configDir>/icons (0700),
//   and resolves valid image:<16hex>.png refs to data:image/png;base64,... URIs for ShellState.

import { dialog, nativeImage, type BrowserWindow } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_ICON_EXTENSIONS,
  ICON_PNG_SIZE,
  MAX_ICON_DIMENSION,
  MAX_ICON_FILE_BYTES,
  imageIconFilename,
  probeRasterDimensions,
} from '../core/icon.ts';

const ALLOWED_EXT_SET = new Set<string>(ALLOWED_ICON_EXTENSIONS);
const MAX_RESOLVED_PNG_BYTES = 512 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type IconImportResult = { ref: string; file: string } | { error: string };

export function importIconFile(filePath: string, iconsDir: string): IconImportResult {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (!ALLOWED_EXT_SET.has(ext)) {
    return { error: `Unsupported icon image format (.${ext || 'unknown'}). Choose a PNG or JPEG image.` };
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return { error: "That image file couldn't be read." };
  }
  if (!stat.isFile() || stat.size <= 0) {
    return { error: 'That image file is empty, a symlink, or not a regular file.' };
  }
  if (stat.size > MAX_ICON_FILE_BYTES) {
    return { error: 'Icon image is too large (maximum 5 MB).' };
  }
  let raw: Buffer;
  try {
    raw = fs.readFileSync(filePath);
  } catch {
    return { error: "That image file couldn't be read." };
  }
  if (raw.length > MAX_ICON_FILE_BYTES) {
    return { error: 'Icon image is too large (maximum 5 MB).' };
  }

  // Probe header dimensions before calling nativeImage so decompression bombs (e.g. 20000x20000 PNG)
  // are rejected with zero bitmap allocation.
  const dims = probeRasterDimensions(raw);
  if (!dims) {
    return { error: "That file isn't a valid PNG or JPEG image." };
  }
  if (dims.width > MAX_ICON_DIMENSION || dims.height > MAX_ICON_DIMENSION) {
    return { error: `Icon image dimensions are too large (maximum ${MAX_ICON_DIMENSION}×${MAX_ICON_DIMENSION} pixels).` };
  }

  const img = nativeImage.createFromBuffer(raw);
  const size = img.getSize();
  if (img.isEmpty() || size.width <= 0 || size.height <= 0 || size.width > MAX_ICON_DIMENSION || size.height > MAX_ICON_DIMENSION) {
    return { error: "That file isn't a valid PNG or JPEG image." };
  }

  const side = Math.min(size.width, size.height);
  const cropped =
    size.width === size.height
      ? img
      : img.crop({
          x: Math.floor((size.width - side) / 2),
          y: Math.floor((size.height - side) / 2),
          width: side,
          height: side,
        });
  const resized = cropped.resize({ width: ICON_PNG_SIZE, height: ICON_PNG_SIZE, quality: 'best' });
  const png = resized.toPNG();
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_MAGIC)) {
    return { error: "That image couldn't be converted to PNG." };
  }

  const hash = crypto.createHash('sha256').update(png).digest('hex').slice(0, 16);
  const filename = `${hash}.png`;
  const dest = path.join(iconsDir, filename);
  try {
    fs.mkdirSync(iconsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(iconsDir, 0o700);
    if (!fs.existsSync(dest)) {
      const tmp = path.join(iconsDir, `.${filename}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
      fs.writeFileSync(tmp, png, { mode: 0o600 });
      fs.renameSync(tmp, dest);
    }
  } catch {
    return { error: "The icon image couldn't be saved." };
  }

  return { ref: `image:${filename}`, file: dest };
}

export async function pickIconDialog(win: BrowserWindow | null, iconsDir: string): Promise<IconImportResult | null> {
  const opts: Electron.OpenDialogOptions = {
    title: 'Choose Icon Image',
    properties: ['openFile'],
    filters: [{ name: 'Images (PNG, JPEG)', extensions: [...ALLOWED_ICON_EXTENSIONS] }],
  };
  const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  const chosen = r.filePaths[0];
  if (r.canceled || !chosen) return null;
  return importIconFile(chosen, iconsDir);
}

export function createIconResolver(iconsDir: string): (ref: string) => string | null {
  const cache = new Map<string, { mtimeMs: number; size: number; uri: string }>();
  return (ref: string): string | null => {
    const filename = imageIconFilename(ref);
    if (!filename) return null;
    const file = path.join(iconsDir, filename);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      cache.delete(filename);
      return null;
    }
    if (!stat.isFile() || stat.size <= 24 || stat.size > MAX_RESOLVED_PNG_BYTES) {
      cache.delete(filename);
      return null;
    }
    const cached = cache.get(filename);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.uri;
    try {
      const buf = fs.readFileSync(file);
      if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return null;
      const uri = `data:image/png;base64,${buf.toString('base64')}`;
      if (cache.size > 200) cache.clear();
      cache.set(filename, { mtimeMs: stat.mtimeMs, size: stat.size, uri });
      return uri;
    } catch {
      cache.delete(filename);
      return null;
    }
  };
}
