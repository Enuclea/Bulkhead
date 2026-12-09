import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Browser, appItemId, sideKey, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState } from '../../src/browser/state.ts';
import { parseCommand, type Command, type OnePasswordLockStatus } from '../../src/browser/shell-state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import type { Config } from '../../src/core/types.ts';
import { FakeEngine, type FakeView } from './fake-engine.ts';

const STAGE = { x: 0, y: 0, width: 1200, height: 760 };

function makeConfig(opts: { exemptSpaces?: string[] } = {}): Config {
  const exempt = new Set(opts.exemptSpaces ?? []);
  const { config, issues } = validateConfig({
    version: 1,
    extensions: [{ id: 'ext-1p', name: '1Password', mode: 'carry_along', path: '/ext/1p' }],
    agents: [{ id: 'ag-bot', name: 'Helper', color: '#7f99ef', connect: ['mcp'] }],
    rail: [
      { group: { id: 'grp-internal', name: 'Internal' }, spaces: ['sp-ops'] },
      { separator: 'sep-1' },
      { group: { id: 'grp-clients', name: 'SecretClients' }, spaces: ['sp-contoso', 'sp-fabrikam'] },
    ],
    spaces: [
      {
        id: 'sp-ops',
        name: 'Internal Ops',
        color: '#44a8e7',
        privacy_lock_exempt: exempt.has('sp-ops') ? true : undefined,
        apps: [{ id: 'app-tickets', name: 'Tickets', url: 'https://tickets.example/', mode: 'follow', count: true }],
        companion_groups: [
          { id: 'cg-ops', name: 'Ops Notes', apps: [{ id: 'app-notes', name: 'Notes', url: 'https://notes.example/', mode: 'follow' }] },
          { id: 'cg-ops-incog', name: 'Ops Scratch', incognito: true, apps: [{ id: 'app-oscratch', name: 'OScratch', url: 'https://scratch.ops.example/', mode: 'follow' }] },
        ],
      },
      {
        id: 'sp-contoso',
        name: 'Contoso Secret',
        color: '#00b8a1',
        privacy_lock_exempt: exempt.has('sp-contoso') ? true : undefined,
        apps: [{ id: 'app-portal', name: 'Contoso Portal', url: 'https://portal.contoso.example/', mode: 'follow', count: true }],
        companion_groups: [
          { id: 'cg-contoso', name: 'Contoso Panel', apps: [{ id: 'app-cpanel', name: 'CPanel', url: 'https://panel.contoso.example/', mode: 'follow' }] },
          { id: 'cg-contoso-incog', name: 'Contoso Scratch', incognito: true, apps: [{ id: 'app-cscratch', name: 'CScratch', url: 'https://scratch.contoso.example/', mode: 'follow' }] },
        ],
      },
      {
        id: 'sp-fabrikam',
        name: 'Fabrikam Private',
        color: '#d98941',
        privacy_lock_exempt: exempt.has('sp-fabrikam') ? true : undefined,
        apps: [{ id: 'app-admin', name: 'Fabrikam Admin', url: 'https://admin.fabrikam.example/', mode: 'follow', count: true }],
      },
    ],
  });
  assert.deepEqual(issues, []);
  return config!;
}

function makeHarness(opts: {
  exemptSpaces?: string[];
  lockOnePassword?: () => Promise<{ status: OnePasswordLockStatus; detail: string }>;
  authenticateUnlock?: () => Promise<boolean>;
} = {}) {
  const engine = new FakeEngine();
  let current = makeConfig({ exemptSpaces: opts.exemptSpaces });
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
  const state: StatePort = { data: emptyState(), touch() {}, flush() {} };
  let authCalls = 0;
  let opCalls = 0;
  let authResult = true;
  const browser = new Browser({
    engine,
    config,
    state,
    extensions: { resolve: async (def) => def.path ?? null },
    ui: {
      confirm: async () => authResult,
      contextMenu() {},
      lockOnePassword: async () => {
        opCalls += 1;
        return opts.lockOnePassword ? opts.lockOnePassword() : { status: 'locked', detail: '1Password locked' };
      },
      authenticateUnlock: async () => {
        authCalls += 1;
        return opts.authenticateUnlock ? opts.authenticateUnlock() : authResult;
      },
    },
    build: { version: '0.1.2', commit: 'test', builtAt: '2026-12-09T00:00:00.000Z', channel: 'test' },
    log() {},
  });
  return {
    engine,
    browser,
    get config() {
      return current;
    },
    get authCalls() {
      return authCalls;
    },
    get opCalls() {
      return opCalls;
    },
    setAuthResult(v: boolean) {
      authResult = v;
    },
    run: (cmd: Command) => browser.dispatch(cmd),
  };
}

