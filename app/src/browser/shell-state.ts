// What the shell UI is told to draw, and the commands it may send back. Pure types plus the
// command check, shared by the product logic, the Electron host and the shell UI.
// No Electron, no Node.

import type { ActionState, Rect } from '../engine/engine.ts';
import type { AutocompleteEntry } from '../core/autocomplete.ts';
import type { ListenNetwork } from '../core/listen.ts';
import type { CountFrom } from '../core/counts.ts';
import type { AgentMode, AppMode, PolicyName } from '../core/types.ts';
import { AGENT_MODES, POLICY_NAMES } from '../core/types.ts';
import { THEME_PREFS, type ThemeName, type ThemePref } from '../core/theme.ts';
import { MEDIA_ACTIONS, type MediaAction } from '../core/media.ts';
import type { AgentStatus } from './agents.ts';

export type BuildInfo = { version: string; commit: string; builtAt: string; channel: string; engine?: string };

export type ItemState = 'blank' | 'awake' | 'frozen' | 'sleeping';

export type RailSpace = {
  id: string;
  name: string;
  color: string;
  abbr: string;
  // The icon chosen for the space, in place of its initials: a built-in icon's name, or short text.
  icon: string | null;
  // The colour chosen for behind it. Null: the usual light tile.
  iconBackground: string | null;
  active: boolean;
  // Opened this session: its partition and extensions exist. An unopened space costs nothing.
  open: boolean;
  // Left alone long enough that its tabs are asleep and its extensions stopped.
  asleep: boolean;
  audible: boolean;
  muted: boolean;
  incognito: boolean;
  hideCompanion: boolean;
  privacyLockExempt: boolean;
  tabs: number;
  // Runtime working-set flags for Searchable Groups (computed authoritatively in main process).
  lent?: boolean;
  inWorkingSet?: boolean;
  lastUsedAt?: number | null;
  // Set on the temporary 30-day Ghosted holding Space created by Import & Migrate.
  ghostedExpiresAt?: string | null;
  ghostedCount?: number;
};

export type RailGroupTemplateRef = { id: string; name: string };

export type RailItem =
  | {
      kind: 'group';
      id: string;
      name: string;
      collapsed: boolean;
      pinned?: boolean;
      search?: boolean;
      recentWindow?: string;
      templates?: RailGroupTemplateRef[];
      spaces: RailSpace[];
    }
  | { kind: 'separator'; id: string }
  | { kind: 'spaces'; spaces: RailSpace[] };

export const COMPANION_MIN = 280;
export const COMPANION_MAX = 720;

// The mark on something that's lent: which agent has it, in the agent's own name and colour
// from the config.
export type LentMark = { agent: string; name: string; color: string; status: AgentStatus; grant: string };

export type TabView = {
  id: string;
  title: string;
  favicon: string | null;
  state: ItemState;
  active: boolean;
  loading: boolean;
  audible: boolean;
  policy: PolicyName;
  keepAwake: boolean;
  // Hover text: the policy, the rule that set it, and what's keeping the tab awake.
  tip: string;
  // Ephemeral tabs: how much of their time is left, 0–1. Null for other tabs.
  remaining: number | null;
  // Lent to an agent: the tab is drawn as a placeholder ("With Claude") in its own slot.
  lent: LentMark | null;
};

export type AppView = {
  id: string;
  name: string;
  abbr: string;
  // The site's own icon: from the page when it's open, else the one it had when last seen.
  favicon: string | null;
  // The icon chosen for the app, in place of the site's: a built-in icon's name, or short text.
  icon: string | null;
  mode: AppMode;
  active: boolean;
  state: ItemState;
  audible: boolean;
  policy: PolicyName;
  // From a template group: read-only in this space.
  template: string | null;
  // A template variable this space hasn't set, e.g. "tenant.domain". The app can't open until it has.
  needs: string | null;
  tip: string;
  // Opted in to the global status bar count strip.
  count: boolean;
  // Lent to an agent, by itself or with its group: drawn dimmed, with the agent's mark.
  lent: LentMark | null;
};

// One chip in the global status bar (.tools): never includes page title text.
export type MediaSourceView = {
  item: string;
  space: string;
  spaceName: string;
  color: string;
  app: string | null;
  icon: string | null;
  title: string;
  artist: string;
  state: 'playing' | 'paused';
  can: { prev: boolean; next: boolean; seek: boolean };
  lent: boolean;
};

export type MediaView = {
  sources: MediaSourceView[];
  target: string | null;
  volume: number;
  muted: boolean;
  solo: boolean;
};

export type CountView = {
  space: string;
  spaceName: string;
  app: string;
  name: string;
  icon: string | null;
  color: string;
  n: number | null;
  stale: boolean;
  lent: boolean;
};

// A cluster on the app bar: a template placement (read-only here), a local group, or the loose
// apps (kind 'loose', no name).
export type AppGroupView = {
  id: string;
  name: string;
  kind: 'template' | 'local' | 'loose';
  template: boolean;
  lifecycle: PolicyName | null;
  apps: AppView[];
  // A template: how many spaces it's placed in, and how many times it has been changed.
  usedIn?: number;
  version?: number;
  // The whole group is lent: it keeps its place and outline, dimmed, with the agent's mark.
  lent?: LentMark | null;
};

/* ---------- the agent area, the agent line and watching ---------- */

