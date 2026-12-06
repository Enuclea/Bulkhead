// The rules about agents and grants that need no page to decide.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_NOTE, ONBOARD_APP_PROMPT, agentWhere, blockedStatusMessage, defaultMode, formatBlockedSites, grantRefusedBy, grantSites, hasOwnSpace, isRemoteAgent, ownGrantId, ownSpaceId, ownerOfSpace, standingCovers, standingEntry, withinSites } from '../../src/browser/agents.ts';
import { validateConfig } from '../../src/config/schema.ts';
import type { AgentDef, SpaceAgentPolicy, StandingGrantDef } from '../../src/core/types.ts';

const local: AgentDef = { id: 'ag-claude', name: 'Claude', connect: ['mcp', 'cdp'] };
const remote: AgentDef = { id: 'ag-atlas', name: 'Atlas', connect: ['remote'], machine: ' remote host ' };

test('where an agent is decides what it may have: only one on this Mac has a space of its own', () => {
  assert.deepEqual([isRemoteAgent(local), hasOwnSpace(local), agentWhere(local)], [false, true, 'on this Mac']);
  assert.deepEqual([isRemoteAgent(remote), hasOwnSpace(remote), agentWhere(remote)], [true, false, 'remote host']);
  assert.equal(hasOwnSpace({ ...local, own_identity: false }), false);
  // Saying so in the config doesn't give a remote agent one.
  assert.equal(hasOwnSpace({ ...remote, own_identity: true }), false);
  assert.equal(agentWhere({ ...remote, machine: undefined }), 'another machine');
  assert.equal(isRemoteAgent({ id: 'x', name: 'X' }), false);
});

test("an agent's own space can never be taken for one of yours: no config id may hold its name", () => {
  assert.equal(ownSpaceId('ag-claude'), 'agent@ag-claude');
  assert.equal(ownerOfSpace('agent@ag-claude'), 'ag-claude');
  assert.equal(ownerOfSpace('sp-a'), null);
  assert.equal(ownerOfSpace('agent-ag-claude'), null);
  assert.equal(ownGrantId('ag-claude'), 'own@ag-claude');
  // The config refuses a space, or an agent, whose id has an "@" in it.
  for (const id of ['agent@ag-claude', 'own@ag-claude', '@', 'a@b']) {
    const spaces = validateConfig({ version: 1, rail: [], spaces: [{ id, name: 'X', color: '#5e8ff0' }] });
    assert.ok(spaces.issues.some((i) => i.level === 'error' && i.path === 'spaces[0].id'), id);
    const agents = validateConfig({ version: 1, rail: [], spaces: [], agents: [{ id, name: 'X' }] });
    assert.ok(agents.issues.some((i) => i.level === 'error'), id);
  }
});

test('the mode a grant starts with: interactive by default for local and remote agents, read-only for standing grants (M-9)', () => {
  assert.equal(defaultMode(local, null), 'interactive');
  assert.equal(defaultMode(remote, null), 'interactive');
  assert.equal(defaultMode({ ...remote, remote_mode: 'read_only' }, null), 'read_only');
  assert.equal(defaultMode({ ...remote, remote_mode: 'scripted' }, null), 'scripted');
  assert.equal(defaultMode(remote, { agent: 'ag-atlas', app: 'a' }), 'read_only');
  assert.equal(defaultMode(local, { agent: 'ag-claude', app: 'a', mode: 'interactive' }), 'interactive');
});

test('a site is within a list when it is one of its names or under one, and never by resemblance', () => {
  const list = ['contoso.test', 'login.microsoft.test'];
  for (const yes of ['contoso.test', 'admin.contoso.test', 'a.b.contoso.test', 'login.microsoft.test']) assert.equal(withinSites(yes, list), true, yes);
  for (const no of ['evilcontoso.test', 'contoso.test.evil.test', 'microsoft.test', 'test', '', 'contoso.testx']) assert.equal(withinSites(no, list), false, no);
  assert.equal(withinSites('contoso.test', []), false);
});

