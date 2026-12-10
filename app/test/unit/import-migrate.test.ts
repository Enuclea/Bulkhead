import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parse, parseDocument } from 'yaml';
import { Browser, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { emptyState } from '../../src/browser/state.ts';
import { parseCommand } from '../../src/browser/shell-state.ts';
import { validateConfig } from '../../src/config/schema.ts';
import { ConfigStore } from '../../src/config/store.ts';
import {
  IMPORTED_GROUP_NAME,
  autoGhostUnimportedProfiles,
  buildGhostedSpace,
  configToSandboxSections,
  ghostExpiryDate,
  hydrateProfiles,
  hydrateProfilesFromGhostedSpace,
  isGhostedSpaceDef,
  isGhostedSpaceExpired,
  mergeSandboxIntoConfig,
  normUrl,
  normalizeWaveboxSite,
  parseChromeBookmarksJson,
  parseNetscapeBookmarksHtml,
  parseSafariBookmarksPlistXml,
  parseWaveboxData,
  parseWaveboxPreferences,
  pruneExpiredGhostedSpaces,
  rebaseSandboxSections,
  removeGhostedSpacesFromConfig,
  renderMergedConfigYaml,
} from '../../src/core/import-migrate.ts';
import type { Config } from '../../src/core/types.ts';
import { detectLocalSources, parseSourceBuffer, parseSourceFileFromDisk } from '../../src/main/import-sources.ts';
import { FakeEngine } from './fake-engine.ts';

function shaFile(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseConfig(): Config {
  const { config, issues } = validateConfig({
    version: 1,
    defaults: { theme: 'slate', space_sleep_after: '2h' },
    extensions: [{ id: 'ext-1p', name: '1Password', mode: 'carry_along', store_id: 'aeblfdkhhhdcdjpifhhbdiojplfjncoa' }],
    templates: [
      {
        id: 'tpl-m365',
        name: 'M365',
        apps: [{ id: 'app-entra', name: 'Entra', url: 'https://entra.microsoft.com/', mode: 'return' }],
      },
    ],
    agents: [{ id: 'ag-claude', name: 'Claude', color: '#b590f2', connect: ['mcp'] }],
    rail: [
      { group: { id: 'grp-work', name: 'Work', collapsed: false }, spaces: ['sp-enuclea', 'sp-msp'] },
      { separator: 'sep-1' },
      { group: { id: 'grp-clients', name: 'Clients', collapsed: false }, spaces: ['sp-alpha'] },
    ],
    spaces: [
      {
        id: 'sp-enuclea',
        name: 'Enuclea',
        color: '#7f99ef',
        privacy_lock_exempt: true,
        downloads: '~/Downloads/Enuclea',
        apps: [
          { id: 'app-atera', name: 'Atera', url: 'https://app.atera.com/', mode: 'follow' },
        ],
        app_groups: [
          {
            id: 'grp-core',
            name: 'Core',
            apps: [{ id: 'app-epoch', name: 'Epoch', url: 'https://epoch.enuclea.com/', mode: 'follow' }],
          },
        ],
      },
      {
        id: 'sp-msp',
        name: 'MSP Portals',
        color: '#5cb572',
        proxy: 'http://proxy.internal:8080',
        apps: [{ id: 'app-cf', name: 'Cloudflare', url: 'https://dash.cloudflare.com/', mode: 'follow' }],
      },
      {
        id: 'sp-alpha',
        name: 'Alpha Corp',
        color: '#00b8a1',
        templates: ['tpl-m365'],
        apps: [],
      },
    ],
  });
  assert.deepEqual(issues, []);
  return config!;
}

/* ---------- 1. Wavebox `.waveboxdata` & Link Engine `sites:` ---------- */

test('parseWaveboxData extracts identities, services, tabs (filtering chrome://), Link Engine sites, and bookmarks', () => {
  const waveboxExport = {
    stores: {
      'identity:id-work': { id: 'id-work', name: 'Enuclea Ops' },
      'identity:id-tabonly': { id: 'id-tabonly', name: 'Client TabOnly' },
      'group:g-work': { id: 'g-work', identityId: 'id-work', serviceTabs: ['st-1', 'st-chrome', 'st-blank', 'st-dup'] },
      'group:g-tabonly': { id: 'g-tabonly', identityId: 'id-tabonly', serviceTabs: ['st-client'] },
      'container:c-dash': { id: 'c-dash', url: 'https://dash.enuclea.com/', humanizedType: 'Enuclea Dash' },
      'service:s-1': { id: 's-1', identityId: 'id-work', name: 'Atera', configurator: { url: 'https://app.atera.com/' } },
      'service:s-2': { id: 's-2', groupId: 'g-work', configuratorId: 'c-dash' },
      'service:s-dup': { id: 's-dup', identityId: 'id-work', name: 'Atera Dup', url: 'https://www.app.atera.com' },
      'service:s-bad': { id: 's-bad', identityId: 'id-work', name: 'Internal', url: 'chrome://settings/' },
      'servicedata:s-2': { documentTitle: 'Enuclea Dashboard Live' },
      'servicetab:st-1': { id: 'st-1', title: 'MXToolbox', url: 'https://mxtoolbox.com/' },
      'servicetab:st-chrome': { id: 'st-chrome', title: 'New Tab', url: 'chrome://newtab/' },
      'servicetab:st-blank': { id: 'st-blank', title: '', url: 'about:blank' },
      'servicetab:st-dup': { id: 'st-dup', title: 'Atera Again', url: 'https://app.atera.com/' },
      'servicetab:st-client': { id: 'st-client', title: 'M365 Admin', url: 'https://admin.microsoft.com/' },
      'trafficcontrolrule:r-1': { actionDestinationId: 's-2', urlPattern: '*://*.enuclea.com/admin/*' },
      'trafficcontrolrule:r-2': { actionDestinationId: 's-2', urlPattern: 'https://status.enuclea.com:443/health' },
      'trafficcontrolrule:r-3': { actionDestinationId: 's-2', urlPattern: 'chrome://extensions/*' },
    },
    bookmarks: {
      bar: [{ title: 'Bulkhead Site', url: 'https://runbulkhead.com/' }],
      other: [{ title: 'Bad JS', url: 'javascript:alert(1)' }, { title: 'Docs', url: 'https://docs.example.com/' }],
    },
  };

  // Test both direct JSON object and gzipped `.waveboxdata` buffer via parseSourceBuffer.
  const gzipped = zlib.gzipSync(Buffer.from(JSON.stringify(waveboxExport), 'utf8'));
  const parsed = parseSourceBuffer('backup.waveboxdata', gzipped);
  assert.equal(parsed.kind, 'wavebox');
  assert.equal(parsed.profiles.length, 3);

  const work = parsed.profiles.find((p) => p.srcId === 'wb-id-work');
  assert.ok(work);
  assert.equal(work.name, 'Enuclea Ops');
  assert.equal(work.apps.length, 2); // Atera + Enuclea Dash (dup & chrome:// excluded)
  assert.equal(work.tabs.length, 1); // MXToolbox only (chrome://, about:blank, dup excluded)
  const dash = work.apps.find((a) => a.url === 'https://dash.enuclea.com/');
  assert.ok(dash);
  assert.deepEqual(dash.sites, ['enuclea.com', 'status.enuclea.com']);

  const tabOnly = parsed.profiles.find((p) => p.srcId === 'wb-id-tabonly');
  assert.ok(tabOnly);
  assert.equal(tabOnly.apps.length, 0);
  assert.equal(tabOnly.tabs.length, 1);

  const bm = parsed.profiles.find((p) => p.srcId === 'wb-bookmarks');
  assert.ok(bm);
  assert.equal(bm.apps.length, 2);
});

test('normalizeWaveboxSite cleans wildcards, schemes, paths, and rejects unsafe patterns', () => {
  assert.equal(normalizeWaveboxSite('dash.enuclea.com'), 'dash.enuclea.com');
  assert.equal(normalizeWaveboxSite('*.microsoft.com'), 'microsoft.com');
  assert.equal(normalizeWaveboxSite('*://*.contoso.com/portal/*'), 'contoso.com');
  assert.equal(normalizeWaveboxSite('https://portal.example.org:8443/app'), 'portal.example.org');
  assert.equal(normalizeWaveboxSite('chrome://settings'), null);
  assert.equal(normalizeWaveboxSite('*://*/*'), null);
  assert.equal(normalizeWaveboxSite('co.uk'), null);
});

/* ---------- 2. Chrome, Safari (XML & binary plist), Netscape HTML & Stub Exclusion ---------- */

test('parseChromeBookmarksJson, parseSafariBookmarksPlistXml, and parseNetscapeBookmarksHtml parse accurately', () => {
  const chromeJson = {
    roots: {
      bookmark_bar: {
        type: 'folder',
        children: [
          { type: 'url', name: 'Google Cloud', url: 'https://console.cloud.google.com/' },
          { type: 'url', name: 'Dup Cloud', url: 'https://www.console.cloud.google.com' },
          { type: 'url', name: 'Chrome Ext', url: 'chrome://extensions/' },
          {
            type: 'folder',
            name: 'Dev Tools',
            children: [{ type: 'url', name: 'MDN', url: 'https://developer.mozilla.org/' }],
          },
        ],
      },
      other: {
        type: 'folder',
        children: [{ type: 'url', name: 'GitHub', url: 'https://github.com/' }],
      },
    },
  };
  const chrProfiles = parseChromeBookmarksJson(chromeJson, 'Chrome (Work)');
  assert.equal(chrProfiles.length, 3);
  assert.equal(chrProfiles[0]!.name, 'Chrome (Work) — Bookmarks Bar');
  assert.equal(chrProfiles[0]!.apps.length, 1);
  assert.equal(chrProfiles[1]!.name, 'Chrome (Work) — Dev Tools');
  assert.equal(chrProfiles[2]!.name, 'Chrome (Work) — Other Bookmarks');

  const safariXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Children</key>
  <array>
    <dict>
      <key>Title</key><string>BookmarksBar</string>
      <key>WebBookmarkType</key><string>WebBookmarkTypeList</string>
      <key>Children</key>
      <array>
        <dict>
          <key>URLString</key><string>https://developer.apple.com/</string>
          <key>URIDictionary</key><dict><key>title</key><string>Apple &amp; Dev</string></dict>
          <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
        </dict>
        <dict>
          <key>URLString</key><string>javascript:void(0)</string>
          <key>URIDictionary</key><dict><key>title</key><string>Bookmarklet</string></dict>
          <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
        </dict>
      </array>
    </dict>
  </array>
</dict>
</plist>`;
  const safXmlProfiles = parseSafariBookmarksPlistXml(safariXml);
  assert.equal(safXmlProfiles.length, 1);
  assert.equal(safXmlProfiles[0]!.name, 'Safari Favorites');
  assert.equal(safXmlProfiles[0]!.apps[0]!.name, 'Apple & Dev');

  // Verify real binary plist (`bplist00`) conversion via plutil!
  const binaryPlist = execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', '-', '-'], {
    input: Buffer.from(safariXml, 'utf8'),
  });
  assert.equal(binaryPlist.subarray(0, 6).toString('ascii'), 'bplist');
  const parsedBinary = parseSourceBuffer('Bookmarks.plist', binaryPlist);
  assert.equal(parsedBinary.kind, 'safari');
  assert.equal(parsedBinary.profiles.length, 1);
  assert.equal(parsedBinary.profiles[0]!.apps[0]!.url, 'https://developer.apple.com/');

  const netscapeHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3>MSP Links</H3>
  <DL><p>
    <DT><A HREF="https://portal.azure.com/">Azure &amp; Entra</A>
    <DT><A HREF="place:sort=8">Ignored Place</A>
    <DT><A HREF="https://www.portal.azure.com">Dup Azure</A>
  </DL><p>
  <DT><H3>Docs</H3>
  <DL><p>
    <DT><A HREF="https://runbulkhead.com/">Bulkhead</A>
  </DL><p>
</DL><p>`;
  const htmlProfiles = parseNetscapeBookmarksHtml(netscapeHtml);
  assert.equal(htmlProfiles.length, 2);
  assert.equal(htmlProfiles[0]!.name, 'MSP Links');
  assert.equal(htmlProfiles[0]!.apps.length, 1);
  assert.equal(htmlProfiles[0]!.apps[0]!.name, 'Azure & Entra');
  assert.equal(htmlProfiles[1]!.name, 'Docs');
});

test('detectLocalSources detects Wavebox/Chrome/Safari read-only, ignores NativeMessagingHosts stubs and EncryptedBookmarks2', () => {
  const fakeHome = makeTempDir('bulkhead-import-home-');
  try {
    // 1. Wavebox 158+ Preferences + plain Bookmarks + EncryptedBookmarks2 (which must never be read/modified)
    const wbDef = path.join(fakeHome, 'Library', 'Application Support', 'WaveboxApp', 'Default');
    fs.mkdirSync(wbDef, { recursive: true });
    const wbPrefs = path.join(wbDef, 'Preferences');
    const wbBm = path.join(wbDef, 'Bookmarks');
    const wbEnc = path.join(wbDef, 'EncryptedBookmarks2');
    fs.writeFileSync(wbPrefs, JSON.stringify({ wavebox: { partitions2: { info: { p1: { name: 'Work' }, p2: { name: 'Personal' } } } } }));
    fs.writeFileSync(wbBm, JSON.stringify({ roots: { bookmark_bar: { type: 'folder', children: [{ type: 'url', name: 'Status', url: 'https://status.example.com/' }] } } }));
    fs.writeFileSync(wbEnc, 'NOT-JSON-ENCRYPTED-BLOB-MUST-NOT-BE-PARSED');

    // 2. Chrome with real Default/Bookmarks AND an Arc/Vivaldi stub folder containing ONLY NativeMessagingHosts
    const chrBase = path.join(fakeHome, 'Library', 'Application Support', 'Google', 'Chrome');
    fs.mkdirSync(path.join(chrBase, 'Default'), { recursive: true });
    fs.mkdirSync(path.join(chrBase, 'Profile 1'), { recursive: true }); // no Bookmarks file -> ignored
    fs.writeFileSync(path.join(chrBase, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Main Profile' } } } }));
    const chrBm = path.join(chrBase, 'Default', 'Bookmarks');
    fs.writeFileSync(chrBm, JSON.stringify({ roots: { bookmark_bar: { type: 'folder', children: [{ type: 'url', name: 'MDN', url: 'https://developer.mozilla.org/' }] } } }));

    // Stub folders (NativeMessagingHosts only -> must NEVER trigger detection)
    fs.mkdirSync(path.join(fakeHome, 'Library', 'Application Support', 'Arc', 'User Data', 'NativeMessagingHosts'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, 'Library', 'Application Support', 'Vivaldi', 'NativeMessagingHosts'), { recursive: true });

    // 3. Safari binary Bookmarks.plist
    const safDir = path.join(fakeHome, 'Library', 'Safari');
    fs.mkdirSync(safDir, { recursive: true });
    const safPlist = path.join(safDir, 'Bookmarks.plist');
    const xml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Children</key><array><dict><key>Title</key><string>BookmarksBar</string><key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Children</key><array><dict><key>URLString</key><string>https://formulae.brew.sh/</string><key>URIDictionary</key><dict><key>title</key><string>Homebrew</string></dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string></dict></array></dict></array></dict></plist>`;
    fs.writeFileSync(safPlist, execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', '-', '-'], { input: Buffer.from(xml, 'utf8') }));

    const beforeHashes = {
      wbPrefs: shaFile(wbPrefs),
      wbBm: shaFile(wbBm),
      wbEnc: shaFile(wbEnc),
      chrBm: shaFile(chrBm),
      safPlist: shaFile(safPlist),
    };

    const detected = detectLocalSources({ homeDir: fakeHome });
    const wb = detected.find((s) => s.kind === 'wavebox')!;
    assert.equal(wb.available, true);
    assert.equal(wb.needsExportFile, true);
    assert.deepEqual(wb.profileHints, ['Work', 'Personal']);
    assert.equal(wb.profiles.length, 1);

    const chr = detected.find((s) => s.kind === 'chrome')!;
    assert.equal(chr.available, true);
    assert.equal(chr.profiles.length, 1);
    assert.match(chr.profiles[0]!.name, /Chrome \(Main Profile\)/);
    assert.equal(chr.detail.includes('Arc'), false);
    assert.equal(chr.detail.includes('Vivaldi'), false);

    const saf = detected.find((s) => s.kind === 'safari')!;
    assert.equal(saf.available, true);
    assert.equal(saf.profiles.length, 1);
    assert.equal(saf.profiles[0]!.apps[0]!.name, 'Homebrew');

    // Verify parseSourceFileFromDisk reads cleanly and nothing on disk changed.
    const fromDisk = parseSourceFileFromDisk(chrBm);
    assert.equal(fromDisk.kind, 'chrome');
    assert.equal(shaFile(wbPrefs), beforeHashes.wbPrefs);
    assert.equal(shaFile(wbBm), beforeHashes.wbBm);
    assert.equal(shaFile(wbEnc), beforeHashes.wbEnc);
    assert.equal(shaFile(chrBm), beforeHashes.chrBm);
    assert.equal(shaFile(safPlist), beforeHashes.safPlist);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('parseWaveboxPreferences extracts profile names safely from wavebox.partitions2.info', () => {
  const res = parseWaveboxPreferences({ wavebox: { partitions2: { info: { a: { name: 'Ops' }, b: { name: 'Clients' } } } } });
  assert.deepEqual(res.profileNames, ['Ops', 'Clients']);
  assert.deepEqual(parseWaveboxPreferences(null).profileNames, []);
});

/* ---------- 3. Non-Destructive Merge, URL Dedupe, Ghosting & Auto-Ghost ---------- */

test('mergeSandboxIntoConfig preserves existing Space IDs/order, dedupes Imported group URLs, maps sites, and builds valid Ghosted Space', () => {
  const base = makeBaseConfig();
  const sections = configToSandboxSections(base);

  // Drop items into existing `sp-enuclea` (including duplicate Atera URL & unique Dash with sites),
  // drop Entra duplicate into `sp-alpha` (already via tpl-m365 template -> must be skipped!),
  // promote a new Space inside `Work` section before `sp-msp`.
  const workSec = sections.find((s) => s.groupId === 'grp-work')!;
  const enuclea = workSec.spaces.find((s) => s.id === 'sp-enuclea')!;
  enuclea.appGroups.push({
    id: 'grp-imported-sp-enuclea',
    name: IMPORTED_GROUP_NAME,
    locked: false,
    apps: [
      { id: 'tmp-dup', name: 'Atera Dup', url: 'https://www.app.atera.com', mode: 'follow' },
      { id: 'tmp-dash', name: 'Enuclea Dash', url: 'https://dash.enuclea.com/', mode: 'follow', sites: ['dash.enuclea.com', '*.enuclea.com'] },
    ],
  });

  const alphaSec = sections.find((s) => s.groupId === 'grp-clients')!;
  const alpha = alphaSec.spaces.find((s) => s.id === 'sp-alpha')!;
  alpha.appGroups.push({
    id: 'grp-imported-sp-alpha',
    name: IMPORTED_GROUP_NAME,
    locked: false,
    apps: [
      { id: 'tmp-entra', name: 'Entra Dup', url: 'https://entra.microsoft.com/', mode: 'follow' },
      { id: 'tmp-billing', name: 'Billing', url: 'https://billing.alpha.example/', mode: 'follow' },
    ],
  });

  // Insert newly promoted Space between `sp-enuclea` and `sp-msp`
  workSec.spaces.splice(1, 0, {
    id: 'sp-promoted-temp',
    name: 'AI Tools',
    color: '#4dc38c',
    isNew: true,
    existingApps: [
      { id: 'a1', name: 'OpenAI', url: 'https://platform.openai.com/', mode: 'follow' },
    ],
    appGroups: [],
  });

  // Build Ghosted Space via auto-ghosting un-imported profiles (kept fully constructed) + partial leftovers
  const incoming = hydrateProfiles([
    {
      srcId: 'wb-partial',
      name: 'Enuclea Legacy',
      color: '#7f99ef',
      apps: [
        { id: 'w1', name: 'Enuclea Dash', url: 'https://dash.enuclea.com/', sites: ['dash.enuclea.com'], isTab: false },
        { id: 'w2', name: 'Syncro', url: 'https://app.syncromsp.com/', sites: [], isTab: false },
      ],
      tabs: [{ id: 'wt1', name: 'DNS Check', url: 'https://mxtoolbox.com/', sites: [], isTab: true }],
    },
    {
      srcId: 'wb-untouched',
      name: 'Personal Untouched',
      color: '#be9a2a',
      apps: [
        { id: 'w3', name: 'YouTube', url: 'https://www.youtube.com/', sites: [], isTab: false },
      ],
      tabs: [{ id: 'wt2', name: 'News', url: 'https://news.ycombinator.com/', sites: [], isTab: true }],
    },
  ]);
  incoming[0]!.apps[0]!.placedIn = 'Enuclea';

  const autoRes = autoGhostUnimportedProfiles(incoming);
  assert.equal(autoRes.autoProfs, 1); // Personal Untouched whole profile
  assert.equal(autoRes.autoItems, 4); // Syncro + DNS Check + YouTube + News

  const nowMs = Date.parse('2026-12-10T12:00:00Z');
  const ghostSp = buildGhostedSpace(autoRes.profiles, { nowMs });
  assert.ok(ghostSp);
  assert.equal(ghostSp.expiresAt, '2027-01-09');
  assert.equal(ghostSp.itemCount, 4);
  const untouchedGrp = ghostSp.appGroups.find((g) => g.name === 'Personal Untouched')!;
  assert.equal(untouchedGrp.fromWholeProfile, true);
  assert.equal(untouchedGrp.apps.length, 2); // Both app + tab kept intact!
  const partialGrp = ghostSp.appGroups.find((g) => g.name === 'Enuclea Legacy')!;
  assert.equal(partialGrp.fromWholeProfile, false);
  assert.equal(partialGrp.apps.length, 2); // Only leftover Syncro + DNS Check!

  const merged = mergeSandboxIntoConfig(base, sections, ghostSp, { nowMs });
  const checked = validateConfig(merged);
  assert.deepEqual(checked.issues.filter((i) => i.level === 'error'), []);
  assert.ok(checked.config);

  // Verify existing Space IDs, order, and sensitive attributes preserved!
  const enucleaAfter = merged.spaces.find((s) => s.id === 'sp-enuclea')!;
  assert.equal(enucleaAfter.privacy_lock_exempt, true);
  assert.equal(enucleaAfter.downloads, '~/Downloads/Enuclea');
  assert.equal(enucleaAfter.apps?.length, 1);
  assert.equal(enucleaAfter.app_groups?.length, 2); // Core + Imported
  const impGrp = enucleaAfter.app_groups!.find((g) => g.name === IMPORTED_GROUP_NAME)!;
  assert.equal(impGrp.apps.length, 1); // Atera duplicate skipped!
  assert.equal(impGrp.apps[0]!.name, 'Enuclea Dash');
  assert.deepEqual(impGrp.apps[0]!.sites, ['dash.enuclea.com', 'enuclea.com']);

  // Verify template app dedupe on sp-alpha!
  const alphaAfter = merged.spaces.find((s) => s.id === 'sp-alpha')!;
  const alphaImp = alphaAfter.app_groups!.find((g) => g.name === IMPORTED_GROUP_NAME)!;
  assert.equal(alphaImp.apps.length, 1);
  assert.equal(alphaImp.apps[0]!.name, 'Billing');

  // Verify proxy preserved on sp-msp and exact insertion order in Work rail group!
  const mspAfter = merged.spaces.find((s) => s.id === 'sp-msp')!;
  assert.equal(mspAfter.proxy, 'http://proxy.internal:8080');
  const workRail = merged.rail[0]!;
  assert.ok('group' in workRail);
  assert.equal(workRail.spaces[0], 'sp-enuclea');
  assert.equal(workRail.spaces[2], 'sp-msp');
  assert.equal(merged.spaces.find((s) => s.id === workRail.spaces[1])?.name, 'AI Tools');

  // Verify Ghosted Space created cleanly & YAML preview renders version: 1
  const ghostAfter = merged.spaces.find(isGhostedSpaceDef)!;
  assert.ok(ghostAfter);
  assert.equal(ghostAfter.ghosted_expires_at, '2027-01-09');
  const hydratedBack = hydrateProfilesFromGhostedSpace(ghostAfter);
  assert.equal(hydratedBack.length, 2);
  const yamlOut = renderMergedConfigYaml(merged);
  assert.match(yamlOut, /^# Bulkhead merged config/m);
  assert.match(yamlOut, /^version: 1$/m);
  assert.match(yamlOut, /ghosted_expires_at: 2027-01-09/);
  const reparsedDoc = parseDocument(yamlOut);
  assert.equal(reparsedDoc.errors.length, 0);
  const revalidated = validateConfig(reparsedDoc.toJS());
  assert.deepEqual(revalidated.issues.filter((i) => i.level === 'error'), []);
  assert.ok(revalidated.config);
});

/* ---------- 4. 30-Day Expiry Logic & ConfigStore Backup ---------- */

test('30-day expiry logic prunes expired Ghosted Space and cleans up empty Holding group', () => {
  const base = makeBaseConfig();
  const createdMs = Date.parse('2026-12-10T10:00:00Z');
  const expiresAt = ghostExpiryDate(createdMs, 30);
  assert.equal(expiresAt, '2027-01-09');

  assert.equal(isGhostedSpaceExpired(expiresAt, Date.parse('2027-01-09T23:59:59Z')), false);
  assert.equal(isGhostedSpaceExpired(expiresAt, Date.parse('2027-01-10T00:00:01Z')), true);

  const ghostSp = buildGhostedSpace(
    autoGhostUnimportedProfiles(
      hydrateProfiles([
        { srcId: 'p1', name: 'Old Profile', color: '#7f99ef', apps: [{ id: 'a1', name: 'Example', url: 'https://example.com/', sites: [], isTab: false }], tabs: [] },
      ]),
    ).profiles,
    { nowMs: createdMs },
  );
  const withGhost = mergeSandboxIntoConfig(base, configToSandboxSections(base), ghostSp, { nowMs: createdMs });
  assert.ok(withGhost.spaces.some(isGhostedSpaceDef));
  assert.ok(withGhost.rail.some((e) => 'group' in e && e.group.id === 'grp-holding'));

  // Day 29: still kept
  const notYet = pruneExpiredGhostedSpaces(withGhost, Date.parse('2027-01-08T12:00:00Z'));
  assert.equal(notYet.removedIds.length, 0);

  // Day 31: automatically pruned + empty Holding rail group cleaned up!
  const expired = pruneExpiredGhostedSpaces(withGhost, Date.parse('2027-01-10T01:00:00Z'));
  assert.equal(expired.removedIds.length, 1);
  assert.equal(expired.config.spaces.some(isGhostedSpaceDef), false);
  assert.equal(expired.config.rail.some((e) => 'group' in e && e.group.id === 'grp-holding'), false);
  assert.equal(expired.config.spaces.length, base.spaces.length);

  // Explicit removal removes Ghosted immediately
  const deleted = removeGhostedSpacesFromConfig(withGhost);
  assert.equal(deleted.removedIds.length, 1);
  assert.equal(deleted.config.spaces.some(isGhostedSpaceDef), false);
});

test('ConfigStore.applyWithBackup writes pre-import backup to config/history/ before saving merged config', () => {
  const dir = makeTempDir('bulkhead-store-import-');
  try {
    const file = path.join(dir, 'config', 'bulkhead.config.yaml');
    const store = new ConfigStore({ file });
    store.load();
    const initialYaml = fs.readFileSync(file, 'utf8');

    const next = structuredClone(store.config);
    next.spaces.push({ id: 'sp-imported', name: 'Imported Space', color: '#4dc38c', apps: [] });
    next.rail.push({ spaces: ['sp-imported'] });

    const backupPath = store.applyWithBackup(next, 'pre-import');
    assert.ok(backupPath);
    assert.ok(backupPath.includes(path.join('config', 'history')));
    assert.ok(backupPath.endsWith('.pre-import.yaml'));
    assert.equal(fs.readFileSync(backupPath, 'utf8'), initialYaml);

    const reloaded = new ConfigStore({ file }).load();
    assert.equal(reloaded.problem, null);
    assert.ok(reloaded.config.spaces.some((s) => s.id === 'sp-imported'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 5. Browser Integration: Ghosted Space click -> Importer hold view, expiry, Privacy Lock ---------- */

test('Browser opens Import & Migrate hold view on clicking Ghosted Space, prunes expired on start, and respects Privacy Lock', async () => {
  const base = makeBaseConfig();
  const createdMs = Date.parse('2026-12-10T10:00:00Z');
  const ghostSp = buildGhostedSpace(
    autoGhostUnimportedProfiles(
      hydrateProfiles([
        { srcId: 'p1', name: 'Held Profile', color: '#7f99ef', apps: [{ id: 'a1', name: 'Held App', url: 'https://held.example/', sites: [], isTab: false }], tabs: [] },
      ]),
    ).profiles,
    { nowMs: createdMs },
  );
  let current = mergeSandboxIntoConfig(base, configToSandboxSections(base), ghostSp, { nowMs: createdMs });
  const ghostId = current.spaces.find(isGhostedSpaceDef)!.id;

  const engine = new FakeEngine();
  const config: ConfigPort = {
    get config() {
      return current;
    },
    blockedBy: null,
    update(next) {
      current = next;
    },
    replaceBrokenFile() {},
  };
  const state: StatePort = { data: emptyState(), touch() {}, flush() {} };
  const browser = new Browser({
    engine,
    config,
    state,
    extensions: { resolve: async () => null },
    ui: {
      confirm: async () => true,
      contextMenu() {},
      lockOnePassword: async () => ({ status: 'none', detail: '' }),
      authenticateUnlock: async () => true,
    },
    build: { version: '0.1.2', commit: 'test', builtAt: '2026-12-10T00:00:00Z', channel: 'test' },
    log() {},
    now: () => createdMs + 86_400_000, // Day 1 (not expired)
  });

  browser.start();
  assert.equal(browser.activeSpaceId(), 'sp-enuclea');
  const railBefore = browser.shellState().rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces));
  const ghostRail = railBefore.find((s) => s.id === ghostId);
  assert.ok(ghostRail);
  assert.equal(ghostRail.ghostedCount, 1);
  assert.equal(ghostRail.ghostedExpiresAt, '2027-01-09');

  // Clicking Ghosted Space opens Import & Migrate straight to ghosted hold view without changing activeSpace!
  await browser.dispatch({ type: 'select-space', id: ghostId });
  let sh = browser.shellState();
  assert.deepEqual(sh.importMigrate?.open, true);
  assert.equal(sh.importMigrate?.ghosted, true);
  assert.equal(browser.activeSpaceId(), 'sp-enuclea');

  // Engaging Privacy Lock closes Import & Migrate and blocks reopening while locked
  await browser.dispatch({ type: 'privacy-lock', keepCurrent: false });
  assert.equal(browser.shellState().importMigrate, null);
  await browser.dispatch({ type: 'import-migrate-open', ghosted: false });
  assert.equal(browser.shellState().importMigrate, null);
  await browser.dispatch({ type: 'privacy-unlock' });

  // Delete Ghosted Space removes ONLY the holding Space
  assert.ok(parseCommand({ type: 'delete-ghosted-space' }));
  await browser.dispatch({ type: 'delete-ghosted-space' });
  assert.equal(current.spaces.some(isGhostedSpaceDef), false);
  assert.equal(current.spaces.length, base.spaces.length);

  // Verify automatic expiry prune on startup when past 30 days
  current = mergeSandboxIntoConfig(base, configToSandboxSections(base), ghostSp, { nowMs: createdMs });
  const browserExpired = new Browser({
    engine: new FakeEngine(),
    config,
    state: { data: emptyState(), touch() {}, flush() {} },
    extensions: { resolve: async () => null },
    ui: { confirm: async () => true, contextMenu() {} },
    build: { version: '0.1.2', commit: 'test', builtAt: '2026-12-10T00:00:00Z', channel: 'test' },
    log() {},
    now: () => Date.parse('2027-01-12T00:00:00Z'), // Day 33 -> expired!
  });
  browserExpired.start();
  assert.equal(current.spaces.some(isGhostedSpaceDef), false);
  assert.equal(browserExpired.activeSpaceId(), 'sp-enuclea');
});

test('normUrl deduplicates www, case, and trailing slash while keeping distinct query strings', () => {
  assert.equal(normUrl('https://www.Example.com/admin/'), normUrl('https://example.com/admin'));
  assert.notEqual(normUrl('https://example.com/app?tenant=a'), normUrl('https://example.com/app?tenant=b'));
});

/* ---------- 6. QA Regressions (D1–D6) ---------- */

test('D1 + D2 + D5: second import merges into existing Ghosted Space, extends expiry only on new items, and skip-auto-ghost preserves live hold', () => {
  const base = makeBaseConfig();
  const day0 = Date.parse('2026-12-10T12:00:00Z'); // +30d => 2027-01-09
  const day10 = Date.parse('2026-12-20T12:00:00Z'); // +30d => 2027-01-19
  const day15 = Date.parse('2026-12-25T12:00:00Z'); // +30d => 2027-01-24

  // Import Source A (Wavebox) on Day 0: one partial profile + one untouched whole profile.
  const srcA = hydrateProfiles([
    {
      srcId: 'wb-ops',
      name: 'Enuclea Ops',
      color: '#7f99ef',
      apps: [
        { id: 'a1', name: 'Dash', url: 'https://dash.enuclea.com/', sites: [], isTab: false },
        { id: 'a2', name: 'Syncro', url: 'https://app.syncromsp.com/', sites: [], isTab: false },
      ],
      tabs: [],
    },
    {
      srcId: 'wb-legacy',
      name: 'Legacy Client',
      color: '#be9a2a',
      apps: [{ id: 'a3', name: 'Old Portal', url: 'https://old.client.example/', sites: [], isTab: false }],
      tabs: [],
    },
  ]);
  srcA[0]!.apps[0]!.placedIn = 'Enuclea';
  const ghostA = buildGhostedSpace(autoGhostUnimportedProfiles(srcA).profiles, { nowMs: day0 });
  const afterA = mergeSandboxIntoConfig(base, configToSandboxSections(base), ghostA, { nowMs: day0 });
  const liveGhostA = afterA.spaces.find(isGhostedSpaceDef)!;
  assert.equal(liveGhostA.ghosted_expires_at, '2027-01-09');
  assert.equal(liveGhostA.app_groups?.length, 2);

  // Import Source B (Chrome) on Day 10: one duplicate URL (Syncro) + one brand-new URL (MDN).
  const srcB = hydrateProfiles([
    {
      srcId: 'chr-bar',
      name: 'Chrome (Work) — Bookmarks Bar',
      color: '#5cb572',
      apps: [
        { id: 'c1', name: 'Syncro Dup', url: 'https://www.app.syncromsp.com', sites: [], isTab: false },
        { id: 'c2', name: 'MDN Docs', url: 'https://developer.mozilla.org/', sites: [], isTab: false },
      ],
      tabs: [],
    },
  ]);
  const ghostB = buildGhostedSpace(autoGhostUnimportedProfiles(srcB).profiles, {
    nowMs: day10,
    existingSpaceId: liveGhostA.id,
  });
  const afterB = mergeSandboxIntoConfig(afterA, configToSandboxSections(afterA), ghostB, {
    ghostMode: 'merge',
    removeGhosted: false,
    nowMs: day10,
  });

  const checkedB = validateConfig(afterB);
  assert.deepEqual(checkedB.issues.filter((i) => i.level === 'error'), []);
  const liveGhostB = afterB.spaces.find(isGhostedSpaceDef)!;
  assert.equal(liveGhostB.app_groups?.length, 3);
  const opsGrp = liveGhostB.app_groups!.find((g) => g.name === 'Enuclea Ops')!;
  const legacyGrp = liveGhostB.app_groups!.find((g) => g.name === 'Legacy Client')!;
  const chrGrp = liveGhostB.app_groups!.find((g) => g.name === 'Chrome (Work) — Bookmarks Bar')!;
  assert.equal(opsGrp.apps.length, 1);
  assert.equal(opsGrp.ghosted_expires_at, '2027-01-09');
  assert.equal(legacyGrp.ghosted_whole_profile, true);
  assert.equal(legacyGrp.ghosted_expires_at, '2027-01-09');
  assert.equal(chrGrp.apps.length, 1); // Syncro duplicate skipped cleanly!
  assert.equal(chrGrp.apps[0]!.url, 'https://developer.mozilla.org/');
  assert.equal(chrGrp.ghosted_expires_at, '2027-01-19');
  // Space expiry extended to max(existing, now + 30d) because new item was added.
  assert.equal(liveGhostB.ghosted_expires_at, '2027-01-19');

  // Apply on Day 15 with nothing newly placed / skip auto-ghost (ghostSpace = null) AND with duplicate-only ghostSpace:
  // existing Ghosted Space and its expiry ('2027-01-19') must stay untouched!
  const afterSkip = mergeSandboxIntoConfig(afterB, configToSandboxSections(afterB), null, {
    ghostMode: 'merge',
    removeGhosted: false,
    nowMs: day15,
  });
  const ghostAfterSkip = afterSkip.spaces.find(isGhostedSpaceDef)!;
  assert.equal(ghostAfterSkip.app_groups?.length, 3);
  assert.equal(ghostAfterSkip.ghosted_expires_at, '2027-01-19');

  const dupOnlyGhost = buildGhostedSpace(
    autoGhostUnimportedProfiles(
      hydrateProfiles([
        {
          srcId: 'dup-src',
          name: 'Dup Source',
          color: '#00b3cb',
          apps: [{ id: 'd1', name: 'MDN Again', url: 'https://www.developer.mozilla.org', sites: [], isTab: false }],
          tabs: [],
        },
      ]),
    ).profiles,
    { nowMs: day15 },
  );
  const afterDupOnly = mergeSandboxIntoConfig(afterB, configToSandboxSections(afterB), dupOnlyGhost, {
    ghostMode: 'merge',
    removeGhosted: false,
    nowMs: day15,
  });
  const ghostAfterDupOnly = afterDupOnly.spaces.find(isGhostedSpaceDef)!;
  assert.equal(ghostAfterDupOnly.app_groups?.length, 3);
  assert.equal(ghostAfterDupOnly.ghosted_expires_at, '2027-01-19');

  // Per-group expiry pruning: on 2027-01-11, Wavebox groups (2027-01-09) expire while Chrome (2027-01-19) survives!
  const partialPrune = pruneExpiredGhostedSpaces(afterB, Date.parse('2027-01-11T00:00:00Z'));
  assert.equal(partialPrune.removedIds.length, 0);
  assert.equal(partialPrune.removedGroupIds.length, 2);
  const survivingGhost = partialPrune.config.spaces.find(isGhostedSpaceDef)!;
  assert.equal(survivingGhost.app_groups?.length, 1);
  assert.equal(survivingGhost.app_groups![0]!.name, 'Chrome (Work) — Bookmarks Bar');

  // On 2027-01-21, Chrome's group also expires -> entire Ghosted Space & Holding group removed!
  const fullPrune = pruneExpiredGhostedSpaces(partialPrune.config, Date.parse('2027-01-21T00:00:00Z'));
  assert.equal(fullPrune.removedIds.length, 1);
  assert.equal(fullPrune.config.spaces.some(isGhostedSpaceDef), false);
  assert.equal(fullPrune.config.rail.some((e) => 'group' in e && e.group.id === 'grp-holding'), false);
});

test('D3: renderMergedConfigYaml round-trips tricky YAML scalar names with exact parity via yaml.parse', () => {
  const trickyNames = [
    'TODO:',
    'Clients:',
    '1e5',
    '1E-5',
    '.inf',
    '-.inf',
    '.NaN',
    '0x1F',
    '0o77',
    '0b101',
    '+1',
    '-1',
    '0',
    '3.14',
    'true',
    'false',
    'null',
    'yes',
    'no',
    'on',
    'off',
    'y',
    'n',
    '~',
    '#tag',
    'a: b',
    'a # b',
    'quote"here',
  ];

  const base = makeBaseConfig();
  const sections = configToSandboxSections(base);
  sections[0]!.spaces.push({
    id: 'sp-tricky-temp',
    name: 'TODO:',
    color: '#7f99ef',
    isNew: true,
    existingApps: trickyNames.map((name, i) => ({
      id: `app-t-${i}`,
      name,
      url: `https://example.com/item/${i}`,
      mode: 'follow' as const,
    })),
    appGroups: [
      {
        id: 'grp-clients-colon',
        name: 'Clients:',
        locked: false,
        apps: [{ id: 'app-c1', name: '1e5', url: 'https://clients.example.com/', mode: 'follow' }],
      },
    ],
  });

  const merged = mergeSandboxIntoConfig(base, sections, null, { nowMs: Date.parse('2026-12-10T12:00:00Z') });
  const yamlText = renderMergedConfigYaml(merged);
  const doc = parseDocument(yamlText);
  assert.deepEqual(doc.errors, []);

  const parsed = parse(yamlText) as Config;
  assert.deepEqual(parsed, merged);

  const todoSpace = parsed.spaces.find((s) => s.name === 'TODO:');
  assert.ok(todoSpace);
  assert.deepEqual(
    todoSpace.apps?.map((a) => a.name),
    trickyNames,
  );
  assert.equal(todoSpace.app_groups?.[0]?.name, 'Clients:');
  assert.equal(todoSpace.app_groups?.[0]?.apps?.[0]?.name, '1e5');

  const validated = validateConfig(parsed);
  assert.deepEqual(validated.issues.filter((i) => i.level === 'error'), []);
});

test('D4: hydrateProfilesFromGhostedSpace hydrates partial leftover groups as partial, not whole profiles', () => {
  const ghostSpace = {
    id: 'sp-ghosted',
    name: 'Ghosted',
    color: '#818c97',
    ghosted_expires_at: '2027-01-09',
    apps: [],
    app_groups: [
      {
        id: 'grp-whole',
        name: 'Whole Profile',
        ghosted_whole_profile: true,
        ghosted_expires_at: '2027-01-09',
        apps: [{ id: 'a1', name: 'App 1', url: 'https://one.example/', mode: 'follow' as const }],
      },
      {
        id: 'grp-partial-omitted',
        name: 'Partial Omitted',
        ghosted_expires_at: '2027-01-12',
        apps: [{ id: 'a2', name: 'App 2', url: 'https://two.example/', mode: 'follow' as const }],
      },
      {
        id: 'grp-partial-false',
        name: 'Partial False',
        ghosted_whole_profile: false,
        ghosted_expires_at: '2027-01-14',
        apps: [{ id: 'a3', name: 'App 3', url: 'https://three.example/', mode: 'follow' as const }],
      },
    ],
  };

  const hydrated = hydrateProfilesFromGhostedSpace(ghostSpace);
  assert.equal(hydrated.length, 3);

  const whole = hydrated.find((p) => p.name === 'Whole Profile')!;
  assert.equal(whole.ghosted, true);
  assert.equal(whole.apps[0]!.ghosted, false);
  assert.equal(whole.expiresAt, '2027-01-09');

  const partialOmitted = hydrated.find((p) => p.name === 'Partial Omitted')!;
  assert.equal(partialOmitted.ghosted, false);
  assert.equal(partialOmitted.apps[0]!.ghosted, true);
  assert.equal(partialOmitted.expiresAt, '2027-01-12');

  const partialFalse = hydrated.find((p) => p.name === 'Partial False')!;
  assert.equal(partialFalse.ghosted, false);
  assert.equal(partialFalse.apps[0]!.ghosted, true);
  assert.equal(partialFalse.expiresAt, '2027-01-14');
});

test('D6: detectLocalSources reports Safari as Protected when ~/Library/Safari or Bookmarks.plist denies access', () => {
  const dirUnreadableFolder = makeTempDir('bulkhead-safari-dir-tcc-');
  const dirUnreadableFile = makeTempDir('bulkhead-safari-file-tcc-');
  const dirEmpty = makeTempDir('bulkhead-safari-empty-');
  const blockedFolder = path.join(dirUnreadableFolder, 'Library', 'Safari');
  const blockedFileDir = path.join(dirUnreadableFile, 'Library', 'Safari');
  const blockedFile = path.join(blockedFileDir, 'Bookmarks.plist');

  try {
    // 1. Unreadable ~/Library/Safari folder (simulates macOS TCC denial on the folder itself)
    fs.mkdirSync(blockedFolder, { recursive: true });
    fs.writeFileSync(path.join(blockedFolder, 'Bookmarks.plist'), '<plist/>');
    fs.chmodSync(blockedFolder, 0o000);

    const resFolder = detectLocalSources({ homeDir: dirUnreadableFolder }).find((s) => s.kind === 'safari')!;
    assert.equal(resFolder.available, false);
    assert.match(resFolder.detail, /Protected/i);
    assert.match(resFolder.hint ?? '', /Full Disk Access/i);

    // 2. Readable ~/Library/Safari folder but unreadable Bookmarks.plist
    fs.mkdirSync(blockedFileDir, { recursive: true });
    fs.writeFileSync(blockedFile, '<plist/>');
    fs.chmodSync(blockedFile, 0o000);

    const resFile = detectLocalSources({ homeDir: dirUnreadableFile }).find((s) => s.kind === 'safari')!;
    assert.equal(resFile.available, false);
    assert.match(resFile.detail, /Protected/i);

    // 3. Readable empty ~/Library/Safari folder (genuinely no bookmarks file)
    fs.mkdirSync(path.join(dirEmpty, 'Library', 'Safari'), { recursive: true });
    const resEmpty = detectLocalSources({ homeDir: dirEmpty }).find((s) => s.kind === 'safari')!;
    assert.equal(resEmpty.available, false);
    assert.equal(resEmpty.detail, 'No Safari bookmarks found');
  } finally {
    try { fs.chmodSync(blockedFolder, 0o700); } catch {}
    try { fs.chmodSync(blockedFile, 0o600); } catch {}
    fs.rmSync(dirUnreadableFolder, { recursive: true, force: true });
    fs.rmSync(dirUnreadableFile, { recursive: true, force: true });
    fs.rmSync(dirEmpty, { recursive: true, force: true });
  }
});

test('L1: Ghosted merge skips URLs already placed on non-Ghosted Spaces (loose apps and app_groups) without creating empty holds', () => {
  const base = makeBaseConfig();
  const day0 = Date.parse('2026-12-10T12:00:00Z');
  const day5 = Date.parse('2026-12-15T12:00:00Z');

  // 1. Source whose every candidate URL is already placed on non-Ghosted Spaces (loose app + grouped app, with www/slash variants):
  const allPlacedProfiles = hydrateProfiles([
    {
      srcId: 'reimport-placed',
      name: 'Already Placed Profile',
      color: '#7f99ef',
      apps: [
        { id: 'p1', name: 'Atera Loose Dup', url: 'https://www.app.atera.com', sites: [], isTab: false },
        { id: 'p2', name: 'Epoch Group Dup', url: 'https://epoch.enuclea.com', sites: [], isTab: false },
        { id: 'p3', name: 'Cloudflare Loose Dup', url: 'https://dash.cloudflare.com/', sites: [], isTab: false },
      ],
      tabs: [],
    },
  ]);
  const allPlacedGhost = buildGhostedSpace(autoGhostUnimportedProfiles(allPlacedProfiles).profiles, { nowMs: day0 });
  const mergedEmpty = mergeSandboxIntoConfig(base, configToSandboxSections(base), allPlacedGhost, {
    ghostMode: 'merge',
    removeGhosted: false,
    nowMs: day0,
  });
  assert.equal(mergedEmpty.spaces.some(isGhostedSpaceDef), false);
  assert.equal(mergedEmpty.rail.some((e) => 'group' in e && e.group.id === 'grp-holding'), false);
  assert.deepEqual(validateConfig(mergedEmpty).issues.filter((i) => i.level === 'error'), []);

  // 2. Mixed re-import: one profile fully placed (must not create empty group) + one profile with placed + untouched URL:
  const mixedProfiles = hydrateProfiles([
    {
      srcId: 'reimport-fully-placed',
      name: 'Fully Placed Profile',
      color: '#5cb572',
      apps: [{ id: 'm1', name: 'Epoch Again', url: 'https://www.epoch.enuclea.com/', sites: [], isTab: false }],
      tabs: [],
    },
    {
      srcId: 'reimport-mixed',
      name: 'Mixed Profile',
      color: '#00b3cb',
      apps: [
        { id: 'm2', name: 'Atera Already Placed', url: 'https://app.atera.com/', sites: [], isTab: false },
        { id: 'm3', name: 'Untouched Tool', url: 'https://untouched.example.org/', sites: [], isTab: false },
      ],
      tabs: [],
    },
  ]);
  const mixedGhost = buildGhostedSpace(autoGhostUnimportedProfiles(mixedProfiles).profiles, { nowMs: day0 });
  const mergedMixed = mergeSandboxIntoConfig(base, configToSandboxSections(base), mixedGhost, {
    ghostMode: 'merge',
    removeGhosted: false,
    nowMs: day0,
  });
  const ghostAfterMixed = mergedMixed.spaces.find(isGhostedSpaceDef)!;
  assert.ok(ghostAfterMixed);
  assert.equal(ghostAfterMixed.app_groups?.length, 1);
  assert.equal(ghostAfterMixed.app_groups![0]!.name, 'Mixed Profile');
  assert.deepEqual(
    ghostAfterMixed.app_groups![0]!.apps.map((a) => a.url),
    ['https://untouched.example.org/'],
  );
  assert.equal(ghostAfterMixed.ghosted_expires_at, '2027-01-09');

  // 3. Re-importing only already-placed URLs on Day 5 preserves the existing Ghosted Space and does NOT bump expiry:
  const mergedReimport = mergeSandboxIntoConfig(
    mergedMixed,
    configToSandboxSections(mergedMixed),
    buildGhostedSpace(autoGhostUnimportedProfiles(allPlacedProfiles).profiles, { nowMs: day5 }),
    { ghostMode: 'merge', removeGhosted: false, nowMs: day5 },
  );
  const ghostAfterReimport = mergedReimport.spaces.find(isGhostedSpaceDef)!;
  assert.equal(ghostAfterReimport.app_groups?.length, 1);
  assert.equal(ghostAfterReimport.ghosted_expires_at, '2027-01-09');
  assert.deepEqual(validateConfig(mergedReimport).issues.filter((i) => i.level === 'error'), []);
});

test('L2: pruneExpiredGhostedSpaces writes back survivingLoose and is idempotent on repeated ticks', () => {
  const base = makeBaseConfig();

  // Case 1: Hand-edited Ghosted Space with expired loose apps AND a non-expired app_group.
  const withLooseAndGroup = structuredClone(base);
  withLooseAndGroup.spaces.push({
    id: 'sp-ghosted',
    name: 'Ghosted',
    color: '#818c97',
    ghosted_expires_at: '2027-01-09',
    apps: [{ id: 'app-loose-1', name: 'Old Loose', url: 'https://loose.example.com/', mode: 'follow' }],
    app_groups: [
      {
        id: 'grp-fresh',
        name: 'Fresh Hold',
        ghosted_expires_at: '2027-01-20',
        apps: [{ id: 'app-fresh-1', name: 'Fresh App', url: 'https://fresh.example.com/', mode: 'follow' }],
      },
    ],
  });
  withLooseAndGroup.rail.push({ group: { id: 'grp-holding', name: 'Holding', collapsed: false }, spaces: ['sp-ghosted'] });

  const tickMs = Date.parse('2027-01-10T12:00:00Z');
  const firstPass = pruneExpiredGhostedSpaces(withLooseAndGroup, tickMs);
  assert.equal(firstPass.changed, true);
  assert.deepEqual(firstPass.removedIds, []);
  assert.deepEqual(firstPass.removedGroupIds, []);
  const ghostAfterFirst = firstPass.config.spaces.find(isGhostedSpaceDef)!;
  assert.ok(ghostAfterFirst);
  assert.deepEqual(ghostAfterFirst.apps, []);
  assert.equal(ghostAfterFirst.app_groups?.length, 1);
  assert.equal(ghostAfterFirst.ghosted_expires_at, '2027-01-20');
  assert.deepEqual(validateConfig(firstPass.config).issues.filter((i) => i.level === 'error'), []);

  // Second pass at the same tick must be a complete no-op (idempotent).
  const secondPass = pruneExpiredGhostedSpaces(firstPass.config, tickMs);
  assert.equal(secondPass.changed, false);
  assert.deepEqual(secondPass.removedIds, []);
  assert.deepEqual(secondPass.removedGroupIds, []);

  // Case 2: Hand-edited Ghosted Space with ONLY expired loose apps (no surviving groups) removes the space cleanly.
  const onlyLoose = structuredClone(base);
  onlyLoose.spaces.push({
    id: 'sp-ghosted',
    name: 'Ghosted',
    color: '#818c97',
    ghosted_expires_at: '2027-01-09',
    apps: [{ id: 'app-loose-only', name: 'Loose Only', url: 'https://loose-only.example.com/', mode: 'follow' }],
    app_groups: [],
  });
  onlyLoose.rail.push({ group: { id: 'grp-holding', name: 'Holding', collapsed: false }, spaces: ['sp-ghosted'] });

  const loosePruned = pruneExpiredGhostedSpaces(onlyLoose, tickMs);
  assert.equal(loosePruned.changed, true);
  assert.deepEqual(loosePruned.removedIds, ['sp-ghosted']);
  assert.equal(loosePruned.config.spaces.some(isGhostedSpaceDef), false);
  assert.equal(loosePruned.config.rail.some((e) => 'group' in e && e.group.id === 'grp-holding'), false);

  const looseSecondPass = pruneExpiredGhostedSpaces(loosePruned.config, tickMs);
  assert.equal(looseSecondPass.changed, false);
});

test('R1: rebaseSandboxSections honors disk renames/deletes while keeping untouched staged edits, and mergeSandboxIntoConfig never resurrects deleted Spaces', () => {
  const prevBase = makeBaseConfig();
  const sandbox = configToSandboxSections(prevBase);
  const profiles = hydrateProfiles([
    {
      srcId: 'p-ext',
      name: 'Ext Profile',
      color: '#50b584',
      apps: [
        { id: 'a-keep', name: 'Keep App', url: 'https://keep.example.com/', sites: [], isTab: false },
        { id: 'a-drop', name: 'Drop App', url: 'https://drop.example.com/', sites: [], isTab: false },
      ],
      tabs: [],
    },
  ]);

  // Stage edits in sandbox:
  // 1) Rename sp-msp -> "MSP Staged"
  // 2) Rename sp-enuclea -> "Enuclea Local" (disk will ALSO rename sp-enuclea -> disk must win)
  // 3) Drop Keep App into sp-msp Imported group, Drop App into sp-alpha Imported group
  // 4) Promote a brand new Space (isNew: true)
  const workSec = sandbox.find((s) => s.groupId === 'grp-work')!;
  const msp = workSec.spaces.find((s) => s.id === 'sp-msp')!;
  const enuclea = workSec.spaces.find((s) => s.id === 'sp-enuclea')!;
  const clientsSec = sandbox.find((s) => s.groupId === 'grp-clients')!;
  const alpha = clientsSec.spaces.find((s) => s.id === 'sp-alpha')!;

  msp.name = 'MSP Staged';
  enuclea.name = 'Enuclea Local';
  msp.appGroups.push({
    id: 'grp-imported-sp-msp',
    name: IMPORTED_GROUP_NAME,
    locked: false,
    apps: [{ id: 'app-keep', name: 'Keep App', url: 'https://keep.example.com/', mode: 'follow', srcId: 'p-ext', srcItemId: 'a-keep', imported: true }],
  });
  alpha.appGroups.push({
    id: 'grp-imported-sp-alpha',
    name: IMPORTED_GROUP_NAME,
    locked: false,
    apps: [{ id: 'app-drop', name: 'Drop App', url: 'https://drop.example.com/', mode: 'follow', srcId: 'p-ext', srcItemId: 'a-drop', imported: true }],
  });
  workSec.spaces.push({
    id: 'sp-promoted-new',
    name: 'Promoted Lab',
    color: '#e59a4a',
    isNew: true,
    existingApps: [{ id: 'app-lab', name: 'Lab UI', url: 'https://lab.example.com/', mode: 'follow', imported: true }],
    appGroups: [],
  });
  profiles[0]!.apps[0]!.placedIn = 'MSP Staged';
  profiles[0]!.apps[1]!.placedIn = 'Alpha Corp';

  // Simulate outside edit on disk:
  // - Rename sp-enuclea -> "Enuclea Disk Wins"
  // - Delete sp-alpha completely from spaces & rail
  const nextBase = structuredClone(prevBase);
  nextBase.spaces.find((s) => s.id === 'sp-enuclea')!.name = 'Enuclea Disk Wins';
  nextBase.spaces = nextBase.spaces.filter((s) => s.id !== 'sp-alpha');
  nextBase.rail = nextBase.rail
    .map((e) => (typeof e === 'object' && 'spaces' in e ? { ...e, spaces: e.spaces.filter((id) => id !== 'sp-alpha') } : e))
    .filter((e) => !(typeof e === 'object' && 'spaces' in e) || e.spaces.length > 0);

  // Even if an unrebased stale sandbox were passed directly to mergeSandboxIntoConfig,
  // non-isNew deleted sp-alpha must NEVER be resurrected.
  const directMerge = mergeSandboxIntoConfig(nextBase, sandbox, null);
  assert.equal(directMerge.spaces.some((s) => s.id === 'sp-alpha' || s.name === 'Alpha Corp'), false);

  // Rebase staged edits onto nextBase.
  const rebased = rebaseSandboxSections(prevBase, nextBase, sandbox, profiles);
  assert.deepEqual(rebased.droppedSpaces, ['sp-alpha']);
  assert.deepEqual(rebased.renamedByDisk, { 'sp-enuclea': 'Enuclea Disk Wins' });

  const allRebased = rebased.sections.flatMap((s) => s.spaces);
  assert.equal(allRebased.find((s) => s.id === 'sp-enuclea')?.name, 'Enuclea Disk Wins');
  assert.equal(allRebased.find((s) => s.id === 'sp-msp')?.name, 'MSP Staged');
  assert.equal(allRebased.some((s) => s.id === 'sp-alpha'), false);
  assert.equal(allRebased.find((s) => s.id === 'sp-promoted-new')?.isNew, true);
  assert.equal(
    allRebased.find((s) => s.id === 'sp-msp')?.appGroups.find((g) => g.name === IMPORTED_GROUP_NAME)?.apps.some((a) => a.name === 'Keep App'),
    true,
  );
  // Chip placed in deleted sp-alpha is unplaced; chip in surviving sp-msp stays placed.
  assert.equal(rebased.profiles[0]!.apps[0]!.placedIn, 'MSP Staged');
  assert.equal(rebased.profiles[0]!.apps[1]!.placedIn, null);

  // Merge rebased sandbox onto nextBase and verify full schema validity & data integrity.
  const merged = mergeSandboxIntoConfig(nextBase, rebased.sections, null);
  assert.deepEqual(validateConfig(merged).issues.filter((i) => i.level === 'error'), []);
  assert.equal(merged.spaces.find((s) => s.id === 'sp-enuclea')?.name, 'Enuclea Disk Wins');
  assert.equal(merged.spaces.find((s) => s.id === 'sp-msp')?.name, 'MSP Staged');
  assert.equal(merged.spaces.some((s) => s.id === 'sp-alpha' || s.name === 'Alpha Corp'), false);
  assert.equal(merged.spaces.some((s) => s.name === 'Promoted Lab'), true);
});
