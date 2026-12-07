// What an agent may send to a page over the debugging protocol (CDP), and what comes back to it.
//
// The bridge enforces this for every command, whoever sent it and however it arrived (the scoped
// CDP endpoint, an MCP tool, this Mac or another machine). Nothing here is a request to behave.
//
// The aim: an agent can act *as* a lent page's session, and can never take the session away. So
// it gets no cookies (the HttpOnly ones a page's own scripts can't read either), no request
// interception, no browser-wide command, no way to another tab, and nothing that changes what
// the window shows or outlives the lending (a virtual passkey, a changed download folder).
//
// Every mode is a list of what is allowed. The protocol grows with each Chromium, and a list of
// what's refused would miss what's new; a list of what's allowed can only be too strict.
//
//   read_only    the surface of the page: what you would see on the screen. Pictures of it, the
//                accessibility tree, where things are. Nothing under the surface: not the markup
//                (inline scripts and hidden fields carry tokens, and a password field's own
//                markup holds what was typed into it), not the network, not the console.
//   interactive  the surface, and input and navigation. Still no scripts, so what the page keeps
//                in web storage stays in the page.
//   scripted     what Playwright and its kin need. Its scripts run as the page, so it can read
//                whatever the page's own scripts can. The domains that only ever concern one page
//                are allowed whole; Page, Network and Emulation, where the protocol keeps
//                browser-wide powers, are allowed method by method.
//
// Grown from spike S3 (spikes/s3-warp/src/policy.js), which refused by name and let the rest
// through for a local agent, and which let the two smaller modes read the markup.
//
// Pure: no Electron, no Node.

import { siteAllowed } from './sites.ts';
import type { AgentMode } from './types.ts';

export const USER_IN_CONTROL = 'USER_IN_CONTROL';
export const USER_IN_CONTROL_MESSAGE = `Bulkhead: ${USER_IN_CONTROL}. The user has taken control of this tab. The agent can watch, but can't act until it's handed back.`;

export type Controller = 'user' | 'agent';

// What a command is checked against: the lending's mode, who is driving the page right now, and
// whether the agent is on another machine.
export type PolicyContext = { mode: AgentMode; controller: Controller; remote: boolean };

export type Refusal = { code: number; message: string };

// CDP's own error code for a server error, which is what clients expect a refusal to be.
const REFUSED = -32000;

// Refused to every agent in every mode, with a reason the agent can pass on. The lists of what
// is allowed would refuse these anyway; they are named so the answer says why.
const NEVER: readonly (readonly [RegExp, string])[] = [
  [/^Network\.(getAllCookies|getCookies|setCookie|setCookies|deleteCookies|clearBrowserCookies|clearBrowserCache|setCookieControls)$/, 'reading or changing cookies'],
  [/^Page\.(getCookies|deleteCookie)$/, 'reading or changing cookies'],
  [/^Storage\./, 'reading or changing cookies and site data'],
  [/^Network\.loadNetworkResource$/, "loading other sites with the session's credentials"],
  [/^Network\.(setRequestInterception|continueInterceptedRequest|getResponseBodyForInterception|takeResponseBodyForInterceptionAsStream)$/, 'intercepting requests (request headers carry the session)'],
  [/^Fetch\./, 'intercepting requests (request headers carry the session)'],
  [/^Page\.setDownloadBehavior$/, 'changing where downloads go'],
  [/^Page\.(close|crash)$/, "closing the user's tab; hand it back instead"],
  [/^Page\.setWebLifecycleState$/, "freezing a tab, which is the browser's own to decide"],
  [/^(Browser|SystemInfo|Tethering|Tracing|Extensions|Cast|HeadlessExperimental|Memory)\./, 'browser-wide commands'],
  [/^Target\.(?!setAutoAttach$|getTargetInfo$)/, 'reaching other tabs'],
  [/^(ServiceWorker|BackgroundService)\./, "the space's service workers, which other pages share"],
  [/^(WebAuthn|FedCm)\./, 'standing in for a passkey, a security key or a sign-in prompt'],
  [/^Page\.setSPCTransactionMode$/, 'standing in for a payment confirmation'],
  [/^Security\./, "the browser's certificate checks"],
  [/^Input\.setIgnoreInputEvents$/, "switching off the user's own input"],
  [/^(IO|FileSystem)\./, 'reading streams and files through the browser'],
];

