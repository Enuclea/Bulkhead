// Unit tests for Close Tabs to the Right & Close All Tabs:
// command validation, closeable counts, active-tab fallback, lent-tab/App/Companion preservation,
// Reopen Closed Tab integration, and Privacy Lock enforcement.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Browser, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState } from '../../src/browser/state.ts';
import { parseCommand } from '../../src/browser/shell-state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import type { Config } from '../../src/core/types.ts';
import { FakeEngine } from './fake-engine.ts';

const STAGE = { x: 0, y: 0, width: 1200, height: 760 };

function makeConfig(): Config {
  const { config, issues } = validateConfig({
    version: 1,
    agents: [{ id: 'ag-bot', name: 'Helper', color: '#7f99ef', connect: ['mcp'] }],
    rail: [{ spaces: ['sp-work', 'sp-hidden'] }],
    spaces: [
      {
        id: 'sp-work',
        name: 'Work',
        color: '#44a8e7',
        privacy_lock_exempt: true,
        apps: [
          { id: 'app-mail', name: 'Mail', url: 'https://mail.example/', mode: 'follow' },
        ],
        companion_groups: [
          {
            id: 'cg-tools',
            name: 'Tools',
            apps: [{ id: 'capp-notes', name: 'Notes', url: 'https://notes.example/', mode: 'follow' }],
          },
        ],
      },
      {
        id: 'sp-hidden',
        name: 'Hidden Space',
        color: '#5cb572',
        apps: [],
      },
    ],
  });
  assert.deepEqual(issues, []);
  return config!;
}

function makeHarness() {
  const engine = new FakeEngine();
  let current = makeConfig();
  const config: ConfigPort = {
    get config() {
      return current;
    },
    blockedBy: null,
    update(next) {
      current = next;
    },
    replaceBrokenFile() {},
  };
  const data = emptyState();
  const state: StatePort = { data, touch() {}, flush() {} };
  const browser = new Browser({
    engine,
    config,
    state,
    build: { version: '0.2.0', commit: 'test', builtAt: '2026-12-11T00:00:00Z', channel: 'test' },
    log: () => {},
    extensions: { resolve: async () => null },
    ui: {
      confirm: async () => true,
      contextMenu: () => {},
      copyImage: () => {},
      reveal: () => {},
      open: () => {},
      pickIcon: async () => null,
      resolveIcon: () => null,
      lockOnePassword: async () => ({ status: 'none', detail: '' }),
      authenticateUnlock: async () => true,
    },
  });
  browser.start();
  void browser.dispatch({ type: 'stage', rect: STAGE });
  return { browser, engine };
}

test('parseCommand validates close-tabs-right and close-all-tabs strictly', () => {
  assert.deepEqual(parseCommand({ type: 'close-tabs-right', id: 't-1' }), { type: 'close-tabs-right', id: 't-1' });
  assert.equal(parseCommand({ type: 'close-tabs-right' }), null);
  assert.equal(parseCommand({ type: 'close-tabs-right', id: 123 }), null);

  assert.deepEqual(parseCommand({ type: 'close-all-tabs' }), { type: 'close-all-tabs' });
  assert.deepEqual(parseCommand({ type: 'close-all-tabs', id: 't-1' }), { type: 'close-all-tabs', id: 't-1' });
  assert.deepEqual(parseCommand({ type: 'close-all-tabs', space: 'sp-work' }), { type: 'close-all-tabs', space: 'sp-work' });
  assert.equal(parseCommand({ type: 'close-all-tabs', id: 42 }), null);
});

