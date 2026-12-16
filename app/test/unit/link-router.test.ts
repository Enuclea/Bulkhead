// Unit tests for picker-first external link routing (core/link-router.ts) and config schema round-trip.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EPHEMERAL_INCOGNITO_SPACE_ID,
  extractExternalUrlFromArgv,
  normalizeExternalUrl,
  normalizeLinkHost,
  removeLinkRule,
  resolveExternalLink,
  splitUrlForDisplay,
  upsertLinkRule,
  visiblePickerSpaces,
  type PickerSpaceInput,
} from '../../src/core/link-router.ts';
import { validateConfig, defaultConfig } from '../../src/config/schema.ts';
import { shouldShowOverlay } from '../../src/core/overlay-bounds.ts';
import { parseCommand } from '../../src/browser/shell-state.ts';

const SPACES: PickerSpaceInput[] = [
  { id: 'sp-alpha', name: 'Alpha', color: '#44a8e7', privacyLockExempt: true },
  { id: 'sp-bravo', name: 'Bravo', color: '#5cb572', privacyLockExempt: false },
  { id: 'sp-incog', name: 'Scratch', color: '#818c97', incognito: true, privacyLockExempt: true },
  { id: 'sp-ghost', name: 'Ghosted', color: '#818c97', ghostedExpiresAt: '2027-01-15', privacyLockExempt: false },
];

test('normalizeExternalUrl accepts only http(s) URLs with normalized lowercase hostnames', () => {
  assert.deepEqual(normalizeExternalUrl('https://Admin.Microsoft.COM./path?a=1#h'), {
    url: 'https://admin.microsoft.com./path?a=1#h',
    host: 'admin.microsoft.com',
  });
  assert.deepEqual(normalizeExternalUrl('  http://127.0.0.1:8080/test  '), {
    url: 'http://127.0.0.1:8080/test',
    host: '127.0.0.1',
  });
  for (const bad of [
    '',
    '   ',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<h1>hi</h1>',
    'blob:https://example.com/123',
    'chrome://settings',
    'chrome-extension://abcdef/page.html',
    'about:blank',
    'mailto:dan@example.com',
    'https://example.com/\nfoo',
    'not-a-url',
    null,
    42,
  ]) {
    assert.equal(normalizeExternalUrl(bad), null, `expected reject for ${JSON.stringify(bad)}`);
  }
});

