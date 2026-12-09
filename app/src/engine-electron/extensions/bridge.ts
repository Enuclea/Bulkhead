// Main-process side of native messaging for extensions. One bridge per space.
//
// Extension service workers reach it through their own IPC channel; extension pages (popup,
// options, offscreen documents) through the shared ipcMain, routed by session (see routeFrames).
// Either way the caller's origin comes from Electron (the worker's scope, the sender frame), never
// from what the extension says about itself. Ported from spike S1, where it was proven against the
// real 1Password extension.

import { EventEmitter } from 'node:events';
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, ServiceWorkerMain, Session } from 'electron';
import { ERRORS, NativeHostPort, resolveHost, type DisconnectInfo } from './native-messaging.ts';

export function extensionOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'chrome-extension:' ? `chrome-extension://${u.host}/` : null;
  } catch {
    return null;
  }
}

export type BridgeEvent = { type: string; [key: string]: unknown };

type Endpoint = {
  key: string;
  kind: 'service-worker' | 'page';
  origin: string;
  send(evt: BridgeEvent): void;
  // Chrome keeps an extension's service worker alive while a native port is open.
  keepAlive(): () => void;
};

type WorkerState = { running: boolean; queue: BridgeEvent[]; send: ((evt: BridgeEvent) => void) | null };

export type Diag = { kind: string; origin: string; context: 'service-worker' | 'page'; [key: string]: unknown };

type Log = (message: string, extra?: unknown) => void;
type AnyEvent = IpcMainEvent | IpcMainInvokeEvent;

// The parts of ServiceWorkerMain.ipc this uses.
type WorkerIpc = { handle(channel: string, fn: (event: any, ...args: any[]) => unknown): void; on(channel: string, fn: (event: any, ...args: any[]) => void): unknown };

export class NativeMessagingBridge extends EventEmitter {
  readonly stats = { opened: 0, open: 0, toHost: 0, fromHost: 0, errors: [] as { at: string; name: string; error: string }[] };
  private readonly dirs: string[];
  private readonly log: Log;
  private readonly ports = new Map<string, { host: NativeHostPort; endpoint: Endpoint }>();
  private readonly workers = new WeakSet<object>();
  private readonly workerStates = new Map<number, WorkerState>();
  private readonly workerEndpoints = new Set<Endpoint>();
  private readonly queries = new Map<string, (args: any, origin: string) => unknown | Promise<unknown>>();

  constructor({ dirs, log }: { dirs: string[]; log: Log }) {
    super();
    this.dirs = dirs;
    this.log = log;
  }

  /** Wire up an extension service worker. Safe to call repeatedly. */
  attachWorker(worker: ServiceWorkerMain): void {
    if (this.workers.has(worker)) return;
    const origin = extensionOrigin(worker.scope);
    if (!origin) return;
    this.workers.add(worker);
    // Electron drops messages sent to a worker that is still starting, so hold them until it runs.
    const state = this.workerState(worker.versionId);
    state.send = (evt) => {
      if (!worker.isDestroyed()) worker.send('nm:event', evt);
    };
    const endpoint: Endpoint = {
      key: `sw${worker.versionId}`,
      kind: 'service-worker',
      origin,
      send: (evt) => {
        if (state.running && state.send) state.send(evt);
        else state.queue.push(evt);
      },
      keepAlive: () => {
        try {
          const task = worker.startTask();
          return () => {
            try {
              task.end();
            } catch {}
          };
        } catch {
          return () => {};
        }
      },
    };
    this.workerEndpoints.add(endpoint);
    const ipc = worker.ipc as unknown as WorkerIpc;
    ipc.handle('nm:connect', (_e, portId, name) => this.connect(endpoint, String(portId), String(name)));
    ipc.handle('nm:sendOnce', (_e, name, message) => this.sendOnce(endpoint, String(name), message));
    ipc.on('nm:post', (_e, portId, message) => this.post(endpoint, String(portId), message));
    ipc.on('nm:disconnect', (_e, portId) => this.disconnect(endpoint, String(portId)));
    ipc.handle('nm:query', (_e, what, args) => this.query(String(what), args, endpoint.origin));
    ipc.handle('nm:diag', (_e, entry) => this.diag(endpoint, entry));
  }

