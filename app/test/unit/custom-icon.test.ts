// Unit tests for Pass 3A-2 theme switching, custom raster image icons (Spaces, local Apps,
// template-backed Apps), missing-file fallback, validation, and strict agent isolation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Browser, type ConfigPort, type StatePort } from '../../src/browser/browser.ts';
import { parseCommand } from '../../src/browser/shell-state.ts';
import { emptyState } from '../../src/browser/state.ts';
import type { Config } from '../../src/core/types.ts';
import { ALLOWED_ICON_EXTENSIONS, MAX_ICON_DIMENSION, isImageIconRef, hasImageIconPrefix, imageIconFilename, probeRasterDimensions } from '../../src/core/icon.ts';
import { FakeEngine } from './fake-engine.ts';
import { bridgeHarness } from './agent-harness.ts';

const SAMPLE_REF = 'image:0123456789abcdef.png';
const SAMPLE_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const LOCAL = { remote: false, how: 'MCP' } as const;

function makeHarness(opts: {
  osDark?: boolean;
  pickIcon?: () => Promise<{ ref: string } | { error: string } | null>;
  resolveIcon?: (ref: string) => string | null;
} = {}) {
  let config: Config = {
    version: 1,
    templates: [
      {
        id: 'tpl-m365',
        name: 'M365',
        apps: [{ id: 'app-admin', name: 'Admin', url: 'https://admin.test/', mode: 'return' }],
      },
    ],
    rail: [{ spaces: ['sp-a', 'sp-b'] }],
    spaces: [
      {
        id: 'sp-a',
        name: 'Alpha',
        color: '#44a8e7',
        templates: ['tpl-m365'],
        apps: [{ id: 'app-mail', name: 'Mail', url: 'https://mail.test/', mode: 'follow' }],
      },
      {
        id: 'sp-b',
        name: 'Bravo',
        color: '#00b8a1',
        templates: ['tpl-m365'],
        apps: [],
      },
    ],
  };
  const cfgPort: ConfigPort = {
    get config() {
      return config;
    },
    blockedBy: null,
    update(next) {
      config = next;
    },
    replaceBrokenFile() {},
  };
  const saved = emptyState();
  const statePort: StatePort = { data: saved, touch() {}, flush() {} };
  const engine = new FakeEngine();
  const icons = new Map<string, string>([[SAMPLE_REF, SAMPLE_DATA_URI]]);
  const browser = new Browser({
    engine,
    config: cfgPort,
    state: statePort,
    extensions: { resolve: async () => null },
    build: { version: '0.1.0', commit: 'test', builtAt: '2026-12-05T00:00:00.000Z', channel: 'test' },
    log: () => {},
    osDark: opts.osDark ?? true,
    ui: {
      confirm: async () => true,
      contextMenu: () => {},
      pickIcon: opts.pickIcon ?? (async () => ({ ref: SAMPLE_REF })),
      resolveIcon: opts.resolveIcon ?? ((ref) => icons.get(ref) ?? null),
    },
  });
  browser.start();
  return { browser, icons, getConfig: () => config };
}

test('icon ref helpers accept only exact image:<16hex>.png refs and reject traversal', () => {
  assert.equal(isImageIconRef(SAMPLE_REF), true);
  assert.equal(imageIconFilename(SAMPLE_REF), '0123456789abcdef.png');
  for (const bad of ['image:../secret.png', 'image:0123456789ABCDEF.png', 'image:short.png', 'image:0123456789abcdef.svg', 'IMAGE:0123456789abcdef.png']) {
    assert.equal(hasImageIconPrefix(bad), true, bad);
    assert.equal(isImageIconRef(bad), false, bad);
    assert.equal(imageIconFilename(bad), null, bad);
  }
});

test('parseCommand validates set-theme and pick-icon and rejects invalid payloads', () => {
  assert.deepEqual(parseCommand({ type: 'set-theme', theme: 'graphite' }), { type: 'set-theme', theme: 'graphite' });
  assert.equal(parseCommand({ type: 'set-theme', theme: 'neon' }), null);
  assert.deepEqual(parseCommand({ type: 'pick-icon', kind: 'space', id: 'sp-a' }), { type: 'pick-icon', kind: 'space', id: 'sp-a' });
  assert.deepEqual(parseCommand({ type: 'pick-icon', kind: 'app', id: 'app:sp-a:app-admin', template: true }), { type: 'pick-icon', kind: 'app', id: 'app:sp-a:app-admin', template: true });
  assert.equal(parseCommand({ type: 'pick-icon', kind: 'tab', id: 't1' }), null);
  assert.deepEqual(parseCommand({ type: 'pick-icon', kind: 'space', id: 'sp-a', extra: 1 }), { type: 'pick-icon', kind: 'space', id: 'sp-a' });
  assert.equal(parseCommand({ type: 'pick-icon', kind: 'space' }), null);
  assert.equal(parseCommand({ type: 'pick-icon', kind: 'app', id: 'a', template: 'yes' }), null);
});

