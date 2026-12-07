// Keeps session cookies across a restart.
//
// A session cookie has no expiry date, and Electron drops them all when the app quits. Many
// sign-ins are session cookies (Microsoft 365 without "Stay signed in", most admin portals), so
// without this, quitting the browser would sign you out of half your tabs. Chrome keeps them when
// it's set to continue where you left off, and Bulkhead always continues where you left off.
//
// Each space's session cookies are written to their own file, encrypted with a key the Mac's
// Keychain holds, and put back before the space loads its first page. They never go into the
// config or the saved state, and an incognito space never has a file.

import fs from 'node:fs';
import path from 'node:path';
import type { Cookie, Session } from 'electron';

export type CookieCodec = { encrypt(text: string): Buffer; decrypt(data: Buffer): string };

type Saved = Pick<Cookie, 'name' | 'value' | 'sameSite'> & { domain: string; hostOnly: boolean; path: string; secure: boolean; httpOnly: boolean };

export function cookieFile(dir: string, spaceId: string): string {
  return path.join(dir, `${spaceId}.cookies`);
}

// The URL a cookie belongs to, which is how Electron wants one described when setting it.
export function cookieUrl(c: { domain: string; path: string; secure: boolean }): string {
  return `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path || '/'}`;
}

export async function saveSessionCookies(ses: Session, file: string, codec: CookieCodec): Promise<number> {
  const cookies = (await ses.cookies.get({})).filter((c) => c.session && c.domain);
  if (!cookies.length) {
    fs.rmSync(file, { force: true });
    return 0;
  }
  const saved: Saved[] = cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain!, hostOnly: Boolean(c.hostOnly), path: c.path ?? '/', secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly), sameSite: c.sameSite }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, codec.encrypt(JSON.stringify(saved)), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return saved.length;
}

export async function restoreSessionCookies(ses: Session, file: string, codec: CookieCodec): Promise<number> {
  let saved: Saved[];
  try {
    saved = JSON.parse(codec.decrypt(fs.readFileSync(file)));
  } catch {
    return 0; // no file, or one this Mac's key can't read: start without
  }
  let n = 0;
  for (const c of saved) {
    try {
      // No expiry date: it goes back as the session cookie it was.
      await ses.cookies.set({ url: cookieUrl(c), name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, ...(c.hostOnly ? {} : { domain: c.domain }) });
      n += 1;
    } catch {}
  }
  return n;
}
