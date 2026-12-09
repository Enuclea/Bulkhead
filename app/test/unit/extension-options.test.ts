import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Browser, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState } from '../../src/browser/state.ts';
import { parseCommand, type Command } from '../../src/browser/shell-state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import type { Config } from '../../src/core/types.ts';
import { optionsPageUrl, resolveExtensionUrl } from '../../src/engine-electron/extensions/extension-urls.ts';
import { installApiShims } from '../../src/preload/extension-world.ts';
import { FakeEngine } from './fake-engine.ts';

const EXT_ID = 'aeblfdkhhhdcdjpifhhbdiojplfjncoa';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}/`;

function makeConfig(): Config {
  const { config, issues } = validateConfig({
    version: 1,
    extensions: [{ id: 'ext-1p', name: '1Password', mode: 'carry_along', path: 'onepassword' }],
    rail: [{ spaces: ['sp-a', 'sp-b'] }],
    spaces: [
      { id: 'sp-a', name: 'Alpha', color: '#44a8e7', apps: [] },
      { id: 'sp-b', name: 'Bravo', color: '#5cb572', apps: [] },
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
  const state: StatePort = { data: emptyState(), touch() {}, flush() {} };
  const browser = new Browser({
    engine,
    config,
    state,
    extensions: { resolve: async (def) => def.path ?? null },
    ui: { confirm: async () => true, contextMenu() {} },
    build: { version: '0.1.2', commit: 'test', builtAt: '2026-12-09T00:00:00.000Z', channel: 'test' },
    log() {},
  });
  return {
    engine,
    browser,
    run: (cmd: Command) => browser.dispatch(cmd),
  };
}

test('resolveExtensionUrl permits same-origin extension paths and http(s) URLs only', () => {
  assert.equal(resolveExtensionUrl('app/app.html#/page/settings', EXT_ORIGIN), `${EXT_ORIGIN}app/app.html#/page/settings`);
  assert.equal(resolveExtensionUrl('/options.html?tab=general', EXT_ORIGIN), `${EXT_ORIGIN}options.html?tab=general`);
  assert.equal(resolveExtensionUrl(`${EXT_ORIGIN}app/app.html#/page/settings`, EXT_ORIGIN), `${EXT_ORIGIN}app/app.html#/page/settings`);
  assert.equal(resolveExtensionUrl('https://support.1password.com/', EXT_ORIGIN), 'https://support.1password.com/');
  assert.equal(resolveExtensionUrl('http://localhost:8080/auth', EXT_ORIGIN), 'http://localhost:8080/auth');

  // Cross-extension and dangerous schemes are rejected.
  assert.equal(resolveExtensionUrl('chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/options.html', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl('javascript:alert(1)', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl('data:text/html,<h1>hi</h1>', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl('file:///etc/passwd', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl('chrome://settings', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl('about:blank', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl('//evil.example/phish', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl('', EXT_ORIGIN), null);
  assert.equal(resolveExtensionUrl(null, EXT_ORIGIN), null);
});

test('optionsPageUrl resolves MV3 options_ui.page and MV2 options_page within own origin', () => {
  assert.equal(optionsPageUrl({ options_ui: { page: 'app/app.html#/page/settings' } }, EXT_ORIGIN), `${EXT_ORIGIN}app/app.html#/page/settings`);
  assert.equal(optionsPageUrl({ options_page: '/options.html' }, EXT_ORIGIN), `${EXT_ORIGIN}options.html`);
  assert.equal(optionsPageUrl({ options_ui: { page: 'https://external.example/opts' } }, EXT_ORIGIN), null);
  assert.equal(optionsPageUrl({ options_page: 'chrome-extension://otherext/options.html' }, EXT_ORIGIN), null);
  assert.equal(optionsPageUrl({}, EXT_ORIGIN), null);
});

test('extension-world shims wire runtime.openOptionsPage, tabs.create/update/remove, windows.create, and live WINDOW.focused', async () => {
  const queries: { what: string; args: unknown }[] = [];
  const listeners: ((evt: Record<string, unknown>) => void)[] = [];
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    Promise,
    Object,
    Array,
    Set,
    Proxy,
    Error,
    String,
    Date,
    __bulkheadNativeMessaging: {
      diag() {},
      onEvent(fn: (evt: Record<string, unknown>) => void) {
        listeners.push(fn);
      },
      async query(what: string, args: unknown) {
        queries.push({ what, args });
        if (what === 'runtime-openOptionsPage') return { value: { ok: true } };
        if (what === 'tabs-create') {
          const a = args as { url?: string };
          if (a.url === 'file:///bad') return { value: { error: 'Disallowed URL' } };
          return { value: { tab: { id: 42, windowId: 1, active: true, url: a.url ?? '', title: '' } } };
        }
        if (what === 'tabs-update') return { value: { tab: { id: 42, windowId: 1, active: true, url: 'https://updated.test/' } } };
        if (what === 'tabs-remove') return { value: { ok: true } };
        if (what === 'windows-create') return { value: { window: { id: 1, focused: true, tabs: [{ id: 43, url: 'https://win.test/' }] } } };
        return { value: null };
      },
    },
    chrome: {
      runtime: {
        // Simulate Electron 45's broken openOptionsPage that always rejects.
        openOptionsPage: () => Promise.reject(new Error('Could not create an options page.')),
      },
      tabs: {
        // Simulate Electron 45 omitting tabs.create and tabs.remove.
        query: () => Promise.resolve([]),
        update: () => Promise.resolve({}),
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`(${installApiShims.toString()})()`, sandbox);

  const chrome = sandbox.chrome as {
    runtime: { openOptionsPage: (cb?: () => void) => Promise<void> | undefined; lastError?: { message: string } };
    tabs: {
      create: (props: Record<string, unknown>, cb?: (tab: unknown) => void) => Promise<{ id: number; url: string }> | undefined;
      update: (id: number, props: Record<string, unknown>) => Promise<{ id: number; url: string }>;
      remove: (ids: number | number[]) => Promise<void>;
    };
    windows: {
      getCurrent: () => Promise<{ focused: boolean }>;
      create: (data: Record<string, unknown>) => Promise<{ id: number; tabs: { id: number; url: string }[] }>;
      onFocusChanged: { addListener: (fn: (id: number) => void) => void };
    };
  };

  // openOptionsPage resolves via bridge instead of Electron's rejection.
  await chrome.runtime.openOptionsPage();
  assert.equal(queries[0]?.what, 'runtime-openOptionsPage');

  // tabs.create opens a tab and surfaces lastError on disallowed URLs in callback mode.
  const created = await chrome.tabs.create({ url: 'app/app.html#/page/settings' });
  assert.equal(created?.id, 42);
  let seenErr = '';
  await new Promise<void>((resolve) => {
    chrome.tabs.create({ url: 'file:///bad' }, () => {
      seenErr = chrome.runtime.lastError?.message ?? '';
      resolve();
    });
  });
  assert.equal(seenErr, 'Disallowed URL');

  // tabs.update + tabs.remove route through the bridge.
  const updated = await chrome.tabs.update(42, { url: 'https://updated.test/', active: true });
  assert.equal(updated.url, 'https://updated.test/');
  await chrome.tabs.remove(42);
  assert.ok(queries.some((q) => q.what === 'tabs-remove'));

  // windows.create forwards URL instead of silently discarding it.
  const win = await chrome.windows.create({ url: 'https://win.test/' });
  assert.equal(win.tabs[0]?.url, 'https://win.test/');

  // WINDOW.focused updates dynamically on window-focus events (fixes passkey/popup focus desync).
  const focusEvents: number[] = [];
  chrome.windows.onFocusChanged.addListener((id) => focusEvents.push(id));
  for (const fn of listeners) fn({ type: 'window-focus', windowId: -1 });
  assert.equal((await chrome.windows.getCurrent()).focused, false);
  for (const fn of listeners) fn({ type: 'window-focus', windowId: 1 });
  assert.equal((await chrome.windows.getCurrent()).focused, true);
  assert.deepEqual(focusEvents, [-1, 1]);
});

test('Browser opens extension options/settings tabs inside their own Space, deduplicates, and enforces Space isolation', async () => {
  const h = makeHarness();
  h.browser.start();
  await h.run({ type: 'stage', rect: { x: 0, y: 0, width: 1000, height: 700 } });
  // Wait for async extension load in sp-a.
  await new Promise((r) => setTimeout(r, 10));

  const extId = 'id-of-onepassword';
  const settingsUrl = `chrome-extension://${extId}/app/app.html#/page/settings`;

  // Extension opens its settings page in sp-a.
  const tab1 = await h.engine.extensionOpenTab('sp-a', extId, settingsUrl, true);
  assert.ok(tab1 && tab1.id > 0);
  assert.equal(h.browser.shellState().active?.url, settingsUrl);
  assert.equal(h.browser.shellState().tabs.length, 1);

  // Calling openOptionsPage / tabs.create again for the exact same extension URL focuses existing tab.
  const tab2 = await h.engine.extensionOpenTab('sp-a', extId, settingsUrl, true);
  assert.equal(tab2?.id, tab1!.id);
  assert.equal(h.browser.shellState().tabs.length, 1);

  // Unloaded or spoofed extension IDs are rejected.
  const spoofed = await h.engine.extensionOpenTab('sp-a', 'other-ext', 'chrome-extension://other-ext/options.html', true);
  assert.equal(spoofed, null);

  // Address bar still refuses chrome-extension:// URLs from untrusted input.
  await h.run({ type: 'navigate', input: settingsUrl });
  assert.equal(h.browser.shellState().tabs.length, 1);

  // Cross-Space isolation: an extension in sp-b cannot update or close sp-a's tab.
  await h.run({ type: 'select-space', id: 'sp-b' });
  await new Promise((r) => setTimeout(r, 10));
  const crossUpdate = await h.engine.extensionUpdateTab('sp-b', extId, tab1!.id, { url: 'https://evil.test/' });
  assert.equal(crossUpdate, null);
  const crossClose = await h.engine.extensionCloseTab('sp-b', extId, tab1!.id);
  assert.equal(crossClose, false);

  // Same-Space close works cleanly.
  const ownClose = await h.engine.extensionCloseTab('sp-a', extId, tab1!.id);
  assert.equal(ownClose, true);

  // extension-options command routes to the engine for the active Space.
  assert.deepEqual(parseCommand({ type: 'extension-options', extensionId: extId }), { type: 'extension-options', extensionId: extId });
  await h.run({ type: 'extension-options', extensionId: extId });
  assert.deepEqual(h.engine.optionsOpened, [`sp-b/${extId}`]);
});
