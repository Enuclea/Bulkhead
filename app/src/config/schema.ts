// Checks a parsed config file and returns it typed. Hand-written, so the app carries no schema
// library (decision D6). Pure: no Electron, no Node.
//
// An *error* means the file can't be used as it is (the app keeps running on the last good
// version and doesn't write over the file). A *warning* is something the app repaired in memory.
// Keys the app doesn't know are kept as they are, so a newer file isn't damaged by an older build.

import { isSafeDownloadsPath, isValidProxyRule } from '../core/import-safety.ts';
import type { AgentDef, AgentMode, AppDef, Config, ExtensionDef, GroupDef, PolicyName, RailEntry, SpaceAgentPolicy, SpaceDef, StandingGrantDef } from '../core/types.ts';
import { AGENT_CONNECTS, AGENT_MODES, POLICY_NAMES } from '../core/types.ts';
import { isPlainText } from '../core/plain.ts';
import { sitePattern } from '../core/sites.ts';
import { DEFAULT_GRACE_MIN, DEFAULT_POLICIES, parseDuration, type PolicyTable } from '../core/lifecycle.ts';
import { DEFAULT_SEARCH_URL, isAllowedUrl } from '../core/address.ts';
import { THEME_PREFS, type ThemePref } from '../core/theme.ts';
import { hasImageIconPrefix, isImageIconRef } from '../core/icon.ts';
import { COUNT_FROMS, type CountFrom } from '../core/counts.ts';
import { isSharedSignInHost, normalizeLinkHost } from '../core/link-router.ts';

export type Issue = { level: 'error' | 'warning'; path: string; message: string };

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const MAX_ICON = 32;
const STORE_ID_RE = /^[a-p]{32}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPolicy = (v: unknown): v is PolicyName => typeof v === 'string' && (POLICY_NAMES as readonly string[]).includes(v);
const isMode = (v: unknown): v is AgentMode => typeof v === 'string' && (AGENT_MODES as readonly string[]).includes(v);
const isThemePref = (v: unknown): v is ThemePref => typeof v === 'string' && (THEME_PREFS as readonly string[]).includes(v);
const isCountFrom = (v: unknown): v is CountFrom => typeof v === 'string' && (COUNT_FROMS as readonly string[]).includes(v);
// The longest name an agent or its machine may have: it is drawn in the rail, in menus and on the
// agent line, beside up to 80 characters of the agent's own.
export const MAX_AGENT_NAME = 40;
// The colour an agent has when its entry names none.
export const DEFAULT_AGENT_COLOR = '#b18cf0';

