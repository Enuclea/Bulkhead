import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Browser, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState, StateStore } from '../../src/browser/state.ts';
import { parseCommand, type Command } from '../../src/browser/shell-state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import { ConfigStore } from '../../src/config/store.ts';
import * as layoutOps from '../../src/core/layout.ts';
import {
  computePrivacyLockVisibleSpaceIds,
  DEFAULT_RECENT_WINDOW_MS,
  hasExactSpaceName,
  isSpaceInWorkingSet,
  isSpaceVisibleUnderPrivacyLock,
  matchesSpaceQuery,
  recentWindowMs,
} from '../../src/core/rail-groups.ts';
import type { Config } from '../../src/core/types.ts';
import { FakeEngine } from './fake-engine.ts';

const STAGE = { x: 0, y: 0, width: 1200, height: 760 };
const HOUR = 60 * 60 * 1000;

function makeBaseConfig(): Config {
  const { config, issues } = validateConfig({
    version: 1,
    templates: [
      {
        id: 'tpl-msp',
        name: 'MSP Client',
        apps: [
          { id: 'app-m365', name: 'M365', url: 'https://admin.microsoft.com/', mode: 'follow' },
          { id: 'app-portal', name: 'Tenant Portal', url: 'https://portal.{{tenant.domain}}/', mode: 'return' },
        ],
      },
      {
        id: 'tpl-custom',
        name: 'Custom Tools',
        apps: [{ id: 'app-docs', name: 'Docs', url: 'https://docs.example/', mode: 'follow' }],
      },
    ],
    agents: [{ id: 'ag-bot', name: 'Helper', color: '#7f99ef', connect: ['mcp'] }],
    rail: [
      { group: { id: 'grp-work', name: 'Work', pinned: true }, spaces: ['sp-work'] },
      {
        group: { id: 'grp-clients', name: 'Clients', search: true, recent_window: '24h', templates: ['tpl-msp'] },
        spaces: ['sp-vis-exempt', 'sp-vis-nonexempt', 'sp-quiet-exempt', 'sp-quiet-nonexempt'],
      },
      { spaces: ['sp-loose'] },
    ],
    spaces: [
      { id: 'sp-work', name: 'Enuclea', color: '#44a8e7', privacy_lock_exempt: true, apps: [] },
      { id: 'sp-vis-exempt', name: 'Alpha Care', color: '#00b8a1', privacy_lock_exempt: true, apps: [] },
      { id: 'sp-vis-nonexempt', name: 'Beta Corp', color: '#d98941', apps: [] },
      { id: 'sp-quiet-exempt', name: 'Gamma Health', color: '#5cb572', privacy_lock_exempt: true, apps: [] },
      { id: 'sp-quiet-nonexempt', name: 'Delta Labs', color: '#ab8be3', apps: [] },
      { id: 'sp-loose', name: 'Loose Space', color: '#df7a9b', templates: ['tpl-custom'], apps: [] },
    ],
  });
  assert.deepEqual(issues, []);
  return config!;
}

