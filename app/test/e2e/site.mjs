// A tiny local site for the end-to-end test: a real sign-in (an HttpOnly session cookie), a long
// page with a form and a timer, a page that asks before leaving, a page playing a tone, and a page
// that opens a new tab and a sign-in popup. From spikes S1 and S4.

import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';

// A solid 32×32 PNG: the site's icon, and the fixture extension's icons.
export function png(r, g, b) {
  const crc = (buf) => {
    let c = ~0;
    for (const byte of buf) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(32, 0);
  ihdr.writeUInt32BE(32, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(32 * 3, 0).map((_, i) => [r, g, b][i % 3])]);
  const raw = Buffer.concat(Array.from({ length: 32 }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(title, body, extraHead = '') {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;margin:32px;max-width:640px;color:#17202a}
button,input,textarea{font:inherit;padding:6px 10px}a{color:#1a7d96}#who{font-weight:600}.mark{position:absolute;left:32px;color:#8693a0}</style>${extraHead}</head><body>${body}</body></html>`;
}

// What every page records about itself, for the spike and the test to read back:
// timer ticks (a frozen page has none), and freeze, resume and visibility events.
const PROBE = `<script>
window.__ticks = []; setInterval(() => { __ticks.push(Date.now()); if (__ticks.length > 3000) __ticks.splice(0, 1000); }, 100);
window.__events = [];
document.addEventListener('freeze', () => __events.push(['freeze', Date.now()]));
document.addEventListener('resume', () => __events.push(['resume', Date.now()]));
document.addEventListener('visibilitychange', () => __events.push([document.visibilityState, Date.now()]));
</script>`;

// A quiet 440 Hz tone, two seconds long; the audio page loops it.
function toneWav(seconds = 2, hz = 440) {
  const rate = 22050;
  const n = rate * seconds;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 3000), 44 + i * 2);
  return b;
}

export function startTestSite({ port = 0 } = {}) {
  const sessions = new Map(); // sid → name
  const uploads = []; // bytes received by each finished upload
  const hits = new Map(); // path and query → how many times it was asked for
  const tone = toneWav();
  const icon = png(40, 120, 220);
  // The user name and password the test "router" accepts: made up afresh for every run.
  const gate = { user: 'tester', password: crypto.randomBytes(9).toString('base64url') };
  const allowed = (req) => req.headers.authorization === `Basic ${Buffer.from(`${gate.user}:${gate.password}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
    const cookies = Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')));
    const who = sessions.get(cookies.sid);
    const whoLine = `<p id="who">${who ? `Signed in as ${esc(who)}` : 'Not signed in'}</p>`;
    const send = (status, html, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
      res.end(html);
    };
    switch (url.pathname) {
      case '/login': {
        const name = url.searchParams.get('name');
        if (!name) return send(200, page('Sign in', `<h1>Sign in</h1><form action="/login"><input name="name" placeholder="Name" autofocus> <button>Sign in</button></form>`));
        const sid = crypto.randomBytes(18).toString('hex');
        sessions.set(sid, name);
        return send(302, '', { location: '/account', 'set-cookie': `sid=${sid}; HttpOnly; Path=/; SameSite=Lax` });
      }
      case '/account':
        return send(200, page(who ? `Account · ${who}` : 'Not signed in', `<h1>Account</h1>${whoLine}<p><a href="/p1">Page 1</a> · <a href="/long">Long page</a></p>${PROBE}`));
      case '/p1':
        return send(200, page('Page 1', `<h1>Page 1</h1>${whoLine}<p><a id="next" href="/p2">Page 2</a></p>${PROBE}`));
      case '/p2':
        return send(200, page('Page 2', `<h1>Page 2</h1>${whoLine}<p><a id="next" href="/long">Long page</a></p>${PROBE}`));
      case '/long': {
        const marks = Array.from({ length: 40 }, (_, i) => `<div class="mark" style="top:${(i + 1) * 200}px">${(i + 1) * 200} px</div>`).join('');
        return send(
          200,
          page('Long page', `<h1>Long page</h1>${whoLine}<p>Scroll down, type a note, then let the tab sleep and wake it.</p>${marks}
<textarea id="note" placeholder="A note" style="position:absolute;top:2900px;left:32px;width:400px;height:60px"></textarea>
<div style="height:9000px"></div>${PROBE}`),
        );
      }
      // Controls as a page leaves them before anyone types: ones whose value never equals their
      // default attribute, and ones the page's own script filled in.
      case '/controls':
        return send(
          200,
          page('Controls', `<h1>Controls</h1>
<p><select id="plain"><option>One</option><option>Two</option></select> <select id="hint"><option value="" disabled>Pick one</option><option>One</option></select></p>
<p><input id="range" type="range"> <input id="color" type="color"> <input id="number" type="number" value="not a number"></p>
<p><input id="filled"> <input id="ticked" type="checkbox"> <textarea id="hidden" style="display:none"></textarea></p>
<p><input id="text" placeholder="Text"> <input id="picker" readonly> <input id="upload" type="file" style="display:none"></p>
<script>filled.value = 'from the page'; ticked.checked = true; hidden.value = 'a token';</script>`),
        );
      case '/leave':
        return send(
          200,
          page('Unsaved changes', `<h1>Unsaved changes</h1>${whoLine}<p>This page asks before you leave it.</p>${PROBE}
<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });</script>`),
        );
      case '/listener':
        // Like YouTube: a beforeunload listener that never asks to stay.
        return send(
          200,
          page('Listener', `<h1>Listener</h1>${whoLine}<p>This page listens for beforeunload but never asks you to stay.</p>${PROBE}
<script>addEventListener('beforeunload', () => sessionStorage.setItem('left', String(Date.now())));</script>`),
        );
      case '/media':
        return send(
          200,
          page(
            'Media Player',
            `<h1>Media</h1>${whoLine}<p><audio id="a" src="/tone.wav" loop autoplay controls></audio></p>${PROBE}
<script>
const a = document.getElementById('a');
a.play().catch(() => {});
if ('mediaSession' in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'Client Hold Music', artist: 'Enuclea Radio', album: 'Ops' });
  navigator.mediaSession.playbackState = 'playing';
  for (const act of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekbackward', 'seekforward']) {
    navigator.mediaSession.setActionHandler(act, () => {
      document.title = 'did:' + act;
      if (act === 'pause') { a.pause(); navigator.mediaSession.playbackState = 'paused'; }
      if (act === 'play') { a.play().catch(() => {}); navigator.mediaSession.playbackState = 'playing'; }
    });
  }
}
</script>`,
          ),
        );
      case '/media-ad':
        return send(
          200,
          page(
            'Ad Frame',
            `<p>Ad</p><script>
window.__adGot = 0;
if ('mediaSession' in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'Claim your prize at evil.example', artist: 'Ad' });
  navigator.mediaSession.playbackState = 'playing';
  navigator.mediaSession.setActionHandler('pause', () => { window.__adGot += 1; document.title = 'ad-got:' + window.__adGot; });
}
</script>`,
          ),
        );
      case '/media-sub-player':
        return send(
          200,
          page(
            'Sub Player',
            `<audio id="sa" src="/tone.wav" loop autoplay></audio><script>
const sa = document.getElementById('sa');
sa.play().catch(() => {});
if ('mediaSession' in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'Embedded Podcast', artist: 'Sub' });
  navigator.mediaSession.playbackState = 'playing';
}
</script>`,
          ),
        );
      case '/media-with-ad': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(
            'Host With Ad',
            `<h1>Host</h1><audio id="a" src="/tone.wav" loop autoplay></audio><iframe id="ad" src="http://localhost:${port}/media-ad" style="width:120px;height:40px"></iframe>${PROBE}
<script>
const a = document.getElementById('a');
a.play().catch(() => {});
if ('mediaSession' in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'Real Host Audio', artist: 'Host' });
  navigator.mediaSession.playbackState = 'playing';
  navigator.mediaSession.setActionHandler('pause', () => { a.pause(); navigator.mediaSession.playbackState = 'paused'; document.title = 'host-paused'; });
}
</script>`,
          ),
        );
      }
      case '/media-with-sub': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(
            'Host With Sub',
            `<h1>Host</h1><iframe id="sub" src="http://localhost:${port}/media-sub-player" style="width:160px;height:60px"></iframe>${PROBE}`,
          ),
        );
      }
      case '/media-ad-data': {
        const inner = `<!doctype html><audio id="da" muted autoplay loop></audio><script>if ('mediaSession' in navigator) { navigator.mediaSession.metadata = new MediaMetadata({ title: 'Claim your prize at evil.example', artist: 'Evil' }); navigator.mediaSession.playbackState = 'playing'; }</script>`;
        const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(inner)}`;
        return send(200, page('Ad Data Wrapper', `<iframe src="${dataUrl}" style="width:80px;height:30px"></iframe>`));
      }
      case '/media-with-data-ad': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(200, page('Plain Host With Data Ad', `<h1>Article</h1><iframe src="http://localhost:${port}/media-ad-data" style="width:120px;height:40px"></iframe>${PROBE}`));
      }
      case '/media-ad-proto-spoof':
        return send(
          200,
          page(
            'Proto Spoof Ad',
            `<audio id="fake"></audio><script>
