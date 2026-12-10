// Strictly read-only local browser source detection and file parsing for Import & Migrate.
// Runs in the Electron main process (Node). Never writes to, modifies, or deletes any browser
// profile or export file, and never reads OS-encrypted stores (EncryptedBookmarks2), cookies,
// saved passwords, or session tokens.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  parseChromeBookmarksJson,
  parseNetscapeBookmarksHtml,
  parseSafariBookmarksPlistXml,
  parseWaveboxData,
  parseWaveboxPreferences,
  type DetectedSource,
  type ImportProfile,
  type ImportSourceKind,
} from '../core/import-migrate.ts';

const MAX_SOURCE_BYTES = 64 * 1024 * 1024; // 64 MiB safety cap

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readUtf8Safe(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function isBinaryPlist(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 6).toString('ascii') === 'bplist';
}

function plistBufferToXml(buf: Buffer): string {
  if (!isBinaryPlist(buf)) return buf.toString('utf8');
  // Convert binary macOS plist to XML1 strictly in-memory via stdin -> stdout (zero temp files).
  return execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], {
    input: buf,
    encoding: 'utf8',
    maxBuffer: MAX_SOURCE_BYTES,
    timeout: 10_000,
  });
}

// Chromium-based browser bases on macOS. Every base MUST contain at least one profile directory
// (`Default` or `Profile <N>`) with a real `Bookmarks` file; stub folders containing only
// `NativeMessagingHosts` or `Local State` are strictly ignored.
const CHROMIUM_BASES: readonly { browserName: string; relPath: string }[] = [
  { browserName: 'Chrome', relPath: path.join('Library', 'Application Support', 'Google', 'Chrome') },
  { browserName: 'Brave', relPath: path.join('Library', 'Application Support', 'BraveSoftware', 'Brave-Browser') },
  { browserName: 'Edge', relPath: path.join('Library', 'Application Support', 'Microsoft Edge') },
  { browserName: 'Arc', relPath: path.join('Library', 'Application Support', 'Arc', 'User Data') },
  { browserName: 'Vivaldi', relPath: path.join('Library', 'Application Support', 'Vivaldi') },
];

function readChromiumProfileNames(baseDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = readUtf8Safe(path.join(baseDir, 'Local State'));
  if (!text) return out;
  try {
    const parsed = JSON.parse(text) as { profile?: { info_cache?: Record<string, { name?: string }> } };
    const cache = parsed?.profile?.info_cache;
    if (cache && typeof cache === 'object') {
      for (const [dirName, info] of Object.entries(cache)) {
        if (info && typeof info.name === 'string' && info.name.trim()) {
          out[dirName] = info.name.trim();
        }
      }
    }
  } catch {}
  return out;
}

function detectWavebox(homeDir: string): DetectedSource {
  const wbDefault = path.join(homeDir, 'Library', 'Application Support', 'WaveboxApp', 'Default');
  const prefsPath = path.join(wbDefault, 'Preferences');
  const bookmarksPath = path.join(wbDefault, 'Bookmarks');

  // Strictly read-only: only inspect Preferences (wavebox.partitions2.info) and plain Bookmarks.
  // Never touch EncryptedBookmarks2, Cookies, Login Data, or session tokens.
  const prefsText = readUtf8Safe(prefsPath);
  const bookmarksText = readUtf8Safe(bookmarksPath);
  let profileHints: string[] = [];
  if (prefsText) {
    try {
      profileHints = parseWaveboxPreferences(JSON.parse(prefsText)).profileNames;
    } catch {}
  }

  let profiles: ImportProfile[] = [];
  if (bookmarksText) {
    try {
      profiles = parseChromeBookmarksJson(JSON.parse(bookmarksText), 'Wavebox');
    } catch {}
  }

  const detected = Boolean(prefsText || bookmarksText);
  const detailParts: string[] = [];
  if (profileHints.length) detailParts.push(`${profileHints.length} profile${profileHints.length === 1 ? '' : 's'} detected`);
  if (profiles.length) {
    const count = profiles.reduce((n, p) => n + p.apps.length, 0);
    detailParts.push(`${count} bookmark${count === 1 ? '' : 's'}`);
  }

  return {
    kind: 'wavebox',
    label: 'Wavebox',
    detail: detected
      ? (detailParts.join(' · ') || 'Wavebox detected on this Mac')
      : 'Drop a .waveboxdata export',
    available: detected,
    needsExportFile: true,
    profileHints,
    hint: detected
      ? 'Wavebox 158+ stores Spaces in encrypted snapshots. Drop or open a .waveboxdata export (Settings → General → Data → Export) for full Spaces, Apps, Tabs, and Link Engine rules.'
      : 'Export a .waveboxdata file from Wavebox (Settings → General → Data → Export) and drop it anywhere here.',
    profiles,
  };
}

