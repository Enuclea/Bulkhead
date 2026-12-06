import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CLOCK, DEFAULT_POLICIES, decide, parseDuration, protections, resolvePolicy, timesFor, upcoming, type Clock, type LifeTab } from '../../src/core/lifecycle.ts';

const MIN = 60_000;
const clock: Clock = { ...DEFAULT_CLOCK };
const tab = (over: Partial<LifeTab> = {}): LifeTab => ({ state: 'awake', visible: false, hiddenAt: 0, policy: 'standard', keepAwake: false, soundEndedAt: null, asksBeforeLeaving: false, protect: {}, facts: null, ...over });

test('the D11 defaults', () => {
  assert.deepEqual(DEFAULT_POLICIES.standard, { freeze: 10, sleep: 60, close: Infinity });
  assert.deepEqual(DEFAULT_POLICIES.aggressive, { freeze: 1, sleep: 5, close: Infinity });
  assert.deepEqual(DEFAULT_POLICIES.ephemeral, { freeze: 1, sleep: 5, close: 10 });
  assert.equal(DEFAULT_POLICIES.always_awake.freeze, Infinity);
});

test('a visible tab is never touched, and a frozen one that is shown resumes', () => {
  assert.equal(decide(tab({ visible: true, hiddenAt: null, policy: 'aggressive' }), 999 * MIN, clock), null);
  assert.deepEqual(decide(tab({ visible: true, hiddenAt: null, state: 'frozen' }), 0, clock), { action: 'resume', why: 'shown' });
});

test('standard: freeze at 10 minutes, sleep at 60, never close', () => {
  assert.equal(decide(tab(), 9 * MIN, clock), null);
  assert.equal(decide(tab(), 10 * MIN, clock)?.action, 'freeze');
  assert.equal(decide(tab({ state: 'frozen' }), 59 * MIN, clock), null);
  assert.equal(decide(tab({ state: 'frozen' }), 60 * MIN, clock)?.action, 'sleep');
  assert.equal(decide(tab({ state: 'sleeping' }), 10_000 * MIN, clock), null);
});

test('aggressive: freeze at 1 minute, sleep at 5', () => {
  assert.equal(decide(tab({ policy: 'aggressive' }), 1 * MIN, clock)?.action, 'freeze');
  assert.equal(decide(tab({ policy: 'aggressive', state: 'frozen' }), 5 * MIN, clock)?.action, 'sleep');
});

test('ephemeral: closes after 10 minutes unseen, whatever state it is in', () => {
  assert.equal(decide(tab({ policy: 'ephemeral', state: 'sleeping' }), 9.9 * MIN, clock), null);
  assert.equal(decide(tab({ policy: 'ephemeral', state: 'sleeping' }), 10 * MIN, clock)?.action, 'close');
  assert.equal(decide(tab({ policy: 'ephemeral', state: 'awake' }), 10 * MIN, clock)?.action, 'close');
});

test('always awake never freezes', () => {
  assert.equal(decide(tab({ policy: 'always_awake' }), 100_000 * MIN, clock), null);
});

test('audio, media, capture, the agent, the companion panel and Keep awake block freezing', () => {
  for (const protect of [{ audible: true }, { media: true }, { capture: true }, { agent: true }, { companion: true }]) {
    assert.equal(decide(tab({ policy: 'aggressive', protect }), 100 * MIN, clock), null);
    assert.equal(decide(tab({ policy: 'aggressive', protect, state: 'frozen' }), 100 * MIN, clock)?.action, 'resume');
  }
  assert.equal(decide(tab({ policy: 'aggressive', keepAwake: true }), 100 * MIN, clock), null);
});

test('a grace period after audio stops, then it sleeps', () => {
  const t = tab({ policy: 'aggressive', soundEndedAt: 100 * MIN, hiddenAt: 0 });
  assert.equal(decide(t, 129 * MIN, clock), null);
  assert.equal(protections(t, 129 * MIN, clock)[0]?.key, 'grace');
  assert.equal(decide(t, 130 * MIN, clock)?.action, 'sleep');
  assert.equal(upcoming(t, 110 * MIN, clock)?.action, 'unprotected');
});

test('unsaved form input, a download and a page that asked to stay allow freezing but not sleeping or closing', () => {
  for (const over of [{ facts: { form: true } }, { protect: { download: true } }, { asksBeforeLeaving: true }] as Partial<LifeTab>[]) {
    assert.equal(decide(tab({ policy: 'ephemeral', ...over }), 1 * MIN, clock)?.action, 'freeze');
    assert.equal(decide(tab({ policy: 'ephemeral', state: 'frozen', ...over }), 500 * MIN, clock), null);
  }
});

test('memory pressure tightens every policy one step, and never adds closing', () => {
  const pressed: Clock = { ...clock, pressure: true };
  assert.deepEqual(timesFor('standard', pressed), { freeze: 1, sleep: 5, close: Infinity });
  assert.deepEqual(timesFor('aggressive', pressed), { freeze: 1, sleep: 1, close: Infinity });
  assert.deepEqual(timesFor('ephemeral', pressed), { freeze: 1, sleep: 1, close: 10 });
  assert.equal(timesFor('always_awake', pressed).freeze, Infinity);
  assert.equal(decide(tab({ keepAwake: true }), 100 * MIN, pressed), null);
});

