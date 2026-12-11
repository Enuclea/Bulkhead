// Unit tests for site-fence request scoping (H6) across un-warped tabs, favicons,
// user popup windows, Chrome extensions, un-warped ServiceWorkers/SharedWorkers, and
// lent-origin ServiceWorker exfiltration attempts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSiteFenceRequest } from '../../src/core/site-fence.ts';

const HELD_UNIFI = [{ id: 'view-lent-unifi', sites: ['unifi.ui.com'] }];
const HELD_TWO = [
  { id: 'view-lent-unifi', sites: ['unifi.ui.com'] },
  { id: 'view-lent-jira', sites: ['acme.atlassian.net'] },
];

test('un-warped tracked view is never blocked even while another view in the Space is site-fenced', () => {
  const res = evaluateSiteFenceRequest({
    url: 'https://dash.cloudflare.com/api/v4/zones',
    resourceType: 'xhr',
    webContentsId: 42,
    initiatorOrigin: 'https://dash.cloudflare.com',
    view: { id: '42', guarded: false, sites: null },
    held: HELD_UNIFI,
  });
  assert.deepEqual(res, { block: false });
});

test('browser-internal session.fetch (favicon) from an un-fenced view is never blocked or prompted by H6', () => {
  const res = evaluateSiteFenceRequest({
    url: 'https://console.aws.amazon.com/favicon.ico',
    resourceType: 'other',
    webContentsId: undefined,
    initiatorOrigin: undefined,
    referrer: '',
    internalFetchOwner: { id: '42', sites: null },
    held: HELD_UNIFI,
  });
  assert.deepEqual(res, { block: false });
});

test('browser-internal session.fetch (favicon) from a site-fenced lent view is strictly fenced (direct and redirect hops)', () => {
  const inFence = evaluateSiteFenceRequest({
    url: 'https://unifi.ui.com/favicon.ico',
    resourceType: 'other',
    webContentsId: undefined,
    initiatorOrigin: undefined,
    referrer: '',
    internalFetchOwner: { id: 'view-lent-unifi', sites: ['unifi.ui.com'] },
    held: HELD_TWO,
  });
  assert.deepEqual(inFence, { block: false });

  const exfil = evaluateSiteFenceRequest({
    url: 'https://evil-fav.example/leak?d=SECRET',
    resourceType: 'other',
    webContentsId: undefined,
    initiatorOrigin: undefined,
    referrer: '',
    internalFetchOwner: { id: 'view-lent-unifi', sites: ['unifi.ui.com'] },
    held: HELD_TWO,
  });
  assert.deepEqual(exfil, {
    block: true,
    what: 'request',
    detail: 'favicon',
    targets: ['view-lent-unifi'],
  });
});

test('user-opened popup BrowserWindow (OAuth / SSO) belonging to an un-guarded view is never blocked by H6', () => {
  const res = evaluateSiteFenceRequest({
    url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    resourceType: 'mainFrame',
    webContentsId: 99,
    popupOwner: { id: '42', sites: null },
    held: HELD_UNIFI,
  });
  assert.deepEqual(res, { block: false });

  const xhr = evaluateSiteFenceRequest({
    url: 'https://dash.cloudflare.com/oauth/token',
    resourceType: 'xhr',
    webContentsId: 99,
    popupOwner: { id: '42', sites: null },
    held: HELD_UNIFI,
  });
  assert.deepEqual(xhr, { block: false });
});

test('Chrome extension background/worker/popup requests are never blocked by H6', () => {
  for (const req of [
    {
      url: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/popup.html',
      resourceType: 'mainFrame',
      webContentsId: 77,
    },
    {
      url: 'https://my.1password.com/api/v1/items',
      resourceType: 'xhr',
      webContentsId: undefined,
      initiatorOrigin: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa',
    },
    {
      url: 'https://api.extension.example/sync',
      resourceType: 'xhr',
      webContentsId: 78,
      webContentsUrl: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/background.html',
    },
  ]) {
    assert.deepEqual(
      evaluateSiteFenceRequest({ ...req, held: HELD_UNIFI }),
      { block: false },
      `expected extension request to pass: ${req.url}`,
    );
  }
});

