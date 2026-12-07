import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockedSiteOf, isLocalOrPrivateHost, isSharedMultiTenantHost, mayVisit, navigationRefusal, normalizeSites, siteAllowed, sitePattern, siteRefusal, suggestSites } from '../../src/core/sites.ts';

test('an entry is a host; "*." in front, a port, a path or a whole address read the same', () => {
  assert.equal(sitePattern('microsoft.com'), 'microsoft.com');
  assert.equal(sitePattern('*.Microsoft.com'), 'microsoft.com');
  assert.equal(sitePattern('https://Admin.Example.com:8443/path?x=1'), 'admin.example.com');
  assert.equal(sitePattern('example.com:8080/x'), 'example.com');
  assert.equal(sitePattern('127.0.0.1'), '127.0.0.1');
  assert.equal(sitePattern('localhost'), 'localhost');
  assert.equal(sitePattern('[::1]:9000'), '[::1]');
  // A hosting name whose customers each get a name under it is yours to list, if you mean it.
  assert.equal(sitePattern('*.sharepoint.com'), 'sharepoint.com');
});

test('what would cover a whole ending, or is not a site at all, is never an entry', () => {
  for (const bad of ['', '   ', 'com', '*', '*.com', 'co.uk', '*.co.uk', 'internal', 'exa mple.com', 'exa$mple.com', '-x.com', '999.1.1.1', 'file:///etc/passwd', 'javascript:alert(1)', 'chrome-extension://abc/x', '.', 'a..b.com', 'x'.repeat(301)]) {
    assert.equal(sitePattern(bad), null, JSON.stringify(bad));
  }
});

test('a typed list keeps only sites, once each', () => {
  assert.deepEqual(normalizeSites('https://Example.com/path, *.contoso.net  127.0.0.1 example.com com nope!'), ['example.com', 'contoso.net', '127.0.0.1']);
  assert.deepEqual(normalizeSites(['*.a.test', 7 as unknown as string, 'b.test']), ['a.test', 'b.test']);
  assert.equal(normalizeSites(Array.from({ length: 200 }, (_, i) => `s${i}.test`)).length, 64);
});

test('a site covers itself and what is under it, and nothing that only looks like it', () => {
  const sites = normalizeSites('example.com contoso.net 127.0.0.1 [::1]');
  for (const ok of ['https://example.com/', 'https://admin.example.com/x', 'http://a.b.example.com:8080/', 'wss://live.contoso.net/socket', 'http://127.0.0.1:8080/', 'http://[::1]:3000/', 'https://EXAMPLE.com./', 'about:blank', 'about:srcdoc', 'blob:https://admin.example.com/1b2c']) {
    assert.equal(siteAllowed(sites, ok), true, ok);
  }
  for (const no of [
    'https://example.com.evil.net/',
    'https://notexample.com/',
    'https://evil.net/?example.com',
    'https://example.com@evil.net/',
    'https://evil.net/#https://example.com/',
    'http://1.127.0.0.1/',
    'http://127.0.0.2/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>1</script>',
    'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/popup.html',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com/',
    'blob:https://evil.net/1b2c',
    'blob:blob:https://example.com/x',
    'about:config',
    'ftp://example.com/',
    '',
    'not a url',
  ]) {
    assert.equal(siteAllowed(sites, no), false, no);
  }
  // No list, nothing but an empty page.
  assert.equal(siteAllowed([], 'https://example.com/'), false);
  assert.equal(siteAllowed([], 'about:blank'), true);
});

