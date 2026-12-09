import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Browser, appItemId, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState, type SavedState } from '../../src/browser/state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import type { Command } from '../../src/browser/shell-state.ts';
import type { Config } from '../../src/core/types.ts';
import { FakeEngine, type FakeView } from './fake-engine.ts';

const MIN = 60_000;

function baseConfig(): Config {
  const raw = {
    version: 1,
    defaults: { lifecycle: { tabs: 'standard', apps: 'standard' } },
    site_rules: [{ match: '*.pinterest.com', lifecycle: 'ephemeral' }],
    extensions: [
      { id: 'ext-pw', name: 'Passwords', mode: 'carry_along', path: '/ext/pw' },
      { id: 'ext-ads', name: 'Ads', mode: 'carry_along', path: '/ext/ads', disabled_in: ['sp-b'] },
    ],
    templates: [{ id: 'tpl', name: 'M365', apps: [{ id: 'app-azure', name: 'Azure', url: 'https://portal.azure.com/#@{{tenant.domain}}/', mode: 'return' }] }],
    rail: [{ group: { id: 'g', name: 'Clients' }, spaces: ['sp-a', 'sp-b'] }, { spaces: ['sp-c', 'sp-home'] }],
    spaces: [
      { id: 'sp-a', name: 'Alpha', color: '#5e8ff0', variables: { 'tenant.domain': 'alpha.onmicrosoft.com' }, templates: ['tpl'], apps: [{ id: 'app-mail', name: 'Mail', url: 'https://mail.test/', mode: 'follow' }, { id: 'app-docs', name: 'Docs', url: 'https://docs.test/home', mode: 'return' }] },
      { id: 'sp-b', name: 'Bravo', color: '#e2a84f', lifecycle: { tabs: 'aggressive' }, templates: ['tpl'] },
      { id: 'sp-c', name: 'Scratch', color: '#818c97', incognito: true },
      {
        id: 'sp-home',
        name: 'Home',
        color: '#b590f2',
        companion_groups: [
          { id: 'cg-ai', name: 'AI', apps: [{ id: 'app-ai', name: 'Assistant', url: 'https://ai.test/', mode: 'follow' }, { id: 'app-psa', name: 'PSA', url: 'https://psa.test/', mode: 'return' }] },
          { id: 'cg-docs', name: 'Runbooks', links: 'left', apps: [{ id: 'app-docs2', name: 'Runbooks', url: 'https://docs.test/runbooks', mode: 'follow' }] },
          { id: 'cg-scratch', name: 'Scratch search', incognito: true, apps: [{ id: 'app-search', name: 'Search', url: 'https://search.test/', mode: 'follow' }] },
        ],
      },
    ],
  };
  const { config, issues } = validateConfig(raw);
  assert.deepEqual(issues, []);
  return config!;
}

function harness(options: { config?: Config; saved?: SavedState; confirm?: boolean; downloadsBase?: string; copyImage?: (png: Uint8Array) => void; resolveIcon?: (ref: string) => string | null; mediaBackstopMs?: number } = {}) {
  const engine = new FakeEngine();
  let now = 1_000_000;
  let seq = 0;
  const cfg = { config: options.config ?? baseConfig(), blockedBy: null as string | null, saves: 0, replaced: 0 };
  const config: ConfigPort = {
    get config() {
      return cfg.config;
    },
    get blockedBy() {
      return cfg.blockedBy;
    },
    update(next) {
      cfg.config = next;
      cfg.saves += 1;
    },
    replaceBrokenFile() {
      cfg.replaced += 1;
    },
  };
  // Like the real store: a flush writes only what was marked changed.
  const state: StatePort & { flushed: number; dirty: boolean } = {
    data: options.saved ?? emptyState(),
    dirty: false,
    flushed: 0,
    touch() {
      this.dirty = true;
    },
    flush() {
      if (this.dirty) this.flushed += 1;
      this.dirty = false;
    },
  };
  const logs: string[] = [];
  const confirms: string[] = [];
  const opened: string[] = [];
  const revealed: string[] = [];
  const browser = new Browser({
    engine,
    config,
    state,
    extensions: { resolve: async (def) => def.path ?? null },
    ui: {
      confirm: async (o) => {
        confirms.push(o.message);
        return options.confirm ?? true;
      },
      contextMenu() {},
      open: (file) => void opened.push(file),
      copyImage: options.copyImage, resolveIcon: options.resolveIcon,
      reveal: (file) => void revealed.push(file),
    },
    downloadsBase: options.downloadsBase ? () => options.downloadsBase! : undefined,
    build: { version: '0.0.0', commit: 'test', builtAt: '2026-01-01T00:00:00Z', channel: 'test' },
    log: (source, message) => logs.push(`[${source}] ${message}`),
    now: () => now,
    mediaBackstopMs: options.mediaBackstopMs,
    newId: () => `n${++seq}`,
  });
  const run = async (cmd: Command) => {
    await browser.dispatch(cmd);
    await browser.settle();
    await new Promise((r) => setImmediate(r));
    await browser.settle();
  };
  // Lets the clock run, a policy minute at a time, as the host's timer would.
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes * 2; i++) {
      now += MIN / 2;
      browser.tick();
      await browser.settle();
    }
  };
  const item = (pred: (i: ReturnType<Browser['inspectAll']>['items'][number]) => boolean) => browser.inspectAll().items.find(pred);
  return { browser, engine, cfg, state, logs, confirms, opened, revealed, run, pass, item, advance: (ms: number) => (now += ms) };
}

const STAGE = { x: 208, y: 140, width: 1000, height: 700 };

test('lazy spaces: starting opens only the space in front, and nothing exists for the rest', async () => {
  const h = harness();
  h.browser.start();
  await h.browser.settle();
  assert.deepEqual([...h.engine.partitions.keys()], ['sp-a']);
  assert.deepEqual(h.browser.inspectAll().spaces.filter((s) => s.id !== 'sp-home').map((s) => [s.id, s.opened]), [['sp-a', true], ['sp-b', false], ['sp-c', false]]);
  assert.equal(h.browser.inspectAll().spaces.find((s) => s.id === 'sp-home')?.opened, false);
  assert.equal(h.engine.views.length, 0);
  // Opening another space creates its partition then, with its own name.
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.deepEqual([...h.engine.partitions.keys()], ['sp-a', 'sp-b']);
  assert.equal(h.engine.partitions.get('sp-b')?.name, 'persist:space-sp-b');
});

test('extensions travel with you: each opened space loads the carry-along ones it has not switched off', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/pw', '/ext/ads']);
  assert.deepEqual(h.engine.extensions.get('sp-b'), ['/ext/pw']);
  assert.equal(h.engine.extensions.has('sp-c'), false);
  assert.equal(h.browser.shellState().actions.length, 1);
  await h.run({ type: 'action-popup', extensionId: 'id-of-/ext/pw', anchor: { right: 900, bottom: 40 } });
  assert.deepEqual(h.engine.popups, ['sp-b/id-of-/ext/pw']);
});

test("a page's partition is its space's, fixed when the page is created", async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  for (const i of h.browser.inspectAll().items) assert.equal(i.partition, `persist:space-${i.spaceId}`);
  assert.equal(new Set(h.engine.views.map((v) => v.partition.name)).size, 2);
  // Only the page in front is placed on screen.
  assert.equal(h.engine.live().filter((v) => v.bounds).length, 1);
  assert.deepEqual(h.engine.shown()?.bounds, STAGE);
  assert.equal(h.engine.shown()?.partition.spaceId, 'sp-b');
});

test('a new tab starts blank with the cursor in the address bar; typing turns into an address or a search', async () => {
  const h = harness();
  h.browser.start();
  const before = h.browser.shellState().focusAddress;
  await h.run({ type: 'new-tab' });
  let s = h.browser.shellState();
  assert.equal(s.focusAddress, before + 1);
  assert.equal(s.active?.state, 'blank');
  assert.equal(h.engine.views.length, 0, 'a blank tab has no page yet');
  await h.run({ type: 'navigate', input: 'example.com' });
  assert.equal(h.engine.views[0]?.url(), 'https://example.com');
  await h.run({ type: 'navigate', input: 'reset mfa' });
  assert.equal(h.engine.views[0]?.url(), 'https://www.google.com/search?q=reset%20mfa');
  await h.run({ type: 'navigate', input: 'javascript:alert(1)' });
  assert.equal(h.engine.views[0]?.url(), 'https://www.google.com/search?q=reset%20mfa', 'refused');
  s = h.browser.shellState();
  assert.equal(s.active?.canGoBack, true);
  await h.run({ type: 'back' });
  assert.equal(h.browser.shellState().active?.url, 'https://example.com');
});

test('closing a tab moves to its neighbour, and Reopen brings it back in its own space with its history', async () => {
  const h = harness();
  h.browser.start();
  for (const u of ['https://one.test/', 'https://two.test/', 'https://three.test/']) await h.run({ type: 'new-tab', url: u });
  const two = h.item((i) => i.url === 'https://two.test/')!;
  await h.run({ type: 'select-item', id: two.id });
  await h.run({ type: 'navigate', input: 'https://two.test/deeper' });
  await h.run({ type: 'close-item' });
  assert.equal(h.browser.shellState().active?.url, 'https://three.test/');
  assert.equal(h.browser.shellState().closed, 1);
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'reopen-closed' });
  const s = h.browser.shellState();
  assert.equal(s.space?.id, 'sp-a', 'it reopens in the space it was closed in');
  assert.equal(s.active?.url, 'https://two.test/deeper');
  assert.equal(s.active?.canGoBack, true);
});

test('a page you have used gets to object when you close it; one you never touched does not', async () => {
  const h = harness({ confirm: false });
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://form.test/' });
  const v = h.engine.views[0]!;
  v.refusesClose = true;
  await h.run({ type: 'close-item' });
  assert.equal(v.destroyed, true, 'untouched: closes without asking');

  await h.run({ type: 'new-tab', url: 'https://form.test/' });
  const v2 = h.engine.views[1]!;
  v2.refusesClose = true;
  v2.emit('interacted');
  await h.run({ type: 'close-item' });
  assert.equal(v2.destroyed, false);
  assert.deepEqual(h.confirms, ['Leave this page?']);
  assert.equal(h.browser.shellState().tabs.length, 1);
});

test('a page that asks for a new tab gets one next to it, in the same space', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'new-tab', url: 'https://last.test/' });
  const opener = h.engine.views[0]!;
  const child = h.engine.createView(opener.partition) as FakeView;
  opener.emit('open', { url: 'https://one.test/child', kind: 'tab', background: false, view: child });
  await h.browser.settle();
  // In tab-strip order.
  const tabs = h.browser.shellState().tabs.map((t) => h.item((i) => i.id === t.id)!);
  assert.deepEqual(tabs.map((t) => t.url), ['https://one.test/', 'https://one.test/child', 'https://last.test/']);
  assert.equal(h.browser.shellState().active?.url, 'https://one.test/child');
  assert.equal(tabs[1]?.partition, 'persist:space-sp-a');
  // When that page closes itself (a finished sign-in), its tab goes too.
  child.closeSelf();
  await h.browser.settle();
  assert.equal(h.browser.inspectAll().items.filter((i) => i.kind === 'tab').length, 2);
});

test('lifecycle: a hidden tab freezes, sleeps and wakes with its history; the tab in front is never touched', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' }); // Bravo's tabs are Aggressive: 1 and 5 minutes
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'navigate', input: 'https://one.test/two' });
  await h.run({ type: 'new-tab', url: 'https://front.test/' });
  const hidden = h.item((i) => i.url === 'https://one.test/two')!;
  assert.equal(hidden.policy, 'aggressive');
  await h.pass(1);
  assert.equal(h.item((i) => i.id === hidden.id)?.state, 'frozen');
  await h.pass(5);
  assert.equal(h.item((i) => i.id === hidden.id)?.state, 'sleeping');
  assert.equal(h.item((i) => i.id === hidden.id)?.pid, null, 'its page is gone');
  assert.equal(h.item((i) => i.url === 'https://front.test/')?.state, 'awake');
  await h.pass(120);
  assert.equal(h.item((i) => i.url === 'https://front.test/')?.state, 'awake');
  assert.equal(h.item((i) => i.id === hidden.id)?.state, 'sleeping', 'aggressive never closes');

  await h.run({ type: 'select-item', id: hidden.id });
  const woke = h.item((i) => i.id === hidden.id)!;
  assert.equal(woke.state, 'awake');
  assert.equal(woke.partition, 'persist:space-sp-b');
  assert.equal(h.browser.shellState().active?.canGoBack, true);
});

test('lifecycle protections: audio, Keep awake and unsaved input', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  for (const u of ['https://music.test/', 'https://kept.test/', 'https://form.test/', 'https://front.test/']) await h.run({ type: 'new-tab', url: u });
  const [music, kept, form] = h.engine.views;
  music!.emit('audible', true);
  await h.run({ type: 'keep-awake', id: h.item((i) => i.url === 'https://kept.test/')!.id, on: true });
  form!.facts = { at: 0, session: null, form: true, unloadListener: false };
  await h.pass(30);
  assert.equal(h.item((i) => i.url === 'https://music.test/')?.state, 'awake');
  assert.equal(h.item((i) => i.url === 'https://kept.test/')?.state, 'awake');
  assert.equal(h.item((i) => i.url === 'https://form.test/')?.state, 'frozen', 'unsaved input: frozen, never slept');
  assert.equal(kept!.destroyed, false);
  // The space shows a speaker, and muting it mutes its pages.
  const bravo = () => h.browser.shellState().rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces)).find((s) => s.id === 'sp-b')!;
  assert.equal(bravo().audible, true);
  await h.run({ type: 'mute-space', id: 'sp-b' });
  assert.equal(bravo().muted, true);
  assert.ok(h.engine.live().every((v) => v.muted));
  // Audio stops: a grace period (30 minutes), then it sleeps.
  music!.emit('audible', false);
  await h.pass(29);
  assert.equal(h.item((i) => i.url === 'https://music.test/')?.state, 'awake');
  await h.pass(8);
  assert.equal(h.item((i) => i.url === 'https://music.test/')?.state, 'sleeping');
});

test('a page you used that asks to stay is kept, frozen, when it is due to sleep', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://editor.test/' });
  const v = h.engine.views[0]!;
  v.emit('interacted');
  v.refusesClose = true;
  v.facts = { at: 0, session: null, form: false, unloadListener: true };
  await h.run({ type: 'new-tab', url: 'https://front.test/' });
  await h.pass(8);
  assert.equal(v.destroyed, false);
  assert.equal(h.item((i) => i.url === 'https://editor.test/')?.state, 'frozen');
  assert.ok(h.logs.some((l) => /asked to stay/.test(l)));
});

test('ephemeral: a site rule makes a tab ephemeral, it closes after 10 minutes unseen, and it can be reopened', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://www.pinterest.com/pin/1' });
  await h.run({ type: 'new-tab', url: 'https://front.test/' });
  const pin = h.item((i) => i.url.includes('pinterest'))!;
  assert.equal(pin.policy, 'ephemeral');
  assert.match(h.browser.shellState().tabs[0]!.tip, /site rule \*\.pinterest\.com/);
  await h.pass(9);
  assert.ok(h.item((i) => i.id === pin.id), 'still there at 9 minutes');
  await h.pass(2);
  assert.equal(h.item((i) => i.id === pin.id), undefined, 'closed after 10');
  assert.equal(h.browser.shellState().closed, 1);
});

test('apps: template placements fill in space variables and flag a missing one', async () => {
  const h = harness();
  h.browser.start();
  let s = h.browser.shellState();
  assert.deepEqual(s.groups.map((g) => [g.name, g.template, g.apps.map((a) => a.name)]), [['M365', true, ['Azure']], ['', false, ['Mail', 'Docs']]]);
  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-azure') });
  assert.equal(h.engine.views[0]?.url(), 'https://portal.azure.com/#@alpha.onmicrosoft.com/');
  // The address row says what kind of app it is, and that it's a template's by a mark, not a word.
  assert.equal(h.browser.shellState().active?.chip, 'Return app');
  assert.deepEqual(h.browser.shellState().active?.template, { name: 'M365', usedIn: 2, version: 1 });
  // Bravo has the same template and no tenant.domain: flagged, not opened as a broken link.
  await h.run({ type: 'select-space', id: 'sp-b' });
  s = h.browser.shellState();
  assert.equal(s.groups[0]?.apps[0]?.needs, 'tenant.domain');
  await h.run({ type: 'open-app', id: appItemId('sp-b', 'app-azure') });
  assert.equal(h.engine.views.length, 1);
  assert.match(h.browser.shellState().notice ?? '', /needs tenant\.domain/);
  // A template placement can't be edited from a space.
  await h.run({ type: 'remove-app', id: appItemId('sp-a', 'app-azure') });
  assert.equal(h.cfg.saves, 0);
});

test('apps: promote a tab with its live page; Home goes to the marked page; Set this page as home re-marks it', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://tickets.test/queue' });
  const tab = h.item((i) => i.kind === 'tab')!;
  const view = h.engine.views[0]!;
  await h.run({ type: 'promote-tab', id: tab.id, name: 'Tickets' });
  const app = h.item((i) => i.kind === 'app')!;
  assert.equal(view.destroyed, false, 'the page is the same page');
  assert.equal(h.browser.shellState().tabs.length, 0);
  assert.equal(h.browser.shellState().active?.id, app.id);
  const def = h.cfg.config.spaces[0]!.apps!.at(-1)!;
  assert.deepEqual({ name: def.name, url: def.url, mode: def.mode }, { name: 'Tickets', url: 'https://tickets.test/queue', mode: 'follow' });
  await h.run({ type: 'navigate', input: 'https://tickets.test/ticket/7' });
  await h.run({ type: 'home' });
  assert.equal(view.url(), 'https://tickets.test/queue');
  await h.run({ type: 'navigate', input: 'https://tickets.test/mine' });
  await h.run({ type: 'set-app-home', id: app.id });
  assert.equal(h.cfg.config.spaces[0]!.apps!.at(-1)!.url, 'https://tickets.test/mine');
  await h.run({ type: 'set-app-mode', id: app.id, mode: 'return' });
  assert.equal(h.cfg.config.spaces[0]!.apps!.at(-1)!.mode, 'return');
  // Closing an app's page keeps the app on the bar.
  await h.run({ type: 'close-item', id: app.id });
  assert.equal(view.destroyed, true);
  assert.ok(h.browser.shellState().groups.at(-1)!.apps.some((a) => a.name === 'Tickets' && a.state === 'blank'));
});

