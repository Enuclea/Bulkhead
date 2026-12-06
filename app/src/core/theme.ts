// The three window themes (Slate, Graphite, Paper) and the System preference.
// Pure: no Electron, no Node, no DOM. Both main.ts (window backgroundColor) and the unit tests
// read THEMES as the single source of truth; shell.css declares the matching values under
// :root[data-theme="..."].

import type { Scheme } from './tone.ts';

export type ThemeName = 'slate' | 'graphite' | 'paper';
export type ThemePref = 'system' | ThemeName;

export const THEME_NAMES: readonly ThemeName[] = ['slate', 'graphite', 'paper'];
export const THEME_PREFS: readonly ThemePref[] = ['system', 'slate', 'graphite', 'paper'];

export type ThemeTokens = {
  scheme: Scheme;
  chrome: string;
  rail: string;
  web: string;
  fg: string;
  muted: string;
};

export const THEMES: Record<ThemeName, ThemeTokens> = {
  slate: {
    scheme: 'dark',
    chrome: '#141a1f',
    rail: '#0f1418',
    web: '#182027',
    fg: '#e2e8ec',
    muted: '#8693a0',
  },
  graphite: {
    scheme: 'dark',
    chrome: '#111214',
    rail: '#0c0d0f',
    web: '#15171a',
    fg: '#e6e7e9',
    muted: '#8e9299',
  },
  paper: {
    scheme: 'light',
    chrome: '#f5f6f7',
    rail: '#eaedf0',
    web: '#ffffff',
    fg: '#17202a',
    muted: '#596673',
  },
};

// System resolves to Slate when macOS is dark and Paper when macOS is light.
// Choosing Paper themes Bulkhead's chrome only; nativeTheme.themeSource is never set.
export function resolveTheme(pref: ThemePref | undefined, osDark: boolean): ThemeName {
  if (pref === 'slate' || pref === 'graphite' || pref === 'paper') return pref;
  return osDark ? 'slate' : 'paper';
}
