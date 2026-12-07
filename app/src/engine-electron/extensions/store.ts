// Turns an extension named in the config into an unpacked folder Electron can load.
//
// A Web Store extension is downloaded once, unpacked under its own version, and loaded with the
// developer's key in its manifest so it keeps its Web Store ID (1Password's helper only accepts
// that ID). A newer version is fetched in the background at most once a day and used from the next
// start, so every space in one session runs the same copy.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionDef } from '../../core/types.ts';
import { downloadCrx, hashUnpackedDir, idOfUnpacked, unpackCrx, type FetchLike } from './crx.ts';

export type ExtensionRecord = { version: string; dir: string; fetchedAt: number; integrity?: string };

type Options = {
  dir: string;
  records: () => Record<string, ExtensionRecord>;
  saved: () => void;
  fetch: FetchLike;
  chromeVersion: string;
  log: (message: string) => void;
  now?: () => number;
};

const REFRESH_MS = 24 * 60 * 60 * 1000;

export class ExtensionStore {
  private readonly opts: Options;
  private readonly session = new Map<string, Promise<string | null>>();

  constructor(opts: Options) {
    this.opts = opts;
  }

  resolve(def: ExtensionDef): Promise<string | null> {
    const key = def.store_id ?? def.path ?? def.id;
    let p = this.session.get(key);
    if (!p) this.session.set(key, (p = this.find(def)));
    return p;
  }

  private async find(def: ExtensionDef): Promise<string | null> {
    if (def.path) {
      const dir = path.resolve(def.path.replace(/^~(?=$|\/)/, os.homedir()));
      if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
      throw new Error(`no extension at ${dir}`);
    }
    const id = def.store_id;
    if (!id) return null;
    const now = (this.opts.now ?? Date.now)();
    const rec = this.opts.records()[id];
    if (rec && idOfUnpacked(rec.dir) === id && rec.integrity && hashUnpackedDir(rec.dir) === rec.integrity) {
      if (now - rec.fetchedAt > REFRESH_MS) void this.fetch(id, def.name).catch((e: Error) => this.opts.log(`${def.name}: update check failed: ${e.message}`));
      this.prune(id, rec.dir);
      return rec.dir;
    }
    if (rec && rec.dir) {
      this.opts.log(`${def.name}: cached copy failed integrity check; re-downloading verified CRX3`);
    }
    this.opts.log(`${def.name}: downloading from the Chrome Web Store`);
    return (await this.fetch(id, def.name)).dir;
  }

  private async fetch(id: string, name: string): Promise<ExtensionRecord> {
    const crx = await downloadCrx(id, this.opts.chromeVersion, this.opts.fetch);
    const staging = path.join(this.opts.dir, id, `incoming-${process.pid}`);
    const r = await unpackCrx(crx, staging, { expectedId: id });
    const dir = path.join(this.opts.dir, id, r.version.replace(/[^0-9A-Za-z._-]/g, '_'));
    const prior = this.opts.records()[id];
    if (prior && prior.dir === dir && idOfUnpacked(dir) === id && prior.integrity === r.integrity && hashUnpackedDir(dir) === r.integrity) {
      // Already have this exact verified version: only note that we looked.
      fs.rmSync(staging, { recursive: true, force: true });
      prior.fetchedAt = (this.opts.now ?? Date.now)();
      this.opts.saved();
      return prior;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.renameSync(staging, dir);
    const rec: ExtensionRecord = { version: r.version, dir, fetchedAt: (this.opts.now ?? Date.now)(), integrity: r.integrity };
    this.opts.records()[id] = rec;
    this.opts.saved();
    this.opts.log(`${name}: v${r.version} unpacked with its Web Store key${prior ? ' (used from the next start)' : ''}`);
    return rec;
  }

  // Removes versions that are no longer the one in use. Paths are compared as the places they
  // name, not as text: the copy in use must never be the one removed, however its path was written.
  private prune(id: string, keep: string): void {
    const root = path.resolve(this.opts.dir, id);
    let kept: string;
    try {
      kept = fs.realpathSync(keep);
      // Only ever tidy our own folder, and only when the copy in use is inside it.
      if (path.dirname(kept) !== fs.realpathSync(root)) return;
      for (const name of fs.readdirSync(root)) {
        const full = fs.realpathSync(path.join(root, name));
        if (full !== kept) fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {}
  }
}
