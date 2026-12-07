// The agent bridge over CDP, on the fake engine: an agent's connection reaches its own pages
// and nothing else, a page that goes back is gone for whatever was on its way, and nothing an
// extension runs in a page is the agent's to touch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_LINKS, MAX_MESSAGE } from '../../src/agent/bridge.ts';
import { USER_IN_CONTROL } from '../../src/core/agent-policy.ts';
import { appItemId } from '../../src/browser/browser.ts';
import type { FakeView } from './fake-engine.ts';
import { agentConfig, bridgeHarness } from './agent-harness.ts';

const PSA = appItemId('sp-a', 'app-psa');
const RMM = appItemId('sp-a', 'app-rmm');

// Two tabs of yours in Contoso, one lent to each of two agents on this Mac, and one kept.
async function two() {
  const h = bridgeHarness();
  await h.start();
  const mine = await h.open('https://mine.contoso.test/');
  const forClaude = await h.open('https://claude.contoso.test/');
  const forCodex = await h.open('https://codex.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: forClaude, agent: 'ag-claude', mode: 'scripted' });
  await h.run({ type: 'warp', what: 'tab', id: forCodex, agent: 'ag-codex' });
  return { h, mine, forClaude, forCodex };
}

test('the browser a client sees has only its own agent\'s pages in it, under their real ids', async () => {
  const { h, mine, forClaude, forCodex } = await two();
  const claude = h.client('ag-claude');
  const codex = h.client('ag-codex');

  const version = await claude.send('Browser.getVersion');
  assert.deepEqual(version.result, { protocolVersion: '1.3', product: 'Bulkhead/0.1.0 Chrome/156.0.0.0', revision: '@bulkhead', userAgent: 'Mozilla/5.0 (test)', jsVersion: '15.6' });

  const mineId = h.viewOf(mine).targetId;
  const claudeId = h.viewOf(forClaude).targetId;
  const codexId = h.viewOf(forCodex).targetId;
  const seenBy = async (c: ReturnType<typeof h.client>): Promise<string[]> => ((await c.send('Target.getTargets')).result.targetInfos as { targetId: string }[]).map((t) => t.targetId);
  assert.deepEqual(await seenBy(claude), [claudeId]);
  assert.deepEqual(await seenBy(codex), [codexId]);
  assert.deepEqual(await h.bridge.list('ag-claude'), [{ id: claudeId, type: 'page', title: 'Title of https://claude.contoso.test/', url: 'https://claude.contoso.test/' }]);
  assert.deepEqual(await h.bridge.list('ag-atlas'), []);
  assert.deepEqual(await h.bridge.list('nobody'), []);
  // The page's id was read from the page, once, and is the one the client is given.
  await seenBy(claude);
  assert.equal(h.viewOf(forClaude).idReads, 1);

  // Your own tab, the other agent's tab, and an id that is nobody's: all the same answer.
  for (const targetId of [mineId, codexId, 'F'.repeat(32), '', 'browser', '__proto__']) {
    const out = await claude.send('Target.attachToTarget', { targetId, flatten: true });
    assert.deepEqual(out.error, { code: -32602, message: 'No target with given id found' }, targetId);
    assert.equal((await claude.send('Target.getTargetInfo', { targetId })).error?.message ?? 'browser', targetId === 'browser' ? 'browser' : 'No target with given id found');
    assert.equal((await claude.send('Target.closeTarget', { targetId })).error?.message, 'No target with given id found');
  }
  // Nothing was opened on any of them.
  assert.equal(h.viewOf(mine).channels.length, 0);
  assert.equal(h.viewOf(forCodex).channels.length, 0);
  assert.ok(h.activity.some((e) => e.what === 'refused' && e.agent === 'ag-claude' && e.detail === 'Target.attachToTarget: no such target' && e.item === null));

  // Its own: attached, and told so before the answer.
  const out = await claude.send('Target.attachToTarget', { targetId: claudeId, flatten: true });
  const attached = claude.events('Target.attachedToTarget')[0]!;
  assert.equal(attached.params.sessionId, out.result.sessionId);
  assert.deepEqual(
    { ...attached.params.targetInfo, browserContextId: undefined },
    { targetId: claudeId, type: 'page', title: 'Title of https://claude.contoso.test/', url: 'https://claude.contoso.test/', attached: true, canAccessOpener: false, browserContextId: undefined },
  );
  assert.equal(attached.params.waitingForDebugger, false);
  assert.ok(claude.got.indexOf(attached) < claude.got.indexOf(claude.got.find((m) => m.id === out.id)!));
  // A session of one agent's means nothing on another agent's connection.
  const stolen = await codex.send('Runtime.evaluate', { expression: 'document.cookie' }, out.result.sessionId);
  assert.deepEqual(stolen.error, { code: -32001, message: 'Session with given id not found.' });
  assert.deepEqual(h.viewOf(forClaude).channel?.methods().filter((m) => m === 'Runtime.evaluate'), []);
});

test('a client that asks to be told is told of what is lent while it is connected, and of nothing else', async () => {
  const h = bridgeHarness();
  await h.start();
  const a = await h.open('https://one.contoso.test/');
  const b = await h.open('https://two.contoso.test/');
  const c = await h.open('https://three.contoso.test/');
  const claude = h.client('ag-claude');
  await claude.send('Target.setDiscoverTargets', { discover: true });
  await claude.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  assert.deepEqual(claude.events(), []);

  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-codex' });
  await h.settle();
  assert.deepEqual(claude.events('Target.targetCreated').map((e) => e.params.targetInfo.targetId), [h.viewOf(a).targetId]);
  assert.deepEqual(claude.events('Target.attachedToTarget').map((e) => e.params.targetInfo.targetId), [h.viewOf(a).targetId]);
  // It goes somewhere: the client is told where, with what rides in the address taken out.
  await h.viewOf(a).load('https://one.contoso.test/cb?code=SECRET&state=1');
  await h.settle();
  const changed = claude.events('Target.targetInfoChanged').at(-1)!;
  assert.equal(changed.params.targetInfo.url, 'https://one.contoso.test/cb?code=REDACTED-BY-BULKHEAD&state=1');
  // It goes back: the session ends and the page is gone from the browser the client sees.
  await h.run({ type: 'return', id: a });
  assert.equal(claude.events('Target.detachedFromTarget').length, 1);
  assert.deepEqual(claude.events('Target.targetDestroyed').map((e) => e.params.targetId), [h.viewOf(a).targetId]);
  assert.deepEqual((await claude.send('Target.getTargets')).result.targetInfos, []);
  // Nothing about the other agent's tab, or yours, ever arrived.
  const all = JSON.stringify(claude.got);
  assert.equal(all.includes(h.viewOf(b).targetId) || all.includes(h.viewOf(c).targetId) || all.includes('two.contoso') || all.includes('three.contoso'), false);
});

test('every command goes through the policy for how the page was lent', async () => {
  const h = bridgeHarness();
  await h.start();
  const scripted = await h.open('https://scripted.contoso.test/');
  const readOnly = await h.open('https://look.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: scripted, agent: 'ag-claude', mode: 'scripted' });
  await h.run({ type: 'warp', what: 'tab', id: readOnly, agent: 'ag-codex', mode: 'read_only' });
  const claude = h.client('ag-claude');
  const codex = h.client('ag-codex');
  const s = await claude.attach(scripted);
  const r = await codex.attach(readOnly);
  const page = h.viewOf(scripted);
  const look = h.viewOf(readOnly);
  page.answers.set('Runtime.evaluate', () => ({ result: { type: 'number', value: 2 } }));

  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1 + 1' }, s)).result, { result: { type: 'number', value: 2 } });
  // Never, for anyone: cookies, other tabs, the browser itself.
  for (const [method, why] of [
    ['Network.getAllCookies', 'reading or changing cookies'],
    ['Storage.getCookies', 'reading or changing cookies and site data'],
    ['Target.createTarget', 'reaching other tabs'],
    ['Target.attachToTarget', 'reaching other tabs'],
    ['Browser.grantPermissions', 'browser-wide commands'],
    ['Fetch.enable', 'intercepting requests'],
    ['Page.setDownloadBehavior', 'changing where downloads go'],
  ] as const) {
    const out = await claude.send(method, {}, s);
    assert.equal(out.error?.code, -32000, method);
    assert.ok(out.error?.message.includes(why), `${method}: ${out.error?.message}`);
  }
  assert.deepEqual(page.channel!.methods(), ['Runtime.enable', 'Runtime.evaluate']);
  // Bringing a page to the front is the user's to do: answered as done, and nothing is sent.
  assert.deepEqual((await claude.send('Page.bringToFront', {}, s)).result, {});
  assert.equal(page.channel!.methods().includes('Page.bringToFront'), false);
  // So is being treated as the page in front, which the engine switches on itself: asking for it
  // changes nothing, and asking for it to stop doesn't stop it.
  assert.deepEqual((await claude.send('Emulation.setFocusEmulationEnabled', { enabled: false }, s)).result, {});
  assert.equal(page.channel!.methods().includes('Emulation.setFocusEmulationEnabled'), false);
  // And so is a file field's chooser, which the engine keeps off the screen while an agent
  // drives: an agent that asks for the panel back is told yes, and nothing is sent.
  assert.deepEqual((await claude.send('Page.setInterceptFileChooserDialog', { enabled: false }, s)).result, {});
  assert.equal(page.channel!.methods().includes('Page.setInterceptFileChooserDialog'), false);

  // Read-only looks, and that is all.
  assert.deepEqual((await codex.send('Page.captureScreenshot', {}, r)).result, {});
  assert.deepEqual((await codex.send('Accessibility.getFullAXTree', {}, r)).result, {});
  for (const method of ['Input.dispatchMouseEvent', 'Page.navigate', 'Runtime.evaluate', 'Runtime.enable', 'DOM.getDocument', 'DOM.getOuterHTML', 'Network.enable', 'Page.reload']) {
    const out = await codex.send(method, { url: 'https://look.contoso.test/x' }, r);
    assert.match(out.error?.message ?? '', /lent read-only|isn't available/, method);
  }
  assert.deepEqual(look.channel!.methods(), ['Page.captureScreenshot', 'Accessibility.getFullAXTree']);
  // What was done and what was refused are both in the log, without what a script said.
  assert.ok(h.activity.some((e) => e.what === 'command' && e.agent === 'ag-claude' && e.detail === 'Runtime.evaluate 1 + 1'));
  assert.ok(h.activity.some((e) => e.what === 'refused' && e.agent === 'ag-codex' && /^Input\.dispatchMouseEvent: .*read-only/.test(e.detail)));
  // Unknown browser-level commands get a plain no.
  assert.match((await claude.send('SystemInfo.getInfo')).error?.message ?? '', /isn't available to agents/);
});

test('return ends the session first; a command on its way is refused even when the page answers', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const claude = h.client('ag-claude');
  await claude.send('Target.setDiscoverTargets', { discover: true });
  const s = await claude.attach(b);
  const page = h.viewOf(b);
  const channel = page.channel!;
  // The page will answer with a secret, but only after it has gone back.
  let answer!: () => void;
  page.answers.set('Runtime.evaluate', () => new Promise<void>((r) => (answer = r)).then(() => ({ result: { type: 'string', value: 'session=SECRET' } })));
  const onItsWay = claude.post('Runtime.evaluate', { expression: 'document.cookie' }, s);
  await h.turn();
  assert.equal(channel.methods().at(-1), 'Runtime.evaluate');

  // What the client was sent, and how the page stood at each of those moments.
  const order: string[] = [];
  claude.watch.push((m) => m.method && order.push(`${m.method} shield=${page.shielded} guard=${page.guard ? 'on' : 'off'} channel=${channel.closed ? 'closed' : 'open'}`));
  await h.run({ type: 'return', id: b });
  // The session ended while the page was still shielded and guarded; then the channel closed;
  // only then was the page let go.
  assert.deepEqual(order, ['Target.detachedFromTarget shield=true guard=on channel=open', 'Target.targetDestroyed shield=true guard=on channel=closed']);
  assert.equal(channel.closed, true);
  assert.equal(page.shielded, false);
  // H4: scripted-mode page reloads while the site-fence guard remains active until fresh document commit.
  assert.equal(page.reloads, 1);
  assert.ok(page.guard, 'site-fence guard stays active during scripted reload');
  page.emit('navigated', page.nav(), true);
  assert.equal(page.guard, null);

  // The page answers now. The agent gets a refusal, not the answer.
  answer();
  const late = await claude.reply(onItsWay);
  assert.equal(late.result, undefined);
  assert.deepEqual(late.error, { code: -32000, message: 'Bulkhead: this tab is no longer lent to this agent.' });
  assert.equal(JSON.stringify(claude.got).includes('SECRET'), false);
  // The old session is nothing, the page isn't in the list, and it can't be attached to again.
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1' }, s)).error, { code: -32001, message: 'Session with given id not found.' });
  assert.deepEqual((await claude.send('Target.getTargets')).result.targetInfos, []);
  assert.equal((await claude.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })).error?.message, 'No target with given id found');
  assert.equal(page.channels.length, 1);
});

test('an answer that was already on its way back is dropped when the page is returned meanwhile', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  const page = h.viewOf(b);
  // The page answers at once, but the return lands before the bridge has passed the answer on.
  page.answers.set('Runtime.evaluate', () => {
    void h.browser.dispatch({ type: 'return', id: b });
    return { result: { type: 'string', value: 'SECRET' } };
  });
  const out = await claude.send('Runtime.evaluate', { expression: 'x' }, s);
  assert.equal(out.error?.message, 'Bulkhead: this tab is no longer lent to this agent.');
  assert.equal(JSON.stringify(claude.got).includes('SECRET'), false);
});