test('quit and reopen: tabs come back asleep with their history; Follow apps where you left them, Return apps at home', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'navigate', input: 'https://one.test/two' });
  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-mail') });
  await h.run({ type: 'navigate', input: 'https://mail.test/inbox/42' });
  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-docs') });
  await h.run({ type: 'navigate', input: 'https://docs.test/page/9' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://bravo.test/' });
  await h.run({ type: 'select-space', id: 'sp-c' }); // incognito
  await h.run({ type: 'new-tab', url: 'https://private.test/' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.browser.shutdown();
  assert.equal(h.state.flushed, 1, 'quitting always writes the state, with nothing else pending');
  assert.deepEqual(h.engine.wiped, ['sp-c'], 'the incognito space is wiped at quit');
  const saved = structuredClone(h.state.data);
  assert.equal(saved.spaces['sp-c'], undefined, 'an incognito space keeps nothing');
  assert.equal(JSON.stringify(saved).includes('private.test'), false);

  const again = harness({ config: h.cfg.config, saved });
  again.browser.start();
  await again.browser.settle();
  let s = again.browser.shellState();
  assert.equal(s.space?.id, 'sp-b');
  assert.deepEqual([...again.engine.partitions.keys()], ['sp-b'], 'only the space in front is opened');
  assert.equal(again.engine.live().length, 1, 'only the page in front is loaded');
  const a = again.browser.inspectAll().items.filter((i) => i.spaceId === 'sp-a');
  assert.ok(a.every((i) => i.state === 'sleeping' && i.pid === null));
  await again.run({ type: 'select-space', id: 'sp-a' });
  s = again.browser.shellState();
  assert.equal(s.active?.url, 'https://docs.test/home', 'a Return app starts a new session at its marked page');
  await again.run({ type: 'open-app', id: appItemId('sp-a', 'app-mail') });
  assert.equal(again.browser.shellState().active?.url, 'https://mail.test/inbox/42', 'a Follow app reopens where you left off');
  const tab = again.item((i) => i.kind === 'tab' && i.spaceId === 'sp-a')!;
  await again.run({ type: 'select-item', id: tab.id });
  assert.equal(again.browser.shellState().active?.url, 'https://one.test/two');
  assert.equal(again.browser.shellState().active?.canGoBack, true, 'with its history');
});

test('layout edits go to the config: add, rename, recolour, move, group, and nothing else moves', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'add-space', name: '  Delta  ' });
  const delta = h.cfg.config.spaces.at(-1)!;
  assert.equal(delta.name, 'Delta');
  assert.equal(h.browser.shellState().space?.id, delta.id, 'the new space comes to the front');
  assert.ok(h.engine.partitions.has(delta.id));
  await h.run({ type: 'rename-space', id: delta.id, name: 'Delta Corp' });
  await h.run({ type: 'recolor-space', id: delta.id, color: '#d672b2' });
  await h.run({ type: 'recolor-space', id: delta.id, color: 'red' });
  assert.deepEqual([h.cfg.config.spaces.at(-1)!.name, h.cfg.config.spaces.at(-1)!.color], ['Delta Corp', '#d672b2']);
  await h.run({ type: 'move-space', id: delta.id, before: 'sp-a' });
  const order = () => h.browser.shellState().rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
  assert.deepEqual(order(), ['Delta Corp', 'Alpha', 'Bravo', 'Scratch', 'Home']);
  await h.run({ type: 'add-group', name: 'Vendors' });
  const vendors = h.browser.shellState().rail.find((r) => r.kind === 'group' && r.name === 'Vendors')!;
  await h.run({ type: 'move-space', id: delta.id, group: vendors.kind === 'group' ? vendors.id : '' });
  assert.deepEqual(order(), ['Alpha', 'Bravo', 'Scratch', 'Home', 'Delta Corp']);
  await h.run({ type: 'toggle-group', id: 'g' });
  const group = h.browser.shellState().rail[0]!;
  assert.equal(group.kind === 'group' && group.collapsed, true);
  await h.run({ type: 'set-space-lifecycle', id: 'sp-a', kind: 'tabs', policy: 'ephemeral' });
  assert.equal(h.cfg.config.spaces[0]!.lifecycle?.tabs, 'ephemeral');
  await h.run({ type: 'rail-mode', mode: 'tiles' });
  assert.equal(h.state.data.railMode, 'tiles');
});

test('removing a space asks first, then closes its pages, wipes its data and forgets it', async () => {
  const refused = harness({ confirm: false });
  refused.browser.start();
  await refused.run({ type: 'remove-space', id: 'sp-a' });
  assert.equal(refused.cfg.config.spaces.length, 4);
  assert.deepEqual(refused.engine.wiped, []);

  const h = harness();
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'remove-space', id: 'sp-a' });
  assert.deepEqual(h.confirms, ['Remove Alpha?']);
  assert.equal(h.engine.live().length, 0);
  assert.deepEqual(h.engine.wiped, ['sp-a']);
  assert.deepEqual(h.state.data.purge, ['sp-a']);
  assert.deepEqual(h.cfg.config.spaces.map((s) => s.id), ['sp-b', 'sp-c', 'sp-home']);
  assert.equal(h.browser.shellState().space?.id, 'sp-b', 'another space comes to the front');
  assert.equal(h.browser.shellState().closed, 0, "its closed tabs can't be reopened");
});

test('the config changing on disk: new spaces appear, removed apps go, policies re-resolve', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-mail') });
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  const next = structuredClone(h.cfg.config);
  next.spaces[0]!.apps = [];
  next.spaces[0]!.lifecycle = { tabs: 'ephemeral' };
  next.spaces.push({ id: 'sp-new', name: 'New', color: '#46b98f' });
  next.rail.push({ spaces: ['sp-new'] });
  h.cfg.config = next;
  h.browser.configChanged();
  await h.browser.settle();
  const s = h.browser.shellState();
  assert.ok(s.rail.some((r) => r.kind === 'spaces' && r.spaces.some((x) => x.name === 'New')));
  assert.equal(h.item((i) => i.kind === 'app'), undefined);
  assert.equal(h.item((i) => i.kind === 'tab')?.policy, 'ephemeral');
});

test('local app groups: a group on one space only, whose sleep policy its apps take', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'add-app-group', name: 'Vendors' });
  const group = h.cfg.config.spaces[0]!.app_groups![0]!;
  assert.equal(group.name, 'Vendors');
  await h.run({ type: 'set-app-group', id: appItemId('sp-a', 'app-mail'), group: group.id });
  await h.run({ type: 'set-app-group-lifecycle', id: group.id, policy: 'always_awake' });
  const s = h.browser.shellState();
  assert.deepEqual(s.groups.map((g) => [g.kind, g.name, g.apps.map((a) => a.name)]), [['template', 'M365', ['Azure']], ['local', 'Vendors', ['Mail']], ['loose', '', ['Docs']]]);
  assert.equal(s.groups[1]!.apps[0]!.policy, 'always_awake');
  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-mail') });
  assert.match(h.browser.shellState().groups[1]!.apps[0]!.tip, /Always awake/);
  assert.equal(h.item((i) => i.kind === 'app')?.policy, 'always_awake');
  // Another space never sees it.
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.ok(!h.browser.shellState().groups.some((g) => g.kind === 'local'));
  // Removing the group keeps the app, and its open page.
  await h.run({ type: 'remove-app-group', id: group.id });
  await h.run({ type: 'select-space', id: 'sp-a' });
  assert.deepEqual(h.browser.shellState().groups.at(-1)!.apps.map((a) => a.name), ['Docs', 'Mail']);
  assert.equal(h.item((i) => i.kind === 'app')?.state, 'awake');
});

test('space sleep: a space left alone sleeps its tabs and stops its extensions, and wakes when you come back', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'new-tab', url: 'https://two.test/' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://bravo.test/' });
  const alpha = () => h.browser.inspectAll().spaces.find((s) => s.id === 'sp-a')!;
  await h.pass(119);
  assert.equal(alpha().asleep, false, 'not before two hours');
  await h.pass(3);
  assert.equal(alpha().asleep, true);
  assert.equal(alpha().extensions, 0);
  assert.equal(h.engine.extensions.has('sp-a'), false, 'its extensions are unloaded');
  assert.ok(h.browser.inspectAll().items.filter((i) => i.spaceId === 'sp-a').every((i) => i.state === 'sleeping' && i.pid === null));
  assert.equal(h.item((i) => i.spaceId === 'sp-b')?.state, 'awake', 'the space in front never sleeps');
  const rail = () => h.browser.shellState().rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces));
  assert.equal(rail().find((s) => s.id === 'sp-a')?.asleep, true);
  // Coming back loads its extensions again and wakes the tab in front; the others stay asleep.
  await h.run({ type: 'select-space', id: 'sp-a' });
  assert.equal(alpha().asleep, false);
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/pw', '/ext/ads']);
  assert.deepEqual(h.browser.inspectAll().items.filter((i) => i.spaceId === 'sp-a').map((i) => i.state).sort(), ['awake', 'sleeping']);
});

test('space sleep: anything protected holds the whole space awake', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'new-tab', url: 'https://music.test/' });
  h.engine.views[0]!.emit('audible', true);
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.pass(300);
  const alpha = h.browser.inspectAll().spaces.find((s) => s.id === 'sp-a')!;
  assert.equal(alpha.asleep, false);
  assert.equal(h.item((i) => i.url === 'https://music.test/')?.state, 'awake');
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/pw', '/ext/ads']);
});

test('space sleep can be turned off', async () => {
  const config = baseConfig();
  config.defaults = { ...config.defaults, space_sleep_after: 'never' };
  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.pass(600);
  assert.equal(h.browser.inspectAll().spaces.find((s) => s.id === 'sp-a')?.asleep, false);
});

const PANEL = { x: 900, y: 140, width: 380, height: 700 };

test("companion panel: a group from one space opens beside another, in its own space's identity", async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'companion-stage', rect: PANEL });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://client.test/' });
  let s = h.browser.shellState();
  assert.deepEqual(s.companions.map((c) => [c.name, c.spaceName, c.open]), [['AI', 'Home', false], ['Runbooks', 'Home', false], ['Scratch search', 'Home', false]]);
  assert.equal(h.engine.partitions.has('sp-home'), false, "nothing exists for the group's space until it's used");

  await h.run({ type: 'companion-open', id: 'cg-ai' });
  s = h.browser.shellState();
  assert.equal(s.companion?.name, 'AI');
  assert.equal(s.companion?.spaceName, 'Home');
  assert.deepEqual(s.companion?.apps.map((a) => [a.name, a.active]), [['Assistant', true], ['PSA', false]]);
  const beside = h.item((i) => i.kind === 'companion')!;
  assert.equal(beside.partition, 'persist:space-sp-home', 'the panel is its own space, not the one on the left');
  assert.equal(beside.url, 'https://ai.test/');
  // Both pages are on screen, each in its own place.
  const shown = h.engine.live().filter((v) => v.bounds);
  assert.deepEqual(shown.map((v) => [v.partition.spaceId, v.bounds]).sort(), [['sp-b', STAGE], ['sp-home', PANEL]].sort());
  assert.equal(s.space?.id, 'sp-b', 'the space you are in does not change');
  assert.equal(s.tabs.length, 1, 'and the panel is not one of its tabs');

  // The other app in the group.
  await h.run({ type: 'companion-app', id: 'comp:sp-home:app-psa' });
  assert.equal(h.engine.shown()?.partition.spaceId !== undefined, true);
  assert.deepEqual(h.browser.shellState().companion?.apps.map((a) => a.active), [false, true]);
  assert.equal(h.engine.live().filter((v) => v.bounds).length, 2);

  // The button toggles, and width is kept within sensible limits.
  await h.run({ type: 'companion-width', width: 5000 });
  assert.equal(h.browser.shellState().companion?.width, 720);
  await h.run({ type: 'companion-open', id: 'cg-ai' });
  assert.equal(h.browser.shellState().companion, null);
  assert.equal(h.engine.live().filter((v) => v.bounds).length, 1);
});

test('companion panel: unpinned it goes when you change space; pinned it follows you', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'companion-open', id: 'cg-ai' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.equal(h.browser.shellState().companion, null);
  await h.run({ type: 'companion-open', id: 'cg-ai' });
  await h.run({ type: 'companion-pin', on: true });
  await h.run({ type: 'select-space', id: 'sp-a' });
  assert.equal(h.browser.shellState().companion?.name, 'AI');
  assert.equal(h.browser.shellState().companion?.pinned, true);
  // A companion page on screen is never frozen or slept.
  await h.pass(300);
  assert.equal(h.item((i) => i.kind === 'companion')?.state, 'awake');
});

test('Open left: a link from the panel opens as a tab in the space you are working in, and only the URL crosses', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'companion-open', id: 'cg-ai' });
  const panel = h.engine.views.find((v) => v.partition.spaceId === 'sp-home')!;

  // ⌘-click: the engine has already made a page for the link; it's thrown away, and a fresh tab
  // is made in Bravo with nothing but the address.
  const made = h.engine.createView(panel.partition) as FakeView;
  panel.emit('open', { url: 'https://portal.client.test/gdap?x=1', kind: 'tab', background: true, modifiers: { meta: true, shift: false }, view: made });
  await h.browser.settle();
  assert.equal(made.destroyed, true);
  const left = h.item((i) => i.kind === 'tab' && i.url.includes('portal.client.test'))!;
  assert.equal(left.spaceId, 'sp-b');
  assert.equal(left.partition, 'persist:space-sp-b', "it opens as Bravo, not as the panel's space");
  assert.equal(h.browser.shellState().active?.url, 'https://portal.client.test/gdap?x=1');
  assert.ok(h.logs.some((l) => l === '[open-left] Home → Bravo: portal.client.test'), 'logged by host only');

  // A link that only wanted a new tab stays in the panel, in the panel's identity.
  const other = h.engine.createView(panel.partition) as FakeView;
  panel.emit('open', { url: 'https://ai.test/thread/2', kind: 'tab', background: false, view: other });
  await h.browser.settle();
  assert.equal(panel.url(), 'https://ai.test/thread/2');
  assert.equal(h.browser.inspectAll().items.filter((i) => i.kind === 'tab').length, 1);

  // The menu's "Open in Bravo", and what it refuses.
  await h.run({ type: 'open-left', url: 'https://second.client.test/' });
  assert.equal(h.browser.inspectAll().items.filter((i) => i.kind === 'tab' && i.spaceId === 'sp-b').length, 2);
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'about:blank']) await h.run({ type: 'open-left', url: bad });
  assert.equal(h.browser.inspectAll().items.filter((i) => i.kind === 'tab').length, 2);
});

test('Open left by default: in a `links: left` group, a plain click to another site opens left', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'companion-open', id: 'cg-docs' });
  assert.equal(h.browser.shellState().companion?.linksLeft, true);
  const panel = h.engine.views.find((v) => v.partition.spaceId === 'sp-home')!;
  let prevented = 0;
  panel.emit('will-navigate', { url: 'https://docs.test/runbooks/onboarding', prevent: () => (prevented += 1) });
  assert.equal(prevented, 0, 'a link within the runbook stays in the panel');
  panel.emit('will-navigate', { url: 'https://admin.client.test/setup', prevent: () => (prevented += 1) });
  await h.browser.settle();
  assert.equal(prevented, 1);
  assert.equal(h.item((i) => i.kind === 'tab')?.url, 'https://admin.client.test/setup');
  assert.equal(h.item((i) => i.kind === 'tab')?.partition, 'persist:space-sp-b');
  // In a group without it, the same click navigates the panel.
  await h.run({ type: 'companion-open', id: 'cg-ai' });
  const ai = h.engine.live().find((v) => v.url() === 'https://ai.test/')!;
  ai.emit('will-navigate', { url: 'https://elsewhere.test/', prevent: () => (prevented += 1) });
  assert.equal(prevented, 1);
});

test('the panel comes back after a restart: which group, pinned, and where a Follow app was', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'companion-open', id: 'cg-ai' });
  await h.run({ type: 'companion-pin', on: true });
  h.engine.views.find((v) => v.partition.spaceId === 'sp-home')!.load('https://ai.test/thread/9');
  await h.browser.shutdown();
  const again = harness({ config: h.cfg.config, saved: structuredClone(h.state.data) });
  again.browser.start();
  await again.browser.settle();
  assert.equal(again.browser.shellState().companion?.pinned, true);
  assert.equal(again.engine.views.length, 0, 'asleep until the panel is used');
  await again.run({ type: 'companion-open', id: 'cg-ai' }); // toggles it closed
  await again.run({ type: 'companion-open', id: 'cg-ai' });
  assert.equal(again.engine.views.at(-1)?.url(), 'https://ai.test/thread/9');
});

test('quick switcher: lists every space, app and open tab; the page steps aside while it is open', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://bravo.test/' });
  assert.equal(h.browser.shellState().switcher, null);
  await h.run({ type: 'switcher' });
  const entries = h.browser.shellState().switcher!;
  assert.equal(h.engine.shown(), null, 'the page is off screen so the switcher can be drawn in its place');
  assert.deepEqual(entries.filter((e) => e.kind === 'space').map((e) => e.title), ['Alpha', 'Bravo', 'Scratch', 'Home']);
  assert.ok(entries.some((e) => e.kind === 'app' && e.title === 'Mail' && e.spaceName === 'Alpha'));
  assert.ok(entries.some((e) => e.kind === 'tab' && e.detail === 'one.test' && e.spaceName === 'Alpha'));
  assert.ok(!entries.some((e) => e.kind === 'app' && e.spaceName === 'Bravo'), "an app that can't open isn't offered");
  // Going somewhere closes it and brings the page back.
  const tab = entries.find((e) => e.kind === 'tab' && e.spaceName === 'Alpha')!;
  await h.run({ type: 'switcher', open: false });
  await h.run({ type: 'select-item', id: tab.id });
  assert.equal(h.browser.shellState().switcher, null);
  assert.equal(h.browser.shellState().space?.id, 'sp-a');
  assert.equal(h.engine.shown()?.url(), 'https://one.test/');
});

