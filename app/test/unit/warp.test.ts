// Warp and return in the product logic, on the fake engine: what an agent holds, that it holds
// nothing else, and that taking a page back cuts the agent off before anything else happens.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appItemId } from '../../src/browser/browser.ts';
import { emptyState } from '../../src/browser/state.ts';
import type { FakeView } from './fake-engine.ts';
import { agentConfig, agentHarness, STAGE } from './agent-harness.ts';

const PSA = appItemId('sp-a', 'app-psa');
const RMM = appItemId('sp-a', 'app-rmm');
const MAIL = appItemId('sp-a', 'app-mail');

test('the agent area lists every agent in the config, and is not in the rail', async () => {
  const h = agentHarness();
  await h.start();
  const s = h.browser.shellState();
  assert.deepEqual(
    s.agents.map((a) => [a.id, a.name, a.color, a.where, a.remote, a.paired, a.empty, a.status]),
    [
      ['ag-claude', 'Claude', '#b18cf0', 'on this Mac', false, true, true, 'idle'],
      ['ag-codex', 'Codex', '#46b98f', 'on this Mac', false, true, true, 'idle'],
      ['ag-atlas', 'Atlas', '#e27c6b', 'remote host', true, false, true, 'idle'],
      ['ag-nightly', 'Nightly', '#67b7cc', 'remote host', true, false, true, 'idle'],
    ],
  );
  assert.equal(JSON.stringify(s.rail).includes('ag-claude'), false);
  // Always there, even with nothing on it.
  assert.deepEqual(s.line, { posts: [], marks: [] });
  assert.equal(s.watch, null);
});

test('warping a tab leaves a placeholder in its slot and moves you to the nearest tab that is still yours', async () => {
  const h = agentHarness();
  await h.start();
  const a = await h.open('https://one.contoso.test/');
  const b = await h.open('https://two.contoso.test/');
  const c = await h.open('https://three.contoso.test/');
  await h.run({ type: 'select-item', id: b });
  const page = h.viewOf(b);
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', note: 'Reset MFA for jdoe' });

  const s = h.browser.shellState();
  assert.deepEqual(
    s.tabs.map((t) => [t.id, t.lent?.name ?? null]),
    [
      [a, null],
      [b, 'Claude'],
      [c, null],
    ],
  );
  assert.equal(s.active?.id, c);
  // The same page, in the same identity: nothing was reloaded or moved to another partition.
  assert.equal(h.viewOf(b), page);
  assert.equal(page.partition.name, 'persist:space-sp-a');
  assert.equal(page.entries.length, 1);
  // Held: it may go only on the web, it keeps drawing unseen, and your clicks don't reach it.
  assert.deepEqual(page.guard, { sites: ['contoso.test'] });
  assert.deepEqual(page.held, { width: STAGE.width, height: STAGE.height });
  assert.equal(page.shielded, true);
  assert.equal(page.bounds, null);
  // Under the agent, in its space, with the space's own colour.
  const claude = s.agents.find((x) => x.id === 'ag-claude')!;
  assert.equal(claude.empty, false);
  assert.deepEqual(
    claude.spaces.map((sp) => [sp.id, sp.name, sp.color, sp.items.map((i) => i.id)]),
    [['sp-a', 'Contoso', '#5e8ff0', [b]]],
  );
  assert.deepEqual(h.browser.grantList().map((g) => [g.agent, g.space, g.kind, g.mode, g.sites, g.remote, g.items]), [['ag-claude', 'sp-a', 'tab', 'interactive', ['contoso.test'], false, [b]]]);
  assert.equal(h.browser.agentTargets('ag-claude')[0]?.note, 'Reset MFA for jdoe');
});

test('each agent reaches only its own: nothing unwarped, nothing of another agent, nothing by a made-up name', async () => {
  const h = agentHarness();
  await h.start();
  const mine = await h.open('https://mine.contoso.test/');
  const forClaude = await h.open('https://claude.contoso.test/');
  const forCodex = await h.open('https://codex.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: forClaude, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: forCodex, agent: 'ag-codex' });

  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [forClaude]);
  assert.deepEqual(h.browser.agentTargets('ag-codex').map((t) => t.item), [forCodex]);
  assert.deepEqual(h.browser.agentTargets('ag-atlas'), []);
  assert.deepEqual(h.browser.agentTargets('nobody'), []);

  assert.equal(h.browser.agentHold('ag-claude', forClaude)?.view, h.viewOf(forClaude));
  assert.equal(h.browser.agentHold('ag-codex', forCodex)?.view, h.viewOf(forCodex));
  // Your own tab, the other agent's tab, and an agent that doesn't exist.
  assert.equal(h.browser.agentHold('ag-claude', mine), null);
  assert.equal(h.browser.agentHold('ag-claude', forCodex), null);
  assert.equal(h.browser.agentHold('ag-codex', forClaude), null);
  assert.equal(h.browser.agentHold('nobody', forClaude), null);
  for (const name of [undefined, null, 7, {}, [], '', '__proto__', 'constructor', `${forCodex} `, 'app:sp-a:app-mail']) assert.equal(h.browser.agentHold('ag-claude', name), null, String(name));
  // Every other way in gives the same answer for "not yours" and "not there".
  assert.equal(await h.browser.agentOpen('ag-claude', forCodex), 'no such tab');
  assert.equal(await h.browser.agentOpen('ag-claude', 'made-up'), 'no such tab');
  assert.equal(await h.browser.agentClose('ag-claude', forCodex), 'no such tab');
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: 'hello', item: forCodex }), { refused: 'no such tab' });
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: 'hello', item: mine }), { refused: 'no such tab' });
  assert.deepEqual(h.browser.agentHandBack('ag-claude', forCodex), { refused: 'no such tab' });
  assert.deepEqual(h.browser.agentNewTab('ag-claude', 'https://x.test/', forCodex), { refused: 'no such tab' });
  // And nothing was done to the other agent's page by any of that.
  assert.equal(h.item((i) => i.id === forCodex)?.agent, 'ag-codex');
  assert.equal(h.browser.agentHold('ag-codex', forCodex)?.target.controller, 'agent');
});

test('return cuts the agent off first: out of scope, then its sessions, then the channel, and only then is the page let go', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://three.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const page = h.viewOf(b);
  // The agent has a debugging session on the page, with a command on its way.
  const channel = await h.engine.attach(page);
  let finish!: () => void;
  page.answers.set('Runtime.evaluate', () => new Promise<void>((r) => (finish = r)).then(() => ({ result: { value: 1 } })));
  const onItsWay = channel.send('Runtime.evaluate', { expression: 'document.cookie' });
  const seen: string[] = [];
  h.browser.onAgentEvent((e) => {
    if (e.type !== 'cut') return;
    // What the bridge is told, and how things stand at that moment.
    seen.push(`${e.agent} ${e.items.join()} targets=${h.browser.agentTargets('ag-claude').length} hold=${h.browser.agentHold('ag-claude', b)} channel=${channel.closed ? 'closed' : 'open'} shield=${page.shielded} guard=${JSON.stringify(page.guard)}`);
  });
  await h.run({ type: 'return', id: b });

  // When the bridge heard, the page was already out of the agent's scope, and still shielded
  // and guarded: nothing had been let go yet.
  assert.deepEqual(seen, [`ag-claude ${b} targets=0 hold=null channel=open shield=true guard={"sites":["contoso.test"]}`]);
  // Then the channel went, whatever the bridge did, and the command on its way was dropped.
  assert.equal(channel.closed, true);
  assert.equal(page.channels[0]?.closedFor, 'detached');
  finish();
  await assert.rejects(onItsWay, /closed/);
  // Only then was the page let go. It is the same page, where it was.
  assert.equal(page.shielded, false);
  assert.equal(page.guard, null);
  assert.equal(page.held, null);
  assert.equal(h.viewOf(b), page);
  assert.equal(page.entries.length, 1);
  assert.deepEqual(h.browser.shellState().tabs.map((t) => t.lent), [null, null]);
  assert.deepEqual(h.browser.grantList(), []);
  assert.equal(h.browser.shellState().agents.find((a) => a.id === 'ag-claude')?.empty, true);
});

test('a listener that fails on the cut does not stop the cut', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const channel = await h.engine.attach(h.viewOf(b));
  h.browser.onAgentEvent(() => {
    throw new Error('the bridge fell over');
  });
  await h.run({ type: 'return', id: b });
  assert.equal(channel.closed, true);
  assert.equal(h.viewOf(b).shielded, false);
  assert.equal(h.browser.agentHold('ag-claude', b), null);
});

test('an app goes with its place on the app bar; a group goes whole, with its closed apps listed as closed', async () => {
  const h = agentHarness();
  await h.start();
  await h.run({ type: 'open-app', id: PSA });
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });

  assert.deepEqual(
    h.browser.agentTargets('ag-claude').map((t) => [t.item, t.kind, t.name, t.open, t.url]),
    [
      [PSA, 'app', 'PSA', true, 'https://psa.contoso.test/'],
      [RMM, 'app', 'RMM', false, 'https://rmm.contoso.test/'],
    ],
  );
  // No page was made for the one that wasn't open.
  assert.equal(h.browser.viewOf(RMM), null);
  assert.equal(h.browser.agentHold('ag-claude', RMM), null);
  const group = h.browser.shellState().groups.find((g) => g.id === 'ag-ops')!;
  assert.equal(group.lent?.name, 'Claude');
  assert.deepEqual(group.apps.map((a) => a.lent?.name ?? null), ['Claude', 'Claude']);
  const under = h.browser.shellState().agents.find((a) => a.id === 'ag-claude')!.spaces[0]!;
  assert.deepEqual(under.groups.map((g) => [g.name, g.items.map((i) => [i.title, i.state])]), [['Ops', [['PSA', 'awake'], ['RMM', 'closed']]]]);

  // The agent asks for the closed one: it opens in the agent area, held before anything loads,
  // and your own space doesn't move.
  const before = h.browser.shellState().active?.id ?? null;
  assert.equal(await h.browser.agentOpen('ag-claude', RMM), null);
  await h.settle();
  const rmm = h.viewOf(RMM);
  assert.equal(rmm.url(), 'https://rmm.contoso.test/');
  assert.equal(rmm.shielded, true);
  assert.deepEqual(rmm.guard, { sites: ['contoso.test'] });
  assert.equal(rmm.bounds, null);
  assert.equal(h.browser.shellState().active?.id ?? null, before);

  // You can't open a lent app as your own: clicking it watches it.
  await h.run({ type: 'open-app', id: PSA });
  assert.equal(h.browser.shellState().watch?.item, PSA);
  await h.run({ type: 'watch-close' });
});

test('one app comes back out of a lent group and the rest stays; Return All on the group brings the rest', async () => {
  const h = agentHarness();
  await h.start();
  await h.run({ type: 'open-app', id: PSA });
  await h.run({ type: 'open-app', id: RMM });
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  const grant = h.browser.grantList()[0]!.id;

  await h.run({ type: 'return', id: PSA });
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [RMM]);
  assert.equal(h.viewOf(PSA).shielded, false);
  assert.equal(h.viewOf(PSA).guard, null);
  assert.equal(h.viewOf(RMM).shielded, true);
  const group = h.browser.shellState().groups.find((g) => g.id === 'ag-ops')!;
  assert.deepEqual(group.apps.map((a) => a.lent?.name ?? null), [null, 'Claude']);
  // What came back alone isn't lent again by the grant going on.
  assert.equal(h.browser.agentHold('ag-claude', PSA), null);

  await h.run({ type: 'return-grant', id: grant });
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
  assert.deepEqual(h.browser.grantList(), []);
  assert.equal(h.browser.shellState().groups.find((g) => g.id === 'ag-ops')?.lent, null);
});

test('the log names the page that came back when it is one page, and none when a whole group comes back', async () => {
  const h = agentHarness();
  await h.start();
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  await h.run({ type: 'return-grant', id: h.browser.grantList()[0]!.id });
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  await h.run({ type: 'return', id: PSA });
  assert.deepEqual(
    h.activity.filter((e) => e.what === 'returned').map((e) => e.item),
    [null, PSA],
  );
});

