import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NAMED_HOSTS, chromeUserAgent, namesItselfTo, ownUserAgent } from '../../src/core/user-agent.ts';

test("the usual user agent is Chrome's, with only the major version", () => {
  assert.equal(chromeUserAgent('156.0.8078.109'), 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36');
});

test("Bulkhead's own user agent keeps Chromium's compatibility tokens and appends Bulkhead's name, version and build", () => {
  const ua = ownUserAgent({ version: '0.2.0', build: '1366dfb', chromium: '156.0.8078.129' });
  assert.equal(ua, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Bulkhead/0.2.0 (1366dfb)');
  assert.ok(ua.startsWith(`${chromeUserAgent('156.0.8078.129')} Bulkhead/`));
  // Never leaks Electron or pretends to be Firefox.
  assert.doesNotMatch(ua, /Electron|Firefox/);
});

test('a build that is not known is left out, and nothing odd gets into the user agent', () => {
  assert.equal(
    ownUserAgent({ version: '0.2.0', build: '', chromium: '156.0.8078.129' }),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Bulkhead/0.2.0',
  );
  assert.equal(
    ownUserAgent({ version: '1.0 (beta)\r\nX: y', build: 'abc)(', chromium: '157.0.1.2;' }),
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Bulkhead/1.0betaXy (abc)',
  );
});

test("only Google's sign-in host is told Bulkhead's own name, and only exactly that host", () => {
  assert.deepEqual([...NAMED_HOSTS], ['accounts.google.com']);
  assert.equal(namesItselfTo('https://accounts.google.com/v3/signin/identifier?hl=en'), true);
  assert.equal(namesItselfTo('https://ACCOUNTS.GOOGLE.COM/'), true);
  for (const url of [
    'http://accounts.google.com/', // not secure
    'https://www.google.com/',
    'https://mail.google.com/',
    'https://gemini.google.com/',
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