test('un-warped tab ServiceWorker / SharedWorker fetches and sw.js registration/update suffer zero blocks', () => {
  // SW registration/update with un-warped initiatorOrigin
  assert.deepEqual(
    evaluateSiteFenceRequest({
      url: 'https://dash.cloudflare.com/sw.js',
      resourceType: 'script',
      webContentsId: undefined,
      initiatorOrigin: 'https://dash.cloudflare.com',
      referrer: 'https://dash.cloudflare.com/',
      held: HELD_UNIFI,
    }),
    { block: false },
  );

  // Browser-initiated SW update check with empty initiatorOrigin and resourceType 'script'
  assert.deepEqual(
    evaluateSiteFenceRequest({
      url: 'https://dash.cloudflare.com/sw.js',
      resourceType: 'script',
      webContentsId: undefined,
      initiatorOrigin: undefined,
      referrer: '',
      held: HELD_UNIFI,
    }),
    { block: false },
  );

  // Un-warped origin ServiceWorker / SharedWorker cross-origin XHR/fetch
  assert.deepEqual(
    evaluateSiteFenceRequest({
      url: 'https://api.cloudflare.com/client/v4/zones',
      resourceType: 'xhr',
      webContentsId: undefined,
      initiatorOrigin: 'https://dash.cloudflare.com',
      referrer: 'https://dash.cloudflare.com/',
      held: HELD_UNIFI,
    }),
    { block: false },
  );

  // Un-warped origin SW fetch where initiatorOrigin is absent but referrer identifies the un-warped origin
  assert.deepEqual(
    evaluateSiteFenceRequest({
      url: 'https://s3.us-east-1.amazonaws.com/bucket/item',
      resourceType: 'xhr',
      webContentsId: undefined,
      initiatorOrigin: undefined,
      referrer: 'https://console.aws.amazon.com/s3/home',
      held: HELD_UNIFI,
    }),
    { block: false },
  );
});

test('lent-origin ServiceWorker out-of-fence exfiltration IS blocked and attributed ONLY to matching held view(s)', () => {
  const res = evaluateSiteFenceRequest({
    url: 'https://evil.example/sw-leak',
    resourceType: 'xhr',
    webContentsId: undefined,
    initiatorOrigin: 'https://unifi.ui.com',
    referrer: 'https://unifi.ui.com/',
    held: HELD_TWO,
  });
  assert.deepEqual(res, {
    block: true,
    what: 'request',
    detail: 'worker:xhr',
    targets: ['view-lent-unifi'],
  });

  // Same-fence fetch from the lent-origin ServiceWorker is allowed
  const ok = evaluateSiteFenceRequest({
    url: 'https://api.unifi.ui.com/v1/devices',
    resourceType: 'xhr',
    webContentsId: undefined,
    initiatorOrigin: 'https://unifi.ui.com',
    referrer: 'https://unifi.ui.com/',
    held: HELD_TWO,
  });
  assert.deepEqual(ok, { block: false });
});

test('opaque/absent initiator on guarded request type keeps conservative H6 fencing', () => {
  const res = evaluateSiteFenceRequest({
    url: 'https://evil.example/opaque-beacon',
    resourceType: 'xhr',
    webContentsId: undefined,
    initiatorOrigin: 'null',
    referrer: '',
    held: HELD_TWO,
  });
  assert.deepEqual(res, {
    block: true,
    what: 'request',
    detail: 'worker:xhr',
    targets: ['view-lent-unifi', 'view-lent-jira'],
  });
});

test('lent tracked view still blocks chrome-extension:// probes and blob/data mainFrame navigations', () => {
  const extProbe = evaluateSiteFenceRequest({
    url: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/manifest.json',
    resourceType: 'xhr',
    webContentsId: 10,
    view: { id: '10', guarded: true, sites: ['unifi.ui.com'] },
    held: HELD_UNIFI,
  });
  assert.deepEqual(extProbe, {
    block: true,
    what: 'request',
    detail: 'xhr',
    targets: ['10'],
  });

  const blobNav = evaluateSiteFenceRequest({
    url: 'blob:https://unifi.ui.com/1234',
    resourceType: 'mainFrame',
    webContentsId: 10,
    view: { id: '10', guarded: true, sites: ['unifi.ui.com'] },
    held: HELD_UNIFI,
  });
  assert.deepEqual(blobNav, {
    block: true,
    what: 'navigation',
    detail: 'page',
    targets: ['10'],
  });
});
