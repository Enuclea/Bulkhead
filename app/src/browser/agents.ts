// Agents and what they hold: the types the product logic, the agent bridge and the shell share,
// and the rules that need no page to decide. Moving pages is the Browser's (browser.ts).
//
// The rules kept here:
// - A grant is one tab, one app or one app group of one space, lent to one agent, with one mode
//   and the sites it may use. A remote agent's grant always has a list of sites.
// - What a space's agent policy doesn't allow is never lent, and a grant never reaches further
//   than the policy does: a grant's sites are inside the policy's list when it has one.
// - An agent's name, colour and whether it is on this Mac come from the config, never from the
//   agent.
//
// No Electron, no Node.

import type { AgentDef, AgentMode, SpaceAgentPolicy, StandingGrantDef } from '../core/types.ts';
import type { Controller } from '../core/agent-policy.ts';
import { MAX_SITES, normalizeSites, siteAllowed, suggestSites } from '../core/sites.ts';

/* ---------- agents ---------- */

export type AgentStatus = 'idle' | 'working' | 'needs_you' | 'done';
export const AGENT_STATUSES: readonly AgentStatus[] = ['idle', 'working', 'needs_you', 'done'];

// An agent on another machine comes in through remote warp and is held to its rules.
export function isRemoteAgent(def: AgentDef): boolean {
  return Boolean(def.connect?.includes('remote'));
}

// A space of its own, for accounts made for the agent: an agent on this Mac has one unless the
// config says no; an agent on another machine never does.
export function hasOwnSpace(def: AgentDef): boolean {
  return !isRemoteAgent(def) && def.own_identity !== false;
}

// What identifies an agent beside its name.
export function agentWhere(def: AgentDef): string {
  return isRemoteAgent(def) ? def.machine?.trim() || 'another machine' : 'on this Mac';
}

export const DEFAULT_AGENT_COLOR = '#8a8f98';

// An agent's own space is not in the config and can't be named by one: "@" is not a character a
// config id may have, so no space of yours can ever be taken for it or the other way round.
export function ownSpaceId(agent: string): string {
  return `agent@${agent}`;
}

export function ownerOfSpace(space: string): string | null {
  return space.startsWith('agent@') ? space.slice('agent@'.length) : null;
}

export function ownGrantId(agent: string): string {
  return `own@${agent}`;
}

/* ---------- grants ---------- */

export type GrantWhat =
  | { kind: 'tab'; item: string }
  | { kind: 'app'; app: string }
  | { kind: 'group'; group: string }
  // The agent's own tabs, in its own space. Never returned: they were never yours.
  | { kind: 'own' };

// An app of a lent group, as it stood when the group was lent.
export type GrantApp = { id: string; name: string; url: string };

export type Grant = {
  id: string;
  agent: string;
  // The space it belongs to and goes back to.
  space: string;
  what: GrantWhat;
  mode: AgentMode;
  // The sites it may go to. Null: anywhere on the web (a local agent, in a space that sets no
  // list). A remote agent's grant always has a list.
  sites: string[] | null;
  remote: boolean;
  // Made under a space's opt-in for agents that work with nobody at the Mac: it doesn't end by
  // itself and is lent again at the next start.
  standing: boolean;
  // What you asked the agent to do with it, in your words.
  note: string;
  at: number;
  // When the agent last did anything with it.
  usedAt: number;
  // An app or group grant: its apps as they stood when it was lent. A template that changes
  // meanwhile doesn't change what the agent has. Which of them are still lent is said by the
  // apps' own items, not here: an app that went back alone stays in this list and is no longer
  // in the grant.
  apps: GrantApp[];
};

export const MAX_NOTE = 500;

// Strictly read-only onboarding walkthrough prompt offered on the Warp sheet for promoted Apps only.
export const ONBOARD_APP_PROMPT =
  'Onboard this app (read-only): visit its main navigation links and sections so legitimate sub-domains/micro-frontends trigger site-fence prompts for review. Read-only inspection only: do NOT submit forms, save/change settings, delete anything, sign out, send messages, or trigger payments/purchases. Pause and notify the user whenever a site-fence block occurs so they can Allow & Remember it.';

