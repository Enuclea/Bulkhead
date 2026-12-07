// Ported from spike S1 (spikes/s1-1password/test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { wireWebNavigation } from '../../src/engine-electron/extensions/web-navigation.ts';

// A tab with a main frame and one iframe, shaped like Electron's webContents and WebFrameMain.
function fakeTab() {
  const main = { frameTreeNodeId: 1, processId: 7, routingId: 1, url: 'https://example.com/login', parent: null };
  const child = { frameTreeNodeId: 5, processId: 7, routingId: 2, url: 'https://example.com/frame', parent: main };
  main.framesInSubtree = [main, child];
  const wc = new EventEmitter();
  wc.id = 42;
  wc.mainFrame = main;
  const byId = { '7:1': main, '7:2': child };
  const events = [];
  let typed = false;
  const nav = wireWebNavigation(wc, {
    emit: (event, details) => events.push({ event, ...details }),
    fromId: (p, r) => byId[`${p}:${r}`],
    now: () => 1000,
    typedNext: () => {
      const t = typed;
      typed = false;
      return t;
    },
  });
  return { wc, main, child, events, nav, typeNext: () => (typed = true) };
}

test('a sign-in form that redirects: the events 1Password waits for, with Chrome IDs', () => {
  const { wc, main, events } = fakeTab();
  wc.emit('did-start-navigation', { url: 'https://example.com/session', isSameDocument: false, isMainFrame: true, frame: main });
  wc.emit('did-redirect-navigation', { url: 'https://example.com/home', isSameDocument: false, isMainFrame: true, frame: main });
  wc.emit('did-frame-navigate', {}, 'https://example.com/home', 200, 'OK', true, 7, 1);
  wc.emit('dom-ready', {});
  wc.emit('did-frame-finish-load', {}, true, 7, 1);
  assert.deepEqual(events.map((e) => e.event), ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted']);
  for (const e of events) {
    assert.equal(e.tabId, 42);
    assert.equal(e.frameId, 0);
    assert.equal(e.parentFrameId, -1);
    assert.equal(e.frameType, 'outermost_frame');
    assert.equal(e.timeStamp, 1000);
  }
  assert.equal(events[0].processId, -1);
  assert.deepEqual(events[1].transitionQualifiers, ['server_redirect']);
  assert.equal(events[1].url, 'https://example.com/home');
});

test('subframes use the frame tree node id, with the main frame as parent 0', () => {
  const { wc, child, events } = fakeTab();
  wc.emit('did-start-navigation', { url: child.url, isSameDocument: false, isMainFrame: false, frame: child });
  wc.emit('did-frame-navigate', {}, child.url, 200, 'OK', false, 7, 2);
  wc.emit('did-frame-finish-load', {}, false, 7, 2);
  assert.deepEqual(events.map((e) => [e.event, e.frameId, e.parentFrameId]), [
    ['onBeforeNavigate', 5, 0],
    ['onCommitted', 5, 0],
    ['onDOMContentLoaded', 5, 0],
    ['onCompleted', 5, 0],
  ]);
  assert.equal(events[1].transitionType, 'auto_subframe');
});

test('typed navigations, same-document changes and failures', () => {
  const { wc, events, typeNext } = fakeTab();
  typeNext();
  wc.emit('did-frame-navigate', {}, 'https://example.com/a', 200, 'OK', true, 7, 1);
  wc.emit('did-navigate-in-page', {}, 'https://example.com/a#section', true, 7, 1);
  wc.emit('did-navigate-in-page', {}, 'https://example.com/b', true, 7, 1);
  wc.emit('did-start-navigation', { url: 'https://example.com/a#x', isSameDocument: true, frame: {} });
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://nope.invalid/', true, 7, 1);
  assert.deepEqual(events.map((e) => e.event), ['onCommitted', 'onReferenceFragmentUpdated', 'onHistoryStateUpdated', 'onErrorOccurred']);
  assert.equal(events[0].transitionType, 'typed');
  assert.deepEqual(events[0].transitionQualifiers, ['from_address_bar']);
  assert.equal(events[3].error, 'net::ERR_NAME_NOT_RESOLVED');
});

test('getAllFrames and getFrame answer for this tab only', () => {
  const { nav } = fakeTab();
  const all = nav.getAllFrames({ tabId: 42 });
  assert.deepEqual(all.map((f) => [f.frameId, f.parentFrameId, f.url]), [
    [0, -1, 'https://example.com/login'],
    [5, 0, 'https://example.com/frame'],
  ]);
  assert.equal(nav.getFrame({ tabId: 42, frameId: 5 }).url, 'https://example.com/frame');
  assert.equal(nav.getFrame({ tabId: 42, frameId: 99 }), null);
  assert.equal(nav.getAllFrames({ tabId: 7 }), null);
});

test('frames that are gone are skipped', () => {
  const { wc, events, child } = fakeTab();
  child.detached = true;
  wc.emit('did-frame-finish-load', {}, false, 7, 2);
  assert.equal(events.length, 0);
});
