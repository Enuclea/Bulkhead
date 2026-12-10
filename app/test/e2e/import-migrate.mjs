// Real-Electron end-to-end tests for Bulkhead's native Import & Migrate stage view.
// Runs strictly against isolated temporary directories and synthetic browser fixtures — never
// touches the user's real Bulkhead data or browser profiles.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parse, stringify } from 'yaml';

function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function buildImportEnv(siteUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-e2e-import-'));
  const userData = path.join(dir, 'data');
  const fakeHome = path.join(dir, 'fake-home');
  const cfgDir = path.join(userData, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });

  // Running Bulkhead config (base template)
  const configFile = path.join(cfgDir, 'bulkhead.config.yaml');
  fs.writeFileSync(
    configFile,
    `version: 1
defaults:
  theme: slate
rail:
  - group:
      id: grp-work
      name: Work
      collapsed: false
    spaces:
      - sp-enuclea
      - sp-msp
spaces:
  - id: sp-enuclea
    name: Enuclea
    color: "#7f99ef"
    privacy_lock_exempt: true
    apps:
      - id: app-atera
        name: Atera
        url: https://app.atera.com/
        mode: follow
  - id: sp-msp
    name: MSP Portals
    color: "#5cb572"
    apps:
      - id: app-cf
        name: Cloudflare
        url: https://dash.cloudflare.com/
        mode: follow
`,
  );

  // Synthetic Wavebox 158+ local profile + plain Bookmarks + fake EncryptedBookmarks2
  const wbDef = path.join(fakeHome, 'Library', 'Application Support', 'WaveboxApp', 'Default');
  fs.mkdirSync(wbDef, { recursive: true });
  const wbPrefs = path.join(wbDef, 'Preferences');
  const wbBm = path.join(wbDef, 'Bookmarks');
  const wbEnc = path.join(wbDef, 'EncryptedBookmarks2');
  fs.writeFileSync(wbPrefs, JSON.stringify({ wavebox: { partitions2: { info: { id1: { name: 'Enuclea Ops' }, id2: { name: 'AI Lab' } } } } }));
  fs.writeFileSync(wbBm, JSON.stringify({ roots: { bookmark_bar: { type: 'folder', children: [{ type: 'url', name: 'Status', url: `${siteUrl}/status` }] } } }));
  fs.writeFileSync(wbEnc, 'ENCRYPTED-DO-NOT-READ');

  // Synthetic Chrome Default/Bookmarks + Arc NativeMessagingHosts-only stub (must be ignored)
  const chrDef = path.join(fakeHome, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
  fs.mkdirSync(chrDef, { recursive: true });
  const chrBm = path.join(chrDef, 'Bookmarks');
  fs.writeFileSync(path.join(path.dirname(chrDef), 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Work Chrome' } } } }));
  fs.writeFileSync(
    chrBm,
    JSON.stringify({
      roots: {
        bookmark_bar: {
          type: 'folder',
          children: [
            { type: 'url', name: 'MDN Docs', url: 'https://developer.mozilla.org/' },
            { type: 'url', name: 'Chrome Extra', url: 'https://web.dev/' },
          ],
        },
      },
    }),
  );
  fs.mkdirSync(path.join(fakeHome, 'Library', 'Application Support', 'Arc', 'User Data', 'NativeMessagingHosts'), { recursive: true });

  // Synthetic Safari binary Bookmarks.plist
  const safDir = path.join(fakeHome, 'Library', 'Safari');
  fs.mkdirSync(safDir, { recursive: true });
  const safPlist = path.join(safDir, 'Bookmarks.plist');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Children</key><array><dict><key>Title</key><string>BookmarksBar</string><key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Children</key><array><dict><key>URLString</key><string>https://formulae.brew.sh/</string><key>URIDictionary</key><dict><key>title</key><string>Homebrew</string></dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string></dict></array></dict></array></dict></plist>`;
  fs.writeFileSync(safPlist, execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', '-', '-'], { input: Buffer.from(xml, 'utf8') }));

  // Synthetic gzipped `.waveboxdata` export
  const wbExportJson = {
    stores: {
      'identity:ops': { id: 'ops', name: 'Enuclea Ops' },
      'identity:ailab': { id: 'ailab', name: 'AI Lab' },
      'identity:tabonly': { id: 'tabonly', name: 'Client TabOnly' },
      'group:g-ops': { id: 'g-ops', identityId: 'ops', serviceTabs: ['st-mx', 'st-chrome'] },
      'group:g-tab': { id: 'g-tab', identityId: 'tabonly', serviceTabs: ['st-client'] },
      'service:s-atera': { id: 's-atera', identityId: 'ops', name: 'Atera', configurator: { url: 'https://app.atera.com/' } },
      'service:s-dash': { id: 's-dash', identityId: 'ops', name: 'Enuclea Dash', configurator: { url: 'https://dash.enuclea.com/' } },
      'service:s-syncro': { id: 's-syncro', identityId: 'ops', name: 'Syncro', configurator: { url: 'https://app.syncromsp.com/' } },
      'service:s-openai': { id: 's-openai', identityId: 'ailab', name: 'OpenAI', configurator: { url: 'https://platform.openai.com/' } },
      'service:s-claude': { id: 's-claude', identityId: 'ailab', name: 'Anthropic', configurator: { url: 'https://console.anthropic.com/' } },
      'servicetab:st-mx': { id: 'st-mx', title: 'MXToolbox', url: 'https://mxtoolbox.com/' },
      'servicetab:st-chrome': { id: 'st-chrome', title: 'New Tab', url: 'chrome://newtab/' },
      'servicetab:st-client': { id: 'st-client', title: 'Client Admin', url: 'https://admin.client.example/' },
      'trafficcontrolrule:r-dash': { actionDestinationId: 's-dash', urlPattern: '*://*.enuclea.com/admin/*' },
    },
  };
  const wbExportBuf = zlib.gzipSync(Buffer.from(JSON.stringify(wbExportJson), 'utf8'));
  const wbExportFile = path.join(dir, 'sample.waveboxdata');
  fs.writeFileSync(wbExportFile, wbExportBuf);

  return {
    dir,
    userData,
    fakeHome,
    config: configFile,
    configFile,
    hosts: path.join(dir, 'hosts'),
    echoLog: path.join(dir, 'echo.jsonl'),
    lock: path.join(dir, 'lock'),
    wbExportBuf,
    sourceFiles: [wbPrefs, wbBm, wbEnc, chrBm, safPlist, wbExportFile],
  };
}

export async function importMigrateChecks({ site, App, check, waitFor, attempt }) {
  const env = buildImportEnv(site.url);
  const beforeHashes = Object.fromEntries(env.sourceFiles.map((f) => [f, shaFile(f)]));
  const app = await new App(env).start([`--import-home=${env.fakeHome}`]);

  try {
    await waitFor(async () => (await app.state()).shell.space?.id === 'sp-enuclea', 10000, 'initial Bulkhead state');

    // 1. Entry points: Settings gear menu & File menu both offer Import & Migrate
    await attempt('Import & Migrate entry points in Settings and File menus', async () => {
      const settingsItems = await app.menu('settings');
      const fileItems = await app.ctl('barMenu', { menu: 'File' });
      const inSettings = settingsItems.some((i) => i.label === 'Import & Migrate…' && i.enabled);
      const inFile = fileItems.some((i) => i.label === 'Import & Migrate…' && i.enabled);
      check('Import & Migrate: accessible from Settings gear menu and File menu', inSettings && inFile, { inSettings, inFile });
    });

    // 2. Open Import & Migrate via Settings menu and verify auto-detected local sources
    await attempt('Open Import & Migrate and verify read-only auto-detection', async () => {
      await app.choose('settings', null, 'Import & Migrate…');
      await app.seen('Boolean(document.querySelector(\'[data-k="im-sandbox-rail"]\'))', 'Import & Migrate stage to render', 8000);
      const sourceNote = await app.shell('document.querySelector(\'[data-k="im-source-note"]\')?.textContent ?? ""');
      await app.click('im-src-chrome');
      await app.seen('document.querySelector(\'[data-k="im-incoming-scroll"]\')?.textContent?.includes("MDN Docs")', 'Chrome bookmarks to render', 5000);
      const chromeText = await app.shell('document.querySelector(\'[data-k="im-incoming-scroll"]\')?.textContent ?? ""');
      await app.click('im-src-safari');
      await app.seen('document.querySelector(\'[data-k="im-incoming-scroll"]\')?.textContent?.includes("Homebrew")', 'Safari plist bookmarks to render', 5000);
      check(
        'Import & Migrate: auto-detects Wavebox, Chrome (ignoring Arc stub), and binary Safari Bookmarks.plist',
        sourceNote.includes('Wavebox 158+') && chromeText.includes('MDN Docs') && !chromeText.includes('Arc'),
        { sourceNote: sourceNote.slice(0, 80), chromeHasArc: chromeText.includes('Arc') },
      );
    });

    // 3. Drop gzipped `.waveboxdata` file onto the stage
    const waitSettled = (label) =>
      app.seen(
        `(() => {
          const el = document.querySelector('[data-k="import-migrate"]');
          const rev = el?.getAttribute('data-rev') ?? '';
          const loaded = el?.getAttribute('data-loaded-rev') ?? '';
          return Boolean(el && el.getAttribute('data-applying') === '0' && el.getAttribute('data-loading') === '0' && rev && loaded === rev);
        })()`,
        label,
        8000,
      );

    const wbB64 = env.wbExportBuf.toString('base64');
    const dropWavebox = async () => {
      await app.shell(`(() => {
        const bin = atob(${JSON.stringify(wbB64)});
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], 'sample.waveboxdata', { type: 'application/gzip' });
        const dt = new DataTransfer();
        dt.items.add(file);
        const wrap = document.querySelector('[data-k="import-migrate"]');
        wrap.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        return true;
      })()`);
      await app.seen('Boolean(document.querySelector(\'[data-k="im-prof-wb-ops"]\'))', 'Wavebox profiles to appear', 5000);
    };

    await attempt('Drop gzipped .waveboxdata and verify profiles, chrome:// filter, and tab-only collapse', async () => {
      await dropWavebox();
      const tabOnlySummary = await app.shell('document.querySelector(\'[data-k="im-tab-only"] summary\')?.textContent ?? ""');
      const stageText = await app.shell('document.querySelector(\'[data-k="im-incoming-scroll"]\')?.textContent ?? ""');
      check(
        'Import & Migrate: unpacks gzipped .waveboxdata locally, collapses tab-only profiles, filters chrome://',
        tabOnlySummary.includes('Tab-only profiles (1)') && stageText.includes('Enuclea Dash') && !stageText.includes('New Tab'),
        { tabOnlySummary },
      );
    });

    // 4. Non-destructive ghosting + Undo + Reset
    await attempt('Ghosting, Undo, and Reset inside sandbox', async () => {
      // Right-click Syncro chip to ghost it
      await app.shell(`document.querySelector('[data-k="im-chip-wb-ops-s-syncro"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
      await app.seen('document.querySelector(\'[data-k="im-chip-wb-ops-s-syncro"]\')?.classList.contains("ghosted")', 'Syncro chip ghosted', 4000);
      const ghostRowShown = await app.shell('Boolean(document.querySelector(\'[data-k="im-ghost-row"]\'))');

      // Undo unghosts Syncro
      await app.click('im-undo');
      await app.seen('!document.querySelector(\'[data-k="im-chip-wb-ops-s-syncro"]\')?.classList.contains("ghosted")', 'Undo restores Syncro', 4000);

      // Re-ghost Syncro, then Reset reverts everything
      await app.shell(`document.querySelector('[data-k="im-chip-wb-ops-s-syncro"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
      await app.seen('document.querySelector(\'[data-k="im-chip-wb-ops-s-syncro"]\')?.classList.contains("ghosted")', 'Syncro re-ghosted', 4000);
      await app.click('im-reset');
      await app.seen('!document.querySelector(\'[data-k="im-chip-wb-ops-s-syncro"]\')?.classList.contains("ghosted")', 'Reset clears ghost state', 4000);

      check('Import & Migrate: right-click ghosting, Undo, and Reset work non-destructively', ghostRowShown);
    });

    // 5. Drop into Imported App Group (with URL dedupe), Promote profile -> Space + Inline Rename, Preview YAML, Apply + Backup
    await attempt('Drop to Imported, promote Space with inline rename, Preview YAML, and Apply with auto-ghost & backup', async () => {
      // Ghost Syncro so it stays excluded
      await app.shell(`document.querySelector('[data-k="im-chip-wb-ops-s-syncro"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
      await app.seen('document.querySelector(\'[data-k="im-chip-wb-ops-s-syncro"]\')?.classList.contains("ghosted")', 'Syncro ghosted before move', 4000);

      // Drop Enuclea Dash onto sp-enuclea -> lands in Imported App Group
      await app.drag('[data-k="im-chip-wb-ops-s-dash"]', '[data-k="im-space-sp-enuclea"]');
      await app.seen('Boolean(document.querySelector(\'[data-k="im-imported-grp-sp-enuclea"]\'))', 'Imported group on sp-enuclea', 4000);

      // Drop duplicate Atera onto sp-enuclea -> deduped (still 1 app in Imported)
      await app.drag('[data-k="im-chip-wb-ops-s-atera"]', '[data-k="im-space-sp-enuclea"]');
      const importedCount = await app.shell('document.querySelectorAll(\'[data-k="im-imported-grp-sp-enuclea"] .im-bar-app\').length');

      // Promote AI Lab profile -> new Space + inline rename
      await app.drag('[data-k="im-prof-head-wb-ailab"]', '[data-k="im-add-space-drop"]');
      await app.seen('Boolean(document.querySelector(\'[data-k="im-rename-input"]\'))', 'inline rename input on promoted Space', 4000);
      await app.type('im-rename-input', 'AI Workspace');
      await app.seen('!document.querySelector(\'[data-k="im-rename-input"]\') && document.querySelector(\'[data-k="im-sandbox-rail"]\')?.textContent?.includes("AI Workspace")', 'Space renamed to AI Workspace', 4000);

      // Verify live Bulkhead rail is STILL untouched before Apply!
      const liveBefore = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));

      // Preview YAML modal (verify D3 round-trip validity with yaml.parse!)
      await app.click('im-yaml');
      await app.seen('Boolean(document.querySelector(\'[data-k="im-yaml-pre"]\'))', 'YAML preview drawer', 4000);
      const yamlPreview = await app.shell('document.querySelector(\'[data-k="im-yaml-pre"]\')?.textContent ?? ""');
      const parsedPreview = parse(yamlPreview);
      await app.click('im-close-yaml');

      // Apply to Bulkhead!
      await app.click('im-apply');
      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('AI Workspace') && names.includes('Ghosted');
      }, 8000, 'live rail hot-reload after Apply');
      await waitSettled('initial Apply settled');

      // Inspect history backup & saved config on disk
      const historyDir = path.join(env.userData, 'config', 'history');
      const backups = fs.existsSync(historyDir) ? fs.readdirSync(historyDir).filter((f) => f.endsWith('.pre-import.yaml')) : [];
      const savedYaml = parse(fs.readFileSync(env.configFile, 'utf8'));
      const savedEnuclea = savedYaml.spaces.find((s) => s.id === 'sp-enuclea');
      const savedImported = savedEnuclea?.app_groups?.find((g) => g.name === 'Imported');
      const savedGhost = savedYaml.spaces.find((s) => Boolean(s.ghosted_expires_at));
      const heldTabOnly = savedGhost?.app_groups?.find((g) => g.name === 'Client TabOnly');
      const heldOps = savedGhost?.app_groups?.find((g) => g.name === 'Enuclea Ops');

      check(
        'Import & Migrate: live rail untouched pre-Apply, Preview YAML parses cleanly, URL dedupe & Link Engine sites preserved, backup written, auto-ghost creates 30-day Ghosted Space',
        !liveBefore.includes('AI Workspace') &&
          importedCount === 1 &&
          parsedPreview?.version === 1 &&
          parsedPreview?.spaces?.some((s) => s.name === 'AI Workspace') &&
          yamlPreview.includes('enuclea.com') &&
          backups.length >= 1 &&
          savedEnuclea?.privacy_lock_exempt === true &&
          savedImported?.apps?.length === 1 &&
          savedImported?.apps?.[0]?.sites?.includes('enuclea.com') &&
          Boolean(savedGhost?.ghosted_expires_at) &&
          heldTabOnly?.ghosted_whole_profile === true &&
          heldTabOnly?.apps?.length === 1 &&
          heldOps?.ghosted_whole_profile !== true,
        { liveBefore, importedCount, backups: backups.length, savedImported, savedGhost: savedGhost?.ghosted_expires_at, heldTabOnly, heldOps },
      );
    });

    // 5b. D1 + D5 Regression: Second import (Chrome) + skip-auto-ghost preserves Source A's Ghosted Space,
    // then second import Apply merges Chrome leftovers alongside Source A, then repeated Apply with nothing placed keeps all holds intact!
    await attempt('Second import (Chrome) preserves Wavebox Ghosted hold with skip-auto-ghost, merge, and repeated Apply', async () => {
      // Switch to Chrome tab (Source B)
      await app.click('im-src-chrome');
      await app.seen('document.querySelector(\'[data-k="im-incoming-scroll"]\')?.textContent?.includes("MDN Docs")', 'Chrome bookmarks loaded', 8000);

      // D5: Toggle Skip auto-ghost on Chrome, rename MSP Portals -> MSP Core, Apply -> Wavebox Ghosted MUST survive and Chrome items NOT added!
      await app.click('im-skip-auto-ghost');
      await app.shell(`document.querySelector('[data-k="im-space-sp-msp"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await app.seen('Boolean(document.querySelector(\'[data-k="im-rename-input"]\'))', 'rename input on sp-msp', 4000);
      await app.type('im-rename-input', 'MSP Core');
      await app.seen('!document.querySelector(\'[data-k="im-rename-input"]\') && document.querySelector(\'[data-k="im-sandbox-rail"]\')?.textContent?.includes("MSP Core")', 'sp-msp renamed to MSP Core', 4000);
      await app.click('im-apply');
      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('MSP Core') && names.includes('Ghosted');
      }, 8000, 'MSP Core rename applied with live Ghosted intact');
      await waitSettled('skip-auto-ghost Apply settled');

      const afterSkipYaml = parse(fs.readFileSync(env.configFile, 'utf8'));
      const ghostAfterSkip = afterSkipYaml.spaces.find((s) => Boolean(s.ghosted_expires_at));
      const skipGroups = (ghostAfterSkip?.app_groups ?? []).map((g) => g.name);

      // D1: Re-enable auto-ghost, drop MDN Docs onto sp-msp, Apply -> Chrome Extra is auto-ghosted AND Wavebox groups stay intact!
      await app.click('im-skip-auto-ghost');
      const mdnSel = await app.shell(`(() => {
        const chips = [...document.querySelectorAll('[data-k^="im-chip-"]')];
        const hit = chips.find((c) => c.textContent.includes('MDN Docs'));
        return hit ? hit.getAttribute('data-k') : null;
      })()`);
      await app.drag(`[data-k="${mdnSel}"]`, '[data-k="im-space-sp-msp"]');
      await app.seen('Boolean(document.querySelector(\'[data-k="im-imported-grp-sp-msp"]\'))', 'MDN Docs added to sp-msp Imported', 4000);
      await app.click('im-apply');
      await waitFor(async () => {
        const cfg = parse(fs.readFileSync(env.configFile, 'utf8'));
        const g = cfg.spaces.find((s) => Boolean(s.ghosted_expires_at));
        return (g?.app_groups ?? []).some((grp) => grp.name.includes('Chrome'));
      }, 8000, 'Chrome leftovers merged into Ghosted Space');
      await waitSettled('Chrome merge Apply settled');

      const afterChromeYaml = parse(fs.readFileSync(env.configFile, 'utf8'));
      const ghostAfterChrome = afterChromeYaml.spaces.find((s) => Boolean(s.ghosted_expires_at));
      const chromeMergeGroups = (ghostAfterChrome?.app_groups ?? []).map((g) => g.name);

      // Repeated Apply with nothing newly placed on Safari tab (rename MSP Core -> MSP Portals) -> Wavebox + Chrome holds survive alongside Safari!
      await app.click('im-src-safari');
      await app.seen('document.querySelector(\'[data-k="im-incoming-scroll"]\')?.textContent?.includes("Homebrew")', 'Safari bookmarks loaded', 8000);
      await app.shell(`document.querySelector('[data-k="im-space-sp-msp"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await app.seen('Boolean(document.querySelector(\'[data-k="im-rename-input"]\'))', 'rename input on sp-msp back', 4000);
      await app.type('im-rename-input', 'MSP Portals');
      await app.seen('!document.querySelector(\'[data-k="im-rename-input"]\') && document.querySelector(\'[data-k="im-sandbox-rail"]\')?.textContent?.includes("MSP Portals")', 'sp-msp renamed back to MSP Portals', 4000);
      await app.click('im-apply');
      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('MSP Portals');
      }, 8000, 'MSP Portals restored on live rail');
      await waitSettled('Safari repeated Apply settled');

      const afterRepeatYaml = parse(fs.readFileSync(env.configFile, 'utf8'));
      const ghostAfterRepeat = afterRepeatYaml.spaces.find((s) => Boolean(s.ghosted_expires_at));
      const repeatGroups = (ghostAfterRepeat?.app_groups ?? []).map((g) => g.name);

      check(
        'Import & Migrate (D1+D5): skip-auto-ghost preserves live Ghosted, second import merges without wiping prior hold, and repeated Apply preserves all groups',
        skipGroups.includes('Client TabOnly') &&
          skipGroups.includes('Enuclea Ops') &&
          !skipGroups.some((n) => n.includes('Chrome')) &&
          chromeMergeGroups.includes('Client TabOnly') &&
          chromeMergeGroups.includes('Enuclea Ops') &&
          chromeMergeGroups.some((n) => n.includes('Chrome')) &&
          repeatGroups.includes('Client TabOnly') &&
          repeatGroups.includes('Enuclea Ops') &&
          repeatGroups.some((n) => n.includes('Chrome')) &&
          repeatGroups.some((n) => n.includes('Safari')),
        { skipGroups, chromeMergeGroups, repeatGroups },
      );
    });

    // 6. Close Importer, click live Ghosted Space -> opens 30-day hold banner directly (NO hover popover), rescue profile, then Delete Space
    await attempt('Click live Ghosted Space -> 30-day hold banner -> rescue -> Delete Space', async () => {
      await app.click('im-close');
      await app.seen('!document.querySelector(\'[data-k="import-migrate"]\')', 'Import & Migrate closed', 4000);

      const ghostId = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces)).find((s) => Boolean(s.ghostedExpiresAt))?.id;
      await app.click(`space-${ghostId}`);
      await app.seen('Boolean(document.querySelector(\'[data-k="im-ghost-banner"]\'))', '30-day Ghosted hold banner opened directly', 5000);
      const bannerText = await app.shell('document.querySelector(\'[data-k="im-ghost-banner"]\')?.textContent ?? ""');

      // Rescue full constructed profile `Client TabOnly` from Ghosted hold view!
      const heldTabOnlySel = await app.shell(`(() => {
        const heads = [...document.querySelectorAll('[data-k^="im-held-head-"]')];
        const hit = heads.find((h) => h.textContent.includes('Client TabOnly'));
        return hit ? hit.getAttribute('data-k') : null;
      })()`);
      await app.drag(`[data-k="${heldTabOnlySel}"]`, '[data-k="im-add-space-drop"]');
      await app.seen('Boolean(document.querySelector(\'[data-k="im-rename-input"]\'))', 'rename input on rescued Space', 4000);
      await app.type('im-rename-input', 'Rescued Client');
      await app.seen('!document.querySelector(\'[data-k="im-rename-input"]\') && document.querySelector(\'[data-k="im-sandbox-rail"]\')?.textContent?.includes("Rescued Client")', 'rescued Space renamed to Rescued Client', 4000);
      await app.click('im-apply');
      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('Rescued Client');
      }, 8000, 'rescued Space on live rail');
      await waitSettled('rescue Apply settled');

      // Re-open Ghosted Space and click Delete Space -> deletes only Bulkhead's holding Space
      await app.click(`space-${ghostId}`);
      await app.seen('Boolean(document.querySelector(\'[data-k="im-banner-del-ghost"]\'))', 'Delete Space button in hold banner', 5000);
      const revBeforeDelete = Number(await app.shell('document.querySelector(\'[data-k="import-migrate"]\')?.getAttribute("data-rev") ?? "0"'));
      await app.click('im-banner-del-ghost');
      await waitFor(async () => {
        const spaces = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces));
        return !spaces.some((s) => Boolean(s.ghostedExpiresAt));
      }, 8000, 'Ghosted Space deleted from live rail');
      await app.seen(
        `(() => {
          const el = document.querySelector('[data-k="import-migrate"]');
          const rev = Number(el?.getAttribute('data-rev') ?? '0');
          const loaded = Number(el?.getAttribute('data-loaded-rev') ?? '0');
          return rev > ${revBeforeDelete} && loaded === rev && el?.getAttribute('data-loading') === '0' && el?.getAttribute('data-applying') === '0';
        })()`,
        'post-delete normal view settled',
        8000,
      );

      // 6b. R1 Regression (C3/C4 + dirty rebase): external config edits on disk during an open
      // rename or staged edit must preserve disk renames/deletes on Apply and keep activeSource.
      await app.click('im-src-safari');
      await app.seen('document.querySelector(\'[data-k="im-incoming-scroll"]\')?.textContent?.includes("Homebrew")', 'Safari loaded before external edit', 5000);
      const revBeforeExt1 = Number(await app.shell('document.querySelector(\'[data-k="import-migrate"]\')?.getAttribute("data-rev") ?? "0"'));
      await app.shell(`document.querySelector('[data-k="im-space-sp-msp"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await app.seen('Boolean(document.querySelector(\'[data-k="im-rename-input"]\'))', 'rename input open on sp-msp before external edit', 4000);

      // External edit #1 while rename input is open: rename sp-enuclea -> Enuclea Ext, delete Rescued Client
      const diskCfg1 = parse(fs.readFileSync(env.configFile, 'utf8'));
      const rescuedId = diskCfg1.spaces.find((s) => s.name === 'Rescued Client')?.id;
      diskCfg1.spaces.find((s) => s.id === 'sp-enuclea').name = 'Enuclea Ext';
      diskCfg1.spaces = diskCfg1.spaces.filter((s) => s.id !== rescuedId);
      diskCfg1.rail = diskCfg1.rail.map((e) => (e.group ? { ...e, spaces: e.spaces.filter((id) => id !== rescuedId) } : e));
      fs.writeFileSync(env.configFile, stringify(diskCfg1), 'utf8');

      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('Enuclea Ext') && !names.includes('Rescued Client');
      }, 8000, 'external edit #1 picked up by config watcher');
      await app.seen(
        `(() => {
          const el = document.querySelector('[data-k="import-migrate"]');
          const rev = Number(el?.getAttribute('data-rev') ?? '0');
          const loaded = Number(el?.getAttribute('data-loaded-rev') ?? '0');
          return rev > ${revBeforeExt1} && loaded === rev && el?.getAttribute('data-loading') === '0';
        })()`,
        'external edit #1 settled while rename open',
        8000,
      );
      const ext1SafariKept = await app.shell('document.querySelector(\'[data-k="im-src-safari"]\')?.getAttribute("aria-pressed") === "true"');
      const ext1RenameKept = await app.shell('Boolean(document.querySelector(\'[data-k="im-rename-input"]\'))');
      const ext1SandboxText = await app.shell('document.querySelector(\'[data-k="im-sandbox-rail"]\')?.textContent ?? ""');

      await app.type('im-rename-input', 'MSP Renamed');
      await app.seen('!document.querySelector(\'[data-k="im-rename-input"]\') && document.querySelector(\'[data-k="im-sandbox-rail"]\')?.textContent?.includes("MSP Renamed")', 'sp-msp committed to MSP Renamed', 4000);
      await app.click('im-apply');
      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('MSP Renamed');
      }, 8000, 'MSP Renamed applied');
      await waitSettled('post-ext1 Apply settled');
      const afterExt1Yaml = parse(fs.readFileSync(env.configFile, 'utf8'));
      const ext1EnucleaName = afterExt1Yaml.spaces.find((s) => s.id === 'sp-enuclea')?.name;
      const ext1RescuedResurrected = afterExt1Yaml.spaces.some((s) => s.id === rescuedId || s.name === 'Rescued Client');

      // External edit #2 while sandbox is ALREADY dirty (staged rename on sp-msp not yet applied)
      await app.shell(`document.querySelector('[data-k="im-space-sp-msp"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await app.seen('Boolean(document.querySelector(\'[data-k="im-rename-input"]\'))', 'rename input open for dirty rebase test', 4000);
      await app.type('im-rename-input', 'MSP Staged');
      await app.seen('!document.querySelector(\'[data-k="im-rename-input"]\') && document.querySelector(\'[data-k="im-sandbox-rail"]\')?.textContent?.includes("MSP Staged")', 'sp-msp staged as MSP Staged', 4000);

      const revBeforeExt2 = Number(await app.shell('document.querySelector(\'[data-k="import-migrate"]\')?.getAttribute("data-rev") ?? "0"'));
      const diskCfg2 = parse(fs.readFileSync(env.configFile, 'utf8'));
      const aiSpaceId = diskCfg2.spaces.find((s) => s.name === 'AI Workspace')?.id;
      diskCfg2.spaces.find((s) => s.id === 'sp-enuclea').name = 'Enuclea Disk2';
      diskCfg2.spaces = diskCfg2.spaces.filter((s) => s.id !== aiSpaceId);
      diskCfg2.rail = diskCfg2.rail.map((e) => (e.group ? { ...e, spaces: e.spaces.filter((id) => id !== aiSpaceId) } : e));
      fs.writeFileSync(env.configFile, stringify(diskCfg2), 'utf8');

      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('Enuclea Disk2') && !names.includes('AI Workspace');
      }, 8000, 'external edit #2 picked up by config watcher');
      await app.seen(
        `(() => {
          const el = document.querySelector('[data-k="import-migrate"]');
          const rev = Number(el?.getAttribute('data-rev') ?? '0');
          const loaded = Number(el?.getAttribute('data-loaded-rev') ?? '0');
          return rev > ${revBeforeExt2} && loaded === rev && el?.getAttribute('data-loading') === '0';
        })()`,
        'external edit #2 settled while dirty',
        8000,
      );
      await app.click('im-apply');
      await waitFor(async () => {
        const names = (await app.state()).shell.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces.map((s) => s.name)));
        return names.includes('MSP Staged') && names.includes('Enuclea Disk2');
      }, 8000, 'dirty rebase Apply settled on live rail');
      await waitSettled('post-ext2 Apply settled');
      const afterExt2Yaml = parse(fs.readFileSync(env.configFile, 'utf8'));
      const ext2EnucleaName = afterExt2Yaml.spaces.find((s) => s.id === 'sp-enuclea')?.name;
      const ext2MspName = afterExt2Yaml.spaces.find((s) => s.id === 'sp-msp')?.name;
      const ext2AiResurrected = afterExt2Yaml.spaces.some((s) => s.id === aiSpaceId || s.name === 'AI Workspace');

      check(
        'Import & Migrate (R1): external config renames/deletes during open rename or staged edits survive Apply without resurrection and preserve activeSource',
        ext1SafariKept &&
          ext1RenameKept &&
          ext1SandboxText.includes('Enuclea Ext') &&
          !ext1SandboxText.includes('Rescued Client') &&
          ext1EnucleaName === 'Enuclea Ext' &&
          !ext1RescuedResurrected &&
          ext2EnucleaName === 'Enuclea Disk2' &&
          ext2MspName === 'MSP Staged' &&
          !ext2AiResurrected,
        { ext1SafariKept, ext1RenameKept, ext1EnucleaName, ext1RescuedResurrected, ext2EnucleaName, ext2MspName, ext2AiResurrected },
      );

      // Theme check (Slate, Graphite, Paper) while stage open
      const themesSeen = [];
      for (const theme of ['slate', 'graphite', 'paper']) {
        await app.command({ type: 'set-theme', theme });
        await app.seen(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `theme ${theme}`, 3000);
        themesSeen.push(await app.shell('document.documentElement.dataset.theme'));
      }

      // Privacy Lock while Import & Migrate is open: immediately closes stage and blocks reopening while locked
      await app.ctl('answer', { confirm: true });
      await app.command({ type: 'privacy-lock', keepCurrent: false });
      await app.seen('!document.querySelector(\'[data-k="import-migrate"]\')', 'Privacy Lock closes Import & Migrate stage', 4000);
      const lockedState = (await app.state()).shell;
      await app.command({ type: 'import-migrate-open', ghosted: false });
      const stillClosedWhileLocked = await app.shell('!document.querySelector(\'[data-k="import-migrate"]\')');
      await app.command({ type: 'privacy-unlock' });
      await waitFor(async () => !(await app.state()).shell.privacyLock, 5000, 'Privacy Lock unlocked');

      // Confirm zero source browser files were modified
      const untouched = env.sourceFiles.every((f) => shaFile(f) === beforeHashes[f]);

      check(
        'Import & Migrate: clicking live Ghosted opens 30d hold banner, rescues profile, deletes Ghosted Space cleanly, supports all 3 themes, obeys Privacy Lock, and never modifies source files',
        bannerText.includes("We're holding on to this for you for 30 days") &&
          themesSeen.join(',') === 'slate,graphite,paper' &&
          Boolean(lockedState.privacyLock) &&
          stillClosedWhileLocked &&
          untouched,
        { bannerText: bannerText.slice(0, 100), themesSeen, locked: Boolean(lockedState.privacyLock), stillClosedWhileLocked, untouched },
      );
    });

    const quitRes = await app.quit();
    check('Import & Migrate E2E: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Import & Migrate E2E: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Import & Migrate E2E finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }

  return { dir: env.dir, output: () => app.output };
}
