// Chrome's native-messaging protocol, implemented for the main process (proven in spike S1).
// Electron has no chrome.runtime.connectNative; this is what stands behind ours.
// https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Chrome's own error strings, so an extension sees exactly what it would see in Chrome.
export const ERRORS = Object.freeze({
  INVALID_NAME: 'Invalid native messaging host name specified.',
  NOT_FOUND: 'Specified native messaging host not found.',
  FORBIDDEN: 'Access to the specified native messaging host is forbidden.',
  EXITED: 'Native host has exited.',
  FAILED: 'Error when communicating with the native messaging host.',
});

export const MAX_FROM_HOST = 1024 * 1024; // Chrome: 1 MB per message from the host
export const MAX_TO_HOST = 64 * 1024 * 1024; // Chrome: 64 MiB per message to the host
const NAME_RE = /^([a-z0-9_]+\.)*[a-z0-9_]+$/;
const LE = os.endianness() === 'LE'; // the length prefix uses native byte order

export function isValidHostName(name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name);
}

function listNativeMessagingDirs(root: string, depth: number): string[] {
  const found: string[] = [];
  const walk = (dir: string, level: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.name === 'NativeMessagingHosts' || e.name === 'native-messaging-hosts') found.push(full);
      else if (level < depth) walk(full, level + 1);
    }
  };
  walk(root, 0);
  // Google Chrome first: it's where 1Password always installs its host manifest.
  return found.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function rank(dir: string): number {
  if (/Google[/\\]Chrome[/\\]/.test(dir) || /google-chrome/.test(dir)) return 0;
  if (/Chromium/i.test(dir)) return 1;
  return 2;
}

// Where Chromium-family browsers keep NativeMessagingHosts on macOS, under ~/Library/Application Support.
// A fixed list rather than a folder walk: some Application Support folders are privacy-protected
// (Contacts, for one), and touching them makes macOS prompt the user.
const MAC_BROWSER_DIRS = [
  'Google/Chrome',
  'Google/Chrome Beta',
  'Google/Chrome Canary',
  'Chromium',
  'BraveSoftware/Brave-Browser',
  'Microsoft Edge',
  'Vivaldi',
  'Arc/User Data',
  'WaveboxApp',
];

/**
 * Directories searched for `<host name>.json`, in order. `extra` (our own) comes first.
 */
export function hostSearchDirs({ extra = [], home = os.homedir(), platform = process.platform }: { extra?: string[]; home?: string; platform?: string } = {}): string[] {
  const dirs = [...extra];
  if (platform === 'darwin') {
    const as = path.join(home, 'Library', 'Application Support');
    for (const d of MAC_BROWSER_DIRS) dirs.push(path.join(as, d, 'NativeMessagingHosts'));
    dirs.push('/Library/Google/Chrome/NativeMessagingHosts', '/Library/Application Support/Chromium/NativeMessagingHosts');
  } else if (platform === 'linux') {
    dirs.push(...listNativeMessagingDirs(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 2));
    dirs.push('/etc/opt/chrome/native-messaging-hosts', '/etc/chromium/native-messaging-hosts');
  }
  return [...new Set(dirs)];
}

/**
 * Find the host manifest for `name` that allows `origin` (e.g. "chrome-extension://<id>/").
 * Returns { hostPath, manifestFile, manifest } or { error, manifestFile? }.
 */
export type HostManifest = { name: string; path: string; type: string; allowed_origins: string[] };
export type Resolution = { hostPath: string; manifestFile: string; manifest: HostManifest; error?: undefined } | { error: string; manifestFile?: string; hostPath?: undefined };

export function resolveHost(name: string, origin: string, dirs: string[]): Resolution {
  if (!isValidHostName(name)) return { error: ERRORS.INVALID_NAME };
  let forbiddenFile: string | null = null;
  for (const dir of dirs) {
    const file = path.join(dir, `${name}.json`);
    let manifest: HostManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!manifest || manifest.name !== name || manifest.type !== 'stdio') continue;
    // On macOS and Linux, Chrome requires an absolute host path.
    if (typeof manifest.path !== 'string' || !path.isAbsolute(manifest.path)) continue;
    if (!Array.isArray(manifest.allowed_origins) || !manifest.allowed_origins.includes(origin)) {
      forbiddenFile = forbiddenFile || file;
      continue;
    }
    return { hostPath: manifest.path, manifestFile: file, manifest };
  }
  if (forbiddenFile) return { error: ERRORS.FORBIDDEN, manifestFile: forbiddenFile };
  return { error: ERRORS.NOT_FOUND };
}