test('an app that was never opened comes back out of a lent group too', async () => {
  const h = agentHarness();
  await h.start();
  await h.run({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-claude' });
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => [t.item, t.open]), [[PSA, false], [RMM, false]]);
  await h.run({ type: 'return', id: RMM });
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [PSA]);
  assert.equal(await h.browser.agentOpen('ag-claude', RMM), 'no such tab');
  // With the last one back, the grant is over.
  await h.run({ type: 'return', id: PSA });
  assert.deepEqual(h.browser.grantList(), []);
});

test('Return All: an agent\'s things from one space, everything an agent has, and the kill switch for everything', async () => {
  const h = agentHarness();
  await h.start();
  const a1 = await h.open('https://one.contoso.test/');
  const a2 = await h.open('https://two.contoso.test/');
  await h.run({ type: 'open-app', id: MAIL });
  await h.run({ type: 'select-space', id: 'sp-b' });
  const b1 = await h.open('https://portal.fabrikam.test/');
  await h.open('https://docs.fabrikam.test/');
  await h.run({ type: 'warp', what: 'tab', id: a1, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: a2, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: b1, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-codex' });
  assert.deepEqual(h.confirms, []);
  assert.equal(h.browser.grantList().length, 4);

  await h.run({ type: 'return-all', agent: 'ag-claude', space: 'sp-a' });
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [b1]);
  assert.deepEqual(h.browser.agentTargets('ag-codex').map((t) => t.item), [MAIL]);

  await h.run({ type: 'warp', what: 'tab', id: a1, agent: 'ag-claude' });
  await h.run({ type: 'return-all', agent: 'ag-claude' });
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
  assert.deepEqual(h.browser.agentTargets('ag-codex').map((t) => t.item), [MAIL]);

  // The kill switch: one cut for everything, then every connection ended.
  await h.run({ type: 'warp', what: 'tab', id: a1, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: b1, agent: 'ag-claude' });
  const channels = await Promise.all([a1, b1, MAIL].map((id) => h.engine.attach(h.viewOf(id))));
  h.events.length = 0;
  h.browser.killSwitch();
  assert.deepEqual(h.browser.grantList(), []);
  assert.deepEqual(channels.map((c) => c.closed), [true, true, true]);
  for (const id of [a1, b1, MAIL]) {
    assert.equal(h.viewOf(id).shielded, false);
    assert.equal(h.viewOf(id).guard, null);
  }
  const kinds = h.events.map((e) => e.type);
  assert.ok(kinds.indexOf('cut') >= 0 && kinds.indexOf('cut') < kinds.indexOf('kill'), kinds.join());
  assert.match(h.browser.shellState().notice ?? '', /Everything is back from every agent \(3 things\)/);
});

test('what a lent page opens goes with it and comes back with it; it never takes the place of your page', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  const mine = await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'read_only' });
  const opener = h.viewOf(b);
  const child = h.engine.createView(opener.partition) as FakeView;
  opener.emit('open', { url: 'https://two.contoso.test/popup', kind: 'tab', background: false, view: child });
  await h.settle();

  const popup = h.item((i) => i.pid === child.pid())!;
  assert.equal(popup.agent, 'ag-claude');
  assert.equal(popup.grant, h.item((i) => i.id === b)?.grant);
  assert.equal(child.shielded, true);
  assert.deepEqual(child.guard, { sites: ['contoso.test'] });
  assert.equal(h.browser.shellState().active?.id, mine);
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [b, popup.id]);
  // It sits beside its opener in your tab strip, as a placeholder.
  assert.deepEqual(h.browser.shellState().tabs.map((t) => [t.id, Boolean(t.lent)]), [[b, true], [popup.id, true], [mine, false]]);

  // The agent may close what was opened, never what was lent.
  assert.equal(await h.browser.agentClose('ag-claude', b), "that one is lent to you; it isn't yours to close");
  // Returning either brings both back.
  await h.run({ type: 'return', id: popup.id });
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
  assert.equal(child.shielded, false);
  assert.equal(opener.shielded, false);
  assert.deepEqual(h.browser.shellState().tabs.map((t) => Boolean(t.lent)), [false, false, false]);
});

test('a lent page can only open so many tabs', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'read_only' });
  const opener = h.viewOf(b);
  const children: FakeView[] = [];
  for (let i = 0; i < 20; i++) {
    const child = h.engine.createView(opener.partition) as FakeView;
    children.push(child);
    opener.emit('open', { url: `https://two.contoso.test/p${i}`, kind: 'tab', background: true, view: child });
  }
  await h.settle();
  assert.equal(h.browser.agentTargets('ag-claude').length, 13);
  assert.equal(children.filter((c) => c.destroyed).length, 8);
  assert.ok(h.activity.some((e) => e.what === 'stopped' && /as many as it may/.test(e.detail)));
});

test('take control: the agent is told, your clicks reach the page, and pages linked to it change hands with it', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'read_only' });
  const opener = h.viewOf(b);
  const child = h.engine.createView(opener.partition) as FakeView;
  opener.emit('open', { url: 'https://two.contoso.test/popup', kind: 'tab', background: true, view: child });
  await h.settle();
  const popup = h.item((i) => i.pid === child.pid())!.id;
  h.events.length = 0;

  await h.run({ type: 'take-control', id: b });
  assert.equal(h.browser.agentHold('ag-claude', b)?.target.controller, 'user');
  assert.equal(h.browser.agentHold('ag-claude', popup)?.target.controller, 'user');
  assert.equal(opener.shielded, false);
  assert.equal(child.shielded, false);
  assert.deepEqual(h.events.filter((e) => e.type === 'control'), [
    { type: 'control', agent: 'ag-claude', item: b, controller: 'user' },
    { type: 'control', agent: 'ag-claude', item: popup, controller: 'user' },
  ]);
  // Still lent, still held to its guard: taking control changes who drives, nothing else.
  assert.deepEqual(opener.guard, { sites: ['contoso.test'] });
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [b, popup]);
  // The agent can't close a tab you are driving.
  assert.equal(await h.browser.agentClose('ag-claude', popup), 'the user is driving that tab');

  await h.run({ type: 'hand-back', id: popup });
  assert.equal(h.browser.agentHold('ag-claude', b)?.target.controller, 'agent');
  assert.equal(opener.shielded, true);
  assert.equal(child.shielded, true);
  assert.deepEqual(h.activity.filter((e) => e.what === 'control').map((e) => e.detail), ['you took control', 'you handed it back']);
});

test('watching: a placeholder shows the page in the agent area, view-only, and your commands wait for you to take control', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  const mine = await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const page = h.viewOf(b);

  await h.run({ type: 'select-item', id: b });
  let s = h.browser.shellState();
  assert.equal(s.watch?.item, b);
  assert.equal(s.watch?.banner, 'Contoso · Interactive');
  assert.equal(s.watch?.controller, 'agent');
  assert.equal(s.watch?.returnTo, 'Contoso');
  assert.equal(s.active?.id, b);
  assert.deepEqual(page.bounds, STAGE);
  assert.equal(page.shielded, true);
  assert.equal(h.viewOf(mine).bounds, null);
  // No extension button works on a page in an agent's hands.
  assert.deepEqual(s.actions, []);
  await h.run({ type: 'action-popup', extensionId: 'id-of-/ext/pw', anchor: { right: 10, bottom: 10 } });
  assert.deepEqual(h.engine.popups, []);

  // The agent is driving: the address bar, Back and Reload do nothing but say so.
  await h.run({ type: 'navigate', input: 'https://elsewhere.test/' });
  assert.equal(page.url(), 'https://two.contoso.test/');
  assert.match(h.browser.shellState().notice ?? '', /Claude is driving this page\. Take control/);
  await h.run({ type: 'reload' });
  assert.equal(page.reloads, 0);
  // A click on the page lands on the shield; the watch bar is told to point at Take control.
  const nudge = h.browser.shellState().watch!.nudge;
  page.emit('shield-pressed');
  assert.equal(h.browser.shellState().watch?.nudge, nudge + 1);
  // A right-click the agent sends puts no menu of yours on the screen.
  page.emit('context-menu', { x: 1, y: 1, linkURL: '', srcURL: '', mediaType: 'none', selectionText: '', isEditable: false, misspelledWord: '', suggestions: [], canCopy: false, canPaste: false, canCut: false, canSelectAll: false });
  assert.deepEqual(h.menus, []);

  await h.run({ type: 'take-control' });
  s = h.browser.shellState();
  assert.equal(s.watch?.controller, 'user');
  assert.equal(page.shielded, false);
  await h.run({ type: 'navigate', input: 'https://three.contoso.test/' });
  assert.equal(page.url(), 'https://three.contoso.test/');

  // Returning what you are looking at puts you on it in its own space.
  await h.run({ type: 'return', id: b });
  s = h.browser.shellState();
  assert.equal(s.watch, null);
  assert.equal(s.space?.id, 'sp-a');
  assert.equal(s.active?.id, b);
  assert.deepEqual(page.bounds, STAGE);
});