  private workerState(versionId: number): WorkerState {
    let state = this.workerStates.get(versionId);
    if (!state) this.workerStates.set(versionId, (state = { running: false, queue: [], send: null }));
    return state;
  }

  /** Called with each service worker's running status, so held messages are delivered once it runs. */
  setWorkerStatus(versionId: number, status: string): void {
    const state = this.workerState(versionId);
    if (status === 'running') {
      state.running = true;
      while (state.queue.length && state.send) state.send(state.queue.shift()!);
    } else if (status === 'stopping' || status === 'stopped') {
      state.running = false;
      if (status === 'stopped') {
        state.queue.length = 0;
        // As in Chrome, a stopped worker's native ports close with it.
        const prefix = `sw${versionId}/`;
        for (const [key, entry] of this.ports) {
          if (!key.startsWith(prefix)) continue;
          this.ports.delete(key);
          this.stats.open -= 1;
          entry.host.disconnect();
        }
        this.emit('change');
      }
    }
  }

  /** The endpoint for a request from an extension page, or null if the sender isn't one. */
  frameEndpoint(event: AnyEvent): Endpoint | null {
    const frame = event.senderFrame;
    const origin = frame && extensionOrigin(frame.url);
    if (!frame || !origin) return null;
    return {
      key: `frame${event.sender.id}.${frame.routingId}`,
      kind: 'page',
      origin,
      send: (evt) => {
        try {
          if (!frame.isDestroyed()) frame.send('nm:event', evt);
        } catch {}
      },
      keepAlive: () => () => {},
    };
  }

  connect(endpoint: Endpoint, portId: string, name: string): { ok: true } | { ok: false; error: string } {
    const key = `${endpoint.key}/${portId}`;
    const res = resolveHost(name, endpoint.origin, this.dirs);
    if (res.error !== undefined) {
      // Returned in the reply (always delivered), not pushed: the caller fires onDisconnect itself.
      this.recordError(name, res.error);
      return { ok: false, error: res.error };
    }
    const host = new NativeHostPort({ hostPath: res.hostPath, origin: endpoint.origin });
    const release = endpoint.keepAlive();
    this.ports.set(key, { host, endpoint });
    this.stats.opened += 1;
    this.stats.open += 1;
    host.on('message', (message: unknown) => {
      this.stats.fromHost += 1;
      endpoint.send({ portId, type: 'message', message });
    });
    host.on('disconnect', (info: DisconnectInfo) => {
      if (this.ports.delete(key)) this.stats.open -= 1;
      release();
      this.recordError(name, info.error);
      endpoint.send({ portId, type: 'disconnect', error: info.error });
      this.emit('change');
    });
    host.start();
    this.log(`${name} connected from the extension's ${endpoint.kind} (host pid ${host.pid ?? '?'})`);
    this.emit('change');
    return { ok: true };
  }

  post(endpoint: Endpoint, portId: string, message: unknown): void {
    const entry = this.ports.get(`${endpoint.key}/${portId}`);
    if (!entry) return;
    this.stats.toHost += 1;
    entry.host.post(message);
  }

  disconnect(endpoint: Endpoint, portId: string): void {
    const key = `${endpoint.key}/${portId}`;
    const entry = this.ports.get(key);
    if (!entry) return;
    this.ports.delete(key);
    this.stats.open -= 1;
    entry.host.disconnect();
    this.emit('change');
  }

