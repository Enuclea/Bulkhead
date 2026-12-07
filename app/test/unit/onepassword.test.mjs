// Ported from spike S1 (spikes/s1-1password/test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lockStateFromIconPath } from '../../src/engine-electron/extensions/onepassword.ts';

test('lock state comes from 1Password icon file names', () => {
  assert.equal(lockStateFromIconPath('/images/icons/app_icon-light_bg-color-locked-72.png'), 'locked');
  assert.equal(lockStateFromIconPath('images/icons/app_icon-dark_bg-mono-unlocked-32.svg'), 'unlocked');
  assert.equal(lockStateFromIconPath('images/icons/app_icon-dark_bg-color-unlocked-notification-72.png'), 'unlocked');
  assert.equal(lockStateFromIconPath('images/icons/app_icon-72.png'), null);
  assert.equal(lockStateFromIconPath(undefined), null);
});