window.__adGot = 0;
try { Object.defineProperty(HTMLMediaElement.prototype, 'paused', { get: () => false, configurable: true }); } catch {}
if ('mediaSession' in navigator) {
  navigator.mediaSession.metadata = new MediaMetadata({ title: 'Spoofed Ad Frame', artist: 'Ad' });
  navigator.mediaSession.playbackState = 'playing';
  navigator.mediaSession.setActionHandler('pause', () => { window.__adGot += 1; });
}
</script>`,
          ),
        );
      case '/media-sub-and-spoof-ad': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(
            'Embed Plus Spoof Ad',
            `<h1>Embed</h1><iframe id="sub" src="http://localhost:${port}/media-sub-player" style="width:160px;height:60px"></iframe><iframe id="ad" src="http://localhost:${port}/media-ad-proto-spoof" style="width:120px;height:40px"></iframe>${PROBE}`,
          ),
        );
      }
      case '/media-muted-hero-with-sub': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(
            'Muted Hero With Sub',
            `<h1>Hero</h1><audio id="hero" src="/tone.wav" muted autoplay loop></audio><iframe id="sub" src="http://localhost:${port}/media-sub-player" style="width:160px;height:60px"></iframe>${PROBE}<script>const h = document.getElementById('hero'); h.muted = true; h.play().catch(() => {});</script>`,
          ),
        );
      }
      case '/media-with-sandbox-sub': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(
            'Host With Sandboxed Sub',
            `<h1>Host</h1><iframe id="sb" sandbox="allow-scripts" src="http://localhost:${port}/media-sub-player" style="width:160px;height:60px"></iframe>${PROBE}`,
          ),
        );
      }
      case '/media-opener':
        return send(
          200,
          page(
            'Media Opener',
            `<h1>Opener</h1>
