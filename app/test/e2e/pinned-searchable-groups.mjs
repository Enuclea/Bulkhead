// Real-Electron end-to-end tests for Pinned Sections (3-zone Space Rail),
// Searchable "Directory" Groups (24h active working set, live search, inline create
// with additive template hydration, Show all, Rearrange reveal, zero YAML churn),
// and the strict Privacy Lock rule.
// Runs strictly against isolated temporary userData directories.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOUR = 60 * 60 * 1000;

function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function buildPinnedSearchEnv(siteUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-e2e-pinned-'));
  const userData = path.join(dir, 'data');
  const fakeHome = path.join(dir, 'fake-home');
  const cfgDir = path.join(userData, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  // 8 pinned spaces across 2 pinned groups so a short 520px window genuinely hits the 55% cap
  // while Zone 2 (.rail-scroll) must still preserve >= 120px usable height.
  const workSpaces = ['sp-work-1', 'sp-work-2', 'sp-work-3', 'sp-work-4'];
  const personalSpaces = ['sp-pers-1', 'sp-pers-2', 'sp-pers-3', 'sp-pers-4'];

  // 18 client spaces in Searchable Template Group `grp-clients`:
  // - 2 recent (2h ago): sp-cli-recent-exempt (exempt) & sp-cli-recent-priv (non-exempt)
  // - 16 quiet (48h ago): including sp-cli-quiet-exempt (exempt! must STILL be hidden under Privacy Lock!)
  //   and sp-cli-zeta (searched & activated during test)
  const clientDefs = [
    { id: 'sp-cli-recent-exempt', name: 'Alpha Care', color: '#00b8a1', exempt: true, ageHours: 2 },
    { id: 'sp-cli-recent-priv', name: 'Beta Private', color: '#44a8e7', exempt: false, ageHours: 3 },
    { id: 'sp-cli-quiet-exempt', name: 'Quiet Exempt Clinic', color: '#5cb572', exempt: true, ageHours: 48 },
    { id: 'sp-cli-zeta', name: 'Zeta Logistics', color: '#d98941', exempt: false, ageHours: 48 },
  ];
  for (let i = 5; i <= 18; i++) {
    clientDefs.push({
      id: `sp-cli-${i}`,
      name: `Client Roster ${i}`,
      color: '#7f99ef',
      exempt: false,
      ageHours: 48 + i,
    });
  }

  const spaceYaml = [
    ...workSpaces.map((id, i) => `  - id: ${id}\n    name: "Work ${i + 1}"\n    color: "#44a8e7"${i === 0 ? '\n    privacy_lock_exempt: true' : ''}`),
    ...personalSpaces.map((id, i) => `  - id: ${id}\n    name: "Personal ${i + 1}"\n    color: "#5cb572"`),
    ...clientDefs.map(
      (c) => `  - id: ${c.id}\n    name: "${c.name}"\n    color: "${c.color}"${c.exempt ? '\n    privacy_lock_exempt: true' : ''}`,
    ),
    `  - id: sp-move-me\n    name: "Moveable Client"\n    color: "#ab8be3"\n    templates: [tpl-custom]`,
    `  - id: sp-arch-quiet-exempt\n    name: "Archive Exempt"\n    color: "#7f99ef"\n    privacy_lock_exempt: true`,
  ];

  const configFile = path.join(cfgDir, 'bulkhead.config.yaml');
  fs.writeFileSync(
    configFile,
    `version: 1
defaults:
  theme: slate
templates:
  - id: tpl-msp
    name: MSP Client
    apps:
      - id: app-msp-portal
        name: MSP Portal
        url: "${siteUrl}/p1"
        mode: follow
      - id: app-msp-var
        name: Tenant Admin
        url: "https://{{tenant.domain}}/admin"
        mode: return
  - id: tpl-custom
    name: Custom Docs
    apps:
      - id: app-custom-docs
        name: Docs
        url: "${siteUrl}/p2"
        mode: follow
rail:
  - group: { id: grp-work, name: Work, collapsed: false, pinned: true }
    spaces: [${workSpaces.join(', ')}]
  - group: { id: grp-personal, name: Personal, collapsed: false, pinned: true }
    spaces: [${personalSpaces.join(', ')}]
  - group: { id: grp-clients, name: Clients, collapsed: false, search: true, recent_window: 24h, templates: [tpl-msp] }
    spaces: [${clientDefs.map((c) => c.id).join(', ')}]
  - group: { id: grp-staging, name: Staging, collapsed: false }
    spaces: [sp-move-me]
  - group: { id: grp-archive, name: Silent Archive, collapsed: false, search: true, recent_window: 24h }
    spaces: [sp-arch-quiet-exempt]
spaces:
${spaceYaml.join('\n')}
`,
  );

  // Pre-seed runtime state.json with spaceLastUsedAt (2 recent, 16 expired > 24h)
  const now = Date.now();
  const spaceLastUsedAt = {};
  for (const c of clientDefs) {
    spaceLastUsedAt[c.id] = now - c.ageHours * HOUR;
  }
  spaceLastUsedAt['sp-arch-quiet-exempt'] = now - 48 * HOUR;
  const stateFile = path.join(userData, 'state.json');
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      version: 1,
      activeSpace: 'sp-work-1',
      railMode: 'list',
      spaces: {},
      closed: [],
      permissions: {},
      extensions: {},
      purge: [],
      spaceLastUsedAt,
    }),
  );

  return {
    dir,
    userData,
    fakeHome,
    config: configFile,
    configFile,
    stateFile,
    hosts: path.join(dir, 'hosts'),
    echoLog: path.join(dir, 'echo.jsonl'),
    lock: path.join(dir, 'lock'),
  };
}