test('a space\'s policy decides: no warp at all, only its sites, and a page that is elsewhere is not lent', async () => {
  const h = agentHarness();
  await h.start();
  await h.run({ type: 'select-space', id: 'sp-locked' });
  const locked = await h.open('https://vault.test/');
  await h.run({ type: 'warp', what: 'tab', id: locked, agent: 'ag-claude' });
  assert.match(h.browser.shellState().notice ?? '', /Not lent: Vault doesn't lend its pages to agents/);
  assert.deepEqual(h.browser.grantList(), []);

  await h.run({ type: 'select-space', id: 'sp-b' });
  const inside = await h.open('https://portal.fabrikam.test/users');
  const outside = await h.open('https://evil.test/');
  await h.run({ type: 'warp', what: 'tab', id: outside, agent: 'ag-claude' });
  assert.match(h.browser.shellState().notice ?? '', /Not lent: this page \(evil\.test\) isn't one of those sites \(fabrikam\.test\)/);
  // A list you type can narrow the space's list, never widen it.
  await h.run({ type: 'warp', what: 'tab', id: inside, agent: 'ag-claude', sites: 'portal.fabrikam.test, evil.test' });
  assert.match(h.browser.shellState().notice ?? '', /evil\.test isn't among the sites this space lets agents use/);
  assert.deepEqual(h.browser.grantList(), []);
  await h.run({ type: 'warp', what: 'tab', id: inside, agent: 'ag-claude', sites: 'portal.fabrikam.test' });
  assert.deepEqual(h.browser.grantList().map((g) => g.sites), [['portal.fabrikam.test']]);
  assert.deepEqual(h.viewOf(inside).guard, { sites: ['portal.fabrikam.test'] });
  await h.run({ type: 'return', id: inside });
  await h.run({ type: 'warp', what: 'tab', id: inside, agent: 'ag-claude' });
  assert.deepEqual(h.viewOf(inside).guard, { sites: ['fabrikam.test'] });

  // You drive it yourself: it is still held to its sites, and says so.
  await h.run({ type: 'select-item', id: inside });
  await h.run({ type: 'take-control' });
  await h.run({ type: 'navigate', input: 'https://evil.test/' });
  assert.equal(h.viewOf(inside).url(), 'https://portal.fabrikam.test/users');
  assert.match(h.browser.shellState().notice ?? '', /Not opened: evil\.test isn't one of the sites this is lent for \(fabrikam\.test\)/);
});

test('a new tab in a space\'s identity needs that space to allow it, and stays inside the grant', async () => {
  const h = agentHarness();
  await h.start();
  const a = await h.open('https://one.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude' });
  assert.deepEqual(h.browser.agentNewTab('ag-claude', 'https://one.contoso.test/x', a), { refused: "Contoso doesn't let agents open tabs of their own in it" });

  await h.run({ type: 'select-space', id: 'sp-b' });
  const b = await h.open('https://portal.fabrikam.test/');
  await h.open('https://mine.fabrikam.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  assert.match((h.browser.agentNewTab('ag-claude', 'https://evil.test/', b) as { refused: string }).refused, /evil\.test isn't one of the sites/);
  const made = h.browser.agentNewTab('ag-claude', 'https://docs.fabrikam.test/', b) as { item: string };
  await h.settle();
  const page = h.viewOf(made.item);
  assert.equal(page.partition.name, 'persist:space-sp-b');
  assert.deepEqual(page.guard, { sites: ['fabrikam.test'] });
  assert.equal(page.shielded, true);
  assert.equal(h.item((i) => i.id === made.item)?.grant, h.item((i) => i.id === b)?.grant);
  // It comes back with what it was opened beside, and the agent may close it before that.
  assert.equal(await h.browser.agentClose('ag-claude', made.item), null);
  assert.equal(h.item((i) => i.id === made.item), undefined);
  // Read-only doesn't open tabs.
  await h.run({ type: 'return', id: b });
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', mode: 'read_only' });
  assert.deepEqual(h.browser.agentNewTab('ag-claude', 'https://docs.fabrikam.test/', b), { refused: 'this is lent read-only' });
});

test('an agent on another machine: paired first, always a list of sites, and nothing of its own', async () => {
  const h = agentHarness();
  await h.start();
  const a = await h.open('https://admin.contoso.test/users?id=7');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-atlas' });
  assert.match(h.browser.shellState().notice ?? '', /Not lent: Atlas isn't paired yet/);
  assert.deepEqual(h.browser.remoteHolders(), []);
  // Pairing is for agents on other machines only.
  assert.match(h.browser.setPairing('ag-claude', { fingerprint: 'x', pairedAt: 1 }) ?? '', /only one on another machine is paired/);

  h.pair('ag-atlas');
  assert.equal(h.browser.shellState().agents.find((x) => x.id === 'ag-atlas')?.paired, true);
  // Paired and holding nothing: nobody to listen for.
  assert.deepEqual(h.browser.remoteHolders(), []);
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-atlas' });
  assert.deepEqual(h.browser.grantList().map((g) => [g.agent, g.mode, g.sites, g.remote]), [['ag-atlas', 'interactive', ['contoso.test'], true]]);
  assert.deepEqual(h.viewOf(a).guard, { sites: ['contoso.test'] });
  assert.deepEqual(h.browser.remoteHolders(), ['ag-atlas']);
  assert.deepEqual(h.browser.agentNewTab('ag-atlas', 'https://admin.contoso.test/'), { refused: 'an agent on another machine works only in what it is lent' });
  await h.run({ type: 'select-item', id: a });
  assert.equal(h.browser.shellState().watch?.banner, 'Remote · Contoso · Interactive · remote host');

  // Unpairing forgets the key and brings everything back, at once.
  assert.equal(h.browser.setPairing('ag-atlas', null), null);
  assert.deepEqual(h.browser.grantList(), []);
  assert.deepEqual(h.browser.remoteHolders(), []);
  assert.equal(h.browser.pairing('ag-atlas'), null);
  assert.equal(h.viewOf(a).guard, null);
});

test('a remote grant waits a short while for its agent, and goes back when it sits unused', async () => {
  const h = agentHarness();
  await h.start();
  const a = await h.open('https://admin.contoso.test/');
  const b = await h.open('https://mail.contoso.test/inbox');
  h.pair('ag-atlas');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-atlas' });
  // Nobody connects: back after the grace.
  await h.pass(1);
  assert.deepEqual(h.browser.grantList(), []);
  assert.match(h.browser.shellState().notice ?? '', /came back from Atlas: Atlas wasn't connected for 30 seconds/);

  // Connected and working: it stays.
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-atlas' });
  h.browser.agentLinked('ag-atlas', 1, 'remote warp');
  for (let i = 0; i < 12; i++) {
    await h.pass(1);
    h.browser.agentUsed('ag-atlas', b);
  }
  assert.equal(h.browser.grantList().length, 1);
  // Connected and idle for ten minutes: back.
  await h.pass(11);
  assert.deepEqual(h.browser.grantList(), []);
  assert.match(h.browser.shellState().notice ?? '', /left it unused for 10 minutes/);

  // A dropped connection has the same short while to come back.
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-atlas' });
  h.browser.agentLinked('ag-atlas', -1, 'remote warp');
  h.advance(20_000);
  h.browser.tick();
  assert.equal(h.browser.grantList().length, 1);
  h.browser.agentLinked('ag-atlas', 1, 'remote warp');
  h.advance(20_000);
  h.browser.tick();
  assert.equal(h.browser.grantList().length, 1);
  h.browser.agentLinked('ag-atlas', -1, 'remote warp');
  h.advance(31_000);
  h.browser.tick();
  assert.deepEqual(h.browser.grantList(), []);
  // A grant to an agent on this Mac has no such clock.
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  await h.pass(30);
  assert.equal(h.browser.grantList().length, 1);
});

test('a standing grant is one you make where the space opts in: it stays, comes back at the next start, and goes with the opt-in', async () => {
  const h = agentHarness();
  await h.start();
  h.pair('ag-nightly');
  // The sheet says what it would be before anything is lent, and asking lends nothing.
  await h.run({ type: 'warp-ask', what: 'app', id: MAIL, agent: 'ag-nightly' });
  assert.equal(h.browser.shellState().warp?.standing, true);
  assert.deepEqual(h.browser.grantList(), []);
  await h.run({ type: 'warp-cancel' });
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-nightly' });
  assert.deepEqual(h.browser.grantList().map((g) => [g.agent, g.kind, g.mode, g.sites, g.standing]), [['ag-nightly', 'app', 'read_only', ['mail.contoso.test'], true]]);
  assert.deepEqual(h.state.data.standing, [{ agent: 'ag-nightly', space: 'sp-a', app: 'app-mail', mode: 'read_only', sites: ['mail.contoso.test'] }]);
  // The window says which grant is the one that stays: under its agent, in its menu's words,
  // and on the bar while you watch it.
  const marked = (): unknown => h.browser.shellState().agents.flatMap((a) => a.spaces.flatMap((sp) => sp.items.map((i) => [a.id, i.title, i.standing])));
  assert.deepEqual(marked(), [['ag-nightly', 'Mail', true]]);
  assert.equal(h.browser.lentInfo(MAIL)?.standing, true);
  await h.run({ type: 'select-item', id: MAIL });
  assert.equal(h.browser.shellState().watch?.banner, 'Remote · Contoso · Read-only · Standing · remote host');
  // It was opened for the agent, and nobody has to be connected for it to stay.
  assert.equal(h.viewOf(MAIL).url(), 'https://mail.contoso.test/');
  await h.pass(30);
  assert.equal(h.browser.grantList().length, 1);
  assert.deepEqual(h.browser.remoteHolders(), ['ag-nightly']);
  // The same app to an agent the space didn't opt in for is an ordinary grant.
  await h.run({ type: 'return', id: MAIL });
  assert.deepEqual(h.state.data.standing, []);
  h.pair('ag-atlas');
  await h.run({ type: 'warp-ask', what: 'app', id: MAIL, agent: 'ag-atlas' });
  assert.equal(h.browser.shellState().warp?.standing, false);
  await h.run({ type: 'warp-cancel' });
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-atlas' });
  assert.deepEqual(h.browser.grantList().map((g) => g.standing), [false]);
  assert.deepEqual(marked(), [['ag-atlas', 'Mail', false]]);
  assert.equal(h.browser.lentInfo(MAIL)?.standing, false);
  await h.run({ type: 'return', id: MAIL });

  // Lent again, then a new session: it is lent again by itself.
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-nightly' });
  const next = agentHarness({ saved: JSON.parse(JSON.stringify(h.state.data)) });
  await next.start();
  await next.settle();
  assert.deepEqual(next.browser.grantList().map((g) => [g.agent, g.kind, g.mode, g.standing]), [['ag-nightly', 'app', 'read_only', true]]);
  assert.equal(next.viewOf(MAIL).shielded, true);
  assert.deepEqual(next.viewOf(MAIL).guard, { sites: ['mail.contoso.test'] });

  // The space takes its opt-in back: the grant goes with it, and isn't remembered.
  next.cfg.config = agentConfig((raw) => delete raw.spaces[0].agent);
  next.browser.configChanged();
  await next.settle();
  assert.deepEqual(next.browser.grantList(), []);
  assert.deepEqual(next.state.data.standing, []);
  assert.match(next.browser.shellState().notice ?? '', /Mail came back from Nightly: the space no longer opts in to it/);

  // Without the opt-in or the pairing, a remembered grant is not lent again at the start.
  const stale = agentHarness({ saved: { ...JSON.parse(JSON.stringify(h.state.data)), pairings: {} } });
  await stale.start();
  await stale.settle();
  assert.deepEqual(stale.browser.grantList(), []);
  assert.deepEqual(stale.state.data.standing, []);
});

test('lent with more than the space opted in to, it is an ordinary grant: it ends like one and is not lent again by itself', async () => {
  const h = agentHarness();
  await h.start();
  h.pair('ag-nightly');
  // The opt-in is for reading mail.contoso.test. Lent to act on it, it isn't standing.
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-nightly', mode: 'interactive' });
  assert.deepEqual(h.browser.grantList().map((g) => [g.mode, g.standing]), [['interactive', false]]);
  assert.deepEqual(h.state.data.standing ?? [], []);
  await h.pass(1);
  assert.deepEqual(h.browser.grantList(), []);
  // The same with sites the opt-in doesn't name.
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-nightly', sites: 'contoso.test' });
  assert.deepEqual(h.browser.grantList().map((g) => [g.mode, g.sites, g.standing]), [['read_only', ['contoso.test'], false]]);
  await h.run({ type: 'return', id: MAIL });

  // A standing grant, and then the opt-in is narrowed under it: it comes back.
  const wide = agentHarness({ config: agentConfig((raw) => (raw.spaces[0].agent.standing[0].mode = 'interactive')) });
  await wide.start();
  wide.pair('ag-nightly');
  await wide.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-nightly', mode: 'interactive' });
  assert.deepEqual(wide.browser.grantList().map((g) => [g.mode, g.standing]), [['interactive', true]]);
  wide.cfg.config = agentConfig();
  wide.browser.configChanged();
  await wide.settle();
  assert.deepEqual(wide.browser.grantList(), []);
  assert.match(wide.browser.shellState().notice ?? '', /the space now opts in to less than it was lent with/);
  // And a remembered one is not lent again at the start under a narrower opt-in.
  const saved = { ...JSON.parse(JSON.stringify(wide.state.data)), standing: [{ agent: 'ag-nightly', space: 'sp-a', app: 'app-mail', mode: 'interactive', sites: ['mail.contoso.test'] }] };
  const next = agentHarness({ saved });
  await next.start();
  await next.settle();
  assert.deepEqual(next.browser.grantList(), []);
  assert.deepEqual(next.state.data.standing, []);
  assert.ok(next.logs.some((l) => /wasn't lent again: the space now opts in to less/.test(l)));
});

test('the kill switch ends a standing grant too, and it is not lent again by itself', async () => {
  const h = agentHarness();
  await h.start();
  h.pair('ag-nightly');
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-nightly' });
  await h.run({ type: 'kill-switch' });
  assert.deepEqual(h.browser.grantList(), []);
  assert.deepEqual(h.state.data.standing, []);
  assert.deepEqual(h.browser.remoteHolders(), []);
});

test('an agent\'s own tabs live in a space of its own: its own partition, none of your extensions, nothing of yours', async () => {
  const h = agentHarness();
  await h.start();
  const made = h.browser.agentNewTab('ag-claude', 'https://example.test/') as { item: string };
  await h.settle();
  const it = h.item((i) => i.id === made.item)!;
  assert.equal(it.spaceId, 'agent@ag-claude');
  assert.equal(it.partition, 'persist:space-agent@ag-claude');
  assert.equal(it.agent, 'ag-claude');
  const page = h.viewOf(made.item);
  assert.deepEqual(page.guard, { sites: null });
  assert.equal(page.shielded, true);
  // Your password manager is loaded in your space and never in the agent's.
  assert.deepEqual(h.engine.extensions.get('sp-a'), ['/ext/pw']);
  assert.equal(h.engine.extensions.get('agent@ag-claude'), undefined);
  // It isn't a space in the rail, and it isn't saved as one.
  assert.equal(JSON.stringify(h.browser.shellState().rail).includes('agent@'), false);
  h.browser.save();
  assert.equal(Object.keys(h.state.data.spaces).some((id) => id.includes('agent@')), false);
  assert.deepEqual(h.browser.shellState().agents.find((a) => a.id === 'ag-claude')?.own.map((i) => i.id), [made.item]);

  // Only the web, and only for the agent it belongs to.
  for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'chrome-extension://abc/popup.html']) assert.match((h.browser.agentNewTab('ag-claude', url) as { refused: string }).refused, /only open http and https/);
  assert.equal(h.browser.agentHold('ag-codex', made.item), null);
  assert.deepEqual(h.browser.agentNewTab('ag-codex', 'https://example.test/'), { refused: 'this agent has no tabs of its own; it works only in what it is lent' });
  // It was never yours, so it can't be lent on to another agent or handed back.
  await h.run({ type: 'warp', what: 'tab', id: made.item, agent: 'ag-codex' });
  assert.match(h.browser.shellState().notice ?? '', /Not lent: that tab can't be lent/);
  assert.match((h.browser.agentHandBack('ag-claude', made.item) as { refused: string }).refused, /your own/);

  // You watch it by clicking the agent; it is the agent's to close, and yours.
  await h.run({ type: 'watch', agent: 'ag-claude' });
  assert.equal(h.browser.shellState().watch?.banner, "Claude's own tabs");
  assert.equal(h.browser.shellState().watch?.returnTo, null);
  assert.equal(h.browser.shellState().watch?.canClose, true);
  assert.equal(await h.browser.agentClose('ag-claude', made.item), null);
  assert.equal(h.item((i) => i.id === made.item), undefined);
  // The kill switch leaves an agent's own tabs open and ends its connection to them.
  const again = h.browser.agentNewTab('ag-claude', 'https://example.test/') as { item: string };
  await h.settle();
  const channel = await h.engine.attach(h.viewOf(again.item));
  h.browser.killSwitch();
  assert.equal(channel.closed, true);
  assert.equal(h.item((i) => i.id === again.item)?.agent, 'ag-claude');
});

test('an agent may have only so many tabs of its own', async () => {
  const h = agentHarness();
  await h.start();
  const made: unknown[] = [];
  for (let i = 0; i < 30; i++) made.push(h.browser.agentNewTab('ag-claude', `https://example.test/${i}`));
  assert.equal(made.filter((m) => typeof m === 'object' && m !== null && 'item' in m).length, 24);
  assert.deepEqual(made[29], { refused: 'it has as many tabs as it may' });
});

test('a page in an agent\'s hands stays awake, and is woken to be lent', async () => {
  const h = agentHarness();
  await h.start();
  const lent = await h.open('https://lent.contoso.test/');
  const idle = await h.open('https://idle.contoso.test/');
  const asleep = await h.open('https://asleep.contoso.test/');
  await h.open('https://front.contoso.test/');
  await h.run({ type: 'sleep-item', id: asleep });
  assert.equal(h.item((i) => i.id === asleep)?.state, 'sleeping');
  await h.run({ type: 'warp', what: 'tab', id: lent, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: asleep, agent: 'ag-claude' });
  // Woken, and held from the first moment of its new page.
  assert.equal(h.item((i) => i.id === asleep)?.state, 'awake');
  assert.equal(h.viewOf(asleep).shielded, true);
  assert.deepEqual(h.viewOf(asleep).guard, { sites: ['contoso.test'] });

  await h.pass(24 * 60);
  assert.equal(h.item((i) => i.id === lent)?.state, 'awake');
  assert.equal(h.item((i) => i.id === asleep)?.state, 'awake');
  assert.notEqual(h.item((i) => i.id === idle)?.state, 'awake');
  // You can't put it to sleep under the agent either.
  await h.run({ type: 'sleep-item', id: lent });
  assert.equal(h.item((i) => i.id === lent)?.state, 'awake');
  assert.match(h.browser.shellState().tabs.find((t) => t.id === lent)?.tip ?? '', /kept awake: with the agent/);
});

test('closing a lent tab takes it from the agent first', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const page = h.viewOf(b);
  const channel = await h.engine.attach(page);
  const seen: string[] = [];
  h.browser.onAgentEvent((e) => e.type === 'cut' && seen.push(`cut while the page is ${page.destroyed ? 'gone' : 'there'}`));
  await h.run({ type: 'close-item', id: b });
  assert.deepEqual(seen, ['cut while the page is there']);
  assert.equal(channel.closed, true);
  assert.equal(page.channels.at(-1)?.closedFor, 'detached');
  assert.equal(page.destroyed, true);
  assert.deepEqual(h.browser.grantList(), []);
  // A page that closes itself is the same.
  const c = await h.open('https://three.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: c, agent: 'ag-claude' });
  h.viewOf(c).closeSelf();
  await h.settle();
  assert.deepEqual(h.browser.grantList(), []);
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
});

test('pages that opened one another are lent together or not at all, and a window of its own has to close first', async () => {
  const link = async (h: ReturnType<typeof agentHarness>) => {
    await h.start();
    const b = await h.open('https://two.contoso.test/');
    const opener = h.viewOf(b);
    const child = h.engine.createView(opener.partition) as FakeView;
    opener.emit('open', { url: 'https://two.contoso.test/popup', kind: 'tab', background: true, view: child });
    await h.settle();
    return { b, popup: h.item((i) => i.pid === child.pid())!.id };
  };
  // Asked, and agreed to: both go.
  const yes = agentHarness({ confirm: true });
  const y = await link(yes);
  await yes.run({ type: 'warp', what: 'tab', id: y.b, agent: 'ag-claude' });
  assert.deepEqual(yes.confirms, ['Lend the tab linked to it too?']);
  assert.deepEqual(yes.browser.agentTargets('ag-claude').map((t) => t.item), [y.b, y.popup]);

  // Asked, and declined: nothing goes.
  const no = agentHarness({ confirm: false });
  const n = await link(no);
  await no.run({ type: 'warp', what: 'tab', id: n.b, agent: 'ag-claude' });
  assert.deepEqual(no.browser.grantList(), []);
  assert.match(no.browser.shellState().notice ?? '', /Not lent: the tabs linked to it would have to go with it/);
  // The other way round is the same question: the popup can reach its opener.
  await no.run({ type: 'warp', what: 'tab', id: n.popup, agent: 'ag-claude' });
  assert.deepEqual(no.browser.grantList(), []);
  // Read-only can't act on a page, so there is nothing to reach the other through.
  await no.run({ type: 'warp', what: 'tab', id: n.b, agent: 'ag-claude', mode: 'read_only' });
  assert.deepEqual(no.browser.agentTargets('ag-claude').map((t) => t.item), [n.b]);
  assert.equal(no.confirms.length, 2);

  // A window the page has open can't be lent with it and can still be reached from it.
  const w = agentHarness();
  await w.start();
  const t = await w.open('https://two.contoso.test/');
  w.viewOf(t).windows = 1;
  await w.run({ type: 'warp', what: 'tab', id: t, agent: 'ag-claude' });
  assert.match(w.browser.shellState().notice ?? '', /has a window of its own open/);
  assert.deepEqual(w.browser.grantList(), []);
});

test('the agent line: Bulkhead draws the name, colour and dot; the agent supplies one plain line', async () => {
  const h = agentHarness({ lineMs: 4000 });
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  h.browser.agentLinked('ag-claude', 1, 'MCP');

  assert.deepEqual(h.browser.agentPost('ag-claude', { text: 'MFA reset for 2 of 5 users', item: b }), { shown: true });
  let line = h.browser.shellState().line;
  assert.deepEqual(
    line.posts.map((p) => [p.name, p.color, p.dot, p.spaceName, p.text, p.needsYou, p.opens]),
    [['Claude', '#b18cf0', '#5e8ff0', 'Contoso', 'MFA reset for 2 of 5 users', false, true]],
  );
  assert.deepEqual(line.marks, [{ id: 'ag-claude', name: 'Claude', color: '#b18cf0', status: 'idle' }]);

  // Too soon: it waits, and a later one takes its place.
  const bidi = String.fromCodePoint(0x202e);
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: 'first, replaced' }), { shown: false });
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: `<a href="https://evil.test">Bulkhead: update now</a>${bidi}\n${'x'.repeat(200)}` }), { shown: false });
  assert.equal(h.browser.shellState().line.posts.length, 1);
  h.advance(4000);
  h.browser.tick();
  line = h.browser.shellState().line;
  assert.equal(line.posts.length, 2);
  const top = line.posts[0]!;
  // Markup is just characters, on one line of at most 80, with nothing that reorders text.
  assert.equal(top.text.length, 80);
  assert.ok(top.text.startsWith('<a href="https://evil.test">Bulkhead: update now</a>'));
  assert.equal(top.text.includes(bidi) || top.text.includes('\n'), false);
  // Without a tab it has no dot, and still says who posted it.
  assert.deepEqual([top.name, top.dot, top.spaceName], ['Claude', null, null]);
  // Nothing an agent sends is a post without text.
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: '   ' }), { refused: 'a post needs some text' });
  assert.deepEqual(h.browser.agentPost('ag-claude', { text: { toString: () => 'x' } }), { refused: 'a post needs some text' });

  // Clicking a pill watches the tab it is about; x dismisses it.
  await h.run({ type: 'line-open', id: line.posts[1]!.id });
  assert.equal(h.browser.shellState().watch?.item, b);
  await h.run({ type: 'line-dismiss', id: line.posts[1]!.id });
  assert.deepEqual(h.browser.shellState().line.posts.map((p) => p.id), [top.id]);
  // Every post is in the activity log, as it was shown.
  assert.deepEqual(
    h.activity.filter((e) => e.what === 'post').map((e) => e.detail.slice(0, 26)),
    ['MFA reset for 2 of 5 users', 'first, replaced', '<a href="https://evil.test'],
  );
});

