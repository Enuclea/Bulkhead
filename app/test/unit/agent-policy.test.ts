import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answeredHere,
  check,
  prepare,
  changesPage,
  eventAllowed,
  childTargetAllowed,
  redactEvent,
  redactResult,
  redactUrlSecrets,
  redactText,
  maskHistory,
  REDACTED,
  REDACTED_URL,
  USER_IN_CONTROL,
  type PolicyContext,
} from '../../src/core/agent-policy.ts';
import { AGENT_MODES, type AgentMode } from '../../src/core/types.ts';

const ctx = (mode: AgentMode, over: Partial<PolicyContext> = {}): PolicyContext => ({ mode, controller: 'agent', remote: false, ...over });
const ok = (method: string, c: PolicyContext): void => assert.equal(check(method, c), null, `${method} should be allowed (${c.mode})`);
const no = (method: string, c: PolicyContext, why?: RegExp): void => {
  const r = check(method, c);
  assert.ok(r, `${method} should be refused (${c.mode})`);
  assert.match(r.message, /^Bulkhead: /);
  if (why) assert.match(r.message, why);
};

test('no mode, local or remote, reaches cookies, interception, the browser or another tab', () => {
  const never: [string, RegExp][] = [
    ['Network.getAllCookies', /cookies/],
    ['Network.getCookies', /cookies/],
    ['Network.setCookie', /cookies/],
    ['Network.setCookies', /cookies/],
    ['Network.deleteCookies', /cookies/],
    ['Network.clearBrowserCookies', /cookies/],
    ['Page.getCookies', /cookies/],
    ['Storage.getCookies', /cookies/],
    ['Storage.clearDataForOrigin', /site data/],
    ['Storage.getStorageKeyForFrame', /site data/],
    ['Network.loadNetworkResource', /credentials/],
    ['Fetch.enable', /intercepting/],
    ['Fetch.continueRequest', /intercepting/],
    ['Network.setRequestInterception', /intercepting/],
    ['Page.setDownloadBehavior', /downloads/],
    ['Page.close', /hand it back/],
    ['Page.crash', /hand it back/],
    ['Page.setWebLifecycleState', /freezing/],
    ['Browser.getVersion', /browser-wide/],
    ['Browser.grantPermissions', /browser-wide/],
    ['Browser.setDownloadBehavior', /browser-wide/],
    ['SystemInfo.getInfo', /browser-wide/],
    ['Tracing.start', /browser-wide/],
    ['Target.createTarget', /other tabs/],
    ['Target.closeTarget', /other tabs/],
    ['Target.attachToTarget', /other tabs/],
    ['Target.getTargets', /other tabs/],
    ['Target.setDiscoverTargets', /other tabs/],
    ['Target.exposeDevToolsProtocol', /other tabs/],
    ['Target.createBrowserContext', /other tabs/],
    ['Target.sendMessageToTarget', /other tabs/],
    ['ServiceWorker.enable', /service workers/],
    ['WebAuthn.addVirtualAuthenticator', /passkey/],
    ['FedCm.selectAccount', /passkey/],
    ['Page.setSPCTransactionMode', /payment/],
    ['Security.setIgnoreCertificateErrors', /certificate/],
    ['Security.enable', /certificate/],
    ['Input.setIgnoreInputEvents', /own input/],
    ['IO.read', /streams and files/],
  ];
  for (const mode of AGENT_MODES) {
    for (const remote of [false, true]) {
      for (const controller of ['agent', 'user'] as const) {
        for (const [method, why] of never) no(method, { mode, remote, controller }, why);
      }
    }
  }
});

test('read-only sees the surface of a page and nothing under it', () => {
  const c = ctx('read_only');
  for (const m of [
    'Page.enable',
    'Page.captureScreenshot',
    'Page.startScreencast',
    'Page.screencastFrameAck',
    'Page.getFrameTree',
    'Page.getLayoutMetrics',
    'Page.getNavigationHistory',
    'Accessibility.enable',
    'Accessibility.getFullAXTree',
    'Accessibility.queryAXTree',
    'DOM.getBoxModel',
    'DOM.getContentQuads',
    'Inspector.enable',
    'Runtime.runIfWaitingForDebugger',
    'Target.setAutoAttach',
    'Target.getTargetInfo',
  ]) {
    ok(m, c);
    ok(m, ctx('read_only', { remote: true }));
  }
  // No input, no navigation.
  for (const m of ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'DOM.focus']) no(m, c, /read-only/);
  // No scripts.
  for (const m of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Page.createIsolatedWorld']) no(m, c, /read-only/);
  // Not the markup: inline scripts and hidden fields carry tokens, and a password field's own
  // markup holds what was typed into it.
  for (const m of ['DOM.enable', 'DOM.getDocument', 'DOM.getOuterHTML', 'DOM.describeNode', 'DOM.querySelector', 'DOM.requestChildNodes', 'DOM.performSearch', 'DOM.resolveNode', 'DOMSnapshot.captureSnapshot', 'CSS.getComputedStyleForNode']) no(m, c, /read-only/);
  // Not the network, the console or the page's resources.
  for (const m of ['Network.enable', 'Network.getResponseBody', 'Network.getRequestPostData', 'Log.enable', 'Console.enable', 'Page.getResourceTree', 'Page.getResourceContent']) no(m, c, /read-only/);
});