// How long a remote grant waits for its agent, and how long it may sit unused.
export const REMOTE_GRACE_MS = 30_000;
export const REMOTE_IDLE_MS = 600_000;
// How many tabs an agent may have open in its own space, and how many it may add to one grant.
export const MAX_OWN_TABS = 24;
export const MAX_GRANT_TABS = 12;

export function defaultMode(def: AgentDef, standing: StandingGrantDef | null): AgentMode {
  if (standing) return standing.mode ?? 'read_only';
  return def.remote_mode ?? 'interactive';
}

// One of the policy's sites covers this one: the same name, or a name under it.
export function withinSites(site: string, list: readonly string[]): boolean {
  return list.some((p) => site === p || site.endsWith(`.${p}`));
}

// The sites a new grant gets. `asked` is what you typed, if you typed any; `urls` are the pages
// being lent, to suggest from for a remote agent. Returns the list (null: no limit) or why not.
export function grantSites(options: { asked?: string | readonly string[]; policy: SpaceAgentPolicy | undefined; remote: boolean; urls: readonly string[]; appSites?: readonly string[] }): { sites: string[] | null } | { refused: string } {
  const limit = options.policy?.navigation ? normalizeSites(options.policy.navigation) : null;
  // Remembered sites from a promoted AppDef: always clamped by space.agent.navigation when set.
  const remembered = options.appSites?.length ? normalizeSites(options.appSites).filter((s) => !limit || withinSites(s, limit)) : [];
  let sites: string[] | null;
  if (options.asked !== undefined && (typeof options.asked !== 'string' || options.asked.trim())) {
    sites = normalizeSites(options.asked);
    if (!sites.length) return { refused: "none of those is a site (write names like example.com)" };
    if (limit) {
      const outside = sites.filter((s) => !withinSites(s, limit));
      if (outside.length) return { refused: `${outside.join(', ')} ${outside.length === 1 ? "isn't" : "aren't"} among the sites this space lets agents use (${limit.join(', ') || 'none'})` };
    }
  } else if (limit) sites = limit;
  else {
    // Default both local and remote agents to the page's own site(s) plus any remembered app sites.
    const suggested = [...new Set([...options.urls.flatMap((u) => suggestSites(u)), ...remembered])].slice(0, MAX_SITES);
    if (options.remote && !suggested.length) {
      return { refused: 'an agent on another machine needs a list of sites, and none can be taken from this page' };
    }
    sites = suggested.length ? suggested : null;
  }
  if (sites) {
    const off = options.urls.find((u) => u && u !== 'about:blank' && !siteAllowed(sites, u));
    if (off) return { refused: `this page (${hostOfUrl(off)}) isn't one of those sites (${sites.join(', ') || 'none'})` };
  }
  return { sites };
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).host || url.slice(0, 60);
  } catch {
    return url.slice(0, 60);
  }
}

// The space's opt-in that covers a standing grant of this app or group to this agent.
export function standingEntry(policy: SpaceAgentPolicy | undefined, agent: string, what: GrantWhat): StandingGrantDef | null {
  if (what.kind !== 'app' && what.kind !== 'group') return null;
  for (const s of policy?.standing ?? []) {
    if (s.agent !== agent) continue;
    if (what.kind === 'app' && s.app === what.app) return s;
    if (what.kind === 'group' && s.group === what.group) return s;
  }
  return null;
}

// How much each mode lets an agent do, least first.
const MODE_RANK: Record<AgentMode, number> = { read_only: 0, interactive: 1, scripted: 2 };

// Whether a grant with this mode and these sites is within what the space opted in to. A grant
// that does more than the opt-in says (acts where it said read-only, or goes where it didn't
// say) is not a standing grant: it is an ordinary one, which ends like any other.
export function standingCovers(entry: StandingGrantDef, mode: AgentMode, sites: readonly string[] | null): boolean {
  if (MODE_RANK[mode] > MODE_RANK[entry.mode ?? 'read_only']) return false;
  if (!entry.sites) return true;
  const limit = normalizeSites(entry.sites);
  return Boolean(sites) && sites!.every((s) => withinSites(s, limit));
}

