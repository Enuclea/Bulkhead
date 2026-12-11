// Runtime state: what was open when you quit, so it comes back. Open tabs with their history,
// each space's active page, the window's place, recently closed tabs and site permissions.
// It is separate from the config (the layout you own) and never holds cookies, storage or passwords.

import fs from 'node:fs';
import path from 'node:path';
import type { NavEntry } from '../engine/engine.ts';
import type { PolicyName } from '../core/types.ts';
import type { SavedVisit } from '../core/autocomplete.ts';
import type { SavedPairing, SavedStanding } from './agents.ts';

export type SavedSnapshot = { entries: NavEntry[]; index: number };

export type SavedItem = {
  id: string;
  url: string;
  title: string;
  favicon?: string | null;
  override?: PolicyName;
  keepAwake?: boolean;
  snapshot?: SavedSnapshot;
};

// `icons` holds each app's site icon as last seen, so the app bar can show it before the app has
// been opened this session.
export type SavedCount = { n: number; at: number };
export type SavedMedia = { volume: number; muted: boolean };
export type SavedSpace = { active?: string | null; tabs: SavedItem[]; apps: Record<string, SavedItem>; muted?: boolean; icons?: Record<string, string>; counts?: Record<string, SavedCount>; history?: SavedVisit[] };

export type SavedClosed = { spaceId: string; url: string; title: string; snapshot?: SavedSnapshot; closedAt: number; why: string };

export type WindowBounds = { x?: number; y?: number; width: number; height: number; maximized?: boolean };

export type Decision = 'allow' | 'deny';

// A certificate you chose to accept from one server although the Mac can't check it. The
// fingerprint is the certificate itself: a different one from the same server isn't accepted.
export type SavedCertificate = { fingerprint: string; subject: string; issuer: string; validTo: number; error: string; addedAt: number };

export type SavedState = {
  version: 1;
  window?: WindowBounds;
  activeSpace?: string;
  railMode: 'list' | 'tiles';
  spaces: Record<string, SavedSpace>;
  closed: SavedClosed[];
  // Site permissions you answered with "remember", per space and origin.
  permissions: Record<string, Record<string, Record<string, Decision>>>;
  // Certificates accepted although they can't be checked, per space and server. Never for an
  // incognito space, whose exceptions go when it closes.
  certificates?: Record<string, Record<string, SavedCertificate>>;
  // Downloaded extensions: Web Store id → the unpacked copy in use.
  extensions: Record<string, { version: string; dir: string; fetchedAt: number; integrity?: string }>;
  // Spaces removed from the config whose stored data is deleted at the next start.
  purge: string[];
  // Global browser-wide media volume (0..1) and global mute toggle.
  media?: SavedMedia;
  // The companion panel: which group is open, whether it's pinned, how wide, and each group's app in front.
  companion?: { open: string | null; pinned: boolean; width: number; apps: Record<string, string> };
  // Standing grants you made, to lend again at the next start (see browser/agents.ts).
  standing?: SavedStanding[];
  // Remote agents that are paired: agent id → the key its helper was pinned to. Unpairing
  // removes the entry, and with it the only thing that lets that agent connect.
  pairings?: Record<string, SavedPairing>;
  // Agents on this Mac: agent id → the hash of its token. The token itself is shown once, when
  // it's made, and is kept nowhere here.
  tokens?: Record<string, SavedToken>;
  // Runtime last-used timestamps per Space ID (epoch ms) for Searchable Group 24h working sets.
  // Stored in state.json (never in bulkhead.config.yaml) so switching spaces never rewrites YAML.
  spaceLastUsedAt?: Record<string, number>;
  // MCP: whether agents can connect at all, and the networks Bulkhead listens on for them
  // (core/listen.ts). Here and not in the config, beside the tokens and the pairings: a config
  // that is imported or shared can't turn MCP on, or have it listen somewhere new.
  mcp?: SavedMcp;
};

// The two MCP settings as they are kept. Read back with readMcp, which takes nothing on trust.
export type SavedMcp = { on: boolean; listenOn: string[] };

// A local agent's token as it's kept: a salted hash, never the token.
export type SavedToken = { hash: string; salt: string; madeAt: number };

export function emptyState(): SavedState {
  return { version: 1, railMode: 'list', spaces: {}, closed: [], permissions: {}, extensions: {}, purge: [] };
}

type Log = (message: string) => void;

export class StateStore {
  readonly file: string;
  data: SavedState = emptyState();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private readonly log: Log;

  constructor(opts: { file: string; log?: Log }) {
    this.file = opts.file;
    this.log = opts.log ?? (() => {});
  }

  load(): SavedState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object' && raw.version === 1) this.data = { ...emptyState(), ...raw };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Keep the unreadable file for a look later, and start clean.
        this.log(`couldn't read the saved state (${(e as Error).message}); starting without it`);
        try {
          fs.renameSync(this.file, `${this.file}.unreadable`);
        } catch {}
      }
    }
    return this.data;
  }

  // Marks the state changed. Written shortly after.
  touch(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 1500);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      // Owner-only: history entries can hold page state such as typed form text.
      fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log(`couldn't save the state: ${(e as Error).message}`);
    }
  }
}