test('schema validates privacy_lock_exempt boolean and parseCommand accepts Privacy Lock commands', () => {
  const bad = validateConfig({
    version: 1,
    rail: [{ spaces: ['sp-a'] }],
    spaces: [{ id: 'sp-a', name: 'Alpha', color: '#44a8e7', privacy_lock_exempt: 'yes' }],
  });
  assert.ok(bad.issues.some((i) => i.path === 'spaces[0].privacy_lock_exempt' && i.level === 'error'));

  assert.deepEqual(parseCommand({ type: 'privacy-lock', keepCurrent: true }), { type: 'privacy-lock', keepCurrent: true });
  assert.deepEqual(parseCommand({ type: 'privacy-lock' }), { type: 'privacy-lock' });
  assert.deepEqual(parseCommand({ type: 'privacy-unlock' }), { type: 'privacy-unlock' });
  assert.deepEqual(parseCommand({ type: 'set-space-privacy-exempt', id: 'sp-ops', exempt: true }), { type: 'set-space-privacy-exempt', id: 'sp-ops', exempt: true });
  assert.equal(parseCommand({ type: 'set-space-privacy-exempt', id: 'sp-ops', exempt: 'true' }), null);
});

test('Privacy Lock conceals every non-exempt Space name, group, tab, count, media, download, companion, and switcher entry', async () => {
  const h = makeHarness({ exemptSpaces: ['sp-ops'] });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });

  // Populate data across Contoso Secret and Fabrikam Private so every UI surface has sensitive data.
  await h.run({ type: 'select-space', id: 'sp-contoso' });
  await h.run({ type: 'new-tab', url: 'https://billing.contoso.example/invoice' });
  const contosoView = h.engine.views[h.engine.views.length - 1]!;
  contosoView.emit('title', 'Contoso Confidential Invoice');
  contosoView.emit('audible', true);
  await h.run({ type: 'open-app', id: appItemId('sp-contoso', 'app-portal') });
  const portalView = h.engine.views[h.engine.views.length - 1]!;
  portalView.emit('title', '(7) Contoso Portal');
  h.engine.download(contosoView, 'sp-contoso', 'https://billing.contoso.example/report.pdf', 'contoso-report.pdf', 100);
  await h.run({ type: 'companion-open', id: 'cg-contoso' });
  await h.run({ type: 'select-space', id: 'sp-fabrikam' });
  await h.run({ type: 'new-tab', url: 'https://secret.fabrikam.example/' });
  const fabrikamView = h.engine.views[h.engine.views.length - 1]!;
  fabrikamView.emit('title', 'Fabrikam Merger Plan');
  await h.run({ type: 'close-item' }); // puts a Fabrikam tab in closed-tabs stack

  // Switch back to Contoso Secret (non-exempt) and engage standard Privacy Lock.
  await h.run({ type: 'select-space', id: 'sp-contoso' });
  await h.run({ type: 'privacy-lock' });

  const s = h.browser.shellState();
  assert.ok(s.privacyLock?.active);
  assert.equal(s.privacyLock?.hiddenCount, 2);
  assert.equal(s.privacyLock?.onePassword, 'locked');
  assert.equal(s.privacyLock?.onePasswordDetail, '1Password locked');
  assert.equal(h.engine.popupsClosed, 1);

  // Auto-switched off non-exempt Contoso Secret onto exempt Internal Ops.
  assert.equal(s.space?.id, 'sp-ops');
  // Contoso views are detached (bounds null) without being destroyed or reloaded!
  assert.equal(contosoView.bounds, null);
  assert.equal(contosoView.destroyed, false);
  assert.equal(portalView.bounds, null);
  assert.equal(portalView.destroyed, false);

  // Open Quick Switcher while locked and serialize the ENTIRE ShellState: zero leaks allowed!
  await h.run({ type: 'switcher', open: true });
  const serialized = JSON.stringify(h.browser.shellState());
  for (const forbidden of ['Contoso', 'Fabrikam', 'SecretClients', 'contoso-report.pdf', 'Confidential Invoice', 'Merger Plan']) {
    assert.ok(!serialized.includes(forbidden), `ShellState leaked "${forbidden}" while Privacy Lock was active`);
  }
  assert.equal(h.browser.downloadsList().length, 0);
  assert.equal(h.browser.shellState().closed, 0);
});