test('the fast clock scales every time', () => {
  const fast: Clock = { ...clock, minuteMs: 200 };
  assert.equal(decide(tab({ policy: 'aggressive' }), 199, fast), null);
  assert.equal(decide(tab({ policy: 'aggressive' }), 200, fast)?.action, 'freeze');
});

test('which rule sets a policy: tab, app, site rule, app group, space, global', () => {
  const siteRules = [
    { match: '*.pinterest.com', lifecycle: 'ephemeral' as const },
    { match: 'music.youtube.com', lifecycle: 'always_awake' as const },
    { match: 'youtube.com', lifecycle: 'aggressive' as const },
  ];
  const space = { name: 'Contoso', apps: 'standard' as const, tabs: 'aggressive' as const };
  assert.deepEqual(resolvePolicy({ url: 'https://x.test/', tabOverride: 'ephemeral', space, siteRules }), { policy: 'ephemeral', from: 'this tab' });
  assert.deepEqual(resolvePolicy({ url: 'https://www.pinterest.com/', app: { name: 'Pins', lifecycle: 'always_awake' }, space, siteRules }), { policy: 'always_awake', from: 'app Pins' });
  assert.deepEqual(resolvePolicy({ url: 'https://www.pinterest.com/pin/1', space, siteRules }), { policy: 'ephemeral', from: 'site rule *.pinterest.com' });
  assert.equal(resolvePolicy({ url: 'https://pinterest.com/', space, siteRules }).policy, 'ephemeral');
  assert.equal(resolvePolicy({ url: 'https://notpinterest.com/', space, siteRules }).from, 'Contoso tabs');
  // The longest matching rule wins.
  assert.equal(resolvePolicy({ url: 'https://music.youtube.com/watch', space, siteRules }).policy, 'always_awake');
  assert.equal(resolvePolicy({ url: 'https://www.youtube.com/watch', space, siteRules }).policy, 'aggressive');
  assert.deepEqual(resolvePolicy({ url: 'https://x.test/', app: { name: 'A' }, group: { name: 'G', lifecycle: 'ephemeral' }, space }), { policy: 'ephemeral', from: 'app group G' });
  assert.deepEqual(resolvePolicy({ url: 'https://x.test/', app: { name: 'A' }, space }), { policy: 'standard', from: 'Contoso apps' });
  assert.deepEqual(resolvePolicy({ url: 'https://x.test/', space: { name: 'Bare' }, global: { tabs: 'aggressive' } }), { policy: 'aggressive', from: 'global default' });
  assert.deepEqual(resolvePolicy({ url: 'about:blank' }), { policy: 'standard', from: 'global default' });
});

test('durations', () => {
  assert.equal(parseDuration('10m'), 10);
  assert.equal(parseDuration('1h'), 60);
  assert.equal(parseDuration('2h30m'), 150);
  assert.equal(parseDuration('90s'), 1.5);
  assert.equal(parseDuration('15'), 15);
  assert.equal(parseDuration(15), 15);
  assert.equal(parseDuration('never'), Infinity);
  assert.equal(parseDuration('soon'), null);
  assert.equal(parseDuration(undefined), null);
});

test('an upload blocks freezing too, because the page itself may be sending it a piece at a time', () => {
  assert.equal(decide(tab({ policy: 'aggressive', protect: { upload: true } }), 100 * MIN, clock), null);
  assert.equal(decide(tab({ policy: 'aggressive', state: 'frozen', protect: { upload: true } }), 100 * MIN, clock)?.action, 'resume');
  assert.deepEqual(protections(tab({ protect: { upload: true } }), 0, clock).map((p) => [p.key, p.blocks]), [['upload', 'all']]);
  // A download is the browser's own work: the page may freeze, it just isn't slept.
  assert.deepEqual(protections(tab({ protect: { download: true } }), 0, clock).map((p) => [p.key, p.blocks]), [['download', 'sleep']]);
});

test('count protection blocks freeze and sleep normally, but yields under memory pressure', () => {
  const counted = tab({ policy: 'standard', protect: { count: true } });
  assert.equal(decide(counted, 100 * MIN, clock), null);
  assert.deepEqual(
    protections(counted, 0, clock).map((p) => [p.key, p.blocks]),
    [['count', 'all']],
  );
  // Under memory pressure, count yields and standard tightens to aggressive (freeze 1m, sleep 5m).
  const tight = { ...clock, pressure: true };
  assert.deepEqual(protections(counted, 0, tight), []);
  assert.equal(decide(counted, 2 * MIN, tight)?.action, 'freeze');
  assert.equal(decide(tab({ policy: 'standard', state: 'frozen', protect: { count: true } }), 10 * MIN, tight)?.action, 'sleep');
});
