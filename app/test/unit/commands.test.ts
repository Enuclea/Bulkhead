import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from '../../src/browser/shell-state.ts';

test('well-formed commands pass, with only their known fields', () => {
  assert.deepEqual(parseCommand({ type: 'select-space', id: 'sp-a', extra: 'dropped' }), { type: 'select-space', id: 'sp-a' });
  assert.deepEqual(parseCommand({ type: 'new-tab' }), { type: 'new-tab' });
  assert.deepEqual(parseCommand({ type: 'new-tab', url: 'https://x.test/' }), { type: 'new-tab', url: 'https://x.test/' });
  assert.deepEqual(parseCommand({ type: 'set-policy', id: 't', policy: 'ephemeral' }), { type: 'set-policy', id: 't', policy: 'ephemeral' });
  assert.deepEqual(parseCommand({ type: 'set-policy', id: 't' }), { type: 'set-policy', id: 't' });
  assert.deepEqual(parseCommand({ type: 'stage', rect: { x: 1, y: 2, width: 3, height: 4, evil: 1 } }), { type: 'stage', rect: { x: 1, y: 2, width: 3, height: 4 } });
  assert.deepEqual(parseCommand({ type: 'stage', rect: null }), { type: 'stage' });
  assert.deepEqual(parseCommand({ type: 'action-popup', extensionId: 'x', anchor: { right: 10, bottom: 20 } }), { type: 'action-popup', extensionId: 'x', anchor: { right: 10, bottom: 20 } });
  assert.deepEqual(parseCommand({ type: 'rail-mode', mode: 'tiles' }), { type: 'rail-mode', mode: 'tiles' });
});

test('anything malformed is refused', () => {
  for (const bad of [
    null,
    'select-space',
    {},
    { type: 'no-such-command' },
    { type: 'constructor' },
    { type: 'select-space' },
    { type: 'select-space', id: 5 },
    { type: 'select-space', id: 'x'.repeat(5000) },
    { type: 'set-policy', id: 't', policy: 'sleepy' },
    { type: 'rail-mode', mode: 'grid' },
    { type: 'cycle-tab', delta: 'one' },
    { type: 'cycle-tab', delta: Number.NaN },
    { type: 'stage', rect: { x: 1, y: 2, width: 'wide', height: 4 } },
    { type: 'set-space-incognito', id: 'a', on: 'yes' },
    { type: 'action-popup', extensionId: 'x' },
  ]) {
    assert.equal(parseCommand(bad), null, JSON.stringify(bad));
  }
});

test('a picture sent back from the shell must be a PNG data URL', () => {
  const image = `data:image/png;base64,${'A'.repeat(20000)}`;
  assert.deepEqual(parseCommand({ type: 'markup-save', image }), { type: 'markup-save', image });
  for (const bad of ['data:image/svg+xml;base64,AAAA', 'file:///etc/passwd', '', 42]) assert.equal(parseCommand({ type: 'markup-save', image: bad }), null);
  assert.deepEqual(parseCommand({ type: 'rename-app', id: 'app:a:b', name: 'X', template: true }), { type: 'rename-app', id: 'app:a:b', name: 'X', template: true });
  assert.equal(parseCommand({ type: 'extension-mode', id: 'e', mode: 'everywhere' }), null);
});

test('the commands for icons, the appearance panel and rearranging', () => {
  assert.deepEqual(parseCommand({ type: 'set-space-icon', id: 'sp-a', icon: 'server' }), { type: 'set-space-icon', id: 'sp-a', icon: 'server' });
  assert.deepEqual(parseCommand({ type: 'set-space-icon', id: 'sp-a' }), { type: 'set-space-icon', id: 'sp-a' });
  assert.deepEqual(parseCommand({ type: 'set-app-icon', id: 'app:sp-a:x', icon: '🙂', template: true }), { type: 'set-app-icon', id: 'app:sp-a:x', icon: '🙂', template: true });
  assert.deepEqual(parseCommand({ type: 'look', kind: 'space', id: 'sp-a' }), { type: 'look', kind: 'space', id: 'sp-a' });
  assert.equal(parseCommand({ type: 'look', kind: 'tab', id: 'sp-a' }), null);
  assert.deepEqual(parseCommand({ type: 'arrange' }), { type: 'arrange' });
  assert.deepEqual(parseCommand({ type: 'arrange', on: true }), { type: 'arrange', on: true });
  assert.equal(parseCommand({ type: 'arrange', on: 'yes' }), null);
  assert.deepEqual(parseCommand({ type: 'move-rail', id: 'g', before: 'sp-a' }), { type: 'move-rail', id: 'g', before: 'sp-a' });
  assert.deepEqual(parseCommand({ type: 'move-bar-group', id: 'ag-1' }), { type: 'move-bar-group', id: 'ag-1' });
  assert.deepEqual(parseCommand({ type: 'template-add-app', id: 'tpl', app: 'app:sp-a:x' }), { type: 'template-add-app', id: 'tpl', app: 'app:sp-a:x' });
  assert.equal(parseCommand({ type: 'template-add-app', id: 'tpl' }), null);
});