test('Privacy Lock blocks all navigation, shortcuts, settings tampering, and extension tab requests targeting locked Spaces', async () => {
  const h = makeHarness({ exemptSpaces: ['sp-ops'] });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'select-space', id: 'sp-contoso' });
  await h.run({ type: 'new-tab', url: 'https://contoso.example/' });
  const contosoTabId = h.browser.shellState().tabs[0]!.id;

  await h.run({ type: 'privacy-lock' });
  assert.equal(h.browser.shellState().space?.id, 'sp-ops');

  // Every attempt to jump into or mutate a locked space is silently blocked.
  await h.run({ type: 'select-space', id: 'sp-contoso' });
  assert.equal(h.browser.shellState().space?.id, 'sp-ops');
  await h.run({ type: 'cycle-space', delta: 1 });
  assert.equal(h.browser.shellState().space?.id, 'sp-ops');
  await h.run({ type: 'select-item', id: contosoTabId });
  assert.equal(h.browser.shellState().space?.id, 'sp-ops');
  await h.run({ type: 'open-app', id: appItemId('sp-contoso', 'app-portal') });
  assert.equal(h.browser.shellState().space?.id, 'sp-ops');
  await h.run({ type: 'open-count', space: 'sp-contoso', app: 'app-portal' });
  assert.equal(h.browser.shellState().space?.id, 'sp-ops');
  await h.run({ type: 'look', kind: 'space', id: 'sp-contoso' });
  assert.equal(h.browser.shellState().look, null);
  await h.run({ type: 'companion-open', id: 'cg-contoso' });
  assert.equal(h.browser.shellState().companion, null);

  // Cannot flip a locked Space to exempt while Privacy Lock is engaged!
  await h.run({ type: 'set-space-privacy-exempt', id: 'sp-contoso', exempt: true });
  assert.equal(h.config.spaces.find((x) => x.id === 'sp-contoso')?.privacy_lock_exempt, undefined);

  // Cannot widen lock by calling privacy-lock keepCurrent while already locked.
  await h.run({ type: 'privacy-lock', keepCurrent: true });
  assert.equal(h.browser.shellState().privacyLock?.hiddenCount, 2);

  // Extensions inside a locked Space cannot pop tabs while locked.
  const extTab = await h.engine.extensionOpenTab('sp-contoso', 'id-of-/ext/1p', 'https://contoso.example/popup', true);
  assert.equal(extTab, null);

  // Engine-level space concealment is set for every locked Space and not for exempt Spaces.
  assert.equal(h.engine.hiddenSpaces.has('sp-contoso'), true);
  assert.equal(h.engine.hiddenSpaces.has('sp-fabrikam'), true);
  assert.equal(h.engine.hiddenSpaces.has('sp-ops'), false);

  // Config-mutating commands targeting locked Spaces or global layout are strictly refused.
  const configBefore = JSON.stringify(h.config);
  const contosoAppId = appItemId('sp-contoso', 'app-portal');
  await h.run({ type: 'rename-app', id: contosoAppId, name: 'Hacked Name' });
  await h.run({ type: 'set-app-url', id: contosoAppId, url: 'https://evil.example/' });
  await h.run({ type: 'remove-app', id: contosoAppId });
  await h.run({ type: 'promote-tab', id: contosoTabId, name: 'Leaked Tab' });
  await h.run({ type: 'extension-toggle', id: 'ext-1p', space: 'sp-contoso', on: false });
  await h.run({ type: 'extension-mode', id: 'ext-1p', mode: 'space_local' });
  await h.run({ type: 'duplicate-tab', id: contosoTabId });
  await h.run({ type: 'set-count', app: contosoAppId, on: false });
  await h.run({ type: 'set-app-media-ignore', app: contosoAppId, ignore: true });
  await h.run({ type: 'rename-group', id: 'grp-clients', name: 'Renamed' });
  await h.run({ type: 'remove-group', id: 'grp-clients' });
  await h.run({ type: 'add-separator' });
  await h.run({ type: 'rename-companion-group', id: 'cg-contoso', name: 'Renamed Panel' });
  assert.equal(JSON.stringify(h.config), configBefore, 'locked Space config must remain byte-identical');

  // Unlocking clears engine-level space concealment.
  await h.run({ type: 'privacy-unlock' });
  assert.equal(h.engine.hiddenSpaces.size, 0);
});