test("screenshots land in the page's own space's folder, and a region is cut from what was showing", async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'bulkhead-capture-test-'));
  const config = baseConfig();
  config.spaces[1]!.downloads = pathMod.join(dir, 'Bravo');
  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://client.test/users' });

  await h.run({ type: 'capture', mode: 'visible' });
  const folder = pathMod.join(dir, 'Bravo', 'Captures');
  let files = fsMod.readdirSync(folder);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^client\.test-\d{8}-\d{6}\.png$/);
  assert.equal(fsMod.readFileSync(pathMod.join(folder, files[0]!), 'utf8'), 'png:visible:https://client.test/users');
  assert.match(h.browser.shellState().notice ?? '', /^Screenshot copied to the clipboard and saved to /);

  h.advance(1000);
  await h.run({ type: 'capture', mode: 'full' });
  files = fsMod.readdirSync(folder).sort();
  assert.equal(fsMod.readFileSync(pathMod.join(folder, files[1]!), 'utf8'), 'png:full:https://client.test/users');

  // Region: the page is frozen into a picture, a rectangle is dragged, and that's what is saved.
  h.advance(1000);
  await h.run({ type: 'capture', mode: 'region' });
  assert.match(h.browser.shellState().region ?? '', /^data:image\/png;base64,/);
  assert.equal(h.engine.shown(), null);
  await h.run({ type: 'capture-region', rect: { x: 10, y: 20, width: 300, height: 200 } });
  assert.equal(h.browser.shellState().region, null);
  files = fsMod.readdirSync(folder).sort();
  assert.equal(fsMod.readFileSync(pathMod.join(folder, files[2]!), 'utf8'), 'png:visible:https://client.test/users:crop:10,20,300,200');
  assert.ok(h.engine.shown(), 'the page is back');
  // Escape: nothing saved.
  h.advance(1000);
  await h.run({ type: 'capture', mode: 'region' });
  await h.run({ type: 'capture-region', rect: null });
  assert.equal(fsMod.readdirSync(folder).length, 3);
  fsMod.rmSync(dir, { recursive: true, force: true });
});

test('templates: an edit made in one space changes the template everywhere, and says how far it reaches', async () => {
  const h = harness();
  h.browser.start();
  const azure = appItemId('sp-a', 'app-azure');
  const tpl = () => h.cfg.config.templates![0]!;
  let g = h.browser.shellState().groups[0]!;
  assert.deepEqual([g.kind, g.usedIn, g.version], ['template', 2, 1]);

  // Without saying "this edits the template", a placement is read-only.
  await h.run({ type: 'rename-app', id: azure, name: 'Portal' });
  await h.run({ type: 'set-app-mode', id: azure, mode: 'follow' });
  assert.equal(h.cfg.saves, 0);

  await h.run({ type: 'rename-app', id: azure, name: 'Azure Portal', template: true });
  await h.run({ type: 'set-app-mode', id: azure, mode: 'follow', template: true });
  assert.deepEqual([tpl().apps[0]!.name, tpl().apps[0]!.mode, tpl().version], ['Azure Portal', 'follow', 3]);
  await h.run({ type: 'template-rename', id: 'tpl', name: 'Microsoft 365' });
  // Bravo, which was never opened, shows the same thing.
  await h.run({ type: 'select-space', id: 'sp-b' });
  g = h.browser.shellState().groups[0]!;
  assert.deepEqual([g.name, g.apps[0]!.name, g.version], ['Microsoft 365', 'Azure Portal', 4]);

  // Set this page as home: the page in Alpha's tenant becomes a URL that works in every tenant.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'open-app', id: azure });
  await h.run({ type: 'navigate', input: 'https://portal.azure.com/#@alpha.onmicrosoft.com/resources' });
  await h.run({ type: 'set-app-home', id: azure, template: true });
  assert.equal(tpl().apps[0]!.url, 'https://portal.azure.com/#@{{tenant.domain}}/resources');

  // Add this tab to the template: the live page becomes the app, here and in every space.
  await h.run({ type: 'new-tab', url: 'https://security.test/alpha.onmicrosoft.com/incidents' });
  const view = h.engine.live().find((v) => v.url().includes('security.test'))!;
  await h.run({ type: 'template-add-tab', id: 'tpl' });
  assert.equal(tpl().apps[1]!.url, 'https://security.test/{{tenant.domain}}/incidents');
  assert.equal(view.destroyed, false);
  assert.equal(h.browser.shellState().tabs.length, 0);
  assert.equal(h.browser.shellState().active?.kind, 'app');

  // Removing an app from the template asks first and names the reach.
  await h.run({ type: 'remove-app', id: azure, template: true });
  assert.ok(h.confirms.some((m) => m === 'Remove Azure Portal from the Microsoft 365 template?'));
  assert.deepEqual(tpl().apps.map((a) => a.url), ['https://security.test/{{tenant.domain}}/incidents']);
  assert.equal(h.item((i) => i.id === azure), undefined, 'its open page went with it');
});

test('templates: place in another space, detach in one (its open pages stay), and delete', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'template-place', id: 'tpl', space: 'sp-c', on: true });
  assert.deepEqual(h.browser.templates()[0]!.spaces, ['sp-a', 'sp-b', 'sp-c']);
  await h.run({ type: 'template-place', id: 'tpl', space: 'sp-c', on: false });

  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-azure') });
  const view = h.engine.views[0]!;
  await h.run({ type: 'template-detach', id: 'tpl' });
  assert.deepEqual(h.confirms, ['Detach M365 in Alpha?']);
  const alpha = h.cfg.config.spaces[0]!;
  assert.ok(!alpha.templates);
  assert.equal(alpha.app_groups?.[0]?.name, 'M365');
  assert.equal(alpha.app_groups?.[0]?.apps[0]?.url, 'https://portal.azure.com/#@alpha.onmicrosoft.com/');
  assert.equal(view.destroyed, false, 'the page that was open is still open');
  const s = h.browser.shellState();
  assert.deepEqual(s.groups.map((g) => g.kind), ['local', 'loose']);
  assert.equal(s.active?.kind, 'app');
  assert.equal(s.groups[0]!.apps[0]!.active, true);
  assert.deepEqual(h.browser.templates()[0]!.spaces, ['sp-b'], 'Bravo still follows the template');

  await h.run({ type: 'template-from-group', id: alpha.app_groups![0]!.id });
  assert.equal(h.browser.templates().length, 2);
  assert.equal(h.browser.shellState().groups[0]!.kind, 'template');
  assert.equal(view.destroyed, false);

  await h.run({ type: 'template-remove', id: 'tpl' });
  assert.ok(h.confirms.includes('Delete the M365 template?'));
  assert.equal(h.browser.templates().length, 1);
  assert.ok(!h.cfg.config.spaces[1]!.templates);
});

test('templates: a refused confirmation changes nothing', async () => {
  const h = harness({ confirm: false });
  h.browser.start();
  await h.run({ type: 'remove-app', id: appItemId('sp-a', 'app-azure'), template: true });
  await h.run({ type: 'template-detach', id: 'tpl' });
  await h.run({ type: 'template-remove', id: 'tpl' });
  assert.equal(h.cfg.saves, 0);
});

test('extensions list: turning one off in a space unloads it there at once, and only there', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'select-space', id: 'sp-a' });
  assert.deepEqual(h.browser.extensionList().map((x) => [x.name, x.on, x.version]), [['Passwords', true, '1.0'], ['Ads', true, '1.0']]);
  assert.deepEqual(h.browser.extensionList('sp-b').map((x) => x.on), [true, false]);

  await h.run({ type: 'extension-toggle', id: 'ext-pw' });
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/ads']);
  assert.deepEqual(h.engine.extensions.get('sp-b'), ['/ext/pw'], 'Bravo keeps it');
  assert.equal(h.browser.shellState().actions.length, 1);
  await h.run({ type: 'extension-toggle', id: 'ext-pw' });
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/ads', '/ext/pw']);

  // Space-local: only where it's turned on. The switch itself changes nothing that's running.
  await h.run({ type: 'extension-mode', id: 'ext-ads', mode: 'space_local' });
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/ads', '/ext/pw']);
  assert.deepEqual(h.engine.extensions.get('sp-b'), ['/ext/pw']);
  await h.run({ type: 'extension-toggle', id: 'ext-ads', space: 'sp-b', on: true });
  assert.deepEqual(h.engine.extensions.get('sp-b'), ['/ext/pw', '/ext/ads']);
});

test('extensions list: add by Web Store link or folder, and remove after asking', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'extension-add', source: 'not an extension' });
  assert.match(h.browser.shellState().notice ?? '', /isn't a Chrome Web Store link/);
  assert.equal(h.cfg.config.extensions!.length, 2);

  await h.run({ type: 'extension-add', source: '/ext/new-one' });
  const added = h.cfg.config.extensions!.at(-1)!;
  assert.deepEqual([added.name, added.mode, added.path], ['new-one', 'carry_along', '/ext/new-one']);
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/pw', '/ext/ads', '/ext/new-one'], 'loaded in the open space at once');
  await h.run({ type: 'extension-add', source: '/ext/new-one' });
  assert.match(h.browser.shellState().notice ?? '', /already in the list/);

  await h.run({ type: 'extension-add', source: 'https://chromewebstore.google.com/detail/some-name/aeblfdkhhhdcdjpifhhbdiojplfjncoa' });
  assert.equal(h.cfg.config.extensions!.at(-1)!.store_id, 'aeblfdkhhhdcdjpifhhbdiojplfjncoa');

  await h.run({ type: 'extension-remove', id: added.id });
  assert.ok(h.confirms.includes('Remove new-one?'));
  assert.ok(!h.engine.extensions.get('sp-a')?.includes('/ext/new-one'));
  assert.equal(h.cfg.config.extensions!.some((x) => x.id === added.id), false);
});

test('a space can keep the companion panel out of sight; it is back when you leave', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'companion-stage', rect: PANEL });
  await h.run({ type: 'companion-open', id: 'cg-ai' });
  await h.run({ type: 'companion-pin', on: true });
  await h.run({ type: 'set-space-companion', id: 'sp-b', hidden: true });
  assert.equal(h.cfg.config.spaces.find((s) => s.id === 'sp-b')?.hide_companion, true);
  await h.run({ type: 'select-space', id: 'sp-b' });
  let s = h.browser.shellState();
  assert.deepEqual([s.companions.length, s.companion], [0, null]);
  assert.ok(!h.engine.live().some((v) => v.partition.spaceId === 'sp-home' && v.bounds), "the panel's page is off screen");
  await h.run({ type: 'select-space', id: 'sp-a' });
  s = h.browser.shellState();
  assert.equal(s.companion?.name, 'AI');
  assert.ok(h.engine.live().some((v) => v.partition.spaceId === 'sp-home' && v.bounds));
  await h.run({ type: 'set-space-companion', id: 'sp-b', hidden: false });
  assert.ok(!('hide_companion' in h.cfg.config.spaces.find((x) => x.id === 'sp-b')!));
});

test('an incognito companion group has a throwaway identity of its own, wiped when the panel closes', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'companion-open', id: 'cg-scratch' });
  const side = 'sp-home.cg.cg-scratch';
  const page = h.item((i) => i.kind === 'companion')!;
  assert.equal(page.partition, `persist:space-${side}`, "not its space's identity");
  assert.equal(h.engine.partitions.get(side)?.options.wipeOnClose, true);
  assert.equal(h.engine.partitions.has('sp-home'), false, "its space isn't opened for it");
  assert.equal(h.browser.shellState().companion?.incognito, true);
  h.state.data.permissions[side] = { 'https://search.test': { geolocation: 'allow' } };

  const view = h.engine.views.find((v) => v.partition.spaceId === side)!;
  await h.run({ type: 'companion-close' });
  assert.equal(view.destroyed, true);
  assert.deepEqual(h.engine.wiped, [side]);
  assert.equal(h.item((i) => i.kind === 'companion'), undefined);
  assert.equal(h.state.data.permissions[side], undefined, 'and what it was allowed is forgotten');

  // Opening it again starts from its marked page, and quitting wipes it too.
  await h.run({ type: 'companion-open', id: 'cg-scratch' });
  h.engine.live().find((v) => v.partition.spaceId === side)!.load('https://search.test/?q=secret');
  await h.browser.shutdown();
  assert.equal(h.engine.wiped.filter((x) => x === side).length, 2, 'once when it closed, once at quit');
  assert.equal(JSON.stringify(h.state.data).includes('secret'), false);
});

test('lifecycle protections: a call keeps its tab awake; a download lets it freeze but not sleep', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'select-space', id: 'sp-b' }); // Aggressive: freeze at 1 minute, sleep at 5
  for (const u of ['https://meet.test/call', 'https://files.test/big', 'https://front.test/']) await h.run({ type: 'new-tab', url: u });
  const [call, files] = h.engine.views;
  call!.emit('capturing', true);
  files!.emit('downloading', true);
  await h.pass(30);
  assert.equal(h.item((i) => i.url === 'https://meet.test/call')?.state, 'awake', 'camera, microphone or screen share in use');
  assert.equal(h.item((i) => i.url === 'https://files.test/big')?.state, 'frozen', 'downloading: frozen, never slept');
  assert.equal(files!.destroyed, false);
  const tips = h.browser.shellState().tabs.map((t) => t.tip);
  assert.match(tips[0]!, /using camera, mic or screen/);
  assert.match(tips[1]!, /downloading/);
  // When they end, the ordinary policy applies again.
  call!.emit('capturing', false);
  files!.emit('downloading', false);
  await h.pass(8);
  assert.equal(h.item((i) => i.url === 'https://meet.test/call')?.state, 'sleeping');
  assert.equal(h.item((i) => i.url === 'https://files.test/big')?.state, 'sleeping');
});

test('marking up a screenshot saves a copy beside the original, and only opens pictures from the space you are in', async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'bulkhead-markup-test-'));
  const config = baseConfig();
  config.spaces[1]!.downloads = pathMod.join(dir, 'Bravo');
  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://client.test/users' });
  await h.run({ type: 'capture', mode: 'visible' });
  const folder = pathMod.join(dir, 'Bravo', 'Captures');
  const original = fsMod.readdirSync(folder)[0]!;
  assert.equal(h.browser.shellState().canMarkUp, true);

  await h.run({ type: 'markup-open' });
  let s = h.browser.shellState();
  assert.equal(s.markup, `data:image/png;base64,${Buffer.from('png:visible:https://client.test/users').toString('base64')}`);
  assert.equal(h.engine.shown(), null, 'the page steps aside for the editor');
  const drawn = `data:image/png;base64,${Buffer.from('the marked-up picture').toString('base64')}`;
  await h.run({ type: 'markup-save', image: drawn });
  s = h.browser.shellState();
  assert.equal(s.markup, null);
  assert.ok(h.engine.shown(), 'the page is back');
  const marked = original.replace('.png', '-marked.png');
  assert.deepEqual(fsMod.readdirSync(folder).sort(), [marked, original].sort());
  assert.equal(fsMod.readFileSync(pathMod.join(folder, marked), 'utf8'), 'the marked-up picture');
  assert.equal(fsMod.readFileSync(pathMod.join(folder, original), 'utf8'), 'png:visible:https://client.test/users', 'the original is untouched');

  // Marking up again, from the copy or the original, never writes over anything.
  await h.run({ type: 'markup-open' });
  await h.run({ type: 'markup-save', image: drawn });
  assert.ok(fsMod.existsSync(pathMod.join(folder, original.replace('.png', '-marked-2.png'))));
  // Cancel saves nothing; a file from somewhere else isn't opened at all.
  await h.run({ type: 'markup-open' });
  await h.run({ type: 'markup-cancel' });
  assert.equal(fsMod.readdirSync(folder).length, 3);
  const outside = pathMod.join(dir, 'secret.png');
  fsMod.writeFileSync(outside, 'not yours to open');
  await h.run({ type: 'markup-open', file: outside });
  assert.equal(h.browser.shellState().markup, null);
  await h.run({ type: 'markup-open', file: pathMod.join(folder, '..', '..', 'secret.png') });
  assert.equal(h.browser.shellState().markup, null);
  fsMod.rmSync(dir, { recursive: true, force: true });
});

test('lifecycle protections: a tab that is uploading is never frozen; memory pressure tightens the rest', async () => {
  const h = harness();
  h.browser.start();
  for (const u of ['https://files.test/send', 'https://idle.test/', 'https://front.test/']) await h.run({ type: 'new-tab', url: u }); // Alpha: Standard, 10 and 60 minutes
  h.engine.views[0]!.emit('uploading', true);
  await h.pass(15);
  assert.equal(h.item((i) => i.url === 'https://files.test/send')?.state, 'awake');
  assert.match(h.browser.shellState().tabs[0]!.tip, /uploading/);
  assert.equal(h.item((i) => i.url === 'https://idle.test/')?.state, 'frozen');
  // macOS runs short of memory: Standard behaves like Aggressive, so the idle tab sleeps at 5 minutes
  // instead of 60. The upload still holds its tab awake.
  h.browser.setMemoryPressure(true);
  await h.pass(1);
  assert.equal(h.item((i) => i.url === 'https://idle.test/')?.state, 'sleeping');
  assert.equal(h.item((i) => i.url === 'https://files.test/send')?.state, 'awake');
  assert.equal(h.item((i) => i.url === 'https://front.test/')?.state, 'awake', 'the tab in front is never touched');
  h.browser.setMemoryPressure(false);
  h.engine.views[0]!.emit('uploading', false);
  await h.pass(11);
  assert.equal(h.item((i) => i.url === 'https://files.test/send')?.state, 'frozen', 'back on its ordinary policy');
});

test('templates: roll back to an earlier version, in every space at once, after asking', async () => {
  const h = harness();
  const earlier = { version: 1, name: 'M365', apps: structuredClone(h.cfg.config.templates![0]!.apps), savedAt: '2026-12-03T10:00:00.000Z' };
  (h.browser as unknown as { deps: { config: ConfigPort } }).deps.config.templateHistory = (id) => (id === 'tpl' ? [earlier] : []);
  h.browser.start();
  await h.run({ type: 'template-rename', id: 'tpl', name: 'Changed' });
  await h.run({ type: 'remove-app', id: appItemId('sp-a', 'app-azure'), template: true });
  assert.deepEqual([h.cfg.config.templates![0]!.name, h.cfg.config.templates![0]!.apps.length, h.cfg.config.templates![0]!.version], ['Changed', 0, 3]);
  assert.deepEqual(h.browser.templateVersions('tpl').map((v) => v.version), [1]);

  await h.run({ type: 'template-rollback', id: 'tpl', version: 99 });
  assert.equal(h.cfg.config.templates![0]!.version, 3, 'a version that is not in the history does nothing');
  await h.run({ type: 'template-rollback', id: 'tpl', version: 1 });
  assert.ok(h.confirms.includes('Roll Changed back to version 1?'));
  const tpl = h.cfg.config.templates![0]!;
  assert.deepEqual([tpl.name, tpl.apps.map((a) => a.name), tpl.version], ['M365', ['Azure'], 4]);
  // Both spaces it's placed in show it again.
  assert.equal(h.browser.shellState().groups[0]!.apps[0]!.name, 'Azure');
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.deepEqual([h.browser.shellState().groups[0]!.name, h.browser.shellState().groups[0]!.version], ['M365', 4]);
});

