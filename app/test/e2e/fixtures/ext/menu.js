// Fixture menu: a page of the extension's own, shown in a frame over a web page the way a
// password manager shows its menu. A click in it asks the worker to fill that page.
document.getElementById('pick').addEventListener('click', () => chrome.runtime.sendMessage({ pick: true }));
