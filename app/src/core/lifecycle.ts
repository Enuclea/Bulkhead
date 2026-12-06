// Tab lifecycle policy: pure logic, no Electron. Given a tab's state, how long it has been hidden
// and what it's doing, decide whether to freeze, sleep, close or resume it.
//
// Proven in spike S4 (spikes/s4-lifecycle/src/policy.js). The defaults are decision D11.
// Times are in minutes; `minuteMs` lets tests run the clock fast.

import type { PolicyName } from './types.ts';

export type PolicyTimesMin = { freeze: number; sleep: number; close: number };
export type PolicyTable = Record<PolicyName, PolicyTimesMin>;

export const POLICY_LABELS: Record<PolicyName, string> = {
  always_awake: 'Always awake',
  standard: 'Standard',
  aggressive: 'Aggressive',
  ephemeral: 'Ephemeral',
};

// D11: Standard 10 and 60 minutes; Aggressive 1 and 5; Ephemeral the same and closes after 10 unseen.
export const DEFAULT_POLICIES: PolicyTable = {
  always_awake: { freeze: Infinity, sleep: Infinity, close: Infinity },
  standard: { freeze: 10, sleep: 60, close: Infinity },
  aggressive: { freeze: 1, sleep: 5, close: Infinity },
  ephemeral: { freeze: 1, sleep: 5, close: 10 },
};

export const DEFAULT_GRACE_MIN = 30;

export type Clock = { minuteMs: number; graceMin: number; pressure?: boolean; policies: PolicyTable };

export const DEFAULT_CLOCK: Clock = { minuteMs: 60_000, graceMin: DEFAULT_GRACE_MIN, policies: DEFAULT_POLICIES };

export type LifeState = 'awake' | 'frozen' | 'sleeping';

// What the policy needs to know about a tab. The browser's tab records satisfy this.
export type LifeTab = {
  state: LifeState;
  visible: boolean;
  hiddenAt: number | null;
  policy: PolicyName;
  keepAwake: boolean;
  soundEndedAt: number | null;
  asksBeforeLeaving: boolean;
  protect: { audible?: boolean; media?: boolean; capture?: boolean; upload?: boolean; agent?: boolean; companion?: boolean; download?: boolean; count?: boolean };
  facts: { form: boolean } | null;
};

export type Protection = { key: string; label: string; blocks: 'all' | 'sleep'; until?: number };

// Under memory pressure every policy tightens one step. Always awake and the protections still
// hold, and pressure never adds closing to a policy that doesn't close.
export function timesFor(name: PolicyName, clock: Clock): PolicyTimesMin {
  const p = clock.policies[name] ?? clock.policies.standard;
  if (!clock.pressure || name === 'always_awake') return p;
  if (name === 'standard') return { ...clock.policies.aggressive, close: p.close };
  return { ...p, sleep: Math.max(p.freeze, 1) }; // aggressive, ephemeral: sleep as soon as frozen
}

// What keeps a tab from being frozen or slept. `blocks: 'all'` stops freezing too; 'sleep' only
// stops sleeping and closing, because a frozen page keeps everything in memory.
export function protections(tab: LifeTab, now: number, clock: Clock): Protection[] {
  const out: Protection[] = [];
  const p = tab.protect;
  const graceMs = clock.graceMin * clock.minuteMs;
  if (p.audible) out.push({ key: 'audible', label: 'playing audio', blocks: 'all' });
  else if (p.media) out.push({ key: 'media', label: 'media playing', blocks: 'all' });
  else if (tab.soundEndedAt !== null && now - tab.soundEndedAt < graceMs) out.push({ key: 'grace', label: 'audio paused recently', blocks: 'all', until: tab.soundEndedAt + graceMs });
  if (p.capture) out.push({ key: 'capture', label: 'using camera, mic or screen', blocks: 'all' });
  // An upload is often driven by the page's own script, a chunk at a time, so freezing the page
  // would stall it. A download is the browser's own work and survives a freeze.
  if (p.upload) out.push({ key: 'upload', label: 'uploading', blocks: 'all' });
  if (p.agent) out.push({ key: 'agent', label: 'with the agent', blocks: 'all' });
  if (p.companion) out.push({ key: 'companion', label: 'docked in the companion panel', blocks: 'all' });
  if (tab.keepAwake) out.push({ key: 'keepAwake', label: 'Keep awake', blocks: 'all' });
  // Opt-in counted apps stay awake unless macOS reports memory pressure (then they freeze stale).
  if (p.count && !clock.pressure) out.push({ key: 'count', label: 'counting alerts', blocks: 'all' });
  // Set when the page refused a sleep (it asked to stay); cleared when you next look at the tab.
  if (tab.asksBeforeLeaving) out.push({ key: 'beforeunload', label: 'asks before leaving', blocks: 'sleep' });
  if (tab.facts?.form) out.push({ key: 'form', label: 'unsaved form input', blocks: 'sleep' });
  if (p.download) out.push({ key: 'download', label: 'downloading', blocks: 'sleep' });
  return out;
}

export type Decision = { action: 'freeze' | 'resume' | 'sleep' | 'close'; why: string };

