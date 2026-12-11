// Unit tests for Deliverable 4 (GitHub #15):
// - Empty / blank / disallowed App & Companion snapshot fallback to app.url
// - Immediate loading feedback on async wake + rapid double-click race guard
// - Frozen App doResume() failure recovery (recreates/reloads instead of leaving dead frozen view)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Browser, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState } from '../../src/browser/state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import type { Config } from '../../src/core/types.ts';
import type { EngineView, Partition, SleepSnapshot } from '../../src/engine/engine.ts';
import { FakeEngine, FakeView } from './fake-engine.ts';

const STAGE = { x: 0, y: 0, width: 1200, height: 760 };
const COMP_STAGE = { x: 820, y: 80, width: 360, height: 680 };

function makeConfig(): Config {
  const { config, issues } = validateConfig({
    version: 1,
    rail: [{ spaces: ['sp-work', 'sp-other'] }],
    spaces: [
      {
        id: 'sp-work',
        name: 'Work',
        color: '#44a8e7',
        apps: [
          { id: 'app-follow', name: 'Follow App', url: 'https://follow.example/home', mode: 'follow' },
          { id: 'app-return', name: 'Return App', url: 'https://return.example/home', mode: 'return' },
        ],
        companion_groups: [
          {
            id: 'cg-side',
            name: 'Side',
            apps: [{ id: 'capp-notes', name: 'Notes', url: 'https://notes.example/pad', mode: 'follow' }],
          },
        ],
      },
      {
        id: 'sp-other',
        name: 'Other',
        color: '#5cb572',
        apps: [{ id: 'app-other', name: 'Other App', url: 'https://other.example/start', mode: 'follow' }],
      },
    ],
  });
  assert.deepEqual(issues, []);
  return config!;
}

class AsyncWakeEngine extends FakeEngine {
  asyncWakeMode = false;
  failResumeCount = 0;
  wakeCalls = 0;

  override wake(partition: Partition, snapshot: SleepSnapshot): EngineView {
    this.wakeCalls += 1;
    if (!this.asyncWakeMode) return super.wake(partition, snapshot);
    // Simulate real Electron: newly created WebContentsView starts at '' while rec.ready + restore runs async.
    const v = this.createView(partition) as FakeView;
    v.entries = [];
    v.index = -1;
    return v;
  }

  override async resume(view: EngineView): Promise<void> {
    if (this.failResumeCount > 0) {
      this.failResumeCount -= 1;
      throw new Error('CDP Page.setWebLifecycleState failed');
    }
    return super.resume(view);
  }
}

function makeHarness() {
  const engine = new AsyncWakeEngine();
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
  void browser.dispatch({ type: 'companion-stage', rect: COMP_STAGE });
  return { browser, engine };
}