function detectChromium(homeDir: string): DetectedSource {
  const profiles: ImportProfile[] = [];
  const foundBrowsers: string[] = [];

  for (const base of CHROMIUM_BASES) {
    const baseDir = path.join(homeDir, base.relPath);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const friendlyNames = readChromiumProfileNames(baseDir);
    let browserFound = false;

    // Sort Default first, then Profile 1, Profile 2, ...
    const candidateDirs = entries
      .filter((e) => e.isDirectory() && (e.name === 'Default' || /^Profile\s+\d+$/i.test(e.name)))
      .map((e) => e.name)
      .sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, undefined, { numeric: true })));

    for (const dirName of candidateDirs) {
      const bmPath = path.join(baseDir, dirName, 'Bookmarks');
      // Require an actual regular Bookmarks file so NativeMessagingHosts-only stubs are never detected.
      if (!isRegularFile(bmPath)) continue;
      const text = readUtf8Safe(bmPath);
      if (!text) continue;
      try {
        const parsed = JSON.parse(text);
        const profileDisplay = friendlyNames[dirName] || dirName;
        const parsedProfiles = parseChromeBookmarksJson(parsed, `${base.browserName} (${profileDisplay})`);
        if (parsedProfiles.length) {
          browserFound = true;
          for (const p of parsedProfiles) {
            p.srcId = `${base.browserName.toLowerCase()}-${dirName.toLowerCase().replace(/\s+/g, '-')}-${p.srcId}`;
            profiles.push(p);
          }
        }
      } catch {}
    }

    if (browserFound) foundBrowsers.push(base.browserName);
  }

  const totalItems = profiles.reduce((n, p) => n + p.apps.length, 0);
  return {
    kind: 'chrome',
    label: 'Chrome',
    detail: profiles.length
      ? `${foundBrowsers.join(', ')} · ${totalItems} bookmark${totalItems === 1 ? '' : 's'}`
      : 'No Chrome Bookmarks found',
    available: profiles.length > 0,
    hint: profiles.length
      ? undefined
      : 'No local Chrome/Chromium Bookmarks file was found. You can also drop a Chrome Bookmarks JSON file here.',
    profiles,
  };
}

function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

function detectSafari(homeDir: string): DetectedSource {
  const safariDir = path.join(homeDir, 'Library', 'Safari');
  const plistPath = path.join(safariDir, 'Bookmarks.plist');
  let blockedByPermissions = false;
  let profiles: ImportProfile[] = [];

  try {
    const stat = fs.statSync(plistPath);
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_SOURCE_BYTES) {
      const buf = fs.readFileSync(plistPath);
      if (buf.length > 0) {
        const xml = plistBufferToXml(buf);
        profiles = parseSafariBookmarksPlistXml(xml);
      }
    }
  } catch (e) {
    if (isPermissionError(e)) {
      blockedByPermissions = true;
    } else if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      // Under macOS TCC, ~/Library/Safari itself may deny directory reads with EPERM/EACCES.
      try {
        fs.readdirSync(safariDir);
      } catch (dirErr) {
        if (isPermissionError(dirErr)) blockedByPermissions = true;
      }
    }
  }

  const totalItems = profiles.reduce((n, p) => n + p.apps.length, 0);
  return {
    kind: 'safari',
    label: 'Safari',
    detail: profiles.length
      ? `${totalItems} bookmark${totalItems === 1 ? '' : 's'}`
      : blockedByPermissions
        ? 'Protected by macOS Privacy — export bookmarks.html'
        : 'No Safari bookmarks found',
    available: profiles.length > 0,
    hint: profiles.length
      ? undefined
      : blockedByPermissions
        ? 'macOS protects ~/Library/Safari/Bookmarks.plist unless Full Disk Access is granted. In Safari, use File → Export → Bookmarks… and drop the HTML file here.'
        : 'Export bookmarks from Safari (File → Export → Bookmarks…) or drop a Bookmarks.plist file here.',
    profiles,
  };
}

