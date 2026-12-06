// Fixture extension page: the same polyfill must work outside the service worker.
const p = chrome.runtime.connectNative('com.bulkhead.echo');
p.onMessage.addListener((m) => {
  if (m && m.echo && m.echo.fromPage) p.postMessage({ pageAck: m.echo.fromPage });
});
p.postMessage({ fromPage: chrome.runtime.id });
