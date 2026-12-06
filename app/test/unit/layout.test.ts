import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as ops from '../../src/core/layout.ts';
import { fromOklch, toOklch } from '../../src/core/tone.ts';
import { defaultConfig, validateConfig } from '../../src/config/schema.ts';
import type { Config } from '../../src/core/types.ts';

const base = (): Config => ({
  version: 1,
  rail: [{ group: { id: 'g1', name: 'Internal' }, spaces: ['a', 'b'] }, { separator: 's1' }, { spaces: ['c'] }],
  spaces: [
    { id: 'a', name: 'Alpha', color: '#5e8ff0', apps: [{ id: 'app-1', name: 'One', url: 'https://one.test/', mode: 'follow' }] },
    { id: 'b', name: 'Bravo', color: '#e2a84f' },
    { id: 'c', name: 'Charlie', color: '#46b98f' },
  ],
});
const valid = (c: Config): void => assert.deepEqual(validateConfig(c).issues, []);

test('edits return a new config and leave the old one alone', () => {
  const c = base();
  const before = structuredClone(c);
  const next = ops.updateSpace(c, 'a', { name: 'Renamed' });
  assert.deepEqual(c, before);
  assert.equal(ops.spaceById(next, 'a')?.name, 'Renamed');
});

test('a new space goes where it is put, and nothing else moves', () => {
  const c = base();
  const end = ops.addSpace(c, { id: 'd', name: 'Delta', color: '#e27c6b' });
  assert.deepEqual(ops.railOrder(end), ['a', 'b', 'c', 'd']);
  const inGroup = ops.addSpace(c, { id: 'd', name: 'Delta', color: '#e27c6b' }, { group: 'g1' });
  assert.deepEqual(ops.railOrder(inGroup), ['a', 'b', 'd', 'c']);
  const before = ops.addSpace(c, { id: 'd', name: 'Delta', color: '#e27c6b' }, { before: 'a' });
  assert.deepEqual(ops.railOrder(before), ['d', 'a', 'b', 'c']);
  for (const x of [end, inGroup, before]) valid(x);
  assert.throws(() => ops.addSpace(c, { id: 'a', name: 'Dup', color: '#e27c6b' }));
});

test('moving a space: before another, into a group, out of every group', () => {
  const c = base();
  assert.deepEqual(ops.railOrder(ops.moveSpace(c, 'c', { before: 'a' })), ['c', 'a', 'b']);
  assert.deepEqual(ops.railOrder(ops.moveSpace(c, 'a', { before: 'c' })), ['b', 'a', 'c']);
  const out = ops.moveSpace(c, 'a', { end: true });
  assert.deepEqual(ops.railOrder(out), ['b', 'c', 'a']);
  valid(out);
  // The loose run that held c disappears when c leaves it; the group stays even when empty.
  const moved = ops.moveSpace(c, 'c', { group: 'g1' });
  assert.equal(moved.rail.length, 2);
  const emptied = ops.moveSpace(ops.moveSpace(c, 'a', { end: true }), 'b', { end: true });
  assert.ok(emptied.rail.some((e) => 'group' in e && e.spaces.length === 0));
  assert.equal(ops.moveSpace(c, 'a', { before: 'a' }), c);
});

test('removing a space takes it out of the rail too', () => {
  const next = ops.removeSpace(base(), 'c');
  assert.deepEqual(ops.railOrder(next), ['a', 'b']);
  assert.equal(next.spaces.length, 2);
  valid(next);
});

test('groups and separators', () => {
  let c = ops.addGroup(base(), { id: 'g2', name: 'Clients' });
  c = ops.updateGroup(c, 'g2', { collapsed: true, name: 'Customers' });
  assert.deepEqual(c.rail.at(-1), { group: { id: 'g2', name: 'Customers', collapsed: true }, spaces: [] });
  // Removing a group keeps its spaces where the group was.
  const removed = ops.removeGroup(c, 'g1');
  assert.deepEqual(ops.railOrder(removed), ['a', 'b', 'c']);
  assert.ok(!removed.rail.some((e) => 'group' in e && e.group.id === 'g1'));
  c = ops.addSeparator(c, 's2');
  assert.equal(ops.removeSeparator(c, 's2').rail.length, c.rail.length - 1);
});