export function encodeMessage(message: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(message === undefined ? null : message), 'utf8');
  if (json.length > MAX_TO_HOST) throw new RangeError('Message exceeds maximum allowed size.');
  const header = Buffer.alloc(4);
  if (LE) header.writeUInt32LE(json.length);
  else header.writeUInt32BE(json.length);
  return Buffer.concat([header, json]);
}

export class MessageDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private failed = false;
  private readonly onMessage: (message: unknown) => void;
  private readonly onError: (error: Error) => void;

  constructor(onMessage: (message: unknown) => void, onError: (error: Error) => void) {
    this.onMessage = onMessage;
    this.onError = onError;
  }

  push(chunk: Buffer): void {
    if (this.failed) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 4) {
      const len = LE ? this.buf.readUInt32LE(0) : this.buf.readUInt32BE(0);
      if (len > MAX_FROM_HOST) return this.fail(new RangeError(`Host message of ${len} bytes exceeds 1 MB`));
      if (this.buf.length < 4 + len) return;
      const body = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      let message: unknown;
      try {
        message = JSON.parse(body.toString('utf8'));
      } catch (e) {
        return this.fail(e as Error);
      }
      this.onMessage(message);
    }
  }

  private fail(err: Error): void {
    this.failed = true;
    this.onError(err);
  }
}

/**
 * One connection to a native host process: start(), post(), disconnect().
 * Events: 'message' (msg), 'stderr' (text), 'disconnect' ({ error, cause, code, signal }).
 * 'disconnect' is not emitted when the extension side calls disconnect(), matching Chrome.
 */
export type DisconnectInfo = { error: string; cause: string | null; code?: number | null; signal?: string | null };

export class NativeHostPort extends EventEmitter {
  readonly hostPath: string;
  readonly origin: string;
  pid: number | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private child: ChildProcessWithoutNullStreams | null = null;
  private closed = false;
  private readonly decoder: MessageDecoder;

  constructor({ hostPath, origin, env = process.env }: { hostPath: string; origin: string; env?: NodeJS.ProcessEnv }) {
    super();
    this.hostPath = hostPath;
    this.origin = origin;
    this.env = env;
    this.decoder = new MessageDecoder(
      (m) => this.emit('message', m),
      (e) => this._close(ERRORS.FAILED, e),
    );
  }

  start(): this {
    let child: ChildProcessWithoutNullStreams;
    try {
      // Chrome passes the caller's origin as the first argument and starts the host in its own directory.
      child = spawn(this.hostPath, [this.origin], {
        cwd: path.dirname(this.hostPath),
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      setImmediate(() => this._close(ERRORS.FAILED, e as Error));
      return this;
    }
    this.child = child;
    this.pid = child.pid;
    child.on('error', (e) => this._close(ERRORS.FAILED, e));
    child.on('exit', (code, signal) => this._close(ERRORS.EXITED, null, { code, signal }));
    child.stdout.on('data', (c: Buffer) => this.decoder.push(c));
    child.stderr.on('data', (c: Buffer) => this.emit('stderr', c.toString('utf8')));
    child.stdin.on('error', (e) => this._close(ERRORS.FAILED, e));
    return this;
  }

  post(message: unknown): boolean {
    if (this.closed || !this.child) return false;
    let frame: Buffer;
    try {
      frame = encodeMessage(message);
    } catch (e) {
      this._close(ERRORS.FAILED, e as Error);
      return false;
    }
    this.child.stdin.write(frame);
    return true;
  }

  /** Called when the extension disconnects: close the pipe, then make sure the host goes away. */
  disconnect(): void {
    if (this.closed) return;
    this.closed = true;
    this._terminate();
  }

  private _terminate(): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin.end();
    } catch {}
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
    }, 2000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  }

  private _close(error: string, cause: Error | null, info: { code?: number | null; signal?: string | null } = {}): void {
    if (this.closed) return;
    this.closed = true;
    this._terminate();
    this.emit('disconnect', { error, cause: cause ? String(cause.message || cause) : null, ...info } satisfies DisconnectInfo);
  }
}