  /** chrome.runtime.sendNativeMessage: start the host, send one message, return its first reply. */
  sendOnce(endpoint: Endpoint, name: string, message: unknown): Promise<{ response?: unknown; error?: string }> {
    const res = resolveHost(name, endpoint.origin, this.dirs);
    if (res.error !== undefined) {
      this.recordError(name, res.error);
      return Promise.resolve({ error: res.error });
    }
    return new Promise((resolve) => {
      const host = new NativeHostPort({ hostPath: res.hostPath, origin: endpoint.origin });
      const release = endpoint.keepAlive();
      let done = false;
      const finish = (result: { response?: unknown; error?: string }): void => {
        if (done) return;
        done = true;
        release();
        resolve(result);
      };
      host.on('message', (reply: unknown) => {
        this.stats.fromHost += 1;
        finish({ response: reply });
        host.disconnect();
      });
      host.on('disconnect', (info: DisconnectInfo) => {
        this.recordError(name, info.error);
        finish({ error: info.error });
      });
      host.start();
      this.stats.toHost += 1;
      host.post(message);
    });
  }

  /** Questions from the extension that the browser answers, e.g. webNavigation.getAllFrames or tabs.create. */
  async query(what: string, args: unknown, origin = ''): Promise<{ value: unknown }> {
    const fn = this.queries.get(what);
    if (!fn) return { value: null };
    const value = await fn(args, origin);
    return { value: value ?? null };
  }

  setQuery(what: string, fn: (args: any, origin: string) => unknown | Promise<unknown>): void {
    this.queries.set(what, fn);
  }

  diag(endpoint: Endpoint, entry: unknown): true {
    if (entry && typeof entry === 'object') this.emit('diag', { ...(entry as object), origin: endpoint.origin, context: endpoint.kind } as Diag);
    return true;
  }

  /** Send a browser event (window focus, a navigation) to every extension service worker here. */
  broadcast(evt: BridgeEvent): void {
    for (const ep of this.workerEndpoints) ep.send(evt);
  }

  /** Closes everything one extension has open here: its native ports, and its workers' endpoints. */
  closeOrigin(origin: string): void {
    for (const [key, entry] of this.ports) {
      if (entry.endpoint.origin !== origin) continue;
      this.ports.delete(key);
      this.stats.open -= 1;
      entry.host.disconnect();
    }
    for (const ep of [...this.workerEndpoints]) if (ep.origin === origin) this.workerEndpoints.delete(ep);
    this.emit('change');
  }

  closeAll(): void {
    for (const { host } of this.ports.values()) host.disconnect();
    this.ports.clear();
    this.stats.open = 0;
  }

  private recordError(name: string, error: string): void {
    this.stats.errors.push({ at: new Date().toISOString(), name, error });
    if (this.stats.errors.length > 20) this.stats.errors.shift();
    this.log(`${name}: ${error}`);
  }
}

// ipcMain allows one handler per channel, and every space's extension pages use the same
// channels. Registers them once and hands each request to the bridge of the sender's session.
export function routeFrames(ipcMain: IpcMain, bridgeFor: (session: Session) => NativeMessagingBridge | undefined): void {
  const find = (event: AnyEvent) => {
    const bridge = bridgeFor(event.sender.session);
    const endpoint = bridge?.frameEndpoint(event);
    return bridge && endpoint ? { bridge, endpoint } : null;
  };
  ipcMain.handle('nm:connect', (event, portId, name) => {
    const t = find(event);
    return t ? t.bridge.connect(t.endpoint, String(portId), String(name)) : { ok: false, error: ERRORS.FAILED };
  });
  ipcMain.handle('nm:sendOnce', (event, name, message) => {
    const t = find(event);
    return t ? t.bridge.sendOnce(t.endpoint, String(name), message) : { error: ERRORS.FAILED };
  });
  ipcMain.on('nm:post', (event, portId, message) => {
    const t = find(event);
    if (t) t.bridge.post(t.endpoint, String(portId), message);
  });
  ipcMain.on('nm:disconnect', (event, portId) => {
    const t = find(event);
    if (t) t.bridge.disconnect(t.endpoint, String(portId));
  });
  ipcMain.handle('nm:query', (event, what, args) => {
    const t = find(event);
    return t ? t.bridge.query(String(what), args, t.endpoint.origin) : { value: null };
  });
  ipcMain.handle('nm:diag', (event, entry) => {
    const t = find(event);
    return t ? t.bridge.diag(t.endpoint, entry) : true;
  });
}