test('Privacy Lock with zero exempt Spaces shows neutral lock screen and supports Keep Current Space', async () => {
  const h = makeHarness({ exemptSpaces: [] });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });
  await h.run({ type: 'select-space', id: 'sp-contoso' });
  await h.run({ type: 'new-tab', url: 'https://contoso.example/work' });
  const contosoView = h.engine.views[h.engine.views.length - 1]!;

  // Standard lock with zero exempt Spaces -> neutral lock screen (space === null).
  await h.run({ type: 'privacy-lock', keepCurrent: false });
  let s = h.browser.shellState();
  assert.equal(s.space, null);
  assert.equal(s.privacyLock?.hiddenCount, 3);
  assert.equal(s.rail.length, 0);
  assert.equal(contosoView.bounds, null);

  // Unlock restores Contoso Secret + its live view WITHOUT reloading.
  await h.run({ type: 'privacy-unlock' });
  s = h.browser.shellState();
  assert.equal(s.privacyLock, null);
  assert.equal(s.space?.id, 'sp-contoso');
  assert.deepEqual(contosoView.bounds, STAGE);
  assert.equal(contosoView.reloads, 0);

  // Keep Current Space: Contoso Secret stays visible while Internal Ops & Fabrikam Private are hidden.
  await h.run({ type: 'privacy-lock', keepCurrent: true });
  s = h.browser.shellState();
  assert.equal(s.space?.id, 'sp-contoso');
  assert.equal(s.privacyLock?.hiddenCount, 2);
  assert.equal(s.privacyLock?.keptSpaceId, 'sp-contoso');
  assert.deepEqual(contosoView.bounds, STAGE);
  const serialized = JSON.stringify(s);
  assert.ok(serialized.includes('Contoso Secret'));
  assert.ok(!serialized.includes('Internal Ops'));
  assert.ok(!serialized.includes('Fabrikam Private'));
});

test('Deliberate unlock stays locked when authentication is cancelled, and honest 1Password status upgrades when user locks manually', async () => {
  const h = makeHarness({
    exemptSpaces: ['sp-ops'],
    lockOnePassword: async () => ({ status: 'manual', detail: 'Lock 1Password manually (⇧⌘L)' }),
  });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });

  // Toggle exemption via Space Settings command before locking.
  await h.run({ type: 'set-space-privacy-exempt', id: 'sp-fabrikam', exempt: true });
  assert.equal(h.config.spaces.find((x) => x.id === 'sp-fabrikam')?.privacy_lock_exempt, true);
  await h.run({ type: 'look', kind: 'space', id: 'sp-fabrikam' });
  assert.equal(h.browser.shellState().look?.privacyLockExempt, true);
  await h.run({ type: 'look-close' });

  await h.run({ type: 'select-space', id: 'sp-contoso' });
  await h.run({ type: 'privacy-lock' });

  // Honest manual status reported (never faked as locked).
  assert.equal(h.browser.shellState().privacyLock?.onePassword, 'manual');
  assert.equal(h.browser.shellState().privacyLock?.onePasswordDetail, 'Lock 1Password manually (⇧⌘L)');
  assert.equal(h.browser.shellState().privacyLock?.hiddenCount, 1);

  // Cancelled Touch ID / declined confirm keeps Privacy Lock strictly engaged.
  h.setAuthResult(false);
  await h.run({ type: 'privacy-unlock' });
  assert.equal(h.authCalls, 1);
  assert.ok(h.browser.shellState().privacyLock?.active);
  assert.equal(h.browser.shellState().space?.id, 'sp-ops');

  // Approved authentication unlocks and restores Contoso Secret.
  h.setAuthResult(true);
  await h.run({ type: 'privacy-unlock' });
  assert.equal(h.authCalls, 2);
  assert.equal(h.browser.shellState().privacyLock, null);
  assert.equal(h.browser.shellState().space?.id, 'sp-contoso');
});

test('Privacy Lock hides incognito companion side partitions of locked Spaces while keeping exempt Space companions allowed', async () => {
  const h = makeHarness({ exemptSpaces: ['sp-ops'] });
  h.browser.start();
  await h.run({ type: 'stage', rect: STAGE });

  // Open Contoso's incognito companion so its side partition (`sp-contoso.cg.cg-contoso-incog`) is live.
  await h.run({ type: 'select-space', id: 'sp-contoso' });
  await h.run({ type: 'companion-open', id: 'cg-contoso-incog' });
  const contosoSide = sideKey('sp-contoso', 'cg-contoso-incog');
  assert.ok(h.engine.hasPartition(contosoSide), 'incognito companion side partition should exist');

  await h.run({ type: 'privacy-lock' });
  assert.ok(h.engine.hiddenSpaces.has('sp-contoso'), 'owning locked Space should be hidden in engine');
  assert.ok(h.engine.hiddenSpaces.has(contosoSide), 'incognito companion side partition should be hidden in engine');
  assert.equal(h.browser.isSpaceAllowed(contosoSide), false, 'locked Space side partition must be disallowed');
  assert.equal(h.browser.isSpaceAllowed(sideKey('sp-ops', 'cg-ops-incog')), true, 'exempt Space incognito companion side partition must remain allowed');

  await h.run({ type: 'privacy-unlock' });
  assert.equal(h.engine.hiddenSpaces.size, 0, 'unlocking must clear both Space and side partition concealment');
  assert.equal(h.browser.isSpaceAllowed(contosoSide), true);
});

