// The shell UI: the space rail, address row, app bar, tab strip, and the frame the page sits in.
// It draws the state the main process sends and sends back commands; it holds no state of its
// own beyond what's being typed or dragged. Preact with signals, hand-written CSS, no component kit
// (decision D6).

import { render, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import type { ActionState } from '../engine/engine.ts';
import { MAX_NOTE, ONBOARD_APP_PROMPT } from '../browser/agents.ts';
import type { AgentItemView, AgentView, AppView, CertificateView, Command, CompanionView, CountView, LentMark, LinkPickerView, LookView, MediaView, RailItem, RailSpace, SettingsView, ShellState, SwitcherEntry, TabView, WarpView, WatchView } from '../browser/shell-state.ts';
import { displayUrl, pastedText, validateAppUrl, validateTemplateAppUrl } from '../core/address.ts';
import { redactUrlForDisplay, splitUrlForDisplay } from '../core/link-router.ts';
import { cycleInlineAutocomplete, stepInlineAutocomplete, type InlineAutocompleteState } from '../core/autocomplete.ts';
import { formatCount, type CountFrom } from '../core/counts.ts';
import { PAGE_RADIUS } from '../core/frame.ts';
import { shouldShowOverlay } from '../core/overlay-bounds.ts';
import { POLICY_LABELS } from '../core/lifecycle.ts';
import { hasExactSpaceName, matchesSpaceQuery } from '../core/rail-groups.ts';
import { inkOn, tones } from '../core/tone.ts';
import { isDataPngUri } from '../core/icon.ts';
import { AGENT_MODES, MODE_LABELS, POLICY_NAMES, type AgentMode } from '../core/types.ts';
import { GLYPHS, GLYPH_NAMES, graphemeCount, hexToHsv, hsvToHex, hsvToRgb, iconText, matchGlyphs, wheelAt, wheelPoint, type Hsv } from './glyphs.ts';
import { GHOST_SVG, ImportMigrate, type ImportMigrateApi } from './import-migrate.tsx';

type Api = {
  onState(fn: (state: ShellState) => void): void;
  onEdit(fn: (kind: string, id: string | null) => void): void;
  onOverlayLimits?(fn: (limits: { maxWidth: number; maxHeight: number }) => void): void;
  overlaySize?(size: { width: number; height: number }): void;
  ready(): void;
  send(command: Command): void;
  menu(kind: string, id: string | null, at: { x: number; y: number }): void;
  settings?: {
    defaultBrowserStatus(): Promise<{ isDefault: boolean; http: boolean; https: boolean; platform: string }>;
    setDefaultBrowser(): Promise<{ ok: boolean; isDefault: boolean; http: boolean; https: boolean; platform: string }>;
  };
  importMigrate?: ImportMigrateApi;
};

const api = (window as unknown as { bulkhead: Api }).bulkhead;
const state = signal<ShellState | null>(null);
const overlayLimits = signal<{ maxWidth: number; maxHeight: number }>({ maxWidth: 468, maxHeight: 520 });
// What's being renamed or created in place: a space, a group or an app.
const editing = signal<{ kind: string; id: string | null } | null>(null);
const typing = signal<string | null>(null); // the address bar's text while it has the cursor
const copied = signal(false); // the Copy button on a screenshot's notice was just pressed
// What's being dragged over, and what kind of thing is being dragged.
const dragOver = signal<string | null>(null);
const volPopOpen = signal(false);
const dragKind = signal<string | null>(null);
// Local renderer-only UI state for Searchable Groups (cleared immediately when Privacy Lock engages).
const groupQueries = signal<Record<string, string>>({});
const groupShowAll = signal<Record<string, boolean>>({});

function clearGroupQuery(groupId: string): void {
  if (!groupQueries.value[groupId]) return;
  const next = { ...groupQueries.value };
  delete next[groupId];
  groupQueries.value = next;
}

function toggleGroupShowAll(groupId: string): void {
  groupShowAll.value = { ...groupShowAll.value, [groupId]: !groupShowAll.value[groupId] };
}

const send = (command: Command): void => api.send(command);

// What a space's colour gives the things around it: the colour itself for small marks (--c), and
// its quiet tones for anything large, one set for each appearance; the stylesheet takes the set
// that matches the Mac's. See core/tone.ts.
const toned = new Map<string, Record<string, string>>();
// A space's tile: its ring in the space's colour, and behind its icon either the usual light
// centre or the colour picked for it, with the icon drawn in whichever of black and white shows.
function tileVars(color: string, background: string | null | undefined): Record<string, string> {
  const base = toneVars(color);
  return background ? { ...base, '--ib': background, '--ii': inkOn(background) } : base;
}

function toneVars(color: string): Record<string, string> {
  let vars = toned.get(color);
  if (!vars) {
    const d = tones(color, 'dark');
    const l = tones(color, 'light');
    vars = {
      '--c': color,
      '--rt-d': d.railTop,
      '--rb-d': d.railBottom,
      '--band-d': d.band,
      '--ink-d': d.ink,
      '--tile-d': d.tile,
      '--tink-d': d.tileInk,
      '--rt-l': l.railTop,
      '--rb-l': l.railBottom,
      '--band-l': l.band,
      '--ink-l': l.ink,
      '--tile-l': l.tile,
      '--tink-l': l.tileInk,
    };
    if (toned.size > 200) toned.clear();
    toned.set(color, vars);
  }
  return vars;
}

/* ---------- icons (from the mockup) ---------- */

const P: Record<string, string> = {
  back: '<path d="M15 6l-6 6 6 6"/>',
  fwd: '<path d="M9 6l6 6-6 6"/>',
  reload: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>',
  home: '<path d="M4.5 11 12 4.5l7.5 6.5"/><path d="M6.5 9.5V19h11V9.5"/>',
  spk: '<path d="M4 10v4h3.5L12 18V6L7.5 10H4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6"/><path d="M18 6.5a8 8 0 0 1 0 11"/>',
  spkoff: '<path d="M4 10v4h3.5L12 18V6L7.5 10H4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v2.6M12 17.9v2.6M3.5 12h2.6M17.9 12h2.6M6 6l1.8 1.8M16.2 16.2 18 18M6 18l1.8-1.8M16.2 7.8 18 6"/>',
  moon: '<path d="M18.5 14.5A7 7 0 0 1 9.5 5.5a7 7 0 1 0 9 9z"/>',
  sun: '<circle cx="12" cy="12" r="3.6"/><path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M5.6 18.4l1.6-1.6M16.8 7.2l1.6-1.6"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  chev: '<path d="m7 10 5 5 5-5"/>',
  rows: '<path d="M5 7h14M5 12h14M5 17h14"/>',
  tiles: '<rect x="4.5" y="4.5" width="6" height="6" rx="1"/><rect x="13.5" y="4.5" width="6" height="6" rx="1"/><rect x="4.5" y="13.5" width="6" height="6" rx="1"/><rect x="13.5" y="13.5" width="6" height="6" rx="1"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6.500"/><path d="m16 16 4 4"/>',
  ext: '<rect x="4" y="4" width="7" height="7" rx="1.500"/><rect x="4" y="13" width="7" height="7" rx="1.500"/><rect x="13" y="13" width="7" height="7" rx="1.500"/><path d="M16.500 4.500v6M13.500 7.500h6"/>',
  cam: '<rect x="3.500" y="7" width="17" height="12" rx="2.500"/><path d="M8.500 7l1.500-2.500h4L15.500 7"/><circle cx="12" cy="13" r="3.200"/>',
  pin: '<path d="M9 4h6l-1 5.5 3 3H7l3-3L9 4z"/><path d="M12 12.500V20"/>',
  left: '<path d="M20 12H6"/><path d="m11 6.500-5.500 5.500 5.500 5.500"/>',
  mask: '<path d="M3.5 11h17"/><path d="m6.5 11 1.8-5h7.4l1.8 5"/><circle cx="8" cy="15.5" r="2.5"/><circle cx="16" cy="15.5" r="2.5"/><path d="M10.5 15.5h3"/>',
  snow: '<path d="M12 3.5v17M4.6 7.75l14.8 8.5M19.4 7.75 4.6 16.25"/>',
  arrange: '<path d="M8 4.500v15M4.500 8 8 4.500 11.500 8"/><path d="M16 19.500v-15M12.500 16l3.500 3.500 3.500-3.500"/>',
  down: '<path d="M12 4.500v10.500"/><path d="m7.500 11 4.500 4.500 4.500-4.500"/><path d="M5 19.500h14"/>',
  up: '<path d="m7 14 5-5 5 5"/>',
  copies: '<rect x="8.500" y="8.500" width="11" height="11" rx="2.500"/><path d="M15.500 5.500V5A1.500 1.500 0 0 0 14 3.500H5A1.500 1.500 0 0 0 3.500 5v9A1.500 1.500 0 0 0 5 15.500h.500"/>',
  // An agent, the kill switch, and "more".
  bot: '<rect x="5" y="8.500" width="14" height="10" rx="2.500"/><path d="M12 5v3.500"/><circle cx="12" cy="4" r="1"/><path d="M9.500 12.500v2M14.500 12.500v2"/>',
  power: '<path d="M12 3.500v8"/><path d="M7 6.500a7.500 7.500 0 1 0 10 0"/>',
  dots: '<circle cx="6" cy="12" r="1.200"/><circle cx="12" cy="12" r="1.200"/><circle cx="18" cy="12" r="1.200"/>',
  play: '<polygon points="7 5.5 19 12 7 18.5" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6.5" y="5.5" width="3.8" height="13" rx="1" fill="currentColor" stroke="none"/><rect x="13.7" y="5.5" width="3.8" height="13" rx="1" fill="currentColor" stroke="none"/>',
  prev: '<path d="M6 6v12"/><polygon points="18 6 9 12 18 18" fill="currentColor" stroke="none"/>',
  next: '<path d="M18 6v12"/><polygon points="6 6 15 12 6 18" fill="currentColor" stroke="none"/>',
  shield: '<path d="M12 3.5 5 6.5v5.2c0 4.4 3 7.6 7 8.8 4-1.2 7-4.4 7-8.8V6.5L12 3.5z"/><rect x="9.5" y="11" width="5" height="4" rx="1"/><path d="M10.5 11V9.5a1.5 1.5 0 0 1 3 0V11"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11"/>',
};

function Icon({ name, cls = '' }: { name: string; cls?: string }) {
  return <svg class={`i ${cls}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: P[name] ?? '' }} />;
}

// What a tile shows: the icon chosen for it (a built-in one by name, else the text itself, such
// as two letters or an emoji), or what it shows when nothing was chosen.
function Mark({ icon, fallback }: { icon: string | null | undefined; fallback: ComponentChildren }) {
  if (!icon) return <>{fallback}</>;
  if (isDataPngUri(icon)) return <img class="icimg" src={icon} alt="" />;
  const glyph = GLYPHS[icon];
  if (!glyph) return <span class="gt">{iconText(icon)}</span>;
  return <svg class="i g" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" dangerouslySetInnerHTML={{ __html: glyph }} />;
}

// What the template mark says when you rest on it. The mark stands where the word would be.
const reachOf = (usedIn: number | undefined): string => (usedIn === 1 ? '1 space' : `${usedIn ?? 0} spaces`);
const templateTip = (usedIn: number | undefined, version: number | undefined): string => `the same in every space it's placed in (${reachOf(usedIn)}, version ${version ?? 1})`;

// The menu for the thing under the pointer, and only that: not also the bar or rail it sits in.
const menuAt = (kind: string, id: string | null) => (e: MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
  api.menu(kind, id, { x: e.clientX, y: e.clientY });
};

/* ---------- editing a name in place ---------- */

function NameInput({ initial, placeholder, done, wide = false }: { initial: string; placeholder: string; done: (value: string | null) => void; wide?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string | null): void => {
    if (finished.current) return;
    finished.current = true;
    done(value);
  };
  return (
    <div class={`edit-row${wide ? ' wide' : ''}`}>
      <input
        ref={ref}
        class="edit"
        data-k="edit"
        defaultValue={initial}
        placeholder={placeholder}
        maxLength={wide ? 300 : 60}
        onKeyDown={(e) => {
          if (e.key === 'Enter') finish((e.currentTarget as HTMLInputElement).value);
          else if (e.key === 'Escape') finish(null);
        }}
        onBlur={(e) => finish((e.currentTarget as HTMLInputElement).value)}
      />
    </div>
  );
}

/* ---------- dragging ---------- */

// Dragging rearranges the layout only while Rearrange is on. Until then nothing on the rail or
// the app bar can be picked up, so a slip of the hand while clicking can't move anything. Tabs
// are the one exception: they reorder among themselves at any time, as in any browser.
//   space     a space on the rail
//   rail      a rail group (with its spaces) or a separator
//   app       one of the space's own apps        tapp   an app that belongs to a template
//   bargroup  a group on the app bar             tab    a tab
type DragKind = 'space' | 'rail' | 'app' | 'tapp' | 'bargroup' | 'tab';
const MIME = (kind: DragKind): string => `application/x-bulkhead-${kind}`;
const arranging = (): boolean => Boolean(state.value?.arranging);

// The drag in progress, when the shell itself started it. Only such a drag can move anything:
// what is dragged out of a page (a picture being saved, a link, a selection), out of a remote
// session or a game, or in from another app never can, whatever it says it carries. What moves
// is what was picked up here, not what the drag's data names.
let lifted: { kind: DragKind; id: string } | null = null;
const letGo = (): void => {
  lifted = null;
  dragOver.value = null;
};
window.addEventListener('dragend', letGo);
window.addEventListener('drop', letGo);

// The address bar takes the cursor: it shows the whole address, all of it selected, now and again
// once a click has placed the cursor, so a right-click's menu finds it ready to copy, as in Chrome.
function editAddress(el: HTMLInputElement): void {
  const initial = state.value?.active?.url ?? '';
  typing.value = initial;
  el.value = initial;
  el.select();
  requestAnimationFrame(() => {
    if (document.activeElement === el && el.value === initial) el.select();
  });
}

// A right-click on a text field gives the edit menu, as anywhere on a Mac: Cut, Copy, Paste and
// Select All, and Paste and Go on the address bar. Caught on the way down, so a field in the rail
// or a bar gets this menu and not the rail's or the bar's. The main process builds the menu from
// what's said here (see textMenu in main/menus.ts).
const TEXT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', 'password']);
window.addEventListener(
  'contextmenu',
  (e) => {
    const el = e.target;
    if (!(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_TYPES.has(el.type))) || el.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    // Cut, Copy and Paste act on the field with the cursor.
    if (document.activeElement !== el) el.focus();
    // A right-click into a window at the back of the Mac doesn't bring it forward, and the field
    // hears no focus: the address bar starts editing here instead, as a click would have started it.
    if (el instanceof HTMLInputElement && el.dataset.k === 'address' && typing.value === null) editAddress(el);
    const field = [
      el.dataset.k === 'address' ? 'address' : 'text',
      el.selectionStart !== el.selectionEnd ? 'selected' : '',
      el.type === 'password' ? 'secret' : '',
      el.readOnly ? 'readonly' : '',
      el.value ? '' : 'empty',
    ];
    api.menu('text', field.filter(Boolean).join(' '), { x: e.clientX, y: e.clientY });
  },
  true,
);

const dragStart = (kind: DragKind, id: string) => (e: DragEvent) => {
  if (kind !== 'tab' && !arranging()) {
    e.preventDefault();
    return;
  }
  e.stopPropagation();
  lifted = { kind, id };
  e.dataTransfer?.setData(MIME(kind), id);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
};

// Somewhere things can be dropped, and what it does with each kind. The innermost place that
// takes the kind being dragged gets it; one that doesn't lets it pass to whatever it sits in.
function dropOn(key: string, takes: Partial<Record<DragKind, (id: string) => void>>, always = false) {
  const kindOf = (e: DragEvent): DragKind | undefined => (lifted && (always || arranging()) && takes[lifted.kind] && e.dataTransfer?.types.includes(MIME(lifted.kind)) ? lifted.kind : undefined);
  return {
    onDragOver: (e: DragEvent) => {
      const kind = kindOf(e);
      if (!kind) return;
      e.preventDefault();
      e.stopPropagation();
      dragOver.value = key;
      dragKind.value = kind;
    },
    onDragLeave: () => {
      if (dragOver.value === key) dragOver.value = null;
    },
    onDrop: (e: DragEvent) => {
      const kind = kindOf(e);
      if (!kind || !lifted) return;
      const { id } = lifted;
      dragOver.value = null;
      e.stopPropagation();
      e.preventDefault();
      takes[kind]!(id);
    },
  };
}

// The class that marks where a drop would land.
const over = (key: string): string => (dragOver.value === key ? ` over k-${dragKind.value}` : '');

/* ---------- rail ---------- */

function SpaceRow({ s, tiles, onSelect }: { s: RailSpace; tiles: boolean; onSelect?: () => void }) {
  const ed = editing.value;
  if (ed?.kind === 'space' && ed.id === s.id) {
    return (
      <NameInput
        initial={s.name}
        placeholder="Space name"
        done={(name) => {
          editing.value = null;
          if (name?.trim() && name.trim() !== s.name) send({ type: 'rename-space', id: s.id, name });
        }}
      />
    );
  }
  const key = `space:${s.id}`;
  if (s.ghostedExpiresAt) {
    const held = s.ghostedCount ?? 0;
    return (
      <div class="sp-row ghost-space-row">
        <button
          class="sp ghost-space"
          data-k={`space-${s.id}`}
          aria-current={s.active}
          title={tiles ? `${s.name} (${held} held · 30d hold)` : undefined}
          onClick={() => {
          send({ type: 'select-space', id: s.id });
          onSelect?.();
        }}
          onContextMenu={menuAt('space', s.id)}
        >
          <span class="ico ghost-ico" dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
          <span class="nm">
            <span class="nm-t">{s.name}</span>
            <small>{held} held · click to open</small>
          </span>
        </button>
        <button
          class="sp-del"
          data-k="delete-ghosted-space"
          aria-label="Delete Ghosted Space"
          title="Delete Ghosted Space"
          onClick={(e) => {
            e.stopPropagation();
            send({ type: 'delete-ghosted-space' });
          }}
        >
          ×
        </button>
      </div>
    );
  }
  const sub = s.incognito ? 'Incognito' : s.audible ? (s.muted ? 'Muted' : 'Playing') : s.asleep ? 'Asleep' : s.tabs ? `${s.tabs} ${s.tabs === 1 ? 'tab' : 'tabs'}` : '';
  return (
    <div class={`sp-row${over(key)}`} {...dropOn(key, { space: (id) => send({ type: 'move-space', id, before: s.id }), rail: (id) => send({ type: 'move-rail', id, before: s.id }) })}>
      <button
        class={`sp${s.open && !s.asleep ? '' : ' unopened'}`}
        data-k={`space-${s.id}`}
        aria-current={s.active}
        title={tiles ? s.name : s.open ? undefined : `${s.name}: not opened yet this session`}
        draggable={arranging()}
        onDragStart={dragStart('space', s.id)}
        onClick={() => {
          send({ type: 'select-space', id: s.id });
          onSelect?.();
        }}
        onDblClick={() => (editing.value = { kind: 'space', id: s.id })}
        onContextMenu={menuAt('space', s.id)}
      >
        <span class="ico" style={tileVars(s.color, s.iconBackground)}>
          <Mark icon={s.icon} fallback={s.abbr} />
          {s.audible ? <span class="ov"><Icon name={s.muted ? 'spkoff' : 'spk'} /></span> : s.incognito ? <span class="ov"><Icon name="mask" /></span> : s.asleep ? <span class="ov"><Icon name="moon" /></span> : null}
        </span>
        <span class="nm">
          <span class="nm-t">{s.name}</span>
          {sub ? <small>{sub}</small> : null}
        </span>
      </button>
      {s.audible ? (
        <button class="sp-mute" data-k={`mute-${s.id}`} aria-label={`${s.muted ? 'Unmute' : 'Mute'} ${s.name}`} title={`${s.muted ? 'Unmute' : 'Mute'} this space`} onClick={() => send({ type: 'mute-space', id: s.id })}>
          <Icon name={s.muted ? 'spkoff' : 'spk'} />
        </button>
      ) : null}
    </div>
  );
}

function NewSpace({ group }: { group: string | null }) {
  return (
    <NameInput
      initial=""
      placeholder="New space name"
      done={(name) => {
        editing.value = null;
        if (name?.trim()) send({ type: 'add-space', name, ...(group ? { group } : {}) });
      }}
    />
  );
}

function RailEntry({ item, tiles, locked, arrangingNow }: { item: RailItem; tiles: boolean; locked: boolean; arrangingNow: boolean }) {
  const ed = editing.value;
  if (item.kind === 'separator') {
    const key = `sep:${item.id}`;
    return (
      <button
        class={`sep${over(key)}`}
        role="separator"
        aria-label="Separator"
        data-k={`sep-${item.id}`}
        draggable={arranging()}
        onDragStart={dragStart('rail', item.id)}
        onContextMenu={menuAt('separator', item.id)}
        {...dropOn(key, { space: (id) => send({ type: 'move-space', id, before: item.id }), rail: (id) => send({ type: 'move-rail', id, before: item.id }) })}
      />
    );
  }
  const rows = (spaces: RailSpace[], hidden: boolean, onSelect?: () => void) =>
    spaces.filter((s) => !hidden || s.active).map((s) => <SpaceRow key={s.id} s={s} tiles={tiles} onSelect={onSelect} />);
  if (item.kind === 'spaces') return <div class="rg-items">{rows(item.spaces, false)}</div>;

  const key = `group:${item.id}`;
  const isSearch = Boolean(item.search);
  const rawQuery = locked ? '' : (groupQueries.value[item.id] ?? '');
  const trimmedQuery = rawQuery.trim();
  const showAll = !locked && Boolean(groupShowAll.value[item.id]);
  const templates = item.templates ?? [];

  let shownSpaces = item.spaces;
  let quietCount = 0;
  let showCreate = false;
  if (isSearch && !item.collapsed) {
    if (locked) {
      // Main process already restricted item.spaces to working-set ∩ (privacy_lock_exempt | kept).
      shownSpaces = item.spaces;
    } else if (arrangingNow) {
      shownSpaces = item.spaces;
    } else if (trimmedQuery) {
      shownSpaces = item.spaces.filter((sp) => matchesSpaceQuery(sp, trimmedQuery));
      showCreate = !hasExactSpaceName(item.spaces, trimmedQuery);
    } else {
      const activeSet = item.spaces.filter((sp) => sp.inWorkingSet !== false);
      quietCount = item.spaces.length - activeSet.length;
      shownSpaces = showAll ? item.spaces : activeSet;
    }
  }

  const tplHint =
    templates.length === 1
      ? `with ${templates[0]!.name}`
      : templates.length > 1
        ? `with ${templates[0]!.name} +${templates.length - 1}`
        : '';

  const createInGroup = (): void => {
    if (locked || !trimmedQuery) return;
    send({ type: 'add-space', name: trimmedQuery, group: item.id });
    clearGroupQuery(item.id);
  };

  const onSelectFromSearch = isSearch && trimmedQuery ? () => clearGroupQuery(item.id) : undefined;

  return (
    <>
      {ed?.kind === 'group' && ed.id === item.id ? (
        <NameInput
          initial={item.name}
          placeholder="Group name"
          done={(name) => {
            editing.value = null;
            if (name?.trim() && name.trim() !== item.name) send({ type: 'rename-group', id: item.id, name });
          }}
        />
      ) : (
        <button
          class={`rg-h${over(key)}${item.pinned ? ' pinned' : ''}`}
          data-k={`group-${item.id}`}
          data-pinned={item.pinned ? 'true' : 'false'}
          data-search={isSearch ? 'true' : 'false'}
          aria-expanded={!item.collapsed}
          draggable={arranging()}
          onDragStart={dragStart('rail', item.id)}
          onClick={() => send({ type: 'toggle-group', id: item.id })}
          onContextMenu={menuAt('group', item.id)}
          {...dropOn(key, { space: (id) => send({ type: 'move-space', id, group: item.id }), rail: (id) => send({ type: 'move-rail', id, before: item.id }) })}
        >
          <span class="rg-h-l">
            {item.pinned ? <Icon name="pin" cls="rg-pin" /> : null}
            <span>{item.name}</span>
          </span>
          <Icon name="chev" />
        </button>
      )}
      {isSearch && !item.collapsed ? (
        <div class={`rg-search${locked ? ' disabled' : ''}`} data-k={`group-search-row-${item.id}`}>
          <Icon name="search" cls="rg-search-i" />
          <input
            class="rg-search-in"
            data-k={`group-search-${item.id}`}
            type="text"
            value={rawQuery}
            disabled={locked}
            placeholder={locked ? 'Search locked' : `Find in ${item.name}…`}
            aria-label={`Find in ${item.name}`}
            spellcheck={false}
            onInput={(e) => {
              if (locked) return;
              const val = (e.currentTarget as HTMLInputElement).value;
              groupQueries.value = { ...groupQueries.value, [item.id]: val };
            }}
            onKeyDown={(e) => {
              if (locked) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                clearGroupQuery(item.id);
                (e.currentTarget as HTMLInputElement).blur();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (!trimmedQuery) return;
                if (shownSpaces.length > 0) {
                  send({ type: 'select-space', id: shownSpaces[0]!.id });
                  clearGroupQuery(item.id);
                } else {
                  createInGroup();
                }
              }
            }}
          />
          {!locked && rawQuery ? (
            <button
              type="button"
              class="rg-search-x"
              data-k={`group-search-clear-${item.id}`}
              aria-label={`Clear ${item.name} search`}
              onClick={() => clearGroupQuery(item.id)}
            >
              <Icon name="x" />
            </button>
          ) : null}
        </div>
      ) : null}
      {isSearch && !item.collapsed && showCreate ? (
        <button type="button" class="rg-create" data-k={`group-create-${item.id}`} onClick={createInGroup}>
          <Icon name="plus" cls="rg-create-i" />
          <span class="rg-create-t">
            <span>Create &ldquo;{trimmedQuery}&rdquo;</span>
            {tplHint ? <small>{tplHint}</small> : null}
          </span>
        </button>
      ) : null}
      <div class="rg-items" data-k={`group-items-${item.id}`}>
        {rows(shownSpaces, item.collapsed, onSelectFromSearch)}
        {ed?.kind === 'new-space' && ed.id === item.id ? <NewSpace group={item.id} /> : null}
      </div>
      {isSearch && !item.collapsed && !locked && !arrangingNow && !trimmedQuery && quietCount > 0 ? (
        <button
          type="button"
          class="rg-quiet"
          data-k={`group-quiet-toggle-${item.id}`}
          aria-pressed={showAll}
          onClick={() => toggleGroupShowAll(item.id)}
        >
          {showAll ? 'Hide quiet' : `${quietCount} quiet · Show all`}
        </button>
      ) : null}
    </>
  );
}

/* ---------- the agent area: always the last thing on the rail ---------- */

const STATUS: Record<LentMark['status'], string> = { idle: 'Idle', working: 'Working', needs_you: 'Needs you', done: 'Done' };

// A standing grant is the one kind that doesn't end by itself, and for an agent on another
// machine the one thing that keeps Bulkhead listening with nobody at the Mac. So it is marked
// wherever it shows: under its agent, on the bar while you watch it, and before you lend it.
const STANDING_TIP = 'A standing grant: it stays lent, with nobody at this Mac too, until you return it.';

function StandingMark() {
  return (
    <span class="ag-stand" data-k="standing" title={STANDING_TIP}>
      Standing
    </span>
  );
}

// One thing an agent has: click to watch it where it is.
function AgentItem({ item }: { item: AgentItemView }) {
  const closed = item.state === 'closed';
  return (
    <button
      class={`ag-it${closed ? ' closed' : ''}`}
      data-k={`agent-item-${item.id}`}
      aria-current={item.active}
      title={`${closed ? `${item.title}: lent, and not open. The agent can open it.` : item.yours ? `${item.title}: you are driving it` : `${item.title}: click to watch`}${item.standing ? `\n${STANDING_TIP}` : ''}`}
      onClick={() => send({ type: 'select-item', id: item.id })}
      onContextMenu={menuAt('agent-item', item.id)}
    >
      {item.loading ? <span class="spin" /> : item.icon ? <span class="fav gl"><Mark icon={item.icon} fallback="" /></span> : item.favicon ? <img class="fav" src={item.favicon} alt="" /> : <span class="fav" />}
      <span class="tt">{item.title}</span>
      {item.standing ? <StandingMark /> : null}
      {item.yours ? <span class="ag-you">You</span> : null}
    </button>
  );
}

// An agent, by the name and colour the config gives it, with what it has underneath: its own
// tabs, then each space it has something from, with that space's own tile.
function AgentRow({ a }: { a: AgentView }) {
  const key = `agent:${a.id}`;
  const ask = (what: 'tab' | 'app' | 'group') => (id: string) => send({ type: 'warp-ask', what, id, agent: a.id });
  // While MCP keeps the agent out, that is what is said of it: nothing else about it is so.
  const sub = a.barred ?? (a.status !== 'idle' ? STATUS[a.status] : a.connected ? 'Connected' : a.remote && !a.paired ? 'Not paired' : a.where);
  return (
    // Dropping something on an agent asks how it should be lent; nothing is lent by the drop.
    <div class={`ag${a.empty ? ' ag-empty' : ''}${over(key)}`} data-k={`agent-${a.id}`} style={{ '--ac': a.color }} {...dropOn(key, { tab: ask('tab'), app: ask('app'), tapp: ask('app'), bargroup: ask('group') }, true)}>
      <button
        class="ag-row"
        data-k={`agent-row-${a.id}`}
        aria-current={a.active}
        title={a.tip}
        onClick={(e) => {
          if (a.own.length) send({ type: 'watch', agent: a.id });
          else if (a.spaces[0]) send({ type: 'watch', agent: a.id, space: a.spaces[0].id });
          else api.menu('agent', a.id, { x: e.clientX, y: e.clientY });
        }}
        onContextMenu={menuAt('agent', a.id)}
      >
        <span class="ag-ico" style={toneVars(a.color)}>
          {a.abbr}
          <span class={`ag-st st-${a.status}${a.connected ? ' on' : ''}`} data-k={`agent-status-${a.id}`} />
        </span>
        <span class="ag-nm">
          <span class="nm-t">{a.name}</span>
          <small class={a.barred ? 'no' : undefined} data-k={`agent-sub-${a.id}`}>
            {sub}
          </small>
        </span>
      </button>
      {a.own.map((item) => (
        <AgentItem key={item.id} item={item} />
      ))}
      {a.spaces.map((sp) => (
        <div key={sp.id} class="ag-sp" data-k={`agent-space-${a.id}-${sp.id}`}>
          <button class="ag-sp-h" aria-current={sp.active} title={`From ${sp.name}: click to watch, right-click to return all of it`} onClick={() => send({ type: 'watch', agent: a.id, space: sp.id })} onContextMenu={menuAt('agent-space', `${a.id}|${sp.id}`)}>
            <span class="ico sm" style={tileVars(sp.color, sp.iconBackground)}>
              <Mark icon={sp.icon} fallback={sp.abbr} />
            </span>
            <span class="nm-t">{sp.name}</span>
          </button>
          {sp.items.map((item) => (
            <AgentItem key={item.id} item={item} />
          ))}
          {sp.groups.map((g) => (
            <div key={g.grant} class="ag-grp" data-k={`agent-group-${g.grant}`}>
              <button class="ag-grp-h" title={`${g.name}: the whole group is lent. Right-click to return all of it.${g.standing ? `\n${STANDING_TIP}` : ''}`} onClick={() => send({ type: 'watch', grant: g.grant })} onContextMenu={menuAt('agent-group', g.grant)}>
                <span class="nm-t">{g.name}</span>
                {g.standing ? <StandingMark /> : null}
                {g.template ? (
                  <span class="tmark" role="img" aria-label="Template">
                    <Icon name="copies" />
                  </span>
                ) : null}
              </button>
              {g.items.map((item) => (
                <AgentItem key={item.id} item={item} />
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// Pinned under the spaces, and outside what Rearrange can move: nothing can be put below it.
function AgentArea({ s }: { s: ShellState }) {
  // The kill switch is there whenever there is an agent at all, so it is where you expect it
  // when you need it; it stands out while an agent holds something or is connected.
  const anyone = s.agents.length > 0;
  const holding = s.agents.some((a) => !a.empty || a.connected);
  const more = (e: MouseEvent): void => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    api.menu('agents', null, { x: r.left, y: r.bottom + 4 });
  };
  // Said where the agents are, for as long as it is so: no agent can connect. The menu it
  // opens is where that is changed.
  const shut = !s.mcp.on ? { say: 'MCP off', tip: 'MCP is off: no agent can connect, and nothing is listening. Turn it on in this menu.' } : s.mcp.listenOn.length === 0 ? { say: 'No network', tip: 'MCP is on but listens on no network, so no agent can connect. Choose one under MCP Listen On in this menu.' } : null;
  return (
    <section class="agents" data-k="agents" aria-label="Agents" onContextMenu={menuAt('agents', null)}>
      <div class="ag-h">
        <span class="ag-hl">Agents</span>
        {shut ? (
          <button class="ag-off" data-k="mcp-off" title={shut.tip} onClick={more}>
            {shut.say}
          </button>
        ) : null}
        {anyone ? (
          <button class={`ag-kill${holding ? ' live' : ''}`} data-k="kill-switch" aria-label="Kill switch" title="Kill switch: return everything from every agent and disconnect them all (⌃⌥⌘.)" onClick={() => send({ type: 'kill-switch' })}>
            <Icon name="power" />
          </button>
        ) : null}
        <button class="ag-more" data-k="agents-menu" aria-label="Agents menu" title="Add, pair and manage agents" onClick={more}>
          <Icon name="dots" />
        </button>
      </div>
      <div class="ag-list">
        {s.agents.map((a) => (
          <AgentRow key={a.id} a={a} />
        ))}
        {s.agents.length === 0 ? (
          <button class="ag-none" data-k="agents-none" onClick={more}>
            No agents yet. Add one…
          </button>
        ) : null}
      </div>
    </section>
  );
}

function Rail({ s }: { s: ShellState }) {
  const tiles = s.railMode === 'tiles';
  const ed = editing.value;
  const locked = s.privacyLock;
  const isLocked = Boolean(locked);
  useEffect(() => {
    if (isLocked) {
      if (Object.keys(groupQueries.value).length) groupQueries.value = {};
      if (Object.keys(groupShowAll.value).length) groupShowAll.value = {};
    }
  }, [isLocked]);
  const built = new Date(s.build.builtAt);
  const when = Number.isNaN(built.getTime()) ? s.build.builtAt : built.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const pinnedItems = s.rail.filter((item) => item.kind === 'group' && item.pinned);
  const unpinnedItems = s.rail.filter((item) => !(item.kind === 'group' && item.pinned));
  return (
    <aside class={`rail${tiles ? ' tiles' : ''}`} aria-label="Spaces" onContextMenu={locked ? undefined : menuAt('rail', null)}>
      <div class="rail-top drag">
        {!locked ? (
          <button class="rail-arr" data-k="arrange" aria-pressed={s.arranging} aria-label="Rearrange" title={s.arranging ? 'Done rearranging' : 'Rearrange: drag spaces, groups and apps into place'} onClick={() => send({ type: 'arrange', on: !s.arranging })}>
            <Icon name="arrange" />
          </button>
        ) : null}
        <div class="rail-mode" role="group" aria-label="Rail layout">
          <button data-k="rail-list" aria-pressed={!tiles} aria-label="List" title="List: icon and name" onClick={() => send({ type: 'rail-mode', mode: 'list' })}>
            <Icon name="rows" />
          </button>
          <button data-k="rail-tiles" aria-pressed={tiles} aria-label="Tiles" title="Tiles: spaces side by side" onClick={() => send({ type: 'rail-mode', mode: 'tiles' })}>
            <Icon name="tiles" />
          </button>
        </div>
      </div>
      {pinnedItems.length > 0 ? (
        <div class="rail-pinned" data-k="rail-pinned">
          {pinnedItems.map((item) => (
            <RailEntry key={item.kind === 'spaces' ? 'pinned' : item.id} item={item} tiles={tiles} locked={isLocked} arrangingNow={s.arranging} />
          ))}
        </div>
      ) : null}
      <div class="rail-scroll">
        {unpinnedItems.map((item, i) => (
          <RailEntry key={item.kind === 'spaces' ? `loose-${i}` : item.id} item={item} tiles={tiles} locked={isLocked} arrangingNow={s.arranging} />
        ))}
        {locked ? (
          <button class="rail-locked" data-k="rail-locked-summary" title="Privacy Lock is active. Click to unlock." onClick={() => send({ type: 'privacy-unlock' })}>
            <Icon name="lock" />
            <span>{locked.hiddenCount === 1 ? '1 Space hidden' : `${locked.hiddenCount} Spaces hidden`}</span>
          </button>
        ) : null}
        {!locked && ed?.kind === 'new-space' && ed.id === null ? <NewSpace group={null} /> : null}
        {!locked && ed?.kind === 'new-group' ? (
          <NameInput
            initial=""
            placeholder="New group name"
            done={(name) => {
              editing.value = null;
              if (name?.trim()) send({ type: 'add-group', name });
            }}
          />
        ) : null}
        <div class={`rail-end${over('rail-end')}`} data-k="rail-end" {...dropOn('rail-end', { space: (id) => send({ type: 'move-space', id }), rail: (id) => send({ type: 'move-rail', id }) })} />
      </div>
      <AgentArea s={s} />
      <div class="rail-foot">
        {!locked ? (
          <button class="add" data-k="add-space" onClick={() => (editing.value = { kind: 'new-space', id: null })}>
            <Icon name="plus" />
            Add space
          </button>
        ) : null}
        <div class="build" data-k="build" title={`${s.build.engine ?? ''}\nBuilt ${s.build.builtAt}`}>
          Bulkhead {s.build.version} · {s.build.commit}
          <br />
          built {when}
          {s.build.channel === 'release' ? '' : ` · ${s.build.channel}`}
        </div>
      </div>
    </aside>
  );
}

/* ---------- address row ---------- */

function Action({ a }: { a: ActionState }) {
  return (
    <button
      class="ib"
      data-k={`action-${a.extensionId}`}
      aria-label={a.title}
      title={`${a.title}${a.lock ? ` (${a.lock})` : ''}${a.hasOptions ? ' · Right-click for Settings' : ''}`}
      disabled={!a.hasPopup && !a.hasOptions}
      onClick={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        if (a.hasPopup) send({ type: 'action-popup', extensionId: a.extensionId, anchor: { right: r.right, bottom: r.bottom } });
        else if (a.hasOptions) send({ type: 'extension-options', extensionId: a.extensionId });
      }}
      onContextMenu={menuAt('action', a.extensionId)}
    >
      {a.icon ? <img src={a.icon} alt="" /> : <span>{a.name.slice(0, 1)}</span>}
      {a.badge ? <span class="badge" style={a.badgeColor ? { background: a.badgeColor } : undefined}>{a.badge}</span> : null}
    </button>
  );
}

function AddressRow({ s }: { s: ShellState }) {
  const input = useRef<HTMLInputElement>(null);
  const acRef = useRef<InlineAutocompleteState | null>(null);
  const prevTypedRef = useRef<string>('');
  const composingRef = useRef<boolean>(false);
  const suppressRef = useRef<boolean>(false);
  const a = s.active;
  const focusCount = s.focusAddress;
  useEffect(() => {
    if (focusCount > 0) {
      acRef.current = null;
      input.current?.focus();
      input.current?.select();
    }
  }, [focusCount]);
  const watchActive = Boolean(s.watch);
  useEffect(() => {
    acRef.current = null;
  }, [s.space?.id, watchActive]);
  const shown = typing.value ?? displayUrl(a?.url ?? '');
  const hovering = typing.value === null && s.statusUrl !== '';
  useLayoutEffect(() => {
    const el = input.current;
    const ac = acRef.current;
    if (!el || !ac || document.activeElement !== el) return;
    const expected = ac.matches[ac.index];
    if (expected && el.value === expected) {
      el.setSelectionRange(ac.typed.length, expected.length);
    }
  }, [shown]);
  const hasSuggestionSelection = (el: HTMLInputElement): boolean => {
    const ac = acRef.current;
    if (!ac) return false;
    const expected = ac.matches[ac.index];
    return Boolean(
      expected &&
      el.value === expected &&
      el.selectionStart === ac.typed.length &&
      el.selectionEnd === el.value.length &&
      el.selectionEnd > el.selectionStart,
    );
  };
  return (
    <div class="addr drag">
      <button class="ib" data-k="back" aria-label="Back" disabled={!a?.canGoBack} onClick={() => send({ type: 'back' })}>
        <Icon name="back" />
      </button>
      <button class="ib" data-k="fwd" aria-label="Forward" disabled={!a?.canGoForward} onClick={() => send({ type: 'forward' })}>
        <Icon name="fwd" />
      </button>
      <button class="ib" data-k="reload" aria-label={a?.loading ? 'Stop' : 'Reload'} disabled={!a || a.state === 'blank'} onClick={() => send({ type: a?.loading ? 'stop' : 'reload' })}>
        <Icon name={a?.loading ? 'x' : 'reload'} />
      </button>
      {a?.kind === 'app' ? (
        <button class="ib" data-k="home" aria-label="Home" title="Go to this app's home page" onClick={() => send({ type: 'home' })}>
          <Icon name="home" />
        </button>
      ) : null}
      <div class="url">
        {s.watch ? (
          // The page showing is in an agent's hands: the chip names the agent, and whose
          // identity the page has, in that identity's colour.
          <span class="idchip agent" data-k="idchip" style={toneVars(s.watch.space?.color ?? s.watch.agent.color)}>
            <Icon name="bot" />
            {s.watch.space ? `${s.watch.agent.name} · ${s.watch.space.name}` : `${s.watch.agent.name}'s own tabs`}
          </span>
        ) : s.space ? (
          <span class="idchip" data-k="idchip" style={{ '--c': s.space.color }}>
            {s.space.incognito ? <Icon name="mask" /> : null}
            {s.space.incognito ? `${s.space.name} · incognito` : s.space.name}
          </span>
        ) : null}
        {a?.unverified ? (
          <button
            class="warnchip"
            data-k="unverified"
            title="This page was opened anyway: its server's certificate can't be checked. Click to see it, or to stop accepting it."
            onClick={(e) => {
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              api.menu('certificate', null, { x: r.left, y: r.bottom + 6 });
            }}
          >
            Not verified
          </button>
        ) : null}
        {hovering ? <span class="hover">{s.statusUrl}</span> : null}
        <input
          ref={input}
          data-k="address"
          style={hovering ? { display: 'none' } : undefined}
          value={shown}
          placeholder={s.space ? `Search or type an address in ${s.space.name}` : s.privacyLock ? 'Privacy Lock is on' : 'Add a space to start'}
          disabled={!s.space}
          spellcheck={false}
          autocomplete="off"
          onFocus={(e) => {
            const el = e.currentTarget as HTMLInputElement;
            acRef.current = null;
            suppressRef.current = false;
            composingRef.current = false;
            editAddress(el);
            prevTypedRef.current = el.value;
          }}
          onCompositionStart={() => {
            composingRef.current = true;
            acRef.current = null;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            prevTypedRef.current = (e.currentTarget as HTMLInputElement).value;
          }}
          onMouseDown={() => {
            acRef.current = null;
          }}
          onInput={(e) => {
            const el = e.currentTarget as HTMLInputElement;
            const ev = e as unknown as InputEvent;
            const inputType = typeof ev.inputType === 'string' ? ev.inputType : '';
            const isDeletingOrNonAppend =
              suppressRef.current ||
              watchActive ||
              /^(delete|history|insertFromPaste|insertFromDrop)/i.test(inputType);
            suppressRef.current = false;
            const caretAtEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
            const step = stepInlineAutocomplete({
              value: el.value,
              prevTyped: prevTypedRef.current,
              caretAtEnd,
              isComposing: composingRef.current || Boolean(ev.isComposing),
              isDeletingOrNonAppend,
              isInsertText: inputType === 'insertText',
              candidates: watchActive ? [] : s.autocomplete,
            });
            prevTypedRef.current = el.value;
            acRef.current = step.state;
            typing.value = step.displayValue;
            if (step.state) {
              el.value = step.displayValue;
              el.setSelectionRange(step.selectionStart, step.selectionEnd);
            }
          }}
          onPaste={(e) => {
            // A link broken across lines arrives whole, as in Chrome (see pastedText). Left to the
            // text field, the line breaks go but the padding around them stays, inside the link.
            const text = e.clipboardData?.getData('text/plain');
            if (!text) return;
            e.preventDefault();
            const el = e.currentTarget as HTMLInputElement;
            const clean = pastedText(text);
            acRef.current = null;
            suppressRef.current = true;
            // As typing: it can be undone, and it raises input like any other edit.
            if (!document.execCommand('insertText', false, clean)) {
              el.setRangeText(clean, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, 'end');
              prevTypedRef.current = el.value;
              typing.value = el.value;
            }
            suppressRef.current = false;
          }}
          onBlur={() => {
            acRef.current = null;
            prevTypedRef.current = '';
            suppressRef.current = false;
            composingRef.current = false;
            typing.value = null;
          }}
          onKeyDown={(e) => {
            const el = e.currentTarget as HTMLInputElement;
            if (e.key === 'Backspace' || e.key === 'Delete') {
              const start = el.selectionStart ?? el.value.length;
              const end = el.selectionEnd ?? el.value.length;
              const willDelete =
                el.value.length > 0 &&
                (start !== end || (e.key === 'Backspace' ? start > 0 : start < el.value.length));
              if (willDelete) suppressRef.current = true;
              acRef.current = null;
              return;
            }
            suppressRef.current = false;
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !watchActive && !composingRef.current && !e.altKey && !e.ctrlKey && !e.metaKey) {
              const baseTyped = hasSuggestionSelection(el) ? acRef.current!.typed : el.value;
              const next = cycleInlineAutocomplete(
                hasSuggestionSelection(el) ? acRef.current : null,
                baseTyped,
                e.key === 'ArrowDown' ? 1 : -1,
                s.autocomplete,
              );
              if (next) {
                e.preventDefault();
                acRef.current = next.state;
                prevTypedRef.current = next.state.typed;
                typing.value = next.displayValue;
                el.value = next.displayValue;
                el.setSelectionRange(next.selectionStart, next.selectionEnd);
                return;
              }
            }
            if (hasSuggestionSelection(el)) {
              if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey)) {
                e.preventDefault();
                acRef.current = null;
                prevTypedRef.current = el.value;
                el.setSelectionRange(el.value.length, el.value.length);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                const typed = acRef.current!.typed;
                acRef.current = null;
                prevTypedRef.current = typed;
                typing.value = typed;
                el.value = typed;
                el.setSelectionRange(typed.length, typed.length);
                return;
              }
              if (e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
                acRef.current = null;
              }
            }
            if (e.key === 'Enter' && el.value.trim()) {
              acRef.current = null;
              send({ type: 'navigate', input: el.value });
              el.blur();
            } else if (e.key === 'Escape') {
              acRef.current = null;
              el.blur();
              send({ type: 'focus-page' });
            }
          }}
        />
        {a?.loading ? <span class="spin" aria-label="Loading" /> : null}
        {a?.chip ? (
          <span class="modechip" data-k="modechip">
            {a.template ? (
              <span class="tmark" data-k="modechip-mark" role="img" aria-label="Template" title={`From the ${a.template.name} template: ${templateTip(a.template.usedIn, a.template.version)}`}>
                <Icon name="copies" />
              </span>
            ) : null}
            {a.chip}
          </span>
        ) : null}
      </div>
      <div class="tools">
        <MediaBar media={s.media} />
        <Counts counts={s.counts} />
        <button
          class="ib"
          data-k="capture"
          aria-label="Screenshot"
          title="Screenshot"
          disabled={!a || a.state !== 'awake'}
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            api.menu('capture', null, { x: r.left, y: r.bottom + 4 });
          }}
        >
          <Icon name="cam" />
        </button>
        <button class="ib" data-k="switcher" aria-label="Quick switcher" title="Quick switcher (⌘K)" disabled={!s.space} onClick={() => send({ type: 'switcher' })}>
          <Icon name="search" />
        </button>
        {s.downloads ? <Downloads d={s.downloads} /> : null}
        {s.privacyLock ? (
          <button
            class="plock-pill"
            data-k="privacy-lock-pill"
            aria-label="Privacy Lock is on. Click to unlock."
            title="Privacy Lock is on (⌥⌘L) · Click to unlock"
            onClick={() => send({ type: 'privacy-unlock' })}
          >
            <Icon name="shield" />
            <span>Privacy Lock</span>
          </button>
        ) : (
          <button
            class="ib"
            data-k="privacy-lock"
            aria-label="Privacy Lock"
            title="Privacy Lock (⌥⌘L) · Right-click to keep current Space"
            onClick={() => send({ type: 'privacy-lock', keepCurrent: false })}
            onContextMenu={menuAt('privacy-lock', null)}
          >
            <Icon name="shield" />
          </button>
        )}
        {s.actions.map((x) => (
          <Action key={x.extensionId} a={x} />
        ))}
        <button
          class="ib"
          data-k="extensions"
          aria-label="Extensions"
          title="Extensions"
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            api.menu('extensions', null, { x: r.left, y: r.bottom + 4 });
          }}
        >
          <Icon name="ext" />
        </button>
        <button
          class="ib"
          data-k="settings"
          aria-label="Settings"
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            api.menu('settings', null, { x: r.left, y: r.bottom + 4 });
          }}
        >
          <Icon name="gear" />
        </button>
      </div>
    </div>
  );
}

// Always-present media-aware top controls : fixed width (232px) as the first child of
// .tools so toolbar geometry never shifts when audio starts or stops.
function MediaBar({ media }: { media: MediaView }) {
  const target = media.target ? media.sources.find((s) => s.item === media.target) ?? null : null;
  const open = volPopOpen.value;
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (!volPopOpen.value) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest('[data-k="media-vol-wrap"]')) return;
      volPopOpen.value = false;
    };
    const onKey = (e: KeyboardEvent): void => {
      if (volPopOpen.value && e.key === 'Escape') volPopOpen.value = false;
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const displayText = target ? (target.app ? `${target.app} · ${target.title}` : target.title) : 'Nothing playing';
  const fullTip = target
    ? `${displayText}${target.artist ? ` — ${target.artist}` : ''} · ${target.spaceName}${target.lent ? ' · lent to agent' : ''}`
    : 'Nothing playing';
  const isPlaying = target?.state === 'playing';
  const silenced = media.muted || media.volume === 0;

  return (
    <div class={`mbar${target ? '' : ' idle'}${target?.lent ? ' lent' : ''}${media.solo ? ' solo' : ''}`} data-k="media-bar" data-solo={media.solo ? 'true' : undefined} role="region" aria-label="Media controls">
      <button
        class="mb"
        data-k="media-prev"
        aria-label="Previous"
        title="Previous (⌥⌘←)"
        disabled={!target || !target.can.prev}
        onClick={() => send({ type: 'media', action: 'previoustrack' })}
      >
        <Icon name="prev" />
      </button>
      <button
        class="mb"
        data-k="media-toggle"
        aria-label={isPlaying ? 'Pause' : 'Play'}
        title={isPlaying ? 'Pause (⌥⌘P)' : 'Play (⌥⌘P)'}
        disabled={!target}
        onClick={() => send({ type: 'media', action: 'toggle' })}
      >
        <Icon name={isPlaying ? 'pause' : 'play'} />
      </button>
      <button
        class="mb"
        data-k="media-next"
        aria-label="Next"
        title="Next (⌥⌘→)"
        disabled={!target || !target.can.next}
        onClick={() => send({ type: 'media', action: 'nexttrack' })}
      >
        <Icon name="next" />
      </button>
      <span class="mbar-lbl" data-k="media-label" title={fullTip}>
        {target ? <span class="mbar-dot" style={{ '--c': target.color }} aria-hidden="true" /> : null}
        {target?.lent ? <span class="mbar-a" aria-hidden="true" /> : null}
        <span class="mbar-t">{displayText}</span>
      </span>
      <div class="mbar-vol-wrap" data-k="media-vol-wrap">
        <button
          class={`mb${silenced ? ' muted' : ''}${media.solo ? ' solo' : ''}`}
          data-k="media-vol"
          aria-label={media.solo ? 'Volume (Quiet Other Apps active)' : 'Volume'}
          aria-expanded={open}
          title={
            media.solo
              ? `Quiet Other Apps active · Volume ${Math.round(media.volume * 100)}%`
              : media.muted
                ? 'Muted (click for volume)'
                : `Volume ${Math.round(media.volume * 100)}%`
          }
          onClick={() => {
            volPopOpen.value = !volPopOpen.value;
          }}
        >
          <Icon name={silenced ? 'spkoff' : 'spk'} />
        </button>
        {open ? (
          <div class="mbar-pop" data-k="media-vol-pop" role="dialog" aria-label="Browser volume">
            <div class="mbar-pop-row">
              <button
                class={`mb${media.muted ? ' muted' : ''}`}
                data-k="media-mute-all"
                aria-label={media.muted ? 'Unmute all' : 'Mute all'}
                title={media.muted ? 'Unmute all (⌥⌘M)' : 'Mute all (⌥⌘M)'}
                onClick={() => send({ type: 'mute-all' })}
              >
                <Icon name={media.muted ? 'spkoff' : 'spk'} />
              </button>
              <input
                type="range"
                class="mbar-range"
                data-k="media-vol-slider"
                aria-label="Global volume"
                min="0"
                max="1"
                step="0.02"
                value={String(media.volume)}
                onInput={(e) => send({ type: 'volume', value: Number((e.currentTarget as HTMLInputElement).value) })}
              />
              <span class="mbar-pct">{Math.round(media.volume * 100)}%</span>
            </div>
            <button
              type="button"
              class={`mbar-solo${media.solo ? ' on' : ''}`}
              data-k="media-solo"
              aria-pressed={media.solo}
              disabled={!target && !media.solo}
              title={
                media.solo
                  ? 'Other apps and tabs are muted — click to unmute them'
                  : target
                    ? 'Mute every other tab and app while keeping this stream playing'
                    : 'Start a stream first to quiet other apps'
              }
              onClick={() => send({ type: 'media-solo' })}
            >
              Quiet Other Apps
            </button>
          </div>
        ) : null}
      </div>
      <button
        class="mb mbar-chev"
        data-k="media-menu"
        aria-label="Media sources"
        title="Media sources & controls"
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          api.menu('media', null, { x: r.left, y: r.bottom + 4 });
        }}
      >
        <Icon name="chev" />
      </button>
    </div>
  );
}