// One thing under an agent: a tab or an app it holds, or an app of a lent group.
export type AgentItemView = {
  // The item's id. For an app that isn't open, the id it will have.
  id: string;
  grant: string;
  kind: 'tab' | 'app';
  title: string;
  favicon: string | null;
  icon: string | null;
  // 'closed': an app of what's lent that isn't open. The agent can open it.
  state: ItemState | 'closed';
  loading: boolean;
  // You have taken control of it.
  yours: boolean;
  // A standing grant of its own (an app the space opts in to an agent keeping): it stays lent,
  // with nobody at the Mac too, until you return it. For an app of a lent group the group says.
  standing: boolean;
  // It's the page being watched.
  active: boolean;
};

// A lent app group under an agent: its apps, and Return All for the whole of it. `standing`: a
// standing grant, which stays lent until you return it.
export type AgentGroupView = { grant: string; id: string; name: string; template: boolean; standing: boolean; items: AgentItemView[] };

// A space an agent has something from, with that space's own tile.
export type AgentSpaceView = {
  id: string;
  name: string;
  color: string;
  abbr: string;
  icon: string | null;
  iconBackground: string | null;
  // Being watched as a whole.
  active: boolean;
  items: AgentItemView[];
  groups: AgentGroupView[];
};

export type AgentView = {
  id: string;
  name: string;
  color: string;
  abbr: string;
  // What identifies it: "on this Mac", or the machine it connects from.
  where: string;
  remote: boolean;
  // A remote agent that has been paired. One that hasn't can't be lent anything.
  paired: boolean;
  // It has a connection open now.
  connected: boolean;
  // It can't connect as MCP is set (off, or not listening where the agent is): a few words.
  barred: string | null;
  status: AgentStatus;
  // Nothing under it: drawn dimmed, and still there to drag something onto.
  empty: boolean;
  // Its own tabs are being watched.
  active: boolean;
  tip: string;
  // Its own tabs, in its own space and identity.
  own: AgentItemView[];
  spaces: AgentSpaceView[];
};

// A pill on the agent line. Every part but `text` is Bulkhead's; `text` is the agent's, already
// cut to one plain line.
export type LinePostView = {
  id: string;
  agent: string;
  name: string;
  color: string;
  // The dot of the space the post is about. Null: no dot.
  dot: string | null;
  spaceName: string | null;
  text: string;
  needsYou: boolean;
  // Clicking it leads somewhere: the tab it's about, or the agent's own tabs.
  opens: boolean;
  at: number;
};

export type LineView = {
  // Newest first.
  posts: LinePostView[];
  // With nothing new: a small mark for each agent that is connected or holds something.
  marks: { id: string; name: string; color: string; status: AgentStatus }[];
};

// A site-fence allow prompt drawn directly under the agent line, in every space.
// Carries hostname/site only (never full URL, path, query, or headers).
export type SitePromptView = {
  grant: string;
  agent: string;
  agentName: string;
  color: string;
  space: string;
  spaceName: string;
  spaceColor: string;
  item: string;
  title: string;
  site: string;
  types: string[];
  status: 'pending' | 'policy_blocked';
  // Strictly true only when the lent item is a promoted App (AppDef); never for generic tabs.
  canRemember: boolean;
  at: number;
};

// What is being watched in the agent area, in place of your own space's page.
export type WatchView = {
  agent: { id: string; name: string; color: string; where: string };
  // Whose it is. Null: the agent's own tabs.
  space: { id: string; name: string; color: string } | null;
  // "Remote · Contoso · Interactive · remote host"; a standing grant says so after its mode.
  banner: string;
  // The pages in what's being watched, to move between.
  tabs: { id: string; title: string; favicon: string | null; active: boolean; yours: boolean; loading: boolean }[];
  item: string | null;
  // Who may drive the page showing. While it's the agent, your clicks and keys don't reach it.
  controller: 'user' | 'agent';
  mode: AgentMode | null;
  remote: boolean;
  // Where Return sends the page showing. Null for an agent's own tab, which has nowhere to go.
  returnTo: string | null;
  // The page showing is the agent's own, or one it opened: it can be closed from here.
  canClose: boolean;
  // Goes up by one each time you click or type on a page the agent is driving.
  nudge: number;
};

// The sheet that asks before anything is lent: to which agent, how much it may do with it,
// where it may go, and what you ask of it. Nothing is lent until you say so there.
export type WarpView = {
  what: 'tab' | 'app' | 'group';
  id: string;
  // The space it belongs to, and goes back to.
  space: { id: string; name: string; color: string };
  // What would be lent, in words: a tab's title, an app's or a group's name.
  label: string;
  // Every agent in the config. `refused` says why this can't go to that one.
  agents: { id: string; name: string; color: string; where: string; refused: string | null }[];
  agent: string;
  // What the sheet starts with, from the agent and the space's policy.
  mode: AgentMode;
  // The sites it would be held to, to edit. Empty: anywhere on the web (an agent on this Mac,
  // in a space that sets no list).
  sites: string;
  // An agent on another machine: it is always held to a list of sites.
  remote: boolean;
  // The space opts in to this agent having this with nobody at the Mac. Lent no wider than
  // that, it stays lent until you return it.
  standing: boolean;
  // Why it can't be lent to the agent chosen, as things stand.
  refused: string | null;
  // The agent chosen can't connect as MCP is set. It can still be lent to; said before it is.
  barred: string | null;
  // Goes up by one each time the sheet should take the cursor.
  focus: number;
};