export function validateConfig(raw: unknown): { config: Config | null; issues: Issue[] } {
  const issues: Issue[] = [];
  const err = (path: string, message: string): void => void issues.push({ level: 'error', path, message });
  const warn = (path: string, message: string): void => void issues.push({ level: 'warning', path, message });

  if (!isObject(raw)) {
    err('', 'the config must be a mapping (key: value pairs)');
    return { config: null, issues };
  }
  const config = structuredClone(raw) as Record<string, unknown>;
  if (config.version !== 1) err('version', `expected version: 1, found ${JSON.stringify(config.version)}`);

  const ids = new Map<string, string>();
  const claimId = (id: unknown, path: string): id is string => {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      err(path, 'an id must be 1–64 letters, digits, dots, dashes or underscores');
      return false;
    }
    const prior = ids.get(id);
    if (prior) {
      err(path, `id "${id}" is already used at ${prior}`);
      return false;
    }
    ids.set(id, path);
    return true;
  };

  const lifecyclePair = (v: unknown, path: string) => {
    if (v === undefined) return;
    if (!isObject(v)) return err(path, 'expected { apps: …, tabs: … }');
    for (const k of ['apps', 'tabs']) if (v[k] !== undefined && !isPolicy(v[k])) err(`${path}.${k}`, `expected one of ${POLICY_NAMES.join(', ')}`);
  };

  // An icon is the name of a built-in one, a letter or two or an emoji, or an imported raster
  // image reference ("image:<16hex>.png"). Invalid image: refs are rejected with a warning and dropped.
  const icon = (holder: Record<string, unknown>, path: string): void => {
    const v = holder.icon;
    if (v === undefined) return;
    if (hasImageIconPrefix(v)) {
      if (!isImageIconRef(v)) {
        warn(path, 'invalid image icon reference (expected image:<16hex>.png); ignored');
        delete holder.icon;
      }
      return;
    }
    if (typeof v !== 'string' || !v.trim() || v.length > MAX_ICON) err(path, 'expected the name of an icon, or a letter or two or an emoji');
  };

  // A list of sites: each a host name, or one with "*." in front, which reads the same.
  const sites = (v: unknown, path: string): void => {
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && sitePattern(x) !== null)) err(path, 'expected a list of sites such as "*.microsoft.com"');
  };

  const apps = (v: unknown, path: string): void => {
    if (v === undefined) return;
    if (!Array.isArray(v)) return err(path, 'expected a list of apps');
    v.forEach((a, i) => {
      const p = `${path}[${i}]`;
      if (!isObject(a)) return err(p, 'expected an app: { id, name, url, mode }');
      claimId(a.id, `${p}.id`);
      if (typeof a.name !== 'string' || !a.name.trim()) err(`${p}.name`, 'an app needs a name');
      // Template URLs hold {{variables}}, so only the scheme is checked here.
      if (typeof a.url !== 'string' || !/^https?:\/\//i.test(a.url)) err(`${p}.url`, 'an app needs an http(s) URL');
      if (a.mode === undefined) (a as AppDef).mode = 'follow';
      else if (a.mode !== 'return' && a.mode !== 'follow') err(`${p}.mode`, 'expected return or follow');
      if (a.lifecycle !== undefined && !isPolicy(a.lifecycle)) err(`${p}.lifecycle`, `expected one of ${POLICY_NAMES.join(', ')}`);
      icon(a, `${p}.icon`);
      if (a.sites !== undefined) sites(a.sites, `${p}.sites`);
      if (a.count !== undefined && typeof a.count !== 'boolean') {
        warn(`${p}.count`, 'expected true or false; ignored');
        delete a.count;
      }
      if (a.count_from !== undefined && !isCountFrom(a.count_from)) {
        warn(`${p}.count_from`, `expected one of ${COUNT_FROMS.join(', ')}; ignored`);
        delete a.count_from;
      }
      if (a.media_ignore !== undefined && typeof a.media_ignore !== 'boolean') {
        warn(`${p}.media_ignore`, 'expected true or false; ignored');
        delete a.media_ignore;
      }
    });
  };

  /* defaults */
  if (config.defaults !== undefined) {
    const d = config.defaults;
    if (!isObject(d)) err('defaults', 'expected a mapping');
    else {
      lifecyclePair(d.lifecycle, 'defaults.lifecycle');
      if (d.policies !== undefined) {
        if (!isObject(d.policies)) err('defaults.policies', 'expected a mapping');
        else
          for (const [name, times] of Object.entries(d.policies)) {
            if (!isPolicy(name) || name === 'always_awake') {
              warn(`defaults.policies.${name}`, 'not a policy with timings; ignored');
              continue;
            }
            if (!isObject(times)) {
              err(`defaults.policies.${name}`, 'expected { freeze_after, sleep_after }');
              continue;
            }
            for (const k of ['freeze_after', 'sleep_after', 'close_after']) if (times[k] !== undefined && parseDuration(times[k]) === null) err(`defaults.policies.${name}.${k}`, 'expected a duration such as 10m or 1h');
          }
      }
      if (d.media_grace_after_pause !== undefined && parseDuration(d.media_grace_after_pause) === null) err('defaults.media_grace_after_pause', 'expected a duration such as 30m');
      if (d.space_sleep_after !== undefined && parseDuration(d.space_sleep_after) === null) err('defaults.space_sleep_after', 'expected a duration such as 2h, or never');
      if (d.ask_where_to_save !== undefined && typeof d.ask_where_to_save !== 'boolean') err('defaults.ask_where_to_save', 'expected true or false');
      if (d.search_url !== undefined && (typeof d.search_url !== 'string' || !d.search_url.includes('{query}') || !isAllowedUrl(d.search_url.replace('{query}', 'x')))) err('defaults.search_url', 'expected an http(s) URL containing {query}');
      if (d.theme !== undefined && !isThemePref(d.theme)) {
        warn('defaults.theme', `expected one of ${THEME_PREFS.join(', ')}; using system`);
        delete d.theme;
      }
    }
  }

  /* site rules */
  if (config.site_rules !== undefined) {
    if (!Array.isArray(config.site_rules)) err('site_rules', 'expected a list');
    else
      config.site_rules.forEach((r, i) => {
        if (!isObject(r) || typeof r.match !== 'string' || !r.match.trim()) return err(`site_rules[${i}].match`, 'a site rule needs match: a domain');
        if (!isPolicy(r.lifecycle)) err(`site_rules[${i}].lifecycle`, `expected one of ${POLICY_NAMES.join(', ')}`);
      });
  }

  /* extensions */
  if (config.extensions !== undefined) {
    if (!Array.isArray(config.extensions)) err('extensions', 'expected a list');
    else
      config.extensions.forEach((x, i) => {
        const p = `extensions[${i}]`;
        if (!isObject(x)) return err(p, 'expected an extension: { id, name, mode }');
        claimId(x.id, `${p}.id`);
        if (typeof x.name !== 'string') err(`${p}.name`, 'an extension needs a name');
        if (x.mode !== 'carry_along' && x.mode !== 'space_local') err(`${p}.mode`, 'expected carry_along or space_local');
        if (x.store_id !== undefined && (typeof x.store_id !== 'string' || !STORE_ID_RE.test(x.store_id))) err(`${p}.store_id`, 'expected a Chrome Web Store ID (32 letters a–p)');
        if (x.path !== undefined && typeof x.path !== 'string') err(`${p}.path`, 'expected a folder path');
        for (const k of ['disabled_in', 'spaces']) if (x[k] !== undefined && !(Array.isArray(x[k]) && (x[k] as unknown[]).every((s) => typeof s === 'string'))) err(`${p}.${k}`, 'expected a list of space ids');
      });
  }

  /* templates */
  if (config.templates !== undefined) {
    if (!Array.isArray(config.templates)) err('templates', 'expected a list');
    else
      config.templates.forEach((t, i) => {
        const p = `templates[${i}]`;
        if (!isObject(t)) return err(p, 'expected a template: { id, name, apps }');
        claimId(t.id, `${p}.id`);
        if (typeof t.name !== 'string' || !t.name.trim()) err(`${p}.name`, 'a template needs a name');
        // The same template app is placed in many spaces, so its ids are checked on their own.
        if (!Array.isArray(t.apps)) err(`${p}.apps`, 'a template needs a list of apps');
        else apps(t.apps, `${p}.apps`);
      });
  }

  /* agents: who may be lent things */
  const agentIds = new Set<string>();
  if (config.agents !== undefined) {
    if (!Array.isArray(config.agents)) err('agents', 'expected a list');
    else
      config.agents.forEach((a, i) => {
        const p = `agents[${i}]`;
        if (!isObject(a)) return err(p, 'expected an agent: { id, name }');
        if (claimId(a.id, `${p}.id`)) agentIds.add(a.id);
        // The name is drawn as the window's own word for the agent, so it has to be plain text.
        if (!isPlainText(a.name, MAX_AGENT_NAME)) err(`${p}.name`, `an agent needs a name: up to ${MAX_AGENT_NAME} plain characters`);
        if (a.color !== undefined && (typeof a.color !== 'string' || !COLOR_RE.test(a.color))) err(`${p}.color`, 'expected a colour such as "#b18cf0"');
        if (a.connect === undefined) (a as AgentDef).connect = ['mcp', 'cdp'];
        else if (!Array.isArray(a.connect) || a.connect.length === 0 || !a.connect.every((c) => (AGENT_CONNECTS as readonly unknown[]).includes(c))) err(`${p}.connect`, `expected a list of ${AGENT_CONNECTS.join(', ')}`);
        else if (a.connect.includes('remote') && a.connect.length > 1) err(`${p}.connect`, 'an agent is either on this Mac (mcp, cdp) or on another machine (remote), not both');
        if (a.own_identity !== undefined && typeof a.own_identity !== 'boolean') err(`${p}.own_identity`, 'expected true or false');
        if (a.machine !== undefined && !isPlainText(a.machine, MAX_AGENT_NAME)) err(`${p}.machine`, `expected the name of a machine: up to ${MAX_AGENT_NAME} plain characters`);
        if (a.remote_mode !== undefined && !isMode(a.remote_mode)) err(`${p}.remote_mode`, `expected one of ${AGENT_MODES.join(', ')}`);
      });
  }

  // What agents may do with a space's pages. Anything that would widen what an agent can reach
  // has to be written exactly; a slip is an error, never a guess.
  const agentPolicy = (v: unknown, path: string): void => {
    if (v === undefined) return;
    if (!isObject(v)) return err(path, 'expected a mapping such as { allow_warp: false }');
    for (const k of ['allow_warp', 'new_tabs_in_space_identity', 'cookie_access', 'record']) if (v[k] !== undefined && typeof v[k] !== 'boolean') err(`${path}.${k}`, 'expected true or false');
    if (v.cookie_access === true) {
      warn(`${path}.cookie_access`, "agents can't be given a space's cookies in this build; left off");
      (v as SpaceAgentPolicy).cookie_access = false;
    }
    if (v.navigation !== undefined) sites(v.navigation, `${path}.navigation`);
    if (v.standing === undefined) return;
    if (!Array.isArray(v.standing)) return err(`${path}.standing`, 'expected a list such as [{ agent: ag-nightly, app: app-firewall }]');
    const kept: StandingGrantDef[] = [];
    v.standing.forEach((g, j) => {
      const gp = `${path}.standing[${j}]`;
      if (!isObject(g) || typeof g.agent !== 'string') return err(gp, 'expected { agent, app } or { agent, group }');
      const named = [g.app, g.group].filter((x) => x !== undefined);
      if (named.length !== 1 || typeof named[0] !== 'string' || !named[0]) return err(gp, 'a standing grant names one app or one group');
      if (g.mode !== undefined && !isMode(g.mode)) return err(`${gp}.mode`, `expected one of ${AGENT_MODES.join(', ')}`);
      if (g.sites !== undefined) sites(g.sites, `${gp}.sites`);
      if (!agentIds.has(g.agent)) return warn(`${gp}.agent`, `no agent with id ${JSON.stringify(g.agent)}; left out`);
      kept.push(g as StandingGrantDef);
    });
    (v as SpaceAgentPolicy).standing = kept;
  };

  /* spaces */
  const spaceIds = new Set<string>();
  const spaceIdsLower = new Set<string>();
  if (!Array.isArray(config.spaces)) {
    if (config.spaces !== undefined) err('spaces', 'expected a list of spaces');
    config.spaces = [];
  }
  (config.spaces as unknown[]).forEach((s, i) => {
    const p = `spaces[${i}]`;
    if (!isObject(s)) return err(p, 'expected a space: { id, name, color }');
    if (claimId(s.id, `${p}.id`)) {
      const lower = s.id.toLowerCase();
      if (spaceIdsLower.has(lower)) err(`${p}.id`, `duplicate space id "${s.id}" (case-insensitive collision on APFS)`);
      else {
        spaceIdsLower.add(lower);
        spaceIds.add(s.id);
      }
    }
    if (typeof s.name !== 'string' || !s.name.trim()) err(`${p}.name`, 'a space needs a name');
    if (s.color === undefined) {
      (s as SpaceDef).color = '#818c97';
      warn(`${p}.color`, 'no colour given; using grey');
    } else if (typeof s.color !== 'string' || !COLOR_RE.test(s.color)) err(`${p}.color`, 'expected a colour such as "#46b98f"');
    if (s.icon_background !== undefined && (typeof s.icon_background !== 'string' || !COLOR_RE.test(s.icon_background))) err(`${p}.icon_background`, 'expected a colour such as "#46b98f"');
    icon(s, `${p}.icon`);
    if (s.app_bar !== undefined && !(Array.isArray(s.app_bar) && s.app_bar.every((g) => typeof g === 'string'))) err(`${p}.app_bar`, 'expected a list of template and app group ids');
    if (s.incognito !== undefined && typeof s.incognito !== 'boolean') err(`${p}.incognito`, 'expected true or false');
    if (s.hide_companion !== undefined && typeof s.hide_companion !== 'boolean') err(`${p}.hide_companion`, 'expected true or false');
    if (s.privacy_lock_exempt !== undefined && typeof s.privacy_lock_exempt !== 'boolean') err(`${p}.privacy_lock_exempt`, 'expected true or false');
    if (s.ghosted_expires_at !== undefined) {
      if (typeof s.ghosted_expires_at !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(s.ghosted_expires_at) || Number.isNaN(Date.parse(s.ghosted_expires_at))) {
        err(`${p}.ghosted_expires_at`, 'expected an ISO date such as "2027-01-09"');
      }
    }
    if (s.downloads !== undefined && !isSafeDownloadsPath(s.downloads)) err(`${p}.downloads`, 'expected a folder path under ~/ (excluding ~/Library and dotfiles)');
    if (s.proxy !== undefined && !isValidProxyRule(s.proxy)) err(`${p}.proxy`, 'expected a single proxy URI such as http://host:8080 or socks5://host:1080');
    lifecyclePair(s.lifecycle, `${p}.lifecycle`);
    agentPolicy(s.agent, `${p}.agent`);
    apps(s.apps, `${p}.apps`);
    if (Array.isArray(s.app_groups))
      s.app_groups.forEach((g, j) => {
        const gp = `${p}.app_groups[${j}]`;
        if (!isObject(g)) return err(gp, 'expected an app group: { id, name, apps }');
        claimId(g.id, `${gp}.id`);
        if (typeof g.name !== 'string' || !g.name.trim()) err(`${gp}.name`, 'an app group needs a name');
        if (g.lifecycle !== undefined && !isPolicy(g.lifecycle)) err(`${gp}.lifecycle`, `expected one of ${POLICY_NAMES.join(', ')}`);
        if (g.ghosted_whole_profile !== undefined && typeof g.ghosted_whole_profile !== 'boolean') {
          warn(`${gp}.ghosted_whole_profile`, 'expected true or false; ignored');
          delete g.ghosted_whole_profile;
        }
        if (g.ghosted_expires_at !== undefined) {
          if (
            typeof g.ghosted_expires_at !== 'string' ||
            !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(g.ghosted_expires_at) ||
            Number.isNaN(Date.parse(g.ghosted_expires_at))
          ) {
            err(`${gp}.ghosted_expires_at`, 'expected an ISO date such as "2027-01-09"');
          }
        }
        if (g.apps === undefined) g.apps = [];
        apps(g.apps, `${gp}.apps`);
      });
    else if (s.app_groups !== undefined) err(`${p}.app_groups`, 'expected a list of app groups');
    if (s.variables !== undefined && !(isObject(s.variables) && Object.values(s.variables).every((v) => typeof v === 'string' || typeof v === 'number'))) err(`${p}.variables`, 'expected a mapping of names to values');
    if (s.app_sites !== undefined) {
      if (!isObject(s.app_sites)) err(`${p}.app_sites`, 'expected a mapping of app ids to site lists');
      else for (const [appId, list] of Object.entries(s.app_sites)) sites(list, `${p}.app_sites.${appId}`);
    }
    if (s.templates !== undefined && !(Array.isArray(s.templates) && s.templates.every((t) => typeof t === 'string'))) err(`${p}.templates`, 'expected a list of template ids');
    if (Array.isArray(s.companion_groups))
      s.companion_groups.forEach((g, j) => {
        const gp = `${p}.companion_groups[${j}]`;
        if (!isObject(g)) return err(gp, 'expected a companion group');
        claimId(g.id, `${gp}.id`);
        if (g.incognito !== undefined && typeof g.incognito !== 'boolean') err(`${gp}.incognito`, 'expected true or false');
        if (g.links !== undefined && g.links !== 'left') err(`${gp}.links`, 'expected left');
        apps(g.apps, `${gp}.apps`);
      });
    else if (s.companion_groups !== undefined) err(`${p}.companion_groups`, 'expected a list');
  });

  /* companion_groups: validate per-app space references once all spaceIds are known */
  (config.spaces as unknown[]).forEach((s, i) => {
    if (!isObject(s) || !Array.isArray(s.companion_groups)) return;
    const ownerId = typeof s.id === 'string' ? s.id : '';
    s.companion_groups.forEach((g, j) => {
      if (!isObject(g) || !Array.isArray(g.apps)) return;
      const gp = `spaces[${i}].companion_groups[${j}]`;
      g.apps.forEach((a, k) => {
        if (!isObject(a) || a.space === undefined) return;
        const ap = `${gp}.apps[${k}].space`;
        if (g.incognito) {
          warn(ap, 'incognito companion group keeps its own throwaway identity; space ignored');
          delete a.space;
        } else if (typeof a.space !== 'string' || !spaceIds.has(a.space)) {
          warn(ap, `no space with id ${JSON.stringify(a.space)}; using ${ownerId || 'group space'}`);
          delete a.space;
        }
      });
    });
  });

  /* rail: every space appears exactly once */
  if (!Array.isArray(config.rail)) {
    if (config.rail !== undefined) err('rail', 'expected a list');
    config.rail = [];
  }
  const placed = new Set<string>();
  const rail: RailEntry[] = [];
  (config.rail as unknown[]).forEach((e, i) => {
    const p = `rail[${i}]`;
    if (!isObject(e)) return err(p, 'expected group, separator or spaces');
    const listed = (v: unknown): string[] => {
      if (v === undefined) return [];
      if (!Array.isArray(v)) {
        err(`${p}.spaces`, 'expected a list of space ids');
        return [];
      }
      const out: string[] = [];
      for (const id of v) {
        if (typeof id !== 'string' || !spaceIds.has(id)) warn(`${p}.spaces`, `no space with id ${JSON.stringify(id)}; left out`);
        else if (placed.has(id)) warn(`${p}.spaces`, `space ${id} is in the rail twice; kept the first`);
        else {
          placed.add(id);
          out.push(id);
        }
      }
      return out;
    };
    if ('group' in e) {
      const g = e.group;
      if (!isObject(g) || typeof g.name !== 'string') return err(`${p}.group`, 'expected { id, name }');
      claimId(g.id, `${p}.group.id`);
      if (g.collapsed !== undefined && typeof g.collapsed !== 'boolean') err(`${p}.group.collapsed`, 'expected true or false');
      if (g.pinned !== undefined && typeof g.pinned !== 'boolean') err(`${p}.group.pinned`, 'expected true or false');
      if (g.search !== undefined && typeof g.search !== 'boolean') err(`${p}.group.search`, 'expected true or false');
      if (g.recent_window !== undefined) {
        const min = typeof g.recent_window === 'string' ? parseDuration(g.recent_window) : null;
        if (min === null || !Number.isFinite(min) || min <= 0) err(`${p}.group.recent_window`, 'expected a positive duration such as 24h or 7d');
      }
      if (g.templates !== undefined && !(Array.isArray(g.templates) && g.templates.every((t) => typeof t === 'string'))) {
        err(`${p}.group.templates`, 'expected a list of template ids');
      }
      rail.push({ ...e, group: g as GroupDef, spaces: listed(e.spaces) });
    } else if ('separator' in e) {
      claimId(e.separator, `${p}.separator`);
      rail.push(e as RailEntry);
    } else if ('agent' in e) {
      // Until Phase 2 the rail could hold an agent's entry. The agent area is always last now,
      // drawn from `agents:` and from what's lent, so the entry has nothing to say.
      warn(`${p}.agent`, 'the agent area is always at the bottom of the rail now; this entry is dropped');
    } else if ('spaces' in e) {
      const spaces = listed(e.spaces);
      if (spaces.length) rail.push({ ...e, spaces });
    } else err(p, 'expected group, separator or spaces');
  });
  const missing = [...spaceIds].filter((id) => !placed.has(id));
  if (missing.length) {
    warn('rail', `${missing.length === 1 ? 'space' : 'spaces'} ${missing.join(', ')} not in the rail; added at the end`);
    rail.push({ spaces: missing });
  }
  config.rail = rail;

  /* link_rules: explicit opt-in host -> space routing rules (decision D36) */
  if (config.link_rules !== undefined) {
    if (!Array.isArray(config.link_rules)) {
      err('link_rules', 'expected a list of { host, space }');
    } else {
      const seenHosts = new Set<string>();
      const validRules: { host: string; space: string }[] = [];
      config.link_rules.forEach((r, i) => {
        const p = `link_rules[${i}]`;
        if (!isObject(r)) {
          warn(p, 'expected { host, space }; ignored');
          return;
        }
        if (typeof r.host === 'string' && r.host.includes('*')) {
          warn(`${p}.host`, `wildcard host ${JSON.stringify(r.host)} is not supported (link_rules uses exact hostnames only); ignored`);
          return;
        }
        const host = normalizeLinkHost(r.host);
        if (!host) {
          warn(`${p}.host`, 'expected a valid hostname such as "example.com"; ignored');
          return;
        }
        if (isSharedSignInHost(host)) {
          warn(`${p}.host`, `"${host}" is a shared sign-in host and cannot be auto-routed; ignored`);
          return;
        }
        if (typeof r.space !== 'string' || !r.space.trim()) {
          warn(`${p}.space`, 'expected a space id; ignored');
          return;
        }
        if (seenHosts.has(host)) {
          warn(`${p}.host`, `duplicate link rule for "${host}"; kept the first`);
          return;
        }
        seenHosts.add(host);
        if (!spaceIds.has(r.space)) {
          warn(`${p}.space`, `no space with id ${JSON.stringify(r.space)}; rule kept as stale (falls back to Space Picker)`);
        }
        validRules.push({ host, space: r.space });
      });
      config.link_rules = validRules;
    }
  }

  if (config.sources !== undefined && !Array.isArray(config.sources)) err('sources', 'expected a list');
  if (config.overrides !== undefined && !isObject(config.overrides)) err('overrides', 'expected a mapping');

  const failed = issues.some((x) => x.level === 'error');
  return { config: failed ? null : (config as unknown as Config), issues };
}

