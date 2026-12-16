// What Bulkhead says it is in the User-Agent, and to whom.
//
// To nearly every site its user agent is Chrome's, word for word. Sites choose what to serve by
// it, and a name they don't know gets a lesser page or none.
//
// Google's sign-in host (accounts.google.com) requires a narrow balance (see docs/decisions.md D35):
//   - Spoofing bare Chrome without identifying the browser can trigger Google's account-dependent
//     "This browser or app may not be secure" rejection (rrk=46; 2026-12-04 S2 finding).
//   - Dropping Chromium's standard compatibility tokens (`AppleWebKit/537.36 (KHTML, like Gecko)
//     Chrome/<major>.0.0.0 Safari/537.36`) and stripping `Sec-CH-UA*` headers caused Google to
//     downgrade `ServiceLogin` to legacy `WebLiteSignIn` (with "Your browser is not supported
//     anymore" reported on Gemini sign-in) and contradict `navigator.userAgentData`.
//
// So to the hosts listed here Bulkhead uses the standard Chromium-derivative shape (as Edge,
// Opera, and Vivaldi do): the Chrome compatibility string followed by Bulkhead's own product
// token, version, and build, while keeping Chromium's honest Client Hints (`core/client-hints.ts`,
// `"Chromium"`, never claiming `"Google Chrome"`) so headers and `navigator.userAgentData` agree.
//
// Pure: no Electron, no Node, no DOM. The engine adapter does the switching.

import { takesHints } from './client-hints.ts';

// What every Mac browser says, whatever the Mac.
const PLATFORM = 'Macintosh; Intel Mac OS X 10_15_7';

// Chrome's own, for the given Chromium version. Chrome gives only the major version.
export function chromeUserAgent(chromium: string): string {
  const major = Math.max(0, parseInt(chromium, 10) || 0);
  return `Mozilla/5.0 (${PLATFORM}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export type OwnFacts = {
  // Bulkhead's version, e.g. "0.2.0".
  version: string;
  // The commit it was built from, e.g. "1366dfb". Left out when it isn't known.
  build: string;
  // Chromium's full version, e.g. "156.0.8078.129".
  chromium: string;
};

// Only what may stand in a user agent's product token or comment.
const plain = (s: string): string => s.replace(/[^A-Za-z0-9.+_-]/g, '');

// e.g. Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Bulkhead/0.2.0 (1366dfb)
export function ownUserAgent(facts: OwnFacts): string {
  const version = plain(facts.version) || '0';
  const build = plain(facts.build);
  return `${chromeUserAgent(facts.chromium)} Bulkhead/${version}${build ? ` (${build})` : ''}`;
}

// The hosts whose own rules ask a browser to name itself.
export const NAMED_HOSTS: readonly string[] = ['accounts.google.com'];

// Whether a page at this address is told Bulkhead's own name. The host has to match exactly, on a
// secure connection: a look-alike or a subdomain of someone else's doesn't count.
export function namesItselfTo(url: string, hosts: readonly string[] = NAMED_HOSTS): boolean {
  if (!takesHints(url)) return false;
  try {
    return hosts.includes(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}
