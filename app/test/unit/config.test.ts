import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { defaultConfig, extensionsFor, resolveDefaults, validateConfig, ONEPASSWORD_STORE_ID } from '../../src/config/schema.ts';
import type { Config } from '../../src/core/types.ts';

const errors = (raw: unknown) => validateConfig(raw).issues.filter((i) => i.level === 'error').map((i) => `${i.path}: ${i.message}`);
const warnings = (raw: unknown) => validateConfig(raw).issues.filter((i) => i.level === 'warning').map((i) => `${i.path}: ${i.message}`);
const minimal = (over: Record<string, unknown> = {}) => ({ version: 1, rail: [{ spaces: ['a'] }], spaces: [{ id: 'a', name: 'A', color: '#5e8ff0' }], ...over });

test('the example config in docs loads without errors or repairs', () => {
  const file = path.join(import.meta.dirname, '..', '..', '..', 'docs', 'examples', 'bulkhead.config.yaml');
  const { config, issues } = validateConfig(parse(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(issues, []);
  assert.ok(config);
  assert.equal(config.spaces.length, 6);
  assert.deepEqual(config.spaces.find((s) => s.id === 'sp-contoso')?.templates, ['tpl-m365']);
  // Its timings are the D11 defaults.
  const r = resolveDefaults(config);
  assert.deepEqual(r.policies.standard, { freeze: 10, sleep: 60, close: Infinity });
  assert.deepEqual(r.policies.aggressive, { freeze: 1, sleep: 5, close: Infinity });
  assert.deepEqual(r.policies.ephemeral, { freeze: 1, sleep: 5, close: 10 });
  assert.equal(r.graceMin, 30);
});

test('the default config is valid and carries 1Password into every space', () => {
  const d = defaultConfig();
  assert.deepEqual(validateConfig(d).issues, []);
  assert.equal(extensionsFor(d, d.spaces[0]!.id)[0]?.store_id, ONEPASSWORD_STORE_ID);
  assert.deepEqual(resolveDefaults(d).policies.ephemeral, { freeze: 1, sleep: 5, close: 10 });
});

test('a file that is not a version 1 mapping is refused', () => {
  assert.equal(validateConfig('nope').config, null);
  assert.equal(validateConfig([]).config, null);
  assert.match(errors(minimal({ version: 2 }))[0]!, /^version:/);
});

test('ids must be well formed and unique across the whole file', () => {
  assert.match(errors(minimal({ spaces: [{ id: 'a b', name: 'A', color: '#5e8ff0' }], rail: [] }))[0]!, /spaces\[0\]\.id/);
  const dup = minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', apps: [{ id: 'a', name: 'App', url: 'https://x.test/', mode: 'follow' }] }] });
  assert.match(errors(dup)[0]!, /already used/);
});

test('spaces, apps and rules are checked field by field', () => {
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: 'green' }] }))[0]!, /color/);
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: '', color: '#5e8ff0' }] }))[0]!, /name/);
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', lifecycle: { tabs: 'sleepy' } }] }))[0]!, /lifecycle\.tabs/);
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', apps: [{ id: 'x', name: 'X', url: 'javascript:alert(1)', mode: 'follow' }] }] }))[0]!, /url/);
  assert.match(errors(minimal({ site_rules: [{ match: 'x.test', lifecycle: 'never' }] }))[0]!, /site_rules\[0\]/);
  assert.match(errors(minimal({ defaults: { policies: { standard: { freeze_after: 'soon' } } } }))[0]!, /freeze_after/);
  assert.match(errors(minimal({ defaults: { search_url: 'https://x.test/search' } }))[0]!, /search_url/);
  assert.match(errors(minimal({ extensions: [{ id: 'e', name: 'E', mode: 'carry_along', store_id: 'short' }] }))[0]!, /store_id/);
});