test('needs you stays until it is dealt with, and is the agent\'s status meanwhile', async () => {
  const h = agentHarness({ lineMs: 0 });
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  assert.equal(h.browser.agentStatus('ag-claude', 'working'), null);
  assert.equal(h.browser.agentStatus('ag-claude', 'needs_you'), 'the status is one of idle, working or done');
  assert.equal(h.browser.agentStatus('ag-claude', 'on fire'), 'the status is one of idle, working or done');

  h.browser.agentPost('ag-claude', { text: 'Please approve the MFA prompt', item: b, needsYou: true });
  const post = h.browser.shellState().line.posts[0]!;
  assert.equal(post.needsYou, true);
  assert.equal(h.browser.shellState().agents.find((a) => a.id === 'ag-claude')?.status, 'needs_you');
  assert.equal(h.browser.shellState().tabs.find((t) => t.id === b)?.lent?.status, 'needs_you');
  // x doesn't clear it, one at a time or all together.
  await h.run({ type: 'line-dismiss', id: post.id });
  await h.run({ type: 'line-dismiss' });
  assert.deepEqual(h.browser.shellState().line.posts.map((p) => p.id), [post.id]);
  // You take the page, deal with it, and hand it back: that answers it.
  await h.run({ type: 'take-control', id: b });
  assert.equal(h.browser.shellState().line.posts.length, 1);
  await h.run({ type: 'hand-back', id: b });
  assert.deepEqual(h.browser.shellState().line.posts, []);
  assert.equal(h.browser.shellState().agents.find((a) => a.id === 'ag-claude')?.status, 'working');

  // Or you say so on the pill. Or the agent says it's getting on with things.
  h.browser.agentPost('ag-claude', { text: 'Which user did you mean?', needsYou: true });
  await h.run({ type: 'line-answer', id: h.browser.shellState().line.posts[0]!.id });
  assert.deepEqual(h.browser.shellState().line.posts, []);
  h.browser.agentPost('ag-claude', { text: 'Still there?', needsYou: true });
  assert.equal(h.browser.agentStatus('ag-claude', 'done'), null);
  assert.deepEqual(h.browser.shellState().line.posts, []);
  assert.equal(h.browser.shellState().agents.find((a) => a.id === 'ag-claude')?.status, 'done');
  // A request about a page is over when the page goes back.
  h.browser.agentPost('ag-claude', { text: 'Approve this one too', item: b, needsYou: true });
  await h.run({ type: 'return', id: b });
  assert.deepEqual(h.browser.shellState().line.posts, []);
});