// Unread count chips for apps that opted in (D18, D29): up to six across all spaces, in rail then
// app-bar order, sitting with the toolbar icons above the agent line. Clicking a chip jumps straight
// to that space and app; any beyond six fold into a single +N button that opens the overflow menu.
function Counts({ counts }: { counts: CountView[] }) {
  if (counts.length === 0) return null;
  const shown = counts.slice(0, 6);
  const extra = counts.length - shown.length;
  return (
    <div class="counts" data-k="counts" role="region" aria-label="Unread counts">
      {shown.map((c) => {
        const label = c.n === null ? '' : formatCount(c.n);
        const stateNote = c.lent ? ' · lent to agent' : c.stale ? ' · last seen' : '';
        return (
          <button
            key={`${c.space}:${c.app}`}
            class={`cchip${c.stale ? ' stale' : ''}${c.lent ? ' lent' : ''}`}
            data-k={`count-${c.space}-${c.app}`}
            title={`${c.name} · ${c.spaceName}${stateNote}`}
            aria-label={`${c.name} in ${c.spaceName}: ${c.n ?? 0} unread`}
            style={{ '--c': c.color }}
            onClick={() => send({ type: 'open-count', space: c.space, app: c.app })}
          >
            <span class="cchip-dot" aria-hidden="true" />
            <span class="cchip-i" aria-hidden="true">
              {c.icon?.startsWith('data:image/') ? <img class="cchip-img" src={c.icon} alt="" /> : <Mark icon={c.icon} fallback={c.name.slice(0, 1).toUpperCase()} />}
            </span>
            <span class="n">{label}</span>
            {c.lent ? <span class="cchip-a" aria-hidden="true" /> : null}
          </button>
        );
      })}
      {extra > 0 ? (
        <button
          class="cchip more"
          data-k="counts-more"
          title={`${extra} more unread`}
          aria-label={`${extra} more unread`}
          onClick={(e) => {
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            api.menu('counts', null, { x: r.left, y: r.bottom + 4 });
          }}
        >
          +{extra}
        </button>
      ) : null}
    </div>
  );
}