test('sleeping App with empty/blank snapshot falls back to app.url via open-app AND via Space switch doWake', async () => {
  const { browser, engine } = makeHarness();

  // Open Follow App, then manually sleep it with a corrupted blank snapshot (entries: [], url: 'about:blank')
  const appId = 'app:sp-work:app-follow';
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.dispatch({ type: 'new-tab', url: 'https://tab.example/' });
  await browser.dispatch({ type: 'sleep-item', id: appId });
  await browser.settle();

  // Corrupt the sleeping item's snapshot to simulate empty/about:blank snapshot
  const internalItem = (browser as unknown as { items: Map<string, { state: string; url: string; snapshot: SleepSnapshot | null }> }).items.get(appId)!;
  assert.equal(internalItem.state, 'sleeping');
  internalItem.url = '';
  internalItem.snapshot = { entries: [{ url: 'about:blank', title: '' }], index: 0, url: 'about:blank', title: '', session: null, sleptAt: Date.now() };

  // Clicking open-app must fall back to app.url instead of waking a blank white view
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.settle();
  const afterOpen = browser.shellState();
  assert.equal(afterOpen.active?.id, appId);
  assert.equal(afterOpen.active?.url, 'https://follow.example/home');
  assert.equal(afterOpen.active?.state, 'awake');

  // Now test the Space-switch doWake path (bypassing open-app): put sp-other's active App to sleep with empty snapshot, then select sp-other
  const otherAppId = 'app:sp-other:app-other';
  await browser.dispatch({ type: 'select-space', id: 'sp-other' });
  await browser.dispatch({ type: 'open-app', id: otherAppId });
  await browser.dispatch({ type: 'select-space', id: 'sp-work' });
  await browser.dispatch({ type: 'sleep-item', id: otherAppId });
  await browser.settle();

  const otherItem = (browser as unknown as { items: Map<string, { state: string; url: string; snapshot: SleepSnapshot | null }> }).items.get(otherAppId)!;
  assert.equal(otherItem.state, 'sleeping');
  otherItem.url = '';
  otherItem.snapshot = { entries: [], index: 0, url: '', title: '', session: null, sleptAt: Date.now() };

  await browser.dispatch({ type: 'select-space', id: 'sp-other' });
  await browser.settle();
  const afterSwitch = browser.shellState();
  assert.equal(afterSwitch.active?.id, otherAppId);
  assert.equal(afterSwitch.active?.url, 'https://other.example/start');
  assert.equal(afterSwitch.active?.state, 'awake');
  assert.ok(engine.views.some((v) => !v.destroyed && v.url() === 'https://other.example/start'));
});

test('sleeping Companion App with blank snapshot falls back cleanly to companion app.url', async () => {
  const { browser } = makeHarness();
  await browser.dispatch({ type: 'companion-open', id: 'cg-side' });
  const compId = browser.inspectAll().items.find((i) => i.kind === 'companion')!.id;
  await browser.dispatch({ type: 'companion-close' });
  await browser.dispatch({ type: 'sleep-item', id: compId });
  await browser.settle();

  const compItem = (browser as unknown as { items: Map<string, { state: string; url: string; snapshot: SleepSnapshot | null }> }).items.get(compId)!;
  assert.equal(compItem.state, 'sleeping');
  compItem.url = '';
  compItem.snapshot = { entries: [], index: 0, url: 'about:blank', title: '', session: null, sleptAt: Date.now() };

  await browser.dispatch({ type: 'companion-open', id: 'cg-side' });
  await browser.settle();
  const live = browser.inspectAll().items.find((i) => i.id === compId)!;
  assert.equal(live.state, 'awake');
  assert.equal(live.url, 'https://notes.example/pad');
});

test('async wake immediately marks item.loading = true and prevents rapid double-click load race', async () => {
  const { browser, engine } = makeHarness();
  const appId = 'app:sp-work:app-follow';
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.dispatch({ type: 'navigate', input: 'https://follow.example/step-2' });
  await browser.dispatch({ type: 'new-tab', url: 'https://tab.example/' });
  await browser.dispatch({ type: 'sleep-item', id: appId });
  await browser.settle();

  engine.asyncWakeMode = true;
  const viewsBefore = engine.views.length;
  const wakesBefore = engine.wakeCalls;

  // Click #1 wakes asynchronously (view.url() is still '' while rec.ready/restore runs)
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.settle();
  assert.equal(engine.wakeCalls, wakesBefore + 1, 'wake called once');
  assert.equal(browser.shellState().active?.loading, true, 'immediate loading feedback shown while wake is in flight');
  const viewsAfterFirst = engine.views.length;
  assert.equal(viewsAfterFirst, viewsBefore + 1, 'one woken view created');

  // Click #2 rapidly before wake commits -> must NOT race with load() or spawn a duplicate view
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.settle();
  assert.equal(engine.views.length, viewsAfterFirst, 'rapid second click did not recreate view or race');
  assert.equal(engine.wakeCalls, wakesBefore + 1, 'wake not re-invoked');
  const wokenView = engine.views.at(-1)!;
  assert.equal(wokenView.entries.length, 0, 'second click did not stomp in-flight restore with load()');
});

