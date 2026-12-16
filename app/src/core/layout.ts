// Edits to the layout: spaces, the rail, groups and apps. Every function takes a config and returns
// a new one; nothing is changed in place and nothing reorders itself. Pure: no Electron, no Node.

import type { AgentDef, AppDef, AppGroupDef, CompanionAppDef, CompanionGroupDef, Config, GroupDef, RailEntry, SpaceDef, TemplateDef } from './types.ts';
import type { ThemePref } from './theme.ts';
import { isGroupEntry, isSeparatorEntry, isSpacesEntry } from './types.ts';
import { MAX_SITES, normalizeSites } from './sites.ts';

// 12 space colours computed from OKLCH at L 0.70, C 0.13, hues 0°, 30°, …, 330°
// (gamut-clamped with core/tone.ts fromOklch). Grey #818c97 stays the missing-colour fallback.
export const SPACE_COLORS = [
  '#df7a9b', // oklch(0.70 0.13 0)   Rose
  '#e47d6d', // oklch(0.70 0.13 30)  Coral
  '#d98941', // oklch(0.70 0.13 60)  Amber
  '#be9a2a', // oklch(0.70 0.13 90)  Ochre
  '#94aa44', // oklch(0.70 0.13 120) Olive
  '#5cb572', // oklch(0.70 0.13 150) Emerald
  '#00b8a1', // oklch(0.70 0.13 180) Teal
  '#00b3cb', // oklch(0.70 0.13 210) Cyan
  '#44a8e7', // oklch(0.70 0.13 240) Azure
  '#7f99ef', // oklch(0.70 0.13 270) Indigo
  '#ab8be3', // oklch(0.70 0.13 300) Violet
  '#cb7fc5', // oklch(0.70 0.13 330) Orchid
];

const clone = <T>(v: T): T => structuredClone(v);

export function spaceById(config: Config, id: string): SpaceDef | undefined {
  return config.spaces.find((s) => s.id === id);
}

// Every space ID in the order the rail shows them.
export function railOrder(config: Config): string[] {
  const out: string[] = [];
  for (const e of config.rail) if ('spaces' in e) out.push(...e.spaces);
  return out;
}

export function nextColor(config: Config): string {
  const used = new Set(config.spaces.map((s) => s.color.toLowerCase()));
  return SPACE_COLORS.find((c) => !used.has(c)) ?? SPACE_COLORS[config.spaces.length % SPACE_COLORS.length]!;
}