test('a refusal names the host and the list, so an agent can say what to ask for', () => {
  assert.equal(siteRefusal(['a.test', 'b.test'], 'https://evil.example/x?token=1'), "evil.example isn't one of the sites this is lent for (a.test, b.test)");
  assert.match(siteRefusal([], 'nonsense'), /that address isn't one of the sites this is lent for \(none\)/);
});

test("the site suggested for a page is its owner's name, never an ending shared by strangers", () => {
  assert.deepEqual(suggestSites('https://admin.microsoft.com/#/users'), ['microsoft.com']);
  assert.deepEqual(suggestSites('https://a.b.example.co.uk/'), ['example.co.uk']);
  assert.deepEqual(suggestSites('https://contoso.sharepoint.com/sites/x'), ['contoso.sharepoint.com']);
  assert.deepEqual(suggestSites('https://x.y.github.io/'), ['y.github.io']);
  assert.deepEqual(suggestSites('https://deep.x.my.site.com/'), ['x.my.site.com']);
  assert.deepEqual(suggestSites('http://127.0.0.1:8080/x'), ['127.0.0.1']);
  assert.deepEqual(suggestSites('http://localhost:3000/'), ['localhost']);
  assert.deepEqual(suggestSites('https://sharepoint.com/'), []);
  assert.deepEqual(suggestSites('about:blank'), []);
  assert.deepEqual(suggestSites('file:///etc/passwd'), []);
});

test('without a list a lent page may go anywhere on the web, and nowhere else', () => {
  for (const url of ['https://example.com/', 'http://10.0.0.1:8080/x', 'wss://example.com/socket', 'about:blank', 'about:srcdoc', 'blob:https://example.com/1b2c']) assert.equal(mayVisit(null, url), true, url);
  for (const url of [
    'file:///etc/passwd',
    'chrome-extension://abcdef/menu.html',
    'chrome://settings',
    'devtools://devtools/bundled/x',
    'javascript:alert(1)',
    'data:text/html,<p>x',
    'view-source:https://example.com',
    'blob:blob:https://example.com/1',
    'blob:chrome-extension://abc/1',
    'ftp://example.com/',
    'zoommtg://join',
    'mailto:a@example.com',
    '',
    'not a url',
  ]) {
    assert.equal(mayVisit(null, url), false, url);
  }
  // With a list it is the list.
  assert.equal(mayVisit(['example.com'], 'https://app.example.com/'), true);
  assert.equal(mayVisit(['example.com'], 'https://example.org/'), false);
  assert.equal(mayVisit(['example.com'], 'file:///etc/passwd'), false);
});

test('an agent sends a page only to http, https or an empty page, and then only within the list', () => {
  assert.equal(navigationRefusal(null, 'https://example.com/a'), null);
  assert.equal(navigationRefusal(null, 'http://localhost:3000/'), null);
  assert.equal(navigationRefusal(null, 'about:blank'), null);
  assert.equal(navigationRefusal(['example.com'], 'https://app.example.com/a'), null);
  assert.equal(navigationRefusal(['example.com'], 'about:blank'), null);
  assert.match(navigationRefusal(['example.com'], 'https://evil.example.org/')!, /evil\.example\.org isn't one of the sites this is lent for \(example\.com\)/);
  for (const url of ['file:///etc/passwd', 'chrome-extension://abc/x.html', 'javascript:alert(1)', 'data:text/html,x', 'chrome://settings', 'devtools://devtools/x', 'view-source:https://example.com/', 'blob:https://example.com/1', 'about:srcdoc', 'ws://example.com/']) {
    assert.match(navigationRefusal(null, url)!, /only open http and https/, url);
    assert.match(navigationRefusal(['example.com'], url)!, /only open http and https/, url);
  }
  assert.match(navigationRefusal(null, 'not a url')!, /isn't an address/);
  for (const url of ['', undefined, null, 7, {}]) assert.match(navigationRefusal(null, url)!, /address is needed/);
});

test('blockedSiteOf returns the exact host only (never widens multi-tenant domains, never leaks paths/queries/credentials)', () => {
  assert.deepEqual(blockedSiteOf('https://user:secret@dashboard-cdn.app-assets.example:8443/dashboard/assets/assetMap-123.json?token=abc#frag'), {
    site: 'dashboard-cdn.app-assets.example',
    host: 'dashboard-cdn.app-assets.example',
  });
  // Multi-tenant cloud/SaaS hosts NEVER widen to parent domains; allowing one bucket keeps siblings blocked.
  const multiTenant: [string, string][] = [
    ['https://attacker-bucket.s3.amazonaws.com/x', 'https://other-bucket.s3.amazonaws.com/x'],
    ['https://attacker.s3.us-east-1.amazonaws.com/x', 'https://other.s3.us-east-1.amazonaws.com/x'],
    ['https://abc.execute-api.us-east-1.amazonaws.com/x', 'https://def.execute-api.us-east-1.amazonaws.com/x'],
    ['https://attacker.blob.core.windows.net/x', 'https://victim.blob.core.windows.net/x'],
    ['https://attacker.storage.googleapis.com/x', 'https://victim.storage.googleapis.com/x'],
    ['https://xyz.lambda-url.us-east-1.on.aws/x', 'https://abc.lambda-url.us-east-1.on.aws/x'],
    ['https://attacker.supabase.co/rest/v1', 'https://victim.supabase.co/rest/v1'],
    ['https://attacker.firebaseio.com/a.json', 'https://victim.firebaseio.com/a.json'],
    ['https://pub-a.r2.dev/a.json', 'https://pub-b.r2.dev/a.json'],
    ['https://a.onrender.com/x', 'https://b.onrender.com/x'],
    ['https://a.fly.dev/x', 'https://b.fly.dev/x'],
    ['https://a.m.pipedream.net/x', 'https://b.m.pipedream.net/x'],
  ];
  for (const [reqUrl, siblingUrl] of multiTenant) {
    const got = blockedSiteOf(reqUrl);
    assert.ok(got, reqUrl);
    assert.equal(got.site, new URL(reqUrl).hostname);
    assert.equal(siteAllowed([got.site], reqUrl), true, reqUrl);
    assert.equal(siteAllowed([got.site], siblingUrl), false, siblingUrl);
  }
  assert.deepEqual(blockedSiteOf('http://2130706433/secret'), { site: '127.0.0.1', host: '127.0.0.1' });
  assert.deepEqual(blockedSiteOf('http://0x7f.1/secret'), { site: '127.0.0.1', host: '127.0.0.1' });
  assert.deepEqual(blockedSiteOf('http://localhost:4567/manifest.json?k=v'), { site: 'localhost', host: 'localhost' });
  assert.deepEqual(blockedSiteOf('blob:https://cdn.app-assets.example/uuid-1'), { site: 'cdn.app-assets.example', host: 'cdn.app-assets.example' });
  assert.deepEqual(blockedSiteOf('wss://live.app-assets.example/ws?auth=1'), { site: 'live.app-assets.example', host: 'live.app-assets.example' });
  for (const bad of ['file:///etc/passwd', 'chrome-extension://abc/page.html', 'data:text/html,hi', 'javascript:alert(1)', 'about:blank', 'not a url']) {
    assert.equal(blockedSiteOf(bad), null, bad);
  }
});

test('isLocalOrPrivateHost identifies loopback, private LAN, link-local/IMDS, CGNAT, and .local/.internal hosts', () => {
  for (const priv of [
    '127.0.0.1', '127.255.255.254', '2130706433', '0x7f.1', '0.0.0.0',
    'localhost', 'api.localhost', 'printer.local', 'svc.internal', 'router.home.arpa',
    'router.lan', 'nas.home', 'box.localdomain', 'app.corp', 'wiki.intranet', 'mini.tail9.ts.net',
    '127.0.0.1.nip.io', '10.0.0.1.sslip.io', '127.0.0.1.xip.io', 'localtest.me', 'app.localtest.me', 'lvh.me',
    '10.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1',
    '100.64.0.1', '100.127.255.254', '169.254.169.254', '224.0.0.1', '255.255.255.255',
    '[::1]', '[::]', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]',
    '[::ffff:169.254.169.254]', '[::ffff:10.0.0.1]', '[fe80::1]', '[fc00::1]', '[fd12:3456::1]', '[ff02::1]',
  ]) {
    assert.equal(isLocalOrPrivateHost(priv), true, priv);
  }
  for (const pub of [
    'dashboard-cdn.app-assets.example', 'app-assets.example', '1.1.1.1', '8.8.8.8',
    '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '[2606:4700:4700::1111]',
  ]) {
    assert.equal(isLocalOrPrivateHost(pub), false, pub);
  }
});

test('isSharedMultiTenantHost blocks bare multi-tenant hosts while allowing specific tenant subdomains', () => {
  for (const bare of [
    'amazonaws.com', 's3.amazonaws.com', 's3.us-east-1.amazonaws.com', 's3-us-west-2.amazonaws.com',
    'execute-api.us-east-1.amazonaws.com', 'storage.googleapis.com', 'googleapis.com',
    'core.windows.net', 'blob.core.windows.net', 'on.aws', 'supabase.co', 'firebaseio.com',
    'r2.dev', 'onrender.com', 'fly.dev', 'pipedream.net', 'cloudfront.net', 'github.io',
  ]) {
    assert.equal(isSharedMultiTenantHost(bare), true, bare);
  }
  for (const tenant of [
    'my-bucket.s3.amazonaws.com', 'my-bucket.s3.us-east-1.amazonaws.com', 'd123.cloudfront.net',
    'tenant.supabase.co', 'dashboard-cdn.app-assets.example', 'app.payments.example',
  ]) {
    assert.equal(isSharedMultiTenantHost(tenant), false, tenant);
  }
});

test('M-6: suggestSites preserves full tenant hostname on multi-tenant SaaS & cloud hosts', () => {
  const cases: Array<[string, string]> = [
    ['https://contoso.my.salesforce.com/lightning/page/home', 'contoso.my.salesforce.com'],
    ['https://acct.blob.core.windows.net/container/item', 'acct.blob.core.windows.net'],
    ['https://contoso.okta.com/app/UserHome', 'contoso.okta.com'],
    ['https://tenant-bucket.s3.amazonaws.com/key', 'tenant-bucket.s3.amazonaws.com'],
    ['https://tenant-bucket.s3.us-east-1.amazonaws.com/key', 'tenant-bucket.s3.us-east-1.amazonaws.com'],
    ['https://contoso.crm.dynamics.com/main.aspx', 'contoso.crm.dynamics.com'],
    ['https://app.azurestaticapps.net/dashboard', 'app.azurestaticapps.net'],
  ];
  for (const [url, expected] of cases) {
    assert.deepEqual(suggestSites(url), [expected], url);
  }
});