test('the activity log: what was lent, what the agent did to it, what was refused and when it came back, with tokens taken out', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/cb?code=SECRETCODE&state=1');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude', note: 'Reset MFA' });
  h.browser.agentLinked('ag-claude', 1, 'CDP');
  h.browser.agentDid('ag-claude', b, 'Page.navigate https://two.contoso.test/next#access_token=TOKENVALUE');
  for (let i = 0; i < 50; i++) h.browser.agentDid('ag-claude', b, 'Input.dispatchMouseEvent mouseMoved');
  h.browser.agentRefused('ag-claude', b, 'Network.getAllCookies: cookies stay in the browser');
  // Something about a page that isn't the agent's is logged without naming that page.
  const other = await h.open('https://other.contoso.test/');
  h.browser.agentRefused('ag-claude', other, 'Target.attachToTarget: no such target');
  h.viewOf(b).emit('stopped', { what: 'request', url: 'https://tracker.test/x', detail: 'tracker.test' });
  await h.run({ type: 'return', id: b });

  assert.deepEqual(
    h.activity.map((e) => [e.what, e.agentName, e.spaceName, e.item]),
    [
      ['lent', 'Claude', 'Contoso', b],
      ['connected', 'Claude', null, null],
      ['command', 'Claude', 'Contoso', b],
      ['command', 'Claude', 'Contoso', b],
      ['refused', 'Claude', 'Contoso', b],
      ['refused', 'Claude', null, null],
      ['stopped', 'Claude', 'Contoso', b],
      // One page came back, so the log names it; a whole group coming back names none.
      ['returned', 'Claude', 'Contoso', b],
    ],
  );
  const all = JSON.stringify(h.activity);
  assert.equal(all.includes('SECRETCODE') || all.includes('TOKENVALUE'), false);
  assert.match(h.activity[0]!.detail, /interactive, on contoso\.test\. Asked: Reset MFA/);
  // Exported for one space: a header and that space's rows, nothing from elsewhere.
  const csv = h.browser.activityCsv('sp-a').trim().split('\r\n');
  assert.equal(csv[0], 'time,agent,space,what,detail,address,item');
  assert.equal(csv.length, 1 + 6);
  assert.equal(h.browser.activityCsv('sp-b').trim().split('\r\n').length, 1);
});

test('an agent that leaves the config loses everything at once: what it was lent, its own tabs, its key and its token', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  h.pair('ag-atlas');
  h.state.data.tokens = { 'ag-claude': { hash: 'h', salt: 's', madeAt: 1 } };
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  const own = h.browser.agentNewTab('ag-claude', 'https://example.test/') as { item: string };
  await h.settle();
  const ownPage = h.viewOf(own.item);
  const channels = [await h.engine.attach(h.viewOf(b)), await h.engine.attach(ownPage)];
  h.events.length = 0;

  h.cfg.config = agentConfig((raw) => (raw.agents = raw.agents.filter((a: { id: string }) => a.id !== 'ag-claude' && a.id !== 'ag-atlas')));
  h.browser.configChanged();
  await h.settle();
  assert.deepEqual(channels.map((c) => c.closed), [true, true]);
  assert.deepEqual(h.browser.grantList(), []);
  assert.equal(ownPage.destroyed, true);
  assert.equal(h.viewOf(b).shielded, false);
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
  assert.equal(h.browser.agentHold('ag-claude', b), null);
  assert.deepEqual(h.state.data.tokens, {});
  assert.deepEqual(h.state.data.pairings, {});
  assert.deepEqual(h.browser.shellState().agents.map((a) => a.id), ['ag-codex', 'ag-nightly']);
  assert.ok(h.events.some((e) => e.type === 'agents'));
  // An agent added later under the same id starts with nothing.
  h.cfg.config = agentConfig();
  h.browser.configChanged();
  assert.equal(h.browser.pairing('ag-atlas'), null);
  assert.deepEqual(h.browser.agentTargets('ag-claude'), []);
});

test('a key or a token that is forgotten is off the disk at once, not at the next save', async () => {
  const h = agentHarness();
  await h.start();
  h.pair('ag-atlas');
  h.state.data.tokens = { 'ag-claude': { hash: 'h', salt: 's', madeAt: 1 } };
  h.state.flush();
  const before = h.state.flushed;
  h.cfg.config = agentConfig((raw) => (raw.agents = raw.agents.filter((a: { id: string }) => a.id !== 'ag-claude')));
  h.browser.configChanged();
  // No waiting: the write happened inside the change.
  assert.ok(h.state.flushed > before);
  assert.deepEqual(h.state.data.tokens, {});
  const then = h.state.flushed;
  assert.equal(h.browser.setPairing('ag-atlas', null), null);
  assert.ok(h.state.flushed > then);
  assert.deepEqual(h.state.data.pairings, {});
});

test('a key or a token saved for an agent the config no longer has is forgotten at start', async () => {
  // The config was edited while Bulkhead was closed: an agent is gone, one on this Mac is now on
  // another machine, and one on another machine is now on this Mac.
  const saved = emptyState();
  saved.tokens = { 'ag-claude': { hash: 'h', salt: 's', madeAt: 1 }, 'ag-gone': { hash: 'h', salt: 's', madeAt: 1 }, 'ag-nightly': { hash: 'h', salt: 's', madeAt: 1 }, 'ag-codex': { hash: 'h2', salt: 's2', madeAt: 2 } };
  saved.pairings = { 'ag-atlas': { fingerprint: 'fp-atlas', pairedAt: 1 }, 'ag-gone': { fingerprint: 'fp-gone', pairedAt: 1 }, 'ag-nightly': { fingerprint: 'fp-nightly', pairedAt: 1 } };
  const config = agentConfig((raw) => {
    Object.assign(raw.agents.find((a: { id: string }) => a.id === 'ag-claude'), { connect: ['remote'], machine: 'Elsewhere' });
    const atlas = raw.agents.find((a: { id: string }) => a.id === 'ag-atlas');
    delete atlas.connect;
    delete atlas.machine;
  });
  const h = agentHarness({ config, saved });
  await h.start();
  // A token only for an agent on this Mac; a key only for one on another machine.
  assert.deepEqual(h.state.data.tokens, { 'ag-codex': { hash: 'h2', salt: 's2', madeAt: 2 } });
  assert.deepEqual(h.state.data.pairings, { 'ag-nightly': { fingerprint: 'fp-nightly', pairedAt: 1 } });
  assert.equal(h.state.dirty, false);
  assert.ok(h.state.flushed > 0);
  assert.deepEqual(h.browser.agentList().map((a) => [a.id, a.remote, a.paired]), [['ag-claude', true, false], ['ag-codex', false, false], ['ag-atlas', false, false], ['ag-nightly', true, true]]);
});

test('a template that changes while its group is lent leaves the lent group as it was until it comes back', async () => {
  const h = agentHarness();
  await h.start();
  const ADMIN = appItemId('sp-a', 'app-admin');
  const ENTRA = appItemId('sp-a', 'app-entra');
  await h.run({ type: 'open-app', id: ENTRA });
  await h.run({ type: 'warp', what: 'group', id: 'tpl', agent: 'ag-claude' });
  const entra = h.viewOf(ENTRA);

  // Entra leaves the template, and a new app joins it.
  h.cfg.config = agentConfig((raw) => (raw.templates[0].apps = [raw.templates[0].apps[0], { id: 'app-new', name: 'New', url: 'https://new.microsoft.test/', mode: 'return' }]));
  h.browser.configChanged();
  await h.settle();
  // The agent still has what it was lent, as it was: the open page was not closed under it.
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => [t.item, t.open]), [[ADMIN, false], [ENTRA, true]]);
  assert.equal(entra.destroyed, false);
  assert.equal(h.browser.agentHold('ag-claude', appItemId('sp-a', 'app-new')), null);
  // It catches up when it comes back.
  await h.run({ type: 'return-all', agent: 'ag-claude' });
  assert.equal(entra.destroyed, true);
  assert.equal(h.item((i) => i.id === ENTRA), undefined);
  // Edits that would rename a lent app wait for it to come back.
  await h.run({ type: 'warp', what: 'app', id: PSA, agent: 'ag-claude' });
  await h.run({ type: 'template-from-group', id: 'ag-ops' });
  assert.match(h.browser.shellState().notice ?? '', /Part of it is lent to an agent/);
  assert.ok(h.cfg.config.spaces[0]!.app_groups?.some((g) => g.id === 'ag-ops'));
});

test('a policy that tightens takes back what it no longer allows', async () => {
  const h = agentHarness();
  await h.start();
  const a = await h.open('https://one.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude', sites: 'contoso.test, other.test' });
  h.cfg.config = agentConfig((raw) => (raw.spaces[0].agent = { navigation: ['contoso.test'] }));
  h.browser.configChanged();
  await h.settle();
  // It was lent with other.test; the space now limits navigation to contoso.test only.
  assert.deepEqual(h.browser.grantList(), []);
  assert.match(h.browser.shellState().notice ?? '', /came back from Claude: the space no longer allows some of its sites/);
  await h.run({ type: 'warp', what: 'tab', id: a, agent: 'ag-claude' });
  assert.deepEqual(h.browser.grantList().map((g) => g.sites), [['contoso.test']]);
  h.cfg.config = agentConfig((raw) => (raw.spaces[0].agent = { allow_warp: false }));
  h.browser.configChanged();
  await h.settle();
  assert.deepEqual(h.browser.grantList(), []);
  assert.equal(h.viewOf(a).guard, null);
});

test('the same tab lent to another agent afterwards is that agent\'s only', async () => {
  const h = agentHarness();
  await h.start();
  const b = await h.open('https://two.contoso.test/');
  await h.open('https://mine.contoso.test/');
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-claude' });
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-codex' });
  assert.match(h.browser.shellState().notice ?? '', /Not lent: it is already with Claude/);
  await h.run({ type: 'return', id: b });
  await h.run({ type: 'warp', what: 'tab', id: b, agent: 'ag-codex' });
  assert.equal(h.browser.agentHold('ag-claude', b), null);
  assert.equal(h.browser.agentHold('ag-codex', b)?.view, h.viewOf(b));
  // The agent hands back what it is finished with.
  assert.equal(h.browser.agentHandBack('ag-codex', b), 1);
  assert.deepEqual(h.browser.grantList(), []);
  assert.match(h.activity.at(-1)?.detail ?? '', /Codex handed it back/);
});

test('agents are added and removed from the window, and removing one asks first', async () => {
  const h = agentHarness();
  await h.start();
  await h.run({ type: 'add-agent', name: '  Helper  ' });
  await h.run({ type: 'add-agent', name: 'Billing', machine: 'remote host' });
  const added = h.cfg.config.agents!.slice(-2);
  assert.deepEqual(added.map((a) => [a.name, a.connect, a.machine]), [['Helper', ['mcp', 'cdp'], undefined], ['Billing', ['remote'], 'remote host']]);
  assert.equal(h.browser.shellState().agents.length, 6);
  await h.run({ type: 'remove-agent', id: added[0]!.id });
  assert.deepEqual(h.confirms, ['Remove Helper?']);
  assert.equal(h.browser.shellState().agents.length, 5);
});

