// Fixture background worker: exercises connectNative, sendNativeMessage (callback and promise) and
// Chrome's error strings, and follows a lock the way 1Password follows its app's.
const id = chrome.runtime.id;
const port = chrome.runtime.connectNative('com.bulkhead.echo');
port.onMessage.addListener((msg) => {
  if (msg && msg.echo && msg.echo.hello) port.postMessage({ ack: msg.echo.hello, originSeen: msg.origin });
  // The fake host pushes the "app's" lock state, as the 1Password app does. Like 1Password, show it
  // by switching the toolbar icon to a file whose name says locked or unlocked.
  if (msg && msg.lock) chrome.action.setIcon({ path: { 32: `icons/app_icon-${msg.lock}-32.png` } });
});
port.postMessage({ hello: id });

chrome.runtime.sendNativeMessage('com.bulkhead.echo', { oneshot: id }, (reply) => {
  const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : null;
  port.postMessage({ oneshotReply: reply ? reply.echo : null, err });
});
chrome.runtime
  .sendNativeMessage('com.bulkhead.echo', { promiseStyle: id })
  .then((reply) => port.postMessage({ promiseReply: reply.echo }))
  .catch((e) => port.postMessage({ promiseError: String(e) }));

for (const name of ['com.bulkhead.forbidden', 'com.bulkhead.missing']) {
  const p = chrome.runtime.connectNative(name);
  p.onDisconnect.addListener(() => {
    port.postMessage({ errorFor: name, message: chrome.runtime.lastError ? chrome.runtime.lastError.message : null });
  });
}

// Toolbar state: a badge and a drawn icon, which the shell should receive and show.
chrome.action.setBadgeText({ text: 'ok' });
const canvas = new OffscreenCanvas(16, 16);
const g = canvas.getContext('2d');
g.fillStyle = '#c00';
g.fillRect(0, 0, 16, 16);
chrome.action.setIcon({ imageData: g.getImageData(0, 0, 16, 16) });

// Window focus changes from the browser (Electron has no chrome.windows; Bulkhead provides it).
chrome.windows.onFocusChanged.addListener((windowId) => port.postMessage({ focusEvent: windowId }));

// webNavigation (Electron has none; Bulkhead provides it). Report each event for the test page,
// and once the page has loaded, the frames getAllFrames lists.
const pathOf = (url) => new URL(url).pathname;
for (const ev of ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted']) {
  chrome.webNavigation[ev].addListener((d) => {
    if (!/^http:/.test(d.url)) return;
    port.postMessage({ webnav: ev, tabId: d.tabId, frameId: d.frameId, parentFrameId: d.parentFrameId, path: pathOf(d.url) });
    if (ev === 'onCompleted' && d.frameId === 0) {
      chrome.webNavigation.getAllFrames({ tabId: d.tabId }).then((frames) =>
        port.postMessage({ frames: (frames || []).map((f) => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, path: pathOf(f.url) })) }),
      );
    }
  });
}
// What Electron tells content scripts about their tab and frame, to compare with the events.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.cs) {
    port.postMessage({ csPath: msg.cs, csTab: sender.tab ? sender.tab.id : null, csFrame: sender.frameId });
    // Deliver a fill back to that tab and frame, the way 1Password does.
    if (sender.tab) chrome.tabs.sendMessage(sender.tab.id, { fill: 'demo-user' }, { frameId: sender.frameId }).catch((e) => port.postMessage({ fillError: String(e) }));
  }
  if (msg && msg.filled) port.postMessage({ filledPath: msg.filled, value: msg.value, tab: sender.tab ? sender.tab.id : null });
  // A pick in the menu (menu.html, in a frame over the page): the fill goes to that page.
  if (msg && msg.pick && sender.tab) chrome.tabs.sendMessage(sender.tab.id, { vault: 'from the vault' }, { frameId: 0 }).catch((e) => port.postMessage({ fillError: String(e) }));
});
// A page opening a window (a sign-in popup).
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) =>
  port.postMessage({ created: true, sourceTabId: d.sourceTabId, tabId: d.tabId, path: pathOf(d.url) }),
);