// A companion group in the right-hand rail: it belongs to one space (or mixes apps from several
// spaces, each keeping its originating space's credentials) and is shown beside any.
export type CompanionButton = {
  id: string;
  name: string;
  abbr: string;
  color: string;
  spaceName: string;
  open: boolean;
  incognito: boolean;
  linksLeft: boolean;
};

export type CompanionAppView = {
  id: string;
  appId: string;
  name: string;
  abbr: string;
  favicon: string | null;
  icon: string | null;
  active: boolean;
  spaceId: string;
  spaceName: string;
  color: string;
};

// The companion panel when it's open. Each app keeps its own originating space's identity.
export type CompanionView = {
  groupId: string;
  name: string;
  // Active companion app's space identity (or owning space when none is active).
  spaceName: string;
  color: string;
  // True when a non-incognito companion group combines apps from multiple spaces.
  multiSpace: boolean;
  pinned: boolean;
  width: number;
  // Links to other sites open in the space you're working in.
  linksLeft: boolean;
  // An incognito group: its own throwaway identity, wiped when the panel closes.
  incognito: boolean;
  apps: CompanionAppView[];
  title: string;
  loading: boolean;
  error: string | null;
};

// One thing the quick switcher can go to: a space, an app, or an open tab anywhere.
export type SwitcherEntry = { kind: 'space' | 'app' | 'tab'; id: string; title: string; detail: string; color: string; spaceName: string; icon?: string | null; iconBackground?: string | null };

// What the appearance panel is editing: a space's colour and icon, or an app's icon.
export type AppSiteEntry = {
  site: string;
  // 'app': space-local AppDef.sites; 'template': shared template AppDef.sites; 'space': per-space override (SpaceDef.app_sites).
  scope: 'app' | 'template' | 'space';
};

export type LookView = {
  kind: 'space' | 'app' | 'companion-app';
  id: string;
  name: string;
  abbr: string;
  color: string;
  icon: string | null;
  // A space's: the colour behind its icon, or null for the usual light tile.
  iconBackground: string | null;
  favicon: string | null;
  // An app from a template: the template's name and how many spaces a change reaches.
  template: string | null;
  usedIn: number;
  // A space's: whether it remains visible when Privacy Lock hides other spaces.
  privacyLockExempt?: boolean;
  // For promoted Apps & Companion Apps: identity, exact home URL, live URL, mode, lifecycle, count, and remembered agent sites.
  spaceName?: string | null;
  incognito?: boolean;
  url?: string;
  currentUrl?: string | null;
  mode?: AppMode;
  lifecycle?: PolicyName | null;
  count?: boolean;
  countFrom?: CountFrom;
  mediaIgnore?: boolean;
  groupId?: string;
  appId?: string;
  appSites?: AppSiteEntry[];
};

// A page that was refused because its server's certificate can't be checked.
export type CertificateView = {
  // The server, as the connection knows it: "fw.example:8443".
  server: string;
  // What is wrong, to finish the sentence "Its certificate …".
  problem: string;
  issuedTo: string;
  issuedBy: string;
  expires: string;
  fingerprint: string;
  // The refusal may be set aside for this server ("Open Anyway"). When it may not, `closed` says why.
  canOpen: boolean;
  closed: string | null;
  // An exception was made for this server before, on a different certificate from this one.
  changed: boolean;
};

export type ActiveView = {
  id: string;
  kind: 'tab' | 'app';
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  state: ItemState;
  // A page that failed to load or whose renderer died; shown in place of the page.
  error: string | null;
  // That failure was a certificate that can't be checked: what was wrong, and whether to offer
  // "Open Anyway".
  certificate: CertificateView | null;
  // The page showing was opened anyway, on a certificate that can't be checked.
  unverified: boolean;
  // What kind of app is in front: "Return app" or "Follow app". Null for a tab.
  chip: string | null;
  // The app in front comes from a template: which, how many spaces it's in, and its version. The
  // address row shows the template mark for it, not the word.
  template: { name: string; usedIn: number; version: number } | null;
};

export type OnePasswordLockStatus = 'locked' | 'already_locked' | 'manual' | 'none';

export type PrivacyLockView = {
  active: true;
  // Number of non-exempt spaces currently concealed.
  hiddenCount: number;
  // Space explicitly kept visible when engaging "Keep Current Space", if any.
  keptSpaceId: string | null;
  // Honest 1Password lock status: only 'locked'/'already_locked' when actually confirmed.
  onePassword: OnePasswordLockStatus;
  onePasswordDetail: string;
};

export type ImportMigrateView = {
  open: true;
  ghosted: boolean;
  revision: number;
};

export type LinkPickerSpaceView = {
  id: string;
  name: string;
  color: string;
  abbr: string;
  icon: string | null;
  iconBackground: string | null;
  active: boolean;
  incognito: boolean;
};

export type LinkPickerView = {
  id: string;
  url: string;
  host: string;
  queueLength: number;
  lockedRuleSuppressed: boolean;
  lockedRuleProtected: boolean;
  sharedSignInHost: boolean;
  bypassedRule: boolean;
  privacyLocked: boolean;
  spaces: LinkPickerSpaceView[];
};

export type LinkRuleView = {
  host: string;
  spaceId: string;
  spaceName: string | null;
  spaceColor: string | null;
  stale: boolean;
};

export type SettingsView = {
  open: true;
  privacyLocked: boolean;
  hiddenRuleCount: number;
  notice: string | null;
  rules: LinkRuleView[];
  spaces: { id: string; name: string; color: string }[];
};