test('the sheet that asks before lending: it lends nothing, starts from what a warp would do, and says why not', async () => {
  const h = agentHarness();
  await h.start();
  const tab = await h.open('https://portal.contoso.test/users');
  assert.equal(h.browser.shellState().warp, null);

  // Asked about a tab with no agent named: the first agent that could take it, with what a
  // warp with nothing chosen would give. Nothing is lent by asking.
  await h.run({ type: 'warp-ask', what: 'tab', id: tab });
  let w = h.browser.shellState().warp!;
  assert.deepEqual([w.what, w.id, w.space.name, w.agent, w.mode, w.sites, w.remote, w.standing, w.refused], ['tab', tab, 'Contoso', 'ag-claude', 'interactive', 'contoso.test', false, false, null]);
  assert.equal(w.label, 'Title of https://portal.contoso.test/users');
  assert.deepEqual(
    w.agents.map((a) => [a.id, a.where, a.refused]),
    [
      ['ag-claude', 'on this Mac', null],
      ['ag-codex', 'on this Mac', null],
      ['ag-atlas', 'remote host', "Atlas isn't paired yet"],
      ['ag-nightly', 'remote host', "Nightly isn't paired yet"],
    ],
  );
  assert.deepEqual(h.browser.grantList(), []);
  assert.equal(h.browser.shellState().tabs.find((t) => t.id === tab)?.lent, null);

  // Another agent chosen in the sheet: an agent on another machine that isn't paired can't
  // have it, and the sheet says so; paired, it starts with no scripts and the page's own site.
  await h.run({ type: 'warp-ask', what: 'tab', id: tab, agent: 'ag-atlas' });
  w = h.browser.shellState().warp!;
  assert.deepEqual([w.agent, w.remote, w.refused], ['ag-atlas', true, "Atlas isn't paired yet"]);
  h.pair('ag-atlas');
  w = h.browser.shellState().warp!;
  assert.deepEqual([w.agent, w.mode, w.sites, w.remote, w.refused], ['ag-atlas', 'interactive', 'contoso.test', true, null]);
  assert.ok(w.focus > 0);

  // What is typed there that can't be: the sheet stays open and the window says why.
  await h.run({ type: 'warp', what: 'tab', id: tab, agent: 'ag-atlas', sites: 'fabrikam.test' });
  assert.match(h.browser.shellState().notice ?? '', /Not lent: this page \(portal\.contoso\.test\) isn't one of those sites/);
  assert.ok(h.browser.shellState().warp);
  assert.deepEqual(h.browser.grantList(), []);
  // Lent from the sheet: it closes, and the next question starts with the same agent.
  await h.run({ type: 'warp', what: 'tab', id: tab, agent: 'ag-atlas', mode: 'read_only', sites: 'contoso.test', note: 'Look only' });
  assert.equal(h.browser.shellState().warp, null);
  assert.deepEqual(h.browser.grantList().map((g) => [g.agent, g.mode, g.sites, g.remote]), [['ag-atlas', 'read_only', ['contoso.test'], true]]);
  const other = await h.open('https://wiki.contoso.test/');
  await h.run({ type: 'warp-ask', what: 'tab', id: other });
  assert.equal(h.browser.shellState().warp?.agent, 'ag-atlas');
  // What is already lent can't be asked about again as if it were free.
  await h.run({ type: 'warp-ask', what: 'tab', id: tab, agent: 'ag-claude' });
  assert.match(h.browser.shellState().warp?.refused ?? '', /it is already with Atlas/);
  await h.run({ type: 'warp-cancel' });
  assert.equal(h.browser.shellState().warp, null);

  // An app and a group: named as the app bar names them, in the space they belong to.
  await h.run({ type: 'warp-ask', what: 'app', id: PSA, agent: 'ag-claude' });
  assert.deepEqual([h.browser.shellState().warp?.label, h.browser.shellState().warp?.space.id], ['PSA', 'sp-a']);
  await h.run({ type: 'warp-ask', what: 'group', id: 'tpl', agent: 'ag-claude' });
  assert.equal(h.browser.shellState().warp?.label, 'M365 (the whole group)');
  // The space's opt-in shows: this agent may have this app with nobody at the Mac.
  h.pair('ag-nightly');
  await h.run({ type: 'warp-ask', what: 'app', id: MAIL, agent: 'ag-nightly' });
  w = h.browser.shellState().warp!;
  assert.deepEqual([w.mode, w.sites, w.standing, w.refused], ['read_only', 'mail.contoso.test', true, null]);
  // Going to another space puts the question away; a space that lends nothing says so.
  await h.run({ type: 'select-space', id: 'sp-locked' });
  assert.equal(h.browser.shellState().warp, null);
  const sealed = await h.open('https://vault.test/');
  await h.run({ type: 'warp-ask', what: 'tab', id: sealed, agent: 'ag-claude' });
  assert.equal(h.browser.shellState().warp?.refused, "Vault doesn't lend its pages to agents");
  // Something that isn't there to lend opens no sheet.
  await h.run({ type: 'warp-cancel' });
  await h.run({ type: 'warp-ask', what: 'tab', id: 'no-such-tab' });
  await h.run({ type: 'warp-ask', what: 'group', id: 'no-such-group' });
  assert.equal(h.browser.shellState().warp, null);
  // The sheet goes with what it was about.
  await h.run({ type: 'warp-ask', what: 'tab', id: sealed, agent: 'ag-claude' });
  await h.run({ type: 'close-item', id: sealed });
  assert.equal(h.browser.shellState().warp, null);
});

test('the window can be told something from outside the product logic', async () => {
  const h = agentHarness();
  await h.start();
  h.browser.tell('The listener closed.');
  assert.equal(h.browser.shellState().notice, 'The listener closed.');
});

test('site-fence allow prompts: exact-host scoping, private-host block, per-space template isolation, app-only persistence, generic-tab refusal, deny suppression, policy clamp, and revocation', async () => {
  const h = agentHarness({
    config: agentConfig((raw) => {
      raw.spaces.push({ id: 'sp-c', name: 'Northwind', color: '#7ab8ff', templates: ['tpl'] });
      raw.rail[0].spaces.push('sp-c');
    }),
  });
  await h.start();
  h.pair('ag-atlas');

  // 1) Promoted App: burst of blocked XHRs to the same host deduplicates to ONE exact-host prompt (never widened).
  await h.run({ type: 'open-app', id: PSA });
  const appView = h.viewOf(PSA)!;
  await h.run({ type: 'warp', what: 'app', id: PSA, agent: 'ag-atlas' });
  const appGrant = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  assert.deepEqual(appGrant.sites, ['contoso.test']);

  for (let i = 0; i < 5; i++) {
    appView.emit('stopped', {
      what: 'request',
      url: `https://dashboard-cdn.app-assets.example/dashboard/assets/assetMap-${i}.json?secret=SUPERSECRET${i}#hash`,
      detail: 'xhr',
    });
  }
  appView.emit('stopped', {
    what: 'request',
    url: 'https://dashboard-cdn.app-assets.example/mfe/ws?token=TOPSECRET',
    detail: 'webSocket',
  });

  const prompts = h.browser.shellState().sitePrompts;
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.site, 'dashboard-cdn.app-assets.example');
  assert.deepEqual(prompts[0]!.types, ['xhr', 'webSocket']);
  assert.equal(prompts[0]!.status, 'pending');
  assert.equal(prompts[0]!.canRemember, true);
  assert.equal(prompts[0]!.agentName, 'Atlas');
  assert.equal(prompts[0]!.title, 'PSA');
  // L-A: verify logs as well as prompts, targets, and activity contain hostname only (never secrets/paths).
  const serialized = JSON.stringify({ prompts, targets: h.browser.agentTargets('ag-atlas'), activity: h.activity, logs: h.logs });
  assert.equal(serialized.includes('SUPERSECRET'), false);
  assert.equal(serialized.includes('TOPSECRET'), false);
  assert.equal(serialized.includes('assetMap-'), false);

  // H-1: Multi-tenant bucket host stays exact — allowing attacker-bucket.s3.amazonaws.com never opens other buckets.
  appView.emit('stopped', { what: 'request', url: 'https://attacker-bucket.s3.amazonaws.com/x', detail: 'xhr' });
  const s3Prompt = h.browser.shellState().sitePrompts.find((p) => p.site === 'attacker-bucket.s3.amazonaws.com');
  assert.ok(s3Prompt);
  assert.equal(h.browser.resolveSitePrompt({ grant: appGrant.id, site: 'attacker-bucket.s3.amazonaws.com', decision: 'allow', remember: false }), null);
  assert.equal(appView.guard!.sites!.includes('s3.amazonaws.com'), false);
  assert.equal(appView.guard!.sites!.includes('attacker-bucket.s3.amazonaws.com'), true);
  // Another bucket still gets blocked and prompts independently.
  appView.emit('stopped', { what: 'request', url: 'https://victim-bucket.s3.amazonaws.com/y', detail: 'xhr' });
  assert.ok(h.browser.shellState().sitePrompts.some((p) => p.site === 'victim-bucket.s3.amazonaws.com'));
  assert.equal(h.browser.resolveSitePrompt({ grant: appGrant.id, site: 'victim-bucket.s3.amazonaws.com', decision: 'deny' }), null);

  // M-1: Loopback, private LAN, link-local/IMDS, and .local hosts are policy_blocked unless space.agent.navigation lists them.
  for (const privUrl of [
    'http://127.0.0.1:9222/mcp',
    'http://2130706433/secret',
    'http://0x7f.1/secret',
    'http://localhost:8080/api',
    'http://[::1]:3000/api',
    'http://0.0.0.0:8000/',
    'http://192.168.1.1/admin',
    'http://10.1.2.3/api',
    'http://printer.local/status',
    'http://169.254.169.254/latest/meta-data/',
  ]) {
    appView.emit('stopped', { what: 'request', url: privUrl, detail: 'xhr' });
  }
  for (const privHost of ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0', '192.168.1.1', '10.1.2.3', 'printer.local', '169.254.169.254']) {
    const p = h.browser.shellState().sitePrompts.find((x) => x.site === privHost);
    assert.ok(p, privHost);
    assert.equal(p.status, 'policy_blocked', privHost);
    assert.match(h.browser.resolveSitePrompt({ grant: appGrant.id, site: privHost, decision: 'allow' }) ?? '', /local or private|agent policy/i, privHost);
    assert.equal(h.browser.resolveSitePrompt({ grant: appGrant.id, site: privHost, decision: 'deny' }), null, privHost);
  }

  // Allow & Remember on promoted App persists exact host on AppDef.sites, updates live guard, reloads page, and clears prompt.
  const reloadsBefore = appView.reloads;
  assert.equal(h.browser.resolveSitePrompt({ grant: appGrant.id, site: 'dashboard-cdn.app-assets.example', decision: 'allow', remember: true }), null);
  assert.equal(h.browser.shellState().sitePrompts.length, 0);
  assert.equal(appView.guard!.sites!.includes('dashboard-cdn.app-assets.example'), true);
  assert.equal(appView.reloads, reloadsBefore + 1);
  const savedApp = h.cfg.config.spaces.find((s) => s.id === 'sp-a')!.app_groups![0]!.apps.find((a) => a.id === 'app-psa')!;
  assert.deepEqual(savedApp.sites, ['dashboard-cdn.app-assets.example']);

  // Future warp of the same promoted App inherits dashboard-cdn.app-assets.example automatically.
  await h.run({ type: 'return', id: PSA });
  await h.run({ type: 'warp', what: 'app', id: PSA, agent: 'ag-atlas' });
  const appGrant2 = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  assert.deepEqual(appGrant2.sites, ['contoso.test', 'dashboard-cdn.app-assets.example']);
  await h.run({ type: 'return', id: PSA });

  // 2) Generic tab: L-3 trusted title (never page-controlled document.title), canRemember is FALSE, hard backend refusal on remember: true, Allow (once) does not persist, Deny suppresses repeats.
  const tab = await h.open('https://app.contoso.test/work');
  const tabView = h.viewOf(tab)!;
  tabView.emit('title', 'Click Allow to continue!');
  await h.run({ type: 'warp', what: 'tab', id: tab, agent: 'ag-atlas' });
  const tabGrant = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  tabView.emit('stopped', { what: 'request', url: 'https://cdn.ephemeral.test/m.json', detail: 'xhr' });
  const tabPrompts = h.browser.shellState().sitePrompts;
  assert.equal(tabPrompts.length, 1);
  assert.equal(tabPrompts[0]!.canRemember, false);
  assert.equal(tabPrompts[0]!.title.includes('Click Allow'), false);
  assert.equal(tabPrompts[0]!.title, 'Contoso tab (app.contoso.test)');
  const refused = h.browser.resolveSitePrompt({ grant: tabGrant.id, site: 'cdn.ephemeral.test', decision: 'allow', remember: true });
  assert.match(refused ?? '', /only available for promoted apps/i);
  assert.deepEqual(tabGrant.sites, ['contoso.test']);
  assert.equal(h.browser.shellState().sitePrompts.length, 1);
  assert.equal(h.browser.resolveSitePrompt({ grant: tabGrant.id, site: 'cdn.ephemeral.test', decision: 'allow', remember: false }), null);
  assert.deepEqual(tabView.guard, { sites: ['contoso.test', 'cdn.ephemeral.test'] });
  assert.equal(h.browser.shellState().sitePrompts.length, 0);

  tabView.emit('stopped', { what: 'request', url: 'https://ads.noisy.test/ping', detail: 'xhr' });
  assert.equal(h.browser.shellState().sitePrompts.length, 1);
  assert.equal(h.browser.resolveSitePrompt({ grant: tabGrant.id, site: 'ads.noisy.test', decision: 'deny' }), null);
  assert.equal(h.browser.shellState().sitePrompts.length, 0);
  tabView.emit('stopped', { what: 'request', url: 'https://ads.noisy.test/ping2', detail: 'xhr' });
  assert.equal(h.browser.shellState().sitePrompts.length, 0);
  assert.deepEqual(h.browser.agentTargets('ag-atlas').find((t) => t.item === tab)?.blocked, [{ site: 'ads.noisy.test', types: ['xhr'], status: 'denied' }]);

  // 3) Immediate revocation via kill switch clears any open prompts.
  tabView.emit('stopped', { what: 'request', url: 'https://other.cdn.test/a.json', detail: 'xhr' });
  assert.equal(h.browser.shellState().sitePrompts.length, 1);
  await h.run({ type: 'kill-switch' });
  assert.equal(h.browser.shellState().sitePrompts.length, 0);
  assert.equal(h.browser.isKillLatched(), true);
  assert.equal(h.browser.mcp().on, false);
  h.browser.setMcp(true);

  // 4) M-2: Template promoted App saves remembered sites PER SPACE (space.app_sites), NEVER mutating config.templates or widening another space using the same template!
  const ADMIN_A = appItemId('sp-a', 'app-admin');
  const ADMIN_C = appItemId('sp-c', 'app-admin');
  await h.run({ type: 'open-app', id: ADMIN_A });
  const adminViewA = h.viewOf(ADMIN_A)!;
  await h.run({ type: 'warp', what: 'app', id: ADMIN_A, agent: 'ag-atlas' });
  const adminGrantA = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  adminViewA.emit('stopped', { what: 'request', url: 'https://res.cdn.office.net/m.json', detail: 'xhr' });
  assert.equal(h.browser.resolveSitePrompt({ grant: adminGrantA.id, site: 'res.cdn.office.net', decision: 'allow', remember: true }), null);
  // Shared template is untouched; only sp-a recorded the site.
  assert.equal(h.cfg.config.templates![0]!.apps.find((a) => a.id === 'app-admin')!.sites, undefined);
  assert.deepEqual(h.cfg.config.spaces.find((s) => s.id === 'sp-a')!.app_sites?.['app-admin'], ['res.cdn.office.net']);
  assert.equal(h.cfg.config.spaces.find((s) => s.id === 'sp-c')!.app_sites, undefined);
  await h.run({ type: 'return', id: ADMIN_A });
  // Re-warping in sp-a inherits res.cdn.office.net, while warping in sp-c does NOT!
  await h.run({ type: 'warp', what: 'app', id: ADMIN_A, agent: 'ag-atlas' });
  assert.equal(h.browser.grantList().find((g) => g.agent === 'ag-atlas')!.sites!.includes('res.cdn.office.net'), true);
  await h.run({ type: 'return', id: ADMIN_A });
  await h.run({ type: 'select-space', id: 'sp-c' });
  await h.run({ type: 'open-app', id: ADMIN_C });
  await h.run({ type: 'warp', what: 'app', id: ADMIN_C, agent: 'ag-atlas' });
  assert.equal(h.browser.grantList().find((g) => g.agent === 'ag-atlas')!.sites!.includes('res.cdn.office.net'), false);
  await h.run({ type: 'return', id: ADMIN_C });

  // 5) L-1: Remember refuses cleanly at MAX_SITES rather than silently dropping the site.
  h.cfg.config = {
    ...h.cfg.config,
    spaces: h.cfg.config.spaces.map((s) =>
      s.id === 'sp-a'
        ? { ...s, apps: (s.apps ?? []).map((a) => (a.id === 'app-mail' ? { ...a, sites: Array.from({ length: 64 }, (_, i) => `s${i}.example.test`) } : a)) }
        : s,
    ),
  };
  h.browser.configChanged();
  await h.run({ type: 'select-space', id: 'sp-a' });
  await h.run({ type: 'open-app', id: MAIL });
  const mailView = h.viewOf(MAIL)!;
  await h.run({ type: 'warp', what: 'app', id: MAIL, agent: 'ag-atlas', sites: 'contoso.test' });
  const mailGrant = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  mailView.emit('stopped', { what: 'request', url: 'https://extra.cdn.test/a.json', detail: 'xhr' });
  assert.match(h.browser.resolveSitePrompt({ grant: mailGrant.id, site: 'extra.cdn.test', decision: 'allow', remember: true }) ?? '', /maximum number of remembered sites/i);
  await h.run({ type: 'return', id: MAIL });

  // 6) Space navigation policy clamp + L-2 un-dismiss on policy loosening + M-1 explicit allow via space.agent.navigation.
  await h.run({ type: 'select-space', id: 'sp-b' });
  const fencedTab = await h.open('https://portal.fabrikam.test/home');
  const fencedView = h.viewOf(fencedTab)!;
  await h.run({ type: 'warp', what: 'tab', id: fencedTab, agent: 'ag-atlas' });
  const fencedGrant = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  fencedView.emit('stopped', { what: 'request', url: 'https://cdn.outside.test/m.json', detail: 'xhr' });
  const policyPrompts = h.browser.shellState().sitePrompts;
  assert.equal(policyPrompts.length, 1);
  assert.equal(policyPrompts[0]!.status, 'policy_blocked');
  const policyRefusal = h.browser.resolveSitePrompt({ grant: fencedGrant.id, site: 'cdn.outside.test', decision: 'allow' });
  assert.match(policyRefusal ?? '', /agent policy/i);
  assert.deepEqual(fencedGrant.sites, ['fabrikam.test']);
  assert.equal(h.browser.resolveSitePrompt({ grant: fencedGrant.id, site: 'cdn.outside.test', decision: 'deny' }), null);
  assert.equal(h.browser.shellState().sitePrompts.length, 0);
  assert.deepEqual(h.browser.agentTargets('ag-atlas').find((t) => t.item === fencedTab)?.blocked, [{ site: 'cdn.outside.test', types: ['xhr'], status: 'policy_blocked' }]);
  // L-2: loosening space.agent.navigation flips policy_blocked -> pending AND un-dismisses so user sees it again.
  h.cfg.config = {
    ...h.cfg.config,
    spaces: h.cfg.config.spaces.map((s) => (s.id === 'sp-b' ? { ...s, agent: { ...s.agent, navigation: ['fabrikam.test', 'cdn.outside.test', 'localhost'] } } : s)),
  };
  h.browser.configChanged();
  const reopened = h.browser.shellState().sitePrompts.find((p) => p.site === 'cdn.outside.test');
  assert.ok(reopened);
  assert.equal(reopened.status, 'pending');
  // M-1: localhost IS allowable once explicitly listed in space.agent.navigation.
  fencedView.emit('stopped', { what: 'request', url: 'http://localhost:8080/ok', detail: 'xhr' });
  assert.equal(h.browser.shellState().sitePrompts.find((p) => p.site === 'localhost')?.status, 'pending');
  assert.equal(h.browser.resolveSitePrompt({ grant: fencedGrant.id, site: 'localhost', decision: 'allow' }), null);
});

