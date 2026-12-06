// Config import safety & validation for extensions, proxies, and download folders (pure: no Node/Electron).

import type { Config, ExtensionDef, SpaceDef } from "./types.ts";

const PROXY_SCHEMES = new Set(["http:", "https:", "socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);

// Strict single-proxy URI grammar (rejects multi-rule injection, semicolons, whitespace, or control chars).
export function isValidProxyRule(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s || s !== value || /[\s;,\r\n\0]/.test(s)) return false;
  if (s === "direct://") return true;
  try {
    const u = new URL(s);
    if (!PROXY_SCHEMES.has(u.protocol)) return false;
    if (!u.hostname) return false;
    if (u.pathname && u.pathname !== "/") return false;
    if (u.search || u.hash) return false;
    if (u.port) {
      const p = Number(u.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const BLOCKED_HOME_PREFIXES = [
  "library",
  ".ssh",
  ".gnupg",
  ".aws",
  ".config",
  ".local",
  ".Trash",
  "applications",
];

// Validates a space downloads path: must be a string under the user home directory (~/...)
// without traversal segments, excluding ~/Library (e.g. LaunchAgents) and sensitive dotfiles.
function hasDotSegment(segments: string[]): boolean {
  return segments.some((seg) => seg.startsWith("."));
}

// Strict rule for imported configs: only home-relative ~/... or /Users/<name>/... (excluding Library & dotfiles).
export function isSafeImportDownloadsPath(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s || /[\r\n\0]/.test(s)) return false;
  const normalized = s.replace(/\\/g, "/");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) return false;

  let relUnderHome: string | null = null;
  if (normalized === "~") return false;
  if (normalized.startsWith("~/")) {
    relUnderHome = normalized.slice(2);
  } else {
    const m = /^\/Users\/[^/]+\/(.+)$/.exec(normalized);
    if (m) relUnderHome = m[1]!;
  }
  if (!relUnderHome) return false;
  const segments = relUnderHome.split("/").filter(Boolean);
  if (!segments.length || hasDotSegment(segments)) return false;
  const first = segments[0]!.toLowerCase();
  if (BLOCKED_HOME_PREFIXES.some((b) => b.toLowerCase() === first)) return false;
  return true;
}

// Local config rule: allows home paths above plus mounted /Volumes and macOS temp directories
// (/var/folders, /private/var/folders, /tmp, /private/tmp), while still blocking traversal,
// dotfiles, ~/Library, /Applications, and system directories (/etc, /System, /usr, /Library).
export function isSafeDownloadsPath(value: unknown): boolean {
  if (isSafeImportDownloadsPath(value)) return true;
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!s || /[\r\n\0]/.test(s)) return false;
  const normalized = s.replace(/\\/g, "/");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) return false;
  if (!normalized.startsWith("/")) return false;
  const segments = normalized.slice(1).split("/").filter(Boolean);
  if (!segments.length || hasDotSegment(segments)) return false;
  const top = segments[0]!.toLowerCase();
  if (top === "volumes") return segments.length >= 2;
  if (top === "tmp") return segments.length >= 2;
  if (top === "var" && segments[1]?.toLowerCase() === "folders") return segments.length >= 3;
  if (top === "private" && segments[1]?.toLowerCase() === "tmp") return segments.length >= 3;
  if (top === "private" && segments[1]?.toLowerCase() === "var" && segments[2]?.toLowerCase() === "folders") return segments.length >= 4;
  return false;
}

export type ImportAudit = {
  storeExtensions: { id: string; name: string; store_id: string }[];
  localPathExtensions: { id: string; name: string; path: string }[];
  proxies: { spaceId: string; spaceName: string; proxy: string }[];
  downloads: { spaceId: string; spaceName: string; downloads: string }[];
};

export type ImportConsent = {
  allowStoreExtensions?: boolean;
  allowProxies?: boolean;
  allowDownloads?: boolean;
};

export function inspectImportedConfig(incoming: Config): ImportAudit {
  const storeExtensions: ImportAudit["storeExtensions"] = [];
  const localPathExtensions: ImportAudit["localPathExtensions"] = [];
  for (const ext of incoming.extensions ?? []) {
    if (ext.path) localPathExtensions.push({ id: ext.id, name: ext.name, path: ext.path });
    else if (ext.store_id) storeExtensions.push({ id: ext.id, name: ext.name, store_id: ext.store_id });
  }
  const proxies: ImportAudit["proxies"] = [];
  const downloads: ImportAudit["downloads"] = [];
  for (const s of incoming.spaces) {
    if (s.proxy) proxies.push({ spaceId: s.id, spaceName: s.name, proxy: s.proxy });
    if (s.downloads) downloads.push({ spaceId: s.id, spaceName: s.name, downloads: s.downloads });
  }
  return { storeExtensions, localPathExtensions, proxies, downloads };
}

// Always drops local `path:` extensions on import, and strips store extensions, proxies, and
// custom download folders unless explicitly approved by the user (and still validated).
export function sanitizeImportedConfig(incoming: Config, consent: ImportConsent = {}): Config {
  const copy = structuredClone(incoming);
  if (Array.isArray(copy.extensions)) {
    const kept: ExtensionDef[] = [];
    for (const ext of copy.extensions) {
      if (ext.path) continue; // Never import arbitrary local extension folders.
      if (ext.store_id && !consent.allowStoreExtensions) continue;
      if (ext.store_id) kept.push(ext);
    }
    if (kept.length) copy.extensions = kept;
    else delete copy.extensions;
  }
  copy.spaces = copy.spaces.map((s: SpaceDef) => {
    const next = { ...s };
    if (!consent.allowProxies || !isValidProxyRule(next.proxy)) delete next.proxy;
    if (!consent.allowDownloads || !isSafeImportDownloadsPath(next.downloads)) delete next.downloads;
    return next;
  });
  return copy;
}