/* ---------- what the config resolves to ---------- */

export type Resolved = {
  policies: PolicyTable;
  graceMin: number;
  // Minutes a space may sit unused before it sleeps. Infinity: never.
  spaceSleepMin: number;
  searchUrl: string;
  // Each download asks where to save, instead of going straight to its space's folder.
  askWhereToSave: boolean;
  theme: ThemePref;
  global: { apps?: PolicyName; tabs?: PolicyName };
};

// The timings and defaults in effect: the built-in defaults (decision D11) with the file's on top.
export function resolveDefaults(config: Config): Resolved {
  const policies: PolicyTable = structuredClone(DEFAULT_POLICIES);
  const d = config.defaults ?? {};
  for (const name of ['standard', 'aggressive', 'ephemeral'] as const) {
    const t = d.policies?.[name];
    if (!t) continue;
    const set = (key: 'freeze' | 'sleep' | 'close', text: string | undefined) => {
      const min = text === undefined ? null : parseDuration(text);
      if (min !== null) policies[name][key] = min;
    };
    set('freeze', t.freeze_after);
    set('sleep', t.sleep_after);
    set('close', t.close_after);
  }
  return {
    policies,
    graceMin: parseDuration(d.media_grace_after_pause) ?? DEFAULT_GRACE_MIN,
    spaceSleepMin: parseDuration(d.space_sleep_after) ?? DEFAULT_SPACE_SLEEP_MIN,
    searchUrl: d.search_url ?? DEFAULT_SEARCH_URL,
    askWhereToSave: d.ask_where_to_save === true,
    theme: d.theme ?? 'system',
    global: { apps: d.lifecycle?.apps, tabs: d.lifecycle?.tabs },
  };
}