/* ---------- the look of things: icons, the appearance panel, the app bar ---------- */

test('templates: an app of your own moves into a template you made, with its open page, and every space gets it', async () => {
  const h = harness();
  h.browser.start();
  // The path that used to dead-end: make a group, make it a template, then try to add an app.
  await h.run({ type: 'add-app-group', name: 'Tools' });
  const group = h.cfg.config.spaces[0]!.app_groups![0]!.id;
  await h.run({ type: 'template-from-group', id: group });
  const made = h.browser.templates().find((t) => t.name === 'Tools')!;
  assert.deepEqual(h.browser.shellState().groups.map((g) => [g.kind, g.name, g.apps.length]), [['template', 'M365', 1], ['template', 'Tools', 0], ['loose', '', 2]], 'an empty template still shows, so it can be found');

  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-mail') });
  const view = h.engine.views[0]!;
  await h.run({ type: 'template-add-app', id: made.id, app: appItemId('sp-a', 'app-mail') });
  assert.deepEqual(h.confirms, [], 'a template in this space only needs no asking');
  const tools = h.browser.shellState().groups.find((g) => g.id === made.id)!;
  assert.deepEqual(tools.apps.map((a) => [a.name, a.active, a.state]), [['Mail', true, 'awake']]);
  assert.equal(view.destroyed, false, 'the page that was open is still open');
  assert.equal(h.browser.shellState().active?.chip, 'Follow app');
  assert.equal(h.browser.shellState().active?.template?.name, 'Tools');
  assert.deepEqual(h.cfg.config.spaces[0]!.apps!.map((a) => a.name), ['Docs']);
  assert.equal(h.cfg.config.templates!.find((t) => t.id === made.id)!.version, 2);

  // Into a template other spaces have: it asks, and says how far it reaches.
  await h.run({ type: 'template-add-app', id: 'tpl', app: appItemId('sp-a', 'app-docs') });
  assert.deepEqual(h.confirms, ['Move Docs into the M365 template?']);
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.deepEqual(h.browser.shellState().groups[0]!.apps.map((a) => a.name), ['Azure', 'Docs'], 'Bravo has it too');
  // An app that is already a template's can't be moved again, and a template the space lacks takes nothing.
  const saves = h.cfg.saves;
  await h.run({ type: 'template-add-app', id: made.id, app: appItemId('sp-b', 'app-azure') });
  assert.equal(h.cfg.saves, saves);
});

test('templates: a refused move leaves the app where it was', async () => {
  const h = harness({ confirm: false });
  h.browser.start();
  await h.run({ type: 'template-add-app', id: 'tpl', app: appItemId('sp-a', 'app-mail') });
  assert.equal(h.confirms.length, 1);
  assert.equal(h.cfg.saves, 0);
});

test('icons: a space shows its initials until you pick an icon; an app shows the one you pick, else its site icon', async () => {
  const h = harness();
  h.browser.start();
  const alpha = () => h.browser.shellState().rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces)).find((s) => s.id === 'sp-a')!;
  assert.deepEqual([alpha().abbr, alpha().icon], ['A', null]);
  await h.run({ type: 'set-space-icon', id: 'sp-a', icon: ' server ' });
  assert.equal(alpha().icon, 'server');
  assert.equal(h.cfg.config.spaces[0]!.icon, 'server');
  assert.equal(h.browser.shellState().space?.icon, 'server');
  await h.run({ type: 'set-space-icon', id: 'sp-a', icon: '👩‍💻' });
  assert.equal(alpha().icon, '👩‍💻');
  await h.run({ type: 'set-space-icon', id: 'sp-a', icon: `${'🙂'.repeat(20)}x` });
  assert.equal(h.cfg.config.spaces[0]!.icon, '🙂'.repeat(16), 'cut to what the config allows, on a whole character');
  await h.run({ type: 'set-space-icon', id: 'sp-a' });
  assert.equal('icon' in h.cfg.config.spaces[0]!, false, 'back to initials leaves nothing in the file');

  const mail = () => h.browser.shellState().groups.flatMap((g) => g.apps).find((a) => a.name === 'Mail')!;
  await h.run({ type: 'set-app-icon', id: appItemId('sp-a', 'app-mail'), icon: 'mail' });
  assert.equal(mail().icon, 'mail');
  assert.equal(h.cfg.config.spaces[0]!.apps![0]!.icon, 'mail');
  // A template's app: only when the change says it means the template, and then everywhere.
  await h.run({ type: 'set-app-icon', id: appItemId('sp-a', 'app-azure'), icon: 'cloud' });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.icon, undefined);
  await h.run({ type: 'set-app-icon', id: appItemId('sp-a', 'app-azure'), icon: 'cloud', template: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.icon, 'cloud');
  assert.equal(h.cfg.config.templates![0]!.version, 2);
  // Any colour at all, kept as written in lower case.
  await h.run({ type: 'recolor-space', id: 'sp-a', color: '#7A3FE0' });
  assert.equal(alpha().color, '#7a3fe0');
  await h.run({ type: 'recolor-space', id: 'sp-a', color: 'purple' });
  assert.equal(alpha().color, '#7a3fe0');
});

test("an app keeps its site's icon on the app bar after its page closes, and across a restart", async () => {
  const h = harness();
  h.browser.start();
  const mail = (b = h.browser) => b.shellState().groups.flatMap((g) => g.apps).find((a) => a.name === 'Mail')!;
  assert.equal(mail().favicon, null);
  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-mail') });
  h.engine.views[0]!.emit('favicon', 'data:image/png;base64,SITE');
  assert.equal(mail().favicon, 'data:image/png;base64,SITE');
  await h.run({ type: 'close-item', id: appItemId('sp-a', 'app-mail') });
  assert.deepEqual([mail().state, mail().favicon], ['blank', 'data:image/png;base64,SITE']);
  // A picture too large to be an icon is shown while the page lives, and isn't kept.
  await h.run({ type: 'open-app', id: appItemId('sp-a', 'app-docs') });
  h.engine.views.at(-1)!.emit('favicon', `data:image/png;base64,${'A'.repeat(70_000)}`);
  await h.run({ type: 'close-item', id: appItemId('sp-a', 'app-docs') });

  await h.browser.shutdown();
  assert.deepEqual(h.state.data.spaces['sp-a']!.icons, { 'app-mail': 'data:image/png;base64,SITE' }, 'kept for Mail only');
  const again = harness({ saved: structuredClone(h.state.data), config: h.cfg.config });
  again.browser.start();
  assert.equal(mail(again.browser).favicon, 'data:image/png;base64,SITE', 'there before the app has been opened');
  // When the app leaves the layout, so does its kept icon.
  await again.run({ type: 'remove-app', id: appItemId('sp-a', 'app-mail') });
  again.browser.save();
  assert.equal(again.state.data.spaces['sp-a']!.icons, undefined);
});

test('the appearance panel: it stands in for the page while open, follows what it edits, and closes with it', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  const view = h.engine.views[0]!;
  assert.deepEqual(view.bounds, STAGE);
  await h.run({ type: 'look', kind: 'space', id: 'sp-a' });
  assert.deepEqual(h.browser.shellState().look, { kind: 'space', id: 'sp-a', name: 'Alpha', abbr: 'A', color: '#5e8ff0', icon: null, iconBackground: null, favicon: null, template: null, usedIn: 0, privacyLockExempt: false });
  assert.notDeepEqual(view.bounds, STAGE, 'the page steps aside');
  await h.run({ type: 'recolor-space', id: 'sp-a', color: '#123abc' });
  assert.equal(h.browser.shellState().look?.color, '#123abc');
  await h.run({ type: 'look-close' });
  assert.equal(h.browser.shellState().look, null);
  assert.deepEqual(view.bounds, STAGE);

  // An app from a template: the panel says whose it is and how far a change reaches.
  await h.run({ type: 'look', kind: 'app', id: appItemId('sp-a', 'app-azure') });
  assert.deepEqual([h.browser.shellState().look?.name, h.browser.shellState().look?.template, h.browser.shellState().look?.usedIn], ['Azure', 'M365', 2]);
  // Changing space, or losing the thing being edited, closes it.
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.equal(h.browser.shellState().look, null);
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'look', kind: 'app', id: appItemId('sp-a', 'app-mail') });
  await h.run({ type: 'remove-app', id: appItemId('sp-a', 'app-mail') });
  assert.equal(h.browser.shellState().look, null);
  // Nothing to edit, nothing opens.
  await h.run({ type: 'look', kind: 'space', id: 'nope' });
  await h.run({ type: 'look', kind: 'app', id: 'app:sp-a:nope' });
  assert.equal(h.browser.shellState().look, null);
});

test('rearranging is off until asked for, moves reach the config, and it turns itself off when left alone', async () => {
  const h = harness();
  h.browser.start();
  assert.equal(h.browser.shellState().arranging, false);
  await h.run({ type: 'arrange' });
  assert.equal(h.browser.shellState().arranging, true);

  // A rail group and the groups on the app bar move like everything else.
  await h.run({ type: 'add-group', name: 'Later' });
  const later = h.cfg.config.rail.flatMap((e) => ('group' in e && e.group.name === 'Later' ? [e.group.id] : []))[0]!;
  await h.run({ type: 'move-rail', id: later, before: 'g' });
  assert.deepEqual(h.browser.shellState().rail.map((r) => (r.kind === 'group' ? r.name : r.kind)), ['Later', 'Clients', 'spaces']);
  await h.run({ type: 'add-app-group', name: 'Tools' });
  const tools = h.cfg.config.spaces[0]!.app_groups![0]!.id;
  assert.deepEqual(h.browser.shellState().groups.map((g) => g.name), ['M365', 'Tools', '']);
  await h.run({ type: 'move-bar-group', id: tools, before: 'tpl' });
  assert.deepEqual(h.browser.shellState().groups.map((g) => g.name), ['Tools', 'M365', '']);
  assert.deepEqual(h.cfg.config.spaces[0]!.app_bar, [tools, 'tpl']);
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.deepEqual(h.browser.shellState().groups.map((g) => g.name), ['M365'], "another space's app bar is its own");
  await h.run({ type: 'select-space', id: 'sp-a' });

  // Left alone for two minutes it turns itself off; a move in between keeps it on.
  h.advance(100_000);
  h.browser.tick();
  assert.equal(h.browser.shellState().arranging, true);
  await h.run({ type: 'move-app', id: appItemId('sp-a', 'app-docs'), before: appItemId('sp-a', 'app-mail') });
  h.advance(100_000);
  h.browser.tick();
  assert.equal(h.browser.shellState().arranging, true, 'the move counted');
  h.advance(30_000);
  h.browser.tick();
  assert.equal(h.browser.shellState().arranging, false);
  // Going back to a page ends it at once: a click, a key or a drag inside a page is never
  // followed by a loose layout.
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  await h.run({ type: 'arrange', on: true });
  h.engine.views.at(-1)!.emit('pressed');
  assert.equal(h.browser.shellState().arranging, false);
  h.engine.views.at(-1)!.emit('pressed');
  assert.equal(h.browser.shellState().arranging, false, 'and using a page never turns it on');
  // And it is never part of what's saved: a restart begins with the layout held still.
  await h.run({ type: 'arrange', on: true });
  await h.browser.shutdown();
  assert.equal(JSON.stringify(h.state.data).includes('arrang'), false);
});

/* ---------- the sign-in box, find in page, downloads ---------- */

test("a server's request for a password shows the sign-in box for the page in front, and the answer goes to that server only", async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://fw.test/' });
  const view = h.engine.shown()!;
  const answers: unknown[] = [];
  const ask = (v: FakeView, host: string, realm = 'Firewall') =>
    v.emit('sign-in', { host, realm, proxy: false, insecure: host.startsWith('plain'), answer: (user, password) => void answers.push([host, user, password]), cancel: () => void answers.push([host, null]) });

  const focusBefore = h.browser.shellState().focusShell;
  ask(view, 'fw.test');
  assert.deepEqual(h.browser.shellState().signIn, { host: 'fw.test', realm: 'Firewall', proxy: false, insecure: false, retry: false, panel: false });
  assert.equal(h.browser.shellState().focusShell, focusBefore + 1, 'the box takes the keyboard');

  await h.run({ type: 'sign-in-answer', user: 'admin', password: 'not-this-one' });
  assert.deepEqual(answers, [['fw.test', 'admin', 'not-this-one']]);
  assert.equal(h.browser.shellState().signIn, null);
  // The same server asking again means it refused what it was given.
  ask(view, 'fw.test');
  assert.equal(h.browser.shellState().signIn?.retry, true);
  await h.run({ type: 'sign-in-cancel' });
  assert.deepEqual(answers.at(-1), ['fw.test', null]);
  assert.equal(h.browser.shellState().signIn, null);
  assert.ok(!h.logs.join('\n').includes('not-this-one'), 'what was typed is never logged');

  // A tab that isn't in front waits: its box shows when you go to it, and its answer is its own.
  const first = h.browser.shellState().tabs[0]!.id;
  await h.run({ type: 'new-tab', url: 'https://other.test/' });
  ask(view, 'plain.fw.test');
  assert.equal(h.browser.shellState().signIn, null, 'nothing is asked over another page');
  await h.run({ type: 'select-item', id: first });
  assert.deepEqual(h.browser.shellState().signIn, { host: 'plain.fw.test', realm: 'Firewall', proxy: false, insecure: true, retry: false, panel: false });
  // The server stopped waiting (the load was stopped): the box goes.
  view.emit('sign-in', null);
  assert.equal(h.browser.shellState().signIn, null);
  await h.run({ type: 'sign-in-answer', user: 'x', password: 'y' });
  assert.equal(answers.length, 2, 'an answer with nothing asking goes nowhere');
});

test('find in page: the bar belongs to one page, steps through matches, and looks again when the page changes', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://one.test/' });
  const view = h.engine.shown()!;
  assert.equal(h.browser.shellState().find, null);

  await h.run({ type: 'find' });
  assert.deepEqual(h.browser.shellState().find, { text: '', current: 0, total: 0, focus: 1 });
  assert.deepEqual(view.finds, [], 'nothing is looked for until something is typed');
  await h.run({ type: 'find-text', text: 'needle' });
  assert.deepEqual(view.finds, [{ text: 'needle', forward: true, next: false }]);
  view.emit('found', { current: 1, total: 3 });
  assert.deepEqual(h.browser.shellState().find, { text: 'needle', current: 1, total: 3, focus: 1 });

  await h.run({ type: 'find-step', delta: 1 });
  await h.run({ type: 'find-step', delta: -1 });
  assert.deepEqual(view.finds.slice(1), [{ text: 'needle', forward: true, next: true }, { text: 'needle', forward: false, next: true }]);
  // ⌘F again puts the cursor back in the bar without starting over.
  await h.run({ type: 'find' });
  assert.equal(h.browser.shellState().find?.focus, 2);
  assert.equal(view.finds.length, 3);

  // The page goes somewhere else: the count is cleared, and the new page is searched once loaded.
  await view.load('https://one.test/other');
  assert.deepEqual(view.finds.at(-1), { text: 'needle', forward: true, next: false });
  assert.equal(view.finds.length, 4);
  assert.equal(h.browser.shellState().find?.total, 0);

  // Emptying the box clears the marks.
  await h.run({ type: 'find-text', text: '' });
  assert.equal(view.findStopped, 1);
  await h.run({ type: 'find-text', text: 'needle' });

  // Going to another tab closes the bar and clears the marks on the page left behind.
  await h.run({ type: 'new-tab', url: 'https://two.test/' });
  assert.equal(h.browser.shellState().find, null);
  assert.equal(view.findStopped, 2);
  // Find Next with the bar closed opens it with what was last looked for.
  const second = h.engine.shown()!;
  await h.run({ type: 'find-step', delta: 1 });
  assert.equal(h.browser.shellState().find?.text, 'needle');
  assert.deepEqual(second.finds, [{ text: 'needle', forward: true, next: false }]);
  // Done hands the keyboard back to the page.
  const focused = second.focused;
  await h.run({ type: 'find', open: false });
  assert.equal(h.browser.shellState().find, null);
  assert.equal(second.focused, focused + 1);
  assert.equal(second.findStopped, 1);
});

test("a download goes straight into its space's own folder under a name nothing has, and can be opened once it's whole", async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'bulkhead-download-test-'));
  const config = baseConfig();
  config.spaces[1]!.downloads = pathMod.join(dir, 'Bravo');
  const h = harness({ config, downloadsBase: pathMod.join(dir, 'base') });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://client.test/files' });
  const view = h.engine.shown()!;
  assert.equal(h.browser.shellState().downloads, null);
  fsMod.mkdirSync(pathMod.join(dir, 'Bravo'));
  fsMod.writeFileSync(pathMod.join(dir, 'Bravo', 'report.pdf'), 'an earlier one');

  const one = h.engine.download(view, 'sp-b', 'https://client.test/report.pdf', 'report.pdf', 1000);
  const file = pathMod.join(dir, 'Bravo', 'report (1).pdf');
  assert.equal(one.savedTo, file, 'beside the one already there, not over it');
  assert.equal(one.askedIn, '');
  assert.deepEqual(h.browser.shellState().downloads, { count: 1, active: 1, progress: 0 });
  one.progress(500);
  assert.equal(h.browser.shellState().downloads?.progress, 0.5);
  // A second file of the same name while the first is still arriving gets a name of its own.
  const two = h.engine.download(view, 'sp-b', 'https://client.test/report.pdf', 'report.pdf');
  assert.equal(two.savedTo, pathMod.join(dir, 'Bravo', 'report (2).pdf'));
  assert.deepEqual(h.browser.shellState().downloads, { count: 2, active: 2, progress: null }, "no percentage when a server didn't say how big");
  assert.equal(h.browser.shellState().canOpenDownload, false);
  await h.run({ type: 'download-open' });
  assert.deepEqual(h.opened, [], 'nothing is opened before it has arrived whole');

  fsMod.writeFileSync(file, 'x'.repeat(1000));
  one.end('completed');
  const s = h.browser.shellState();
  assert.equal(s.notice, `Downloaded report (1).pdf to ${pathMod.join(dir, 'Bravo').replace(osMod.homedir(), '~')}.`);
  assert.equal(s.canOpenDownload, true);
  await h.run({ type: 'download-open' });
  await h.run({ type: 'download-show' });
  assert.deepEqual([h.opened, h.revealed], [[file], [file]]);
  assert.deepEqual(h.browser.downloadsList().map((d) => [d.name, d.state, d.detail, d.spaceName]), [
    ['report (2).pdf', 'progressing', '0 bytes so far', 'Bravo'],
    ['report (1).pdf', 'completed', '1 KB', 'Bravo'],
  ]);

  // Cancelling from the list stops it; clearing the list keeps nothing that has ended.
  await h.run({ type: 'download-cancel', id: h.browser.downloadsList()[0]!.id });
  assert.equal(two.cancelled, true);
  assert.equal(h.browser.downloadsList()[0]!.detail, 'cancelled');
  await h.run({ type: 'downloads-clear' });
  assert.equal(h.browser.shellState().downloads, null);
  // Another notice in its place no longer offers to open a download.
  await h.run({ type: 'dismiss-notice' });
  assert.equal(h.browser.shellState().canOpenDownload, false);

  // A space that names no folder gets one named after it.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'new-tab', url: 'https://alpha.test/' });
  const three = h.engine.download(h.engine.shown()!, 'sp-a', 'https://alpha.test/logs.tar.gz', 'logs.tar.gz', 10);
  assert.equal(three.savedTo, pathMod.join(dir, 'base', 'Alpha', 'logs.tar.gz'));
  three.end('interrupted');
  assert.equal(h.browser.shellState().notice, 'The download of logs.tar.gz broke off.');
  assert.equal(h.browser.shellState().canOpenDownload, false);
  fsMod.rmSync(dir, { recursive: true, force: true });
});

