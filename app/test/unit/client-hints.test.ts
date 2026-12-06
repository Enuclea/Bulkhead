import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASIC, HintMemory, brands, hintValues, parseAcceptCh, parseDelegation, takesHints, withHints } from '../../src/core/client-hints.ts';

const FACTS = { chromium: '156.0.8078.109', platform: 'macOS', platformVersion: '27.2.1', arch: 'arm', bitness: '64' } as const;
const VALUES = hintValues(FACTS);
const names = (h: Record<string, string> | null): string => Object.keys(h ?? {}).join(' ');

test('the brand list is the one Chromium itself reports for its version', () => {
  // Read from Chromium 156 (Electron 45.5.0): navigator.userAgentData and a script's request.
  assert.deepEqual(brands('156.0.8078.109'), [
    { brand: 'Not:A-Brand', version: '8' },
    { brand: 'Chromium', version: '156' },
  ]);
  assert.deepEqual(brands('156.0.8078.109', true), [
    { brand: 'Not:A-Brand', version: '8.0.0.0' },
    { brand: 'Chromium', version: '156.0.8078.109' },
  ]);
  assert.equal(VALUES['sec-ch-ua'], '"Not:A-Brand";v="8", "Chromium";v="156"');
  assert.equal(VALUES['sec-ch-ua-full-version-list'], '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.109"');
  // The made-up brand and its place change with the major version, as Chromium's do. Chrome 158
  // reports "Not.A/Brand" at version 24.
  assert.deepEqual(brands('157.0.1.2'), [
    { brand: 'Chromium', version: '157' },
    { brand: 'Not-A.Brand', version: '99' },
  ]);
  assert.deepEqual(brands('158.0.8127.108')[0], { brand: 'Not.A/Brand', version: '24' });
});

test('it says Chromium on this platform, and never claims to be Google Chrome', () => {
  assert.equal(VALUES['sec-ch-ua-mobile'], '?0');
  assert.equal(VALUES['sec-ch-ua-platform'], '"macOS"');
  assert.equal(VALUES['sec-ch-ua-platform-version'], '"27.2.1"');
  assert.equal(VALUES['sec-ch-ua-arch'], '"arm"');
  assert.equal(VALUES['sec-ch-ua-bitness'], '"64"');
  assert.equal(VALUES['sec-ch-ua-model'], '""');
  assert.equal(VALUES['sec-ch-ua-wow64'], '?0');
  assert.equal(VALUES['sec-ch-ua-full-version'], '"156.0.8078.109"');
  assert.equal(VALUES['sec-ch-ua-form-factors'], '"Desktop"');
  assert.equal(hintValues({ ...FACTS, platformVersion: '15.4' })['sec-ch-ua-platform-version'], '"15.4.0"');
  for (const v of Object.values(VALUES)) assert.doesNotMatch(v, /Google Chrome|Electron|Bulkhead/i);
});