test('the commands for agents: lending, taking back, watching and the agent line', () => {
  assert.deepEqual(parseCommand({ type: 'warp', what: 'tab', id: 't1', agent: 'ag-claude' }), { type: 'warp', what: 'tab', id: 't1', agent: 'ag-claude' });
  assert.deepEqual(parseCommand({ type: 'warp', what: 'group', id: 'ag-ops', agent: 'ag-atlas', space: 'sp-a', mode: 'read_only', sites: 'contoso.test', note: 'Reset MFA', evil: 1 }), {
    type: 'warp',
    what: 'group',
    id: 'ag-ops',
    agent: 'ag-atlas',
    space: 'sp-a',
    mode: 'read_only',
    sites: 'contoso.test',
    note: 'Reset MFA',
  });
  assert.deepEqual(parseCommand({ type: 'return', id: 't1' }), { type: 'return', id: 't1' });
  assert.deepEqual(parseCommand({ type: 'return-grant', id: 'g1' }), { type: 'return-grant', id: 'g1' });
  assert.deepEqual(parseCommand({ type: 'return-all' }), { type: 'return-all' });
  assert.deepEqual(parseCommand({ type: 'return-all', agent: 'ag-claude', space: 'sp-a' }), { type: 'return-all', agent: 'ag-claude', space: 'sp-a' });
  assert.deepEqual(parseCommand({ type: 'kill-switch', agent: 'ignored' }), { type: 'kill-switch' });
  assert.deepEqual(parseCommand({ type: 'watch', agent: 'ag-claude', item: 't1' }), { type: 'watch', agent: 'ag-claude', item: 't1' });
  assert.deepEqual(parseCommand({ type: 'watch-close' }), { type: 'watch-close' });
  assert.deepEqual(parseCommand({ type: 'take-control' }), { type: 'take-control' });
  assert.deepEqual(parseCommand({ type: 'hand-back', id: 't1' }), { type: 'hand-back', id: 't1' });
  assert.deepEqual(parseCommand({ type: 'line-dismiss' }), { type: 'line-dismiss' });
  assert.deepEqual(parseCommand({ type: 'line-open', id: 'ln-1' }), { type: 'line-open', id: 'ln-1' });
  assert.deepEqual(parseCommand({ type: 'line-answer', id: 'ln-1' }), { type: 'line-answer', id: 'ln-1' });
  assert.deepEqual(parseCommand({ type: 'site-prompt', grant: 'g-1', site: 'app-assets.example', decision: 'allow', remember: true }), { type: 'site-prompt', grant: 'g-1', site: 'app-assets.example', decision: 'allow', remember: true });
  assert.deepEqual(parseCommand({ type: 'site-prompt', grant: 'g-1', site: 'app-assets.example', decision: 'deny' }), { type: 'site-prompt', grant: 'g-1', site: 'app-assets.example', decision: 'deny' });
  assert.deepEqual(parseCommand({ type: 'remove-app-site', id: 'app:sp-a:app-psa', site: 'cdn.example.com', scope: 'app' }), { type: 'remove-app-site', id: 'app:sp-a:app-psa', site: 'cdn.example.com', scope: 'app' });
  assert.deepEqual(parseCommand({ type: 'remove-app-site', id: 'app:sp-a:app-admin', site: 'res.cdn.office.net', scope: 'space' }), { type: 'remove-app-site', id: 'app:sp-a:app-admin', site: 'res.cdn.office.net', scope: 'space' });
  assert.deepEqual(parseCommand({ type: 'add-agent', name: 'Helper', machine: 'remote host' }), { type: 'add-agent', name: 'Helper', machine: 'remote host' });
  assert.deepEqual(parseCommand({ type: 'remove-agent', id: 'ag-claude' }), { type: 'remove-agent', id: 'ag-claude' });
  for (const bad of [
    { type: 'warp', what: 'space', id: 'sp-a', agent: 'ag-claude' },
    { type: 'warp', what: 'tab', id: 't1' },
    { type: 'warp', what: 'tab', agent: 'ag-claude' },
    { type: 'warp', what: 'tab', id: 't1', agent: 'ag-claude', mode: 'full' },
    { type: 'warp', what: 'tab', id: 't1', agent: 'ag-claude', mode: 'read' },
    { type: 'warp', what: 'tab', id: 't1', agent: 'ag-claude', sites: ['contoso.test'] },
    { type: 'warp', what: 'tab', id: 't1', agent: { id: 'ag-claude' } },
    { type: 'return' },
    { type: 'return', id: 7 },
    { type: 'return-grant' },
    { type: 'return-all', agent: 7 },
    { type: 'watch', item: {} },
    { type: 'take-control', id: [] },
    { type: 'line-open' },
    { type: 'line-answer', id: null },
    { type: 'add-agent' },
    { type: 'add-agent', name: 'x'.repeat(5000) },
    { type: 'site-prompt', grant: 'g-1', site: 'app-assets.example', decision: 'always' },
    { type: 'site-prompt', grant: 'g-1', decision: 'allow' },
    { type: 'site-prompt', grant: 'g-1', site: 'app-assets.example', decision: 'allow', remember: 'yes' },
    { type: 'remove-app-site', id: 'app:sp-a:app-psa', site: 'cdn.example.com', scope: 'tab' },
    { type: 'remove-app-site', id: 'app:sp-a:app-psa', site: 'cdn.example.com' },
    { type: 'remove-agent' },
  ]) {
    assert.equal(parseCommand(bad), null, JSON.stringify(bad));
  }
});