test('with ask_where_to_save a download asks, starting in the space folder, and a dismissed dialog leaves nothing listed', async () => {
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const base = pathMod.join(osMod.tmpdir(), 'bulkhead-download-ask-test');
  const config = baseConfig();
  config.defaults = { ...config.defaults, ask_where_to_save: true };
  const h = harness({ config, downloadsBase: base });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://alpha.test/' });
  const d = h.engine.download(h.engine.shown()!, 'sp-a', 'https://alpha.test/a.zip', 'a.zip', 10);
  assert.equal(d.savedTo, '');
  assert.equal(d.askedIn, pathMod.join(base, 'Alpha'));
  assert.equal(h.browser.shellState().downloads?.active, 1);
  d.end('cancelled');
  assert.equal(h.browser.shellState().downloads, null);
  assert.equal(h.browser.shellState().notice, null);
});

test("a page that failed to load says why, and keeps saying it until another load starts", async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://fine.test/' });
  const view = h.engine.shown()!;
  // The order the real engine reports a failed load in: it starts, it fails, it stops, and then
  // the engine says once more where the tab is.
  view.entries.push({ url: 'https://fw.test/', title: '' });
  view.index += 1;
  view.emit('loading', true);
  view.emit('load-failed', { url: 'https://fw.test/', code: -202, description: 'ERR_CERT_AUTHORITY_INVALID' });
  view.emit('loading', false);
  view.emit('navigated', view.nav());
  assert.equal(h.browser.shellState().active?.error, "fw.test can't be reached (ERR_CERT_AUTHORITY_INVALID).");
  assert.equal(h.engine.shown(), null, 'the reason is shown in place of the page');
  // Another load starts: the reason goes and the page is back.
  await view.load('https://fine.test/again');
  assert.equal(h.browser.shellState().active?.error, null);
  assert.equal(h.engine.shown(), view);
});

/* ---------- a certificate the Mac doesn't trust ---------- */

const fingerprintOf = (...bytes: number[]) => `sha256/${Buffer.from(bytes).toString('base64')}`;

function certificateProblem(more: Partial<import('../../src/engine/engine.ts').CertificateProblem> = {}) {
  return { url: 'https://192.168.1.1:8443/', server: '192.168.1.1:8443', error: 'ERR_CERT_AUTHORITY_INVALID', fingerprint: fingerprintOf(1, 2, 3), subject: 'fw', issuer: 'fw', validFrom: 1_500_000_000, validTo: 1_900_000_000, strict: false, ...more };
}

// A page load refused over its certificate, in the order the real engine reports it.
function refuse(view: FakeView, problem: ReturnType<typeof certificateProblem>): void {
  view.entries.push({ url: problem.url, title: '' });
  view.index = view.entries.length - 1;
  view.emit('loading', true);
  view.emit('load-failed', { url: problem.url, code: -202, description: problem.error });
  view.emit('loading', false);
  view.emit('navigated', view.nav());
  view.emit('certificate', problem);
}

test("a page refused over its certificate says what is wrong, and Open Anyway accepts that one certificate from that server in that space", async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://start.test/' });
  const view = h.engine.shown()!;
  refuse(view, certificateProblem());
  let a = h.browser.shellState().active!;
  assert.deepEqual(a.certificate, {
    server: '192.168.1.1:8443',
    problem: 'was made by the server itself, not issued by anyone this Mac trusts',
    issuedTo: 'fw',
    issuedBy: 'fw',
    expires: '2030-03-17',
    fingerprint: '01:02:03',
    canOpen: true,
    closed: null,
    changed: false,
  });
  assert.equal(a.unverified, false);
  assert.equal(h.engine.shown(), null, 'the warning is shown in place of the page');
  assert.equal(h.engine.trusted.size, 0, 'nothing is accepted until asked');

  await h.run({ type: 'certificate-open' });
  assert.match(h.confirms.at(-1)!, /^Open 192\.168\.1\.1:8443 without checking who it is\?$/);
  assert.deepEqual([...h.engine.trusted], [['sp-a 192.168.1.1:8443', fingerprintOf(1, 2, 3)]]);
  assert.equal(h.state.data.certificates?.['sp-a']?.['192.168.1.1:8443']?.fingerprint, fingerprintOf(1, 2, 3));
  assert.equal(view.url(), 'https://192.168.1.1:8443/', 'the page is loaded again');
  a = h.browser.shellState().active!;
  assert.equal(a.error, null);
  assert.equal(a.certificate, null);
  assert.equal(h.engine.shown(), view);
  // Once the engine has let the page through, the address row says so.
  h.engine.letThrough.add(view);
  assert.equal(h.browser.shellState().active!.unverified, true);
  assert.equal(h.browser.certificateInFront()?.server, '192.168.1.1:8443');
  assert.deepEqual(h.browser.certificatesIn('sp-a').map((c) => [c.server, c.fingerprint]), [['192.168.1.1:8443', '01:02:03']]);

  // Another space has no part in it.
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.deepEqual([...h.engine.trusted.keys()], ['sp-a 192.168.1.1:8443']);
  assert.deepEqual(h.browser.certificatesIn('sp-b'), []);
});

test('Open Anyway is not offered where the site allows no exception or the fault is not a device’s own, and a no changes nothing', async () => {
  const h = harness({ confirm: false });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://start.test/' });
  const view = h.engine.shown()!;

  refuse(view, certificateProblem({ url: 'https://bank.test/', server: 'bank.test', strict: true }));
  let c = h.browser.shellState().active!.certificate!;
  assert.equal(c.canOpen, false);
  assert.equal(c.closed, "bank.test only allows connections that can be checked, so this can't be set aside.");
  await h.run({ type: 'certificate-open' });
  assert.deepEqual(h.confirms, [], 'not even asked');

  refuse(view, certificateProblem({ error: 'ERR_CERT_REVOKED' }));
  c = h.browser.shellState().active!.certificate!;
  assert.equal(c.canOpen, false);
  assert.equal(c.problem, 'was withdrawn by whoever issued it');
  await h.run({ type: 'certificate-open' });
  assert.deepEqual(h.confirms, []);

  // Offered, asked, and answered no.
  refuse(view, certificateProblem());
  await h.run({ type: 'certificate-open' });
  assert.equal(h.confirms.length, 1);
  assert.equal(h.engine.trusted.size, 0);
  assert.equal(h.state.data.certificates, undefined);
  assert.ok(h.browser.shellState().active!.certificate, 'the warning is still there');
});

test('a server that shows a different certificate is refused again and the window says it changed; taking an exception back reloads its pages', async () => {
  const h = harness();
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://start.test/' });
  const view = h.engine.shown()!;
  refuse(view, certificateProblem());
  await h.run({ type: 'certificate-open' });

  refuse(view, certificateProblem({ fingerprint: fingerprintOf(9, 9, 9) }));
  const c = h.browser.shellState().active!.certificate!;
  assert.equal(c.changed, true);
  assert.equal(c.fingerprint, '09:09:09');
  assert.equal(h.engine.trusted.get('sp-a 192.168.1.1:8443'), fingerprintOf(1, 2, 3), 'the one accepted before is still the only one');
  // Accepting the new one replaces the old.
  await h.run({ type: 'certificate-open' });
  assert.equal(h.engine.trusted.get('sp-a 192.168.1.1:8443'), fingerprintOf(9, 9, 9));
  assert.equal(h.browser.certificatesIn('sp-a').length, 1);

  const reloads = view.reloads;
  await h.run({ type: 'certificate-forget' });
  assert.equal(h.engine.trusted.size, 0);
  assert.equal(h.state.data.certificates?.['sp-a'], undefined);
  assert.equal(view.reloads, reloads + 1, 'its page is loaded again, to be refused');
  assert.equal(h.browser.certificateInFront(), null);
});

test('exceptions come back after a restart for their own space only, and an incognito space keeps none', async () => {
  const saved = emptyState();
  saved.certificates = { 'sp-b': { '192.168.1.1:8443': { fingerprint: fingerprintOf(1, 2, 3), subject: 'fw', issuer: 'fw', validTo: 1_900_000_000, error: 'ERR_CERT_AUTHORITY_INVALID', addedAt: 1 } } };
  const h = harness({ saved });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  assert.equal(h.engine.trusted.size, 0, 'nothing is handed to a space that is not open');
  await h.run({ type: 'select-space', id: 'sp-b' });
  assert.deepEqual([...h.engine.trusted], [['sp-b 192.168.1.1:8443', fingerprintOf(1, 2, 3)]]);

  // In an incognito space an exception lasts until the space closes, and is never written down.
  await h.run({ type: 'select-space', id: 'sp-c' });
  await h.run({ type: 'new-tab', url: 'https://start.test/' });
  refuse(h.engine.shown()!, certificateProblem());
  await h.run({ type: 'certificate-open' });
  assert.match(h.confirms.at(-1)!, /Open 192\.168\.1\.1:8443/);
  assert.equal(h.engine.trusted.get('sp-c 192.168.1.1:8443'), fingerprintOf(1, 2, 3));
  assert.deepEqual(Object.keys(h.state.data.certificates ?? {}), ['sp-b']);
  await h.run({ type: 'close-space', id: 'sp-c' });
  assert.deepEqual(h.browser.certificatesIn('sp-c'), []);

  // Removing a space removes what it accepted.
  await h.run({ type: 'remove-space', id: 'sp-b' });
  assert.equal(h.state.data.certificates?.['sp-b'], undefined);
});

/* ---------- polish: a colour behind a space's icon, and Copy after a screenshot ---------- */

test("a colour can be picked for behind a space's icon, and taken away again", async () => {
  const h = harness();
  h.browser.start();
  const alpha = () => h.browser.shellState().rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces)).find((s) => s.id === 'sp-a')!;
  assert.equal(alpha().iconBackground, null);
  await h.run({ type: 'set-space-icon-background', id: 'sp-a', color: '#16324F' });
  assert.equal(alpha().iconBackground, '#16324f');
  assert.equal(h.cfg.config.spaces[0]!.icon_background, '#16324f');
  assert.equal(h.browser.shellState().space?.iconBackground, '#16324f');
  // Not a colour: nothing changes.
  await h.run({ type: 'set-space-icon-background', id: 'sp-a', color: 'blue' });
  assert.equal(h.cfg.config.spaces[0]!.icon_background, '#16324f');
  await h.run({ type: 'set-space-icon-background', id: 'sp-a' });
  assert.equal('icon_background' in h.cfg.config.spaces[0]!, false, 'back to the light tile leaves nothing in the file');
  // The config file refuses anything that isn't a colour.
  const bad = structuredClone(h.cfg.config) as Config;
  bad.spaces[0]!.icon_background = 'navy';
  assert.ok(validateConfig(bad).issues.some((i) => i.level === 'error' && i.path.endsWith('icon_background')));
});

test('the last screenshot can be copied again from its notice, and only while the notice is about it', async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'bulkhead-copy-test-'));
  const config = baseConfig();
  config.spaces[1]!.downloads = pathMod.join(dir, 'Bravo');
  const copies: string[] = [];
  const h = harness({ config, copyImage: (png) => void copies.push(new TextDecoder().decode(png)) });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://client.test/users' });
  await h.run({ type: 'capture-copy' });
  assert.deepEqual(copies, [], 'nothing to copy before a screenshot');
  await h.run({ type: 'capture', mode: 'visible' });
  assert.deepEqual(copies, ['png:visible:https://client.test/users'], 'copied as it is taken');
  assert.match(h.browser.shellState().notice ?? '', /^Screenshot copied to the clipboard and saved to /);
  assert.equal(h.browser.shellState().canMarkUp, true);
  await h.run({ type: 'capture-copy' });
  assert.equal(copies.length, 2);
  assert.equal(copies[1], copies[0], 'the same picture again, read back from its file');
  // In another space the last screenshot isn't that space's, so it isn't copied from there.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'capture-copy' });
  assert.equal(copies.length, 2);
  // Once the notice is about something else, it no longer offers Copy or Mark Up.
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'dismiss-notice' });
  assert.equal(h.browser.shellState().canMarkUp, false);
  fsMod.rmSync(dir, { recursive: true, force: true });
});

