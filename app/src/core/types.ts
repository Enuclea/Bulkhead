// The config model: the shape of bulkhead.config.yaml, typed. Keys are spelled as in the file, so
// loading and saving never rename anything. See docs/examples/bulkhead.config.yaml.
//
// Pure types. Nothing here may import Electron or Node.

import type { ThemePref } from './theme.ts';
import type { CountFrom } from './counts.ts';

export type PolicyName = 'always_awake' | 'standard' | 'aggressive' | 'ephemeral';
export const POLICY_NAMES: readonly PolicyName[] = ['always_awake', 'standard', 'aggressive', 'ephemeral'];

export type AppMode = 'return' | 'follow';

export type AppDef = {
  id: string;
  name: string;
  url: string;
  mode: AppMode;
  lifecycle?: PolicyName;
  // What the app shows on the app bar in place of its site's own icon: the name of one of the
  // built-in icons, or a letter or two or an emoji.
  icon?: string;
  // Extra sites remembered for this app when lent to an agent (e.g. a vendor CDN that serves
  // sub-app manifests). Bounded by the space's agent.navigation policy when lent.
  sites?: string[];
  // Opt-in global status bar count (allowed on template apps: edits apply to every placement).
  count?: boolean;
  count_from?: CountFrom;
  // Opt-in exclusion from MediaBar sources/target selection (audio still obeys Mute All / Space / Solo / Silence).
  media_ignore?: boolean;
};

// An app inside a companion group. Optional `space` pins its identity/partition to the Space it
// came from so one Companion group can combine Apps from multiple Spaces while each keeps its own
// credentials. Ignored/forbidden on incognito companion groups.
export type CompanionAppDef = AppDef & {
  space?: string;
};

export type CompanionGroupDef = {
  id: string;
  name: string;
  links?: 'left';
  incognito?: boolean;
  apps: CompanionAppDef[];
};

// A named cluster of apps on one space's app bar. Local: it belongs to that space only.
export type AppGroupDef = {
  id: string;
  name: string;
  lifecycle?: PolicyName;
  apps: AppDef[];
  ghosted_whole_profile?: boolean;
  // Optional per-group 30-day expiry date for groups held inside the temporary Ghosted Space.
  ghosted_expires_at?: string;
};

export type SpaceLifecycle = { apps?: PolicyName; tabs?: PolicyName };

export type SpaceDef = {
  id: string;
  name: string;
  // Any colour, as "#rrggbb".
  color: string;
  // What the space's tile shows in place of its initials: the name of one of the built-in icons,
  // or a letter or two or an emoji.
  icon?: string;
  // The colour behind that icon or those initials, as "#rrggbb". Without it the tile is light.
  icon_background?: string;
  incognito?: boolean;
  lifecycle?: SpaceLifecycle;
  variables?: Record<string, string>;
  templates?: string[];
  apps?: AppDef[];
  app_groups?: AppGroupDef[];
  // The order of the groups on the app bar, by id: templates and app groups together. A group not
  // listed comes after these, templates first. Loose apps always come last.
  app_bar?: string[];
  companion_groups?: CompanionGroupDef[];
  // The companion panel and its rail stay out of sight while you're in this space.
  hide_companion?: boolean;
  // Visible during Privacy Lock (screen-share & remote-support safe mode). Default false.
  privacy_lock_exempt?: boolean;
  // Temporary 30-day holding Space created by Import & Migrate. When present, clicking this Space
  // opens Import & Migrate directly to the 30-day hold view; pruned automatically after expiry.
  ghosted_expires_at?: string;
  downloads?: string;
  proxy?: string;
  link_rules?: string[];
  agent?: SpaceAgentPolicy;
  // Per-space remembered extra sites for template apps (keyed by app id) so allowing a host for
  // a template app in one space never widens any other space that uses that template.
  app_sites?: Record<string, string[]>;
};

// How much an agent may do with what it's lent. The same three everywhere: in the config, in a
// grant, and in what the bridge checks a command against.
//   read_only    look: screenshots, the page and its accessibility tree
//   interactive  also click, type and navigate; no scripts, so web storage stays in the page
//   scripted     everything an agent may do at all (what Playwright needs)
export type AgentMode = 'read_only' | 'interactive' | 'scripted';
export const AGENT_MODES: readonly AgentMode[] = ['read_only', 'interactive', 'scripted'];
// What each is called wherever you choose or read one.
export const MODE_LABELS: Record<AgentMode, string> = { read_only: 'Read-only', interactive: 'Interactive', scripted: 'Interactive + scripts' };