// The downloads of this session. It appears with the first one; while any is still coming in it
// shows how many, and how far along they are when the servers said how big.
function Downloads({ d }: { d: NonNullable<ShellState['downloads']> }) {
  const pct = d.progress === null ? null : Math.floor(d.progress * 100);
  const tip = d.active ? `${d.active === 1 ? '1 download' : `${d.active} downloads`} coming in${pct === null ? '' : `, ${pct}% done`}` : 'Downloads';
  return (
    <button
      class={`ib${d.active ? ' busy' : ''}`}
      data-k="downloads"
      aria-label={tip}
      title={tip}
      style={pct === null ? undefined : { '--p': `${pct}%` }}
      onClick={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        api.menu('downloads', null, { x: r.left, y: r.bottom + 4 });
      }}
    >
      <Icon name="down" />
      {d.active ? <span class="badge">{d.active}</span> : null}
    </button>
  );
}

// The browser's own sign-in box, for a server that asks "who are you?" before it sends a page (a
// firewall, a router). It is drawn in the window's own frame, where no page can draw, and names
// the server as the connection knows it. What's typed goes to that server and nowhere else.
function SignIn({ a }: { a: NonNullable<ShellState['signIn']> }) {
  const user = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  useEffect(() => {
    user.current?.focus();
  }, [a.host, a.realm, a.retry]);
  const submit = (e: Event): void => {
    e.preventDefault();
    send({ type: 'sign-in-answer', user: user.current?.value ?? '', password: password.current?.value ?? '' });
    if (password.current) password.current.value = '';
  };
  return (
    <form class="bar auth" data-k="sign-in" onSubmit={submit}>
      <span>
        <b data-k="sign-in-host">{a.proxy ? `The proxy ${a.host}` : a.host}</b> asks for a user name and password{a.panel ? ', for the page in the panel' : ''}.
        {a.realm ? <> It says: “{a.realm}”.</> : null}
        {a.retry ? <em data-k="sign-in-retry"> That user name and password weren’t accepted.</em> : null}
        {a.insecure ? <em data-k="sign-in-insecure"> This connection isn’t encrypted: the password would be sent in the clear.</em> : null}
      </span>
      <input ref={user} data-k="sign-in-user" placeholder="User name" aria-label="User name" autocomplete="off" spellcheck={false} />
      <input ref={password} data-k="sign-in-password" type="password" placeholder="Password" aria-label="Password" autocomplete="off" />
      <button class="btn primary" type="submit" data-k="sign-in-go">Sign In</button>
      <button class="btn" type="button" data-k="sign-in-cancel" onClick={() => send({ type: 'sign-in-cancel' })}>Cancel</button>
    </form>
  );
}

