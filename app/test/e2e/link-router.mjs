// Real-Electron end-to-end tests for Bulkhead's macOS Default-Browser Registration &
// Picker-First External Link Space Picker (decision D36).
// Runs strictly against isolated temporary directories and loopback URLs — never touches the
// user's real Bulkhead data or macOS default browser settings.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

function buildLinkRouterEnv(siteUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bulkhead-e2e-links-'));
  const userData = path.join(dir, 'data');
  const cfgDir = path.join(userData, 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  const configFile = path.join(cfgDir, 'bulkhead.config.yaml');
  fs.writeFileSync(
    configFile,
    `version: 1
defaults:
  theme: slate
link_rules:
  - host: ghost-target.test
    space: sp-ghosted
rail:
  - group:
      id: grp-work
      name: Clients
      collapsed: false
    spaces:
      - sp-alpha
      - sp-bravo
      - sp-ghosted
spaces:
  - id: sp-alpha
    name: Alpha
    color: "#44a8e7"
    privacy_lock_exempt: true
    apps:
      - id: app-home
        name: Portal
        url: ${siteUrl}/p1
        mode: follow
  - id: sp-bravo
    name: Bravo
    color: "#5cb572"
    apps: []
  - id: sp-ghosted
    name: Ghosted
    color: "#818c97"
    ghosted_expires_at: "2027-06-01"
    apps: []
`,
  );
  return {
    dir,
    userData,
    config: configFile,
    configFile,
    hosts: path.join(dir, 'hosts'),
    echoLog: path.join(dir, 'echo.jsonl'),
    lock: path.join(dir, 'lock'),
  };
}

export async function linkRouterChecks({ site, App, check, waitFor, attempt }) {
  const env = buildLinkRouterEnv(site.url);
  const port = new URL(site.url).port;
  const hostUrl = (host, p) => `http://${host}:${port}${p}`;
  const qaShotsDir = process.env.QA_SHOTS_DIR ? path.resolve(process.env.QA_SHOTS_DIR) : null;

  const app = await new App(env).start([
    '--host-resolver-rules=MAP portal.test 127.0.0.1, MAP tenant.test 127.0.0.1, MAP ghost-target.test 127.0.0.1, MAP locked-target.test 127.0.0.1, MAP login.microsoftonline.com 127.0.0.1',
  ]);
  const appLog = () => {
    const file = path.join(env.userData, 'logs', 'bulkhead.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };

  try {
    // 1. Seed distinct authenticated sessions in Alpha (alice) and Bravo (bob) for cookie isolation proof.
    await attempt('link-router: seed isolated Space sessions', async () => {
      await app.command({ type: 'new-tab', url: hostUrl('portal.test', '/login?name=alice') });
      const aTab = await app.activeAt('/account');
      await waitFor(async () => (await app.page(aTab.id, 'document.body.innerText')).includes('Signed in as alice'), 6000, 'Alpha alice login');
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      await app.command({ type: 'new-tab', url: hostUrl('portal.test', '/login?name=bob') });
      const bTab = await app.activeAt('/account');
      await waitFor(async () => (await app.page(bTab.id, 'document.body.innerText')).includes('Signed in as bob'), 6000, 'Bravo bob login');
      await app.command({ type: 'select-space', id: 'sp-alpha' });
      await waitFor(async () => (await app.state()).activeSpace === 'sp-alpha', 5000, 'back to Alpha');
      check('D36: Alpha (alice) and Bravo (bob) seeded with isolated cookies', true);
    });

    // 2. Strict URL scheme validation: reject non-http(s) external URLs silently.
    await attempt('link-router: reject unsafe schemes', async () => {
      const bads = ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'chrome://settings', 'chrome-extension://abc/x.html', 'not-a-url'];
      const results = [];
      for (const u of bads) results.push(await app.ctl('externalUrl', { url: u }));
      const st = await app.state();
      check('D36: unsafe or malformed external URLs are silently rejected without opening picker', results.every((r) => r?.action === 'reject') && st.shell.linkPicker === null, { results, picker: st.shell.linkPicker });
    });

    // 3. Picker-first default: opens Space Picker above WebContentsViews, excludes Ghosted, checkbox unchecked.
    await attempt('link-router: picker-first default and visibility above native views', async () => {
      const beforeAlpha = (await app.state()).shell.active;
      const beforeInWin = beforeAlpha ? (await app.ctl('shieldOf', { id: beforeAlpha.id })).inWindow : false;
      const intake = await app.ctl('externalUrl', { url: hostUrl('portal.test', '/account') });
      await app.seen(`Boolean(document.querySelector('[data-k="link-picker"]'))`, 'Space Picker DOM');
      const st = await app.state();
      const hiddenInWin = beforeAlpha ? (await app.ctl('shieldOf', { id: beforeAlpha.id })).inWindow : true;
      const dom = await app.shell(`(() => {
        const picker = document.querySelector('[data-k="link-picker"]');
        const host = document.querySelector('[data-k="link-picker-host"]')?.textContent ?? '';
        const rem = document.querySelector('[data-k="link-picker-remember"]');
        const ghost = document.querySelector('[data-k="link-picker-space-sp-ghosted"]');
        const alpha = document.querySelector('[data-k="link-picker-space-sp-alpha"]');
        const bravo = document.querySelector('[data-k="link-picker-space-sp-bravo"]');
        return { visible: Boolean(picker), host, checked: Boolean(rem?.checked), hasGhost: Boolean(ghost), hasAlpha: Boolean(alpha), hasBravo: Boolean(bravo) };
      })()`);
      if (qaShotsDir) {
        await app.ctl('captureWindow', { file: path.join(qaShotsDir, '01-space-picker.png') });
      }
      check(
        'D36: external URL defaults to Space Picker, detaches active WebContentsView, highlights host, excludes Ghosted, and leaves Always-open unchecked',
        intake?.action === 'pick' &&
          beforeInWin === true &&
          hiddenInWin === false &&
          dom.visible &&
          dom.host === 'portal.test' &&
          dom.checked === false &&
          !dom.hasGhost &&
          dom.hasAlpha &&
          dom.hasBravo,
        { intake, beforeInWin, hiddenInWin, dom, picker: st.shell.linkPicker },
      );

      // Pick Bravo without checking "Always open" -> opens in Bravo's isolated partition (bob) and saves zero rule.
      await app.click('link-picker-space-sp-bravo');
      await waitFor(async () => (await app.state()).shell.linkPicker === null && (await app.state()).activeSpace === 'sp-bravo', 5000, 'Bravo selected');
      const opened = await app.activeAt('/account');
      const bodyText = await app.page(opened.id, 'document.body.innerText');
      const diskCfg = parse(fs.readFileSync(env.configFile, 'utf8'));
      const savedPortal = (diskCfg.link_rules ?? []).some((r) => r.host === 'portal.test');
      check(
        'D36: picking Bravo opens external URL in Bravo partition (bob) with zero cookie leak and saves no rule',
        opened.spaceId === 'sp-bravo' && opened.partition === 'persist:space-sp-bravo' && bodyText.includes('Signed in as bob') && !bodyText.includes('alice') && !savedPortal,
        { opened, bodyText: bodyText.slice(0, 80), savedPortal },
      );
    });

    // 4. Open in Incognito: ephemeral session, zero cookies from Alpha/Bravo, zero saved rule, wiped on close.
    await attempt('link-router: Open in Incognito ephemeral isolation and wipe on close', async () => {
      await app.ctl('externalUrl', { url: hostUrl('portal.test', '/account') });
      await app.seen(`Boolean(document.querySelector('[data-k="link-picker-incognito"]'))`, 'picker for incognito');
      await app.click('link-picker-incognito');
      await waitFor(async () => (await app.state()).activeSpace === 'incognito@ephemeral', 6000, 'incognito space active');
      const incTab = await app.activeAt('/account');
      const text = await app.page(incTab.id, 'document.body.innerText');
      const cookies = await app.ctl('cookieNames', { id: incTab.id });
      const diskCfg = parse(fs.readFileSync(env.configFile, 'utf8'));
      const savedPortal = (diskCfg.link_rules ?? []).some((r) => r.host === 'portal.test');
      check(
        'D36: Open in Incognito loads in ephemeral partition with zero cookies from any Space and saves no rule',
        incTab.spaceId === 'incognito@ephemeral' &&
          incTab.partition === 'persist:space-incognito@ephemeral' &&
          text.includes('Not signed in') &&
          cookies.length === 0 &&
          !savedPortal,
        { incTab, text: text.slice(0, 80), cookies, savedPortal },
      );
      // Close ephemeral Incognito tab -> wipes/tears down ephemeral session and returns to normal Space.
      await app.command({ type: 'close-item', id: incTab.id });
      await waitFor(async () => (await app.state()).activeSpace !== 'incognito@ephemeral', 5000, 'ephemeral incognito teardown');
      const afterClose = await app.state();
      check('D36: closing last Incognito tab tears down ephemeral session and returns to normal Space', afterClose.activeSpace === 'sp-bravo' && !afterClose.items.some((i) => i.spaceId === 'incognito@ephemeral'), { activeSpace: afterClose.activeSpace });
    });

    // 5. FIFO queue + opt-in "Always open <host> in this Space" persistence + auto-route + bypassRules.
    await attempt('link-router: FIFO queue, opt-in rule persistence, auto-route, and bypassRules', async () => {
      await app.ctl('externalUrl', { url: hostUrl('tenant.test', '/p1') });
      await app.ctl('externalUrl', { url: hostUrl('portal.test', '/p2') });
      await app.seen(`document.querySelector('[data-k="link-picker-queue"]')?.textContent === '1 of 2 links'`, 'FIFO queue badge');
      const qBadge = await app.shell(`document.querySelector('[data-k="link-picker-queue"]')?.textContent ?? ''`);
      check('D36: multiple incoming external links queue FIFO with counter badge', qBadge === '1 of 2 links', qBadge);

      // Check "Always open tenant.test in this Space" and pick Alpha.
      await app.shell(`(() => { const cb = document.querySelector('[data-k="link-picker-remember"]'); cb.click(); return cb.checked; })()`);
      await app.click('link-picker-space-sp-alpha');
      // Picker should automatically advance to the 2nd queued link (portal.test) with checkbox reset to unchecked.
      await app.seen(`document.querySelector('[data-k="link-picker-host"]')?.textContent === 'portal.test'`, 'advance to 2nd queued link');
      const remReset = await app.shell(`Boolean(document.querySelector('[data-k="link-picker-remember"]')?.checked)`);
      check('D36: picking first queued link advances to next link with Always-open reset to unchecked', remReset === false, remReset);

      // Cancel 2nd queued link cleanly.
      await app.click('link-picker-cancel');
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'picker closed on cancel');
      // Wait for ConfigStore debounced flush (400ms).
      await waitFor(() => {
        const cfg = parse(fs.readFileSync(env.configFile, 'utf8'));
        return (cfg.link_rules ?? []).some((r) => r.host === 'tenant.test' && r.space === 'sp-alpha');
      }, 4000, 'link_rules persisted to bulkhead.config.yaml');
      check('D36: Always-open checkbox persists { host: tenant.test, space: sp-alpha } to bulkhead.config.yaml', true);

      // Switch to Bravo, then send tenant.test again -> must auto-route silently into Alpha!
      await app.command({ type: 'select-space', id: 'sp-bravo' });
      const routed = await app.ctl('externalUrl', { url: hostUrl('tenant.test', '/p2') });
      await waitFor(async () => (await app.state()).activeSpace === 'sp-alpha', 5000, 'auto-routed to Alpha');
      const autoTab = await app.activeAt('/p2');
      check('D36: saved host rule auto-routes next external link directly into target Space without picker', routed?.action === 'open' && routed?.spaceId === 'sp-alpha' && autoTab.spaceId === 'sp-alpha' && (await app.state()).shell.linkPicker === null, { routed, autoTab });

      // bypassRules: true forces Space Picker even when saved rule exists.
      const bypassed = await app.ctl('externalUrl', { url: hostUrl('tenant.test', '/p1'), bypassRules: true });
      await app.seen(`Boolean(document.querySelector('[data-k="link-picker-cancel"]'))`, 'bypassed rule picker');
      await app.click('link-picker-cancel');
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'picker closed');
      check('D36: bypassRules forces Space Picker even when a saved host rule matches', bypassed?.action === 'pick', bypassed);
    });

    // 6. Settings UI: Default Browser registration + External Link Rules delete restores picker-first.
    await attempt('link-router: Settings Default Browser & External Link Rules management', async () => {
      await app.command({ type: 'settings-open' });
      await app.seen(`Boolean(document.querySelector('[data-k="settings-panel"]'))`, 'Settings panel open');
      await waitFor(async () => (await app.shell(`document.querySelector('[data-k="settings-default-status"]')?.textContent ?? ''`)).includes('not the default'), 5000, 'default browser status loaded');
      if (qaShotsDir) {
        await app.shell(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await app.ctl('captureWindow', { file: path.join(qaShotsDir, '03-settings-default-browser-rules.png') });
      }
      await app.click('settings-set-default');
      await waitFor(async () => (await app.shell(`document.querySelector('[data-k="settings-default-status"]')?.textContent ?? ''`)).includes('is your default browser'), 5000, 'default browser status updated');
      const dbStatus = await app.ctl('defaultBrowserStatus');
      check('D36: Settings Default Browser control updates status cleanly (without mutating real macOS defaults in E2E)', dbStatus.isDefault === true, dbStatus);

      // Delete saved tenant.test rule via Settings UI.
      const hasRuleRow = await app.seen(`Boolean(document.querySelector('[data-k="settings-rule-tenant.test"]'))`, 'tenant.test rule row');
      await app.click('settings-rule-delete-tenant.test');
      await waitFor(async () => !(await app.shell(`Boolean(document.querySelector('[data-k="settings-rule-tenant.test"]'))`)), 5000, 'rule deleted in Settings');
      await app.command({ type: 'settings-close' });
      await waitFor(async () => (await app.state()).shell.settings === null, 5000, 'Settings closed');

      // Next tenant.test link must prompt via Space Picker again!
      const afterDel = await app.ctl('externalUrl', { url: hostUrl('tenant.test', '/p1') });
      await app.seen(`document.querySelector('[data-k="link-picker-host"]')?.textContent === 'tenant.test'`, 'picker restored after rule delete');
      await app.click('link-picker-cancel');
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'picker closed');
      check('D36: deleting a rule in Settings removes it and restores picker-first routing', Boolean(hasRuleRow) && afterDel?.action === 'pick', { hasRuleRow, afterDel });
    });

    // 6b. URL password masking in Space Picker & tooltip (LOW #1) + Shared SSO/sign-in host safeguard (LOW #4).
    await attempt('link-router: URL password masking and shared sign-in host safeguard', async () => {
      const secretUrl = `http://alice:TopSecretPass99@portal.test:${port}/p1`;
      await app.ctl('externalUrl', { url: secretUrl });
      await app.seen(`document.querySelector('[data-k="link-picker-host"]')?.textContent === 'portal.test'`, 'credential URL picker');
      const maskedDom = await app.shell(`(() => {
        const el = document.querySelector('[data-k="link-picker-url"]');
        return { text: el?.textContent ?? '', title: el?.getAttribute('title') ?? '' };
      })()`);
      const stMask = await app.state();
      const pickerUrl = stMask.shell.linkPicker?.url ?? '';
      await app.click('link-picker-space-sp-alpha');
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'picker closed after credential URL');
      const loaded = await app.activeAt('/p1');
      check(
        'D36: Space Picker masks URL passwords in DOM, title tooltip, and shell state while still routing safely',
        maskedDom.text.includes('alice:••••@') &&
          !maskedDom.text.includes('TopSecretPass99') &&
          maskedDom.title.includes('alice:••••@') &&
          !maskedDom.title.includes('TopSecretPass99') &&
          !pickerUrl.includes('TopSecretPass99') &&
          loaded.spaceId === 'sp-alpha',
        { maskedDom, pickerUrl, loaded },
      );

      // Shared SSO host: login.microsoftonline.com disables Always-open and refuses rule persistence even on forced IPC.
      const ssoRes = await app.ctl('externalUrl', { url: hostUrl('login.microsoftonline.com', '/p2') });
      await app.seen(`Boolean(document.querySelector('[data-k="link-picker-shared-signin-note"]'))`, 'shared sign-in note');
      const ssoDom = await app.shell(`(() => {
        const cb = document.querySelector('[data-k="link-picker-remember"]');
        const note = document.querySelector('[data-k="link-picker-shared-signin-note"]')?.textContent ?? '';
        return { disabled: Boolean(cb?.disabled), checked: Boolean(cb?.checked), note };
      })()`);
      await app.command({ type: 'link-pick-space', spaceId: 'sp-alpha', remember: true });
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'SSO link opened');
      const afterSso = await app.state();
      const ssoNotice = afterSso.shell.notice ?? '';
      await app.command({ type: 'settings-open' });
      await app.seen(`Boolean(document.querySelector('[data-k="settings-panel"]'))`, 'Settings open for SSO check');
      await app.command({ type: 'link-rule-set', host: 'accounts.google.com', spaceId: 'sp-alpha' });
      await app.seen(`Boolean(document.querySelector('[data-k="settings-notice"]'))`, 'Settings shared SSO notice');
      const settingsSsoNotice = await app.shell(`document.querySelector('[data-k="settings-notice"]')?.textContent ?? ''`);
      await app.command({ type: 'settings-close' });
      await waitFor(async () => (await app.state()).shell.settings === null, 5000, 'Settings closed');
      const cfgAfterSso = parse(fs.readFileSync(env.configFile, 'utf8'));
      const savedSso = (cfgAfterSso.link_rules ?? []).some((r) => r.host === 'login.microsoftonline.com' || r.host === 'accounts.google.com');
      check(
        'D36: shared sign-in hosts disable Always-open in picker and refuse rule saving in picker and Settings',
        ssoRes?.action === 'pick' &&
          ssoDom.disabled === true &&
          ssoDom.checked === false &&
          ssoDom.note.includes('shared sign-in host') &&
          ssoNotice.includes('shared sign-in host') &&
          settingsSsoNotice.includes('shared sign-in host') &&
          !savedSso,
        { ssoRes, ssoDom, ssoNotice, settingsSsoNotice, savedSso },
      );
    });

    // 7. Stale Ghosted Space rule + Privacy Lock suppression & concealment.
    await attempt('link-router: Ghosted rule fallback and Privacy Lock enforcement', async () => {
      // Stale rule to Ghosted Space (pre-seeded in config.yaml) must fall back to Space Picker.
      const ghostRes = await app.ctl('externalUrl', { url: hostUrl('ghost-target.test', '/p1') });
      await app.seen(`document.querySelector('[data-k="link-picker-host"]')?.textContent === 'ghost-target.test'`, 'stale Ghosted rule opens picker');
      await app.click('link-picker-cancel');
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'picker closed');
      check('D36: stale rule pointing to Ghosted Space falls back to Space Picker', ghostRes?.action === 'pick', ghostRes);

      // Save a rule for locked-target.test -> sp-bravo (non-exempt).
      await app.command({ type: 'link-rule-set', host: 'locked-target.test', spaceId: 'sp-bravo' });
      await app.ctl('answer', { confirm: true });
      await app.command({ type: 'privacy-lock', keepCurrent: false });
      await waitFor(async () => Boolean((await app.state()).shell.privacyLock?.active), 5000, 'Privacy Lock active');

      // External link matching locked-target.test must NOT switch into locked Bravo; opens locked picker with ONLY exempt Alpha + Incognito.
      const lockedRes = await app.ctl('externalUrl', { url: hostUrl('locked-target.test', '/p1') });
      await app.seen(`Boolean(document.querySelector('[data-k="link-picker-privacy-lock"]'))`, 'locked Space Picker open');
      const lockedDom = await app.shell(`(() => {
        const text = document.querySelector('[data-k="link-picker"]')?.innerText ?? '';
        const cb = document.querySelector('[data-k="link-picker-remember"]');
        return {
          hasBanner: Boolean(document.querySelector('[data-k="link-picker-privacy-lock"]')),
          hasUnlock: Boolean(document.querySelector('[data-k="link-picker-unlock"]')),
          hasAlpha: Boolean(document.querySelector('[data-k="link-picker-space-sp-alpha"]')),
          hasBravo: Boolean(document.querySelector('[data-k="link-picker-space-sp-bravo"]')),
          rememberDisabled: Boolean(cb?.disabled),
          hasProtectedNote: Boolean(document.querySelector('[data-k="link-picker-locked-rule-note"]')),
          leaksBravo: /\\bBravo\\b/.test(text),
        };
      })()`);
      if (qaShotsDir) {
        await app.ctl('captureWindow', { file: path.join(qaShotsDir, '02-space-picker-privacy-lock.png') });
      }
      check(
        'D36: Privacy Lock suppresses rules into locked Spaces, hides non-exempt Spaces, and disables overwriting the locked rule',
        lockedRes?.action === 'pick' &&
          (await app.state()).shell.linkPicker?.lockedRuleSuppressed === true &&
          (await app.state()).shell.linkPicker?.lockedRuleProtected === true &&
          lockedDom.hasBanner &&
          lockedDom.hasUnlock &&
          lockedDom.hasAlpha &&
          !lockedDom.hasBravo &&
          lockedDom.rememberDisabled &&
          lockedDom.hasProtectedNote &&
          !lockedDom.leaksBravo,
        { lockedRes, lockedDom },
      );

      // LOW #2: Forced remember=true in picker AND link-rule-set in Settings while locked must NOT overwrite locked Bravo rule.
      await app.command({ type: 'link-pick-space', spaceId: 'sp-alpha', remember: true });
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'picker closed after protected pick');
      const pickerProtNotice = (await app.state()).shell.notice ?? '';
      await app.command({ type: 'settings-open' });
      await app.seen(`Boolean(document.querySelector('[data-k="settings-panel"]'))`, 'Settings open while locked');
      await app.command({ type: 'link-rule-set', host: 'locked-target.test', spaceId: 'sp-alpha' });
      await app.seen(`Boolean(document.querySelector('[data-k="settings-notice"]'))`, 'Settings Privacy Lock rule notice');
      const settingsProtNotice = await app.shell(`document.querySelector('[data-k="settings-notice"]')?.textContent ?? ''`);
      await app.command({ type: 'settings-close' });
      await waitFor(async () => (await app.state()).shell.settings === null, 5000, 'Settings closed');
      // Re-open locked-target.test picker and unlock Privacy Lock -> verify Bravo rule stayed intact (and unlock keeps picker open).
      await app.ctl('externalUrl', { url: hostUrl('locked-target.test', '/p1') });
      await app.seen(`Boolean(document.querySelector('[data-k="link-picker-unlock"]'))`, 'picker re-opened for unlock');
      await app.click('link-picker-unlock');
      await waitFor(async () => (await app.state()).shell.privacyLock === null, 5000, 'unlocked from picker');
      const afterUnlockHasBravo = await app.seen(`Boolean(document.querySelector('[data-k="link-picker-space-sp-bravo"]'))`, 'Bravo revealed after unlock');
      await app.click('link-picker-cancel');
      await waitFor(async () => (await app.state()).shell.linkPicker === null, 5000, 'picker closed');
      // After unlock, locked-target.test must still auto-route to Bravo (proving the hidden rule was never overwritten)!
      const postUnlockRoute = await app.ctl('externalUrl', { url: hostUrl('locked-target.test', '/p2') });
      await waitFor(async () => (await app.state()).activeSpace === 'sp-bravo', 5000, 'Bravo rule intact after unlock');
      check(
        'D36: Privacy Lock refuses overwriting hidden locked rules in picker and Settings without leaking Space names',
        pickerProtNotice.includes('Privacy Lock') &&
          !pickerProtNotice.includes('Bravo') &&
          settingsProtNotice.includes('Privacy Lock') &&
          !settingsProtNotice.includes('Bravo') &&
          postUnlockRoute?.action === 'open' &&
          postUnlockRoute?.spaceId === 'sp-bravo',
        { pickerProtNotice, settingsProtNotice, postUnlockRoute },
      );
      check('D36: Unlock Privacy Lock button inside Space Picker keeps picker open and reveals unlocked Spaces', Boolean(afterUnlockHasBravo), afterUnlockHasBravo);
    });

    // 8. Bounded external link queue cap (MAX_EXTERNAL_LINK_QUEUE = 50).
    await attempt('link-router: external link queue cap (50)', async () => {
      let accepted = 0;
      for (let i = 0; i < 50; i += 1) {
        const r = await app.ctl('externalUrl', { url: hostUrl('portal.test', `/p1?q=${i}`) });
        if (r?.action === 'pick') accepted += 1;
      }
      const overflow = await app.ctl('externalUrl', { url: hostUrl('portal.test', '/p1?q=overflow') });
      await app.seen(`document.querySelector('[data-k="link-picker-queue"]')?.textContent === '1 of 50 links'`, 'capped queue badge');
      const badge = await app.shell(`document.querySelector('[data-k="link-picker-queue"]')?.textContent ?? ''`);
      check(
        'D36: external link queue caps at 50 pending items and rejects overflow cleanly',
        accepted === 50 && overflow?.action === 'reject' && badge === '1 of 50 links',
        { accepted, overflow, badge },
      );
    });

    await app.quit();
    const errs = appLog().split('\n').filter((l) => /\[error\]/.test(l));
    check('D36: link-router E2E finishes with zero errors in bulkhead.log', errs.length === 0, errs);
  } finally {
    try {
      app.kill();
    } catch {}
  }
  return { dir: env.dir, output: () => app.output };
}