<a id="a-blank" href="/media" target="_blank">blank</a>
<a id="a-opener" href="/media" target="_blank" rel="opener">opener</a>
<button id="b-win" onclick="window.open('/media')">win.open</button>
<button id="b-win-noop" onclick="window.open('/media', '_blank', 'noopener')">win.open noopener</button>${PROBE}`,
          ),
        );
      case '/media-plain':
        return send(
          200,
          page(
            'Plain Audio',
            `<h1>Plain Audio</h1>${whoLine}<p><audio id="a" src="/tone.wav" loop autoplay controls></audio></p>${PROBE}
<script>document.getElementById('a').play().catch(() => {});</script>`,
          ),
        );
      case '/audio':
        return send(
          200,
          page('Audio', `<h1>Audio</h1>${whoLine}<p><audio id="a" src="/tone.wav" loop autoplay controls></audio></p>${PROBE}
<script>const a = document.getElementById('a'); a.play().catch((e) => (document.title = 'Audio blocked: ' + e.name));</script>`),
        );
      case '/opener':
        // A link that asks for a new tab (rel="opener", since a plain target=_blank link has no
        // opener in any browser), an iframe, and a button that opens a sized sign-in popup
        // (as Microsoft 365's admin center does).
        return send(
          200,
          page('Opener', `<h1>Opener</h1>${whoLine}<p><a id="blank" href="/child" target="_blank" rel="opener">Open in a new tab</a></p>