export type ShellState = {
  build: BuildInfo;
  theme: ThemeName;
  railMode: 'list' | 'tiles';
  rail: RailItem[];
  space: { id: string; name: string; color: string; icon: string | null; iconBackground: string | null; incognito: boolean } | null;
  groups: AppGroupView[];
  tabs: TabView[];
  active: ActiveView | null;
  actions: ActionState[];
  companions: CompanionButton[];
  companion: CompanionView | null;
  // The agent area: every agent in the config, always drawn last in the rail.
  agents: AgentView[];
  // MCP as it is set: whether agents can connect at all, and the networks it listens on.
  mcp: { on: boolean; listenOn: ListenNetwork[] };
  // Always-present media hub state shown at the left of .tools .
  media: MediaView;
  // Opt-in app alert/unread counts shown at the left of .tools (D18). Never carries page titles.
  counts: CountView[];
  // The agent line, top right under the toolbar's icons. Always there.
  line: LineView;
  // Active site-fence permission prompts anchored directly under the agent line.
  sitePrompts: SitePromptView[];
  // The page showing is in the agent area, not in your own space.
  watch: WatchView | null;
  // The sheet that asks before something is lent, while it's open.
  warp: WarpView | null;
  // The quick switcher's list, while it's open.
  switcher: SwitcherEntry[] | null;
  // A picture of the page to drag a region on, while one is being chosen.
  region: string | null;
  // A screenshot being marked up (arrow, box, blur), while it is.
  markup: string | null;
  // The appearance panel, while it's open.
  look: LookView | null;
  // The Import & Migrate sandbox stage, while it's open.
  importMigrate: ImportMigrateView | null;
  // The Space Picker for incoming external links, while it's open.
  linkPicker: LinkPickerView | null;
  // The Settings panel (Default Browser & External Link Rules), while it's open.
  settings: SettingsView | null;
  // Privacy Lock (screen-share & remote-support safe mode), while engaged.
  privacyLock: PrivacyLockView | null;
  // Rearranging is on: spaces, groups and apps can be dragged. Off, nothing in the layout moves.
  arranging: boolean;
  // The notice is about the last screenshot: it offers to copy it again and to mark it up.
  canMarkUp: boolean;
  // The notice is about a download that has finished: it offers to open it and to show it.
  canOpenDownload: boolean;
  // This session's downloads: how many there have been, how many are still coming in, and how far
  // along those are together (0–1; null when a server didn't say how big). Null before the first.
  downloads: { count: number; active: number; progress: number | null } | null;
  // A server is asking for a user name and password for the page in front (or, with `panel`, the
  // one in the companion panel). `host` is who is asking, as the connection knows it; `realm` is
  // the server's own words. `retry`: it asked again after being given one.
  signIn: { host: string; realm: string; proxy: boolean; insecure: boolean; retry: boolean; panel: boolean } | null;
  // Find in page, while its bar is open: what is being looked for, and which match of how many
  // is marked. `focus` goes up by one each time the bar should take the cursor.
  find: { text: string; current: number; total: number; focus: number } | null;
  closed: number;
  // Why the config file isn't being saved, when it isn't.
  configProblem: string | null;
  notice: string | null;
  // Goes up by one each time the shell should put the cursor in the address bar.
  focusAddress: number;
  // Goes up by one each time the shell itself needs the keyboard (the switcher, a region).
  focusShell: number;
  // Strictly local inline address-bar autocomplete candidates for the active Space only
  // (never cross-Space, empty during Watch Mode).
  autocomplete: AutocompleteEntry[];
  statusUrl: string;
  colors: string[];
};

