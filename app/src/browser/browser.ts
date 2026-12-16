// The product logic: spaces, tabs, apps and their lifecycle. It knows nothing about Electron; it
// drives the engine adapter (src/engine/engine.ts) and is told what the user did as commands.
//
// The rules it keeps:
// - A space is an identity. A page's partition is fixed when the page is created and never changes.
// - A space is created lazily: until you open it this session, nothing exists for it.
// - Nothing moves unless you move it: order lives in the config and in the saved state.
// - A page lent to an agent stays where it is in its space: its slot, its identity, its
//   lifecycle. What changes is who may drive it, and that it's shown in the agent area.
// - Taking a page back from an agent cuts the agent off first, then does everything else.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CertificateProblem, ContextMenuInfo, DownloadState, Engine, EngineDownload, EngineView, ExtensionHandle, NavState, PageFacts, Partition, Rect, SignInRequest, SleepSnapshot } from '../engine/engine.ts';
import type { AgentDef, AgentMode, AppDef, AppMode, CompanionAppDef, CompanionGroupDef, Config, ExtensionDef, PolicyName, SpaceDef, TemplateVersion } from '../core/types.ts';
import { isGroupEntry, isSeparatorEntry, MODE_LABELS } from '../core/types.ts';
import { resolveTheme, type ThemeName, type ThemePref } from '../core/theme.ts';
import { hasImageIconPrefix, isImageIconRef } from '../core/icon.ts';
import { AgentLine, type LinePost } from '../core/agent-line.ts';
import { activityCsv, activityLine, sameActivity, type Activity, type ActivityKind } from '../core/activity.ts';
import type { Controller } from '../core/agent-policy.ts';
import { DEFAULT_MCP, LISTEN_NETWORKS, NETWORK_LABELS, barredBy, listed, readMcp, type Barred, type ListenNetwork, type McpSettings } from '../core/listen.ts';
import { plainText } from '../core/plain.ts';
import { MAX_SITES, blockedSiteOf, isLocalOrPrivateHost, isSharedMultiTenantHost, navigationRefusal, normalizeSites, siteAllowed, sitePattern } from '../core/sites.ts';
import { AGENT_STATUSES, DEFAULT_AGENT_COLOR, MAX_GRANT_TABS, MAX_NOTE, MAX_OWN_TABS, REMOTE_GRACE_MS, REMOTE_IDLE_MS, agentWhere, defaultMode, grantRefusedBy, grantSites, hasOwnSpace, isRemoteAgent, ownGrantId, ownSpaceId, ownerOfSpace, standingCovers, standingEntry, withinSites } from './agents.ts';
import type { AgentEvent, AgentStatus, AgentTarget, BlockedSiteNotice, BlockedSiteStatus, Grant, GrantApp, GrantWhat, SavedPairing, SavedStanding } from './agents.ts';
import * as layoutOps from '../core/layout.ts';
import { abbreviation, railOrder, spaceById } from '../core/layout.ts';
import { computePrivacyLockVisibleSpaceIds, DEFAULT_RECENT_WINDOW, isSpaceInWorkingSet, isSpaceVisibleUnderPrivacyLock, recentWindowMs } from '../core/rail-groups.ts';
import { decide, protections, resolvePolicy, timesFor, POLICY_LABELS, fmtMin, type Clock, type LifeState } from '../core/lifecycle.ts';
import { hostOf, isAllowedUrl, toUrl, validateAppUrl, validateTemplateAppUrl } from '../core/address.ts';
import { autocompleteCandidates, recordVisit, sanitizeSavedHistory, type AutocompleteEntry, type SavedVisit } from '../core/autocomplete.ts';
import { certificateDay, hexFingerprint, isPrivateCertServer, maySetAside, serverOf, whatIsWrong } from '../core/certificates.ts';
import { fileSize, freeName } from '../core/files.ts';
import { ghostedSpaceItemCount, isGhostedSpaceDef, pruneExpiredGhostedSpaces, removeGhostedSpacesFromConfig } from '../core/import-migrate.ts';
import {
  EPHEMERAL_INCOGNITO_SPACE_ID,
  MAX_EXTERNAL_LINK_QUEUE,
  isRuleTargetHiddenByPrivacyLock,
  isSharedSignInHost,
  normalizeLinkHost,
  redactUrlForDisplay,
  removeLinkRule,
  resolveExternalLink,
  upsertLinkRule,
  visiblePickerSpaces,
} from '../core/link-router.ts';
import { extensionsFor, resolveDefaults, MAX_ICON, type Resolved } from '../config/schema.ts';
import type { AgentGroupView, AgentItemView, AgentSpaceView, AgentView, AppGroupView, AppSiteEntry, AppView, BuildInfo, CertificateView, Command, CompanionButton, CompanionView, CountView, ItemState, LentMark, LineView, LinkPickerView, LinkRuleView, LookView, OnePasswordLockStatus, PrivacyLockView, RailItem, RailSpace, SettingsView, ShellState, SitePromptView, SwitcherEntry, TabView, WarpView, WatchView } from './shell-state.ts';
import { applyBadgeCount, applyNotified, applyTitleCount, buildCountViews, clearNotifiedOnShow, emptyCount, type CountCandidate, type ItemCount } from './counts.ts';
import { STEADY_MS, clampVolume, effectiveMuted, type MediaAction } from '../core/media.ts';
import { buildMediaView, emptyMedia, type ItemMedia, type MediaCandidate } from './media.ts';
import { COMPANION_MAX, COMPANION_MIN, PNG_PREFIX } from './shell-state.ts';
import type { SavedCertificate, SavedClosed, SavedCount, SavedItem, SavedSnapshot, SavedState } from './state.ts';

export type ConfigPort = {
  readonly config: Config;
  readonly blockedBy: string | null;
  update(next: Config): void;
  flush?(): void;
  applyWithBackup?(next: Config, tag?: string): string | null;
  replaceBrokenFile(): void;
  // Earlier versions of a template still in the config's history, newest first.
  templateHistory?(templateId: string): TemplateVersion[];
};

export type StatePort = { data: SavedState; touch(): void; flush(): void };

export type UiPort = {
  confirm(options: { message: string; detail?: string; confirm: string; danger?: boolean }): Promise<boolean>;
  contextMenu(target: { spaceId: string; itemId: string }, info: ContextMenuInfo): void;
  // Puts a picture on the clipboard, and shows a file or folder in Finder.
  copyImage?(png: Uint8Array): void;
  reveal?(file: string): void;
  // Opens a file with whatever the Mac opens it with.
  open?(file: string): void;
  // Opens the system picker for a raster icon image and returns an "image:<16hex>.png" ref.
  pickIcon?(): Promise<{ ref: string } | { error: string } | null>;
  // Turns a stored "image:<16hex>.png" ref into a data:image/png;base64,... URI, or null if missing.
  resolveIcon?(ref: string): string | null;
  // Privacy Lock: attempts to lock 1Password on macOS honestly (never fakes success).
  lockOnePassword?(): Promise<{ status: OnePasswordLockStatus; detail: string }>;
  // Privacy Lock: deliberate unlock (macOS Touch ID when available, explicit confirmation fallback).
  authenticateUnlock?(): Promise<boolean>;
};

export type BrowserDeps = {
  engine: Engine;
  config: ConfigPort;
  state: StatePort;
  // Turns an extension in the config into an unpacked folder to load, or null if it can't.
  extensions: { resolve(def: ExtensionDef): Promise<string | null> };
  ui: UiPort;
  build: BuildInfo;
  log: (source: string, message: string, extra?: unknown) => void;
  now?: () => number;
  // Milliseconds per policy minute. Tests run the clock fast.
  minuteMs?: number;
  // Delay before main-side audio mute backstop engages on mediaTainted tabs after Pause/Stop/Silence.
  mediaBackstopMs?: number;
  newId?: () => string;
  // The folder that holds a folder for each space's downloads and screenshots, for a space that
  // names none of its own. ~/Downloads/Bulkhead unless given.
  downloadsBase?: () => string;
  // Where the activity log is kept. Without one it lasts only as long as the session.
  activity?: { append(entry: Activity): void; read(): Activity[] };
  // How long a remote grant waits for its agent and may sit unused, and how far apart an agent's
  // posts to the agent line are. Tests run these short.
  agentTimes?: { graceMs?: number; idleMs?: number; lineMs?: number };
  // Initial OS appearance (dark vs light) for resolving System theme; updated via setOsDark().
  osDark?: boolean;
};

// An agent as the session knows it. Everything that says who it is comes from the config.
type AgentRuntime = {
  def: AgentDef;
  status: AgentStatus;
  // The status was set by Bulkhead from what the agent did, not by the agent: it fades.
  statusAuto: boolean;
  // Connections open now, as the bridge counts them.
  links: number;
  linkedAt: number | null;
  // When its last connection closed. A remote grant waits only so long from here.
  unlinkedAt: number | null;
  // When it last sent a page anything.
  usedAt: number;
};

// What is showing in the agent area in place of your own space's page: an agent's own tabs
// (space null), what it has from one space, or one grant of it.
type Watch = { agent: string; space: string | null; grant: string | null; item: string | null };

// A download this session, newest first in the list.
type DownloadEntry = {
  id: string;
  spaceId: string;
  spaceName: string;
  name: string;
  file: string;
  state: DownloadState;
  received: number;
  total: number;
  download: EngineDownload;
};

type Item = {
  id: string;
  spaceId: string;
  // A companion page belongs to its originating space's identity (spaceId) and is shown in the panel on the right.
  kind: 'tab' | 'app' | 'companion';
  appId: string | null;
  // Companion group id for kind === 'companion' (null for tabs/apps).
  companionGroupId: string | null;
  // Set for a page in an incognito companion group: the throwaway identity it lives in, which is
  // not its space's.
  side: string | null;
  url: string;
  title: string;
  favicon: string | null;
  state: ItemState;
  view: EngineView | null;
  snapshot: SleepSnapshot | null;
  visible: boolean;
  hiddenAt: number | null;
  override: PolicyName | null;
  policy: PolicyName;
  policyFrom: string;
  keepAwake: boolean;
  soundEndedAt: number | null;
  asksBeforeLeaving: boolean;
  protect: { audible: boolean; media: boolean; capture: boolean; upload: boolean; download: boolean };
  facts: PageFacts | null;
  interacted: boolean;
  loading: boolean;
  nav: NavState;
  error: string | null;
  // Number of consecutive CDP resume failures on a live frozen view; after a transient retry fails
  // again on a visible view, doResume() snapshots and recreates the view instead of staying stuck.
  resumeFailures?: number;
  // Set while we are intentionally closing the view (sleep/remove/resume-recovery) so the 'closed'
  // listener does not treat it as the page closing itself.
  closing: boolean;
  navDirty: boolean;
  op: Promise<void>;
  pending: number;
  retryAt: number;
  // The page's server is asking for a user name and password. `retry`: it asked again after
  // being given one.
  signIn?: { request: SignInRequest; retry: boolean } | null;
  // Which server's request was last answered, to know a second asking for a refusal.
  signInTried?: string | null;
  // The load in flight, or the last one, failed. Its error stays until another load starts.
  failedLoad?: boolean;
  // That load was refused over its server's certificate: what was wrong with it.
  cert?: CertificateProblem | null;
  // In an agent's hands: the grant it is part of. It stays in its space's lists, in its slot;
  // an agent's scope is exactly the items whose grant is one of its own.
  grant: string | null;
  // Who may drive it while it's lent.
  controller: Controller;
  // Within its grant: the tab or app it was opened from. Null for the tab or app that was lent.
  lentFrom: string | null;
  // Pages that can reach each other through window.opener share this, and are lent and
  // returned together.
  family: string;
  // The agent that asked for this tab, when one did. It may close it again.
  openedBy: string | null;
  // Opt-in status bar unread/alert count state (never exposed to agents).
  count: ItemCount;
  // Set once an item has been lent to an agent so timers/scripts planted while lent cannot spoof
  // counts after return; cleared only after a user-initiated reload/navigation or fresh wake.
  countTainted: boolean;
  clearCountTaintOnLoad: boolean;
  // media state (MediaSession + HTMLMediaElement fallback; never exposed to agents).
  engineMediaPlaying: boolean;
  media: ItemMedia;
  // Set once lent to an agent: skips page MediaSession handlers (fallbackOnly) until user reload/wake.
  mediaTainted: boolean;
  // Main-side mute backstop state for mediaTainted tabs when Pause/Stop/Silence does not stop audio.
  mediaPauseEnforced: boolean;
  mediaBackstopMuted: boolean;
  mediaBackstopTimer: ReturnType<typeof setTimeout> | null;
  mediaSteadyTimer: ReturnType<typeof setTimeout> | null;
  // H4: Keep site-fence guard active until a post-scripted reload commits a fresh document.
  clearGuardOnLoad: boolean;
  clearGuardTimer: ReturnType<typeof setTimeout> | null;
  // H5 fail-closed: keep shield up on scripted Take Control until the forced reload commits a fresh document.
  unshieldOnLoad: boolean;
  // Last committed http(s) URL, used as fallback target when force-resetting a non-http(s) document (blob:, data:, etc.).
  lastWebUrl: string;
};

type SpaceRuntime = {
  id: string;
  tabs: string[];
  apps: Map<string, string>; // app id → item id
  active: string | null;
  opened: boolean;
  partition: Partition | null;
  // What's loaded here, by the extension's id in the config.
  extensions: Map<string, ExtensionHandle>;
  // One load or unload at a time per space.
  extensionWork: Promise<void>;
  muted: boolean;
  lastUsedAt: number;
  // Space sleep: its tabs are asleep and its extensions unloaded, until you come back.
  asleep: boolean;
  // Space doze: non-counted tabs are asleep and extensions unloaded, while counted apps stay live.
  dozing: boolean;
  // Each app's site icon as last seen, by app id: shown on the app bar while the app isn't open.
  icons: Map<string, string>;
  // Last-known unread counts for non-incognito spaces (shown stale before live / under pressure).
  savedCounts: Map<string, SavedCount>;
  // Strictly per-Space sanitized visit history for local inline address-bar autocomplete
  // (never populated for incognito spaces, lent items, companion panels, or agent spaces).
  history: SavedVisit[];
  historyVersion: number;
};

type ResolvedApp = { def: AppDef; url: string; needs: string | null; template: { id: string; name: string } | null; group: { id: string; name: string; lifecycle?: PolicyName } | null };

// What a warp asks for. `restored`: a standing grant being lent again at the start.
export type LendRequest = { what: 'tab' | 'app' | 'group'; id: string; agent: string; space?: string; mode?: AgentMode; sites?: string | readonly string[]; note?: string; restored?: boolean };

type LendPlan = { agent: AgentRuntime; remote: boolean; space: SpaceDef; rt: SpaceRuntime; what: GrantWhat; label: string; roots: Item[]; apps: GrantApp[]; linked: Item[]; mode: AgentMode; sites: string[] | null; standing: boolean };

export const MODE_WORDS: Record<AgentMode, string> = { read_only: 'read-only', interactive: 'interactive', scripted: 'interactive with scripts' };
export { MODE_LABELS };
// How many lines of the activity log are kept in memory when nothing keeps it on disk.
const MAX_ACTIVITY = 2000;
// A picture of a lent page is kept at most this often, where a space asks for them.
const PICTURE_EVERY_MS = 4000;
// "Working", when Bulkhead set it from what an agent did, fades this long after it stops.
const WORKING_FADE_MS = 30_000;
// Commands that drive the page showing. On a page an agent is driving they wait for you to take
// control.
const DRIVES_PAGE = new Set<Command['type']>(['navigate', 'back', 'forward', 'reload', 'stop', 'home']);
// Commands that are about your own space: they leave the agent area.
const LEAVES_WATCH = new Set<Command['type']>(['select-space', 'cycle-space', 'new-tab', 'cycle-tab', 'tab-index', 'reopen-closed']);

const MAX_CLOSED = 25;
const MAX_DOWNLOADS = 30;
// A site icon kept for the app bar is a small picture; anything larger isn't kept.
const MAX_SITE_ICON = 64 * 1024;
// Rearranging switches itself off when nothing has been moved for this long, so a forgotten
// "rearrange" never leaves the layout loose.
export const ARRANGE_IDLE_MS = 120_000;
// The commands that move something in the layout.
const MOVES = new Set<Command['type']>(['move-space', 'move-rail', 'move-app', 'set-app-group', 'move-bar-group', 'promote-tab', 'template-add-tab', 'template-add-app']);

// An icon as it's kept in the config: short text, cut on a whole character. Undefined for none.
function cleanIcon(text: string | undefined): string | undefined {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return undefined;
  if (hasImageIconPrefix(trimmed)) return isImageIconRef(trimmed) ? trimmed : undefined;
  let out = '';
  for (const ch of trimmed) {
    if (out.length + ch.length > MAX_ICON) break;
    out += ch;
  }
  return out || undefined;
}

export class Browser {
  private readonly engine: Engine;
  private readonly deps: BrowserDeps;
  private readonly now: () => number;
  private readonly mediaBackstopMs: number;
  private readonly newId: () => string;
  private readonly items = new Map<string, Item>();
  private readonly spaces = new Map<string, SpaceRuntime>();
  private readonly listeners = new Set<() => void>();
  private activeSpace: string | null = null;
  private killLatched = false;
  private stage: Rect | null = null;
  private companionStage: Rect | null = null;
  // Something drawn by the shell is covering the page: the quick switcher, or a picture of the
  // page while a region is being chosen. The page itself is taken off screen meanwhile.
  // Throwaway identities made this session for incognito companion groups, and which Space owns each.
  private readonly sides = new Set<string>();
  private readonly sideOwners = new Map<string, string>();
  private cover: 'switcher' | 'region' | 'markup' | 'look' | 'import-migrate' | 'link-picker' | 'settings' | null = null;
  // FIFO queue of incoming external URLs waiting for a Space Picker decision (decision D36).
  private linkQueue: { id: string; url: string; host: string; lockedRuleSuppressed: boolean; bypassedRule: boolean }[] = [];
  // Inline warning/feedback shown inside the Settings panel (e.g. blocked link rule update).
  private settingsNotice: string | null = null;
  // Previous normal space to return to when the last ephemeral Incognito tab closes.
  private ephemeralReturnSpace: string | null = null;
  // What the appearance panel is editing, while it's open.
  private lookTarget: { kind: 'space' | 'app' | 'companion-app'; id: string } | null = null;
  // Import & Migrate stage state (whether opened straight into the 30-day Ghosted hold view).
  private importGhosted = false;
  private importRevision = 0;
  private lastGhostPruneAt = 0;
  // Rearranging: on, the shell lets spaces, groups and apps be dragged. It is never saved, so
  // every start is with the layout held still.
  private arranging = false;
  private arrangeAt = 0;
  private markupShot: { file: string; png: Uint8Array } | null = null;
  private regionShot: { png: Uint8Array; item: Item; scale: number } | null = null;
  private lastCapture: string | null = null;
  // The notice about that screenshot, while the notice still says so: it offers Copy and Mark Up.
  private noticeCapture: string | null = null;
  private resolved: Resolved;
  private closed: SavedClosed[] = [];
  private notice: string | null = null;
  // The notice is about this finished download, while the notice still says so.
  private noticeDownload: { id: string; text: string } | null = null;
  private downloads: DownloadEntry[] = [];
  // Certificates accepted although they can't be checked: space → server → the certificate.
  // Kept in the saved state too, except for an incognito space.
  private readonly certs = new Map<string, Map<string, SavedCertificate>>();
  // Find in page: on which page, for what, and which match of how many is marked. `stale`: the
  // page has gone somewhere else since, so the search is run again when it has loaded.
  private finding: { itemId: string; text: string; current: number; total: number; stale: boolean } | null = null;
  private findText = '';
  private focusFind = 0;
  private focusAddress = 0;
  private focusShell = 0;
  private statusUrl = '';
  private pressure = false;
  // global media hub state (persisted in SavedState.media).
  private mediaVolume = 1;
  private mediaMuted = false;
  private mediaPinned: string | null = null;
  private mediaSolo: string | null = null;
  private osDark = true;
  private stopped = false;
  private unsaved = false;
  private savedAt = 0;
  // Agents, from the config, and what each holds. A page is in an agent's hands exactly while
  // its item names one of that agent's grants.
  private readonly agents = new Map<string, AgentRuntime>();
  private readonly grants = new Map<string, Grant>();
  // Blocked off-site requests per grant (grant.id -> registrable site -> state). Hostname/site only:
  // never full URL, path, query, or headers. Cleared immediately on return or kill switch.
  private readonly blockedSites = new Map<string, Map<string, { site: string; types: string[]; status: BlockedSiteStatus; itemId: string; dismissed: boolean; at: number }>>();
  private readonly agentListeners = new Set<(event: AgentEvent) => void>();
  // MCP as it is set: whether agents can connect at all, and the networks to listen on.
  private mcpNow: McpSettings = DEFAULT_MCP;
  private readonly line: AgentLine;
  private watch: Watch | null = null;
  private nudge = 0;
  // The sheet that asks before something is lent, while it's open, and the agent lent to last.
  private warpAsk: { what: 'tab' | 'app' | 'group'; id: string; space: string | null; agent: string } | null = null;
  private focusWarp = 0;
  private lastWarpAgent: string | null = null;
  // The activity log's last lines, and the last one written, to leave out a repeat.
  private readonly activity: Activity[] = [];
  private lastActivity: Activity | null = null;
  // When a picture was last kept of a lent page, by item.
  private readonly pictured = new Map<string, number>();
  // Memoized per-Space autocomplete candidate list to avoid rebuilding on every shell state push.
  private autocompleteCache: { key: string; entries: AutocompleteEntry[] } | null = null;
  // Privacy Lock (screen-share & remote-support safe mode): hides all non-exempt spaces cleanly
  // without closing or reloading their live tabs, and requires deliberate unlock to restore.
  private privacyLock: {
    keptSpaceId: string | null;
    previousSpaceId: string | null;
    previousWatch: Watch | null;
    previousCompanionOpen: string | null;
    visibleAtLock: Set<string>;
    onePassword: OnePasswordLockStatus;
    onePasswordDetail: string;
    unlocking: boolean;
  } | null = null;

  constructor(deps: BrowserDeps) {
    this.deps = deps;
    this.engine = deps.engine;
    this.now = deps.now ?? Date.now;
    this.mediaBackstopMs = deps.mediaBackstopMs ?? 500;
    let seq = 0;
    this.newId = deps.newId ?? (() => `${this.now().toString(36)}${(seq++).toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`);
    this.line = new AgentLine(() => `ln-${this.newId()}`, deps.agentTimes?.lineMs);
    this.osDark = deps.osDark ?? true;
    this.resolved = resolveDefaults(this.config);
    this.mcpNow = readMcp(deps.state.data.mcp);
    this.engine.on('action', (spaceId) => {
      if (this.privacyLock && this.privacyLock.onePassword === 'manual') {
        const actions = this.engine.actions(spaceId, null);
        const op = actions.find((a) => /1password/i.test(a.name) || a.lock !== null);
        if (op?.lock === 'locked') {
          this.privacyLock.onePassword = 'locked';
          this.privacyLock.onePasswordDetail = '1Password locked';
          this.changed();
          return;
        }
      }
      if (spaceId === this.activeSpace) this.changed();
    });
    this.engine.on('download', (download) => this.onDownload(download));
    this.engine.on('extension-open-tab', (req) => this.onExtensionOpenTab(req));
    this.engine.on('extension-update-tab', (req) => this.onExtensionUpdateTab(req));
    this.engine.on('extension-close-tab', (req) => this.onExtensionCloseTab(req));
  }

  private get config(): Config {
    return this.deps.config.config;
  }

  private get clock(): Clock {
    return { minuteMs: this.deps.minuteMs ?? 60_000, graceMin: this.resolved.graceMin, policies: this.resolved.policies, pressure: this.pressure };
  }

  private log(source: string, message: string, extra?: unknown): void {
    this.deps.log(source, message, extra);
  }

  // A space as the config has it, the ephemeral Incognito session when open, or an agent's own space.
  private spaceDef(id: string): SpaceDef | undefined {
    const space = spaceById(this.config, id);
    if (space) return space;
    if (id === EPHEMERAL_INCOGNITO_SPACE_ID && this.spaces.has(EPHEMERAL_INCOGNITO_SPACE_ID)) {
      return {
        id: EPHEMERAL_INCOGNITO_SPACE_ID,
        name: 'Incognito',
        color: '#7b8794',
        icon: 'mask',
        incognito: true,
        privacy_lock_exempt: true,
      };
    }
    const agent = this.agents.get(ownerOfSpace(id) ?? '');
    return agent && hasOwnSpace(agent.def) ? { id, name: `${agent.def.name} (its own tabs)`, color: agent.def.color ?? DEFAULT_AGENT_COLOR } : undefined;
  }

  private label(item: Item): string {
    const space = this.spaceDef(item.spaceId);
    return `${space?.name ?? item.spaceId} ${item.kind} (${hostOf(item.url) || 'blank'})`;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    if (this.stopped) return;
    this.unsaved = true;
    for (const l of this.listeners) l();
  }

  /* ---------- startup and restore ---------- */

  // Brings back what was open. Only the space you were in is opened; the rest stay unopened, and
  // every restored page stays asleep until you look at it.
  start(): void {
    const saved = this.deps.state.data;
    this.closed = saved.closed.filter((c) => spaceById(this.config, c.spaceId)).slice(0, MAX_CLOSED);
    this.mcpNow = readMcp(saved.mcp);
    const savedVol = clampVolume(saved.media?.volume);
    this.mediaVolume = savedVol ?? 1;
    this.mediaMuted = Boolean(saved.media?.muted);
    this.pruneExpiredGhosted(this.now(), false);
    this.syncAgents();
    for (const space of this.config.spaces) this.restoreSpace(space, saved);
    const order = railOrder(this.config).filter((id) => !isGhostedSpaceDef(spaceById(this.config, id)));
    const savedValid = saved.activeSpace && this.spaces.has(saved.activeSpace) && !isGhostedSpaceDef(spaceById(this.config, saved.activeSpace));
    const first = savedValid ? saved.activeSpace! : (order[0] ?? null);
    if (first) this.selectSpace(first, { focus: false });
    void this.restoreStanding();
    this.changed();
  }

  private restoreSpace(space: SpaceDef, saved: SavedState): SpaceRuntime {
    const rt: SpaceRuntime = { id: space.id, tabs: [], apps: new Map(), active: null, opened: false, partition: null, extensions: new Map(), extensionWork: Promise.resolve(), muted: false, lastUsedAt: this.now(), asleep: false, dozing: false, icons: new Map(), savedCounts: new Map(), history: [], historyVersion: 0 };
    this.spaces.set(space.id, rt);
    if (!space.incognito && !this.certs.has(space.id)) {
      const rawEntries = Object.entries(saved.certificates?.[space.id] ?? {});
      const kept = rawEntries.filter(([server, c]) => c && typeof c.fingerprint === 'string' && isPrivateCertServer(server));
      if (kept.length) this.certs.set(space.id, new Map(kept));
      if (kept.length !== rawEntries.length) this.saveCertificates(space.id);
    }
    const s = saved.spaces[space.id];
    // An incognito space keeps its layout and nothing else.
    if (!s || space.incognito) return rt;
    rt.muted = Boolean(s.muted);
    rt.history = ownerOfSpace(space.id) ? [] : sanitizeSavedHistory(s.history);
    if (rt.history.length) rt.historyVersion += 1;
    for (const [appId, icon] of Object.entries(s.icons ?? {})) if (typeof icon === 'string') rt.icons.set(appId, icon);
    for (const [appId, c] of Object.entries(s.counts ?? {})) {
      if (c && typeof c.n === 'number' && Number.isFinite(c.n) && c.n > 0 && typeof c.at === 'number') {
        rt.savedCounts.set(appId, { n: Math.floor(c.n), at: c.at });
      }
    }
    for (const t of s.tabs) {
      if (this.items.has(t.id)) continue;
      const item = this.makeItem(space.id, 'tab', null, t);
      rt.tabs.push(item.id);
    }
    const apps = new Map(this.appsOf(space).map((a) => [a.def.id, a]));
    for (const [appId, a] of Object.entries(s.apps ?? {})) {
      const app = apps.get(appId);
      if (!app || app.needs) continue;
      // A Return app starts every session at its marked page; a Follow app where you left it.
      const from = app.def.mode === 'follow' ? a : { id: a.id, url: app.url, title: app.def.name, favicon: a.favicon };
      const item = this.makeItem(space.id, 'app', appId, { ...from, id: appItemId(space.id, appId) });
      rt.apps.set(appId, item.id);
    }
    if (s.active && this.items.has(s.active)) rt.active = s.active;
    else rt.active = rt.tabs[0] ?? null;
    return rt;
  }

  private makeItem(spaceId: string, kind: Item['kind'], appId: string | null, from: Partial<SavedItem> & { id: string }): Item {
    const url = from.url ?? '';
    const blank = !url || url === 'about:blank';
    const snap = from.snapshot && from.snapshot.entries.length ? from.snapshot : blank ? null : { entries: [{ url, title: from.title ?? '' }], index: 0 };
    const item: Item = {
      id: from.id,
      spaceId,
      kind,
      appId,
      companionGroupId: null,
      side: null,
      url: blank ? '' : url,
      title: from.title ?? '',
      favicon: from.favicon ?? null,
      state: snap ? 'sleeping' : 'blank',
      view: null,
      snapshot: snap ? { ...snap, url, title: from.title ?? '', session: null, sleptAt: this.now() } : null,
      visible: false,
      hiddenAt: this.now(),
      override: from.override ?? null,
      policy: 'standard',
      policyFrom: '',
      keepAwake: Boolean(from.keepAwake),
      soundEndedAt: null,
      asksBeforeLeaving: false,
      protect: { audible: false, media: false, capture: false, upload: false, download: false },
      facts: null,
      interacted: false,
      loading: false,
      nav: { url, canGoBack: Boolean(snap && snap.index > 0), canGoForward: Boolean(snap && snap.index < snap.entries.length - 1) },
      error: null,
      closing: false,
      navDirty: false,
      op: Promise.resolve(),
      pending: 0,
      retryAt: 0,
      grant: null,
      controller: 'user',
      lentFrom: null,
      family: from.id,
      openedBy: null,
      count: emptyCount(),
      countTainted: false,
      clearCountTaintOnLoad: false,
      engineMediaPlaying: false,
      media: emptyMedia(),
      mediaTainted: false,
      mediaPauseEnforced: false,
      mediaBackstopMuted: false,
      mediaBackstopTimer: null,
      mediaSteadyTimer: null,
      clearGuardOnLoad: false,
      clearGuardTimer: null,
      unshieldOnLoad: false,
      lastWebUrl: /^https?:\/\//i.test(url) ? url : '',
    };
    this.items.set(item.id, item);
    this.refreshPolicy(item);
    return item;
  }

  /* ---------- spaces ---------- */

  // Creates the space's partition and loads its extensions, the first time the space is used.
  private ensureOpen(spaceId: string): SpaceRuntime | null {
    const rt = this.spaces.get(spaceId);
    const space = this.spaceDef(spaceId);
    if (!rt || !space) return null;
    rt.lastUsedAt = this.now();
    if (rt.opened && rt.partition) {
      if (rt.asleep || rt.dozing) {
        // Back from space sleep or doze: extensions load again so 1Password reconnects cleanly.
        rt.asleep = false;
        rt.dozing = false;
        this.log('space', `woke ${space.name}`);
        void this.loadExtensions(rt);
      }
      return rt;
    }
    rt.partition = this.engine.partition(spaceId, { wipeOnClose: Boolean(space.incognito), proxy: space.proxy });
    for (const [server, c] of this.certs.get(spaceId) ?? []) if (isPrivateCertServer(server)) this.engine.trustCertificate(rt.partition, server, c.fingerprint);
    rt.opened = true;
    rt.dozing = false;
    this.log('space', `opened ${space.name}${space.incognito ? ' (incognito)' : ''}`);
    void this.loadExtensions(rt);
    return rt;
  }

  // Makes what's loaded in a space match the config: unloads what no longer belongs there and
  // loads what does. Called when a space opens, wakes, or the config changes.
  private loadExtensions(rt: SpaceRuntime): Promise<void> {
    rt.extensionWork = rt.extensionWork.then(() => this.syncExtensions(rt)).catch((e: Error) => this.log('extension', e.message));
    return rt.extensionWork;
  }

  private async syncExtensions(rt: SpaceRuntime): Promise<void> {
    const partition = rt.partition;
    if (!partition || rt.asleep || rt.dozing) return;
    // An agent's own space or ephemeral Incognito session gets none of your extensions: a password
    // manager loaded there would expose your vault outside your normal Spaces.
    const wanted = ownerOfSpace(rt.id) || rt.id === EPHEMERAL_INCOGNITO_SPACE_ID ? [] : extensionsFor(this.config, rt.id);
    for (const [defId, handle] of [...rt.extensions]) {
      if (wanted.some((d) => d.id === defId)) continue;
      rt.extensions.delete(defId);
      await this.engine.unloadExtension(partition, handle.id);
      this.log('extension', `${handle.name} unloaded from ${this.spaceDef(rt.id)?.name ?? rt.id}`);
      this.changed();
    }
    for (const def of wanted) {
      if (rt.extensions.has(def.id)) continue;
      try {
        const dir = await this.deps.extensions.resolve(def);
        if (!dir || rt.partition !== partition || rt.asleep) continue;
        const handle = await this.engine.loadExtension(partition, dir);
        rt.extensions.set(def.id, handle);
        this.log('extension', `${def.name} v${handle.version} loaded in ${spaceById(this.config, rt.id)?.name ?? rt.id}`);
        // An extension added by its Web Store ID gets its real name once it's here.
        if (def.name === def.store_id && handle.name) this.edit((c) => ({ ...c, extensions: (c.extensions ?? []).map((x) => (x.id === def.id ? { ...x, name: handle.name } : x)) }));
      } catch (e) {
        this.log('extension', `${def.name} couldn't be loaded: ${(e as Error).message}`);
        this.notice = `${def.name} couldn't be loaded: ${(e as Error).message}`;
      }
      this.changed();
    }
  }

  /* ---------- privacy lock ---------- */

  private isSpaceAudible(spaceId: string): boolean {
    for (const item of this.items.values()) if (item.spaceId === spaceId && item.protect.audible) return true;
    return false;
  }

  private isSpaceLent(spaceId: string): boolean {
    for (const grant of this.grants.values()) if (grant.what.kind !== 'own' && grant.space === spaceId) return true;
    return false;
  }

  private recordSpaceUsed(spaceId: string): void {
    const map = (this.deps.state.data.spaceLastUsedAt ??= {});
    map[spaceId] = this.now();
    this.deps.state.touch();
  }

  // Whether a space (or a real incognito companion side partition) may be seen or interacted with
  // right now. When Privacy Lock is off, every space is allowed. When Privacy Lock is on (an
  // ephemeral screen-share session lock; restarting Bulkhead starts fresh), only spaces marked
  // `privacy_lock_exempt` (plus the space explicitly kept via "Lock (Keep Current Space)") AND
  // already visible at lock time (for Searchable Groups, in the group's active/recent working set)
  // are allowed. Configured Space IDs are always checked directly first so a Space whose ID happens to
  // contain `.cg.` can never inherit another Space's exemption.
  isSpaceAllowed(spaceId: string): boolean {
    if (!this.privacyLock) return true;
    if (spaceId === EPHEMERAL_INCOGNITO_SPACE_ID) return true;
    const direct = spaceById(this.config, spaceId);
    if (direct) {
      return isSpaceVisibleUnderPrivacyLock({
        spaceId: direct.id,
        privacyLockExempt: Boolean(direct.privacy_lock_exempt),
        keptSpaceId: this.privacyLock.keptSpaceId,
        visibleAtLock: this.privacyLock.visibleAtLock,
      });
    }
    const owner = this.sideOwners.get(spaceId);
    if (owner) return this.isSpaceAllowed(owner);
    const sideMatch = this.companionGroups().find((g) => g.group.incognito && sideKey(g.space.id, g.group.id) === spaceId);
    if (sideMatch) return this.isSpaceAllowed(sideMatch.space.id);
    return this.privacyLock.keptSpaceId === spaceId;
  }

  private hiddenSpaceCount(): number {
    if (!this.privacyLock) return 0;
    let hidden = 0;
    for (const s of this.config.spaces) if (!this.isSpaceAllowed(s.id)) hidden += 1;
    return hidden;
  }

  private privacyLockView(): PrivacyLockView | null {
    if (!this.privacyLock) return null;
    return {
      active: true,
      hiddenCount: this.hiddenSpaceCount(),
      keptSpaceId: this.privacyLock.keptSpaceId,
      onePassword: this.privacyLock.onePassword,
      onePasswordDetail: this.privacyLock.onePasswordDetail,
    };
  }

  private async engagePrivacyLock(keepCurrent = false): Promise<void> {
    // Never widen visibility while already locked: unlocking requires deliberate authentication.
    if (this.privacyLock) return;
    this.engine.closeActionPopups();
    const previousSpaceId = this.activeSpace;
    const previousWatch = this.watch;
    const previousCompanionOpen = this.panel.open;
    const keptSpaceId = keepCurrent && previousSpaceId && spaceById(this.config, previousSpaceId) ? previousSpaceId : null;

    this.cover = null;
    this.linkQueue = [];
    this.settingsNotice = null;
    this.lookTarget = null;
    this.importGhosted = false;
    this.warpAsk = null;
    this.regionShot = null;
    this.markupShot = null;
    this.arranging = false;
    this.notice = null;
    this.noticeDownload = null;
    this.noticeCapture = null;
    this.statusUrl = '';

    // Snapshot which spaces were already visible on the rail BEFORE hiding/switching spaces.
    // For Searchable Groups, only spaces in the group's active/recent working set are eligible
    // to stay visible (and only if also privacy_lock_exempt or keptSpaceId).
    const lentSpaceIds = new Set<string>();
    for (const grant of this.grants.values()) if (grant.what.kind !== 'own') lentSpaceIds.add(grant.space);
    const audibleSpaceIds = new Set<string>();
    for (const item of this.items.values()) if (item.protect.audible) audibleSpaceIds.add(item.spaceId);
    const visibleAtLock = computePrivacyLockVisibleSpaceIds(this.config, {
      activeSpaceId: previousSpaceId,
      spaceLastUsedAt: this.deps.state.data.spaceLastUsedAt,
      lentSpaceIds,
      audibleSpaceIds,
      now: this.now(),
    });

    this.privacyLock = {
      keptSpaceId,
      previousSpaceId,
      previousWatch,
      previousCompanionOpen,
      visibleAtLock,
      onePassword: 'none',
      onePasswordDetail: '',
      unlocking: false,
    };

    if (this.watch && this.watch.space && !this.isSpaceAllowed(this.watch.space)) {
      this.watch = null;
    }

    if (!this.activeSpace || !this.isSpaceAllowed(this.activeSpace)) {
      const next = railOrder(this.config).find((id) => this.isSpaceAllowed(id)) ?? null;
      this.activeSpace = next;
      if (next) this.ensureOpen(next);
    }

    // Conceal every locked space AND its incognito companion side partitions (plus agent spaces)
    // at the engine layer FIRST (hides existing sized popups, blocks new popups, permission
    // sheets, alert()/confirm() dialogs, and print panels).
    const toHide = new Set<string>();
    for (const s of this.config.spaces) if (!this.isSpaceAllowed(s.id)) toHide.add(s.id);
    for (const id of this.spaces.keys()) if (!this.isSpaceAllowed(id)) toHide.add(id);
    for (const side of this.sides) if (!this.isSpaceAllowed(side)) toHide.add(side);
    for (const id of toHide) this.engine.setSpaceHidden(id, true);

    // Immediately detach any visible WebContentsView from locked spaces so nothing flashes.
    for (const item of this.items.values()) {
      if (!this.isSpaceAllowed(item.spaceId) && item.view && !item.view.isDestroyed()) {
        item.visible = false;
        item.hiddenAt = this.now();
        this.engine.place(item.view, null);
      }
    }
    await this.layout();
    this.log('privacy-lock', `engaged (${this.hiddenSpaceCount()} space(s) hidden${keptSpaceId ? ', keeping current space' : ''})`);
    this.changed();

    // Honestly attempt automatic 1Password lock after views are already concealed.
    const lockRef = this.privacyLock;
    if (this.deps.ui.lockOnePassword) {
      try {
        const res = await this.deps.ui.lockOnePassword();
        if (this.privacyLock === lockRef) {
          lockRef.onePassword = res.status;
          lockRef.onePasswordDetail = res.detail;
          this.changed();
        }
      } catch (e) {
        this.log('privacy-lock', `1Password lock check failed: ${(e as Error).message}`);
        if (this.privacyLock === lockRef) {
          lockRef.onePassword = 'manual';
          lockRef.onePasswordDetail = 'Lock 1Password manually (⇧⌘L)';
          this.changed();
        }
      }
    }
  }

  private async unlockPrivacyLock(): Promise<void> {
    const lock = this.privacyLock;
    if (!lock || lock.unlocking) return;
    lock.unlocking = true;
    let ok = false;
    try {
      ok = this.deps.ui.authenticateUnlock
        ? await this.deps.ui.authenticateUnlock()
        : await this.deps.ui.confirm({
            message: 'Unlock Privacy Lock?',
            detail: 'Hidden Spaces and their names will become visible on screen again.',
            confirm: 'Unlock',
          });
    } finally {
      lock.unlocking = false;
    }
    if (!ok || this.privacyLock !== lock) return;

    this.privacyLock = null;
    const toUnhide = new Set<string>();
    for (const s of this.config.spaces) toUnhide.add(s.id);
    for (const id of this.spaces.keys()) toUnhide.add(id);
    for (const side of this.sides) toUnhide.add(side);
    for (const id of toUnhide) this.engine.setSpaceHidden(id, false);
    // Restore the space that was active before lock if we had switched away from it.
    if (lock.previousSpaceId && this.spaces.has(lock.previousSpaceId)) {
      const wasHidden = !lock.keptSpaceId && !spaceById(this.config, lock.previousSpaceId)?.privacy_lock_exempt;
      if (this.activeSpace === null || wasHidden) {
        this.activeSpace = lock.previousSpaceId;
        this.deps.state.data.activeSpace = lock.previousSpaceId;
      }
    }
    if (lock.previousWatch && !this.watch) this.watch = lock.previousWatch;
    if (lock.previousCompanionOpen && this.panel.open === null) this.panel.open = lock.previousCompanionOpen;

    this.log('privacy-lock', 'unlocked; restoring hidden spaces without reload');
    // If the Space Picker was open while locked (e.g. user clicked "Unlock Privacy Lock" from it),
    // keep it open so the newly unlocked Spaces appear immediately for selection.
    if (this.cover === 'link-picker' && this.linkQueue.length > 0) this.focusShell += 1;
    await this.layout();
    if (this.cover === null) this.focusActive();
    this.changed();
  }

  /* ---------- extension tab routing (chrome.tabs / openOptionsPage / popup links) ---------- */

  private isTrustedExtensionUrl(spaceId: string, extensionId: string, url: string): boolean {
    if (url === '') return true;
    if (isAllowedUrl(url)) return true;
    const rt = this.spaces.get(spaceId);
    if (!rt) return false;
    let loaded = false;
    for (const h of rt.extensions.values()) {
      if (h.id === extensionId) {
        loaded = true;
        break;
      }
    }
    if (!loaded) return false;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'chrome-extension:' && parsed.host.toLowerCase() === extensionId.toLowerCase();
    } catch {
      return false;
    }
  }

  private onExtensionOpenTab(req: {
    spaceId: string;
    extensionId: string;
    url: string;
    active: boolean;
    resolve: (tab: { id: number; url: string; title: string; active: boolean } | null) => void;
  }): void {
    const { spaceId, extensionId, url, active, resolve } = req;
    if (ownerOfSpace(spaceId) || !this.isSpaceAllowed(spaceId) || !this.isTrustedExtensionUrl(spaceId, extensionId, url)) {
      return resolve(null);
    }
    const rt = this.ensureOpen(spaceId);
    if (!rt) return resolve(null);

    // Match Chrome's openOptionsPage behavior: if the exact chrome-extension:// URL is already
    // open in a tab in this Space, focus it instead of creating duplicates.
    if (url.startsWith('chrome-extension://') && active) {
      for (const tabId of rt.tabs) {
        const existing = this.items.get(tabId);
        if (existing && !existing.grant && existing.url === url && existing.view && !existing.view.isDestroyed()) {
          rt.active = existing.id;
          if (this.activeSpace === spaceId) {
            this.watch = null;
            this.cover = null;
            this.lookTarget = null;
            void this.layout().then(() => this.focusActive());
          }
          this.changed();
          return resolve({ id: existing.view.id, url: existing.url, title: existing.title, active: true });
        }
      }
    }

    const item = this.makeItem(spaceId, 'tab', null, { id: `t-${this.newId()}` });
    rt.tabs.push(item.id);
    if (url) this.loadTrusted(item, url);
    else this.newView(item);

    if (active) {
      rt.active = item.id;
      if (this.activeSpace === spaceId) {
        this.watch = null;
        this.cover = null;
        this.lookTarget = null;
        void this.layout().then(() => this.focusActive());
      }
    }
    this.changed();
    const viewId = item.view?.id ?? -1;
    resolve(viewId > 0 ? { id: viewId, url: item.url, title: item.title, active } : null);
  }

  private onExtensionUpdateTab(req: {
    spaceId: string;
    extensionId: string;
    tabId: number;
    url?: string;
    active?: boolean;
    resolve: (tab: { id: number; url: string; title: string; active: boolean } | null) => void;
  }): void {
    const { spaceId, extensionId, tabId, url, active, resolve } = req;
    if (ownerOfSpace(spaceId) || !this.isSpaceAllowed(spaceId)) return resolve(null);
    if (url !== undefined && !this.isTrustedExtensionUrl(spaceId, extensionId, url)) return resolve(null);
    const rt = this.spaces.get(spaceId);
    if (!rt) return resolve(null);
    const item = [...this.items.values()].find((i) => i.spaceId === spaceId && !i.grant && i.view?.id === tabId);
    if (!item) return resolve(null);
    if (url) this.loadTrusted(item, url);
    if (active) {
      rt.active = item.id;
      if (this.activeSpace === spaceId) {
        this.watch = null;
        this.cover = null;
        void this.layout().then(() => this.focusActive());
      }
    }
    this.changed();
    resolve({ id: item.view?.id ?? tabId, url: item.url, title: item.title, active: rt.active === item.id });
  }

  private onExtensionCloseTab(req: {
    spaceId: string;
    extensionId: string;
    tabId: number;
    resolve: (ok: boolean) => void;
  }): void {
    const { spaceId, tabId, resolve } = req;
    if (ownerOfSpace(spaceId) || !this.isSpaceAllowed(spaceId)) return resolve(false);
    const item = [...this.items.values()].find((i) => i.spaceId === spaceId && i.kind === 'tab' && !i.grant && i.view?.id === tabId);
    if (!item) return resolve(false);
    void this.removeItem(item, 'closed by extension', { remember: false, force: true }).then(() => resolve(true));
  }

  private selectSpace(id: string, { focus = true } = {}): void {
    if (!this.isSpaceAllowed(id)) return;
    const def = spaceById(this.config, id);
    if (isGhostedSpaceDef(def)) {
      this.openImportMigrate(true);
      return;
    }
    if (!this.ensureOpen(id)) return;
    // Going to a space of your own leaves the agent area, and a question about lending something
    // from where you were.
    this.watch = null;
    if (this.warpAsk && this.activeSpace !== id) this.warpAsk = null;
    this.cover = null;
    this.lookTarget = null;
    this.importGhosted = false;
    this.regionShot = null;
    this.markupShot = null;
    // A panel you didn't pin belongs to the moment: it goes when you change space.
    if (this.activeSpace && this.activeSpace !== id && this.panel.open && !this.panel.pinned) {
      void this.forgetIncognito(this.panel.open);
      this.panel.open = null;
    }
    if (focus && this.activeSpace && this.activeSpace !== id && this.spaces.has(this.activeSpace)) {
      this.recordSpaceUsed(this.activeSpace);
    }
    this.activeSpace = id;
    if (id !== EPHEMERAL_INCOGNITO_SPACE_ID) {
      this.deps.state.data.activeSpace = id;
      if (focus) this.recordSpaceUsed(id);
    }
    void this.layout().then(() => focus && this.focusActive());
    this.changed();
  }

  // Closes everything a space has open and forgets its partition for this session. An incognito
  // space's storage is wiped.
  private async closeSpace(id: string): Promise<void> {
    const rt = this.spaces.get(id);
    if (!rt) return;
    const space = this.spaceDef(id);
    for (const tabId of [...rt.tabs]) {
      const item = this.items.get(tabId);
      if (item) await this.removeItem(item, 'space closed', { remember: !space?.incognito, force: true });
    }
    for (const itemId of [...rt.apps.values()]) {
      const item = this.items.get(itemId);
      if (item) await this.removeItem(item, 'space closed', { remember: false, force: true });
    }
    for (const item of [...this.items.values()]) {
      if (item.kind === 'companion' && item.spaceId === id) await this.removeItem(item, 'space closed', { remember: false, force: true });
    }
    if (rt.partition) {
      const partition = rt.partition;
      rt.extensionWork = rt.extensionWork.then(() => this.engine.unloadExtensions(partition)).catch(() => {});
      await rt.extensionWork;
    }
    rt.extensions.clear();
    rt.opened = false;
    rt.asleep = false;
    rt.partition = null;
    rt.active = null;
    if (space?.incognito) this.certs.delete(id);
    if (space?.incognito && this.engine.hasPartition(id)) await this.engine.wipePartition(id).catch((e) => this.log('space', `wipe failed: ${(e as Error).message}`));
    if (id === EPHEMERAL_INCOGNITO_SPACE_ID) {
      this.spaces.delete(EPHEMERAL_INCOGNITO_SPACE_ID);
      if (this.activeSpace === EPHEMERAL_INCOGNITO_SPACE_ID) {
        const back =
          (this.ephemeralReturnSpace && this.isSpaceAllowed(this.ephemeralReturnSpace) && spaceById(this.config, this.ephemeralReturnSpace) ? this.ephemeralReturnSpace : null) ??
          railOrder(this.config).find((sid) => this.isSpaceAllowed(sid) && !isGhostedSpaceDef(spaceById(this.config, sid))) ??
          null;
        this.ephemeralReturnSpace = null;
        this.activeSpace = back;
        if (back) this.ensureOpen(back);
      }
      await this.layout();
    }
    this.log('space', `closed ${space?.name ?? id}`);
    this.changed();
  }

  private appsOf(space: SpaceDef): ResolvedApp[] {
    const out: ResolvedApp[] = [];
    const fill = (def: AppDef, template: ResolvedApp['template'], group: ResolvedApp['group'] = null): ResolvedApp => {
      const { url, needs } = layoutOps.fillUrl(def.url, space.variables);
      return { def, url, needs, template, group };
    };
    for (const tid of space.templates ?? []) {
      const tpl = this.config.templates?.find((t) => t.id === tid);
      if (tpl) for (const app of tpl.apps) out.push(fill(app, { id: tpl.id, name: tpl.name }));
    }
    for (const g of space.app_groups ?? []) for (const app of g.apps) out.push(fill(app, null, { id: g.id, name: g.name, lifecycle: g.lifecycle }));
    for (const app of space.apps ?? []) out.push(fill(app, null));
    return out;
  }

  /* ---------- items: tabs and apps ---------- */

  private refreshPolicy(item: Item): void {
    const space = this.spaceDef(item.spaceId);
    const beside = item.kind === 'companion' ? this.companionOf(item)?.group.apps.find((a) => a.id === item.appId) : null;
    const app = beside ? { def: beside, group: null } : item.appId && space ? this.appsOf(space).find((a) => a.def.id === item.appId) : null;
    const r = resolvePolicy({
      url: item.url,
      tabOverride: item.override,
      app: app ? { name: app.def.name, lifecycle: app.def.lifecycle } : null,
      group: app?.group ? { name: app.group.name, lifecycle: app.group.lifecycle } : null,
      space: space ? { name: space.name, apps: space.lifecycle?.apps, tabs: space.lifecycle?.tabs } : null,
      siteRules: this.config.site_rules ?? [],
      global: this.resolved.global,
    });
    item.policy = r.policy;
    item.policyFrom = r.from;
  }

  // Wires a live view to its item. The view's partition never changes after this.
  private attach(item: Item, view: EngineView): void {
    item.view = view;
    item.protect.audible = false;
    item.protect.media = false;
    item.protect.capture = false;
    item.protect.upload = false;
    item.protect.download = false;
    item.interacted = false;
    const mine = () => item.view === view;
    view.on('navigated', (nav, freshDocument) => {
      if (!mine()) return;
      if (freshDocument) {
        this.clearMediaSteadyTimer(item);
        item.protect.audible = false;
        item.protect.media = false;
        item.soundEndedAt = null;
        item.media = emptyMedia();
        item.engineMediaPlaying = false;
        if (this.mediaPinned === item.id) this.mediaPinned = null;
        if (item.clearCountTaintOnLoad && !item.grant) {
          item.countTainted = false;
          item.mediaTainted = false;
          item.clearCountTaintOnLoad = false;
          item.count = emptyCount();
          this.clearMediaBackstop(item, { applyMute: true });
        }
        if (item.clearGuardOnLoad && !item.grant) {
          this.clearPendingGuard(item, view);
        }
        if (item.unshieldOnLoad && item.controller === 'user') {
          item.unshieldOnLoad = false;
          this.engine.shield(view, false);
          if (item.visible) this.focusActive();
        }
      }
      const urlChanged = nav.url !== item.nav.url;
      if (urlChanged) {
        item.interacted = false;
        item.signInTried = null;
        // What was found was on the page that's gone.
        if (this.finding?.itemId === item.id) this.finding = { ...this.finding, current: 0, total: 0, stale: true };
      }
      item.nav = nav;
      item.url = nav.url === 'about:blank' ? '' : nav.url;
      if (/^https?:\/\//i.test(item.url)) item.lastWebUrl = item.url;
      if (item.url && !item.failedLoad && (urlChanged || freshDocument)) this.recordSpaceVisit(item, item.url);
      item.navDirty = true;
      // The engine says where the tab is once more when a load ends, a failed one too: that
      // mustn't wipe the reason the page isn't there.
      if (item.error && !item.failedLoad) {
        item.error = null;
        this.place(item);
      }
      this.refreshPolicy(item);
      this.aboutChanged(item);
      this.changed();
    });
    view.on('title', (title) => {
      if (!mine()) return;
      item.title = title;
      this.updateItemTitleCount(item, title);
      this.aboutChanged(item);
      this.changed();
    });
    view.on('badge', (n) => {
      if (!mine()) return;
      this.updateItemBadgeCount(item, n);
    });
    view.on('notified', () => {
      if (!mine()) return;
      this.updateItemNotified(item);
    });
    view.on('favicon', (icon) => {
      if (!mine()) return;
      item.favicon = icon;
      // An app keeps its site's icon for the app bar, for when it isn't open.
      if (item.kind === 'app' && item.appId && icon && icon.length <= MAX_SITE_ICON) this.spaces.get(item.spaceId)?.icons.set(item.appId, icon);
      this.changed();
    });
    view.on('loading', (loading) => {
      if (!mine()) return;
      item.loading = loading;
      if (loading) {
        item.failedLoad = false;
        item.cert = null;
      }
      if (loading && item.error) {
        item.error = null;
        this.place(item);
      }
      // The find bar is still open over a page that has just arrived: look in the new page.
      if (!loading && this.finding?.itemId === item.id && this.finding.stale) {
        this.finding.stale = false;
        if (this.finding.text) this.engine.find(view, this.finding.text);
      }
      if (!loading && item.kind === 'app' && !item.grant && !item.countTainted && item.title && item.count.n === null && !item.count.sawBadge) {
        this.updateItemTitleCount(item, item.title);
      }
      this.changed();
    });
    view.on('sign-in', (request) => {
      if (!mine()) return void request?.cancel();
      item.signIn = request ? { request, retry: item.signInTried === `${request.host} ${request.realm}` } : null;
      if (request) {
        this.log('tab', `${this.label(item)}: ${request.proxy ? 'the proxy ' : ''}${request.host} asks for a user name and password${item.signIn?.retry ? ' again' : ''}`);
        // The box is the shell's, so the shell needs the keyboard.
        if (item.visible) this.focusShell += 1;
      }
      this.changed();
    });
    view.on('certificate', (problem) => {
      if (!mine()) return;
      item.cert = problem;
      this.log('cert', `${this.label(item)}: the certificate of ${problem.server} was refused (${problem.error})${problem.strict ? '; the site allows no exception' : ''}`);
      this.changed();
    });
    view.on('found', (result) => {
      if (!mine() || this.finding?.itemId !== item.id) return;
      this.finding.current = result.current;
      this.finding.total = result.total;
      this.changed();
    });
    view.on('load-failed', (info) => {
      if (!mine()) return;
      if (item.clearGuardOnLoad && !item.grant) this.clearPendingGuard(item, view);
      if (item.unshieldOnLoad && item.controller === 'user') {
        item.unshieldOnLoad = false;
        this.engine.shield(view, false);
      }
      item.failedLoad = true;
      item.error = `${hostOf(info.url) || 'This page'} can't be reached (${info.description || `error ${info.code}`}).`;
      this.place(item);
      this.changed();
    });
    view.on('audible', (audible) => {
      if (!mine()) return;
      const was = item.protect.audible || item.protect.media;
      item.protect.audible = audible;
      if (audible && item.mediaTainted && item.mediaPauseEnforced && !item.mediaBackstopMuted && !item.mediaBackstopTimer) {
        item.mediaBackstopMuted = true;
        this.applyItemMute(item);
      }
      this.syncItemMedia(item, was);
      this.changed();
    });
    view.on('media', (playing) => {
      if (!mine()) return;
      const was = item.protect.audible || item.protect.media;
      item.engineMediaPlaying = playing;
      this.syncItemMedia(item, was);
      this.changed();
    });
    view.on('media-session', (report) => {
      if (!mine()) return;
      const was = item.protect.audible || item.protect.media;
      item.media.report = report;
      this.syncItemMedia(item, was);
      this.changed();
    });
    view.on('capturing', (active) => {
      if (!mine()) return;
      item.protect.capture = active;
      this.changed();
    });
    view.on('uploading', (active) => {
      if (!mine()) return;
      item.protect.upload = active;
      this.changed();
    });
    view.on('downloading', (active) => {
      if (!mine()) return;
      item.protect.download = active;
      this.changed();
    });
    view.on('interacted', () => {
      if (mine()) item.interacted = true;
    });
    // Going back to a page ends rearranging: whatever is clicked or dragged in a page, a remote
    // session or a game from then on, the layout is held still again.
    view.on('pressed', () => {
      if (!mine() || !this.arranging) return;
      this.arranging = false;
      this.changed();
    });
    view.on('open', (request) => {
      if (!mine() || request.kind !== 'tab' || !request.view) return;
      if (item.kind === 'companion') {
        // Nothing opens out of the panel as a tab of its own. A ⌘-click (or an external link when
        // links: left is enabled) hands the URL to the active main space (Open left); any other
        // link that wanted a new tab stays in the panel.
        void this.engine.close(request.view);
        const extLeft = Boolean(this.companionOf(item)?.group.links === 'left') && hostOf(request.url) !== hostOf(item.url);
        if (request.modifiers?.meta || extLeft) this.openLeft(request.url, item);
        else this.load(item, request.url);
        return;
      }
      this.adoptTab(item, request.view, request.url, !request.background, request.linked ?? true);
    });
    view.on('will-navigate', (request) => {
      // A companion group with `links: left`: a plain click on a link to another site opens it in
      // the space you're working in. Links within the panel's own site stay in the panel.
      if (!mine() || item.kind !== 'companion' || !this.companionOf(item)?.group.links) return;
      if (!isAllowedUrl(request.url) || hostOf(request.url) === hostOf(item.url)) return;
      request.prevent();
      this.openLeft(request.url, item);
    });
    view.on('context-menu', (info) => {
      // A page an agent is driving shows no menu of yours: a right-click the agent sends would
      // otherwise put one on your screen.
      if (!mine() || (item.grant && item.controller === 'agent')) return;
      this.deps.ui.contextMenu({ spaceId: item.spaceId, itemId: item.id }, info);
    });
    view.on('stopped', (stop) => {
      if (!mine() || !item.grant) return;
      const grant = this.grants.get(item.grant);
      if (!grant) return;
      const fenced = grant.sites !== null && (stop.what === 'request' || stop.what === 'navigation' || stop.what === 'redirect');
      const parsed = fenced ? blockedSiteOf(stop.url) : null;
      if (parsed && grant.sites && !siteAllowed(grant.sites, stop.url)) {
        const kind = stop.what === 'request' ? (stop.detail || 'request') : (stop.detail === 'frame' ? 'subFrame' : stop.what);
        // Log hostname/site only — never full URL, path, query string, or headers.
        this.record(grant.agent, 'stopped', `${stop.what} ${kind} (${parsed.site})`.trim(), { item });
        this.log('agent', `${this.label(item)}: stopped a ${stop.what} (${kind}, ${parsed.site})`);
        this.noteBlockedSite(grant, item, parsed.site, kind);
        return;
      }
      this.record(grant.agent, 'stopped', `${stop.what} ${stop.detail}`.trim(), { item });
      this.log('agent', `${this.label(item)}: stopped a ${stop.what} (${stop.detail})`);
    });
    view.on('shield-pressed', () => {
      // You clicked or typed on a page the agent is driving: the watch bar points at Take control.
      if (!mine() || !item.visible) return;
      this.nudge += 1;
      this.changed();
    });
    view.on('target-url', (url) => {
      if (!mine() || !item.visible) return;
      this.statusUrl = url;
      for (const l of this.listeners) l();
    });
    view.on('gone', (reason) => {
      if (!mine()) return;
      this.clearMediaBackstop(item);
      this.clearMediaSteadyTimer(item);
      item.protect.audible = false;
      item.protect.media = false;
      item.engineMediaPlaying = false;
      item.soundEndedAt = null;
      item.media = emptyMedia();
      if (this.mediaPinned === item.id) this.mediaPinned = null;
      this.releaseSoloIf(item.id);
      this.log('tab', `${this.label(item)} renderer gone: ${reason}`);
      item.error = 'This page stopped working. Reload to try again.';
      this.place(item);
      this.changed();
    });
    view.on('closed', () => {
      if (!mine() || item.closing || this.stopped) return;
      // The page closed itself (window.close()), as a sign-in tab does when it's finished.
      item.view = null;
      void this.removeItem(item, 'the page closed itself', { remember: false, force: true });
    });
    if (this.effectiveItemMuted(item)) this.engine.setMuted(view, true);
    if (this.mediaVolume !== 1) this.engine.setVolume(view, this.mediaVolume);
    // A page that is in an agent's hands is held from its first moment, before anything loads.
    this.applyLent(item);
  }

  // Whose identity a page has: its space's, or for an incognito companion group a throwaway one
  // of its own, wiped when the panel closes and again before it's next used.
  private partitionFor(item: Item): Partition | null {
    if (item.side) {
      this.sides.add(item.side);
      this.sideOwners.set(item.side, item.spaceId);
      if (this.privacyLock && !this.isSpaceAllowed(item.spaceId)) this.engine.setSpaceHidden(item.side, true);
      return this.engine.partition(item.side, { wipeOnClose: true });
    }
    const rt = this.spaces.get(item.spaceId);
    if (rt?.opened && rt.partition && rt.dozing) return rt.partition;
    return this.ensureOpen(item.spaceId)?.partition ?? null;
  }

  private newView(item: Item): EngineView | null {
    const partition = this.partitionFor(item);
    if (!partition) return null;
    const view = this.engine.createView(partition);
    // A page made here was opened by no other page.
    item.family = item.id;
    this.attach(item, view);
    item.state = 'awake';
    return view;
  }

  // `init` runs on the new item before it has a page: a tab made for an agent is in its grant
  // before anything loads into it.
  private createTab(spaceId: string, options: { url?: string; activate?: boolean; after?: Item | null; init?: (item: Item) => void } = {}): Item | null {
    const rt = this.ensureOpen(spaceId);
    if (!rt) return null;
    const item = this.makeItem(spaceId, 'tab', null, { id: `t-${this.newId()}` });
    options.init?.(item);
    // Every tab in an agent's own space is that agent's, whoever asked for it.
    const owner = ownerOfSpace(spaceId);
    const own = owner && !item.grant ? this.ownGrant(owner) : null;
    if (own) {
      item.grant = own.id;
      item.controller = 'agent';
    }
    const at = options.after ? rt.tabs.indexOf(options.after.id) : -1;
    if (at >= 0) rt.tabs.splice(at + 1, 0, item.id);
    else rt.tabs.push(item.id);
    if (options.url) this.load(item, options.url);
    if (options.activate ?? true) {
      rt.active = item.id;
      void this.layout().then(() => (options.url ? this.focusActive() : undefined));
      if (!options.url) this.focusAddress += 1;
    }
    this.changed();
    return item;
  }

  // A page asked for a new tab and the engine already made the page. It opens next to the tab
  // that asked, in the same space. Only link `family` when Chromium actually kept a live
  // window.opener (`linked !== false`); fail-closed to true when omitted.
  private adoptTab(opener: Item, view: EngineView, url: string, activate: boolean, linked = true): void {
    const rt = this.spaces.get(opener.spaceId);
    if (!rt) return;
    // What a lent page opens goes with it to the agent, and comes back with it. The engine has
    // already held the new page to its opener's guard.
    const grant = opener.grant ? (this.grants.get(opener.grant) ?? null) : null;
    if (grant && this.members(grant).length >= (grant.what.kind === 'own' ? MAX_OWN_TABS : MAX_GRANT_TABS + Math.max(1, grant.apps.length))) {
      void this.engine.close(view);
      this.record(grant.agent, 'stopped', 'a new tab: it has as many as it may', { item: opener });
      return;
    }
    const item = this.makeItem(opener.spaceId, 'tab', null, { id: `t-${this.newId()}` });
    item.url = url === 'about:blank' ? '' : url;
    item.nav = { url, canGoBack: false, canGoForward: false };
    // Only pages that actually share a live window.opener can script each other.
    if (linked) item.family = opener.family;
    if (grant) {
      item.grant = grant.id;
      item.countTainted = true;
      item.mediaTainted = true;
      item.clearCountTaintOnLoad = false;
      item.controller = opener.controller;
      item.lentFrom = opener.lentFrom ?? opener.id;
    } else if (opener.countTainted || opener.mediaTainted) {
      item.countTainted = opener.countTainted;
      item.mediaTainted = opener.mediaTainted;
      item.clearCountTaintOnLoad = false;
    }
    this.attach(item, view);
    item.state = 'awake';
    const at = opener.kind === 'tab' ? rt.tabs.indexOf(opener.id) : -1;
    if (at >= 0) rt.tabs.splice(at + 1, 0, item.id);
    else rt.tabs.push(item.id);
    this.refreshPolicy(item);
    if (grant) {
      // It never takes the place of the page you're on. If you were driving its opener and
      // watching it, you follow it, as you would in your own space.
      if (this.watch?.item === opener.id && item.controller === 'user') {
        this.watch.item = item.id;
        void this.layout().then(() => this.focusActive());
      }
      this.record(grant.agent, 'opened', 'a page it holds opened a tab', { item });
      this.emitAgent({ type: 'scope', agent: grant.agent });
    } else if (activate) {
      rt.active = item.id;
      void this.layout().then(() => this.focusActive());
    }
    this.changed();
  }

  private load(item: Item, url: string): void {
    if (!isAllowedUrl(url)) return;
    this.loadTrusted(item, url);
  }

  // Loads a URL already validated by either `isAllowedUrl` or `isTrustedExtensionUrl` (for
  // same-space loaded-extension pages like chrome-extension://<extId>/options.html).
  private loadTrusted(item: Item, url: string): void {
    if ((item.countTainted || item.mediaTainted) && !item.grant) item.clearCountTaintOnLoad = true;
    const view = item.view ?? this.newView(item);
    if (!view) return;
    item.url = url;
    item.error = null;
    item.snapshot = null;
    this.refreshPolicy(item);
    view.load(url).catch((e: Error) => {
      // A load you replaced with another isn't an error.
      if (!/ERR_ABORTED/.test(e.message)) this.log('tab', `${this.label(item)} load failed: ${e.message}`);
    });
    if (item.visible) this.place(item);
  }

  private openApp(spaceId: string, appId: string): void {
    if (!this.isSpaceAllowed(spaceId)) return;
    const space = spaceById(this.config, spaceId);
    const rt = this.ensureOpen(spaceId);
    if (!space || !rt) return;
    const app = this.appsOf(space).find((a) => a.def.id === appId);
    if (!app) return;
    if (app.needs) {
      this.notice = `${app.def.name} needs ${app.needs}. Set it under variables for ${space.name} in the config.`;
      return this.changed();
    }
    let item = this.items.get(rt.apps.get(appId) ?? '');
    if (!item) {
      item = this.makeItem(spaceId, 'app', appId, { id: appItemId(spaceId, appId), title: app.def.name });
      rt.apps.set(appId, item.id);
    }
    // A lent app isn't opened as yours: you watch it where it is, in the agent area.
    if (item.grant) {
      if (item.state === 'blank') this.notice = `${app.def.name} is with ${this.agentName(this.grantOf(item)?.agent ?? '')} and isn't open. Return it to use it yourself.`;
      else this.setWatch({ item: item.id });
      return this.changed();
    }
    if (
      item.state === 'blank' ||
      (item.state === 'sleeping' && !this.snapshotTargetUrl(item.snapshot)) ||
      (item.state === 'awake' &&
        item.pending === 0 &&
        (!item.view ||
          item.view.isDestroyed() ||
          (!item.loading && !item.error && (!item.view.url() || item.view.url() === 'about:blank'))))
    ) {
      const target = item.state === 'blank' ? app.url : (this.appFallbackUrl(item) ?? app.url);
      this.load(item, target);
    }
    if (this.cover === 'look' || this.cover === 'switcher') {
      this.cover = null;
      this.lookTarget = null;
    }
    if (this.activeSpace !== spaceId) {
      this.activeSpace = spaceId;
      this.deps.state.data.activeSpace = spaceId;
    }
    this.watch = null;
    rt.active = item.id;
    void this.layout().then(() => this.focusActive());
    this.changed();
  }

  private snapshotOf(item: Item): SavedSnapshot | undefined {
    if (item.snapshot) return { entries: item.snapshot.entries, index: item.snapshot.index };
    if (item.view && !item.view.isDestroyed()) {
      try {
        const s = this.engine.snapshot(item.view, null);
        return { entries: s.entries, index: s.index };
      } catch {}
    }
    return undefined;
  }

  // Closes a tab, or unloads an app (the app stays on the app bar). Returns false if the page asked
  // to stay and you agreed.
  private async removeItem(item: Item, why: string, options: { remember?: boolean; force?: boolean } = {}): Promise<boolean> {
    const rt = this.spaces.get(item.spaceId);
    const view = item.view;
    // A page in an agent's hands is taken out of them before anything else is done to it. The
    // tab or app that was lent takes what it opened back with it; a tab it opened goes alone.
    if (item.grant) this.release(item.lentFrom || this.grantOf(item)?.what.kind === 'own' ? [item] : this.returning(item), why, { landing: false });
    if (view && !view.isDestroyed() && !options.force && item.interacted && item.state === 'awake') {
      // A page you've used gets to object, as when you close a tab in Chrome.
      item.closing = true;
      const outcome = await this.engine.close(view, { ask: true });
      item.closing = false;
      if (outcome === 'refused') {
        const leave = await this.deps.ui.confirm({ message: 'Leave this page?', detail: 'Changes you made may not be saved.', confirm: 'Leave' });
        if (!leave) return false;
      }
    }
    const snapshot = options.remember === false ? undefined : this.snapshotOf(item);
    item.closing = true;
    if (view && !view.isDestroyed()) {
      this.engine.place(view, null);
      await this.engine.close(view).catch(() => {});
    }
    this.clearMediaBackstop(item);
    this.clearMediaSteadyTimer(item);
    item.engineMediaPlaying = false;
    item.media = emptyMedia();
    if (this.mediaPinned === item.id) this.mediaPinned = null;
    this.releaseSoloIf(item.id);
    item.view = null;
    item.snapshot = null;
    item.visible = false;
    item.protect = { audible: false, media: false, capture: false, upload: false, download: false };
    item.loading = false;
    item.error = null;
    item.closing = false;
    if (item.kind !== 'tab') {
      // The app's icon stays; the next click starts it again.
      item.state = 'blank';
      item.url = '';
      item.nav = { url: '', canGoBack: false, canGoForward: false };
      if (rt && rt.active === item.id) rt.active = [...rt.tabs].reverse().find((id) => !this.items.get(id)?.grant) ?? null;
    } else {
      this.items.delete(item.id);
      if (rt) {
        // The tab that takes its place is the nearest one that is still yours.
        const next = rt.active === item.id ? this.ownNear(rt, item.id) : rt.active;
        const i = rt.tabs.indexOf(item.id);
        if (i >= 0) rt.tabs.splice(i, 1);
        rt.active = next;
      }
      if (options.remember !== false && item.url && item.spaceId !== EPHEMERAL_INCOGNITO_SPACE_ID) {
        this.closed.unshift({ spaceId: item.spaceId, url: item.url, title: item.title, snapshot, closedAt: this.now(), why });
        if (this.closed.length > MAX_CLOSED) this.closed.pop();
      }
    }
    this.log('tab', `closed ${this.label(item)}: ${why}`);
    // Ephemeral Incognito wipes immediately once its last tab closes.
    if (item.spaceId === EPHEMERAL_INCOGNITO_SPACE_ID && rt && rt.tabs.length === 0) {
      await this.closeSpace(EPHEMERAL_INCOGNITO_SPACE_ID);
      return true;
    }
    await this.layout();
    this.changed();
    return true;
  }

  private closeableTabsRight(id: string): Item[] {
    const anchor = this.items.get(id);
    if (!anchor || anchor.kind !== 'tab' || anchor.grant || !this.isSpaceAllowed(anchor.spaceId)) return [];
    const rt = this.spaces.get(anchor.spaceId);
    if (!rt) return [];
    const idx = rt.tabs.indexOf(id);
    if (idx < 0) return [];
    return rt.tabs
      .slice(idx + 1)
      .map((tid) => this.items.get(tid))
      .filter((it): it is Item => Boolean(it && it.kind === 'tab' && !it.grant));
  }

  private closeableTabsInSpace(spaceId: string): Item[] {
    if (!this.isSpaceAllowed(spaceId)) return [];
    const rt = this.spaces.get(spaceId);
    if (!rt) return [];
    return rt.tabs
      .map((tid) => this.items.get(tid))
      .filter((it): it is Item => Boolean(it && it.kind === 'tab' && !it.grant));
  }

  closeableTabsRightCount(id: string): number {
    return this.closeableTabsRight(id).length;
  }

  closeableTabsCount(spaceId: string): number {
    return this.closeableTabsInSpace(spaceId).length;
  }

  private async closeTabsRight(id: string): Promise<void> {
    const anchor = this.items.get(id);
    if (!anchor || anchor.kind !== 'tab' || anchor.grant || !this.isSpaceAllowed(anchor.spaceId)) return;
    const rt = this.spaces.get(anchor.spaceId);
    if (!rt) return;
    const targets = this.closeableTabsRight(id);
    if (!targets.length) return;
    const space = this.spaceDef(anchor.spaceId);
    const remember = !space?.incognito;
    const wasActive = rt.active;
    for (const item of targets) {
      if (this.items.get(item.id) !== item || item.grant) continue;
      await this.removeItem(item, 'you closed tabs to the right', { remember });
    }
    const kept = wasActive ? this.items.get(wasActive) : null;
    if (kept && !kept.grant) rt.active = wasActive;
    else if (this.items.get(anchor.id) === anchor && !anchor.grant) rt.active = anchor.id;
    await this.layout();
    this.changed();
  }

  private async closeAllTabs(spaceId: string): Promise<void> {
    if (!this.isSpaceAllowed(spaceId)) return;
    const rt = this.spaces.get(spaceId);
    if (!rt) return;
    const targets = this.closeableTabsInSpace(spaceId);
    if (!targets.length) return;
    const space = this.spaceDef(spaceId);
    const remember = !space?.incognito;
    const wasActive = rt.active;
    const activeWasApp = Boolean(wasActive && this.items.get(wasActive)?.kind === 'app');
    for (const item of targets) {
      if (this.items.get(item.id) !== item || item.grant) continue;
      await this.removeItem(item, 'you closed all tabs', { remember });
    }
    if (activeWasApp && wasActive && this.items.has(wasActive) && !this.items.get(wasActive)?.grant) {
      rt.active = wasActive;
    } else if (!rt.active || !this.items.has(rt.active) || this.items.get(rt.active)?.grant) {
      rt.active = rt.tabs.find((tid) => {
        const it = this.items.get(tid);
        return Boolean(it && it.kind === 'tab' && !it.grant);
      }) ?? null;
    }
    await this.layout();
    this.changed();
  }

  // Reopens the most recently closed tab in its own space, with its history.
  private reopenClosed(): void {
    const idx = this.closed.findIndex((c) => this.isSpaceAllowed(c.spaceId));
    if (idx < 0) return;
    const c = this.closed.splice(idx, 1)[0]!;
    const rt = this.ensureOpen(c.spaceId);
    if (!rt) return this.reopenClosed();
    const item = this.makeItem(c.spaceId, 'tab', null, { id: `t-${this.newId()}`, url: c.url, title: c.title, snapshot: c.snapshot });
    rt.tabs.push(item.id);
    rt.active = item.id;
    this.selectSpace(c.spaceId);
  }

  /* ---------- what's on screen ---------- */

  private wanted(): Item | null {
    // Watching the agent area: its page is on screen in place of your own space's.
    if (this.watch) {
      if (this.watch.space && !this.isSpaceAllowed(this.watch.space)) return null;
      return this.watch.item ? (this.items.get(this.watch.item) ?? null) : null;
    }
    if (!this.activeSpace || !this.isSpaceAllowed(this.activeSpace)) return null;
    const rt = this.spaces.get(this.activeSpace);
    const item = rt?.active ? (this.items.get(rt.active) ?? null) : null;
    // A page that is lent is shown in the agent area, never as your own space's page.
    return item && !item.grant ? item : null;
  }

  private place(item: Item): void {
    if (!item.view || item.view.isDestroyed()) return;
    if (!this.isSpaceAllowed(item.spaceId)) {
      this.engine.place(item.view, null);
      return;
    }
    const covered = this.cover !== null && item.kind !== 'companion';
    this.engine.place(item.view, item.visible && !item.error && !covered ? (item.kind === 'companion' ? this.companionStage : this.stage) : null);
  }

  private focusActive(): void {
    const item = this.wanted();
    if (item?.view && !item.view.isDestroyed() && item.visible && item.state === 'awake' && !item.error) item.view.focus();
  }

  // Shows the active page of the active space and hides every other page. Showing a frozen page
  // resumes it first, and showing a sleeping one wakes it.
  private layout(): Promise<void> {
    this.settleWatch();
    const want = this.wanted();
    const beside = this.companionItem();
    // The find bar belongs to the page it was opened on.
    if (this.finding && this.finding.itemId !== want?.id) this.endFind(false);
    const ops: Promise<void>[] = [];
    for (const item of this.items.values()) {
      if (item === want || item === beside) {
        const needsWake = item.state === 'frozen' || item.state === 'sleeping';
        if (!item.visible || needsWake) {
          if (!item.visible) {
            item.visible = true;
            item.hiddenAt = null;
            item.asksBeforeLeaving = false;
            this.clearItemNotified(item);
          }
          ops.push(
            this.runOp(item, async () => {
              if (item.state === 'frozen') {
                if (item.visible) this.place(item);
                await this.doResume(item, 'shown');
              }
              if (item.state === 'sleeping') await this.doWake(item, 'shown');
              if (item.visible) this.place(item);
            }),
          );
        } else this.place(item);
      } else if (item.visible) {
        item.visible = false;
        item.hiddenAt = this.now();
        if (item.view && !item.view.isDestroyed()) this.engine.place(item.view, null);
      }
    }
    const rt = this.activeSpace ? this.spaces.get(this.activeSpace) : null;
    if (rt) rt.lastUsedAt = this.now();
    this.statusUrl = '';
    return Promise.all(ops).then(() => undefined);
  }

  /* ---------- companion panel and Open left ---------- */

  private get panel(): NonNullable<SavedState['companion']> {
    return (this.deps.state.data.companion ??= { open: null, pinned: false, width: 380, apps: {} });
  }

  private companionGroups(): { space: SpaceDef; group: CompanionGroupDef }[] {
    return this.config.spaces.flatMap((space) => (space.companion_groups ?? []).map((group) => ({ space, group })));
  }

  // Read-only summary of all companion groups for context menus (available even in hide_companion spaces).
  companionGroupList(): { id: string; name: string; spaceId: string; spaceName: string; incognito: boolean; linksLeft: boolean; open: boolean }[] {
    return this.companionGroups()
      .filter(({ space }) => this.isSpaceAllowed(space.id))
      .map(({ space, group }) => ({
        id: group.id,
        name: group.name,
        spaceId: space.id,
        spaceName: space.name,
        incognito: Boolean(group.incognito),
        linksLeft: group.links === 'left',
        open: this.panel.open === group.id,
      }));
  }

  // Resolves the credential Space for a companion app: incognito groups always use their throwaway
  // partition; otherwise per-app `space` overrides the group's owning Space so mixed-space groups
  // preserve every app's originating Space credentials.
  private companionAppSpace(owner: SpaceDef, group: CompanionGroupDef, app: CompanionAppDef): SpaceDef {
    if (group.incognito) return owner;
    if (app.space) return spaceById(this.config, app.space) ?? owner;
    return owner;
  }

  private companionOf(item: Item): { space: SpaceDef; group: CompanionGroupDef } | null {
    if (item.companionGroupId) {
      const byGroup = this.companionGroups().find((g) => g.group.id === item.companionGroupId);
      if (byGroup) return byGroup;
    }
    return this.companionGroups().find((g) => g.group.apps.some((a) => a.id === item.appId && (g.space.id === item.spaceId || a.space === item.spaceId))) ?? null;
  }

  // The page in the companion panel, if the panel is open.
  private companionItem(): Item | null {
    // A space can keep the panel out of sight; it's back when you leave that space.
    if (this.companionHidden()) return null;
    const open = this.panel.open;
    const found = open ? this.companionGroups().find((g) => g.group.id === open) : null;
    if (!found || !this.isSpaceAllowed(found.space.id)) return null;
    const allowedApps = found.group.apps.filter((a) => found.group.incognito || this.isSpaceAllowed(this.companionAppSpace(found.space, found.group, a).id));
    if (!allowedApps.length) return null;
    const picked = allowedApps.find((a) => a.id === this.panel.apps[found.group.id]) ?? allowedApps[0];
    return picked ? (this.items.get(companionItemId(found.space.id, picked.id)) ?? null) : null;
  }

  private companionHidden(): boolean {
    if (this.privacyLock && !this.activeSpace) return true;
    return Boolean(this.activeSpace && spaceById(this.config, this.activeSpace)?.hide_companion);
  }

  // An incognito group's pages are closed and what they stored is wiped: when the panel closes,
  // when another group takes its place, and at quit.
  private async forgetIncognito(groupId: string | null): Promise<void> {
    const found = groupId ? this.companionGroups().find((g) => g.group.id === groupId) : null;
    if (!found?.group.incognito) return;
    const side = sideKey(found.space.id, found.group.id);
    for (const item of [...this.items.values()]) {
      if (item.side !== side) continue;
      await this.removeItem(item, 'its incognito panel closed', { remember: false, force: true });
      this.items.delete(item.id);
    }
    if (this.engine.hasPartition(side)) await this.engine.wipePartition(side).catch((e) => this.log('space', `wipe failed: ${(e as Error).message}`));
    // Incognito remembers nothing, and that includes what you allowed a site to do.
    delete this.deps.state.data.permissions[side];
  }

  // Opens a companion group beside the page. Each app keeps its originating space's identity
  // (app.space ?? group owner), whichever space is active on the left: nothing is shared across
  // identities.
  private openCompanion(groupId: string, appId?: string, opts?: { pin?: boolean }): void {
    const found = this.companionGroups().find((g) => g.group.id === groupId);
    if (!found || !found.group.apps.length || !this.isSpaceAllowed(found.space.id)) return;
    const { space, group } = found;
    const app = group.apps.find((a) => a.id === (appId ?? this.panel.apps[group.id])) ?? group.apps[0]!;
    const appSpace = this.companionAppSpace(space, group, app);
    if (!group.incognito && !this.isSpaceAllowed(appSpace.id)) return;
    // An incognito group doesn't use its space's identity, so it doesn't need the space opened.
    if (!group.incognito && !this.ensureOpen(appSpace.id)) return;
    if (this.panel.open !== group.id) void this.forgetIncognito(this.panel.open);
    if (opts?.pin && this.companionHidden() && this.activeSpace) {
      this.edit((c) => layoutOps.updateSpace(c, this.activeSpace!, { hide_companion: undefined }));
    }
    this.panel.open = group.id;
    this.panel.apps[group.id] = app.id;
    if (opts?.pin) this.panel.pinned = true;
    const id = companionItemId(space.id, app.id);
    let item = this.items.get(id);
    if (!item) {
      item = this.makeItem(appSpace.id, 'companion', app.id, { id, title: app.name });
      item.companionGroupId = group.id;
      if (group.incognito) item.side = sideKey(space.id, group.id);
    } else if (item.companionGroupId !== group.id) {
      item.companionGroupId = group.id;
    }
    if (
      item.state === 'blank' ||
      (item.state === 'sleeping' && !this.snapshotTargetUrl(item.snapshot)) ||
      (item.state === 'awake' &&
        item.pending === 0 &&
        (!item.view ||
          item.view.isDestroyed() ||
          (!item.loading && !item.error && (!item.view.url() || item.view.url() === 'about:blank'))))
    ) {
      // A Follow app comes back where you left it; a Return app at its marked page. An incognito
      // group always starts at its marked page: it remembers nothing.
      const last = group.incognito ? null : this.deps.state.data.spaces[appSpace.id]?.apps?.[app.id]?.url;
      const fallback = app.mode === 'follow' && last && isAllowedUrl(last) ? last : app.url;
      const target = item.state === 'awake' && item.url && isAllowedUrl(item.url) ? item.url : fallback;
      this.load(item, target);
    }
    void this.layout();
    this.changed();
  }

  private async closeCompanionGroupItems(groupId: string): Promise<void> {
    const found = this.companionGroups().find((g) => g.group.id === groupId);
    if (!found) return;
    if (found.group.incognito) {
      await this.forgetIncognito(groupId);
      return;
    }
    for (const a of found.group.apps) {
      const id = companionItemId(found.space.id, a.id);
      const item = this.items.get(id);
      if (item) {
        await this.removeItem(item, 'companion group removed', { remember: false, force: true });
        this.items.delete(id);
        if (this.mediaPinned === id) this.mediaPinned = null;
      }
    }
  }

  private toCompanionAppDef(sourceSpaceId: string, resolved: ResolvedApp): CompanionAppDef | null {
    if (resolved.needs || !isAllowedUrl(resolved.url)) return null;
    return {
      id: `capp-${this.newId()}`,
      name: resolved.def.name,
      url: resolved.url,
      mode: resolved.def.mode,
      ...(resolved.def.lifecycle ? { lifecycle: resolved.def.lifecycle } : {}),
      ...(resolved.def.icon ? { icon: resolved.def.icon } : {}),
      ...(resolved.def.media_ignore ? { media_ignore: true } : {}),
      space: sourceSpaceId,
    };
  }

  private closeCompanion(): void {
    if (!this.panel.open) return;
    void this.forgetIncognito(this.panel.open);
    this.panel.open = null;
    void this.layout();
    this.changed();
  }

  // Open left: the one way anything crosses between identities, and it carries a URL and nothing
  // else. No cookies, no referrer, no opener, no form data: the link opens as a new tab in the
  // space you're working in, as that space.
  openLeft(url: string, from?: Item): void {
    const target = this.activeSpace;
    if (!target || !/^https?:/i.test(url) || !isAllowedUrl(url)) return;
    this.log('open-left', `${from ? this.spaceName(from.spaceId) : 'a link'} → ${this.spaceName(target)}: ${hostOf(url)}`);
    this.createTab(target, { url });
  }

  /* ---------- quick switcher and screenshots ---------- */

  private setCover(cover: 'switcher' | 'region' | 'markup' | 'look' | 'import-migrate' | 'link-picker' | 'settings' | null): void {
    this.cover = cover;
    if (cover) this.focusShell += 1;
    if (cover !== 'region') this.regionShot = null;
    if (cover !== 'markup') this.markupShot = null;
    if (cover !== 'look') this.lookTarget = null;
    if (cover !== 'import-migrate') this.importGhosted = false;
    const item = this.wanted();
    if (item) this.place(item);
    if (!cover) this.focusActive();
    this.changed();
  }

  /* ---------- picker-first external link intake (decision D36) ---------- */

  private pickerSpaceInputs() {
    return this.config.spaces.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      icon: s.icon ?? null,
      iconBackground: s.icon_background ?? null,
      incognito: Boolean(s.incognito),
      privacyLockExempt: Boolean(s.privacy_lock_exempt),
      ghostedExpiresAt: s.ghosted_expires_at ?? null,
      allowedUnderPrivacyLock: this.isSpaceAllowed(s.id),
    }));
  }

  private isLinkRuleProtectedByPrivacyLock(host: string): boolean {
    return isRuleTargetHiddenByPrivacyLock(this.config.link_rules, host, this.pickerSpaceInputs(), Boolean(this.privacyLock));
  }

  // Handles an incoming http(s) URL from macOS (open-url, second-instance, or cold launch).
  // Never auto-matches by default; opens directly ONLY when an explicit host rule exists and
  // points to an active, non-Ghosted, non-incognito Space allowed under Privacy Lock.
  receiveExternalLink(rawUrl: string, opts: { bypassRules?: boolean } = {}): { action: 'reject' | 'open' | 'pick'; spaceId?: string } {
    const spaces = this.pickerSpaceInputs();
    const res = resolveExternalLink({
      url: rawUrl,
      rules: this.config.link_rules ?? [],
      spaces,
      privacyLocked: Boolean(this.privacyLock),
      bypassRules: Boolean(opts.bypassRules),
    });
    if (res.action === 'reject') {
      this.log('link-router', 'ignored invalid or non-http(s) external URL');
      return { action: 'reject' };
    }
    if (res.action === 'open') {
      this.log('link-router', `auto-routed ${res.host} → ${this.spaceName(res.spaceId)} via saved rule`);
      this.openExternalInSpace(res.spaceId, res.url);
      return { action: 'open', spaceId: res.spaceId };
    }
    if (this.linkQueue.length >= MAX_EXTERNAL_LINK_QUEUE) {
      this.log('link-router', `dropped ${res.host}: external link queue full (${MAX_EXTERNAL_LINK_QUEUE})`);
      return { action: 'reject' };
    }
    this.linkQueue.push({
      id: `lnk-${this.newId()}`,
      url: res.url,
      host: res.host,
      lockedRuleSuppressed: res.lockedRuleSuppressed,
      bypassedRule: res.bypassedRule,
    });
    this.log(
      'link-router',
      `queued ${res.host} for Space Picker (queue=${this.linkQueue.length}${res.lockedRuleSuppressed ? ', locked rule suppressed' : ''}${res.bypassedRule ? ', rule bypassed' : ''}${res.sharedSignInHost ? ', shared sign-in host' : ''})`,
    );
    this.setCover('link-picker');
    return { action: 'pick' };
  }

  private openExternalInSpace(spaceId: string, url: string): void {
    this.selectSpace(spaceId);
    this.createTab(spaceId, { url, activate: true });
    if (this.linkQueue.length > 0) this.setCover('link-picker');
  }

  private openExternalInIncognito(url: string): void {
    if (this.activeSpace && this.activeSpace !== EPHEMERAL_INCOGNITO_SPACE_ID) {
      this.ephemeralReturnSpace = this.activeSpace;
    }
    if (!this.spaces.has(EPHEMERAL_INCOGNITO_SPACE_ID)) {
      this.spaces.set(EPHEMERAL_INCOGNITO_SPACE_ID, {
        id: EPHEMERAL_INCOGNITO_SPACE_ID,
        opened: false,
        partition: null,
        tabs: [],
        apps: new Map(),
        active: null,
        extensions: new Map(),
        extensionWork: Promise.resolve(),
        muted: false,
        lastUsedAt: this.now(),
        asleep: false,
        dozing: false,
        icons: new Map(),
        savedCounts: new Map(),
        history: [],
        historyVersion: 0,
      });
    }
    this.selectSpace(EPHEMERAL_INCOGNITO_SPACE_ID);
    this.createTab(EPHEMERAL_INCOGNITO_SPACE_ID, { url, activate: true });
    if (this.linkQueue.length > 0) this.setCover('link-picker');
  }

  private linkPickerView(): LinkPickerView | null {
    if (this.cover !== 'link-picker' || this.linkQueue.length === 0) return null;
    const current = this.linkQueue[0]!;
    const ordered = railOrder(this.config)
      .map((id) => spaceById(this.config, id))
      .filter((s): s is SpaceDef => Boolean(s))
      .map((s) => ({
        id: s.id,
        name: s.name,
        color: s.color,
        abbr: abbreviation(s.name),
        icon: this.resolveIconValue(s.icon),
        iconBackground: s.icon_background ?? null,
        active: s.id === this.activeSpace,
        incognito: Boolean(s.incognito),
        privacyLockExempt: Boolean(s.privacy_lock_exempt),
        ghostedExpiresAt: s.ghosted_expires_at ?? null,
        allowedUnderPrivacyLock: this.isSpaceAllowed(s.id),
      }));
    const spaces = visiblePickerSpaces(ordered, Boolean(this.privacyLock)).map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      abbr: s.abbr,
      icon: s.icon,
      iconBackground: s.iconBackground,
      active: s.active,
      incognito: s.incognito,
    }));
    return {
      id: current.id,
      url: redactUrlForDisplay(current.url),
      host: current.host,
      queueLength: this.linkQueue.length,
      lockedRuleSuppressed: current.lockedRuleSuppressed,
      lockedRuleProtected: this.isLinkRuleProtectedByPrivacyLock(current.host),
      sharedSignInHost: isSharedSignInHost(current.host),
      bypassedRule: current.bypassedRule,
      privacyLocked: Boolean(this.privacyLock),
      spaces,
    };
  }

  private settingsView(): SettingsView | null {
    if (this.cover !== 'settings') return null;
    const locked = Boolean(this.privacyLock);
    const rules: LinkRuleView[] = [];
    let hiddenRuleCount = 0;
    for (const r of this.config.link_rules ?? []) {
      const target = spaceById(this.config, r.space);
      const stale = !target || isGhostedSpaceDef(target) || Boolean(target.incognito);
      if (locked && target && !this.isSpaceAllowed(target.id)) {
        hiddenRuleCount += 1;
        continue;
      }
      rules.push({
        host: r.host,
        spaceId: r.space,
        spaceName: target && !stale ? target.name : null,
        spaceColor: target && !stale ? target.color : null,
        stale,
      });
    }
    const spaces = railOrder(this.config)
      .map((id) => spaceById(this.config, id))
      .filter((s): s is SpaceDef => s !== undefined && !isGhostedSpaceDef(s) && !s.incognito && this.isSpaceAllowed(s.id))
      .map((s) => ({ id: s.id, name: s.name, color: s.color }));
    return {
      open: true,
      privacyLocked: locked,
      hiddenRuleCount,
      notice: this.settingsNotice,
      rules,
      spaces,
    };
  }

  openImportMigrate(ghosted = false): void {
    if (this.privacyLock) return;
    this.importGhosted = ghosted;
    this.importRevision += 1;
    this.setCover('import-migrate');
  }

  private pruneExpiredGhosted(nowMs: number, reload = true): void {
    this.lastGhostPruneAt = nowMs;
    const pruned = pruneExpiredGhostedSpaces(this.config, nowMs);
    if (!pruned.changed) return;
    this.deps.config.update(pruned.config);
    this.deps.config.flush?.();
    this.log(
      'import',
      pruned.removedIds.length
        ? `removed expired Ghosted holding space (${pruned.removedIds.join(', ')})`
        : pruned.removedGroupIds.length
          ? `removed expired Ghosted holding group(s) (${pruned.removedGroupIds.join(', ')})`
          : 'removed expired loose apps from Ghosted holding space',
    );
    if (reload) this.configChanged();
  }

  deleteGhostedSpace(): boolean {
    const res = removeGhostedSpacesFromConfig(this.config);
    if (!res.removedIds.length) return false;
    if (this.deps.config.applyWithBackup) this.deps.config.applyWithBackup(res.config, 'delete-ghosted');
    else {
      this.deps.config.update(res.config);
      this.deps.config.flush?.();
    }
    this.importGhosted = false;
    this.configChanged();
    this.notice = 'Deleted Ghosted 30-day holding Space.';
    this.changed();
    return true;
  }

  // Everything you could go to: spaces, their apps, and every open tab, each with its space.
  private switcherEntries(): SwitcherEntry[] {
    const out: SwitcherEntry[] = [];
    for (const id of railOrder(this.config)) {
      if (!this.isSpaceAllowed(id)) continue;
      const space = spaceById(this.config, id);
      const rt = this.spaces.get(id);
      if (!space || !rt) continue;
      out.push({ kind: 'space', id, title: space.name, detail: space.incognito ? 'Incognito space' : 'Space', color: space.color, spaceName: space.name, icon: this.resolveIconValue(space.icon), iconBackground: space.icon_background ?? null });
      for (const app of this.appsOf(space)) if (!app.needs) out.push({ kind: 'app', id: appItemId(id, app.def.id), title: app.def.name, detail: hostOf(app.url), color: space.color, spaceName: space.name });
      for (const tabId of rt.tabs) {
        const item = this.items.get(tabId);
        if (item?.url) out.push({ kind: 'tab', id: tabId, title: item.title || hostOf(item.url), detail: hostOf(item.url), color: space.color, spaceName: space.name });
      }
    }
    return out;
  }

  // Where a space's screenshots go: its own folder, so one client's evidence never mixes with
  // another's.
  private capturesDir(space: SpaceDef): string {
    return path.join(this.spaceFolder(space), 'Captures');
  }

  // A space's own folder for what comes out of it: the one it names, or one named after it.
  private spaceFolder(space: SpaceDef): string {
    if (space.downloads) return space.downloads.replace(/^~(?=$|\/)/, os.homedir());
    return path.join(this.deps.downloadsBase?.() ?? path.join(os.homedir(), 'Downloads', 'Bulkhead'), space.name.replace(/[\\/:*?"<>|]/g, '-'));
  }

  /* ---------- a certificate the Mac doesn't trust ---------- */

  // What the window says about a page that was refused over its certificate, and whether the
  // refusal may be set aside. Null when the page in front wasn't refused for that.
  private certificateView(item: Item | null): CertificateView | null {
    const p = item?.cert;
    if (!item || !p || !item.error || item.kind === 'companion') return null;
    const before = this.certs.get(item.spaceId)?.get(p.server);
    let closed: string | null = null;
    if (p.strict) closed = `${hostOf(p.url) || p.server} only allows connections that can be checked, so this can't be set aside.`;
    else if (!isPrivateCertServer(p.server)) closed = "Certificate exceptions are only allowed for private IP addresses and local devices, not public domains.";
    else if (!maySetAside(p.error)) closed = "This isn't a fault a device's own certificate has, so it can't be set aside.";
    return {
      server: p.server,
      problem: whatIsWrong(p, this.now()),
      issuedTo: p.subject,
      issuedBy: p.issuer,
      expires: certificateDay(p.validTo),
      fingerprint: hexFingerprint(p.fingerprint),
      canOpen: closed === null,
      closed,
      changed: Boolean(before && before.fingerprint !== p.fingerprint),
    };
  }

  private saveCertificates(spaceId: string): void {
    const space = spaceById(this.config, spaceId);
    if (!space || space.incognito) return;
    const all = { ...(this.deps.state.data.certificates ?? {}) };
    const mine = this.certs.get(spaceId);
    if (mine?.size) all[spaceId] = Object.fromEntries(mine);
    else delete all[spaceId];
    this.deps.state.data.certificates = all;
    this.deps.state.touch();
  }

  private forgetCertificates(spaceId: string): void {
    this.certs.delete(spaceId);
    if (this.deps.state.data.certificates?.[spaceId]) {
      delete this.deps.state.data.certificates[spaceId];
      this.deps.state.touch();
    }
  }

  // "Open Anyway": after asking, the certificate the server showed is accepted from that server
  // in this space, and the page is loaded again.
  private async openAnyway(): Promise<void> {
    const item = this.wanted();
    const offer = this.certificateView(item);
    const p = item?.cert;
    const space = item && spaceById(this.config, item.spaceId);
    const rt = item && this.spaces.get(item.spaceId);
    if (!item || !p || !offer?.canOpen || !isPrivateCertServer(p.server) || !space || !rt?.partition) return;
    const ok = await this.deps.ui.confirm({
      message: `Open ${p.server} without checking who it is?`,
      detail: `Its certificate ${offer.problem}. If it isn't the device you meant, whoever answers can read what you type there.\n\nBulkhead will accept this one certificate from ${p.server}, in ${space.name} only${space.incognito ? ', until the space closes' : ''}. If the server ever shows a different one, it stops and asks again.`,
      confirm: 'Open Anyway',
      danger: true,
    });
    // The page may have gone somewhere else while the question was up.
    if (!ok || item.cert !== p || !this.items.has(item.id) || !rt.partition) return;
    let mine = this.certs.get(space.id);
    if (!mine) this.certs.set(space.id, (mine = new Map()));
    mine.set(p.server, { fingerprint: p.fingerprint, subject: p.subject, issuer: p.issuer, validTo: p.validTo, error: p.error, addedAt: this.now() });
    this.saveCertificates(space.id);
    this.engine.trustCertificate(rt.partition, p.server, p.fingerprint);
    this.log('cert', `${space.name}: ${p.server} is opened anyway from now on, on the certificate it showed (${p.error})`);
    item.cert = null;
    this.load(item, p.url);
    this.changed();
  }

  // Takes an exception back. The space's connections are closed, so the server has to show its
  // certificate again, and pages of that server open in the space are loaded again, so none
  // stays open on a certificate that is no longer accepted.
  private async stopTrusting(spaceId: string, server: string): Promise<void> {
    const mine = this.certs.get(spaceId);
    const rt = this.spaces.get(spaceId);
    if (!mine?.delete(server)) return;
    this.saveCertificates(spaceId);
    if (rt?.partition) await this.engine.distrustCertificate(rt.partition, server);
    this.log('cert', `${spaceById(this.config, spaceId)?.name ?? spaceId}: ${server} is no longer opened anyway`);
    for (const item of this.items.values()) {
      if (item.spaceId !== spaceId || item.side || serverOf(item.url) !== server || !item.view || item.view.isDestroyed()) continue;
      item.error = null;
      item.view.reload();
    }
    this.changed();
  }

  // The exceptions made in a space, for its menu: which servers, and since when.
  certificatesIn(spaceId: string): { server: string; addedAt: number; fingerprint: string; issuedTo: string; issuedBy: string; expires: string }[] {
    return [...(this.certs.get(spaceId) ?? [])].map(([server, c]) => ({ server, addedAt: c.addedAt, fingerprint: hexFingerprint(c.fingerprint), issuedTo: c.subject, issuedBy: c.issuer, expires: certificateDay(c.validTo) }));
  }

  // The exception the page in front was opened on, if it was.
  certificateInFront(): { spaceId: string; spaceName: string; server: string; addedAt: number; fingerprint: string; issuedTo: string; issuedBy: string; expires: string } | null {
    const item = this.wanted();
    const server = item && !item.side ? serverOf(item.url) : null;
    const found = item && server ? this.certificatesIn(item.spaceId).find((c) => c.server === server) : undefined;
    return item && found ? { spaceId: item.spaceId, spaceName: spaceById(this.config, item.spaceId)?.name ?? item.spaceId, ...found } : null;
  }

  /* ---------- the sign-in box, find in page, downloads ---------- */

  // The page whose server is waiting for a user name and password: the one in front, else the
  // one in the companion panel.
  private signInItem(): Item | null {
    for (const item of [this.wanted(), this.companionItem()]) if (item?.signIn && item.view && !item.view.isDestroyed()) return item;
    return null;
  }

  private answerSignIn(user: string | null, password: string): void {
    const item = this.signInItem();
    const asked = item?.signIn;
    if (!item || !asked) return;
    item.signIn = null;
    if (user === null) asked.request.cancel();
    else {
      item.signInTried = `${asked.request.host} ${asked.request.realm}`;
      asked.request.answer(user, password);
    }
    this.focusActive();
    this.changed();
  }

  private openFind(): void {
    const item = this.wanted();
    if (!item?.view || item.view.isDestroyed() || item.state !== 'awake' || item.error || this.cover) return;
    if (this.finding?.itemId !== item.id) {
      this.finding = { itemId: item.id, text: this.findText, current: 0, total: 0, stale: false };
      if (this.findText) this.engine.find(item.view, this.findText);
    }
    this.focusFind += 1;
    this.focusShell += 1;
    this.changed();
  }

  private endFind(focus: boolean): void {
    const f = this.finding;
    if (!f) return;
    this.finding = null;
    const view = this.items.get(f.itemId)?.view;
    if (view && !view.isDestroyed()) this.engine.stopFind(view);
    if (focus) this.focusActive();
    this.changed();
  }

  private findFor(text: string): void {
    const f = this.finding;
    const view = f && this.items.get(f.itemId)?.view;
    if (!f || !view || view.isDestroyed()) return;
    f.text = text;
    this.findText = text;
    if (text) this.engine.find(view, text);
    else {
      this.engine.stopFind(view);
      f.current = 0;
      f.total = 0;
    }
    this.changed();
  }

  private findStep(delta: number): void {
    const f = this.finding;
    if (!f) return this.openFind();
    const view = this.items.get(f.itemId)?.view;
    if (f.text && view && !view.isDestroyed()) this.engine.find(view, f.text, { forward: delta >= 0, next: true });
  }

  // A download is starting. It goes straight into its space's own folder, under a name nothing
  // there has, unless the config says to ask each time.
  private onDownload(download: EngineDownload): void {
    const from = download.view ? [...this.items.values()].find((i) => i.view === download.view) : undefined;
    const space = this.spaceDef(from?.spaceId ?? download.spaceId) ?? spaceById(this.config, download.spaceId.split('.cg.')[0]!);
    const spaceId = space?.id ?? from?.spaceId ?? download.spaceId;
    const entry: DownloadEntry = { id: `dl-${this.newId()}`, spaceId, spaceName: space?.name ?? download.spaceId, name: download.filename, file: '', state: 'progressing', received: 0, total: download.total(), download };
    if (from?.grant) this.record(this.grants.get(from.grant)?.agent ?? '', 'command', `a download started: ${download.filename}`, { item: from });
    if (space) {
      const dir = this.spaceFolder(space);
      try {
        // A page in an agent's hands or a space concealed by Privacy Lock never puts a Save dialog
        // on your screen: its downloads go to its space's folder without prompting.
        if (this.resolved.askWhereToSave && !from?.grant && this.isSpaceAllowed(spaceId)) download.askIn(dir);
        else {
          fs.mkdirSync(dir, { recursive: true });
          const busy = new Set(this.downloads.filter((d) => d.state === 'progressing').map((d) => d.file));
          entry.name = freeName(download.filename, (name) => busy.has(path.join(dir, name)) || fs.existsSync(path.join(dir, name)));
          entry.file = path.join(dir, entry.name);
          download.saveTo(entry.file);
        }
      } catch (e) {
        // Left undecided, the system's Save dialog asks.
        this.log('download', `couldn't use ${dir}: ${(e as Error).message}`);
      }
    }
    this.downloads.unshift(entry);
    // The list is short; one still coming in is never dropped from it.
    for (let i = this.downloads.length - 1; i >= 0 && this.downloads.length > MAX_DOWNLOADS; i--) if (this.downloads[i]!.state !== 'progressing') this.downloads.splice(i, 1);
    download.onChange(() => this.downloadChanged(entry));
    this.log('download', `started ${entry.name} from ${hostOf(download.url) || 'a page'} in ${entry.spaceName}`);
    this.changed();
  }

  private downloadChanged(entry: DownloadEntry): void {
    const was = entry.state;
    entry.state = entry.download.state();
    entry.received = entry.download.received();
    entry.total = entry.download.total();
    const file = entry.download.file();
    if (file) {
      entry.file = file;
      entry.name = path.basename(file);
    }
    if (was === 'progressing' && entry.state !== 'progressing') {
      if (entry.state === 'completed') {
        if (this.isSpaceAllowed(entry.spaceId)) {
          this.notice = `Downloaded ${entry.name} to ${path.dirname(entry.file).replace(os.homedir(), '~')}.`;
          this.noticeDownload = { id: entry.id, text: this.notice };
        }
      } else if (entry.state === 'interrupted') {
        if (this.isSpaceAllowed(entry.spaceId)) this.notice = `The download of ${entry.name} broke off.`;
      }
      // Cancelled before it had anywhere to go: the Save dialog was dismissed. Nothing to list.
      else if (!entry.file) this.downloads = this.downloads.filter((d) => d !== entry);
      this.log('download', `${entry.name} ${entry.state === 'completed' ? `finished (${fileSize(entry.received)})` : entry.state}`);
    }
    this.changed();
  }

  private downloadFor(id: string | undefined): DownloadEntry | null {
    return this.downloads.find((d) => d.id === (id ?? this.noticeDownload?.id) && this.isSpaceAllowed(d.spaceId)) ?? null;
  }

  private downloadsSummary(): ShellState['downloads'] {
    const visible = this.downloads.filter((d) => this.isSpaceAllowed(d.spaceId));
    if (!visible.length) return null;
    const active = visible.filter((d) => d.state === 'progressing');
    const sized = active.length > 0 && active.every((d) => d.total > 0);
    const total = active.reduce((n, d) => n + d.total, 0);
    return { count: visible.length, active: active.length, progress: sized ? Math.min(1, active.reduce((n, d) => n + d.received, 0) / total) : null };
  }

  private signInView(): ShellState['signIn'] {
    const item = this.signInItem();
    const asked = item?.signIn;
    if (!item || !asked) return null;
    const r = asked.request;
    return { host: r.host, realm: r.realm.slice(0, 120), proxy: r.proxy, insecure: r.insecure, retry: asked.retry, panel: item.kind === 'companion' };
  }

  // The downloads of this session, newest first, for the menu under the downloads button.
  downloadsList(): { id: string; name: string; spaceName: string; state: DownloadState; detail: string }[] {
    return this.downloads
      .filter((d) => this.isSpaceAllowed(d.spaceId))
      .map((d) => {
        let detail = '';
        if (d.state === 'progressing') detail = d.total > 0 ? `${Math.floor((d.received / d.total) * 100)}% of ${fileSize(d.total)}` : `${fileSize(d.received)} so far`;
        else if (d.state === 'completed') detail = fileSize(d.received);
        else detail = d.state === 'cancelled' ? 'cancelled' : 'broke off';
        return { id: d.id, name: d.name, spaceName: d.spaceName, state: d.state, detail };
      });
  }

  // Opens a screenshot for marking up: an arrow, a box, or a blur over something that shouldn't
  // be shown. Only a picture in the folder of the space you're in can be opened.
  private openMarkup(file?: string): void {
    const space = this.activeSpace ? spaceById(this.config, this.activeSpace) : null;
    const target = file ?? this.lastCapture;
    if (!space || !target) return;
    const dir = path.resolve(this.capturesDir(space));
    const full = path.resolve(target);
    if (path.dirname(full) !== dir || !/\.png$/i.test(full)) return;
    try {
      this.markupShot = { file: full, png: fs.readFileSync(full) };
    } catch {
      return;
    }
    this.setCover('markup');
  }

  // The marked-up picture is saved beside the original, which is kept as it was.
  private saveMarkup(image: string): void {
    const shot = this.markupShot;
    this.setCover(null);
    if (!shot || !image.startsWith(PNG_PREFIX)) return;
    const png = Buffer.from(image.slice(PNG_PREFIX.length), 'base64');
    const base = shot.file.replace(/\.png$/i, '').replace(/-marked(-\d+)?$/, '');
    let file = `${base}-marked.png`;
    for (let n = 2; fs.existsSync(file); n++) file = `${base}-marked-${n}.png`;
    fs.writeFileSync(file, png);
    this.deps.ui.copyImage?.(png);
    this.lastCapture = file;
    this.notice = `Marked-up screenshot copied to the clipboard and saved to ${file.replace(os.homedir(), '~')}.`;
    this.noticeCapture = this.notice;
    this.changed();
  }

  private saveCapture(item: Item, png: Uint8Array): void {
    const space = this.spaceDef(item.spaceId);
    if (!space) return;
    const dir = this.capturesDir(space);
    const stamp = new Date(this.now()).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const name = `${(hostOf(item.url) || 'page').replace(/[^A-Za-z0-9.-]/g, '-')}-${stamp}`;
    fs.mkdirSync(dir, { recursive: true });
    // Two in the same second get different names; nothing is ever written over.
    let file = path.join(dir, `${name}.png`);
    for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${name}-${n}.png`);
    fs.writeFileSync(file, png);
    this.deps.ui.copyImage?.(png);
    this.lastCapture = file;
    this.notice = `Screenshot copied to the clipboard and saved to ${file.replace(os.homedir(), '~')}.`;
    this.noticeCapture = this.notice;
    this.log('capture', `saved a screenshot of ${hostOf(item.url)} in ${space.name}'s folder`);
    this.changed();
  }

  private async capture(mode: 'visible' | 'full' | 'region'): Promise<void> {
    const item = this.wanted();
    if (!item?.view || item.view.isDestroyed() || item.state !== 'awake') return;
    try {
      if (mode === 'region') {
        // Freeze what's showing into a picture and let the shell draw a selection on it.
        const png = await this.engine.capture(item.view, 'visible');
        this.regionShot = { png, item, scale: 1 };
        this.setCover('region');
        return;
      }
      this.saveCapture(item, await this.engine.capture(item.view, mode));
    } catch (e) {
      this.notice = `The screenshot couldn't be taken: ${(e as Error).message}`;
      this.log('capture', `failed: ${(e as Error).message}`);
      this.changed();
    }
  }

  /* ---------- lifecycle: freeze, sleep, wake ---------- */

  // One lifecycle operation at a time per item.
  private runOp(item: Item, fn: () => Promise<unknown>): Promise<void> {
    item.pending += 1;
    item.op = item.op
      .then(fn)
      .then(() => undefined)
      .catch((e: Error) => {
        item.retryAt = this.now() + 5000;
        this.log('lifecycle', `${this.label(item)}: ${e.message}`);
      })
      .finally(() => {
        item.pending -= 1;
        this.changed();
      });
    return item.op;
  }

  private async doFreeze(item: Item, why: string): Promise<void> {
    if (!item.view || item.state !== 'awake' || item.view.isDestroyed()) return;
    item.facts = await this.engine.inspect(item.view);
    await this.engine.freeze(item.view);
    item.state = 'frozen';
    this.log('lifecycle', `froze ${this.label(item)}: ${why}`);
  }

  private snapshotTargetUrl(snap: SleepSnapshot | null | undefined): string | null {
    if (!snap) return null;
    const entries = Array.isArray(snap.entries) ? snap.entries : [];
    const index = Math.min(Math.max(0, snap.index ?? 0), Math.max(0, entries.length - 1));
    const candidate = entries[index]?.url || snap.url || '';
    return candidate && candidate !== 'about:blank' && isAllowedUrl(candidate) ? candidate : null;
  }

  private appFallbackUrl(item: Item): string | null {
    if (item.kind === 'app') {
      const resolved = this.appOf(item);
      if (resolved && !resolved.app.needs) {
        if (resolved.app.def.mode === 'follow') {
          if (item.url && item.url !== 'about:blank' && isAllowedUrl(item.url)) return item.url;
          const space = spaceById(this.config, item.spaceId);
          const last = space?.incognito ? null : this.deps.state.data.spaces[item.spaceId]?.apps?.[resolved.app.def.id]?.url;
          if (last && last !== 'about:blank' && isAllowedUrl(last)) return last;
        }
        if (isAllowedUrl(resolved.app.url)) return resolved.app.url;
      }
    } else if (item.kind === 'companion' && item.appId && item.companionGroupId) {
      const found = this.companionGroups().find((g) => g.group.id === item.companionGroupId);
      const app = found?.group.apps.find((a) => a.id === item.appId);
      if (found && app) {
        if (app.mode === 'follow') {
          if (item.url && item.url !== 'about:blank' && isAllowedUrl(item.url)) return item.url;
          const last = found.group.incognito ? null : this.deps.state.data.spaces[item.spaceId]?.apps?.[app.id]?.url;
          if (last && last !== 'about:blank' && isAllowedUrl(last)) return last;
        }
        if (isAllowedUrl(app.url)) return app.url;
      }
    }
    return item.url && item.url !== 'about:blank' && isAllowedUrl(item.url) ? item.url : null;
  }

  private async doResume(item: Item, why: string): Promise<void> {
    if (!item.view || item.state !== 'frozen' || item.view.isDestroyed()) return;
    const deadView = item.view;
    try {
      await this.engine.resume(deadView);
    } catch (e) {
      item.resumeFailures = (item.resumeFailures ?? 0) + 1;
      if (deadView.isDestroyed() || (item.visible && item.resumeFailures >= 2)) {
        this.log('lifecycle', `resume ${this.label(item)} failed (${(e as Error).message}); recovering view`);
        let snap: SleepSnapshot | null = null;
        if (!deadView.isDestroyed()) {
          try {
            snap = this.engine.snapshot(deadView, item.facts);
          } catch {}
          this.engine.place(deadView, null);
          item.closing = true;
          try {
            await this.engine.close(deadView).catch(() => {});
          } finally {
            item.closing = false;
          }
        }
        item.view = null;
        item.facts = null;
        item.resumeFailures = 0;
        if (snap && this.snapshotTargetUrl(snap)) {
          item.snapshot = snap;
          item.state = 'sleeping';
          await this.doWake(item, `recovered after failed resume: ${why}`);
        } else {
          item.state = 'blank';
          const fallback = this.appFallbackUrl(item);
          if (fallback) this.load(item, fallback);
        }
        if (item.visible) this.place(item);
        return;
      }
      // First transient failure on a live view: keep item.state === 'frozen' so a retry can
      // resume the live renderer without losing JS state before falling back to full recreation.
      throw e;
    }
    item.resumeFailures = 0;
    item.state = 'awake';
    item.facts = null;
    if (!item.loading && !item.error && (!item.view.url() || item.view.url() === 'about:blank')) {
      const fallback = this.appFallbackUrl(item);
      if (fallback) this.load(item, fallback);
    }
    this.log('lifecycle', `resumed ${this.label(item)}: ${why}`);
  }

  private async doSleep(item: Item, why: string, manual = false): Promise<void> {
    const view = item.view;
    if (!view || view.isDestroyed() || (item.state !== 'awake' && item.state !== 'frozen')) return;
    // An awake page hasn't been looked at yet: look before sleeping it.
    if (item.state === 'awake') item.facts = await this.engine.inspect(view);
    if (!manual) {
      const prot = protections(this.lifeTab(item), this.now(), this.clock);
      if (prot.some((p) => p.blocks === 'all')) return;
      const soft = prot.find((p) => p.blocks === 'sleep');
      if (soft) {
        if (item.state === 'awake') await this.doFreeze(item, `${why}, but it can't sleep: ${soft.label}`);
        return;
      }
    }
    const snap = this.engine.snapshot(view, item.facts);
    this.engine.place(view, null);
    // A page you've clicked or typed in, with a leave-page handler, gets to run it. If it asks to
    // stay, it stays, frozen. Chrome ignores the request from a page you never touched, and so do
    // we. Sleeping it yourself doesn't ask.
    const ask = !manual && item.interacted && Boolean(item.facts?.unloadListener);
    if (ask && item.state === 'frozen') await this.doResume(item, 'to ask it before sleeping');
    item.closing = true;
    const outcome = await this.engine.close(view, { ask });
    item.closing = false;
    if (outcome !== 'closed') {
      item.asksBeforeLeaving = true;
      this.log('lifecycle', `${this.label(item)} ${outcome === 'refused' ? 'asked to stay' : "didn't answer"} when it was due to sleep; frozen instead`);
      return this.doFreeze(item, 'it asked to stay');
    }
    this.clearMediaBackstop(item);
    item.snapshot = snap;
    item.view = null;
    item.state = 'sleeping';
    item.protect = { audible: false, media: false, capture: false, upload: false, download: false };
    this.clearMediaSteadyTimer(item);
    item.engineMediaPlaying = false;
    item.media = emptyMedia();
    if (this.mediaPinned === item.id) this.mediaPinned = null;
    this.releaseSoloIf(item.id);
    item.loading = false;
    this.log('lifecycle', `put ${this.label(item)} to sleep: ${why}`);
  }

  private async doWake(item: Item, why: string): Promise<void> {
    if (item.state !== 'sleeping') return;
    const snapUrl = this.snapshotTargetUrl(item.snapshot);
    if (!snapUrl) {
      item.snapshot = null;
      const fallback = this.appFallbackUrl(item);
      if (fallback) {
        this.log('lifecycle', `waking ${this.label(item)} via fallback URL (snapshot had no valid URL): ${why}`);
        this.load(item, fallback);
      } else {
        item.state = 'blank';
      }
      return;
    }
    let partition = this.partitionFor(item);
    if (!partition && !item.side) {
      this.ensureOpen(item.spaceId);
      partition = this.partitionFor(item);
    }
    if (!partition) return;
    const started = this.now();
    const view = this.engine.wake(partition, item.snapshot!);
    // A woken page is a new page: whatever opened it, or it opened, can no longer reach it.
    item.family = item.id;
    this.clearMediaBackstop(item);
    this.attach(item, view);
    item.state = 'awake';
    item.snapshot = null;
    item.facts = null;
    item.error = null;
    // Reflect loading immediately when wake runs asynchronously so the UI shows feedback right
    // away and a rapid second click cannot race with the in-flight navigationHistory.restore().
    if (!view.url() || view.url() === 'about:blank') {
      item.loading = true;
    }
    if (!item.url) item.url = snapUrl;
    item.countTainted = false;
    item.mediaTainted = false;
    item.clearCountTaintOnLoad = false;
    item.nav = view.nav();
    this.changed();
    this.log('lifecycle', `woke ${this.label(item)} in ${this.now() - started} ms: ${why}`);
  }

  private lifeTab(item: Item) {
    // A page in an agent's hands stays awake; count protection turns off while lent so agents
    // cannot rely on it or spoof counts, and under pressure lifecycle.ts lets counted apps freeze.
    const counted = Boolean(item.kind === 'app' && !item.grant && this.appOf(item)?.app.def.count);
    const inOpenCompanion =
      item.kind === 'companion' &&
      (item.visible || (Boolean(this.panel.open) && !this.companionHidden() && item.companionGroupId === this.panel.open));
    return { ...item, state: item.state as LifeState, protect: { ...item.protect, agent: Boolean(item.grant), companion: inOpenCompanion, count: counted }, facts: item.facts ? { form: item.facts.form } : null };
  }

  // The policy loop: called on a timer by the host.
  tick(): void {
    if (this.stopped) return;
    const now = this.now();
    if (this.unsaved && now - this.savedAt >= 2000) {
      this.save();
      this.deps.state.touch();
    }
    if (this.arranging && now - this.arrangeAt >= ARRANGE_IDLE_MS) {
      this.arranging = false;
      this.changed();
    }
    // The agent line: a post that had to wait its turn goes up now.
    if (this.line.due(now).length) this.changed();
    this.expireGrants(now);
    for (const agent of this.agents.values()) {
      if (!agent.statusAuto || agent.status !== 'working' || now - agent.usedAt < WORKING_FADE_MS) continue;
      agent.status = 'idle';
      this.changed();
    }
    for (const item of this.items.values()) {
      if (item.state === 'blank' || item.pending || now < item.retryAt) continue;
      const d = decide(this.lifeTab(item), now, this.clock);
      if (!d) continue;
      if (d.action === 'freeze') void this.runOp(item, () => this.doFreeze(item, d.why));
      else if (d.action === 'resume') void this.runOp(item, () => this.doResume(item, d.why));
      else if (d.action === 'sleep') void this.runOp(item, () => this.doSleep(item, d.why));
      else if (d.action === 'close') void this.runOp(item, () => this.removeItem(item, d.why, { force: true }));
    }
    if (now - this.lastGhostPruneAt >= 3_600_000) this.pruneExpiredGhosted(now);
    this.sleepIdleSpaces(now);
  }

  // Space sleep: a space nobody has looked at for a while puts its tabs to sleep and stops its
  // extensions, which is what frees 1Password's worker. Anything protected holds the whole space
  // awake: music playing in Personal keeps Personal up.
  private sleepIdleSpaces(now: number): void {
    const limit = this.resolved.spaceSleepMin * this.clock.minuteMs;
    if (!Number.isFinite(limit)) return;
    for (const rt of this.spaces.values()) {
      if (rt.id === this.activeSpace) {
        rt.lastUsedAt = now;
        continue;
      }
      if (!rt.opened || rt.asleep || rt.dozing || !rt.partition || now - rt.lastUsedAt < limit) continue;
      const items = [...this.items.values()].filter((i) => i.spaceId === rt.id && (i.state === 'awake' || i.state === 'frozen'));
      if (items.some((i) => i.pending > 0)) continue;
      // Protections other than 'count' hold the entire space awake (audio, call, agent, always_awake).
      const hasNonCountProtection = (i: Item): boolean =>
        i.policy === 'always_awake' || protections(this.lifeTab(i), now, this.clock).some((p) => p.key !== 'count');
      const held = items.find(hasNonCountProtection);
      if (held) {
        rt.lastUsedAt = now - limit + this.clock.minuteMs; // look again in a minute
        continue;
      }
      const isCountOnly = (i: Item): boolean =>
        protections(this.lifeTab(i), now, this.clock).some((p) => p.key === 'count');
      const toSleep = items.filter((i) => !isCountOnly(i));
      const keptCounted = items.filter(isCountOnly);
      if (toSleep.length) {
        for (const item of toSleep) void this.runOp(item, () => this.doSleep(item, 'its space went to sleep'));
        continue; // the extensions go once every non-counted page has slept
      }
      // Unload extensions (freeing 1Password's ~105-157 MB worker) in both sleep and doze.
      const partition = rt.partition;
      rt.extensionWork = rt.extensionWork.then(() => this.engine.unloadExtensions(partition)).catch(() => {});
      rt.extensions.clear();
      if (keptCounted.length > 0) {
        rt.dozing = true;
        this.log('space', `${spaceById(this.config, rt.id)?.name ?? rt.id} is dozing: extensions unloaded, ${keptCounted.length} counted app(s) kept awake`);
      } else {
        rt.asleep = true;
        this.log('space', `${spaceById(this.config, rt.id)?.name ?? rt.id} went to sleep: unused for ${fmtMin(this.resolved.spaceSleepMin)}`);
      }
      this.changed();
    }
  }

  // The system is short of memory: every policy tightens one step until it says otherwise.
  setMemoryPressure(on: boolean): void {
    if (this.pressure === on) return;
    this.pressure = on;
    this.log('lifecycle', on ? 'memory pressure: every policy tightens one step' : 'memory pressure over');
    this.changed();
  }

  /* ---------- agents: who they are ---------- */

  // Makes the session's agents match the config. An agent that left the config, or became a
  // different kind of agent, loses everything it had at once.
  private syncAgents(): void {
    const defs = new Map((this.config.agents ?? []).map((a) => [a.id, a]));
    let changed = false;
    for (const [id, agent] of [...this.agents]) {
      const def = defs.get(id);
      if (def && isRemoteAgent(def) === isRemoteAgent(agent.def) && hasOwnSpace(def) === hasOwnSpace(agent.def)) {
        agent.def = def;
        continue;
      }
      this.dropAgent(id, def ? 'its entry in the config changed' : 'it was taken out of the config');
      changed = true;
    }
    for (const [id, def] of defs) {
      if (this.agents.has(id)) continue;
      this.agents.set(id, { def, status: 'idle', statusAuto: true, links: 0, linkedAt: null, unlinkedAt: null, usedAt: 0 });
      changed = true;
    }
    this.pruneAgentState();
    if (changed) this.emitAgent({ type: 'agents' });
  }

  // What is kept for agents between runs: a key only for an agent on another machine that is in
  // the config, a token only for one on this Mac. Anything else is forgotten and written out at
  // once, at start as well as on a change (the config may have been edited while Bulkhead was
  // closed), so an id that comes back later starts with nothing.
  private pruneAgentState(): void {
    const data = this.deps.state.data;
    let dropped = false;
    for (const id of Object.keys(data.pairings ?? {})) {
      const agent = this.agents.get(id);
      if (agent && isRemoteAgent(agent.def)) continue;
      delete data.pairings![id];
      dropped = true;
    }
    for (const id of Object.keys(data.tokens ?? {})) {
      const agent = this.agents.get(id);
      if (agent && !isRemoteAgent(agent.def)) continue;
      delete data.tokens![id];
      dropped = true;
    }
    if (data.standing?.some((s) => !this.agents.has(s.agent))) {
      data.standing = data.standing.filter((s) => this.agents.has(s.agent));
      dropped = true;
    }
    if (!dropped) return;
    this.deps.state.touch();
    this.deps.state.flush();
    this.log('agent', 'forgot what was saved for agents that are no longer in the config');
  }

  private dropAgent(id: string, why: string): void {
    this.returnAll({ agent: id }, why);
    // Its own tabs go with it. Cut off now; closed in a moment.
    const own = ownSpaceId(id);
    this.cut([...this.items.values()].filter((i) => i.spaceId === own), why);
    this.grants.delete(ownGrantId(id));
    this.blockedSites.delete(ownGrantId(id));
    this.line.forgetAgent(id);
    if (this.watch?.agent === id) this.watch = null;
    // A key or a token for an agent that isn't there opens nothing, and must not open anything
    // for an agent that is later given the same id.
    const data = this.deps.state.data;
    // Written out there and then: a key that is revoked isn't left on disk until the next save.
    let forgot = false;
    if (data.pairings?.[id] || data.tokens?.[id]) {
      delete data.pairings?.[id];
      delete data.tokens?.[id];
      forgot = true;
    }
    if (data.standing?.some((s) => s.agent === id)) {
      data.standing = data.standing.filter((s) => s.agent !== id);
      forgot = true;
    }
    if (forgot) {
      this.deps.state.touch();
      this.deps.state.flush();
    }
    this.agents.delete(id);
    if (this.spaces.has(own)) void this.closeSpace(own).then(() => this.spaces.delete(own));
    this.log('agent', `${id} is gone: ${why}`);
  }

  private agentName(id: string): string {
    return this.agents.get(id)?.def.name ?? id;
  }

  private paired(id: string): boolean {
    return Boolean(this.deps.state.data.pairings?.[id]?.fingerprint);
  }

  private statusOf(agent: AgentRuntime): AgentStatus {
    return this.line.needsYou(agent.def.id) ? 'needs_you' : agent.status;
  }

  // An agent's own space and the grant that covers its tabs there, made when first needed.
  private ownGrant(agentId: string): Grant | null {
    const agent = this.agents.get(agentId);
    if (!agent || !hasOwnSpace(agent.def)) return null;
    const space = ownSpaceId(agentId);
    if (!this.spaces.has(space)) this.spaces.set(space, { id: space, tabs: [], apps: new Map(), active: null, opened: false, partition: null, extensions: new Map(), extensionWork: Promise.resolve(), muted: false, lastUsedAt: this.now(), asleep: false, dozing: false, icons: new Map(), savedCounts: new Map(), history: [], historyVersion: 0 });
    const had = this.grants.get(ownGrantId(agentId));
    if (had) return had;
    const now = this.now();
    const grant: Grant = { id: ownGrantId(agentId), agent: agentId, space, what: { kind: 'own' }, mode: 'scripted', sites: null, remote: false, standing: false, note: '', at: now, usedAt: now, apps: [] };
    this.grants.set(grant.id, grant);
    return grant;
  }

  onAgentEvent(listener: (event: AgentEvent) => void): () => void {
    this.agentListeners.add(listener);
    return () => this.agentListeners.delete(listener);
  }

  // A page in an agent's hands is somewhere else or is called something else: the agent's
  // connections are told, so the list they keep of its pages stays true.
  private aboutChanged(item: Item): void {
    const agent = this.grantOf(item)?.agent;
    if (agent) this.emitAgent({ type: 'scope', agent });
  }

  // A listener that fails mustn't stop what comes after it: taking a page back goes on whatever
  // the bridge does with the news.
  private emitAgent(event: AgentEvent): void {
    for (const l of [...this.agentListeners]) {
      try {
        l(event);
      } catch (e) {
        this.log('agent', `a listener failed on ${event.type}: ${(e as Error).message}`);
      }
    }
  }

  /* ---------- MCP: whether agents can connect, and where Bulkhead listens for them ---------- */
  //
  // Two settings, changed only from a menu at this Mac (never by a command from the shell, and
  // never by the config): MCP on or off, and the networks it listens on. They are kept with
  // this Mac's state, beside the tokens and the pairings. Off, or with an agent's network not
  // chosen, that agent holds nothing it can reach: `held` answers for every command.

  mcp(): McpSettings {
    return this.mcpNow;
  }

  // Why an agent can reach nothing as MCP is set, or null when it can.
  private barred(def: AgentDef): Barred | null {
    return barredBy(this.mcpNow, isRemoteAgent(def));
  }

  agentBarred(agentId: string): string | null {
    const agent = this.agents.get(agentId);
    return agent ? (this.barred(agent.def)?.why ?? null) : 'no such agent';
  }

  private saveMcp(next: McpSettings, said: string): void {
    this.mcpNow = { on: next.on, listenOn: [...next.listenOn] };
    this.deps.state.data.mcp = { on: next.on, listenOn: [...next.listenOn] };
    // On the disk before anything listens differently: a crash never brings back a wider setting.
    this.deps.state.touch();
    this.deps.state.flush();
    this.log('agent', said);
    // Every connection that may no longer be ends as this is heard, and every listener that
    // may no longer listen closes.
    this.emitAgent({ type: 'listen' });
    this.changed();
  }

  // Everything that is lent: each tab, app or group in an agent's hands. An agent's own tabs
  // are not among them; they were never yours.
  private lentGrants(): Grant[] {
    return [...this.grants.values()].filter((g) => g.what.kind !== 'own');
  }

  // What is still lent that a change to MCP puts back within its agent's reach. Turning MCP
  // on, or choosing a network, lets those agents back in to what they hold, and that is said
  // with the change: nothing comes within an agent's reach again without the window saying so.
  private regained(before: McpSettings, after: McpSettings): string {
    let n = 0;
    for (const grant of this.lentGrants()) {
      const def = this.agents.get(grant.agent)?.def;
      if (def && barredBy(before, isRemoteAgent(def)) && !barredBy(after, isRemoteAgent(def))) n++;
    }
    return n === 0 ? '' : n === 1 ? ' 1 thing that is still lent can be reached by its agent again.' : ` ${n} things that are still lent can be reached by their agents again.`;
  }

  // Turns MCP on or off. Off: every agent is disconnected, nothing listens, and nothing an
  // agent holds can be reached, until it is turned on again. What is lent stays lent, which is
  // where this differs from the kill switch, and the window says so when something is.
  setMcp(on: boolean): void {
    if (on) this.killLatched = false;
    if (this.mcpNow.on === on) return;
    const where = this.mcpNow.listenOn.map((n) => NETWORK_LABELS[n]);
    const next: McpSettings = { on, listenOn: this.mcpNow.listenOn };
    const lent = this.lentGrants().length;
    this.notice = !on
      ? `MCP is off. Every agent is disconnected, and nothing listens until you turn it on again.${lent ? ` What is lent stays lent (${lent === 1 ? '1 thing' : `${lent} things`}). To take it back, return it or use the kill switch.` : ''}`
      : where.length
        ? `MCP is on. It listens on ${listed(where)}, and only while there is an agent to listen for.${this.regained(this.mcpNow, next)}`
        : 'MCP is on, but listens on no network: choose where under MCP Listen On.';
    this.saveMcp(next, on ? `MCP turned on; it listens on ${listed(where) || 'no network'}` : 'MCP turned off: every agent is disconnected and nothing listens');
  }

  // Chooses one of the networks MCP listens on, or takes it off the list. Taken off, what was
  // listening there closes and whoever was connected through it is disconnected.
  setMcpListen(network: ListenNetwork, on: boolean): void {
    if (!LISTEN_NETWORKS.includes(network) || this.mcpNow.listenOn.includes(network) === on) return;
    const listenOn = LISTEN_NETWORKS.filter((n) => (n === network ? on : this.mcpNow.listenOn.includes(n)));
    const where = listenOn.map((n) => NETWORK_LABELS[n]);
    const now = where.length ? `MCP listens on ${listed(where)}` : 'MCP listens on no network, so no agent can connect';
    const next: McpSettings = { on: this.mcpNow.on, listenOn };
    this.notice = `${now}${this.mcpNow.on ? '' : ' (when it is on; it is off)'}.${on && network === 'private_lan' ? ' On a private LAN, anything on that network can reach the port; only an agent you have paired gets past it.' : ''}${this.regained(this.mcpNow, next)}`;
    this.saveMcp(next, `${NETWORK_LABELS[network]} ${on ? 'chosen for' : 'taken off'} MCP's networks: ${where.join(', ') || 'none'}`);
  }

  /* ---------- the activity log ---------- */

  private record(agentId: string, what: ActivityKind, detail: string, about: { item?: Item | null; space?: string | null } = {}): void {
    if (!agentId) return;
    const item = about.item ?? null;
    const spaceId = about.space ?? (item && !ownerOfSpace(item.spaceId) ? item.spaceId : null);
    const space = spaceId ? spaceById(this.config, spaceId) : null;
    const entry = activityLine({ at: this.now(), agent: agentId, agentName: this.agentName(agentId), space: space?.id ?? null, spaceName: space?.name ?? null, item: item?.id ?? null, url: item?.url ?? '', what, detail });
    // The same thing again within a moment is one line.
    if (this.lastActivity && sameActivity(this.lastActivity, entry)) return;
    this.lastActivity = entry;
    this.activity.push(entry);
    if (this.activity.length > MAX_ACTIVITY) this.activity.splice(0, this.activity.length - MAX_ACTIVITY);
    try {
      this.deps.activity?.append(entry);
    } catch (e) {
      this.log('agent', `the activity log couldn't be written: ${(e as Error).message}`);
    }
  }

  // The activity log, newest last: everything kept, or only what is about one space.
  activityLog(space?: string): Activity[] {
    let all: Activity[];
    try {
      all = this.deps.activity?.read() ?? this.activity;
    } catch {
      all = this.activity;
    }
    return space ? all.filter((e) => e.space === space) : [...all];
  }

  // The same, as a file to keep: one row for each thing that happened.
  activityCsv(space?: string): string {
    return activityCsv(this.activityLog(), space);
  }

  // A picture of a lent page as the agent works, where the space asks for them. At most one
  // every few seconds for a page, taken after the command that changed it.
  private picture(item: Item, grant: Grant): void {
    const space = spaceById(this.config, grant.space);
    const view = item.view;
    if (!space?.agent?.record || !view || view.isDestroyed()) return;
    const now = this.now();
    if (now - (this.pictured.get(item.id) ?? -Infinity) < PICTURE_EVERY_MS) return;
    this.pictured.set(item.id, now);
    void this.engine
      .capture(view, 'visible')
      .then((png) => {
        if (item.grant !== grant.id) return;
        const dir = path.join(this.capturesDir(space), 'Agents', this.agentName(grant.agent).replace(/[\\/:*?"<>|]/g, '-'));
        const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
        fs.mkdirSync(dir, { recursive: true });
        const base = path.join(dir, `${(hostOf(item.url) || 'page').replace(/[^A-Za-z0-9.-]/g, '-')}-${stamp}`);
        let file = `${base}.png`;
        for (let n = 2; fs.existsSync(file); n++) file = `${base}-${n}.png`;
        fs.writeFileSync(file, png, { mode: 0o600 });
        this.record(grant.agent, 'picture', file.replace(os.homedir(), '~'), { item });
      })
      .catch((e: Error) => this.log('agent', `a picture of ${this.label(item)} couldn't be kept: ${e.message}`));
  }

  /* ---------- what an agent holds ---------- */

  private grantOf(item: Item): Grant | null {
    return item.grant ? (this.grants.get(item.grant) ?? null) : null;
  }

  // Everything in a grant now: what was lent and what it opened. Apps first, in the order they
  // had on the app bar when they were lent, then tabs in the order of the tab strip.
  private members(grant: Grant): Item[] {
    const rt = this.spaces.get(grant.space);
    const rank = (i: Item): number => {
      const app = i.kind === 'app' && !i.lentFrom ? grant.apps.findIndex((a) => a.id === i.appId) : -1;
      if (app >= 0) return app;
      const tab = rt ? rt.tabs.indexOf(i.id) : -1;
      return grant.apps.length + (tab >= 0 ? tab : rt ? rt.tabs.length : 0);
    };
    return [...this.items.values()].filter((i) => i.grant === grant.id).sort((a, b) => rank(a) - rank(b));
  }

  private grantLabel(grant: Grant): string {
    if (grant.what.kind === 'tab') {
      const item = this.items.get(grant.what.item);
      return item ? item.title || hostOf(item.url) || 'a tab' : 'a tab';
    }
    if (grant.what.kind === 'app') return grant.apps[0]?.name ?? 'an app';
    if (grant.what.kind === 'own') return 'its own tabs';
    const id = grant.what.group;
    const space = spaceById(this.config, grant.space);
    return this.config.templates?.find((t) => t.id === id)?.name ?? space?.app_groups?.find((g) => g.id === id)?.name ?? 'a group';
  }

  private lentMark(item: Item | null | undefined): LentMark | null {
    const grant = item ? this.grantOf(item) : null;
    const agent = grant ? this.agents.get(grant.agent) : null;
    return grant && agent ? { agent: agent.def.id, name: agent.def.name, color: agent.def.color ?? DEFAULT_AGENT_COLOR, status: this.statusOf(agent), grant: grant.id } : null;
  }

  // The size a page keeps drawing at while nobody is looking at it.
  private holdSize(): { width: number; height: number } {
    const s = this.stage;
    return s && s.width >= 320 && s.height >= 240 ? { width: Math.round(s.width), height: Math.round(s.height) } : { width: 1280, height: 800 };
  }

  // Puts a page that is in an agent's hands under what holds it there: the guard on where it
  // may go, the shield over your clicks while the agent drives, and drawing while unseen.
  private applyLent(item: Item): void {
    const view = item.view;
    const grant = this.grantOf(item);
    if (!view || view.isDestroyed() || !grant) return;
    item.clearGuardOnLoad = false;
    if (item.clearGuardTimer) {
      clearTimeout(item.clearGuardTimer);
      item.clearGuardTimer = null;
    }
    this.engine.guard(view, { sites: grant.sites });
    this.engine.hold(view, this.holdSize());
    this.engine.shield(view, item.controller === 'agent');
  }

  // The tab nearest to one that is leaving your hands, that is still yours.
  private ownNear(rt: SpaceRuntime, id: string): string | null {
    const at = rt.tabs.indexOf(id);
    const mine = (tabId: string | undefined): tabId is string => Boolean(tabId && tabId !== id && !this.items.get(tabId)?.grant);
    for (let d = 1; d <= rt.tabs.length; d++) {
      if (at >= 0 && mine(rt.tabs[at + d])) return rt.tabs[at + d]!;
      if (at >= 0 && mine(rt.tabs[at - d])) return rt.tabs[at - d]!;
    }
    return rt.tabs.find(mine) ?? null;
  }

  /* ---------- warp: lending ---------- */

  // What would be lent, checked against everything that could refuse it. Changes nothing.
  private lendPlan(req: LendRequest): LendPlan | string {
    const agent = this.agents.get(req.agent);
    if (!agent) return "that agent isn't in the config";
    const remote = isRemoteAgent(agent.def);
    if (remote && !this.paired(req.agent)) return `${agent.def.name} isn't paired yet`;
    let space: SpaceDef | undefined;
    let what: GrantWhat;
    let label: string;
    const roots: Item[] = [];
    let apps: GrantApp[] = [];
    let appSites: string[] = [];
    if (req.what === 'tab') {
      const item = this.items.get(req.id);
      if (!item || item.kind !== 'tab') return "that isn't a tab";
      // An agent's own tab, or a page in a throwaway identity, isn't a space's to lend.
      space = item.side ? undefined : spaceById(this.config, item.spaceId);
      if (!space) return "that tab can't be lent";
      if (item.grant) return `it is already with ${this.agentName(this.grantOf(item)?.agent ?? '')}`;
      if (item.state === 'blank' || !item.url) return "there's no page in that tab";
      what = { kind: 'tab', item: item.id };
      label = item.title || hostOf(item.url) || 'a tab';
      roots.push(item);
    } else if (req.what === 'app') {
      const ref = this.appRef(req.id);
      space = ref ? spaceById(this.config, ref.spaceId) : undefined;
      const app = space && ref ? this.appsOf(space).find((a) => a.def.id === ref.appId) : undefined;
      if (!space || !app) return "that isn't an app";
      if (app.needs) return `${app.def.name} needs ${app.needs}`;
      what = { kind: 'app', app: app.def.id };
      label = app.def.name;
      apps = [{ id: app.def.id, name: app.def.name, url: app.url }];
      appSites = [...(app.def.sites ?? []), ...this.spaceAppSitesOf(space, app.def.id)];
    } else {
      space = spaceById(this.config, req.space ?? this.activeSpace ?? '');
      const members = space ? this.appsOf(space).filter((a) => (a.template?.id ?? a.group?.id) === req.id && !a.needs) : [];
      if (!space || !members.length) return 'that group has no apps to lend';
      what = { kind: 'group', group: req.id };
      label = members[0]!.template?.name ?? members[0]!.group?.name ?? 'a group';
      apps = members.map((a) => ({ id: a.def.id, name: a.def.name, url: a.url }));
      appSites = members.flatMap((a) => [...(a.def.sites ?? []), ...this.spaceAppSitesOf(space!, a.def.id)]);
    }
    const policy = space.agent;
    if (policy?.allow_warp === false) return `${space.name} doesn't lend its pages to agents`;
    const rt = this.spaces.get(space.id);
    if (!rt) return "that space isn't open";
    for (const a of apps) {
      const item = this.items.get(rt.apps.get(a.id) ?? '');
      if (item) roots.push(item);
    }
    const taken = roots.find((i) => i.grant);
    if (taken) return `${taken.kind === 'app' ? (apps.find((a) => a.id === taken.appId)?.name ?? 'part of it') : 'it'} is already with ${this.agentName(this.grantOf(taken)?.agent ?? '')}; return that first`;
    const optIn = standingEntry(policy, req.agent, what);
    const mode = req.mode ?? defaultMode(agent.def, optIn);
    // Where every page of it is now, and where each app starts: all of it has to be inside the
    // sites, or the agent would be handed a page it may not be on.
    const urls = req.what === 'tab' ? [roots[0]!.url] : apps.flatMap((a) => [a.url, this.items.get(appItemId(space.id, a.id))?.url ?? '']).filter(Boolean);
    const s = grantSites({ asked: req.sites ?? optIn?.sites, policy, remote, urls, appSites: req.what === 'tab' ? undefined : appSites });
    if ('refused' in s) return s.refused;
    // It is a standing grant only while it does no more than the space opted in to. Lent with
    // more (a wider mode, other sites), it is an ordinary grant and ends like one.
    const standing = optIn && standingCovers(optIn, mode, s.sites) ? optIn : null;
    if (req.restored && !standing) return optIn ? 'the space now opts in to less than it was lent with' : 'the space no longer opts in to it';
    let linked: Item[] = [];
    if (mode !== 'read_only') {
      // Pages that opened one another can drive one another, whatever the agent is allowed:
      // through one of them it would reach the rest. So they go together or not at all, and a
      // window the page has open, which can't be lent, has to be closed first.
      const live = (i: Item): boolean => Boolean(i.view && !i.view.isDestroyed());
      const families = new Set(roots.filter(live).map((i) => i.family));
      linked = [...this.items.values()].filter((i) => !roots.includes(i) && i.kind !== 'companion' && i.spaceId === space.id && live(i) && families.has(i.family));
      if (linked.some((i) => i.grant)) return 'a tab linked to it is already lent';
      const windowed = [...roots, ...linked].find((i) => live(i) && this.engine.openWindows(i.view!) > 0);
      if (windowed) return `${windowed.title || hostOf(windowed.url) || 'that page'} has a window of its own open (a sign-in window, perhaps); close it first`;
      const off = s.sites ? linked.find((i) => i.url && navigationRefusal(s.sites, i.url)) : undefined;
      if (off) return `a tab linked to it (${hostOf(off.url)}) isn't on one of those sites`;
    }
    return { agent, remote, space, rt, what, label, roots, apps, linked, mode, sites: s.sites, standing: Boolean(standing) };
  }

  // Lends a tab, an app or an app group to an agent. Returns why it wasn't lent, or null when
  // it was.
  async lend(req: LendRequest): Promise<string | null> {
    const first = this.lendPlan(req);
    if (typeof first === 'string') return first;
    if (first.linked.length && !req.restored) {
      const n = first.linked.length;
      const ok = await this.deps.ui.confirm({
        message: n === 1 ? 'Lend the tab linked to it too?' : `Lend the ${n} tabs linked to it too?`,
        detail: `${n === 1 ? 'Another tab was' : `${n} other tabs were`} opened from this page, or opened it. Linked pages can drive each other, so ${first.agent.def.name} could reach ${n === 1 ? 'it' : 'them'} through this one. ${n === 1 ? 'It goes' : 'They go'} with it and ${n === 1 ? 'comes' : 'come'} back with it.`,
        confirm: n === 1 ? 'Lend It Too' : 'Lend Them Too',
      });
      if (!ok) return 'the tabs linked to it would have to go with it';
    }
    // Looked at again from the start: while the question was open, anything may have changed.
    const plan = this.lendPlan(req);
    if (typeof plan === 'string') return plan;
    if (plan.linked.some((i) => !first.linked.includes(i))) return 'another tab became linked to it meanwhile; try again';

    const now = this.now();
    const grant: Grant = { id: `g-${this.newId()}`, agent: req.agent, space: plan.space.id, what: plan.what, mode: plan.mode, sites: plan.sites, remote: plan.remote, standing: plan.standing, note: plainText(req.note ?? '', MAX_NOTE), at: now, usedAt: now, apps: plan.apps };
    this.grants.set(grant.id, grant);
    const rt = plan.rt;
    const roots = [...plan.roots];
    // Every app of it has an item from here on, open or not, so that "is it lent" is one
    // question with one answer: does its item name a grant.
    for (const a of plan.apps) {
      if (this.items.has(rt.apps.get(a.id) ?? '')) continue;
      const item = this.makeItem(plan.space.id, 'app', a.id, { id: appItemId(plan.space.id, a.id), title: a.name });
      rt.apps.set(a.id, item.id);
      roots.push(item);
    }
    const all = [...roots, ...plan.linked];
    for (const item of all) {
      item.grant = grant.id;
      item.countTainted = true;
      item.mediaTainted = true;
      item.clearCountTaintOnLoad = false;
      item.controller = 'agent';
      item.lentFrom = roots.includes(item) ? null : (roots.find((r) => r.family === item.family)?.id ?? roots[0]!.id);
      // The page you're on is no longer yours to be on: your space moves to the nearest one that is.
      if (rt.active === item.id) rt.active = this.ownNear(rt, item.id);
      if (this.finding?.itemId === item.id) this.endFind(false);
    }
    // An agent needs a page to be there: what was frozen or asleep wakes, and a lent app that
    // wasn't open opens. The apps of a lent group that aren't open stay closed until asked for.
    for (const item of all) {
      this.applyLent(item);
      const woken = (): void => this.emitAgent({ type: 'scope', agent: req.agent });
      if (item.state === 'frozen') void this.runOp(item, () => this.doResume(item, 'lent to an agent')).then(woken);
      else if (item.state === 'sleeping') void this.runOp(item, () => this.doWake(item, 'lent to an agent')).then(woken);
      else if (item.state === 'blank' && grant.what.kind === 'app') this.load(item, plan.apps[0]!.url);
    }
    if (grant.standing) this.rememberStanding(grant);
    this.record(req.agent, 'lent', `${plan.label}: ${MODE_WORDS[grant.mode]}${grant.sites ? `, on ${grant.sites.join(', ')}` : ''}${grant.standing ? ', standing' : ''}${grant.note ? `. Asked: ${grant.note}` : ''}`, { space: grant.space, item: plan.roots[0] });
    this.log('agent', `lent ${plan.label} from ${plan.space.name} to ${plan.agent.def.name} (${grant.mode}${grant.remote ? ', remote' : ''})`);
    // Lent all the same, and said: as MCP is set, the agent can't come for it.
    const bar = req.restored ? null : this.barred(plan.agent.def);
    if (bar) this.notice = `${plan.label} is lent to ${plan.agent.def.name}, which can't connect: ${bar.why}.`;
    void this.layout();
    this.emitAgent({ type: 'scope', agent: req.agent });
    this.changed();
    return null;
  }

  private rememberStanding(grant: Grant): void {
    if (grant.what.kind !== 'app' && grant.what.kind !== 'group') return;
    const data = this.deps.state.data;
    const entry: SavedStanding = { agent: grant.agent, space: grant.space, ...(grant.what.kind === 'app' ? { app: grant.what.app } : { group: grant.what.group }), mode: grant.mode, sites: grant.sites };
    data.standing = [...(data.standing ?? []).filter((s) => !(s.agent === entry.agent && s.space === entry.space && s.app === entry.app && s.group === entry.group)), entry];
    this.deps.state.touch();
  }

  private forgetStanding(grant: Grant): void {
    const data = this.deps.state.data;
    if (!grant.standing || !data.standing?.length) return;
    const app = grant.what.kind === 'app' ? grant.what.app : undefined;
    const group = grant.what.kind === 'group' ? grant.what.group : undefined;
    data.standing = data.standing.filter((s) => !(s.agent === grant.agent && s.space === grant.space && s.app === app && s.group === group));
    this.deps.state.touch();
  }

  // The standing grants you made, lent again at the start: each only if its space still opts
  // in, its agent is still there and (for one on another machine) still paired.
  private async restoreStanding(): Promise<void> {
    for (const s of [...(this.deps.state.data.standing ?? [])]) {
      const no = await this.lend({ what: s.app ? 'app' : 'group', id: s.app ? appItemId(s.space, s.app) : (s.group ?? ''), agent: s.agent, space: s.space, mode: s.mode, sites: s.sites ?? undefined, restored: true });
      if (!no) continue;
      this.log('agent', `a standing grant to ${s.agent} in ${s.space} wasn't lent again: ${no}`);
      const data = this.deps.state.data;
      data.standing = (data.standing ?? []).filter((x) => x !== s);
      this.deps.state.touch();
    }
  }

  /* ---------- return: taking back ---------- */

  // Takes pages out of an agent's hands. All of it happens here, at once, and in this order:
  //   1. they leave the agent's scope, so nothing it sends can name them any more
  //   2. the bridge is told: it refuses what is on its way and ends the agent's sessions on them
  //   3. each page's debugging channel is ended, whatever the bridge did or didn't do
  //   4. only then is the page let go: your clicks reach it, and it may go where it likes
  // Nothing in here waits for anything.
  private cut(items: Item[], why: string): void {
    const lent = items.filter((i) => i.grant);
    if (!lent.length) return;
    const scriptedIds = new Set(lent.filter((i) => this.grantOf(i)?.mode === 'scripted').map((i) => i.id));
    const byAgent = new Map<string, string[]>();
    for (const item of lent) {
      const grantId = item.grant;
      if (grantId) {
        const map = this.blockedSites.get(grantId);
        if (map) {
          for (const [k, e] of map) if (e.itemId === item.id) map.delete(k);
          if (!map.size) this.blockedSites.delete(grantId);
        }
      }
      const agent = this.grantOf(item)?.agent;
      item.grant = null;
      item.controller = 'user';
      item.lentFrom = null;
      if (!agent) continue;
      const list = byAgent.get(agent);
      if (list) list.push(item.id);
      else byAgent.set(agent, [item.id]);
    }
    for (const [agent, ids] of byAgent) this.emitAgent({ type: 'cut', agent, items: ids, why });
    for (const item of lent) {
      const view = item.view;
      if (!view || view.isDestroyed()) continue;
      item.unshieldOnLoad = false;
      this.engine.detach(view);
      this.engine.shield(view, false);
      this.engine.hold(view, null);
      if (scriptedIds.has(item.id)) {
        // H4: Forced unblockable reset of EVERY scripted-mode page while the site fence is STILL active
        // (including blob:/data:/filesystem:/about:blank via fallback navigation) so planted scripts or
        // beforeunload handlers can never survive Return or exfiltrate before teardown.
        item.clearGuardOnLoad = true;
        if (item.clearGuardTimer) clearTimeout(item.clearGuardTimer);
        item.clearGuardTimer = setTimeout(() => {
          this.clearPendingGuard(item, view);
        }, 15000);
        item.clearGuardTimer.unref?.();
        try {
          this.forceResetView(item, view);
        } catch {
          this.clearPendingGuard(item, view);
        }
      } else {
        this.clearPendingGuard(item, view);
      }
    }
  }

  private clearPendingGuard(item: Item, view: EngineView | null = item.view): void {
    item.clearGuardOnLoad = false;
    if (item.clearGuardTimer) {
      clearTimeout(item.clearGuardTimer);
      item.clearGuardTimer = null;
    }
    if (view && !view.isDestroyed() && !item.grant) this.engine.guard(view, null);
  }

  private safeResetUrl(item: Item): string {
    if (/^https?:\/\//i.test(item.lastWebUrl)) return item.lastWebUrl;
    if (item.kind === 'app' && item.appId) {
      const space = spaceById(this.config, item.spaceId);
      const app = space ? this.appsOf(space).find((a) => a.def.id === item.appId) : undefined;
      if (app?.url && /^https?:\/\//i.test(app.url)) return app.url;
    }
    return 'about:blank';
  }

  private forceResetView(item: Item, view: EngineView): void {
    if (/^https?:\/\//i.test(item.url)) {
      view.reload({ force: true });
      return;
    }
    void view.load(this.safeResetUrl(item), { force: true }).catch(() => {});
  }

  // Everything that comes back with one item. A lent tab or app comes back whole, with what it
  // opened. Out of a lent group, one app comes back with what it opened, and with any page
  // linked to those; the rest of the group stays.
  private returning(item: Item): Item[] {
    const grant = this.grantOf(item);
    if (!grant) return [];
    if (grant.what.kind === 'own') return [item];
    const all = this.members(grant);
    if (grant.what.kind !== 'group') return all;
    const root = item.lentFrom ?? item.id;
    const set = all.filter((m) => m.id === root || m.lentFrom === root);
    const families = new Set(set.filter((m) => m.view && !m.view.isDestroyed()).map((m) => m.family));
    return all.filter((m) => set.includes(m) || (m.view && !m.view.isDestroyed() && families.has(m.family)));
  }

  // Gives pages back to their space. `landing: false` when they are about to be closed.
  private release(items: Item[], why: string, options: { landing?: boolean } = {}): void {
    const lent = items.filter((i) => i.grant);
    if (!lent.length) return;
    const touched = new Map<Grant, { roots: Item[]; label: string }>();
    for (const item of lent) {
      const grant = this.grantOf(item);
      if (!grant) continue;
      const t = touched.get(grant) ?? { roots: [], label: this.grantLabel(grant) };
      if (!item.lentFrom) t.roots.push(item);
      touched.set(grant, t);
    }
    // The log names the page that came back when it is one page: a lent tab, or one app.
    const about = (grant: Grant, t: { roots: Item[] }): { item: Item | null; space: string } => ({ item: t.roots.length === 1 ? t.roots[0]! : null, space: grant.space });
    this.cut(lent, why);
    for (const item of lent) {
      this.line.forgetItem(item.id);
      this.pictured.delete(item.id);
    }
    for (const [grant, t] of touched) {
      if (grant.what.kind === 'own') continue;
      const left = this.members(grant);
      if (left.some((i) => !i.lentFrom)) {
        // Part of a lent group came back; the rest is still lent.
        this.record(grant.agent, 'returned', `part of ${t.label}: ${why}`, about(grant, t));
        continue;
      }
      // Nothing that was lent is left, so the grant is over, and what it opened comes back too.
      this.cut(left, why);
      this.grants.delete(grant.id);
      this.blockedSites.delete(grant.id);
      this.forgetStanding(grant);
      this.record(grant.agent, 'returned', `${t.label}: ${why}`, about(grant, t));
      this.log('agent', `${t.label} is back from ${this.agentName(grant.agent)}: ${why}`);
    }
    // An app that left the config while it was lent goes now that it's back.
    this.dropGoneApps();
    // You were watching one of them: it is yours again, so you are looking at it in its own space.
    const seen = options.landing !== false && this.watch?.item ? lent.find((i) => i.id === this.watch?.item) : undefined;
    const home = seen && this.items.has(seen.id) ? this.spaces.get(seen.spaceId) : undefined;
    if (seen && home && spaceById(this.config, seen.spaceId)) {
      this.watch = null;
      home.active = seen.id;
      this.selectSpace(seen.spaceId);
    } else void this.layout();
    for (const grant of touched.keys()) this.emitAgent({ type: 'scope', agent: grant.agent });
    this.changed();
  }

  // One tab or app goes back to its space.
  private returnItem(id: string, why = 'you returned it'): boolean {
    const item = this.items.get(id);
    const grant = item ? this.grantOf(item) : null;
    if (!item || !grant || grant.what.kind === 'own') return false;
    this.release(this.returning(item), why);
    return true;
  }

  private returnGrant(id: string, why = 'you returned it'): boolean {
    const grant = this.grants.get(id);
    if (!grant || grant.what.kind === 'own') return false;
    this.release(this.members(grant), why);
    return true;
  }

  // Return All: everything an agent has from one space, everything an agent has, or everything.
  // One cut for all of it, so nothing is still in an agent's hands while the rest comes back.
  returnAll(filter: { agent?: string; space?: string } = {}, why = 'you returned everything'): number {
    const grants = [...this.grants.values()].filter((g) => g.what.kind !== 'own' && (!filter.agent || g.agent === filter.agent) && (!filter.space || g.space === filter.space));
    this.release(
      grants.flatMap((g) => this.members(g)),
      why,
    );
    // A grant with nothing in it can't be left behind, whatever happened to its pages.
    for (const g of grants) {
      if (!this.grants.delete(g.id)) continue;
      this.blockedSites.delete(g.id);
      this.forgetStanding(g);
      this.record(g.agent, 'returned', `${this.grantLabel(g)}: ${why}`, { space: g.space });
    }
    return grants.length;
  }

  // The kill switch: everything back from every agent, every remote grant over, and every
  // agent's connection ended. Safe to call at any time, from anywhere.
  isKillLatched(): boolean {
    return this.killLatched;
  }

  killSwitch(): void {
    this.killLatched = true;
    const n = this.returnAll({}, 'the kill switch');
    this.blockedSites.clear();
    this.emitAgent({ type: 'kill' });
    // Also sever and reload any scripted agent-owned tabs, and latch MCP OFF so agents cannot
    // reconnect with old tokens until the user explicitly re-enables MCP.
    for (const item of this.items.values()) {
      if (item.grant && item.view && !item.view.isDestroyed()) {
        this.engine.detach(item.view);
        try {
          this.forceResetView(item, item.view);
        } catch {}
      }
    }
    if (this.mcp().on) this.setMcp(false);
    for (const agent of this.agents.values()) {
      agent.status = 'idle';
      agent.statusAuto = true;
    }
    this.notice = n ? `Everything is back from every agent (${n === 1 ? '1 thing' : `${n} things`}), and every agent is disconnected.` : 'Every agent is disconnected. Nothing was lent.';
    this.log('agent', `kill switch: ${n} grant${n === 1 ? '' : 's'} returned, every connection ended`);
    this.changed();
  }

  // A grant to an agent on another machine doesn't outlast the agent: it waits a short while
  // for it to connect, and goes back when it has sat unused too long. A standing grant doesn't
  // end by itself.
  private expireGrants(now: number): void {
    const grace = this.deps.agentTimes?.graceMs ?? REMOTE_GRACE_MS;
    const idle = this.deps.agentTimes?.idleMs ?? REMOTE_IDLE_MS;
    for (const grant of [...this.grants.values()]) {
      if (!grant.remote || grant.standing || !this.grants.has(grant.id)) continue;
      const agent = this.agents.get(grant.agent);
      if (!agent) continue;
      let why: string | null = null;
      // While MCP keeps the agent out, that is the reason, and it says what to do about it.
      if (agent.links === 0 && now - Math.max(grant.at, agent.unlinkedAt ?? 0) >= grace) why = this.barred(agent.def)?.why ?? `${agent.def.name} wasn't connected for ${Math.round(grace / 1000)} seconds`;
      else if (now - grant.usedAt >= idle) why = `${agent.def.name} left it unused for ${Math.round(idle / 60_000)} minutes`;
      if (!why) continue;
      const label = this.grantLabel(grant);
      this.returnGrant(grant.id, why);
      this.notice = `${label} came back from ${agent.def.name}: ${why}.`;
      this.changed();
    }
  }

  // Whatever the config says now, nothing stays lent that it wouldn't let be lent.
  private recheckGrants(): void {
    for (const grant of [...this.grants.values()]) {
      if (grant.what.kind === 'own') continue;
      const space = spaceById(this.config, grant.space);
      const why = space ? grantRefusedBy(grant, space.agent) : 'its space is gone';
      if (!why || !this.grants.has(grant.id)) continue;
      const label = this.grantLabel(grant);
      this.returnGrant(grant.id, why);
      this.grants.delete(grant.id);
      this.blockedSites.delete(grant.id);
      this.notice = `${label} came back from ${this.agentName(grant.agent)}: ${why}.`;
    }
    // Re-clamp any open blocked-site prompts if space.agent.navigation tightened.
    for (const [grantId, map] of this.blockedSites) {
      const grant = this.grants.get(grantId);
      if (!grant) {
        this.blockedSites.delete(grantId);
        continue;
      }
      const space = spaceById(this.config, grant.space);
      for (const entry of map.values()) {
        const allowed = this.sitePolicyAllowed(space, entry.site);
        if (!allowed) entry.status = 'policy_blocked';
        else if (entry.status === 'policy_blocked') {
          entry.status = 'pending';
          // if a dismissed policy-blocked entry becomes allowable, surface it again so the
          // agent is never left waiting on a hidden prompt.
          entry.dismissed = false;
        }
      }
    }
  }

  // An app that left the config (or its template) goes, with its page. One that is lent stays
  // as it was until it comes back, so a page never changes under an agent.
  private dropGoneApps(): void {
    for (const rt of this.spaces.values()) {
      const space = spaceById(this.config, rt.id);
      if (!space) continue;
      const live = new Set(this.appsOf(space).map((a) => a.def.id));
      for (const [appId, itemId] of [...rt.apps]) {
        if (live.has(appId)) continue;
        const item = this.items.get(itemId);
        if (item?.grant) continue;
        rt.apps.delete(appId);
        if (item) {
          this.items.delete(itemId);
          if (item.view && !item.view.isDestroyed()) {
            item.closing = true;
            this.engine.place(item.view, null);
            void this.engine.close(item.view);
          }
          if (rt.active === itemId) rt.active = this.ownNear(rt, itemId);
        }
      }
    }
  }

  /* ---------- watching, and who drives ---------- */

  // The pages in what is being watched, in the order of their space.
  private watchStrip(w: Watch): Item[] {
    const open = (i: Item): boolean => i.state !== 'blank';
    if (w.grant) {
      const grant = this.grants.get(w.grant);
      return grant && grant.agent === w.agent ? this.members(grant).filter(open) : [];
    }
    const space = w.space ?? ownSpaceId(w.agent);
    const rt = this.spaces.get(space);
    const order = rt ? [...rt.apps.values(), ...rt.tabs] : [];
    return [...this.items.values()].filter((i) => i.spaceId === space && open(i) && this.grantOf(i)?.agent === w.agent).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  }

  private setWatch(next: { agent?: string; space?: string; grant?: string; item?: string }): void {
    let { agent, grant } = next;
    let space = next.space ?? null;
    if (next.item) {
      const item = this.items.get(next.item);
      const g = item ? this.grantOf(item) : null;
      if (!item || !g) return;
      agent = g.agent;
      grant = g.id;
    }
    if (grant) {
      const g = this.grants.get(grant);
      if (!g || (agent && g.agent !== agent)) return;
      agent = g.agent;
      space = g.what.kind === 'own' ? null : g.space;
      if (g.what.kind === 'own') grant = undefined;
    }
    if (!agent || !this.agents.has(agent)) return;
    if (space && (ownerOfSpace(space) || !spaceById(this.config, space))) space = null;
    if (space && !this.isSpaceAllowed(space)) return;
    if (next.item) {
      const targetItem = this.items.get(next.item);
      if (targetItem && !ownerOfSpace(targetItem.spaceId) && !this.isSpaceAllowed(targetItem.spaceId)) return;
    }
    const w: Watch = { agent, space, grant: grant ?? null, item: next.item ?? null };
    const strip = this.watchStrip(w);
    if (!strip.some((i) => i.id === w.item)) w.item = strip[0]?.id ?? null;
    if (!w.item && (w.space || w.grant)) {
      this.notice = `Nothing of it is open with ${this.agentName(agent)} yet.`;
      return this.changed();
    }
    this.watch = w;
    this.cover = null;
    this.lookTarget = null;
    this.importGhosted = false;
    this.regionShot = null;
    this.markupShot = null;
    void this.layout().then(() => this.focusActive());
    this.changed();
  }

  // Keeps what is being watched real: when the page shown has gone back or closed, the next one
  // of the same kind is shown, and with nothing left of it you are back in your own space.
  private settleWatch(): void {
    const w = this.watch;
    if (!w) return;
    if (!this.agents.has(w.agent) || (w.grant && !this.grants.has(w.grant))) {
      this.watch = null;
      return;
    }
    const strip = this.watchStrip(w);
    if (w.item && strip.some((i) => i.id === w.item)) return;
    w.item = strip[0]?.id ?? null;
    if (!w.item && (w.space || w.grant)) this.watch = null;
  }

  private endWatch(): void {
    if (!this.watch) return;
    this.watch = null;
    void this.layout().then(() => this.focusActive());
    this.changed();
  }

  // You drive a lent page yourself: the agent's commands that would act on it are refused until
  // you hand it back. Pages linked to it change hands with it, or the agent could still reach
  // this one through them.
  private setController(item: Item, controller: Controller): void {
    const grant = this.grantOf(item);
    if (!grant) return;
    const live = (i: Item): boolean => Boolean(i.view && !i.view.isDestroyed());
    const together = this.members(grant).filter((m) => m === item || (live(m) && live(item) && m.family === item.family));
    let changed = false;
    for (const m of together) {
      if (m.controller === controller) continue;
      m.controller = controller;
      changed = true;
      const forcedScriptedReset = controller === 'user' && grant.mode === 'scripted' && live(m);
      if (forcedScriptedReset) {
        // H5 fail-closed: ALWAYS keep shield up until the forced reset commits a fresh document
        // (even for blob:/data:/filesystem:/about:blank pages) so the user can never type into a
        // tainted page.
        m.unshieldOnLoad = true;
        this.engine.shield(m.view!, true);
      } else {
        m.unshieldOnLoad = false;
        if (live(m)) this.engine.shield(m.view!, controller === 'agent');
      }
      this.emitAgent({ type: 'control', agent: grant.agent, item: m.id, controller });
      // H5: Taking control of a scripted page must wipe any agent-planted JS listeners,
      // beforeunload blockers, timers, bindings, and addScriptToEvaluateOnNewDocument hooks
      // before the user types. Detach debugger and force-reset while the site fence stays on.
      if (forcedScriptedReset) {
        this.engine.detach(m.view!);
        try {
          this.forceResetView(m, m.view!);
        } catch {
          m.unshieldOnLoad = false;
          this.engine.shield(m.view!, false);
        }
      }
    }
    if (!changed) return;
    this.record(grant.agent, 'control', controller === 'user' ? 'you took control' : 'you handed it back', { item });
    // Handing a page back answers the agent's request for you about it.
    if (controller === 'agent') this.line.answer(grant.agent, item.id);
    if (item.visible && controller === 'user') this.focusActive();
    this.changed();
  }

  /* ---------- for the agent bridge ---------- */
  //
  // Every call names the agent it is for. The bridge takes that name from the connection (a
  // token, or a pinned key), never from anything the agent sent. And every call that names a
  // page goes through `held`, which answers from what the agent holds at that instant.

  private held(agentId: string, itemId: unknown): { item: Item; grant: Grant } | null {
    const agent = this.agents.get(agentId);
    // With MCP off, or not listening where the agent is, the agent holds nothing it can reach.
    if (typeof itemId !== 'string' || !agent || this.barred(agent.def)) return null;
    const item = this.items.get(itemId);
    const grant = item ? this.grantOf(item) : null;
    return item && grant && grant.agent === agentId ? { item, grant } : null;
  }

  private appTargetOf(item: Item | undefined, grant: Grant): { space: SpaceDef; app: ResolvedApp } | null {
    if (!item || (grant.what.kind !== 'app' && grant.what.kind !== 'group')) return null;
    if (item.kind !== 'app' || !item.appId || item.lentFrom) return null;
    const space = spaceById(this.config, grant.space);
    if (!space) return null;
    const app = this.appsOf(space).find((a) => a.def.id === item.appId);
    return app ? { space, app } : null;
  }

  private spaceAppSitesOf(space: SpaceDef | undefined, appId: string): string[] {
    if (!space?.app_sites || !Object.hasOwn(space.app_sites, appId)) return [];
    return space.app_sites[appId] ?? [];
  }

  // Whether `site` may be offered a one-click Allow in `space`. Loopback, private LAN,
  // link-local / cloud metadata, local/rebinding domains, and bare multi-tenant shared hosts
  // (e.g. path-style s3.amazonaws.com, storage.googleapis.com, core.windows.net) are always
  // policy_blocked unless space.agent.navigation explicitly lists them.
  private sitePolicyAllowed(space: SpaceDef | undefined, site: string): boolean {
    const limit = space?.agent?.navigation ? normalizeSites(space.agent.navigation) : null;
    if (isLocalOrPrivateHost(site) || isSharedMultiTenantHost(site)) return Boolean(limit && withinSites(site, limit));
    return !limit || withinSites(site, limit);
  }

  private noteBlockedSite(grant: Grant, item: Item, site: string, kind: string): void {
    const space = spaceById(this.config, grant.space);
    const policyAllowed = this.sitePolicyAllowed(space, site);
    let map = this.blockedSites.get(grant.id);
    if (!map) this.blockedSites.set(grant.id, (map = new Map()));
    const existing = map.get(site);
    if (existing) {
      let dirty = false;
      if (!existing.types.includes(kind) && existing.types.length < 8) {
        existing.types.push(kind);
        dirty = true;
      }
      if (existing.itemId !== item.id) {
        existing.itemId = item.id;
        dirty = true;
      }
      if (!policyAllowed && existing.status !== 'policy_blocked') {
        existing.status = 'policy_blocked';
        dirty = true;
      }
      // Never re-pop a denied prompt on repeat bursts during the same grant.
      if (dirty) this.changed();
      return;
    }
    if (map.size >= 24) return;
    map.set(site, {
      site,
      types: [kind],
      status: policyAllowed ? 'pending' : 'policy_blocked',
      itemId: item.id,
      dismissed: false,
      at: this.now(),
    });
    this.changed();
  }

  // Handles a user decision on a site-fence allow/deny prompt. Returns null on success or a plain
  // refusal reason. Enforces two hard backend invariants:
  //  1. Never allows bypassing space.agent.navigation.
  //  2. Never persists remembered sites for generic/ephemeral tabs (promoted AppDef only).
  resolveSitePrompt(input: { grant: string; site: string; decision: 'allow' | 'deny'; remember?: boolean }): string | null {
    const grant = this.grants.get(input.grant);
    if (!grant || grant.what.kind === 'own' || !grant.sites) return 'That grant is no longer active.';
    const site = sitePattern(input.site);
    if (!site) return 'That is not a valid site.';
    const map = this.blockedSites.get(grant.id);
    const entry = map?.get(site);
    if (!entry) return 'That site request is no longer pending.';
    const item = this.items.get(entry.itemId);
    if (input.decision === 'deny') {
      entry.dismissed = true;
      if (entry.status !== 'policy_blocked') entry.status = 'denied';
      this.record(grant.agent, 'denied', `${site} (${entry.types.join(', ')})`, { item: item ?? null, space: grant.space });
      this.log('agent', `denied ${site} for ${this.agentName(grant.agent)}`);
      this.changed();
      return null;
    }
    const space = spaceById(this.config, grant.space);
    if (!this.sitePolicyAllowed(space, site)) {
      entry.status = 'policy_blocked';
      this.changed();
      return isLocalOrPrivateHost(site)
        ? `${site} is a local or private address and isn't allowed unless ${space?.name ?? 'this space'}'s agent policy lists it.`
        : isSharedMultiTenantHost(site)
          ? `${site} is a shared multi-tenant host and isn't allowed unless ${space?.name ?? 'this space'}'s agent policy lists it.`
          : `${site} isn't allowed by ${space?.name ?? 'this space'}'s agent policy.`;
    }
    const appTarget = this.appTargetOf(item, grant);
    // Hard backend invariant: never persist remembered sites for generic tabs.
    if (input.remember === true && !appTarget) {
      this.log('agent', `refused to remember ${site}: only promoted apps may remember sites`);
      return 'Remembered sites are only available for promoted apps, not tabs.';
    }
    const nextGrantSites = grant.sites.includes(site) ? grant.sites : [...grant.sites, site];
    if (nextGrantSites.length > MAX_SITES) return 'This grant already has the maximum number of allowed sites.';
    if (input.remember === true && appTarget) {
      // Template apps save remembered sites per space (space.app_sites[appId]), never
      // mutating config.templates so one space's approval never widens any other space.
      const existingAppSites = normalizeSites(
        appTarget.app.template ? this.spaceAppSitesOf(appTarget.space, appTarget.app.def.id) : (appTarget.app.def.sites ?? []),
      );
      if (!existingAppSites.includes(site) && existingAppSites.length >= MAX_SITES) {
        return 'This app already has the maximum number of remembered sites.';
      }
      const nextAppSites = existingAppSites.includes(site) ? existingAppSites : [...existingAppSites, site];
      const saved = appTarget.app.template
        ? this.edit((c) => layoutOps.updateSpaceAppSites(c, appTarget.space.id, appTarget.app.def.id, nextAppSites))
        : this.edit((c) => layoutOps.updateApp(c, appTarget.space.id, appTarget.app.def.id, { sites: nextAppSites }));
      if (!saved) return 'Could not save remembered site to config.';
    }
    grant.sites = nextGrantSites;
    // Widening a standing grant beyond the space's opt-in turns it into an ordinary grant.
    if (grant.standing) {
      const optIn = standingEntry(space?.agent, grant.agent, grant.what);
      if (!optIn || !standingCovers(optIn, grant.mode, grant.sites)) {
        grant.standing = false;
        this.forgetStanding(grant);
      }
    }
    // Update the live engine guard across all members of the grant.
    for (const m of this.members(grant)) {
      if (m.view && !m.view.isDestroyed()) this.engine.guard(m.view, { sites: grant.sites });
    }
    // Clear this site and any other blocked sites on the grant now covered by grant.sites.
    if (map) {
      map.delete(site);
      for (const [k] of [...map]) if (siteAllowed(grant.sites, `https://${k}/`) || siteAllowed(grant.sites, `http://${k}/`)) map.delete(k);
      if (!map.size) this.blockedSites.delete(grant.id);
    }
    // Reload the affected lent page so blocked sub-app fetches retry immediately.
    if (item?.view && !item.view.isDestroyed() && item.state === 'awake') item.view.reload();
    this.record(grant.agent, 'allowed', `${site}${input.remember ? ' (remembered for app)' : ''}`, { item: item ?? null, space: grant.space });
    this.log('agent', `allowed ${site} for ${this.agentName(grant.agent)}${input.remember ? ' (remembered for app)' : ''}`);
    this.emitAgent({ type: 'scope', agent: grant.agent });
    this.changed();
    return null;
  }

  // Removes a remembered agent site from a promoted App (strictly refused for generic tabs).
  // If the App is currently lent, immediately tightens the active grant's sites and live guard so
  // no stale permission survives.
  removeAppSite(input: { id: string; site: string; scope: 'app' | 'template' | 'space' }): string | null {
    const ref = this.appRef(input.id);
    const space = ref ? spaceById(this.config, ref.spaceId) : undefined;
    const app = space && ref ? this.appsOf(space).find((a) => a.def.id === ref.appId) : undefined;
    if (!ref || !space || !app) return 'Remembered sites are only available for promoted apps, not tabs.';
    const target = sitePattern(input.site);
    if (!target) return 'That is not a valid site.';
    if (input.scope === 'template' && !app.template) return 'That app does not belong to a template.';
    if (input.scope === 'app' && app.template) return 'Specify template or space scope for a template app.';

    let saved = false;
    if (input.scope === 'space') {
      const current = normalizeSites(this.spaceAppSitesOf(space, app.def.id));
      if (!current.includes(target)) return null;
      const next = current.filter((s) => s !== target);
      saved = this.edit((c) => layoutOps.updateSpaceAppSites(c, space.id, app.def.id, next.length ? next : undefined));
    } else if (input.scope === 'template' && app.template) {
      const current = normalizeSites(app.def.sites ?? []);
      if (!current.includes(target)) return null;
      const next = current.filter((s) => s !== target);
      saved = this.edit((c) => layoutOps.updateTemplateApp(c, app.template!.id, app.def.id, { sites: next.length ? next : undefined }));
    } else {
      const current = normalizeSites(app.def.sites ?? []);
      if (!current.includes(target)) return null;
      const next = current.filter((s) => s !== target);
      saved = this.edit((c) => layoutOps.updateApp(c, space.id, app.def.id, { sites: next.length ? next : undefined }));
    }
    if (!saved) return 'Could not update remembered sites in config.';

    // Tighten any active grant covering this app so removed permissions don't linger live.
    const affectedSpaces = input.scope === 'template' && app.template ? new Set(layoutOps.templateSpaces(this.config, app.template.id)) : new Set([space.id]);
    for (const grant of this.grants.values()) {
      if (grant.what.kind === 'own' || !grant.sites || !affectedSpaces.has(grant.space)) continue;
      if (!grant.apps.some((a) => a.id === app.def.id)) continue;
      if (!grant.sites.includes(target)) continue;
      const gSpace = spaceById(this.config, grant.space);
      if (!gSpace) continue;
      // Keep target only if still remembered on another scope of an app in the grant or required by an active lent page's own URL.
      const remainingRemembered = new Set(
        grant.apps.flatMap((ga) => {
          const resolved = this.appsOf(gSpace).find((a) => a.def.id === ga.id);
          return normalizeSites([...(resolved?.def.sites ?? []), ...this.spaceAppSitesOf(gSpace, ga.id)]);
        }),
      );
      if (remainingRemembered.has(target)) continue;
      const nextSites = grant.sites.filter((s) => s !== target);
      const memberUrls = [
        ...grant.apps.map((ga) => ga.url),
        ...this.members(grant).map((m) => m.url),
      ].filter((u) => Boolean(u) && u !== 'about:blank');
      if (!nextSites.length || memberUrls.some((u) => !siteAllowed(nextSites, u))) continue;
      grant.sites = nextSites;
      for (const m of this.members(grant)) {
        if (m.view && !m.view.isDestroyed()) this.engine.guard(m.view, { sites: grant.sites });
      }
      this.emitAgent({ type: 'scope', agent: grant.agent });
    }
    this.log('agent', `removed remembered site ${target} (${input.scope}) from ${app.def.name}`);
    this.changed();
    return null;
  }

  private blockedNotices(grantId: string): BlockedSiteNotice[] {
    const map = this.blockedSites.get(grantId);
    if (!map?.size) return [];
    return [...map.values()].map((e) => ({ site: e.site, types: [...e.types], status: e.status }));
  }

  private sitePromptsView(): SitePromptView[] {
    const out: SitePromptView[] = [];
    for (const [grantId, map] of this.blockedSites) {
      const grant = this.grants.get(grantId);
      if (!grant || grant.what.kind === 'own') continue;
      if (!this.isSpaceAllowed(grant.space)) continue;
      const agent = this.agents.get(grant.agent);
      const space = spaceById(this.config, grant.space);
      if (!agent || !space) continue;
      for (const entry of map.values()) {
        if (entry.dismissed || (entry.status !== 'pending' && entry.status !== 'policy_blocked')) continue;
        const item = this.items.get(entry.itemId);
        const appTarget = this.appTargetOf(item, grant);
        // Use only Bulkhead-owned names (promoted App name or Space + host), never untrusted
        // page-controlled document.title text, inside the trusted browser chrome prompt.
        const tabHost = item?.url ? hostOf(item.url) : '';
        const title = appTarget?.app.def.name || (tabHost ? `${space.name} tab (${tabHost})` : `${space.name} tab`);
        out.push({
          grant: grant.id,
          agent: agent.def.id,
          agentName: agent.def.name,
          color: agent.def.color ?? DEFAULT_AGENT_COLOR,
          space: space.id,
          spaceName: space.name,
          spaceColor: space.color,
          item: entry.itemId,
          title,
          site: entry.site,
          types: [...entry.types],
          status: entry.status,
          canRemember: Boolean(appTarget),
          at: entry.at,
        });
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }

  private targetOf(item: Item, grant: Grant): AgentTarget {
    const open = Boolean(item.view && !item.view.isDestroyed() && item.state === 'awake');
    const app = item.kind === 'app' && !item.lentFrom ? grant.apps.find((a) => a.id === item.appId) : undefined;
    const blocked = this.blockedNotices(grant.id);
    return {
      item: item.id,
      grant: grant.id,
      space: grant.space,
      spaceName: this.spaceName(grant.space),
      kind: item.kind === 'app' ? 'app' : 'tab',
      own: grant.what.kind === 'own',
      open,
      name: app?.name ?? '',
      url: open ? item.url || 'about:blank' : (app?.url ?? ''),
      title: open ? item.title : (app?.name ?? item.title),
      loading: item.loading,
      mode: grant.mode,
      sites: grant.sites,
      remote: grant.remote,
      controller: item.controller,
      note: grant.note,
      ...(blocked.length ? { blocked } : {}),
    };
  }

  // The agents there are, for the bridge and the menus.
  agentList(): { id: string; name: string; color: string; remote: boolean; paired: boolean; where: string; ownSpace: boolean; holds: number; links: number; status: AgentStatus }[] {
    return [...this.agents.values()].map((a) => ({
      id: a.def.id,
      name: a.def.name,
      color: a.def.color ?? DEFAULT_AGENT_COLOR,
      remote: isRemoteAgent(a.def),
      paired: this.paired(a.def.id),
      where: agentWhere(a.def),
      ownSpace: hasOwnSpace(a.def),
      holds: [...this.grants.values()].filter((g) => g.agent === a.def.id && g.what.kind !== 'own').length,
      links: a.links,
      status: this.statusOf(a),
    }));
  }

  // Everything in one agent's hands: its own tabs and what it is lent. Nothing else in the
  // browser is ever in this list, and no other list is ever given to an agent.
  agentTargets(agentId: string): AgentTarget[] {
    const agent = this.agents.get(agentId);
    if (!agent || this.barred(agent.def)) return [];
    const out: AgentTarget[] = [];
    for (const grant of this.grants.values()) {
      if (grant.agent !== agentId) continue;
      for (const item of this.members(grant)) out.push(this.targetOf(item, grant));
    }
    return out;
  }

  // The page behind a name an agent gave, if that page is in that agent's hands right now and
  // is open. Asked again for every command.
  agentHold(agentId: string, itemId: unknown): { view: EngineView; target: AgentTarget } | null {
    const h = this.held(agentId, itemId);
    const view = h?.item.view;
    if (!h || !view || view.isDestroyed() || h.item.state !== 'awake') return null;
    return { view, target: this.targetOf(h.item, h.grant) };
  }

  // An agent did something with a page: the grant isn't idle, and the agent is working.
  agentUsed(agentId: string, itemId: unknown): void {
    const h = this.held(agentId, itemId);
    const agent = this.agents.get(agentId);
    if (!h || !agent) return;
    const now = this.now();
    h.grant.usedAt = now;
    agent.usedAt = now;
    if (agent.statusAuto && agent.status !== 'working') {
      agent.status = 'working';
      this.changed();
    }
  }

  // An agent sent a page something that changes it. Goes in the activity log.
  agentDid(agentId: string, itemId: unknown, detail: string): void {
    const h = this.held(agentId, itemId);
    if (!h) return;
    this.agentUsed(agentId, itemId);
    this.record(agentId, 'command', detail, { item: h.item });
    this.picture(h.item, h.grant);
  }

  // Something an agent asked for was refused. `itemId` only counts if it's the agent's own.
  agentRefused(agentId: string, itemId: unknown, detail: string): void {
    if (!this.agents.has(agentId)) return;
    this.record(agentId, 'refused', detail, { item: this.held(agentId, itemId)?.item });
  }

  // Opens an app that is lent and isn't open. Returns why not, or null.
  async agentOpen(agentId: string, itemId: unknown): Promise<string | null> {
    const h = this.held(agentId, itemId);
    if (!h) return 'no such tab';
    const { item, grant } = h;
    if (item.state === 'awake' && item.view && !item.view.isDestroyed()) return null;
    if (item.state === 'frozen') return this.runOp(item, () => this.doResume(item, 'its agent asked for it')).then(() => null);
    if (item.state === 'sleeping') return this.runOp(item, () => this.doWake(item, 'its agent asked for it')).then(() => null);
    const app = item.kind === 'app' && !item.lentFrom ? grant.apps.find((a) => a.id === item.appId) : undefined;
    if (!app) return 'that tab is closed';
    const no = navigationRefusal(grant.sites, app.url);
    if (no) return no;
    this.load(item, app.url);
    this.record(agentId, 'opened', app.name, { item });
    this.emitAgent({ type: 'scope', agent: agentId });
    this.changed();
    return null;
  }

  // A new tab for an agent: in its own space, or, beside a page it is lent and only where that
  // page's space allows it, in that space's identity and in the same grant.
  agentNewTab(agentId: string, url: unknown, beside?: unknown): { item: string } | { refused: string } {
    const agent = this.agents.get(agentId);
    if (!agent) return { refused: 'no such agent' };
    const bar = this.barred(agent.def);
    if (bar) return { refused: bar.why };
    if (isRemoteAgent(agent.def)) return { refused: 'an agent on another machine works only in what it is lent' };
    let grant: Grant | null;
    let after: Item | null = null;
    if (beside !== undefined && beside !== null) {
      const h = this.held(agentId, beside);
      if (!h) return { refused: 'no such tab' };
      if (h.grant.what.kind !== 'own') {
        const space = spaceById(this.config, h.grant.space);
        if (space?.agent?.new_tabs_in_space_identity !== true) return { refused: `${space?.name ?? 'that space'} doesn't let agents open tabs of their own in it` };
        if (h.grant.mode === 'read_only') return { refused: 'this is lent read-only' };
      }
      grant = h.grant;
      after = h.item;
    } else grant = this.ownGrant(agentId);
    if (!grant) return { refused: 'this agent has no tabs of its own; it works only in what it is lent' };
    const address = url === undefined || url === null || url === '' ? 'about:blank' : url;
    const no = navigationRefusal(grant.sites, address);
    if (no) return { refused: no };
    if (this.members(grant).length >= (grant.what.kind === 'own' ? MAX_OWN_TABS : MAX_GRANT_TABS + Math.max(1, grant.apps.length))) return { refused: 'it has as many tabs as it may' };
    const g = grant;
    const item = this.createTab(grant.space, {
      url: address as string,
      activate: false,
      after: after?.kind === 'tab' ? after : null,
      init: (i) => {
        i.grant = g.id;
        i.controller = 'agent';
        i.openedBy = agentId;
        i.lentFrom = after && g.what.kind !== 'own' ? (after.lentFrom ?? after.id) : null;
      },
    });
    if (!item) return { refused: "the tab couldn't be opened" };
    this.record(agentId, 'opened', `a tab${g.what.kind === 'own' ? ' of its own' : ''}`, { item });
    this.emitAgent({ type: 'scope', agent: agentId });
    return { item: item.id };
  }

  // An agent closes a tab: one of its own, or one it (or a page it holds) opened. Never the tab
  // or app that was lent.
  async agentClose(agentId: string, itemId: unknown): Promise<string | null> {
    const h = this.held(agentId, itemId);
    if (!h) return 'no such tab';
    if (h.grant.what.kind !== 'own' && !h.item.lentFrom) return "that one is lent to you; it isn't yours to close";
    if (h.item.controller === 'user') return 'the user is driving that tab';
    await this.removeItem(h.item, 'its agent closed it', { remember: false, force: true });
    return null;
  }

  // A post to the agent line. `itemId`, if given, has to be in the agent's own hands: it sets
  // the dot and where a click leads, and nothing else about the post is the agent's to choose.
  agentPost(agentId: string, input: { text: unknown; item?: unknown; needsYou?: boolean }): { shown: boolean } | { refused: string } {
    const agent = this.agents.get(agentId);
    if (!agent) return { refused: 'no such agent' };
    const bar = this.barred(agent.def);
    if (bar) return { refused: bar.why };
    let h: { item: Item; grant: Grant } | null = null;
    if (input.item !== undefined && input.item !== null) {
      h = this.held(agentId, input.item);
      if (!h) return { refused: 'no such tab' };
    }
    const space = h && h.grant.what.kind !== 'own' ? h.grant.space : null;
    const out = this.line.post(agentId, { text: input.text, space, item: h?.item.id ?? null, needsYou: input.needsYou }, this.now());
    if (!out) return { refused: 'a post needs some text' };
    this.record(agentId, 'post', `${out.post.needsYou ? 'needs you: ' : ''}${out.post.text}`, { item: h?.item });
    this.changed();
    return { shown: out.shown };
  }

  // The agent's own word for how it is doing. 'needs_you' isn't set this way: it is there
  // exactly while a request for you is open on the agent line.
  agentStatus(agentId: string, status: unknown): string | null {
    const agent = this.agents.get(agentId);
    if (!agent) return 'no such agent';
    const bar = this.barred(agent.def);
    if (bar) return bar.why;
    if (typeof status !== 'string' || !(AGENT_STATUSES as readonly string[]).includes(status) || status === 'needs_you') return 'the status is one of idle, working or done';
    // Saying anything but "I need you" takes back a request for you.
    this.line.answer(agentId);
    if (agent.status !== status || agent.statusAuto) {
      agent.status = status as AgentStatus;
      agent.statusAuto = false;
      this.record(agentId, 'status', status);
    }
    agent.usedAt = this.now();
    this.changed();
    return null;
  }

  // The agent is finished with something and gives it back: one thing, or everything it is lent.
  agentHandBack(agentId: string, itemId?: unknown): number | { refused: string } {
    const bar = this.agentBarred(agentId);
    if (bar) return { refused: bar };
    if (itemId !== undefined && itemId !== null) {
      const h = this.held(agentId, itemId);
      if (!h) return { refused: 'no such tab' };
      if (h.grant.what.kind === 'own') return { refused: "that tab is your own; there's nobody to give it back to" };
      const n = this.returning(h.item).length;
      this.release(this.returning(h.item), `${this.agentName(agentId)} handed it back`);
      return n;
    }
    return this.returnAll({ agent: agentId }, `${this.agentName(agentId)} handed it back`);
  }

  // A connection of an agent's opened or closed.
  agentLinked(agentId: string, delta: 1 | -1, how: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    const now = this.now();
    const was = agent.links;
    agent.links = Math.max(0, agent.links + delta);
    if (was === 0 && agent.links > 0) {
      agent.linkedAt = now;
      this.record(agentId, 'connected', how);
    } else if (was > 0 && agent.links === 0) {
      agent.unlinkedAt = now;
      agent.linkedAt = null;
      if (agent.statusAuto) agent.status = 'idle';
      this.record(agentId, 'disconnected', how);
    }
    this.changed();
  }

  // The agents on other machines that hold something right now. Remote warp listens for these
  // and for nobody else, and for nobody at all when the list is empty.
  remoteHolders(): string[] {
    const out = new Set<string>();
    for (const g of this.grants.values()) if (g.remote && this.paired(g.agent)) out.add(g.agent);
    return [...out];
  }

  pairing(agentId: string): SavedPairing | null {
    return (this.agents.has(agentId) && this.deps.state.data.pairings?.[agentId]) || null;
  }

  // Pairs an agent on another machine to a key, or with null unpairs it: its key is forgotten
  // at once and everything it holds comes back.
  setPairing(agentId: string, pairing: SavedPairing | null): string | null {
    const agent = this.agents.get(agentId);
    if (!agent) return "that agent isn't in the config";
    if (!isRemoteAgent(agent.def)) return `${agent.def.name} is an agent on this Mac; only one on another machine is paired`;
    const data = this.deps.state.data;
    if (pairing) {
      if (typeof pairing.fingerprint !== 'string' || !pairing.fingerprint) return "that isn't a key";
      // A key is one agent's. Two agents with the same key could not be told apart.
      for (const [other, saved] of Object.entries(data.pairings ?? {})) if (other !== agentId && saved.fingerprint === pairing.fingerprint) return `that key is already ${this.agentName(other)}'s`;
      // A new key replaces the old one, and what was lent under the old one doesn't carry over.
      if (data.pairings?.[agentId]) this.returnAll({ agent: agentId }, `${agent.def.name} was paired again`);
      (data.pairings ??= {})[agentId] = { fingerprint: pairing.fingerprint, pairedAt: pairing.pairedAt };
      this.record(agentId, 'paired', agentWhere(agent.def));
    } else {
      if (!data.pairings?.[agentId]) return null;
      delete data.pairings[agentId];
      this.returnAll({ agent: agentId }, `${agent.def.name} was unpaired`);
      this.record(agentId, 'unpaired', 'you unpaired it');
    }
    this.deps.state.touch();
    this.deps.state.flush();
    this.emitAgent({ type: 'agents' });
    this.changed();
    return null;
  }

  // What is lent, for the menus: who has this item and where it goes back to. `group` is set
  // when it came with a whole group.
  lentInfo(itemId: string): { agent: string; agentName: string; grant: string; space: string; spaceName: string; controller: Controller; group: string | null; root: boolean; own: boolean; standing: boolean } | null {
    const item = this.items.get(itemId);
    const grant = item ? this.grantOf(item) : null;
    if (!item || !grant) return null;
    return { agent: grant.agent, agentName: this.agentName(grant.agent), grant: grant.id, space: grant.space, spaceName: this.spaceName(grant.space), controller: item.controller, group: grant.what.kind === 'group' ? this.grantLabel(grant) : null, root: !item.lentFrom, own: grant.what.kind === 'own', standing: grant.standing };
  }

  // A lent group in a space, for the app bar's menu.
  lentGroup(spaceId: string, groupId: string): { grant: string; agent: string; agentName: string } | null {
    for (const g of this.grants.values()) if (g.space === spaceId && g.what.kind === 'group' && g.what.group === groupId) return { grant: g.id, agent: g.agent, agentName: this.agentName(g.agent) };
    return null;
  }

  // What a warp of this would start with, for the sheet that asks: the mode, and the sites.
  warpDefaults(agentId: string, what: 'tab' | 'app' | 'group', id: string, spaceId?: string): { mode: AgentMode; sites: string[] | null; remote: boolean; standing: boolean; refused: string | null } {
    const plan = this.lendPlan({ what, id, agent: agentId, space: spaceId });
    if (typeof plan === 'string') return { mode: 'read_only', sites: null, remote: false, standing: false, refused: plan };
    return { mode: plan.mode, sites: plan.sites, remote: plan.remote, standing: plan.standing, refused: null };
  }

  /* ---------- commands ---------- */

  private edit(fn: (config: Config) => Config): boolean {
    try {
      this.deps.config.update(fn(this.config));
      this.configChanged();
      return true;
    } catch (e) {
      this.log('config', `change refused: ${(e as Error).message}`);
      return false;
    }
  }

  // The config changed, here or on disk: take up new spaces, let go of removed ones, re-resolve.
  configChanged(): void {
    this.resolved = resolveDefaults(this.config);
    // Agents first: one that left the config has nothing in its hands by the time anything
    // else is looked at.
    this.syncAgents();
    const ids = new Set(this.config.spaces.map((s) => s.id));
    for (const space of this.config.spaces) {
      if (!this.spaces.has(space.id)) this.restoreSpace(space, this.deps.state.data);
      else if (space.incognito) {
        const rt = this.spaces.get(space.id);
        if (rt && rt.history.length) {
          rt.history = [];
          rt.historyVersion += 1;
        }
      }
    }
    for (const id of [...this.spaces.keys()]) {
      // An agent's own space isn't in the config: it lasts as long as its agent does.
      if (ids.has(id) || this.agents.has(ownerOfSpace(id) ?? '')) continue;
      void this.closeSpace(id).then(() => this.spaces.delete(id));
      if (this.activeSpace === id) this.activeSpace = null;
    }
    if (!this.activeSpace) {
      const next = railOrder(this.config).find((id) => !isGhostedSpaceDef(spaceById(this.config, id)));
      if (next) this.selectSpace(next, { focus: false });
    }
    if (this.cover === 'import-migrate') {
      this.importRevision += 1;
      if (this.importGhosted && !this.config.spaces.some(isGhostedSpaceDef)) this.importGhosted = false;
    }
    // Nothing stays lent that the config, as it is now, wouldn't let be lent.
    this.recheckGrants();
    // An app that left the config (or its template) goes, with its page.
    this.dropGoneApps();
    for (const item of this.items.values()) this.refreshPolicy(item);
    if (this.mediaPinned) {
      const pinnedItem = this.items.get(this.mediaPinned);
      if (!pinnedItem || this.isMediaIgnored(pinnedItem)) this.mediaPinned = null;
    }
    if (this.mediaSolo) {
      const soloItem = this.items.get(this.mediaSolo);
      if (!soloItem || (soloItem.state !== 'awake' && soloItem.state !== 'frozen') || !soloItem.view || soloItem.view.isDestroyed() || this.isMediaIgnored(soloItem)) {
        this.mediaSolo = null;
        this.applyAllMute();
      }
    }
    if (this.cover === 'look' && !this.lookView()) this.setCover(null);
    // Extensions switched on or off, added or removed: every open space follows at once.
    for (const rt of this.spaces.values()) if (rt.opened && !rt.asleep) void this.loadExtensions(rt);
    void this.layout();
    this.changed();
  }

  private activeItem(): Item | null {
    return this.wanted();
  }

  private appOf(item: Item): { space: SpaceDef; app: ResolvedApp } | null {
    const space = spaceById(this.config, item.spaceId);
    const app = space && item.appId ? this.appsOf(space).find((a) => a.def.id === item.appId) : null;
    return space && app ? { space, app } : null;
  }

  // Finds an app item by its item id, or by "space/app" when it has never been opened.
  private appRef(id: string): { spaceId: string; appId: string } | null {
    const m = /^app:([^:]+):(.+)$/.exec(id);
    return m ? { spaceId: m[1]!, appId: m[2]! } : null;
  }

  async dispatch(cmd: Command): Promise<void> {
    // A command about your own space leaves the agent area first.
    if (this.watch && LEAVES_WATCH.has(cmd.type)) this.watch = null;
    const active = this.activeItem();
    if (this.arranging && MOVES.has(cmd.type)) this.arrangeAt = this.now();
    // The page showing is one an agent is driving: it doesn't take your commands until you
    // take control of it.
    if (active?.grant && active.controller === 'agent' && DRIVES_PAGE.has(cmd.type)) {
      this.notice = `${this.agentName(this.grantOf(active)?.agent ?? '')} is driving this page. Take control to use it yourself.`;
      return this.changed();
    }
    switch (cmd.type) {
      case 'stage':
        this.stage = cmd.rect ?? null;
        if (active?.visible) this.place(active);
        return;
      case 'companion-stage': {
        this.companionStage = cmd.rect ?? null;
        const beside = this.companionItem();
        if (beside?.visible) this.place(beside);
        return;
      }
      case 'companion-open':
        // The button toggles: a second click on the open group closes the panel.
        if (this.panel.open === cmd.id) return this.closeCompanion();
        return this.openCompanion(cmd.id);
      case 'companion-close':
        return this.closeCompanion();
      case 'companion-pin':
        this.panel.pinned = cmd.on ?? !this.panel.pinned;
        return this.changed();
      case 'companion-width':
        this.panel.width = Math.round(Math.min(COMPANION_MAX, Math.max(COMPANION_MIN, cmd.width)));
        return this.changed();
      case 'companion-app': {
        const item = this.items.get(cmd.id);
        const m = /^comp:([^:]+):(.+)$/.exec(cmd.id);
        const found = m ? this.companionGroups().find((g) => g.space.id === m[1] && g.group.apps.some((a) => a.id === m[2])) : (item && this.companionOf(item));
        if (found && m) this.openCompanion(found.group.id, m[2]);
        return;
      }
      case 'companion-reload': {
        const target = cmd.id ? this.items.get(cmd.id) : this.companionItem();
        if (target?.kind === 'companion' && target.view) {
          target.error = null;
          target.view.reload();
          this.place(target);
        }
        return;
      }
      case 'companion-home': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.group);
        const app = found?.group.apps.find((a) => a.id === cmd.app);
        if (!found || !app || !isAllowedUrl(app.url)) return;
        this.openCompanion(found.group.id, app.id);
        const item = this.items.get(companionItemId(found.space.id, app.id));
        if (item) this.load(item, app.url);
        return;
      }
      case 'send-app-to-companion': {
        const ref = this.appRef(cmd.id);
        if (!ref || !this.isSpaceAllowed(ref.spaceId)) return;
        const space = spaceById(this.config, ref.spaceId);
        const resolved = space ? this.appsOf(space).find((a) => a.def.id === ref.appId) : null;
        if (!space || !resolved) return;
        if (space.incognito) {
          this.tell("Apps from an incognito space can't be saved to Companion");
          return;
        }
        const existingItem = this.items.get(cmd.id);
        if (existingItem?.grant) return;
        const def = this.toCompanionAppDef(space.id, resolved);
        if (!def) return;
        // Reuse an existing single-app non-incognito companion group for this exact app + space.
        const existing = this.companionGroups().find(
          (g) =>
            !g.group.incognito &&
            g.group.apps.length === 1 &&
            g.group.name === def.name &&
            g.group.apps[0]!.url === def.url &&
            this.companionAppSpace(g.space, g.group, g.group.apps[0]!).id === space.id,
        );
        if (existing) {
          this.openCompanion(existing.group.id, existing.group.apps[0]!.id, { pin: true });
          return;
        }
        const groupId = `cg-${this.newId()}`;
        this.edit((c) => layoutOps.addCompanionGroup(c, space.id, { id: groupId, name: def.name, apps: [def] }));
        this.openCompanion(groupId, def.id, { pin: true });
        return;
      }
      case 'add-app-to-companion': {
        const ref = this.appRef(cmd.app);
        if (!ref || !this.isSpaceAllowed(ref.spaceId)) return;
        const space = spaceById(this.config, ref.spaceId);
        const resolved = space ? this.appsOf(space).find((a) => a.def.id === ref.appId) : null;
        if (!space || !resolved) return;
        if (space.incognito) {
          this.tell("Apps from an incognito space can't be saved to Companion");
          return;
        }
        const existingItem = this.items.get(cmd.app);
        if (existingItem?.grant) return;
        const def = this.toCompanionAppDef(space.id, resolved);
        if (!def) return;
        if (cmd.group) {
          const found = this.companionGroups().find((g) => g.group.id === cmd.group);
          if (!found || found.group.incognito) return;
          const dup = found.group.apps.find((a) => a.url === def.url && this.companionAppSpace(found.space, found.group, a).id === space.id);
          if (dup) {
            this.openCompanion(found.group.id, dup.id, { pin: true });
            return;
          }
          this.edit((c) => layoutOps.addCompanionApp(c, found.group.id, def));
          this.openCompanion(found.group.id, def.id, { pin: true });
          return;
        }
        const name = plainText(cmd.name ?? '', 40);
        if (!name) return;
        const groupId = `cg-${this.newId()}`;
        this.edit((c) => layoutOps.addCompanionGroup(c, space.id, { id: groupId, name, apps: [def] }));
        this.openCompanion(groupId, def.id, { pin: true });
        return;
      }
      case 'send-group-to-companion': {
        const spaceId = this.activeSpace;
        const space = spaceId ? spaceById(this.config, spaceId) : null;
        if (!space) return;
        if (space.incognito) {
          this.tell("Apps from an incognito space can't be saved to Companion");
          return;
        }
        if (this.lentGroup(space.id, cmd.id)) return;
        const all = this.appsOf(space);
        let groupName = '';
        let resolvedApps: ResolvedApp[] = [];
        if (cmd.kind === 'local') {
          const grp = space.app_groups?.find((g) => g.id === cmd.id);
          if (!grp) return;
          groupName = grp.name;
          resolvedApps = all.filter((a) => a.group?.id === grp.id);
        } else {
          const tpl = this.config.templates?.find((t) => t.id === cmd.id);
          if (!tpl || !space.templates?.includes(tpl.id)) return;
          groupName = tpl.name;
          resolvedApps = all.filter((a) => a.template?.id === tpl.id);
        }
        // Refuse if any app in the group is lent.
        if (resolvedApps.some((a) => this.items.get(appItemId(space.id, a.def.id))?.grant)) return;
        const defs = resolvedApps.map((a) => this.toCompanionAppDef(space.id, a)).filter((x): x is CompanionAppDef => x !== null);
        if (!defs.length) return;
        // Reuse/update an existing non-incognito companion group owned by this space with the same name,
        // preserving any cross-space apps the user already added to it.
        const existing = this.companionGroups().find((g) => !g.group.incognito && g.space.id === space.id && g.group.name === groupName);
        if (existing) {
          let firstAppId = existing.group.apps[0]?.id;
          for (const d of defs) {
            const cur = this.companionGroups().find((g) => g.group.id === existing.group.id);
            const match = cur?.group.apps.find((a) => a.url === d.url && this.companionAppSpace(cur.space, cur.group, a).id === space.id);
            if (match) {
              this.edit((c) => layoutOps.updateCompanionApp(c, existing.group.id, match.id, { name: d.name, mode: d.mode, icon: d.icon, lifecycle: d.lifecycle }));
              if (!firstAppId) firstAppId = match.id;
            } else {
              this.edit((c) => layoutOps.addCompanionApp(c, existing.group.id, d));
              if (!firstAppId) firstAppId = d.id;
            }
          }
          this.openCompanion(existing.group.id, firstAppId, { pin: true });
          return;
        }
        const groupId = `cg-${this.newId()}`;
        this.edit((c) => layoutOps.addCompanionGroup(c, space.id, { id: groupId, name: groupName, apps: defs }));
        this.openCompanion(groupId, defs[0]!.id, { pin: true });
        return;
      }
      case 'rename-companion-group': {
        const name = plainText(cmd.name, 40);
        if (!name) return;
        const found = this.companionGroups().find((g) => g.group.id === cmd.id);
        if (!found || !this.isSpaceAllowed(found.space.id)) return;
        this.edit((c) => layoutOps.renameCompanionGroup(c, cmd.id, name));
        return;
      }
      case 'set-companion-links': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.id);
        if (!found || !this.isSpaceAllowed(found.space.id)) return;
        this.edit((c) => layoutOps.setCompanionLinks(c, cmd.id, cmd.left ? 'left' : undefined));
        return;
      }
      case 'remove-companion-group': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.id);
        if (!found || !this.isSpaceAllowed(found.space.id)) return;
        await this.closeCompanionGroupItems(cmd.id);
        if (this.panel.open === cmd.id) this.panel.open = null;
        delete this.panel.apps[cmd.id];
        this.edit((c) => layoutOps.removeCompanionGroup(c, cmd.id));
        void this.layout();
        return;
      }
      case 'remove-companion-app': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.group);
        if (!found || !this.isSpaceAllowed(found.space.id)) return;
        const appDef = found.group.apps.find((a) => a.id === cmd.app || companionItemId(found.space.id, a.id) === cmd.app);
        if (!appDef) return;
        if (found.group.apps.length <= 1) {
          await this.closeCompanionGroupItems(found.group.id);
          if (this.panel.open === found.group.id) this.panel.open = null;
          delete this.panel.apps[found.group.id];
          this.edit((c) => layoutOps.removeCompanionGroup(c, found.group.id));
          void this.layout();
          return;
        }
        const itemId = companionItemId(found.space.id, appDef.id);
        const item = this.items.get(itemId);
        if (item) {
          await this.removeItem(item, 'companion app removed', { remember: false, force: true });
          this.items.delete(itemId);
          if (this.mediaPinned === itemId) this.mediaPinned = null;
        }
        const wasActive = this.panel.apps[found.group.id] === appDef.id;
        this.edit((c) => layoutOps.removeCompanionApp(c, found.group.id, appDef.id));
        const updated = this.companionGroups().find((g) => g.group.id === found.group.id);
        if (wasActive) {
          const nextApp = updated?.group.apps[0]?.id;
          if (nextApp) {
            this.panel.apps[found.group.id] = nextApp;
            if (this.panel.open === found.group.id) this.openCompanion(found.group.id, nextApp);
          } else {
            delete this.panel.apps[found.group.id];
            if (this.panel.open === found.group.id) this.panel.open = null;
          }
        }
        void this.layout();
        this.changed();
        return;
      }
      case 'set-companion-app-name': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.group);
        const appDef = found?.group.apps.find((a) => a.id === cmd.app);
        const name = plainText(cmd.name, 40);
        if (!found || !appDef || !name || !this.isSpaceAllowed(found.space.id)) return;
        this.edit((c) => layoutOps.updateCompanionApp(c, found.group.id, appDef.id, { name }));
        return;
      }
      case 'set-companion-app-url': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.group);
        const appDef = found?.group.apps.find((a) => a.id === cmd.app);
        if (!found || !appDef || !this.isSpaceAllowed(found.space.id)) return;
        const checked = validateAppUrl(cmd.url);
        if ('error' in checked) {
          this.tell(checked.error);
          return;
        }
        this.edit((c) => layoutOps.updateCompanionApp(c, found.group.id, appDef.id, { url: checked.url }));
        const appSpace = this.companionAppSpace(found.space, found.group, appDef);
        const savedApps = this.deps.state.data.spaces[appSpace.id]?.apps;
        if (savedApps) delete savedApps[appDef.id];
        const compItem = this.items.get(companionItemId(found.space.id, appDef.id));
        if (compItem && compItem.state === 'sleeping') {
          compItem.url = checked.url;
          compItem.nav = { url: checked.url, canGoBack: false, canGoForward: false };
          compItem.snapshot = { entries: [{ url: checked.url, title: appDef.name }], index: 0, url: checked.url, title: appDef.name, session: null, sleptAt: this.now() };
        }
        return;
      }
      case 'set-companion-app-mode': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.group);
        const appDef = found?.group.apps.find((a) => a.id === cmd.app);
        if (!found || !appDef || !this.isSpaceAllowed(found.space.id)) return;
        this.edit((c) => layoutOps.updateCompanionApp(c, found.group.id, appDef.id, { mode: cmd.mode }));
        return;
      }
      case 'set-companion-app-icon': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.group);
        const appDef = found?.group.apps.find((a) => a.id === cmd.app);
        if (!found || !appDef || !this.isSpaceAllowed(found.space.id)) return;
        if (cmd.icon !== undefined && hasImageIconPrefix(cmd.icon) && !isImageIconRef(cmd.icon)) return;
        this.edit((c) => layoutOps.updateCompanionApp(c, found.group.id, appDef.id, { icon: cleanIcon(cmd.icon) }));
        return;
      }
      case 'open-left':
        return this.openLeft(cmd.url);
      case 'switcher':
        return this.setCover((cmd.open ?? this.cover !== 'switcher') ? 'switcher' : null);
      case 'arrange':
        if (this.privacyLock) return;
        this.arranging = cmd.on ?? !this.arranging;
        this.arrangeAt = this.now();
        return this.changed();
      case 'look': {
        this.lookTarget = { kind: cmd.kind, id: cmd.id };
        if (this.lookView()) return this.setCover('look');
        this.lookTarget = null;
        return;
      }
      case 'look-close':
        if (this.cover === 'look') this.setCover(null);
        return;
      case 'import-migrate-open':
        return this.openImportMigrate(Boolean(cmd.ghosted));
      case 'import-migrate-close':
        if (this.cover === 'import-migrate') this.setCover(null);
        return;
      case 'delete-ghosted-space':
        if (this.privacyLock) return;
        this.deleteGhostedSpace();
        return;
      case 'link-pick-space': {
        const entry = this.linkQueue[0];
        if (!entry) {
          if (this.cover === 'link-picker') this.setCover(null);
          return;
        }
        const target = spaceById(this.config, cmd.spaceId);
        if (!target || isGhostedSpaceDef(target) || !this.isSpaceAllowed(target.id)) return;
        this.linkQueue.shift();
        if (cmd.remember && !target.incognito) {
          if (isSharedSignInHost(entry.host)) {
            this.log('link-router', `blocked saving rule for shared sign-in host ${entry.host}`);
            this.notice = `Opened link once. ${entry.host} is a shared sign-in host and cannot be auto-routed.`;
          } else if (this.isLinkRuleProtectedByPrivacyLock(entry.host)) {
            this.log('link-router', `refused to overwrite Privacy-Locked rule for ${entry.host}`);
            this.notice = `Opened link once. Unlock Privacy Lock to change the saved rule for ${entry.host}.`;
          } else {
            this.edit((c) => ({ ...c, link_rules: upsertLinkRule(c.link_rules, entry.host, target.id) }));
            this.log('link-router', `saved rule ${entry.host} → ${target.name}`);
          }
        }
        this.openExternalInSpace(target.id, entry.url);
        return;
      }
      case 'link-pick-incognito': {
        const entry = this.linkQueue.shift();
        if (!entry) {
          if (this.cover === 'link-picker') this.setCover(null);
          return;
        }
        this.log('link-router', `opened ${entry.host} in ephemeral Incognito (no rule saved)`);
        this.openExternalInIncognito(entry.url);
        return;
      }
      case 'link-pick-cancel': {
        this.linkQueue.shift();
        if (this.linkQueue.length > 0) this.setCover('link-picker');
        else if (this.cover === 'link-picker') this.setCover(null);
        return;
      }
      case 'settings-open':
        this.settingsNotice = null;
        return this.setCover('settings');
      case 'settings-close':
        this.settingsNotice = null;
        if (this.cover === 'settings') this.setCover(this.linkQueue.length > 0 ? 'link-picker' : null);
        return;
      case 'link-rule-set': {
        const host = normalizeLinkHost(cmd.host);
        if (!host) return;
        if (isSharedSignInHost(host)) {
          this.settingsNotice = `${host} is a shared sign-in host and cannot be saved as an auto-routing rule.`;
          this.log('link-router', `blocked link-rule-set for shared sign-in host ${host}`);
          this.changed();
          return;
        }
        if (this.isLinkRuleProtectedByPrivacyLock(host)) {
          this.settingsNotice = `Cannot change the saved rule for ${host} while Privacy Lock is active. Unlock Privacy Lock first.`;
          this.log('link-router', `blocked link-rule-set for Privacy-Locked rule ${host}`);
          this.changed();
          return;
        }
        const target = spaceById(this.config, cmd.spaceId);
        if (!target || isGhostedSpaceDef(target) || target.incognito || !this.isSpaceAllowed(target.id)) return;
        this.settingsNotice = null;
        this.edit((c) => ({ ...c, link_rules: upsertLinkRule(c.link_rules, host, target.id) }));
        this.log('link-router', `updated rule ${host} → ${target.name}`);
        return;
      }
      case 'link-rule-delete': {
        const host = normalizeLinkHost(cmd.host);
        if (!host) return;
        const existing = (this.config.link_rules ?? []).find((r) => normalizeLinkHost(r.host) === host);
        if (!existing) return;
        if (this.isLinkRuleProtectedByPrivacyLock(host)) {
          this.settingsNotice = `Cannot remove the saved rule for ${host} while Privacy Lock is active. Unlock Privacy Lock first.`;
          this.log('link-router', `blocked link-rule-delete for Privacy-Locked rule ${host}`);
          this.changed();
          return;
        }
        this.settingsNotice = null;
        this.edit((c) => ({ ...c, link_rules: removeLinkRule(c.link_rules, host) }));
        this.log('link-router', `deleted rule for ${host}`);
        return;
      }
      case 'capture':
        return this.capture(cmd.mode);
      case 'capture-region': {
        const shot = this.regionShot;
        this.setCover(null);
        if (!shot || !cmd.rect || !this.stage || cmd.rect.width < 4 || cmd.rect.height < 4) return;
        // The rectangle comes in the stage's points; the picture has more pixels on a Retina display.
        const dim = pngSize(shot.png);
        const k = dim && this.stage.width > 0 ? dim.width / this.stage.width : 1;
        this.saveCapture(shot.item, this.engine.crop(shot.png, { x: cmd.rect.x * k, y: cmd.rect.y * k, width: cmd.rect.width * k, height: cmd.rect.height * k }));
        return;
      }
      case 'capture-copy': {
        // The last screenshot, onto the clipboard again: something else may have taken its place.
        const space = this.activeSpace ? spaceById(this.config, this.activeSpace) : null;
        const file = this.lastCapture;
        if (!file || !space || path.dirname(file) !== path.resolve(this.capturesDir(space)) || !fs.existsSync(file)) return;
        this.deps.ui.copyImage?.(fs.readFileSync(file));
        this.log('capture', 'copied the last screenshot again');
        return;
      }
      case 'markup-open':
        return this.openMarkup(cmd.file);
      case 'markup-save':
        return this.saveMarkup(cmd.image);
      case 'markup-cancel':
        return this.setCover(null);
      case 'show-captures': {
        const space = this.activeSpace ? spaceById(this.config, this.activeSpace) : null;
        if (!space) return;
        const dir = this.capturesDir(space);
        fs.mkdirSync(dir, { recursive: true });
        this.deps.ui.reveal?.(this.lastCapture && this.lastCapture.startsWith(dir) ? this.lastCapture : dir);
        return;
      }
      case 'select-space':
        if (this.spaces.has(cmd.id) && this.isSpaceAllowed(cmd.id)) this.selectSpace(cmd.id);
        return;
      case 'cycle-space': {
        const order = railOrder(this.config).filter((id) => this.isSpaceAllowed(id) && !isGhostedSpaceDef(spaceById(this.config, id)));
        if (order.length === 0) return;
        const i = order.indexOf(this.activeSpace ?? '');
        const next = order[(i + Math.sign(cmd.delta) + order.length) % order.length];
        if (next) this.selectSpace(next);
        return;
      }
      case 'select-item': {
        const item = this.items.get(cmd.id);
        const rt = item && this.spaces.get(item.spaceId);
        if (!item || !rt) return;
        if (!ownerOfSpace(item.spaceId) && !this.isSpaceAllowed(item.spaceId)) return;
        // What is lent is a placeholder in your space: selecting it watches it where it is.
        if (item.grant) return item.kind === 'app' && item.state === 'blank' ? this.openApp(item.spaceId, item.appId!) : this.setWatch({ item: item.id });
        rt.active = item.id;
        if (item.kind === 'app' && (item.state === 'blank' || (item.state === 'sleeping' && !this.snapshotTargetUrl(item.snapshot)))) {
          return this.openApp(item.spaceId, item.appId!);
        }
        if (
          item.state === 'awake' &&
          item.pending === 0 &&
          (!item.view ||
            item.view.isDestroyed() ||
            (!item.loading && !item.error && (!item.view.url() || item.view.url() === 'about:blank')))
        ) {
          const fallback = this.appFallbackUrl(item);
          if (fallback) this.load(item, fallback);
        }
        this.selectSpace(item.spaceId);
        return;
      }
      case 'open-app': {
        const ref = this.appRef(cmd.id);
        if (ref) this.openApp(ref.spaceId, ref.appId);
        return;
      }
      case 'new-tab': {
        if (!this.activeSpace) return;
        const url = cmd.url ? toUrl(cmd.url, this.resolved.searchUrl) : null;
        this.createTab(this.activeSpace, { url: url ?? undefined, after: cmd.url ? active : null });
        return;
      }
      case 'close-item': {
        const item = cmd.id ? this.items.get(cmd.id) : active;
        if (item && (ownerOfSpace(item.spaceId) || this.isSpaceAllowed(item.spaceId))) await this.removeItem(item, 'you closed it');
        return;
      }
      case 'close-tabs-right': {
        await this.closeTabsRight(cmd.id);
        return;
      }
      case 'close-all-tabs': {
        if (cmd.id) {
          const item = this.items.get(cmd.id);
          if (!item || item.kind !== 'tab') return;
          await this.closeAllTabs(item.spaceId);
          return;
        }
        const spaceId = cmd.space ?? this.activeSpace;
        if (spaceId) await this.closeAllTabs(spaceId);
        return;
      }
      case 'navigate': {
        const url = toUrl(cmd.input, this.resolved.searchUrl);
        if (!url) return;
        if (!active) {
          if (this.activeSpace && !this.watch) this.createTab(this.activeSpace, { url });
          return;
        }
        // A lent page you are driving is still held to its sites, and says so; the engine's
        // guard would stop it anyway.
        const lentTo = this.grantOf(active);
        const no = lentTo ? navigationRefusal(lentTo.sites, url) : null;
        if (no) {
          this.notice = `Not opened: ${no}. Return the page to take it anywhere.`;
          return this.changed();
        }
        this.load(active, url);
        void this.layout().then(() => this.focusActive());
        this.changed();
        return;
      }
      case 'back':
        active?.view?.back();
        return;
      case 'forward':
        active?.view?.forward();
        return;
      case 'reload':
        if (active?.view) {
          if ((active.countTainted || active.mediaTainted) && !active.grant) active.clearCountTaintOnLoad = true;
          active.error = null;
          active.view.reload();
          this.place(active);
        } else if (active?.url) this.load(active, active.url);
        return;
      case 'stop':
        active?.view?.stop();
        return;
      case 'home': {
        const a = active && this.appOf(active);
        if (active && a && !a.app.needs) this.load(active, a.app.url);
        return;
      }
      case 'cycle-tab': {
        const rt = this.activeSpace ? this.spaces.get(this.activeSpace) : null;
        // The tabs that are yours to be on: a lent one is a placeholder, and is stepped over.
        const own = rt ? rt.tabs.filter((id) => !this.items.get(id)?.grant) : [];
        if (!rt || own.length === 0) return;
        const i = own.indexOf(rt.active ?? '');
        rt.active = own[(Math.max(i, 0) + Math.sign(cmd.delta) + own.length) % own.length]!;
        void this.layout().then(() => this.focusActive());
        return this.changed();
      }
      case 'tab-index': {
        const rt = this.activeSpace ? this.spaces.get(this.activeSpace) : null;
        const id = rt && (cmd.index < 0 ? rt.tabs[rt.tabs.length - 1] : rt.tabs[cmd.index]);
        if (!rt || !id) return;
        if (this.items.get(id)?.grant) return this.setWatch({ item: id });
        rt.active = id;
        void this.layout().then(() => this.focusActive());
        return this.changed();
      }
      case 'reopen-closed':
        return this.reopenClosed();
      case 'focus-address':
        this.focusAddress += 1;
        return this.changed();
      case 'focus-page':
        return this.focusActive();
      case 'add-space': {
        if (this.privacyLock) return;
        const name = cmd.name.trim().slice(0, 60);
        if (!name) return;
        const id = `sp-${this.newId()}`;
        const color = cmd.color && /^#[0-9a-f]{6}$/i.test(cmd.color) ? cmd.color : layoutOps.nextColor(this.config);
        const lastGroup = [...this.config.rail].reverse().find(isGroupEntry);
        const place = cmd.group ? { group: cmd.group } : lastGroup ? { group: lastGroup.group.id } : ({ end: true } as const);
        if (this.edit((c) => layoutOps.addSpace(c, { id, name, color, apps: [] }, place))) this.selectSpace(id);
        return;
      }
      case 'rename-space': {
        if (!this.isSpaceAllowed(cmd.id)) return;
        const name = cmd.name.trim().slice(0, 60);
        if (name) this.edit((c) => layoutOps.updateSpace(c, cmd.id, { name }));
        return;
      }
      case 'recolor-space':
        if (!this.isSpaceAllowed(cmd.id)) return;
        if (/^#[0-9a-f]{6}$/i.test(cmd.color)) this.edit((c) => layoutOps.updateSpace(c, cmd.id, { color: cmd.color.toLowerCase() }));
        return;
      case 'set-space-icon':
        if (!this.isSpaceAllowed(cmd.id)) return;
        if (cmd.icon !== undefined && hasImageIconPrefix(cmd.icon) && !isImageIconRef(cmd.icon)) return;
        this.edit((c) => layoutOps.updateSpace(c, cmd.id, { icon: cleanIcon(cmd.icon) }));
        return;
      case 'set-space-icon-background':
        if (!this.isSpaceAllowed(cmd.id)) return;
        if (cmd.color === undefined || /^#[0-9a-f]{6}$/i.test(cmd.color)) this.edit((c) => layoutOps.updateSpace(c, cmd.id, { icon_background: cmd.color?.toLowerCase() }));
        return;
      case 'remove-space': {
        if (!this.isSpaceAllowed(cmd.id)) return;
        const space = spaceById(this.config, cmd.id);
        if (!space) return;
        const ok = await this.deps.ui.confirm({
          message: `Remove ${space.name}?`,
          detail: `This closes its tabs and deletes everything ${space.name} has stored on this Mac: sign-ins, cookies, site data and cache. It can't be undone.`,
          confirm: 'Remove and Delete Data',
          danger: true,
        });
        if (!ok) return;
        // Close companion groups owned by this space (including any incognito partitions) and
        // prune live cross-space companion items that belonged to this space.
        for (const g of this.companionGroups()) {
          if (g.space.id === cmd.id) {
            await this.closeCompanionGroupItems(g.group.id);
            if (this.panel.open === g.group.id) this.panel.open = null;
            delete this.panel.apps[g.group.id];
          }
        }
        await this.closeSpace(cmd.id);
        for (const [itemId, it] of [...this.items.entries()]) {
          if (it.kind === 'companion' && it.spaceId === cmd.id) {
            this.items.delete(itemId);
            if (this.mediaPinned === itemId) this.mediaPinned = null;
          }
        }
        this.deps.state.data.purge.push(cmd.id);
        delete this.deps.state.data.spaces[cmd.id];
        delete this.deps.state.data.permissions[cmd.id];
        if (this.deps.state.data.spaceLastUsedAt) delete this.deps.state.data.spaceLastUsedAt[cmd.id];
        this.forgetCertificates(cmd.id);
        this.closed = this.closed.filter((c) => c.spaceId !== cmd.id);
        await this.engine.wipePartition(cmd.id).catch((e) => this.log('space', `wipe failed: ${(e as Error).message}`));
        this.edit((c) => layoutOps.removeSpace(c, cmd.id));
        if (this.panel.open) {
          const still = this.companionGroups().find((g) => g.group.id === this.panel.open);
          if (!still || !still.group.apps.length) {
            this.panel.open = null;
          } else if (!still.group.apps.some((a) => a.id === this.panel.apps[still.group.id])) {
            this.panel.apps[still.group.id] = still.group.apps[0]!.id;
            this.openCompanion(still.group.id, still.group.apps[0]!.id);
          }
        }
        void this.layout();
        return;
      }
      case 'move-space':
        if (this.privacyLock || !this.isSpaceAllowed(cmd.id)) return;
        this.edit((c) => layoutOps.moveSpace(c, cmd.id, cmd.before ? { before: cmd.before } : cmd.group ? { group: cmd.group } : { end: true }));
        return;
      case 'move-rail':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.moveRailEntry(c, cmd.id, cmd.before ?? null));
        return;
      case 'move-bar-group': {
        const spaceId = this.activeSpace;
        if (spaceId) this.edit((c) => layoutOps.moveBarGroup(c, spaceId, cmd.id, cmd.before ?? null));
        return;
      }
      case 'set-space-lifecycle': {
        if (!this.isSpaceAllowed(cmd.id)) return;
        const space = spaceById(this.config, cmd.id);
        if (!space) return;
        const lifecycle = { ...space.lifecycle, [cmd.kind]: cmd.policy };
        if (!cmd.policy) delete lifecycle[cmd.kind];
        this.edit((c) => layoutOps.updateSpace(c, cmd.id, { lifecycle: Object.keys(lifecycle).length ? lifecycle : undefined }));
        return;
      }
      case 'set-space-incognito': {
        if (!this.isSpaceAllowed(cmd.id)) return;
        const space = spaceById(this.config, cmd.id);
        if (!space || Boolean(space.incognito) === cmd.on) return;
        if (cmd.on) {
          const ok = await this.deps.ui.confirm({
            message: `Make ${space.name} incognito?`,
            detail: `Its tabs close now, and everything ${space.name} has stored (sign-ins, cookies, site data) is deleted now and again every time it closes.`,
            confirm: 'Make Incognito',
            danger: true,
          });
          if (!ok) return;
        }
        await this.closeSpace(cmd.id);
        if (cmd.on) {
          this.forgetCertificates(cmd.id);
          await this.engine.wipePartition(cmd.id).catch(() => {});
        }
        this.edit((c) => layoutOps.updateSpace(c, cmd.id, { incognito: cmd.on ? true : undefined }));
        if (this.activeSpace === cmd.id) this.selectSpace(cmd.id);
        return;
      }
      case 'set-space-companion':
        if (!this.isSpaceAllowed(cmd.id)) return;
        this.edit((c) => layoutOps.updateSpace(c, cmd.id, { hide_companion: cmd.hidden ? true : undefined }));
        return;
      case 'set-space-privacy-exempt':
        // Cannot tamper with Privacy Lock exemptions while Privacy Lock is engaged.
        if (this.privacyLock || !spaceById(this.config, cmd.id)) return;
        this.edit((c) => layoutOps.updateSpace(c, cmd.id, { privacy_lock_exempt: cmd.exempt ? true : undefined }));
        return;
      case 'privacy-lock':
        await this.engagePrivacyLock(Boolean(cmd.keepCurrent));
        return;
      case 'privacy-unlock':
        await this.unlockPrivacyLock();
        return;
      case 'mute-space': {
        if (!this.isSpaceAllowed(cmd.id)) return;
        const rt = this.spaces.get(cmd.id);
        if (!rt) return;
        rt.muted = cmd.muted ?? !rt.muted;
        for (const item of this.items.values()) {
          if (item.spaceId === cmd.id) this.applyItemMute(item);
        }
        return this.changed();
      }
      case 'mute-all': {
        this.mediaMuted = cmd.muted ?? !this.mediaMuted;
        this.applyAllMute();
        this.save();
        return this.changed();
      }
      case 'volume': {
        const clamped = clampVolume(cmd.value);
        if (clamped === null) return;
        this.mediaVolume = clamped;
        for (const item of this.items.values()) {
          if (item.view && !item.view.isDestroyed()) this.engine.setVolume(item.view, clamped);
        }
        this.save();
        return this.changed();
      }
      case 'media-target': {
        const item = this.items.get(cmd.item);
        if (!item || this.isMediaIgnored(item)) return;
        const view = this.mediaView();
        if (!view.sources.some((s) => s.item === item.id)) return;
        this.mediaPinned = item.id;
        if (this.mediaSolo !== null && this.mediaSolo !== item.id) {
          this.mediaSolo = item.id;
          this.applyAllMute();
        }
        return this.changed();
      }
      case 'media-solo': {
        const wantOn = cmd.on ?? this.mediaSolo === null;
        if (!wantOn) {
          if (this.mediaSolo !== null) {
            this.mediaSolo = null;
            this.applyAllMute();
          }
          return this.changed();
        }
        const view = this.mediaView();
        const targetId = view.target;
        if (!targetId) return;
        const item = this.items.get(targetId);
        if (!item || !item.view || item.view.isDestroyed() || this.isMediaIgnored(item)) return;
        this.mediaPinned = targetId;
        this.mediaSolo = targetId;
        this.applyAllMute();
        return this.changed();
      }
      case 'set-app-media-ignore': {
        const ref = this.appRef(cmd.app);
        const space = ref && spaceById(this.config, ref.spaceId);
        const app = space && this.appsOf(space).find((a) => a.def.id === ref.appId);
        if (!ref || !space || !app || !this.isSpaceAllowed(ref.spaceId)) return;
        if (app.template && (!cmd.template || this.privacyLock)) return;
        const patch = { media_ignore: cmd.ignore ? true : undefined };
        const affectedSpaces = app.template ? layoutOps.templateSpaces(this.config, app.template.id) : [ref.spaceId];
        if (app.template) {
          this.edit((c) => layoutOps.updateTemplateApp(c, app.template!.id, app.def.id, patch));
        } else {
          this.edit((c) => layoutOps.updateApp(c, ref.spaceId, ref.appId, patch));
        }
        if (cmd.ignore) {
          for (const sid of affectedSpaces) {
            const itemId = appItemId(sid, app.def.id);
            if (this.mediaPinned === itemId) this.mediaPinned = null;
            this.releaseSoloIf(itemId);
          }
        }
        return this.changed();
      }
      case 'set-companion-app-media-ignore': {
        const found = this.companionGroups().find((g) => g.group.id === cmd.group);
        const appDef = found?.group.apps.find((a) => a.id === cmd.app);
        if (!found || !appDef || !this.isSpaceAllowed(found.space.id)) return;
        this.edit((c) => layoutOps.updateCompanionApp(c, found.group.id, appDef.id, { media_ignore: cmd.ignore ? true : undefined }));
        if (cmd.ignore) {
          const itemId = companionItemId(found.space.id, appDef.id);
          if (this.mediaPinned === itemId) this.mediaPinned = null;
          this.releaseSoloIf(itemId);
        }
        return this.changed();
      }
      case 'media': {
        const view = this.mediaView();
        const targetId = cmd.item ?? view.target;
        if (!targetId) return;
        const item = this.items.get(targetId);
        if (!item || !item.view || item.view.isDestroyed() || !this.isSpaceAllowed(item.spaceId)) return;
        if (item.grant && item.controller !== 'user') {
          const who = this.agentName(this.grantOf(item)?.agent ?? '') || 'an agent';
          this.tell(`Lent to ${who} — take control first`);
          return;
        }
        const src = view.sources.find((s) => s.item === item.id);
        const action: MediaAction = cmd.action === 'toggle' ? (src?.state === 'playing' ? 'pause' : 'play') : cmd.action;
        if (action === 'play') {
          const wasBackstop = item.mediaBackstopMuted;
          this.clearMediaBackstop(item, { applyMute: true });
          this.sendMediaAction(item, action);
          if (wasBackstop) this.changed();
          return;
        }
        this.sendMediaAction(item, action);
        if ((action === 'pause' || action === 'stop') && item.mediaTainted) this.armMediaBackstop(item);
        return;
      }
      case 'media-pause-all': {
        const view = this.mediaView();
        for (const s of view.sources) {
          if (s.state !== 'playing' || s.lent) continue;
          const item = this.items.get(s.item);
          if (item && this.sendMediaAction(item, 'pause') && item.mediaTainted) this.armMediaBackstop(item);
        }
        return;
      }
      case 'silence': {
        // Mute all views FIRST so a disposed/crashed renderer during pause can never prevent global silencing.
        this.mediaMuted = true;
        this.applyAllMute();
        this.save();
        for (const item of this.items.values()) {
          if (item.grant || item.state !== 'awake' || !item.view || item.view.isDestroyed()) continue;
          const playing = item.protect.audible || item.protect.media || item.media.report?.state === 'playing';
          if (!playing) continue;
          if (this.sendMediaAction(item, 'pause') && item.mediaTainted) this.armMediaBackstop(item);
        }
        return this.changed();
      }
      case 'close-space':
        if (!this.isSpaceAllowed(cmd.id)) return;
        return this.closeSpace(cmd.id);
      case 'add-group': {
        if (this.privacyLock) return;
        const name = cmd.name.trim().slice(0, 40);
        if (name) this.edit((c) => layoutOps.addGroup(c, { id: `grp-${this.newId()}`, name }));
        return;
      }
      case 'rename-group': {
        if (this.privacyLock) return;
        const name = cmd.name.trim().slice(0, 40);
        if (name) this.edit((c) => layoutOps.updateGroup(c, cmd.id, { name }));
        return;
      }
      case 'toggle-group': {
        if (this.privacyLock) return;
        const g = this.config.rail.find((e) => isGroupEntry(e) && e.group.id === cmd.id);
        if (g && isGroupEntry(g)) this.edit((c) => layoutOps.updateGroup(c, cmd.id, { collapsed: !g.group.collapsed }));
        return;
      }
      case 'set-group-pinned':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.updateGroup(c, cmd.id, { pinned: cmd.pinned ? true : undefined }));
        return;
      case 'set-group-search':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.updateGroup(c, cmd.id, { search: cmd.search ? true : undefined }));
        return;
      case 'set-group-template':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.setGroupTemplate(c, cmd.id, cmd.template, cmd.on));
        return;
      case 'remove-group':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.removeGroup(c, cmd.id));
        return;
      case 'add-separator':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.addSeparator(c, `sep-${this.newId()}`));
        return;
      case 'remove-separator':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.removeSeparator(c, cmd.id));
        return;
      case 'move-tab': {
        const item = this.items.get(cmd.id);
        const rt = item && this.spaces.get(item.spaceId);
        if (!rt || item.kind !== 'tab' || !this.isSpaceAllowed(item.spaceId)) return;
        rt.tabs = layoutOps.moveInList(rt.tabs, cmd.id, cmd.before ?? null);
        return this.changed();
      }
      case 'rail-mode':
        this.deps.state.data.railMode = cmd.mode;
        return this.changed();
      case 'set-theme':
        this.edit((c) => layoutOps.setTheme(c, cmd.theme));
        return;
      case 'open-count': {
        if (!spaceById(this.config, cmd.space) || !this.isSpaceAllowed(cmd.space)) return;
        this.selectSpace(cmd.space);
        this.openApp(cmd.space, cmd.app);
        return;
      }
      case 'set-count': {
        const ref = this.appRef(cmd.app);
        const space = ref && spaceById(this.config, ref.spaceId);
        const app = space && this.appsOf(space).find((a) => a.def.id === ref.appId);
        if (!ref || !space || !app || !this.isSpaceAllowed(ref.spaceId)) return;
        if (app.template && this.privacyLock) return;
        const patch = { count: cmd.on ? true : undefined };
        if (app.template) {
          if (!cmd.template) return;
          this.edit((c) => layoutOps.updateTemplateApp(c, app.template!.id, app.def.id, patch));
        } else {
          this.edit((c) => layoutOps.updateApp(c, ref.spaceId, ref.appId, patch));
        }
        const targetSpaces = app.template ? this.config.spaces.map((s) => s.id) : [ref.spaceId];
        for (const sid of targetSpaces) {
          const rt = this.spaces.get(sid);
          if (!rt) continue;
          const item = this.items.get(rt.apps.get(ref.appId) ?? '');
          if (cmd.on) {
            if (item && item.state === 'awake' && !item.grant && item.title) this.updateItemTitleCount(item, item.title);
          } else {
            rt.savedCounts.delete(ref.appId);
            if (item) item.count = emptyCount();
          }
        }
        this.changed();
        return;
      }
      case 'set-app-count-from': {
        const ref = this.appRef(cmd.app);
        const space = ref && spaceById(this.config, ref.spaceId);
        const app = space && this.appsOf(space).find((a) => a.def.id === ref.appId);
        if (!ref || !space || !app || !this.isSpaceAllowed(ref.spaceId)) return;
        if (app.template && this.privacyLock) return;
        const patch = { count_from: cmd.from === 'auto' ? undefined : cmd.from };
        if (app.template) {
          if (!cmd.template) return;
          this.edit((c) => layoutOps.updateTemplateApp(c, app.template!.id, app.def.id, patch));
        } else {
          this.edit((c) => layoutOps.updateApp(c, ref.spaceId, ref.appId, patch));
        }
        const targetSpaces = app.template ? this.config.spaces.map((s) => s.id) : [ref.spaceId];
        for (const sid of targetSpaces) {
          const rt = this.spaces.get(sid);
          if (!rt) continue;
          rt.savedCounts.delete(ref.appId);
          const item = this.items.get(rt.apps.get(ref.appId) ?? '');
          if (item) {
            item.count = emptyCount();
            if (item.state === 'awake' && !item.grant && !item.countTainted && item.title) {
              this.updateItemTitleCount(item, item.title);
            }
          }
        }
        this.changed();
        return;
      }
      case 'pick-icon': {
        let compRef: { groupId: string; appId: string } | null = null;
        if (cmd.kind === 'space') {
          if (!spaceById(this.config, cmd.id) || !this.isSpaceAllowed(cmd.id)) return;
        } else if (cmd.kind === 'companion-app') {
          const idx = cmd.id.indexOf('|');
          const gid = idx > 0 ? cmd.id.slice(0, idx) : '';
          const aid = idx > 0 ? cmd.id.slice(idx + 1) : '';
          const found = this.companionGroups().find((g) => g.group.id === gid);
          if (!found || !this.isSpaceAllowed(found.space.id) || !found.group.apps.some((a) => a.id === aid)) return;
          compRef = { groupId: gid, appId: aid };
        } else {
          const ref = this.appRef(cmd.id);
          const space = ref && spaceById(this.config, ref.spaceId);
          const app = space && this.appsOf(space).find((a) => a.def.id === ref.appId);
          if (!ref || !space || !app || !this.isSpaceAllowed(ref.spaceId)) return;
          if (app.template && (!cmd.template || this.privacyLock)) return;
        }
        const picked = await this.deps.ui.pickIcon?.();
        if (!picked) return;
        if ('error' in picked) {
          this.tell(picked.error);
          return;
        }
        if (!isImageIconRef(picked.ref)) return;
        if (cmd.kind === 'space') {
          this.edit((c) => layoutOps.updateSpace(c, cmd.id, { icon: picked.ref }));
        } else if (compRef) {
          this.edit((c) => layoutOps.updateCompanionApp(c, compRef!.groupId, compRef!.appId, { icon: picked.ref }));
        } else {
          await this.editApp({ type: 'set-app-icon', id: cmd.id, icon: picked.ref, template: cmd.template });
        }
        return;
      }
      case 'set-policy': {
        const item = this.items.get(cmd.id);
        if (!item || !this.isSpaceAllowed(item.spaceId)) return;
        item.override = cmd.policy ?? null;
        this.refreshPolicy(item);
        return this.changed();
      }
      case 'keep-awake': {
        const item = this.items.get(cmd.id);
        if (!item || !this.isSpaceAllowed(item.spaceId)) return;
        item.keepAwake = cmd.on ?? !item.keepAwake;
        return this.changed();
      }
      case 'sleep-item': {
        const item = this.items.get(cmd.id);
        // A page in an agent's hands can't be put to sleep under it. Return it first.
        if (item && this.isSpaceAllowed(item.spaceId) && !item.visible && !item.grant) await this.runOp(item, () => this.doSleep(item, 'you put it to sleep', true));
        return;
      }
      case 'duplicate-tab': {
        const item = this.items.get(cmd.id);
        // The copy is a tab of yours, in the same space. An agent's own tab has no space of yours.
        if (item?.url && spaceById(this.config, item.spaceId) && this.isSpaceAllowed(item.spaceId)) this.createTab(item.spaceId, { url: item.url, after: item });
        return;
      }
      case 'promote-tab': {
        const item = this.items.get(cmd.id);
        if (!item || !this.isSpaceAllowed(item.spaceId)) return;
        return this.promote(cmd.id, cmd.name);
      }
      case 'remove-app':
      case 'rename-app':
      case 'set-app-mode':
      case 'set-app-home':
      case 'set-app-url':
      case 'set-app-lifecycle':
      case 'set-app-icon':
      case 'move-app':
      case 'set-app-group':
        return this.editApp(cmd);
      case 'template-place':
      case 'template-rename':
      case 'template-add-tab':
      case 'template-add-app':
      case 'template-detach':
      case 'template-remove':
      case 'template-from-group':
      case 'template-rollback':
        if (this.privacyLock) return;
        return this.editTemplate(cmd);
      case 'extension-add': {
        if (this.privacyLock) return;
        const source = layoutOps.parseExtensionSource(cmd.source);
        if (!source) {
          this.notice = "That isn't a Chrome Web Store link, an extension ID or a folder.";
          return this.changed();
        }
        const name = 'store_id' in source ? source.store_id : path.basename(source.path);
        try {
          this.deps.config.update(layoutOps.addExtension(this.config, { id: `ext-${this.newId()}`, name, mode: 'carry_along', ...source }));
          this.configChanged();
        } catch (e) {
          this.notice = `Not added: ${(e as Error).message}.`;
          this.changed();
        }
        return;
      }
      case 'extension-remove': {
        if (this.privacyLock) return;
        const ext = this.config.extensions?.find((x) => x.id === cmd.id);
        if (!ext) return;
        const ok = await this.deps.ui.confirm({ message: `Remove ${ext.name}?`, detail: 'It is unloaded from every space. What it stored in each space stays until that space is removed.', confirm: 'Remove', danger: true });
        if (ok) this.edit((c) => layoutOps.removeExtension(c, cmd.id));
        return;
      }
      case 'extension-toggle': {
        const spaceId = cmd.space ?? this.activeSpace;
        const ext = this.config.extensions?.find((x) => x.id === cmd.id);
        if (!spaceId || !this.isSpaceAllowed(spaceId) || !ext || !spaceById(this.config, spaceId)) return;
        const isOn = extensionsFor(this.config, spaceId).some((x) => x.id === cmd.id);
        this.edit((c) => layoutOps.setExtensionInSpace(c, cmd.id, spaceId, cmd.on ?? !isOn));
        return;
      }
      case 'extension-mode':
        if (this.privacyLock) return;
        this.edit((c) => layoutOps.setExtensionMode(c, cmd.id, cmd.mode));
        return;
      case 'add-app-group': {
        const name = cmd.name.trim().slice(0, 40);
        const spaceId = this.activeSpace;
        if (name && spaceId && this.isSpaceAllowed(spaceId)) this.edit((c) => layoutOps.addAppGroup(c, spaceId, { id: `ag-${this.newId()}`, name }));
        return;
      }
      case 'rename-app-group':
      case 'remove-app-group':
      case 'set-app-group-lifecycle': {
        // A local group belongs to one space: find it there.
        const space = this.config.spaces.find((s) => s.app_groups?.some((g) => g.id === cmd.id));
        if (!space || !this.isSpaceAllowed(space.id)) return;
        if (cmd.type === 'remove-app-group') this.edit((c) => layoutOps.removeAppGroup(c, space.id, cmd.id));
        else if (cmd.type === 'set-app-group-lifecycle') this.edit((c) => layoutOps.updateAppGroup(c, space.id, cmd.id, { lifecycle: cmd.policy }));
        else if (cmd.name.trim()) this.edit((c) => layoutOps.updateAppGroup(c, space.id, cmd.id, { name: cmd.name.trim().slice(0, 40) }));
        return;
      }
      case 'action-popup':
        if (this.activeSpace && this.isSpaceAllowed(this.activeSpace) && !this.watch) this.engine.openActionPopup(this.activeSpace, cmd.extensionId, cmd.anchor);
        return;
      case 'extension-options':
        if (this.activeSpace && this.isSpaceAllowed(this.activeSpace) && !this.watch) {
          this.engine.openExtensionOptions(this.activeSpace, cmd.extensionId);
        }
        return;
      case 'dismiss-notice':
        this.notice = null;
        return this.changed();
      case 'certificate-open':
        return this.openAnyway();
      case 'certificate-forget': {
        const spaceId = cmd.space ?? this.activeSpace;
        const server = cmd.server ?? (active && !active.side ? serverOf(active.url) : null);
        if (spaceId && server && this.isSpaceAllowed(spaceId)) await this.stopTrusting(spaceId, server);
        return;
      }
      case 'sign-in-answer':
        return this.answerSignIn(cmd.user, cmd.password);
      case 'sign-in-cancel':
        return this.answerSignIn(null, '');
      case 'find':
        return cmd.open === false ? this.endFind(true) : this.openFind();
      case 'find-text':
        return this.findFor(cmd.text);
      case 'find-step':
        return this.findStep(cmd.delta);
      case 'download-open':
      case 'download-show': {
        const d = this.downloadFor(cmd.id);
        if (!d || d.state !== 'completed' || !d.file || !fs.existsSync(d.file)) return;
        if (cmd.type === 'download-open') this.deps.ui.open?.(d.file);
        else this.deps.ui.reveal?.(d.file);
        return;
      }
      case 'download-cancel': {
        const d = this.downloadFor(cmd.id);
        if (d?.state === 'progressing') d.download.cancel();
        return;
      }
      case 'downloads-clear':
        this.downloads = this.downloads.filter((d) => d.state === 'progressing');
        return this.changed();
      case 'show-downloads': {
        const space = this.activeSpace ? spaceById(this.config, this.activeSpace) : null;
        if (!space) return;
        const dir = this.spaceFolder(space);
        fs.mkdirSync(dir, { recursive: true });
        this.deps.ui.reveal?.(dir);
        return;
      }
      case 'replace-config':
        this.deps.config.replaceBrokenFile();
        return this.changed();
      case 'warp': {
        if (this.privacyLock) {
          const check = this.warpTarget({ what: cmd.what, id: cmd.id, space: cmd.space ?? null });
          if (!check || !this.isSpaceAllowed(check.space.id)) return;
        }
        const no = await this.lend(cmd);
        if (no) {
          // The sheet stays, so what was typed can be put right.
          this.notice = `Not lent: ${no}.`;
          this.changed();
          return;
        }
        this.lastWarpAgent = cmd.agent;
        if (this.warpAsk) {
          this.warpAsk = null;
          this.changed();
        }
        return;
      }
      case 'warp-ask': {
        const all = [...this.agents.keys()];
        if (!all.length) {
          this.notice = 'There is no agent to lend it to yet. Add one from the Agents menu.';
          return this.changed();
        }
        const ask = { what: cmd.what, id: cmd.id, space: cmd.space ?? null };
        const target = this.warpTarget(ask);
        if (!target || !this.isSpaceAllowed(target.space.id)) return;
        // The agent named; else the one lent to last, if it could take this; else the first
        // that could.
        const could = (agent: string | null | undefined): agent is string => Boolean(agent && this.agents.has(agent) && !this.warpDefaults(agent, ask.what, ask.id, ask.space ?? undefined).refused);
        const agent = cmd.agent && this.agents.has(cmd.agent) ? cmd.agent : ([this.lastWarpAgent, ...all].find(could) ?? all[0]!);
        this.warpAsk = { ...ask, agent };
        // The sheet is in the window's own frame: what you type next goes to it, not the page.
        this.focusWarp += 1;
        this.focusShell += 1;
        return this.changed();
      }
      case 'warp-cancel':
        if (!this.warpAsk) return;
        this.warpAsk = null;
        this.focusActive();
        return this.changed();
      case 'return': {
        const item = this.items.get(cmd.id);
        if (item && !ownerOfSpace(item.spaceId) && !this.isSpaceAllowed(item.spaceId)) return;
        // An app that is lent but was never opened has an item too, so one path serves both.
        this.returnItem(cmd.id);
        return;
      }
      case 'return-grant': {
        const g = this.grants.get(cmd.id);
        if (g && g.what.kind !== 'own' && !this.isSpaceAllowed(g.space)) return;
        this.returnGrant(cmd.id);
        return;
      }
      case 'return-all':
        this.returnAll({ agent: cmd.agent, space: cmd.space });
        return;
      case 'kill-switch':
        return this.killSwitch();
      case 'watch':
        return this.setWatch(cmd);
      case 'watch-close':
        return this.endWatch();
      case 'take-control':
      case 'hand-back': {
        const item = cmd.id ? this.items.get(cmd.id) : active;
        if (item?.grant) this.setController(item, cmd.type === 'take-control' ? 'user' : 'agent');
        return;
      }
      case 'line-dismiss':
        if (cmd.id) this.line.dismiss(cmd.id);
        else this.line.dismissAll();
        return this.changed();
      case 'line-open': {
        // To what the pill is about: that tab if the agent still has it, else the agent's own.
        const post = this.line.posts().find((p) => p.id === cmd.id);
        if (!post) return;
        if (post.space && !this.isSpaceAllowed(post.space)) return;
        if (post.item && this.items.get(post.item)?.grant) return this.setWatch({ item: post.item });
        if (this.ownGrant(post.agent)) return this.setWatch({ agent: post.agent });
        return;
      }
      case 'line-answer': {
        const post = this.line.answerById(cmd.id);
        if (post) this.record(post.agent, 'post', `you dealt with: ${post.text}`, { item: post.item ? this.items.get(post.item) : null });
        return this.changed();
      }
      case 'site-prompt': {
        const refused = this.resolveSitePrompt(cmd);
        if (refused) {
          this.notice = refused;
          this.changed();
        }
        return;
      }
      case 'remove-app-site': {
        const ref = this.appRef(cmd.id);
        if (!ref || !this.isSpaceAllowed(ref.spaceId) || (cmd.scope === 'template' && this.privacyLock)) return;
        const refused = this.removeAppSite(cmd);
        if (refused) {
          this.notice = refused;
          this.changed();
        }
        return;
      }
      case 'add-agent': {
        const name = plainText(cmd.name, 40);
        if (!name) return;
        const machine = plainText(cmd.machine ?? '', 40);
        const used = new Set((this.config.agents ?? []).map((a) => a.color));
        const color = layoutOps.SPACE_COLORS.find((c) => !used.has(c)) ?? DEFAULT_AGENT_COLOR;
        const agent: AgentDef = cmd.machine !== undefined ? { id: `ag-${this.newId()}`, name, color, connect: ['remote'], ...(machine ? { machine } : {}) } : { id: `ag-${this.newId()}`, name, color, connect: ['mcp', 'cdp'] };
        if (!this.edit((c) => layoutOps.addAgent(c, agent))) {
          this.notice = `${name} couldn't be added.`;
          this.changed();
        }
        return;
      }
      case 'remove-agent': {
        const agent = this.agents.get(cmd.id);
        if (!agent) return;
        const holds = [...this.grants.values()].filter((g) => g.agent === cmd.id && g.what.kind !== 'own').length;
        const ok = await this.deps.ui.confirm({
          message: `Remove ${agent.def.name}?`,
          detail: `${holds ? `What it has comes back first (${holds === 1 ? '1 thing' : `${holds} things`}). ` : ''}Its ${isRemoteAgent(agent.def) ? 'pairing' : 'token'} stops working at once${hasOwnSpace(agent.def) ? ', and its own tabs close' : ''}.`,
          confirm: 'Remove',
          danger: true,
        });
        if (ok) this.edit((c) => layoutOps.removeAgent(c, cmd.id));
        return;
      }
    }
  }

  // Promote: the tab becomes a permanent app on the space's app bar, with its live page.
  private promote(id: string, name?: string): void {
    const item = this.items.get(id);
    const rt = item && this.spaces.get(item.spaceId);
    if (!item || !rt || item.kind !== 'tab' || !/^https?:/i.test(item.url)) return;
    // A tab in an agent's hands keeps being that tab until it's back.
    if (item.grant) {
      this.notice = 'Return it first: a tab that is lent stays a tab.';
      return this.changed();
    }
    const checked = validateAppUrl(item.url);
    if ('error' in checked) {
      this.tell(checked.error);
      return;
    }
    const appId = `app-${this.newId()}`;
    const app: AppDef = { id: appId, name: (name ?? item.title ?? hostOf(checked.url)).trim().slice(0, 40) || hostOf(checked.url), url: checked.url, mode: 'follow' };
    if (!this.edit((c) => layoutOps.addApp(c, item.spaceId, app))) return;
    this.adoptAsApp(item, rt, appId, checked.url);
  }

  // How many spaces a change to a template reaches, in words, for a confirmation.
  private reach(templateId: string): string {
    const n = layoutOps.templateSpaces(this.config, templateId).length;
    return n === 1 ? '1 space' : `${n} spaces`;
  }

  // Editing an app that comes from a template edits the template: every space it's placed in
  // shows the change at once, and the template's version goes up (decision D4).
  // Clears stale saved Follow URL and updates any sleeping snapshot when an app's home URL changes
  // (Live Bug #1 fix), without clobbering an already-awake live page.
  private syncAppHomeUrl(spaceIds: string[], appId: string, rawUrl: string, fallbackName: string): void {
    for (const sid of spaceIds) {
      const sp = spaceById(this.config, sid);
      if (!sp) continue;
      const savedApps = this.deps.state.data.spaces[sid]?.apps;
      if (savedApps) delete savedApps[appId];
      const item = this.items.get(appItemId(sid, appId));
      if (item && item.state === 'sleeping') {
        const filled = layoutOps.fillUrl(rawUrl, sp.variables);
        if (!filled.needs && isAllowedUrl(filled.url)) {
          item.url = filled.url;
          item.nav = { url: filled.url, canGoBack: false, canGoForward: false };
          item.snapshot = { entries: [{ url: filled.url, title: fallbackName }], index: 0, url: filled.url, title: fallbackName, session: null, sleptAt: this.now() };
        }
      }
    }
  }

  private async editTemplateApp(cmd: Extract<Command, { type: 'remove-app' | 'rename-app' | 'set-app-mode' | 'set-app-home' | 'set-app-url' | 'set-app-lifecycle' | 'set-app-icon' | 'move-app' }>, space: SpaceDef, app: ResolvedApp): Promise<void> {
    const tid = app.template!.id;
    const appId = app.def.id;
    switch (cmd.type) {
      case 'remove-app': {
        const ok = await this.deps.ui.confirm({ message: `Remove ${app.def.name} from the ${app.template!.name} template?`, detail: `It goes from ${this.reach(tid)}. Sign-ins stay: they belong to the spaces.`, confirm: 'Remove', danger: true });
        if (ok) this.edit((c) => layoutOps.removeTemplateApp(c, tid, appId));
        return;
      }
      case 'rename-app': {
        const name = plainText(cmd.name, 40);
        if (name) this.edit((c) => layoutOps.updateTemplateApp(c, tid, appId, { name }));
        return;
      }
      case 'set-app-mode':
        this.edit((c) => layoutOps.updateTemplateApp(c, tid, appId, { mode: cmd.mode }));
        return;
      case 'set-app-home': {
        // The page you're on, with this space's own values turned back into {{variables}}.
        const item = this.items.get(appItemId(space.id, appId));
        if (item && /^https?:/i.test(item.url)) {
          const live = validateAppUrl(item.url);
          if ('error' in live) {
            this.tell(live.error);
            return;
          }
          const nextUrl = layoutOps.unfillUrl(live.url, space.variables);
          const checked = validateTemplateAppUrl(nextUrl);
          if ('error' in checked) {
            this.tell(checked.error);
            return;
          }
          this.edit((c) => layoutOps.updateTemplateApp(c, tid, appId, { url: checked.url }));
          this.syncAppHomeUrl(layoutOps.templateSpaces(this.config, tid), appId, checked.url, app.def.name);
        }
        return;
      }
      case 'set-app-url': {
        const checked = validateTemplateAppUrl(cmd.url);
        if ('error' in checked) {
          this.tell(checked.error);
          return;
        }
        this.edit((c) => layoutOps.updateTemplateApp(c, tid, appId, { url: checked.url }));
        this.syncAppHomeUrl(layoutOps.templateSpaces(this.config, tid), appId, checked.url, app.def.name);
        return;
      }
      case 'set-app-lifecycle':
        this.edit((c) => layoutOps.updateTemplateApp(c, tid, appId, { lifecycle: cmd.policy }));
        return;
      case 'set-app-icon':
        if (cmd.icon !== undefined && hasImageIconPrefix(cmd.icon) && !isImageIconRef(cmd.icon)) return;
        this.edit((c) => layoutOps.updateTemplateApp(c, tid, appId, { icon: cleanIcon(cmd.icon) }));
        return;
      case 'move-app': {
        const before = cmd.before ? this.appRef(cmd.before)?.appId : null;
        const inTemplate = before ? this.config.templates?.find((t) => t.id === tid)?.apps.some((a) => a.id === before) : true;
        if (inTemplate) this.edit((c) => layoutOps.moveTemplateApp(c, tid, appId, before ?? null));
        return;
      }
    }
  }

  private async editTemplate(cmd: Extract<Command, { type: 'template-rename' | 'template-add-tab' | 'template-add-app' | 'template-place' | 'template-detach' | 'template-remove' | 'template-from-group' | 'template-rollback' }>): Promise<void> {
    // These give apps new ids. An app in an agent's hands keeps the one the agent knows it by.
    const lentHere = (spaceId: string, match: (a: ResolvedApp) => boolean): boolean => {
      const space = spaceById(this.config, spaceId);
      const lent = Boolean(space && this.appsOf(space).some((a) => match(a) && this.items.get(appItemId(spaceId, a.def.id))?.grant));
      if (lent) {
        this.notice = 'Part of it is lent to an agent. Return that first.';
        this.changed();
      }
      return lent;
    };
    if (cmd.type === 'template-from-group') {
      const space = this.config.spaces.find((s) => s.app_groups?.some((g) => g.id === cmd.id));
      if (space && !lentHere(space.id, (a) => a.group?.id === cmd.id)) this.edit((c) => layoutOps.groupToTemplate(c, space.id, cmd.id, `tpl-${this.newId()}`));
      return;
    }
    const tpl = this.config.templates?.find((t) => t.id === cmd.id);
    if (!tpl) return;
    switch (cmd.type) {
      case 'template-rename': {
        const name = cmd.name.trim().slice(0, 40);
        if (name) this.edit((c) => layoutOps.updateTemplate(c, tpl.id, { name }));
        return;
      }
      case 'template-add-tab': {
        // The tab becomes an app in the template, and so in every space the template is in.
        const item = cmd.tab ? this.items.get(cmd.tab) : this.wanted();
        const rt = item && this.spaces.get(item.spaceId);
        const space = item && spaceById(this.config, item.spaceId);
        if (!item || !rt || !space || item.kind !== 'tab' || item.grant || !/^https?:/i.test(item.url) || !space.templates?.includes(tpl.id)) return;
        const live = validateAppUrl(item.url);
        if ('error' in live) {
          this.tell(live.error);
          return;
        }
        const unfilled = layoutOps.unfillUrl(live.url, space.variables);
        const checked = validateTemplateAppUrl(unfilled);
        if ('error' in checked) {
          this.tell(checked.error);
          return;
        }
        const appId = `app-${this.newId()}`;
        const app: AppDef = { id: appId, name: (item.title || hostOf(live.url)).trim().slice(0, 40), url: checked.url, mode: 'follow' };
        if (!this.edit((c) => layoutOps.addTemplateApp(c, tpl.id, app))) return;
        this.adoptAsApp(item, rt, appId, live.url);
        return;
      }
      case 'template-add-app': {
        // One of the space's own apps moves into the template, with its open page.
        const ref = this.appRef(cmd.app);
        const space = ref && spaceById(this.config, ref.spaceId);
        const app = space && this.appsOf(space).find((a) => a.def.id === ref.appId);
        if (!ref || !space || !app || app.template || !space.templates?.includes(tpl.id)) return;
        if (lentHere(space.id, (a) => a.def.id === ref.appId)) return;
        if (layoutOps.templateSpaces(this.config, tpl.id).length > 1) {
          const ok = await this.deps.ui.confirm({ message: `Move ${app.def.name} into the ${tpl.name} template?`, detail: `It will be in ${this.reach(tpl.id)}, and each opens it as itself. It stops being ${space.name}'s own app.`, confirm: 'Move' });
          if (!ok) return;
        }
        const newId = `app-${this.newId()}`;
        let next: Config;
        try {
          next = layoutOps.moveAppToTemplate(this.config, space.id, ref.appId, tpl.id, newId);
        } catch (e) {
          this.log('config', `change refused: ${(e as Error).message}`);
          return;
        }
        this.rekeyApp(space.id, ref.appId, newId);
        this.edit(() => next);
        return;
      }
      case 'template-place':
        if (spaceById(this.config, cmd.space)) this.edit((c) => (cmd.on ? layoutOps.placeTemplate(c, cmd.space, tpl.id) : layoutOps.unplaceTemplate(c, cmd.space, tpl.id)));
        return;
      case 'template-detach': {
        const spaceId = cmd.space ?? this.activeSpace;
        const space = spaceId ? spaceById(this.config, spaceId) : null;
        if (!space || !space.templates?.includes(tpl.id)) return;
        if (lentHere(space.id, (a) => a.template?.id === tpl.id)) return;
        const ok = await this.deps.ui.confirm({ message: `Detach ${tpl.name} in ${space.name}?`, detail: `${space.name} gets its own copy of these apps as a local group. It stops following the template, and this can't be undone.`, confirm: 'Detach' });
        if (!ok) return;
        // The pages that are open move with their apps, so nothing reloads.
        const rt = this.spaces.get(space.id);
        const renamed = new Map<string, string>();
        const next = layoutOps.detachTemplate(this.config, space.id, tpl.id, {
          group: `ag-${this.newId()}`,
          app: (old) => {
            const id = `app-${this.newId()}`;
            renamed.set(old, id);
            return id;
          },
        });
        for (const [old, id] of renamed) this.rekeyApp(space.id, old, id);
        this.edit(() => next);
        return;
      }
      case 'template-rollback': {
        // You roll back the template, never a single space (decision D4).
        const earlier = this.templateVersions(tpl.id).find((v) => v.version === cmd.version);
        if (!earlier) return;
        const ok = await this.deps.ui.confirm({
          message: `Roll ${tpl.name} back to version ${earlier.version}?`,
          detail: `It goes back to ${earlier.apps.length === 1 ? 'the 1 app' : `the ${earlier.apps.length} apps`} it had then${earlier.name !== tpl.name ? `, and to its name then, ${earlier.name}` : ''}, in ${this.reach(tpl.id)}. Sign-ins stay: they belong to the spaces.`,
          confirm: 'Roll Back',
        });
        if (ok) this.edit((c) => layoutOps.restoreTemplate(c, tpl.id, earlier));
        return;
      }
      case 'template-remove': {
        const ok = await this.deps.ui.confirm({ message: `Delete the ${tpl.name} template?`, detail: `Its ${tpl.apps.length === 1 ? 'app goes' : `${tpl.apps.length} apps go`} from ${this.reach(tpl.id)}. Sign-ins stay: they belong to the spaces.`, confirm: 'Delete Template', danger: true });
        if (ok) this.edit((c) => layoutOps.removeTemplate(c, tpl.id));
        return;
      }
    }
  }

  // An app got a new id (it moved into a template, or out of one): its open page and its kept
  // site icon go with it, so nothing reloads.
  private rekeyApp(spaceId: string, oldId: string, newId: string): void {
    const rt = this.spaces.get(spaceId);
    if (!rt) return;
    const icon = rt.icons.get(oldId);
    rt.icons.delete(oldId);
    if (icon) rt.icons.set(newId, icon);
    const item = this.items.get(appItemId(spaceId, oldId));
    if (!item) return;
    this.items.delete(item.id);
    rt.apps.delete(oldId);
    if (rt.active === item.id) rt.active = appItemId(spaceId, newId);
    item.id = appItemId(spaceId, newId);
    item.appId = newId;
    this.items.set(item.id, item);
    rt.apps.set(newId, item.id);
  }

  // A live tab becomes the page of an app that now exists in the config.
  // When no other live tab/app/popup shares its browsing-context family, adopt in-place with zero
  // reload. When a genuine live opener link exists, cleanly sever it at the engine level by closing
  // the old view and reloading the concrete URL in a fresh view in the same space partition (keeps
  // cookies/sign-in intact while restoring independent warpability).
  private adoptAsApp(item: Item, rt: SpaceRuntime, appId: string, appUrl?: string): void {
    const oldId = item.id;
    const wasActive = rt.active === oldId;
    const live = (i: Item): boolean => Boolean(i.view && !i.view.isDestroyed());
    const oldView = item.view;
    const hasLiveView = live(item);
    const hasLiveSibling =
      hasLiveView &&
      [...this.items.values()].some(
        (other) => other !== item && other.kind !== 'companion' && other.spaceId === item.spaceId && live(other) && other.family === item.family,
      );
    const hasOpenPopup = hasLiveView && this.engine.openWindows(oldView!) > 0;

    rt.tabs = rt.tabs.filter((t) => t !== oldId);
    this.items.delete(oldId);
    item.id = appItemId(item.spaceId, appId);
    item.kind = 'app';
    item.appId = appId;
    item.override = null;
    this.items.set(item.id, item);
    rt.apps.set(appId, item.id);
    if (wasActive) rt.active = item.id;

    if (hasLiveSibling || hasOpenPopup) {
      const targetUrl = appUrl ?? item.url;
      // Detach oldView before closing so its 'closed' listener sees mine() === false, and guard
      // with item.closing as belt-and-suspenders.
      item.closing = true;
      this.clearMediaBackstop(item);
      this.clearMediaSteadyTimer(item);
      item.engineMediaPlaying = false;
      item.media = emptyMedia();
      if (this.mediaPinned === oldId) this.mediaPinned = null;
      this.releaseSoloIf(oldId);
      item.protect = { audible: false, media: false, capture: false, upload: false, download: false };
      item.loading = false;
      item.error = null;
      item.view = null;
      item.snapshot = null;
      item.visible = false;
      if (oldView && !oldView.isDestroyed()) {
        this.engine.place(oldView, null);
        void this.engine.close(oldView).catch(() => {});
      }
      item.closing = false;
      item.family = item.id;
      if (targetUrl && isAllowedUrl(targetUrl)) {
        this.load(item, targetUrl);
      } else {
        item.state = 'blank';
      }
      void this.layout().then(() => (wasActive ? this.focusActive() : undefined));
    } else {
      // No live sibling shares item.family, so resetting to the new app item id is safe and
      // prevents future children from inheriting a stale tab id.
      item.family = item.id;
      if (this.mediaPinned === oldId) this.mediaPinned = item.id;
    }

    this.refreshPolicy(item);
    this.changed();
  }

  private editApp(cmd: Extract<Command, { type: 'remove-app' | 'rename-app' | 'set-app-mode' | 'set-app-home' | 'set-app-url' | 'set-app-lifecycle' | 'set-app-icon' | 'move-app' | 'set-app-group' }>): void | Promise<void> {
    const ref = this.appRef(cmd.id);
    const space = ref && spaceById(this.config, ref.spaceId);
    const app = space && this.appsOf(space).find((a) => a.def.id === ref.appId);
    if (!ref || !space || !app || !this.isSpaceAllowed(ref.spaceId)) return;
    // A template placement is read-only in a space. Changing it means changing the template, and
    // the command has to say so. Never edit shared templates while Privacy Lock is active.
    if (app.template) return !this.privacyLock && cmd.type !== 'set-app-group' && cmd.template ? this.editTemplateApp(cmd, space, app) : undefined;
    const { spaceId, appId } = ref;
    switch (cmd.type) {
      case 'remove-app':
        this.edit((c) => layoutOps.removeApp(c, spaceId, appId));
        return;
      case 'rename-app': {
        const name = plainText(cmd.name, 40);
        if (name) this.edit((c) => layoutOps.updateApp(c, spaceId, appId, { name }));
        return;
      }
      case 'set-app-mode':
        this.edit((c) => layoutOps.updateApp(c, spaceId, appId, { mode: cmd.mode }));
        return;
      case 'set-app-home': {
        const item = this.items.get(appItemId(spaceId, appId));
        if (item?.grant) {
          this.tell('Return this app from its agent before changing its home URL');
          return;
        }
        if (item && /^https?:/i.test(item.url)) {
          const checked = validateAppUrl(item.url);
          if ('error' in checked) {
            this.tell(checked.error);
            return;
          }
          this.edit((c) => layoutOps.updateApp(c, spaceId, appId, { url: checked.url }));
          this.syncAppHomeUrl([spaceId], appId, checked.url, app.def.name);
        }
        return;
      }
      case 'set-app-url': {
        const item = this.items.get(appItemId(spaceId, appId));
        if (item?.grant) {
          this.tell('Return this app from its agent before changing its home URL');
          return;
        }
        const checked = validateAppUrl(cmd.url);
        if ('error' in checked) {
          this.tell(checked.error);
          return;
        }
        this.edit((c) => layoutOps.updateApp(c, spaceId, appId, { url: checked.url }));
        this.syncAppHomeUrl([spaceId], appId, checked.url, app.def.name);
        return;
      }
      case 'set-app-lifecycle':
        this.edit((c) => layoutOps.updateApp(c, spaceId, appId, { lifecycle: cmd.policy }));
        return;
      case 'set-app-icon':
        if (cmd.icon !== undefined && hasImageIconPrefix(cmd.icon) && !isImageIconRef(cmd.icon)) return;
        this.edit((c) => layoutOps.updateApp(c, spaceId, appId, { icon: cleanIcon(cmd.icon) }));
        return;
      case 'move-app': {
        const before = cmd.before ? this.appRef(cmd.before)?.appId : null;
        this.edit((c) => layoutOps.moveApp(c, spaceId, appId, before ?? null));
        return;
      }
      case 'set-app-group':
        this.edit((c) => layoutOps.setAppGroup(c, spaceId, appId, cmd.group ?? null));
        return;
    }
  }

  // Opens a link as a new tab in a space: the address bar's path for links from the page menu.
  openUrl(spaceId: string, url: string, options: { background?: boolean; after?: string } = {}): void {
    if (!isAllowedUrl(url) || !this.spaces.has(spaceId) || !this.isSpaceAllowed(spaceId)) return;
    this.createTab(spaceId, { url, activate: !options.background, after: options.after ? (this.items.get(options.after) ?? null) : null });
  }

  /* ---------- for the host ---------- */

  info(itemId: string): { spaceId: string; kind: 'tab' | 'app' | 'companion'; url: string; title: string; policy: PolicyName; override: PolicyName | null; keepAwake: boolean; visible: boolean; state: ItemState; mode: AppMode | null; template: boolean; lent: boolean } | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    const app = this.appOf(item);
    return { spaceId: item.spaceId, kind: item.kind, url: item.url, title: item.title, policy: item.policy, override: item.override, keepAwake: item.keepAwake, visible: item.visible, state: item.state, mode: app?.app.def.mode ?? null, template: Boolean(app?.app.template), lent: Boolean(item.grant) };
  }

  // Every extension in the config, for the list in the app: is it on in this space, and loaded?
  extensionList(spaceId: string | null = this.activeSpace): { id: string; name: string; mode: 'carry_along' | 'space_local'; on: boolean; version: string | null; loadedId: string | null; from: string }[] {
    const rt = spaceId ? this.spaces.get(spaceId) : null;
    const on = new Set(spaceId ? extensionsFor(this.config, spaceId).map((x) => x.id) : []);
    return (this.config.extensions ?? []).map((x) => ({
      id: x.id,
      name: x.name,
      mode: x.mode,
      on: on.has(x.id),
      version: rt?.extensions.get(x.id)?.version ?? null,
      loadedId: rt?.extensions.get(x.id)?.id ?? null,
      from: x.store_id ? 'Chrome Web Store' : x.path ? 'a folder' : 'no source',
    }));
  }

  // What a template can be rolled back to: the earlier versions the config's history still holds.
  templateVersions(templateId: string): TemplateVersion[] {
    return this.deps.config.templateHistory?.(templateId) ?? [];
  }

  // Every template, for the menus: its version and the spaces it's placed in.
  templates(): { id: string; name: string; version: number; spaces: string[] }[] {
    return (this.config.templates ?? []).map((t) => ({ id: t.id, name: t.name, version: t.version ?? 1, spaces: layoutOps.templateSpaces(this.config, t.id) }));
  }

  viewOf(itemId: string): EngineView | null {
    const item = this.items.get(itemId);
    return item?.view && !item.view.isDestroyed() ? item.view : null;
  }

  spaceLifecycle(spaceId: string): { tabs?: PolicyName; apps?: PolicyName } {
    return spaceById(this.config, spaceId)?.lifecycle ?? {};
  }

  // The policy set on the app itself, or null when it takes the space's.
  appLifecycle(itemId: string): PolicyName | null {
    const ref = this.appRef(itemId);
    const space = ref && spaceById(this.config, ref.spaceId);
    return (space && this.appsOf(space).find((x) => x.def.id === ref.appId)?.def.lifecycle) ?? null;
  }

  activeView(): EngineView | null {
    const item = this.wanted();
    return item?.view && !item.view.isDestroyed() ? item.view : null;
  }

  activeSpaceId(): string | null {
    return this.activeSpace;
  }

  spaceName(id: string): string {
    const space = this.spaceDef(id);
    if (space) return space.name;
    // A throwaway identity of an incognito companion group.
    const side = this.companionGroups().find((g) => sideKey(g.space.id, g.group.id) === id);
    return side ? `${side.group.name} (incognito panel)` : id;
  }

  // For memory reports and tests: what exists right now.
  inspectAll(): { spaces: { id: string; opened: boolean; asleep: boolean; dozing: boolean; extensions: number; tabs: number }[]; items: { id: string; spaceId: string; kind: string; state: ItemState; url: string; title: string; visible: boolean; policy: PolicyName; pid: number | null; partition: string | null; grant: string | null; agent: string | null; controller: Controller }[] } {
    return {
      spaces: [...this.spaces.values()].map((rt) => ({ id: rt.id, opened: rt.opened, asleep: rt.asleep, dozing: rt.dozing, extensions: rt.extensions.size, tabs: rt.tabs.length })),
      items: [...this.items.values()].map((i) => ({ id: i.id, spaceId: i.spaceId, kind: i.kind, state: i.state, url: i.url, title: i.title, visible: i.visible, policy: i.policy, pid: i.view && !i.view.isDestroyed() ? i.view.pid() : null, partition: i.view ? i.view.partition.name : null, grant: i.grant, agent: this.grantOf(i)?.agent ?? null, controller: i.controller })),
    };
  }

  // What is lent right now, for tests and for the host.
  grantList(): { id: string; agent: string; space: string; kind: GrantWhat['kind']; mode: AgentMode; sites: string[] | null; remote: boolean; standing: boolean; items: string[] }[] {
    return [...this.grants.values()].map((g) => ({ id: g.id, agent: g.agent, space: g.space, kind: g.what.kind, mode: g.mode, sites: g.sites, remote: g.remote, standing: g.standing, items: this.members(g).map((i) => i.id) }));
  }

  // Waits for every lifecycle operation in flight. For tests and for quitting.
  async settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const busy = [...this.items.values()].filter((item) => item.pending > 0);
      if (!busy.length) return;
      await Promise.all(busy.map((item) => item.op));
    }
  }

  /* ---------- saving ---------- */

  // Copies what's open into the saved state. Live pages contribute their history, so a restart
  // brings back Back and Forward, the scroll position and typed text.
  save({ final = false } = {}): void {
    this.unsaved = false;
    this.savedAt = this.now();
    const data = this.deps.state.data;
    const saved: SavedState['spaces'] = {};
    for (const rt of this.spaces.values()) {
      const space = spaceById(this.config, rt.id);
      if (!space || space.incognito) continue;
      const toSaved = (item: Item): SavedItem => {
        const snapshot = final || item.navDirty || item.snapshot ? this.snapshotOf(item) : data.spaces[rt.id]?.tabs.find((t) => t.id === item.id)?.snapshot;
        item.navDirty = false;
        return { id: item.id, url: item.url, title: item.title, favicon: item.favicon, ...(item.override ? { override: item.override } : {}), ...(item.keepAwake ? { keepAwake: true } : {}), ...(snapshot ? { snapshot } : {}) };
      };
      const apps: Record<string, SavedItem> = {};
      for (const [appId, itemId] of rt.apps) {
        const item = this.items.get(itemId);
        if (item && item.state !== 'blank') apps[appId] = toSaved(item);
      }
      // A companion page keeps only where it was, for a Follow app to come back to.
      for (const item of this.items.values()) if (item.kind === 'companion' && !item.side && item.spaceId === rt.id && item.appId && item.url) apps[item.appId] = { id: item.id, url: item.url, title: item.title, favicon: item.favicon };
      // Site icons are kept only for apps that are still in the layout.
      const icons: Record<string, string> = {};
      for (const a of this.appsOf(space)) {
        const icon = rt.icons.get(a.def.id);
        if (icon) icons[a.def.id] = icon;
      }
      const counts: Record<string, SavedCount> = {};
      for (const a of this.appsOf(space)) {
        if (!a.def.count) continue;
        const savedCount = rt.savedCounts.get(a.def.id);
        if (savedCount && savedCount.n > 0) counts[a.def.id] = savedCount;
      }
      saved[rt.id] = { active: rt.active, tabs: rt.tabs.map((id) => this.items.get(id)).filter((i): i is Item => Boolean(i)).map(toSaved), apps, ...(rt.muted ? { muted: true } : {}), ...(Object.keys(icons).length ? { icons } : {}), ...(Object.keys(counts).length ? { counts } : {}), ...(!ownerOfSpace(rt.id) && rt.history.length ? { history: rt.history } : {}) };
    }
    data.spaces = saved;
    data.closed = this.closed.filter((c) => c.spaceId !== EPHEMERAL_INCOGNITO_SPACE_ID && !spaceById(this.config, c.spaceId)?.incognito);
    if (this.activeSpace && this.activeSpace !== EPHEMERAL_INCOGNITO_SPACE_ID) data.activeSpace = this.activeSpace;
    data.media = { volume: this.mediaVolume, muted: this.mediaMuted };
  }

  // Quit: remember everything, then wipe incognito spaces.
  async shutdown(): Promise<void> {
    if (this.stopped) return;
    await this.settle();
    this.save({ final: true });
    this.stopped = true;
    for (const item of this.items.values()) {
      this.clearMediaBackstop(item);
      this.clearMediaSteadyTimer(item);
    }
    // Incognito remembers nothing, and that includes what you allowed a site to do.
    const permissions = this.deps.state.data.permissions;
    for (const space of this.config.spaces) if (space.incognito) delete permissions[space.id];
    delete permissions[EPHEMERAL_INCOGNITO_SPACE_ID];
    for (const side of this.sides) delete permissions[side];
    // Mark it changed, or the store has nothing to write: the last thing you did before quitting
    // (the tab you switched to) must not depend on some other save being pending.
    this.deps.state.touch();
    this.deps.state.flush();
    for (const space of this.config.spaces) {
      if (space.incognito && this.engine.hasPartition(space.id)) await this.engine.wipePartition(space.id).catch(() => {});
    }
    if (this.engine.hasPartition(EPHEMERAL_INCOGNITO_SPACE_ID)) await this.engine.wipePartition(EPHEMERAL_INCOGNITO_SPACE_ID).catch(() => {});
    for (const side of this.sides) if (this.engine.hasPartition(side)) await this.engine.wipePartition(side).catch(() => {});
  }

  /* ---------- what the shell draws ---------- */

  private tip(item: Item): string {
    const now = this.now();
    const parts = [`${POLICY_LABELS[item.policy]} · set by ${item.policyFrom}`];
    const t = timesFor(item.policy, this.clock);
    if (item.policy !== 'always_awake') parts.push(`freezes after ${fmtMin(t.freeze)} hidden, sleeps after ${fmtMin(t.sleep)}${Number.isFinite(t.close) && item.kind === 'tab' ? `, closes after ${fmtMin(t.close)}` : ''}`);
    if (item.state !== 'blank') {
      const prot = protections(this.lifeTab(item), now, this.clock).map((p) => p.label);
      if (prot.length) parts.push(`kept awake: ${prot.join(', ')}`);
    }
    if (item.state === 'frozen') parts.push('frozen');
    if (item.state === 'sleeping') parts.push('sleeping');
    return parts.join('\n');
  }

  // What the appearance panel shows: the space or app it's editing, as it stands now.
  private lookView(): LookView | null {
    const t = this.lookTarget;
    if (!t) return null;
    if (t.kind === 'space') {
      if (!this.isSpaceAllowed(t.id)) return null;
      const s = spaceById(this.config, t.id);
      return s
        ? {
            kind: 'space',
            id: s.id,
            name: s.name,
            abbr: abbreviation(s.name),
            color: s.color,
            icon: this.resolveIconValue(s.icon),
            iconBackground: s.icon_background ?? null,
            favicon: null,
            template: null,
            usedIn: 0,
            privacyLockExempt: Boolean(s.privacy_lock_exempt),
          }
        : null;
    }
    if (t.kind === 'companion-app') {
      const idx = t.id.indexOf('|');
      const groupId = idx > 0 ? t.id.slice(0, idx) : '';
      const appId = idx > 0 ? t.id.slice(idx + 1) : '';
      const found = this.companionGroups().find((g) => g.group.id === groupId);
      const appDef = found?.group.apps.find((a) => a.id === appId);
      if (!found || !appDef || !this.isSpaceAllowed(found.space.id)) return null;
      const appSpace = this.companionAppSpace(found.space, found.group, appDef);
      if (!found.group.incognito && !this.isSpaceAllowed(appSpace.id)) return null;
      const item = this.items.get(companionItemId(found.space.id, appDef.id));
      const checkedLive = item && /^https?:\/\//i.test(item.url) ? validateAppUrl(item.url) : null;
      const currentUrl = checkedLive && 'url' in checkedLive ? checkedLive.url : null;
      return {
        kind: 'companion-app',
        id: t.id,
        groupId,
        appId,
        name: appDef.name,
        abbr: abbreviation(appDef.name),
        color: appSpace.color,
        icon: this.resolveIconValue(appDef.icon),
        iconBackground: null,
        favicon: item?.favicon ?? null,
        template: null,
        usedIn: 0,
        spaceName: found.group.incognito ? 'Incognito' : appSpace.name,
        incognito: Boolean(found.group.incognito),
        url: appDef.url,
        currentUrl,
        mode: appDef.mode,
        mediaIgnore: Boolean(appDef.media_ignore),
      };
    }
    const ref = this.appRef(t.id);
    if (ref && !this.isSpaceAllowed(ref.spaceId)) return null;
    const space = ref && spaceById(this.config, ref.spaceId);
    const app = space && this.appsOf(space).find((a) => a.def.id === ref.appId);
    if (!ref || !space || !app) return null;
    const liveItem = this.items.get(t.id);
    const favicon = liveItem?.favicon ?? this.spaces.get(space.id)?.icons.get(app.def.id) ?? null;
    const checkedLive = liveItem && /^https?:\/\//i.test(liveItem.url) ? validateAppUrl(liveItem.url) : null;
    const currentUrl = checkedLive && 'url' in checkedLive ? checkedLive.url : null;
    const appSites: AppSiteEntry[] = [];
    if (app.template) {
      for (const s of normalizeSites(app.def.sites ?? [])) appSites.push({ site: s, scope: 'template' });
      for (const s of normalizeSites(this.spaceAppSitesOf(space, app.def.id))) appSites.push({ site: s, scope: 'space' });
    } else {
      for (const s of normalizeSites(app.def.sites ?? [])) appSites.push({ site: s, scope: 'app' });
    }
    return {
      kind: 'app',
      id: t.id,
      name: app.def.name,
      abbr: abbreviation(app.def.name),
      color: space.color,
      icon: this.resolveIconValue(app.def.icon),
      iconBackground: null,
      favicon,
      template: app.template?.name ?? null,
      usedIn: app.template ? layoutOps.templateSpaces(this.config, app.template.id).length : 0,
      spaceName: space.name,
      incognito: Boolean(space.incognito),
      url: app.def.url,
      currentUrl,
      mode: app.def.mode,
      lifecycle: app.def.lifecycle ?? null,
      count: Boolean(app.def.count),
      countFrom: app.def.count_from ?? 'auto',
      mediaIgnore: Boolean(app.def.media_ignore),
      appSites,
    };
  }

  // The agent area: every agent in the config, each with the spaces it has something from and,
  // under each, what it holds. Drawn from the grants; none of it comes from an agent.
  private agentsView(): AgentView[] {
    const order = railOrder(this.config);
    const out: AgentView[] = [];
    for (const agent of this.agents.values()) {
      const id = agent.def.id;
      const remote = isRemoteAgent(agent.def);
      const itemView = (item: Item, grant: Grant): AgentItemView => {
        const app = item.kind === 'app' && !item.lentFrom ? grant.apps.find((a) => a.id === item.appId) : undefined;
        const space = spaceById(this.config, grant.space);
        const def = app && space ? this.appsOf(space).find((a) => a.def.id === app.id)?.def : undefined;
        return {
          id: item.id,
          grant: grant.id,
          kind: item.kind === 'app' ? 'app' : 'tab',
          // An app is called what the app bar calls it; a tab by its page.
          title: app?.name || item.title || hostOf(item.url) || 'New tab',
          favicon: item.favicon ?? (item.appId ? (this.spaces.get(item.spaceId)?.icons.get(item.appId) ?? null) : null),
          icon: this.resolveIconValue(def?.icon),
          state: item.state === 'blank' ? 'closed' : item.state,
          loading: item.loading,
          yours: item.controller === 'user',
          standing: grant.standing && grant.what.kind !== 'group',
          active: this.watch?.item === item.id,
        };
      };
      const ownGrant = this.grants.get(ownGrantId(id));
      const own = ownGrant ? this.members(ownGrant).map((i) => itemView(i, ownGrant)) : [];
      const spaces = new Map<string, AgentSpaceView>();
      for (const grant of this.grants.values()) {
        if (grant.agent !== id || grant.what.kind === 'own') continue;
        if (!this.isSpaceAllowed(grant.space)) continue;
        const s = spaceById(this.config, grant.space);
        if (!s) continue;
        let view = spaces.get(s.id);
        if (!view) {
          view = { id: s.id, name: s.name, color: s.color, abbr: abbreviation(s.name), icon: this.resolveIconValue(s.icon), iconBackground: s.icon_background ?? null, active: Boolean(this.watch && this.watch.agent === id && this.watch.space === s.id), items: [], groups: [] };
          spaces.set(s.id, view);
        }
        const items = this.members(grant).map((i) => itemView(i, grant));
        if (grant.what.kind === 'group') {
          const groupId = grant.what.group;
          view.groups.push({ grant: grant.id, id: groupId, name: this.grantLabel(grant), template: Boolean(this.config.templates?.some((t) => t.id === groupId)), standing: grant.standing, items });
        } else view.items.push(...items);
      }
      const connected = agent.links > 0;
      const paired = this.paired(id);
      const bar = this.barred(agent.def);
      const how = remote ? 'remote warp' : (agent.def.connect ?? ['mcp', 'cdp']).map((c) => c.toUpperCase()).join(' and ');
      const state = bar ? `Can't connect: ${bar.why}` : connected ? `Connected${agent.linkedAt ? ` since ${new Date(agent.linkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}` : remote && !paired ? 'Not paired yet' : 'Not connected';
      out.push({
        id,
        name: agent.def.name,
        color: agent.def.color ?? DEFAULT_AGENT_COLOR,
        abbr: abbreviation(agent.def.name),
        where: agentWhere(agent.def),
        remote,
        paired: remote ? paired : true,
        connected,
        barred: bar?.short ?? null,
        status: this.statusOf(agent),
        empty: spaces.size === 0 && own.length === 0,
        active: Boolean(this.watch && this.watch.agent === id && !this.watch.space && !this.watch.grant),
        tip: `${agent.def.name} · ${agentWhere(agent.def)}\nConnects over ${how}\n${state}`,
        own,
        spaces: [...spaces.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)),
      });
    }
    return out;
  }

  // The agent line. A pill's name, colour and dot are looked up here from the config; only its
  // text was the agent's, and that was cut to one plain line when it was posted.
  private lineView(): LineView {
    const posts = this.line
      .posts()
      .filter((p) => !p.space || this.isSpaceAllowed(p.space))
      .map((p) => {
        const agent = this.agents.get(p.agent);
        const space = p.space ? spaceById(this.config, p.space) : null;
        const opens = Boolean((p.item && this.items.get(p.item)?.grant) || (agent && hasOwnSpace(agent.def)));
        return { id: p.id, agent: p.agent, name: agent?.def.name ?? p.agent, color: agent?.def.color ?? DEFAULT_AGENT_COLOR, dot: space?.color ?? null, spaceName: space?.name ?? null, text: p.text, needsYou: p.needsYou, opens, at: p.at };
      });
    const holding = new Set([...this.grants.values()].filter((g) => g.what.kind !== 'own' || this.members(g).length > 0).map((g) => g.agent));
    const marks = [...this.agents.values()].filter((a) => a.links > 0 || holding.has(a.def.id)).map((a) => ({ id: a.def.id, name: a.def.name, color: a.def.color ?? DEFAULT_AGENT_COLOR, status: this.statusOf(a) }));
    return { posts, marks };
  }

  private watchView(): WatchView | null {
    const w = this.watch;
    const agent = w ? this.agents.get(w.agent) : null;
    if (!w || !agent) return null;
    if (w.space && !this.isSpaceAllowed(w.space)) return null;
    const item = w.item ? (this.items.get(w.item) ?? null) : null;
    const grant = item ? this.grantOf(item) : w.grant ? (this.grants.get(w.grant) ?? null) : null;
    const space = w.space ? spaceById(this.config, w.space) : null;
    const remote = isRemoteAgent(agent.def);
    const lent = Boolean(grant && grant.what.kind !== 'own');
    const banner = [remote ? 'Remote' : null, space ? space.name : `${agent.def.name}'s own tabs`, lent && grant ? MODE_LABELS[grant.mode] : null, lent && grant?.standing ? 'Standing' : null, remote ? agentWhere(agent.def) : null].filter(Boolean).join(' · ');
    return {
      agent: { id: agent.def.id, name: agent.def.name, color: agent.def.color ?? DEFAULT_AGENT_COLOR, where: agentWhere(agent.def) },
      space: space ? { id: space.id, name: space.name, color: space.color } : null,
      banner,
      tabs: this.watchStrip(w).map((i) => ({ id: i.id, title: i.title || hostOf(i.url) || 'New tab', favicon: i.favicon, active: i.id === w.item, yours: i.controller === 'user', loading: i.loading })),
      item: item?.id ?? null,
      controller: item?.controller ?? 'agent',
      mode: lent && grant ? grant.mode : null,
      remote,
      returnTo: item && lent ? (space?.name ?? this.spaceName(item.spaceId)) : null,
      canClose: Boolean(item && grant && (grant.what.kind === 'own' || item.lentFrom)),
      nudge: this.nudge,
    };
  }

  // What a sheet is about, if it is still there to lend: its space, and what to call it.
  private warpTarget(w: { what: 'tab' | 'app' | 'group'; id: string; space: string | null }): { space: SpaceDef; label: string } | null {
    if (w.what === 'tab') {
      const item = this.items.get(w.id);
      const space = item && item.kind === 'tab' && !item.side ? spaceById(this.config, item.spaceId) : undefined;
      return item && space ? { space, label: item.title || hostOf(item.url) || 'This tab' } : null;
    }
    if (w.what === 'app') {
      const ref = this.appRef(w.id);
      const space = ref ? spaceById(this.config, ref.spaceId) : undefined;
      const app = space && ref ? this.appsOf(space).find((a) => a.def.id === ref.appId) : undefined;
      return space && app ? { space, label: app.def.name } : null;
    }
    const space = spaceById(this.config, w.space ?? this.activeSpace ?? '');
    const name = this.config.templates?.find((t) => t.id === w.id && space?.templates?.includes(t.id))?.name ?? space?.app_groups?.find((g) => g.id === w.id)?.name;
    return space && name ? { space, label: `${name} (the whole group)` } : null;
  }

  // The sheet that asks before something is lent. What it starts with is what a warp with
  // nothing chosen would do: the agent's usual mode, and the sites the space or the page gives.
  private warpView(): WarpView | null {
    const w = this.warpAsk;
    const target = w ? this.warpTarget(w) : null;
    if (!w || !target || !this.agents.has(w.agent)) return null;
    const plan = this.warpDefaults(w.agent, w.what, w.id, target.space.id);
    return {
      what: w.what,
      id: w.id,
      space: { id: target.space.id, name: target.space.name, color: target.space.color },
      label: target.label,
      agents: [...this.agents.values()].map((a) => ({ id: a.def.id, name: a.def.name, color: a.def.color ?? DEFAULT_AGENT_COLOR, where: agentWhere(a.def), refused: a.def.id === w.agent ? plan.refused : this.warpDefaults(a.def.id, w.what, w.id, target.space.id).refused })),
      agent: w.agent,
      mode: plan.mode,
      sites: plan.sites?.join(', ') ?? '',
      remote: isRemoteAgent(this.agents.get(w.agent)!.def),
      standing: plan.standing,
      refused: plan.refused,
      barred: this.agentBarred(w.agent),
      focus: this.focusWarp,
    };
  }

  // Something the window should say, from outside the product logic: the listener for agents
  // on other machines closing itself, a shortcut another app holds.
  tell(text: string): void {
    this.notice = text;
    this.changed();
  }

  setOsDark(dark: boolean): void {
    const next = Boolean(dark);
    if (this.osDark === next) return;
    this.osDark = next;
    this.changed();
  }

  themePref(): ThemePref {
    return this.resolved.theme;
  }

  resolvedTheme(): ThemeName {
    return resolveTheme(this.resolved.theme, this.osDark);
  }

  private resolveIconValue(raw: string | undefined): string | null {
    if (!raw) return null;
    if (isImageIconRef(raw)) return this.deps.ui.resolveIcon?.(raw) ?? null;
    if (hasImageIconPrefix(raw)) return null;
    return raw;
  }

  // Starts opted-in counted apps in unopened/asleep spaces in background doze mode (30s after launch,
  // Settled Decision #2: D6 opt-in exception). Extensions stay unloaded until you switch to the space.
  warmCounted(): void {
    if (this.stopped || this.pressure) return;
    let warmed = 0;
    for (const space of this.config.spaces) {
      if (space.incognito) continue;
      const countedApps = this.appsOf(space).filter((a) => a.def.count && !a.needs);
      if (!countedApps.length) continue;
      const rt = this.spaces.get(space.id);
      if (!rt) continue;
      if (!rt.opened) {
        rt.partition = this.engine.partition(space.id, { wipeOnClose: Boolean(space.incognito), proxy: space.proxy });
        for (const [server, c] of this.certs.get(space.id) ?? []) this.engine.trustCertificate(rt.partition, server, c.fingerprint);
        rt.opened = true;
        rt.dozing = space.id !== this.activeSpace;
        if (!rt.dozing) void this.loadExtensions(rt);
        this.log('space', `warmed ${space.name} in background for counted apps${rt.dozing ? ' (dozing, no extensions)' : ''}`);
      } else if (rt.asleep) {
        rt.asleep = false;
        rt.dozing = space.id !== this.activeSpace;
      }
      for (const app of countedApps) {
        let item = this.items.get(rt.apps.get(app.def.id) ?? '');
        if (!item) {
          item = this.makeItem(space.id, 'app', app.def.id, { id: appItemId(space.id, app.def.id), title: app.def.name });
          rt.apps.set(app.def.id, item.id);
        }
        if (item.grant) continue;
        if (item.state === 'blank') {
          item.hiddenAt = this.now();
          this.load(item, app.url);
          warmed += 1;
        } else if (item.state === 'sleeping') {
          item.hiddenAt = this.now();
          void this.runOp(item, () => this.doWake(item!, 'warmed for status bar count'));
          warmed += 1;
        }
      }
    }
    if (warmed > 0) this.changed();
  }

  private persistItemCount(item: Item): void {
    if (item.kind !== 'app' || !item.appId) return;
    const space = spaceById(this.config, item.spaceId);
    const rt = this.spaces.get(item.spaceId);
    if (!space || !rt || space.incognito) return;
    const app = this.appOf(item)?.app;
    if (!app?.def.count) return;
    if (item.count.n !== null && item.count.n > 0) {
      rt.savedCounts.set(item.appId, { n: item.count.n, at: this.now() });
    } else {
      rt.savedCounts.delete(item.appId);
    }
  }

  private updateItemTitleCount(item: Item, title: string): void {
    if (item.kind !== 'app' || !item.appId || item.grant || item.countTainted) return;
    const app = this.appOf(item)?.app;
    if (!app?.def.count) return;
    const { next, changed } = applyTitleCount(item.count, title, app.def.count_from ?? 'auto');
    item.count = next;
    if (changed) this.persistItemCount(item);
  }

  private updateItemBadgeCount(item: Item, badge: number | null): void {
    if (item.kind !== 'app' || !item.appId || item.grant || item.countTainted) return;
    const app = this.appOf(item)?.app;
    if (!app?.def.count) return;
    const { next, changed } = applyBadgeCount(item.count, badge, app.def.count_from ?? 'auto');
    item.count = next;
    if (changed) {
      this.persistItemCount(item);
      this.changed();
    }
  }

  private updateItemNotified(item: Item): void {
    if (item.kind !== 'app' || !item.appId || item.grant || item.countTainted) return;
    const app = this.appOf(item)?.app;
    if (!app?.def.count) return;
    const { next, changed } = applyNotified(item.count, item.visible, app.def.count_from ?? 'auto');
    item.count = next;
    if (changed) {
      this.persistItemCount(item);
      this.changed();
    }
  }

  private clearItemNotified(item: Item): void {
    if (item.kind !== 'app' || !item.appId || item.grant) return;
    const app = this.appOf(item)?.app;
    if (!app?.def.count) return;
    const { next, changed } = clearNotifiedOnShow(item.count, app.def.count_from ?? 'auto');
    item.count = next;
    if (changed) {
      this.persistItemCount(item);
      this.changed();
    }
  }

  private orderedAppsOf(space: SpaceDef): ResolvedApp[] {
    const all = this.appsOf(space);
    const out: ResolvedApp[] = [];
    for (const id of layoutOps.barOrder(this.config, space)) {
      for (const a of all) {
        if (a.template?.id === id || a.group?.id === id) out.push(a);
      }
    }
    for (const a of all) {
      if (!a.template && !a.group) out.push(a);
    }
    return out;
  }

  private clearMediaSteadyTimer(item: Item): void {
    if (item.mediaSteadyTimer) {
      clearTimeout(item.mediaSteadyTimer);
      item.mediaSteadyTimer = null;
    }
  }

  private armMediaSteadyTimer(item: Item): void {
    if (this.stopped || item.media.wasSteady || item.mediaSteadyTimer) return;
    const view = item.view;
    if (!view || view.isDestroyed()) return;
    const since = item.media.playingSince;
    if (since === null || since === undefined) return;
    const remaining = Math.max(10, STEADY_MS - (this.now() - since) + 15);
    item.mediaSteadyTimer = setTimeout(() => {
      item.mediaSteadyTimer = null;
      if (this.stopped || item.view !== view || view.isDestroyed() || item.state !== 'awake') return;
      const stillPlaying = item.protect.audible || item.protect.media || item.media.report?.state === 'playing';
      if (!stillPlaying || item.media.playingSince === null || item.media.playingSince === undefined) return;
      if (this.now() - item.media.playingSince >= STEADY_MS) {
        item.media.wasSteady = true;
        this.changed();
      } else {
        this.armMediaSteadyTimer(item);
      }
    }, remaining);
    item.mediaSteadyTimer.unref?.();
  }

  private releaseSoloIf(itemId: string): void {
    if (this.mediaSolo === itemId) {
      this.mediaSolo = null;
      this.applyAllMute();
    }
  }

  private companionAppOf(item: Item): { group: CompanionGroupDef; app: CompanionAppDef; owner: SpaceDef } | null {
    if (item.kind !== 'companion' || !item.appId) return null;
    const found = this.companionOf(item);
    if (!found) return null;
    const app = found.group.apps.find((a) => a.id === item.appId);
    return app ? { group: found.group, app, owner: found.space } : null;
  }

  private isMediaIgnored(item: Item): boolean {
    if (item.kind === 'app') return Boolean(this.appOf(item)?.app.def.media_ignore);
    if (item.kind === 'companion') return Boolean(this.companionAppOf(item)?.app.media_ignore);
    return false;
  }

  // Read-only helper for menus.ts: identifies whether a MediaBar target is an App or Companion App
  // so the chevron menu can offer "Ignore <App> in Media Controls".
  mediaIgnoreTarget(
    itemId: string,
  ):
    | { kind: 'app'; id: string; name: string; template: boolean; ignored: boolean }
    | { kind: 'companion-app'; group: string; app: string; name: string; ignored: boolean }
    | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    if (item.kind === 'app') {
      const resolved = this.appOf(item)?.app;
      if (!resolved) return null;
      return {
        kind: 'app',
        id: item.id,
        name: resolved.def.name,
        template: Boolean(resolved.template),
        ignored: Boolean(resolved.def.media_ignore),
      };
    }
    if (item.kind === 'companion') {
      const comp = this.companionAppOf(item);
      if (!comp) return null;
      return {
        kind: 'companion-app',
        group: comp.group.id,
        app: comp.app.id,
        name: comp.app.name,
        ignored: Boolean(comp.app.media_ignore),
      };
    }
    return null;
  }

  private syncItemMedia(item: Item, wasPlaying: boolean): void {
    const now = this.now();
    const rep = item.media.report;
    const hasSession = Boolean(rep?.hasSession);
    const sessionPlaying = rep?.state === 'playing';
    item.protect.media = item.engineMediaPlaying || sessionPlaying;
    const nowPlaying = item.protect.audible || item.protect.media;
    if (!wasPlaying && nowPlaying) {
      item.media.startedAt = now;
      item.media.playingSince = now;
      item.media.pausedAt = null;
      if (hasSession && sessionPlaying) {
        item.media.wasSteady = true;
        this.clearMediaSteadyTimer(item);
      } else if (!item.media.wasSteady) {
        this.armMediaSteadyTimer(item);
      }
    } else if (wasPlaying && !nowPlaying) {
      this.clearMediaSteadyTimer(item);
      const since = item.media.playingSince;
      const reachedSteady = Boolean(
        item.media.wasSteady || hasSession || (since !== null && since !== undefined && now - since >= STEADY_MS),
      );
      item.media.playingSince = null;
      if (reachedSteady) {
        item.media.wasSteady = true;
        item.soundEndedAt = now;
        item.media.pausedAt = now;
      } else {
        // Transient non-MediaSession ping stopped before STEADY_MS: drop immediately (no ghost ding).
        item.media.wasSteady = false;
        item.media.pausedAt = null;
        item.soundEndedAt = null;
      }
    } else if (nowPlaying) {
      if (item.media.startedAt === null) item.media.startedAt = now;
      if (item.media.playingSince === null || item.media.playingSince === undefined) item.media.playingSince = now;
      item.media.pausedAt = null;
      if ((hasSession && sessionPlaying) || now - item.media.playingSince >= STEADY_MS) {
        item.media.wasSteady = true;
        this.clearMediaSteadyTimer(item);
      } else if (!item.media.wasSteady) {
        this.armMediaSteadyTimer(item);
      }
    } else if (!nowPlaying && rep?.state === 'paused' && item.media.pausedAt === null) {
      if (hasSession || item.media.wasSteady) {
        item.media.wasSteady = true;
        item.media.pausedAt = now;
        if (item.soundEndedAt === null) item.soundEndedAt = now;
      }
    } else if (!nowPlaying && rep?.state === 'none') {
      this.clearMediaSteadyTimer(item);
      item.media.playingSince = null;
      item.media.wasSteady = false;
      item.media.pausedAt = null;
    }
  }

  private effectiveItemMuted(item: Item): boolean {
    const spaceMuted = Boolean(this.spaces.get(item.spaceId)?.muted);
    const soloedOut = this.mediaSolo !== null && item.id !== this.mediaSolo;
    return effectiveMuted({ global: this.mediaMuted, space: spaceMuted, soloedOut }) || item.mediaBackstopMuted;
  }

  private applyItemMute(item: Item): void {
    if (item.view && !item.view.isDestroyed()) {
      this.engine.setMuted(item.view, this.effectiveItemMuted(item));
    }
  }

  private clearMediaBackstop(item: Item, opts?: { applyMute?: boolean }): void {
    if (item.mediaBackstopTimer) {
      clearTimeout(item.mediaBackstopTimer);
      item.mediaBackstopTimer = null;
    }
    const wasMuted = item.mediaBackstopMuted;
    item.mediaPauseEnforced = false;
    item.mediaBackstopMuted = false;
    if (opts?.applyMute && wasMuted) this.applyItemMute(item);
  }

  private armMediaBackstop(item: Item): void {
    if (!item.mediaTainted || !item.view || item.view.isDestroyed()) return;
    item.mediaPauseEnforced = true;
    if (item.mediaBackstopTimer) clearTimeout(item.mediaBackstopTimer);
    const view = item.view;
    item.mediaBackstopTimer = setTimeout(() => {
      item.mediaBackstopTimer = null;
      if (this.stopped || item.view !== view || view.isDestroyed()) return;
      if (!item.mediaTainted || !item.mediaPauseEnforced) return;
      if (this.engine.isAudible(view) || item.protect.audible) {
        item.mediaBackstopMuted = true;
        this.applyItemMute(item);
        this.changed();
      }
    }, this.mediaBackstopMs);
    item.mediaBackstopTimer.unref?.();
  }

  private sendMediaAction(item: Item, action: MediaAction): boolean {
    if (!item.view || item.view.isDestroyed() || item.error) return false;
    try {
      this.engine.mediaAction(item.view, action, item.mediaTainted ? { fallbackOnly: true } : undefined);
      return true;
    } catch {
      return false;
    }
  }

  // Lightweight signature for menus.ts so menu bar refreshes do not assemble the full ShellState.
  mediaMenuSignature(): [boolean, boolean, boolean, string | null, boolean, boolean] {
    const m = this.mediaView();
    const t = m.target ? (m.sources.find((s) => s.item === m.target) ?? null) : null;
    return [m.muted, m.solo, Boolean(t), t?.state ?? null, Boolean(t?.can.next), Boolean(t?.can.prev)];
  }

  private applyAllMute(): void {
    for (const item of this.items.values()) this.applyItemMute(item);
  }

  private mediaView(): ReturnType<typeof buildMediaView> {
    const now = this.now();
    const graceMs = this.resolved.graceMin * this.clock.minuteMs;
    if (this.mediaSolo) {
      const soloItem = this.items.get(this.mediaSolo);
      if (!soloItem || (soloItem.state !== 'awake' && soloItem.state !== 'frozen') || !soloItem.view || soloItem.view.isDestroyed() || this.isMediaIgnored(soloItem)) {
        this.mediaSolo = null;
        this.applyAllMute();
      }
    }
    const candidates: MediaCandidate[] = [];
    for (const item of this.items.values()) {
      if (item.state !== 'awake' && item.state !== 'frozen') continue;
      if (this.isMediaIgnored(item)) continue;
      if (!this.isSpaceAllowed(item.spaceId)) continue;
      const space = spaceById(this.config, item.spaceId);
      const rt = this.spaces.get(item.spaceId);
      if (!space || !rt) continue;
      const appInfo = item.kind === 'app' ? this.appOf(item)?.app : null;
      const compInfo = item.kind === 'companion' ? this.companionAppOf(item) : null;
      const appName = appInfo ? appInfo.def.name : compInfo ? compInfo.app.name : null;
      const icon = appInfo
        ? (this.resolveIconValue(appInfo.def.icon) ?? item.favicon ?? rt.icons.get(appInfo.def.id) ?? null)
        : compInfo
          ? (this.resolveIconValue(compInfo.app.icon) ?? item.favicon ?? null)
          : (item.favicon ?? null);
      candidates.push({
        item: item.id,
        space: space.id,
        spaceName: compInfo?.group.incognito ? 'Incognito' : space.name,
        color: space.color,
        app: appName,
        icon,
        pageTitle: item.title || hostOf(item.url) || '',
        audible: item.protect.audible,
        mediaPlaying: item.protect.media,
        media: item.media,
        soundEndedAt: item.soundEndedAt,
        lent: Boolean(item.grant),
        backstopMuted: item.mediaBackstopMuted,
      });
    }
    const view = buildMediaView({
      candidates,
      pinned: this.mediaPinned,
      activeSpace: this.activeSpace,
      now,
      graceMs,
      volume: this.mediaVolume,
      muted: this.mediaMuted,
      solo: this.mediaSolo !== null,
    });
    if (this.mediaPinned && !view.sources.some((s) => s.item === this.mediaPinned)) {
      this.mediaPinned = null;
    }
    return view;
  }

  private countsView(): CountView[] {
    const candidates: CountCandidate[] = [];
    for (const spaceId of railOrder(this.config)) {
      if (!this.isSpaceAllowed(spaceId)) continue;
      const space = spaceById(this.config, spaceId);
      const rt = this.spaces.get(spaceId);
      if (!space || !rt) continue;
      for (const a of this.orderedAppsOf(space)) {
        if (!a.def.count || a.needs) continue;
        const item = this.items.get(rt.apps.get(a.def.id) ?? '');
        const resolvedIcon = this.resolveIconValue(a.def.icon) ?? item?.favicon ?? rt.icons.get(a.def.id) ?? null;
        candidates.push({
          space: space.id,
          spaceName: space.name,
          app: a.def.id,
          name: a.def.name,
          icon: resolvedIcon,
          color: space.color,
          live: Boolean(item && item.state === 'awake' && !item.countTainted),
          liveCount: item?.count.n ?? null,
          saved: rt.savedCounts.get(a.def.id),
          lent: Boolean(item?.grant),
        });
      }
    }
    return buildCountViews(candidates);
  }

  private recordSpaceVisit(item: Item, url: string): void {
    if (!url || !/^https?:\/\//i.test(url) || item.grant || item.side || item.kind === 'companion' || ownerOfSpace(item.spaceId)) return;
    const space = spaceById(this.config, item.spaceId);
    if (!space || space.incognito) return;
    const rt = this.spaces.get(item.spaceId);
    if (!rt) return;
    const next = recordVisit(rt.history, url, this.now());
    if (next !== rt.history) {
      rt.history = next;
      rt.historyVersion += 1;
    }
  }

  private autocompleteView(space: SpaceDef | null, rt: SpaceRuntime | null): AutocompleteEntry[] {
    if (this.watch || !space || !rt || ownerOfSpace(space.id)) return [];
    const apps: string[] = [];
    for (const a of this.appsOf(space)) {
      if (a.needs) continue;
      if (a.url) apps.push(a.url);
      const itemId = rt.apps.get(a.def.id);
      const item = itemId ? this.items.get(itemId) : null;
      if (item && !item.grant) {
        const liveUrl = item.url || item.snapshot?.url || '';
        if (liveUrl) apps.push(liveUrl);
      }
    }
    const tabs: string[] = [];
    for (const id of rt.tabs) {
      const item = this.items.get(id);
      if (!item || item.grant || item.failedLoad) continue;
      const url = item.url || item.snapshot?.url || '';
      if (url) tabs.push(url);
    }
    const now = this.now();
    const hourBucket = Math.floor(now / 3_600_000);
    const key = `${space.id}\x1f${space.incognito ? 1 : 0}\x1f${rt.historyVersion}\x1f${hourBucket}\x1f${apps.join('\x1e')}\x1f${tabs.join('\x1e')}`;
    if (this.autocompleteCache?.key === key) return this.autocompleteCache.entries;
    const history = space.incognito ? [] : rt.history;
    const entries = autocompleteCandidates({ apps, tabs, history, now });
    this.autocompleteCache = { key, entries };
    return entries;
  }

  shellState(): ShellState {
    const now = this.now();
    const config = this.config;
    const locked = Boolean(this.privacyLock);
    const lastUsedMap = this.deps.state.data.spaceLastUsedAt;
    const templateNames = new Map((config.templates ?? []).map((t) => [t.id, t.name]));
    const railSpace = (id: string, groupWindowMs?: number): RailSpace | null => {
      if (!this.isSpaceAllowed(id)) return null;
      const s = spaceById(config, id);
      const rt = this.spaces.get(id);
      if (!s || !rt) return null;
      const audible = this.isSpaceAudible(id);
      const lent = this.isSpaceLent(id);
      const isGhost = isGhostedSpaceDef(s);
      const active = isGhost ? (this.cover === 'import-migrate' && this.importGhosted) : id === this.activeSpace;
      const lastUsedAt = lastUsedMap?.[id] ?? null;
      const inWorkingSet =
        groupWindowMs === undefined
          ? true
          : isSpaceInWorkingSet({ active, lent, audible, lastUsedAt, now, windowMs: groupWindowMs });
      return {
        id,
        name: s.name,
        color: s.color,
        abbr: abbreviation(s.name),
        icon: this.resolveIconValue(s.icon),
        iconBackground: s.icon_background ?? null,
        active,
        open: rt.opened,
        asleep: rt.asleep,
        audible,
        muted: rt.muted,
        incognito: Boolean(s.incognito),
        hideCompanion: Boolean(s.hide_companion),
        privacyLockExempt: Boolean(s.privacy_lock_exempt),
        tabs: rt.tabs.length,
        lent,
        inWorkingSet,
        lastUsedAt,
        ...(isGhost ? { ghostedExpiresAt: s.ghosted_expires_at ?? null, ghostedCount: ghostedSpaceItemCount(s) } : {}),
      };
    };
    const rawRail: RailItem[] = [];
    for (const e of config.rail) {
      if (isGroupEntry(e)) {
        const search = Boolean(e.group.search);
        const recentWindow = e.group.recent_window ?? DEFAULT_RECENT_WINDOW;
        const windowMs = search ? recentWindowMs(e.group.recent_window) : undefined;
        const spaces = e.spaces.map((id) => railSpace(id, windowMs)).filter((s): s is RailSpace => Boolean(s));
        // While Privacy Lock is active, omit groups with zero visible spaces so group names don't leak.
        if (locked && spaces.length === 0) continue;
        const templates = (e.group.templates ?? [])
          .filter((tid) => templateNames.has(tid))
          .map((tid) => ({ id: tid, name: templateNames.get(tid)! }));
        rawRail.push({
          kind: 'group',
          id: e.group.id,
          name: e.group.name,
          collapsed: Boolean(e.group.collapsed),
          pinned: Boolean(e.group.pinned),
          search,
          recentWindow,
          templates,
          spaces,
        });
      } else if (isSeparatorEntry(e)) {
        rawRail.push({ kind: 'separator', id: e.separator });
      } else if ('spaces' in e) {
        const spaces = e.spaces.map((id) => railSpace(id)).filter((s): s is RailSpace => Boolean(s));
        if (locked && spaces.length === 0) continue;
        rawRail.push({ kind: 'spaces', spaces });
      }
    }
    const rail: RailItem[] = locked
      ? rawRail.filter((item, idx, arr) => {
          if (item.kind !== 'separator') return true;
          if (idx === 0 || idx === arr.length - 1) return false;
          return arr[idx - 1]?.kind !== 'separator';
        })
      : rawRail;
    const ephemeralRt = this.spaces.get(EPHEMERAL_INCOGNITO_SPACE_ID);
    if (ephemeralRt && ephemeralRt.tabs.length > 0) {
      rail.push({
        kind: 'spaces',
        spaces: [
          {
            id: EPHEMERAL_INCOGNITO_SPACE_ID,
            name: 'Incognito',
            color: '#7b8794',
            abbr: 'IN',
            icon: 'mask',
            iconBackground: null,
            active: this.activeSpace === EPHEMERAL_INCOGNITO_SPACE_ID && !this.watch,
            open: true,
            asleep: false,
            audible: this.isSpaceAudible(EPHEMERAL_INCOGNITO_SPACE_ID),
            muted: ephemeralRt.muted,
            incognito: true,
            hideCompanion: false,
            privacyLockExempt: true,
            tabs: ephemeralRt.tabs.length,
          },
        ],
      });
    }
    const space =
      this.activeSpace && this.isSpaceAllowed(this.activeSpace)
        ? (spaceById(config, this.activeSpace) ?? (this.activeSpace === EPHEMERAL_INCOGNITO_SPACE_ID ? this.spaceDef(EPHEMERAL_INCOGNITO_SPACE_ID) : null))
        : null;
    const rt = space ? this.spaces.get(space.id) : null;
    const activeItem = this.wanted();
    const tabs: TabView[] = [];
    const groups: AppGroupView[] = [];
    if (space && rt) {
      for (const id of rt.tabs) {
        const item = this.items.get(id);
        if (!item) continue;
        let remaining: number | null = null;
        const t = timesFor(item.policy, this.clock);
        if (Number.isFinite(t.close) && item.state !== 'blank') remaining = item.hiddenAt === null ? 1 : Math.max(0, 1 - (now - item.hiddenAt) / (t.close * this.clock.minuteMs));
        tabs.push({ id, title: item.title || hostOf(item.url) || 'New tab', favicon: item.favicon, state: item.state, active: item === activeItem, loading: item.loading, audible: item.protect.audible, policy: item.policy, keepAwake: item.keepAwake, tip: this.tip(item), remaining, lent: this.lentMark(item) });
      }
      const toView = (a: ResolvedApp): AppView => {
        const item = this.items.get(rt.apps.get(a.def.id) ?? '');
        const policy = item?.policy ?? resolvePolicy({ url: a.url, app: { name: a.def.name, lifecycle: a.def.lifecycle }, group: a.group ? { name: a.group.name, lifecycle: a.group.lifecycle } : null, space: { name: space.name, apps: space.lifecycle?.apps, tabs: space.lifecycle?.tabs }, siteRules: config.site_rules ?? [], global: this.resolved.global }).policy;
        const mode = a.def.mode === 'return' ? 'Return' : 'Follow';
        return {
          id: appItemId(space.id, a.def.id),
          name: a.def.name,
          abbr: abbreviation(a.def.name),
          favicon: item?.favicon ?? rt.icons.get(a.def.id) ?? null,
          icon: this.resolveIconValue(a.def.icon),
          mode: a.def.mode,
          active: Boolean(item && item === activeItem),
          state: item?.state ?? 'blank',
          audible: Boolean(item?.protect.audible),
          policy,
          template: a.template?.name ?? null,
          needs: a.needs,
          tip: a.needs ? `${a.def.name} · needs ${a.needs}` : `${a.def.name} · ${mode} · ${POLICY_LABELS[policy]}${a.template ? `\nFrom the ${a.template.name} template; opens as ${space.name}` : ''}${item?.grant ? `\nWith ${this.agentName(this.grantOf(item)?.agent ?? '')}` : ''}`,
          count: Boolean(a.def.count),
          lent: this.lentMark(item),
        };
      };
      // A group that is lent whole keeps its place and outline, with the agent's mark.
      const groupMark = (groupId: string): LentMark | null => {
        const lent = this.lentGroup(space.id, groupId);
        const agent = lent ? this.agents.get(lent.agent) : null;
        return lent && agent ? { agent: lent.agent, name: agent.def.name, color: agent.def.color ?? DEFAULT_AGENT_COLOR, status: this.statusOf(agent), grant: lent.grant } : null;
      };
      const all = this.appsOf(space);
      const byId = new Map<string, AppGroupView>();
      for (const tid of space.templates ?? []) {
        const tpl = config.templates?.find((t) => t.id === tid);
        if (tpl) byId.set(tpl.id, { id: tpl.id, name: tpl.name, kind: 'template', template: true, lifecycle: null, apps: all.filter((a) => a.template?.id === tpl.id).map(toView), usedIn: layoutOps.templateSpaces(config, tpl.id).length, version: tpl.version ?? 1, lent: groupMark(tpl.id) });
      }
      for (const g of space.app_groups ?? []) byId.set(g.id, { id: g.id, name: g.name, kind: 'local', template: false, lifecycle: g.lifecycle ?? null, apps: all.filter((a) => a.group?.id === g.id).map(toView), lent: groupMark(g.id) });
      // Templates and local groups share one order on the app bar; loose apps come after.
      for (const id of layoutOps.barOrder(config, space)) {
        const g = byId.get(id);
        if (g) groups.push(g);
      }
      const loose = all.filter((a) => !a.template && !a.group).map(toView);
      if (loose.length) groups.push({ id: 'loose', name: '', kind: 'loose', template: false, lifecycle: null, apps: loose });
    }
    const app = activeItem ? this.appOf(activeItem) : null;
    const panel = this.panel;
    const hidden = this.companionHidden();
    const companions: CompanionButton[] = this.companionGroups()
      .filter((g) => g.group.apps.length > 0 && !hidden && this.isSpaceAllowed(g.space.id))
      .filter((g) => g.group.incognito || g.group.apps.some((a) => this.isSpaceAllowed(this.companionAppSpace(g.space, g.group, a).id)))
      .map(({ space: owner, group }) => ({
        id: group.id,
        name: group.name,
        abbr: abbreviation(group.name),
        color: owner.color,
        spaceName: owner.name,
        open: panel.open === group.id,
        incognito: Boolean(group.incognito),
        linksLeft: group.links === 'left',
      }));
    let companion: CompanionView | null = null;
    const openGroup = panel.open && !hidden ? this.companionGroups().find((g) => g.group.id === panel.open && this.isSpaceAllowed(g.space.id)) : null;
    if (openGroup) {
      const beside = this.companionItem();
      const visibleApps = openGroup.group.apps.filter((a) => openGroup.group.incognito || this.isSpaceAllowed(this.companionAppSpace(openGroup.space, openGroup.group, a).id));
      const appViews = visibleApps.map((a) => {
        const id = companionItemId(openGroup.space.id, a.id);
        const appSpace = this.companionAppSpace(openGroup.space, openGroup.group, a);
        return {
          id,
          appId: a.id,
          name: a.name,
          abbr: abbreviation(a.name),
          favicon: this.items.get(id)?.favicon ?? null,
          icon: this.resolveIconValue(a.icon),
          active: beside?.id === id,
          spaceId: appSpace.id,
          spaceName: appSpace.name,
          color: appSpace.color,
        };
      });
      if (appViews.length > 0) {
        const activeApp = appViews.find((a) => a.active) ?? appViews[0];
        const distinctSpaces = new Set(appViews.map((a) => a.spaceId));
        companion = {
          groupId: openGroup.group.id,
          name: openGroup.group.name,
          spaceName: activeApp?.spaceName ?? openGroup.space.name,
          color: activeApp?.color ?? openGroup.space.color,
          multiSpace: !openGroup.group.incognito && distinctSpaces.size > 1,
          pinned: panel.pinned,
          width: panel.width,
          linksLeft: openGroup.group.links === 'left',
          incognito: Boolean(openGroup.group.incognito),
          apps: appViews,
          title: beside?.title ?? '',
          loading: Boolean(beside?.loading),
          error: beside?.error ?? null,
        };
      }
    }
    return {
      build: this.deps.build,
      theme: this.resolvedTheme(),
      railMode: this.deps.state.data.railMode,
      rail,
      space: space ? { id: space.id, name: space.name, color: space.color, icon: this.resolveIconValue(space.icon), iconBackground: space.icon_background ?? null, incognito: Boolean(space.incognito) } : null,
      groups,
      tabs,
      active: activeItem
        ? {
            id: activeItem.id,
            kind: activeItem.kind === 'app' ? 'app' : 'tab',
            url: activeItem.url,
            title: activeItem.title,
            canGoBack: activeItem.nav.canGoBack,
            canGoForward: activeItem.nav.canGoForward,
            loading: activeItem.loading,
            state: activeItem.state,
            error: activeItem.error,
            certificate: this.certificateView(activeItem),
            unverified: Boolean(activeItem.view && !activeItem.view.isDestroyed() && !activeItem.error && this.engine.unverified(activeItem.view)),
            chip: app ? `${app.app.def.mode === 'return' ? 'Return' : 'Follow'} app` : null,
            template: app?.app.template ? { name: app.app.template.name, usedIn: layoutOps.templateSpaces(config, app.app.template.id).length, version: config.templates?.find((t) => t.id === app.app.template!.id)?.version ?? 1 } : null,
          }
        : null,
      // No extension buttons over the agent area: the page showing there is in an agent's
      // hands, and a password manager's button must never act on it.
      actions: space && rt?.opened && !this.watch ? this.engine.actions(space.id, this.activeView()) : [],
      companions,
      companion,
      agents: this.agentsView(),
      mcp: { on: this.mcpNow.on, listenOn: [...this.mcpNow.listenOn] },
      media: this.mediaView(),
      counts: this.countsView(),
      line: this.lineView(),
      sitePrompts: this.sitePromptsView(),
      watch: this.watchView(),
      warp: this.warpView(),
      switcher: this.cover === 'switcher' ? this.switcherEntries() : null,
      region: this.cover === 'region' && this.regionShot ? `data:image/png;base64,${Buffer.from(this.regionShot.png).toString('base64')}` : null,
      markup: this.cover === 'markup' && this.markupShot ? `${PNG_PREFIX}${Buffer.from(this.markupShot.png).toString('base64')}` : null,
      look: this.cover === 'look' ? this.lookView() : null,
      importMigrate: this.cover === 'import-migrate' ? { open: true, ghosted: this.importGhosted, revision: this.importRevision } : null,
      linkPicker: this.linkPickerView(),
      settings: this.settingsView(),
      privacyLock: this.privacyLockView(),
      arranging: this.arranging,
      canMarkUp: Boolean(this.lastCapture && space && path.dirname(this.lastCapture) === path.resolve(this.capturesDir(space)) && this.notice !== null && this.notice === this.noticeCapture),
      canOpenDownload: Boolean(this.notice && this.noticeDownload?.text === this.notice && this.downloadFor(undefined)?.state === 'completed'),
      downloads: this.downloadsSummary(),
      signIn: this.signInView(),
      find: this.finding && this.finding.itemId === activeItem?.id ? { text: this.finding.text, current: this.finding.current, total: this.finding.total, focus: this.focusFind } : null,
      closed: locked ? this.closed.filter((c) => this.isSpaceAllowed(c.spaceId)).length : this.closed.length,
      configProblem: this.deps.config.blockedBy,
      notice: this.notice,
      focusAddress: this.focusAddress,
      focusShell: this.focusShell,
      autocomplete: this.autocompleteView(space ?? null, rt ?? null),
      statusUrl: this.statusUrl,
      colors: layoutOps.SPACE_COLORS,
    };
  }
}

// A PNG's size in pixels, from its header.
function pngSize(png: Uint8Array): { width: number; height: number } | null {
  if (png.length < 24 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

// The name of the throwaway identity an incognito companion group lives in.
export function sideKey(spaceId: string, groupId: string): string {
  return `${spaceId}.cg.${groupId}`;
}

export function companionItemId(spaceId: string, appId: string): string {
  return `comp:${spaceId}:${appId}`;
}

export function appItemId(spaceId: string, appId: string): string {
  return `app:${spaceId}:${appId}`;
}