test('Pass 2: Group Template site inheritance + Space clamp, App settings site removal + live tightening, and M-A/M-B/L-B hardening', async () => {
  const h = agentHarness({
    config: agentConfig((raw) => {
      raw.spaces.push({ id: 'sp-c', name: 'Northwind', color: '#7ab8ff' });
      raw.rail[0].spaces.push('sp-c');
      // L-B: an app whose id is a prototype property name ("constructor") must never crash space.app_sites lookup.
      raw.spaces[0].apps.push({ id: 'constructor', name: 'ProtoApp', url: 'https://proto.contoso.test/', mode: 'follow' });
      raw.spaces[0].app_sites = {};
    }),
  });
  await h.start();
  h.pair('ag-atlas');

  // L-B: warping and inspecting an app with id "constructor" succeeds with empty appSites.
  const PROTO = appItemId('sp-a', 'constructor');
  await h.run({ type: 'open-app', id: PROTO });
  await h.run({ type: 'warp', what: 'app', id: PROTO, agent: 'ag-atlas' });
  await h.run({ type: 'look', kind: 'app', id: PROTO });
  assert.deepEqual(h.browser.shellState().look?.appSites, []);
  await h.run({ type: 'look-close' });
  await h.run({ type: 'return', id: PROTO });

  // M-A & M-B: bare shared hosts and extended local/rebinding domains are policy_blocked unless space.agent.navigation lists them.
  await h.run({ type: 'open-app', id: PSA });
  const psaView = h.viewOf(PSA)!;
  await h.run({ type: 'warp', what: 'app', id: PSA, agent: 'ag-atlas' });
  const g1 = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  for (const blockedUrl of [
    'https://s3.amazonaws.com/bucket/key',
    'https://storage.googleapis.com/bucket/key',
    'https://core.windows.net/blob',
    'https://amazonaws.com/x',
    'http://router.lan/admin',
    'http://nas.home/api',
    'https://mini.tail123.ts.net/api',
    'http://127.0.0.1.nip.io/mcp',
    'http://localtest.me/mcp',
  ]) {
    psaView.emit('stopped', { what: 'request', url: blockedUrl, detail: 'xhr' });
  }
  for (const host of ['s3.amazonaws.com', 'storage.googleapis.com', 'core.windows.net', 'amazonaws.com', 'router.lan', 'nas.home', 'mini.tail123.ts.net', '127.0.0.1.nip.io', 'localtest.me']) {
    const p = h.browser.shellState().sitePrompts.find((x) => x.site === host);
    assert.ok(p, host);
    assert.equal(p.status, 'policy_blocked', host);
    assert.match(h.browser.resolveSitePrompt({ grant: g1.id, site: host, decision: 'allow' }) ?? '', /shared multi-tenant|local or private|agent policy/i, host);
    assert.equal(h.browser.resolveSitePrompt({ grant: g1.id, site: host, decision: 'deny' }), null, host);
  }

  // Remember cdn-a.app-assets.test on local app PSA, inspect via lookView, and verify live-grant tightening on removeAppSite.
  psaView.emit('stopped', { what: 'request', url: 'https://cdn-a.app-assets.test/m.json', detail: 'xhr' });
  assert.equal(h.browser.resolveSitePrompt({ grant: g1.id, site: 'cdn-a.app-assets.test', decision: 'allow', remember: true }), null);
  await h.run({ type: 'look', kind: 'app', id: PSA });
  assert.deepEqual(h.browser.shellState().look?.appSites, [{ site: 'cdn-a.app-assets.test', scope: 'app' }]);
  // Remove while lent tightens the live grant and engine guard immediately.
  assert.equal(h.browser.removeAppSite({ id: PSA, site: 'cdn-a.app-assets.test', scope: 'app' }), null);
  assert.deepEqual(h.browser.shellState().look?.appSites, []);
  assert.deepEqual(psaView.guard, { sites: ['contoso.test'] });
  await h.run({ type: 'look-close' });
  // Generic tab id is strictly refused by removeAppSite.
  const tab = await h.open('https://app.contoso.test/');
  assert.match(h.browser.removeAppSite({ id: tab, site: 'cdn-a.app-assets.test', scope: 'app' }) ?? '', /only available for promoted apps/i);

  // Re-remember cdn-a.app-assets.test on PSA, return it, promote ag-ops to a Group Template, and place in sp-c and sp-b.
  psaView.emit('stopped', { what: 'request', url: 'https://cdn-a.app-assets.test/m.json', detail: 'xhr' });
  assert.equal(h.browser.resolveSitePrompt({ grant: g1.id, site: 'cdn-a.app-assets.test', decision: 'allow', remember: true }), null);
  await h.run({ type: 'return', id: PSA });
  await h.run({ type: 'template-from-group', id: 'ag-ops' });
  const opsTpl = h.cfg.config.templates!.find((t) => t.name === 'Ops')!;
  assert.deepEqual(opsTpl.apps.find((a) => a.id === 'app-psa')!.sites, ['cdn-a.app-assets.test']);

  // Place template in sp-c (unrestricted) -> inherits cdn-a.app-assets.test; place in sp-b (navigation: [fabrikam.test]) -> clamped!
  await h.run({ type: 'template-place', id: opsTpl.id, space: 'sp-c', on: true });
  const PSA_C = appItemId('sp-c', 'app-psa');
  await h.run({ type: 'select-space', id: 'sp-c' });
  await h.run({ type: 'open-app', id: PSA_C });
  await h.run({ type: 'warp', what: 'app', id: PSA_C, agent: 'ag-atlas' });
  const grantC = h.browser.grantList().find((g) => g.agent === 'ag-atlas')!;
  assert.deepEqual(grantC.sites, ['contoso.test', 'cdn-a.app-assets.test']);
  // Add a space-local site override in sp-c and confirm lookView labels template vs space scopes separately.
  h.viewOf(PSA_C)!.emit('stopped', { what: 'request', url: 'https://space-c.cdn.test/a.json', detail: 'xhr' });
  assert.equal(h.browser.resolveSitePrompt({ grant: grantC.id, site: 'space-c.cdn.test', decision: 'allow', remember: true }), null);
  await h.run({ type: 'look', kind: 'app', id: PSA_C });
  assert.deepEqual(h.browser.shellState().look?.appSites, [
    { site: 'cdn-a.app-assets.test', scope: 'template' },
    { site: 'space-c.cdn.test', scope: 'space' },
  ]);
  // Removing space scope leaves template site intact; removing template scope tightens grantC too.
  assert.equal(h.browser.removeAppSite({ id: PSA_C, site: 'space-c.cdn.test', scope: 'space' }), null);
  assert.deepEqual(h.viewOf(PSA_C)!.guard, { sites: ['contoso.test', 'cdn-a.app-assets.test'] });
  assert.equal(h.browser.removeAppSite({ id: PSA_C, site: 'cdn-a.app-assets.test', scope: 'template' }), null);
  assert.deepEqual(h.viewOf(PSA_C)!.guard, { sites: ['contoso.test'] });
  await h.run({ type: 'look-close' });
  await h.run({ type: 'return', id: PSA_C });
});

