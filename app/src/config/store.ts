// The config file on disk: load, autosave, version history, and picking up edits made by hand.
//
// - Saving keeps the file's comments wherever a section didn't change: only the top-level keys
//   whose content changed are rewritten.
// - Every save first copies the version it replaces into the history folder.
// - A file that can't be read or has errors is never written over. The app runs on the last good
//   version (or the built-in default) and says so, until the file is fixed or you replace it.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument, Document } from 'yaml';
import type { Config, TemplateVersion } from '../core/types.ts';
import { defaultConfig, validateConfig, type Issue } from './schema.ts';

export type LoadResult = {
  config: Config;
  issues: Issue[];
  // Set when the file on disk can't be used; autosave is off until it's fixed or replaced.
  problem: string | null;
  created: boolean;
};

type Log = (message: string, extra?: unknown) => void;

const HEADER = ` Bulkhead config. Layout and behavior only: cookies, storage and passwords are never stored here.
 Edit it by hand if you like; Bulkhead picks up the change. Every object has a stable id, and order
 is always an explicit list. Earlier versions are in the history folder next to this file.`;

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

export class ConfigStore {
  readonly file: string;
  readonly historyDir: string;
  private readonly log: Log;
  private readonly keep: number;
  private doc: Document | null = null;
  private current: Config = defaultConfig();
  private problem: string | null = null;
  private lastWritten = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watcher: fs.FSWatcher | null = null;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(opts: { file: string; log?: Log; keep?: number }) {
    this.file = opts.file;
    this.historyDir = path.join(path.dirname(opts.file), 'history');
    this.log = opts.log ?? (() => {});
    this.keep = opts.keep ?? 50;
  }

  get config(): Config {
    return this.current;
  }

  get blockedBy(): string | null {
    return this.problem;
  }

