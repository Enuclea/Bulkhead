// What is specific to 1Password: reading its lock state, and finding its helper.

import fs from 'node:fs';
import path from 'node:path';

export const ONEPASSWORD_HOST = 'com.1password.1password';

// 1Password sets its toolbar icon by file path, and the file name carries the lock state,
// e.g. images/icons/app_icon-light_bg-color-locked-72.png vs …-unlocked-72.png.
export function lockStateFromIconPath(iconPath: unknown): 'locked' | 'unlocked' | null {
  if (typeof iconPath !== 'string') return null;
  const name = iconPath.split('/').pop() ?? '';
  if (/-unlocked(?:-|\.)/.test(name)) return 'unlocked';
  if (/-locked(?:-|\.)/.test(name)) return 'locked';
  return null;
}

// Does any browser folder already hold a 1Password host manifest that allows this extension?
export function hasOnePasswordManifest(dirs: string[], origin: string): boolean {
  for (const dir of dirs) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, `${ONEPASSWORD_HOST}.json`), 'utf8'));
      if (m?.name === ONEPASSWORD_HOST && Array.isArray(m.allowed_origins) && m.allowed_origins.includes(origin)) return true;
    } catch {}
  }
  return false;
}

// 1Password writes its host manifest into each browser's folder. On a Mac with no Chrome there is
// none, so point our own manifest at the helper inside 1Password.app. 1Password still decides
// whether to trust the caller (it checks our code signature); this only says where the helper is.
export function writeOnePasswordManifest(file: string, origin: string, appPath = '/Applications/1Password.app'): string | null {
  const loginItems = path.join(appPath, 'Contents', 'Library', 'LoginItems');
  let helper: string | null = null;
  try {
    for (const bundle of fs.readdirSync(loginItems)) {
      const macos = path.join(loginItems, bundle, 'Contents', 'MacOS');
      let bins: string[] = [];
      try {
        bins = fs.readdirSync(macos);
      } catch {
        continue;
      }
      const bin = bins.find((b) => /browser/i.test(b));
      if (bin) {
        helper = path.join(macos, bin);
        break;
      }
    }
  } catch {
    return null;
  }
  if (!helper) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const manifest = { name: ONEPASSWORD_HOST, description: '1Password browser helper (manifest written by Bulkhead)', path: helper, type: 'stdio', allowed_origins: [origin] };
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  return helper;
}