// Find in page. The page marks every match; the bar says which one is marked, of how many.
function Find({ f }: { f: NonNullable<ShellState['find']> }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [f.focus]);
  const count = !f.text ? '' : f.total === 0 ? 'No matches' : `${f.current} of ${f.total}`;
  return (
    <div class="bar find" data-k="find">
      <input
        ref={input}
        data-k="find-input"
        defaultValue={f.text}
        placeholder="Find in page"
        aria-label="Find in page"
        spellcheck={false}
        autocomplete="off"
        onInput={(e) => send({ type: 'find-text', text: (e.currentTarget as HTMLInputElement).value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') send({ type: 'find-step', delta: e.shiftKey ? -1 : 1 });
          else if (e.key === 'Escape') send({ type: 'find', open: false });
        }}
      />
      <span class="find-n" data-k="find-count" aria-live="polite">{count}</span>
      <button class="ib" data-k="find-prev" aria-label="Previous match" title="Previous (⇧⌘G)" disabled={f.total < 1} onClick={() => send({ type: 'find-step', delta: -1 })}>
        <Icon name="up" />
      </button>
      <button class="ib" data-k="find-next" aria-label="Next match" title="Next (⌘G)" disabled={f.total < 1} onClick={() => send({ type: 'find-step', delta: 1 })}>
        <Icon name="chev" />
      </button>
      <button class="btn" data-k="find-done" onClick={() => send({ type: 'find', open: false })}>Done</button>
    </div>
  );
}

/* ---------- app bar ---------- */

// An app is its icon: the one chosen for it, else its site's own, else its initials. Its name is
// in the tooltip, so a long app bar stays short.
function App({ app, color }: { app: AppView; color: string }) {
  const ed = editing.value;
  if ((ed?.kind === 'app' || ed?.kind === 'template-app') && ed.id === app.id) {
    const inTemplate = ed.kind === 'template-app';
    return (
      <NameInput
        initial={app.name}
        placeholder="App name"
        done={(name) => {
          editing.value = null;
          if (name?.trim() && name.trim() !== app.name) send({ type: 'rename-app', id: app.id, name, ...(inTemplate ? { template: true } : {}) });
        }}
      />
    );
  }
  const running = app.state !== 'blank';
  const key = `app:${app.id}`;
  // A template's apps reorder among themselves, and that reorders the template for every space.
  const kind: DragKind = app.template ? 'tapp' : 'app';
  // Lent, by itself or with its group: it keeps its place, dimmed, with the agent's mark on it.
  // Clicking it watches it where it is; it can't be moved or opened as yours until it's back.
  if (app.lent) {
    return (
      <button class="app lent" data-k={`app-${app.id}`} data-lent={app.lent.agent} aria-pressed={app.active} aria-label={`${app.name}, with ${app.lent.name}`} title={`${app.name}\nWith ${app.lent.name}. Click to watch; right-click to return it.`} onClick={() => send({ type: 'select-item', id: app.id })} onContextMenu={menuAt('app', app.id)}>
        <span class={`ai${running ? '' : ' off'}`} style={{ '--c': color }}>
          <Mark icon={app.icon} fallback={app.favicon ? <img src={app.favicon} alt="" /> : app.abbr} />
        </span>
        <span class="lent-dot" style={{ '--ac': app.lent.color }} />
      </button>
    );
  }
  return (
    <button
      class={`app${app.needs ? ' needs' : ''}${over(key)}`}
      data-k={`app-${app.id}`}
      aria-pressed={app.active}
      aria-label={app.name}
      title={app.tip}
      draggable={arranging()}
      onDragStart={dragStart(kind, app.id)}
      {...dropOn(key, { [kind]: (id: string) => send({ type: 'move-app', id, before: app.id, ...(app.template ? { template: true } : {}) }) })}
      onClick={() => send({ type: 'open-app', id: app.id })}
      onContextMenu={menuAt('app', app.id)}
    >
      <span class={`ai${running ? '' : ' off'}`} style={{ '--c': color }}>
        <Mark icon={app.icon} fallback={app.favicon ? <img src={app.favicon} alt="" /> : app.abbr} />
        {running && app.state === 'awake' ? <span class="dot" /> : null}
      </span>
      {app.audible ? <Icon name="spk" cls="mini" /> : null}
    </button>
  );
}

function AppBar({ s }: { s: ShellState }) {
  const color = s.space?.color ?? '#818c97';
  // A tab dropped on the bar becomes an app; an app dropped on it leaves its group; a group
  // dropped on it goes last.
  const bar = dropOn('appbar', { tab: (id) => send({ type: 'promote-tab', id }), app: (id) => send({ type: 'move-app', id }), bargroup: (id) => send({ type: 'move-bar-group', id }) });
  return (
    <div class={`appbar${over('appbar')}`} data-k="appbar" onContextMenu={menuAt('appbar', null)} {...bar}>
      {s.groups.map((g, i) => {
        if (g.kind === 'loose') {
          return (
            <>
              {i > 0 ? <span class="vdiv" /> : null}
              {g.apps.map((a) => (
                <App key={a.id} app={a} color={color} />
              ))}
            </>
          );
        }
        // A group: a template placement (the same in every space it's in) or one of this space's own.
        const tpl = g.kind === 'template';
        const key = `bargroup:${g.id}`;
        const ed = editing.value;
        const renaming = ed?.id === g.id && ed.kind === (tpl ? 'template' : 'app-group');
        const before = (id: string): void => send({ type: 'move-bar-group', id, before: g.id });
        const takes = tpl
          ? { app: (id: string) => send({ type: 'template-add-app', id: g.id, app: id }), tab: (id: string) => send({ type: 'template-add-tab', id: g.id, tab: id }), bargroup: before }
          : { app: (id: string) => send({ type: 'set-app-group', id, group: g.id }), bargroup: before };
        return (
          // Lent whole: it keeps its place and its outline, in the agent's colour, and takes
          // nothing dropped on it until it's back.
          <div key={g.id} class={`grp${tpl ? ' tpl' : ' local'}${g.lent ? ' lent' : ''}${over(key)}`} data-k={tpl ? `template-${g.id}` : `appgroup-${g.id}`} data-lent={g.lent?.agent} style={g.lent ? { '--c': color, '--ac': g.lent.color } : { '--c': color }} onContextMenu={menuAt(tpl ? 'template' : 'app-group', g.id)} {...dropOn(key, g.lent ? {} : takes)}>
            {renaming ? (
              <NameInput
                initial={g.name}
                placeholder="Group name"
                done={(name) => {
                  editing.value = null;
                  if (name?.trim() && name.trim() !== g.name) send(tpl ? { type: 'template-rename', id: g.id, name } : { type: 'rename-app-group', id: g.id, name });
                }}
              />
            ) : (
              <span class="grp-l" data-k={`grouplabel-${g.id}`} draggable={arranging() && !g.lent} onDragStart={dragStart('bargroup', g.id)} title={g.lent ? `${g.name}: the whole group is with ${g.lent.name}. Right-click to return it.` : tpl ? g.name : `${g.name}: an app group in this space only`}>
                <span class="grp-n">{g.name}</span>
                {g.lent ? (
                  <span class="lent-tag" data-k={`group-lent-${g.id}`}>
                    {g.lent.name}
                  </span>
                ) : null}
                {tpl ? (
                  <span class="tmark" data-k={`template-mark-${g.id}`} role="img" aria-label="Template" title={`Template: ${templateTip(g.usedIn, g.version)}`}>
                    <Icon name="copies" />
                  </span>
                ) : null}
              </span>
            )}
            {g.apps.map((a) => (
              <App key={a.id} app={a} color={color} />
            ))}
          </div>
        );
      })}
      {editing.value?.kind === 'add-extension' ? (
        <NameInput
          initial=""
          placeholder="Chrome Web Store link or extension ID"
          wide
          done={(source) => {
            editing.value = null;
            if (source?.trim()) send({ type: 'extension-add', source });
          }}
        />
      ) : null}
      {editing.value?.kind === 'new-app-group' ? (
        <NameInput
          initial=""
          placeholder="New app group name"
          done={(name) => {
            editing.value = null;
            if (name?.trim()) send({ type: 'add-app-group', name });
          }}
        />
      ) : null}
      {editing.value?.kind === 'new-companion-group' && editing.value.id ? (
        <NameInput
          initial=""
          placeholder="New companion group name"
          done={(name) => {
            const appId = editing.value?.id;
            editing.value = null;
            if (name?.trim() && appId) send({ type: 'add-app-to-companion', app: appId, name });
          }}
        />
      ) : null}
      {s.space && s.groups.length === 0 && editing.value?.kind !== 'new-app-group' ? <span class="hint">No apps in {s.space.name} yet. Right-click a tab and choose Promote to App.</span> : null}
    </div>
  );
}

/* ---------- tabs ---------- */

function Ring({ fraction }: { fraction: number }) {
  const C = 2 * Math.PI * 5;
  return (
    <svg class="i" viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-opacity=".3" stroke-width="2" />
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray={`${(C * fraction).toFixed(1)} ${C.toFixed(1)}`} transform="rotate(-90 7 7)" />
    </svg>
  );
}

function Tab({ t, color }: { t: TabView; color: string }) {
  const key = `tab:${t.id}`;
  // Lent: a placeholder in the tab's own slot, so you can see where it will come back to. It
  // says who has it; clicking it watches the page where it is. It can't be closed or dragged
  // from here, and other tabs still reorder around it.
  if (t.lent) {
    return (
      <div class={`tab lent${t.active ? ' on' : ''}${over(key)}`} role="tab" aria-selected={t.active} data-k={`tab-${t.id}`} data-lent={t.lent.agent} style={{ '--ac': t.lent.color }} title={`${t.title}\nWith ${t.lent.name}. Click to watch; right-click to return it.`} {...dropOn(key, { tab: (id) => send({ type: 'move-tab', id, before: t.id }) }, true)} onContextMenu={menuAt('tab', t.id)}>
        <button class="tab-main" onClick={() => send({ type: 'select-item', id: t.id })}>
          <span class="lent-dot" />
          <span class="tt">
            <span class="lent-with" data-k={`lent-${t.id}`}>
              With {t.lent.name}
            </span>
            <span class="lent-what"> · {t.title}</span>
          </span>
        </button>
      </div>
    );
  }
  const asleep = t.state === 'sleeping' || t.state === 'frozen';
  let mark = null;
  if (t.audible) mark = <span class="st spk" title="Playing audio"><Icon name="spk" /></span>;
  else if (t.state === 'sleeping') mark = <span class="st" title="Sleeping"><Icon name="moon" /></span>;
  else if (t.state === 'frozen') mark = <span class="st" title="Frozen"><Icon name="snow" /></span>;
  else if (t.remaining !== null && !t.active) mark = <span class="st" title="Ephemeral: closes when its time runs out"><Ring fraction={t.remaining} /></span>;
  else if (t.policy === 'always_awake' || t.keepAwake) mark = <span class="st sun" title="Kept awake"><Icon name="sun" /></span>;
  return (
    <div
      class={`tab${t.active ? ' on' : ''}${asleep ? ' sleep' : ''}${over(key)}`}
      role="tab"
      aria-selected={t.active}
      data-k={`tab-${t.id}`}
      title={`${t.title}\n${t.tip}`}
      draggable
      onDragStart={dragStart('tab', t.id)}
      {...dropOn(key, { tab: (id) => send({ type: 'move-tab', id, before: t.id }) }, true)}
      onContextMenu={menuAt('tab', t.id)}
      onAuxClick={(e) => {
        if (e.button === 1) send({ type: 'close-item', id: t.id });
      }}
    >
      <button class="tab-main" onClick={() => send({ type: 'select-item', id: t.id })}>
        {t.loading ? <span class="spin" /> : t.favicon ? <img class="fav" src={t.favicon} alt="" /> : <span class="fav" style={{ '--c': color }} />}
        <span class="tt">{t.title}</span>
        {mark}
      </button>
      <button class="tab-b" aria-label={`Close ${t.title}`} data-k={`close-${t.id}`} onClick={() => send({ type: 'close-item', id: t.id })}>
        <Icon name="x" />
      </button>
    </div>
  );
}

function TabStrip({ s }: { s: ShellState }) {
  const color = s.space?.color ?? '#818c97';
  const end = dropOn('tabs-end', { tab: (id) => send({ type: 'move-tab', id }) }, true);
  return (
    <div
      class={`tabs${dragOver.value === 'tabs-link' ? ' over' : ''}`}
      data-k="tabs"
      role="tablist"
      aria-label="Tabs"
      onDragOver={(e) => {
        // A link dragged from the companion panel, a page or another app: it opens here as a new
        // tab. Only its address is taken.
        if (e.dataTransfer?.types.includes('text/uri-list')) {
          e.preventDefault();
          dragOver.value = 'tabs-link';
        } else end.onDragOver(e);
      }}
      onDragLeave={() => {
        if (dragOver.value === 'tabs-link') dragOver.value = null;
      }}
      onDrop={(e) => {
        const url = (e.dataTransfer?.getData('text/uri-list') ?? '').split(/\r?\n/).find((line) => line && !line.startsWith('#'));
        if (url) {
          e.preventDefault();
          dragOver.value = null;
          send({ type: 'open-left', url: url.trim() });
        } else end.onDrop(e);
      }}
    >
      {s.tabs.map((t) => (
        <Tab key={t.id} t={t} color={color} />
      ))}
      <button class="newtab" data-k="new-tab" aria-label="New tab" title="New tab (⌘T)" disabled={!s.space} onClick={() => send({ type: 'new-tab' })}>
        <Icon name="plus" />
      </button>
    </div>
  );
}

/* ---------- quick switcher ---------- */

const query = signal('');
const picked = signal(0);

// ⌘K: type a few letters of a space, an app or an open tab, anywhere, and go there.
function Switcher({ entries }: { entries: SwitcherEntry[] }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    query.value = '';
    picked.value = 0;
    input.current?.focus();
  }, []);
  const words = query.value.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = entries.filter((e) => words.every((w) => `${e.title} ${e.detail} ${e.spaceName}`.toLowerCase().includes(w))).slice(0, 12);
  const at = Math.min(picked.value, Math.max(0, shown.length - 1));
  const go = (e: SwitcherEntry | undefined): void => {
    send({ type: 'switcher', open: false });
    if (!e) return;
    if (e.kind === 'space') send({ type: 'select-space', id: e.id });
    else if (e.kind === 'app') send({ type: 'open-app', id: e.id });
    else send({ type: 'select-item', id: e.id });
  };
  return (
    <div class="switcher" data-k="switcher-panel">
      <input
        ref={input}
        data-k="switcher-input"
        placeholder="Go to a space, an app or an open tab"
        value={query.value}
        spellcheck={false}
        onInput={(e) => {
          query.value = (e.currentTarget as HTMLInputElement).value;
          picked.value = 0;
        }}
        onBlur={() => send({ type: 'switcher', open: false })}
        onKeyDown={(e) => {
          if (e.key === 'Escape') go(undefined);
          else if (e.key === 'Enter') go(shown[at]);
          else if (e.key === 'ArrowDown') {
            e.preventDefault();
            picked.value = Math.min(at + 1, shown.length - 1);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            picked.value = Math.max(at - 1, 0);
          }
        }}
      />
      <div class="sw-list" role="listbox">
        {shown.map((e, i) => (
          <button key={`${e.kind}:${e.id}`} class="sw-row" role="option" aria-selected={i === at} data-k={`switch-${e.kind}-${e.id}`} onMouseDown={(ev) => ev.preventDefault()} onClick={() => go(e)}>
            <span class="ico sm" style={{ '--c': e.color }}>{e.kind === 'space' ? <Mark icon={e.icon} fallback={e.title.slice(0, 1).toUpperCase()} /> : ''}</span>
            <span class="sw-t">{e.title}</span>
            <span class="sw-d">{e.kind === 'space' ? e.detail : `${e.kind === 'app' ? 'App' : 'Tab'} in ${e.spaceName} · ${e.detail}`}</span>
          </button>
        ))}
        {shown.length === 0 ? <p class="sw-none">Nothing matches.</p> : null}
      </div>
    </div>
  );
}

