// Chrome's webNavigation API for extensions, which Electron doesn't have (proven in spike S1).
//
// 1Password registers for onBeforeNavigate, onCommitted, onDOMContentLoaded and
// onCreatedNavigationTarget at startup, and calls getAllFrames. Without these events it fills logins
// and handles passkeys, which both happen within one page, but never offers to save a new login:
// that needs the navigation that follows a sign-in form.
//
// This turns a tab's Electron navigation events into Chrome-shaped webNavigation events. IDs follow
// Chrome, and Electron's extension messaging uses the same ones:
//   tabId          the tab's webContents id (sender.tab.id in content-script messages)
//   frameId        0 for the main frame, otherwise the frame tree node id (sender.frameId)
//   parentFrameId  -1 for the main frame
// No Electron import here, so it can be tested with fakes: pass fromId (webFrameMain.fromId).


// The parts of Electron's WebFrameMain and WebContents this needs, so it can be tested with fakes.
export type FrameLike = {
  parent: FrameLike | null;
  frameTreeNodeId: number;
  processId: number;
  url: string;
  detached?: boolean;
  isDestroyed?: () => boolean;
  framesInSubtree?: FrameLike[];
};
export type TabLike = { id: number; mainFrame: FrameLike; on(event: string, listener: (...args: any[]) => void): unknown };
export type NavDetails = Record<string, unknown> & { tabId: number };
export type Emit = (event: string, details: NavDetails) => void;
export type FrameSummary = ReturnType<typeof frameSummary>;

const frameIdOf = (frame: FrameLike): number => (frame.parent ? frame.frameTreeNodeId : 0);

export function frameIds(frame: FrameLike) {
  return {
    frameId: frameIdOf(frame),
    parentFrameId: frame.parent ? frameIdOf(frame.parent) : -1,
    processId: frame.processId,
    frameType: frame.parent ? 'sub_frame' : 'outermost_frame',
    documentLifecycle: 'active',
  };
}

/** What getFrame and getAllFrames return for a frame. */
export function frameSummary(frame: FrameLike) {
  return { ...frameIds(frame), url: frame.url, errorOccurred: false };
}

const withoutHash = (url: string | undefined): string => String(url || '').split('#')[0]!;

function alive(frame: FrameLike | null | undefined): frame is FrameLike {
  try {
    return frame != null && !frame.detached && !(typeof frame.isDestroyed === 'function' && frame.isDestroyed());
  } catch {
    return false;
  }
}

/**
 * Wire one tab. emit(event, details) receives Chrome's event name (e.g. 'onCommitted') and details.
 * typedNext() says whether the next main-frame commit came from the address bar.
 * Returns getFrame(details) and getAllFrames(details), answering as Chrome would.
 */
export function wireWebNavigation(
  wc: TabLike,
  { emit, fromId, now = Date.now, typedNext = () => false }: { emit: Emit; fromId: (processId: number, routingId: number) => FrameLike | null | undefined; now?: () => number; typedNext?: () => boolean },
) {
  const tabId = wc.id;
  const committedUrl = new Map<number, string>(); // frame tree node id → last committed URL
  const redirected = new Set<number>(); // frame tree node ids whose current navigation was redirected
  const frameAt = (processId: number, routingId: number): FrameLike | null => {
    try {
      const f = fromId(processId, routingId);
      return alive(f) ? f : null;
    } catch {
      return null;
    }
  };
  const send = (event: string, frame: FrameLike | null, extra: Record<string, unknown>): void => {
    if (alive(frame)) emit(event, { tabId, ...frameIds(frame), timeStamp: now(), ...extra });
  };

  wc.on('did-start-navigation', (details: { isSameDocument?: boolean; frame?: FrameLike; url: string }) => {
    if (!details || details.isSameDocument || !details.frame) return;
    redirected.delete(details.frame.frameTreeNodeId);
    // Chrome sends processId -1 here: the document's process isn't decided yet.
    send('onBeforeNavigate', details.frame, { url: details.url, processId: -1 });
  });
  wc.on('did-redirect-navigation', (details: { isSameDocument?: boolean; frame?: FrameLike }) => {
    if (details && details.frame && !details.isSameDocument) redirected.add(details.frame.frameTreeNodeId);
  });
  wc.on('did-frame-navigate', (_event: unknown, url: string, _code: number, _status: string, isMainFrame: boolean, processId: number, routingId: number) => {
    const frame = frameAt(processId, routingId);
    if (!frame) return;
    const transitionQualifiers: string[] = redirected.delete(frame.frameTreeNodeId) ? ['server_redirect'] : [];
    let transitionType = isMainFrame ? 'link' : 'auto_subframe';
    if (isMainFrame && typedNext()) {
      transitionType = 'typed';
      transitionQualifiers.push('from_address_bar');
    }
    committedUrl.set(frame.frameTreeNodeId, url);
    send('onCommitted', frame, { url, transitionType, transitionQualifiers });
  });
  wc.on('did-navigate-in-page', (_event: unknown, url: string, _isMainFrame: boolean, processId: number, routingId: number) => {
    const frame = frameAt(processId, routingId);
    if (!frame) return;
    const before = committedUrl.get(frame.frameTreeNodeId);
    committedUrl.set(frame.frameTreeNodeId, url);
    const event = before && withoutHash(before) === withoutHash(url) ? 'onReferenceFragmentUpdated' : 'onHistoryStateUpdated';
    send(event, frame, { url, transitionType: 'link', transitionQualifiers: [] });
  });
  // Electron reports DOMContentLoaded for the main frame only; a subframe's comes with its load.
  wc.on('dom-ready', () => send('onDOMContentLoaded', wc.mainFrame, { url: wc.mainFrame.url }));
  wc.on('did-frame-finish-load', (_event: unknown, isMainFrame: boolean, processId: number, routingId: number) => {
    const frame = frameAt(processId, routingId);
    if (!frame) return;
    if (!isMainFrame) send('onDOMContentLoaded', frame, { url: frame.url });
    send('onCompleted', frame, { url: frame.url });
  });
  wc.on('did-fail-load', (_event: unknown, _code: number, description: string, url: string, _isMainFrame: boolean, processId: number, routingId: number) => {
    send('onErrorOccurred', frameAt(processId, routingId), { url, error: `net::${description}` });
  });

  const frames = (): FrameLike[] => {
    try {
      return (wc.mainFrame.framesInSubtree ?? []).filter(alive);
    } catch {
      return [];
    }
  };
  return {
    getAllFrames: (d: { tabId?: number } | null | undefined): FrameSummary[] | null => (d && d.tabId === tabId ? frames().map(frameSummary) : null),
    getFrame: (d: { tabId?: number; frameId?: number } | null | undefined): FrameSummary | null => {
      if (!d || d.tabId !== tabId) return null;
      const f = frames().find((x) => frameIdOf(x) === d.frameId);
      return f ? frameSummary(f) : null;
    },
  };
}