test('Privacy Lock does not confuse dotted Space IDs containing .cg. with another Space exemption (R3-1)', async () => {
  const makeDotted = (exempt: string[]) => {
    const exemptSet = new Set(exempt);
    const { config, issues } = validateConfig({
      version: 1,
      rail: [{ spaces: ['acme', 'acme.cg.vault'] }],
      spaces: [
        {
          id: 'acme',
          name: 'Acme Public',
          color: '#44a8e7',
          privacy_lock_exempt: exemptSet.has('acme') ? true : undefined,
          apps: [{ id: 'app-a', name: 'Acme Home', url: 'https://acme.example/', mode: 'follow' }],
        },
        {
          id: 'acme.cg.vault',
          name: 'Hidden Vault',
          color: '#d98941',
          privacy_lock_exempt: exemptSet.has('acme.cg.vault') ? true : undefined,
          apps: [{ id: 'app-v', name: 'Vault App', url: 'https://vault.example/', mode: 'follow' }],
        },
      ],
    });
    assert.deepEqual(issues, []);
    const engine = new FakeEngine();
    let current = config!;
    const browser = new Browser({
      engine,
      config: { get config() { return current; }, blockedBy: null, update(n) { current = n; }, replaceBrokenFile() {} },
      state: { data: emptyState(), touch() {}, flush() {} },
      extensions: { resolve: async () => null },
      ui: { confirm: async () => true, contextMenu() {}, lockOnePassword: async () => ({ status: 'locked', detail: '1Password locked' }), authenticateUnlock: async () => true },
      build: { version: '0.1.2', commit: 'test', builtAt: '2026-12-09T00:00:00.000Z', channel: 'test' },
      log() {},
    });
    browser.start();
    return { browser, engine };
  };

  // Direction 1: `acme` exempt, `acme.cg.vault` NOT exempt -> `acme.cg.vault` MUST be locked & hidden.
  const h1 = makeDotted(['acme']);
  await h1.browser.dispatch({ type: 'stage', rect: STAGE });
  await h1.browser.dispatch({ type: 'select-space', id: 'acme.cg.vault' });
  await h1.browser.dispatch({ type: 'privacy-lock', keepCurrent: false });
  assert.equal(h1.browser.isSpaceAllowed('acme.cg.vault'), false);
  assert.equal(h1.browser.isSpaceAllowed('acme'), true);
  assert.equal(h1.browser.shellState().privacyLock?.hiddenCount, 1);
  assert.equal(h1.browser.shellState().space?.id, 'acme');
  assert.ok(h1.engine.hiddenSpaces.has('acme.cg.vault'), 'acme.cg.vault must be hidden in engine');
  assert.ok(!h1.engine.hiddenSpaces.has('acme'), 'exempt acme must not be hidden in engine');
  assert.ok(!JSON.stringify(h1.browser.shellState()).includes('Hidden Vault'), 'Hidden Vault must not leak in ShellState');

  // Direction 2: `acme` NOT exempt, `acme.cg.vault` exempt -> `acme` hidden, `acme.cg.vault` remains visible.
  const h2 = makeDotted(['acme.cg.vault']);
  await h2.browser.dispatch({ type: 'stage', rect: STAGE });
  await h2.browser.dispatch({ type: 'select-space', id: 'acme' });
  await h2.browser.dispatch({ type: 'privacy-lock', keepCurrent: false });
  assert.equal(h2.browser.isSpaceAllowed('acme'), false);
  assert.equal(h2.browser.isSpaceAllowed('acme.cg.vault'), true);
  assert.equal(h2.browser.shellState().privacyLock?.hiddenCount, 1);
  assert.equal(h2.browser.shellState().space?.id, 'acme.cg.vault');
  assert.ok(h2.engine.hiddenSpaces.has('acme'), 'locked acme must be hidden in engine');
  assert.ok(!h2.engine.hiddenSpaces.has('acme.cg.vault'), 'exempt acme.cg.vault must not be hidden in engine');
  assert.ok(!JSON.stringify(h2.browser.shellState()).includes('Acme Public'), 'Acme Public must not leak in ShellState');
});
