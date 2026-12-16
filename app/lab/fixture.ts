// Strictly typed fixture state for the Phase 3A-1 Theme Lab.
// Typed against the real ShellState so any schema drift fails `npm run typecheck`.

import type { ShellState } from '../src/browser/shell-state.ts';
import { tones, type Scheme } from '../src/core/tone.ts';
import { THEMES, type ThemeName } from '../src/core/theme.ts';

export type LabTheme = ThemeName;

export const LAB_THEMES: readonly {
  id: LabTheme;
  label: string;
  scheme: Scheme;
  chrome: string;
  rail: string;
  web: string;
  fg: string;
  muted: string;
  note: string;
}[] = [
  { id: 'slate', label: 'Slate', ...THEMES.slate, note: 'Default dark (System Dark) — cool slate chrome, deep tinted glass tiles' },
  { id: 'graphite', label: 'Graphite', ...THEMES.graphite, note: 'Manual dark — true neutral carbon chrome, deeper recessed viewport' },
  { id: 'paper', label: 'Paper', ...THEMES.paper, note: 'Default light (System Light) — crisp daylight chrome only (never flips sites)' },
] as const;

export type PaletteEntry = {
  hue: number;
  name: string;
  hex: string;
  oklch: string;
};

// 12 space colours computed from OKLCH at L=0.70, C=0.13, hues 0..330 deg in 30 deg steps
// (gamut-clamped with core/tone.ts fromOklch). Grey #818c97 stays the missing-colour fallback.
export const CANDIDATE_PALETTE: readonly PaletteEntry[] = [
  { hue: 0,   name: 'Rose',    hex: '#df7a9b', oklch: 'oklch(0.70 0.13 0)' },
  { hue: 30,  name: 'Coral',   hex: '#e47d6d', oklch: 'oklch(0.70 0.13 30)' },
  { hue: 60,  name: 'Amber',   hex: '#d98941', oklch: 'oklch(0.70 0.13 60)' },
  { hue: 90,  name: 'Ochre',   hex: '#be9a2a', oklch: 'oklch(0.70 0.13 90)' },
  { hue: 120, name: 'Olive',   hex: '#94aa44', oklch: 'oklch(0.70 0.13 120)' },
  { hue: 150, name: 'Emerald', hex: '#5cb572', oklch: 'oklch(0.70 0.13 150)' },
  { hue: 180, name: 'Teal',    hex: '#00b8a1', oklch: 'oklch(0.70 0.13 180)' },
  { hue: 210, name: 'Cyan',    hex: '#00b3cb', oklch: 'oklch(0.70 0.13 210)' },
  { hue: 240, name: 'Azure',   hex: '#44a8e7', oklch: 'oklch(0.70 0.13 240)' },
  { hue: 270, name: 'Indigo',  hex: '#7f99ef', oklch: 'oklch(0.70 0.13 270)' },
  { hue: 300, name: 'Violet',  hex: '#ab8be3', oklch: 'oklch(0.70 0.13 300)' },
  { hue: 330, name: 'Orchid',  hex: '#cb7fc5', oklch: 'oklch(0.70 0.13 330)' },
] as const;

export const CANDIDATE_SPACE_COLORS: string[] = CANDIDATE_PALETTE.map((p) => p.hex);

// Glass tile tones from production core/tone.ts.
export function candidateTileTones(color: string, scheme: Scheme): { tile: string; tileInk: string } {
  const t = tones(color, scheme);
  return { tile: t.tile, tileInk: t.tileInk };
}

// Inline data-URI favicons (CSP img-src data: compliant) so tab circles render realistic site marks.
const svgIcon = (bg: string, fg: string, glyph: string): string =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="${bg}"/><text x="12" y="16.5" text-anchor="middle" font-family="-apple-system,sans-serif" font-size="13" font-weight="700" fill="${fg}">${glyph}</text></svg>`,
  )}`;

const FAV_TICKET = svgIcon('#2563eb', '#ffffff', 'A');
const FAV_ENTRA = svgIcon('#0284c7', '#ffffff', 'E');

const now = 1796518800000;