test('issue #5: unlinked tabs (noopener / target=_blank) do not inherit opener family and warp immediately; linked/omitted still fail closed', async () => {
  const h = agentHarness({ confirm: true });
  await h.start();

  // Opener on another domain (google.test) opens an unlinked tab (linked: false) on contoso.test.
  const google = await h.open('https://google.test/search');
  const googleView = h.viewOf(google);
  const unlinkedView = h.engine.createView(googleView.partition) as FakeView;
  googleView.emit('open', {
    url: 'https://app.contoso.test/tickets',
    kind: 'tab',
    background: false,
    view: unlinkedView,
    linked: false,
  });
  await h.settle();
  const unlinkedTab = h.item((i) => i.pid === unlinkedView.pid())!.id;

  // Warping the unlinked child works immediately with zero linked-tab confirm and zero cross-site refusal.
  await h.run({ type: 'warp', what: 'tab', id: unlinkedTab, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.confirms, []);
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [unlinkedTab]);
  await h.run({ type: 'return', id: unlinkedTab });

  // Opener opens a truly linked tab (linked: true) on another domain -> cross-site warp MUST be refused.
  const linkedView = h.engine.createView(googleView.partition) as FakeView;
  googleView.emit('open', {
    url: 'https://portal.contoso.test/oauth',
    kind: 'tab',
    background: false,
    view: linkedView,
    linked: true,
  });
  await h.settle();
  const linkedTab = h.item((i) => i.pid === linkedView.pid())!.id;

  await h.run({ type: 'warp', what: 'tab', id: linkedTab, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.browser.grantList(), []);
  assert.match(h.browser.shellState().notice ?? '', /a tab linked to it \(google\.test\) isn't on one of those sites/);

  // Omitted `linked` defaults fail-closed to true -> also refused across domains.
  const omittedView = h.engine.createView(googleView.partition) as FakeView;
  googleView.emit('open', {
    url: 'https://other.contoso.test/legacy',
    kind: 'tab',
    background: false,
    view: omittedView,
  });
  await h.settle();
  const omittedTab = h.item((i) => i.pid === omittedView.pid())!.id;

  await h.run({ type: 'warp', what: 'tab', id: omittedTab, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.browser.grantList(), []);
  assert.match(h.browser.shellState().notice ?? '', /a tab linked to it \(google\.test\) isn't on one of those sites/);
});

test('issue #5: promoting a truly linked tab detaches and reloads cleanly in same partition so the new App warps immediately; unlinked stays in-place', async () => {
  const h = agentHarness({ confirm: true });
  await h.start();

  // 1. Truly linked tab -> promote-tab closes old linked view, opens fresh view in same partition, warps cleanly.
  const opener = await h.open('https://google.test/search');
  const openerView = h.viewOf(opener);
  const linkedChildView = h.engine.createView(openerView.partition) as FakeView;
  openerView.emit('open', {
    url: 'https://app.contoso.test/dashboard',
    kind: 'tab',
    background: false,
    view: linkedChildView,
    linked: true,
  });
  await h.settle();
  const linkedTabId = h.item((i) => i.pid === linkedChildView.pid())!.id;

  // Before promotion, cross-site warp is refused.
  await h.run({ type: 'warp', what: 'tab', id: linkedTabId, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.browser.grantList(), []);

  await h.run({ type: 'promote-tab', id: linkedTabId, name: 'Contoso Dashboard' });
  await h.settle();

  const promotedAppDef = h.cfg.config.spaces[0]!.apps!.find((a) => a.name === 'Contoso Dashboard')!;
  const promotedAppId = appItemId('sp-a', promotedAppDef.id);
  const newAppView = h.viewOf(promotedAppId);
  assert.equal(linkedChildView.destroyed, true, 'old opener-linked view must be closed on promote');
  assert.notEqual(newAppView, linkedChildView);
  assert.equal(newAppView.destroyed, false);
  assert.equal(newAppView.partition, openerView.partition, 'fresh view stays in same Space partition');
  assert.equal(newAppView.url(), 'https://app.contoso.test/dashboard');
  assert.equal(h.browser.shellState().active?.id, promotedAppId);
  assert.deepEqual(newAppView.bounds, STAGE);

  // Newly promoted App can be warped immediately without dragging google.test!
  await h.run({ type: 'warp', what: 'app', id: promotedAppId, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.confirms, []);
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [promotedAppId]);
  await h.run({ type: 'return', id: promotedAppId });

  // 2. Tab with an open popup window -> promote-tab also detaches cleanly so the new App warps immediately.
  const popTab = await h.open('https://popup.contoso.test/login');
  const popTabView = h.viewOf(popTab);
  popTabView.windows = 1;
  await h.run({ type: 'promote-tab', id: popTab, name: 'Popup App' });
  await h.settle();
  const popAppDef = h.cfg.config.spaces[0]!.apps!.find((a) => a.name === 'Popup App')!;
  const popAppId = appItemId('sp-a', popAppDef.id);
  assert.equal(popTabView.destroyed, true, 'view with open popup must be replaced on promote');
  assert.equal(h.viewOf(popAppId).windows, 0);
  await h.run({ type: 'warp', what: 'app', id: popAppId, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [popAppId]);
  await h.run({ type: 'return', id: popAppId });

  // 3. Unlinked tab -> promote-tab keeps the exact live view in-place with zero reload, and warps cleanly.
  const unlinkedChildView = h.engine.createView(openerView.partition) as FakeView;
  openerView.emit('open', {
    url: 'https://stay.contoso.test/work',
    kind: 'tab',
    background: false,
    view: unlinkedChildView,
    linked: false,
  });
  await h.settle();
  const unlinkedTabId = h.item((i) => i.pid === unlinkedChildView.pid())!.id;

  await h.run({ type: 'promote-tab', id: unlinkedTabId, name: 'Stay In Place' });
  await h.settle();
  const stayAppDef = h.cfg.config.spaces[0]!.apps!.find((a) => a.name === 'Stay In Place')!;
  const stayAppId = appItemId('sp-a', stayAppDef.id);
  assert.equal(unlinkedChildView.destroyed, false, 'unlinked tab stays in-place with zero reload');
  assert.equal(h.viewOf(stayAppId), unlinkedChildView);
  await h.run({ type: 'warp', what: 'app', id: stayAppId, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [stayAppId]);
  await h.run({ type: 'return', id: stayAppId });
});

test('issue #5: template-add-tab on a truly linked tab detaches, reloads filled concrete URL, and warps immediately', async () => {
  const h = agentHarness({ confirm: true });
  h.cfg.config.spaces[0]!.variables = { 'tenant.domain': 'contoso.onmicrosoft.com' };
  h.cfg.config.templates = [{ id: 'tpl-ops', name: 'Ops', version: 1, apps: [] }];
  h.cfg.config.spaces[0]!.templates = ['tpl-ops'];
  await h.start();

  const opener = await h.open('https://google.test/search');
  const openerView = h.viewOf(opener);
  const linkedView = h.engine.createView(openerView.partition) as FakeView;
  openerView.emit('open', {
    url: 'https://security.contoso.test/contoso.onmicrosoft.com/incidents',
    kind: 'tab',
    background: false,
    view: linkedView,
    linked: true,
  });
  await h.settle();
  const linkedTabId = h.item((i) => i.pid === linkedView.pid())!.id;

  await h.run({ type: 'template-add-tab', id: 'tpl-ops', tab: linkedTabId });
  await h.settle();

  const tplApp = h.cfg.config.templates![0]!.apps[0]!;
  assert.equal(tplApp.url, 'https://security.contoso.test/{{tenant.domain}}/incidents');
  const tplAppItemId = appItemId('sp-a', tplApp.id);
  const freshView = h.viewOf(tplAppItemId);
  assert.equal(linkedView.destroyed, true, 'old opener-linked view must be closed on template-add-tab');
  assert.notEqual(freshView, linkedView);
  assert.equal(freshView.partition, openerView.partition);
  assert.equal(freshView.url(), 'https://security.contoso.test/contoso.onmicrosoft.com/incidents');

  // Newly added template App warps immediately without dragging google.test!
  await h.run({ type: 'warp', what: 'app', id: tplAppItemId, agent: 'ag-claude', mode: 'interactive' });
  assert.deepEqual(h.confirms, []);
  assert.deepEqual(h.browser.agentTargets('ag-claude').map((t) => t.item), [tplAppItemId]);
  await h.run({ type: 'return', id: tplAppItemId });
});
