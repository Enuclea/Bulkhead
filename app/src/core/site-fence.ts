// Pure site-fence request evaluation for lent, site-fenced pages and unattributed
// partition requests (ServiceWorkers, SharedWorkers, popups, extensions, internal fetches).
// No Electron, no Node: shared by ElectronEngine and unit tests.

import { siteAllowed } from './sites.ts';

// Request types enforced by the site fence (matches Electron's OnBeforeRequestListenerDetails.resourceType).
export const GUARDED_REQUESTS: ReadonlySet<string> = new Set([
  'mainFrame',
  'subFrame',
  'xhr',
  'webSocket',
  'ping',
  'cspReport',
  'object',
  'other',
]);

export type HeldViewSpec = {
  id: string;
  sites: readonly string[];
};

export type SiteFenceRequest = {
  url: string;
  resourceType: string;
  webContentsId?: number;
  initiatorOrigin?: string;
  referrer?: string;
  webContentsUrl?: string;
  frameUrl?: string;
  // Known Bulkhead WebContentsView matching webContentsId (if any).
  view?: { id: string; guarded: boolean; sites: readonly string[] | null } | null;
  // Known owner view when webContentsId belongs to a user-opened popup BrowserWindow.
  popupOwner?: { id: string; sites: readonly string[] | null } | null;
  // Known owner view when this request matches an in-flight browser-internal session.fetch (e.g., favicon).
  internalFetchOwner?: { id: string; sites: readonly string[] | null } | null;
  // All live site-fenced held views in the same Space partition.
  held: readonly HeldViewSpec[];
};

export type SiteFenceDecision =
  | { block: false }
  | { block: true; what: 'navigation' | 'request'; detail: string; targets: string[] };

const originOf = (url: string | undefined | null): string => {
  if (!url) return '';
  try {
    const o = new URL(url).origin;
    return o && o !== 'null' ? o : '';
  } catch {
    return '';
  }
};

const isBrowserOwnedScheme = (value: string | undefined | null): boolean => {
  if (!value) return false;
  return /^(?:chrome-extension|devtools):\/\//i.test(value);
};

// Decides whether a request in a Space partition should be cancelled by the site fence,
// and which held view(s) should be attributed for the block/prompt.
export function evaluateSiteFenceRequest(req: SiteFenceRequest): SiteFenceDecision {
  // 1. Request belongs directly to a tracked Bulkhead view (tab or app).
  if (req.view) {
    if (req.view.guarded && req.resourceType === 'mainFrame' && /^(?:blob|data|filesystem):/i.test(req.url)) {
      return { block: true, what: 'navigation', detail: 'page', targets: [req.view.id] };
    }
    const sites = req.view.sites;
    if (!sites || !GUARDED_REQUESTS.has(req.resourceType) || siteAllowed(sites, req.url)) {
      return { block: false };
    }
    return { block: true, what: 'request', detail: req.resourceType, targets: [req.view.id] };
  }

  // Nothing in this Space is site-fenced.
  if (!req.held.length) return { block: false };

  // 2. Request belongs to a user-opened popup BrowserWindow (e.g., OAuth/SSO popup).
  if (req.popupOwner) {
    const sites = req.popupOwner.sites;
    if (!sites || !GUARDED_REQUESTS.has(req.resourceType) || siteAllowed(sites, req.url)) {
      return { block: false };
    }
    return { block: true, what: 'request', detail: req.resourceType, targets: [req.popupOwner.id] };
  }

  // 3. Browser-internal session.fetch (such as favicon retrieval) attributed to its owning view.
  //    Un-fenced views' favicons pass freely without triggering H6; site-fenced views' favicons
  //    (and every redirect hop) stay strictly inside that owner's guard sites.
  if (req.webContentsId === undefined && req.internalFetchOwner) {
    const sites = req.internalFetchOwner.sites;
    if (!sites || siteAllowed(sites, req.url)) {
      return { block: false };
    }
    return { block: true, what: 'request', detail: 'favicon', targets: [req.internalFetchOwner.id] };
  }

  const initiator = req.initiatorOrigin && req.initiatorOrigin !== 'null' ? req.initiatorOrigin : originOf(req.referrer);

  // 4. Chrome extension or DevTools requests (background SW, action popup, options page).
  if (
    isBrowserOwnedScheme(req.url) ||
    isBrowserOwnedScheme(initiator) ||
    isBrowserOwnedScheme(req.webContentsUrl) ||
    isBrowserOwnedScheme(req.frameUrl)
  ) {
    return { block: false };
  }

  // 5. Unattributed request (ServiceWorker / SharedWorker) with a concrete initiator origin:
  //    scope strictly to held views whose site list allows that initiator origin, because a
  //    site-fenced lent page can only register workers on its own allowed origins.
  if (initiator) {
    const matching = req.held.filter((h) => siteAllowed(h.sites, initiator));
    if (!matching.length) return { block: false };
    if (!GUARDED_REQUESTS.has(req.resourceType)) return { block: false };
    const unionSites = [...new Set(matching.flatMap((h) => h.sites))];
    if (siteAllowed(unionSites, req.url)) return { block: false };
    return {
      block: true,
      what: 'request',
      detail: `worker:${req.resourceType}`,
      targets: matching.map((h) => h.id),
    };
  }

  // 6. Unattributed request with absent/opaque initiator: keep conservative H6 fencing on
  //    guarded request types while allowing unguarded browser script/asset updates (e.g. sw.js).
  if (!GUARDED_REQUESTS.has(req.resourceType)) return { block: false };
  const unionSites = [...new Set(req.held.flatMap((h) => h.sites))];
  if (siteAllowed(unionSites, req.url)) return { block: false };
  return {
    block: true,
    what: 'request',
    detail: `worker:${req.resourceType}`,
    targets: req.held.map((h) => h.id),
  };
}