test('an app without a mode is a Follow app', () => {
  const { config } = validateConfig(minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', apps: [{ id: 'x', name: 'X', url: 'https://x.test/' }] }] }));
  assert.equal(config?.spaces[0]?.apps?.[0]?.mode, 'follow');
});

test('the rail is repaired so every space appears exactly once', () => {
  const raw = { version: 1, rail: [{ group: { id: 'g', name: 'G' }, spaces: ['a', 'ghost', 'a'] }, { spaces: ['a'] }], spaces: [{ id: 'a', name: 'A', color: '#5e8ff0' }, { id: 'b', name: 'B', color: '#e2a84f' }] };
  const { config, issues } = validateConfig(raw);
  assert.ok(config);
  assert.deepEqual(config.rail, [{ group: { id: 'g', name: 'G' }, spaces: ['a'] }, { spaces: ['b'] }]);
  assert.equal(issues.filter((i) => i.level === 'warning').length, 4);
  assert.deepEqual(errors(raw), []);
});

test('keys the app does not know are kept as they are', () => {
  const raw = minimal({ future_feature: { a: 1 }, spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', badge: 'new' }] });
  const { config } = validateConfig(raw);
  assert.deepEqual((config as unknown as Record<string, unknown>).future_feature, { a: 1 });
  assert.equal((config!.spaces[0] as unknown as Record<string, unknown>).badge, 'new');
  assert.deepEqual(warnings(raw), []);
});

test('timings in the file replace the defaults, one by one', () => {
  const c = minimal({ defaults: { lifecycle: { tabs: 'aggressive' }, policies: { standard: { sleep_after: '2h' }, ephemeral: { close_after: '15m' } }, media_grace_after_pause: '5m', search_url: 'https://duckduckgo.com/?q={query}' } }) as unknown as Config;
  const r = resolveDefaults(c);
  assert.deepEqual(r.policies.standard, { freeze: 10, sleep: 120, close: Infinity });
  assert.equal(r.policies.ephemeral.close, 15);
  assert.equal(r.graceMin, 5);
  assert.equal(r.searchUrl, 'https://duckduckgo.com/?q={query}');
  assert.deepEqual(r.global, { apps: undefined, tabs: 'aggressive' });
});

test('which extensions a space runs', () => {
  const c = minimal({
    extensions: [
      { id: 'e1', name: 'Everywhere', mode: 'carry_along', path: '/x/one' },
      { id: 'e2', name: 'Off in a', mode: 'carry_along', path: '/x/two', disabled_in: ['a'] },
      { id: 'e3', name: 'Only a', mode: 'space_local', path: '/x/three', spaces: ['a'] },
      { id: 'e4', name: 'No source', mode: 'carry_along' },
    ],
  }) as unknown as Config;
  assert.deepEqual(extensionsFor(c, 'a').map((x) => x.id), ['e1', 'e3']);
  assert.deepEqual(extensionsFor(c, 'b').map((x) => x.id), ['e1', 'e2']);
});

test('a space takes any colour, an icon and an app bar order; an app takes an icon', () => {
  const raw = minimal({
    spaces: [
      {
        id: 'a',
        name: 'A',
        color: '#7A3fe0',
        icon: 'server',
        app_bar: ['ag-1'],
        apps: [{ id: 'app-1', name: 'Mail', url: 'https://mail.test/', icon: '📧' }],
        app_groups: [{ id: 'ag-1', name: 'Tools', apps: [{ id: 'app-2', name: 'Wiki', url: 'https://wiki.test/', icon: 'book' }] }],
      },
    ],
  });
  const { config, issues } = validateConfig(raw);
  assert.deepEqual(issues, []);
  assert.deepEqual([config!.spaces[0]!.color, config!.spaces[0]!.icon, config!.spaces[0]!.app_bar, config!.spaces[0]!.apps![0]!.icon], ['#7A3fe0', 'server', ['ag-1'], '📧']);
  // An icon is short text; an order is a list of ids.
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', icon: 'x'.repeat(33) }] }))[0]!, /spaces\[0\]\.icon: expected the name of an icon/);
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', icon: 7 }] }))[0]!, /spaces\[0\]\.icon/);
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', apps: [{ id: 'x', name: 'X', url: 'https://x.test/', icon: '' }] }] }))[0]!, /apps\[0\]\.icon/);
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', app_bar: 'ag-1' }] }))[0]!, /app_bar: expected a list/);
  assert.match(errors(minimal({ spaces: [{ id: 'a', name: 'A', color: 'teal' }] }))[0]!, /color: expected a colour/);
});

test('agents: each has an id and a plain name; it is on this Mac or on another machine, not both', () => {
  const agents = (list: unknown) => minimal({ agents: list });
  const { config, issues } = validateConfig(agents([{ id: 'ag-claude', name: 'Claude', color: '#b18cf0' }, { id: 'ag-nightly', name: 'Nightly', connect: ['remote'], machine: 'remote host', remote_mode: 'interactive' }]));
  assert.deepEqual(issues, []);
  // An agent that doesn't say how it connects is a local one, over MCP and CDP.
  assert.deepEqual(config!.agents!.map((a) => a.connect), [['mcp', 'cdp'], ['remote']]);
  assert.match(errors(agents('ag-claude'))[0]!, /^agents: expected a list/);
  assert.match(errors(agents([{ id: 'ag x', name: 'X' }]))[0]!, /agents\[0\]\.id/);
  assert.match(errors(agents([{ id: 'a', name: 'X' }]))[0]!, /already used/, 'an agent id is unique across the whole file');
  assert.match(errors(agents([{ id: 'ag', name: '' }]))[0]!, /agents\[0\]\.name/);
  assert.match(errors(agents([{ id: 'ag', name: 'x'.repeat(41) }]))[0]!, /agents\[0\]\.name/);
  assert.match(errors(agents([{ id: 'ag', name: `Bulk${String.fromCodePoint(0x202e)}head` }]))[0]!, /agents\[0\]\.name/, "a name can't carry characters that reorder text");
  assert.match(errors(agents([{ id: 'ag', name: 'two\nlines' }]))[0]!, /agents\[0\]\.name/);
  assert.match(errors(agents([{ id: 'ag', name: 'X', color: 'purple' }]))[0]!, /agents\[0\]\.color/);
  assert.match(errors(agents([{ id: 'ag', name: 'X', connect: ['telnet'] }]))[0]!, /agents\[0\]\.connect/);
  assert.match(errors(agents([{ id: 'ag', name: 'X', connect: [] }]))[0]!, /agents\[0\]\.connect/);
  assert.match(errors(agents([{ id: 'ag', name: 'X', connect: ['mcp', 'remote'] }]))[0]!, /either on this Mac .* or on another machine/);
  assert.match(errors(agents([{ id: 'ag', name: 'X', own_identity: 'yes' }]))[0]!, /own_identity/);
  assert.match(errors(agents([{ id: 'ag', name: 'X', machine: 'x'.repeat(41) }]))[0]!, /machine/);
  assert.match(errors(agents([{ id: 'ag', name: 'X', remote_mode: 'full' }]))[0]!, /remote_mode: expected one of read_only, interactive, scripted/);
});

test("a space's agent policy is checked key by key; a slip is an error, never a guess", () => {
  const space = (agent: unknown, agents: unknown[] = [{ id: 'ag-n', name: 'Nightly', connect: ['remote'] }]) => minimal({ agents, spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', agent, apps: [{ id: 'app-fw', name: 'Firewall', url: 'https://fw.test/' }] }] });
  const good = { allow_warp: true, navigation: ['*.microsoft.com', 'login.microsoftonline.com'], new_tabs_in_space_identity: false, cookie_access: false, record: true, standing: [{ agent: 'ag-n', app: 'app-fw', mode: 'read_only', sites: ['fw.test'] }] };
  const { config, issues } = validateConfig(space(good));
  assert.deepEqual(issues, []);
  assert.deepEqual(config!.spaces[0]!.agent, good);
  assert.match(errors(space('off'))[0]!, /spaces\[0\]\.agent: expected a mapping/);
  assert.match(errors(space({ allow_warp: 'no' }))[0]!, /agent\.allow_warp: expected true or false/);
  assert.match(errors(space({ new_tabs_in_space_identity: 1 }))[0]!, /new_tabs_in_space_identity/);
  assert.match(errors(space({ record: 'always' }))[0]!, /agent\.record/);
  assert.match(errors(space({ navigation: '*.microsoft.com' }))[0]!, /agent\.navigation: expected a list of sites/);
  assert.match(errors(space({ navigation: ['*.com'] }))[0]!, /agent\.navigation/, 'an entry that would cover a whole ending is refused');
  assert.match(errors(space({ navigation: ['co.uk'] }))[0]!, /agent\.navigation/);
  assert.match(errors(space({ navigation: [7] }))[0]!, /agent\.navigation/);
  assert.match(errors(space({ standing: { agent: 'ag-n', app: 'app-fw' } }))[0]!, /agent\.standing: expected a list/);
  assert.match(errors(space({ standing: [{ agent: 'ag-n' }] }))[0]!, /names one app or one group/);
  assert.match(errors(space({ standing: [{ agent: 'ag-n', app: 'app-fw', group: 'g' }] }))[0]!, /names one app or one group/);
  assert.match(errors(space({ standing: [{ app: 'app-fw' }] }))[0]!, /standing\[0\]: expected \{ agent, app \}/);
  assert.match(errors(space({ standing: [{ agent: 'ag-n', app: 'app-fw', mode: 'everything' }] }))[0]!, /standing\[0\]\.mode/);
  assert.match(errors(space({ standing: [{ agent: 'ag-n', app: 'app-fw', sites: ['*'] }] }))[0]!, /standing\[0\]\.sites/);
});

test('a policy can only narrow what was written: cookies stay off, and a standing grant for no agent is left out', () => {
  const raw = minimal({ agents: [{ id: 'ag-n', name: 'Nightly', connect: ['remote'] }], spaces: [{ id: 'a', name: 'A', color: '#5e8ff0', agent: { cookie_access: true, standing: [{ agent: 'ag-gone', app: 'app-fw' }, { agent: 'ag-n', group: 'tpl' }] } }] });
  const { config } = validateConfig(raw);
  assert.deepEqual(errors(raw), []);
  assert.equal(config!.spaces[0]!.agent!.cookie_access, false);
  assert.deepEqual(config!.spaces[0]!.agent!.standing, [{ agent: 'ag-n', group: 'tpl' }]);
  assert.deepEqual(warnings(raw).map((w) => w.split(':')[0]), ['spaces[0].agent.cookie_access', 'spaces[0].agent.standing[0].agent']);
});

test("the rail's agent entry is gone: a config that still has one loads with a warning, and the entry is dropped", () => {
  const raw = minimal({ agents: [{ id: 'ag-claude', name: 'Claude' }], rail: [{ agent: 'ag-claude' }, { spaces: ['a'] }, { agent: 7 }] });
  const { config, issues } = validateConfig(raw);
  assert.ok(config, 'the file is still usable');
  assert.deepEqual(config.rail, [{ spaces: ['a'] }]);
  assert.deepEqual(errors(raw), []);
  assert.equal(issues.length, 2);
  for (const i of issues) assert.match(`${i.level} ${i.path}: ${i.message}`, /^warning rail\[[02]\]\.agent: the agent area is always at the bottom of the rail now; this entry is dropped$/);
});

test('app.sites validates a list of allowed site patterns and rejects invalid entries', () => {
  const ok = validateConfig({
    version: 1,
    spaces: [{ id: 'sp-a', name: 'Alpha', color: '#46b98f', apps: [{ id: 'app-sq', name: 'Square', url: 'https://app.payments.example/dashboard/', mode: 'follow', sites: ['app-assets.example', '*.payments.example'] }] }],
  });
  assert.deepEqual(ok.issues.filter((i) => i.level === 'error'), []);
  const bad = validateConfig({
    version: 1,
    spaces: [{ id: 'sp-a', name: 'Alpha', color: '#46b98f', apps: [{ id: 'app-sq', name: 'Square', url: 'https://app.payments.example/dashboard/', mode: 'follow', sites: ['not a site'] }] }],
  });
  assert.ok(bad.issues.some((i) => i.level === 'error' && i.path === 'spaces[0].apps[0].sites'));
  const okSpace = validateConfig({
    version: 1,
    spaces: [{ id: 'sp-a', name: 'Alpha', color: '#46b98f', app_sites: { 'app-admin': ['res.cdn.office.net'] } }],
  });
  assert.deepEqual(okSpace.issues.filter((i) => i.level === 'error'), []);
  const badSpace = validateConfig({
    version: 1,
    spaces: [{ id: 'sp-a', name: 'Alpha', color: '#46b98f', app_sites: { 'app-admin': ['bad host'] } }],
  });
  assert.ok(badSpace.issues.some((i) => i.level === 'error' && i.path === 'spaces[0].app_sites.app-admin'));
});

test('defaults.theme validates valid values, warns and drops invalid values, and leaves absent configs untouched', () => {
  for (const theme of ['system', 'slate', 'graphite', 'paper']) {
    const raw = minimal({ defaults: { theme } });
    const res = validateConfig(raw);
    assert.deepEqual(res.issues, []);
    assert.equal(res.config!.defaults?.theme, theme);
    assert.equal(resolveDefaults(res.config!).theme, theme);
  }
  const bad = minimal({ defaults: { theme: 'neon' } });
  const badRes = validateConfig(bad);
  assert.deepEqual(badRes.issues.filter((i) => i.level === 'error'), []);
  assert.ok(badRes.issues.some((i) => i.level === 'warning' && i.path === 'defaults.theme'));
  assert.equal(badRes.config!.defaults?.theme, undefined);
  assert.equal(resolveDefaults(badRes.config!).theme, 'system');

  const absent = minimal();
  const absRes = validateConfig(absent);
  assert.deepEqual(absRes.issues, []);
  assert.equal(absRes.config!.defaults, undefined);
  assert.equal(resolveDefaults(absRes.config!).theme, 'system');
});

test('image:<16hex>.png icon refs validate cleanly on spaces and apps, while traversal/invalid image: refs warn and drop', () => {
  const validRef = 'image:0123456789abcdef.png';
  const ok = validateConfig(
    minimal({
      spaces: [
        {
          id: 'a',
          name: 'A',
          color: '#5e8ff0',
          icon: validRef,
          apps: [{ id: 'app-1', name: 'App', url: 'https://x.test/', mode: 'follow', icon: validRef }],
        },
      ],
    }),
  );
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.config!.spaces[0]!.icon, validRef);
  assert.equal(ok.config!.spaces[0]!.apps![0]!.icon, validRef);

  for (const badRef of ['image:../etc/passwd', 'image:nothex.png', 'image:0123456789ABCDEF.png', 'IMAGE:0123456789abcdef.png']) {
    const res = validateConfig(
      minimal({
        spaces: [
          {
            id: 'a',
            name: 'A',
            color: '#5e8ff0',
            icon: badRef,
            apps: [{ id: 'app-1', name: 'App', url: 'https://x.test/', mode: 'follow', icon: badRef }],
          },
        ],
      }),
    );
    assert.deepEqual(res.issues.filter((i) => i.level === 'error'), [], badRef);
    assert.ok(res.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].icon'), badRef);
    assert.ok(res.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].apps[0].icon'), badRef);
    assert.equal(res.config!.spaces[0]!.icon, undefined, badRef);
    assert.equal(res.config!.spaces[0]!.apps![0]!.icon, undefined, badRef);
  }
});

test('count and count_from validate cleanly on local and template apps, drop invalid values with warnings, and leave old configs unchanged', () => {
  const valid = validateConfig(
    minimal({
      templates: [
        {
          id: 'tpl-1',
          name: 'M365',
          version: 1,
          apps: [{ id: 'mail', name: 'Mail', url: 'https://mail.test/', mode: 'follow', count: true, count_from: 'badge' }],
        },
      ],
      spaces: [
        {
          id: 'a',
          name: 'A',
          color: '#5e8ff0',
          apps: [
            { id: 'tix', name: 'Tickets', url: 'https://tix.test/', mode: 'follow', count: true, count_from: 'auto' },
            { id: 'chat', name: 'Chat', url: 'https://chat.test/', mode: 'follow', count: false, count_from: 'notifications' },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(valid.issues, []);
  assert.equal(valid.config!.templates![0]!.apps[0]!.count, true);
  assert.equal(valid.config!.templates![0]!.apps[0]!.count_from, 'badge');
  assert.equal(valid.config!.spaces[0]!.apps![0]!.count, true);
  assert.equal(valid.config!.spaces[0]!.apps![1]!.count_from, 'notifications');

  const bad = validateConfig(
    minimal({
      templates: [
        {
          id: 'tpl-1',
          name: 'M365',
          version: 1,
          apps: [{ id: 'mail', name: 'Mail', url: 'https://mail.test/', mode: 'follow', count: 'yes' as unknown as boolean, count_from: 'magic' as unknown as 'auto' }],
        },
      ],
      spaces: [
        {
          id: 'a',
          name: 'A',
          color: '#5e8ff0',
          apps: [{ id: 'tix', name: 'Tickets', url: 'https://tix.test/', mode: 'follow', count: 1 as unknown as boolean, count_from: 'bogus' as unknown as 'auto' }],
        },
      ],
    }),
  );
  assert.deepEqual(bad.issues.filter((i) => i.level === 'error'), []);
  assert.ok(bad.issues.some((i) => i.level === 'warning' && i.path === 'templates[0].apps[0].count'));
  assert.ok(bad.issues.some((i) => i.level === 'warning' && i.path === 'templates[0].apps[0].count_from'));
  assert.ok(bad.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].apps[0].count'));
  assert.ok(bad.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].apps[0].count_from'));
  assert.equal(bad.config!.templates![0]!.apps[0]!.count, undefined);
  assert.equal(bad.config!.templates![0]!.apps[0]!.count_from, undefined);
  assert.equal(bad.config!.spaces[0]!.apps![0]!.count, undefined);
  assert.equal(bad.config!.spaces[0]!.apps![0]!.count_from, undefined);

  // Absent count / count_from leaves old configs byte-identical on round-trip.
  const old = minimal({
    spaces: [
      {
        id: 'a',
        name: 'A',
        color: '#5e8ff0',
        apps: [{ id: 'tix', name: 'Tickets', url: 'https://tix.test/', mode: 'follow' }],
      },
    ],
  });
  const before = stringify(old);
  const parsed = validateConfig(parse(before));
  assert.deepEqual(parsed.issues, []);
  assert.equal(stringify(parsed.config!), before);
});

test('Pass 3D: companion_groups per-app space validates known Space IDs, warns & falls back on invalid or incognito, and keeps legacy configs byte-identical', () => {
  // Valid forward & backward cross-space references across spaces[]
  const ok = validateConfig(
    minimal({
      spaces: [
        {
          id: 'sp-a',
          name: 'Alpha',
          color: '#5e8ff0',
          companion_groups: [
            {
              id: 'cg-onb',
              name: 'Onboarding',
              apps: [
                { id: 'ca-1', name: 'Checklist', url: 'https://check.test/', mode: 'follow', space: 'sp-a' },
                { id: 'ca-2', name: 'Gemini', url: 'https://gemini.test/', mode: 'follow', space: 'sp-b' },
              ],
            },
          ],
        },
        { id: 'sp-b', name: 'AI', color: '#e2a84f' },
      ],
      rail: [{ spaces: ['sp-a', 'sp-b'] }],
    }),
  );
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.config!.spaces[0]!.companion_groups![0]!.apps[0]!.space, 'sp-a');
  assert.equal(ok.config!.spaces[0]!.companion_groups![0]!.apps[1]!.space, 'sp-b');

  // Unknown space warns & falls back (deleted); incognito companion group warns & strips space.
  const bad = validateConfig(
    minimal({
      spaces: [
        {
          id: 'sp-a',
          name: 'Alpha',
          color: '#5e8ff0',
          companion_groups: [
            {
              id: 'cg-bad',
              name: 'Mixed',
              apps: [{ id: 'ca-bad', name: 'Ghost', url: 'https://ghost.test/', mode: 'follow', space: 'sp-missing' }],
            },
            {
              id: 'cg-inc',
              name: 'Scratch',
              incognito: true,
              apps: [{ id: 'ca-inc', name: 'Search', url: 'https://search.test/', mode: 'follow', space: 'sp-a' }],
            },
          ],
        },
      ],
      rail: [{ spaces: ['sp-a'] }],
    }),
  );
  assert.deepEqual(bad.issues.filter((i) => i.level === 'error'), []);
  assert.ok(bad.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].companion_groups[0].apps[0].space'));
  assert.ok(bad.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].companion_groups[1].apps[0].space'));
  assert.equal(bad.config!.spaces[0]!.companion_groups![0]!.apps[0]!.space, undefined);
  assert.equal(bad.config!.spaces[0]!.companion_groups![1]!.apps[0]!.space, undefined);

  // Legacy companion_groups without space remain byte-identical on round-trip.
  const legacy = minimal({
    spaces: [
      {
        id: 'sp-a',
        name: 'Alpha',
        color: '#5e8ff0',
        companion_groups: [
          {
            id: 'cg-legacy',
            name: 'Tools',
            apps: [{ id: 'ca-leg', name: 'Docs', url: 'https://docs.test/', mode: 'follow' }],
          },
        ],
      },
    ],
    rail: [{ spaces: ['sp-a'] }],
  });
  const before = stringify(legacy);
  const parsed = validateConfig(parse(before));
  assert.deepEqual(parsed.issues, []);
  assert.equal(stringify(parsed.config!), before);
});

test('Pass 3F: media_ignore validates cleanly on Space, Template, and Companion Apps and stays byte-identical when absent', () => {
  const valid = validateConfig(
    minimal({
      templates: [
        {
          id: 'tpl-chat',
          name: 'Chat',
          apps: [{ id: 'ta-chat', name: 'Teams', url: 'https://teams.test/', mode: 'follow', media_ignore: true }],
        },
      ],
      spaces: [
        {
          id: 'sp-a',
          name: 'Alpha',
          color: '#5e8ff0',
          templates: ['tpl-chat'],
          apps: [{ id: 'a-mail', name: 'Mail', url: 'https://mail.test/', mode: 'follow', media_ignore: true }],
          companion_groups: [
            {
              id: 'cg-1',
              name: 'Side',
              apps: [{ id: 'ca-chat', name: 'Remote', url: 'https://bot.test/', mode: 'follow', media_ignore: true }],
            },
          ],
        },
      ],
      rail: [{ spaces: ['sp-a'] }],
    }),
  );
  assert.deepEqual(valid.issues, []);
  assert.equal(valid.config!.templates![0]!.apps[0]!.media_ignore, true);
  assert.equal(valid.config!.spaces[0]!.apps![0]!.media_ignore, true);
  assert.equal(valid.config!.spaces[0]!.companion_groups![0]!.apps[0]!.media_ignore, true);

  const invalid = validateConfig(
    minimal({
      templates: [
        {
          id: 'tpl-chat',
          name: 'Chat',
          apps: [{ id: 'ta-chat', name: 'Teams', url: 'https://teams.test/', mode: 'follow', media_ignore: 'yes' as unknown as boolean }],
        },
      ],
      spaces: [
        {
          id: 'sp-a',
          name: 'Alpha',
          color: '#5e8ff0',
          apps: [{ id: 'a-mail', name: 'Mail', url: 'https://mail.test/', mode: 'follow', media_ignore: 1 as unknown as boolean }],
          companion_groups: [
            {
              id: 'cg-1',
              name: 'Side',
              apps: [{ id: 'ca-chat', name: 'Remote', url: 'https://bot.test/', mode: 'follow', media_ignore: 'no' as unknown as boolean }],
            },
          ],
        },
      ],
      rail: [{ spaces: ['sp-a'] }],
    }),
  );
  assert.deepEqual(invalid.issues.filter((i) => i.level === 'error'), []);
  assert.ok(invalid.issues.some((i) => i.level === 'warning' && i.path === 'templates[0].apps[0].media_ignore'));
  assert.ok(invalid.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].apps[0].media_ignore'));
  assert.ok(invalid.issues.some((i) => i.level === 'warning' && i.path === 'spaces[0].companion_groups[0].apps[0].media_ignore'));
  assert.equal(invalid.config!.templates![0]!.apps[0]!.media_ignore, undefined);
  assert.equal(invalid.config!.spaces[0]!.apps![0]!.media_ignore, undefined);
  assert.equal(invalid.config!.spaces[0]!.companion_groups![0]!.apps[0]!.media_ignore, undefined);

  // Absent media_ignore keeps YAML byte-identical on round-trip.
  const legacy = minimal({
    spaces: [
      {
        id: 'sp-a',
        name: 'Alpha',
        color: '#5e8ff0',
        apps: [{ id: 'a-mail', name: 'Mail', url: 'https://mail.test/', mode: 'follow' }],
      },
    ],
    rail: [{ spaces: ['sp-a'] }],
  });
  const before = stringify(legacy);
  const parsed = validateConfig(parse(before));
  assert.deepEqual(parsed.issues, []);
  assert.equal(stringify(parsed.config!), before);
});
