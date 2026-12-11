// Real-Electron end-to-end regression tests for vertical flex-shrink overflow
// in the Space Rail (List & Tiles modes), Import & Migrate sandbox rail, and
// Quick Switcher list. Runs strictly against an isolated temp userData dir.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function buildOverflowEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-e2e-rail-'));
  const userData = path.join(dir, 'data');
  const fakeHome = path.join(dir, 'fake-home');
  const cfgDir = path.join(userData, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const groups = [
    { id: 'grp-browse', name: 'Browse', count: 3, color: '#67b7cc' },
    { id: 'grp-tools', name: 'Tools', count: 3, color: '#a58bf5' },
    { id: 'grp-work', name: 'Work', count: 6, color: '#4f9ef8' },
    { id: 'grp-personal', name: 'Personal', count: 6, color: '#4dc38c' },
    { id: 'grp-clients', name: 'Clients', count: 12, color: '#d9a441' },
  ];

  const railLines = [];
  const spaceLines = [];
  let idx = 1;
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g];
    if (g === 2) railLines.push('  - separator: sep-work');
    const spIds = [];
    for (let i = 1; i <= grp.count; i++) {
      const id = `sp-${grp.id.slice(4)}-${i}`;
      spIds.push(id);
      spaceLines.push(
        `  - id: ${id}`,
        `    name: "${grp.name} Space ${idx}"`,
        `    color: "${grp.color}"`,
      );
      idx++;
    }
    railLines.push(
      `  - group: { id: ${grp.id}, name: "${grp.name}", collapsed: false }`,
      `    spaces: [${spIds.join(', ')}]`,
    );
  }

  const configFile = path.join(cfgDir, 'bulkhead.config.yaml');
  fs.writeFileSync(
    configFile,
    `version: 1
defaults:
  theme: slate
rail:
${railLines.join('\n')}
spaces:
${spaceLines.join('\n')}
`,
  );

  return {
    dir,
    userData,
    fakeHome,
    config: configFile,
    hosts: path.join(dir, 'hosts'),
    echoLog: path.join(dir, 'echo.jsonl'),
    lock: path.join(dir, 'lock'),
  };
}

// Evaluates layout geometry inside .rail-scroll and reports any vertical or 2D
// overlap between headers (.rg-h), group containers (.rg-items), separators,
// rows (.sp-row), and .rail-end.
const INSPECT_RAIL_JS = `(() => {
  const scroller = document.querySelector('.rail-scroll');
  if (!scroller) return { error: 'missing .rail-scroll' };
  const isTiles = Boolean(document.querySelector('.rail.tiles'));
  const eps = 0.5;
  const r = (el) => {
    const b = el.getBoundingClientRect();
    return {
      k: el.dataset?.k || el.className || el.tagName,
      cls: el.className || '',
      top: Math.round(b.top * 100) / 100,
      bottom: Math.round(b.bottom * 100) / 100,
      left: Math.round(b.left * 100) / 100,
      right: Math.round(b.right * 100) / 100,
      height: Math.round(b.height * 100) / 100,
    };
  };

  const direct = [...scroller.children].map((el) => ({ el, rect: r(el) }));
  const directOverlaps = [];
  for (let i = 1; i < direct.length; i++) {
    const prev = direct[i - 1].rect;
    const next = direct[i].rect;
    if (prev.bottom > next.top + eps) {
      directOverlaps.push({ prev, next, overlap: Math.round((prev.bottom - next.top) * 100) / 100 });
    }
  }

  const rowEscapeContainer = [];
  const rowOverlapsHeader = [];
  const rowOverlapsRow = [];

  const headers = [...scroller.querySelectorAll('.rg-h')].map(r);
  const itemsGroups = [...scroller.querySelectorAll('.rg-items')];
  const allRows = [];

  for (const grp of itemsGroups) {
    const gRect = r(grp);
    const rows = [...grp.querySelectorAll('.sp-row')].map(r);
    for (const row of rows) {
      allRows.push(row);
      if (row.top < gRect.top - eps || row.bottom > gRect.bottom + eps) {
        rowEscapeContainer.push({ group: gRect, row });
      }
    }
    if (!isTiles) {
      for (let i = 1; i < rows.length; i++) {
        if (rows[i - 1].bottom > rows[i].top + eps) {
          rowOverlapsRow.push({ prev: rows[i - 1], next: rows[i] });
        }
      }
    } else {
      for (let i = 0; i < rows.length; i++) {
        for (let j = i + 1; j < rows.length; j++) {
          const a = rows[i];
          const b = rows[j];
          const hOverlap = a.left < b.right - eps && b.left < a.right - eps;
          const vOverlap = a.top < b.bottom - eps && b.top < a.bottom - eps;
          if (hOverlap && vOverlap) {
            rowOverlapsRow.push({ prev: a, next: b });
          }
        }
      }
    }
  }

  for (const row of allRows) {
    for (const h of headers) {
      if (row.top < h.bottom - eps && h.top < row.bottom - eps) {
        rowOverlapsHeader.push({ row, header: h });
      }
    }
  }

  const railEnd = scroller.querySelector('.rail-end');
  return {
    isTiles,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    scrollTop: scroller.scrollTop,
    overflows: scroller.scrollHeight > scroller.clientHeight + 20,
    headerCount: headers.length,
    rowCount: allRows.length,
    railEndHeight: railEnd ? Math.round(railEnd.getBoundingClientRect().height * 100) / 100 : null,
    directOverlaps: directOverlaps.slice(0, 5),
    rowEscapeContainer: rowEscapeContainer.slice(0, 5),
    rowOverlapsHeader: rowOverlapsHeader.slice(0, 5),
    rowOverlapsRow: rowOverlapsRow.slice(0, 5),
    clean:
      directOverlaps.length === 0 &&
      rowEscapeContainer.length === 0 &&
      rowOverlapsHeader.length === 0 &&
      rowOverlapsRow.length === 0,
  };
})()`;