/* ---------- external link Space Picker (decision D36) ---------- */

function LinkPicker({ p }: { p: LinkPickerView }) {
  const input = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    setSearch('');
    setRemember(false);
    const activeIdx = p.spaces.findIndex((sp) => sp.active);
    setSelectedIdx(activeIdx >= 0 ? activeIdx : 0);
    requestAnimationFrame(() => input.current?.focus());
  }, [p.id]);

  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = p.spaces.filter((sp) => words.every((w) => sp.name.toLowerCase().includes(w)));
  const at = Math.min(selectedIdx, Math.max(0, shown.length - 1));
  const current = shown[at] ?? null;
  const safeUrl = redactUrlForDisplay(p.url);
  const parts = splitUrlForDisplay(safeUrl);
  const rememberBlocked = Boolean(current?.incognito) || p.sharedSignInHost || p.lockedRuleProtected;

  const pickSpace = (sp: LinkPickerView['spaces'][number] | undefined): void => {
    if (!sp) return;
    send({ type: 'link-pick-space', spaceId: sp.id, remember: remember && !sp.incognito && !p.sharedSignInHost && !p.lockedRuleProtected });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      send({ type: 'link-pick-cancel' });
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (shown.length > 0) setSelectedIdx(Math.min(at + 1, shown.length - 1));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length > 0) setSelectedIdx(Math.max(at - 1, 0));
      return;
    }
    if (e.key === 'Enter') {
      const target = e.target as HTMLElement | null;
      if (target && target.tagName === 'BUTTON') return;
      e.preventDefault();
      if (current) pickSpace(current);
      return;
    }
    if (/^[1-9]$/.test(e.key) && ((search === '' && !e.ctrlKey && !e.altKey) || e.metaKey)) {
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < shown.length) {
        e.preventDefault();
        pickSpace(shown[idx]);
      }
    }
  };

  return (
    <div class="lp-wrap" data-k="link-picker" onKeyDown={onKeyDown}>
      <div class="lp-card" role="dialog" aria-modal="true" aria-label="Open external link in Space">
        <div class="lp-head">
          <div class="lp-title-row">
            <h2>Open External Link</h2>
            {p.queueLength > 1 ? (
              <span class="lp-queue" data-k="link-picker-queue">{`1 of ${p.queueLength} links`}</span>
            ) : null}
          </div>
          <div class="lp-url" data-k="link-picker-url" title={safeUrl}>
            <span class="lp-url-pre">{parts.prefix}</span>
            <strong class="lp-host" data-k="link-picker-host">{parts.host}</strong>
            <span class="lp-url-suf">{parts.suffix}</span>
          </div>
        </div>

        {p.privacyLocked ? (
          <div class="lp-plock" data-k="link-picker-privacy-lock">
            <div class="lp-plock-msg">
              <Icon name="shield" />
              <span>
                Privacy Lock is active: only exempt Spaces and Incognito are shown.
                {p.lockedRuleSuppressed ? ' A saved rule for this host was held back because its Space is locked.' : ''}
              </span>
            </div>
            <button type="button" class="btn sm" data-k="link-picker-unlock" onClick={() => send({ type: 'privacy-unlock' })}>
              Unlock Privacy Lock
            </button>
          </div>
        ) : null}

        <input
          ref={input}
          class="lp-search"
          data-k="link-picker-search"
          type="text"
          placeholder="Filter Spaces… (or press 1–9)"
          value={search}
          spellcheck={false}
          onInput={(e) => {
            setSearch((e.currentTarget as HTMLInputElement).value);
            setSelectedIdx(0);
          }}
        />

        <div class="lp-list" data-k="link-picker-list" role="listbox" aria-label="Choose a Space">
          {shown.map((sp, i) => (
            <button
              key={sp.id}
              type="button"
              class="lp-row"
              role="option"
              aria-selected={i === at}
              data-k={`link-picker-space-${sp.id}`}
              onMouseEnter={() => setSelectedIdx(i)}
              onClick={() => pickSpace(sp)}
            >
              <span class="lp-key" aria-hidden="true">{search === '' && i < 9 ? String(i + 1) : ''}</span>
              <span class="ico sm" style={tileVars(sp.color, sp.iconBackground)}>
                <Mark icon={sp.icon} fallback={sp.abbr} />
              </span>
              <span class="lp-name">{sp.name}</span>
              <span class="lp-badges">
                {sp.active ? <span class="lp-badge active">Active</span> : null}
                {sp.incognito ? <span class="lp-badge">Incognito</span> : null}
              </span>
            </button>
          ))}
          {shown.length === 0 ? (
            <p class="lp-none" data-k="link-picker-empty">
              {p.privacyLocked ? 'No exempt Spaces match. Open in Incognito or unlock Privacy Lock.' : 'No Spaces match.'}
            </p>
          ) : null}
        </div>

        <label class={`lp-remember${rememberBlocked ? ' disabled' : ''}`} data-k="link-picker-remember-label">
          <input
            type="checkbox"
            data-k="link-picker-remember"
            checked={remember && !rememberBlocked}
            disabled={rememberBlocked}
            onChange={(e) => setRemember((e.currentTarget as HTMLInputElement).checked)}
          />
          {p.sharedSignInHost ? (
            <span data-k="link-picker-shared-signin-note">
              <code class="lp-host-inline">{p.host}</code> is a shared sign-in host and always asks which Space to open in.
            </span>
          ) : p.lockedRuleProtected ? (
            <span data-k="link-picker-locked-rule-note">
              Saved rule for <code class="lp-host-inline">{p.host}</code> is protected while Privacy Lock is active.
            </span>
          ) : (
            <span>
              Always open <code class="lp-host-inline">{p.host}</code> in this Space
              {current?.incognito ? ' (not available for Incognito)' : ''}
            </span>
          )}
        </label>

        <div class="lp-foot">
          <button
            type="button"
            class="btn lp-incog"
            data-k="link-picker-incognito"
            title="Open in a clean ephemeral Incognito session wiped on close (never saves a rule)"
            onClick={() => send({ type: 'link-pick-incognito' })}
          >
            <Icon name="mask" />
            <span>Open in Incognito</span>
          </button>
          <div class="lp-foot-right">
            <button type="button" class="btn" data-k="link-picker-cancel" onClick={() => send({ type: 'link-pick-cancel' })}>
              Cancel
            </button>
            <button
              type="button"
              class="btn primary"
              data-k="link-picker-open"
              disabled={!current}
              onClick={() => current && pickSpace(current)}
            >
              Open
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------- Settings panel: Default Browser & External Link Rules ---------- */

function SettingsPanel({ s }: { s: SettingsView }) {
  const box = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<{ loading: boolean; isDefault: boolean; http: boolean; https: boolean; platform: string; requested: boolean }>({
    loading: true,
    isDefault: false,
    http: false,
    https: false,
    platform: 'darwin',
    requested: false,
  });

  useEffect(() => {
    box.current?.focus();
    let cancelled = false;
    void api.settings
      ?.defaultBrowserStatus()
      .then((res) => {
        if (!cancelled && res) setStatus((prev) => ({ ...prev, loading: false, ...res }));
      })
      .catch(() => {
        if (!cancelled) setStatus((prev) => ({ ...prev, loading: false }));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const requestDefault = async (): Promise<void> => {
    try {
      const res = await api.settings?.setDefaultBrowser();
      if (res) setStatus({ loading: false, isDefault: res.isDefault, http: res.http, https: res.https, platform: res.platform, requested: true });
    } catch {}
  };

  return (
    <div
      ref={box}
      class="set-wrap"
      data-k="settings-panel"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          send({ type: 'settings-close' });
        }
      }}
    >
      <div class="set-card">
        <div class="set-head">
          <h2>Settings</h2>
          <button type="button" class="btn" data-k="settings-close" onClick={() => send({ type: 'settings-close' })}>
            Done
          </button>
        </div>

        <section class="set-sec" data-k="settings-default-browser">
          <h3>Default Browser</h3>
          <div class="set-db-row">
            <div class="set-db-info">
              <span class={`set-pill${status.isDefault ? ' ok' : ''}`} data-k="settings-default-status">
                {status.loading ? 'Checking…' : status.isDefault ? 'Bulkhead is your default browser' : 'Bulkhead is not the default browser'}
              </span>
              <p class="set-note">
                {status.requested && !status.isDefault
                  ? 'macOS may prompt you to confirm in System Settings → Desktop & Dock → Default web browser.'
                  : 'Set Bulkhead as your Mac default browser to route external links through the Space Picker. macOS may prompt in System Settings → Desktop & Dock → Default web browser.'}
              </p>
            </div>
            <button
              type="button"
              class={`btn${status.isDefault ? '' : ' primary'}`}
              data-k="settings-set-default"
              onClick={() => void requestDefault()}
            >
              {status.isDefault ? 'Re-register Default Browser' : 'Set as Default Browser'}
            </button>
          </div>
        </section>

        <section class="set-sec" data-k="settings-link-rules">
          <h3>External Link Rules</h3>
          <p class="set-note">
            Bulkhead never auto-matches external links by default. Every external link opens the Space Picker unless you explicitly save an exact-hostname rule below (or check &ldquo;Always open&rdquo; in the picker). Shared sign-in hosts such as <code class="lp-host-inline">login.microsoftonline.com</code> and <code class="lp-host-inline">accounts.google.com</code> are never auto-routed.
          </p>
          {s.notice ? (
            <p class="set-warn set-notice" data-k="settings-notice">{s.notice}</p>
          ) : null}
          {s.privacyLocked && s.hiddenRuleCount > 0 ? (
            <p class="set-warn" data-k="settings-hidden-rules">
              {`${s.hiddenRuleCount} saved ${s.hiddenRuleCount === 1 ? 'rule is' : 'rules are'} hidden while Privacy Lock is active.`}
            </p>
          ) : null}
          {s.rules.length === 0 ? (
            <p class="set-empty" data-k="settings-rules-empty">
              No saved link rules. Every external link will ask which Space to open in.
            </p>
          ) : (
            <div class="set-rules" data-k="settings-rules-list">
              {s.rules.map((r) => (
                <div key={r.host} class="set-rule-row" data-k={`settings-rule-${r.host}`}>
                  <code class="set-host">{r.host}</code>
                  <select
                    class="set-select"
                    aria-label={`Target Space for ${r.host}`}
                    data-k={`settings-rule-space-${r.host}`}
                    value={r.stale ? '' : r.spaceId}
                    onChange={(e) => {
                      const nextId = (e.currentTarget as HTMLSelectElement).value;
                      if (nextId) send({ type: 'link-rule-set', host: r.host, spaceId: nextId });
                    }}
                  >
                    {r.stale ? (
                      <option value="" disabled>{`Unavailable (${r.spaceId})`}</option>
                    ) : null}
                    {s.spaces.map((sp) => (
                      <option key={sp.id} value={sp.id}>{sp.name}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    class="btn sm danger"
                    data-k={`settings-rule-delete-${r.host}`}
                    onClick={() => send({ type: 'link-rule-delete', host: r.host })}
                  >
                    Delete
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/* ---------- choosing a region for a screenshot ---------- */

const sel = signal<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

// The page is shown as a still picture, and you drag a rectangle on it. Escape cancels.
function Region({ image }: { image: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    sel.value = null;
    box.current?.focus();
  }, []);
  const point = (e: PointerEvent) => {
    const r = box.current!.getBoundingClientRect();
    return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)) };
  };
  const boxOf = (s: typeof sel.value) => (s ? { x: Math.min(s.x0, s.x1), y: Math.min(s.y0, s.y1), width: Math.abs(s.x1 - s.x0), height: Math.abs(s.y1 - s.y0) } : null);
  const rect = boxOf(sel.value);
  return (
    <div
      ref={box}
      class="region"
      data-k="region"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Escape') send({ type: 'capture-region', rect: null });
      }}
      onPointerDown={(e) => {
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {}
        const p = point(e);
        sel.value = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      }}
      onPointerMove={(e) => {
        if (!sel.value || e.buttons === 0) return;
        const p = point(e);
        sel.value = { ...sel.value, x1: p.x, y1: p.y };
      }}
      // The rectangle as it is when the button comes up, not as it was last drawn: a quick drag
      // can finish before the picture of it has been redrawn.
      onPointerUp={() => send({ type: 'capture-region', rect: boxOf(sel.value) })}
    >
      <img src={image} alt="" draggable={false} />
      {rect ? <div class="region-box" style={{ left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` }} /> : <p class="region-hint">Drag to choose what to capture. Esc cancels.</p>}
    </div>
  );
}

/* ---------- marking up a screenshot ---------- */

type Shape = { tool: 'arrow' | 'box' | 'blur'; x0: number; y0: number; x1: number; y1: number };
const shapes = signal<Shape[]>([]);
const draft = signal<Shape | null>(null);
const tool = signal<Shape['tool']>('arrow');

// Draws the picture and everything put on it, in the picture's own pixels.
function paint(ctx: CanvasRenderingContext2D, img: HTMLImageElement, list: Shape[]): void {
  const line = Math.max(3, Math.round(img.naturalWidth / 320));
  ctx.clearRect(0, 0, img.naturalWidth, img.naturalHeight);
  ctx.drawImage(img, 0, 0);
  for (const s of list) {
    const x = Math.min(s.x0, s.x1);
    const y = Math.min(s.y0, s.y1);
    const w = Math.abs(s.x1 - s.x0);
    const h = Math.abs(s.y1 - s.y0);
    ctx.save();
    if (s.tool === 'blur') {
      if (w >= 2 && h >= 2) {
        ctx.beginPath();
        ctx.rect(x, y, w, h);
        ctx.clip();
        ctx.filter = `blur(${Math.max(8, Math.round(img.naturalWidth / 120))}px)`;
        ctx.drawImage(img, 0, 0);
      }
    } else {
      ctx.strokeStyle = '#e5484d';
      ctx.fillStyle = '#e5484d';
      ctx.lineWidth = line;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (s.tool === 'box') ctx.strokeRect(x, y, w, h);
      else {
        const angle = Math.atan2(s.y1 - s.y0, s.x1 - s.x0);
        const head = line * 5;
        ctx.beginPath();
        ctx.moveTo(s.x0, s.y0);
        ctx.lineTo(s.x1 - Math.cos(angle) * head * 0.6, s.y1 - Math.sin(angle) * head * 0.6);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(s.x1, s.y1);
        ctx.lineTo(s.x1 - Math.cos(angle - 0.45) * head, s.y1 - Math.sin(angle - 0.45) * head);
        ctx.lineTo(s.x1 - Math.cos(angle + 0.45) * head, s.y1 - Math.sin(angle + 0.45) * head);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
  }
}

// An arrow to point, a box to frame, a blur to hide. The original file is kept; this saves a copy.
function Markup({ image }: { image: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const picture = useRef<HTMLImageElement | null>(null);
  const loaded = useRef(signal(false)).current;
  useEffect(() => {
    shapes.value = [];
    draft.value = null;
    tool.value = 'arrow';
    const img = new Image();
    img.onload = () => {
      picture.current = img;
      loaded.value = true;
    };
    img.src = image;
  }, [image]);
  const all = draft.value ? [...shapes.value, draft.value] : shapes.value;
  const ready = loaded.value;
  useEffect(() => {
    const c = canvas.current;
    const img = picture.current;
    if (!c || !img || !ready) return;
    if (c.width !== img.naturalWidth) c.width = img.naturalWidth;
    if (c.height !== img.naturalHeight) c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    if (ctx) paint(ctx, img, all);
  });
  const at = (e: PointerEvent) => {
    const c = canvas.current!;
    const r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * c.width, y: ((e.clientY - r.top) / r.height) * c.height };
  };
  const Tool = ({ name, label }: { name: Shape['tool']; label: string }) => (
    <button class="btn" data-k={`markup-${name}`} aria-pressed={tool.value === name} onClick={() => (tool.value = name)}>
      {label}
    </button>
  );
  return (
    <div
      class="markup"
      data-k="markup"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Escape') send({ type: 'markup-cancel' });
        else if (e.key === 'z' && e.metaKey) shapes.value = shapes.value.slice(0, -1);
      }}
    >
      <div class="markup-bar">
        <Tool name="arrow" label="Arrow" />
        <Tool name="box" label="Box" />
        <Tool name="blur" label="Blur" />
        <button class="btn" data-k="markup-undo" disabled={shapes.value.length === 0} onClick={() => (shapes.value = shapes.value.slice(0, -1))}>
          Undo
        </button>
        <span class="grow" />
        <button class="btn" data-k="markup-cancel" onClick={() => send({ type: 'markup-cancel' })}>
          Cancel
        </button>
        <button class="btn primary" data-k="markup-save" disabled={!ready} onClick={() => canvas.current && send({ type: 'markup-save', image: canvas.current.toDataURL('image/png') })}>
          Save a Copy
        </button>
      </div>
      <div class="markup-view">
        <canvas
          ref={canvas}
          data-k="markup-canvas"
          onPointerDown={(e) => {
            try {
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            } catch {}
            const p = at(e);
            draft.value = { tool: tool.value, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
          }}
          onPointerMove={(e) => {
            if (!draft.value || e.buttons === 0) return;
            const p = at(e);
            draft.value = { ...draft.value, x1: p.x, y1: p.y };
          }}
          onPointerUp={() => {
            const d = draft.value;
            draft.value = null;
            if (d && Math.hypot(d.x1 - d.x0, d.y1 - d.y0) > 4) shapes.value = [...shapes.value, d];
          }}
        />
      </div>
    </div>
  );
}

/* ---------- appearance: a space's colour and icon, an app's icon ---------- */

// The colour being chosen on the wheel, until the space has taken it.
const picking = signal<Hsv | null>(null);
const WHEEL_PX = 336; // drawn at twice its size on screen

// Hue around, saturation outward, at the brightness the slider is set to.
function paintWheel(canvas: HTMLCanvasElement, v: number): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const px = canvas.width;
  const r = px / 2;
  const img = ctx.createImageData(px, px);
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      const d = Math.hypot(x + 0.5 - r, y + 0.5 - r);
      if (d > r) continue;
      const [red, green, blue] = hsvToRgb({ ...wheelAt(x + 0.5, y + 0.5, px), v });
      const i = (y * px + x) * 4;
      img.data[i] = red;
      img.data[i + 1] = green;
      img.data[i + 2] = blue;
      img.data[i + 3] = Math.round(Math.min(1, r - d) * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
}

// Drawn in the stage, in place of the page. For a Space it edits appearance (colour & icon); for
// an App or Companion App it is the full Properties sheet (Name, Exact Home URL, Mode, Sleep
// Policy, Status Bar Count & Count Source, Icon, and Remembered Agent Sites).
function Look({ l, colors, locked }: { l: LookView; colors: string[]; locked: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const wheel = useRef<HTMLCanvasElement>(null);
  const urlInput = useRef<HTMLTextAreaElement>(null);
  const isSpace = l.kind === 'space';
  const isApp = l.kind === 'app';
  const isCompApp = l.kind === 'companion-app';
  const isImage = isDataPngUri(l.icon);
  const text = l.icon && !GLYPHS[l.icon] && !isImage ? l.icon : '';
  const [nameDraft, setNameDraft] = useState(l.name);
  const [urlDraft, setUrlDraft] = useState(l.url ?? '');
  const [urlErr, setUrlErr] = useState<string | null>(null);
  const [iconQuery, setIconQuery] = useState(text);
  const [searching, setSearching] = useState(false);
  const prevName = useRef({ kind: l.kind, id: l.id, name: l.name });
  const prevUrl = useRef({ kind: l.kind, id: l.id, url: l.url });
  const prevIcon = useRef({ kind: l.kind, id: l.id, icon: l.icon });
  const prevColor = useRef(l.color);
  useLayoutEffect(() => {
    picking.value = null;
    const el = box.current;
    if (el && !el.contains(document.activeElement)) el.focus();
  }, [l.kind, l.id]);
  useLayoutEffect(() => {
    const prev = prevName.current;
    if (prev.kind === l.kind && prev.id === l.id && prev.name === l.name) return;
    prevName.current = { kind: l.kind, id: l.id, name: l.name };
    setNameDraft(l.name);
  }, [l.kind, l.id, l.name]);
  useLayoutEffect(() => {
    const prev = prevUrl.current;
    if (prev.kind === l.kind && prev.id === l.id && prev.url === l.url) return;
    prevUrl.current = { kind: l.kind, id: l.id, url: l.url };
    setUrlDraft(l.url ?? '');
    setUrlErr(null);
  }, [l.kind, l.id, l.url]);
  useLayoutEffect(() => {
    const prev = prevIcon.current;
    if (prev.kind === l.kind && prev.id === l.id && prev.icon === l.icon) return;
    prevIcon.current = { kind: l.kind, id: l.id, icon: l.icon };
    setIconQuery(text);
    setSearching(false);
  }, [l.kind, l.id, l.icon]);
  // What was picked stands until the space shows it (a grey has no hue to read back).
  useLayoutEffect(() => {
    if (prevColor.current === l.color) return;
    prevColor.current = l.color;
    if (picking.value && hsvToHex(picking.value) !== l.color.toLowerCase()) picking.value = null;
  }, [l.color]);
  const hsv = picking.value ?? hexToHsv(l.color);
  const shown = picking.value ? hsvToHex(picking.value) : l.color;
  useEffect(() => {
    if (isSpace && wheel.current) paintWheel(wheel.current, hsv.v);
  }, [isSpace, hsv.v]);
  const recolor = (color: string): void => send({ type: 'recolor-space', id: l.id, color });
  const at = (e: PointerEvent): Hsv => {
    const r = wheel.current!.getBoundingClientRect();
    return { ...wheelAt(e.clientX - r.left, e.clientY - r.top, r.width), v: hsv.v };
  };
  const setIcon = (icon?: string): void => {
    if (isSpace) send({ type: 'set-space-icon', id: l.id, ...(icon ? { icon } : {}) });
    else if (isCompApp && l.groupId && l.appId) send({ type: 'set-companion-app-icon', group: l.groupId, app: l.appId, ...(icon ? { icon } : {}) });
    else send({ type: 'set-app-icon', id: l.id, ...(icon ? { icon } : {}), ...(l.template ? { template: true } : {}) });
  };
  const saveName = (raw: string): void => {
    const v = raw.trim();
    if (!v) {
      setNameDraft(l.name);
      return;
    }
    if (v === l.name) return;
    if (isApp) send({ type: 'rename-app', id: l.id, name: v, ...(l.template ? { template: true } : {}) });
    else if (isCompApp && l.groupId && l.appId) send({ type: 'set-companion-app-name', group: l.groupId, app: l.appId, name: v });
  };
  const saveUrl = (go: boolean, rawOverride?: string): void => {
    const raw = rawOverride ?? urlInput.current?.value ?? urlDraft;
    const res = l.template ? validateTemplateAppUrl(raw) : validateAppUrl(raw);
    if ('error' in res) {
      setUrlErr(res.error);
      return;
    }
    setUrlErr(null);
    setUrlDraft(res.url);
    if (isApp) {
      if (res.url !== (l.url ?? '')) send({ type: 'set-app-url', id: l.id, url: res.url, ...(l.template ? { template: true } : {}) });
      if (go) {
        send({ type: 'look-close' });
        send({ type: 'open-app', id: l.id });
        send({ type: 'home' });
      }
    } else if (isCompApp && l.groupId && l.appId) {
      if (res.url !== (l.url ?? '')) send({ type: 'set-companion-app-url', group: l.groupId, app: l.appId, url: res.url });
      if (go) {
        send({ type: 'look-close' });
        send({ type: 'companion-home', group: l.groupId, app: l.appId });
      }
    }
  };
  const setMode = (mode: 'return' | 'follow'): void => {
    if (l.mode === mode) return;
    if (isApp) send({ type: 'set-app-mode', id: l.id, mode, ...(l.template ? { template: true } : {}) });
    else if (isCompApp && l.groupId && l.appId) send({ type: 'set-companion-app-mode', group: l.groupId, app: l.appId, mode });
  };
  const visibleGlyphs = searching ? matchGlyphs(iconQuery) : GLYPH_NAMES;
  const typed = (el: HTMLInputElement, explicit: boolean): void => {
    const v = el.value.trim();
    if (!v) {
      setSearching(false);
      setIconQuery('');
      if (text) setIcon(undefined);
      return;
    }
    const count = graphemeCount(v);
    if (explicit) {
      if (count <= 2) {
        setSearching(false);
        setIconQuery(v);
        if (v !== text) setIcon(v);
        return;
      }
      const lower = v.toLowerCase();
      if (GLYPHS[lower]) {
        setSearching(false);
        setIconQuery('');
        setIcon(lower);
        return;
      }
      const hits = matchGlyphs(v);
      if (hits.length === 1) {
        setSearching(false);
        setIconQuery('');
        setIcon(hits[0]);
        return;
      }
      setSearching(false);
      if (v !== text) setIcon(v);
      return;
    }
    if (count <= 2 && v !== text) {
      setSearching(false);
      setIcon(v);
    }
  };
  const dot = wheelPoint(hsv, 168);
  const plain = isSpace ? l.abbr : l.favicon ? <img src={l.favicon} alt="" /> : l.abbr;
  return (
    <div
      ref={box}
      class="look"
      data-k="look"
      data-kind={l.kind}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Escape') send({ type: 'look-close' });
      }}
    >
      <div class={`look-box${isSpace ? '' : ' props'}`}>
        <div class="look-h">
          {isSpace ? (
            <span class="ico" data-k="look-preview" style={tileVars(shown, l.iconBackground)}>
              <Mark icon={l.icon} fallback={l.abbr} />
            </span>
          ) : (
            <span class="ai big" data-k="look-preview" style={{ '--c': l.color }}>
              <Mark icon={l.icon} fallback={plain} />
            </span>
          )}
          <b>{l.name}</b>
          {!isSpace && (l.spaceName || l.incognito) ? (
            <span
              class="idchip"
              data-k="look-space"
              style={toneVars(l.color)}
              title={
                l.incognito
                  ? 'Incognito identity: throwaway cookies and storage, wiped on close'
                  : isCompApp
                    ? `Signed in as ${l.spaceName}, whatever space is on the left`
                    : `Space: ${l.spaceName}`
              }
            >
              {l.incognito ? 'Incognito' : l.spaceName}
            </span>
          ) : null}
          <span class="grow" />
          <button class="btn primary" data-k="look-done" onClick={() => send({ type: 'look-close' })}>
            Done
          </button>
        </div>
        {l.template ? (
          <p class="look-note" data-k="look-note">
            This app comes from the {l.template} template. Property edits apply in every space it is placed in ({l.usedIn === 1 ? '1 space' : `${l.usedIn} spaces`}).
          </p>
        ) : null}
        {isApp || isCompApp ? (
          <section data-k="prop-general">
            <h3>General</h3>
            <label class="prop-field">
              <span>Name</span>
              <input
                class="prop-in"
                data-k="prop-name"
                value={nameDraft}
                onInput={(e) => setNameDraft((e.currentTarget as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    saveName((e.currentTarget as HTMLInputElement).value);
                  }
                }}
                onBlur={(e) => saveName((e.currentTarget as HTMLInputElement).value)}
              />
            </label>
            <label class="prop-field">
              <span>Home URL</span>
              <textarea
                ref={urlInput}
                class={`prop-in prop-url mono${urlErr ? ' bad' : ''}`}
                data-k="prop-url"
                rows={2}
                spellcheck={false}
                placeholder="https://example.com"
                value={urlDraft}
                onInput={(e) => {
                  const el = e.currentTarget as HTMLTextAreaElement;
                  const clean = el.value.replace(/[\r\n]+/g, '');
                  if (clean !== el.value) el.value = clean;
                  setUrlDraft(clean);
                  if (urlErr) setUrlErr(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    saveUrl(false, (e.currentTarget as HTMLTextAreaElement).value.replace(/[\r\n]+/g, ''));
                  }
                }}
              />
            </label>
            {urlErr ? (
              <p class="prop-err" role="alert" data-k="prop-url-err">
                {urlErr}
              </p>
            ) : null}
            {l.template ? (
              <p class="prop-hint" data-k="prop-url-hint">
                Must start with <code>http://</code> or <code>https://</code>. Use <code>{'{{variable}}'}</code> for per-space values.
              </p>
            ) : null}
            <div class="prop-actions">
              <button type="button" class="btn primary" data-k="prop-url-save" onClick={() => saveUrl(false)}>
                Save
              </button>
              <button type="button" class="btn" data-k="prop-url-save-go" onClick={() => saveUrl(true)}>
                Save &amp; Go
              </button>
              <button
                type="button"
                class="btn"
                data-k="prop-url-current"
                disabled={!l.currentUrl}
                title={l.currentUrl ?? 'Open this app first to use its current page URL'}
                onClick={() => {
                  if (!l.currentUrl) return;
                  const res = l.template ? validateTemplateAppUrl(l.currentUrl) : validateAppUrl(l.currentUrl);
                  if ('error' in res) {
                    setUrlErr(res.error);
                    return;
                  }
                  setUrlDraft(res.url);
                  setUrlErr(null);
                }}
              >
                Use current page
              </button>
            </div>
          </section>
        ) : null}
        {isApp || isCompApp ? (
          <section data-k="prop-mode">
            <h3>Open behavior</h3>
            <div class="prop-seg" role="group" aria-label="Open behavior">
              <button
                type="button"
                class="prop-opt"
                data-k="prop-mode-return"
                aria-pressed={l.mode === 'return'}
                onClick={() => setMode('return')}
              >
                <b>Return</b>
                <small>Always reopen at its home page</small>
              </button>
              <button
                type="button"
                class="prop-opt"
                data-k="prop-mode-follow"
                aria-pressed={l.mode === 'follow'}
                onClick={() => setMode('follow')}
              >
                <b>Follow</b>
                <small>Reopen where you left off</small>
              </button>
            </div>
          </section>
        ) : null}
        {isApp ? (
          <section data-k="prop-lifecycle">
            <h3>Sleep policy</h3>
            <div class="prop-pills" role="group" aria-label="Sleep policy">
              <button
                type="button"
                class="prop-pill"
                data-k="prop-life-default"
                aria-pressed={!l.lifecycle}
                onClick={() => send({ type: 'set-app-lifecycle', id: l.id, ...(l.template ? { template: true } : {}) })}
              >
                From the Space
              </button>
              {POLICY_NAMES.map((p) => (
                <button
                  key={p}
                  type="button"
                  class="prop-pill"
                  data-k={`prop-life-${p}`}
                  aria-pressed={l.lifecycle === p}
                  onClick={() => send({ type: 'set-app-lifecycle', id: l.id, policy: p, ...(l.template ? { template: true } : {}) })}
                >
                  {POLICY_LABELS[p]}
                </button>
              ))}
            </div>
          </section>
        ) : null}
        {isApp ? (
          <section data-k="prop-counts">
            <h3>Status bar count</h3>
            <div class="prop-count-row">
              <label class="prop-check">
                <input
                  type="checkbox"
                  data-k="prop-count"
                  checked={Boolean(l.count)}
                  onChange={(e) => send({ type: 'set-count', app: l.id, on: (e.currentTarget as HTMLInputElement).checked, ...(l.template ? { template: true } : {}) })}
                />
                <span>Include count in status bar</span>
              </label>
              <label class="prop-select">
                <span>Count source</span>
                <select
                  data-k="prop-count-from"
                  value={l.countFrom ?? 'auto'}
                  onChange={(e) => send({ type: 'set-app-count-from', app: l.id, from: (e.currentTarget as HTMLSelectElement).value as CountFrom, ...(l.template ? { template: true } : {}) })}
                >
                  <option value="auto">Auto</option>
                  <option value="title">Page title</option>
                  <option value="badge">App badge</option>
                  <option value="notifications">Notifications</option>
                </select>
              </label>
            </div>
          </section>
        ) : null}
        {isApp || isCompApp ? (
          <section data-k="prop-media">
            <h3>Media controls</h3>
            <div class="prop-count-row">
              <label class="prop-check">
                <input
                  type="checkbox"
                  data-k="prop-media-ignore"
                  checked={Boolean(l.mediaIgnore)}
                  onChange={(e) => {
                    const ignore = (e.currentTarget as HTMLInputElement).checked;
                    if (isApp) {
                      send({ type: 'set-app-media-ignore', app: l.id, ignore, ...(l.template ? { template: true } : {}) });
                    } else if (l.groupId && l.appId) {
                      send({ type: 'set-companion-app-media-ignore', group: l.groupId, app: l.appId, ignore });
                    }
                  }}
                />
                <span>Ignore in media controls</span>
              </label>
            </div>
          </section>
        ) : null}
        {isSpace ? (
          <section class="look-privacy" data-k="look-privacy-lock">
            <h3>Privacy Lock</h3>
            <label class="prop-check">
              <input
                type="checkbox"
                data-k="look-privacy-exempt"
                checked={Boolean(l.privacyLockExempt)}
                disabled={locked}
                onChange={(e) => send({ type: 'set-space-privacy-exempt', id: l.id, exempt: (e.currentTarget as HTMLInputElement).checked })}
              />
              <span>Visible during Privacy Lock</span>
            </label>
            <p class="prop-hint">Keep this Space and its tabs accessible when Privacy Lock hides other Spaces during screen sharing.</p>
          </section>
        ) : null}
        {isSpace ? (
          <section>
            <h3>Colour</h3>
            <div class="swatches grid-6" data-k="look-swatches">
              {colors.map((c) => (
                <button key={c} class="sw" data-k={`look-color-${c}`} aria-label={c} aria-pressed={shown.toLowerCase() === c} style={{ '--c': c }} onClick={() => recolor(c)} />
              ))}
            </div>
            <details class="look-other" data-k="look-other" open={!colors.includes(l.color.toLowerCase()) || undefined}>
              <summary data-k="look-other-toggle">Other…</summary>
              <div class="wheel-row">
              <div class="wheel">
                <canvas
                  ref={wheel}
                  data-k="look-wheel"
                  width={WHEEL_PX}
                  height={WHEEL_PX}
                  onPointerDown={(e) => {
                    try {
                      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                    } catch {}
                    picking.value = at(e);
                  }}
                  onPointerMove={(e) => {
                    if (e.buttons !== 0 && picking.value) picking.value = at(e);
                  }}
                  onPointerUp={() => {
                    if (picking.value) recolor(hsvToHex(picking.value));
                  }}
                />
                <span class="wheel-dot" style={{ left: `${dot.x}px`, top: `${dot.y}px`, background: shown }} />
              </div>
              <div class="wheel-side">
                <label>
                  Brightness
                  <input
                    type="range"
                    data-k="look-value"
                    min="10"
                    max="100"
                    value={Math.round(hsv.v * 100)}
                    onInput={(e) => (picking.value = { ...hsv, v: Number((e.currentTarget as HTMLInputElement).value) / 100 })}
                    onChange={() => {
                      if (picking.value) recolor(hsvToHex(picking.value));
                    }}
                  />
                </label>
                <label>
                  Colour code
                  <input
                    class="hex"
                    data-k="look-hex"
                    key={shown}
                    defaultValue={shown}
                    maxLength={7}
                    spellcheck={false}
                    onKeyDown={(e) => {
                      const v = (e.currentTarget as HTMLInputElement).value.trim();
                      if (e.key === 'Enter' && /^#[0-9a-f]{6}$/i.test(v)) recolor(v);
                    }}
                  />
                </label>
              </div>
            </div>
            </details>
          </section>
        ) : null}
        {isSpace ? (
          <section>
            <h3>Behind the icon</h3>
            <div class="swatches">
              <button class="sw plain" data-k="look-bg-none" aria-pressed={!l.iconBackground} title="Glass" onClick={() => send({ type: 'set-space-icon-background', id: l.id })} />
              <button class="sw" data-k="look-bg-same" aria-label="The space's colour" title="The space's colour" aria-pressed={l.iconBackground?.toLowerCase() === shown.toLowerCase()} style={{ '--c': shown }} onClick={() => send({ type: 'set-space-icon-background', id: l.id, color: shown })} />
              {colors
                .filter((c) => c !== shown.toLowerCase())
                .map((c) => (
                  <button key={c} class="sw" data-k={`look-bg-${c}`} aria-label={c} aria-pressed={l.iconBackground?.toLowerCase() === c} style={{ '--c': c }} onClick={() => send({ type: 'set-space-icon-background', id: l.id, color: c })} />
                ))}
              <input
                class="hex"
                data-k="look-bg-hex"
                key={l.iconBackground ?? ''}
                defaultValue={l.iconBackground ?? ''}
                placeholder="#rrggbb"
                aria-label="Colour code for behind the icon"
                maxLength={7}
                spellcheck={false}
                onKeyDown={(e) => {
                  const v = (e.currentTarget as HTMLInputElement).value.trim();
                  if (e.key === 'Enter' && /^#[0-9a-f]{6}$/i.test(v)) send({ type: 'set-space-icon-background', id: l.id, color: v });
                }}
              />
            </div>
          </section>
        ) : null}
        <section class="look-icon-sec">
          <h3>Icon</h3>
          <div class="glyph-actions" data-k="glyph-actions">
            <button
              type="button"
              class="gl wide"
              data-k="look-icon-none"
              aria-pressed={!l.icon}
              title={isSpace ? 'Its initials' : "The site's own icon"}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSearching(false);
                setIconQuery('');
                setIcon();
              }}
            >
              {plain}
              <span>{isSpace ? 'Initials' : 'Site icon'}</span>
            </button>
            <button
              type="button"
              class="gl wide"
              data-k="look-icon-image"
              aria-pressed={isImage}
              title="Choose a PNG or JPEG image"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSearching(false);
                setIconQuery('');
                send({ type: 'pick-icon', kind: l.kind, id: l.id, ...(l.template ? { template: true } : {}) });
              }}
            >
              <Icon name="cam" />
              <span>Choose image…</span>
            </button>
          </div>
          <div class="glyphs" data-k="glyphs">
            {visibleGlyphs.map((name) => (
              <button
                type="button"
                key={name}
                class="gl"
                data-k={`look-icon-${name}`}
                aria-label={name}
                aria-pressed={l.icon === name}
                title={name}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setSearching(false);
                  setIconQuery('');
                  setIcon(name);
                }}
              >
                <Mark icon={name} fallback="" />
              </button>
            ))}
            {searching && visibleGlyphs.length === 0 ? (
              <p class="glyph-empty" data-k="glyph-empty">
                No matching built-in icons — press Enter to use as text or emoji.
              </p>
            ) : null}
          </div>
          <label class="look-text">
            <span>Search icons, or type 1–2 letters or an emoji</span>
            <input
              data-k="look-text"
              value={iconQuery}
              placeholder="Search icons, or type 1–2 letters or an emoji"
              maxLength={24}
              onInput={(e) => {
                const v = (e.currentTarget as HTMLInputElement).value;
                setIconQuery(v);
                setSearching(v.trim().length > 0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  typed(e.currentTarget as HTMLInputElement, true);
                } else if (e.key === 'Escape' && searching) {
                  e.stopPropagation();
                  setSearching(false);
                  setIconQuery(text);
                }
              }}
              onBlur={(e) => typed(e.currentTarget as HTMLInputElement, false)}
            />
          </label>
        </section>
        {isApp ? (
          <section data-k="app-sites">
            <h3>Remembered agent sites</h3>
            {l.appSites?.length ? (
              <ul class="asites" data-k="app-sites-list">
                {l.appSites.map((entry) => (
                  <li key={`${entry.scope}:${entry.site}`} class="asite" data-k="app-site-row" data-site={entry.site} data-scope={entry.scope}>
                    <code class="asite-host" data-k="app-site-host">{entry.site}</code>
                    {l.template ? (
                      <span class="asite-scope" data-k="app-site-scope">
                        {entry.scope === 'template'
                          ? `${l.template} template (${l.usedIn === 1 ? '1 space' : `${l.usedIn} spaces`})`
                          : `${l.spaceName ?? 'This space'} only`}
                      </span>
                    ) : null}
                    <button
                      class="btn asite-rm"
                      type="button"
                      data-k="app-site-remove"
                      data-site={entry.site}
                      data-scope={entry.scope}
                      onClick={() => send({ type: 'remove-app-site', id: l.id, site: entry.site, scope: entry.scope })}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p class="asite-none" data-k="app-sites-empty">
                None yet. Sites you allow with “Allow &amp; Remember” appear here.
              </p>
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}

/* ---------- a certificate that can't be checked ---------- */

// Shown in place of a page whose server couldn't prove who it is. It is the window's own, so no
// page can imitate it or draw over it. It says what is wrong and shows the certificate, so it can
// be compared with the device's own. "Open Anyway" is there only when the fault is one a device's
// own certificate has, and the main process asks once more before anything is accepted.
function CertificateRefused({ c }: { c: CertificateView }) {
  return (
    <div class="empty cert" data-k="cert-error">
      <h2>{c.server} couldn’t be checked</h2>
      <p data-k="cert-problem">
        Its certificate {c.problem}. This may be a device that made its own certificate, as firewalls and routers do, or someone answering in its place.
      </p>
      {c.changed ? (
        <p class="cert-warn" data-k="cert-changed">
          This is not the certificate you opened {c.server} on before. A device shows a new one after a reset or an update; so does someone else answering for it.
        </p>
      ) : null}
      <dl class="cert-facts">
        <dt>Issued to</dt>
        <dd>{c.issuedTo || 'no name'}</dd>
        <dt>Issued by</dt>
        <dd>{c.issuedBy || 'no name'}</dd>
        <dt>Expires</dt>
        <dd>{c.expires}</dd>
        <dt>Fingerprint (SHA-256)</dt>
        <dd class="fp" data-k="cert-fingerprint">{c.fingerprint}</dd>
      </dl>
      {c.canOpen ? null : (
        <p class="cert-warn" data-k="cert-closed">
          {c.closed}
        </p>
      )}
      <div class="cert-go">
        <button class="btn" data-k="cert-reload" onClick={() => send({ type: 'reload' })}>Try Again</button>
        {c.canOpen ? (
          <button class="btn" data-k="cert-open" onClick={() => send({ type: 'certificate-open' })}>Open Anyway…</button>
        ) : null}
      </div>
    </div>
  );
}

// The last screenshot is on the clipboard from the moment it's taken. This puts it there again,
// for when something else has been copied since, and says so for a moment.
function CopyAgain() {
  const done = copied.value;
  return (
    <button
      class="btn"
      data-k="capture-copy"
      onClick={() => {
        send({ type: 'capture-copy' });
        copied.value = true;
        setTimeout(() => (copied.value = false), 1600);
      }}
    >
      {done ? 'Copied' : 'Copy'}
    </button>
  );
}

/* ---------- the agent line ---------- */

// A small strip top right, under the toolbar's icons, in every space, and always there, so the
// window never shifts when an agent speaks. What an agent wrote is one line of plain text and is
// put in the window as text: nothing in it is ever read as markup, a link or a picture. The
// name beside it, its colour and the space's dot are Bulkhead's own, from the config.
function AgentLine({ s }: { s: ShellState }) {
  const { posts, marks } = s.line;
  const top = posts[0];
  const more = posts.length - 1;
  return (
    <div class="aline" data-k="agent-line" role="status" aria-label="Agent line">
      {top ? (
        <>
          <span class={`pill${top.needsYou ? ' needs' : ''}`} data-k="pill" data-post={top.id} data-agent={top.agent} style={{ '--ac': top.color }}>
            <button class="pill-main" data-k="pill-open" disabled={!top.opens} title={`${top.name}${top.spaceName ? ` · ${top.spaceName}` : ''}${top.needsYou ? ' · needs you' : ''}${top.opens ? '\nClick to watch' : ''}`} onClick={() => send({ type: 'line-open', id: top.id })}>
              {top.dot ? <span class="pill-dot" data-k="pill-dot" style={{ '--c': top.dot }} /> : null}
              <b class="pill-n" data-k="pill-name">
                {top.name}
              </b>
              <span class="pill-t" data-k="pill-text">
                {top.text}
              </span>
            </button>
            {top.needsYou ? (
              // It asked for you: it stays until you say you've dealt with it.
              <button class="pill-b" data-k="pill-done" title="You've dealt with it" onClick={() => send({ type: 'line-answer', id: top.id })}>
                Done
              </button>
            ) : (
              <button class="pill-x" data-k="pill-dismiss" aria-label="Dismiss" title="Dismiss" onClick={() => send({ type: 'line-dismiss', id: top.id })}>
                <Icon name="x" />
              </button>
            )}
          </span>
          {more > 0 ? (
            <button
              class="pill-more"
              data-k="pill-more"
              aria-label={`${more} earlier ${more === 1 ? 'update' : 'updates'}`}
              title="Earlier updates from every agent"
              onClick={(e) => {
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                api.menu('line', null, { x: r.left, y: r.bottom + 4 });
              }}
            >
              +{more}
            </button>
          ) : null}
        </>
      ) : marks.length ? (
        // Nothing new: a small mark for each agent that is connected or holds something.
        marks.map((m) => (
          <button key={m.id} class={`amark st-${m.status}`} data-k={`line-mark-${m.id}`} style={{ '--ac': m.color }} title={`${m.name}: ${STATUS[m.status].toLowerCase()}`} aria-label={`${m.name}: ${STATUS[m.status].toLowerCase()}`} onClick={(e) => api.menu('agent', m.id, { x: e.clientX, y: e.clientY })}>
            <Icon name="bot" />
          </button>
        ))
      ) : (
        <span class="aline-none" data-k="agent-line-empty" title="The agent line: an agent at work posts short updates here">
          <Icon name="bot" />
        </span>
      )}
    </div>
  );
}

// Floating site-fence allow prompts rendered inside the native topmost overlay view.
// Shows Remember ONLY for promoted Apps (p.canRemember); never for generic tabs.
function SitePrompts({ s }: { s: ShellState }) {
  if (!s.sitePrompts.length) return null;
  return (
    <div class="ov-prompts sprompts" data-k="site-prompts" role="region" aria-label="Site access requests">
      {s.sitePrompts.map((p) => {
        const key = `${p.grant}:${p.site}`;
        const policyBlocked = p.status === 'policy_blocked';
        return (
          <div key={key} class={`ov-card ov-sprompt sprompt${policyBlocked ? ' policy' : ''}`} data-k="site-prompt" data-grant={p.grant} data-site={p.site} data-status={p.status} data-rememberable={p.canRemember ? '1' : '0'} style={{ '--ac': p.color }}>
            <div class="sp-head">
              <span class="pill-dot" style={{ '--c': p.spaceColor }} />
              <b class="sp-agent" data-k="sp-agent">{p.agentName}</b>
              <span class="sp-title" data-k="sp-title" title={p.title}>{p.title}</span>
              <span class="sp-sep">blocked</span>
            </div>
            <div class="sp-target">
              <code class="sp-site" data-k="sp-site">{p.site}</code>
              <span class="sp-types" data-k="sp-types">({p.types.join(', ')})</span>
              {policyBlocked ? <em class="sp-policy" data-k="sp-policy">Blocked by Space policy</em> : null}
            </div>
            <div class="sp-actions">
              {!policyBlocked ? (
                <>
                  <button class="sp-btn allow" data-k="sp-allow" onClick={() => send({ type: 'site-prompt', grant: p.grant, site: p.site, decision: 'allow', remember: false })}>
                    Allow
                  </button>
                  {p.canRemember ? (
                    <button class="sp-btn remember" data-k="sp-remember" onClick={() => send({ type: 'site-prompt', grant: p.grant, site: p.site, decision: 'allow', remember: true })}>
                      Allow &amp; Remember
                    </button>
                  ) : null}
                </>
              ) : null}
              <button class="sp-btn deny" data-k="sp-deny" onClick={() => send({ type: 'site-prompt', grant: p.grant, site: p.site, decision: 'deny' })}>
                {policyBlocked ? 'Dismiss' : 'Deny'}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Floating notice card (screenshots, downloads, general notices) rendered inside the native
// topmost overlay view so appearing/dismissing causes zero Stage or Companion layout shift.
function NoticeCard({ s }: { s: ShellState }) {
  if (!s.notice) return null;
  const kind = s.canMarkUp ? 'capture' : s.canOpenDownload ? 'download' : 'general';
  return (
    <div class={`ov-card ov-notice ov-${kind}`} data-k="notice" role="status" aria-live="polite">
      <div class="ov-notice-text">{s.notice}</div>
      <div class="ov-actions">
        {s.canMarkUp ? (
          <>
            <CopyAgain />
            <button class="btn" data-k="mark-up" onClick={() => send({ type: 'markup-open' })}>Mark Up</button>
            <button class="btn" data-k="capture-show" onClick={() => send({ type: 'show-captures' })}>Show</button>
          </>
        ) : null}
        {s.canOpenDownload ? (
          <>
            <button class="btn" data-k="download-open" onClick={() => send({ type: 'download-open' })}>Open</button>
            <button class="btn" data-k="download-show" onClick={() => send({ type: 'download-show' })}>Show in Finder</button>
          </>
        ) : null}
        <button class="btn" data-k="notice-dismiss" onClick={() => send({ type: 'dismiss-notice' })}>Dismiss</button>
      </div>
    </div>
  );
}

// Root component for the dedicated transparent topmost WebContentsView overlay (`?overlay=1`).
function OverlayShell() {
  const s = state.value;
  const lim = overlayLimits.value;
  const viewRef = useRef<HTMLDivElement>(null);
  const stackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.classList.add('is-overlay');
    return () => document.documentElement.classList.remove('is-overlay');
  }, []);

  useEffect(() => {
    if (s?.theme) document.documentElement.dataset.theme = s.theme;
  }, [s?.theme]);

  const measure = (): void => {
    const vp = viewRef.current;
    const st = stackRef.current;
    if (!vp || !st) return;
    const r = st.getBoundingClientRect();
    const width = Math.ceil(Math.min(lim.maxWidth, Math.max(r.width, vp.scrollWidth)));
    const height = Math.ceil(Math.min(lim.maxHeight, Math.max(r.height, st.scrollHeight)));
    if (width > 0 && height > 0) api.overlaySize?.({ width, height });
  };

  const show = Boolean(s && shouldShowOverlay(s));
  useLayoutEffect(() => {
    if (!show) return;
    const vp = viewRef.current;
    const st = stackRef.current;
    if (!vp || !st) return;
    const ro = new ResizeObserver(measure);
    ro.observe(vp);
    ro.observe(st);
    measure();
    const raf = requestAnimationFrame(measure);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [show, s?.notice, s?.canMarkUp, s?.canOpenDownload, s?.sitePrompts.length, lim.maxWidth, lim.maxHeight, copied.value]);

  if (!s || !show) return null;

  return (
    <div
      ref={viewRef}
      class="ov-viewport"
      data-k="overlay-viewport"
      style={{
        '--ov-max-w': `${lim.maxWidth}px`,
        '--ov-max-h': `${lim.maxHeight}px`,
        '--sc': s.space?.color ?? '#818c97',
        ...toneVars(s.space?.color ?? '#818c97'),
      }}
    >
      <div ref={stackRef} class="ov-stack" data-k="overlay-stack">
        <NoticeCard s={s} />
        <SitePrompts s={s} />
      </div>
    </div>
  );
}

/* ---------- watching what an agent has ---------- */

// In place of your own space's page: the page an agent has, whose it is, and what it may do
// there. While the agent drives, your clicks and keys don't reach the page; Take Control makes
// it yours to drive, and stops the agent acting on it until you hand it back. It can still look.
function WatchBar({ w, home }: { w: WatchView; home: string | null }) {
  const yours = w.controller === 'user';
  return (
    <div class="bar watch" data-k="watch" data-controller={w.controller} style={{ '--ac': w.agent.color }}>
      <div class="w-id" data-k="watch-banner" title={yours ? `You are driving this page. ${w.agent.name} can't act on it until you hand it back, and can still see it.` : `${w.agent.name} is driving this page. Your clicks and keys don't reach it.`}>
        <span class="w-dot" />
        <b>{w.agent.name}</b>
        <span class="w-b">{w.banner}</span>
      </div>
      <div class="w-tabs" role="tablist" aria-label="What is being watched">
        {w.tabs.map((t) => (
          <button key={t.id} class="w-tab" role="tab" data-k={`watch-tab-${t.id}`} aria-selected={t.active} title={t.title} onClick={() => send({ type: 'watch', item: t.id })} onContextMenu={menuAt('agent-item', t.id)}>
            {t.loading ? <span class="spin" /> : t.favicon ? <img class="fav" src={t.favicon} alt="" /> : <span class="fav" />}
            <span class="tt">{t.title}</span>
            {t.yours ? <span class="ag-you">You</span> : null}
          </button>
        ))}
        {w.tabs.length === 0 ? <span class="w-none">Nothing is open here yet.</span> : null}
      </div>
      {w.item ? (
        yours ? (
          <button class="btn" data-k="hand-back" onClick={() => send({ type: 'hand-back' })}>
            Hand Back to {w.agent.name}
          </button>
        ) : (
          // It stirs each time you click or type on a page the agent is driving.
          <button key={`n${w.nudge}`} class={`btn primary${w.nudge ? ' nudge' : ''}`} data-k="take-control" title={`${w.agent.name} is driving. Take control to click and type here yourself.`} onClick={() => send({ type: 'take-control' })}>
            Take Control
          </button>
        )
      ) : null}
      {w.item && w.returnTo ? (
        <button class="btn" data-k="watch-return" onClick={() => send({ type: 'return', id: w.item! })}>
          Return to {w.returnTo}
        </button>
      ) : null}
      {w.item && w.canClose ? (
        <button class="btn" data-k="watch-close-item" onClick={() => send({ type: 'close-item', id: w.item! })}>
          Close
        </button>
      ) : null}
      <button class="btn" data-k="watch-done" title="Stop watching" onClick={() => send({ type: 'watch-close' })}>
        {home ? `Back to ${home}` : 'Done'}
      </button>
    </div>
  );
}

/* ---------- the sheet that asks before anything is lent ---------- */

// What you ask of the agent, kept while the sheet is about the same thing.
const asked = signal('');
let askedOf = '';
let pickedModeFocus = -1;
const pickedMode = signal<AgentMode>('interactive');

// To which agent, how much it may do, where it may go, and what you ask of it. Nothing is lent
// until Lend. It starts from what the space's policy and the agent's kind give by default; an
// agent on another machine starts with less.
function WarpSheet({ w }: { w: WarpView }) {
  const mode = useRef<HTMLSelectElement>(null);
  if (pickedModeFocus !== w.focus) {
    pickedModeFocus = w.focus;
    pickedMode.value = w.mode;
  }
  const sites = useRef<HTMLInputElement>(null);
  const note = useRef<HTMLInputElement>(null);
  const target = `${w.what}:${w.id}`;
  if (askedOf !== target) {
    askedOf = target;
    asked.value = '';
  }
  useEffect(() => {
    note.current?.focus();
  }, [w.focus]);
  const chosen = w.agents.find((a) => a.id === w.agent);
  const lend = (e: Event): void => {
    e.preventDefault();
    if (w.refused) return;
    send({ type: 'warp', what: w.what, id: w.id, agent: w.agent, space: w.space.id, mode: (mode.current?.value ?? w.mode) as AgentMode, sites: sites.current?.value ?? w.sites, note: note.current?.value ?? '' });
  };
  return (
    <form
      class="bar sheet"
      data-k="warp-sheet"
      style={{ '--ac': chosen?.color ?? 'var(--agent)' }}
      onSubmit={lend}
      onKeyDown={(e) => {
        if (e.key === 'Escape') send({ type: 'warp-cancel' });
      }}
    >
      <div class="sh-what" data-k="warp-what">
        Lend <b>{w.label}</b> from <b>{w.space.name}</b> to
      </div>
      <select data-k="warp-agent" aria-label="Agent" value={w.agent} onChange={(e) => send({ type: 'warp-ask', what: w.what, id: w.id, agent: (e.currentTarget as HTMLSelectElement).value, space: w.space.id })}>
        {w.agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name} ({a.where}){a.refused ? `: ${a.refused}` : ''}
          </option>
        ))}
      </select>
      {/* Chosen again from the defaults whenever the agent changes: the list is made anew then,
          with the default marked on its option (a list has no default of its own to set). */}
      <select key={`m${w.focus}`} ref={mode} data-k="warp-mode" aria-label="What it may do" title="What it may do with it" disabled={Boolean(w.refused)} value={pickedMode.value} onInput={(e) => (pickedMode.value = (e.currentTarget as HTMLSelectElement).value as AgentMode)} onChange={(e) => (pickedMode.value = (e.currentTarget as HTMLSelectElement).value as AgentMode)}>
        {AGENT_MODES.map((m) => (
          <option key={m} value={m}>
            {MODE_LABELS[m]}
          </option>
        ))}
      </select>
      <input key={`s${w.focus}`} ref={sites} class="sh-sites" data-k="warp-sites" aria-label="Sites it may go to" title="The sites it may go to, separated by commas. Empty: anywhere on the web." defaultValue={w.sites} placeholder="Sites it may go to (empty: anywhere)" spellcheck={false} autocomplete="off" disabled={Boolean(w.refused)} />
      {w.what === 'app' ? (
        <button
          class="btn sh-onboard"
          type="button"
          data-k="warp-onboard"
          aria-pressed={asked.value === ONBOARD_APP_PROMPT}
          title="Fill a strictly read-only onboarding walkthrough prompt so legitimate sub-domains trigger site-fence review"
          disabled={Boolean(w.refused)}
          onClick={() => {
            const next = asked.value === ONBOARD_APP_PROMPT ? '' : ONBOARD_APP_PROMPT;
            asked.value = next;
            if (note.current) {
              note.current.value = next;
              note.current.focus();
            }
          }}
        >
          Onboard
        </button>
      ) : null}
      <input ref={note} class="sh-note" data-k="warp-note" aria-label="What you ask of it" defaultValue={asked.value} placeholder="What you ask of it (optional)" maxLength={MAX_NOTE} autocomplete="off" disabled={Boolean(w.refused)} onInput={(e) => (asked.value = (e.currentTarget as HTMLInputElement).value)} />
      {w.refused ? (
        <em class="sh-no" data-k="warp-refused">
          Can’t be lent: {w.refused}.
        </em>
      ) : (
        <>
          {pickedMode.value === "scripted" ? (
            <em class="sh-stand" data-k="warp-scripted-note">
              Scripts can leave site storage behind; pages reload when returned.
            </em>
          ) : null}
          {/* Said before it is lent, not after: as the sheet stands, this would be a standing grant. */}
          {w.standing ? (
            <em class="sh-stand" data-k="warp-standing" title={`${w.space.name} lets ${chosen?.name ?? 'this agent'} keep this with nobody at this Mac. Lent with no more than the sheet starts with, it stays lent until you return it, and is lent again when Bulkhead starts. Lent with more, it ends like any other.`}>
              Standing: stays lent until you return it
            </em>
          ) : null}
          {w.remote ? (
            <em class="sh-far" data-k="warp-remote">
              {chosen?.where ?? 'Another machine'}
            </em>
          ) : null}
          {/* It can be lent all the same. Said first, so that it isn't lent in the belief that the agent will come. */}
          {w.barred ? (
            <em class="sh-stand" data-k="warp-barred" title={`${chosen?.name ?? 'This agent'} can't connect: ${w.barred}. What you lend it stays lent, and it reaches it once it can connect.`}>
              It can’t connect now: {w.barred}
            </em>
          ) : null}
        </>
      )}
      <button class="btn primary" type="submit" data-k="warp-go" disabled={Boolean(w.refused)}>
        Lend
      </button>
      <button class="btn" type="button" data-k="warp-cancel" onClick={() => send({ type: 'warp-cancel' })}>
        Cancel
      </button>
    </form>
  );
}

// Adding an agent: its name, and for one on another machine, what you call that machine.
// Adding one lends nothing and opens nothing: it connects only once it has a token, or is paired.
function AddAgent({ remote }: { remote: boolean }) {
  const name = useRef<HTMLInputElement>(null);
  const machine = useRef<HTMLInputElement>(null);
  useEffect(() => {
    name.current?.focus();
  }, [remote]);
  const done = (): void => {
    editing.value = null;
  };
  const add = (e: Event): void => {
    e.preventDefault();
    const n = name.current?.value.trim();
    if (!n) return;
    send(remote ? { type: 'add-agent', name: n, machine: machine.current?.value ?? '' } : { type: 'add-agent', name: n });
    done();
  };
  return (
    <form
      class="bar sheet"
      data-k="add-agent"
      onSubmit={add}
      onKeyDown={(e) => {
        if (e.key === 'Escape') done();
      }}
    >
      <div class="sh-say">{remote ? 'A new agent on another machine. It reaches only what you warp to it, once you have paired it.' : 'A new agent on this Mac. It reaches only its own tabs and what you warp to it, once you give it a token.'}</div>
      <input ref={name} data-k="add-agent-name" aria-label="Agent name" placeholder="Its name" maxLength={40} autocomplete="off" spellcheck={false} />
      {remote ? <input ref={machine} data-k="add-agent-machine" aria-label="Its machine" placeholder="Its machine, e.g. remote host" maxLength={40} autocomplete="off" spellcheck={false} /> : null}
      <button class="btn primary" type="submit" data-k="add-agent-go">
        Add
      </button>
      <button class="btn" type="button" data-k="add-agent-cancel" onClick={done}>
        Cancel
      </button>
    </form>
  );
}

/* ---------- stage ---------- */

// The page is a native view the main process places over .stage-in, so the shell reports where
// that is. What's drawn here shows only when there's no page: an empty space, a new tab, an error.
function Stage({ s }: { s: ShellState }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = (): void => {
      const r = el.getBoundingClientRect();
      send({ type: 'stage', rect: { x: r.left, y: r.top, width: r.width, height: r.height } });
    };
    const ro = new ResizeObserver(report);
    ro.observe(el);
    window.addEventListener('resize', report);
    report();
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', report);
    };
  }, []);
  // The stage moves when an in-flow bar above it appears or goes.
  // Notices and SitePrompts float in the native overlay view so they never shift the stage.
  const bars = `${Boolean(s.privacyLock)}${Boolean(s.configProblem)}${s.arranging}${Boolean(s.signIn)}${Boolean(s.find)}${Boolean(s.watch)}${Boolean(s.warp)}${editing.value?.kind === 'new-agent' || editing.value?.kind === 'new-remote-agent'}`;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    send({ type: 'stage', rect: { x: r.left, y: r.top, width: r.width, height: r.height } });
  }, [bars]);

  const a = s.active;
  const sp = s.space;
  let body = null;
  if (s.linkPicker) body = <LinkPicker p={s.linkPicker} />;
  else if (s.settings) body = <SettingsPanel s={s.settings} />;
  else if (s.switcher) body = <Switcher entries={s.switcher} />;
  else if (s.region) body = <Region image={s.region} />;
  else if (s.markup) body = <Markup image={s.markup} />;
  else if (s.look) body = <Look l={s.look} colors={s.colors} locked={Boolean(s.privacyLock)} />;
  else if (s.importMigrate) body = <ImportMigrate view={s.importMigrate} api={api.importMigrate} onClose={() => send({ type: 'import-migrate-close' })} />;
  else if (s.privacyLock && !sp) {
    const pl = s.privacyLock;
    body = (
      <div class="empty plock-screen" data-k="privacy-lock-screen">
        <span class="plock-hero">
          <Icon name="shield" />
        </span>
        <h2>Privacy Lock is on</h2>
        <p>
          {pl.hiddenCount === 1 ? '1 Space is hidden.' : `${pl.hiddenCount} Spaces are hidden.`} Open tabs stay live in the background and return without reloading when you unlock.
        </p>
        {pl.onePasswordDetail ? (
          <p class={`plock-1p st-${pl.onePassword}`} data-k="privacy-lock-screen-1p">
            {pl.onePasswordDetail}
          </p>
        ) : null}
        <button class="btn primary" data-k="privacy-lock-screen-unlock" onClick={() => send({ type: 'privacy-unlock' })}>
          Unlock Privacy Lock…
        </button>
      </div>
    );
  } else if (!sp) {
    body = (
      <div class="empty">
        <h2>No spaces yet</h2>
        <p>A space is an isolated identity: its own cookies, sign-ins and storage. Add one for each client, and one for yourself.</p>
        <div style={{ display: 'flex', gap: '8px', justifyContent: 'center' }}>
          <button class="btn primary" onClick={() => (editing.value = { kind: 'new-space', id: null })}>Add a space</button>
          <button class="btn" data-k="empty-import-migrate" onClick={() => send({ type: 'import-migrate-open', ghosted: false })}>Import &amp; Migrate…</button>
        </div>
      </div>
    );
  } else if (s.watch && (!a || a.state === 'blank')) {
    // Watching, and there is no page to show: never your own space's new-tab page.
    body = (
      <div class="empty" data-k="watch-empty">
        <h2>{s.watch.agent.name} has nothing open here</h2>
        <p>What it opens, and what you lend it, shows here while you watch.</p>
        <button class="btn" onClick={() => send({ type: 'watch-close' })}>{`Back to ${sp.name}`}</button>
      </div>
    );
  } else if (a?.error && a.certificate) {
    body = <CertificateRefused c={a.certificate} />;
  } else if (a?.error) {
    body = (
      <div class="empty" data-k="page-error">
        <h2>This page isn’t working</h2>
        <p>{a.error}</p>
        <button class="btn" onClick={() => send({ type: 'reload' })}>Reload</button>
      </div>
    );
  } else if (!a || a.state === 'blank') {
    body = (
      <div class="empty" data-k="new-tab-page">
        <span class="ico" style={tileVars(sp.color, sp.iconBackground)}>
          <Mark icon={sp.icon} fallback={sp.name.slice(0, 1).toUpperCase()} />
        </span>
        <h2>{a ? `New tab in ${sp.name}` : sp.name}</h2>
        <p>
          {sp.incognito
            ? `${sp.name} is incognito: nothing you do here is kept after it closes.`
            : `Pages opened here use ${sp.name}'s identity: its own cookies, sign-ins and storage, shared with no other space.`}
        </p>
        {a ? null : <button class="btn" onClick={() => send({ type: 'new-tab' })}>New tab</button>}
      </div>
    );
  }
  // Watching: the band around the page is in the colour of the identity the page has (the
  // space it was lent from, or the agent's own), with a ring in the agent's colour inside it,
  // so a page in an agent's hands never looks like one of your own.
  const w = s.watch;
  return (
    <div class={`stage${w ? ' watching' : ''}`} data-watching={w ? w.agent.id : undefined} style={w ? { ...toneVars(w.space?.color ?? w.agent.color), '--ac': w.agent.color } : undefined}>
      <div class="stage-in" ref={ref} data-k="stage">
        {body}
      </div>
    </div>
  );
}