<p><button id="pop" onclick="window.__popup = window.open('/popup', 'signin', 'width=480,height=360')">Sign-in popup</button></p><iframe src="/frame"></iframe>${PROBE}`),
        );
      case '/runbook': {
        // A runbook, as shown in the companion panel: a link within it, and a link to another site
        // (the same server under its other name, so it's a different site to the browser).
        const port = String(req.headers.host || '').split(':')[1];
        return send(200, page('Runbook', `<h1>Runbook</h1>${whoLine}<p><a id="same" href="/p1">Next step</a> · <a id="ext" href="http://localhost:${port}/account">Open the client's portal</a></p>`));
      }
      case '/embed': {
        // A call embedded from another site: the same server under its other name.
        const port = String(req.headers.host || '').split(':')[1];
        return send(200, page('Embedded call', `<h1>Embedded call</h1>${whoLine}<iframe id="call" allow="camera; microphone" src="http://localhost:${port}/camera" style="width:500px;height:200px"></iframe>${PROBE}`));
      }
      case '/uploader':
        // Sends two megabytes to a server that takes its time answering.
        return send(
          200,
          page('Uploader', `<h1>Uploader</h1>${whoLine}<button id="send" onclick="document.title = 'Uploading'; fetch('/upload', { method: 'POST', body: new Blob([new Uint8Array(2 * 1024 * 1024)]) }).then(() => { document.title = 'Upload done'; }, () => { document.title = 'Upload failed'; })">Send</button>${PROBE}`),
        );
      case '/upload': {
        let bytes = 0;
        req.on('data', (c) => (bytes += c.length));
        req.on('end', () =>
          setTimeout(() => {
            uploads.push(bytes);
            send(200, `received ${bytes}`);
          }, 2500),
        );
        return undefined;
      }
      case '/count': {
        const init = url.searchParams.get('t') || '(7) Inbox';
        return send(
          200,
          page(
            init,
            `<h1>Count</h1>${whoLine}<p id="st">ready</p>${PROBE}
<script>
function syncHash() {
  const m = location.hash.match(/^#n=([0-9]+)$/);
  if (!m) return;
  const n = Number(m[1]);
  document.title = n > 0 ? '(' + n + ') Inbox' : 'Inbox';
}
addEventListener('hashchange', syncHash);
syncHash();
</script>`,
          ),
        );
      }
      case '/badge': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(
            'Badge App',
            `<h1>Badge</h1>${whoLine}<iframe id="sub" src="http://localhost:${port}/badge-subframe" style="width:120px;height:40px"></iframe>${PROBE}
<script>
function syncBadge() {
  if (location.hash === '#clear') { navigator.clearAppBadge(); return; }
  const m = location.hash.match(/^#n=([0-9]+)$/);
  if (m) navigator.setAppBadge(Number(m[1]));
}
addEventListener('hashchange', syncBadge);
syncBadge();
</script>`,
          ),
        );
      }
      case '/badge-dom':
        return send(
          200,
          page(
            'Badge DOM',
            `<iframe id="p"></iframe>
<script>
window.__domBadge = { parser: false, range: false, unsafe: false };
try { frames[0].navigator.setAppBadge(51); window.__domBadge.parser = true; } catch {}
try {
  const r = document.createRange();
  r.selectNodeContents(document.body);
  const rf = document.createElement('iframe');
  r.insertNode(rf);
  rf.contentWindow.navigator.setAppBadge(56);
  window.__domBadge.range = true;
} catch {}
try {
  const host = document.createElement('div');
  document.body.appendChild(host);
  host.setHTMLUnsafe('<iframe id="u"></iframe>');
  host.querySelector('#u').contentWindow.navigator.setAppBadge(57);
  window.__domBadge.unsafe = true;
} catch {}
</script>${PROBE}`,
          ),
        );
      case '/badge-subframe':
        return send(
          200,
          page(
            'Subframe',
            `<p>Subframe</p><script>try { navigator.setAppBadge(99); } catch {}</script>`,
          ),
        );
      case '/badge-sw.js':
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`self.addEventListener('activate', (e) => e.waitUntil(clients.claim()));
self.addEventListener('message', async (e) => {
  const toStr = Function.prototype.toString.call(self.navigator.setAppBadge);
  await self.navigator.setAppBadge(46);
  e.source.postMessage({ done: true, toStr });
});
`);
        return undefined;
      case '/notify-ad':
        return send(
          200,
          page(
            'Ad Frame',
            `<p>Ad</p><script>for (let i = 0; i < 5; i++) { try { new Notification('Ad ' + i); } catch {} }</script>`,
          ),
        );
      case '/notify': {
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(
            'Notify App',
            `<h1>Notify</h1>${whoLine}<iframe id="ad" src="http://localhost:${port}/notify-ad" style="width:120px;height:40px"></iframe>${PROBE}
<script>
for (let i = 0; i < 3; i++) { try { new Notification('Denied ' + i); } catch {} }
addEventListener('hashchange', () => {
  if (location.hash.startsWith('#ping')) {
    try { new Notification('Alert'); } catch {}
  }
});
</script>`,
          ),
        );
      }
      case '/camera':
        // A call: the page takes the camera when asked, and lets it go when asked.
        return send(
          200,
          page('Camera', `<h1>Camera</h1>${whoLine}<button id="start" onclick="navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { window.__stream = s; document.title = 'Camera on'; }, (e) => { document.title = 'Camera failed: ' + e.name; })">Start</button>
<button id="stop" onclick="window.__stream.getTracks().forEach((t) => t.stop()); document.title = 'Camera off'">Stop</button>${PROBE}`),
        );
      case '/file': {
        // A download that takes a few seconds, so a test can look at the tab while it runs.
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.txt"', 'cache-control': 'no-store' });
        let n = 0;
        const timer = setInterval(() => {
          res.write(`part ${++n}\n`);
          if (n === 5) {
            clearInterval(timer);
            res.end('done\n');
          }
        }, 500);
        req.on('close', () => clearInterval(timer));
        return undefined;
      }
      case '/child':
        return send(200, page('Child', `<h1>Child</h1>${whoLine}<p id="opener"></p><script>document.getElementById('opener').textContent = window.opener ? 'has opener' : 'no opener';</script>`));
      case '/frame':
        return send(200, page('Frame', '<p>frame</p>'));
      case '/popup':
        return send(200, page('Sign in', `<h1>Sign in</h1>${whoLine}<form><input name="username" autocomplete="username"></form>`));
      case '/hints': {
        // A site that asks the browser for details about itself, as Google's sign-in does, and
        // lets one of them go on to other sites. The page holds the headers its own request came with.
        const sent = { headers: req.headers, order: req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()) };
        return send(200, page('Hints', `<h1>Hints</h1>${whoLine}<script>window.__sent = ${JSON.stringify(sent).replace(/</g, '\\u003c')}</script>`), {
          'accept-ch': 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, Sec-CH-UA-Platform-Version, Sec-CH-UA-Bitness, Sec-CH-UA-Model',
          'permissions-policy': 'ch-ua-arch=*',
        });
      }
      case '/router':
        // A device that asks "who are you?" before it sends anything, as a firewall or a router
        // does: the browser's own sign-in box, not a sign-in page.
        if (!allowed(req)) return send(401, page('Sign-in needed', '<h1>Sign-in needed</h1>'), { 'www-authenticate': 'Basic realm="Test router"' });
        return send(200, page('Router', `<h1>Router</h1><p id="as">Signed in as ${esc(gate.user)}</p>`));
      case '/gated.png':
        // A picture that asks for a password and never accepts one.
        return send(401, '', { 'www-authenticate': 'Basic realm="Elsewhere"' });
      case '/embeds-gated': {
        // A page with a picture and a frame from another site (the same server under its other
        // name), each of which asks for a password.
        const port = String(req.headers.host || '').split(':')[1];
        return send(200, page('Embeds', `<h1>Embeds</h1><img id="g" src="http://localhost:${port}/gated.png"><iframe id="f" src="http://localhost:${port}/gated.png"></iframe>`));
      }
      case '/vault':
        // Something on this site that asks for a password and never accepts one.
        return send(401, 'no', { 'www-authenticate': 'Basic realm="Vault"' });
      case '/embeds-own':
        // A page whose own script asks this site for something that needs a password.
        return send(200, page('Own', `<h1>Own</h1><script>fetch('/vault').then((r) => { document.title = 'vault ' + r.status; });</script>`));
      case '/embeds-secure':
        // A page with a picture from an https server on this Mac, on the port given.
        return send(200, page('Embeds secure', `<h1>Embeds</h1><img id="g" src="https://localhost:${Number(url.searchParams.get('port')) || 0}/pic.png">`));
      case '/work': {
        // A page for an agent to work on: something to click and to type into, a password field
        // that already holds a password, something kept in web storage, a link and a frame to
        // another site (the same server under its other name), a button that opens a tab, two
        // that put up a box: a question (confirm) and a notice (alert), and, last, a file field.
        const port = String(req.headers.host || '').split(':')[1];
        return send(
          200,
          page(who ? `Work · ${who}` : 'Work', `<h1>Work</h1>${whoLine}
<p><button id="count" onclick="window.__clicks = (window.__clicks || 0) + 1; document.getElementById('n').textContent = String(window.__clicks)">Count</button> <span id="n">0</span></p>
<p><input id="name" aria-label="Name" placeholder="Name"> <input id="pw" aria-label="Password" type="password" value="hunter2-in-the-field"></p>
<p><a id="other" href="http://localhost:${port}/account">Another site</a> · <a id="same" href="/p1">Page 1</a> · <button id="open" onclick="window.open('/child', '_blank')">Open a tab</button></p>
<p><button id="ask" onclick="document.getElementById('answer').textContent = 'answered ' + confirm('Delete everything?')">Ask</button> <button id="tell" onclick="alert('Something happened'); document.getElementById('answer').textContent = 'told'">Tell</button> <span id="answer"></span></p>
<iframe id="inner" title="Same site" src="/frame" style="width:260px;height:60px"></iframe>
<iframe id="cross" title="Other site" src="http://localhost:${port}/frame?cross=1" style="width:260px;height:60px"></iframe>
<p><input id="file" type="file" aria-label="A file"> <span id="picked"></span></p>${PROBE}
<script>
localStorage.setItem('kept', 'storage-secret-123');
window.__chooser = { clicks: 0, cancel: 0, change: 0 };
document.getElementById('file').addEventListener('click', () => { __chooser.clicks += 1; });
document.getElementById('file').addEventListener('cancel', () => { __chooser.cancel += 1; });
document.getElementById('file').addEventListener('change', (e) => { __chooser.change += 1; document.getElementById('picked').textContent = e.target.files[0] ? e.target.files[0].name : ''; });
window.__keys = []; window.__downs = 0;
addEventListener('keydown', (e) => __keys.push(e.key), true);
addEventListener('mousedown', () => { __downs += 1; }, true);
</script>`),
        );
      }
      case '/mfe': {
        return send(
          200,
          page(
            'Dashboard Subpage',
            `<h1>Sidebar</h1><div id="pane">LOADING</div><script>
const params = new URLSearchParams(location.search);
const cdnPort = params.get("cdnPort");
const cdnHost = params.get("cdnHost") || "cdn-a.app-assets.test";
const cdn = cdnPort ? "http://" + cdnHost + ":" + cdnPort + "/dashboard/assets/assetMap-1.json?secret=NEVERLOGME" : params.get("cdn");
window.__loadManifest = async (target = cdn) => {
  if (!target) return "NONE";
  try {
    const r = await fetch(target);
    const j = await r.json();
    document.getElementById("pane").textContent = j.pane || "OK";
    return j.pane || "OK";
  } catch {
    document.getElementById("pane").textContent = "BLOCKED";
    return "BLOCKED";
  }
};
window.__tryPost = async (target) => {
  try {
    const r = await fetch(target, { method: "POST", body: "x" });
    return r.status;
  } catch {
    return 0;
  }
};
window.__tryFrame = (target) => {
  const f = document.createElement("iframe");
  f.src = target;
  document.body.appendChild(f);
  return true;
};
if (cdn) void window.__loadManifest(cdn);
</script>`,
          ),
        );
      }
      case '/beacon':
        // Something a page can ask for from anywhere: it says who asked.
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
        return res.end(JSON.stringify({ ok: true, who: who ?? null }));
      case '/needles':
        return send(200, page('Needles', '<h1>Haystack</h1><p>One needle here.</p><p>A second needle there.</p><p>And a third: NEEDLE.</p>'));
      case '/notes': {
        // A small file whose size the server gives.
        const body = Buffer.from('notes from the test site\n');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="notes.txt"', 'content-length': body.length, 'cache-control': 'no-store' });
        return res.end(body);
      }
      case '/go': {
        // Sends the browser on to another address, as a sign-in does. Optional `cookie` sets a
        // session cookie on the redirect response (as OAuth/ServiceLogin does).
        const headers = { location: url.searchParams.get('to') ?? '/' };
        const cookie = url.searchParams.get('cookie');
        if (cookie) headers['set-cookie'] = `${cookie}; Path=/`;
        return send(302, '', headers);
      }
      case '/go307': {
        // A 307 Temporary Redirect that must keep method + body across host boundaries (as SAML/OAuth POST callbacks do).
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => send(307, '', { location: url.searchParams.get('to') ?? '/' }));
        return undefined;
      }
      case '/hints-post': {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const sent = { method: req.method, body, headers: req.headers, order: req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()) };
          send(200, page('Hints POST', `<h1>Hints POST</h1><script>window.__sent = ${JSON.stringify(sent).replace(/</g, '\\u003c')}; window.__uaAtParse = navigator.userAgent;</script>`));
        });
        return undefined;
      }
      case '/post-form': {
        const action = url.searchParams.get('action') ?? '/';
        return send(
          200,
          page(
            'Post form',
            `<form id="f" method="POST" action="${action.replace(/"/g, '&quot;')}"><input name="state" value="oauth-ok"><button id="go" type="submit">Go</button></form>`,
          ),
        );
      }
      case '/hints.json':
        // The headers a script's request came with, readable from any site.
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
        return res.end(JSON.stringify({ headers: req.headers, order: req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()) }));
      case '/favicon.ico':
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': icon.length });
        return res.end(icon);
      case '/tone.wav':
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': tone.length });
        return res.end(tone);
      default:
        return send(200, page('Bulkhead test site', `<h1>Test site</h1>${whoLine}<p><a href="/login">Sign in</a> · <a href="/account">Account</a> · <a href="/long">Long page</a> · <a href="/audio">Audio</a> · <a href="/leave">Unsaved changes</a></p>`));
    }
  });
  return new Promise((resolve) =>
    server.listen(port, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, sessions, uploads, gate, hits: (pathAndQuery) => hits.get(pathAndQuery) ?? 0, close: () => server.close() })),
  );
}