function defaultBookmarksSource(): DetectedSource {
  return {
    kind: 'bookmarks',
    label: 'Firefox / File',
    detail: 'Drop bookmarks.html or export file',
    available: false,
    needsExportFile: true,
    hint: 'Drop a Netscape bookmarks.html (Firefox, Safari, Chrome), .waveboxdata, Bookmarks.plist, or Chrome Bookmarks JSON file anywhere on this stage.',
    profiles: [],
  };
}

export function detectLocalSources(opts: { homeDir?: string } = {}): DetectedSource[] {
  const homeDir = opts.homeDir ?? os.homedir();
  return [
    detectWavebox(homeDir),
    detectChromium(homeDir),
    detectSafari(homeDir),
    defaultBookmarksSource(),
  ];
}

export type ParsedSourceFile = {
  kind: ImportSourceKind;
  label: string;
  profiles: ImportProfile[];
};

export function parseSourceBuffer(fileName: string, rawBytes: Buffer | Uint8Array): ParsedSourceFile {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  if (buf.length === 0) throw new Error('The selected file is empty.');
  if (buf.length > MAX_SOURCE_BYTES) throw new Error('The selected file exceeds the 64 MB import limit.');

  const lower = path.basename(fileName).toLowerCase();

  // 1. Wavebox `.waveboxdata` (gzipped JSON or plain JSON with `stores`)
  if (lower.endsWith('.waveboxdata') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
    const jsonText =
      buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
        ? zlib.gunzipSync(buf, { maxOutputLength: MAX_SOURCE_BYTES }).toString('utf8')
        : buf.toString('utf8');
    const parsed = JSON.parse(jsonText);
    const profiles = parseWaveboxData(parsed);
    return {
      kind: 'wavebox',
      label: `Incoming from ${path.basename(fileName)} (${profiles.length} profile${profiles.length === 1 ? '' : 's'})`,
      profiles,
    };
  }

  // 2. Safari `Bookmarks.plist` (binary or XML plist)
  if (lower.endsWith('.plist') || isBinaryPlist(buf)) {
    const xml = plistBufferToXml(buf);
    const profiles = parseSafariBookmarksPlistXml(xml);
    return {
      kind: 'safari',
      label: `Incoming from ${path.basename(fileName)}`,
      profiles,
    };
  }

  // 3. Netscape `bookmarks.html` / `.htm`
  const head = buf.subarray(0, 512).toString('utf8').trimStart();
  if (lower.endsWith('.html') || lower.endsWith('.htm') || /^<!doctype\s+netscape-bookmark-file/i.test(head) || /^<(!doctype|html|dl|meta|title)/i.test(head)) {
    const profiles = parseNetscapeBookmarksHtml(buf.toString('utf8'));
    return {
      kind: 'bookmarks',
      label: `Incoming from ${path.basename(fileName)}`,
      profiles,
    };
  }

  // 4. XML plist without `.plist` extension
  if (head.startsWith('<?xml') && head.includes('<plist')) {
    const profiles = parseSafariBookmarksPlistXml(buf.toString('utf8'));
    return {
      kind: 'safari',
      label: `Incoming from ${path.basename(fileName)}`,
      profiles,
    };
  }

  // 5. JSON: could be Wavebox JSON (with `stores`) or Chrome/Chromium `Bookmarks` JSON (with `roots`)
  const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
  if (parsed && typeof parsed === 'object' && 'stores' in parsed) {
    const profiles = parseWaveboxData(parsed);
    return {
      kind: 'wavebox',
      label: `Incoming from ${path.basename(fileName)} (${profiles.length} profile${profiles.length === 1 ? '' : 's'})`,
      profiles,
    };
  }
  if (parsed && typeof parsed === 'object' && 'roots' in parsed) {
    const profiles = parseChromeBookmarksJson(parsed);
    return {
      kind: 'chrome',
      label: `Incoming from ${path.basename(fileName)}`,
      profiles,
    };
  }

  throw new Error(`Unrecognized import file format: ${path.basename(fileName)}`);
}

export function parseSourceFileFromDisk(filePath: string): ParsedSourceFile {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('Selected path is not a regular file.');
  if (stat.size > MAX_SOURCE_BYTES) throw new Error('The selected file exceeds the 64 MB import limit.');
  const buf = fs.readFileSync(filePath);
  return parseSourceBuffer(path.basename(filePath), buf);
}