const INSPECT_3ZONE_JS = `(() => {
  const rail = document.querySelector('aside.rail');
  const top = document.querySelector('.rail-top');
  const pinned = document.querySelector('[data-k="rail-pinned"]');
  const scroll = document.querySelector('.rail-scroll');
  const agents = document.querySelector('[data-k="agents"]');
  const foot = document.querySelector('.rail-foot');
  if (!rail || !top || !scroll || !agents || !foot) return { error: 'missing rail zones' };
  const eps = 0.5;
  const rect = (el) => {
    const b = el.getBoundingClientRect();
    return {
      top: Math.round(b.top * 100) / 100,
      bottom: Math.round(b.bottom * 100) / 100,
      left: Math.round(b.left * 100) / 100,
      right: Math.round(b.right * 100) / 100,
      height: Math.round(b.height * 100) / 100,
    };
  };
  const checkZoneOverlaps = (zone) => {
    if (!zone) return [];
    const kids = [...zone.children].map((el) => ({ k: el.dataset?.k || el.className, r: rect(el) }));
    const bad = [];
    for (let i = 1; i < kids.length; i++) {
      if (kids[i - 1].r.bottom > kids[i].r.top + eps) bad.push({ prev: kids[i - 1], next: kids[i] });
    }
    for (const grp of zone.querySelectorAll('.rg-items')) {
      const gr = rect(grp);
      for (const row of grp.querySelectorAll('.sp-row')) {
        const rr = rect(row);
        if (rr.top < gr.top - eps || rr.bottom > gr.bottom + eps) bad.push({ escape: true, gr, rr });
      }
    }
    return bad;
  };
  const railR = rect(rail);
  const pinnedR = pinned ? rect(pinned) : null;
  const scrollR = rect(scroll);
  const agentsR = rect(agents);
  const footR = rect(foot);
  const pinnedOverlaps = checkZoneOverlaps(pinned);
  const scrollOverlaps = checkZoneOverlaps(scroll);
  const zonesOrdered =
    (!pinnedR || pinnedR.bottom <= scrollR.top + eps) &&
    scrollR.bottom <= agentsR.top + eps &&
    agentsR.bottom <= footR.top + eps;
  return {
    railHeight: railR.height,
    pinnedHeight: pinnedR?.height ?? 0,
    pinnedScrolls: pinned ? pinned.scrollHeight > pinned.clientHeight + 2 : false,
    pinnedBorder: pinned ? getComputedStyle(pinned).borderBottomWidth : null,
    scrollHeight: scrollR.height,
    zonesOrdered,
    pinnedOverlaps: pinnedOverlaps.slice(0, 3),
    scrollOverlaps: scrollOverlaps.slice(0, 3),
    clean: zonesOrdered && pinnedOverlaps.length === 0 && scrollOverlaps.length === 0,
  };
})()`;

async function waitFrame(app) {
  await app.shell('new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)))');
}