test('apps: add, edit, move, remove', () => {
  let c = ops.addApp(base(), 'a', { id: 'app-2', name: 'Two', url: 'https://two.test/', mode: 'return' });
  c = ops.addApp(c, 'a', { id: 'app-3', name: 'Three', url: 'https://three.test/', mode: 'follow', lifecycle: 'always_awake' });
  assert.deepEqual(ops.spaceById(c, 'a')?.apps?.map((x) => x.id), ['app-1', 'app-2', 'app-3']);
  c = ops.moveApp(c, 'a', 'app-3', 'app-1');
  assert.deepEqual(ops.spaceById(c, 'a')?.apps?.map((x) => x.id), ['app-3', 'app-1', 'app-2']);
  c = ops.updateApp(c, 'a', 'app-3', { mode: 'return', lifecycle: undefined });
  const app = ops.spaceById(c, 'a')?.apps?.[0];
  assert.equal(app?.mode, 'return');
  assert.ok(!('lifecycle' in app!));
  c = ops.removeApp(c, 'a', 'app-1');
  assert.deepEqual(ops.spaceById(c, 'a')?.apps?.map((x) => x.id), ['app-3', 'app-2']);
  valid(c);
});

test('small helpers', () => {
  assert.equal(ops.abbreviation('Contoso'), 'C');
  assert.equal(ops.abbreviation('M365 Admin'), 'MA');
  assert.equal(ops.abbreviation('  '), '?');
  assert.deepEqual(ops.moveInList(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);
  assert.deepEqual(ops.moveInList(['a', 'b', 'c'], 'a', null), ['b', 'c', 'a']);
  const d = defaultConfig();
  assert.ok(!d.spaces.some((s) => s.color === ops.nextColor(d)));
});

test('local app groups: make one, move apps in and out, and removing it keeps its apps', () => {
  let c = ops.addApp(base(), 'a', { id: 'app-2', name: 'Two', url: 'https://two.test/', mode: 'follow' });
  c = ops.addAppGroup(c, 'a', { id: 'ag-1', name: 'Vendors' });
  c = ops.setAppGroup(c, 'a', 'app-2', 'ag-1');
  const a = () => ops.spaceById(c, 'a')!;
  assert.deepEqual(a().apps?.map((x) => x.id), ['app-1']);
  assert.deepEqual(a().app_groups?.[0]?.apps.map((x) => x.id), ['app-2']);
  valid(c);
  // Edits find an app wherever it is.
  c = ops.updateApp(c, 'a', 'app-2', { name: 'Second' });
  assert.equal(a().app_groups?.[0]?.apps[0]?.name, 'Second');
  // Dropping an app before one in a group puts it in that group.
  c = ops.moveApp(c, 'a', 'app-1', 'app-2');
  assert.deepEqual(a().app_groups?.[0]?.apps.map((x) => x.id), ['app-1', 'app-2']);
  assert.deepEqual(a().apps, []);
  c = ops.setAppGroup(c, 'a', 'app-1', null);
  assert.deepEqual(a().apps?.map((x) => x.id), ['app-1']);
  c = ops.updateAppGroup(c, 'a', 'ag-1', { name: 'Suppliers', lifecycle: 'always_awake' });
  assert.deepEqual([a().app_groups?.[0]?.name, a().app_groups?.[0]?.lifecycle], ['Suppliers', 'always_awake']);
  c = ops.removeAppGroup(c, 'a', 'ag-1');
  assert.equal(a().app_groups, undefined);
  assert.deepEqual(a().apps?.map((x) => x.id), ['app-1', 'app-2']);
  assert.throws(() => ops.setAppGroup(c, 'a', 'app-1', 'ag-gone'));
  valid(c);
});

test('merging another config adds what is missing and changes nothing that is here', () => {
  const mine = base();
  const theirs: Config = {
    version: 1,
    site_rules: [{ match: 'pinterest.com', lifecycle: 'ephemeral' }],
    extensions: [{ id: 'ext-x', name: 'X', mode: 'carry_along', path: '/x' }],
    templates: [{ id: 'tpl-new', name: 'New', apps: [{ id: 'tpl-app', name: 'T', url: 'https://t.test/', mode: 'return' }] }],
    rail: [{ group: { id: 'g1', name: 'Renamed there' }, spaces: ['a', 'd'] }, { group: { id: 'g9', name: 'Vendors' }, spaces: ['e'] }, { spaces: ['f'] }],
    spaces: [
      { id: 'a', name: 'Their Alpha', color: '#000000' },
      { id: 'd', name: 'Delta', color: '#e27c6b' },
      { id: 'e', name: 'Echo', color: '#d672b2' },
      { id: 'f', name: 'Foxtrot', color: '#67b7cc' },
    ],
  };
  const { config, added } = ops.mergeConfig(mine, theirs);
  assert.deepEqual(added, { spaces: 3, templates: 1, extensions: 1, rules: 1 });
  assert.equal(ops.spaceById(config, 'a')?.name, 'Alpha', 'a space you already have is left alone');
  // Delta joins the group it was in, which you have; Echo brings its group; Foxtrot is loose.
  assert.deepEqual(config.rail, [{ group: { id: 'g1', name: 'Internal' }, spaces: ['a', 'b', 'd'] }, { separator: 's1' }, { spaces: ['c'] }, { group: { id: 'g9', name: 'Vendors' }, spaces: ['e'] }, { spaces: ['f'] }]);
  valid(config);
  // Merging the same file again adds nothing.
  assert.deepEqual(ops.mergeConfig(config, theirs).added, { spaces: 0, templates: 0, extensions: 0, rules: 0 });
  assert.deepEqual(mine, base(), 'the original is untouched');
});

const withTemplate = (): Config => ({
  version: 1,
  templates: [{ id: 'tpl', version: 7, name: 'M365', apps: [{ id: 't-admin', name: 'Admin', url: 'https://admin.test/', mode: 'return' }, { id: 't-azure', name: 'Azure', url: 'https://portal.test/#@{{tenant.domain}}/', mode: 'return' }] }],
  rail: [{ spaces: ['a', 'b', 'c'] }],
  spaces: [
    { id: 'a', name: 'Alpha', color: '#5e8ff0', variables: { 'tenant.domain': 'alpha.onmicrosoft.com' }, templates: ['tpl'] },
    { id: 'b', name: 'Bravo', color: '#e2a84f', templates: ['tpl'] },
    { id: 'c', name: 'Charlie', color: '#46b98f' },
  ],
});

test('template variables: filled in for a space, flagged when missing, and put back when a page is marked', () => {
  const vars = { 'tenant.domain': 'alpha.onmicrosoft.com', 'tenant.id': '0000-1111' };
  assert.deepEqual(ops.fillUrl('https://portal.test/#@{{tenant.domain}}/', vars), { url: 'https://portal.test/#@alpha.onmicrosoft.com/', needs: null });
  assert.deepEqual(ops.fillUrl('https://portal.test/#@{{ tenant.domain }}/{{tenant.id}}', {}), { url: 'https://portal.test/#@/', needs: 'tenant.domain' });
  assert.equal(ops.unfillUrl('https://portal.test/#@alpha.onmicrosoft.com/users?tid=0000-1111', vars), 'https://portal.test/#@{{tenant.domain}}/users?tid={{tenant.id}}');
  assert.equal(ops.unfillUrl('https://x.test/a', { short: 'a' }), 'https://x.test/a', 'a value too short to be meant is left alone');
  assert.equal(ops.unfillUrl('https://x.test/', undefined), 'https://x.test/');
});

test('every change to a template raises its version, and reaches every space it is placed in', () => {
  let c = withTemplate();
  assert.deepEqual(ops.templateSpaces(c, 'tpl'), ['a', 'b']);
  c = ops.updateTemplate(c, 'tpl', { name: 'M365 Admin' });
  c = ops.addTemplateApp(c, 'tpl', { id: 't-defender', name: 'Defender', url: 'https://security.test/', mode: 'follow' });
  c = ops.updateTemplateApp(c, 'tpl', 't-admin', { mode: 'follow', lifecycle: 'always_awake' });
  c = ops.moveTemplateApp(c, 'tpl', 't-defender', 't-admin');
  c = ops.removeTemplateApp(c, 'tpl', 't-azure');
  const tpl = c.templates![0]!;
  assert.equal(tpl.version, 12);
  assert.equal(tpl.name, 'M365 Admin');
  assert.deepEqual(tpl.apps.map((a) => [a.id, a.mode]), [['t-defender', 'follow'], ['t-admin', 'follow']]);
  assert.equal(ops.moveTemplateApp(c, 'tpl', 't-admin', 't-admin'), c, 'a move to where it already is changes nothing');
  assert.throws(() => ops.updateTemplateApp(c, 'tpl', 'nope', { name: 'x' }));
  assert.throws(() => ops.updateTemplate(c, 'gone', { name: 'x' }));
  valid(c);
});

test('placing a template is the space\'s choice and leaves the template as it is', () => {
  let c = ops.placeTemplate(withTemplate(), 'c', 'tpl');
  assert.deepEqual(ops.templateSpaces(c, 'tpl'), ['a', 'b', 'c']);
  assert.equal(c.templates![0]!.version, 7);
  c = ops.placeTemplate(c, 'c', 'tpl');
  assert.deepEqual(ops.spaceById(c, 'c')?.templates, ['tpl'], 'placing it twice places it once');
  c = ops.unplaceTemplate(c, 'c', 'tpl');
  assert.ok(!('templates' in ops.spaceById(c, 'c')!));
  assert.throws(() => ops.placeTemplate(c, 'c', 'gone'));
});

test('detach is one-way: the space gets its own copy with its variables filled in, and stops following', () => {
  let n = 0;
  let c = ops.detachTemplate(withTemplate(), 'a', 'tpl', { group: 'ag-new', app: (old) => `copy-${old}-${++n}` });
  const a = ops.spaceById(c, 'a')!;
  assert.ok(!a.templates);
  assert.deepEqual(a.app_groups, [{ id: 'ag-new', name: 'M365', apps: [{ id: 'copy-t-admin-1', name: 'Admin', url: 'https://admin.test/', mode: 'return' }, { id: 'copy-t-azure-2', name: 'Azure', url: 'https://portal.test/#@alpha.onmicrosoft.com/', mode: 'return' }] }]);
  assert.deepEqual(ops.templateSpaces(c, 'tpl'), ['b'], 'the other placement is untouched');
  assert.equal(c.templates![0]!.version, 7, 'and so is the template');
  valid(c);
  // Later changes to the template no longer reach Alpha.
  c = ops.removeTemplateApp(c, 'tpl', 't-admin');
  assert.equal(ops.spaceById(c, 'a')!.app_groups![0]!.apps.length, 2);
  // An app whose variable the space never had can't be copied as a working link, so it isn't.
  const b = ops.detachTemplate(withTemplate(), 'b', 'tpl', { group: 'ag-b', app: (old) => `b-${old}` });
  assert.deepEqual(ops.spaceById(b, 'b')!.app_groups![0]!.apps.map((x) => x.name), ['Admin']);
});

test('a local app group can become a template, and deleting a template takes it out of every space', () => {
  let c = ops.addAppGroup(withTemplate(), 'a', { id: 'ag-1', name: 'Vendors' });
  c = ops.addApp(c, 'a', { id: 'app-v', name: 'Vendor', url: 'https://vendor.test/alpha.onmicrosoft.com/home', mode: 'follow' });
  c = ops.setAppGroup(c, 'a', 'app-v', 'ag-1');
  c = ops.groupToTemplate(c, 'a', 'ag-1', 'tpl-vendors');
  const made = c.templates!.find((t) => t.id === 'tpl-vendors')!;
  assert.deepEqual(made, { id: 'tpl-vendors', version: 1, name: 'Vendors', apps: [{ id: 'app-v', name: 'Vendor', url: 'https://vendor.test/{{tenant.domain}}/home', mode: 'follow' }] });
  assert.deepEqual(ops.spaceById(c, 'a')!.templates, ['tpl', 'tpl-vendors']);
  assert.ok(!ops.spaceById(c, 'a')!.app_groups);
  valid(c);
  c = ops.removeTemplate(c, 'tpl');
  assert.deepEqual(c.templates!.map((t) => t.id), ['tpl-vendors']);
  assert.deepEqual(ops.spaceById(c, 'a')!.templates, ['tpl-vendors']);
  assert.ok(!ops.spaceById(c, 'b')!.templates);
  valid(c);
});

test('extensions: what can be pasted to add one', () => {
  const id = 'aeblfdkhhhdcdjpifhhbdiojplfjncoa';
  assert.deepEqual(ops.parseExtensionSource(id), { store_id: id });
  assert.deepEqual(ops.parseExtensionSource(`  https://chromewebstore.google.com/detail/1password-%E2%80%93-password-mana/${id}?hl=en  `), { store_id: id });
  assert.deepEqual(ops.parseExtensionSource(`https://chrome.google.com/webstore/detail/${id}`), { store_id: id });
  assert.deepEqual(ops.parseExtensionSource('~/dev/my-extension'), { path: '~/dev/my-extension' });
  assert.deepEqual(ops.parseExtensionSource('/Users/x/ext'), { path: '/Users/x/ext' });
  for (const bad of ['', '1password', 'https://evil.test/detail/x/' + id, 'https://chromewebstore.google.com/detail/short', 'relative/folder']) assert.equal(ops.parseExtensionSource(bad), null, bad);
});

test('extensions: on and off per space, and a change of mode that turns nothing on or off by surprise', () => {
  let c: Config = { ...base(), extensions: [{ id: 'e1', name: 'One', mode: 'carry_along', path: '/x/one' }] };
  const on = (cfg: Config, space: string) => (cfg.extensions![0]!.mode === 'carry_along' ? !cfg.extensions![0]!.disabled_in?.includes(space) : Boolean(cfg.extensions![0]!.spaces?.includes(space)));
  c = ops.setExtensionInSpace(c, 'e1', 'b', false);
  assert.deepEqual(c.extensions![0]!.disabled_in, ['b']);
  assert.deepEqual(['a', 'b', 'c'].map((s) => on(c, s)), [true, false, true]);
  c = ops.setExtensionMode(c, 'e1', 'space_local');
  assert.deepEqual(c.extensions![0], { id: 'e1', name: 'One', mode: 'space_local', path: '/x/one', spaces: ['a', 'c'] });
  assert.deepEqual(['a', 'b', 'c'].map((s) => on(c, s)), [true, false, true], 'the same spaces as before');
  c = ops.setExtensionInSpace(c, 'e1', 'c', false);
  c = ops.setExtensionInSpace(c, 'e1', 'b', true);
  assert.deepEqual(c.extensions![0]!.spaces, ['a', 'b']);
  c = ops.setExtensionMode(c, 'e1', 'carry_along');
  assert.deepEqual(c.extensions![0]!.disabled_in, ['c']);
  c = ops.setExtensionInSpace(c, 'e1', 'c', true);
  assert.ok(!('disabled_in' in c.extensions![0]!));
  valid(c);
  assert.throws(() => ops.addExtension(c, { id: 'e2', name: 'Again', mode: 'carry_along', path: '/x/one' }), /already/);
  c = ops.addExtension(c, { id: 'e2', name: 'Two', mode: 'carry_along', store_id: 'aeblfdkhhhdcdjpifhhbdiojplfjncoa' });
  assert.equal(ops.removeExtension(c, 'e1').extensions!.length, 1);
});

test('rolling a template back restores what it was and still moves its version forward', () => {
  const start = withTemplate();
  const earlier = { name: start.templates![0]!.name, apps: structuredClone(start.templates![0]!.apps) };
  let c = ops.updateTemplate(start, 'tpl', { name: 'Renamed' });
  c = ops.removeTemplateApp(c, 'tpl', 't-azure');
  assert.equal(c.templates![0]!.version, 9);
  c = ops.restoreTemplate(c, 'tpl', earlier);
  assert.deepEqual(c.templates![0], { id: 'tpl', version: 10, name: 'M365', apps: earlier.apps });
  assert.deepEqual(ops.templateSpaces(c, 'tpl'), ['a', 'b'], 'where it is placed is not part of the template');
  valid(c);
  earlier.apps[0]!.name = 'changed afterwards';
  assert.equal(c.templates![0]!.apps[0]!.name, 'Admin', 'the restored template is its own copy');
});

/* ---------- rearranging: rail groups and separators, groups on the app bar ---------- */

const railShape = (c: Config): string => c.rail.map((e) => ('group' in e ? `${e.group.id}[${e.spaces}]` : 'separator' in e ? `|${e.separator}` : 'spaces' in e ? `(${e.spaces})` : '?')).join(' ');

test('a rail group moves as a whole, with its spaces, and nothing else changes', () => {
  const c = ops.addGroup(ops.addSpace(base(), { id: 'd', name: 'Delta', color: '#e27c6b' }), { id: 'g2', name: 'Clients' });
  assert.equal(railShape(c), 'g1[a,b] |s1 (c,d) g2[]');
  const first = ops.moveRailEntry(c, 'g2', 'g1');
  assert.equal(railShape(first), 'g2[] g1[a,b] |s1 (c,d)');
  assert.equal(railShape(ops.moveRailEntry(first, 'g2', null)), railShape(c), 'and back to the end');
  // Before a space inside another group: a group can't sit inside a group, so it goes before that one.
  assert.equal(railShape(ops.moveRailEntry(c, 'g2', 'b')), 'g2[] g1[a,b] |s1 (c,d)');
  // Onto itself, or onto one of its own spaces: nothing happens.
  assert.equal(ops.moveRailEntry(c, 'g1', 'g1'), c);
  assert.equal(ops.moveRailEntry(c, 'g1', 'a'), c);
  assert.throws(() => ops.moveRailEntry(c, 'nope', null), /no group or separator/);
  valid(first);
  assert.deepEqual(first.spaces, c.spaces, 'only the rail changed');
});

test('a group or separator dropped before a loose space splits the run there; runs left side by side join up', () => {
  const c = ops.addSpace(ops.addSpace(base(), { id: 'd', name: 'Delta', color: '#e27c6b' }), { id: 'e', name: 'Echo', color: '#d672b2' });
  assert.equal(railShape(c), 'g1[a,b] |s1 (c,d,e)');
  const split = ops.moveRailEntry(c, 's1', 'd');
  assert.equal(railShape(split), 'g1[a,b] (c) |s1 (d,e)');
  assert.deepEqual(ops.railOrder(split), ['a', 'b', 'c', 'd', 'e'], 'no space moved');
  // Taking the separator away again leaves one run, not two that look like one.
  assert.equal(railShape(ops.moveRailEntry(split, 's1', null)), 'g1[a,b] (c,d,e) |s1');
  assert.equal(railShape(ops.moveRailEntry(c, 'g1', 'e')), '|s1 (c,d) g1[a,b] (e)');
  valid(split);
});

test('a space dropped on a separator goes loose, just above the line', () => {
  const c = ops.addGroup(base(), { id: 'g2', name: 'Clients' });
  const sep2 = ops.addSeparator(c, 's2');
  assert.equal(railShape(sep2), 'g1[a,b] |s1 (c) g2[] |s2');
  assert.equal(railShape(ops.moveSpace(sep2, 'a', { before: 's2' })), 'g1[b] |s1 (c) g2[] (a) |s2');
  assert.equal(railShape(ops.moveSpace(sep2, 'c', { before: 's1' })), 'g1[a,b] (c) |s1 g2[] |s2');
});

const barConfig = (): Config => ({
  version: 1,
  templates: [
    { id: 't1', name: 'M365', apps: [{ id: 'app-t', name: 'Admin', url: 'https://admin.test/{{tenant}}', mode: 'return' }] },
    { id: 't2', name: 'PSA', apps: [] },
  ],
  rail: [{ spaces: ['a', 'b'] }],
  spaces: [
    {
      id: 'a',
      name: 'Alpha',
      color: '#5e8ff0',
      variables: { tenant: 'alpha-corp' },
      templates: ['t1', 't2'],
      apps: [{ id: 'app-1', name: 'One', url: 'https://one.test/alpha-corp/home', mode: 'follow', icon: 'mail' }],
      app_groups: [
        { id: 'g1', name: 'Tools', apps: [{ id: 'app-2', name: 'Two', url: 'https://two.test/', mode: 'follow' }] },
        { id: 'g2', name: 'Docs', apps: [] },
      ],
    },
    { id: 'b', name: 'Bravo', color: '#e2a84f', templates: ['t1'] },
  ],
});

test('groups on the app bar: templates first unless you say otherwise, and the order is written only when it differs', () => {
  const c = barConfig();
  const order = (cfg: Config) => ops.barOrder(cfg, ops.spaceById(cfg, 'a')!);
  assert.deepEqual(order(c), ['t1', 't2', 'g1', 'g2']);
  const moved = ops.moveBarGroup(c, 'a', 'g2', 't1');
  assert.deepEqual(order(moved), ['g2', 't1', 't2', 'g1']);
  assert.deepEqual(ops.spaceById(moved, 'a')!.app_bar, ['g2', 't1', 't2', 'g1']);
  assert.equal(ops.spaceById(moved, 'b')!.app_bar, undefined, "another space's bar is its own");
  valid(moved);
  // Put back where it would be anyway: nothing is left in the file.
  const back = ops.moveBarGroup(moved, 'a', 'g2', null);
  assert.deepEqual(order(back), ['t1', 't2', 'g1', 'g2']);
  assert.equal('app_bar' in ops.spaceById(back, 'a')!, false);
  assert.equal(ops.moveBarGroup(c, 'a', 'g1', 'g1'), c);
  assert.throws(() => ops.moveBarGroup(c, 'a', 'nope', null), /no group nope/);
  // An id that is no longer there, or listed twice, is passed over.
  assert.deepEqual(ops.barOrder(c, { ...ops.spaceById(c, 'a')!, app_bar: ['gone', 'g1', 'g1', 't2'] }), ['g1', 't2', 't1', 'g2']);
});

test('a group that becomes a template, or a template detached into a group, stays where it was on the app bar', () => {
  const c = ops.moveBarGroup(barConfig(), 'a', 'g1', 't1');
  const asTemplate = ops.groupToTemplate(c, 'a', 'g1', 't3');
  assert.deepEqual(ops.barOrder(asTemplate, ops.spaceById(asTemplate, 'a')!), ['t3', 't1', 't2', 'g2']);
  const detached = ops.detachTemplate(asTemplate, 'a', 't1', { group: 'g9', app: (id) => `${id}-x` });
  assert.deepEqual(ops.barOrder(detached, ops.spaceById(detached, 'a')!), ['t3', 'g9', 't2', 'g2']);
  // Removing one leaves no stale name behind.
  const gone = ops.removeAppGroup(detached, 'a', 'g9');
  assert.equal(ops.spaceById(gone, 'a')!.app_bar?.includes('g9') ?? false, false);
  assert.equal(ops.spaceById(ops.removeTemplate(asTemplate, 't3'), 'a')!.app_bar?.includes('t3') ?? false, false);
  valid(detached);
});

test("one of a space's own apps moves into a template the space has, with its address made general", () => {
  const c = barConfig();
  const next = ops.moveAppToTemplate(c, 'a', 'app-1', 't1', 'app-new');
  const tpl = next.templates!.find((t) => t.id === 't1')!;
  assert.deepEqual(tpl.apps.at(-1), { id: 'app-new', name: 'One', url: 'https://one.test/{{tenant}}/home', mode: 'follow', icon: 'mail' });
  assert.equal(tpl.version, 2, 'it counts as a change to the template');
  assert.deepEqual(ops.spaceById(next, 'a')!.apps, []);
  // From a local group too.
  const fromGroup = ops.moveAppToTemplate(c, 'a', 'app-2', 't2', 'app-new');
  assert.deepEqual(ops.spaceById(fromGroup, 'a')!.app_groups![0]!.apps, []);
  assert.equal(fromGroup.templates![1]!.apps[0]!.name, 'Two');
  // Only into a template this space has, and only an app that exists.
  assert.throws(() => ops.moveAppToTemplate(c, 'b', 'app-1', 't2', 'x'), /isn't placed/);
  assert.throws(() => ops.moveAppToTemplate(c, 'a', 'nope', 't1', 'x'), /no app nope/);
  valid(next);
});

test('importing carries a colour of your own, icons and the app bar order with the space', () => {
  const incoming = ops.moveBarGroup(barConfig(), 'a', 'g2', 't1');
  incoming.spaces[0]!.color = '#7a3fe0';
  incoming.spaces[0]!.icon = 'server';
  const { config, added } = ops.mergeConfig(base(), { ...incoming, spaces: incoming.spaces.map((s) => ({ ...s, id: `in-${s.id}` })), rail: [{ spaces: ['in-a', 'in-b'] }] });
  assert.equal(added.spaces, 2);
  const got = ops.spaceById(config, 'in-a')!;
  assert.deepEqual({ color: got.color, icon: got.icon, app_bar: got.app_bar, appIcon: got.apps![0]!.icon }, { color: '#7a3fe0', icon: 'server', app_bar: ['g2', 't1', 't2', 'g1'], appIcon: 'mail' });
});

test('agents: one is added once, and removing one takes every opt-in that named it', () => {
  const c = base();
  const one = ops.addAgent(c, { id: 'ag-claude', name: 'Claude', color: '#b18cf0', connect: ['mcp', 'cdp'] });
  const two = ops.addAgent(one, { id: 'ag-nightly', name: 'Nightly', connect: ['remote'], machine: 'remote host' });
  assert.equal(c.agents, undefined, 'the old config is left alone');
  assert.deepEqual(two.agents!.map((a) => a.id), ['ag-claude', 'ag-nightly']);
  assert.throws(() => ops.addAgent(two, { id: 'ag-claude', name: 'Another' }), /already an agent ag-claude/);
  valid(two);

  two.spaces[0]!.agent = {
    allow_warp: true,
    standing: [
      { agent: 'ag-nightly', app: 'app-1', mode: 'read_only' },
      { agent: 'ag-claude', app: 'app-1' },
    ],
  };
  two.spaces[1]!.agent = { standing: [{ agent: 'ag-nightly', group: 'g' }] };
  const without = ops.removeAgent(two, 'ag-nightly');
  assert.deepEqual(without.agents!.map((a) => a.id), ['ag-claude']);
  assert.deepEqual(without.spaces[0]!.agent, { allow_warp: true, standing: [{ agent: 'ag-claude', app: 'app-1' }] });
  assert.deepEqual(without.spaces[1]!.agent, {});
  assert.equal(two.agents!.length, 2, 'the old config is left alone');
  valid(without);
  // The last one out leaves no empty list behind, and removing one that isn't there changes nothing.
  assert.equal(ops.removeAgent(without, 'ag-claude').agents, undefined);
  assert.deepEqual(ops.removeAgent(two, 'nobody'), two);
});

test('groupToTemplate, moveAppToTemplate, and detachTemplate carry over AppDef.sites and merge SpaceDef.app_sites as hostnames only', () => {
  const base: any = {
    version: 1,
    rail: [{ spaces: ['sp-a'] }],
    templates: [{ id: 'tpl-1', version: 1, name: 'Suite', apps: [{ id: 'app-t1', name: 'Portal', url: 'https://portal.example.com/', mode: 'follow', sites: ['cdn-t.example.com'] }] }],
    spaces: [
      {
        id: 'sp-a',
        name: 'Alpha',
        color: '#46b98f',
        templates: ['tpl-1'],
        apps: [{ id: 'app-loose', name: 'Loose', url: 'https://loose.example.com/', mode: 'follow', sites: ['cdn-l.example.com'] }],
        app_groups: [
          {
            id: 'grp-1',
            name: 'Ops',
            apps: [{ id: 'app-g1', name: 'Square', url: 'https://app.payments.example/dashboard/', mode: 'follow', sites: ['dashboard-cdn.app-assets.example'] }],
          },
        ],
        app_sites: {
          'app-g1': ['https://shared-mfe.app-assets.example/path?secret=1'],
          'app-t1': ['space-only.example.com'],
        },
      },
    ],
  };

  // Promote local group -> template carries AppDef.sites + space.app_sites (hostnames only) and cleans space.app_sites.
  const promoted = ops.groupToTemplate(base, 'sp-a', 'grp-1', 'tpl-ops');
  const tplOps = promoted.templates!.find((t) => t.id === 'tpl-ops')!;
  assert.deepEqual(tplOps.apps[0]!.sites, ['dashboard-cdn.app-assets.example', 'shared-mfe.app-assets.example']);
  assert.equal(Object.hasOwn(promoted.spaces[0]!.app_sites ?? {}, 'app-g1'), false);

  // Move loose app into template preserves its sites.
  const moved = ops.moveAppToTemplate(promoted, 'sp-a', 'app-loose', 'tpl-1', 'app-t2');
  assert.deepEqual(moved.templates!.find((t) => t.id === 'tpl-1')!.apps.find((a) => a.id === 'app-t2')!.sites, ['cdn-l.example.com']);

  // Detach template merges template sites + space-local override into the detached local app and clears space.app_sites.
  const detached = ops.detachTemplate(moved, 'sp-a', 'tpl-1', { group: 'grp-det', app: (id) => `det-${id}` });
  const detApp = detached.spaces[0]!.app_groups!.find((g) => g.id === 'grp-det')!.apps.find((a) => a.id === 'det-app-t1')!;
  assert.deepEqual(detApp.sites, ['cdn-t.example.com', 'space-only.example.com']);
  assert.equal(detached.spaces[0]!.app_sites, undefined);
});

test('SPACE_COLORS has 12 OKLCH swatches in gamut, >= 25 deg apart, and nextColor cycles through all 12', () => {
  assert.equal(ops.SPACE_COLORS.length, 12);
  for (const hex of ops.SPACE_COLORS) {
    assert.match(hex, /^#[0-9a-f]{6}$/);
    assert.equal(fromOklch(toOklch(hex)), hex, `gamut roundtrip for ${hex}`);
  }
  const hues = ops.SPACE_COLORS.map((hex) => toOklch(hex).h);
  for (let i = 0; i < hues.length; i++) {
    const a = hues[i]!;
    const b = hues[(i + 1) % hues.length]!;
    const gap = Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
    assert.ok(gap >= 25, `hue gap between ${ops.SPACE_COLORS[i]} and ${ops.SPACE_COLORS[(i + 1) % hues.length]} is ${gap.toFixed(1)}`);
  }
  let c: Config = { version: 1, rail: [], spaces: [] };
  const picked: string[] = [];
  for (let i = 0; i < 14; i++) {
    const color = ops.nextColor(c);
    picked.push(color);
    c = ops.addSpace(c, { id: `sp-${i}`, name: `Space ${i}`, color });
  }
  assert.deepEqual(picked.slice(0, 12), ops.SPACE_COLORS);
  assert.equal(picked[12], ops.SPACE_COLORS[0]);
  assert.equal(picked[13], ops.SPACE_COLORS[1]);

  const themed = ops.setTheme(c, 'graphite');
  assert.equal(themed.defaults?.theme, 'graphite');
  assert.equal(c.defaults?.theme, undefined);
});