// Why a grant can't stand under the space's policy as it is now, or null when it can. Asked
// again whenever the config changes: a grant made under a wider policy doesn't outlive it.
export function grantRefusedBy(grant: Pick<Grant, 'agent' | 'what' | 'sites' | 'standing' | 'mode'>, policy: SpaceAgentPolicy | undefined): string | null {
  if (grant.what.kind === 'own') return null;
  if (policy?.allow_warp === false) return "the space no longer lends its pages to agents";
  if (policy?.navigation) {
    const limit = normalizeSites(policy.navigation);
    if (!grant.sites) return 'the space now limits the sites agents may use';
    if (grant.sites.some((s) => !withinSites(s, limit))) return 'the space no longer allows some of its sites';
  }
  if (grant.standing) {
    const entry = standingEntry(policy, grant.agent, grant.what);
    if (!entry) return 'the space no longer opts in to it';
    if (!standingCovers(entry, grant.mode, grant.sites)) return 'the space now opts in to less than it was lent with';
  }
  return null;
}

/* ---------- what the bridge is told ---------- */

// One thing in an agent's scope, as the bridge sees it. `item` is the name the agent knows it
// by; nothing else in the browser can be named by an agent.
// Site-fence block state surfaced to the agent (hostname/site only: never paths, queries, or secrets).
export type BlockedSiteStatus = 'pending' | 'denied' | 'policy_blocked';
export type BlockedSiteNotice = { site: string; types: string[]; status: BlockedSiteStatus };

export function blockedStatusMessage(status: BlockedSiteStatus): string {
  switch (status) {
    case 'pending':
      return 'permission requested from user (waiting for approval)';
    case 'denied':
      return 'denied by user';
    case 'policy_blocked':
      return 'blocked by space policy';
  }
}

export function formatBlockedSites(blocked: readonly BlockedSiteNotice[] | undefined): string {
  if (!blocked?.length) return '';
  const parts = blocked.map((b) => `${b.site} (${b.types.join(', ') || 'request'}) — ${blockedStatusMessage(b.status)}`);
  const waiting = blocked.some((b) => b.status === 'pending');
  return `Blocked by site fence: ${parts.join('; ')}.${waiting ? ' Wait or check again once approved.' : ''}`;
}

export type AgentTarget = {
  item: string;
  grant: string;
  space: string;
  spaceName: string;
  kind: 'tab' | 'app';
  // In the agent's own space.
  own: boolean;
  // False: an app of what's lent that isn't open. The agent can ask for it to be opened.
  open: boolean;
  name: string;
  url: string;
  title: string;
  loading: boolean;
  mode: AgentMode;
  sites: readonly string[] | null;
  remote: boolean;
  controller: Controller;
  note: string;
  blocked?: BlockedSiteNotice[];
};

export type AgentEvent =
  // These are no longer the agent's: refuse what's on its way, end its sessions on them. Sent
  // before anything else happens to the pages.
  | { type: 'cut'; agent: string; items: string[]; why: string }
  // What the agent holds changed some other way: something was lent, opened or renamed.
  | { type: 'scope'; agent: string }
  | { type: 'control'; agent: string; item: string; controller: Controller }
  // The agents themselves changed: one was added, removed, paired or unpaired.
  | { type: 'agents' }
  // MCP was turned on or off, or the networks it listens on changed: who can connect, and
  // where from, is no longer what it was.
  | { type: 'listen' }
  // The kill switch: every connection of every agent ends.
  | { type: 'kill' };

/* ---------- what is kept between sessions ---------- */

// A standing grant, to lend again at the next start. Never in the config: the config holds the
// space's opt-in, and this holds that you made the grant.
export type SavedStanding = { agent: string; space: string; app?: string; group?: string; mode: AgentMode; sites: string[] | null };

// A remote agent's pinned key: the fingerprint of the certificate its helper made when it was
// paired.
export type SavedPairing = { fingerprint: string; pairedAt: number };