test('an answer the engine hands over after the page went back is not passed on either', async () => {
  // The engine may finish a command it had already answered when its channel closes. Whatever
  // it hands over then, the page is asked about again before the agent gets anything.
  for (const how of ['return', 'kill', 'take-back-all'] as const) {
    const h = bridgeHarness();
    await h.start();
    const b = await h.open('https://two.contoso.test/');
    await h.open('https://mine.contoso.test/');
    await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
    const claude = h.client('ag-claude');
    const s = await claude.attach(b);
    const page = h.viewOf(b);
    page.lateAnswers = true;
    let answer!: () => void;
    page.answers.set('Page.captureScreenshot', () => new Promise<void>((r) => (answer = r)).then(() => ({ data: 'SECRETPIXELS' })));
    const onItsWay = claude.post('Page.captureScreenshot', {}, s);
    await h.turn();
    if (how === 'return') await h.run({ type: 'return', id: b });
    else if (how === 'kill') h.browser.killSwitch();
    else h.browser.returnAll({ agent: 'ag-claude' }, 'test');
    answer();
    await h.settle();
    await h.turn();
    // The kill switch ended the connection, so nothing more is sent at all; otherwise a refusal.
    const late = claude.got.find((m) => m.id === onItsWay);
    if (how === 'kill') assert.equal(late, undefined);
    else assert.deepEqual(late?.error, { code: -32000, message: 'Bulkhead: this tab is no longer lent to this agent.' });
    assert.equal(JSON.stringify(claude.got).includes('SECRETPIXELS'), false, how);
  }
});