test('schema & ConfigStore: pinned, search, recent_window, and templates round-trip cleanly and reject invalid values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-rail-groups-'));
  try {
    const file = path.join(dir, 'bulkhead.config.yaml');
    const rawYaml = `# Keep this comment
version: 1
templates:
  - id: tpl-msp
    name: MSP Client
    apps:
      - id: app-1
        name: Portal
        url: https://portal.example/
        mode: follow
rail:
  - group:
      id: grp-core
      name: Core
      pinned: true
    spaces: [sp-a]
  - group:
      id: grp-clients
      name: Clients
      search: true
      recent_window: 12h
      templates: [tpl-msp]
    spaces: [sp-b]
spaces:
  - id: sp-a
    name: Core Space
    color: "#44a8e7"
  - id: sp-b
    name: Client B
    color: "#5cb572"
`;
    fs.writeFileSync(file, rawYaml);
    const store = new ConfigStore({ file });
    const loaded = store.load();
    assert.equal(loaded.problem, null);
    assert.deepEqual(loaded.issues, []);
    const g0 = loaded.config.rail[0]!;
    const g1 = loaded.config.rail[1]!;
    assert.ok('group' in g0 && g0.group.pinned === true);
    assert.ok('group' in g1 && g1.group.search === true && g1.group.recent_window === '12h');
    assert.deepEqual('group' in g1 ? g1.group.templates : null, ['tpl-msp']);

    // Mutate and flush, then reload and confirm fields + comments survive
    const updated = layoutOps.updateGroup(loaded.config, 'grp-core', { pinned: undefined });
    store.update(updated);
    store.flush();
    const reloaded = new ConfigStore({ file }).load();
    assert.equal(reloaded.problem, null);
    const rg0 = reloaded.config.rail[0]!;
    const rg1 = reloaded.config.rail[1]!;
    assert.ok('group' in rg0 && rg0.group.pinned === undefined);
    assert.ok('group' in rg1 && rg1.group.search === true && rg1.group.recent_window === '12h');
    assert.deepEqual('group' in rg1 ? rg1.group.templates : null, ['tpl-msp']);
    assert.ok(fs.readFileSync(file, 'utf8').includes('# Keep this comment'));

    // Invalid field types fail validation loudly
    const bad = validateConfig({
      version: 1,
      rail: [
        {
          group: { id: 'grp-bad', name: 'Bad', pinned: 'yes', search: 1, recent_window: '0m', templates: 'tpl-msp' },
          spaces: [],
        },
      ],
      spaces: [],
    });
    assert.equal(bad.config, null);
    const paths = bad.issues.filter((i) => i.level === 'error').map((i) => i.path);
    assert.ok(paths.includes('rail[0].group.pinned'));
    assert.ok(paths.includes('rail[0].group.search'));
    assert.ok(paths.includes('rail[0].group.recent_window'));
    assert.ok(paths.includes('rail[0].group.templates'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rail-groups pure logic: 24h TTL expiry, working set triggers, query matching, and Privacy Lock visibility', () => {
  const now = 1_800_000_000_000;
  assert.equal(recentWindowMs(undefined), DEFAULT_RECENT_WINDOW_MS);
  assert.equal(recentWindowMs('12h'), 12 * HOUR);
  assert.equal(recentWindowMs('7d'), 7 * 24 * HOUR);
  assert.equal(recentWindowMs('bogus'), DEFAULT_RECENT_WINDOW_MS);

  // Exact boundary: 24h - 1ms is recent; exactly 24h is expired
  assert.equal(isSpaceInWorkingSet({ active: false, lent: false, audible: false, lastUsedAt: now - (24 * HOUR - 1), now, windowMs: 24 * HOUR }), true);
  assert.equal(isSpaceInWorkingSet({ active: false, lent: false, audible: false, lastUsedAt: now - 24 * HOUR, now, windowMs: 24 * HOUR }), false);
  assert.equal(isSpaceInWorkingSet({ active: false, lent: false, audible: false, lastUsedAt: undefined, now, windowMs: 24 * HOUR }), false);

  // Active, lent, and audible always keep a Space in the working set even when lastUsedAt is stale
  assert.equal(isSpaceInWorkingSet({ active: true, lent: false, audible: false, lastUsedAt: now - 72 * HOUR, now, windowMs: 24 * HOUR }), true);
  assert.equal(isSpaceInWorkingSet({ active: false, lent: true, audible: false, lastUsedAt: now - 72 * HOUR, now, windowMs: 24 * HOUR }), true);
  assert.equal(isSpaceInWorkingSet({ active: false, lent: false, audible: true, lastUsedAt: now - 72 * HOUR, now, windowMs: 24 * HOUR }), true);

  // Substring matching on name and abbreviation
  assert.equal(matchesSpaceQuery({ name: 'Acme Dental', abbr: 'AD' }, 'dent'), true);
  assert.equal(matchesSpaceQuery({ name: 'Acme Dental', abbr: 'AD' }, 'ad'), true);
  assert.equal(matchesSpaceQuery({ name: 'Acme Dental', abbr: 'AD' }, 'xyz'), false);
  assert.equal(hasExactSpaceName([{ name: 'Acme Dental' }], '  acme dental '), true);
  assert.equal(hasExactSpaceName([{ name: 'Acme Dental' }], 'acme'), false);

  // Privacy Lock visibility snapshot: only working-set spaces in search groups qualify
  const cfg = makeBaseConfig();
  const visibleAtLock = computePrivacyLockVisibleSpaceIds(cfg, {
    activeSpaceId: 'sp-work',
    spaceLastUsedAt: {
      'sp-vis-exempt': now - 2 * HOUR,
      'sp-vis-nonexempt': now - 3 * HOUR,
      'sp-quiet-exempt': now - 48 * HOUR,
      'sp-quiet-nonexempt': now - 48 * HOUR,
    },
    lentSpaceIds: new Set(),
    audibleSpaceIds: new Set(),
    now,
  });
  assert.equal(visibleAtLock.has('sp-work'), true);
  assert.equal(visibleAtLock.has('sp-vis-exempt'), true);
  assert.equal(visibleAtLock.has('sp-vis-nonexempt'), true);
  assert.equal(visibleAtLock.has('sp-quiet-exempt'), false);
  assert.equal(visibleAtLock.has('sp-quiet-nonexempt'), false);

  // Combined strict Privacy Lock predicate: BOTH already visible AND exempt/kept
  assert.equal(isSpaceVisibleUnderPrivacyLock({ spaceId: 'sp-vis-exempt', privacyLockExempt: true, keptSpaceId: null, visibleAtLock }), true);
  assert.equal(isSpaceVisibleUnderPrivacyLock({ spaceId: 'sp-vis-nonexempt', privacyLockExempt: false, keptSpaceId: null, visibleAtLock }), false);
  assert.equal(isSpaceVisibleUnderPrivacyLock({ spaceId: 'sp-quiet-exempt', privacyLockExempt: true, keptSpaceId: null, visibleAtLock }), false);
  assert.equal(isSpaceVisibleUnderPrivacyLock({ spaceId: 'sp-quiet-nonexempt', privacyLockExempt: false, keptSpaceId: null, visibleAtLock }), false);
});

test('layoutOps: additive group template inheritance on create and move, never stripping on move out', () => {
  const cfg = makeBaseConfig();

  // Creating a Space inside grp-clients automatically inherits tpl-msp
  const withCreated = layoutOps.addSpace(cfg, { id: 'sp-new', name: 'New Client', color: '#44a8e7', apps: [] }, { group: 'grp-clients' });
  assert.deepEqual(layoutOps.spaceById(withCreated, 'sp-new')?.templates, ['tpl-msp']);

  // Moving sp-loose (which already has tpl-custom) INTO grp-clients additively attaches tpl-msp
  const movedIn = layoutOps.moveSpace(withCreated, 'sp-loose', { group: 'grp-clients' });
  assert.deepEqual(layoutOps.spaceById(movedIn, 'sp-loose')?.templates, ['tpl-custom', 'tpl-msp']);

  // Moving sp-loose OUT of grp-clients keeps both templates intact
  const movedOut = layoutOps.moveSpace(movedIn, 'sp-loose', { end: true });
  assert.deepEqual(layoutOps.spaceById(movedOut, 'sp-loose')?.templates, ['tpl-custom', 'tpl-msp']);

  // Moving before a space inside grp-clients also additively inherits
  const movedBefore = layoutOps.moveSpace(cfg, 'sp-loose', { before: 'sp-vis-exempt' });
  assert.deepEqual(layoutOps.spaceById(movedBefore, 'sp-loose')?.templates, ['tpl-custom', 'tpl-msp']);

  // setGroupTemplate toggles group templates cleanly, and removeTemplate prunes group.templates
  const withTwo = layoutOps.setGroupTemplate(cfg, 'grp-clients', 'tpl-custom', true);
  const gTwo = withTwo.rail.find((e) => 'group' in e && e.group.id === 'grp-clients');
  assert.ok(gTwo && 'group' in gTwo);
  assert.deepEqual(gTwo.group.templates, ['tpl-msp', 'tpl-custom']);

  const pruned = layoutOps.removeTemplate(withTwo, 'tpl-msp');
  const gPruned = pruned.rail.find((e) => 'group' in e && e.group.id === 'grp-clients');
  assert.ok(gPruned && 'group' in gPruned);
  assert.deepEqual(gPruned.group.templates, ['tpl-custom']);
});

test('Browser runtime state: spaceLastUsedAt updates on use without YAML churn, expires after 24h, and enforces strict Privacy Lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-browser-rg-'));
  try {
    let now = 1_800_000_000_000;
    const engine = new FakeEngine();
    let current = makeBaseConfig();
    let configUpdates = 0;
    const config: ConfigPort = {
      get config() {
        return current;
      },
      blockedBy: null,
      update(next) {
        configUpdates += 1;
        current = next;
      },
      replaceBrokenFile() {},
    };
    const stateFile = path.join(dir, 'state.json');
    const stateStore = new StateStore({ file: stateFile });
    stateStore.data = {
      ...emptyState(),
      spaceLastUsedAt: {
        'sp-vis-exempt': now - 2 * HOUR,
        'sp-vis-nonexempt': now - 3 * HOUR,
        'sp-quiet-exempt': now - 48 * HOUR,
        'sp-quiet-nonexempt': now - 48 * HOUR,
      },
    };
    const state: StatePort = {
      get data() {
        return stateStore.data;
      },
      touch: () => stateStore.touch(),
      flush: () => stateStore.flush(),
    };
    const browser = new Browser({
      engine,
      config,
      state,
      now: () => now,
      build: { version: '0.2.0', commit: 'test', builtAt: '2026-12-10T00:00:00Z', channel: 'test' },
      log: () => {},
      extensions: { resolve: async () => null },
      ui: {
        confirm: async () => true,
        contextMenu() {},
        lockOnePassword: async () => ({ status: 'locked', detail: '1Password locked' }),
        authenticateUnlock: async () => true,
      },
    });
    const run = async (raw: Command) => {
      const cmd = parseCommand(raw);
      assert.ok(cmd, `invalid command: ${JSON.stringify(raw)}`);
      await browser.dispatch(cmd);
    };

    await browser.start();
    await run({ type: 'stage', rect: STAGE });

    // 1. Initial idle working set in grp-clients: only the 2 recent spaces
    const grpBefore = () => {
      const g = browser.shellState().rail.find((r) => r.kind === 'group' && r.id === 'grp-clients');
      return g && g.kind === 'group' ? g : null;
    };
    assert.deepEqual(
      grpBefore()!.spaces.filter((s) => s.inWorkingSet).map((s) => s.id),
      ['sp-vis-exempt', 'sp-vis-nonexempt'],
    );
    assert.equal(configUpdates, 0);

    // 2. Selecting a quiet Space refreshes its 24h timestamp in state.json with ZERO config updates!
    await run({ type: 'select-space', id: 'sp-quiet-nonexempt' });
    await run({ type: 'select-space', id: 'sp-work' });
    assert.equal(configUpdates, 0, 'switching spaces must never rewrite bulkhead.config.yaml');
    assert.equal(stateStore.data.spaceLastUsedAt?.['sp-quiet-nonexempt'], now);
    assert.deepEqual(
      grpBefore()!.spaces.filter((s) => s.inWorkingSet).map((s) => s.id),
      ['sp-vis-exempt', 'sp-vis-nonexempt', 'sp-quiet-nonexempt'],
    );

    // Verify state.json persistence across reload
    stateStore.flush();
    const reloadedState = new StateStore({ file: stateFile }).load();
    assert.equal(reloadedState.spaceLastUsedAt?.['sp-quiet-nonexempt'], now);

    // 3. Advancing clock by 25 hours expires sp-vis-nonexempt & sp-quiet-nonexempt; re-selecting sp-vis-exempt refreshes it
    now += 25 * HOUR;
    assert.deepEqual(grpBefore()!.spaces.filter((s) => s.inWorkingSet).map((s) => s.id), []);
    await run({ type: 'select-space', id: 'sp-vis-exempt' });
    await run({ type: 'select-space', id: 'sp-vis-nonexempt' });
    await run({ type: 'select-space', id: 'sp-work' });
    assert.equal(configUpdates, 0);
    assert.deepEqual(
      grpBefore()!.spaces.filter((s) => s.inWorkingSet).map((s) => s.id),
      ['sp-vis-exempt', 'sp-vis-nonexempt'],
    );

    // 4. Strict Privacy Lock: ONLY sp-vis-exempt (BOTH in working set AND exempt) remains in grp-clients!
    // sp-quiet-exempt is exempt BUT NOT in working set -> MUST be hidden and inaccessible!
    await run({ type: 'privacy-lock', keepCurrent: false });
    assert.equal(browser.isSpaceAllowed('sp-work'), true);
    assert.equal(browser.isSpaceAllowed('sp-vis-exempt'), true);
    assert.equal(browser.isSpaceAllowed('sp-vis-nonexempt'), false);
    assert.equal(browser.isSpaceAllowed('sp-quiet-exempt'), false, 'quiet exempt space must be hidden under Privacy Lock');
    assert.equal(browser.isSpaceAllowed('sp-quiet-nonexempt'), false);
    assert.deepEqual(grpBefore()!.spaces.map((s) => s.id), ['sp-vis-exempt']);

    // Selecting sp-quiet-exempt or mutating groups while locked is refused
    await run({ type: 'select-space', id: 'sp-quiet-exempt' });
    assert.equal(browser.activeSpaceId(), 'sp-work');
    const updatesBeforeLockMutations = configUpdates;
    await run({ type: 'set-group-pinned', id: 'grp-clients', pinned: true });
    await run({ type: 'set-group-search', id: 'grp-clients', search: false });
    await run({ type: 'set-group-template', id: 'grp-clients', template: 'tpl-custom', on: true });
    await run({ type: 'add-space', name: 'Blocked Client', group: 'grp-clients' });
    assert.equal(configUpdates, updatesBeforeLockMutations);

    // 5. Unlocking restores full access
    await run({ type: 'privacy-unlock' });
    assert.equal(browser.isSpaceAllowed('sp-quiet-exempt'), true);
    assert.equal(grpBefore()!.spaces.length, 4);

    // 6. Creating a space in grp-clients hydrates tpl-msp automatically and updates spaceLastUsedAt
    await run({ type: 'add-space', name: 'Acme Dental', group: 'grp-clients' });
    const createdId = browser.activeSpaceId()!;
    const createdDef = layoutOps.spaceById(current, createdId)!;
    assert.equal(createdDef.name, 'Acme Dental');
    assert.deepEqual(createdDef.templates, ['tpl-msp']);
    assert.equal(stateStore.data.spaceLastUsedAt?.[createdId], now);
    const tplGroup = browser.shellState().groups.find((g) => g.kind === 'template' && g.id === 'tpl-msp');
    assert.ok(tplGroup, 'template group should be immediately hydrated on the new space app bar');
    assert.equal(tplGroup.apps.length, 2);
    assert.equal(tplGroup.apps.find((a) => a.name === 'Tenant Portal')?.needs, 'tenant.domain');

    // 7. Group pin / search / template commands update config cleanly
    await run({ type: 'set-group-pinned', id: 'grp-work', pinned: false });
    const gWork = browser.shellState().rail.find((r) => r.kind === 'group' && r.id === 'grp-work');
    assert.ok(gWork && gWork.kind === 'group' && gWork.pinned === false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
