// What you type in the address bar becomes a URL: an address if it looks like one, otherwise a
// search. Pure: no Electron, no Node.

export const DEFAULT_SEARCH_URL = 'https://www.google.com/search?q={query}';

// Schemes a tab may be sent to from the address bar or a link handoff. Everything else is refused:
// javascript: and data: run code in the page's identity, and file: reads the disk.
const ALLOWED = new Set(['http:', 'https:', 'about:']);

export function isAllowedUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!ALLOWED.has(u.protocol)) return false;
    return u.protocol !== 'about:' || url === 'about:blank';
  } catch {
    return false;
  }
}

const HOSTISH = /^(localhost|\[[0-9a-f:]+\]|(\d{1,3}\.){3}\d{1,3}|([a-z0-9-]+\.)+[a-z]{2,})(:\d{1,5})?([/?#].*)?$/i;

export function toUrl(input: string, searchUrl: string = DEFAULT_SEARCH_URL): string | null {
  const text = input.trim();
  if (!text) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^about:/i.test(text)) return isAllowedUrl(text) ? text : null;
  // A scheme without slashes (javascript:, data:, mailto:) is never an address here.
  if (/^(javascript|data|file|vbscript|blob|chrome|devtools|view-source):/i.test(text)) return null;
  if (!/\s/.test(text) && HOSTISH.test(text)) {
    const local = /^(localhost|\[|(\d{1,3}\.){3}\d{1,3})/i.test(text);
    return `${local ? 'http' : 'https'}://${text}`;
  }
  return searchUrl.replace('{query}', encodeURIComponent(text));
}

// What a paste into the address bar becomes, as in Chrome's own (OmniboxView::SanitizeTextForPaste).
// A long link copied from a terminal or an email often arrives broken across lines, with the
// padding the terminal drew at each break. A plain text field drops only the line breaks and
// keeps that padding, which puts spaces inside the link: a sign-in link's code_challenge or state
// then isn't the value it was, and the sign-in fails. So:
// - whitespace around the text is dropped
// - whitespace that holds no line break is kept as it is
// - whitespace that holds a line break goes entirely when the text has no other whitespace (one
//   link, broken), and becomes one space when it does (words, broken over lines)
export function pastedText(text: string): string {
  if (!text) return '';
  const trimmed = text.replace(/^\s+|\s+$/g, '');
  if (!trimmed) return ' ';
  const parts = trimmed.split(/(\s+)/);
  const breaks = (run: string): boolean => /[\r\n]/.test(run);
  const words = parts.some((p, i) => i % 2 === 1 && !breaks(p));
  return parts.map((p, i) => (i % 2 === 1 && breaks(p) ? (words ? ' ' : '') : p)).join('');
}

// The address bar menu's Paste and Go: what the clipboard holds, as it would paste, and whether
// going there opens an address or searches for it. Chrome's own words on a Mac. Null when there's
// nothing to go to, or the address is one the address bar refuses (javascript:, file:).
export function pasteAndGo(clipboard: string, searchUrl: string = DEFAULT_SEARCH_URL): { label: 'Paste and Go' | 'Paste and Search'; input: string } | null {
  const input = pastedText(clipboard).trim();
  const url = input ? toUrl(input, searchUrl) : null;
  if (!url) return null;
  return { label: url === searchUrl.replace('{query}', encodeURIComponent(input)) ? 'Paste and Search' : 'Paste and Go', input };
}

// For labels and logs: the host only. A path or query can carry a token.
export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host || u.protocol.replace(':', '');
  } catch {
    return '';
  }
}