// The next step for a tab, or null.
export function decide(tab: LifeTab, now: number, clock: Clock): Decision | null {
  if (tab.visible) return tab.state === 'frozen' ? { action: 'resume', why: 'shown' } : null;
  const prot = protections(tab, now, clock);
  const hard = prot.find((x) => x.blocks === 'all');
  if (hard) return tab.state === 'frozen' ? { action: 'resume', why: hard.label } : null;
  const t = timesFor(tab.policy, clock);
  const hiddenMin = tab.hiddenAt === null ? 0 : (now - tab.hiddenAt) / clock.minuteMs;
  const soft = prot.find((x) => x.blocks === 'sleep');
  if (hiddenMin >= t.close && !soft) return { action: 'close', why: `unseen ${fmtMin(t.close)}` };
  if (hiddenMin >= t.sleep && tab.state !== 'sleeping' && !soft) return { action: 'sleep', why: `hidden ${fmtMin(t.sleep)}` };
  if (hiddenMin >= t.freeze && tab.state === 'awake') return { action: 'freeze', why: `hidden ${fmtMin(t.freeze)}` };
  return null;
}

// For the UI: what will happen next and in how many ms, assuming nothing changes.
export function upcoming(tab: LifeTab, now: number, clock: Clock): { action: string; inMs: number; why?: string } | null {
  if (tab.visible) return null;
  const prot = protections(tab, now, clock);
  const hard = prot.find((x) => x.blocks === 'all');
  if (hard) return hard.until ? { action: 'unprotected', inMs: hard.until - now, why: hard.label } : null;
  const t = timesFor(tab.policy, clock);
  const hiddenMs = tab.hiddenAt === null ? 0 : now - tab.hiddenAt;
  const soft = prot.some((x) => x.blocks === 'sleep');
  const steps: [string, number][] = [];
  if (tab.state === 'awake') steps.push(['freeze', t.freeze]);
  if (tab.state !== 'sleeping' && !soft) steps.push(['sleep', t.sleep]);
  if (!soft) steps.push(['close', t.close]);
  for (const [action, min] of steps) if (Number.isFinite(min)) return { action, inMs: Math.max(0, min * clock.minuteMs - hiddenMs) };
  return null;
}

export type ResolveInput = {
  url: string;
  tabOverride?: PolicyName | null;
  app?: { name: string; lifecycle?: PolicyName } | null;
  group?: { name: string; lifecycle?: PolicyName } | null;
  space?: { name: string; apps?: PolicyName; tabs?: PolicyName } | null;
  siteRules?: { match: string; lifecycle: PolicyName }[];
  global?: { apps?: PolicyName; tabs?: PolicyName };
};

// Which policy applies, and which rule set it. The most specific wins:
// tab override → app → site rule → app group → space default (apps or ad-hoc tabs) → global.
export function resolvePolicy(input: ResolveInput): { policy: PolicyName; from: string } {
  const { url, tabOverride, app, group, space, siteRules = [], global = {} } = input;
  if (tabOverride) return { policy: tabOverride, from: 'this tab' };
  if (app?.lifecycle) return { policy: app.lifecycle, from: `app ${app.name}` };
  const host = hostOf(url);
  // Longest matching rule wins, so mail.example.com can differ from example.com.
  const rule = siteRules
    .map((r) => ({ r, domain: ruleDomain(r.match) }))
    .filter(({ domain }) => host !== '' && domain !== '' && (host === domain || host.endsWith(`.${domain}`)))
    .sort((a, b) => b.domain.length - a.domain.length)[0];
  if (rule) return { policy: rule.r.lifecycle, from: `site rule ${rule.r.match}` };
  if (app && group?.lifecycle) return { policy: group.lifecycle, from: `app group ${group.name}` };
  const spaceDefault = space && (app ? space.apps : space.tabs);
  if (space && spaceDefault) return { policy: spaceDefault, from: `${space.name} ${app ? 'apps' : 'tabs'}` };
  const g = app ? global.apps : global.tabs;
  return { policy: g ?? 'standard', from: 'global default' };
}

// A site rule names a domain: "*.pinterest.com" and "pinterest.com" both cover the domain and
// everything under it.
export function ruleDomain(match: string): string {
  return match.trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function fmtMin(min: number): string {
  if (!Number.isFinite(min)) return 'never';
  return min >= 60 && min % 60 === 0 ? `${min / 60} h` : `${min} min`;
}

// "10m", "1h", "90s", "2h30m" or a bare number of minutes → minutes. null if it isn't a duration.
export function parseDuration(text: unknown): number | null {
  if (typeof text === 'number') return Number.isFinite(text) && text >= 0 ? text : null;
  if (typeof text !== 'string') return null;
  const s = text.trim().toLowerCase();
  if (s === 'never' || s === 'off') return Infinity;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  let total = 0;
  let rest = s;
  const unit: Record<string, number> = { s: 1 / 60, m: 1, h: 60, d: 1440 };
  while (rest) {
    const m = /^(\d+(?:\.\d+)?)\s*([smhd])\s*/.exec(rest);
    if (!m) return null;
    total += Number(m[1]) * unit[m[2]!]!;
    rest = rest.slice(m[0].length);
  }
  return total;
}