test('normalizeLinkHost validates clean hostnames and rejects URLs/paths/control chars', () => {
  assert.equal(normalizeLinkHost('  Dash.Cloudflare.COM. '), 'dash.cloudflare.com');
  assert.equal(normalizeLinkHost('localhost'), 'localhost');
  assert.equal(normalizeLinkHost('127.0.0.1'), '127.0.0.1');
  for (const bad of ['', 'https://example.com', 'example.com/path', 'example.com:8443', 'user@example.com', 'bad host', 'a\nb.com']) {
    assert.equal(normalizeLinkHost(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('extractExternalUrlFromArgv skips flags and picks the first valid http(s) URL', () => {
  assert.equal(extractExternalUrlFromArgv(['--user-data-dir=/tmp/x', '--bypass-link-rules', 'https://example.com/a']), 'https://example.com/a');
  assert.equal(extractExternalUrlFromArgv(['--flag', 'javascript:alert(1)', 'file:///tmp/x']), null);
  assert.equal(extractExternalUrlFromArgv(['--url=https://ignored.example/', 'http://127.0.0.1:9000/ok']), 'http://127.0.0.1:9000/ok');
});

test('resolveExternalLink is strictly picker-first with zero default auto-matching', () => {
  const res = resolveExternalLink({
    url: 'https://admin.microsoft.com/Adminportal/Home',
    rules: [],
    spaces: SPACES,
    privacyLocked: false,
  });
  assert.deepEqual(res, {
    action: 'pick',
    url: 'https://admin.microsoft.com/Adminportal/Home',
    host: 'admin.microsoft.com',
    lockedRuleSuppressed: false,
    bypassedRule: false,
    staleRuleSpaceId: null,
  });
});

test('resolveExternalLink opens directly only when an explicit host rule matches an active normal Space', () => {
  const res = resolveExternalLink({
    url: 'https://PORTAL.Example.COM/tickets/42',
    rules: [{ host: 'portal.example.com', space: 'sp-bravo' }],
    spaces: SPACES,
    privacyLocked: false,
  });
  assert.deepEqual(res, {
    action: 'open',
    url: 'https://portal.example.com/tickets/42',
    host: 'portal.example.com',
    spaceId: 'sp-bravo',
  });
});

test('resolveExternalLink respects bypassRules even when an explicit host rule exists', () => {
  const res = resolveExternalLink({
    url: 'https://portal.example.com/tickets/42',
    rules: [{ host: 'portal.example.com', space: 'sp-bravo' }],
    spaces: SPACES,
    privacyLocked: false,
    bypassRules: true,
  });
  assert.equal(res.action, 'pick');
  assert.equal(res.bypassedRule, true);
  assert.equal(res.lockedRuleSuppressed, false);
});

test('resolveExternalLink never auto-routes to Ghosted, deleted, or incognito Spaces', () => {
  for (const staleSpace of ['sp-ghost', 'sp-deleted', 'sp-incog']) {
    const res = resolveExternalLink({
      url: 'https://app.example.com/',
      rules: [{ host: 'app.example.com', space: staleSpace }],
      spaces: SPACES,
      privacyLocked: false,
    });
    assert.equal(res.action, 'pick', `expected fallback to pick for ${staleSpace}`);
    assert.equal(res.staleRuleSpaceId, staleSpace);
  }
});

test('Privacy Lock suppresses rules to non-exempt Spaces and allows rules to exempt Spaces', () => {
  const locked = resolveExternalLink({
    url: 'https://bravo.example.com/',
    rules: [{ host: 'bravo.example.com', space: 'sp-bravo' }],
    spaces: SPACES,
    privacyLocked: true,
  });
  assert.equal(locked.action, 'pick');
  assert.equal(locked.lockedRuleSuppressed, true);

  const exempt = resolveExternalLink({
    url: 'https://alpha.example.com/',
    rules: [{ host: 'alpha.example.com', space: 'sp-alpha' }],
    spaces: SPACES,
    privacyLocked: true,
  });
  assert.deepEqual(exempt, {
    action: 'open',
    url: 'https://alpha.example.com/',
    host: 'alpha.example.com',
    spaceId: 'sp-alpha',
  });
});

test('visiblePickerSpaces excludes Ghosted Spaces and hides non-exempt Spaces under Privacy Lock', () => {
  assert.deepEqual(
    visiblePickerSpaces(SPACES, false).map((s) => s.id),
    ['sp-alpha', 'sp-bravo', 'sp-incog'],
  );
  assert.deepEqual(
    visiblePickerSpaces(SPACES, true).map((s) => s.id),
    ['sp-alpha', 'sp-incog'],
  );
});

test('upsertLinkRule and removeLinkRule manage canonical host rules cleanly', () => {
  let rules = upsertLinkRule(undefined, 'Docs.Example.com.', 'sp-alpha');
  assert.deepEqual(rules, [{ host: 'docs.example.com', space: 'sp-alpha' }]);
  rules = upsertLinkRule(rules, 'docs.example.com', 'sp-bravo');
  assert.deepEqual(rules, [{ host: 'docs.example.com', space: 'sp-bravo' }]);
  rules = upsertLinkRule(rules, 'other.example.com', 'sp-alpha');
  assert.equal(rules.length, 2);
  rules = removeLinkRule(rules, 'DOCS.EXAMPLE.COM');
  assert.deepEqual(rules, [{ host: 'other.example.com', space: 'sp-alpha' }]);
});

test('splitUrlForDisplay separates prefix, hostname, and suffix for phishing-safe rendering', () => {
  assert.deepEqual(splitUrlForDisplay('https://login.evil-example.com:8443/auth?next=1'), {
    prefix: 'https://',
    host: 'login.evil-example.com',
    suffix: ':8443/auth?next=1',
  });
  assert.deepEqual(splitUrlForDisplay('https://example.com/'), {
    prefix: 'https://',
    host: 'example.com',
    suffix: '',
  });
});

test('config schema validates link_rules and gracefully tolerates unknown/stale Spaces', () => {
  const cfg = defaultConfig();
  const checked = validateConfig({
    ...cfg,
    link_rules: [
      { host: 'Portal.Work.Example', space: 'sp-work' },
      { host: 'portal.work.example', space: 'sp-personal' }, // duplicate -> warn + keep first
      { host: 'stale.example.com', space: 'sp-nonexistent' }, // stale -> warn + keep so UI shows stale
      { host: 'https://bad-host/x', space: 'sp-work' }, // invalid host -> warn + drop
    ],
  });
  assert.ok(checked.config, 'config with stale/duplicate link_rules should still validate without error');
  assert.deepEqual(checked.config.link_rules, [
    { host: 'portal.work.example', space: 'sp-work' },
    { host: 'stale.example.com', space: 'sp-nonexistent' },
  ]);
  assert.ok(checked.issues.some((i) => i.level === 'warning' && i.path.startsWith('link_rules')));

  const badType = validateConfig({ ...cfg, link_rules: 'not-a-list' });
  assert.equal(badType.config, null);
  assert.ok(badType.issues.some((i) => i.level === 'error' && i.path === 'link_rules'));
});

test('floating overlay hides when Space Picker or Settings cover is active, and commands validate', () => {
  assert.equal(shouldShowOverlay({ notice: 'Downloaded notes.txt', linkPicker: { id: 'lnk-1' } }), false);
  assert.equal(shouldShowOverlay({ notice: 'Downloaded notes.txt', settings: { open: true } }), false);
  assert.equal(shouldShowOverlay({ notice: 'Downloaded notes.txt' }), true);
  assert.ok(EPHEMERAL_INCOGNITO_SPACE_ID.includes('@'));
  assert.deepEqual(parseCommand({ type: 'link-pick-space', spaceId: 'sp-work', remember: true }), {
    type: 'link-pick-space',
    spaceId: 'sp-work',
    remember: true,
  });
  assert.deepEqual(parseCommand({ type: 'link-pick-incognito' }), { type: 'link-pick-incognito' });
  assert.deepEqual(parseCommand({ type: 'link-pick-cancel' }), { type: 'link-pick-cancel' });
  assert.deepEqual(parseCommand({ type: 'settings-open' }), { type: 'settings-open' });
  assert.deepEqual(parseCommand({ type: 'settings-close' }), { type: 'settings-close' });
  assert.deepEqual(parseCommand({ type: 'link-rule-set', host: 'example.com', spaceId: 'sp-work' }), {
    type: 'link-rule-set',
    host: 'example.com',
    spaceId: 'sp-work',
  });
  assert.deepEqual(parseCommand({ type: 'link-rule-delete', host: 'example.com' }), {
    type: 'link-rule-delete',
    host: 'example.com',
  });
});