// One or two letters for a space's or app's tile: "Contoso" → "C", "M365 Admin" → "MA".
export function abbreviation(name: string): string {
  const words = name.trim().split(/[\s._-]+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return [...words[0]!][0]!.toUpperCase();
  return ([...words[0]!][0]! + [...words[1]!][0]!).toUpperCase();
}

function removeFromRail(rail: RailEntry[], spaceId: string): RailEntry[] {
  const out: RailEntry[] = [];
  for (const e of rail) {
    if (!('spaces' in e)) {
      out.push(e);
      continue;
    }
    const spaces = e.spaces.filter((s) => s !== spaceId);
    // A loose run of spaces that is now empty goes away; an empty group stays, since you made it.
    if (isSpacesEntry(e) && spaces.length === 0) continue;
    out.push({ ...e, spaces });
  }
  return out;
}

export type Place =
  | { before: string } // before this space, in whatever entry holds it; or loose, just above this separator
  | { group: string } // at the end of this group
  | { end: true }; // at the end of the rail, outside any group

function insertIntoRail(rail: RailEntry[], spaceId: string, place: Place): RailEntry[] {
  const out = rail.map((e) => ('spaces' in e ? { ...e, spaces: [...e.spaces] } : e));
  if ('before' in place) {
    for (const e of out) {
      if (!('spaces' in e)) continue;
      const i = e.spaces.indexOf(place.before);
      if (i >= 0) {
        e.spaces.splice(i, 0, spaceId);
        return out;
      }
    }
    // Before a separator: loose, just above the line.
    const at = out.findIndex((e) => isSeparatorEntry(e) && e.separator === place.before);
    if (at >= 0) {
      const above = out[at - 1];
      if (above && isSpacesEntry(above)) above.spaces.push(spaceId);
      else out.splice(at, 0, { spaces: [spaceId] });
      return out;
    }
  } else if ('group' in place) {
    const g = out.find((e) => isGroupEntry(e) && e.group.id === place.group);
    if (g && 'spaces' in g) {
      g.spaces.push(spaceId);
      return out;
    }
  }
  const last = out[out.length - 1];
  if (last && isSpacesEntry(last)) last.spaces.push(spaceId);
  else out.push({ spaces: [spaceId] });
  return out;
}

// Additively attaches any valid group templates onto `space` (never strips existing templates).
function inheritGroupTemplates(config: Config, spaceId: string): void {
  const dest = config.rail.find((e) => isGroupEntry(e) && e.spaces.includes(spaceId));
  if (!dest || !isGroupEntry(dest) || !dest.group.templates?.length) return;
  const space = config.spaces.find((s) => s.id === spaceId);
  if (!space) return;
  const knownTemplates = new Set((config.templates ?? []).map((t) => t.id));
  const existing = space.templates ? [...space.templates] : [];
  let changed = false;
  for (const tid of dest.group.templates) {
    if (!knownTemplates.has(tid) || existing.includes(tid)) continue;
    existing.push(tid);
    changed = true;
  }
  if (changed) space.templates = existing;
}

export function addSpace(config: Config, space: SpaceDef, place: Place = { end: true }): Config {
  if (spaceById(config, space.id)) throw new Error(`a space with id ${space.id} already exists`);
  const next = clone(config);
  next.spaces.push(space);
  next.rail = insertIntoRail(next.rail, space.id, place);
  inheritGroupTemplates(next, space.id);
  return next;
}

export function removeSpace(config: Config, id: string): Config {
  const next = clone(config);
  next.spaces = next.spaces.filter((s) => s.id !== id);
  next.rail = removeFromRail(next.rail, id);
  for (const s of next.spaces) {
    if (!s.companion_groups?.length) continue;
    s.companion_groups = s.companion_groups
      .map((g) => ({ ...g, apps: g.apps.filter((a) => a.space !== id) }))
      .filter((g) => g.apps.length > 0);
    if (!s.companion_groups.length) delete s.companion_groups;
  }
  return next;
}

export function updateSpace(config: Config, id: string, patch: Partial<Omit<SpaceDef, 'id'>>): Config {
  const next = clone(config);
  const space = next.spaces.find((s) => s.id === id);
  if (!space) throw new Error(`no space ${id}`);
  Object.assign(space, patch);
  for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete (space as Record<string, unknown>)[k];
  return next;
}

export function moveSpace(config: Config, id: string, place: Place): Config {
  if (!spaceById(config, id)) throw new Error(`no space ${id}`);
  if ('before' in place && place.before === id) return config;
  const next = clone(config);
  next.rail = insertIntoRail(removeFromRail(next.rail, id), id, place);
  inheritGroupTemplates(next, id);
  return next;
}

export function addGroup(config: Config, group: GroupDef): Config {
  const next = clone(config);
  next.rail.push({ group: { ...group, collapsed: false }, spaces: [] });
  return next;
}

export function updateGroup(config: Config, id: string, patch: Partial<Omit<GroupDef, 'id'>>): Config {
  const next = clone(config);
  const entry = next.rail.find((e) => isGroupEntry(e) && e.group.id === id);
  if (!entry || !isGroupEntry(entry)) throw new Error(`no group ${id}`);
  Object.assign(entry.group, patch);
  for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete (entry.group as Record<string, unknown>)[k];
  return next;
}

// Assigns or unassigns a default template on a rail group.
export function setGroupTemplate(config: Config, groupId: string, templateId: string, on: boolean): Config {
  if (on && !config.templates?.some((t) => t.id === templateId)) throw new Error(`no template ${templateId}`);
  const next = clone(config);
  const entry = next.rail.find((e) => isGroupEntry(e) && e.group.id === groupId);
  if (!entry || !isGroupEntry(entry)) throw new Error(`no group ${groupId}`);
  const list = (entry.group.templates ?? []).filter((t) => t !== templateId);
  if (on) list.push(templateId);
  if (list.length) entry.group.templates = list;
  else delete entry.group.templates;
  return next;
}

// Removing a group keeps its spaces: they stay where the group was, as a loose run.
export function removeGroup(config: Config, id: string): Config {
  const next = clone(config);
  next.rail = next.rail.flatMap((e): RailEntry[] => {
    if (!isGroupEntry(e) || e.group.id !== id) return [e];
    return e.spaces.length ? [{ spaces: e.spaces }] : [];
  });
  return next;
}

export function addSeparator(config: Config, id: string): Config {
  const next = clone(config);
  next.rail.push({ separator: id });
  return next;
}

export function removeSeparator(config: Config, id: string): Config {
  const next = clone(config);
  next.rail = next.rail.filter((e) => !('separator' in e && e.separator === id));
  return next;
}

// Loose runs of spaces that have come to sit next to each other are one run, and an empty one is
// nothing: the rail has no structure you can't see.
function tidyRail(rail: RailEntry[]): RailEntry[] {
  const out: RailEntry[] = [];
  for (const e of rail) {
    const last = out[out.length - 1];
    if (isSpacesEntry(e) && last && isSpacesEntry(last)) last.spaces.push(...e.spaces);
    else if (!(isSpacesEntry(e) && e.spaces.length === 0)) out.push(isSpacesEntry(e) ? { spaces: [...e.spaces] } : e);
  }
  return out;
}

// Moves a group (with its spaces) or a separator: before another group or separator, before a
// space, or to the end. Before a loose space the run splits there; a space inside a group stands
// for its group, since a group can't sit inside another.
export function moveRailEntry(config: Config, id: string, beforeId: string | null): Config {
  if (id === beforeId) return config;
  const is = (e: RailEntry, x: string): boolean => (isGroupEntry(e) && e.group.id === x) || (isSeparatorEntry(e) && e.separator === x);
  const next = clone(config);
  const from = next.rail.findIndex((e) => is(e, id));
  if (from < 0) throw new Error(`no group or separator ${id}`);
  const entry = next.rail[from]!;
  if (beforeId !== null && isGroupEntry(entry) && entry.spaces.includes(beforeId)) return config;
  next.rail.splice(from, 1);
  let to = next.rail.length;
  if (beforeId !== null) {
    const direct = next.rail.findIndex((e) => is(e, beforeId));
    const holder = next.rail.findIndex((e) => 'spaces' in e && e.spaces.includes(beforeId));
    if (direct >= 0) to = direct;
    else if (holder >= 0) {
      const h = next.rail[holder]!;
      const at = 'spaces' in h ? h.spaces.indexOf(beforeId) : 0;
      to = holder;
      if (isSpacesEntry(h) && at > 0) {
        next.rail.splice(holder + 1, 0, { spaces: h.spaces.splice(at) });
        to = holder + 1;
      }
    } else throw new Error(`nothing in the rail called ${beforeId}`);
  }
  next.rail.splice(to, 0, entry);
  next.rail = tidyRail(next.rail);
  return next;
}

/* ---------- apps ---------- */

// An app sits loose on the app bar or inside one of the space's local app groups.
function listsOf(space: SpaceDef): AppDef[][] {
  return [(space.apps ??= []), ...(space.app_groups ?? []).map((g) => (g.apps ??= []))];
}

function locate(space: SpaceDef, appId: string): { list: AppDef[]; index: number } | null {
  for (const list of listsOf(space)) {
    const index = list.findIndex((a) => a.id === appId);
    if (index >= 0) return { list, index };
  }
  return null;
}

function spaceIn(config: Config, spaceId: string): SpaceDef {
  const space = config.spaces.find((s) => s.id === spaceId);
  if (!space) throw new Error(`no space ${spaceId}`);
  return space;
}

export function addApp(config: Config, spaceId: string, app: AppDef): Config {
  const next = clone(config);
  (spaceIn(next, spaceId).apps ??= []).push(app);
  return next;
}

// Stores remembered extra sites for a template app inside a single space only, never mutating
// config.templates or widening any other space that places the same template.
function spaceAppSitesOf(space: SpaceDef, appId: string): string[] {
  return space.app_sites && Object.hasOwn(space.app_sites, appId) ? (space.app_sites[appId] ?? []) : [];
}

function dropSpaceAppSites(space: SpaceDef, appId: string): void {
  if (!space.app_sites || !Object.hasOwn(space.app_sites, appId)) return;
  delete space.app_sites[appId];
  if (!Object.keys(space.app_sites).length) delete space.app_sites;
}

function mergeAppSites(app: AppDef, extra: readonly string[]): AppDef {
  const merged = normalizeSites([...(app.sites ?? []), ...extra]).slice(0, MAX_SITES);
  const out: AppDef = { ...app };
  if (merged.length) out.sites = merged;
  else delete out.sites;
  return out;
}

export function updateSpaceAppSites(config: Config, spaceId: string, appId: string, sites: string[] | undefined): Config {
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  const clean = sites ? normalizeSites(sites).slice(0, MAX_SITES) : [];
  if (clean.length) {
    if (!space.app_sites) space.app_sites = {};
    Object.defineProperty(space.app_sites, appId, { value: clean, enumerable: true, writable: true, configurable: true });
  } else {
    dropSpaceAppSites(space, appId);
  }
  return next;
}

export function updateApp(config: Config, spaceId: string, appId: string, patch: Partial<Omit<AppDef, 'id'>>): Config {
  const next = clone(config);
  const at = locate(spaceIn(next, spaceId), appId);
  if (!at) throw new Error(`no app ${appId} in ${spaceId}`);
  const app = at.list[at.index]!;
  Object.assign(app, patch);
  for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete (app as Record<string, unknown>)[k];
  return next;
}

export function removeApp(config: Config, spaceId: string, appId: string): Config {
  const next = clone(config);
  const at = locate(spaceIn(next, spaceId), appId);
  if (at) at.list.splice(at.index, 1);
  return next;
}

// Puts an app before another one, wherever that one is, or at the end of the loose apps.
export function moveApp(config: Config, spaceId: string, appId: string, beforeId: string | null): Config {
  if (beforeId === appId) return config;
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  const from = locate(space, appId);
  if (!from) return config;
  const [app] = from.list.splice(from.index, 1);
  const to = beforeId === null ? null : locate(space, beforeId);
  if (to) to.list.splice(to.index, 0, app!);
  else (space.apps ??= []).push(app!);
  return next;
}

/* ---------- local app groups ---------- */

export function addAppGroup(config: Config, spaceId: string, group: { id: string; name: string }): Config {
  const next = clone(config);
  (spaceIn(next, spaceId).app_groups ??= []).push({ ...group, apps: [] });
  return next;
}

export function updateAppGroup(config: Config, spaceId: string, groupId: string, patch: { name?: string; lifecycle?: AppGroupDef['lifecycle'] }): Config {
  const next = clone(config);
  const group = spaceIn(next, spaceId).app_groups?.find((g) => g.id === groupId);
  if (!group) throw new Error(`no app group ${groupId} in ${spaceId}`);
  Object.assign(group, patch);
  if ('lifecycle' in patch && patch.lifecycle === undefined) delete group.lifecycle;
  return next;
}

// Removing a group keeps its apps: they go back to the loose apps, in order.
export function removeAppGroup(config: Config, spaceId: string, groupId: string): Config {
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  const group = space.app_groups?.find((g) => g.id === groupId);
  if (!group) return config;
  (space.apps ??= []).push(...group.apps);
  space.app_groups = space.app_groups!.filter((g) => g.id !== groupId);
  if (!space.app_groups.length) delete space.app_groups;
  setBarOrder(next, space, barOrder(next, space));
  return next;
}

// Moves an app to the end of a group, or out of every group with null.
export function setAppGroup(config: Config, spaceId: string, appId: string, groupId: string | null): Config {
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  const from = locate(space, appId);
  const target = groupId === null ? (space.apps ??= []) : space.app_groups?.find((g) => g.id === groupId)?.apps;
  if (!from || !target) throw new Error(`can't move app ${appId} to ${groupId ?? 'no group'}`);
  if (from.list === target) return config;
  const [app] = from.list.splice(from.index, 1);
  target.push(app!);
  return next;
}

// Moves `id` so it sits before `beforeId` (or at the end) in a list of IDs.
export function moveInList(list: string[], id: string, beforeId: string | null): string[] {
  if (id === beforeId || !list.includes(id)) return list;
  const out = list.filter((x) => x !== id);
  const to = beforeId === null ? -1 : out.indexOf(beforeId);
  if (to < 0) out.push(id);
  else out.splice(to, 0, id);
  return out;
}

/* ---------- the order of the groups on the app bar ---------- */

// The groups on a space's app bar in the order they're shown: template placements and local
// groups together. The ones named in app_bar come first, in that order; the rest follow,
// templates before local groups. Loose apps always come after every group.
export function barOrder(config: Config, space: SpaceDef, listed: string[] | undefined = space.app_bar): string[] {
  const have = [...new Set([...(space.templates ?? []).filter((t) => config.templates?.some((x) => x.id === t)), ...(space.app_groups ?? []).map((g) => g.id)])];
  const first = [...new Set(listed ?? [])].filter((id) => have.includes(id));
  return [...first, ...have.filter((id) => !first.includes(id))];
}

// The order is written down only when it differs from the one the app bar would have anyway.
function setBarOrder(config: Config, space: SpaceDef, order: string[]): void {
  const wanted = barOrder(config, space, order);
  if (wanted.join('\n') === barOrder(config, space, []).join('\n')) delete space.app_bar;
  else space.app_bar = wanted;
}

export function moveBarGroup(config: Config, spaceId: string, id: string, beforeId: string | null): Config {
  if (id === beforeId) return config;
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  const order = barOrder(next, space);
  if (!order.includes(id)) throw new Error(`no group ${id} on the app bar of ${spaceId}`);
  setBarOrder(next, space, moveInList(order, id, beforeId));
  return next;
}

/* ---------- importing another config ---------- */

// Merges another config into this one: spaces, templates, extensions and site rules that aren't
// here yet are added, and nothing that is here changes. A new space goes into the group it was in
// if this layout has that group, and otherwise comes with its group.
export function mergeConfig(current: Config, incoming: Config): { config: Config; added: { spaces: number; templates: number; extensions: number; rules: number } } {
  const next = clone(current);
  const added = { spaces: 0, templates: 0, extensions: 0, rules: 0 };
  const have = new Set(next.spaces.map((s) => s.id));
  const fresh = new Map(incoming.spaces.filter((s) => !have.has(s.id)).map((s) => [s.id, s]));
  for (const entry of incoming.rail) {
    if (!('spaces' in entry)) continue;
    const ids = entry.spaces.filter((id) => fresh.has(id));
    if (!ids.length) continue;
    const mine = isGroupEntry(entry) ? next.rail.find((e) => isGroupEntry(e) && e.group.id === entry.group.id) : undefined;
    if (mine && 'spaces' in mine) mine.spaces.push(...ids);
    else if (isGroupEntry(entry)) next.rail.push({ group: clone(entry.group), spaces: ids });
    else next.rail.push({ spaces: ids });
    for (const id of ids) {
      next.spaces.push(clone(fresh.get(id)!));
      added.spaces += 1;
    }
  }
  const addById = <T extends { id: string }>(mineList: T[] | undefined, theirs: T[] | undefined): { list: T[] | undefined; n: number } => {
    const out = [...(mineList ?? [])];
    const ids = new Set(out.map((x) => x.id));
    const more = (theirs ?? []).filter((x) => !ids.has(x.id));
    return { list: out.length || more.length ? [...out, ...clone(more)] : mineList, n: more.length };
  };
  const t = addById(next.templates, incoming.templates);
  if (t.list) next.templates = t.list;
  added.templates = t.n;
  const x = addById(next.extensions, incoming.extensions);
  if (x.list) next.extensions = x.list;
  added.extensions = x.n;
  const rules = new Set((next.site_rules ?? []).map((r) => r.match));
  const moreRules = (incoming.site_rules ?? []).filter((r) => !rules.has(r.match));
  if (moreRules.length) next.site_rules = [...(next.site_rules ?? []), ...clone(moreRules)];
  added.rules = moreRules.length;
  const linkHosts = new Set((next.link_rules ?? []).map((r) => r.host.toLowerCase()));
  const moreLinkRules = (incoming.link_rules ?? []).filter((r) => !linkHosts.has(r.host.toLowerCase()));
  if (moreLinkRules.length) next.link_rules = [...(next.link_rules ?? []), ...clone(moreLinkRules)];
  return { config: next, added };
}

/* ---------- template groups: golden images (decision D4) ---------- */

const VARIABLE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

// Fills a template URL's {{variables}} from a space. `needs` names the first one the space lacks.
export function fillUrl(url: string, variables: Record<string, string> | undefined): { url: string; needs: string | null } {
  let needs: string | null = null;
  const filled = url.replace(VARIABLE, (_m, name: string) => {
    const v = variables?.[name];
    if (v === undefined || v === '') needs ??= name;
    return v === undefined ? '' : encodeURIComponent(String(v)).replace(/%2E/gi, '.');
  });
  return { url: filled, needs };
}

// The reverse: puts {{variables}} back where a space's values appear, so a page marked as home
// in Contoso's tenant becomes a template URL that opens the right tenant everywhere.
export function unfillUrl(url: string, variables: Record<string, string> | undefined): string {
  const entries = Object.entries(variables ?? {})
    .map(([name, value]) => [name, String(value)] as const)
    .filter(([, value]) => value.length >= 3)
    .sort((a, b) => b[1].length - a[1].length);
  let out = url;
  for (const [name, value] of entries) out = out.split(value).join(`{{${name}}}`);
  return out;
}

// The spaces a template is placed in.
export function templateSpaces(config: Config, templateId: string): string[] {
  return config.spaces.filter((s) => s.templates?.includes(templateId)).map((s) => s.id);
}

// Every change to a template counts: its version goes up by one, so you can tell which image a
// space is showing and roll the template back as a whole.
function editTemplate(config: Config, templateId: string, fn: (t: TemplateDef) => void): Config {
  const next = clone(config);
  const tpl = next.templates?.find((t) => t.id === templateId);
  if (!tpl) throw new Error(`no template ${templateId}`);
  fn(tpl);
  tpl.version = (tpl.version ?? 1) + 1;
  return next;
}

export function updateTemplate(config: Config, templateId: string, patch: { name: string }): Config {
  return editTemplate(config, templateId, (t) => Object.assign(t, patch));
}

export function addTemplateApp(config: Config, templateId: string, app: AppDef): Config {
  return editTemplate(config, templateId, (t) => t.apps.push(app));
}

// A space's own app moves into a template the space has. From then on it's in every space the
// template is placed in, and where this space's own values stood in its address there are
// {{variables}}, so each space opens its own.
export function moveAppToTemplate(config: Config, spaceId: string, appId: string, templateId: string, newAppId: string): Config {
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  if (!space.templates?.includes(templateId)) throw new Error(`template ${templateId} isn't placed in ${spaceId}`);
  const at = locate(space, appId);
  if (!at) throw new Error(`no app ${appId} in ${spaceId}`);
  const [app] = at.list.splice(at.index, 1);
  const carried = mergeAppSites({ ...app!, id: newAppId, url: unfillUrl(app!.url, space.variables) }, spaceAppSitesOf(space, appId));
  dropSpaceAppSites(space, appId);
  return editTemplate(next, templateId, (t) => t.apps.push(carried));
}

export function updateTemplateApp(config: Config, templateId: string, appId: string, patch: Partial<Omit<AppDef, 'id'>>): Config {
  return editTemplate(config, templateId, (t) => {
    const app = t.apps.find((a) => a.id === appId);
    if (!app) throw new Error(`no app ${appId} in template ${templateId}`);
    Object.assign(app, patch);
    for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete (app as Record<string, unknown>)[k];
  });
}

export function removeTemplateApp(config: Config, templateId: string, appId: string): Config {
  return editTemplate(config, templateId, (t) => (t.apps = t.apps.filter((a) => a.id !== appId)));
}

export function moveTemplateApp(config: Config, templateId: string, appId: string, beforeId: string | null): Config {
  if (appId === beforeId) return config;
  return editTemplate(config, templateId, (t) => {
    const from = t.apps.findIndex((a) => a.id === appId);
    if (from < 0) throw new Error(`no app ${appId} in template ${templateId}`);
    const [app] = t.apps.splice(from, 1);
    const to = beforeId === null ? -1 : t.apps.findIndex((a) => a.id === beforeId);
    if (to < 0) t.apps.push(app!);
    else t.apps.splice(to, 0, app!);
  });
}

// Placing a template in a space is the space's choice, so it doesn't change the template.
export function placeTemplate(config: Config, spaceId: string, templateId: string): Config {
  if (!config.templates?.some((t) => t.id === templateId)) throw new Error(`no template ${templateId}`);
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  if (!space.templates?.includes(templateId)) (space.templates ??= []).push(templateId);
  return next;
}

export function unplaceTemplate(config: Config, spaceId: string, templateId: string): Config {
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  space.templates = (space.templates ?? []).filter((t) => t !== templateId);
  if (!space.templates.length) delete space.templates;
  setBarOrder(next, space, barOrder(next, space));
  return next;
}

// Removes the template itself, and so its apps from every space. Sign-ins stay: they belong to
// the spaces, not the apps.
export function removeTemplate(config: Config, templateId: string): Config {
  const next = clone(config);
  next.templates = (next.templates ?? []).filter((t) => t.id !== templateId);
  for (const space of next.spaces) {
    if (!space.templates) continue;
    space.templates = space.templates.filter((t) => t !== templateId);
    if (!space.templates.length) delete space.templates;
    setBarOrder(next, space, barOrder(next, space));
  }
  for (const entry of next.rail) {
    if (!isGroupEntry(entry) || !entry.group.templates) continue;
    entry.group.templates = entry.group.templates.filter((t) => t !== templateId);
    if (!entry.group.templates.length) delete entry.group.templates;
  }
  return next;
}

// Detach: one space's placement becomes a local app group of its own, with the template's apps
// as they stand now and this space's variables filled in. Explicit and one-way: it stops updating.
export function detachTemplate(config: Config, spaceId: string, templateId: string, ids: { group: string; app: (templateAppId: string) => string }): Config {
  const tpl = config.templates?.find((t) => t.id === templateId);
  if (!tpl) throw new Error(`no template ${templateId}`);
  // The group stays where the template was on the app bar.
  const was = barOrder(config, spaceIn(config, spaceId)).map((id) => (id === templateId ? ids.group : id));
  const next = unplaceTemplate(config, spaceId, templateId);
  const space = spaceIn(next, spaceId);
  const apps = tpl.apps
    .filter((a) => !fillUrl(a.url, space.variables).needs)
    .map((a) => {
      const carried = mergeAppSites({ ...clone(a), id: ids.app(a.id), url: fillUrl(a.url, space.variables).url }, spaceAppSitesOf(space, a.id));
      dropSpaceAppSites(space, a.id);
      return carried;
    });
  (space.app_groups ??= []).push({ id: ids.group, name: tpl.name, apps });
  setBarOrder(next, space, was);
  return next;
}

// The other direction: a local app group becomes a template, placed in the space it came from.
// From then on it can be placed in other spaces, and all of them show the same thing.
export function groupToTemplate(config: Config, spaceId: string, groupId: string, templateId: string): Config {
  const next = clone(config);
  const space = spaceIn(next, spaceId);
  const group = space.app_groups?.find((g) => g.id === groupId);
  if (!group) throw new Error(`no app group ${groupId} in ${spaceId}`);
  // The template stays where the group was on the app bar.
  const was = barOrder(next, space).map((id) => (id === groupId ? templateId : id));
  space.app_groups = space.app_groups!.filter((g) => g.id !== groupId);
  if (!space.app_groups.length) delete space.app_groups;
  const carriedApps = group.apps.map((a) => {
    const carried = mergeAppSites({ ...a, url: unfillUrl(a.url, space.variables) }, spaceAppSitesOf(space, a.id));
    dropSpaceAppSites(space, a.id);
    return carried;
  });
  (next.templates ??= []).push({ id: templateId, version: 1, name: group.name, apps: carriedApps });
  (space.templates ??= []).push(templateId);
  setBarOrder(next, space, was);
  return next;
}

/* ---------- extensions ---------- */

// What someone pastes to add an extension: a Chrome Web Store link or ID, or a folder.
export function parseExtensionSource(text: string): { store_id: string } | { path: string } | null {
  const t = text.trim();
  if (/^[a-p]{32}$/.test(t)) return { store_id: t };
  const m = /^https:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)\/detail\/(?:[^/]+\/)?([a-p]{32})(?:[/?#]|$)/.exec(t);
  if (m) return { store_id: m[1]! };
  if (/^(\/|~\/)/.test(t)) return { path: t };
  return null;
}

export function addExtension(config: Config, ext: Config['extensions'] extends (infer T)[] | undefined ? T : never): Config {
  const next = clone(config);
  const same = (next.extensions ?? []).some((x) => (ext.store_id && x.store_id === ext.store_id) || (ext.path && x.path === ext.path));
  if (same) throw new Error('that extension is already in the list');
  (next.extensions ??= []).push(ext);
  return next;
}

export function removeExtension(config: Config, extensionId: string): Config {
  const next = clone(config);
  next.extensions = (next.extensions ?? []).filter((x) => x.id !== extensionId);
  return next;
}

// Turns an extension on or off in one space. A carry-along extension is on everywhere except
// where it's switched off; a space-local one is off everywhere except where it's switched on.
export function setExtensionInSpace(config: Config, extensionId: string, spaceId: string, on: boolean): Config {
  const next = clone(config);
  const ext = next.extensions?.find((x) => x.id === extensionId);
  if (!ext) throw new Error(`no extension ${extensionId}`);
  const key = ext.mode === 'carry_along' ? 'disabled_in' : 'spaces';
  const listed = ext.mode === 'carry_along' ? !on : on;
  const list = (ext[key] ?? []).filter((s) => s !== spaceId);
  if (listed) list.push(spaceId);
  if (list.length) ext[key] = list;
  else delete ext[key];
  return next;
}

// Carry-along (every space) or space-local (chosen spaces). The spaces it runs in stay the same
// across the switch, so changing the mode never turns it on or off anywhere by surprise.
export function setExtensionMode(config: Config, extensionId: string, mode: 'carry_along' | 'space_local'): Config {
  const next = clone(config);
  const ext = next.extensions?.find((x) => x.id === extensionId);
  if (!ext) throw new Error(`no extension ${extensionId}`);
  if (ext.mode === mode) return config;
  const all = next.spaces.map((s) => s.id);
  const running = ext.mode === 'carry_along' ? all.filter((s) => !ext.disabled_in?.includes(s)) : (ext.spaces ?? []).filter((s) => all.includes(s));
  ext.mode = mode;
  delete ext.disabled_in;
  delete ext.spaces;
  if (mode === 'carry_along') {
    const off = all.filter((s) => !running.includes(s));
    if (off.length) ext.disabled_in = off;
  } else if (running.length) ext.spaces = running;
  return next;
}

// An agent that may be lent things. The agent area draws it; nothing is lent by adding it.
export function addAgent(config: Config, agent: AgentDef): Config {
  const next = clone(config);
  if ((next.agents ?? []).some((a) => a.id === agent.id)) throw new Error(`there is already an agent ${agent.id}`);
  (next.agents ??= []).push(agent);
  return next;
}

// Takes an agent out, and with it every space's opt-in for a standing grant to it: an opt-in
// that named nobody would be an error in the file.
export function removeAgent(config: Config, agentId: string): Config {
  const next = clone(config);
  next.agents = (next.agents ?? []).filter((a) => a.id !== agentId);
  if (!next.agents.length) delete next.agents;
  for (const space of next.spaces) {
    const standing = space.agent?.standing;
    if (!space.agent || !standing) continue;
    const kept = standing.filter((s) => s.agent !== agentId);
    if (kept.length) space.agent.standing = kept;
    else delete space.agent.standing;
  }
  return next;
}

// Rolls a template back: it becomes what it was at an earlier version, in every space at once.
// The roll-back is itself a change, so the version goes up, never back: version 9 can be "what
// version 5 was", and the history still reads in order.
export function restoreTemplate(config: Config, templateId: string, earlier: { name: string; apps: AppDef[] }): Config {
  return editTemplate(config, templateId, (t) => {
    t.name = earlier.name;
    t.apps = clone(earlier.apps);
  });
}

export function setTheme(config: Config, theme: ThemePref): Config {
  const next = clone(config);
  next.defaults = { ...(next.defaults ?? {}), theme };
  return next;
}

/* ---------- companion groups ---------- */

function locateCompanionGroup(config: Config, groupId: string): { space: SpaceDef; index: number; group: CompanionGroupDef } | null {
  for (const space of config.spaces) {
    const list = space.companion_groups;
    if (!list) continue;
    const index = list.findIndex((g) => g.id === groupId);
    if (index >= 0) return { space, index, group: list[index]! };
  }
  return null;
}

export function addCompanionGroup(config: Config, ownerSpaceId: string, group: CompanionGroupDef): Config {
  const next = clone(config);
  const space = spaceIn(next, ownerSpaceId);
  (space.companion_groups ??= []).push(clone(group));
  return next;
}

export function addCompanionApp(config: Config, groupId: string, app: CompanionAppDef): Config {
  const next = clone(config);
  const found = locateCompanionGroup(next, groupId);
  if (!found || found.group.incognito) return config;
  found.group.apps.push(clone(app));
  return next;
}

export function updateCompanionApp(config: Config, groupId: string, appId: string, patch: Partial<Omit<CompanionAppDef, 'id'>>): Config {
  const next = clone(config);
  const found = locateCompanionGroup(next, groupId);
  const app = found?.group.apps.find((a) => a.id === appId);
  if (!app) return config;
  Object.assign(app, patch);
  for (const k of Object.keys(patch) as (keyof typeof patch)[]) if (patch[k] === undefined) delete (app as Record<string, unknown>)[k];
  return next;
}

export function renameCompanionGroup(config: Config, groupId: string, name: string): Config {
  const next = clone(config);
  const found = locateCompanionGroup(next, groupId);
  if (!found) return config;
  found.group.name = name;
  return next;
}

export function setCompanionLinks(config: Config, groupId: string, links: 'left' | undefined): Config {
  const next = clone(config);
  const found = locateCompanionGroup(next, groupId);
  if (!found) return config;
  if (links === 'left') found.group.links = 'left';
  else delete found.group.links;
  return next;
}

export function removeCompanionGroup(config: Config, groupId: string): Config {
  const next = clone(config);
  const found = locateCompanionGroup(next, groupId);
  if (!found) return config;
  found.space.companion_groups!.splice(found.index, 1);
  if (!found.space.companion_groups!.length) delete found.space.companion_groups;
  return next;
}

export function removeCompanionApp(config: Config, groupId: string, appId: string): Config {
  const next = clone(config);
  const found = locateCompanionGroup(next, groupId);
  if (!found) return config;
  found.group.apps = found.group.apps.filter((a) => a.id !== appId);
  if (!found.group.apps.length) {
    found.space.companion_groups!.splice(found.index, 1);
    if (!found.space.companion_groups!.length) delete found.space.companion_groups;
  }
  return next;
}