test('the kill switch ends every connection of every agent at once', async () => {
  const { h, forClaude, forCodex } = await two();
  const claude = h.client('ag-claude');
  const codex = h.client('ag-codex');
  await claude.attach(forClaude);
  await codex.attach(forCodex);
  const channels = [h.viewOf(forClaude).channel!, h.viewOf(forCodex).channel!];
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-claude')?.links, 1);

  h.browser.killSwitch();
  assert.deepEqual([claude.closedFor(), codex.closedFor()], ['the kill switch', 'the kill switch']);
  assert.deepEqual(channels.map((c) => c.closed), [true, true]);
  assert.deepEqual([h.bridge.linkCount('ag-claude'), h.bridge.linkCount('ag-codex')], [0, 0]);
  assert.equal(h.browser.agentList().find((a) => a.id === 'ag-claude')?.links, 0);
  // What the dead connection still sends goes nowhere.
  claude.raw(JSON.stringify({ id: 99, method: 'Target.getTargets' }));
  await h.settle();
  assert.equal(claude.got.some((m) => m.id === 99), false);
  // M-8: kill switch latches MCP off until explicitly re-enabled.
  assert.equal(h.browser.isKillLatched(), true);
  assert.equal(h.browser.mcp().on, false);
  h.browser.setMcp(true);
  // Once MCP is explicitly turned back on, an agent may connect again and sees nothing lent.
  const again = h.client('ag-claude');
  assert.deepEqual((await again.send('Target.getTargets')).result.targetInfos, []);
});

test('while you drive (interactive): the agent can look, cannot act, hears zero page events, and resumes on hand back', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'interactive' });
  const page = h.viewOf(b);
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);

  await h.run({ type: 'take-control', id: b });
  for (const method of ['Input.dispatchMouseEvent', 'Input.insertText', 'Page.navigate', 'Page.reload']) {
    const out = await claude.send(method, { url: 'https://two.contoso.test/x' }, s);
    assert.ok(out.error?.message.includes(USER_IN_CONTROL), method);
  }
  assert.equal(page.channel!.methods().some((m) => /^(Input|Page\.navigate|Page\.reload)/.test(m)), false);
  // Looking via screenshot still works on an interactive grant (no scripts were ever planted).
  assert.deepEqual((await claude.send('Page.captureScreenshot', {}, s)).result, {});
  // H5 strict allowlist: ALL page-content events (DOM, Page, CSS, Console, Runtime, Network, Log) are suppressed while controller === "user".
  page.channel!.event('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'MFA=994821' }] });
  page.channel!.event('Network.requestWillBeSent', { requestId: 'r1', request: { url: 'https://two.contoso.test/login', postData: 'pw=hunter2' } });
  page.channel!.event('Log.entryAdded', { entry: { text: 'secret-log' } });
  page.channel!.event('DOM.attributeModified', { nodeId: 1, name: 'data-leak', value: 'QA_LEAK_ATTR' });
  page.channel!.event('Page.navigatedWithinDocument', { frameId: page.targetId, url: 'https://two.contoso.test/#QA_LEAK_HASH' });
  page.channel!.event('CSS.styleSheetAdded', { header: { styleSheetId: 's1' } });
  page.channel!.event('Console.messageAdded', { message: { text: 'QA_LEAK_CONSOLE' } });
  assert.equal(claude.events('Runtime.consoleAPICalled').length, 0);
  assert.equal(claude.events('Network.requestWillBeSent').length, 0);
  assert.equal(claude.events('Log.entryAdded').length, 0);
  assert.equal(claude.events('DOM.attributeModified').length, 0);
  assert.equal(claude.events('Page.navigatedWithinDocument').length, 0);
  assert.equal(claude.events('CSS.styleSheetAdded').length, 0);
  assert.equal(claude.events('Console.messageAdded').length, 0);

  // Handed back: it acts again.
  await h.run({ type: 'hand-back', id: b });
  assert.deepEqual((await claude.send('Input.insertText', { text: 'hunter2' }, s)).result, {});
  // What was typed is never in the log.
  assert.equal(JSON.stringify(h.activity).includes('hunter2'), false);
  assert.ok(h.activity.some((e) => e.detail === 'Input.insertText (7 characters)'));
});

test('H5: Take Control on a scripted page detaches CDP, reloads under the site fence, blocks re-attach until Hand Back', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const page = h.viewOf(b);
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  const firstChannel = page.channel!;
  const reloadsBefore = page.reloads;

  await h.run({ type: 'take-control', id: b });
  // CDP session detached & debugger channel closed (wiping addScriptToEvaluateOnNewDocument + bindings),
  // page reloaded while site-fence guard remains active.
  assert.equal(firstChannel.closed, true);
  assert.equal(page.reloads, reloadsBefore + 1);
  assert.equal(page.forceReloads, 1);
  // Fail-closed: shield stays active until the forced reload commits a fresh document.
  assert.equal(page.shielded, true);
  page.emit('navigated', page.nav(), true);
  assert.equal(page.shielded, false);
  assert.deepEqual(page.guard, { sites: ['contoso.test'] });
  assert.ok(claude.events('Target.detachedFromTarget').some((e) => e.params.sessionId === s));

  // Old session is dead and re-attaching while user drives is refused as USER_IN_CONTROL.
  assert.match((await claude.send('Runtime.evaluate', { expression: '1' }, s)).error?.message ?? '', /Session with given id not found/);
  const reattachBlocked = await claude.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  assert.ok(reattachBlocked.error?.message.includes(USER_IN_CONTROL), reattachBlocked.error?.message);

  // After Hand Back, the scripted agent cleanly re-attaches on a fresh channel and resumes.
  await h.run({ type: 'hand-back', id: b });
  const s2 = await claude.attach(b);
  assert.notEqual(s2, s);
  assert.notEqual(page.channel, firstChannel);
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1' }, s2)).result, {});
});

test('H4/H5: scripted Take Control and Return never fail open on blob: or non-http(s) URLs', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/app');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const page = h.viewOf(b);
  const claude = h.client('ag-claude');
  await claude.attach(b);
  // Simulate the view being on a blob: URL before Take Control.
  page.emit('navigated', { url: 'blob:https://two.contoso.test/fake-login', canGoBack: true, canGoForward: false }, true);
  await h.run({ type: 'take-control', id: b });
  // Must force-load back to last committed http(s) URL (never skip reset or drop shield fail-open!).
  assert.deepEqual(page.forceLoads, ['https://two.contoso.test/app']);
  assert.equal(page.url(), 'https://two.contoso.test/app');

  // Hand back, put on blob: again, and test Return (H4): must also force-load back to last http(s) URL under guard!
  await h.run({ type: 'hand-back', id: b });
  page.emit('navigated', { url: 'blob:https://two.contoso.test/fake-return', canGoBack: true, canGoForward: false }, true);
  await h.run({ type: 'return', id: b });
  assert.deepEqual(page.forceLoads, ['https://two.contoso.test/app', 'https://two.contoso.test/app']);
  assert.equal(page.url(), 'https://two.contoso.test/app');
});

test('a lent page goes only where it was lent for, and its history elsewhere is not the agent\'s to read', async () => {
  const h = bridgeHarness();
  await h.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  const b = await h.open('https://portal.fabrikam.test/users');
  await h.open('https://mine.fabrikam.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const page = h.viewOf(b);
  page.answers.set('Page.getNavigationHistory', () => ({
    currentIndex: 1,
    entries: [
      { id: 1, url: 'https://bank.example/account?id=7', userTypedURL: 'https://bank.example/account?id=7', title: 'My bank' },
      { id: 2, url: 'https://portal.fabrikam.test/users', userTypedURL: 'https://portal.fabrikam.test/users', title: 'Users' },
    ],
  }));
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);

  for (const url of ['https://evil.test/', 'https://fabrikam.test.evil.test/', 'file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,hi', '', 7]) {
    const out = await claude.send('Page.navigate', { url }, s);
    assert.equal(out.error?.code, -32000, String(url));
    assert.match(out.error?.message ?? '', /^Bulkhead: /, String(url));
  }
  assert.equal(page.channel!.methods().includes('Page.navigate'), false);
  assert.deepEqual((await claude.send('Page.navigate', { url: 'https://docs.fabrikam.test/' }, s)).result, {});

  const history = (await claude.send('Page.getNavigationHistory', {}, s)).result;
  assert.deepEqual(history.entries, [
    { id: 1, url: 'about:blank', userTypedURL: 'about:blank', title: '' },
    { id: 2, url: 'https://portal.fabrikam.test/users', userTypedURL: 'https://portal.fabrikam.test/users', title: 'Users' },
  ]);
  // Going back to what was there before it was lent is going somewhere else.
  const back = await claude.send('Page.navigateToHistoryEntry', { entryId: 1 }, s);
  assert.equal(back.error?.message, 'Bulkhead: that history entry is outside the sites this tab is lent for.');
  assert.equal(page.channel!.methods().includes('Page.navigateToHistoryEntry'), false);
  // Neither the history nor the refusal said where the tab had been. (The activity log, which is
  // the user's, doesn't name it either.)
  assert.equal(JSON.stringify(claude.got).includes('bank.example'), false);
  assert.equal(JSON.stringify(h.activity).includes('bank.example'), false);
  assert.deepEqual((await claude.send('Page.navigateToHistoryEntry', { entryId: 2 }, s)).result, {});
});