test('set-theme writes defaults.theme and Browser.setOsDark drives System theme without touching explicit picks', async () => {
  const h = makeHarness({ osDark: true });
  assert.equal(h.browser.shellState().theme, 'slate');
  h.browser.setOsDark(false);
  assert.equal(h.browser.shellState().theme, 'paper');
  h.browser.setOsDark(true);
  assert.equal(h.browser.shellState().theme, 'slate');

  await h.browser.dispatch({ type: 'set-theme', theme: 'graphite' });
  assert.equal(h.getConfig().defaults?.theme, 'graphite');
  assert.equal(h.browser.shellState().theme, 'graphite');
  h.browser.setOsDark(false);
  assert.equal(h.browser.shellState().theme, 'graphite');

  await h.browser.dispatch({ type: 'set-theme', theme: 'system' });
  assert.equal(h.browser.shellState().theme, 'paper');
});

test('pick-icon updates Space, local App, and template-backed App, and missing files degrade gracefully', async () => {
  const h = makeHarness();

  // Space custom icon
  await h.browser.dispatch({ type: 'pick-icon', kind: 'space', id: 'sp-a' });
  assert.equal(h.getConfig().spaces[0]!.icon, SAMPLE_REF);
  assert.equal(h.browser.shellState().space?.icon, SAMPLE_DATA_URI);
  await h.browser.dispatch({ type: 'look', kind: 'space', id: 'sp-a' });
  assert.equal(h.browser.shellState().look?.icon, SAMPLE_DATA_URI);

  // Missing file on disk degrades to null without throwing
  h.icons.delete(SAMPLE_REF);
  assert.equal(h.browser.shellState().space?.icon, null);
  assert.equal(h.browser.shellState().look?.icon, null);
  h.icons.set(SAMPLE_REF, SAMPLE_DATA_URI);
  assert.equal(h.browser.shellState().space?.icon, SAMPLE_DATA_URI);

  // Reset Space icon back to initials
  await h.browser.dispatch({ type: 'set-space-icon', id: 'sp-a' });
  assert.equal(h.getConfig().spaces[0]!.icon, undefined);
  assert.equal(h.browser.shellState().space?.icon, null);

  // Local App custom icon
  await h.browser.dispatch({ type: 'pick-icon', kind: 'app', id: 'app:sp-a:app-mail' });
  assert.equal(h.getConfig().spaces[0]!.apps![0]!.icon, SAMPLE_REF);
  const mailApp = h.browser.shellState().groups.flatMap((g) => g.apps).find((a) => a.id === 'app:sp-a:app-mail');
  assert.equal(mailApp?.icon, SAMPLE_DATA_URI);

  // Template-backed App requires template: true, then updates the template across all spaces
  await h.browser.dispatch({ type: 'pick-icon', kind: 'app', id: 'app:sp-a:app-admin' });
  assert.equal(h.getConfig().templates![0]!.apps[0]!.icon, undefined, 'refused without template: true');
  await h.browser.dispatch({ type: 'pick-icon', kind: 'app', id: 'app:sp-a:app-admin', template: true });
  assert.equal(h.getConfig().templates![0]!.apps[0]!.icon, SAMPLE_REF);
  await h.browser.dispatch({ type: 'select-space', id: 'sp-b' });
  const bravoAdmin = h.browser.shellState().groups.flatMap((g) => g.apps).find((a) => a.id === 'app:sp-b:app-admin');
  assert.equal(bravoAdmin?.icon, SAMPLE_DATA_URI);
});

test('pick-icon error surfaces a notice without mutating config, and set-*-icon refuses traversal refs', async () => {
  const h = makeHarness({ pickIcon: async () => ({ error: 'Icon image is too large (maximum 5 MB).' }) });
  await h.browser.dispatch({ type: 'pick-icon', kind: 'space', id: 'sp-a' });
  assert.equal(h.getConfig().spaces[0]!.icon, undefined);
  assert.match(h.browser.shellState().notice ?? '', /maximum 5 MB/);

  await h.browser.dispatch({ type: 'set-space-icon', id: 'sp-a', icon: 'image:../etc/passwd' });
  assert.equal(h.getConfig().spaces[0]!.icon, undefined);
  await h.browser.dispatch({ type: 'set-app-icon', id: 'app:sp-a:app-mail', icon: 'image:../etc/passwd' });
  assert.equal(h.getConfig().spaces[0]!.apps![0]!.icon, undefined);
});