export function createFixture(railMode: 'list' | 'tiles' = 'list', theme: LabTheme = 'slate'): ShellState {
  // All 12 OKLCH palette colours appear across the rail:
  // 8 Spaces (Azure, Teal, Amber, Emerald, Coral, Violet, Ochre, Rose)
  // + 2 Agents (Indigo, Orchid) + 2 Companion buttons (Cyan, Olive).
  const spEnuclea = {
    id: 'sp-ops',
    name: 'Internal Ops',
    color: '#44a8e7', // h=240 Azure
    abbr: 'E',
    icon: 'building',
    iconBackground: null,
    active: true,
    open: true,
    asleep: false,
    audible: false,
    muted: false,
    incognito: false,
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 5,
  };
  const spStudio = {
    id: 'sp-studio',
    name: 'Studio',
    color: '#e47d6d', // h=30 Coral
    abbr: 'S',
    icon: '🚀', // emoji icon showcase
    iconBackground: null,
    active: false,
    open: true,
    asleep: false,
    audible: false,
    muted: false,
    incognito: false,
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 2,
  };
  const spContoso = {
    id: 'sp-contoso',
    name: 'Contoso',
    color: '#00b8a1', // h=180 Teal
    abbr: 'C',
    icon: null,
    iconBackground: null,
    active: false,
    open: true,
    asleep: false,
    audible: true,
    muted: false,
    incognito: false,
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 4,
  };
  const spFabrikam = {
    id: 'sp-fabrikam',
    name: 'Fabrikam',
    color: '#d98941', // h=60 Amber
    abbr: 'F',
    icon: 'shield',
    iconBackground: '#1e293b', // explicit iconBackground showcase
    active: false,
    open: true,
    asleep: false,
    audible: false,
    muted: false,
    incognito: false,
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 3,
  };
  const spNorthwind = {
    id: 'sp-northwind',
    name: 'Northwind',
    color: '#5cb572', // h=150 Emerald
    abbr: 'N',
    icon: null,
    iconBackground: null,
    active: false,
    open: true,
    asleep: false,
    audible: false,
    muted: false,
    incognito: false,
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 2,
  };
  const spMeridian = {
    id: 'sp-meridian',
    name: 'Meridian',
    color: '#ab8be3', // h=300 Violet
    abbr: 'M',
    icon: 'globe',
    iconBackground: null,
    active: false,
    open: true,
    asleep: true,
    audible: false,
    muted: false,
    incognito: false,
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 1,
  };
  const spHalcyon = {
    id: 'sp-halcyon',
    name: 'Halcyon',
    color: '#be9a2a', // h=90 Ochre
    abbr: 'H',
    icon: null,
    iconBackground: null,
    active: false,
    open: false,
    asleep: false,
    audible: false,
    muted: false,
    incognito: false,
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 0,
  };
  const spScratch = {
    id: 'sp-scratch',
    name: 'Scratch',
    color: '#df7a9b', // h=0 Rose
    abbr: 'S',
    icon: null,
    iconBackground: null,
    active: false,
    open: true,
    asleep: false,
    audible: false,
    muted: false,
    incognito: true, // incognito showcase
    hideCompanion: false,
    privacyLockExempt: false,
    tabs: 1,
  };

  return {
    build: {
      version: '0.1.0',
      commit: 'phase3-lab',
      builtAt: '2026-12-05T20:00:00.000Z',
      channel: 'lab',
      engine: 'Theme Lab',
    },
    theme,
    railMode,
    rail: [
      {
        kind: 'group',
        id: 'grp-internal',
        name: 'Internal',
        collapsed: false,
        spaces: [spEnuclea, spStudio],
      },
      { kind: 'separator', id: 'sep-1' },
      {
        kind: 'group',
        id: 'grp-clients',
        name: 'Clients',
        collapsed: false,
        spaces: [spContoso, spFabrikam, spNorthwind, spMeridian, spHalcyon],
      },
      { kind: 'separator', id: 'sep-2' },
      {
        kind: 'spaces',
        spaces: [spScratch],
      },
    ],
    space: {
      id: spEnuclea.id,
      name: spEnuclea.name,
      color: spEnuclea.color,
      icon: spEnuclea.icon,
      iconBackground: spEnuclea.iconBackground,
      incognito: spEnuclea.incognito,
    },
    groups: [
      {
        id: 'tpl-m365',
        name: 'M365',
        kind: 'template',
        template: true,
        lifecycle: 'standard',
        usedIn: 5,
        version: 3,
        lent: null,
        apps: [
          {
            id: 'app:sp-ops:admin',
            name: 'Admin Center',
            abbr: 'AC',
            favicon: null,
            icon: 'shield',
            mode: 'return',
            active: false,
            state: 'awake',
            audible: false,
            policy: 'standard',
            template: 'M365',
            needs: null,
            count: false,
            tip: 'Admin Center · Return app · Awake',
            lent: null,
          },
          {
            id: 'app:sp-ops:entra',
            name: 'Entra ID',
            abbr: 'EI',
            favicon: null,
            icon: 'lock',
            mode: 'follow',
            active: false,
            state: 'awake',
            audible: false,
            policy: 'standard',
            template: 'M365',
            needs: null,
            count: false,
            tip: 'Entra ID · Follow app · Awake',
            lent: null,
          },
          {
            id: 'app:sp-ops:azure',
            name: 'Azure Portal',
            abbr: 'AP',
            favicon: null,
            icon: 'globe',
            mode: 'return',
            active: false,
            state: 'frozen',
            audible: false,
            policy: 'standard',
            template: 'M365',
            needs: null,
            count: false,
            tip: 'Azure Portal · Return app · Frozen',
            lent: null,
          },
        ],
      },
      {
        id: 'ag-ops',
        name: 'Ops',
        kind: 'local',
        template: false,
        lifecycle: 'standard',
        lent: null,
        apps: [
          {
            id: 'app:sp-ops:psa',
            name: 'Acme PSA',
            abbr: 'AT',
            favicon: null,
            icon: 'ticket',
            mode: 'follow',
            active: true,
            state: 'awake',
            audible: false,
            policy: 'standard',
            template: null,
            needs: null,
            count: true,
            tip: 'Acme PSA · Follow app · Awake',
            lent: null,
          },
          {
            id: 'app:sp-ops:mail',
            name: 'Mail',
            abbr: 'M',
            favicon: null,
            icon: 'mail',
            mode: 'follow',
            active: false,
            state: 'awake',
            audible: false,
            policy: 'standard',
            template: null,
            needs: null,
            count: true,
            tip: 'Mail · Follow app · Awake',
            lent: null,
          },
          {
            id: 'app:sp-ops:docs',
            name: 'Runbooks',
            abbr: 'RB',
            favicon: null,
            icon: 'doc',
            mode: 'return',
            active: false,
            state: 'sleeping',
            audible: false,
            policy: 'standard',
            template: null,
            needs: null,
            count: false,
            tip: 'Runbooks · Return app · Asleep',
            lent: null,
          },
        ],
      },
      {
        id: 'loose',
        name: '',
        kind: 'loose',
        template: false,
        lifecycle: null,
        lent: null,
        apps: [
          {
            id: 'app:sp-ops:status',
            name: 'DNS Audit',
            abbr: 'DA',
            favicon: null,
            icon: 'chart',
            mode: 'follow',
            active: false,
            state: 'awake',
            audible: false,
            policy: 'standard',
            template: null,
            needs: null,
            count: false,
            tip: 'DNS Audit · Follow app · Awake',
            lent: null,
          },
        ],
      },
    ],
    tabs: [
      {
        id: 'tab-1',
        title: 'Ticket #11842 — Firewall Certificate Renewal',
        favicon: FAV_TICKET,
        state: 'awake',
        active: true,
        loading: false,
        audible: false,
        policy: 'standard',
        keepAwake: false,
        tip: 'Work tab · Awake',
        remaining: null,
        lent: null,
      },
      {
        id: 'tab-2',
        title: 'Client Standup — Audio Call',
        favicon: null,
        state: 'awake',
        active: false,
        loading: false,
        audible: true, // audible tab showcase
        policy: 'standard',
        keepAwake: true,
        tip: 'Work tab · Playing audio · Kept awake',
        remaining: null,
        lent: null,
      },
      {
        id: 'tab-3',
        title: 'Entra Conditional Access Baseline',
        favicon: FAV_ENTRA,
        state: 'awake',
        active: false,
        loading: false,
        audible: false,
        policy: 'ephemeral',
        keepAwake: false,
        tip: 'Ephemeral tab · Closes after idle',
        remaining: 0.65,
        lent: null,
      },
      {
        id: 'tab-4',
        title: 'DMARC & DKIM Audit Report',
        favicon: null,
        state: 'frozen',
        active: false,
        loading: false,
        audible: false,
        policy: 'standard',
        keepAwake: false,
        tip: 'Work tab · Frozen',
        remaining: null,
        lent: null,
      },
      {
        id: 'tab-5',
        title: 'Q4 Network Topology Archive',
        favicon: null,
        state: 'sleeping', // asleep tab showcase
        active: false,
        loading: false,
        audible: false,
        policy: 'standard',
        keepAwake: false,
        tip: 'Work tab · Asleep',
        remaining: null,
        lent: null,
      },
    ],
    active: {
      id: 'tab-1',
      kind: 'tab',
      url: 'https://ops.example.com/tickets/11842',
      title: 'Ticket #11842 — Firewall Certificate Renewal',
      canGoBack: true,
      canGoForward: false,
      loading: false,
      // Blank state renders Bulkhead's native stage card with the large space tile inside .stage-in
      state: 'blank',
      error: null,
      certificate: null,
      unverified: false,
      chip: null,
      template: null,
    },
    actions: [],
    companions: [
      {
        id: 'comp-tools',
        name: 'Tools',
        abbr: 'TL',
        color: '#00b3cb', // h=210 Cyan
        spaceName: 'Enuclea',
        open: false,
        incognito: false,
        linksLeft: false,
      },
      {
        id: 'comp-notes',
        name: 'Notes',
        abbr: 'NT',
        color: '#94aa44', // h=120 Olive
        spaceName: 'Studio',
        open: false,
        incognito: false,
        linksLeft: true,
      },
    ],
    companion: null,
    agents: [
      {
        id: 'agent-claude',
        name: 'Claude',
        color: '#7f99ef', // h=270 Indigo
        abbr: 'CL',
        where: 'on this Mac',
        remote: false,
        paired: true,
        connected: true,
        barred: null,
        status: 'working',
        empty: false,
        active: false,
        tip: 'Claude · on this Mac · Working',
        own: [],
        spaces: [
          {
            id: spContoso.id,
            name: spContoso.name,
            color: spContoso.color,
            abbr: spContoso.abbr,
            icon: spContoso.icon,
            iconBackground: spContoso.iconBackground,
            active: false,
            items: [
              {
                id: 'lent-1',
                grant: 'grant-1',
                kind: 'app',
                title: 'Entra Conditional Access',
                favicon: null,
                icon: 'lock',
                state: 'awake',
                loading: false,
                yours: false,
                standing: false,
                active: false,
              },
            ],
            groups: [],
          },
        ],
      },
      {
        id: 'agent-codex',
        name: 'Codex',
        color: '#cb7fc5', // h=330 Orchid
        abbr: 'CX',
        where: 'remote host',
        remote: true,
        paired: true,
        connected: true,
        barred: null,
        status: 'idle',
        empty: true,
        active: false,
        tip: 'Codex · remote host · Connected',
        own: [],
        spaces: [],
      },
    ],
    mcp: { on: true, listenOn: ['this_mac'] },
    line: {
      posts: [
        {
          id: 'post-1',
          agent: 'agent-claude',
          name: 'Claude',
          color: '#7f99ef',
          dot: '#00b8a1',
          spaceName: 'Contoso',
          text: 'Audited 14 CA policies — 2 findings ready',
          needsYou: false,
          opens: true,
          at: now - 45_000,
        },
      ],
      marks: [
        { id: 'agent-codex', name: 'Codex', color: '#cb7fc5', status: 'idle' },
      ],
    },
    sitePrompts: [],
    watch: null,
    warp: null,
    switcher: null,
    region: null,
    markup: null,
    look: null,
    importMigrate: null,
    linkPicker: null,
    settings: null,
    privacyLock: null,
    arranging: false,
    canMarkUp: false,
    media: {
      sources: [
        {
          item: 'tab:sp-ops:music',
          space: spEnuclea.id,
          spaceName: spEnuclea.name,
          color: spEnuclea.color,
          app: 'YouTube Music',
          icon: null,
          title: 'Deep Focus Mix',
          artist: 'Lo-Fi Beats',
          state: 'playing',
          can: { prev: true, next: true, seek: true },
          lent: false,
        },
      ],
      target: 'tab:sp-ops:music',
      volume: 0.72,
      muted: false,
      solo: false,
    },
    counts: [
      { space: spEnuclea.id, spaceName: spEnuclea.name, app: 'psa', name: 'Acme PSA', icon: 'ticket', color: spEnuclea.color, n: 4, stale: false, lent: false },
      { space: spEnuclea.id, spaceName: spEnuclea.name, app: 'mail', name: 'Mail', icon: 'mail', color: spEnuclea.color, n: 12, stale: false, lent: false },
      { space: spContoso.id, spaceName: spContoso.name, app: 'mail', name: 'Mail', icon: 'mail', color: spContoso.color, n: 2, stale: true, lent: false },
    ],
    canOpenDownload: false,
    downloads: { count: 3, active: 1, progress: 0.64 }, // downloads in progress showcase
    signIn: null,
    find: null,
    closed: 2,
    configProblem: null,
    notice: null,
    focusAddress: 0,
    focusShell: 0,
    autocomplete: [],
    statusUrl: '',
    colors: [...CANDIDATE_SPACE_COLORS],
  };
}