// Read-only: the surface. Screenshots and screencasts, the accessibility tree, the frames and
// their addresses, and where a thing is on the page.
const LOOK: readonly RegExp[] = [
  /^Page\.(enable|disable|getFrameTree|getLayoutMetrics|getNavigationHistory|setLifecycleEventsEnabled|captureScreenshot|startScreencast|stopScreencast|screencastFrameAck)$/,
  /^Accessibility\.(enable|disable|getFullAXTree|getPartialAXTree|getChildAXNodes|getRootAXNode|queryAXTree|getAXNodeAndAncestors)$/,
  /^DOM\.(getBoxModel|getContentQuads|getNodeForLocation|getFrameOwner)$/,
  /^Inspector\.(enable|disable)$/,
  /^Runtime\.runIfWaitingForDebugger$/,
  /^Target\.(setAutoAttach|getTargetInfo)$/,
];

// Interactive: also input, and navigation (which the bridge holds to the allowed sites).
const INTERACT: readonly RegExp[] = [
  /^Input\.(dispatchMouseEvent|dispatchKeyEvent|insertText|dispatchTouchEvent|synthesizeScrollGesture|synthesizeTapGesture|synthesizePinchGesture|imeSetComposition)$/,
  /^Page\.(navigate|reload|navigateToHistoryEntry|stopLoading|handleJavaScriptDialog)$/,
  /^DOM\.(focus|scrollIntoViewIfNeeded)$/,
];

// Scripted. These domains only ever concern the one page, so they are allowed whole (less what
// is refused by name).
const SCRIPT_DOMAINS: ReadonlySet<string> = new Set(['DOM', 'DOMSnapshot', 'Accessibility', 'CSS', 'Input', 'Runtime', 'Log', 'Console', 'Performance']);
// These are where the protocol keeps powers over more than the page, so they are allowed by name.
const SCRIPT: readonly RegExp[] = [
  /^Page\.(getResourceTree|getResourceContent|searchInResource|addScriptToEvaluateOnNewDocument|removeScriptToEvaluateOnNewDocument|addScriptToEvaluateOnLoad|removeScriptToEvaluateOnLoad|createIsolatedWorld|setDocumentContent|setBypassCSP|printToPDF|captureSnapshot|getAppManifest|getInstallabilityErrors|getManifestIcons|getAppId|getPermissionsPolicyState|getOriginTrials|setFontFamilies|setFontSizes|setAdBlockingEnabled|setDeviceMetricsOverride|clearDeviceMetricsOverride|setTouchEmulationEnabled|setGeolocationOverride|clearGeolocationOverride|setDeviceOrientationOverride|clearDeviceOrientationOverride)$/,
  /^Network\.(enable|disable|getResponseBody|getRequestPostData|setCacheDisabled|setBypassServiceWorker|emulateNetworkConditions|setExtraHTTPHeaders|setUserAgentOverride|setAcceptedEncodings|clearAcceptedEncodingsOverride|getCertificate|searchInResponseBody|setAttachDebugStack|setBlockedURLs)$/,
  /^Emulation\.(canEmulate|setDeviceMetricsOverride|clearDeviceMetricsOverride|setUserAgentOverride|setGeolocationOverride|clearGeolocationOverride|setTimezoneOverride|setLocaleOverride|setEmulatedMedia|setEmulatedVisionDeficiency|setTouchEmulationEnabled|setEmitTouchEventsForMouse|setScriptExecutionDisabled|setDefaultBackgroundColorOverride|setCPUThrottlingRate|setIdleOverride|clearIdleOverride|setScrollbarsHidden|setDocumentCookieDisabled|setAutoDarkModeOverride|setAutomationOverride|setHardwareConcurrencyOverride|setPageScaleFactor|resetPageScaleFactor|setDisabledImageTypes)$/,
];

// What would put this Mac's files into a page. An agent on this Mac can read those files anyway;
// an agent on another machine must not be able to pull them across.
const REMOTE_NEVER = /^(DOM\.(setFileInputFiles|getFileInfo)|Input\.(dispatchDragEvent|setInterceptDrags))$/;

// While the user has taken control, an agent may still look. A scripted agent may also evaluate,
// but only where the evaluation changes nothing (see `prepare`). Everything else is acting.
const WATCH_SCRIPTS = /^Runtime\.(evaluate|callFunctionOn|getProperties|releaseObject|releaseObjectGroup|globalLexicalScopeNames)$/;

