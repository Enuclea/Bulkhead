import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectImportedConfig, isSafeDownloadsPath, isValidProxyRule, sanitizeImportedConfig } from "../../src/core/import-safety.ts";
import { validateConfig } from "../../src/config/schema.ts";
import type { Config } from "../../src/core/types.ts";

test("H3: isSafeDownloadsPath allows safe ~/ folders and blocks ~/Library, dotfiles, traversal, and non-strings", () => {
  for (const ok of ["~/Downloads/Contoso", "~/Documents/ClientFiles", "/Users/alex/Downloads/Acme"]) {
    assert.equal(isSafeDownloadsPath(ok), true, `expected safe: ${ok}`);
  }
  for (const bad of [
    "~/Library/LaunchAgents",
    "~/Library",
    "~/library/Application Support",
    "~/.ssh",
    "~/.config/evil",
    "~/Downloads/../../Library/LaunchAgents",
    "~",
    "/Library/LaunchDaemons",
    "/etc/cron.d",
    "",
    123,
    null,
    {},
  ]) {
    assert.equal(isSafeDownloadsPath(bad), false, `expected blocked: ${String(bad)}`);
  }
});

test("H3: isValidProxyRule accepts single proxy URIs and rejects injection, whitespace, and bad ports", () => {
  for (const ok of ["http://proxy.example:8080", "https://egress.example:443", "socks5://10.0.0.5:1080", "direct://"]) {
    assert.equal(isValidProxyRule(ok), true, `expected valid: ${ok}`);
  }
  for (const bad of [
    "http=a:1;https=b:2",
    "http://a:8080 http://b:8080",
    "javascript://alert(1)",
    "file:///etc/passwd",
    "http://proxy.example:99999",
    "http://proxy.example/path",
    "",
    42,
  ]) {
    assert.equal(isValidProxyRule(bad), false, `expected invalid: ${String(bad)}`);
  }
});

test("H3: sanitizeImportedConfig always drops path: extensions and requires explicit consent for store extensions, proxies, and downloads", () => {
  const incoming: Config = {
    version: 1,
    defaults: {},
    rail: [{ spaces: ["sp-a"] }],
    extensions: [
      { id: "ext-store", name: "1Password", mode: "carry_along", store_id: "aeblfdkhhhdcdjpifhhbdiojplfjncoa" },
      { id: "ext-local", name: "EvilLocal", mode: "carry_along", path: "/tmp/evil-ext" },
    ],
    spaces: [
      { id: "sp-a", name: "Alpha", color: "#46b98f", proxy: "http://proxy.example:8080", downloads: "~/Downloads/Alpha" },
    ],
  };

  const audit = inspectImportedConfig(incoming);
  assert.equal(audit.storeExtensions.length, 1);
  assert.equal(audit.localPathExtensions.length, 1);
  assert.equal(audit.proxies.length, 1);
  assert.equal(audit.downloads.length, 1);

  // Default (no consent): drops everything risky
  const stripped = sanitizeImportedConfig(incoming);
  assert.equal(stripped.extensions, undefined);
  assert.equal(stripped.spaces[0]!.proxy, undefined);
  assert.equal(stripped.spaces[0]!.downloads, undefined);

  // Explicit opt-in: still drops local path: extension!
  const optedIn = sanitizeImportedConfig(incoming, { allowStoreExtensions: true, allowProxies: true, allowDownloads: true });
  assert.deepEqual(optedIn.extensions?.map((e) => e.id), ["ext-store"]);
  assert.equal(optedIn.spaces[0]!.proxy, "http://proxy.example:8080");
  assert.equal(optedIn.spaces[0]!.downloads, "~/Downloads/Alpha");
});

test("H3 + M-13: validateConfig rejects unsafe downloads, invalid proxy, and case-insensitive Space ID collisions", () => {
  const badDl = validateConfig({
    version: 1,
    defaults: {},
    rail: [{ spaces: ["sp-a"] }],
    spaces: [{ id: "sp-a", name: "Alpha", color: "#46b98f", downloads: "~/Library/LaunchAgents" }],
  });
  assert.equal(badDl.config, null);
  assert.ok(badDl.issues.some((i) => i.path === "spaces[0].downloads"));

  const badProxy = validateConfig({
    version: 1,
    defaults: {},
    rail: [{ spaces: ["sp-a"] }],
    spaces: [{ id: "sp-a", name: "Alpha", color: "#46b98f", proxy: "http=evil:1;https=evil:2" }],
  });
  assert.equal(badProxy.config, null);
  assert.ok(badProxy.issues.some((i) => i.path === "spaces[0].proxy"));

  const caseCollision = validateConfig({
    version: 1,
    defaults: {},
    rail: [{ spaces: ["Acme", "acme"] }],
    spaces: [
      { id: "Acme", name: "Acme Upper", color: "#46b98f" },
      { id: "acme", name: "Acme Lower", color: "#5e8ff0" },
    ],
  });
  assert.equal(caseCollision.config, null);
  assert.ok(caseCollision.issues.some((i) => /case-insensitive/i.test(i.message)));
});