const INSPECT_SANDBOX_JS = `(() => {
  const scroller = document.querySelector('[data-k="im-sandbox-rail"]');
  if (!scroller) return { error: 'missing im-sandbox-rail' };
  const eps = 0.5;
  const r = (el) => {
    const b = el.getBoundingClientRect();
    return {
      k: el.dataset?.k || el.className || el.tagName,
      top: Math.round(b.top * 100) / 100,
      bottom: Math.round(b.bottom * 100) / 100,
      height: Math.round(b.height * 100) / 100,
    };
  };
  const direct = [...scroller.children].map(r);
  const directOverlaps = [];
  for (let i = 1; i < direct.length; i++) {
    if (direct[i - 1].bottom > direct[i].top + eps) {
      directOverlaps.push({ prev: direct[i - 1], next: direct[i] });
    }
  }
  const items = [...scroller.querySelectorAll('.im-rg-h, .im-sp-row, .im-add-drop')].map(r);
  const itemOverlaps = [];
  for (let i = 1; i < items.length; i++) {
    if (items[i - 1].bottom > items[i].top + eps) {
      itemOverlaps.push({ prev: items[i - 1], next: items[i] });
    }
  }
  return {
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    scrollTop: scroller.scrollTop,
    overflows: scroller.scrollHeight > scroller.clientHeight + 20,
    itemCount: items.length,
    directOverlaps: directOverlaps.slice(0, 5),
    itemOverlaps: itemOverlaps.slice(0, 5),
    clean: directOverlaps.length === 0 && itemOverlaps.length === 0,
  };
})()`;

const INSPECT_SWITCHER_JS = `(() => {
  const input = document.querySelector('.switcher input');
  const list = document.querySelector('.sw-list');
  if (!input || !list) return { error: 'missing switcher' };
  const eps = 0.5;
  const rows = [...list.querySelectorAll('.sw-row')].map((el) => {
    const b = el.getBoundingClientRect();
    return { k: el.dataset?.k || '', top: Math.round(b.top * 100) / 100, bottom: Math.round(b.bottom * 100) / 100, height: Math.round(b.height * 100) / 100 };
  });
  const overlaps = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i - 1].bottom > rows[i].top + eps) {
      overlaps.push({ prev: rows[i - 1], next: rows[i] });
    }
  }
  const inputHeight = Math.round(input.getBoundingClientRect().height * 100) / 100;
  return {
    inputHeight,
    scrollHeight: list.scrollHeight,
    clientHeight: list.clientHeight,
    overflows: list.scrollHeight > list.clientHeight + 20,
    rowCount: rows.length,
    overlaps: overlaps.slice(0, 5),
    clean: overlaps.length === 0 && inputHeight >= 40,
  };
})()`;

async function waitFrame(app) {
  await app.shell('new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)))');
}