export type Command =
  | { type: 'select-space'; id: string }
  | { type: 'cycle-space'; delta: number }
  | { type: 'select-item'; id: string }
  | { type: 'open-app'; id: string }
  | { type: 'new-tab'; url?: string }
  | { type: 'close-item'; id?: string }
  | { type: 'close-tabs-right'; id: string }
  | { type: 'close-all-tabs'; id?: string; space?: string }
  | { type: 'navigate'; input: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' }
  | { type: 'stop' }
  | { type: 'home' }
  | { type: 'cycle-tab'; delta: number }
  | { type: 'tab-index'; index: number }
  | { type: 'reopen-closed' }
  | { type: 'focus-address' }
  | { type: 'focus-page' }
  | { type: 'add-space'; name: string; color?: string; group?: string }
  | { type: 'rename-space'; id: string; name: string }
  | { type: 'recolor-space'; id: string; color: string }
  | { type: 'set-space-icon'; id: string; icon?: string }
  // The colour behind a space's icon. Without one, the usual light tile.
  | { type: 'set-space-icon-background'; id: string; color?: string }
  | { type: 'remove-space'; id: string }
  // `before` is a space, or a separator (the space goes loose, just above the line).
  | { type: 'move-space'; id: string; before?: string; group?: string }
  // A rail group or a separator: before a group, a separator or a space, or to the end.
  | { type: 'move-rail'; id: string; before?: string }
  | { type: 'set-space-lifecycle'; id: string; kind: 'tabs' | 'apps'; policy?: PolicyName }
  | { type: 'set-space-incognito'; id: string; on: boolean }
  | { type: 'set-space-companion'; id: string; hidden: boolean }
  | { type: 'set-space-privacy-exempt'; id: string; exempt: boolean }
  | { type: 'privacy-lock'; keepCurrent?: boolean }
  | { type: 'privacy-unlock' }
  | { type: 'mute-space'; id: string; muted?: boolean }
  | { type: 'close-space'; id: string }
  | { type: 'add-group'; name: string }
  | { type: 'rename-group'; id: string; name: string }
  | { type: 'toggle-group'; id: string }
  | { type: 'set-group-pinned'; id: string; pinned: boolean }
  | { type: 'set-group-search'; id: string; search: boolean }
  | { type: 'set-group-template'; id: string; template: string; on: boolean }
  | { type: 'remove-group'; id: string }
  | { type: 'add-separator' }
  | { type: 'remove-separator'; id: string }
  | { type: 'move-tab'; id: string; before?: string }
  | { type: 'rail-mode'; mode: 'list' | 'tiles' }
  | { type: 'set-theme'; theme: ThemePref }
  | { type: 'pick-icon'; kind: 'space' | 'app' | 'companion-app'; id: string; template?: boolean }
  | { type: 'open-count'; space: string; app: string }
  | { type: 'set-count'; app: string; on: boolean; template?: boolean }
  | { type: 'set-app-count-from'; app: string; from: CountFrom; template?: boolean }
  | { type: 'media'; action: 'toggle' | MediaAction; item?: string }
  | { type: 'media-target'; item: string }
  | { type: 'media-solo'; on?: boolean }
  | { type: 'set-app-media-ignore'; app: string; ignore: boolean; template?: boolean }
  | { type: 'set-companion-app-media-ignore'; group: string; app: string; ignore: boolean }
  | { type: 'volume'; value: number }
  | { type: 'mute-all'; muted?: boolean }
  | { type: 'silence' }
  | { type: 'media-pause-all' }
  | { type: 'set-policy'; id: string; policy?: PolicyName }
  | { type: 'keep-awake'; id: string; on?: boolean }
  | { type: 'sleep-item'; id: string }
  | { type: 'duplicate-tab'; id: string }
  | { type: 'promote-tab'; id: string; name?: string }
  // On an app from a template these do nothing unless `template` is set, which says: change the
  // template itself, in every space it's placed in.
  | { type: 'remove-app'; id: string; template?: boolean }
  | { type: 'rename-app'; id: string; name: string; template?: boolean }
  | { type: 'set-app-mode'; id: string; mode: AppMode; template?: boolean }
  | { type: 'set-app-home'; id: string; template?: boolean }
  | { type: 'set-app-url'; id: string; url: string; template?: boolean }
  | { type: 'set-app-lifecycle'; id: string; policy?: PolicyName; template?: boolean }
  | { type: 'move-app'; id: string; before?: string; template?: boolean }
  | { type: 'set-app-icon'; id: string; icon?: string; template?: boolean }
  // A group on the app bar (a template placement or a local group) among the other groups.
  | { type: 'move-bar-group'; id: string; before?: string }
  | { type: 'template-rename'; id: string; name: string }
  | { type: 'template-add-tab'; id: string; tab?: string }
  // One of the space's own apps moves into the template.
  | { type: 'template-add-app'; id: string; app: string }
  | { type: 'template-place'; id: string; space: string; on: boolean }
  | { type: 'template-detach'; id: string; space?: string }
  | { type: 'template-remove'; id: string }
  | { type: 'template-from-group'; id: string }
  | { type: 'template-rollback'; id: string; version: number }
  | { type: 'extension-add'; source: string }
  | { type: 'extension-remove'; id: string }
  | { type: 'extension-toggle'; id: string; space?: string; on?: boolean }
  | { type: 'extension-mode'; id: string; mode: 'carry_along' | 'space_local' }
  | { type: 'add-app-group'; name: string }
  | { type: 'rename-app-group'; id: string; name: string }
  | { type: 'remove-app-group'; id: string }
  | { type: 'set-app-group'; id: string; group?: string }
  | { type: 'set-app-group-lifecycle'; id: string; policy?: PolicyName }
  | { type: 'action-popup'; extensionId: string; anchor: { right: number; bottom: number } }
  | { type: 'extension-options'; extensionId: string }
  | { type: 'stage'; rect: Rect | null }
  | { type: 'companion-stage'; rect: Rect | null }
  | { type: 'companion-open'; id: string }
  | { type: 'companion-close' }
  | { type: 'companion-pin'; on?: boolean }
  | { type: 'companion-width'; width: number }
  | { type: 'companion-app'; id: string }
  | { type: 'companion-reload'; id?: string }
  | { type: 'companion-home'; group: string; app: string }
  | { type: 'send-app-to-companion'; id: string }
  | { type: 'add-app-to-companion'; app: string; group?: string; name?: string }
  | { type: 'send-group-to-companion'; id: string; kind: 'local' | 'template' }
  | { type: 'rename-companion-group'; id: string; name: string }
  | { type: 'set-companion-links'; id: string; left: boolean }
  | { type: 'remove-companion-group'; id: string }
  | { type: 'remove-companion-app'; group: string; app: string }
  | { type: 'set-companion-app-name'; group: string; app: string; name: string }
  | { type: 'set-companion-app-url'; group: string; app: string; url: string }
  | { type: 'set-companion-app-mode'; group: string; app: string; mode: AppMode }
  | { type: 'set-companion-app-icon'; group: string; app: string; icon?: string }
  | { type: 'open-left'; url: string }
  | { type: 'switcher'; open?: boolean }
  | { type: 'arrange'; on?: boolean }
  | { type: 'look'; kind: 'space' | 'app' | 'companion-app'; id: string }
  | { type: 'look-close' }
  | { type: 'import-migrate-open'; ghosted?: boolean }
  | { type: 'import-migrate-close' }
  | { type: 'delete-ghosted-space' }
  | { type: 'link-pick-space'; spaceId: string; remember?: boolean }
  | { type: 'link-pick-incognito' }
  | { type: 'link-pick-cancel' }
  | { type: 'settings-open' }
  | { type: 'settings-close' }
  | { type: 'link-rule-set'; host: string; spaceId: string }
  | { type: 'link-rule-delete'; host: string }
  | { type: 'capture'; mode: 'visible' | 'full' | 'region' }
  | { type: 'capture-region'; rect: Rect | null }
  | { type: 'show-captures' }
  // Puts the last screenshot on the clipboard again.
  | { type: 'capture-copy' }
  | { type: 'markup-open'; file?: string }
  | { type: 'markup-save'; image: string }
  | { type: 'markup-cancel' }
  | { type: 'dismiss-notice' }
  // "Open Anyway" for the refused page in front: asks, then accepts its certificate.
  | { type: 'certificate-open' }
  // Takes an exception back: for a server in a space, or without them for the page in front.
  | { type: 'certificate-forget'; space?: string; server?: string }
  // The answer to the sign-in box. It goes to the server that asked and is kept nowhere here.
  | { type: 'sign-in-answer'; user: string; password: string }
  | { type: 'sign-in-cancel' }
  | { type: 'find'; open?: boolean }
  | { type: 'find-text'; text: string }
  | { type: 'find-step'; delta: number }
  // A download by its id, or without one the download the notice is about.
  | { type: 'download-open'; id?: string }
  | { type: 'download-show'; id?: string }
  | { type: 'download-cancel'; id: string }
  | { type: 'downloads-clear' }
  | { type: 'show-downloads' }
  | { type: 'replace-config' }
  // Warp: lends a tab, an app or an app group to an agent. `id` is the tab's or app's id, or the
  // group's (a local group or a template placement) in `space`, else in the space in front.
  // `sites` is a typed list; `note` is what you ask the agent to do with it.
  | { type: 'warp'; what: 'tab' | 'app' | 'group'; id: string; agent: string; space?: string; mode?: AgentMode; sites?: string; note?: string }
  // Opens the sheet that asks before lending (a menu's "Warp to…", something dropped on an
  // agent): it lends nothing. Without an agent, the one lent to last that could take it.
  | { type: 'warp-ask'; what: 'tab' | 'app' | 'group'; id: string; agent?: string; space?: string }
  | { type: 'warp-cancel' }
  // Return: one tab or app goes back to its space. An app of a lent group goes back alone, and
  // the rest of the group stays lent.
  | { type: 'return'; id: string }
  // A whole grant goes back: a lent group, with every app of it.
  | { type: 'return-grant'; id: string }
  // Return All: everything an agent has from one space, everything it has, or (with neither)
  // everything every agent has.
  | { type: 'return-all'; agent?: string; space?: string }
  // Everything back from every agent, and every agent's connection ended.
  | { type: 'kill-switch' }
  // Watch in the agent area: an agent's own tabs, what it has from one space, one grant, or one
  // page (a placeholder you clicked).
  | { type: 'watch'; agent?: string; space?: string; grant?: string; item?: string }
  | { type: 'watch-close' }
  // Take control of a lent page (the one being watched, without an id), and give it back.
  | { type: 'take-control'; id?: string }
  | { type: 'hand-back'; id?: string }
  // The agent line: dismiss one pill or all of them, go to what a pill is about, and say a
  // request for you has been dealt with.
  | { type: 'line-dismiss'; id?: string }
  | { type: 'line-open'; id: string }
  | { type: 'line-answer'; id: string }
  // Site-fence allow/deny prompt for a lent page. `remember` is accepted only for promoted Apps.
  | { type: 'site-prompt'; grant: string; site: string; decision: 'allow' | 'deny'; remember?: boolean }
  // Removes a remembered agent site from a promoted App (strictly refused for generic tabs).
  | { type: 'remove-app-site'; id: string; site: string; scope: 'app' | 'template' | 'space' }
  // Agents in the config: one on this Mac, or with `machine` one that connects from another.
  | { type: 'add-agent'; name: string; machine?: string }
  | { type: 'remove-agent'; id: string };

/* ---------- checking what the shell sends ---------- */

type Field = 'string' | 'string?' | 'number' | 'number?' | 'boolean' | 'boolean?' | 'policy?' | 'mode?' | 'rect?' | 'anchor' | 'png' | readonly string[];

const SPEC: Record<Command['type'], Record<string, Field>> = {
  'select-space': { id: 'string' },
  'cycle-space': { delta: 'number' },
  'select-item': { id: 'string' },
  'open-app': { id: 'string' },
  'new-tab': { url: 'string?' },
  'close-item': { id: 'string?' },
  'close-tabs-right': { id: 'string' },
  'close-all-tabs': { id: 'string?', space: 'string?' },
  navigate: { input: 'string' },
  back: {},
  forward: {},
  reload: {},
  stop: {},
  home: {},
  'cycle-tab': { delta: 'number' },
  'tab-index': { index: 'number' },
  'reopen-closed': {},
  'focus-address': {},
  'focus-page': {},
  'add-space': { name: 'string', color: 'string?', group: 'string?' },
  'rename-space': { id: 'string', name: 'string' },
  'recolor-space': { id: 'string', color: 'string' },
  'set-space-icon': { id: 'string', icon: 'string?' },
  'set-space-icon-background': { id: 'string', color: 'string?' },
  'remove-space': { id: 'string' },
  'move-space': { id: 'string', before: 'string?', group: 'string?' },
  'move-rail': { id: 'string', before: 'string?' },
  'set-space-lifecycle': { id: 'string', kind: ['tabs', 'apps'], policy: 'policy?' },
  'set-space-incognito': { id: 'string', on: 'boolean' },
  'set-space-companion': { id: 'string', hidden: 'boolean' },
  'set-space-privacy-exempt': { id: 'string', exempt: 'boolean' },
  'privacy-lock': { keepCurrent: 'boolean?' },
  'privacy-unlock': {},
  'mute-space': { id: 'string', muted: 'boolean?' },
  'close-space': { id: 'string' },
  'add-group': { name: 'string' },
  'rename-group': { id: 'string', name: 'string' },
  'toggle-group': { id: 'string' },
  'set-group-pinned': { id: 'string', pinned: 'boolean' },
  'set-group-search': { id: 'string', search: 'boolean' },
  'set-group-template': { id: 'string', template: 'string', on: 'boolean' },
  'remove-group': { id: 'string' },
  'add-separator': {},
  'remove-separator': { id: 'string' },
  'move-tab': { id: 'string', before: 'string?' },
  'rail-mode': { mode: ['list', 'tiles'] },
  'set-theme': { theme: THEME_PREFS },
  'pick-icon': { kind: ['space', 'app', 'companion-app'], id: 'string', template: 'boolean?' },
  'open-count': { space: 'string', app: 'string' },
  'set-count': { app: 'string', on: 'boolean', template: 'boolean?' },
  'set-app-count-from': { app: 'string', from: ['auto', 'title', 'badge', 'notifications'], template: 'boolean?' },
  media: { action: ['toggle', ...MEDIA_ACTIONS], item: 'string?' },
  'media-target': { item: 'string' },
  'media-solo': { on: 'boolean?' },
  'set-app-media-ignore': { app: 'string', ignore: 'boolean', template: 'boolean?' },
  'set-companion-app-media-ignore': { group: 'string', app: 'string', ignore: 'boolean' },
  volume: { value: 'number' },
  'mute-all': { muted: 'boolean?' },
  silence: {},
  'media-pause-all': {},
  'set-policy': { id: 'string', policy: 'policy?' },
  'keep-awake': { id: 'string', on: 'boolean?' },
  'sleep-item': { id: 'string' },
  'duplicate-tab': { id: 'string' },
  'promote-tab': { id: 'string', name: 'string?' },
  'remove-app': { id: 'string', template: 'boolean?' },
  'rename-app': { id: 'string', name: 'string', template: 'boolean?' },
  'set-app-mode': { id: 'string', mode: ['return', 'follow'], template: 'boolean?' },
  'set-app-home': { id: 'string', template: 'boolean?' },
  'set-app-url': { id: 'string', url: 'string', template: 'boolean?' },
  'set-app-lifecycle': { id: 'string', policy: 'policy?', template: 'boolean?' },
  'move-app': { id: 'string', before: 'string?', template: 'boolean?' },
  'set-app-icon': { id: 'string', icon: 'string?', template: 'boolean?' },
  'move-bar-group': { id: 'string', before: 'string?' },
  'template-rename': { id: 'string', name: 'string' },
  'template-add-tab': { id: 'string', tab: 'string?' },
  'template-add-app': { id: 'string', app: 'string' },
  'template-place': { id: 'string', space: 'string', on: 'boolean' },
  'template-detach': { id: 'string', space: 'string?' },
  'template-remove': { id: 'string' },
  'template-from-group': { id: 'string' },
  'template-rollback': { id: 'string', version: 'number' },
  'extension-add': { source: 'string' },
  'extension-remove': { id: 'string' },
  'extension-toggle': { id: 'string', space: 'string?', on: 'boolean?' },
  'extension-mode': { id: 'string', mode: ['carry_along', 'space_local'] },
  'add-app-group': { name: 'string' },
  'rename-app-group': { id: 'string', name: 'string' },
  'remove-app-group': { id: 'string' },
  'set-app-group': { id: 'string', group: 'string?' },
  'set-app-group-lifecycle': { id: 'string', policy: 'policy?' },
  'action-popup': { extensionId: 'string', anchor: 'anchor' },
  'extension-options': { extensionId: 'string' },
  stage: { rect: 'rect?' },
  'companion-stage': { rect: 'rect?' },
  'companion-open': { id: 'string' },
  'companion-close': {},
  'companion-pin': { on: 'boolean?' },
  'companion-width': { width: 'number' },
  'companion-app': { id: 'string' },
  'companion-reload': { id: 'string?' },
  'companion-home': { group: 'string', app: 'string' },
  'send-app-to-companion': { id: 'string' },
  'add-app-to-companion': { app: 'string', group: 'string?', name: 'string?' },
  'send-group-to-companion': { id: 'string', kind: ['local', 'template'] },
  'rename-companion-group': { id: 'string', name: 'string' },
  'set-companion-links': { id: 'string', left: 'boolean' },
  'remove-companion-group': { id: 'string' },
  'remove-companion-app': { group: 'string', app: 'string' },
  'set-companion-app-name': { group: 'string', app: 'string', name: 'string' },
  'set-companion-app-url': { group: 'string', app: 'string', url: 'string' },
  'set-companion-app-mode': { group: 'string', app: 'string', mode: ['return', 'follow'] },
  'set-companion-app-icon': { group: 'string', app: 'string', icon: 'string?' },
  'open-left': { url: 'string' },
  switcher: { open: 'boolean?' },
  arrange: { on: 'boolean?' },
  look: { kind: ['space', 'app', 'companion-app'], id: 'string' },
  'look-close': {},
  'import-migrate-open': { ghosted: 'boolean?' },
  'import-migrate-close': {},
  'delete-ghosted-space': {},
  'link-pick-space': { spaceId: 'string', remember: 'boolean?' },
  'link-pick-incognito': {},
  'link-pick-cancel': {},
  'settings-open': {},
  'settings-close': {},
  'link-rule-set': { host: 'string', spaceId: 'string' },
  'link-rule-delete': { host: 'string' },
  capture: { mode: ['visible', 'full', 'region'] },
  'capture-region': { rect: 'rect?' },
  'show-captures': {},
  'capture-copy': {},
  'markup-open': { file: 'string?' },
  'markup-save': { image: 'png' },
  'markup-cancel': {},
  'dismiss-notice': {},
  'certificate-open': {},
  'certificate-forget': { space: 'string?', server: 'string?' },
  'sign-in-answer': { user: 'string', password: 'string' },
  'sign-in-cancel': {},
  find: { open: 'boolean?' },
  'find-text': { text: 'string' },
  'find-step': { delta: 'number' },
  'download-open': { id: 'string?' },
  'download-show': { id: 'string?' },
  'download-cancel': { id: 'string' },
  'downloads-clear': {},
  'show-downloads': {},
  'replace-config': {},
  warp: { what: ['tab', 'app', 'group'], id: 'string', agent: 'string', space: 'string?', mode: 'mode?', sites: 'string?', note: 'string?' },
  'warp-ask': { what: ['tab', 'app', 'group'], id: 'string', agent: 'string?', space: 'string?' },
  'warp-cancel': {},
  return: { id: 'string' },
  'return-grant': { id: 'string' },
  'return-all': { agent: 'string?', space: 'string?' },
  'kill-switch': {},
  watch: { agent: 'string?', space: 'string?', grant: 'string?', item: 'string?' },
  'watch-close': {},
  'take-control': { id: 'string?' },
  'hand-back': { id: 'string?' },
  'line-dismiss': { id: 'string?' },
  'line-open': { id: 'string' },
  'line-answer': { id: 'string' },
  'site-prompt': { grant: 'string', site: 'string', decision: ['allow', 'deny'], remember: 'boolean?' },
  'remove-app-site': { id: 'string', site: 'string', scope: ['app', 'template', 'space'] },
  'add-agent': { name: 'string', machine: 'string?' },
  'remove-agent': { id: 'string' },
};

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const MAX_TEXT = 4096;
export const PNG_PREFIX = 'data:image/png;base64,';
const MAX_PNG = 96 * 1024 * 1024;

function checkField(value: unknown, field: Field): boolean {
  if (Array.isArray(field)) return typeof value === 'string' && field.includes(value);
  const optional = typeof field === 'string' && field.endsWith('?');
  if (value === undefined || value === null) return optional;
  switch (field) {
    case 'string':
    case 'string?':
      return typeof value === 'string' && value.length <= MAX_TEXT;
    case 'number':
    case 'number?':
      return finite(value);
    case 'boolean':
    case 'boolean?':
      return typeof value === 'boolean';
    case 'png':
      // A picture drawn in the shell, as a data URL. Large, so it has its own limit.
      return typeof value === 'string' && value.startsWith(PNG_PREFIX) && value.length <= MAX_PNG;
    case 'policy?':
      return typeof value === 'string' && (POLICY_NAMES as readonly string[]).includes(value);
    case 'mode?':
      return typeof value === 'string' && (AGENT_MODES as readonly string[]).includes(value);
    case 'rect?': {
      const r = value as Record<string, unknown>;
      return typeof r === 'object' && finite(r.x) && finite(r.y) && finite(r.width) && finite(r.height);
    }
    case 'anchor': {
      const a = value as Record<string, unknown>;
      return typeof a === 'object' && finite(a.right) && finite(a.bottom);
    }
    default:
      return false;
  }
}

// Returns the command with only its known fields, or null if it isn't a valid command. The shell
// is the only privileged renderer, and it still isn't trusted to send well-formed messages.
export function parseCommand(raw: unknown): Command | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const input = raw as Record<string, unknown>;
  const type = input.type;
  if (typeof type !== 'string' || !Object.hasOwn(SPEC, type)) return null;
  const spec = SPEC[type as Command['type']];
  const out: Record<string, unknown> = { type };
  for (const [key, field] of Object.entries(spec)) {
    const value = input[key];
    if (!checkField(value, field)) return null;
    if (value !== undefined && value !== null) out[key] = field === 'rect?' ? pick(value, ['x', 'y', 'width', 'height']) : field === 'anchor' ? pick(value, ['right', 'bottom']) : value;
  }
  return out as Command;
}

function pick(value: unknown, keys: string[]): Record<string, unknown> {
  const v = value as Record<string, unknown>;
  return Object.fromEntries(keys.map((k) => [k, v[k]]));
}