// What goes in the activity log: every command that can change the page.
const CHANGES_PAGE: readonly RegExp[] = [
  /^Input\./,
  /^Page\.(navigate|reload|navigateToHistoryEntry|stopLoading|handleJavaScriptDialog|setDocumentContent|addScriptToEvaluateOnNewDocument|addScriptToEvaluateOnLoad|setBypassCSP|printToPDF|captureSnapshot)$/,
  /^DOM\.(?!enable$|disable$|get|describe|query|request|perform|discard|resolve|collect|pushNode)/,
  /^Runtime\.(evaluate|callFunctionOn|runScript|compileScript|addBinding)$/,
  /^Emulation\./,
  /^Network\.(setExtraHTTPHeaders|setUserAgentOverride|setBlockedURLs|emulateNetworkConditions|setCacheDisabled|setBypassServiceWorker)$/,
  /^CSS\.(set|add|create|forcePseudoState)/,
];

const MODE_LIMIT: Record<Exclude<AgentMode, 'scripted'>, string> = {
  read_only: 'this is lent read-only: the agent can look, but not act or run scripts',
  interactive: 'this is lent as interactive: the agent can look, click, type and navigate, but not run scripts',
};

const named = (list: readonly (readonly [RegExp, string])[], method: string): string | null => {
  for (const [re, why] of list) if (re.test(method)) return why;
  return null;
};
const listed = (list: readonly RegExp[], method: string): boolean => list.some((re) => re.test(method));
const domainOf = (method: string): string => method.slice(0, method.indexOf('.'));

const METHOD_RE = /^[A-Z][A-Za-z0-9]{1,40}\.[a-zA-Z][a-zA-Z0-9]{0,80}$/;

function allowedIn(mode: AgentMode, method: string): boolean {
  if (listed(LOOK, method)) return true;
  if (mode === 'read_only') return false;
  if (listed(INTERACT, method)) return true;
  if (mode === 'interactive') return false;
  return listed(SCRIPT, method) || SCRIPT_DOMAINS.has(domainOf(method));
}

// Null when the command may go to the page; otherwise the error to answer with.
export function check(method: unknown, ctx: PolicyContext): Refusal | null {
  if (typeof method !== 'string' || !METHOD_RE.test(method)) return { code: -32601, message: "Bulkhead: that isn't a command." };
  const never = named(NEVER, method);
  if (never) return { code: REFUSED, message: `Bulkhead: ${method} isn't available to agents (${never}).` };
  if (ctx.remote && REMOTE_NEVER.test(method)) return { code: REFUSED, message: `Bulkhead: ${method} isn't available to agents on another machine (it would send files from this Mac).` };
  if (!allowedIn(ctx.mode, method)) {
    if (ctx.mode !== 'scripted' && allowedIn('scripted', method)) return { code: REFUSED, message: `Bulkhead: ${method} isn't available (${MODE_LIMIT[ctx.mode]}).` };
    return { code: REFUSED, message: `Bulkhead: ${method} isn't available to agents.` };
  }
  if (ctx.controller === 'user' && !listed(LOOK, method)) return { code: REFUSED, message: USER_IN_CONTROL_MESSAGE };
  return null;
}

// The clipboard is this Mac's, not the page's. On a Mac the editing commands that ride on a key
// event are the only way a key press copies or pastes, so an agent on another machine gets the
// rest of them and not these.
const CLIPBOARD_COMMAND = /copy|cut|paste|yank|pboard|pasteboard|findstring/i;

// Which targets under a page an agent may be attached to: the page's own frames and workers.
// Never a service worker or a shared worker, which other pages share.
export const CHILD_TARGET_TYPES: readonly string[] = ['iframe', 'worker'];