export async function railOverflowChecks({ App, check, waitFor, attempt }) {
  console.log('\n— Space Rail & Scrollable Flex Overflow Regression —');
  const env = buildOverflowEnv();
  const app = await new App(env).start([`--import-home=${env.fakeHome}`]);

  try {
    await app.seen('document.querySelectorAll(".rail-scroll .rg-h").length === 5', '5 groups rendered on rail', 8000);
    await waitFrame(app);

    // 1. List mode: overflowing rail at scrollTop=0
    await attempt('Rail overflow: List mode initial & scrolled layout', async () => {
      const top = await app.shell(INSPECT_RAIL_JS);
      check(
        'Rail overflow (List): .rail-scroll overflows and has zero overlaps across headers, groups, and spaces',
        !top.isTiles && top.overflows && top.headerCount === 5 && top.rowCount === 30 && top.clean && top.railEndHeight >= 6,
        top,
      );

      // Scroll to middle and bottom
      await app.shell('(() => { const s = document.querySelector(".rail-scroll"); s.scrollTop = Math.floor((s.scrollHeight - s.clientHeight) / 2); })()');
      await waitFrame(app);
      const mid = await app.shell(INSPECT_RAIL_JS);
      await app.shell('(() => { const s = document.querySelector(".rail-scroll"); s.scrollTop = s.scrollHeight; })()');
      await waitFrame(app);
      const bot = await app.shell(INSPECT_RAIL_JS);
      check(
        'Rail overflow (List): zero overlaps after scrolling to middle and bottom',
        mid.scrollTop > 0 && mid.clean && bot.scrollTop > mid.scrollTop && bot.clean && bot.railEndHeight >= 6,
        { mid, bot },
      );

      // Toggle group collapse/expand while overflowing
      await app.shell('document.querySelector(".rail-scroll").scrollTop = 0');
      await app.click('group-grp-work');
      await waitFor(
        () => app.shell('document.querySelector(\'[data-k="group-grp-work"]\')?.getAttribute("aria-expanded") === "false" ? true : null'),
        4000,
        'Work group collapsed',
      );
      await waitFrame(app);
      const collapsed = await app.shell(INSPECT_RAIL_JS);

      await app.click('group-grp-work');
      await waitFor(
        () => app.shell('document.querySelector(\'[data-k="group-grp-work"]\')?.getAttribute("aria-expanded") === "true" ? true : null'),
        4000,
        'Work group re-expanded',
      );
      await waitFrame(app);
      const expanded = await app.shell(INSPECT_RAIL_JS);
      check(
        'Rail overflow (List): zero overlaps after toggling group collapse and expand',
        collapsed.clean && collapsed.rowCount < 30 && expanded.clean && expanded.rowCount === 30,
        { collapsed, expanded },
      );
    });

    // 2. Tiles mode: overflowing rail, scroll, and group collapse/expand
    await attempt('Rail overflow: Tiles mode layout, scroll, and collapse/expand', async () => {
      await app.click('rail-tiles');
      await app.seen('Boolean(document.querySelector(".rail.tiles"))', 'Tiles mode active', 4000);
      await waitFrame(app);

      const top = await app.shell(INSPECT_RAIL_JS);
      check(
        'Rail overflow (Tiles): .rail-scroll overflows and has zero overlaps across headers, grids, and tiles',
        top.isTiles && top.overflows && top.headerCount === 5 && top.rowCount === 30 && top.clean && top.railEndHeight >= 6,
        top,
      );

      await app.shell('(() => { const s = document.querySelector(".rail-scroll"); s.scrollTop = s.scrollHeight; })()');
      await waitFrame(app);
      const bot = await app.shell(INSPECT_RAIL_JS);

      await app.shell('document.querySelector(".rail-scroll").scrollTop = 0');
      await app.click('group-grp-personal');
      await waitFor(
        () => app.shell('document.querySelector(\'[data-k="group-grp-personal"]\')?.getAttribute("aria-expanded") === "false" ? true : null'),
        4000,
        'Personal group collapsed in Tiles mode',
      );
      await waitFrame(app);
      const collapsed = await app.shell(INSPECT_RAIL_JS);

      await app.click('group-grp-personal');
      await waitFor(
        () => app.shell('document.querySelector(\'[data-k="group-grp-personal"]\')?.getAttribute("aria-expanded") === "true" ? true : null'),
        4000,
        'Personal group re-expanded in Tiles mode',
      );
      await waitFrame(app);
      const expanded = await app.shell(INSPECT_RAIL_JS);
      check(
        'Rail overflow (Tiles): zero overlaps after scrolling and toggling group collapse/expand',
        bot.scrollTop > 0 && bot.clean && collapsed.clean && collapsed.rowCount < 30 && expanded.clean && expanded.rowCount === 30,
        { bot, collapsed, expanded },
      );

      // Return to List mode
      await app.click('rail-list');
      await app.seen('!document.querySelector(".rail.tiles")', 'List mode restored', 4000);
    });

    // 3. Short rail: collapse all groups and confirm .rail-end still grows to fill remaining space
    await attempt('Rail overflow: short rail keeps .rail-end growing', async () => {
      for (const gid of ['grp-browse', 'grp-tools', 'grp-work', 'grp-personal', 'grp-clients']) {
        await app.click(`group-${gid}`);
      }
      await waitFor(
        () => app.shell('[...document.querySelectorAll(".rail-scroll .rg-h")].every((h) => h.getAttribute("aria-expanded") === "false") ? true : null'),
        4000,
        'all groups collapsed',
      );
      await waitFrame(app);
      const shortRail = await app.shell(INSPECT_RAIL_JS);
      check(
        'Rail overflow: short rail preserves .rail-end flex-grow with zero overlaps',
        !shortRail.overflows && shortRail.clean && shortRail.railEndHeight > 100,
        shortRail,
      );

      for (const gid of ['grp-browse', 'grp-tools', 'grp-work', 'grp-personal', 'grp-clients']) {
        await app.click(`group-${gid}`);
      }
      await waitFor(
        () => app.shell('[...document.querySelectorAll(".rail-scroll .rg-h")].every((h) => h.getAttribute("aria-expanded") === "true") ? true : null'),
        4000,
        'all groups re-expanded',
      );
    });

    // 4. Import & Migrate overflowing sandbox rail
    await attempt('Rail overflow: Import & Migrate sandbox rail', async () => {
      await app.command({ type: 'import-migrate-open', ghosted: false });
      await app.seen('document.querySelectorAll(\'[data-k="im-sandbox-rail"] .im-sp-row\').length === 30', '30 spaces loaded in Import & Migrate sandbox rail', 8000);
      await waitFrame(app);

      const top = await app.shell(INSPECT_SANDBOX_JS);
      await app.shell('(() => { const s = document.querySelector(\'[data-k="im-sandbox-rail"]\'); s.scrollTop = s.scrollHeight; })()');
      await waitFrame(app);
      const bot = await app.shell(INSPECT_SANDBOX_JS);
      check(
        'Import & Migrate: overflowing .im-sandbox-scroll has zero overlaps at top and bottom',
        top.overflows && top.itemCount >= 35 && top.clean && bot.scrollTop > 0 && bot.clean,
        { top, bot },
      );

      await app.command({ type: 'import-migrate-close' });
      await app.seen('!document.querySelector(\'[data-k="import-migrate"]\')', 'Import & Migrate closed', 4000);
    });

    // 5. Quick Switcher overflowing list & non-shrinking input (12 capped rows in a shorter window)
    await attempt('Rail overflow: Quick Switcher list and input', async () => {
      const origWin = await app.ctl('windowSize');
      try {
        await app.ctl('windowSize', { width: origWin.width, height: 460 });
        await app.command({ type: 'switcher', open: true });
        await app.seen('document.querySelectorAll(".sw-list .sw-row").length === 12', 'Quick Switcher rendered 12 rows', 4000);
        await waitFrame(app);

        const sw = await app.shell(INSPECT_SWITCHER_JS);
        check(
          'Quick Switcher: overflowing .sw-list has zero overlaps and preserves full input height',
          sw.overflows && sw.rowCount === 12 && sw.clean,
          sw,
        );

        await app.command({ type: 'switcher', open: false });
        await app.seen('!document.querySelector(".switcher")', 'Quick Switcher closed', 4000);
      } finally {
        await app.ctl('windowSize', { width: origWin.width, height: origWin.height });
      }
    });

    const quitRes = await app.quit();
    check('Rail overflow suite: app quits cleanly', quitRes.code === 0 && quitRes.signal === null, quitRes);
    const log = fs.readFileSync(path.join(env.userData, 'logs', 'bulkhead.log'), 'utf8');
    const bad = log.split('\n').filter((l) => /\[error\]/.test(l));
    check('Rail overflow suite: zero errors in bulkhead.log', bad.length === 0 && !/Uncaught Exception/i.test(app.output), bad.slice(0, 3));
  } catch (e) {
    check(`Rail overflow suite finished (${e.message})`, false);
    await app.quit().catch(() => {});
  }

  return { dir: env.dir, output: () => app.output };
}