test("a grant's sites: yours if you gave any, else the space's, else the page's own (M-9)", () => {
  const urls = ['https://admin.contoso.test/users'];
  // Both local and remote agents default to the page's own site when no explicit or space list is set.
  assert.deepEqual(grantSites({ policy: undefined, remote: false, urls }), { sites: ['contoso.test'] });
  assert.deepEqual(grantSites({ asked: '   ', policy: {}, remote: false, urls }), { sites: ['contoso.test'] });
  assert.deepEqual(grantSites({ policy: undefined, remote: false, urls: ['about:blank'] }), { sites: null });
  // An agent on another machine always gets a list.
  assert.deepEqual(grantSites({ policy: undefined, remote: true, urls }), { sites: ['contoso.test'] });
  assert.match((grantSites({ policy: undefined, remote: true, urls: ['about:blank'] }) as { refused: string }).refused, /needs a list of sites/);
  assert.match((grantSites({ policy: undefined, remote: true, urls: [] }) as { refused: string }).refused, /needs a list of sites/);
  // The space's list is the grant's when you give none.
  const policy: SpaceAgentPolicy = { navigation: ['Contoso.test', 'https://login.microsoft.test/x'] };
  assert.deepEqual(grantSites({ policy, remote: false, urls }), { sites: ['contoso.test', 'login.microsoft.test'] });
  assert.deepEqual(grantSites({ policy, remote: true, urls }), { sites: ['contoso.test', 'login.microsoft.test'] });
  // Yours may be narrower than the space's and never wider.
  assert.deepEqual(grantSites({ asked: 'admin.contoso.test', policy, remote: true, urls }), { sites: ['admin.contoso.test'] });
  assert.deepEqual(grantSites({ asked: ['admin.contoso.test'], policy, remote: false, urls }), { sites: ['admin.contoso.test'] });
  assert.match((grantSites({ asked: 'admin.contoso.test evil.test', policy, remote: false, urls }) as { refused: string }).refused, /^evil\.test isn't among the sites this space lets agents use \(contoso\.test, login\.microsoft\.test\)$/);
  assert.match((grantSites({ asked: 'test', policy, remote: false, urls }) as { refused: string }).refused, /among the sites|none of those is a site/);
  assert.match((grantSites({ asked: '!!! ???', policy: undefined, remote: false, urls }) as { refused: string }).refused, /none of those is a site/);
  // The page being lent has to be on the list it is lent with; a page that isn't open yet has no say.
  assert.match((grantSites({ asked: 'fabrikam.test', policy: undefined, remote: false, urls }) as { refused: string }).refused, /this page \(admin\.contoso\.test\) isn't one of those sites \(fabrikam\.test\)/);
  assert.deepEqual(grantSites({ asked: 'fabrikam.test', policy: undefined, remote: false, urls: ['about:blank', ''] }), { sites: ['fabrikam.test'] });
  // An empty list from the space means no site at all, and nothing can be lent with it.
  assert.match((grantSites({ policy: { navigation: [] }, remote: false, urls }) as { refused: string }).refused, /isn't one of those sites \(none\)/);
});

test("a standing grant needs the space's opt-in for that agent and that app or group", () => {
  const policy: SpaceAgentPolicy = {
    standing: [
      { agent: 'ag-nightly', app: 'app-mail', mode: 'read_only' },
      { agent: 'ag-nightly', group: 'ag-ops' },
    ],
  };
  assert.equal(standingEntry(policy, 'ag-nightly', { kind: 'app', app: 'app-mail' })?.mode, 'read_only');
  assert.ok(standingEntry(policy, 'ag-nightly', { kind: 'group', group: 'ag-ops' }));
  assert.equal(standingEntry(policy, 'ag-atlas', { kind: 'app', app: 'app-mail' }), null);
  assert.equal(standingEntry(policy, 'ag-nightly', { kind: 'app', app: 'ag-ops' }), null);
  assert.equal(standingEntry(policy, 'ag-nightly', { kind: 'group', group: 'app-mail' }), null);
  // A tab is never lent standing, and neither are an agent's own tabs.
  assert.equal(standingEntry(policy, 'ag-nightly', { kind: 'tab', item: 'app-mail' }), null);
  assert.equal(standingEntry(policy, 'ag-nightly', { kind: 'own' }), null);
  assert.equal(standingEntry(undefined, 'ag-nightly', { kind: 'app', app: 'app-mail' }), null);
});

test('a standing grant does no more than the opt-in says: no wider a mode, no other sites', () => {
  // An opt-in that names no mode is for reading only.
  assert.equal(standingCovers({ agent: 'a', app: 'x' }, 'read_only', null), true);
  assert.equal(standingCovers({ agent: 'a', app: 'x' }, 'interactive', null), false);
  assert.equal(standingCovers({ agent: 'a', app: 'x' }, 'scripted', null), false);
  assert.equal(standingCovers({ agent: 'a', app: 'x', mode: 'interactive' }, 'read_only', null), true);
  assert.equal(standingCovers({ agent: 'a', app: 'x', mode: 'interactive' }, 'interactive', ['anything.test']), true);
  assert.equal(standingCovers({ agent: 'a', app: 'x', mode: 'interactive' }, 'scripted', null), false);
  assert.equal(standingCovers({ agent: 'a', app: 'x', mode: 'scripted' }, 'scripted', null), true);
  // With sites in the opt-in, the grant has a list and all of it is inside them.
  const entry: StandingGrantDef = { agent: 'a', app: 'x', mode: 'read_only', sites: ['mail.contoso.test'] };
  assert.equal(standingCovers(entry, 'read_only', ['mail.contoso.test']), true);
  assert.equal(standingCovers(entry, 'read_only', ['eu.mail.contoso.test']), true);
  assert.equal(standingCovers(entry, 'read_only', ['contoso.test']), false);
  assert.equal(standingCovers(entry, 'read_only', ['mail.contoso.test', 'evil.test']), false);
  assert.equal(standingCovers(entry, 'read_only', null), false);
  assert.equal(standingCovers({ ...entry, sites: [] }, 'read_only', ['mail.contoso.test']), false);
});

test('a grant does not outlive the policy it was made under', () => {
  const tab = { agent: 'ag-claude', what: { kind: 'tab', item: 't' } as const, sites: null, standing: false, mode: 'scripted' as const };
  assert.equal(grantRefusedBy(tab, undefined), null);
  assert.equal(grantRefusedBy(tab, {}), null);
  assert.equal(grantRefusedBy(tab, { allow_warp: true }), null);
  assert.match(grantRefusedBy(tab, { allow_warp: false }) ?? '', /no longer lends/);
  assert.match(grantRefusedBy(tab, { navigation: ['contoso.test'] }) ?? '', /now limits the sites/);
  assert.equal(grantRefusedBy({ ...tab, sites: ['admin.contoso.test'] }, { navigation: ['contoso.test'] }), null);
  assert.match(grantRefusedBy({ ...tab, sites: ['admin.contoso.test', 'evil.test'] }, { navigation: ['contoso.test'] }) ?? '', /no longer allows some of its sites/);
  assert.match(grantRefusedBy({ ...tab, sites: ['contoso.test'] }, { navigation: [] }) ?? '', /no longer allows some of its sites/);
  // A standing grant goes when its opt-in goes, whatever else the policy says.
  const standing = { agent: 'ag-nightly', what: { kind: 'app', app: 'app-mail' } as const, sites: ['mail.contoso.test'], standing: true, mode: 'interactive' as const };
  assert.equal(grantRefusedBy(standing, { standing: [{ agent: 'ag-nightly', app: 'app-mail', mode: 'interactive' }] }), null);
  assert.match(grantRefusedBy(standing, { standing: [{ agent: 'ag-atlas', app: 'app-mail', mode: 'interactive' }] }) ?? '', /no longer opts in/);
  assert.match(grantRefusedBy(standing, undefined) ?? '', /no longer opts in/);
  // And when the opt-in is narrowed: to reading only, or to fewer sites.
  assert.match(grantRefusedBy(standing, { standing: [{ agent: 'ag-nightly', app: 'app-mail' }] }) ?? '', /opts in to less/);
  assert.match(grantRefusedBy(standing, { standing: [{ agent: 'ag-nightly', app: 'app-mail', mode: 'interactive', sites: ['other.test'] }] }) ?? '', /opts in to less/);
  // The same grant made as an ordinary one is not the opt-in's to end.
  assert.equal(grantRefusedBy({ ...standing, standing: false }, undefined), null);
  // An agent's own tabs were never a space's to refuse.
  assert.equal(grantRefusedBy({ agent: 'ag-claude', what: { kind: 'own' }, sites: null, standing: false, mode: 'scripted' }, { allow_warp: false, navigation: [] }), null);
});

test('grantSites merges promoted app remembered sites and clamps them to space.agent.navigation', () => {
  assert.deepEqual(
    grantSites({ policy: undefined, remote: true, urls: ['https://app.payments.example/dashboard/'], appSites: ['app-assets.example'] }),
    { sites: ['payments.example', 'app-assets.example'] },
  );
  // Space navigation policy strictly clamps remembered app sites.
  assert.deepEqual(
    grantSites({ policy: { navigation: ['payments.example'] }, remote: true, urls: ['https://app.payments.example/dashboard/'], appSites: ['app-assets.example'] }),
    { sites: ['payments.example'] },
  );
  assert.deepEqual(
    grantSites({ policy: { navigation: ['payments.example', 'app-assets.example'] }, remote: true, urls: ['https://app.payments.example/dashboard/'], appSites: ['app-assets.example'] }),
    { sites: ['payments.example', 'app-assets.example'] },
  );
});

test('formatBlockedSites formats pending, denied, and space-policy statuses explicitly', () => {
  assert.equal(formatBlockedSites(undefined), '');
  assert.equal(formatBlockedSites([]), '');
  assert.equal(blockedStatusMessage('pending'), 'permission requested from user (waiting for approval)');
  assert.equal(blockedStatusMessage('denied'), 'denied by user');
  assert.equal(blockedStatusMessage('policy_blocked'), 'blocked by space policy');
  const pending = formatBlockedSites([{ site: 'app-assets.example', types: ['xhr'], status: 'pending' }]);
  assert.match(pending, /Blocked by site fence: app-assets\.example \(xhr\) — permission requested from user \(waiting for approval\)/);
  assert.match(pending, /Wait or check again once approved/);
  const denied = formatBlockedSites([{ site: 'tracker.test', types: ['xhr', 'ping'], status: 'denied' }]);
  assert.equal(denied, 'Blocked by site fence: tracker.test (xhr, ping) — denied by user.');
});

test('ONBOARD_APP_PROMPT fits MAX_NOTE and carries strict read-only guardrails', () => {
  assert.ok(ONBOARD_APP_PROMPT.length > 80 && ONBOARD_APP_PROMPT.length <= MAX_NOTE);
  assert.match(ONBOARD_APP_PROMPT, /read-only/i);
  assert.match(ONBOARD_APP_PROMPT, /do NOT submit forms/i);
  assert.match(ONBOARD_APP_PROMPT, /delete anything/i);
  assert.match(ONBOARD_APP_PROMPT, /sign out/i);
  assert.match(ONBOARD_APP_PROMPT, /payments\/purchases/i);
  assert.match(ONBOARD_APP_PROMPT, /Allow & Remember/i);
});
