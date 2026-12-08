import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_AUTOCOMPLETE_ENTRIES,
  MAX_HISTORY,
  autocompleteCandidates,
  cycleInlineAutocomplete,
  frecencyScore,
  matchAutocomplete,
  recordVisit,
  sanitizeHistoryUrl,
  sanitizeSavedHistory,
  stepInlineAutocomplete,
} from '../../src/core/autocomplete.ts';
import { Browser } from '../../src/browser/browser.ts';
import { StateStore, emptyState } from '../../src/browser/state.ts';
import { STAGE, agentConfig, agentHarness } from './agent-harness.ts';
import { FakeEngine, type FakeView } from './fake-engine.ts';

test('sanitizeHistoryUrl strips query, hash, and path-borne secrets, normalizes bare origins, and rejects unsafe URLs', () => {
  assert.equal(sanitizeHistoryUrl('https://Example.COM/'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/?token=secret#frag'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://docs.contoso.test/runbooks?view=compact#sec2'), 'https://docs.contoso.test/runbooks');
  assert.equal(sanitizeHistoryUrl('https://example.com/blog/2026-12-07-bulkhead-release'), 'https://example.com/blog/2026-12-07-bulkhead-release');
  assert.equal(sanitizeHistoryUrl('http://192.168.1.10:8080/admin?k=1'), 'http://192.168.1.10:8080/admin');

  // Path-borne secrets, matrix params, encoded query smuggling, webhooks, and token segments
  // must downgrade to bare origin so secrets never land on disk or in autocomplete.
  assert.equal(
    sanitizeHistoryUrl('https://portal.contoso.test/oauth/callback?code=abc123&state=xyz#id_token=jwt'),
    'https://portal.contoso.test',
  );
  assert.equal(sanitizeHistoryUrl('https://example.com/;jsessionid=ABCDEF1234567890'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/app;jsessionid=ABCDEF1234567890/home'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/reset-password/7f3c9a1b2c3d4e5f6a7b8c9d'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://hooks.slack.com/services/T000/B000/XXXX1234567890ABCD'), 'https://hooks.slack.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/path%3Ftoken%3Dabc'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/path%23fragment-secret'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/magic/one-time-signin'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/invite/org-member'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/doc/a1b2c3d4-e5f6-7890-abcd-ef1234567890'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/s/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'), 'https://example.com');
  assert.equal(sanitizeHistoryUrl('https://example.com/share/7f3c9a1b2c3d4e5f'), 'https://example.com');

  // Embedded userinfo must be rejected.
  assert.equal(sanitizeHistoryUrl('https://user:pass@example.com/path'), null);
  assert.equal(sanitizeHistoryUrl('https://secret@example.com/'), null);

  // Disallowed schemes must be rejected.
  assert.equal(sanitizeHistoryUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeHistoryUrl('data:text/html,<h1>hi</h1>'), null);
  assert.equal(sanitizeHistoryUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeHistoryUrl('about:blank'), null);
  assert.equal(sanitizeHistoryUrl('blob:https://example.com/123'), null);
  assert.equal(sanitizeHistoryUrl('chrome://settings'), null);

  // Control, whitespace, and Unicode Cf format chars must be rejected.
  assert.equal(sanitizeHistoryUrl('https://example.com/hello world'), null);
  assert.equal(sanitizeHistoryUrl('https://example.com/\u200bpath'), null);
  assert.equal(sanitizeHistoryUrl('https://example.com/\nfoo'), null);
  assert.equal(sanitizeHistoryUrl(''), null);
});

test('sanitizeSavedHistory is backward-compatible, strips secrets, deduplicates, and enforces cap', () => {
  assert.deepEqual(sanitizeSavedHistory(undefined), []);
  assert.deepEqual(sanitizeSavedHistory(null), []);
  assert.deepEqual(sanitizeSavedHistory('bad'), []);

  const cleaned = sanitizeSavedHistory([
    null,
    { url: 'javascript:alert(1)', at: 100, count: 5 },
    { url: 'https://user:pw@secret.test/', at: 200, count: 2 },
    { url: 'https://mail.test/inbox?sid=secret1', title: 'Inbox', at: 1000, count: 2 },
    { url: 'https://mail.test/inbox#msg=42', title: 'Inbox (3)', at: 2000, count: 3 },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0]!.url, 'https://mail.test/inbox');
  assert.equal(cleaned[0]!.count, 5);
  assert.equal(cleaned[0]!.at, 2000);
  assert.equal('title' in cleaned[0]!, false, 'page titles must never be persisted in visit history');

  const huge = Array.from({ length: MAX_HISTORY + 50 }, (_, i) => ({
    url: `https://site-${i}.test/`,
    at: 1_000 + i,
    count: 1,
  }));
  const bounded = sanitizeSavedHistory(huge);
  assert.equal(bounded.length, MAX_HISTORY);
});

test('recordVisit increments counts, updates recency, and evicts lowest-frecency entries above cap', () => {
  let hist = recordVisit([], 'https://alpha.test/page?secret=1', 1_000, 3);
  hist = recordVisit(hist, 'https://alpha.test/page#hash', 2_000, 3);
  assert.equal(hist.length, 1);
  assert.equal(hist[0]!.url, 'https://alpha.test/page');
  assert.equal(hist[0]!.count, 2);
  assert.equal(hist[0]!.at, 2_000);

  // Add older low-count entry, then two newer ones to force eviction of the lowest-frecency item.
  hist = recordVisit(hist, 'https://stale.test/', 100, 3);
  hist = recordVisit(hist, 'https://fresh1.test/', 10_000_000_000, 3);
  hist = recordVisit(hist, 'https://fresh2.test/', 10_000_000_100, 3);
  assert.equal(hist.length, 3);
  assert.equal(
    hist.some((v) => v.url === 'https://stale.test'),
    false,
    'stale entry should be evicted first',
  );
  assert.ok(frecencyScore({ at: 10_000_000_100, count: 1 }, 10_000_000_200) > frecencyScore({ at: 100, count: 1 }, 10_000_000_200));
});

test('autocompleteCandidates ranks Apps > Tabs > frecency history, prefers host-first, and enforces bound', () => {
  const now = 1_000_000_000;
  const candidates = autocompleteCandidates({
    apps: ['https://admin.contoso.test/Adminportal/Home'],
    tabs: ['https://admin.tab.test/dashboard'],
    history: [
      { url: 'https://admin.old.test/page', at: now - 30 * 86_400_000, count: 1 },
      { url: 'https://admin.hot.test/page', at: now - 1_000, count: 25 },
    ],
    now,
  });

  const displays = candidates.map((c) => c.display);
  // Host-first bare origin precedes deeper path within the same tier, and App > Tab > hot history > old history.
  assert.deepEqual(displays, [
    'admin.contoso.test',
    'admin.contoso.test/Adminportal/Home',
    'admin.tab.test',
    'admin.tab.test/dashboard',
    'admin.hot.test',
    'admin.hot.test/page',
    'admin.old.test',
    'admin.old.test/page',
  ]);

  // Bounded to MAX_AUTOCOMPLETE_ENTRIES.
  const many = autocompleteCandidates({
    apps: [],
    tabs: [],
    history: Array.from({ length: MAX_AUTOCOMPLETE_ENTRIES + 40 }, (_, i) => ({
      url: `https://host-${i}.test/`,
      at: now - i,
      count: 1,
    })),
    now,
  });
  assert.equal(many.length, MAX_AUTOCOMPLETE_ENTRIES);
});

test('matchAutocomplete handles display, www., explicit schemes, casing, search queries, and disallowed schemes', () => {
  const candidates = autocompleteCandidates({
    apps: [
      'https://www.github.com/Enuclea/Bulkhead',
      'http://192.168.1.1/login',
      'https://admin.microsoft.com/Adminportal/Home',
    ],
    tabs: [],
    history: [],
    now: 1_000,
  });

  // Host-first + www. stripping + exact typed casing preservation.
  assert.deepEqual(matchAutocomplete('Git', candidates), [
    'Github.com',
    'Github.com/Enuclea/Bulkhead',
  ]);
  assert.deepEqual(matchAutocomplete('admin.m', candidates), [
    'admin.microsoft.com',
    'admin.microsoft.com/Adminportal/Home',
  ]);

  // Scheme-less IP/http host matches both explicit http:// and bare host prefix.
  assert.deepEqual(matchAutocomplete('192.168', candidates), [
    '192.168.1.1',
    '192.168.1.1/login',
  ]);
  assert.deepEqual(matchAutocomplete('http://192', candidates), [
    'http://192.168.1.1',
    'http://192.168.1.1/login',
  ]);
  assert.deepEqual(matchAutocomplete('https://git', candidates), [
    'https://github.com',
    'https://github.com/Enuclea/Bulkhead',
  ]);

  // Search queries with whitespace and disallowed schemes never autocomplete.
  assert.deepEqual(matchAutocomplete('github issues', candidates), []);
  assert.deepEqual(matchAutocomplete('   ', candidates), []);
  assert.deepEqual(matchAutocomplete('javascript:al', candidates), []);
  assert.deepEqual(matchAutocomplete('file:///etc', candidates), []);
  assert.deepEqual(matchAutocomplete('data:text', candidates), []);
});

test('stepInlineAutocomplete and cycleInlineAutocomplete respect append-only ergonomics, backspace, paste, IME, and arrow cycling', () => {
  const candidates = autocompleteCandidates({
    apps: ['https://admin.microsoft.com/Adminportal/Home'],
    tabs: ['https://app.example.com/'],
    history: [{ url: 'https://archive.example.com/', at: 1_000, count: 1 }],
    now: 1_000,
  });

  // Normal append at end completes top match and selects suffix.
  const s1 = stepInlineAutocomplete({
    value: 'a',
    prevTyped: '',
    caretAtEnd: true,
    isComposing: false,
    isDeletingOrNonAppend: false,
    candidates,
  });
  assert.equal(s1.displayValue, 'admin.microsoft.com');
  assert.equal(s1.selectionStart, 1);
  assert.equal(s1.selectionEnd, 'admin.microsoft.com'.length);
  assert.ok(s1.state);

  // Typing over a full Cmd+L selection (isInsertText: true even when value is shorter than prevTyped).
  const sReplaceAll = stepInlineAutocomplete({
    value: 'a',
    prevTyped: 'https://some-very-long-previous-url.example.com/page',
    caretAtEnd: true,
    isComposing: false,
    isDeletingOrNonAppend: false,
    isInsertText: true,
    candidates,
  });
  assert.equal(sReplaceAll.displayValue, 'admin.microsoft.com');
  assert.equal(sReplaceAll.selectionStart, 1);
  assert.ok(sReplaceAll.state);

  // Backspace / deletion MUST NOT re-insert suffix.
  const sBackspace = stepInlineAutocomplete({
    value: 'a',
    prevTyped: 'ad',
    caretAtEnd: true,
    isComposing: false,
    isDeletingOrNonAppend: true,
    candidates,
  });
  assert.equal(sBackspace.displayValue, 'a');
  assert.equal(sBackspace.state, null);

  // Mid-string edit and IME composition MUST NOT trigger completion.
  const sMid = stepInlineAutocomplete({
    value: 'ad',
    prevTyped: 'a',
    caretAtEnd: false,
    isComposing: false,
    isDeletingOrNonAppend: false,
    candidates,
  });
  assert.equal(sMid.state, null);

  const sIme = stepInlineAutocomplete({
    value: 'ad',
    prevTyped: 'a',
    caretAtEnd: true,
    isComposing: true,
    isDeletingOrNonAppend: false,
    candidates,
  });
  assert.equal(sIme.state, null);

  // ArrowDown / ArrowUp cycle cleanly across all matches for prefix 'a'.
  const c1 = cycleInlineAutocomplete(s1.state, 'a', 1, candidates);
  assert.equal(c1?.displayValue, 'admin.microsoft.com/Adminportal/Home');
  assert.equal(c1?.selectionStart, 1);

  const c2 = cycleInlineAutocomplete(c1!.state, 'a', 1, candidates);
  assert.equal(c2?.displayValue, 'app.example.com');

  const c3 = cycleInlineAutocomplete(c2!.state, 'a', 1, candidates);
  assert.equal(c3?.displayValue, 'archive.example.com');

  // Wraps around forward and backward.
  const cWrap = cycleInlineAutocomplete(c3!.state, 'a', 1, candidates);
  assert.equal(cWrap?.displayValue, 'admin.microsoft.com');

  const cBack = cycleInlineAutocomplete(cWrap!.state, 'a', -1, candidates);
  assert.equal(cBack?.displayValue, 'archive.example.com');

  // ArrowDown from dismissed prefix (state=null) re-engages first match.
  const cReopen = cycleInlineAutocomplete(null, 'a', 1, candidates);
  assert.equal(cReopen?.displayValue, 'admin.microsoft.com');
});

test('Browser enforces strict per-Space autocomplete isolation, secret stripping, and restart persistence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-ac-'));
  try {
    const stateFile = path.join(dir, 'state.json');
    const cfg = agentConfig((raw) => {
      raw.rail[0].spaces.push('sp-incog');
      raw.spaces.push({ id: 'sp-incog', name: 'Private', color: '#818c97', incognito: true });
    });

    const engine1 = new FakeEngine();
    const store1 = new StateStore({ file: stateFile });
    // Pre-seed state.json with bogus incognito history to prove incognito ignores persisted disk history too.
    store1.data = {
      ...emptyState(),
      spaces: {
        'sp-incog': {
          tabs: [],
          apps: {},
          history: [{ url: 'https://leaked-incog.test/', at: 500, count: 9 }],
        },
      },
    };

    let now = 2_000_000;
    const browser1 = new Browser({
      engine: engine1,
      config: { config: cfg, blockedBy: null, update() {}, replaceBrokenFile() {} },
      state: store1,
      extensions: { resolve: async () => null },
      ui: { confirm: async () => true, contextMenu() {} },
      build: { version: '0.0.0', commit: 'test', builtAt: '2026-01-01T00:00:00Z', channel: 'test' },
      log() {},
      now: () => now,
    });
    const run1 = async (cmd: Parameters<Browser['dispatch']>[0]) => {
      await browser1.dispatch(cmd);
      await browser1.settle();
    };
    browser1.start();
    await run1({ type: 'stage', rect: STAGE });

    // Space A (sp-a, Contoso): navigate to benign path + query/hash secrets + path-borne secrets.
    await run1({ type: 'select-space', id: 'sp-a' });
    await run1({ type: 'new-tab', url: 'https://docs.contoso.test/runbooks?code=TOPSECRET&state=abc#access_token=JWT123' });
    await run1({ type: 'new-tab', url: 'https://hooks.slack.com/services/T000/B000/XXXX1234567890ABCD' });
    await run1({ type: 'new-tab', url: 'https://reset.contoso.test/reset-password/7f3c9a1b2c3d4e5f6a7b8c9d' });
    await run1({ type: 'new-tab', url: 'https://matrix.contoso.test/;jsessionid=ABCDEF1234567890' });
    await run1({ type: 'new-tab', url: 'https://smuggle.contoso.test/path%3Ftoken%3Dabc' });
    now += 1000;
    // Also simulate a failed load that must NOT enter visit history.
    await run1({ type: 'new-tab', url: 'https://ok.contoso.test/' });
    const failingTabId = browser1.shellState().active!.id;
    const failingView = browser1.viewOf(failingTabId) as FakeView;
    failingView.emit('load-failed', { url: 'https://unreachable.contoso.test/fail', code: -105, description: 'ERR_NAME_NOT_RESOLVED' });
    failingView.emit('navigated', { url: 'https://unreachable.contoso.test/fail', canGoBack: false, canGoForward: false }, false);

    // Space A autocomplete has Contoso apps + sanitized paths/origins, and ZERO secrets or failed loads.
    const acA = browser1.shellState().autocomplete;
    // Memoization check: repeated shellState() with no mutations returns the exact cached array reference.
    assert.equal(browser1.shellState().autocomplete, acA, 'autocompleteView should be memoized when inputs are unchanged');
    const acAJson = JSON.stringify(acA);
    assert.ok(acA.some((e) => e.url === 'https://docs.contoso.test/runbooks'));
    assert.ok(acA.some((e) => e.url === 'https://hooks.slack.com'));
    assert.ok(acA.some((e) => e.url === 'https://mail.contoso.test'));
    assert.equal(acAJson.includes('TOPSECRET'), false);
    assert.equal(acAJson.includes('JWT123'), false);
    assert.equal(acAJson.includes('XXXX1234567890ABCD'), false);
    assert.equal(acAJson.includes('7f3c9a1b2c3d4e5f6a7b8c9d'), false);
    assert.equal(acAJson.includes('jsessionid'), false);
    assert.equal(acAJson.includes('%3Ftoken'), false);
    assert.equal(acAJson.includes('unreachable.contoso.test'), false);

    // Switch to Space B (sp-b, Fabrikam): MUST contain ZERO Contoso apps, tabs, or history!
    await run1({ type: 'select-space', id: 'sp-b' });
    await run1({ type: 'new-tab', url: 'https://billing.fabrikam.test/invoices?key=FABSECRET' });
    const acB = browser1.shellState().autocomplete;
    const acBJson = JSON.stringify(acB);
    assert.ok(acB.some((e) => e.url === 'https://billing.fabrikam.test/invoices'));
    assert.equal(acBJson.includes('contoso.test'), false, 'Space A must never leak into Space B');
    assert.equal(acBJson.includes('FABSECRET'), false);

    // Switch to Incognito Space (sp-incog): ignores pre-seeded disk history, suggests ONLY live in-memory tab.
    await run1({ type: 'select-space', id: 'sp-incog' });
    assert.equal(
      browser1.shellState().autocomplete.some((e) => e.url.includes('leaked-incog.test')),
      false,
      'Incognito space must ignore persisted disk history',
    );
    await run1({ type: 'new-tab', url: 'https://ephemeral.private.test/secret?tok=1' });
    const acIncog = browser1.shellState().autocomplete;
    assert.ok(acIncog.some((e) => e.url === 'https://ephemeral.private.test/secret'));
    assert.equal(JSON.stringify(acIncog).includes('contoso.test'), false);
    assert.equal(JSON.stringify(acIncog).includes('fabrikam.test'), false);

    // Close the Space A tabs so docs.contoso.test/runbooks survives ONLY via persisted per-Space history.
    await run1({ type: 'select-space', id: 'sp-a' });
    for (const t of browser1.shellState().tabs) {
      await run1({ type: 'close-item', id: t.id });
    }

    // Shut down and inspect state.json on disk.
    await browser1.shutdown();
    store1.flush();
    const diskRaw = fs.readFileSync(stateFile, 'utf8');
    const disk = JSON.parse(diskRaw) as { spaces: Record<string, { history?: { url: string }[] }> };
    const histARaw = JSON.stringify(disk.spaces['sp-a']?.history ?? []);
    const histBRaw = JSON.stringify(disk.spaces['sp-b']?.history ?? []);
    assert.equal(histARaw.includes('TOPSECRET'), false, 'query secret must never be written to Space A history');
    assert.equal(histARaw.includes('JWT123'), false, 'hash secret must never be written to Space A history');
    assert.equal(histARaw.includes('XXXX1234567890ABCD'), false, 'webhook token must never be written to Space A history');
    assert.equal(histARaw.includes('7f3c9a1b2c3d4e5f6a7b8c9d'), false, 'reset token must never be written to Space A history');
    assert.equal(histARaw.includes('jsessionid'), false, 'matrix session param must never be written to Space A history');
    assert.equal(histARaw.includes('%3Ftoken'), false, 'encoded query must never be written to Space A history');
    assert.equal(histARaw.includes('?'), false, 'query strings must never be written to Space A history');
    assert.equal(histARaw.includes('#'), false, 'hash fragments must never be written to Space A history');
    assert.equal(histARaw.includes('unreachable.contoso.test'), false, 'failed loads must never enter Space A history');
    assert.ok(histARaw.includes('https://docs.contoso.test/runbooks'), 'sanitized Space A visit should persist');
    assert.ok(histARaw.includes('"https://hooks.slack.com"'), 'webhook origin should persist without secret path');
    assert.equal(histBRaw.includes('FABSECRET'), false, 'query secret must never be written to Space B history');
    assert.equal(histBRaw.includes('contoso.test'), false, 'Space A visits must never be written to Space B history');
    assert.ok(histBRaw.includes('https://billing.fabrikam.test/invoices'), 'sanitized Space B visit should persist');
    assert.equal(diskRaw.includes('ephemeral.private.test'), false, 'incognito visits must never be written to disk');
    assert.equal(disk.spaces['sp-incog'], undefined, 'incognito space must not be persisted');

    // Restart with a fresh StateStore + Browser: Space A history is restored; Space B stays isolated.
    const store2 = new StateStore({ file: stateFile });
    store2.load();
    const browser2 = new Browser({
      engine: new FakeEngine(),
      config: { config: cfg, blockedBy: null, update() {}, replaceBrokenFile() {} },
      state: store2,
      extensions: { resolve: async () => null },
      ui: { confirm: async () => true, contextMenu() {} },
      build: { version: '0.0.0', commit: 'test', builtAt: '2026-01-01T00:00:00Z', channel: 'test' },
      log() {},
      now: () => now + 5_000,
    });
    const run2 = async (cmd: Parameters<Browser['dispatch']>[0]) => {
      await browser2.dispatch(cmd);
      await browser2.settle();
    };
    browser2.start();
    await run2({ type: 'stage', rect: STAGE });
    await run2({ type: 'select-space', id: 'sp-a' });
    assert.ok(
      browser2.shellState().autocomplete.some((e) => e.url === 'https://docs.contoso.test/runbooks'),
      'Space A visit history should survive restart',
    );
    await run2({ type: 'select-space', id: 'sp-b' });
    assert.equal(
      JSON.stringify(browser2.shellState().autocomplete).includes('contoso.test'),
      false,
      'Space A restored history must never appear in Space B',
    );
    await browser2.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Browser isolates autocomplete from Watch Mode, lent agent tabs, and agent own spaces', async () => {
  const h = agentHarness();
  await h.start();
  await h.run({ type: 'select-space', id: 'sp-a' });
  const tabId = await h.open('https://user.contoso.test/home');

  // Lend the tab to Claude.
  await h.run({ type: 'warp', what: 'tab', id: tabId, agent: 'ag-claude', mode: 'interactive' });

  // While watching the agent's lent page (Watch Mode), autocomplete MUST be empty.
  await h.run({ type: 'watch', agent: 'ag-claude', item: tabId });
  assert.ok(h.browser.shellState().watch, 'expected Watch Mode to be active');
  assert.deepEqual(h.browser.shellState().autocomplete, [], 'autocomplete must be empty during Watch Mode');

  // Navigate the lent view while granted; this must NOT pollute Space A history.
  const lentView = h.viewOf(tabId);
  await lentView.load('https://agent-only.contoso.test/internal');
  await h.settle();

  // Also have Claude open a tab in its own space (`agent@ag-claude`).
  const ownTab = await h.browser.agentNewTab('ag-claude', 'https://claude-own.test/scratch');
  assert.ok('item' in ownTab, 'expected Claude own-space tab to open');
  await h.settle();

  // Stop watching and return to Space A: neither lent navigation nor agent own-space URL should appear.
  await h.run({ type: 'watch-close' });
  await h.run({ type: 'select-space', id: 'sp-a' });
  assert.equal(h.browser.shellState().watch, null);
  const acJson = JSON.stringify(h.browser.shellState().autocomplete);
  assert.equal(acJson.includes('agent-only.contoso.test'), false, 'lent tab navigation must not pollute Space autocomplete');
  assert.equal(acJson.includes('claude-own.test'), false, 'agent own space must not leak into user Space autocomplete');

  // Save state and verify lent navigation is never recorded in history and agent own-space is never persisted.
  h.browser.save({ final: true });
  const histAJson = JSON.stringify(h.state.data.spaces['sp-a']?.history ?? []);
  assert.equal(histAJson.includes('agent-only.contoso.test'), false, 'lent tab navigation must not enter Space history');
  assert.equal(JSON.stringify(h.state.data).includes('claude-own.test'), false, 'agent own space must never be persisted');

  await h.browser.shutdown();
});

test('Browser excludes companion panel navigations from Space history and clears history if Space becomes incognito', async () => {
  const cfg = agentConfig((raw) => {
    raw.spaces[0].companion_groups = [
      { id: 'cg-help', name: 'Help', apps: [{ id: 'app-help', name: 'Help', url: 'https://help.companion.test/', mode: 'follow' }] },
      { id: 'cg-priv', name: 'Private', incognito: true, apps: [{ id: 'app-priv', name: 'Priv', url: 'https://priv.companion.test/', mode: 'follow' }] },
    ];
  });
  const h = agentHarness({ config: cfg });
  await h.start();
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.open('https://normal.contoso.test/work');

  // Open both regular and incognito companion panels and navigate them.
  await h.run({ type: 'companion-open', id: 'cg-help' });
  await h.run({ type: 'companion-open', id: 'cg-priv' });

  h.browser.save({ final: true });
  const histRaw = JSON.stringify(h.state.data.spaces['sp-a']?.history ?? []);
  assert.ok(histRaw.includes('https://normal.contoso.test/work'));
  assert.equal(histRaw.includes('help.companion.test'), false, 'regular companion panel must not enter Space history');
  assert.equal(histRaw.includes('priv.companion.test'), false, 'incognito companion panel must not enter Space history');

  // Flip sp-a to incognito in config: in-memory history must be cleared immediately and NOT
  // resurrect even if sp-a is later flipped back to non-incognito (kills mutant M3).
  const nextCfg = structuredClone(h.cfg.config);
  nextCfg.spaces.find((s) => s.id === 'sp-a')!.incognito = true;
  h.cfg.config = nextCfg;
  h.browser.configChanged();
  await h.settle();

  // Close the open tab so nothing remains in memory.
  for (const tab of h.browser.shellState().tabs) {
    await h.run({ type: 'close-item', id: tab.id });
  }
  assert.equal(
    JSON.stringify(h.browser.shellState().autocomplete).includes('normal.contoso.test'),
    false,
    'history must be cleared when a Space flips to incognito',
  );
  h.browser.save({ final: true });
  assert.equal(h.state.data.spaces['sp-a'], undefined);

  // Also navigate while incognito, close the tab, then flip sp-a back to non-incognito:
  // neither pre-incognito history (M3) nor visits during incognito (M2) may appear in memory or on disk.
  const incogTab = await h.open('https://secret-while-incog.test/page');
  await h.run({ type: 'close-item', id: incogTab });
  const restoredCfg = structuredClone(h.cfg.config);
  restoredCfg.spaces.find((s) => s.id === 'sp-a')!.incognito = false;
  h.cfg.config = restoredCfg;
  h.browser.configChanged();
  await h.settle();

  const acAfterRestore = JSON.stringify(h.browser.shellState().autocomplete);
  assert.equal(acAfterRestore.includes('normal.contoso.test'), false, 'cleared history must not resurrect when flipping back from incognito');
  assert.equal(acAfterRestore.includes('secret-while-incog.test'), false, 'visits made while incognito must never be recorded into rt.history');
  h.browser.save({ final: true });
  const savedSpaces = h.state.data.spaces;
  const savedHistAfter = JSON.stringify(savedSpaces['sp-a']?.history ?? []);
  assert.equal(savedHistAfter.includes('normal.contoso.test'), false, 'cleared history must not be persisted after flipping back');
  assert.equal(savedHistAfter.includes('secret-while-incog.test'), false, 'incognito visits must not be persisted after flipping back');
  await h.browser.shutdown();
});

test('Browser sanitizes dirty or legacy state.json history entries on restore and re-save', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-ac-dirty-'));
  try {
    const stateFile = path.join(dir, 'state.json');
    const dirtyState = {
      ...emptyState(),
      spaces: {
        'sp-a': {
          tabs: [],
          apps: {},
          history: [
            { url: 'https://clean-on-load.test/docs?code=DISKSECRET#frag', at: 1000, count: 2 },
            { url: 'https://hooks.slack.com/services/T000/B000/XXXX1234567890ABCD', at: 1100, count: 1 },
            { url: 'https://example.com/;jsessionid=ABCDEF1234567890', at: 1200, count: 1 },
            { url: 'javascript:alert(1)', at: 1300, count: 5 },
            { url: 'https://user:pass@bad.test/secret', at: 1400, count: 3 },
          ],
        },
      },
    };
    fs.writeFileSync(stateFile, JSON.stringify(dirtyState));

    const store = new StateStore({ file: stateFile });
    store.load();
    const browser = new Browser({
      engine: new FakeEngine(),
      config: { config: agentConfig(), blockedBy: null, update() {}, replaceBrokenFile() {} },
      state: store,
      extensions: { resolve: async () => null },
      ui: { confirm: async () => true, contextMenu() {} },
      build: { version: '0.0.0', commit: 'test', builtAt: '2026-01-01T00:00:00Z', channel: 'test' },
      log() {},
      now: () => 5_000,
    });
    browser.start();
    await browser.dispatch({ type: 'stage', rect: STAGE });
    await browser.dispatch({ type: 'select-space', id: 'sp-a' });
    await browser.settle();

    const ac = browser.shellState().autocomplete;
    const acJson = JSON.stringify(ac);
    assert.ok(ac.some((e) => e.url === 'https://clean-on-load.test/docs'));
    assert.ok(ac.some((e) => e.url === 'https://hooks.slack.com'));
    assert.ok(ac.some((e) => e.url === 'https://example.com'));
    assert.equal(acJson.includes('DISKSECRET'), false);
    assert.equal(acJson.includes('XXXX1234567890ABCD'), false);
    assert.equal(acJson.includes('jsessionid'), false);
    assert.equal(acJson.includes('javascript:'), false);
    assert.equal(acJson.includes('user:pass'), false);

    await browser.shutdown();
    store.flush();
    const rewritten = fs.readFileSync(stateFile, 'utf8');
    assert.equal(rewritten.includes('DISKSECRET'), false);
    assert.equal(rewritten.includes('XXXX1234567890ABCD'), false);
    assert.equal(rewritten.includes('jsessionid'), false);
    assert.equal(rewritten.includes('javascript:'), false);
    assert.equal(rewritten.includes('user:pass'), false);
    assert.ok(rewritten.includes('https://clean-on-load.test/docs'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