test('Pass 3D: parseCommand validates all new Companion UI commands strictly', () => {
  assert.deepEqual(parseCommand({ type: 'send-app-to-companion', id: 'app:sp-a:app-mail' }), { type: 'send-app-to-companion', id: 'app:sp-a:app-mail' });
  assert.deepEqual(parseCommand({ type: 'add-app-to-companion', app: 'app:sp-b:app-ai', group: 'cg-1' }), { type: 'add-app-to-companion', app: 'app:sp-b:app-ai', group: 'cg-1' });
  assert.deepEqual(parseCommand({ type: 'add-app-to-companion', app: 'app:sp-b:app-ai', name: 'Onboarding' }), { type: 'add-app-to-companion', app: 'app:sp-b:app-ai', name: 'Onboarding' });
  assert.deepEqual(parseCommand({ type: 'send-group-to-companion', id: 'grp-1', kind: 'local' }), { type: 'send-group-to-companion', id: 'grp-1', kind: 'local' });
  assert.deepEqual(parseCommand({ type: 'send-group-to-companion', id: 'tpl-1', kind: 'template' }), { type: 'send-group-to-companion', id: 'tpl-1', kind: 'template' });
  assert.deepEqual(parseCommand({ type: 'rename-companion-group', id: 'cg-1', name: 'Renamed' }), { type: 'rename-companion-group', id: 'cg-1', name: 'Renamed' });
  assert.deepEqual(parseCommand({ type: 'set-companion-links', id: 'cg-1', left: true }), { type: 'set-companion-links', id: 'cg-1', left: true });
  assert.deepEqual(parseCommand({ type: 'remove-companion-group', id: 'cg-1' }), { type: 'remove-companion-group', id: 'cg-1' });
  assert.deepEqual(parseCommand({ type: 'remove-companion-app', group: 'cg-1', app: 'capp-1' }), { type: 'remove-companion-app', group: 'cg-1', app: 'capp-1' });
  assert.deepEqual(parseCommand({ type: 'companion-home', group: 'cg-1', app: 'capp-1' }), { type: 'companion-home', group: 'cg-1', app: 'capp-1' });
  assert.deepEqual(parseCommand({ type: 'companion-reload', id: 'comp:sp-a:capp-1' }), { type: 'companion-reload', id: 'comp:sp-a:capp-1' });
  for (const bad of [
    { type: 'send-app-to-companion' },
    { type: 'add-app-to-companion', group: 'cg-1' },
    { type: 'send-group-to-companion', id: 'g1', kind: 'space' },
    { type: 'send-group-to-companion', id: 'g1' },
    { type: 'rename-companion-group', id: 'cg-1', name: 123 },
    { type: 'set-companion-links', id: 'cg-1', left: 'yes' },
    { type: 'remove-companion-group' },
    { type: 'remove-companion-app', group: 'cg-1' },
    { type: 'companion-home', group: 'cg-1' },
  ]) {
    assert.equal(parseCommand(bad), null, JSON.stringify(bad));
  }
});