test('global status bar counts: title/badge/notifications, no title text leaked, doze unloads extensions, pressure dims stale, lent anti-spoof, incognito unpersisted, and warmCounted', async () => {
  const config = baseConfig();
  config.defaults = { space_sleep_after: '10m', policies: { standard: { freeze_after: '5m', sleep_after: '10m' } } };
  config.extensions = [{ id: 'ext-1pw', name: '1Password', mode: 'carry_along', path: '/fake/1pw' }];
  config.agents = [{ id: 'ag-test', name: 'Tester', color: '#7f99ef', connect: ['mcp'] }];
  config.spaces[1]!.agent = { allow_warp: true, navigation: ['mail.client.test'] };
  config.spaces[1]!.apps = [
    { id: 'app-mail', name: 'Mail', url: 'https://mail.client.test/', mode: 'follow', count: true, count_from: 'auto' },
    { id: 'app-alert', name: 'Alerts', url: 'https://alerts.client.test/', mode: 'follow', count: true, count_from: 'notifications' },
  ];
  config.spaces.push({
    id: 'sp-incog',
    name: 'Private',
    color: '#9b7fd4',
    incognito: true,
    apps: [{ id: 'app-priv', name: 'PrivMail', url: 'https://priv.test/', mode: 'follow', count: true }],
  });
  config.rail.push({ spaces: ['sp-incog'] });

  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });

  // Open Bravo's counted Mail app, Alerts app, and a normal tab, then switch to Alpha.
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'open-app', id: 'app:sp-b:app-mail' });
  const mailView = h.engine.views.at(-1)!;
  mailView.emit('title', '(7) Secret Client Subject Line');

  await h.run({ type: 'open-app', id: 'app:sp-b:app-alert' });
  const alertView = h.engine.views.at(-1)!;
  alertView.emit('title', 'Alerts');

  await h.run({ type: 'new-tab', url: 'https://client.test/other' });
  h.engine.views.at(-1)!.emit('title', 'Other');

  // Switch back to Alpha so Bravo becomes idle and Alerts becomes hidden.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'open-app', id: 'app:sp-a:app-mail' });

  // Verify title count parsed and ZERO page title text appears in ShellState.counts.
  const counts = h.browser.shellState().counts;
  assert.equal(counts.length, 1);
  assert.equal(counts[0]!.space, 'sp-b');
  assert.equal(counts[0]!.app, 'app-mail');
  assert.equal(counts[0]!.n, 7);
  assert.equal(counts[0]!.stale, false);
  assert.equal(counts[0]!.lent, false);
  assert.equal(JSON.stringify(counts).includes('Secret'), false, 'page title text must never appear in ShellState.counts');

  // Badge takes precedence over title in auto mode, and null hides the chip.
  mailView.emit('badge', 5);
  assert.equal(h.browser.shellState().counts[0]!.n, 5);
  mailView.emit('title', '(99) Ignored After Badge');
  assert.equal(h.browser.shellState().counts[0]!.n, 5);
  mailView.emit('badge', null);
  assert.equal(h.browser.shellState().counts.length, 0);
  mailView.emit('badge', 3);
  assert.equal(h.browser.shellState().counts[0]!.n, 3);

  // Notifications mode increments while hidden and clears when shown.
  alertView.emit('notified');
  alertView.emit('notified');
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-alert')?.n, 2);

  // Space doze: advance past space_sleep so Bravo sleeps non-counted tabs & unloads extensions while keeping counted apps live.
  await new Promise((r) => setTimeout(r, 10));
  assert.ok((h.engine.extensions.get('sp-b') ?? []).length > 0, 'Bravo extensions loaded initially');
  h.advance(11 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  const bravoState = h.browser.inspectAll().spaces.find((s) => s.id === 'sp-b')!;
  assert.equal(bravoState.dozing, true, 'Bravo enters doze');
  assert.equal(bravoState.asleep, false, 'Bravo is dozing, not full asleep');
  assert.deepEqual(h.engine.extensions.get('sp-b') ?? [], [], 'doze unloads space extensions');
  const bravoOther = h.browser.inspectAll().items.find((i) => i.spaceId === 'sp-b' && i.kind === 'tab')!;
  assert.equal(bravoOther.state, 'sleeping', 'non-counted tab slept');
  // Counted app is still awake and live updates still arrive while dozing.
  mailView.emit('badge', 8);
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-mail')?.n, 8);
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-mail')?.stale, false);

  // Memory pressure: counted app freezes and chip dims stale keeping its last count.
  h.browser.setMemoryPressure(true);
  h.advance(6 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  const staleChip = h.browser.shellState().counts.find((c) => c.app === 'app-mail')!;
  assert.equal(staleChip.n, 8);
  assert.equal(staleChip.stale, true, 'chip dims stale when frozen under pressure');
  h.browser.setMemoryPressure(false);

  // open-count switches to Bravo, wakes doze (reloading extensions!), opens Alerts, and clears its notifications count.
  await h.run({ type: 'open-count', space: 'sp-b', app: 'app-alert' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.browser.shellState().space?.id, 'sp-b');
  assert.equal(h.browser.inspectAll().spaces.find((s) => s.id === 'sp-b')!.dozing, false);
  assert.ok((h.engine.extensions.get('sp-b') ?? []).length > 0, 'returning from doze reloads extensions');
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-alert'), undefined, 'showing app clears notifications count');

  // Open Mail again so it is awake, then lend it to an agent: chip turns lent+stale and ignores spoofed updates.
  await h.run({ type: 'open-app', id: 'app:sp-b:app-mail' });
  const liveMail = h.browser.inspectAll().items.find((i) => i.id === 'app:sp-b:app-mail')!;
  const liveMailView = h.engine.views.find((v) => !v.destroyed && v.url().includes('mail.client.test'))!;
  liveMailView.emit('badge', 6);
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-mail')?.n, 6);

  await h.browser.lend({ what: 'app', id: liveMail.id, agent: 'ag-test', mode: 'scripted' });
  const lentChip = h.browser.shellState().counts.find((c) => c.app === 'app-mail')!;
  assert.equal(lentChip.lent, true);
  assert.equal(lentChip.stale, true);
  assert.equal(lentChip.n, 6);
  // Agent tries to spoof title, badge, and notifications while holding the page: all ignored.
  liveMailView.emit('title', '(99) Spoofed');
  liveMailView.emit('badge', 88);
  liveMailView.emit('notified');
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-mail')?.n, 6);

  // Return via kill-switch: chip stays stale (countTainted) and ignores planted timers firing after return (M-3).
  await h.run({ type: 'kill-switch' });
  const afterReturn = h.browser.shellState().counts.find((c) => c.app === 'app-mail')!;
  assert.equal(afterReturn.lent, false);
  assert.equal(afterReturn.stale, true, 'returned counted app stays stale until user reloads');
  assert.equal(afterReturn.n, 6);
  liveMailView.emit('title', '(777) Delayed Timer Spoof');
  liveMailView.emit('badge', 777);
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-mail')?.n, 6, 'post-return planted timer ignored');

  // User-initiated reload clears taint on fresh document commit and resumes live counts.
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'open-app', id: 'app:sp-b:app-mail' });
  await h.run({ type: 'reload' });
  liveMailView.emit('navigated', liveMailView.nav(), true);
  liveMailView.emit('title', '(6) Mail');
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-mail')?.stale, false);
  assert.equal(h.browser.shellState().counts.find((c) => c.app === 'app-mail')?.n, 6);

  // Incognito counts are never persisted to SavedState.
  await h.run({ type: 'select-space', id: 'sp-incog' });
  await h.run({ type: 'open-app', id: 'app:sp-incog:app-priv' });
  h.engine.views.at(-1)!.emit('title', '(4) Secret');
  assert.equal(h.browser.shellState().counts.find((c) => c.space === 'sp-incog')?.n, 4);
  h.browser.save();
  assert.equal(h.state.data.spaces['sp-incog'], undefined, 'incognito space never persisted');
  assert.equal(h.state.data.spaces['sp-b']?.counts?.['app-mail']?.n, 6, 'non-incognito count persisted');

  // Restart with saved counts: unopened Bravo shows stale chip immediately, and warmCounted warms Bravo in doze without loading extensions.
  const savedSnap = JSON.parse(JSON.stringify(h.state.data));
  savedSnap.activeSpace = 'sp-a';
  const h2 = harness({ config, saved: savedSnap });
  h2.browser.start();
  await h2.run({ type: 'stage', rect: STAGE });
  assert.equal(h2.browser.shellState().space?.id, 'sp-a');
  const restoredChip = h2.browser.shellState().counts.find((c) => c.space === 'sp-b' && c.app === 'app-mail')!;
  assert.equal(restoredChip.n, 6);
  assert.equal(restoredChip.stale, true, 'restored count starts stale before warming');
  assert.equal(h2.browser.inspectAll().spaces.find((s) => s.id === 'sp-b')!.opened, false);

  h2.browser.warmCounted();
  await new Promise((r) => setTimeout(r, 15));
  const warmedBravo = h2.browser.inspectAll().spaces.find((s) => s.id === 'sp-b')!;
  const incogSpace = h2.browser.inspectAll().spaces.find((s) => s.id === 'sp-incog')!;
  assert.equal(warmedBravo.opened, true);
  assert.equal(warmedBravo.dozing, true, 'warmCounted opens background space in doze');
  assert.equal(incogSpace.opened, false, 'warmCounted never opens incognito spaces in the background');
  assert.deepEqual(h2.engine.extensions.get('sp-b') ?? [], [], 'warmCounted does not load extensions for background spaces');
  assert.equal(h2.browser.shellState().space?.id, 'sp-a', 'warmCounted never changes active space');
  const warmedMailView = h2.engine.views.find((v) => v.url().includes('mail.client.test'))!;
  warmedMailView.emit('title', '(9) Inbox');
  const liveAfterWarm = h2.browser.shellState().counts.find((c) => c.space === 'sp-b' && c.app === 'app-mail')!;
  assert.equal(liveAfterWarm.n, 9);
  assert.equal(liveAfterWarm.stale, false);
});

test('set-count toggles counting on local and template apps and immediately syncs live titles', async () => {
  const config = baseConfig();
  config.templates = [{ id: 'tpl-ops', name: 'Ops', version: 1, apps: [{ id: 'tpl-tix', name: 'Tickets', url: 'https://tix.test/', mode: 'follow' }] }];
  config.spaces[0]!.templates = ['tpl-ops'];
  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'open-app', id: 'app:sp-a:app-mail' });
  h.engine.views.at(-1)!.emit('title', '(4) Inbox');
  assert.equal(h.browser.shellState().counts.length, 0);

  await h.run({ type: 'set-count', app: 'app:sp-a:app-mail', on: true });
  assert.equal(h.browser.shellState().counts.length, 1);
  assert.equal(h.browser.shellState().counts[0]!.n, 4);

  await h.run({ type: 'set-count', app: 'app:sp-a:app-mail', on: false });
  assert.equal(h.browser.shellState().counts.length, 0);

  // Template-backed app requires template: true (D4).
  await h.run({ type: 'set-count', app: 'app:sp-a:tpl-tix', on: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.count, undefined);
  await h.run({ type: 'set-count', app: 'app:sp-a:tpl-tix', on: true, template: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.count, true);
});

test('media hub: media-session sources, target routing, lent refusal, mute composition, volume persistence, silence, and Web Audio grace lifecycle', async () => {
  const config = baseConfig();
  config.defaults = { media_grace_after_pause: '3m', policies: { aggressive: { freeze_after: '1m', sleep_after: '2m' } } };
  config.agents = [{ id: 'ag-test', name: 'Claude', color: '#7f99ef', connect: ['mcp'] }];
  config.spaces[1]!.agent = { allow_warp: true, navigation: ['bravo.test'] };

  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });

  // Open a tab in Alpha and a tab in Bravo.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'new-tab', url: 'https://alpha.test/music' });
  const alphaView = h.engine.views.at(-1)!;
  const alphaId = h.browser.shellState().active!.id;

  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'new-tab', url: 'https://bravo.test/podcast' });
  const bravoView = h.engine.views.at(-1)!;
  const bravoId = h.browser.shellState().active!.id;

  // Alpha starts playing first, then Bravo starts playing later -> Bravo becomes target (recency, no auto-pause).
  alphaView.emit('media-session', { title: 'Alpha Track', artist: 'A', album: '', state: 'playing', actions: ['play', 'pause'], hasSession: true, frame: 'top' });
  h.advance(1000);
  bravoView.emit('media-session', { title: 'Bravo Pod', artist: 'B', album: '', state: 'playing', actions: ['play', 'pause', 'nexttrack', 'previoustrack'], hasSession: true, frame: 'top' });

  const m = h.browser.shellState().media;
  assert.equal(m.sources.length, 2);
  assert.equal(m.target, bravoId);
  assert.equal(alphaView.mediaActions.length, 0, 'no auto-pause of earlier source');

  // Toggle routes pause ONLY to Bravo FakeView.
  await h.run({ type: 'media', action: 'toggle' });
  assert.deepEqual(bravoView.mediaActions, ['pause']);
  assert.deepEqual(alphaView.mediaActions, []);

  // Pin Alpha via media-target and toggle routes pause to Alpha only.
  await h.run({ type: 'media-target', item: alphaId });
  assert.equal(h.browser.shellState().media.target, alphaId);
  await h.run({ type: 'media', action: 'toggle' });
  assert.deepEqual(alphaView.mediaActions, ['pause']);

  // Mute composition: mute Bravo space, then toggle mute-all on and off -> Bravo stays muted, Alpha unmutes!
  await h.run({ type: 'mute-space', id: 'sp-b', muted: true });
  assert.equal(bravoView.muted, true);
  assert.equal(alphaView.muted, false);
  await h.run({ type: 'mute-all', muted: true });
  assert.equal(alphaView.muted, true);
  assert.equal(bravoView.muted, true);
  await h.run({ type: 'mute-all', muted: false });
  assert.equal(alphaView.muted, false, 'non-space-muted view unmutes');
  assert.equal(bravoView.muted, true, 'space-muted view stays muted');

  // Volume applies to every live view and persists in SavedState.media.
  await h.run({ type: 'volume', value: 0.35 });
  assert.equal(alphaView.volume, 0.35);
  assert.equal(bravoView.volume, 0.35);
  assert.equal(h.state.data.media?.volume, 0.35);

  // Lent item: transport refused with notice, while mute-all & volume still apply.
  await h.browser.lend({ what: 'tab', id: bravoId, agent: 'ag-test', mode: 'scripted' });
  const lentSrc = h.browser.shellState().media.sources.find((s) => s.item === bravoId)!;
  assert.equal(lentSrc.lent, true);
  const actionsBefore = bravoView.mediaActions.length;
  await h.run({ type: 'media', action: 'nexttrack', item: bravoId });
  assert.equal(bravoView.mediaActions.length, actionsBefore, 'transport refused on lent view');
  assert.match(h.browser.shellState().notice ?? '', /Lent to Claude — take control first/);
  await h.run({ type: 'volume', value: 0.25 });
  assert.equal(bravoView.volume, 0.25, 'volume still applies to lent view');

  // Silence pauses non-lent playing sources, never sends transport to lent view, and mutes all views.
  await h.run({ type: 'silence' });
  assert.equal(alphaView.mediaActions.at(-1), 'pause');
  assert.equal(bravoView.mediaActions.length, actionsBefore, 'silence skips transport on lent view');
  assert.equal(alphaView.muted, true);
  assert.equal(bravoView.muted, true);
  assert.equal(h.browser.shellState().media.muted, true);

  // Return Bravo: mediaTainted stays true so post-return Pause sends fallbackOnly: true (skipping lent-era handlers, M-2).
  await h.run({ type: 'kill-switch' });
  await h.run({ type: 'media', action: 'pause', item: bravoId });
  assert.equal(bravoView.mediaActions.at(-1), 'pause');
  assert.equal(bravoView.mediaActionOpts.at(-1)?.fallbackOnly, true, 'post-return transport sends fallbackOnly until reload');

  // Subframe media report prefixes displayed title with main-process origin (M-1).
  alphaView.emit('media-session', { title: 'Embedded Video', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, hasPlayingElement: true, frame: 'sub', origin: 'embed.example' });
  assert.equal(h.browser.shellState().media.sources.find((s) => s.item === alphaId)?.title, 'embed.example · Embedded Video');
  await h.run({ type: 'mute-all', muted: false });
  await h.run({ type: 'select-space', id: 'sp-a' });
  bravoView.emit('media-session', { title: 'WebAudio Synth', artist: '', album: '', state: 'playing', actions: [], hasSession: true, frame: 'top' });
  h.advance(10 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.browser.inspectAll().items.find((i) => i.id === bravoId)?.state, 'awake', 'Web Audio session.playing blocks freeze/sleep');

  // Pause Bravo -> held through 3m grace, then sleeps after grace expires.
  bravoView.emit('media-session', { title: 'WebAudio Synth', artist: '', album: '', state: 'paused', actions: [], hasSession: true, frame: 'top' });
  h.advance(2 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.browser.inspectAll().items.find((i) => i.id === bravoId)?.state, 'awake', 'held during grace');
  assert.ok(h.browser.shellState().media.sources.some((s) => s.item === bravoId), 'still in media sources during grace');

  h.advance(5 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 20));
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.browser.inspectAll().items.find((i) => i.id === bravoId)?.state, 'sleeping', 'sleeps after grace expires');
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === bravoId), false);

  // Restart restores persisted volume (0.25) and applies it to newly created views.
  const savedSnap = JSON.parse(JSON.stringify(h.state.data));
  const h2 = harness({ config, saved: savedSnap });
  h2.browser.start();
  await h2.run({ type: 'stage', rect: STAGE });
  assert.equal(h2.browser.shellState().media.volume, 0.25);
  await h2.run({ type: 'new-tab', url: 'https://alpha.test/new' });
  assert.equal(h2.engine.views.at(-1)!.volume, 0.25);
});

test('Pass 3C M-2 main-side backstop mutes tainted tab if Pause/Stop/Silence leaves audio audible, until Play or fresh reload', async () => {
  const config = baseConfig();
  config.agents = [{ id: 'ag-1', name: 'Claude', color: '#7f99ef', connect: ['mcp'] }];
  config.spaces[0]!.agent = { allow_warp: true, navigation: ['alpha.test'] };
  const h = harness({ config, mediaBackstopMs: 30 });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'new-tab', url: 'https://alpha.test/player' });
  const itemId = h.browser.inspectAll().items.find((i) => i.url === 'https://alpha.test/player')!.id;
  const view = h.engine.views.at(-1)!;
  view.emit('audible', true);
  view.emit('media-session', { title: 'Stubborn Song', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, hasPlayingElement: true, frame: 'top' });

  // Lend and return tab so mediaTainted is set.
  await h.browser.lend({ what: 'tab', id: itemId, agent: 'ag-1', mode: 'scripted' });
  await h.run({ type: 'kill-switch' });

  // User pauses; simulate planted pause listener keeping audio audible in renderer.
  await h.run({ type: 'media', action: 'pause', item: itemId });
  assert.equal(view.muted, false, 'not muted immediately before backstop window');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(view.muted, true, 'main-side backstop mutes view when still audible after Pause on tainted tab');
  assert.equal(h.browser.shellState().media.sources.find((s) => s.item === itemId)?.state, 'paused', 'backstop-muted source renders as paused so toggle resumes');

  // Toggling global mute-all off must NOT unmute a backstop-muted tainted tab.
  await h.run({ type: 'mute-all', muted: true });
  await h.run({ type: 'mute-all', muted: false });
  assert.equal(view.muted, true, 'mute-all false preserves per-item backstop mute');

  // User clicking Play clears the backstop and unmutes.
  await h.run({ type: 'media', action: 'toggle', item: itemId });
  assert.equal(view.muted, false, 'user Play clears backstop mute');
  assert.equal(view.mediaActions.at(-1), 'play');

  // Pause again -> backstop engages -> user reload clears taint and backstop.
  await h.run({ type: 'media', action: 'pause', item: itemId });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(view.muted, true);
  // A tab opened by a returned tainted page inherits mediaTainted/countTainted (cannot launder taint).
  const childView = h.engine.createView(view.partition) as FakeView;
  view.emit('open', { url: 'https://alpha.test/child', kind: 'tab', background: false, view: childView });
  const childId = h.browser.shellState().active!.id;
  assert.notEqual(childId, itemId);
  childView.emit('audible', true);
  childView.emit('media-session', { title: 'Child Track', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, hasPlayingElement: true, frame: 'top' });
  await h.run({ type: 'media', action: 'pause', item: childId });
  assert.equal(childView.mediaActionOpts.at(-1)?.fallbackOnly, true, 'child opened by tainted page inherits mediaTainted');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(childView.muted, true, 'child opened by tainted page also gets main-side backstop');

  await h.run({ type: 'select-item', id: itemId });
  await h.run({ type: 'reload' });
  view.emit('navigated', view.nav(), true);
  assert.equal(view.muted, false, 'fresh user reload clears taint and backstop mute');
  await h.browser.shutdown();
});