// Two hours: long enough that a client you're going back and forth with never sleeps, short
// enough that a dozen spaces opened in the morning aren't a dozen 1Password workers by evening.
export const DEFAULT_SPACE_SLEEP_MIN = 120;

export const ONEPASSWORD_STORE_ID = 'aeblfdkhhhdcdjpifhhbdiojplfjncoa'; // 1Password – Password Manager

// Which extensions a space runs: the carry-along ones it hasn't switched off, and its own.
export function extensionsFor(config: Config, spaceId: string): ExtensionDef[] {
  return (config.extensions ?? []).filter((x) => {
    if (!x.store_id && !x.path) return false;
    if (x.disabled_in?.includes(spaceId)) return false;
    return x.mode === 'carry_along' || (x.spaces ?? []).includes(spaceId);
  });
}

// What a new install starts with: two spaces to try isolation with, and 1Password everywhere.
export function defaultConfig(): Config {
  return {
    version: 1,
    defaults: {
      lifecycle: { apps: 'standard', tabs: 'standard' },
      policies: {
        standard: { freeze_after: '10m', sleep_after: '60m' },
        aggressive: { freeze_after: '1m', sleep_after: '5m' },
        ephemeral: { freeze_after: '1m', sleep_after: '5m', close_after: '10m' },
      },
      media_grace_after_pause: '30m',
      space_sleep_after: '2h',
    },
    site_rules: [],
    extensions: [{ id: 'ext-1password', name: '1Password', mode: 'carry_along', store_id: ONEPASSWORD_STORE_ID }],
    templates: [],
    rail: [{ group: { id: 'grp-internal', name: 'Internal', collapsed: false }, spaces: ['sp-work', 'sp-personal'] }],
    spaces: [
      { id: 'sp-work', name: 'Work', color: '#5e8ff0', apps: [] },
      { id: 'sp-personal', name: 'Personal', color: '#e2a84f', apps: [] },
    ],
  };
}