test('Pass 3E: parseCommand validates App & Companion App property commands strictly', () => {
  assert.deepEqual(parseCommand({ type: 'set-app-url', id: 'app:sp-a:a1', url: 'https://a.test/' }), { type: 'set-app-url', id: 'app:sp-a:a1', url: 'https://a.test/' });
  assert.deepEqual(parseCommand({ type: 'set-app-url', id: 'app:sp-a:a1', url: 'https://{{t}}.test/', template: true }), { type: 'set-app-url', id: 'app:sp-a:a1', url: 'https://{{t}}.test/', template: true });
  assert.deepEqual(parseCommand({ type: 'set-app-count-from', app: 'app:sp-a:a1', from: 'title' }), { type: 'set-app-count-from', app: 'app:sp-a:a1', from: 'title' });
  assert.deepEqual(parseCommand({ type: 'set-app-count-from', app: 'app:sp-a:a1', from: 'notifications', template: true }), { type: 'set-app-count-from', app: 'app:sp-a:a1', from: 'notifications', template: true });
  assert.deepEqual(parseCommand({ type: 'set-companion-app-name', group: 'cg-1', app: 'c1', name: 'Tickets' }), { type: 'set-companion-app-name', group: 'cg-1', app: 'c1', name: 'Tickets' });
  assert.deepEqual(parseCommand({ type: 'set-companion-app-url', group: 'cg-1', app: 'c1', url: 'https://c.test/' }), { type: 'set-companion-app-url', group: 'cg-1', app: 'c1', url: 'https://c.test/' });
  assert.deepEqual(parseCommand({ type: 'set-companion-app-mode', group: 'cg-1', app: 'c1', mode: 'follow' }), { type: 'set-companion-app-mode', group: 'cg-1', app: 'c1', mode: 'follow' });
  assert.deepEqual(parseCommand({ type: 'set-companion-app-icon', group: 'cg-1', app: 'c1', icon: 'bolt' }), { type: 'set-companion-app-icon', group: 'cg-1', app: 'c1', icon: 'bolt' });
  assert.deepEqual(parseCommand({ type: 'set-companion-app-icon', group: 'cg-1', app: 'c1' }), { type: 'set-companion-app-icon', group: 'cg-1', app: 'c1' });
  assert.deepEqual(parseCommand({ type: 'look', kind: 'companion-app', id: 'cg-1|c1' }), { type: 'look', kind: 'companion-app', id: 'cg-1|c1' });
  assert.deepEqual(parseCommand({ type: 'pick-icon', kind: 'companion-app', id: 'cg-1|c1' }), { type: 'pick-icon', kind: 'companion-app', id: 'cg-1|c1' });

  for (const bad of [
    { type: 'set-app-url', id: 'app:sp-a:a1' },
    { type: 'set-app-url', id: 'app:sp-a:a1', url: 42 },
    { type: 'set-app-count-from', app: 'app:sp-a:a1', from: 'dom' },
    { type: 'set-app-count-from', app: 'app:sp-a:a1' },
    { type: 'set-companion-app-name', group: 'cg-1', app: 'c1' },
    { type: 'set-companion-app-url', group: 'cg-1', url: 'https://a.test' },
    { type: 'set-companion-app-mode', group: 'cg-1', app: 'c1', mode: 'stay' },
    { type: 'set-companion-app-icon', group: 'cg-1', app: 'c1', icon: 123 },
    { type: 'look', kind: 'tab', id: 't-1' },
    { type: 'pick-icon', kind: 'tab', id: 't-1' },
  ]) {
    assert.equal(parseCommand(bad), null, JSON.stringify(bad));
  }
});

test('Pass 3F: parseCommand validates media-solo and media_ignore commands strictly', () => {
  assert.deepEqual(parseCommand({ type: 'media-solo' }), { type: 'media-solo' });
  assert.deepEqual(parseCommand({ type: 'media-solo', on: true }), { type: 'media-solo', on: true });
  assert.deepEqual(parseCommand({ type: 'media-solo', on: false }), { type: 'media-solo', on: false });
  assert.deepEqual(parseCommand({ type: 'set-app-media-ignore', app: 'app:sp-a:a1', ignore: true }), { type: 'set-app-media-ignore', app: 'app:sp-a:a1', ignore: true });
  assert.deepEqual(parseCommand({ type: 'set-app-media-ignore', app: 'app:sp-a:a1', ignore: false, template: true }), { type: 'set-app-media-ignore', app: 'app:sp-a:a1', ignore: false, template: true });
  assert.deepEqual(parseCommand({ type: 'set-companion-app-media-ignore', group: 'cg-1', app: 'c1', ignore: true }), { type: 'set-companion-app-media-ignore', group: 'cg-1', app: 'c1', ignore: true });

  for (const bad of [
    { type: 'media-solo', on: 'yes' },
    { type: 'set-app-media-ignore', app: 'app:sp-a:a1' },
    { type: 'set-app-media-ignore', app: 'app:sp-a:a1', ignore: 'true' },
    { type: 'set-companion-app-media-ignore', group: 'cg-1', ignore: true },
    { type: 'set-companion-app-media-ignore', group: 'cg-1', app: 'c1', ignore: 1 },
  ]) {
    assert.equal(parseCommand(bad), null, JSON.stringify(bad));
  }
});