// How an agent connects: on this Mac over localhost (MCP, CDP or both), or from another machine
// through remote warp. Never both: the two are held to different rules.
export type AgentConnect = 'mcp' | 'cdp' | 'remote';
export const AGENT_CONNECTS: readonly AgentConnect[] = ['mcp', 'cdp', 'remote'];

// An agent that may be lent things. Its name and colour come from here and nowhere else: nothing
// an agent sends can change what the window calls it.
export type AgentDef = {
  id: string;
  name: string;
  // Any colour, as "#rrggbb".
  color?: string;
  connect?: AgentConnect[];
  // A space of its own, with its own partition, for accounts made for the agent. On by default
  // for an agent on this Mac; an agent on another machine never has one.
  own_identity?: boolean;
  // Where a remote agent runs, shown beside its name.
  machine?: string;
  // The mode offered first when something is lent to a remote agent.
  remote_mode?: AgentMode;
};

// A space's opt-in for an agent that works with nobody at the Mac: this agent may hold this one
// app or group as a standing grant. The entry lends nothing by itself; see decision D14.
export type StandingGrantDef = { agent: string; app?: string; group?: string; mode?: AgentMode; sites?: string[] };

// What agents may do with a space's pages.
export type SpaceAgentPolicy = {
  // Whether anything from this space may be lent at all. On unless it says false.
  allow_warp?: boolean;
  // The sites what's lent may go to. Without it, a lent page may go anywhere a local agent takes
  // it; a remote agent always gets a list.
  navigation?: string[];
  // Whether an agent may open new tabs in this space's identity. Off unless it says true.
  new_tabs_in_space_identity?: boolean;
  // Reading cookies over the debugging protocol. Off, and this build keeps it off.
  cookie_access?: boolean;
  // Keep pictures of what's lent as the agent works, with the activity log.
  record?: boolean;
  standing?: StandingGrantDef[];
};

export type TemplateDef = { id: string; version?: number; name: string; apps: AppDef[] };

// An earlier state of a template, as found in the config's history.
export type TemplateVersion = { version: number; name: string; apps: AppDef[]; savedAt: string };

export type GroupDef = {
  id: string;
  name: string;
  collapsed?: boolean;
  // Anchored in Zone 1 at the top of the Space Rail.
  pinned?: boolean;
  // Directory/search mode: idle view shows only the active/recent working set.
  search?: boolean;
  // Duration string (e.g. "24h", "7d") controlling recency in search mode; defaults to "24h".
  recent_window?: string;
  // Template IDs automatically attached to Spaces created in or moved into this group.
  templates?: string[];
};

// The rail is an explicit list: what you see is what's saved. The agent area isn't in it: it is
// always drawn last, from `agents:` and from what's lent.
export type RailEntry =
  | { group: GroupDef; spaces: string[] }
  | { separator: string }
  | { spaces: string[] };

export type PolicyTimes = { freeze_after?: string; sleep_after?: string; close_after?: string };

export type Defaults = {
  lifecycle?: SpaceLifecycle;
  policies?: Partial<Record<Exclude<PolicyName, 'always_awake'>, PolicyTimes>>;
  media_grace_after_pause?: string;
  // A space left alone this long goes to sleep: its tabs sleep and its extensions stop.
  space_sleep_after?: string;
  search_url?: string;
  // Ask where to save each download, with the system's Save dialog. Without it a download goes
  // straight into its space's folder.
  ask_where_to_save?: boolean;
  // Window chrome theme: system (Slate in dark, Paper in light), slate, graphite, or paper.
  theme?: ThemePref;
  capture?: Record<string, unknown>;
};

export type SiteRule = { match: string; lifecycle: PolicyName };

// Explicit opt-in external link routing rule ("Always open <host> in this Space").
export type LinkRule = { host: string; space: string };

export type ExtensionDef = {
  id: string;
  name: string;
  mode: 'carry_along' | 'space_local';
  // Where the extension comes from: a Chrome Web Store ID, or an unpacked folder.
  store_id?: string;
  path?: string;
  disabled_in?: string[];
  spaces?: string[];
};

export type Config = {
  version: 1;
  sources?: unknown[];
  defaults?: Defaults;
  site_rules?: SiteRule[];
  link_rules?: LinkRule[];
  extensions?: ExtensionDef[];
  templates?: TemplateDef[];
  rail: RailEntry[];
  spaces: SpaceDef[];
  agents?: AgentDef[];
  overrides?: Record<string, unknown>;
};

export const isGroupEntry = (e: RailEntry): e is { group: GroupDef; spaces: string[] } => 'group' in e;
export const isSpacesEntry = (e: RailEntry): e is { spaces: string[] } => 'spaces' in e && !('group' in e);
export const isSeparatorEntry = (e: RailEntry): e is { separator: string } => 'separator' in e;
