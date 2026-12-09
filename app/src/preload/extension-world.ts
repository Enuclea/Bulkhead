// @ts-nocheck
// Functions that run inside an extension's own JavaScript world (its service worker or one of its
// pages), not in the preload's. contextBridge.executeInMainWorld sends each one over as source
// text, so a function here can use nothing from outside its own body: no imports, no helpers, no
// closures. That is also why this file isn't type-checked: it describes another world's globals.
// Ported from spike S1 (spikes/s1-1password/src/nm-preload.js), where each part was proven against
// the real 1Password extension.

// chrome.* namespaces Electron doesn't provide but extensions (1Password first of all) touch at
// startup: contextMenus, notifications, downloads, webNavigation, windows, commands, privacy.
//   Real:      webNavigation (events and frame lookups) and windows.onFocusChanged, both fed by the
//              main process. 1Password follows the app's lock and offers to save logins through them.
//   Stand-ins: the rest. Their events never fire and their methods return harmless defaults. Each
//              one reports its first use, so the log says which APIs an extension leans on.
// Runs in the extension's own world (serialized by executeInMainWorld: no closures from here).
export function installApiShims() {
  const nm = globalThis.__bulkheadNativeMessaging;
  const c = globalThis.chrome;
  if (!nm || !c) return { stubbed: [] };
  // Recent Chromium also exposes `browser` in extensions, as a separate object from `chrome`.
  const roots = [c, globalThis.browser].filter((r, i, a) => r && typeof r === 'object' && a.indexOf(r) === i);
  const seen = new Set();
  // Implemented for real below (window focus, windows.create, tabs.create/update/remove,
  // runtime.openOptionsPage, webNavigation): not reported as stand-ins.
  const real = (api) =>
    api.startsWith('webNavigation.') ||
    api === 'windows.onFocusChanged.addListener' ||
    api === 'windows.create' ||
    api === 'windows.get' ||
    api === 'windows.getCurrent' ||
    api === 'windows.getLastFocused' ||
    api === 'windows.getAll';
  const report = (api) => {
    if (seen.has(api) || real(api)) return;
    seen.add(api);
    try {
      nm.diag({ kind: 'stub-call', api });
    } catch {}
  };
  const makeEvent = (name) => {
    const ls = [];
    return {
      addListener(f) {
        report(`${name}.addListener`);
        if (typeof f === 'function') ls.push(f);
      },
      removeListener(f) {
        const i = ls.indexOf(f);
        if (i >= 0) ls.splice(i, 1);
      },
      hasListener: (f) => ls.includes(f),
      hasListeners: () => ls.length > 0,
      _dispatch(...args) {
        for (const f of ls.slice()) {
          try {
            f(...args);
          } catch (e) {
            console.error(e);
          }
        }
      },
    };
  };
  // Chrome API methods take an optional trailing callback, otherwise return a promise.
  const method = (api, value, sync = false) =>
    function (...args) {
      report(api);
      const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      const v = typeof value === 'function' ? value(...args) : value;
      if (sync) {
        if (cb) setTimeout(() => cb());
        return v;
      }
      if (cb) {
        setTimeout(() => cb(v));
        return undefined;
      }
      return Promise.resolve(v);
    };
  const WINDOW = { id: 1, focused: true, top: 0, left: 0, width: 1280, height: 800, incognito: false, type: 'normal', state: 'normal', alwaysOnTop: false };
  let menuSeq = 0;
  const specs = {
    contextMenus: {
      methods: { create: [(p) => (p && p.id) || `m${++menuSeq}`, true], update: [undefined], remove: [undefined], removeAll: [undefined] },
      events: ['onClicked'],
      props: { ACTION_MENU_TOP_LEVEL_LIMIT: 6 },
    },
    notifications: {
      methods: { create: [(id) => (typeof id === 'string' ? id : `n${Date.now()}`)], update: [false], clear: [false], getAll: [{}], getPermissionLevel: ['granted'] },
      events: ['onClicked', 'onClosed', 'onButtonClicked', 'onShowSettings', 'onPermissionLevelChanged'],
    },
    downloads: {
      methods: { download: [0], search: [[]], cancel: [undefined], erase: [[]], open: [undefined], show: [undefined], showDefaultFolder: [undefined], setUiOptions: [undefined] },
      events: ['onCreated', 'onChanged', 'onErased', 'onDeterminingFilename'],
    },
    webNavigation: {
      methods: { getFrame: [null], getAllFrames: [[]] },
      events: ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onErrorOccurred', 'onCreatedNavigationTarget', 'onReferenceFragmentUpdated', 'onTabReplaced', 'onHistoryStateUpdated'],
    },
    windows: {
      methods: { get: [WINDOW], getCurrent: [WINDOW], getLastFocused: [WINDOW], getAll: [[WINDOW]], create: [WINDOW], update: [WINDOW], remove: [undefined] },
      events: ['onCreated', 'onRemoved', 'onFocusChanged', 'onBoundsChanged'],
      props: { WINDOW_ID_NONE: -1, WINDOW_ID_CURRENT: -2 },
    },
    commands: { methods: { getAll: [[]] }, events: ['onCommand'] },
  };
  const build = (name, spec) => {
    const ns = { ...(spec.props || {}) };
    for (const [m, [value, sync]] of Object.entries(spec.methods || {})) ns[m] = method(`${name}.${m}`, value, sync);
    for (const e of spec.events || []) ns[e] = makeEvent(`${name}.${e}`);
    return ns;
  };
  // chrome.privacy.<group>.<setting> are ChromeSetting objects; cover any setting name.
  const setting = (path) => ({
    get: method(`${path}.get`, { value: true, levelOfControl: 'controllable_by_this_extension' }),
    set: method(`${path}.set`, undefined),
    clear: method(`${path}.clear`, undefined),
    onChange: makeEvent(`${path}.onChange`),
  });
  const group = (g) =>
    new Proxy({}, { get: (t, k) => (typeof k === 'string' ? (t[k] ||= setting(`privacy.${g}.${k}`)) : undefined) });
  const namespaces = { ...Object.fromEntries(Object.entries(specs).map(([n, s]) => [n, () => build(n, s)])), privacy: () => ({ services: group('services'), network: group('network'), websites: group('websites') }) };

  const stubbed = [];
  for (const [name, make] of Object.entries(namespaces)) {
    let shared = null;
    for (const root of roots) {
      if (root[name] !== undefined) continue;
      try {
        Object.defineProperty(root, name, { value: (shared ||= make()), configurable: true, enumerable: true, writable: true });
        if (!stubbed.includes(name)) stubbed.push(name);
      } catch {}
    }
  }
  // Helper: invoke a main-process extension query with Chrome callback / Promise + lastError semantics.
  const runtimes = roots.map((r) => r.runtime).filter((r, i, a) => r && typeof r === 'object' && a.indexOf(r) === i);
  const withLastError = (message, fn) => {
    if (!message) return fn();
    const restore = [];
    for (const r of runtimes) {
      const prior = Object.getOwnPropertyDescriptor(r, 'lastError');
      try {
        Object.defineProperty(r, 'lastError', { configurable: true, enumerable: true, get: () => ({ message }) });
        restore.push([r, prior]);
      } catch {}
    }
    try {
      fn();
    } finally {
      for (const [r, prior] of restore) {
        try {
          if (prior) Object.defineProperty(r, 'lastError', prior);
          else delete r.lastError;
        } catch {}
      }
    }
  };
  const queryCall = (what, args, extract, callback) => {
    const p = nm.query(what, args).then(
      (r) => (r && 'value' in r ? r.value : null),
      (e) => ({ error: String((e && e.message) || e) }),
    );
    if (typeof callback === 'function') {
      p.then((v) => {
        if (v && typeof v === 'object' && v.error) withLastError(String(v.error), () => callback(undefined));
        else callback(extract(v));
      });
      return undefined;
    }
    return p.then((v) => {
      if (v && typeof v === 'object' && v.error) throw new Error(String(v.error));
      return extract(v);
    });
  };
  const defineFn = (obj, prop, fn) => {
    try {
      Object.defineProperty(obj, prop, { value: fn, configurable: true, writable: true, enumerable: true });
    } catch {
      try {
        obj[prop] = fn;
      } catch {}
    }
  };

  // windows.onFocusChanged and windows.create are real, not inert: the main process reports when
  // the browser window gains or loses focus, and windows.create({ url }) opens a real tab in this
  // space's partition instead of silently discarding the URL.
  const windowsNs = c.windows;
  if (stubbed.includes('windows') && windowsNs) {
    if (nm.query) {
      windowsNs.create = function (createData, callback) {
        let data = createData;
        let cb = callback;
        if (typeof data === 'function') {
          cb = data;
          data = {};
        }
        return queryCall('windows-create', data || {}, (v) => (v && v.window) || WINDOW, cb);
      };
    }
    if (windowsNs.onFocusChanged && windowsNs.onFocusChanged._dispatch) {
      nm.onEvent((evt) => {
        if (evt && evt.type === 'window-focus') {
          WINDOW.focused = evt.windowId !== -1;
          windowsNs.onFocusChanged._dispatch(evt.windowId);
        }
      });
    }
  }
  // chrome.runtime.openOptionsPage: Electron exposes the method but always rejects because it has
  // no built-in tab strip. Route it through the space's host so Options opens as a real tab.
  if (nm.query) {
    const openOptionsPage = function (callback) {
      return queryCall('runtime-openOptionsPage', {}, () => undefined, callback);
    };
    for (const r of runtimes) defineFn(r, 'openOptionsPage', openOptionsPage);

    // chrome.tabs.create / remove / update: Electron 45 omits tabs.create and tabs.remove, which
    // prevents 1Password and other extensions from opening Settings or auxiliary pages.
    const tabsCreate = function (createProperties, callback) {
      let props = createProperties;
      let cb = callback;
      if (typeof props === 'function') {
        cb = props;
        props = {};
      }
      return queryCall('tabs-create', props || {}, (v) => (v && v.tab) || null, cb);
    };
    const tabsRemove = function (tabIds, callback) {
      return queryCall('tabs-remove', { tabIds }, () => undefined, callback);
    };
    for (const root of roots) {
      const tabs = root.tabs;
      if (!tabs || typeof tabs !== 'object') continue;
      if (typeof tabs.create !== 'function') defineFn(tabs, 'create', tabsCreate);
      if (typeof tabs.remove !== 'function') defineFn(tabs, 'remove', tabsRemove);
      const origUpdate = typeof tabs.update === 'function' ? tabs.update : null;
      const tabsUpdate = function (tabId, updateProperties, callback) {
        let tid = tabId;
        let props = updateProperties;
        let cb = callback;
        if (typeof tid === 'object' && tid !== null) {
          cb = props;
          props = tid;
          tid = undefined;
        }
        if (props && (props.url !== undefined || props.active !== undefined) && typeof tid === 'number') {
          return queryCall('tabs-update', { tabId: tid, url: props.url, active: props.active }, (v) => (v && v.tab) || null, cb);
        }
        if (origUpdate) return origUpdate.apply(this, arguments);
        if (typeof cb === 'function') {
          setTimeout(() => cb(undefined));
          return undefined;
        }
        return Promise.resolve(undefined);
      };
      defineFn(tabs, 'update', tabsUpdate);
    }
  }
  // webNavigation is real too: the main process turns the tab's navigations into Chrome's events
  // (engine-electron/extensions/web-navigation.ts) and answers getFrame / getAllFrames. 1Password needs the navigation
  // after a sign-in form to offer to save the login.
  const webNav = c.webNavigation;
  if (stubbed.includes('webNavigation') && webNav && nm.query) {
    const ask = (what) =>
      function (details, callback) {
        const p = nm.query(what, details).then(
          (r) => (r && 'value' in r ? r.value : null),
          () => null,
        );
        if (typeof callback === 'function') {
          p.then((v) => callback(v));
          return undefined;
        }
        return p;
      };
    webNav.getFrame = ask('webnav-getFrame');
    webNav.getAllFrames = ask('webnav-getAllFrames');
    nm.onEvent((evt) => {
      const ev = evt && evt.type === 'webnav' ? webNav[evt.event] : null;
      if (ev && ev._dispatch) ev._dispatch(evt.details);
    });
  }
  return { stubbed };
}