test('hints go only to a secure site', () => {
  assert.equal(takesHints('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(takesHints('http://localhost:8080/'), true);
  assert.equal(takesHints('http://127.0.0.1:8080/'), true);
  assert.equal(takesHints('http://app.localhost/'), true);
  assert.equal(takesHints('http://example.com/'), false);
  assert.equal(takesHints('http://127.0.0.1.example.com/'), false);
  assert.equal(takesHints('chrome-extension://abc/page.html'), false);
  assert.equal(takesHints('wss://example.com/socket'), false);
  assert.equal(takesHints('not a url'), false);
});

test('an Accept-CH header is read for the details it asks for', () => {
  // What accounts.google.com sends.
  const google = 'Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Model, Sec-CH-UA-WoW64, Sec-CH-UA-Form-Factors, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version';
  assert.deepEqual(parseAcceptCh(google), ['sec-ch-ua-full-version', 'sec-ch-ua-arch', 'sec-ch-ua-platform-version', 'sec-ch-ua-model', 'sec-ch-ua-bitness', 'sec-ch-ua-wow64', 'sec-ch-ua-full-version-list', 'sec-ch-ua-form-factors']);
  // Ones this can't answer (they aren't about the browser) are left out, as are the three always sent.
  assert.deepEqual(parseAcceptCh('Sec-CH-UA, Sec-CH-Viewport-Width, DPR, sec-ch-ua-arch , Sec-CH-Prefers-Color-Scheme'), ['sec-ch-ua-arch']);
  assert.deepEqual(parseAcceptCh(''), []);
});

test("a page's Permissions-Policy says which other sites its hints go on to", () => {
  const d = parseDelegation('ch-ua-arch=*, ch-ua-bitness=(self "https://static.example.com" "https://cdn.example.net/x"), ch-ua-model=(), ch-ua-wow64=self, camera=(), geolocation=(self "https://maps.example.com"), ch-ua-full-version-list=("https://a.example" *);report-to=x');
  assert.equal(d.get('sec-ch-ua-arch'), '*');
  assert.deepEqual(d.get('sec-ch-ua-bitness'), ['https://static.example.com', 'https://cdn.example.net']);
  assert.deepEqual(d.get('sec-ch-ua-model'), []);
  assert.deepEqual(d.get('sec-ch-ua-wow64'), []);
  assert.equal(d.get('sec-ch-ua-full-version-list'), '*');
  assert.equal(d.size, 5);
  assert.equal(parseDelegation('').size, 0);
});

test('what a site asked for is remembered, and goes to other sites only as the page allows', () => {
  const m = new HintMemory();
  const site = 'https://accounts.example.com';
  assert.deepEqual(m.detailed(site, site), []);
  m.learn(site, 'Sec-CH-UA-Arch, Sec-CH-UA-Full-Version-List', 'ch-ua-arch=*, ch-ua-full-version-list=("https://static.example.com")');
  assert.deepEqual(m.detailed(site, site), ['sec-ch-ua-arch', 'sec-ch-ua-full-version-list']);
  // Requests inside the page: its own site gets everything asked for.
  assert.deepEqual(m.detailed(site, site), ['sec-ch-ua-arch', 'sec-ch-ua-full-version-list']);
  assert.deepEqual(m.detailed('https://static.example.com', site), ['sec-ch-ua-arch', 'sec-ch-ua-full-version-list']);
  assert.deepEqual(m.detailed('https://ads.example.net', site), ['sec-ch-ua-arch']);
  // A page that asked for nothing passes nothing on, whatever the other site once asked for itself.
  assert.deepEqual(m.detailed(site, 'https://other.example.org'), []);
  assert.deepEqual(m.detailed(site, null), []);
  // A later page from the site without the header keeps the request; its own policy replaces the old one.
  m.learn(site, null, null);
  assert.deepEqual(m.detailed(site, site), ['sec-ch-ua-arch', 'sec-ch-ua-full-version-list']);
  assert.deepEqual(m.detailed('https://ads.example.net', site), []);
  // An empty header withdraws it.
  m.learn(site, '', null);
  assert.deepEqual(m.detailed(site, site), []);
  assert.equal(m.size, 0);
  // Pages with no site of their own are never remembered.
  m.learn('null', 'Sec-CH-UA-Arch', null);
  m.learn('', 'Sec-CH-UA-Arch', null);
  assert.equal(m.size, 0);
});

test('the memory is bounded: the site asked longest ago goes first', () => {
  const m = new HintMemory(3);
  for (const n of [1, 2, 3]) m.learn(`https://s${n}.example`, 'Sec-CH-UA-Arch', null);
  m.learn('https://s1.example', 'Sec-CH-UA-Arch', null); // used again: now the newest
  m.learn('https://s4.example', 'Sec-CH-UA-Arch', null);
  assert.equal(m.size, 3);
  assert.deepEqual(m.detailed('https://s2.example', 'https://s2.example'), []);
  assert.deepEqual(m.detailed('https://s1.example', 'https://s1.example'), ['sec-ch-ua-arch']);
});

// The headers Electron hands over for a page load and for a script's request (read from Electron
// 45.5.0; Host and Connection are added later, by the network code).
const PAGE_LOAD = { 'Upgrade-Insecure-Requests': '1', 'User-Agent': 'UA', Accept: 'text/html', 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-User': '?1', 'Sec-Fetch-Dest': 'document', 'Accept-Encoding': 'gzip', 'Accept-Language': 'en-US' };
const SCRIPT = { 'sec-ch-ua-platform': '"macOS"', 'User-Agent': 'UA', 'sec-ch-ua': '"Not:A-Brand";v="8", "Chromium";v="156"', 'sec-ch-ua-mobile': '?0', Accept: '*/*', 'Sec-Fetch-Site': 'same-origin', Referer: 'https://x.example/' };

test('a page load gets the three basic hints, where Chrome puts them', () => {
  const out = withHints(PAGE_LOAD, true, [], VALUES);
  assert.equal(names(out), 'sec-ch-ua sec-ch-ua-mobile sec-ch-ua-platform Upgrade-Insecure-Requests User-Agent Accept Sec-Fetch-Site Sec-Fetch-Mode Sec-Fetch-User Sec-Fetch-Dest Accept-Encoding Accept-Language');
  for (const h of BASIC) assert.equal(out![h], VALUES[h]);
  assert.equal(out!['User-Agent'], 'UA');
  // On a reload Chrome sends Cache-Control first; the hints still come right before the rest.
  const reload = withHints({ 'Cache-Control': 'max-age=0', ...PAGE_LOAD }, true, [], VALUES);
  assert.equal(names(reload).split(' ').slice(0, 5).join(' '), 'Cache-Control sec-ch-ua sec-ch-ua-mobile sec-ch-ua-platform Upgrade-Insecure-Requests');
});

test('a page load to a site that asked carries the details, in the order Chrome sends them', () => {
  const asked = parseAcceptCh('Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Model, Sec-CH-UA-WoW64, Sec-CH-UA-Form-Factors, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version');
  const out = withHints(PAGE_LOAD, true, asked, VALUES);
  // Read from Chrome 158 loading a page from a site that sent this Accept-CH.
  assert.equal(
    names(out).split(' ').slice(0, 13).join(' '),
    'sec-ch-ua sec-ch-ua-mobile sec-ch-ua-full-version sec-ch-ua-arch sec-ch-ua-platform sec-ch-ua-platform-version sec-ch-ua-model sec-ch-ua-bitness sec-ch-ua-wow64 sec-ch-ua-full-version-list sec-ch-ua-form-factors Upgrade-Insecure-Requests User-Agent',
  );
  assert.equal(out!['sec-ch-ua-full-version-list'], '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.109"');
});

test("a script's request is touched only to add details to hints Chromium already sent", () => {
  // Nothing asked for: left exactly as it is.
  assert.equal(withHints(SCRIPT, false, [], VALUES), null);
  // No basic hints on it (a WebSocket handshake, say): hints don't belong on it at all.
  assert.equal(withHints({ 'User-Agent': 'UA', Upgrade: 'websocket' }, false, ['sec-ch-ua-arch'], VALUES), null);
  const out = withHints(SCRIPT, false, parseAcceptCh('Sec-CH-UA-Arch, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version'), VALUES);
  // The order Chrome 158 uses on a fetch, the user agent among them.
  assert.equal(names(out), 'sec-ch-ua-full-version-list sec-ch-ua-platform sec-ch-ua sec-ch-ua-mobile sec-ch-ua-arch User-Agent sec-ch-ua-platform-version Accept Sec-Fetch-Site Referer');
  assert.equal(out!['User-Agent'], 'UA');
  assert.equal(out!['sec-ch-ua'], VALUES['sec-ch-ua']);
  assert.equal(out!.Referer, 'https://x.example/');
});

test('a request that already carries everything is left alone', () => {
  const full = withHints(PAGE_LOAD, true, ['sec-ch-ua-arch'], VALUES)!;
  assert.equal(withHints(full, true, ['sec-ch-ua-arch'], VALUES), null);
  const script = withHints(SCRIPT, false, ['sec-ch-ua-arch'], VALUES)!;
  assert.equal(withHints(script, false, ['sec-ch-ua-arch'], VALUES), null);
});
