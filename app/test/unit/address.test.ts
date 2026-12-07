import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_APP_URL, displayUrl, hostOf, isAllowedUrl, pasteAndGo, pastedText, toUrl, validateAppUrl, validateTemplateAppUrl } from '../../src/core/address.ts';

test('an address stays an address', () => {
  assert.equal(toUrl('https://admin.microsoft.com/'), 'https://admin.microsoft.com/');
  assert.equal(toUrl('admin.microsoft.com'), 'https://admin.microsoft.com');
  assert.equal(toUrl('entra.microsoft.com/#view/Users'), 'https://entra.microsoft.com/#view/Users');
  assert.equal(toUrl('localhost:3000/x'), 'http://localhost:3000/x');
  assert.equal(toUrl('192.168.1.1'), 'http://192.168.1.1');
  assert.equal(toUrl('  example.com  '), 'https://example.com');
  assert.equal(toUrl('about:blank'), 'about:blank');
});

test('anything else is a search', () => {
  assert.equal(toUrl('how to reset mfa'), 'https://www.google.com/search?q=how%20to%20reset%20mfa');
  assert.equal(toUrl('contoso'), 'https://www.google.com/search?q=contoso');
  assert.equal(toUrl('what is 1.5 + 2'), 'https://www.google.com/search?q=what%20is%201.5%20%2B%202');
  assert.equal(toUrl('a b', 'https://duckduckgo.com/?q={query}'), 'https://duckduckgo.com/?q=a%20b');
  assert.equal(toUrl('   '), null);
});

test('schemes that run code or read the disk are refused', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd', 'chrome://settings', 'about:config', 'view-source:https://x.test', 'ftp://x.test/']) {
    assert.equal(toUrl(bad), null, bad);
  }
  assert.equal(isAllowedUrl('https://x.test/'), true);
  assert.equal(isAllowedUrl('http://x.test/'), true);
  assert.equal(isAllowedUrl('about:blank'), true);
  assert.equal(isAllowedUrl('javascript:1'), false);
  assert.equal(isAllowedUrl('not a url'), false);
});

test('a link broken across lines pastes whole, as in Chrome', () => {
  // A sign-in link as a terminal draws it: broken at the window's edge, each line padded out.
  const link = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x.apps.googleusercontent.com&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=eyJwb3J0Ijo0MzEyM30';
  const drawn = `${link.slice(0, 70)}     \n   ${link.slice(70, 140)}\r\n${link.slice(140)}   \n`;
  assert.equal(pastedText(drawn), link);
  assert.equal(toUrl(pastedText(drawn)), link);
  // Broken only by the line breaks, with nothing around them.
  assert.equal(pastedText(`${link.slice(0, 100)}\n${link.slice(100)}`), link);
  // A tab or a non-breaking space next to the break is padding too.
  assert.equal(pastedText(`${link.slice(0, 100)}\t\n ${link.slice(100)}`), link);
});

test('pasted words keep their spaces, and a line break between them is one space', () => {
  assert.equal(pastedText('reset mfa\nfor jdoe'), 'reset mfa for jdoe');
  assert.equal(pastedText('  two  spaces stay  '), 'two  spaces stay');
  assert.equal(pastedText('one line'), 'one line');
  assert.equal(pastedText('example.com'), 'example.com');
  assert.equal(pastedText(' \n\t '), ' ');
  assert.equal(pastedText(''), '');
});

test("Paste and Go says where it goes, and goes nowhere the address bar refuses", () => {
  const link = 'https://accounts.google.com/o/oauth2/v2/auth?code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&state=abc';
  assert.deepEqual(pasteAndGo(`${link.slice(0, 60)}    \n    ${link.slice(60)}\n`), { label: 'Paste and Go', input: link });
  assert.deepEqual(pasteAndGo('admin.microsoft.com'), { label: 'Paste and Go', input: 'admin.microsoft.com' });
  assert.deepEqual(pasteAndGo('reset mfa\nfor jdoe'), { label: 'Paste and Search', input: 'reset mfa for jdoe' });
  assert.deepEqual(pasteAndGo('contoso', 'https://duckduckgo.com/?q={query}'), { label: 'Paste and Search', input: 'contoso' });
  assert.equal(pasteAndGo('javascript:alert(1)'), null);
  assert.equal(pasteAndGo('file:///etc/passwd'), null);
  assert.equal(pasteAndGo(' \n '), null);
  assert.equal(pasteAndGo(''), null);
});