  load(): LoadResult {
    let text: string | null = null;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return this.fallback(`couldn't read the config file: ${(e as Error).message}`, []);
    }
    if (text === null) {
      this.current = defaultConfig();
      this.doc = new Document(this.current);
      this.doc.commentBefore = HEADER;
      this.problem = null;
      this.write();
      this.log(`created ${this.file}`);
      return { config: this.current, issues: [], problem: null, created: true };
    }
    const parsed = this.parse(text);
    if (!parsed.config) return this.fallback(parsed.problem!, parsed.issues);
    this.doc = parsed.doc;
    this.current = parsed.config;
    this.problem = null;
    this.lastWritten = sha(text);
    return { config: this.current, issues: parsed.issues, problem: null, created: false };
  }

  private parse(text: string): { config: Config | null; doc: Document | null; issues: Issue[]; problem: string | null } {
    let doc: Document;
    try {
      doc = parseDocument(text, { prettyErrors: true });
    } catch (e) {
      return { config: null, doc: null, issues: [], problem: `the config file isn't valid YAML: ${(e as Error).message}` };
    }
    if (doc.errors.length) {
      const first = doc.errors[0]!;
      return { config: null, doc: null, issues: [], problem: `the config file isn't valid YAML: ${first.message.split('\n')[0]}` };
    }
    const { config, issues } = validateConfig(doc.toJS());
    if (!config) {
      const errors = issues.filter((i) => i.level === 'error');
      const first = errors[0]!;
      const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
      return { config: null, doc: null, issues, problem: `the config file has an error at ${first.path || 'the top'}: ${first.message}${more}` };
    }
    return { config, doc, issues, problem: null };
  }

  // The file can't be used: run on the newest good version from history, or the default.
  private fallback(problem: string, issues: Issue[]): LoadResult {
    this.problem = problem;
    this.doc = null;
    let config: Config | null = null;
    for (const name of this.historyFiles().reverse()) {
      try {
        const r = this.parse(fs.readFileSync(path.join(this.historyDir, name), 'utf8'));
        if (r.config) {
          config = r.config;
          break;
        }
      } catch {}
    }
    this.current = config ?? defaultConfig();
    this.log(`${problem}; running on ${config ? 'the last good version' : 'the default layout'} and not saving`);
    return { config: this.current, issues, problem, created: false };
  }

  // A change made in the app. Saved shortly after, unless the file on disk is unusable.
  update(next: Config): void {
    this.current = next;
    this.dirty = true;
    if (this.problem) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 400);
  }

  // Writes now if there's something unsaved. Safe to call at quit.
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty || this.problem) return;
    try {
      this.write();
    } catch (e) {
      this.log(`couldn't save the config: ${(e as Error).message}`);
    }
  }

  // Replaces an unusable file with the layout the app is running on. The bad file goes to history.
  replaceBrokenFile(): void {
    if (!this.problem) return;
    try {
      const bad = fs.readFileSync(this.file, 'utf8');
      this.archive(bad, 'unusable');
    } catch {}
    this.problem = null;
    this.doc = new Document(this.current);
    this.doc.commentBefore = HEADER;
    this.lastWritten = '';
    this.write();
  }

  private write(archivePrior = true): void {
    const next = this.current as unknown as Record<string, unknown>;
    if (!this.doc) {
      this.doc = new Document(next);
      this.doc.commentBefore = HEADER;
    } else {
      const now = (this.doc.toJS() ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(now)) if (!(key in next)) this.doc.delete(key);
      for (const [key, value] of Object.entries(next)) if (!isDeepStrictEqual(now[key], value)) this.doc.set(key, this.doc.createNode(value));
    }
    const text = this.doc.toString({ lineWidth: 110 });
    const hash = sha(text);
    this.dirty = false;
    if (hash === this.lastWritten) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (archivePrior) {
      try {
        const prior = fs.readFileSync(this.file, 'utf8');
        if (sha(prior) !== hash) this.archive(prior);
      } catch {}
    }
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.lastWritten = hash;
  }

  private historyFiles(): string[] {
    try {
      return fs.readdirSync(this.historyDir).filter((f) => f.endsWith('.yaml')).sort();
    } catch {
      return [];
    }
  }

  private archive(text: string, tag = ''): string | null {
    fs.mkdirSync(this.historyDir, { recursive: true });
    const files = this.historyFiles();
    const latest = files[files.length - 1];
    if (latest && !tag) {
      try {
        if (sha(fs.readFileSync(path.join(this.historyDir, latest), 'utf8')) === sha(text)) return null;
      } catch {}
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(this.historyDir, `${stamp}${tag ? `.${tag}` : ''}.yaml`);
    fs.writeFileSync(dest, text, { mode: 0o600 });
    const usable = this.historyFiles().filter((f) => !f.includes('.unusable.'));
    for (const old of usable.slice(0, Math.max(0, usable.length - this.keep))) fs.rmSync(path.join(this.historyDir, old), { force: true });
    return dest;
  }

  // Writes an explicit pre-change backup snapshot to config/history/ before committing `next`.
  // Used by Import & Migrate so every Apply leaves an auditable rollback point even if the prior
  // file matched an older history entry.
  applyWithBackup(next: Config, tag = 'pre-import'): string | null {
    this.flush();
    let backupFile: string | null = null;
    try {
      const prior = fs.readFileSync(this.file, 'utf8');
      backupFile = this.archive(prior, tag);
    } catch {}
    this.current = next;
    this.dirty = true;
    this.problem = null;
    this.write(false);
    return backupFile;
  }

  // The earlier versions of a template that the history folder still holds, newest first. A
  // template's version counts its changes, so each distinct version is one earlier state.
  templateHistory(templateId: string): TemplateVersion[] {
    const current = this.current.templates?.find((t) => t.id === templateId)?.version ?? 1;
    const found = new Map<number, TemplateVersion>();
    for (const name of this.historyFiles().reverse()) {
      if (name.includes('.unusable.')) continue;
      let config: Config | null = null;
      try {
        config = this.parse(fs.readFileSync(path.join(this.historyDir, name), 'utf8')).config;
      } catch {}
      const tpl = config?.templates?.find((t) => t.id === templateId);
      if (!tpl) continue;
      const version = tpl.version ?? 1;
      if (version === current || found.has(version)) continue;
      // History files are named by when they were set aside: 2026-12-04T03-57-47-895Z.yaml
      const savedAt = name.replace(/\.yaml$/, '').replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z.*$/, '$1:$2:$3.$4Z');
      found.set(version, { version, name: tpl.name, apps: tpl.apps, savedAt });
    }
    return [...found.values()].sort((a, b) => b.version - a.version);
  }

  // Writes the layout as it stands to another file: the way to move it to another Mac.
  exportTo(dest: string): void {
    this.flush();
    const text = this.doc && !this.problem ? this.doc.toString({ lineWidth: 110 }) : fs.readFileSync(this.file, 'utf8');
    fs.writeFileSync(dest, text, { mode: 0o600 });
  }

  // Reads a config someone handed you, without taking it: is it usable, and what's in it?
  check(text: string): { config: Config | null; problem: string | null } {
    const r = this.parse(text);
    return { config: r.config, problem: r.problem };
  }

  // Replaces the layout with another file's, comments and all. What it replaces goes to history.
  replaceWith(text: string): LoadResult {
    const parsed = this.parse(text);
    if (!parsed.config) return { config: this.current, issues: parsed.issues, problem: parsed.problem, created: false };
    try {
      this.archive(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.doc = parsed.doc;
    this.current = parsed.config;
    this.problem = null;
    this.dirty = false;
    this.lastWritten = sha(text);
    this.log('the config was replaced by an imported file');
    return { config: this.current, issues: parsed.issues, problem: null, created: false };
  }

  // Calls back when the file changes on disk by someone else's hand. A good file replaces the
  // running config; a bad one turns autosave off and reports why.
  watch(onChange: (result: LoadResult) => void): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const name = path.basename(this.file);
    // Watch the folder: editors replace the file rather than writing into it.
    this.watcher = fs.watch(path.dirname(this.file), (_event, changed) => {
      if (changed !== name) return;
      if (this.watchTimer) clearTimeout(this.watchTimer);
      this.watchTimer = setTimeout(() => {
        let text: string;
        try {
          text = fs.readFileSync(this.file, 'utf8');
        } catch {
          return;
        }
        // Our own save, seen again. (A file fixed back to its last good content still counts.)
        if (sha(text) === this.lastWritten && !this.problem) return;
        const parsed = this.parse(text);
        if (!parsed.config) {
          this.problem = parsed.problem;
          this.log(`${parsed.problem}; keeping the running layout and not saving`);
          onChange({ config: this.current, issues: parsed.issues, problem: parsed.problem, created: false });
          return;
        }
        // The file is yours: an edit on disk wins over a change made in the app in the same
        // instant and not yet saved. (The app saves within half a second, so that's rare.)
        const dropped = this.dirty && !this.problem;
        this.doc = parsed.doc;
        this.current = parsed.config;
        this.problem = null;
        this.dirty = false;
        this.lastWritten = sha(text);
        this.log(`the config file changed on disk; reloaded${dropped ? ' (a change made in the app at the same moment was not saved)' : ''}`);
        onChange({ config: this.current, issues: parsed.issues, problem: null, created: false });
      }, 250);
    });
    this.watcher.on('error', () => {});
  }

  close(): void {
    this.flush();
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watcher?.close();
    this.watcher = null;
  }
}