test('Pass 3D: send-app/group-to-companion, cross-space credential isolation, custom image icons, open-left, space deletion pruning, and cleanup', async () => {
  const ICON_REF = 'image:0123456789abcdef.png';
  const ICON_URI = 'data:image/png;base64,iVBORw0KGgo=';
  const config = baseConfig();
  config.agents = [{ id: 'ag-1', name: 'Claude', color: '#7f99ef', connect: ['mcp'] }];
  config.spaces[0]!.agent = { allow_warp: true, navigation: ['mail.test', 'docs.test'] };
  config.spaces[0]!.apps![0]!.icon = ICON_REF;
  config.spaces[0]!.app_groups = [
    {
      id: 'ag-onb',
      name: 'Onboarding',
      apps: [
        { id: 'app-check', name: 'Checklist', url: 'https://check.alpha.test/', mode: 'follow', icon: ICON_REF },
        { id: 'app-tix', name: 'Ticket', url: 'https://tix.alpha.test/', mode: 'return' },
      ],
    },
  ];
  config.spaces[1]!.apps = [{ id: 'app-gemini', name: 'Gemini', url: 'https://gemini.bravo.test/', mode: 'follow' }];
  config.spaces[1]!.variables = { 'tenant.domain': 'bravo.onmicrosoft.com' };

  const h = harness({ config, confirm: true, resolveIcon: (ref) => (ref === ICON_REF ? ICON_URI : null) });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'companion-stage', rect: { x: 900, y: 80, width: 380, height: 700 } });

  // 1. Send single local app (with custom image icon) to Companion -> opens, auto-pins, keeps Alpha app bar intact.
  await h.run({ type: 'select-space', id: 'sp-a' });
  const mailItemId = appItemId('sp-a', 'app-mail');
  await h.run({ type: 'send-app-to-companion', id: mailItemId });
  let st = h.browser.shellState();
  assert.ok(st.companion, 'companion opens immediately');
  assert.equal(st.companion!.pinned, true, 'auto-pins on send');
  assert.equal(st.companion!.name, 'Mail');
  assert.equal(st.companion!.spaceName, 'Alpha');
  assert.equal(st.companion!.apps.length, 1);
  assert.equal(st.companion!.apps[0]!.icon, ICON_URI, 'custom image: icon resolves to data:image/png in CompanionView.apps');
  assert.ok(st.groups.flatMap((g) => g.apps).some((a) => a.id === mailItemId), 'originating space app stays intact');
  const singleCompId = st.companion!.groupId;
  // Sending same app again reuses existing single-app group (no duplicate).
  const countBefore = h.browser.companionGroupList().length;
  await h.run({ type: 'send-app-to-companion', id: mailItemId });
  assert.equal(h.browser.companionGroupList().length, countBefore);

  // 2. Send template-backed app -> resolves {{tenant.domain}} variable cleanly!
  await h.run({ type: 'send-app-to-companion', id: appItemId('sp-a', 'app-azure') });
  st = h.browser.shellState();
  const tplCompGroup = h.cfg.config.spaces[0]!.companion_groups!.find((g) => g.id === st.companion!.groupId)!;
  assert.equal(tplCompGroup.apps[0]!.url, 'https://portal.azure.com/#@alpha.onmicrosoft.com/');

  // 3. Send local App Group (Onboarding: Checklist + Ticket) -> copies all apps, opens & auto-pins, resolves custom icon.
  await h.run({ type: 'send-group-to-companion', id: 'ag-onb', kind: 'local' });
  st = h.browser.shellState();
  const onbGroupId = st.companion!.groupId;
  assert.equal(st.companion!.name, 'Onboarding');
  assert.equal(st.companion!.pinned, true);
  assert.equal(st.companion!.apps.length, 2);
  assert.equal(st.companion!.apps[0]!.icon, ICON_URI);
  assert.equal(st.companion!.multiSpace, false);

  // 4. Add Gemini from Bravo (sp-b) into Alpha's Onboarding companion group -> cross-space credential isolation!
  await h.run({ type: 'add-app-to-companion', app: appItemId('sp-b', 'app-gemini'), group: onbGroupId });
  st = h.browser.shellState();
  assert.equal(st.companion!.groupId, onbGroupId);
  assert.equal(st.companion!.apps.length, 3);
  assert.equal(st.companion!.multiSpace, true);
  assert.equal(st.companion!.spaceName, 'Bravo');
  assert.equal(st.companion!.color, '#e2a84f');
  const geminiView = h.engine.views.find((v) => v.url() === 'https://gemini.bravo.test/')!;
  assert.ok(geminiView, 'Gemini loaded');
  assert.equal(geminiView.partition.spaceId, 'sp-b', 'Gemini holds Bravo partition/credentials');

  // Flip to Checklist -> uses Alpha partition/credentials & updates header badge to Alpha; Gemini stays awake!
  const checklistCompId = st.companion!.apps[0]!.id;
  await h.run({ type: 'companion-app', id: checklistCompId });
  st = h.browser.shellState();
  assert.equal(st.companion!.spaceName, 'Alpha');
  assert.equal(st.companion!.color, '#5e8ff0');
  const checkView = h.engine.views.find((v) => v.url() === 'https://check.alpha.test/')!;
  assert.equal(checkView.partition.spaceId, 'sp-a', 'Checklist holds Alpha partition/credentials');
  h.advance(60 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(geminiView.frozen, false, 'other apps in open companion group stay awake for instant flip');

  // Refuses adding an app into an incognito companion group.
  const incBefore = h.cfg.config.spaces.find((s) => s.id === 'sp-home')!.companion_groups!.find((g) => g.id === 'cg-scratch')!.apps.length;
  await h.run({ type: 'add-app-to-companion', app: appItemId('sp-b', 'app-gemini'), group: 'cg-scratch' });
  assert.equal(h.cfg.config.spaces.find((s) => s.id === 'sp-home')!.companion_groups!.find((g) => g.id === 'cg-scratch')!.apps.length, incBefore);

  // Refuses sending a lent app to Companion.
  await h.run({ type: 'open-app', id: mailItemId });
  await h.browser.lend({ what: 'app', id: mailItemId, agent: 'ag-1', mode: 'scripted' });
  await h.run({ type: 'remove-companion-group', id: singleCompId });
  const beforeLentSend = h.browser.companionGroupList().length;
  await h.run({ type: 'send-app-to-companion', id: mailItemId });
  assert.equal(h.browser.companionGroupList().length, beforeLentSend, 'lent app cannot be sent to Companion');
  await h.run({ type: 'kill-switch' });

  // 5. Rename & links: left toggle + open-left URL validation.
  await h.run({ type: 'rename-companion-group', id: onbGroupId, name: 'Client Onboarding' });
  assert.equal(h.browser.shellState().companion!.name, 'Client Onboarding');
  await h.run({ type: 'set-companion-links', id: onbGroupId, left: true });
  assert.equal(h.browser.shellState().companion!.linksLeft, true);

  // Switch main window to sp-home; pinned Companion stays open; open-left opens strictly http/https in sp-home!
  await h.run({ type: 'select-space', id: 'sp-home' });
  assert.equal(h.browser.shellState().companion?.groupId, onbGroupId);
  const viewsBefore = h.engine.views.length;
  await h.run({ type: 'open-left', url: 'javascript:alert(1)' });
  await h.run({ type: 'open-left', url: 'file:///etc/passwd' });
  await h.run({ type: 'open-left', url: 'chrome://settings' });
  assert.equal(h.engine.views.length, viewsBefore, 'open-left rejects non-http(s) URLs');
  await h.run({ type: 'open-left', url: 'https://target.client.test/ticket/42' });
  const openedLeft = h.engine.views.at(-1)!;
  assert.equal(openedLeft.url(), 'https://target.client.test/ticket/42');
  assert.equal(openedLeft.partition.spaceId, 'sp-home', 'open-left uses active main space partition');

  // 6. Deleting Space B prunes Gemini from Alpha's Onboarding group cleanly without crashing.
  await h.run({ type: 'remove-space', id: 'sp-b' });
  st = h.browser.shellState();
  assert.equal(st.companion?.groupId, onbGroupId);
  assert.equal(st.companion!.apps.length, 2, 'deleted space app pruned from cross-space companion group');
  assert.equal(st.companion!.multiSpace, false);

  // 7. Remove one companion app, then remove the last app -> removes whole group & closes panel; originating Alpha apps untouched.
  const firstAppId = st.companion!.apps[0]!.appId;
  await h.run({ type: 'remove-companion-app', group: onbGroupId, app: firstAppId });
  assert.equal(h.browser.shellState().companion!.apps.length, 1);
  const lastAppId = h.browser.shellState().companion!.apps[0]!.appId;
  await h.run({ type: 'remove-companion-app', group: onbGroupId, app: lastAppId });
  assert.equal(h.browser.shellState().companion, null);
  assert.equal(h.browser.companionGroupList().some((g) => g.id === onbGroupId), false);
  assert.equal(h.cfg.config.spaces[0]!.app_groups![0]!.apps.length, 2);

  // 8. Send template group from Alpha to Companion works cleanly too.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'send-group-to-companion', id: 'tpl', kind: 'template' });
  assert.equal(h.browser.shellState().companion?.name, 'M365');
  assert.equal(h.browser.shellState().companion?.pinned, true);
  await h.browser.shutdown();
});

test('Pass 3E: App & Companion App Properties, Live Bug #1 (URL sync), Live Bug #2 (wake), and Pass 3D Low-1 (incognito guard)', async () => {
  const config = baseConfig();
  config.templates = [
    {
      id: 'tpl',
      name: 'M365',
      version: 1,
      apps: [
        { id: 't-admin', name: 'Admin', url: 'https://{{tenant}}.admin.test/home', mode: 'return', count: true, count_from: 'auto' },
      ],
    },
  ];
  config.spaces = [
    {
      id: 'sp-a',
      name: 'Alpha',
      color: '#5e8ff0',
      variables: { tenant: 'alpha' },
      templates: ['tpl'],
      apps: [
        { id: 'a-follow', name: 'Mail', url: 'https://mail.alpha.test/inbox', mode: 'follow', count: true, count_from: 'title' },
        { id: 'a-ret', name: 'Docs', url: 'https://docs.alpha.test/start', mode: 'return' },
      ],
    },
    {
      id: 'sp-b',
      name: 'Beta',
      color: '#e59a4a',
      variables: { tenant: 'beta' },
      templates: ['tpl'],
    },
    {
      id: 'sp-inc',
      name: 'Private',
      color: '#9aa0a6',
      incognito: true,
      apps: [{ id: 'a-inc', name: 'Temp', url: 'https://temp.test/', mode: 'return' }],
      app_groups: [{ id: 'g-inc', name: 'TempGroup', apps: [{ id: 'a-inc-g', name: 'Sub', url: 'https://sub.test/', mode: 'return' }] }],
    },
  ];

  // Pre-seed a stale saved Follow URL and a startup-restored sleeping Return app to verify Live Bugs #1 & #2.
  const followId = appItemId('sp-a', 'a-follow');
  const retId = appItemId('sp-a', 'a-ret');
  const tplAlphaId = appItemId('sp-a', 't-admin');
  const h = harness({
    config,
    saved: {
      version: 1,
      railMode: 'list',
      extensions: {},
      purge: [],
      activeSpace: 'sp-a',
      spaces: {
        'sp-a': {
          tabs: [],
          apps: {
            'a-follow': { id: followId, url: 'https://mail.alpha.test/old-thread', title: 'Old Thread' },
            'a-ret': { id: retId, url: 'https://docs.alpha.test/start', title: 'Docs' },
          },
          active: null,
        },
      },
      closed: [],
      permissions: {},
    },
  });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'companion-stage', rect: { x: 900, y: 80, width: 380, height: 700 } });

  // 1. Open Properties for local Follow app -> inspect full LookView metadata.
  await h.run({ type: 'look', kind: 'app', id: followId });
  let look = h.browser.shellState().look;
  assert.ok(look);
  assert.equal(look.kind, 'app');
  assert.equal(look.name, 'Mail');
  assert.equal(look.url, 'https://mail.alpha.test/inbox');
  assert.equal(look.mode, 'follow');
  assert.equal(look.count, true);
  assert.equal(look.countFrom, 'title');
  assert.equal(look.spaceName, 'Alpha');

  // Unsafe URLs (including userinfo credentials and Unicode Cf format chars) must be rejected with zero mutation.
  for (const bad of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,hi',
    'chrome://settings',
    'about:blank',
    'http://qauser:qasecret123@mail.alpha.test/p2',
    'https://mail.alpha.test/a\u202eb',
    'https://mail.alpha.test/?q=\u200b',
  ]) {
    await h.run({ type: 'set-app-url', id: followId, url: bad });
  }
  assert.equal(h.cfg.config.spaces[0]!.apps![0]!.url, 'https://mail.alpha.test/inbox');
  assert.equal(h.state.data.spaces['sp-a']!.apps!['a-follow']!.url, 'https://mail.alpha.test/old-thread');

  // Live Bug #1: editing URL on a sleeping Follow app updates config, clears stale SavedState Follow URL,
  // and refreshes the sleeping snapshot so waking loads the new URL immediately!
  await h.run({ type: 'set-app-url', id: followId, url: 'https://mail.alpha.test/v2/inbox?sort=new' });
  assert.equal(h.cfg.config.spaces[0]!.apps![0]!.url, 'https://mail.alpha.test/v2/inbox?sort=new');
  assert.equal(h.state.data.spaces['sp-a']!.apps!['a-follow'], undefined, 'stale saved Follow URL cleared on URL change');
  await h.run({ type: 'look-close' });
  await h.run({ type: 'open-app', id: followId });
  const followView = h.engine.views.at(-1)!;
  assert.equal(followView.url(), 'https://mail.alpha.test/v2/inbox?sort=new', 'waking sleeping app loads updated URL, not stale snapshot');

  // Live Bug #1 (set-app-home): navigate awake Follow app to /custom, set-app-home persists URL & clears stale saved Follow entry.
  await followView.load('https://mail.alpha.test/custom');
  h.state.data.spaces['sp-a']!.apps!['a-follow'] = { id: followId, url: 'https://mail.alpha.test/stale', title: 'Stale' };
  await h.run({ type: 'set-app-home', id: followId });
  assert.equal(h.cfg.config.spaces[0]!.apps![0]!.url, 'https://mail.alpha.test/custom');
  assert.equal(h.state.data.spaces['sp-a']!.apps!['a-follow'], undefined);

  // M-1: live page with userinfo credentials is refused by set-app-home and never surfaced as lookView().currentUrl.
  await followView.load('http://qauser:qasecret123@mail.alpha.test/secret');
  await h.run({ type: 'look', kind: 'app', id: followId });
  assert.equal(h.browser.shellState().look!.currentUrl, null, 'userinfo URL never exposed to Use current page');
  await h.run({ type: 'look-close' });
  await h.run({ type: 'set-app-home', id: followId });
  assert.equal(h.cfg.config.spaces[0]!.apps![0]!.url, 'https://mail.alpha.test/custom', 'set-app-home refuses userinfo URL');
  assert.match(h.browser.shellState().notice ?? '', /sign in on the page instead/i);
  await followView.load('https://mail.alpha.test/custom');

  // Live Bug #1 (awake preservation): editing URL while app is awake does NOT clobber the live page until Home.
  await h.run({ type: 'set-app-url', id: followId, url: 'https://mail.alpha.test/next-home' });
  assert.equal(followView.url(), 'https://mail.alpha.test/custom', 'awake page is not clobbered by Save alone');
  await h.run({ type: 'home' });
  assert.equal(followView.url(), 'https://mail.alpha.test/next-home', 'Home navigates to the newly saved URL');

  // Count source (count_from) editing immediately recomputes live count from title vs badge.
  followView.emit('title', '(7) Mail');
  assert.equal(h.browser.shellState().counts.find((c) => c.space === 'sp-a' && c.app === 'a-follow')?.n, 7);
  await h.run({ type: 'set-app-count-from', app: followId, from: 'badge' });
  assert.equal(h.cfg.config.spaces[0]!.apps![0]!.count_from, 'badge');
  assert.equal(h.browser.shellState().counts.find((c) => c.space === 'sp-a' && c.app === 'a-follow'), undefined, 'switching to badge clears title-derived count');
  await h.run({ type: 'set-app-count-from', app: followId, from: 'title' });
  assert.equal(h.browser.shellState().counts.find((c) => c.space === 'sp-a' && c.app === 'a-follow')?.n, 7);

  // Lent local app refuses set-app-url and set-app-home cleanly without mutating config.
  h.cfg.config.agents = [{ id: 'ag-1', name: 'Claude', color: '#7f99ef', connect: ['mcp'] }];
  h.cfg.config.spaces[0]!.agent = { allow_warp: true, navigation: ['mail.alpha.test'] };
  h.browser.configChanged();
  await h.browser.lend({ what: 'app', id: followId, agent: 'ag-1', mode: 'scripted' });
  await h.run({ type: 'set-app-url', id: followId, url: 'https://mail.alpha.test/while-lent' });
  assert.equal(h.cfg.config.spaces[0]!.apps![0]!.url, 'https://mail.alpha.test/next-home', 'lent app refuses set-app-url');
  assert.match(h.browser.shellState().notice ?? '', /Return this app/i);
  await h.run({ type: 'kill-switch' });

  // 2. Template App Properties: reject scheme placeholder, accept {{tenant}} path edit, propagate to both spaces.
  await h.run({ type: 'set-app-url', id: tplAlphaId, url: 'https://{{bad var}}.test/', template: true });
  await h.run({ type: 'set-app-url', id: tplAlphaId, url: '{{scheme}}://admin.test/', template: true });
  await h.run({ type: 'set-app-url', id: tplAlphaId, url: '${scheme}://admin.test/', template: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.url, 'https://{{tenant}}.admin.test/home');

  await h.run({ type: 'set-app-url', id: tplAlphaId, url: 'https://{{tenant}}.admin.test/v2/users', template: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.url, 'https://{{tenant}}.admin.test/v2/users');
  await h.run({ type: 'set-app-count-from', app: tplAlphaId, from: 'notifications', template: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.count_from, 'notifications');
  await h.run({ type: 'open-app', id: tplAlphaId });
  assert.equal(h.engine.views.at(-1)!.url(), 'https://alpha.admin.test/v2/users');
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'open-app', id: appItemId('sp-b', 't-admin') });
  assert.equal(h.engine.views.at(-1)!.url(), 'https://beta.admin.test/v2/users');

  // 3. Companion App Properties: edit name, url, mode, icon; verify originating space partition preserved.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'send-app-to-companion', id: followId });
  const comp = h.browser.shellState().companion!;
  const compApp = comp.apps[0]!;
  const spec = `${comp.groupId}|${compApp.appId}`;
  await h.run({ type: 'look', kind: 'companion-app', id: spec });
  look = h.browser.shellState().look;
  assert.ok(look);
  assert.equal(look.kind, 'companion-app');
  assert.equal(look.groupId, comp.groupId);
  assert.equal(look.appId, compApp.appId);
  assert.equal(look.spaceName, 'Alpha');
  assert.equal(look.url, 'https://mail.alpha.test/next-home');

  await h.run({ type: 'set-companion-app-url', group: comp.groupId, app: compApp.appId, url: 'javascript:alert(1)' });
  await h.run({ type: 'set-companion-app-url', group: comp.groupId, app: compApp.appId, url: 'http://qauser:qasecret123@mail.alpha.test/p2' });
  await h.run({ type: 'set-companion-app-url', group: comp.groupId, app: compApp.appId, url: 'https://mail.alpha.test/a\u202eb' });
  assert.equal(h.browser.shellState().look!.url, 'https://mail.alpha.test/next-home');
  await h.run({ type: 'set-companion-app-name', group: comp.groupId, app: compApp.appId, name: 'Inbox Side' });
  await h.run({ type: 'set-companion-app-url', group: comp.groupId, app: compApp.appId, url: 'https://mail.alpha.test/side-v2' });
  await h.run({ type: 'set-companion-app-mode', group: comp.groupId, app: compApp.appId, mode: 'return' });
  await h.run({ type: 'set-companion-app-icon', group: comp.groupId, app: compApp.appId, icon: 'bolt' });
  look = h.browser.shellState().look!;
  assert.equal(look.name, 'Inbox Side');
  assert.equal(look.url, 'https://mail.alpha.test/side-v2');
  assert.equal(look.mode, 'return');
  assert.equal(look.icon, 'bolt');
  await h.run({ type: 'look-close' });
  await h.run({ type: 'companion-home', group: comp.groupId, app: compApp.appId });
  const compView = h.engine.views.find((v) => v.url() === 'https://mail.alpha.test/side-v2');
  assert.ok(compView, 'companion-home loads updated Companion App URL');
  assert.equal(compView.partition.spaceId, 'sp-a', 'originating Space partition preserved after Companion App edits');

  // M-1b: promote-tab and template-add-tab refuse tabs whose URL contains userinfo credentials (never written to config).
  await h.run({ type: 'new-tab', url: 'http://qauser:qasecret123@mail.alpha.test/secret' });
  const credTabId = h.browser.shellState().active!.id;
  const appsBeforePromote = h.cfg.config.spaces[0]!.apps!.length;
  const tplAppsBeforeAdd = h.cfg.config.templates![0]!.apps.length;
  await h.run({ type: 'promote-tab', id: credTabId });
  assert.equal(h.cfg.config.spaces[0]!.apps!.length, appsBeforePromote, 'promote-tab refuses userinfo URL');
  assert.match(h.browser.shellState().notice ?? '', /sign in on the page instead/i);
  await h.run({ type: 'template-add-tab', id: 'tpl', tab: credTabId });
  assert.equal(h.cfg.config.templates![0]!.apps.length, tplAppsBeforeAdd, 'template-add-tab refuses userinfo URL');
  assert.match(h.browser.shellState().notice ?? '', /sign in on the page instead/i);
  await h.run({ type: 'close-item', id: credTabId });

  // 4. Live Bug #2: clicking a startup-restored sleeping app while Look cover is open clears cover and wakes it!
  await h.run({ type: 'look', kind: 'app', id: followId });
  assert.ok(h.browser.shellState().look);
  const viewsBeforeWake = h.engine.views.length;
  await h.run({ type: 'open-app', id: retId });
  assert.equal(h.browser.shellState().look, null, 'opening an app clears Look cover');
  assert.equal(h.engine.views.length, viewsBeforeWake + 1, 'startup-restored sleeping Return app wakes into a view');
  assert.equal(h.engine.views.at(-1)!.url(), 'https://docs.alpha.test/start');

  // 5. Pass 3D Low-1: sending an app or group from an incognito Space to Companion is refused cleanly.
  await h.run({ type: 'select-space', id: 'sp-inc' });
  const groupsBefore = h.browser.companionGroupList().length;
  const compAppsBefore = h.browser.shellState().companion?.apps.length ?? 0;
  await h.run({ type: 'send-app-to-companion', id: appItemId('sp-inc', 'a-inc') });
  assert.equal(h.browser.companionGroupList().length, groupsBefore);
  assert.match(h.browser.shellState().notice ?? '', /incognito/i);
  await h.run({ type: 'add-app-to-companion', app: appItemId('sp-inc', 'a-inc'), group: comp.groupId });
  assert.equal(h.browser.shellState().companion?.apps.length ?? 0, compAppsBefore);
  await h.run({ type: 'send-group-to-companion', id: 'g-inc', kind: 'local' });
  assert.equal(h.browser.companionGroupList().length, groupsBefore);

  await h.browser.shutdown();
});