// Electron implements chrome.action but has no toolbar to show it in. Forward the icon, badge and
// title the extension sets, so the shell can draw the toolbar button. 1Password changes its icon
// when it locks and unlocks, and that is how each space's lock state is known.
// Runs in the extension's own world (serialized by executeInMainWorld: no closures from here).
export function installActionHooks() {
  const nm = globalThis.__bulkheadNativeMessaging;
  if (!nm) return { hooked: 0 };
  const roots = [globalThis.chrome, globalThis.browser].filter((r, i, a) => r && typeof r === 'object' && a.indexOf(r) === i);
  const send = (entry) => {
    try {
      nm.diag({ kind: 'action', ...entry });
    } catch {}
  };
  const isImage = (v) => v && typeof v === 'object' && typeof v.width === 'number' && v.data;
  const largest = (v) => {
    if (!v || typeof v !== 'object' || isImage(v)) return v;
    const sizes = Object.keys(v).map(Number).filter((n) => !Number.isNaN(n)).sort((a, b) => b - a);
    return sizes.length ? v[sizes[0]] : undefined;
  };
  const toPng = async (img) => {
    const canvas = new OffscreenCanvas(img.width, img.height);
    canvas.getContext('2d').putImageData(img, 0, 0);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return `data:image/png;base64,${btoa(bin)}`;
  };
  const report = {
    setIcon: async (d) => {
      const tabId = d && d.tabId;
      const img = largest(d && d.imageData);
      if (isImage(img)) return send({ op: 'icon', tabId, png: await toPng(img) });
      const p = largest(d && d.path);
      if (typeof p === 'string') send({ op: 'icon', tabId, path: p });
    },
    setBadgeText: (d) => send({ op: 'badge', tabId: d && d.tabId, text: d && d.text != null ? String(d.text) : '' }),
    setBadgeBackgroundColor: (d) => {
      const c = d && d.color;
      const color = Array.isArray(c) ? `rgba(${c.slice(0, 3).join(',')},${(c.length > 3 ? c[3] : 255) / 255})` : typeof c === 'string' ? c : '';
      send({ op: 'badgeColor', tabId: d && d.tabId, color });
    },
    setTitle: (d) => send({ op: 'title', tabId: d && d.tabId, title: d && d.title != null ? String(d.title) : '' }),
  };
  const done = [];
  let hooked = 0;
  for (const root of roots) {
    const action = root.action;
    if (!action || typeof action !== 'object' || done.includes(action)) continue;
    done.push(action);
    for (const [name, fn] of Object.entries(report)) {
      const original = action[name];
      const wrapped = function (...args) {
        try {
          Promise.resolve(fn(args[0])).catch(() => {});
        } catch {}
        if (typeof original === 'function') return original.apply(this, args);
        const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
        if (cb) {
          setTimeout(cb);
          return undefined;
        }
        return Promise.resolve();
      };
      try {
        Object.defineProperty(action, name, { value: wrapped, configurable: true, writable: true, enumerable: true });
        hooked += 1;
      } catch {}
    }
  }
  return { hooked };
}