// The parameters a permitted command is sent with. Mostly as given; a few are tightened, so that
// a parameter can't carry what the command itself wouldn't be allowed to do.
export function prepare(method: string, params: unknown, ctx: PolicyContext): Record<string, unknown> {
  const p: Record<string, unknown> = params && typeof params === 'object' && !Array.isArray(params) ? { ...(params as Record<string, unknown>) } : {};
  const scripts = ctx.mode === 'scripted';
  switch (method) {
    case 'Runtime.evaluate':
    case 'Runtime.callFunctionOn':
      // While the user is in control, an evaluation runs only if it has no side effects: V8
      // itself stops one that would change anything, so "watching" can't click a button from a
      // script. Such a check can't see past an await, so nothing may be awaited.
      if (ctx.controller === 'user') {
        p.throwOnSideEffect = true;
        p.userGesture = false;
        p.awaitPromise = false;
        delete p.replMode;
      }
      break;
    case 'Page.reload':
      // A reload can carry a script to run in the new page.
      if (!scripts) delete p.scriptToEvaluateOnLoad;
      break;
    case 'Page.enable':
      if (!scripts || ctx.remote) delete p.enableFileChooserOpenedEvent;
      break;
    case 'Page.printToPDF':
      // The document comes back in the reply, never as a stream (streams are refused).
      delete p.transferMode;
      break;
    case 'DOM.getNodeForLocation':
      // Not into the browser's own parts of a field, where a password field keeps its text.
      if (!scripts) p.includeUserAgentShadowDOM = false;
      break;
    case 'Input.dispatchKeyEvent':
      if (ctx.remote && Array.isArray(p.commands)) p.commands = p.commands.filter((c) => typeof c === 'string' && !CLIPBOARD_COMMAND.test(c));
      break;
    case 'Target.setAutoAttach':
      // Sessions for the page's own frames and workers only, and always as flat sessions, which
      // is the one shape the bridge tracks.
      p.flatten = true;
      p.filter = [...CHILD_TARGET_TYPES.map((type) => ({ type, exclude: false })), { exclude: true }];
      break;
    case 'Target.getTargetInfo':
      // Only ever about the target the session is for.
      delete p.targetId;
      break;
  }
  return p;
}

// Whether a target found under a lent page may be shown to the agent: a frame or a worker of
// the page, at a web address. A page that an extension puts inside the page (a password
// manager's menu) is not the page's own, and never is.
export function childTargetAllowed(type: unknown, url: unknown): boolean {
  if (typeof type !== 'string' || !CHILD_TARGET_TYPES.includes(type)) return false;
  if (typeof url !== 'string') return false;
  // A frame is attached before it has gone anywhere; it is looked at again when it has.
  if (url === '') return true;
  return /^(https?:|about:|blob:https?:|data:)/i.test(url);
}

// Commands the bridge answers as done without sending them. Puppeteer brings a page to the front
// before every screenshot, and Playwright asks for every page to be treated as the one in front
// (focus emulation). What the window shows is the user's to choose, and a lent page is kept
// drawing, and told it has the focus, wherever it is: the engine switches that on itself, and
// an agent must not be able to switch it off. So there is nothing to do and no reason to fail.
// The same goes for a file field's chooser: Puppeteer and Playwright ask for it to be kept off
// the screen and handed to them instead, the engine does exactly that for every page an agent
// drives, and an agent that asked for the panel back must not get it.
// `check` still refuses these: one that is ever sent on by mistake stops there.
const NO_OP = /^(Page\.(bringToFront|setInterceptFileChooserDialog)|Emulation\.setFocusEmulationEnabled)$/;

export function answeredHere(method: unknown): boolean {
  return typeof method === 'string' && NO_OP.test(method);
}

// Whether a command belongs in the activity log.
export function changesPage(method: string): boolean {
  return listed(CHANGES_PAGE, method);
}

// Events an agent may be sent: those of the domains its mode could have switched on. Nothing
// else should ever arrive, since nothing else can be switched on; this is the second check.
const SURFACE_EVENTS: ReadonlySet<string> = new Set(['Page', 'Accessibility', 'Inspector']);
const SCRIPT_EVENTS: ReadonlySet<string> = new Set(['Page', 'Accessibility', 'Inspector', 'DOM', 'DOMSnapshot', 'CSS', 'Runtime', 'Log', 'Console', 'Performance', 'Network', 'Emulation', 'Input']);

export function eventAllowed(method: unknown, mode: AgentMode): boolean {
  if (typeof method !== 'string' || !METHOD_RE.test(method)) return false;
  return (mode === 'scripted' ? SCRIPT_EVENTS : SURFACE_EVENTS).has(domainOf(method));
}

/* ---------- what comes back ---------- */

export const REDACTED = '(redacted by Bulkhead)';
export const REDACTED_URL = 'REDACTED-BY-BULKHEAD';

const SECRET_HEADER = /^(cookie|set-cookie|authorization|proxy-authorization)$/i;
const HEADERS = new Set(['headers', 'requestHeaders', 'responseHeaders']);
const COOKIE_LISTS = new Set(['associatedCookies', 'blockedCookies', 'exemptedCookies']);
const HEADER_TEXT = new Set(['headersText', 'requestHeadersText']);
// What a request or a socket carried, which is where sign-in forms and tokens travel.
const BODIES = new Set(['postData', 'postDataEntries']);