test('scripts an extension runs in the page are not the agent\'s to see, name or guess', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const page = h.viewOf(b);
  const main = { id: 1, origin: 'https://two.contoso.test', name: '', uniqueId: 'u-1', auxData: { isDefault: true, type: 'default', frameId: page.targetId } };
  const vault = { id: 2, origin: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa', name: '1Password', uniqueId: 'u-2', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } };
  // An extension whose world claims the page's own origin is still not the page's own.
  const sly = { id: 3, origin: 'https://two.contoso.test', name: 'Helper', uniqueId: 'u-3', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } };
  page.answers.set('Runtime.enable', () => {
    for (const context of [main, vault, sly]) page.channel!.event('Runtime.executionContextCreated', { context });
    return {};
  });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  // The bridge switched Runtime on itself, before the client could name anything.
  assert.deepEqual(page.channel!.methods(), ['Runtime.enable']);
  assert.deepEqual(claude.events('Runtime.executionContextCreated'), []);
  await claude.send('Runtime.enable', {}, s);
  assert.deepEqual(claude.events('Runtime.executionContextCreated').map((e) => e.params.context.id), [1]);
  // Asked for again, it isn't sent to the page again.
  assert.deepEqual(page.channel!.methods(), ['Runtime.enable']);

  const refusedAll = async (method: string, params: Record<string, unknown>): Promise<void> => {
    const out = await claude.send(method, params, s);
    assert.equal(out.error?.message, "Bulkhead: that isn't one of this page's own script contexts.", `${method} ${JSON.stringify(params)}`);
  };
  // By number, by unique id, by a number never announced, by an object that lives there.
  await refusedAll('Runtime.evaluate', { expression: 'vault', contextId: 2 });
  await refusedAll('Runtime.evaluate', { expression: 'vault', contextId: 3 });
  await refusedAll('Runtime.evaluate', { expression: 'vault', contextId: 99 });
  await refusedAll('Runtime.evaluate', { expression: 'vault', contextId: '2' });
  await refusedAll('Runtime.evaluate', { expression: 'vault', uniqueContextId: 'u-2' });
  await refusedAll('Runtime.evaluate', { expression: 'vault', uniqueContextId: 'u-99' });
  await refusedAll('Runtime.callFunctionOn', { functionDeclaration: 'function(){}', executionContextId: 2 });
  await refusedAll('Runtime.callFunctionOn', { functionDeclaration: 'function(){}', objectId: '-6923829563917713522.2.1' });
  await refusedAll('Runtime.callFunctionOn', { functionDeclaration: 'function(){}', objectId: '1.1.1', arguments: [{ objectId: '1.2.9' }] });
  await refusedAll('Runtime.getProperties', { objectId: 'not-an-object-id' });
  await refusedAll('Runtime.getProperties', { objectId: '1.2' });
  await refusedAll('DOM.resolveNode', { backendNodeId: 5, executionContextId: 2 });
  await refusedAll('Runtime.addBinding', { name: 'leak', executionContextName: '1Password' });
  await refusedAll('Runtime.globalLexicalScopeNames', { executionContextId: 3 });
  assert.deepEqual(page.channel!.methods(), ['Runtime.enable']);
  // Its own page's world, and objects in it, are its to use. A value of its own may have any keys.
  for (const params of [{ expression: '1', contextId: 1 }, { expression: '1', uniqueContextId: 'u-1' }, { expression: '1' }]) assert.deepEqual((await claude.send('Runtime.evaluate', params, s)).result, {});
  assert.deepEqual((await claude.send('Runtime.callFunctionOn', { functionDeclaration: 'function(){}', objectId: '-6923829563917713522.1.4', arguments: [{ value: { objectId: 'just data', contextId: 2 } }] }, s)).result, {});

  // What those scripts say, throw and ask for never reaches the agent.
  const before = claude.got.length;
  page.channel!.event('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'vault unlocked: hunter2' }], executionContextId: 2 });
  page.channel!.event('Runtime.exceptionThrown', { exceptionDetails: { text: 'secret', executionContextId: 3 } });
  page.channel!.event('Runtime.bindingCalled', { name: 'x', payload: 'secret', executionContextId: 2 });
  page.channel!.event('Runtime.executionContextDestroyed', { executionContextId: 2 });
  page.channel!.event('Log.entryAdded', { entry: { source: 'javascript', text: 'secret', url: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/content.js' } });
  page.channel!.event('Network.requestWillBeSent', { requestId: '1', request: { url: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/menu.html', headers: {} } });
  assert.equal(claude.got.length, before);
  page.channel!.event('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'hello' }], executionContextId: 1 });
  assert.equal(claude.events('Runtime.consoleAPICalled').at(-1)?.params.args[0].value, 'hello');

  // A world the agent names is made under a name of this session's own, so that it can never
  // be an extension's world, whatever the agent calls it and whichever comes first.
  page.answers.set('Page.createIsolatedWorld', () => ({ executionContextId: 8 }));
  assert.deepEqual((await claude.send('Page.createIsolatedWorld', { frameId: page.targetId, worldName: '__playwright_utility_world__', grantUniveralAccess: true }, s)).result, { executionContextId: 8 });
  const real = String(page.channel!.sent.at(-1)?.params.worldName);
  const prefix = real.slice(0, -'__playwright_utility_world__'.length);
  assert.match(prefix, /^bh-[0-9a-f]{24}:$/);
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1', contextId: 8 }, s)).result, {});
  // The page announces it under the real name; the client hears the name it gave.
  page.channel!.event('Runtime.executionContextCreated', { context: { id: 9, origin: '', name: real, uniqueId: 'u-9', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } } });
  assert.deepEqual(claude.events('Runtime.executionContextCreated').at(-1)?.params.context, { id: 9, origin: '', name: '__playwright_utility_world__', uniqueId: 'u-9', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } });
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1', contextId: 9 }, s)).result, {});
  assert.equal(JSON.stringify(claude.got).includes(prefix), false);
  // A script for every new document, in a world of its own: the same.
  assert.ok((await claude.send('Page.addScriptToEvaluateOnNewDocument', { source: '1', worldName: 'mine' }, s)).result);
  assert.equal(page.channel!.sent.at(-1)?.params.worldName, `${prefix}mine`);
  assert.equal(page.channel!.sent.at(-1)?.params.source, '1');
  // In the page's own world it is passed on as it is.
  await claude.send('Page.addScriptToEvaluateOnNewDocument', { source: '2' }, s);
  assert.equal('worldName' in page.channel!.sent.at(-1)!.params, false);

  // The agent calls its world what an extension calls its own, first. The extension's world,
  // announced afterwards under that very name, is still not the agent's.
  page.answers.set('Page.createIsolatedWorld', () => ({ executionContextId: 20 }));
  assert.deepEqual((await claude.send('Page.createIsolatedWorld', { frameId: page.targetId, worldName: 'Bitwarden' }, s)).result, { executionContextId: 20 });
  assert.equal(page.channel!.sent.at(-1)?.params.worldName, `${prefix}Bitwarden`);
  const count = claude.events('Runtime.executionContextCreated').length;
  page.channel!.event('Runtime.executionContextCreated', { context: { id: 21, origin: 'https://two.contoso.test', name: 'Bitwarden', uniqueId: 'u-21', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } } });
  page.channel!.event('Runtime.executionContextCreated', { context: { id: 22, origin: '', name: '__playwright_utility_world__', uniqueId: 'u-22', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } } });
  // Nor is a world that carries another session's prefix, or the prefix somewhere but the start.
  page.channel!.event('Runtime.executionContextCreated', { context: { id: 23, origin: '', name: `bh-${'0'.repeat(24)}:mine`, uniqueId: 'u-23', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } } });
  page.channel!.event('Runtime.executionContextCreated', { context: { id: 24, origin: '', name: `x${real}`, uniqueId: 'u-24', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } } });
  assert.equal(claude.events('Runtime.executionContextCreated').length, count);
  for (const contextId of [21, 22, 23, 24]) await refusedAll('Runtime.evaluate', { expression: 'vault', contextId });
  await refusedAll('Runtime.evaluate', { expression: 'vault', uniqueContextId: 'u-21' });
  // A world of the agent's own in a frame it has never heard of, or may not see, is not one.
  page.channel!.event('Runtime.executionContextCreated', { context: { id: 25, origin: '', name: real, uniqueId: 'u-25', auxData: { isDefault: false, type: 'isolated', frameId: 'UNKNOWN-FRAME' } } });
  await refusedAll('Runtime.evaluate', { expression: '1', contextId: 25 });
  for (const frameId of ['UNKNOWN-FRAME', '', undefined, 7]) assert.match((await claude.send('Page.createIsolatedWorld', { frameId, worldName: 'mine' }, s)).error?.message ?? '', /that frame isn't part of what this tab is lent for/, String(frameId));
  // World names: text, of a sensible length, and only so many of them.
  for (const worldName of [7, {}, 'x'.repeat(201)]) assert.match((await claude.send('Page.addScriptToEvaluateOnNewDocument', { source: '1', worldName }, s)).error?.message ?? '', /world name can't be used/);
  for (let i = 0; i < 13; i++) assert.ok((await claude.send('Page.addScriptToEvaluateOnNewDocument', { source: '1', worldName: `w${i}` }, s)).result, `w${i}`);
  assert.match((await claude.send('Page.addScriptToEvaluateOnNewDocument', { source: '1', worldName: 'one too many' }, s)).error?.message ?? '', /world name can't be used/);
  assert.ok((await claude.send('Page.addScriptToEvaluateOnNewDocument', { source: '1', worldName: 'w3' }, s)).result);

  // A binding in one of its own worlds goes there by that world's real name; in a world that
  // isn't one of its own, nowhere.
  assert.deepEqual((await claude.send('Runtime.addBinding', { name: 'mine', executionContextName: '__playwright_utility_world__' }, s)).result, {});
  assert.deepEqual(page.channel!.sent.at(-1)?.params, { name: 'mine', executionContextName: real });
  await refusedAll('Runtime.addBinding', { name: 'mine', executionContextName: real });
  await refusedAll('Runtime.addBinding', { name: 'mine', executionContextName: 'Helper' });
  // After a navigation every context is new: the old numbers mean nothing.
  page.channel!.event('Runtime.executionContextsCleared', {});
  await refusedAll('Runtime.evaluate', { expression: '1', contextId: 1 });
  await refusedAll('Runtime.evaluate', { expression: '1', contextId: 9 });
});

test('a binding added everywhere goes into the contexts the agent may see, and into no other', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const page = h.viewOf(b);
  const frameId = page.targetId;
  page.answers.set('Runtime.enable', () => {
    page.channel!.event('Runtime.executionContextCreated', { context: { id: 1, origin: 'https://two.contoso.test', name: '', uniqueId: 'u-1', auxData: { isDefault: true, type: 'default', frameId } } });
    page.channel!.event('Runtime.executionContextCreated', { context: { id: 2, origin: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa', name: '1Password', uniqueId: 'u-2', auxData: { isDefault: false, type: 'isolated', frameId } } });
    return {};
  });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  const channel = page.channel!;
  // As Playwright does when it attaches: one binding, nowhere in particular.
  assert.deepEqual((await claude.send('Runtime.addBinding', { name: '__playwright__binding__' }, s)).result, {});
  const bound = (): unknown[] => channel.sent.filter((c) => c.method === 'Runtime.addBinding').map((c) => c.params);
  // The page was never asked to put it everywhere: only into the page's own world, by number.
  assert.deepEqual(bound(), [{ name: '__playwright__binding__', executionContextId: 1 }]);
  // A new document: its own world gets the binding as it appears, and the extension's doesn't.
  channel.event('Runtime.executionContextsCleared', {});
  channel.event('Runtime.executionContextCreated', { context: { id: 5, origin: 'https://two.contoso.test', name: '', uniqueId: 'u-5', auxData: { isDefault: true, type: 'default', frameId } } });
  channel.event('Runtime.executionContextCreated', { context: { id: 6, origin: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa', name: '1Password', uniqueId: 'u-6', auxData: { isDefault: false, type: 'isolated', frameId } } });
  channel.event('Runtime.executionContextCreated', { context: { id: 7, origin: 'https://two.contoso.test', name: '__playwright__binding__', uniqueId: 'u-7', auxData: { isDefault: false, type: 'isolated', frameId } } });
  assert.deepEqual(bound().slice(1), [{ name: '__playwright__binding__', executionContextId: 5 }]);
  // What the binding is called with reaches the agent from its own contexts only.
  await claude.send('Runtime.enable', {}, s);
  channel.event('Runtime.bindingCalled', { name: '__playwright__binding__', payload: 'from the page', executionContextId: 5 });
  channel.event('Runtime.bindingCalled', { name: '__playwright__binding__', payload: 'vault=hunter2', executionContextId: 6 });
  assert.deepEqual(claude.events('Runtime.bindingCalled').map((e) => e.params.payload), ['from the page']);
  // Taken away again: later contexts don't get it. And there are only so many.
  await claude.send('Runtime.removeBinding', { name: '__playwright__binding__' }, s);
  channel.event('Runtime.executionContextCreated', { context: { id: 8, origin: 'https://two.contoso.test', name: '', uniqueId: 'u-8', auxData: { isDefault: true, type: 'default', frameId: 'F2' } } });
  assert.equal(bound().length, 2);
  for (const name of ['', 7, undefined, 'x'.repeat(201)]) assert.equal((await claude.send('Runtime.addBinding', { name }, s)).error?.code, -32602, String(name));
  for (let i = 0; i < 32; i++) assert.deepEqual((await claude.send('Runtime.addBinding', { name: `b${i}` }, s)).result, {});
  assert.match((await claude.send('Runtime.addBinding', { name: 'one too many' }, s)).error?.message ?? '', /as many bindings as it may/);
  // By number: only into a context of its own.
  assert.match((await claude.send('Runtime.addBinding', { name: 'x', executionContextId: 6 }, s)).error?.message ?? '', /script contexts/);
  assert.deepEqual((await claude.send('Runtime.addBinding', { name: 'x', executionContextId: 5 }, s)).result, {});
  assert.ok(h.activity.some((e) => e.what === 'command' && e.detail === 'Runtime.addBinding __playwright__binding__'));
});

test('a command with more in it than can be looked through is refused, not passed on unlooked-at', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const page = h.viewOf(b);
  page.answers.set('Runtime.enable', () => {
    page.channel!.event('Runtime.executionContextCreated', { context: { id: 1, origin: 'https://two.contoso.test', name: '', uniqueId: 'u-1', auxData: { isDefault: true, type: 'default', frameId: page.targetId } } });
    page.channel!.event('Runtime.executionContextCreated', { context: { id: 2, origin: 'chrome-extension://x', name: 'Vault', uniqueId: 'u-2', auxData: { isDefault: false, type: 'isolated', frameId: page.targetId } } });
    return {};
  });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  const sentBefore = page.channel!.sent.length;
  const refused = async (params: Record<string, unknown>): Promise<void> => {
    const out = await claude.send('Runtime.callFunctionOn', params, s);
    assert.equal(out.error?.message, "Bulkhead: that isn't one of this page's own script contexts.");
  };
  // An object of the extension's, put after a great many arguments of the agent's own, as an
  // argument and as the thing the function is called on.
  const filler = Array.from({ length: 30_000 }, () => ({ objectId: '1.1.1' }));
  await refused({ functionDeclaration: 'function(){}', objectId: '1.1.1', arguments: [...filler, { objectId: '1.2.5' }] });
  await refused({ arguments: filler, functionDeclaration: 'function(){ return this }', objectId: '1.2.5' });
  // Under a great many layers.
  let deep: unknown = { objectId: '1.2.5' };
  for (let i = 0; i < 40; i++) deep = { wrapped: [deep] };
  await refused({ functionDeclaration: 'function(){}', objectId: '1.1.1', extra: deep });
  // Under names nobody listed, in any spelling.
  for (const key of ['errorObjectId', 'someFutureObjectId', 'OBJECTID', 'heapObjectId']) await refused({ functionDeclaration: 'function(){}', objectId: '1.1.1', [key]: '1.2.5' });
  for (const key of ['someFutureContextId', 'ExecutionContextID', 'browserContextId']) await refused({ functionDeclaration: 'function(){}', [key]: 2 });
  assert.equal(page.channel!.sent.length, sentBefore);
  // A great deal of the agent's own data is its own business: it is not looked through at all.
  const big = { value: Array.from({ length: 50_000 }, (_, i) => ({ objectId: 'not an id', i })) };
  assert.deepEqual((await claude.send('Runtime.callFunctionOn', { functionDeclaration: 'function(){}', objectId: '1.1.1', arguments: [big] }, s)).result, {});
  // And plain values don't count against it.
  assert.deepEqual((await claude.send('Network.setBlockedURLs', { urls: Array.from({ length: 30_000 }, (_, i) => `https://ads${i}.test/*`) }, s)).result, {});
});

test('an agent that may not run scripts has no script context at all', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'interactive' });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  const page = h.viewOf(b);
  // Nothing was switched on for it, and nothing that names an object gets through.
  assert.deepEqual(page.channel!.methods(), []);
  assert.match((await claude.send('DOM.getBoxModel', { objectId: '1.1.1' }, s)).error?.message ?? '', /script contexts/);
  assert.match((await claude.send('DOM.focus', { objectId: '1.1.1' }, s)).error?.message ?? '', /script contexts/);
  assert.deepEqual((await claude.send('DOM.getBoxModel', { backendNodeId: 12 }, s)).result, {});
  assert.deepEqual((await claude.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 2 }, s)).result, {});
  // Events of what it can't switch on never arrive, whatever the page sends.
  const before = claude.got.length;
  page.channel!.event('Runtime.consoleAPICalled', { type: 'log', args: [], executionContextId: 1 });
  page.channel!.event('Network.requestWillBeSent', { requestId: '1', request: { url: 'https://two.contoso.test/api', headers: { Authorization: 'Bearer x' } } });
  page.channel!.event('DOM.documentUpdated', {});
  assert.equal(claude.got.length, before);
  page.channel!.event('Page.frameNavigated', { frame: { id: 'f', url: 'https://two.contoso.test/cb?code=SECRET' } });
  assert.equal(claude.events('Page.frameNavigated')[0]?.params.frame.url, 'https://two.contoso.test/cb?code=REDACTED-BY-BULKHEAD');
});

test('under a page: its own frames and workers, and never a frame an extension put there', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  const page = h.viewOf(b);
  const channel = page.channel!;

  await claude.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false, filter: [{ type: 'service_worker', exclude: false }] }, s);
  // Whatever the client asked for, the page is asked for its frames and workers only, flat.
  assert.deepEqual(channel.sent.at(-1)?.params, { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe', exclude: false }, { type: 'worker', exclude: false }, { exclude: true }] });

  const child = (sessionId: string, type: string, url: string, waiting = true) => channel.event('Target.attachedToTarget', { sessionId, targetInfo: { targetId: `T-${sessionId}`, type, url }, waitingForDebugger: waiting });
  child('FRAME', 'iframe', 'https://login.contoso.test/embed?code=SECRET');
  child('VAULT', 'iframe', 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline/menu.html');
  child('SW', 'service_worker', 'https://two.contoso.test/sw.js', false);
  child('SHARED', 'shared_worker', 'https://two.contoso.test/shared.js', false);
  child('PAGE', 'page', 'https://other.test/', false);
  await h.settle();

  // The page's own frame is announced, on the page's session, with its address cleaned.
  const announced = claude.events('Target.attachedToTarget').filter((e) => e.sessionId === s);
  assert.deepEqual(announced.map((e) => [e.params.sessionId, e.params.targetInfo.url]), [['FRAME', 'https://login.contoso.test/embed?code=REDACTED-BY-BULKHEAD']]);
  // The rest are let go of, running: the one that was waiting is told to carry on first.
  const dismissed = channel.sent.filter((c) => c.method === 'Target.detachFromTarget').map((c) => c.params.sessionId);
  assert.deepEqual(dismissed, ['VAULT', 'SW', 'SHARED', 'PAGE']);
  assert.deepEqual(channel.sent.filter((c) => c.method === 'Runtime.runIfWaitingForDebugger').map((c) => c.session), ['VAULT']);
  // The frame's scripts were learned before the client heard of it.
  assert.ok(channel.sent.some((c) => c.method === 'Runtime.enable' && c.session === 'FRAME'));

  // Commands for the frame go to the frame, through the same policy.
  page.answers.set('Runtime.evaluate', (_p, session) => ({ result: { type: 'string', value: `in ${session}` } }));
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1' }, 'FRAME')).result, { result: { type: 'string', value: 'in FRAME' } });
  assert.match((await claude.send('Network.getAllCookies', {}, 'FRAME')).error?.message ?? '', /cookies/);
  // The others are not sessions, whatever name is used.
  for (const sid of ['VAULT', 'SW', 'SHARED', 'PAGE', 'T-VAULT', 'constructor']) assert.deepEqual((await claude.send('Runtime.evaluate', { expression: 'document.body.innerText' }, sid)).error, { code: -32001, message: 'Session with given id not found.' }, sid);
  // And nothing they say is passed on.
  const before = claude.got.length;
  channel.event('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'hunter2' }] }, 'VAULT');
  channel.event('Page.frameNavigated', { frame: { id: 'x', url: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline/menu.html' } }, 'VAULT');
  channel.event('Target.attachedToTarget', { sessionId: 'NESTED', targetInfo: { targetId: 'T-N', type: 'iframe', url: 'https://x.test/' }, waitingForDebugger: false }, 'VAULT');
  assert.equal(claude.got.length, before);

  // The frame goes to an extension's page: the agent loses it there and then.
  channel.event('Target.targetInfoChanged', { targetInfo: { targetId: 'T-FRAME', type: 'iframe', url: 'chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline/menu.html' } });
  assert.deepEqual(claude.events('Target.detachedFromTarget').at(-1)?.params, { sessionId: 'FRAME', targetId: 'T-FRAME' });
  assert.equal(channel.sent.at(-1)?.method, 'Target.detachFromTarget');
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1' }, 'FRAME')).error, { code: -32001, message: 'Session with given id not found.' });
  assert.equal(JSON.stringify(claude.got).includes('chrome-extension'), false);
  assert.equal(JSON.stringify(claude.got).includes('hunter2'), false);
});

test('a frame from a site the page is not lent for is not part of what was lent, even if it was there already', async () => {
  const h = bridgeHarness();
  await h.start();
  await h.run({ type: 'select-space', id: 'sp-b' });
  const b = await h.open('https://portal.fabrikam.test/');
  await h.open('https://mine.fabrikam.test/');
  // Fabrikam lends for fabrikam.test only. The page already holds a sign-in provider's frame.
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const page = h.viewOf(b);
  const frameId = page.targetId;
  page.answers.set('Runtime.enable', () => {
    page.channel!.event('Runtime.executionContextCreated', { context: { id: 1, origin: 'https://portal.fabrikam.test', name: '', uniqueId: 'u-1', auxData: { isDefault: true, type: 'default', frameId } } });
    page.channel!.event('Runtime.executionContextCreated', { context: { id: 2, origin: 'https://login.idp.test', name: '', uniqueId: 'u-2', auxData: { isDefault: true, type: 'default', frameId: 'IDP' } } });
    page.channel!.event('Runtime.executionContextCreated', { context: { id: 3, origin: 'https://embed.fabrikam.test', name: '', uniqueId: 'u-3', auxData: { isDefault: true, type: 'default', frameId: 'EMBED' } } });
    return {};
  });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  await claude.send('Runtime.enable', {}, s);
  // The page's own world and its own site's frame; not the provider's.
  assert.deepEqual(claude.events('Runtime.executionContextCreated').map((e) => e.params.context.id), [1, 3]);
  assert.match((await claude.send('Runtime.evaluate', { expression: 'localStorage.token', contextId: 2 }, s)).error?.message ?? '', /script contexts/);
  assert.match((await claude.send('Runtime.evaluate', { expression: 'localStorage.token', uniqueContextId: 'u-2' }, s)).error?.message ?? '', /script contexts/);
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1', contextId: 3 }, s)).result, {});
  const before = claude.got.length;
  page.channel!.event('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: 'id_token=SECRET' }], executionContextId: 2 });
  assert.equal(claude.got.length, before);

  // The same for frames in a process of their own.
  const channel = page.channel!;
  await claude.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s);
  const child = (sessionId: string, type: string, url: string) => channel.event('Target.attachedToTarget', { sessionId, targetInfo: { targetId: `T-${sessionId}`, type, url }, waitingForDebugger: false });
  child('IDP', 'iframe', 'https://login.idp.test/renew?id_token_hint=x');
  child('IDPWORKER', 'worker', 'https://login.idp.test/worker.js');
  child('EMBED', 'iframe', 'https://embed.fabrikam.test/widget');
  child('BLANK', 'iframe', '');
  child('BLOB', 'worker', 'blob:https://login.idp.test/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed');
  await h.settle();
  assert.deepEqual(claude.events('Target.attachedToTarget').filter((e) => e.sessionId === s).map((e) => e.params.sessionId), ['EMBED', 'BLANK']);
  assert.deepEqual(channel.sent.filter((c) => c.method === 'Target.detachFromTarget').map((c) => c.params.sessionId), ['IDP', 'IDPWORKER', 'BLOB']);
  for (const sid of ['IDP', 'IDPWORKER', 'BLOB']) assert.deepEqual((await claude.send('Runtime.evaluate', { expression: 'document.cookie' }, sid)).error, { code: -32001, message: 'Session with given id not found.' }, sid);
  // The empty frame goes to the provider: lost there and then. The site's own frame stays.
  channel.event('Target.targetInfoChanged', { targetInfo: { targetId: 'T-BLANK', type: 'iframe', url: 'https://login.idp.test/authorize' } });
  assert.deepEqual(claude.events('Target.detachedFromTarget').at(-1)?.params, { sessionId: 'BLANK', targetId: 'T-BLANK' });
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1' }, 'BLANK')).error, { code: -32001, message: 'Session with given id not found.' });
  assert.deepEqual((await claude.send('Runtime.evaluate', { expression: '1' }, 'EMBED')).result, {});
  assert.equal(JSON.stringify(claude.got).includes('idp.test'), false);

  // M-9: Even where a space sets no list, a local agent defaults to the page's own site fence,
  // so off-site frames (login.idp.test) are hidden unless explicitly allowed in sites.
  await h.run({ type: 'select-space', id: 'sp-a' });
  const a = await h.open('https://one.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude', mode: 'scripted' });
  const fencedLocal = await claude.attach(a);
  await claude.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, fencedLocal);
  h.viewOf(a).channel!.event('Target.attachedToTarget', { sessionId: 'OFF', targetInfo: { targetId: 'T-OFF', type: 'iframe', url: 'https://login.idp.test/renew' }, waitingForDebugger: false });
  await h.settle();
  assert.deepEqual(claude.events('Target.attachedToTarget').filter((e) => e.sessionId === fencedLocal).map((e) => e.params.sessionId), []);
  // When explicitly granted both sites, the frame is visible.
  await h.run({ type: 'return', id: a });
  h.viewOf(a).emit('navigated', h.viewOf(a).nav(), true);
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude', mode: 'scripted', sites: 'contoso.test, idp.test' });
  const whole = await claude.attach(a);
  await claude.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, whole);
  h.viewOf(a).channel!.event('Target.attachedToTarget', { sessionId: 'ANY', targetInfo: { targetId: 'T-ANY', type: 'iframe', url: 'https://login.idp.test/renew' }, waitingForDebugger: false });
  await h.settle();
  assert.deepEqual(claude.events('Target.attachedToTarget').filter((e) => e.sessionId === whole).map((e) => e.params.sessionId), ['ANY']);
});

test('one session on a page at a time: a newer one starts clean, and a connection that ends takes its channel with it', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const page = h.viewOf(b);
  const first = h.client('ag-claude');
  const s1 = await first.attach(b);
  const c1 = page.channel!;
  await first.send('Emulation.setUserAgentOverride', { userAgent: 'x' }, s1);

  const second = h.client('ag-claude');
  const s2 = await second.attach(b);
  // The first session is over, and its channel with whatever it had switched on.
  assert.deepEqual(first.events('Target.detachedFromTarget').map((e) => e.params.sessionId), [s1]);
  assert.equal(c1.closed, true);
  assert.notEqual(page.channel, c1);
  assert.notEqual(s1, s2);
  assert.deepEqual((await first.send('Runtime.evaluate', { expression: '1' }, s1)).error, { code: -32001, message: 'Session with given id not found.' });
  assert.deepEqual((await second.send('Runtime.evaluate', { expression: '1' }, s2)).result, {});
  // Detaching by hand, and hanging up, both close the channel.
  const c2 = page.channel!;
  await second.send('Target.detachFromTarget', { sessionId: s2 });
  assert.equal(c2.closed, true);
  const s3 = await second.attach(b);
  assert.ok(s3);
  const c3 = page.channel!;
  second.close();
  assert.equal(c3.closed, true);
  assert.equal(page.channel, null);
  assert.equal(h.bridge.linkCount('ag-claude'), 1);
  // The page is still lent: only the connection went.
  assert.equal(h.browser.grantList().length, 1);
});

test('what a scripted agent hears from the network has the session taken out of it', async () => {
  const h = bridgeHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'scripted' });
  const claude = h.client('ag-claude');
  const s = await claude.attach(b);
  h.viewOf(b).channel!.event('Network.requestWillBeSentExtraInfo', { requestId: '1', associatedCookies: [{ cookie: { name: 'sid', value: 'SECRETSID' } }], headers: { Cookie: 'sid=SECRETSID', Accept: '*/*', Authorization: 'Bearer SECRETBEARER' } });
  h.viewOf(b).channel!.event('Network.responseReceivedExtraInfo', { requestId: '1', headers: { 'Set-Cookie': 'sid=SECRETSID; HttpOnly', 'content-type': 'text/html' }, headersText: 'HTTP/1.1 200\r\nSet-Cookie: sid=SECRETSID' });
  const got = claude.events().filter((e) => e.method?.startsWith('Network.'));
  assert.equal(got.length, 2);
  assert.equal(got[0]!.sessionId, s);
  assert.equal(got[0]!.params.headers.Accept, '*/*');
  assert.deepEqual(got[0]!.params.associatedCookies, []);
  const all = JSON.stringify(got);
  assert.equal(all.includes('SECRETSID') || all.includes('SECRETBEARER'), false);
});

test('new tabs: in the agent\'s own space, beside a lent page where its space allows, and a closed app by its address', async () => {
  const h = bridgeHarness();
  await h.start();
  const a = await h.open('https://one.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  await h.run({ type: 'select-space', id: 'sp-b' });
  const b = await h.open('https://portal.fabrikam.test/');
  await h.open('https://mine.fabrikam.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const claude = h.client('ag-claude');
  await claude.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const infos = (await claude.send('Target.getTargets')).result.targetInfos as { targetId: string; browserContextId?: string }[];
  const contextOf = (item: string): string => infos.find((i) => i.targetId === h.viewOf(item).targetId)!.browserContextId!;

  // Of its own: a new identity, and the client is attached before it has its answer.
  const own = await claude.send('Target.createTarget', { url: 'https://example.test/' });
  const ownItem = h.item((i) => i.spaceId === 'agent@ag-claude')!;
  assert.equal(own.result.targetId, h.viewOf(ownItem.id).targetId);
  assert.equal(ownItem.partition, 'persist:space-agent@ag-claude');
  const attached = claude.events('Target.attachedToTarget').find((e) => e.params.targetInfo.targetId === own.result.targetId)!;
  assert.ok(claude.got.indexOf(attached) < claude.got.indexOf(claude.got.find((m) => m.id === own.id)!));
  assert.equal(attached.params.targetInfo.browserContextId, undefined);

  // Beside a lent page: only where the space says agents may, and only on the grant's sites.
  assert.match((await claude.send('Target.createTarget', { url: 'https://one.contoso.test/x', browserContextId: contextOf(a) })).error?.message ?? '', /Contoso doesn't let agents open tabs of their own in it/);
  assert.match((await claude.send('Target.createTarget', { url: 'https://evil.test/', browserContextId: contextOf(b) })).error?.message ?? '', /evil\.test isn't one of the sites/);
  assert.match((await claude.send('Target.createTarget', { url: 'https://x.test/', browserContextId: 'bh-made-up' })).error?.message ?? '', /in their own space, or beside a page they are lent/);
  const beside = await claude.send('Target.createTarget', { url: 'https://docs.fabrikam.test/', browserContextId: contextOf(b) });
  const besideItem = h.item((i) => i.pid !== null && h.viewOf(i.id).targetId === beside.result.targetId)!;
  assert.equal(besideItem.partition, 'persist:space-sp-b');
  assert.equal(besideItem.grant, h.item((i) => i.id === b)?.grant);

  // An app of the lent group that isn't open: asked for by its address, it opens as itself.
  assert.equal(h.browser.viewOf(RMM), null);
  const opened = await claude.send('Target.createTarget', { url: 'https://rmm.contoso.test/' });
  assert.equal(opened.result.targetId, h.viewOf(RMM).targetId);
  assert.equal(h.item((i) => i.id === RMM)?.partition, 'persist:space-sp-a');
  assert.equal(h.items().filter((i) => i.spaceId === 'agent@ag-claude').length, 1);

  // It closes what it opened, and never what it was lent.
  assert.match((await claude.send('Target.closeTarget', { targetId: h.viewOf(a).targetId })).error?.message ?? '', /lent to you/);
  assert.deepEqual((await claude.send('Target.closeTarget', { targetId: own.result.targetId })).result, { success: true });
  assert.equal(h.item((i) => i.id === ownItem.id), undefined);
  assert.equal(h.item((i) => i.id === a)?.agent, 'ag-claude');
  void PSA;
});

test('who an agent is comes from how it connected: a token is not a pinned key, and neither speaks for another agent', async () => {
  const h = bridgeHarness();
  await h.start();
  const a = await h.open('https://admin.contoso.test/');
  await h.open('https://mine.contoso.test/');
  const refuse = (agent: string, remote: boolean): void => assert.equal(h.bridge.connectCdp(agent, { send() {}, close() {} }, { remote, how: 'test' }), null, `${agent} ${remote}`);
  // An agent on another machine can't come in on this Mac's listener, nor a local one over remote warp.
  refuse('ag-atlas', false);
  refuse('ag-claude', true);
  refuse('nobody', false);
  refuse('', true);
  // Not paired: no connection at all, over either.
  refuse('ag-atlas', true);

  h.pair('ag-atlas');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-atlas' });
  const atlas = h.client('ag-atlas', true);
  const s = await atlas.attach(a);
  // Interactive, on its sites, and nothing of its own to open or close.
  assert.match((await atlas.send('Runtime.evaluate', { expression: '1' }, s)).error?.message ?? '', /not run scripts/);
  assert.match((await atlas.send('DOM.setFileInputFiles', { files: ['/etc/passwd'] }, s)).error?.message ?? '', /isn't available/);
  assert.match((await atlas.send('Target.createTarget', { url: 'https://admin.contoso.test/' })).error?.message ?? '', /works only in what it is lent/);
  assert.match((await atlas.send('Target.closeTarget', { targetId: h.viewOf(a).targetId })).error?.message ?? '', /lent to you/);
  assert.deepEqual((await atlas.send('Input.dispatchKeyEvent', { type: 'keyDown', commands: ['paste', 'selectAll'] }, s)).result, {});
  assert.deepEqual(h.viewOf(a).channel!.sent.at(-1)?.params.commands, ['selectAll']);
  // Unpaired: its connection ends there and then, with everything it held.
  assert.equal(h.browser.setPairing('ag-atlas', null), null);
  assert.equal(atlas.closedFor(), 'it was unpaired');
  assert.equal(h.viewOf(a).channel, null);
  refuse('ag-atlas', true);
});

test('an agent taken out of the config is disconnected, and one that changes kind too', async () => {
  const h = bridgeHarness();
  await h.start();
  const a = await h.open('https://one.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude' });
  const claude = h.client('ag-claude');
  const codex = h.client('ag-codex');
  await claude.attach(a);
  h.cfg.config = agentConfig((raw) => {
    raw.agents = raw.agents.filter((x: { id: string }) => x.id !== 'ag-claude');
    Object.assign(raw.agents.find((x: { id: string }) => x.id === 'ag-codex'), { connect: ['remote'], machine: 'Elsewhere' });
  });
  h.browser.configChanged();
  await h.settle();
  assert.ok(claude.closedFor());
  assert.ok(codex.closedFor());
  assert.deepEqual([h.bridge.linkCount('ag-claude'), h.bridge.linkCount('ag-codex')], [0, 0]);
  assert.equal(h.viewOf(a).channel, null);
});

test('what an agent sends is never trusted to be well formed', async () => {
  const { h, forClaude } = await two();
  const claude = h.client('ag-claude');
  const s = await claude.attach(forClaude);
  const before = claude.got.length;
  for (const bad of ['', 'not json', 'null', '[]', '7', '{}', '{"id":1}', '{"method":"Target.getTargets"}', '{"id":"1","method":"Target.getTargets"}', '{"id":1.5,"method":"Target.getTargets"}', '{"id":1,"method":7}', `{"id":1,"method":"${'x'.repeat(500)}"}`, '{"id":1,"method":"Target.getTargets","sessionId":7}', '{"id":1,"method":"Target.getTargets","sessionId":{"toString":"x"}}']) claude.raw(bad);
  await h.settle();
  assert.equal(claude.got.length, before);
  // Parameters that aren't an object are no parameters; a method that isn't one is refused.
  claude.raw(JSON.stringify({ id: 500, method: 'Runtime.evaluate', params: ['document.cookie'], sessionId: s }));
  assert.deepEqual((await claude.reply(500)).result, {});
  assert.deepEqual(h.viewOf(forClaude).channel!.sent.at(-1)?.params, {});
  for (const method of ['constructor', '__proto__', 'Runtime.evaluate\n', 'runtime.evaluate', 'Runtime', '../x']) assert.equal((await claude.send(method, {}, s)).error?.code, -32601, method);
  // Too long a message ends the connection.
  claude.raw('x'.repeat(MAX_MESSAGE + 1));
  assert.equal(claude.closedFor(), 'a message was too large');
  assert.equal(h.bridge.linkCount('ag-claude'), 0);
});

test('an agent may have only so many connections', async () => {
  const { h } = await two();
  const clients = Array.from({ length: MAX_LINKS }, () => h.client('ag-claude'));
  assert.ok(clients.every((c) => c.handle));
  assert.equal(h.bridge.connectCdp('ag-claude', { send() {}, close() {} }, { remote: false, how: 'CDP' }), null);
  // The other agent's count is its own.
  assert.ok(h.client('ag-codex').handle);
  clients[0]!.close();
  assert.ok(h.client('ag-claude').handle);
});