async function setInputValue(app, selector, value) {
  await app.shell(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('missing input ' + ${JSON.stringify(selector)});
    el.focus();
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}

export async function pinnedSearchableGroupsChecks({ site, App, check, waitFor, attempt }) {
  console.log('\n— Pinned Sections & Searchable Template Groups —');
  const env = buildPinnedSearchEnv(site.url);
  const app = await new App(env).start([`--import-home=${env.fakeHome}`]);

  try {
    await app.seen('Boolean(document.querySelector(\'[data-k="rail-pinned"]\')) && Boolean(document.querySelector(\'[data-k="group-search-grp-clients"]\'))', 'Pinned rail and Searchable Clients group rendered', 8000);
    await waitFrame(app);

    // 1. 3-Zone pinned/scroll geometry in List mode, Tiles mode, and short window (520px)
    await attempt('Pinned sections: 3-zone geometry, List & Tiles, short-window 55% cap & 120px scroll floor', async () => {
      const listGeom = await app.shell(INSPECT_3ZONE_JS);

      await app.click('rail-tiles');
      await app.seen('Boolean(document.querySelector(".rail.tiles"))', 'Tiles mode active', 4000);
      await waitFrame(app);
      const tilesGeom = await app.shell(INSPECT_3ZONE_JS);

      await app.click('rail-list');
      await app.seen('!document.querySelector(".rail.tiles")', 'List mode restored', 4000);

      const origWin = await app.ctl('windowSize');
      let shortGeom = null;
      try {
        await app.ctl('windowSize', { width: origWin.width, height: 520 });
        await waitFrame(app);
        shortGeom = await app.shell(INSPECT_3ZONE_JS);
      } finally {
        await app.ctl('windowSize', { width: origWin.width, height: origWin.height });
        await waitFrame(app);
      }

      check(
        'Pinned sections: 3-zone layout has 1px divider, zero overlaps in List & Tiles, caps pinned <= 55% on short window, and preserves >= 120px scroll height',
        listGeom.clean &&
          listGeom.pinnedBorder === '1px' &&
          tilesGeom.clean &&
          shortGeom.clean &&
          shortGeom.pinnedScrolls &&
          shortGeom.pinnedHeight <= shortGeom.railHeight * 0.56 &&
          shortGeom.scrollHeight >= 119.5,
        { listGeom, tilesGeom, shortGeom },
      );
    });

    // 2. Group context menu: Pin/Unpin, Search mode toggle, Group templates submenu
    await attempt('Group context menu: Pin/Unpin, Search mode, and Group templates', async () => {
      const workMenu = await app.menu('group', 'grp-work');
      const clientsMenu = await app.menu('group', 'grp-clients');
      const hasUnpin = workMenu.some((m) => m.label === 'Unpin section' && m.enabled);
      const hasSearchChecked = clientsMenu.some((m) => m.label === 'Search mode (24h active list)' && m.checked === true);
      const tplSub = clientsMenu.find((m) => m.label === 'Group templates')?.submenu ?? [];
      const hasMspChecked = tplSub.some((m) => m.label === 'MSP Client' && m.checked === true);
      const hasCustomUnchecked = tplSub.some((m) => m.label === 'Custom Docs' && m.checked === false);

      // Unpin grp-personal via menu -> verify it leaves .rail-pinned, then re-pin it
      await app.choose('group', 'grp-personal', 'Unpin section');
      await app.seen('!document.querySelector(\'[data-k="rail-pinned"] [data-k="group-grp-personal"]\')', 'Personal unpinned', 4000);
      const personalMenuUnpinned = await app.menu('group', 'grp-personal');
      const hasPinToTop = personalMenuUnpinned.some((m) => m.label === 'Pin section to top' && m.enabled);
      await app.choose('group', 'grp-personal', 'Pin section to top');
      await app.seen('Boolean(document.querySelector(\'[data-k="rail-pinned"] [data-k="group-grp-personal"]\'))', 'Personal re-pinned', 4000);

      check(
        'Group context menu: exposes Pin/Unpin, Search mode checkbox, and Group templates submenu with checkmarks',
        hasUnpin && hasSearchChecked && hasMspChecked && hasCustomUnchecked && hasPinToTop,
        { hasUnpin, hasSearchChecked, hasMspChecked, hasCustomUnchecked, hasPinToTop },
      );
    });

    // 3. Searchable Group idle 24h filtering, live search, refresh-on-use (zero YAML churn), Show all & Rearrange reveal
    await attempt('Searchable group: 24h idle set, live search, zero YAML churn, Show all & Rearrange', async () => {
      const initialIds = await app.shell('[...document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\')].map((e) => e.dataset.k)');
      const quietLabel = await app.shell('document.querySelector(\'[data-k="group-quiet-toggle-grp-clients"]\')?.textContent?.trim() ?? ""');

      // Wait for Check #2's Pin/Unpin ConfigStore debounce (400ms) to flush before snapshotting YAML
      await new Promise((r) => setTimeout(r, 550));
      // Record config file SHA before search/selection to prove ZERO YAML churn
      const configShaBefore = shaFile(env.configFile);

      // Live filter by substring "zeta" -> shows Zeta Logistics -> click it -> activates, clears search, joins working set
      await setInputValue(app, '[data-k="group-search-grp-clients"]', 'zeta');
      await app.seen('document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\').length === 1', 'filtered to 1 matching client', 4000);
      const filteredIds = await app.shell('[...document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\')].map((e) => e.dataset.k)');

      await app.click('space-sp-cli-zeta');
      await waitFor(async () => (await app.state()).activeSpace === 'sp-cli-zeta', 4000, 'Zeta Logistics activated');
      await waitFrame(app);
      const queryAfterSelect = await app.shell('document.querySelector(\'[data-k="group-search-grp-clients"]\')?.value ?? "missing"');
      // Switch back to Work 1 and verify Zeta stays in today's active list (now 3 visible, 15 quiet)
      await app.click('space-sp-work-1');
      await waitFor(async () => (await app.state()).activeSpace === 'sp-work-1', 4000, 'Work 1 activated');
      await waitFrame(app);
      const afterIds = await app.shell('[...document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\')].map((e) => e.dataset.k)');
      const quietAfter = await app.shell('document.querySelector(\'[data-k="group-quiet-toggle-grp-clients"]\')?.textContent?.trim() ?? ""');

      // Wait past ConfigStore's 400ms debounce to prove YAML was NEVER rewritten by selecting Spaces
      await new Promise((r) => setTimeout(r, 600));
      const configShaAfter = shaFile(env.configFile);

      // Show all / Hide quiet toggle
      await app.click('group-quiet-toggle-grp-clients');
      await app.seen('document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\').length === 18', 'Show all revealed all 18 clients', 4000);
      const hideLabel = await app.shell('document.querySelector(\'[data-k="group-quiet-toggle-grp-clients"]\')?.textContent?.trim() ?? ""');
      await app.click('group-quiet-toggle-grp-clients');
      await app.seen('document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\').length === 3', 'Hide quiet collapsed back to 3', 4000);

      // Rearrange mode reveals all 18 sleeping clients temporarily
      await app.click('arrange');
      await app.seen('document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\').length === 18', 'Rearrange revealed all 18 clients', 4000);
      await app.click('arrange');
      await app.seen('document.querySelectorAll(\'[data-k="group-items-grp-clients"] [data-k^="space-"]\').length === 3', 'Exiting Rearrange returned to 3-space working set', 4000);

      check(
        'Searchable group: idle 24h filter, live search, refresh-on-use without YAML churn, Show all, and Rearrange reveal all work',
        JSON.stringify(initialIds) === JSON.stringify(['space-sp-cli-recent-exempt', 'space-sp-cli-recent-priv']) &&
          quietLabel === '16 quiet · Show all' &&
          JSON.stringify(filteredIds) === JSON.stringify(['space-sp-cli-zeta']) &&
          queryAfterSelect === '' &&
          afterIds.includes('space-sp-cli-zeta') &&
          afterIds.length === 3 &&
          quietAfter === '15 quiet · Show all' &&
          configShaBefore === configShaAfter &&
          hideLabel === 'Hide quiet',
        { initialIds, quietLabel, filteredIds, queryAfterSelect, afterIds, quietAfter, yamlUnchanged: configShaBefore === configShaAfter, hideLabel },
      );
    });

    // 4. Inline + Create "<query>" hydrating group template + moveSpace additive template inheritance
    await attempt('Template inheritance: inline + Create hydrates group templates and moving Space inherits additively', async () => {
      await setInputValue(app, '[data-k="group-search-grp-clients"]', 'Acme Dental');
      await app.seen('Boolean(document.querySelector(\'[data-k="group-create-grp-clients"]\'))', 'inline + Create shown', 4000);
      const createText = await app.shell('document.querySelector(\'[data-k="group-create-grp-clients"]\')?.textContent?.trim() ?? ""');
      await app.click('group-create-grp-clients');

      await waitFor(
        async () => {
          const st = await app.state();
          return st.shell.space?.name === 'Acme Dental' ? st : null;
        },
        5000,
        'Acme Dental created and selected',
      );
      await waitFrame(app);
      const acmeState = await app.state();
      const acmeTpl = acmeState.shell.groups.find((g) => g.kind === 'template' && g.id === 'tpl-msp');
      const queryCleared = await app.shell('document.querySelector(\'[data-k="group-search-grp-clients"]\')?.value === ""');

      // Move existing sp-move-me (has tpl-custom) into grp-clients -> additively gains tpl-msp
      await app.command({ type: 'move-space', id: 'sp-move-me', group: 'grp-clients' });
      await app.command({ type: 'select-space', id: 'sp-move-me' });
      await waitFor(async () => (await app.state()).activeSpace === 'sp-move-me', 4000, 'Moveable Client selected');
      const movedInGroups = (await app.state()).shell.groups.filter((g) => g.kind === 'template').map((g) => g.id).sort();

      // Move sp-move-me OUT to loose spaces -> keeps BOTH templates
      await app.command({ type: 'move-space', id: 'sp-move-me' });
      await waitFrame(app);
      const movedOutGroups = (await app.state()).shell.groups.filter((g) => g.kind === 'template').map((g) => g.id).sort();

      // Return to sp-work-1
      await app.command({ type: 'select-space', id: 'sp-work-1' });
      await waitFor(async () => (await app.state()).activeSpace === 'sp-work-1', 4000, 'Work 1 selected');

      check(
        'Template inheritance: inline + Create hydrates MSP Client template and moving a Space in/out inherits additively without stripping',
        createText.includes('Create') &&
          createText.includes('Acme Dental') &&
          createText.includes('with MSP Client') &&
          Boolean(acmeTpl) &&
          acmeTpl.apps.length === 2 &&
          queryCleared &&
          JSON.stringify(movedInGroups) === JSON.stringify(['tpl-custom', 'tpl-msp']) &&
          JSON.stringify(movedOutGroups) === JSON.stringify(['tpl-custom', 'tpl-msp']),
        { createText, acmeTplApps: acmeTpl?.apps.length, queryCleared, movedInGroups, movedOutGroups },
      );
    });

    // 5. Strict Privacy Lock rule: search disabled, query & Show all cleared (stay cleared on unlock),
    //    empty search groups hidden without leaking group names, ONLY (already visible AND exempt) stays visible
    await attempt('Strict Privacy Lock: disables search, clears query & Show all through unlock, hides empty search groups & quiet-exempt spaces', async () => {
      const archivePresentBefore = await app.shell('Boolean(document.querySelector(\'[data-k="group-grp-archive"]\'))');

      // Turn on Show all AND type "quiet" into Clients search so both Show all and an active query
      // are revealing quiet spaces (including Quiet Exempt Clinic) right before Privacy Lock engages.
      await app.click('group-quiet-toggle-grp-clients');
      await app.seen('document.querySelector(\'[data-k="group-quiet-toggle-grp-clients"]\')?.textContent?.trim() === "Hide quiet"', 'Show all active before lock', 4000);
      await setInputValue(app, '[data-k="group-search-grp-clients"]', 'quiet');
      await app.seen('Boolean(document.querySelector(\'[data-k="space-sp-cli-quiet-exempt"]\'))', 'Quiet Exempt Clinic visible via search before lock', 4000);

      // Engage Privacy Lock
      await app.command({ type: 'privacy-lock', keepCurrent: false });
      await app.seen('Boolean(document.querySelector(\'[data-k="rail-locked-summary"]\'))', 'Privacy Lock active', 4000);
      await waitFrame(app);

      const lockDom = await app.shell(`(() => {
        const input = document.querySelector('[data-k="group-search-grp-clients"]');
        const quietToggle = document.querySelector('[data-k="group-quiet-toggle-grp-clients"]');
        const createBtn = document.querySelector('[data-k="group-create-grp-clients"]');
        const clientSpaceKeys = [...document.querySelectorAll('[data-k="group-items-grp-clients"] [data-k^="space-"]')].map((e) => e.dataset.k);
        const archiveGroupEl = document.querySelector('[data-k="group-grp-archive"]');
        const domMentionsArchive = document.body.innerText.includes('Silent Archive');
        return {
          inputDisabled: Boolean(input?.disabled),
          inputValue: input?.value ?? null,
          hasQuietToggle: Boolean(quietToggle),
          hasCreateBtn: Boolean(createBtn),
          clientSpaceKeys,
          archiveHiddenInDom: !archiveGroupEl && !domMentionsArchive,
        };
      })()`);

      // Verify Quiet Exempt Clinic and Silent Archive are NOT in shellState().rail, NOT in Quick Switcher, and cannot be selected
      const lockedState = await app.state();
      const railHasQuietExempt = lockedState.shell.rail.some((r) => r.kind !== 'separator' && r.spaces.some((s) => s.id === 'sp-cli-quiet-exempt' || s.id === 'sp-arch-quiet-exempt'));
      const railHasArchiveGroup = lockedState.shell.rail.some((r) => r.kind === 'group' && r.id === 'grp-archive');
      await app.command({ type: 'switcher', open: true });
      await app.seen('Boolean(document.querySelector(".switcher"))', 'Quick Switcher opened while locked', 4000);
      const switcherState = await app.state();
      const switcherHasQuietExempt = (switcherState.shell.switcher ?? []).some((e) => e.id === 'sp-cli-quiet-exempt' || e.id === 'sp-arch-quiet-exempt');
      await app.command({ type: 'switcher', open: false });
      await app.seen('!document.querySelector(".switcher")', 'Quick Switcher closed', 4000);
      await app.command({ type: 'select-space', id: 'sp-cli-quiet-exempt' });
      const activeAfterAttempt = (await app.state()).activeSpace;

      // Unlock Privacy Lock and verify search re-enables with query STILL empty, Show all STILL off, and Silent Archive restored
      await app.ctl('answer', { confirm: true });
      await app.command({ type: 'privacy-unlock' });
      await app.seen('!document.querySelector(\'[data-k="rail-locked-summary"]\')', 'Privacy Lock unlocked', 4000);
      await waitFrame(app);
      const unlockedDom = await app.shell(`(() => {
        const input = document.querySelector('[data-k="group-search-grp-clients"]');
        const quietToggle = document.querySelector('[data-k="group-quiet-toggle-grp-clients"]');
        const clientCount = document.querySelectorAll('[data-k="group-items-grp-clients"] [data-k^="space-"]').length;
        return {
          inputDisabled: Boolean(input?.disabled),
          inputValue: input?.value ?? null,
          quietToggleText: quietToggle?.textContent?.trim() ?? '',
          clientCount,
          archiveRestored: Boolean(document.querySelector('[data-k="group-grp-archive"]')),
        };
      })()`);
      await app.ctl('answer', {});

      check(
        'Strict Privacy Lock: search disabled, query & Show all stay cleared after unlock, empty search group hidden without name leak, quiet-exempt hidden & unsearchable',
        archivePresentBefore &&
          lockDom.inputDisabled &&
          lockDom.inputValue === '' &&
          !lockDom.hasQuietToggle &&
          !lockDom.hasCreateBtn &&
          lockDom.archiveHiddenInDom &&
          JSON.stringify(lockDom.clientSpaceKeys) === JSON.stringify(['space-sp-cli-recent-exempt']) &&
          !railHasQuietExempt &&
          !railHasArchiveGroup &&
          !switcherHasQuietExempt &&
          activeAfterAttempt === 'sp-work-1' &&
          unlockedDom.inputDisabled === false &&
          unlockedDom.inputValue === '' &&
          unlockedDom.quietToggleText === '15 quiet · Show all' &&
          unlockedDom.clientCount === 4 &&
          unlockedDom.archiveRestored,
        { archivePresentBefore, lockDom, railHasQuietExempt, railHasArchiveGroup, switcherHasQuietExempt, activeAfterAttempt, unlockedDom },
      );
    });

    const quitRes = await app.quit();
    check('Pinned & Searchable suite: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);

    // Verify spaceLastUsedAt persisted to state.json on quit
    const savedState = JSON.parse(fs.readFileSync(env.stateFile, 'utf8'));
    check(
      'Pinned & Searchable suite: state.json persisted refreshed spaceLastUsedAt timestamps across quit',
      typeof savedState.spaceLastUsedAt?.['sp-cli-zeta'] === 'number' &&
        savedState.spaceLastUsedAt['sp-cli-zeta'] > Date.now() - 5 * 60_000,
      { zetaLastUsed: savedState.spaceLastUsedAt?.['sp-cli-zeta'] },
    );

    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Pinned & Searchable suite: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Pinned & Searchable suite finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }

  return { dir: env.dir, output: () => app.output };
}