test('doResume() failure on a visible frozen App recovers cleanly by recreating/reloading instead of staying stuck frozen', async () => {
  const { browser, engine } = makeHarness();
  const appId = 'app:sp-work:app-follow';
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.dispatch({ type: 'navigate', input: 'https://follow.example/page-2' });
  await browser.dispatch({ type: 'new-tab', url: 'https://tab.example/' });

  // Freeze the backgrounded app cleanly via internal doFreeze
  const internalItem = (browser as unknown as { items: Map<string, any> }).items.get(appId)!;
  await (browser as unknown as { doFreeze(item: any, why: string): Promise<void> }).doFreeze(internalItem, 'idle');
  assert.equal(internalItem.state, 'frozen');
  const frozenView = internalItem.view as FakeView;

  // Simulate persistent CDP resume failure (first attempt keeps frozen for transient retry; second
  // failure on visible App snapshots, closes stuck view, and wakes a fresh live view cleanly).
  engine.failResumeCount = 2;
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.settle();
  assert.equal(internalItem.state, 'frozen', 'single transient CDP failure allows retry before recreating');

  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.settle();

  assert.equal(frozenView.destroyed, true, 'stuck frozen view was closed cleanly after persistent resume failure');
  const st = browser.shellState();
  assert.equal(st.active?.id, appId);
  assert.equal(st.active?.state, 'awake', 'App recovered to awake state instead of staying stuck frozen');
  assert.equal(st.active?.url, 'https://follow.example/page-2', 'recovered App preserved its page URL');
  const liveView = browser.viewOf(appId) as FakeView;
  assert.ok(liveView && !liveView.destroyed && liveView !== frozenView, 'fresh live view placed on Stage');
  assert.deepEqual(liveView.bounds, STAGE, 'recovered view placed on Stage bounds');
});

test('follow-mode App with empty snapshot preserves navigated item.url instead of sending user back to home URL', async () => {
  const { browser } = makeHarness();
  const appId = 'app:sp-work:app-follow';
  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.dispatch({ type: 'navigate', input: 'https://follow.example/deep/ticket/42' });
  await browser.dispatch({ type: 'new-tab', url: 'https://tab.example/' });
  await browser.dispatch({ type: 'sleep-item', id: appId });
  await browser.settle();

  const internalItem = (browser as unknown as { items: Map<string, { state: string; url: string; snapshot: SleepSnapshot | null }> }).items.get(appId)!;
  assert.equal(internalItem.state, 'sleeping');
  assert.equal(internalItem.url, 'https://follow.example/deep/ticket/42');
  internalItem.snapshot = { entries: [], index: 0, url: 'about:blank', title: '', session: null, sleptAt: Date.now() };

  await browser.dispatch({ type: 'open-app', id: appId });
  await browser.settle();
  const after = browser.shellState();
  assert.equal(after.active?.id, appId);
  assert.equal(after.active?.url, 'https://follow.example/deep/ticket/42');

  // By contrast, a return-mode App with an empty snapshot falls back to its home app.url
  const retId = 'app:sp-work:app-return';
  await browser.dispatch({ type: 'open-app', id: retId });
  await browser.dispatch({ type: 'navigate', input: 'https://return.example/subpage' });
  await browser.dispatch({ type: 'new-tab', url: 'https://tab.example/' });
  await browser.dispatch({ type: 'sleep-item', id: retId });
  await browser.settle();
  const retItem = (browser as unknown as { items: Map<string, { state: string; url: string; snapshot: SleepSnapshot | null }> }).items.get(retId)!;
  retItem.snapshot = { entries: [], index: 0, url: 'about:blank', title: '', session: null, sleptAt: Date.now() };

  await browser.dispatch({ type: 'open-app', id: retId });
  await browser.settle();
  assert.equal(browser.shellState().active?.url, 'https://return.example/home');
});