test('what is shown and logged', () => {
  assert.equal(displayUrl('https://example.com/'), 'example.com');
  assert.equal(displayUrl('http://example.com/a'), 'http://example.com/a');
  assert.equal(displayUrl('about:blank'), '');
  assert.equal(hostOf('https://login.microsoftonline.com/common/oauth2?code=secret'), 'login.microsoftonline.com');
  assert.equal(hostOf('nonsense'), '');
});

test('Pass 3E: validateAppUrl and validateTemplateAppUrl enforce strict http/https and scheme guards', () => {
  assert.deepEqual(validateAppUrl('https://portal.azure.com/#view/Users?tab=1'), { url: 'https://portal.azure.com/#view/Users?tab=1' });
  assert.deepEqual(validateAppUrl('  http://127.0.0.1:8080/health  '), { url: 'http://127.0.0.1:8080/health' });
  for (const bad of [
    '',
    '   ',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'chrome://settings',
    'about:blank',
    'blob:https://example.com/123',
    'vbscript:msgbox(1)',
    'example.com/no-scheme',
    'https://example.com/has space',
    'https://example.com/line\nbreak',
    'https://example.com/' + 'a'.repeat(MAX_APP_URL),
    'http://qauser:qasecret123@example.com/p2',
    'https://user@example.com/',
    'https://:pass@example.com/',
    'https://@example.com/',
    'https://example.com/a\u202eb',
    'https://example.com/?q=\u200b',
    'https://example.com/\ufeff',
  ]) {
    const r = validateAppUrl(bad);
    assert.equal('error' in r, true, `validateAppUrl must reject ${JSON.stringify(bad)}`);
  }
  const userinfoErr = validateAppUrl('http://qauser:qasecret123@example.com/p2');
  assert.equal('error' in userinfoErr && /sign in on the page instead/i.test(userinfoErr.error), true);
  assert.deepEqual(validateAppUrl('https://EXAMPLE.COM/Admin'), { url: 'https://example.com/Admin' });

  // Template URLs allow {{var}} placeholders in host/path/query/fragment, never in scheme.
  assert.deepEqual(validateTemplateAppUrl('https://{{tenant}}.contoso.test/admin?org={{org}}#{{tab}}'), {
    url: 'https://{{tenant}}.contoso.test/admin?org={{org}}#{{tab}}',
  });
  assert.deepEqual(validateTemplateAppUrl('http://localhost:8080/{{path}}'), {
    url: 'http://localhost:8080/{{path}}',
  });
  for (const badTpl of [
    '{{scheme}}://contoso.test/',
    '${scheme}://contoso.test/',
    'https://{{bad var}}.contoso.test/',
    'https://{{}}.contoso.test/',
    'https://contoso.test/{{unclosed',
    'javascript:{{code}}',
    'file:///{{path}}',
    'data:text/plain,{{x}}',
    'chrome://{{page}}',
    'about:{{blank}}',
    'blob:{{id}}',
    'vbscript:{{code}}',
    'https://contoso.test/' + 'a'.repeat(MAX_APP_URL),
    'http://qauser:qasecret123@{{tenant}}.contoso.test/p2',
    'https://{{user}}:{{pass}}@contoso.test/p2',
    'https://@{{tenant}}.contoso.test/',
    'https://{{tenant}}.contoso.test/a\u202eb',
    'https://{{tenant}}.contoso.test/?q=\u200b',
  ]) {
    const r = validateTemplateAppUrl(badTpl);
    assert.equal('error' in r, true, `validateTemplateAppUrl must reject ${JSON.stringify(badTpl)}`);
  }
  const tplUserinfoErr = validateTemplateAppUrl('http://qauser:qasecret123@{{tenant}}.contoso.test/');
  assert.equal('error' in tplUserinfoErr && /sign in on the page instead/i.test(tplUserinfoErr.error), true);
  assert.deepEqual(validateTemplateAppUrl('https://{{Tenant}}.CONTOSO.test/Admin'), {
    url: 'https://{{Tenant}}.contoso.test/Admin',
  });
  assert.deepEqual(validateTemplateAppUrl('https://contoso.test/bhvar0tok/bhvtok0z/{{tenant}}'), {
    url: 'https://contoso.test/bhvar0tok/bhvtok0z/{{tenant}}',
  });
});