// Runs in the extension's own world (serialized by executeInMainWorld: no closures from here).
export function installNativeMessagingPolyfill() {
  const nm = globalThis.__bulkheadNativeMessaging;
  const c = globalThis.chrome;
  if (!nm) return { installed: false, reason: 'bridge-missing' };
  if (!c || !c.runtime) return { installed: false, reason: 'no-chrome-runtime' };
  const rt = c.runtime;
  const b = globalThis.browser;
  const runtimes = [rt, b && b.runtime].filter((r, i, a) => r && typeof r === 'object' && a.indexOf(r) === i);
  const had = {
    connectNative: typeof rt.connectNative,
    sendNativeMessage: typeof rt.sendNativeMessage,
    browserNamespace: b === undefined ? 'absent' : b === c ? 'same object as chrome' : 'separate object',
  };
  const ports = new Map();
  let seq = 0;

  const makeEvent = () => {
    const ls = [];
    return {
      addListener(f) {
        if (typeof f === 'function' && !ls.includes(f)) ls.push(f);
      },
      removeListener(f) {
        const i = ls.indexOf(f);
        if (i >= 0) ls.splice(i, 1);
      },
      hasListener(f) {
        return ls.includes(f);
      },
      hasListeners() {
        return ls.length > 0;
      },
      _dispatch(...args) {
        for (const f of ls.slice()) {
          try {
            f(...args);
          } catch (e) {
            console.error(e);
          }
        }
      },
    };
  };

  // Chrome exposes errors through chrome.runtime.lastError only while the callback runs.
  const withLastError = (message, fn) => {
    if (!message) return fn();
    const restore = [];
    for (const r of runtimes) {
      const prior = Object.getOwnPropertyDescriptor(r, 'lastError');
      try {
        Object.defineProperty(r, 'lastError', { configurable: true, enumerable: true, get: () => ({ message }) });
        restore.push([r, prior]);
      } catch {}
    }
    try {
      fn();
    } finally {
      for (const [r, prior] of restore) {
        try {
          if (prior) Object.defineProperty(r, 'lastError', prior);
          else delete r.lastError;
        } catch {}
      }
    }
  };

  const toJson = (m) => JSON.parse(JSON.stringify(m === undefined ? null : m));

  nm.onEvent((evt) => {
    const port = ports.get(evt.portId);
    if (!port) return;
    if (evt.type === 'message') {
      port.onMessage._dispatch(evt.message, port);
    } else if (evt.type === 'disconnect') {
      ports.delete(evt.portId);
      port._state = 'closed';
      withLastError(evt.error, () => port.onDisconnect._dispatch(port));
    }
  });

  function connectNative(application) {
    const portId = `n${++seq}`;
    const queue = [];
    const port = {
      name: '',
      _state: 'connecting',
      onMessage: makeEvent(),
      onDisconnect: makeEvent(),
      postMessage(message) {
        if (port._state === 'closed') throw new Error('Attempting to use a disconnected port object');
        const m = toJson(message);
        if (port._state === 'open') nm.post(portId, m);
        else queue.push(m);
      },
      disconnect() {
        if (port._state === 'closed') return;
        const wasOpen = port._state === 'open';
        port._state = 'closed';
        ports.delete(portId);
        if (wasOpen) nm.disconnect(portId); // otherwise closed when the connect completes
      },
    };
    ports.set(portId, port);
    Promise.resolve(nm.connect(portId, String(application))).then(
      (r) => {
        if (port._state === 'closed') {
          // The extension disconnected while we were still connecting: close the host now.
          if (r && r.ok) nm.disconnect(portId);
          return;
        }
        if (r && r.ok === false) {
          // The host couldn't be used (not found, forbidden, …): disconnect with Chrome's error.
          ports.delete(portId);
          port._state = 'closed';
          withLastError(r.error || 'Error when communicating with the native messaging host.', () => port.onDisconnect._dispatch(port));
          return;
        }
        port._state = 'open';
        for (const m of queue.splice(0)) nm.post(portId, m);
      },
      (e) => {
        if (port._state === 'closed') return;
        ports.delete(portId);
        port._state = 'closed';
        withLastError(String((e && e.message) || e), () => port.onDisconnect._dispatch(port));
      },
    );
    return port;
  }

  function sendNativeMessage(application, message, callback) {
    const p = Promise.resolve(nm.sendOnce(String(application), toJson(message)));
    if (typeof callback === 'function') {
      p.then(
        (r) => (r && r.error ? withLastError(r.error, () => callback()) : callback(r && r.response)),
        (e) => withLastError(String((e && e.message) || e), () => callback()),
      );
      return undefined;
    }
    return p.then((r) => {
      if (r && r.error) throw new Error(r.error);
      return r && r.response;
    });
  }

  // Electron's extension bindings expose connectNative/sendNativeMessage (from Chromium's API schema)
  // but nothing on the browser side launches a host, so they always fail. Replace them.
  const installedNow = [];
  for (const [name, fn] of [
    ['connectNative', connectNative],
    ['sendNativeMessage', sendNativeMessage],
  ]) {
    for (const r of runtimes) {
      try {
        Object.defineProperty(r, name, { value: fn, configurable: true, writable: true, enumerable: true });
      } catch {
        try {
          r[name] = fn;
        } catch {}
      }
      if (r[name] !== fn) return { installed: false, reason: `could not replace ${r === rt ? 'chrome' : 'browser'}.runtime.${name}`, had };
    }
    installedNow.push(name);
  }

  // Surface the extension's own failures (often a missing chrome.* API) to the log.
  try {
    globalThis.addEventListener('error', (e) =>
      nm.diag({ kind: 'error', message: String(e.message), file: e.filename, line: e.lineno }),
    );
    globalThis.addEventListener('unhandledrejection', (e) => {
      const r = e.reason;
      nm.diag({ kind: 'unhandledrejection', message: String((r && (r.stack || r.message)) || r).slice(0, 600) });
    });
  } catch {}

  return { installed: true, installedNow, had, namespaces: Object.keys(c).sort() };
}