// What the address bar shows: no scheme for https, and nothing for a blank page.
export function displayUrl(url: string): string {
  if (!url || url === 'about:blank') return '';
  return url.replace(/^https:\/\//, '').replace(/\/$/, '');
}

export const MAX_APP_URL = 2048;

const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/;
const FORMAT_CHAR = /\p{Cf}/u;
const HTTP_SCHEME = /^https?:\/\//i;
const TEMPLATE_VAR = /\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/g;
const USERINFO_ERROR = 'URLs cannot include a username or password — sign in on the page instead';

function hasAuthorityAt(url: string): boolean {
  const rest = url.replace(HTTP_SCHEME, '');
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  return authority.includes('@');
}

// Validates an exact home URL for a Space App or Companion App: strictly http:// or https://,
// no control/whitespace/Unicode Cf characters, no embedded userinfo credentials, bounded length,
// parseable with a non-empty hostname; returns normalized URL.href.
export function validateAppUrl(input: string): { url: string } | { error: string } {
  if (typeof input !== 'string') return { error: 'Enter a URL starting with https:// or http://' };
  const url = input.trim();
  if (!url) return { error: 'Enter a URL starting with https:// or http://' };
  if (url.length > MAX_APP_URL) return { error: `URL is too long (max ${MAX_APP_URL} characters)` };
  if (CONTROL_OR_SPACE.test(url)) return { error: 'URL cannot contain spaces or control characters' };
  if (FORMAT_CHAR.test(input)) return { error: 'URL cannot contain invisible or directional characters' };
  if (!HTTP_SCHEME.test(url)) return { error: 'URL must start with https:// or http://' };
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return { error: 'Enter a valid http:// or https:// URL' };
    }
    if (parsed.username || parsed.password || hasAuthorityAt(url)) {
      return { error: USERINFO_ERROR };
    }
    if (parsed.href.length > MAX_APP_URL) return { error: `URL is too long (max ${MAX_APP_URL} characters)` };
    return { url: parsed.href };
  } catch {
    return { error: 'Enter a valid http:// or https:// URL' };
  }
}

// Validates a Template App home URL: scheme must still be literal http:// or https:// (never a
// placeholder, so a space variable cannot inject javascript: or file:), rejects embedded userinfo
// credentials and Unicode Cf format chars, while allowing Bulkhead {{variable}} placeholders in
// host/path/query/hash and normalizing everything outside placeholders via URL.href.
export function validateTemplateAppUrl(input: string): { url: string } | { error: string } {
  if (typeof input !== 'string') return { error: 'Enter a URL starting with https:// or http://' };
  const url = input.trim();
  if (!url) return { error: 'Enter a URL starting with https:// or http://' };
  if (url.length > MAX_APP_URL) return { error: `URL is too long (max ${MAX_APP_URL} characters)` };
  if (CONTROL_OR_SPACE.test(url)) return { error: 'URL cannot contain spaces or control characters' };
  if (FORMAT_CHAR.test(input)) return { error: 'URL cannot contain invisible or directional characters' };
  if (!HTTP_SCHEME.test(url)) return { error: 'URL must start with https:// or http:// (placeholders are not allowed in the scheme)' };
  let tag = 'bhvtok';
  const lower = url.toLowerCase();
  while (lower.includes(tag)) tag += 'x';
  const tokens: string[] = [];
  const substituted = url.replace(TEMPLATE_VAR, (m) => {
    const idx = tokens.length;
    tokens.push(m);
    return `${tag}${idx}z`;
  });
  if (/\{\{|\}\}/.test(substituted)) return { error: 'Invalid {{variable}} placeholder in URL' };
  try {
    const parsed = new URL(substituted);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return { error: 'Enter a valid http:// or https:// URL' };
    }
    if (parsed.username || parsed.password || hasAuthorityAt(url)) {
      return { error: USERINFO_ERROR };
    }
    if (/[{}]/.test(parsed.hostname)) return { error: 'Invalid placeholder in hostname' };
    let normalized = parsed.href;
    for (let i = 0; i < tokens.length; i += 1) {
      normalized = normalized.replace(`${tag}${i}z`, tokens[i]!);
    }
    if (normalized.length > MAX_APP_URL) return { error: `URL is too long (max ${MAX_APP_URL} characters)` };
    return { url: normalized };
  } catch {
    return { error: 'Enter a valid http:// or https:// URL' };
  }
}
