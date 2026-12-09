// Pure URL validation and Chrome tab helpers for extension-initiated tab/options requests.
// Pure module: no Electron, so unit tests run directly under Node.

export type ChromeTabShape = {
  id: number;
  index: number;
  windowId: number;
  highlighted: boolean;
  active: boolean;
  pinned: boolean;
  incognito: boolean;
  url: string;
  title: string;
  status: 'loading' | 'complete';
};

function normalizedExtensionOrigin(origin: string): string | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'chrome-extension:' || !u.host) return null;
    return `chrome-extension://${u.host.toLowerCase()}/`;
  } catch {
    return null;
  }
}

// Validates a URL requested by an extension (via chrome.tabs.create, chrome.tabs.update,
// chrome.windows.create, chrome.runtime.openOptionsPage, or popup window.open).
// Allowed targets:
//   - http:// or https:// web URLs
//   - chrome-extension://<same-id>/... URLs belonging strictly to the calling extension
//   - Relative paths (e.g. "app/app.html#/page/settings" or "/options.html"), resolved under the
//     calling extension's own origin
// Disallowed targets:
//   - Cross-extension chrome-extension://<other-id>/... URLs
//   - file:, javascript:, data:, vbscript:, blob:, chrome:, devtools:, about:, protocol-relative //
export function resolveExtensionUrl(rawUrl: unknown, extensionOrigin: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  // Reject control characters or leading protocol-relative URLs.
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith('//')) return null;

  const ownOrigin = normalizedExtensionOrigin(extensionOrigin);
  if (!ownOrigin) return null;

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (hasScheme) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
      if (parsed.protocol === 'chrome-extension:') {
        const targetOrigin = `chrome-extension://${parsed.host.toLowerCase()}/`;
        return targetOrigin === ownOrigin ? parsed.href : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  // Relative path inside the calling extension's package.
  try {
    const resolved = new URL(trimmed, ownOrigin);
    if (resolved.protocol !== 'chrome-extension:') return null;
    const targetOrigin = `chrome-extension://${resolved.host.toLowerCase()}/`;
    return targetOrigin === ownOrigin ? resolved.href : null;
  } catch {
    return null;
  }
}

// Resolves an extension's declared options page from manifest.json (MV3 options_ui.page or MV2
// options_page), strictly confined to the extension's own chrome-extension:// origin.
export function optionsPageUrl(manifest: Record<string, unknown> | undefined, extensionOrigin: string): string | null {
  if (!manifest || typeof manifest !== 'object') return null;
  const optionsUi = manifest.options_ui;
  const uiPage = optionsUi && typeof optionsUi === 'object' ? (optionsUi as Record<string, unknown>).page : undefined;
  const raw = typeof uiPage === 'string' && uiPage.trim() ? uiPage : typeof manifest.options_page === 'string' && manifest.options_page.trim() ? manifest.options_page : null;
  if (!raw) return null;
  const ownOrigin = normalizedExtensionOrigin(extensionOrigin);
  if (!ownOrigin) return null;
  const resolved = resolveExtensionUrl(raw, ownOrigin);
  if (!resolved || !resolved.toLowerCase().startsWith(ownOrigin)) return null;
  return resolved;
}

export function toChromeTab(tab: { id: number; url: string; title: string; active: boolean }): ChromeTabShape {
  return {
    id: tab.id,
    index: 0,
    windowId: 1,
    highlighted: tab.active,
    active: tab.active,
    pinned: false,
    incognito: false,
    url: tab.url,
    title: tab.title,
    status: 'complete',
  };
}
