// Fixture content script (page and iframe): tells the worker which tab and frame Electron says it's in.
chrome.runtime.sendMessage({ cs: location.pathname });
// A fill, as 1Password delivers one: the worker sends it to this tab and frame.
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  // What a pick in the menu below brings from "the vault".
  if (msg.vault) document.documentElement.setAttribute('data-vault', msg.vault);
  if (!msg.fill) return;
  const input = document.querySelector('input');
  if (input) input.value = msg.fill;
  chrome.runtime.sendMessage({ filled: location.pathname, value: input ? input.value : null });
});
// A menu, as a password manager shows one: a page of the extension's own, in a frame over the
// page. With the real thing a field getting the focus brings it up; here the page asks for it.
if (window === top) {
  document.addEventListener('bulkhead-fixture-menu', () => {
    const frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('menu.html');
    frame.style.cssText = 'position:fixed;left:0;top:0;width:220px;height:60px;border:0;z-index:2147483647;background:#fff';
    document.documentElement.appendChild(frame);
  });
  document.documentElement.setAttribute('data-fixture-cs', 'ready');
}