test('Pass 3F: Smart MediaBar — steady-stream anti-hijack, Quiet Other Apps (Solo) lifecycle, and per-app media_ignore', async () => {
  const config = baseConfig();
  config.templates = [
    {
      id: 'tpl-chat',
      name: 'Chat',
      version: 1,
      apps: [{ id: 'ta-chat', name: 'Teams', url: 'https://teams.test/', mode: 'follow' }],
    },
  ];
  config.spaces = [
    {
      id: 'sp-a',
      name: 'Alpha',
      color: '#5e8ff0',
      templates: ['tpl-chat'],
      apps: [
        { id: 'a-ding', name: 'Remote', url: 'https://bot.alpha.test/', mode: 'follow' },
      ],
      companion_groups: [
        {
          id: 'cg-side',
          name: 'Side',
          apps: [{ id: 'ca-side', name: 'SideChat', url: 'https://side.alpha.test/', mode: 'follow' }],
        },
      ],
    },
    {
      id: 'sp-b',
      name: 'Bravo',
      color: '#e59a4a',
      templates: ['tpl-chat'],
      apps: [{ id: 'a-music', name: 'Music', url: 'https://music.bravo.test/', mode: 'follow' }],
    },
  ];

  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'companion-stage', rect: { x: 900, y: 80, width: 380, height: 700 } });

  const musicId = appItemId('sp-b', 'a-music');
  const dingId = appItemId('sp-a', 'a-ding');
  const tplAlphaId = appItemId('sp-a', 'ta-chat');

  // 1. Steady MediaSession stream playing in Bravo.
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'open-app', id: musicId });
  const musicView = h.engine.views.at(-1)!;
  musicView.emit('media-session', { title: 'Deep Focus', artist: 'Artist', album: '', state: 'playing', actions: ['pause', 'nexttrack'], hasSession: true, frame: 'top' });
  musicView.emit('audible', true);
  assert.equal(h.browser.shellState().media.target, musicId);

  // Short 0.3s non-MediaSession ding in Alpha MUST NOT hijack Bravo music, and vanishes immediately when silent!
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'open-app', id: dingId });
  const dingView = h.engine.views.at(-1)!;
  h.advance(500);
  dingView.emit('audible', true);
  assert.equal(h.browser.shellState().media.target, musicId, 'short <4s ding does not hijack steady music');
  h.advance(300);
  dingView.emit('audible', false);
  assert.equal(h.browser.shellState().media.target, musicId);
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === dingId), false, 'stopped <4s ding leaves no ghost entry');

  // Sustained >=4s plain stream promotes smoothly!
  h.advance(500);
  dingView.emit('audible', true);
  h.advance(4100);
  assert.equal(h.browser.shellState().media.target, dingId, 'sustained >=4s stream promotes cleanly');

  // Switch back to musicId via media-target.
  await h.run({ type: 'media-target', item: musicId });
  assert.equal(h.browser.shellState().media.target, musicId);

  // 2. Quiet Other Apps (Solo): mutes all other live views including newly created tabs; transfers on media-target; preserves mute-space on release.
  await h.run({ type: 'media-solo', on: true });
  assert.equal(h.browser.shellState().media.solo, true);
  assert.equal(musicView.muted, false, 'solo target stays unmuted');
  assert.equal(dingView.muted, true, 'other live views are muted by Solo');

  // Newly created tab while Solo is on is muted immediately on attach!
  await h.run({ type: 'new-tab', url: 'https://extra.alpha.test/' });
  const extraView = h.engine.views.at(-1)!;
  assert.equal(extraView.muted, true, 'newly attached view is muted while Solo is active');

  // Explicit media-target switch transfers Solo cleanly.
  await h.run({ type: 'media-target', item: dingId });
  assert.equal(h.browser.shellState().media.solo, true);
  assert.equal(dingView.muted, false, 'new solo target unmuted');
  assert.equal(musicView.muted, true, 'previous solo target muted');

  // Preserve independent mute-space when Solo turns off.
  await h.run({ type: 'mute-space', id: 'sp-b', muted: true });
  await h.run({ type: 'media-solo', on: false });
  assert.equal(h.browser.shellState().media.solo, false);
  assert.equal(extraView.muted, false, 'unmuted space restored on Solo off');
  assert.equal(dingView.muted, false);
  assert.equal(musicView.muted, true, 'space-muted view stays muted when Solo turns off');
  await h.run({ type: 'mute-space', id: 'sp-b', muted: false });

  // Closing the solo'd item automatically releases Solo so nothing stays stuck muted!
  await h.run({ type: 'media-target', item: musicId });
  await h.run({ type: 'media-solo', on: true });
  assert.equal(extraView.muted, true);
  await h.run({ type: 'close-item', id: musicId });
  assert.equal(h.browser.shellState().media.solo, false, 'closing solo item auto-releases Solo');
  assert.equal(extraView.muted, false, 'all other views unmuted after Solo auto-release');

  // 3. Per-App media_ignore on Space App, Template App, and Companion App.
  // Re-open music, solo it, then ignore it -> auto-releases Solo & removes from MediaBar while still obeying mute-all / Silence!
  await h.run({ type: 'select-space', id: 'sp-b' });
  await h.run({ type: 'open-app', id: musicId });
  const musicView2 = h.engine.views.at(-1)!;
  musicView2.emit('media-session', { title: 'Deep Focus', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, frame: 'top' });
  musicView2.emit('audible', true);
  await h.run({ type: 'media-target', item: musicId });
  await h.run({ type: 'media-solo', on: true });
  assert.equal(h.browser.shellState().media.solo, true);
  await h.run({ type: 'set-app-media-ignore', app: musicId, ignore: true });
  assert.equal(h.cfg.config.spaces[1]!.apps![0]!.media_ignore, true);
  assert.equal(h.browser.shellState().media.solo, false, 'ignoring solo item auto-releases Solo');
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === musicId), false, 'ignored Space App excluded from MediaBar');
  assert.equal(extraView.muted, false);
  // Still obeys mute-all & Silence!
  await h.run({ type: 'mute-all', muted: true });
  assert.equal(musicView2.muted, true, 'ignored app still obeys mute-all');
  await h.run({ type: 'mute-all', muted: false });
  assert.equal(musicView2.muted, false);
  await h.run({ type: 'silence' });
  assert.equal(musicView2.muted, true, 'ignored app still obeys Silence');
  await h.run({ type: 'mute-all', muted: false });

  // Template App media_ignore refuses without template:true, propagates with template:true.
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'open-app', id: tplAlphaId });
  const tplView = h.engine.views.at(-1)!;
  tplView.emit('media-session', { title: 'Call', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, frame: 'top' });
  await h.run({ type: 'set-app-media-ignore', app: tplAlphaId, ignore: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.media_ignore, undefined, 'template app requires template:true');
  await h.run({ type: 'set-app-media-ignore', app: tplAlphaId, ignore: true, template: true });
  assert.equal(h.cfg.config.templates![0]!.apps[0]!.media_ignore, true);
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === tplAlphaId), false);

  // Companion App media_ignore excludes Companion App from MediaBar while keeping Properties look.mediaIgnore synced.
  await h.run({ type: 'companion-open', id: 'cg-side' });
  const compView = h.engine.views.at(-1)!;
  const compItemId = 'comp:sp-a:ca-side';
  compView.emit('media-session', { title: 'Side Audio', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, frame: 'top' });
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === compItemId), true);
  await h.run({ type: 'set-companion-app-media-ignore', group: 'cg-side', app: 'ca-side', ignore: true });
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === compItemId), false, 'ignored Companion App excluded from MediaBar');
  await h.run({ type: 'look', kind: 'companion-app', id: 'cg-side|ca-side' });
  assert.equal(h.browser.shellState().look!.mediaIgnore, true);
  await h.run({ type: 'set-companion-app-media-ignore', group: 'cg-side', app: 'ca-side', ignore: false });
  assert.equal(h.cfg.config.spaces[0]!.companion_groups![0]!.apps[0]!.media_ignore, undefined, 'un-ignoring omits media_ignore key');

  // M-1: crashed playing renderer (gone event + throwing engine.mediaAction) never breaks silence/media-pause-all/toggle!
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'new-tab', url: 'https://crash.alpha.test/' });
  const crashTabId = h.browser.shellState().active!.id;
  const crashView = h.engine.views.at(-1)!;
  crashView.emit('media-session', { title: 'Crashing Track', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, frame: 'top' });
  crashView.emit('audible', true);
  await h.run({ type: 'new-tab', url: 'https://healthy.alpha.test/' });
  const healthyTabId = h.browser.shellState().active!.id;
  const healthyView = h.engine.views.at(-1)!;
  healthyView.emit('media-session', { title: 'Healthy Track', artist: '', album: '', state: 'playing', actions: ['pause'], hasSession: true, frame: 'top' });
  healthyView.emit('audible', true);

  // Even BEFORE gone fires, if engine.mediaAction throws on a disposed frame, silence still mutes EVERY live view!
  const origMediaAction = h.engine.mediaAction.bind(h.engine);
  h.engine.mediaAction = (v, a, o) => {
    if (v === crashView) throw new Error('Render frame was disposed before WebFrameMain could be accessed');
    return origMediaAction(v, a, o);
  };
  await h.run({ type: 'silence' });
  assert.equal(h.browser.shellState().media.muted, true, 'silence sets global muted even when a view throws');
  assert.equal(healthyView.muted, true, 'healthy view is still muted after another view throws in silence');
  await h.run({ type: 'media-pause-all' });
  h.engine.mediaAction = origMediaAction;
  await h.run({ type: 'mute-all', muted: false });

  // When gone fires on a playing renderer, its audible/media/pin state is immediately cleared and removed from MediaBar.
  await h.run({ type: 'media-target', item: crashTabId });
  crashView.emit('gone', 'killed');
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === crashTabId), false, 'crashed renderer removed from MediaBar sources');

  // L-1: freshDocument navigation from a playing page to a silent page immediately clears audible/media state.
  healthyView.emit('navigated', { url: 'https://silent.alpha.test/', canGoBack: true, canGoForward: false }, true);
  assert.equal(h.browser.shellState().media.sources.some((s) => s.item === healthyTabId), false, 'fresh navigation clears stale playing state');

  // INFO (3): media-target on a silent tab does not hijack Solo away from a real stream.
  await h.run({ type: 'media-target', item: dingId });
  await h.run({ type: 'media-solo', on: true });
  await h.run({ type: 'media-target', item: healthyTabId });
  assert.equal(h.browser.shellState().media.target, dingId, 'media-target on silent tab ignored');
  assert.equal(dingView.muted, false, 'Solo stays on real stream');
  await h.run({ type: 'media-solo', on: false });

  await h.browser.shutdown();
});

test('Pass 3G: openApp and doResume recover dead-stick awake views and CDP resume failures cleanly', async () => {
  const config = baseConfig();
  config.spaces = [
    {
      id: 'sp-a',
      name: 'Alpha',
      color: '#5e8ff0',
      apps: [{ id: 'a-yt', name: 'YouTube', url: 'https://youtube.test/watch?v=1', mode: 'follow' }],
    },
  ];
  const h = harness({ config });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });

  const ytId = appItemId('sp-a', 'a-yt');
  await h.run({ type: 'open-app', id: ytId });
  const ytView = h.engine.views.at(-1)!;
  assert.equal(ytView.url(), 'https://youtube.test/watch?v=1');

  // Simulate a dead-stick awake view whose WebContents URL fell back to empty/about:blank (not loading, no error).
  ytView.entries = [];
  ytView.index = -1;
  assert.equal(ytView.url(), '');
  await h.run({ type: 'open-app', id: ytId });
  assert.equal(ytView.url(), 'https://youtube.test/watch?v=1', 'clicking dead-stick awake app recovers URL');

  // Simulate a frozen app whose CDP resume throws once on a live view -> stays frozen (never falsely marked awake) and retries cleanly!
  await h.run({ type: 'new-tab', url: 'https://other.test/' });
  h.advance(10 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  const origResume = h.engine.resume.bind(h.engine);
  h.engine.resume = async () => {
    throw new Error('another debugger is attached');
  };
  await h.run({ type: 'open-app', id: ytId });
  await new Promise((r) => setTimeout(r, 15));
  const stateAfterThrow = h.browser.shellState().groups.flatMap((g) => g.apps).find((a) => a.id === ytId)?.state;
  assert.equal(stateAfterThrow, 'frozen', 'live view stays frozen on CDP resume failure so retry runs');
  h.engine.resume = origResume;
  await h.run({ type: 'open-app', id: ytId });
  await new Promise((r) => setTimeout(r, 15));
  const stateAfterRetry = h.browser.shellState().groups.flatMap((g) => g.apps).find((a) => a.id === ytId)?.state;
  assert.equal(stateAfterRetry, 'awake', 'subsequent resume retry wakes the frozen view cleanly');

  // If the frozen view was destroyed while resuming, doResume recreates and reloads it cleanly.
  await h.run({ type: 'new-tab', url: 'https://other2.test/' });
  h.advance(10 * 60_000);
  h.browser.tick();
  await new Promise((r) => setTimeout(r, 15));
  h.engine.resume = async () => {
    ytView.destroyed = true;
    throw new Error('target closed');
  };
  await h.run({ type: 'open-app', id: ytId });
  await new Promise((r) => setTimeout(r, 15));
  h.engine.resume = origResume;
  const recoveredView = h.engine.views.at(-1)!;
  const stateAfterDestroy = h.browser.shellState().groups.flatMap((g) => g.apps).find((a) => a.id === ytId)?.state;
  assert.equal(stateAfterDestroy, 'awake', 'destroyed frozen view is recreated cleanly');
  assert.equal(recoveredView.url(), 'https://youtube.test/watch?v=1', 'recreated view reloads app URL');

  await h.browser.shutdown();
});

test("B4: public domains cannot use Open Anyway and saved non-private pins are pruned on restore", async () => {
  const h = harness();
  h.state.data.certificates = {
    "sp-a": {
      "portal.example.com": { fingerprint: fingerprintOf(9, 9, 9), subject: "portal", issuer: "bad", validTo: 1_900_000_000, error: "ERR_CERT_AUTHORITY_INVALID", addedAt: 1 },
      "192.168.1.1:8443": { fingerprint: fingerprintOf(1, 2, 3), subject: "fw", issuer: "fw", validTo: 1_900_000_000, error: "ERR_CERT_AUTHORITY_INVALID", addedAt: 1 },
    },
  };
  h.browser.start();
  await h.run({ type: "stage", rect: STAGE });
  assert.equal(h.state.data.certificates?.["sp-a"]?.["portal.example.com"], undefined, "non-private pin pruned on startup");
  assert.equal(h.state.data.certificates?.["sp-a"]?.["192.168.1.1:8443"]?.fingerprint, fingerprintOf(1, 2, 3), "private IP pin kept");
  assert.equal(h.engine.trusted.has("sp-a portal.example.com"), false);

  await h.run({ type: "new-tab", url: "https://start.test/" });
  const view = h.engine.shown()!;
  refuse(view, certificateProblem({ url: "https://portal.example.com/", server: "portal.example.com" }));
  const cert = h.browser.shellState().active?.certificate;
  assert.equal(cert?.canOpen, false);
  assert.match(cert?.closed ?? "", /private IP addresses and local devices/i);
  const confirmsBefore = h.confirms.length;
  await h.run({ type: "certificate-open" });
  assert.equal(h.confirms.length, confirmsBefore, "refuses to prompt or pin public domain");
  assert.equal(h.engine.trusted.has("sp-a portal.example.com"), false);
});
