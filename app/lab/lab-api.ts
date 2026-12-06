// Stub window.bulkhead bridge for the standalone Phase 3A-1 Theme Lab.
// Loaded before the real shell.js bundle in app/lab/shell.html.

import type { Command, RailSpace, ShellState } from '../src/browser/shell-state.ts';
import { createFixture, type LabTheme } from './fixture.ts';

type ShellApi = {
  onState(fn: (state: ShellState) => void): void;
  onEdit(fn: (kind: string, id: string | null) => void): void;
  ready(): void;
  send(command: Command): void;
  menu(kind: string, id: string | null, at: { x: number; y: number }): void;
};

const VALID_THEMES = new Set<LabTheme>(['slate', 'graphite', 'paper']);

function readParams(): { theme: LabTheme; railMode: 'list' | 'tiles'; spaceId: string | null } {
  const params = new URLSearchParams(window.location.search);
  const rawTheme = params.get('theme') ?? 'slate';
  const theme: LabTheme = VALID_THEMES.has(rawTheme as LabTheme) ? (rawTheme as LabTheme) : 'slate';
  const railMode = params.get('rail') === 'tiles' ? 'tiles' : 'list';
  const spaceId = params.get('space');
  return { theme, railMode, spaceId };
}

const { theme: initialTheme, railMode: initialRailMode, spaceId: initialSpaceId } = readParams();
document.documentElement.dataset.theme = initialTheme;

let current: ShellState = createFixture(initialRailMode, initialTheme);
const stateListeners: ((state: ShellState) => void)[] = [];
const editListeners: ((kind: string, id: string | null) => void)[] = [];

function allSpaces(s: ShellState): RailSpace[] {
  const list: RailSpace[] = [];
  for (const item of s.rail) {
    if (item.kind === 'group' || item.kind === 'spaces') list.push(...item.spaces);
  }
  return list;
}

function selectSpaceInState(s: ShellState, id: string): ShellState {
  const next = structuredClone(s);
  let chosen: RailSpace | null = null;
  for (const item of next.rail) {
    if (item.kind === 'group' || item.kind === 'spaces') {
      for (const sp of item.spaces) {
        sp.active = sp.id === id;
        if (sp.active) {
          sp.open = true;
          sp.asleep = false;
          chosen = sp;
        }
      }
    }
  }
  if (chosen) {
    next.space = {
      id: chosen.id,
      name: chosen.name,
      color: chosen.color,
      icon: chosen.icon,
      iconBackground: chosen.iconBackground,
      incognito: chosen.incognito,
    };
    next.look = null;
  }
  return next;
}

if (initialSpaceId) {
  current = selectSpaceInState(current, initialSpaceId);
}

function emit(): void {
  const snap = structuredClone(current);
  for (const fn of stateListeners) fn(snap);
}

function applyPreviewCommand(command: Command): boolean {
  switch (command.type) {
    case 'select-space':
      current = selectSpaceInState(current, command.id);
      return true;
    case 'rail-mode':
      current = { ...current, railMode: command.mode };
      return true;
    case 'select-item': {
      const next = structuredClone(current);
      for (const t of next.tabs) t.active = t.id === command.id;
      const picked = next.tabs.find((t) => t.id === command.id);
      if (picked && next.active) {
        next.active.id = picked.id;
        next.active.title = picked.title;
      }
      current = next;
      return true;
    }
    case 'toggle-group': {
      const next = structuredClone(current);
      for (const item of next.rail) {
        if (item.kind === 'group' && item.id === command.id) item.collapsed = !item.collapsed;
      }
      current = next;
      return true;
    }
    case 'look': {
      const sp = allSpaces(current).find((x) => x.id === command.id);
      if (command.kind === 'space' && sp) {
        current = {
          ...current,
          look: {
            kind: 'space',
            id: sp.id,
            name: sp.name,
            abbr: sp.abbr,
            color: sp.color,
            icon: sp.icon,
            iconBackground: sp.iconBackground,
            favicon: null,
            template: null,
            usedIn: 0,
          },
        };
        return true;
      }
      return false;
    }
    case 'look-close':
      current = { ...current, look: null };
      return true;
    case 'dismiss-notice':
      current = { ...current, notice: null };
      return true;
    default:
      return false;
  }
}

const api: ShellApi = {
  onState(fn) {
    stateListeners.push(fn);
  },
  onEdit(fn) {
    editListeners.push(fn);
  },
  ready() {
    emit();
    window.parent?.postMessage({ type: 'lab:ready', theme: document.documentElement.dataset.theme }, '*');
  },
  send(command) {
    console.log('[lab] send', command);
    if (applyPreviewCommand(command)) emit();
  },
  menu(kind, id, at) {
    console.log('[lab] menu', { kind, id, at });
  },
};

// Allow parent lab host (index.html) to sync rail mode, theme, or active space across all 3 previews.
window.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as { type?: string; mode?: 'list' | 'tiles'; theme?: LabTheme; id?: string } | null;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'lab:rail-mode' && (msg.mode === 'list' || msg.mode === 'tiles')) {
    current = { ...current, railMode: msg.mode };
    emit();
  } else if (msg.type === 'lab:select-space' && typeof msg.id === 'string') {
    current = selectSpaceInState(current, msg.id);
    emit();
  } else if (msg.type === 'lab:theme' && msg.theme && VALID_THEMES.has(msg.theme)) {
    document.documentElement.dataset.theme = msg.theme;
    current = { ...current, theme: msg.theme };
    emit();
  }
});

// Expose edit trigger helper for manual lab debugging if needed.
(window as unknown as { bulkhead: ShellApi; __labEdit?: (kind: string, id: string | null) => void }).bulkhead = api;
(window as unknown as { __labEdit?: (kind: string, id: string | null) => void }).__labEdit = (kind, id) => {
  for (const fn of editListeners) fn(kind, id);
};