test('custom icons and theme are never exposed to agent MCP list_tabs, snapshot, or activity log, and bridge cannot dispatch shell commands', async () => {
  const ah = bridgeHarness();
  await ah.browser.dispatch({ type: 'set-theme', theme: 'graphite' });
  await ah.browser.dispatch({ type: 'set-space-icon', id: 'sp-a', icon: SAMPLE_REF });
  await ah.browser.dispatch({ type: 'open-app', id: 'app:sp-a:app-mail' });
  await ah.browser.dispatch({ type: 'set-app-icon', id: 'app:sp-a:app-mail', icon: SAMPLE_REF });

  await ah.browser.dispatch({ type: 'warp', what: 'app', id: 'app:sp-a:app-mail', agent: 'ag-claude', mode: 'read_only', sites: '' });
  const init = await ah.mcp.handle('ag-claude', null, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }, LOCAL);
  assert.equal(init.status, 200);
  const session = init.session!;

  const listRes = await ah.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_tabs', arguments: {} } }, LOCAL);
  const listed = JSON.stringify(listRes.body);
  assert.equal(listed.includes('image:'), false, 'list_tabs must not expose image: refs');
  assert.equal(listed.includes('data:image/png'), false, 'list_tabs must not expose icon data URIs');
  assert.equal(listed.includes('graphite'), false, 'list_tabs must not expose theme');
  assert.equal(listed.includes('"theme"'), false, 'list_tabs must not carry theme field');

  const targets = ah.browser.agentTargets('ag-claude');
  assert.ok(targets.length >= 1);
  const snapRes = await ah.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'snapshot', arguments: { tab: targets[0]!.item } } }, LOCAL);
  const snap = JSON.stringify(snapRes.body);
  assert.equal(snap.includes('image:'), false, 'snapshot must not expose image: refs');
  assert.equal(snap.includes('data:image/png'), false, 'snapshot must not expose icon data URIs');
  assert.equal(snap.includes('graphite'), false, 'snapshot must not expose theme');

  const csv = ah.browser.activityCsv();
  assert.equal(csv.includes('image:'), false, 'activity log must not expose image: refs');
  assert.equal(csv.includes('data:image/png'), false, 'activity log must not expose icon data URIs');
  assert.equal(csv.includes('graphite'), false, 'activity log must not expose theme');

  // Agent MCP cannot invoke set-theme or pick-icon.
  for (const name of ['set-theme', 'pick-icon']) {
    const refused = await ah.mcp.handle('ag-claude', session, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: {} } }, LOCAL);
    assert.ok(JSON.stringify(refused.body).includes('"error"'), `MCP must refuse ${name}`);
  }
  assert.equal('dispatch' in ah.bridge, false);
});

test('ALLOWED_ICON_EXTENSIONS advertises PNG and JPEG only, and probeRasterDimensions parses PNG/JPEG headers and detects bombs before decode', () => {
  assert.deepEqual([...ALLOWED_ICON_EXTENSIONS], ['png', 'jpg', 'jpeg']);

  // Valid PNG IHDR header (64x48)
  const pngHdr = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHdr, 0);
  pngHdr.writeUInt32BE(13, 8);
  pngHdr.write('IHDR', 12, 'ascii');
  pngHdr.writeUInt32BE(64, 16);
  pngHdr.writeUInt32BE(48, 20);
  assert.deepEqual(probeRasterDimensions(pngHdr), { format: 'png', width: 64, height: 48 });

  // Decompression bomb PNG header (20000x20000 > MAX_ICON_DIMENSION)
  const bombPng = Buffer.from(pngHdr);
  bombPng.writeUInt32BE(20000, 16);
  bombPng.writeUInt32BE(20000, 20);
  const bombDims = probeRasterDimensions(bombPng);
  assert.deepEqual(bombDims, { format: 'png', width: 20000, height: 20000 });
  assert.ok(bombDims!.width > MAX_ICON_DIMENSION);

  // Real 32x32 JPEG with EXIF APP1 + Photoshop APP13 segments before SOF0
  const realJpeg = Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAIAAgAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAv/aAAwDAQACEQMRAD8A5uiiiv7kP4fCiiigD//Q5uiiiv7kP4fCiiigD//Z', 'base64');
  assert.deepEqual(probeRasterDimensions(realJpeg), { format: 'jpeg', width: 32, height: 32 });

  // Oversized JPEG SOF0 header (9000x9000 > MAX_ICON_DIMENSION)
  const bombJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x23, 0x28, 0x23, 0x28, 0x03, 0x01, 0x11, 0x00, 0xff, 0xd9]);
  const bombJpegDims = probeRasterDimensions(bombJpeg);
  assert.deepEqual(bombJpegDims, { format: 'jpeg', width: 9000, height: 9000 });
  assert.ok(bombJpegDims!.width > MAX_ICON_DIMENSION);

  // Unsupported / corrupt formats return null
  for (const bad of [Buffer.from('GIF89a'), Buffer.from('RIFFxxxxWEBP'), Buffer.from('<svg></svg>'), Buffer.alloc(4)]) {
    assert.equal(probeRasterDimensions(bad), null);
  }
});
