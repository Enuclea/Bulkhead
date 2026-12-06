// What Bulkhead says it is in the User-Agent, and to whom.
//
// To nearly every site its user agent is Chrome's, word for word. Sites choose what to serve by
// it, and a name they don't know gets a lesser page or none.
//
// Google's rules for its sign-in host ask the opposite: a browser must name itself there, and
// must not use another browser's user agent (its 2020 notice to developers; docs/roadmap.md has
// the link and what came of it). So to the hosts listed here Bulkhead says what it is, in the
// shape Firefox uses for itself: the platform, the engine and its version, then its own name,
// version and build. No client hints go with it (core/client-hints.ts), as none go with Firefox's.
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
  // Bulkhead's version, e.g. "0.1.0".
  version: string;
  // The commit it was built from, e.g. "8cd20bd". Left out when it isn't known.
  build: string;
  // Chromium's full version, e.g. "156.0.8078.109".
  chromium: string;
};

// Only what may stand in a user agent's product token or comment.
const plain = (s: string): string => s.replace(/[^A-Za-z0-9.+_-]/g, '');

// e.g. Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; Chromium 156.0.8078.109) Bulkhead/0.1.0 (8cd20bd)
export function ownUserAgent(facts: OwnFacts): string {
  const chromium = plain(facts.chromium) || '0';
  const version = plain(facts.version) || '0';
  const build = plain(facts.build);
  return `Mozilla/5.0 (${PLATFORM}; Chromium ${chromium}) Bulkhead/${version}${build ? ` (${build})` : ''}`;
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

// One request's headers without any client hint, or null if it carries none. A request that names
// Bulkhead says everything in its user agent.
export function withoutHints(headers: Record<string, string>): Record<string, string> | null {
  const out: Record<string, string> = {};
  let dropped = false;
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase().startsWith('sec-ch-ua')) dropped = true;
    else out[name] = headers[name]!;
  }
  return dropped ? out : null;
}