test('interactive adds input and navigation, and still runs no scripts', () => {
  for (const remote of [false, true]) {
    const c = ctx('interactive', { remote });
    for (const m of ['Page.captureScreenshot', 'Accessibility.getFullAXTree', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.dispatchTouchEvent', 'Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'Page.stopLoading', 'Page.handleJavaScriptDialog', 'DOM.focus', 'DOM.scrollIntoViewIfNeeded']) ok(m, c);
    for (const m of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.compileScript', 'Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument', 'Page.setDocumentContent', 'DOM.setOuterHTML', 'DOM.setAttributeValue', 'DOM.getOuterHTML', 'DOMSnapshot.captureSnapshot', 'Network.enable', 'Emulation.setUserAgentOverride']) no(m, c, /interactive/);
    no('DOM.setFileInputFiles', c);
  }
});

test('scripted has what Playwright and Puppeteer send to a page', () => {
  const c = ctx('scripted');
  for (const m of [
    'Page.enable',
    'Page.getFrameTree',
    'Page.setLifecycleEventsEnabled',
    'Page.addScriptToEvaluateOnNewDocument',
    'Page.removeScriptToEvaluateOnNewDocument',
    'Page.createIsolatedWorld',
    'Page.navigate',
    'Page.reload',
    'Page.captureScreenshot',
    'Page.getLayoutMetrics',
    'Page.handleJavaScriptDialog',
    'Page.setBypassCSP',
    'Page.printToPDF',
    'Log.enable',
    'Runtime.enable',
    'Runtime.evaluate',
    'Runtime.callFunctionOn',
    'Runtime.addBinding',
    'Runtime.getProperties',
    'Runtime.releaseObject',
    'Runtime.runIfWaitingForDebugger',
    'Network.enable',
    'Network.getResponseBody',
    'Network.setExtraHTTPHeaders',
    'Network.setCacheDisabled',
    'Network.setBypassServiceWorker',
    'Network.emulateNetworkConditions',
    'Target.setAutoAttach',
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setEmulatedMedia',
    'Emulation.setUserAgentOverride',
    'Emulation.setLocaleOverride',
    'Emulation.setTimezoneOverride',
    'Emulation.setDefaultBackgroundColorOverride',
    'Emulation.setScriptExecutionDisabled',
    'Emulation.setTouchEmulationEnabled',
    'DOM.enable',
    'DOM.getDocument',
    'DOM.describeNode',
    'DOM.resolveNode',
    'DOM.getContentQuads',
    'DOM.scrollIntoViewIfNeeded',
    'DOM.setFileInputFiles',
    'DOM.getFrameOwner',
    'DOMSnapshot.captureSnapshot',
    'Accessibility.getFullAXTree',
    'CSS.enable',
    'CSS.getComputedStyleForNode',
    'Input.dispatchMouseEvent',
    'Input.dispatchKeyEvent',
    'Input.insertText',
    'Input.dispatchDragEvent',
    'Input.setInterceptDrags',
    'Performance.getMetrics',
    'Console.enable',
  ]) {
    ok(m, c);
  }
});

test('scripted is still a list: an unknown domain or an unlisted Page, Network or Emulation method is refused', () => {
  const c = ctx('scripted');
  for (const m of [
    'Debugger.enable',
    'Profiler.start',
    'HeapProfiler.takeHeapSnapshot',
    'Overlay.setInspectMode',
    'Animation.enable',
    'Audits.enable',
    'IndexedDB.requestData',
    'DOMStorage.getDOMStorageItems',
    'CacheStorage.requestEntries',
    'Database.enable',
    'LayerTree.enable',
    'Media.enable',
    'WebAudio.enable',
    'Autofill.trigger',
    'DeviceAccess.enable',
    'Preload.enable',
    'PWA.install',
    'BluetoothEmulation.enable',
    'SomethingNew.inChromium200',
    'Page.resetNavigationHistory',
    'Page.waitForDebugger',
    'Page.somethingNew',
    'Network.replayXHR',
    'Network.somethingNew',
    'Emulation.setVirtualTimePolicy',
    'Emulation.somethingNew',
  ]) {
    no(m, c, /isn't available to agents/);
  }
});

test("what would put this Mac's files in a page is refused to an agent on another machine, in every mode", () => {
  for (const m of ['DOM.setFileInputFiles', 'DOM.getFileInfo', 'Input.dispatchDragEvent', 'Input.setInterceptDrags']) {
    for (const mode of AGENT_MODES) no(m, ctx(mode, { remote: true }));
    no(m, ctx('scripted', { remote: true }), /another machine/);
    ok(m, ctx('scripted', { remote: false }));
  }
});

test('a remote agent\'s key presses can\'t copy or paste: the clipboard is this Mac\'s', () => {
  const keys = { type: 'keyDown', key: 'v', commands: ['selectAll', 'paste', 'Paste', 'pasteAndMatchStyle', 'copy', 'cut', 'yank', 'moveToEndOfLine', 7] };
  const remote = prepare('Input.dispatchKeyEvent', keys, ctx('interactive', { remote: true }));
  assert.deepEqual(remote.commands, ['selectAll', 'moveToEndOfLine']);
  assert.equal(remote.key, 'v');
  // The caller's own object is never changed.
  assert.equal(keys.commands.length, 9);
  // An agent on this Mac can read the clipboard without Bulkhead; nothing is gained by filtering.
  assert.deepEqual(prepare('Input.dispatchKeyEvent', keys, ctx('interactive')).commands, keys.commands);
});

test('USER_IN_CONTROL: while the user drives, an agent can look and can\'t act', () => {
  for (const mode of ['interactive', 'scripted'] as const) {
    const c = ctx(mode, { controller: 'user' });
    for (const m of ['Page.captureScreenshot', 'Page.startScreencast', 'Accessibility.getFullAXTree', 'Page.getFrameTree', 'DOM.getBoxModel', 'Target.setAutoAttach']) ok(m, c);
    for (const m of ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'Page.handleJavaScriptDialog', 'DOM.focus', 'DOM.scrollIntoViewIfNeeded']) {
      const r = check(m, c);
      assert.ok(r, m);
      assert.match(r.message, new RegExp(USER_IN_CONTROL));
      assert.match(r.message, /handed back/);
    }
  }
  const scripted = ctx('scripted', { controller: 'user' });
  // Everything that changes a page from a scripted session is acting too.
  for (const m of [
    'DOM.setAttributeValue',
    'DOM.setOuterHTML',
    'DOM.removeNode',
    'DOM.setFileInputFiles',
    'DOM.enable',
    'Page.addScriptToEvaluateOnNewDocument',
    'Page.createIsolatedWorld',
    'Page.setDocumentContent',
    'Runtime.addBinding',
    'Runtime.compileScript',
    'Runtime.runScript',
    'Runtime.enable',
    'Emulation.setScriptExecutionDisabled',
    'Network.setExtraHTTPHeaders',
    'CSS.setStyleTexts',
  ]) {
    no(m, scripted, new RegExp(USER_IN_CONTROL));
  }
  // A mode's own limit is the answer where the mode forbids the command anyway.
  no('Runtime.evaluate', ctx('interactive', { controller: 'user' }), /interactive/);
});

test('USER_IN_CONTROL: scripted Runtime evaluation is refused while the user has Take Control (H5)', () => {
  const user = ctx('scripted', { controller: 'user' });
  no('Runtime.evaluate', user, new RegExp(USER_IN_CONTROL));
  no('Runtime.callFunctionOn', user, new RegExp(USER_IN_CONTROL));
  no('Runtime.getProperties', user, new RegExp(USER_IN_CONTROL));
  // With the agent in control the parameters are its own.
  const evalParams = { expression: 'document.querySelector("button").click()', userGesture: true, awaitPromise: true, replMode: true, returnByValue: true };
  ok('Runtime.evaluate', ctx('scripted'));
  const mine = prepare('Runtime.evaluate', evalParams, ctx('scripted'));
  assert.deepEqual(mine, evalParams);
  assert.notEqual(mine, evalParams);
});

test('a parameter can\'t carry what its command may not do', () => {
  // A reload that brings a script with it, in a mode without scripts.
  assert.deepEqual(prepare('Page.reload', { ignoreCache: true, scriptToEvaluateOnLoad: 'steal()' }, ctx('interactive')), { ignoreCache: true });
  assert.deepEqual(prepare('Page.reload', { scriptToEvaluateOnLoad: 'steal()' }, ctx('read_only', { remote: true })), {});
  assert.deepEqual(prepare('Page.reload', { scriptToEvaluateOnLoad: 'mine()' }, ctx('scripted')), { scriptToEvaluateOnLoad: 'mine()' });
  // Auto-attach: flat sessions, and only to the page's own frames and workers.
  const auto = prepare('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false, filter: [{ type: 'service_worker' }, {}] }, ctx('scripted'));
  assert.equal(auto.flatten, true);
  assert.equal(auto.autoAttach, true);
  assert.equal(auto.waitForDebuggerOnStart, true);
  assert.deepEqual(auto.filter, [{ type: 'iframe', exclude: false }, { type: 'worker', exclude: false }, { exclude: true }]);
  // Target info: only about the session's own target.
  assert.deepEqual(prepare('Target.getTargetInfo', { targetId: 'SOMEONE-ELSES' }, ctx('read_only')), {});
  // Hit-testing stays out of a field's own parts in the modes that can't read markup.
  assert.equal(prepare('DOM.getNodeForLocation', { x: 1, y: 2, includeUserAgentShadowDOM: true }, ctx('interactive')).includeUserAgentShadowDOM, false);
  assert.equal(prepare('DOM.getNodeForLocation', { x: 1, y: 2, includeUserAgentShadowDOM: true }, ctx('scripted')).includeUserAgentShadowDOM, true);
  // A PDF never comes as a stream.
  assert.deepEqual(prepare('Page.printToPDF', { landscape: true, transferMode: 'ReturnAsStream' }, ctx('scripted')), { landscape: true });
  // File chooser events are for a scripted agent on this Mac only.
  assert.deepEqual(prepare('Page.enable', { enableFileChooserOpenedEvent: true }, ctx('read_only')), {});
  assert.deepEqual(prepare('Page.enable', { enableFileChooserOpenedEvent: true }, ctx('scripted', { remote: true })), {});
  // Parameters that aren't an object are no parameters.
  assert.deepEqual(prepare('Page.enable', null, ctx('scripted')), {});
  assert.deepEqual(prepare('Page.enable', ['x'], ctx('scripted')), {});
  assert.deepEqual(prepare('Page.enable', 'x', ctx('scripted')), {});
});

test('bringing a page to the front is answered as done and never sent: the window is the user\'s', () => {
  assert.equal(answeredHere('Page.bringToFront'), true);
  for (const m of ['Page.navigate', 'Page.bringToFrontX', 'Target.activateTarget', '', undefined, 7]) assert.equal(answeredHere(m), false, String(m));
  // If it were ever passed on by mistake, the check stops it.
  for (const mode of AGENT_MODES) no('Page.bringToFront', ctx(mode));
});

test('treating a page as the one in front is the engine\'s to switch on: an agent\'s request is answered as done, and it can never switch it off', () => {
  assert.equal(answeredHere('Emulation.setFocusEmulationEnabled'), true);
  for (const m of ['Emulation.setFocusEmulationEnabledX', 'Emulation.setEmulatedMedia', 'emulation.setFocusEmulationEnabled']) assert.equal(answeredHere(m), false, m);
  // Not even a scripted agent's reaches the page.
  for (const mode of AGENT_MODES) no('Emulation.setFocusEmulationEnabled', ctx(mode));
});

test("keeping a file field's chooser off the screen is the engine's to switch on: an agent's request is answered as done, and it can never ask for the panel back", () => {
  assert.equal(answeredHere('Page.setInterceptFileChooserDialog'), true);
  for (const m of ['Page.setInterceptFileChooserDialogX', 'Page.setInterceptFileChooser', 'page.setInterceptFileChooserDialog', 'DOM.setFileInputFiles']) assert.equal(answeredHere(m), false, m);
  // Not even a scripted agent's reaches the page, from this Mac or from another machine.
  for (const mode of AGENT_MODES) {
    no('Page.setInterceptFileChooserDialog', ctx(mode));
    no('Page.setInterceptFileChooserDialog', ctx(mode, { remote: true }));
  }
  // Naming the files is what stays: for an agent on this Mac that was lent the page with scripts.
  ok('DOM.setFileInputFiles', ctx('scripted'));
  no('DOM.setFileInputFiles', ctx('interactive'));
  no('DOM.setFileInputFiles', ctx('scripted', { remote: true }), /another machine/);
});

test('something that isn\'t a method name is refused before anything looks at it', () => {
  for (const m of [undefined, null, 7, {}, '', 'Page', 'page.enable', 'Page.', '.enable', 'Page.enable.x', 'Page enable', 'Page.enable\n', `Page.${'x'.repeat(200)}`, '__proto__.x', 'constructor.prototype']) {
    const r = check(m, ctx('scripted'));
    assert.ok(r, String(m));
    assert.equal(r.code, -32601);
  }
});

test('only a page\'s own frames and workers, at web addresses, are shown under it', () => {
  assert.equal(childTargetAllowed('iframe', 'https://login.example.com/frame'), true);
  assert.equal(childTargetAllowed('iframe', 'about:blank'), true);
  assert.equal(childTargetAllowed('iframe', 'about:srcdoc'), true);
  assert.equal(childTargetAllowed('iframe', ''), true);
  assert.equal(childTargetAllowed('worker', 'https://example.com/w.js'), true);
  assert.equal(childTargetAllowed('worker', 'blob:https://example.com/5b1c'), true);
  // Shared with pages that weren't lent.
  assert.equal(childTargetAllowed('service_worker', 'https://example.com/sw.js'), false);
  assert.equal(childTargetAllowed('shared_worker', 'https://example.com/w.js'), false);
  // Never another page, the browser, or anything unknown.
  for (const type of ['page', 'tab', 'browser', 'background_page', 'webview', 'other', 'auction_worklet', '', undefined, 7]) assert.equal(childTargetAllowed(type, 'https://example.com/'), false, String(type));
  // An extension's page inside the page (a password manager's menu) is not the page's own.
  for (const url of ['chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline/menu.html', 'chrome://settings', 'devtools://devtools/x', 'file:///etc/passwd', 'chrome-untrusted://x', 'blob:chrome-extension://abc/1', 'javascript:alert(1)', undefined, 7]) {
    assert.equal(childTargetAllowed('iframe', url), false, String(url));
  }
});

test('the activity log takes what changes a page and leaves what only looks', () => {
  for (const m of ['Input.dispatchMouseEvent', 'Input.insertText', 'Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry', 'Runtime.evaluate', 'Runtime.callFunctionOn', 'DOM.setAttributeValue', 'DOM.setFileInputFiles', 'DOM.focus', 'DOM.removeNode', 'Emulation.setUserAgentOverride', 'Page.addScriptToEvaluateOnNewDocument', 'Network.setExtraHTTPHeaders', 'CSS.setStyleTexts']) {
    assert.equal(changesPage(m), true, m);
  }
  for (const m of ['Page.captureScreenshot', 'Page.enable', 'DOM.getDocument', 'DOM.describeNode', 'DOM.querySelector', 'DOM.getBoxModel', 'DOM.resolveNode', 'Accessibility.getFullAXTree', 'Runtime.enable', 'Runtime.getProperties', 'Network.enable', 'CSS.getComputedStyleForNode', 'Target.setAutoAttach']) {
    assert.equal(changesPage(m), false, m);
  }
});

test('only the events a mode could have switched on are passed along', () => {
  for (const mode of ['read_only', 'interactive'] as const) {
    for (const m of ['Page.frameNavigated', 'Page.lifecycleEvent', 'Page.screencastFrame', 'Page.javascriptDialogOpening', 'Accessibility.loadComplete', 'Inspector.detached']) assert.equal(eventAllowed(m, mode), true, m);
    for (const m of ['Network.requestWillBeSent', 'Network.requestWillBeSentExtraInfo', 'Runtime.consoleAPICalled', 'Runtime.bindingCalled', 'DOM.characterDataModified', 'DOM.setChildNodes', 'Log.entryAdded', 'Fetch.requestPaused', 'Storage.cacheStorageContentUpdated', 'Debugger.paused', 'Target.attachedToTarget']) {
      assert.equal(eventAllowed(m, mode), false, m);
    }
  }
  for (const m of ['Page.frameNavigated', 'Network.requestWillBeSent', 'Runtime.consoleAPICalled', 'DOM.setChildNodes', 'Log.entryAdded', 'CSS.styleSheetAdded', 'Input.dragIntercepted']) assert.equal(eventAllowed(m, 'scripted'), true, m);
  for (const m of ['Fetch.requestPaused', 'Fetch.authRequired', 'Storage.indexedDBContentUpdated', 'Debugger.paused', 'ServiceWorker.workerVersionUpdated', 'Target.targetCreated', 'Browser.downloadWillBegin', 'Audits.issueAdded', 'WebAuthn.credentialAdded', '', 'nonsense', undefined]) {
    assert.equal(eventAllowed(m, 'scripted'), false, String(m));
  }
});

/* ---------- redaction ---------- */

const SECRETS = ['sid=s3cr3t', 'Bearer abc.def', 'h0st-only', 'hunter2', 'user=dan&password=hunter2'];
const holds = (value: unknown, text: string): boolean => JSON.stringify(value).includes(text);

function networkEvents(): [string, Record<string, unknown>][] {
  return [
    [
      'Network.requestWillBeSent',
      {
        requestId: '1',
        documentURL: 'https://app.example.com/',
        request: {
          url: 'https://app.example.com/api',
          method: 'POST',
          headers: { Cookie: 'sid=s3cr3t', Authorization: 'Bearer abc.def', 'X-Api-Key': 'h0st-only', Accept: '*/*' },
          postData: 'user=dan&password=hunter2',
          postDataEntries: [{ bytes: 'dXNlcj1kYW4=' }],
          hasPostData: true,
        },
        redirectResponse: { url: 'https://app.example.com/old', headers: { 'Set-Cookie': 'sid=s3cr3t; HttpOnly' }, requestHeaders: { cookie: 'sid=s3cr3t' }, headersText: 'HTTP/1.1 302\r\nSet-Cookie: sid=s3cr3t', requestHeadersText: 'GET / HTTP/1.1\r\nCookie: sid=s3cr3t' },
      },
    ],
    ['Network.requestWillBeSentExtraInfo', { requestId: '1', associatedCookies: [{ cookie: { name: 'sid', value: 's3cr3t', httpOnly: true }, blockedReasons: [] }], headers: { cookie: 'sid=s3cr3t', 'proxy-authorization': 'Bearer abc.def', ':path': '/api' } }],
    ['Network.responseReceived', { requestId: '1', response: { url: 'https://app.example.com/api', status: 200, headers: { 'set-cookie': 'sid=s3cr3t; HttpOnly', 'content-type': 'text/html' }, requestHeaders: { Cookie: 'sid=s3cr3t' }, headersText: 'HTTP/1.1 200\r\nSet-Cookie: sid=s3cr3t', requestHeadersText: 'Cookie: sid=s3cr3t' } }],
    ['Network.responseReceivedExtraInfo', { requestId: '1', blockedCookies: [{ cookieLine: 'sid=s3cr3t', blockedReasons: ['x'] }], exemptedCookies: [{ cookieLine: 'sid=s3cr3t' }], headers: { 'Set-Cookie': 'sid=s3cr3t' }, headersText: 'Set-Cookie: sid=s3cr3t', statusCode: 200 }],
    // A WebSocket's handshake carries the session too, one level further down.
    ['Network.webSocketWillSendHandshakeRequest', { requestId: '2', request: { headers: { Cookie: 'sid=s3cr3t', Upgrade: 'websocket' } } }],
    ['Network.webSocketHandshakeResponseReceived', { requestId: '2', response: { status: 101, headers: { 'Set-Cookie': 'sid=s3cr3t' }, requestHeaders: { Cookie: 'sid=s3cr3t', Authorization: 'Bearer abc.def' }, headersText: 'Set-Cookie: sid=s3cr3t', requestHeadersText: 'Cookie: sid=s3cr3t' } }],
    ['Network.webSocketFrameSent', { requestId: '2', response: { opcode: 1, mask: true, payloadData: 'hunter2' } }],
  ];
}

test('network events never carry the session: cookies, authorization, raw header text', () => {
  for (const [method, params] of networkEvents()) {
    const before = JSON.stringify(params);
    const out = redactEvent(method, params, 'scripted');
    for (const secret of ['sid=s3cr3t', 'Bearer abc.def']) assert.equal(holds(out, secret), false, `${method} kept ${secret}`);
    // The event the caller holds is never changed.
    assert.equal(JSON.stringify(params), before);
  }
  const sent = redactEvent('Network.requestWillBeSent', networkEvents()[0]![1], 'scripted') as { request: { headers: Record<string, string>; postData: string; method: string } };
  assert.equal(sent.request.headers.Cookie, REDACTED);
  assert.equal(sent.request.headers.Authorization, REDACTED);
  // A scripted agent runs as the page, so it sees the page's other headers and what the page
  // sends, less what reads as a secret in an address or a form.
  assert.equal(sent.request.headers.Accept, '*/*');
  assert.equal(sent.request.headers['X-Api-Key'], 'h0st-only');
  assert.equal(sent.request.postData, `user=dan&password=${REDACTED_URL}`);
  assert.equal(sent.request.method, 'POST');
  const extra = redactEvent('Network.requestWillBeSentExtraInfo', networkEvents()[1]![1], 'scripted') as { associatedCookies: unknown[]; headers: Record<string, string> };
  assert.deepEqual(extra.associatedCookies, []);
  assert.equal(extra.headers[':path'], '/api');
  const got = redactEvent('Network.responseReceivedExtraInfo', networkEvents()[3]![1], 'scripted') as { blockedCookies: unknown[]; exemptedCookies: unknown[]; headersText: string; statusCode: number };
  assert.deepEqual(got.blockedCookies, []);
  assert.deepEqual(got.exemptedCookies, []);
  assert.equal(got.headersText, REDACTED);
  assert.equal(got.statusCode, 200);
});

test('an agent without scripts would get no header at all, and nothing a request or a socket carried', () => {
  for (const mode of ['read_only', 'interactive'] as const) {
    for (const [method, params] of networkEvents()) {
      const out = redactEvent(method, params, mode);
      for (const secret of SECRETS) assert.equal(holds(out, secret), false, `${method} kept ${secret} (${mode})`);
    }
    const sent = redactEvent('Network.requestWillBeSent', networkEvents()[0]![1], mode) as { request: Record<string, unknown> };
    assert.deepEqual(sent.request.headers, {});
    assert.equal('postData' in sent.request, false);
    assert.equal('postDataEntries' in sent.request, false);
    assert.equal(sent.request.hasPostData, true);
    assert.equal(sent.request.url, 'https://app.example.com/api');
  }
});

test('secrets in addresses are removed from everything an agent is told about where a page is', () => {
  const cases: [string, string][] = [
    ['https://app.example.com/cb?code=AUTHCODE&state=xyz', `https://app.example.com/cb?code=${REDACTED_URL}&state=xyz`],
    ['https://app.example.com/cb#access_token=AT&id_token=IT&token_type=bearer', `https://app.example.com/cb#access_token=${REDACTED_URL}&id_token=${REDACTED_URL}&token_type=bearer`],
    ['https://app.example.com/cb?state=1&refresh_token=RT', `https://app.example.com/cb?state=1&refresh_token=${REDACTED_URL}`],
    ['https://sp.example.com/acs?SAMLResponse=PHNhbWw%2B&RelayState=home', `https://sp.example.com/acs?SAMLResponse=${REDACTED_URL}&RelayState=home`],
    ['https://x.blob.core.windows.net/c/f.pdf?sv=2024&sig=SIGNATURE%3D', `https://x.blob.core.windows.net/c/f.pdf?sv=2024&sig=${REDACTED_URL}`],
    ['https://s3.amazonaws.com/b/k?X-Amz-Credential=AKIA&X-Amz-Signature=abcd', `https://s3.amazonaws.com/b/k?X-Amz-Credential=${REDACTED_URL}&X-Amz-Signature=${REDACTED_URL}`],
    ['https://cas.example.com/app?ticket=ST-1-abc', `https://cas.example.com/app?ticket=${REDACTED_URL}`],
    ['https://app.example.com/a;jsessionid=ABC123?x=1', `https://app.example.com/a;jsessionid=${REDACTED_URL}?x=1`],
    ['https://app.example.com/?CODE=upper', `https://app.example.com/?CODE=${REDACTED_URL}`],
    // As it is written inside markup.
    ['<a href="/cb?state=1&amp;code=AUTHCODE">go</a>', `<a href="/cb?state=1&amp;code=${REDACTED_URL}">go</a>`],
    // Nothing to remove.
    ['https://app.example.com/search?q=barcode&decode=1&encoder=x', 'https://app.example.com/search?q=barcode&decode=1&encoder=x'],
    ['https://app.example.com/?codex=1', 'https://app.example.com/?codex=1'],
  ];
  for (const [from, to] of cases) {
    assert.equal(redactText(from), to);
    assert.equal(redactUrlSecrets(from), to);
  }
  // Inside an event, at any depth, in every mode.
  for (const mode of AGENT_MODES) {
    const nav = redactEvent('Page.frameNavigated', { frame: { id: 'F', url: 'https://app.example.com/cb?code=AUTHCODE', urlFragment: '#id_token=IT', childFrames: [{ url: 'https://app.example.com/x?token=T' }] } }, mode);
    for (const secret of ['AUTHCODE', '=IT', '=T"']) assert.equal(holds(nav, secret), false, `${secret} (${mode})`);
    assert.equal((nav as { frame: { id: string } }).frame.id, 'F');
  }
  // A value with nothing in it comes back as the same object, unread twice.
  const clean = { frame: { url: 'https://app.example.com/' } };
  assert.equal(redactUrlSecrets(clean), clean);
  assert.equal(redactUrlSecrets(null), null);
  assert.equal(redactUrlSecrets(undefined), undefined);
  assert.equal(redactUrlSecrets(7), 7);
});

test('redacting JSON text never breaks it', () => {
  const tricky = { a: 'x?code=a"b', b: 'y?token=a\\b&z=1', c: ['?sig=é\n', '#access_token=\t'], d: { 'k?code=1': '?code=</script>' } };
  const out = JSON.parse(redactText(JSON.stringify(tricky))) as typeof tricky;
  assert.equal(out.a, `x?code=${REDACTED_URL}"b`);
  assert.equal(out.b, `y?token=${REDACTED_URL}\\b&z=1`);
  assert.deepEqual(Object.keys(out), ['a', 'b', 'c', 'd']);
});

test('results: where a page is gets cleaned for every agent; what a scripted agent computed is its own', () => {
  const history = { currentIndex: 1, entries: [{ id: 1, url: 'https://app.example.com/cb?code=AUTHCODE', title: 'Signing in' }, { id: 2, url: 'https://app.example.com/home', title: 'Home' }] };
  for (const mode of AGENT_MODES) {
    assert.equal(holds(redactResult('Page.getNavigationHistory', history, mode), 'AUTHCODE'), false, mode);
    assert.equal(holds(redactResult('Page.getFrameTree', { frameTree: { frame: { url: 'https://a.example.com/?token=T0K' } } }, mode), 'T0K'), false, mode);
    assert.equal(holds(redactResult('Target.getTargetInfo', { targetInfo: { url: 'https://a.example.com/#access_token=AT0' } }, mode), 'AT0'), false, mode);
  }
  const computed = { result: { type: 'string', value: 'https://app.example.com/cb?code=AUTHCODE' } };
  assert.equal(redactResult('Runtime.evaluate', computed, 'scripted'), computed);
  // The smaller modes can't evaluate; whatever they are told has its addresses cleaned.
  const tree = { nodes: [{ role: { value: 'link' }, properties: [{ name: 'url', value: { value: 'https://app.example.com/dl?sig=S1G' } }] }] };
  assert.equal(holds(redactResult('Accessibility.getFullAXTree', tree, 'interactive'), 'S1G'), false);
  assert.equal(holds(redactResult('Accessibility.getFullAXTree', tree, 'read_only'), 'S1G'), false);
  // Pictures are passed through unread.
  const shot = { data: 'iVBORw0KGgo' };
  for (const mode of AGENT_MODES) assert.equal(redactResult('Page.captureScreenshot', shot, mode), shot);
  const frame = { data: 'iVBORw0KGgo', metadata: {}, sessionId: 1 };
  assert.equal(redactEvent('Page.screencastFrame', frame, 'read_only'), frame);
});

test('a tab\'s history from before it was lent isn\'t read by an agent held to a list of sites', () => {
  const history = {
    currentIndex: 2,
    entries: [
      { id: 10, url: 'https://tickets.other.example/t/4411', userTypedURL: 'https://tickets.other.example/', title: 'Ticket 4411: Contoso VPN', transitionType: 'typed' },
      { id: 11, url: 'https://login.microsoftonline.com/common', userTypedURL: 'https://login.microsoftonline.com/common', title: 'Sign in', transitionType: 'link' },
      { id: 12, url: 'https://admin.microsoft.com/home', userTypedURL: 'https://admin.microsoft.com/home', title: 'Admin', transitionType: 'link' },
    ],
  };
  const masked = maskHistory(history, ['microsoft.com', 'login.microsoftonline.com']);
  assert.equal(masked.currentIndex, 2);
  assert.equal(masked.entries.length, 3);
  assert.deepEqual(masked.entries[0], { id: 10, url: 'about:blank', userTypedURL: 'about:blank', title: '', transitionType: 'typed' });
  assert.deepEqual(masked.entries[1], history.entries[1]);
  assert.deepEqual(masked.entries[2], history.entries[2]);
  assert.equal(holds(masked, 'tickets.other.example'), false);
  assert.equal(holds(masked, 'Contoso VPN'), false);
  // Without a list there is nothing to hold it to.
  assert.equal(maskHistory(history, null), history);
  // Anything else passes through.
  assert.equal(maskHistory(null, ['example.com']), null);
  assert.deepEqual(maskHistory({ entries: 'x' }, ['example.com']), { entries: 'x' });
});