test('close-tabs-right closes only un-lent tabs strictly to the right, preserves Apps/Companion/lent tabs, and supports Reopen Closed Tab', async () => {
  const { browser } = makeHarness();

  // Open an App and Companion panel alongside 4 regular tabs
  await browser.dispatch({ type: 'open-app', id: 'app-mail' });
  await browser.dispatch({ type: 'companion-open', id: 'cg-tools' });
  await browser.dispatch({ type: 'new-tab', url: 'https://one.example/' });
  await browser.dispatch({ type: 'new-tab', url: 'https://two.example/' });
  await browser.dispatch({ type: 'new-tab', url: 'https://three.example/' });
  await browser.dispatch({ type: 'new-tab', url: 'https://four.example/' });

  const tabs0 = browser.shellState().tabs.map((t) => t.id);
  assert.equal(tabs0.length, 4);
  const [t1, t2, t3, t4] = tabs0 as [string, string, string, string];

  // Lend t3 to an agent so it must NOT be closed or counted as closeable
  await browser.dispatch({ type: 'warp', what: 'tab', id: t3, agent: 'ag-bot', mode: 'read_only', sites: 'three.example' });
  assert.equal(browser.info(t3)?.lent, true);

  // Closeable counts respect lent tab t3
  assert.equal(browser.closeableTabsRightCount(t1), 2, 't2 and t4 are closeable right of t1 (t3 is lent)');
  assert.equal(browser.closeableTabsRightCount(t2), 1, 'only t4 is closeable right of t2 (t3 is lent)');
  assert.equal(browser.closeableTabsRightCount(t4), 0, 'rightmost tab has 0 closeable tabs to the right');
  assert.equal(browser.closeableTabsCount('sp-work'), 3, 't1, t2, t4 are closeable (t3 is lent)');

  // Focus t4 (right of anchor t2), then close tabs to the right of t2 -> t4 closes, t3 stays lent, active falls back to t2
  await browser.dispatch({ type: 'select-item', id: t4 });
  assert.equal(browser.shellState().active?.id, t4);

  await browser.dispatch({ type: 'close-tabs-right', id: t2 });
  const afterRight = browser.shellState();
  assert.deepEqual(
    afterRight.tabs.map((t) => t.id),
    [t1, t2, t3],
    't4 closed; t1, t2, and lent t3 remain',
  );
  assert.equal(afterRight.active?.id, t2, 'active fell back to anchor tab t2');
  assert.equal(browser.info(t3)?.lent, true, 'lent tab t3 stayed lent');
  assert.equal(afterRight.groups.flatMap((g) => g.apps).find((a) => a.id === 'app-mail')?.state !== 'blank', true, 'Space App remained open');
  assert.equal(afterRight.companion?.groupId, 'cg-tools', 'Companion remained open');
  assert.ok(afterRight.closed >= 1, 'closed tab recorded for Reopen Closed Tab');

  // Reopen closed tab restores four.example
  await browser.dispatch({ type: 'reopen-closed' });
  assert.equal(browser.shellState().active?.url, 'https://four.example/');

  // Keep active tab if active was to the left of anchor: select t1, close right of t2 -> active stays t1
  await browser.dispatch({ type: 'select-item', id: t1 });
  await browser.dispatch({ type: 'close-tabs-right', id: t2 });
  assert.equal(browser.shellState().active?.id, t1, 'active left of anchor stays active');
});

test('close-all-tabs closes all un-lent regular tabs, leaves Apps/Companion/lent tabs intact, and falls back to empty state', async () => {
  const { browser } = makeHarness();

  await browser.dispatch({ type: 'open-app', id: 'app-mail' });
  await browser.dispatch({ type: 'companion-open', id: 'cg-tools' });
  await browser.dispatch({ type: 'new-tab', url: 'https://a.example/' });
  await browser.dispatch({ type: 'new-tab', url: 'https://b.example/' });
  await browser.dispatch({ type: 'new-tab', url: 'https://c.example/' });

  const [ta, tb, tc] = browser.shellState().tabs.map((t) => t.id) as [string, string, string];
  await browser.dispatch({ type: 'warp', what: 'tab', id: tb, agent: 'ag-bot', mode: 'read_only', sites: 'b.example' });
  await browser.dispatch({ type: 'select-item', id: ta });

  await browser.dispatch({ type: 'close-all-tabs', id: tc });
  const after = browser.shellState();
  assert.deepEqual(after.tabs.map((t) => t.id), [tb], 'only lent tab tb remains in tab strip');
  assert.equal(browser.info(tb)?.lent, true, 'lent tab remains lent');
  assert.equal(after.active, null, 'active falls back cleanly to Space empty/new-tab state');
  assert.equal(after.companion?.groupId, 'cg-tools', 'Companion panel untouched');
  assert.equal(after.groups.flatMap((g) => g.apps).find((a) => a.id === 'app-mail')?.state !== 'blank', true, 'Space App untouched');
  assert.ok(after.closed >= 2, 'closed tabs recorded for Reopen Closed Tab');

  await browser.dispatch({ type: 'reopen-closed' });
  assert.ok(['https://a.example/', 'https://c.example/'].includes(browser.shellState().active?.url ?? ''));
});

test('Privacy Lock blocks close-tabs-right and close-all-tabs on hidden Spaces', async () => {
  const { browser } = makeHarness();

  await browser.dispatch({ type: 'select-space', id: 'sp-hidden' });
  await browser.dispatch({ type: 'new-tab', url: 'https://secret-1.example/' });
  await browser.dispatch({ type: 'new-tab', url: 'https://secret-2.example/' });
  const [h1, h2] = browser.shellState().tabs.map((t) => t.id) as [string, string];

  await browser.dispatch({ type: 'privacy-lock', keepCurrent: false });
  assert.equal(browser.closeableTabsRightCount(h1), 0);
  assert.equal(browser.closeableTabsCount('sp-hidden'), 0);

  await browser.dispatch({ type: 'close-tabs-right', id: h1 });
  await browser.dispatch({ type: 'close-all-tabs', id: h1 });
  await browser.dispatch({ type: 'close-all-tabs', space: 'sp-hidden' });

  await browser.dispatch({ type: 'privacy-unlock' });
  await browser.dispatch({ type: 'select-space', id: 'sp-hidden' });
  assert.deepEqual(browser.shellState().tabs.map((t) => t.id), [h1, h2], 'hidden Space tabs untouched while locked');
});