/* ---------- companion panel ---------- */

// A companion group belongs to one space and is shown beside whatever space you're in. Its page
// keeps its own space's identity; the header says whose.
function Companion({ c }: { c: CompanionView }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = (): void => {
      const r = el.getBoundingClientRect();
      send({ type: 'companion-stage', rect: { x: r.left, y: r.top, width: r.width, height: r.height } });
    };
    const ro = new ResizeObserver(report);
    ro.observe(el);
    window.addEventListener('resize', report);
    report();
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', report);
    };
  }, []);
  // Drag the edge to resize. The pointer is captured, so it keeps working over the page.
  const startResize = (e: PointerEvent): void => {
    const gutter = e.currentTarget as HTMLElement;
    const right = gutter.parentElement!.getBoundingClientRect().right;
    gutter.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent): void => send({ type: 'companion-width', width: right - ev.clientX });
    const stop = (): void => {
      gutter.removeEventListener('pointermove', move);
      gutter.removeEventListener('pointerup', stop);
      gutter.removeEventListener('pointercancel', stop);
    };
    gutter.addEventListener('pointermove', move);
    gutter.addEventListener('pointerup', stop);
    gutter.addEventListener('pointercancel', stop);
  };
  return (
    <>
      <div class="gutter" data-k="companion-gutter" title="Drag to resize" onPointerDown={startResize} />
      <div class="comp" data-k="companion" style={{ width: `${c.width}px`, ...toneVars(c.color) }}>
        <div class="comp-h">
          <div class="comp-t">
            {editing.value?.kind === 'companion-group' && editing.value.id === c.groupId ? (
              <NameInput
                initial={c.name}
                placeholder="Companion group name"
                done={(name) => {
                  editing.value = null;
                  if (name?.trim() && name.trim() !== c.name) send({ type: 'rename-companion-group', id: c.groupId, name });
                }}
              />
            ) : (
              <b>{c.name}</b>
            )}
            {c.incognito ? (
              <span class="idchip" data-k="companion-space" title="An incognito panel: its own throwaway identity, wiped when it closes">
                <Icon name="mask" />
                incognito
              </span>
            ) : (
              <span class="idchip" data-k="companion-space" title={`Signed in as ${c.spaceName}, whatever space is on the left`}>{c.spaceName}</span>
            )}
          </div>
          {c.linksLeft ? (
            <span class="st" title="Links to other sites open in the space you're working in">
              <Icon name="left" />
            </span>
          ) : null}
          {c.loading ? <span class="spin" /> : null}
          <button class="ib" data-k="companion-pin" aria-pressed={c.pinned} aria-label={c.pinned ? 'Unpin' : 'Pin'} title={c.pinned ? 'Pinned: stays open as you change space' : 'Pin: keep it open as you change space'} onClick={() => send({ type: 'companion-pin' })}>
            <Icon name="pin" />
          </button>
          <button class="ib" data-k="companion-close" aria-label="Close panel" onClick={() => send({ type: 'companion-close' })}>
            <Icon name="x" />
          </button>
        </div>
        {c.apps.length >= 1 ? (
          <div class="comp-apps" data-k="companion-apps" role="tablist" aria-label={`${c.name} apps`}>
            {c.apps.map((a) => (
              <button
                key={a.id}
                class="app comp-app"
                data-k={`companion-app-${a.id}`}
                style={toneVars(a.color)}
                aria-pressed={a.active}
                title={`${a.name} · ${c.incognito ? 'incognito' : a.spaceName}`}
                onClick={() => send({ type: 'companion-app', id: a.id })}
                onContextMenu={menuAt('companion-app', `${c.groupId}|${a.appId}`)}
              >
                <span class="ai">
                  <Mark icon={a.icon} fallback={a.favicon ? <img src={a.favicon} alt="" /> : a.abbr} />
                </span>
                <span class="t">{a.name}</span>
                {c.multiSpace ? <span class="comp-dot" aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        ) : null}
        <div class="comp-in" ref={ref} data-k="companion-stage">
          {c.error ? (
            <div class="empty">
              <h2>This page isn’t working</h2>
              <p>{c.error}</p>
              <button class="btn" onClick={() => send({ type: 'companion-reload' })}>Reload</button>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

function CompanionRail({ s }: { s: ShellState }) {
  return (
    <nav class="crail" aria-label="Companion groups">
      <span class="cr-l">Companion</span>
      {s.companions.map((g) => (
        <button
          key={g.id}
          class="cb"
          data-k={`companion-${g.id}`}
          style={toneVars(g.color)}
          aria-pressed={g.open}
          title={`${g.name} · ${g.incognito ? 'incognito' : g.spaceName}`}
          onClick={() => send({ type: 'companion-open', id: g.id })}
          onContextMenu={menuAt('companion', g.id)}
        >
          {g.abbr}
        </button>
      ))}
    </nav>
  );
}

/* ---------- app ---------- */

function Shell() {
  const s = state.value;
  useEffect(() => {
    if (s?.theme) document.documentElement.dataset.theme = s.theme;
  }, [s?.theme]);
  // Esc ends rearranging, unless something is being typed.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && arranging() && !(e.target instanceof HTMLInputElement)) send({ type: 'arrange', on: false });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  if (!s) return null;
  return (
    <div class={`win${s.companions.length ? ' with-companion' : ''}${s.arranging ? ' arranging' : ''}`} style={{ '--sc': s.space?.color ?? '#818c97', '--pr': `${PAGE_RADIUS}px`, ...toneVars(s.space?.color ?? '#818c97') }}>
      <Rail s={s} />
      <div class="main">
        <AddressRow s={s} />
        {/* The agent line sits at the right of this row, under the toolbar's icons. */}
        <div class="approw">
          <AppBar s={s} />
          <AgentLine s={s} />
        </div>
        <TabStrip s={s} />
        {s.privacyLock ? (
          <div class="bar plock" data-k="privacy-lock-bar" role="status" aria-label="Privacy Lock active">
            <span class="plock-title">
              <Icon name="shield" />
              <b>Privacy Lock</b>
              <span class="plock-count" data-k="privacy-lock-count">
                {s.privacyLock.hiddenCount === 1 ? '1 Space hidden' : `${s.privacyLock.hiddenCount} Spaces hidden`}
              </span>
            </span>
            {s.privacyLock.onePasswordDetail ? (
              <span class={`plock-1p st-${s.privacyLock.onePassword}`} data-k="privacy-lock-1p" data-status={s.privacyLock.onePassword}>
                {s.privacyLock.onePasswordDetail}
              </span>
            ) : null}
            <span class="grow" />
            <button class="btn primary" data-k="privacy-unlock" onClick={() => send({ type: 'privacy-unlock' })}>
              Unlock…
            </button>
          </div>
        ) : null}
        {s.configProblem ? (
          <div class="bar warn" data-k="config-problem">
            <span>Changes aren’t being saved: {s.configProblem}. Fix the file, or replace it with the layout on screen.</span>
            <button class="btn" onClick={() => send({ type: 'replace-config' })}>Replace file</button>
          </div>
        ) : null}
        {s.arranging ? (
          <div class="bar note" data-k="arranging">
            <span>Rearranging: drag spaces, groups and apps to where you want them. They stay put again once you’re done, or as soon as you go back to a page.</span>
            <button class="btn" data-k="arrange-done" onClick={() => send({ type: 'arrange', on: false })}>Done</button>
          </div>
        ) : null}
        {s.signIn ? <SignIn a={s.signIn} /> : null}
        {s.find ? <Find f={s.find} /> : null}
        {s.warp ? <WarpSheet w={s.warp} /> : null}
        {editing.value?.kind === 'new-agent' || editing.value?.kind === 'new-remote-agent' ? <AddAgent remote={editing.value.kind === 'new-remote-agent'} /> : null}
        {s.watch ? <WatchBar w={s.watch} home={s.space?.name ?? null} /> : null}
        <div class="stagewrap">
          <Stage s={s} />
          {s.companion ? <Companion key={s.companion.groupId} c={s.companion} /> : null}
        </div>
      </div>
      {s.companions.length ? <CompanionRail s={s} /> : null}
    </div>
  );
}

const isOverlay = new URLSearchParams(window.location.search).get('overlay') === '1';
api.onState((next) => (state.value = next));
api.onEdit((kind, id) => (editing.value = { kind, id }));
api.onOverlayLimits?.((next) => (overlayLimits.value = next));
render(isOverlay ? <OverlayShell /> : <Shell />, document.getElementById('root')!);
api.ready();
