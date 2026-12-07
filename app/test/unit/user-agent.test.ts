import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NAMED_HOSTS, chromeUserAgent, namesItselfTo, ownUserAgent, withoutHints } from '../../src/core/user-agent.ts';

test("the usual user agent is Chrome's, with only the major version", () => {
  assert.equal(chromeUserAgent('156.0.8078.109'), 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36');
});

test("Bulkhead's own user agent names the engine, then itself with its version and build", () => {
  const ua = ownUserAgent({ version: '0.1.0', build: '8cd20bd', chromium: '156.0.8078.109' });
  assert.equal(ua, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; Chromium 156.0.8078.109) Bulkhead/0.1.0 (8cd20bd)');
  // It is nobody else's: not Chrome's, Safari's or Firefox's.
  assert.doesNotMatch(ua, /Chrome\/|Safari\/|AppleWebKit|Gecko|Firefox|Electron/);
});

test('a build that is not known is left out, and nothing odd gets into the user agent', () => {
  assert.equal(ownUserAgent({ version: '0.1.0', build: '', chromium: '156.0.8078.109' }), 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; Chromium 156.0.8078.109) Bulkhead/0.1.0');
  assert.equal(ownUserAgent({ version: '1.0 (beta)\r\nX: y', build: 'abc)(', chromium: '157.0.1.2;' }), 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; Chromium 157.0.1.2) Bulkhead/1.0betaXy (abc)');
});

test("only Google's sign-in host is told Bulkhead's own name, and only exactly that host", () => {
  assert.deepEqual([...NAMED_HOSTS], ['accounts.google.com']);
  assert.equal(namesItselfTo('https://accounts.google.com/v3/signin/identifier?hl=en'), true);
  assert.equal(namesItselfTo('https://ACCOUNTS.GOOGLE.COM/'), true);
  for (const url of [
    'http://accounts.google.com/', // not secure
    'https://www.google.com/',
    'https://mail.google.com/',
    'https://myaccount.google.com/',
    'https://accounts.google.com.example.com/', // someone else's
    'https://accounts.google.com@example.com/', // the host is example.com
    'https://x.accounts.google.com/',
    'about:blank',
    'not a url',
  ])
    assert.equal(namesItselfTo(url), false, url);
});

test('a test can name a host on this machine', () => {
  assert.equal(namesItselfTo('http://own.localhost:8123/hints', ['own.localhost']), true);
  assert.equal(namesItselfTo('http://127.0.0.1:8123/hints', ['own.localhost']), false);
  assert.equal(namesItselfTo('https://accounts.google.com/', ['own.localhost']), false);
});

test("a request under Bulkhead's own name carries no client hints", () => {
  const out = withoutHints({ Host: 'accounts.google.com', 'sec-ch-ua': '"Chromium";v="156"', 'Sec-CH-UA-Mobile': '?0', 'sec-ch-ua-platform': '"macOS"', 'User-Agent': 'x', Accept: '*/*' });
  assert.deepEqual(out, { Host: 'accounts.google.com', 'User-Agent': 'x', Accept: '*/*' });
  assert.deepEqual(Object.keys(out!), ['Host', 'User-Agent', 'Accept']);
  assert.equal(withoutHints({ Host: 'a', 'User-Agent': 'x' }), null);
});