// Secrets that ride in addresses: OAuth codes and tokens (in the query or the fragment), SAML
// responses, single sign-on tickets, session ids, signed storage URLs.
const URL_SECRET =
  /([?&#;](?:access_token|id_token|refresh_token|code|code_verifier|device_code|client_secret|client_assertion|assertion|SAMLResponse|SAMLRequest|token|auth_token|sso_token|ticket|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|password|passwd|pwd|jsessionid|session_id|sessionid|phpsessid|api_key|apikey)=)[^&#;?"'<>\s\\]+/gi;

// A string with the secrets in its addresses removed. Safe on JSON text as well as on a plain
// address: a secret's value never runs past a quote or a backslash, and what replaces it needs
// no escaping.
export function redactText(text: string): string {
  return text.replace(URL_SECRET, `$1${REDACTED_URL}`);
}

// A string, or anything that holds strings, with the secrets in its addresses removed.
export function redactUrlSecrets<T>(value: T): T {
  if (value == null) return value;
  if (typeof value === 'string') return redactText(value) as T;
  if (typeof value !== 'object') return value;
  const json = JSON.stringify(value);
  const clean = redactText(json);
  return clean === json ? value : (JSON.parse(clean) as T);
}

// A network event with the session taken out, wherever in it the session rides: the Cookie,
// Set-Cookie and Authorization headers, the raw header text, and the cookie lists Chromium
// attaches. `strict` is for an agent that may not run scripts: every header goes, and what
// requests and sockets carried.
function scrub(value: unknown, strict: boolean, depth: number): unknown {
  if (depth > 16) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v, strict, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_HEADER.test(k)) out[k] = REDACTED;
    else if (COOKIE_LISTS.has(k)) out[k] = [];
    else if (HEADER_TEXT.has(k)) out[k] = REDACTED;
    else if (strict && HEADERS.has(k)) out[k] = {};
    else if (strict && BODIES.has(k)) continue;
    else if (strict && k === 'payloadData') out[k] = REDACTED;
    else out[k] = scrub(v, strict, depth + 1);
  }
  return out;
}

// Events that are pictures: nothing in them to redact, and far too big to search.
const BINARY_EVENT = /^Page\.screencastFrame$/;
// Results that are pictures or documents, likewise.
const BINARY_RESULT = /^Page\.(captureScreenshot|printToPDF|captureSnapshot)$/;
// Results that say where a page is, rather than what a script computed.
const WHERE_RESULT = /^(Target\.|Page\.(getFrameTree|getResourceTree|getNavigationHistory|navigate)$)/;

// An event from a page, as an agent may see it.
export function redactEvent(method: string, params: unknown, mode: AgentMode): unknown {
  if (!params || typeof params !== 'object' || BINARY_EVENT.test(method)) return params;
  const safe = /^(Network|Fetch)\./.test(method) ? scrub(params, mode !== 'scripted', 0) : params;
  return redactUrlSecrets(safe);
}

// A command's result, as an agent may see it. An agent that may not run scripts gets the secrets
// in addresses removed from everything; a scripted one could read them from the page, so for it
// only the answers that say where a page is are cleaned, and what its own scripts computed comes
// back as it was.
export function redactResult(method: string, result: unknown, mode: AgentMode): unknown {
  if (BINARY_RESULT.test(method)) return result;
  if (mode !== 'scripted' || WHERE_RESULT.test(method)) return redactUrlSecrets(result);
  return result;
}

// A tab's history as an agent held to a list of sites may see it. A lent tab keeps its history,
// and what the user looked at before lending it isn't the agent's to read: entries elsewhere keep
// their place (so the numbering holds) and lose their address and title.
export function maskHistory<T>(result: T, sites: readonly string[] | null): T {
  if (!sites || !result || typeof result !== 'object') return result;
  const entries = (result as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return result;
  return {
    ...result,
    entries: entries.map((e: unknown) => {
      if (!e || typeof e !== 'object') return e;
      const url = (e as { url?: unknown }).url;
      if (typeof url === 'string' && siteAllowed(sites, url)) return e;
      return { ...e, url: 'about:blank', userTypedURL: 'about:blank', title: '' };
    }),
  };
}
