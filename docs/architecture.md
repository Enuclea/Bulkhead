# Bulkhead: architecture

## The hard problem

**Strong per-space isolation and shared extensions pull against each other.** Chromium isolates identities by *profile*, and extensions are installed *into* profiles. One profile per space gives perfect isolation but a separate 1Password instance and unlock in each. One profile with many storage partitions gives shared extensions, but stock Chromium only partitions storage per tab for special cases (Chrome Apps `<webview>`, isolated web apps). Chromium engineers have called per-tab profile assignment "person-years" of work, because the profile is wired into every window.

Every engine option below is a different trade on this one problem.

## Engine options

| | **Electron shell** | **CEF, Chrome style** | **Chromium fork** | **Gecko (Firefox) fork** |
|---|---|---|---|---|
| Per-space isolation | `session.fromPartition()` per space. Complete and built in. | A request context with its own cache path per space: effectively a Chrome profile per space | Profile per space is complete, but heavy and tied to separate windows. Partition per space inside one profile is deep surgery. | Containers: native, per tab |
| Own UI (rail, app bar, companion, warp) | Full control, built with web tech | Native (Objective-C++/C++) shell or an HTML UI in its own view | Patch Chrome's UI or build a WebUI, and rebase every release | Possible (Zen, Floorp do it) |
| Chrome extensions / 1Password | Partial API, unpacked only, **no native messaging**, so no link to the 1Password desktop app | Chrome's own extension system in Chrome-style windows. Native messaging is unverified. | Full, including Web Store and native messaging. 1Password must still be set to trust the browser. | Firefox extensions. 1Password works. |
| Agent control | CDP per tab via `webContents.debugger` | CDP (remote debugging) | Full CDP | WebDriver BiDi. Weaker agent tooling. |
| Build and maintenance | Normal app build. Electron tracks Chromium stable. | Prebuilt binaries, no Chromium build. The shell is C++, and you update CEF releases yourself. | 100+ GB checkout, multi-hour builds, rebasing patches every 4-week Chrome release | Same scale as a Chromium fork |
| Weight | Chromium plus a Node runtime in the main process | Chromium, no Node | Chromium | Gecko |
| Precedent | Ferdium, Rambox, Min, early Wavebox | Spotify desktop and many embedded apps (not usually as a full browser) | Wavebox (since 2020), Arc, Brave, Vivaldi, ego lite | Zen, Floorp |

**Lighter engines that don't fit.** A native Swift shell on WebKit (`WKWebView`), or Tauri, would be the smallest app by far. Two things rule them out:
- WebKit has no CDP, so agents can't drive it with the standard tooling.
- 1Password's shared lock runs through its browser integrations, which a third-party WebKit app can't use.

That conflicts with [D2](decisions.md#d2-1password-shared-lock-is-required) and with the agent space.

### Recommendation: Electron first, behind an engine adapter, gated on a 1Password spike

- **Most of the product's value is the model and the UI:** spaces, apps, warp, the companion panel, lifecycle and config. Electron makes these cheap to build and change.
- **Electron partitions are exactly the isolation we want.** Each one is a separate network context with its own cookie jar, cache, socket pool, storage, permissions and proxy.
- **Warp is cheap in Electron.** A `WebContentsView` can be detached from one region and attached to another without reloading.
- **CDP per tab** (`webContents.debugger`) is the right primitive for a scoped agent.
- **The known ceiling is extensions.** It's the same wall that moved Wavebox from Electron to Chromium in 2020, after which 1Password X started working there. So we verified 1Password first (shipped in [v0.1.0](roadmap.md#shipped-in-v010-public-alpha-macos-apple-silicon)) and keep the domain model and UI engine-agnostic. If we move to a fork later, we replace the adapter, not the product.
- **The decisions favor it.** One person building in TypeScript ([D1](decisions.md#d1-audience-one-user-first-then-techs-maybe-source-available-later)) on one platform ([D3](decisions.md#d3-macos-only)) gets the most out of Electron's lower cost. See [D5](decisions.md#d5-engine-electron-first-confirmed-by-spike-s1a-2026-12-02).

**Switch to the fork track if** either of these happens:
- Spike S1 can't deliver 1Password's shared lock with the real extension, *and* native fill ([path B](#1password-plan)) isn't good enough day to day.
- Critical client portals break in Electron.

Gecko is set aside. Agent tooling (CDP, Playwright, ego-browser) is built around Chromium, and Chromium was the stated preference.

## System overview

```
┌──────────────────────────────── main process ────────────────────────────────┐
│                                                                              │
│  ConfigStore ──────── SpaceManager ──────── ViewManager ──────── Lifecycle   │
│   load/merge/mirror    spaces, groups,       one view per tab,    Manager    │
│   history, schema      apps, templates       regions, warp        policies   │
│        │                    │                     │                   │      │
│   MirrorSync          PartitionManager      AgentBridge           MediaHub   │
│   (url/git/folder)    ExtensionManager      CDP proxy + MCP       LinkRouter │
│                                                                   Capture    │
│                                                                              │
└──────────────▲──────────────────────────────────────────▲────────────────────┘
               │ typed IPC (schema-validated)              │ 127.0.0.1 + per-agent token, or pinned TLS
        Shell UI renderer                             Agents (Claude Code, Playwright,
        (rail, app bar, tabs, companion,               browser-use, ego-browser…)
         agent area, agent line, menus)
               │
        Web content: one WebContentsView per tab/app.
        Sandboxed, context-isolated, no Node, minimal preload.
```

| Module | Owns |
|---|---|
| **SpaceManager** | Spaces, groups, separators, apps, app groups, template placements and variables. Pure domain logic. |
| **PartitionManager** | One partition per space, its proxy, its download folder, and incognito wipe-on-close. |
| **ViewManager** | Creating views, the regions (main, companion, agent), warp and return, popups, input arbitration. |
| **LifecycleManager** | Resolving policies, freeze/sleep/close timers, protection signals, memory pressure. |
| **ExtensionManager** | The canonical extension store, and loading extensions into the right partitions. |
| **AgentBridge** | Agents and their grants, scoped CDP proxy, MCP server, the agent line, activity log. |
| **MediaHub** | Audio detection, media-session capture, transport controls, browser volume. |
| **LinkRouter** | Incoming OS links, rules, space picker, and *Open left* / *Open in space…* handoffs. |
| **Capture** | Screenshots (visible area, full page, region) and per-space output folders. |
| **ConfigStore / MirrorSync** | Schema, layered merge, version history, import/export, mirrored sources. |

## Isolation model

- **One partition per space:** `persist:space-<uuid>`. The partition name comes from the space's ID, never its display name, so renaming a space never orphans its sessions.
- **Invariant: a view's partition is fixed when the view is created and never changes.** The companion panel, warp and the agent area change *where a view is drawn*, never *whose it is*. ViewManager enforces this, and tests assert it.
- **Popups and new windows:** `setWindowOpenHandler` creates the new view in the opener's partition, owner space and region. OAuth popups (Microsoft or Google sign-in) therefore complete in the right identity, and popups from a warped view join its grant in the agent area.
- **Incognito spaces:** Electron does not run extensions in in-memory sessions. An incognito space therefore uses a *persistent* partition that is wiped (`clearStorageData` + `clearCache`) when the space closes and again at startup, so a crash can't leave data behind. History recording is off for these spaces.
- **Not isolated, on purpose:** the OS clipboard, the GPU process, the 1Password vault, and OS-level DNS/VPN (unless the space has a proxy). Downloads land on disk in per-space folders.
- **At rest:** Electron's cookie-encryption fuse is on, so cookies are encrypted with a key held in the OS keychain.

## View model and warp

```ts
type ViewRecord = {
  id: ViewId;
  ownerSpace: SpaceId;                   // identity: immutable
  partition: string;                     // derived from ownerSpace: immutable
  kind: 'tab' | 'app' | 'companion';
  appId?: AppId;
  region: 'main' | 'companion' | 'agent'; // where it's drawn: mutable
  controller: 'user' | 'agent';           // who may drive it: mutable
  lifecycle: 'awake' | 'frozen' | 'sleeping';
  grant?: GrantId;                        // set while lent to an agent
};

// What's lent, to which agent, and where it goes back to. As built (app/src/browser/agents.ts).
type Grant = {
  id: GrantId;
  agent: AgentId;
  space: SpaceId;                          // whose it is, and where it goes back to
  what:
    | { kind: 'tab'; item: ItemId }
    | { kind: 'app'; app: AppId }
    | { kind: 'group'; group: AppGroupId } // a local group or a template placement
    | { kind: 'own' };                     // the agent's own tabs, in its own space
  apps: { id: AppId; name: string; url: string }[]; // an app or group: its apps as they stood when lent (D15)
  mode: 'read_only' | 'interactive' | 'scripted';   // every grant has one (D19)
  sites: string[] | null;                  // where it may go. null: anywhere; never null for a remote agent
  remote: boolean;                         // lent to an agent on another machine
  standing: boolean;                       // stays lent until returned (D14)
  note: string;                            // what you asked of the agent
  at: number;                              // when it was lent
  usedAt: number;                          // when the agent last did anything with it
};
```

Which pages a grant holds isn't a list in the grant. Each open page (a tab, an app's page, a popup) says which grant it is in, so a page that goes back alone simply stops saying so.

**Warp** does four things:
1. creates a grant for the tab, app or app group
2. sets `region` from `main` to `agent`, `controller` from `user` to `agent`, and `grant` on each of its views
3. leaves a placeholder: in the tab strip for a tab, and a dimmed icon or group outline with the agent's mark on the app bar for an app or a group
4. adds the views' targets to that agent's CDP scope

**Return** reverses all four. The page never reloads and the session never changes. It comes in several sizes:
- **one grant:** a tab, an app or a whole group
- **one app out of a group grant:** its views leave the grant, and the rest stays lent
- ***Return All*** for one agent and space, or for one agent everywhere
- **the kill switch:** every grant of every agent, local and remote

**Return cuts access before anything else happens.** The views leave the agent's scope first. Then the proxy refuses any command for them that is still on its way, ends the agent's CDP sessions on them (the agent sees `Target.detachedFromTarget`), and drops them from `Target.getTargets`. The engine then detaches its debugger from each page, which drops anything still on its way to the page. Only then are the views moved back. An answer that arrives from a page after it went back is not passed on.

**The kill switch** is the same cut for every grant of every agent at once, and then every agent's connection is ended and every pairing code that was waiting is cancelled ([D17](decisions.md#d17-the-kill-switch-has-one-key-for-the-whole-mac)).

- **An app group's apps that aren't open** have no view yet. The agent sees them as closed entries. When it asks for one, the view is created in the app's own space, straight into the agent region, and added to the grant.
- **A popup** opened by a view in a grant joins that grant.
- **The agent area is drawn from the grants:** every agent with a connection or a grant. Under each agent are the distinct `ownerSpace`s of its grants, and under each space, its grants' items. It's always the last thing in the rail, and it isn't a rail entry in the config.

**Input arbitration.**
- While `controller = agent`, a page you are watching lies under a cover: a second, inert page (no scripts, in a partition of its own) drawn over it, which takes your clicks and keys and offers *Take control*. The page never has the keyboard. Input sent over the debugging channel doesn't pass through the cover.
- While `controller = user`, the bridge refuses the agent's input, navigation and scripts with `USER_IN_CONTROL`. The agent can still look. An agent lent the page with scripts may still evaluate, but only what changes nothing: V8 stops an evaluation that would have a side effect. So taking control is not privacy: what you type is the agent's to see ([D19](decisions.md#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies)).

How a lent page is kept live while it is out of sight, and what it may put on your screen, is under [the agent bridge](#a-lent-page-out-of-sight).

## Open left (cross-space link handoff)

This is the only path by which anything moves between identities. It is deliberately narrow: **a URL string, nothing else.**

**Triggers** (all in the main process; nothing is trusted from the page):
- the `context-menu` event on the companion view, which provides `linkURL` and gets an *Open in ⟨current space⟩* item
- `setWindowOpenHandler`, which sees the modifier-click disposition
- a companion group configured `links: left`, which redirects ordinary link activations the same way
- a drop of a link onto the tab strip

**Validation:**
- `http:` and `https:` only. `javascript:`, `data:`, `file:` and custom schemes are refused.
- No POST resubmission. If a link is really a form submission, you're asked to open its URL with GET instead.

**Creation:** `ViewManager.createView(partitionOf(targetSpace), url)` loads the URL with `httpReferrer: ''`. There is no opener relationship, and the new view takes the target space's tab lifecycle default.

**Audit:** each handoff is recorded as `(from space, to space, URL, time)` in the same log as agent actions.

**Generalized:** *Open in space…* uses the same path with a picked target. *Send to companion* uses it in reverse.

## Agent bridge

Local agents connect on localhost with a per-agent token. Remote agents connect through remote warp (below) and get the same tools: one protocol, whether the agent is on this Mac or the remote host.

**MCP on or off, and where Bulkhead listens** ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose), `app/src/core/listen.ts`). Two settings govern every way an agent connects: MCP and CDP on this Mac, and remote warp. They are *MCP On* and *MCP Listen On* in the *Agents* menu, the agent area's menu and the *Bulkhead* menu.
- **Off,** nothing listens and no agent reaches anything. No token and no pairing code is made.
- **On,** Bulkhead listens only on the networks that are ticked. *This Mac* is the listener below. *ZeroTier*, *Tailscale* and *Private LAN* are the remote-warp listeners. As it comes, this Mac and the two overlay networks are ticked, and a private LAN is not.
- **One network never stands in for another.** With this Mac on none of the ticked networks, nothing listens for other machines: not on the LAN, and not on loopback.
- **Where the settings live.** In the saved state, never in the config, and they are changed only from a menu at this Mac. The window's page has no command for them, and neither has an agent. A change is on the disk before anything listens differently. What is read back is never wider than what was written.
- **Three layers hold them.**
  1. The engine answers every command from an agent that is kept out as it would for an agent that holds nothing.
  2. The bridge ends every connection that may no longer be, as the setting changes, and refuses new ones.
  3. Each listener closes as the setting changes, and asks again for every connection and every request.
- **Neither setting takes anything away.** What is lent stays lent, and tokens and pairings stay. What is lent to an agent on another machine that can't connect comes back after the 30 seconds of [D16](decisions.md#d16-a-dropped-connection-gets-30-seconds); what is lent on this Mac waits. The window says what is still lent when MCP goes off, and what comes back within an agent's reach when it goes on.
- **An MCP tool that is under way when its conversation ends stops at the step it is on,** and its request is answered as one for a conversation that isn't there. This holds for MCP turned off, the kill switch, and a token replaced or taken away. What the tool had already sent to the page can't be called back.

**The listener for agents on this Mac** ([D21](decisions.md#d21-agents-on-this-mac-one-token-each-on-loopback-only-while-a-token-exists), `app/src/agent/local.ts`):
- `127.0.0.1:9333`, and only while some agent on this Mac has a token, MCP is on and *This Mac* is ticked. Otherwise nothing listens.
- The token (`bhl1_…`) goes in the `Authorization` header, or in the path for clients that can only be given an address: MCP at `http://127.0.0.1:9333/mcp`, CDP at `http://127.0.0.1:9333/agent/<token>`. Bulkhead keeps a salted hash of it. A log line never includes one.
- A request with an `Origin`, with a browser's fetch metadata, or naming any host but the listener's own is refused, so a web page can't use the port.
- Whatever is wrong, the answer is the same empty 404. At most 64 connections at once, and 8 for any one agent.

**Each token is one agent, and each agent reaches only its own.** The proxy and the MCP server work out scope per token: that agent's own space, plus the views in its grants. Another agent's grants are never listed, attached to or acted on, even when several agents are connected at once. Tests check this for two local agents, and for a local and a remote agent together.

There are three ways in:

1. **Scoped CDP endpoint.** Playwright's `connectOverCDP`, browser-use, agent-browser and others connect to a proxy that shows only the agent's targets.
2. **MCP server** with task-level tools: `list_tabs`, `snapshot`, `act`, `navigate`, `set_status`, `notify` (a line for the agent line), `request_user` (e.g. "please approve the MFA prompt"), `hand_back`.
3. **ego-compatible bindings (to evaluate after MVP).** We would implement the documented subset of ego lite's native API (`createTaskSpace`, `listTabs`, `snapshot`, `sendCDPMessage`, `handOffTaskSpace`, `takeOverTaskSpace`, `setAgentTaskState`) so the MIT-licensed `ego-browser` harness and its site skills could run here. See [research](research.md#ego-lite).

**Scope is enforced in the proxy, not in prompts.** The whole policy is one file, [`app/src/core/agent-policy.ts`](../app/src/core/agent-policy.ts), and every command from every agent passes through it, however it arrived (CDP or an MCP tool, from this Mac or another machine).

| What | Policy |
|---|---|
| Which pages | `Target.getTargets`, `setDiscoverTargets` and `attachToTarget` show that agent's own tabs and the pages in its grants, and nothing else. What an agent is told about the browser, and about a page as a target, is the bridge's own answer: nothing of the real browser is in it. |
| Modes | Each mode is a list of what is allowed, and whatever isn't on it is refused. *Read-only*: pictures of the page and its accessibility tree. *Interactive*: also input, navigation and answering a page's question. *Interactive + scripts*: also `DOM`, `DOMSnapshot`, `CSS`, `Runtime`, `Log`, `Console`, `Performance`, and named parts of `Page`, `Network` and `Emulation`. |
| Never, in any mode | Cookies (through `Network`, `Page` or `Storage`), `Network.loadNetworkResource`, request interception and `Fetch`, download overrides, `Page.close` and `Page.crash`, changing a page's lifecycle state, `Browser`, `SystemInfo`, `Tethering`, `Tracing`, `Extensions`, `IO` and `FileSystem`, `Target` beyond attaching to the page's own frames and workers, service workers, `WebAuthn` and `FedCm`, `Security`, `Input.setIgnoreInputEvents`. Each has its reason beside it in the file. |
| Never, from another machine | Anything that would put this Mac's files into a page (`DOM.setFileInputFiles`, drag-and-drop of files), clipboard commands in key events, opening a tab. |
| Tightened on the way | Parameters that would widen a command are removed or set: a script to run after a reload, a PDF as a stream, hit-testing into a field's own parts, auto-attach to anything but the page's own frames and workers. |
| Answered by the bridge, never sent | `Page.bringToFront`, `Emulation.setFocusEmulationEnabled`, `Page.setInterceptFileChooserDialog`. What the window shows is yours to choose, and the other two are the engine's own switches, which an agent must not be able to turn. |
| `Target.createTarget` | An agent on this Mac opens tabs in its own space. Where the space's policy allows it, and the grant isn't read-only, it can open one beside a lent page instead; that tab joins the grant. At most 24 tabs of its own and 12 in a grant. An agent on another machine can't open a tab. |
| What comes back | Cookie and authorization headers are removed from what an agent is told of requests, sign-in secrets are removed from every URL, and a page's history shows only the sites the grant allows. Events are filtered by mode as commands are. |
| What isn't the page's own | A frame an extension puts in the page, a service worker, and the scripts an extension runs in the page can't be reached, by name or by guess. An extension's frame (a password manager's menu) doesn't load in a lent page at all, and one that was already there is emptied as the page is lent, before any agent is given a channel to it. |

- **Navigation policy:** where a grant has a list of sites, it is enforced in four places (see [allowed sites](#remote-warp), below). The same code serves agents on this Mac.
- **Activity log:** every command that changes a page, every refusal, every warp and return, and every post to the agent line is recorded with the agent, the space, the page's address and the time.
  - It is `agent-activity.jsonl` in the app's data folder, readable by you only, and starts a new file at 8 MB.
  - It exports as CSV, all of it or one space's. A cell that a spreadsheet would read as a formula is written so that it isn't.
  - Where a space's policy says `record: true`, a picture of each lent page is kept as the agent works, at most one every 4 seconds, in the space's own folder under `Captures/Agents/<agent>/`.
- **The agent line:** `notify(text, view?)` and `request_user` post a pill to it, and `set_status` sets the agent's mark there and in the rail. The bridge, not the shell, makes a post safe to show:
  - plain text only, at most 80 characters, with control characters and bidirectional-override characters removed
  - drawn as the dot of the space it's about, then the agent's name, then the text. The space comes from `view`, which must be in that agent's scope; without one, the pill has no dot and opens the agent's own view. The agent can't set its name or colour from the bridge.
  - at most one post every 4 seconds per agent; a faster one replaces the one waiting. The last 24 are kept for the list behind the count ([D18](decisions.md#d18-the-agent-line-sits-under-the-toolbars-icons)).
  - dismissed with ×, except a `request_user`, which stays until it's answered
  - each post recorded in the activity log
- **Credentials:** the agent never uses your vault. If it needs secrets of its own, give it a 1Password *service account* scoped to an *Agent* vault. For client systems, the normal pattern is that you sign in, then warp the tab.

Spike S3 found three things the proxy must do:
- **Use real target IDs.** Chrome guarantees that a page target's ID equals its main frame's ID, and Playwright and Puppeteer depend on that. The proxy reads each view's real DevTools target ID once, with a brief debugger attach, and never invents one.
- **Explain refusals.** Playwright retries a refused click until it times out, without saying why. So the first `USER_IN_CONTROL` refusal also arrives as a `[Bulkhead]` console warning, which Playwright and Playwright MCP pass to the agent.
- **Redact tokens in URLs.** OAuth codes and tokens (`code`, `access_token`, `id_token`, `refresh_token`), `SAMLResponse` and signed-URL `sig` parameters are removed from every URL the agent receives, in query strings and fragments.

### A lent page, out of sight

The decision is [D20](decisions.md#d20-a-lent-page-is-kept-live-out-of-sight-and-asks-nothing-of-you). What follows was measured on Electron 45.5.0 (Chromium 156), and the engine is built on it.
- **Where the page is kept.** A page in an agent's hands that you aren't watching is put in a `BaseWindow` that is never shown (`show: false`, no frame, not focusable, ignoring the mouse; hidden again if anything ever shows it; destroyed when nothing is lent).
  - A view that lies wholly outside its window is hidden by Electron: about one frame a second, and its paints never arrive.
  - A page that has just navigated starts as its window is. In a window that is covered, minimised or behind a locked screen that is hidden, so it gets no first paint, and Chromium drops input to a page until its first paint.
  - A view inside a window is drawn at the full rate (61 frames a second) even when that window is never shown.
- **Focus emulation.** While a debugging channel is open on a lent page, the engine switches on `Emulation.setFocusEmulationEnabled`. Every frame of the page, those from other sites too, then keeps drawing and taking input, and the page is told it has the focus. It lasts as long as the debugger is attached, so it is switched on for every new channel.
- **No slowing down.** `setBackgroundThrottling(false)` for as long as the page is lent, said again after every navigation. A lent page is never frozen or put to sleep.
- **Questions.** Electron hands a page's `alert`, `confirm` and leave-page question to the app through an event of its own, which isn't documented. The engine takes that over for a page only an agent is at: no box; the agent hears `Page.javascriptDialogOpening` and may answer with `Page.handleJavaScriptDialog`; no answer in 60 seconds, or nobody listening, is a no.
- **File fields.** `Page.setInterceptFileChooserDialog` is switched on while an agent drives, off while you do.
  - It only works while the protocol's Page domain is on, and switching the domain off takes it away for good. So the engine switches the domain on itself and holds it. An agent's `Page.disable` is answered as done and not sent, and the agent hears the page's events only if it asked for them.
  - It doesn't reach a file field in a frame from another site, which is a process of its own.
- **Print.** The Mac's print panel comes up on the screen even from the window that is never shown, and is modal for the whole app. Electron offers no way to refuse it. The tab preload stands in for `print()` and `document.execCommand('print')` in the page's own world and asks the engine first. Not covered: a frame made by script and never loaded, where Electron runs no preload, and a script world an agent makes for itself.
- **Everything else a page can raise** was already refused for a lent page: every permission request (camera, microphone, clipboard read, full screen, pointer lock and the rest), and the context menu from an agent's right-click. A sign-in box (HTTP authentication) is the shell's own, in your window.

### Remote warp

This lends a tab, an app or an app group to an agent on another machine.
- **Bulkhead's side** is [`app/src/agent/remote.ts`](../app/src/agent/remote.ts).
- **The helper** is [`app/src/connect/`](../app/src/connect), built into the app as one file, `bulkhead-connect.cjs`. *Save the bulkhead-connect Helper…* in the *Agents* menu writes it out, to be copied to the agent's machine. It needs Node and nothing else.
- **What the two share** (the frames on the wire, the certificates, the protocol's version) is [`app/src/link/`](../app/src/link).
- The spike design is summarized in [Remote warp](#remote-warp) above.

**What Phase 2 changed from the spike:**
- **An app or a group, not only a tab.** It's a grant with more views in it.
- **Pairing replaces the code per warp** ([D8](decisions.md#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp)). The spike's code bound one grant to one connection. A pairing code binds an agent's key to a named agent from `agents:` in the config. Later grants to that agent need no code. The name comes from the config, never from the connecting side.
- **`bulkhead-connect` carries MCP as well as CDP** over the same pinned connection. It serves both on the agent's loopback, so a remote agent gets the same tools as a local one, `notify` included. MCP commands are checked against the grant's mode, just as CDP commands are.

**The pairing code** is `bhk1_` followed by base64url JSON with four fields:
- Bulkhead's address and port
- a one-time secret (144 random bits; Bulkhead keeps only its SHA-256)
- the SHA-256 fingerprint of Bulkhead's TLS certificate

**Pairing.**
1. The helper makes its own P-256 key and a self-signed certificate. It keeps the key in a file readable only by its owner, on the agent's machine.
2. It connects, checks Bulkhead's certificate against the pin, and presents its own certificate together with the one-time secret.
3. Bulkhead records that certificate's SHA-256 against the agent's ID. The record goes in the saved state, never in the config.
4. The code is spent, and the helper keeps Bulkhead's pin.

Pairing creates no grant and opens no scope. Each agent pairs its own helper, with its own key and loopback ports. Three agents on the remote host are three pairings.

**Transport.**
- **Bulkhead's side:**
  - It listens with TLS 1.3 on port 9334, on each address this Mac has on a network that is ticked under *MCP Listen On* ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). That is one listener for each address, up to four for each network, and never all interfaces.
  - It never picks a network by itself. With this Mac on none of the ticked ones, nothing listens, and the window says which network this Mac is on that isn't ticked.
  - How a network is recognised (IPv4 only): Tailscale by an address in 100.64.0.0/10 on a tunnel interface, ZeroTier by its own interfaces (`feth…` on a Mac), and a private LAN by a private address on any other interface. A public address, a link-local one and a carrier's 100.64.0.0/10 address are never offered.
  - A pairing code names one address: ZeroTier's before Tailscale's before a LAN's. The pairing dialog lists the others.
  - Its certificate is a self-signed P-256 certificate, made once and kept in the app's data folder, readable by the maintainer only. Node can't make certificates, so a 40-line DER encoder does it, with no dependency.
- **The agent's side:** `bulkhead-connect`, one file that needs Node, runs on the agent's machine. After pairing it runs as a service (a launchd agent on a Mac).
  - Its commands: `pair <code> [--name] [--port] [--bulkhead-host] [--bulkhead-port]`, `run`, `show`, `launchd`, `forget`. What it knows is in `~/.bulkhead-connect/<name>.json`, readable by its owner only.
  - `--bulkhead-host` and `--bulkhead-port` are for a helper that reaches this Mac at another address than its code names, and for `run` when the address has changed since pairing. Who answers there is still checked against the pin.
  - It compares the server certificate's SHA-256 with the pin **before sending anything**.
  - It presents its paired certificate in the TLS handshake. The one-time secret is used only for pairing.
  - It serves MCP and a plain CDP endpoint on that machine's loopback, port 9222 unless told otherwise, behind a token of its own that it prints once. Both are empty until something is lent.
  - It tries to connect every 3 seconds. Most tries find nothing listening, which costs nothing.

  A helper is needed because Playwright's `connectOverCDP` can't pin a self-signed certificate, and agents shouldn't need changes.

**Who gets in.** The check runs in the TLS handshake, before a byte of HTTP or WebSocket is read:
- the client's certificate must match a paired agent
- that agent must hold a grant at that moment

Anything else is refused there. A paired agent with nothing lent never reaches the proxy.

**Lifecycle.**
- **The listeners** open when a pairing code is made or something is lent to a remote agent, on the networks that are ticked. They close when no code is waiting and no remote agent holds anything.
  - They also close at once when MCP is turned off, and each closes at once when its network is unticked. Whoever came in that way is disconnected, and a code that named that address is cancelled.
  - They follow this Mac's networks. Bulkhead looks again about once a second: a listener whose address has left this Mac closes, and one opens for an address that has come on a ticked network.
  - A helper that is cut off is told only that MCP keeps its agent out, or that the address it came in by is closed. The other networks this Mac is on are for the log and the window.
- **A pairing code** is single use and expires unused after 90 s by default.
- **An agent's connection** closes when its last grant ends.
- **When a grant ends:**
  - return, closing what's lent, unpairing, or the kill switch (which takes over from the spike's *Stop all remote*)
  - the agent has no connection for 30 seconds, counted from when it was lent or from when its last connection dropped ([D16](decisions.md#d16-a-dropped-connection-gets-30-seconds)). An agent that MCP keeps out has none, and the window gives that as the reason.
  - the agent leaves it unused for 10 minutes

  The view's family returns to its space.
- **A standing grant** ([D14](decisions.md#d14-scheduled-agents-hold-a-standing-grant-where-the-space-opts-in)) doesn't end by the last two, and is lent again when Bulkhead starts. While one lasts, to an agent on another machine, the listener stays open. Who gets in doesn't change.
- **Failed attempts:** each is logged with the caller's address.
  - An unknown certificate or a wrong pairing secret is a failure. Five within a minute cancel every unused pairing code and close the listener while nothing is lent.
  - A paired agent turned away for holding nothing isn't a failure: its helper is just trying too early.

**Scope.** Remote clients go through the same proxy with a scope attached.
- A remote client sees only its grant's views: the lent tab, app or group's views and the popups they open.
- Local agents never see a lent view.
- `Target.createTarget` and `closeTarget` are refused to remote clients.

**Modes** are the same three as for an agent on this Mac, from the same file, [`app/src/core/agent-policy.ts`](../app/src/core/agent-policy.ts) (see [the table above](#agent-bridge)):
- **All three are allow-lists.** Read-only allows screenshots and screencasts and the accessibility tree. Interactive adds `Input`, `Page.navigate`/`reload`/history, `DOM.focus`, scrolling and answering a page's question.
- **No `Runtime.evaluate` or `callFunctionOn` in either.** Those are what can read web storage. Nor the page's markup, its network traffic or its console.
- **Scripted, for a remote agent, is scripted without this Mac's files and clipboard.**
- **What a remote grant starts with** is the agent's `remote_mode`, or Interactive, and always a list of sites: yours, the space's, or the site of the page being lent.

**Allowed sites** are enforced in four places, so it doesn't matter who starts a navigation:
1. The proxy refuses `Page.navigate` and history navigations outside the list, with a clear message.
2. `will-frame-navigate` and `will-redirect` cancel the page's own navigations.
3. The window-open handler denies popups to other sites.
4. The session's request filter cancels other kinds of request from that view: `mainFrame`, `subFrame`, `xhr` (which includes fetch), `webSocket`, `ping`, `cspReport`, `object` and `other`.

Images, scripts, styles and fonts may still load from anywhere, so pages that use CDNs work. Sites that refresh tokens silently need their sign-in host in the list (`login.microsoftonline.com` for Microsoft 365).

**Limits.**
- **Interactive + scripts runs as the page.** It can read what page scripts can, including tokens that single-page apps keep in web storage, and those outlive the grant. The mode says so where you choose it.
- **The listener is reachable while a pairing code is unused or something is lent,** by every machine on the networks that are ticked. During pairing it's protected by the pin and a 144-bit one-time secret. After that, only a paired key gets past the handshake, and only while its agent holds a grant. On a private LAN that is everyone on the LAN, which is why it has to be ticked.
- **ZeroTier and Tailscale are recognised by rule.** The rule held on a Mac that was on both, but no second machine has connected over either ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). An overlay network that isn't recognised shows beside *Private LAN*, and nothing listens there unless that is ticked.
- **A stolen pairing key works without a new code,** but only while that agent holds a grant, and only for that grant's views, mode and sites. Unpairing ends it at once.
- **On the agent's machine, the helper's loopback ports accept local clients.** Requests with an Origin header are refused, so a web page on that machine can't use them. Any program running there as the helper's user can, which is the trust the agent already has.
- **Agents on one machine are kept apart only as well as that machine keeps them apart.** Bulkhead gives each its own key and scope, but if they run as the same macOS user, one can use another's helper port. Run them as separate users where that matters.

## 1Password plan

**Requirement ([D2](decisions.md#d2-1password-shared-lock-is-required)):** one unlock of the 1Password app unlocks fill in every space. No per-space sign-in or unlock.

**How shared lock works today.**
- When the 1Password extension is connected to the desktop app, the *app* holds the lock, and every connected extension follows it. Several Chrome profiles work this way today.
- The extension reaches the app through a helper that the app installs, using Chrome's native-messaging mechanism.
- Before trusting the connection, the app checks the code signature of the browser on the other end. On macOS, a browser outside 1Password's built-in list must be signed and added to the app's list of additional browsers.
- Self-built, self-signed Chromium has been reported to fail this check.

**Electron's gap.** Electron does not implement `chrome.runtime.connectNative`. An extension loaded into a space has no way to start or talk to the helper.

**Three paths, tested in order:**

**A. Bridge native messaging ourselves (spike S1a). This is the hoped-for path.**

1. **Implement `connectNative` / `sendNativeMessage`** for extensions, in the main process:
   - read the native-messaging host manifest that 1Password installs for Chromium browsers
   - check `allowed_origins`
   - spawn the host with the caller's `chrome-extension://…/` origin as its argument
   - relay length-prefixed JSON over stdin/stdout

   This is Chrome's documented protocol, and it's small.
2. **Load the 1Password extension under its Web Store ID.** An unpacked extension normally gets an ID derived from its path. We keep the CRX's public key in the manifest's `key` field so the ID matches what the host's `allowed_origins` expects.
3. **Sign and install properly.** Sign the app with an Apple Developer ID, notarize it, install it in `/Applications`, and add it to 1Password's additional browsers.
4. **One extension instance per space**, because Electron loads extensions per session. Each instance opens its own host connection and follows the app's lock, as multiple Chrome profiles do.

What the spike has to find out:
- whether 1Password's verification accepts a signed Electron app as the caller
- whether a dozen simultaneous instances behave (users have reported repeated "session expired" prompts across several Chromium instances)
- whether the extension's MV3 service worker runs correctly under Electron

**Passes** when the real extension works in 3+ spaces for a full workday on a single app unlock, with its inline menu, saving new logins, and passkeys.

**What the spike found** (Electron 45 / Chromium 156):
- **Electron has non-working stubs.** It exposes `chrome.runtime.connectNative` and `sendNativeMessage`, but they always fail. The bridge replaces them rather than filling a gap.
- **Sandboxing is required.** Service-worker preloads only run in sandboxed renderers, and an extension's background worker is sandboxed only after `app.enableSandbox()`. Every renderer is sandboxed anyway under our [security rules](#security-hardening).
- **Both namespaces need patching.** 1Password uses the `browser` namespace, which in Chromium 156 is a separate object from `chrome`.
- **Seven APIs are missing.** 1Password touches these at startup and Electron lacks them: `contextMenus`, `notifications`, `downloads`, `webNavigation`, `windows`, `commands`, `privacy`.
  - The spike gives it inert stand-ins.
  - A real build implements them, either directly (they're small) or through `electron-chrome-extensions`, which covers five of the seven but would count against the [dependency budget](#footprint).
- **The bridge reaches the app.** With those in place, the real extension reaches `connectNative('com.1password.1password')` in every space, and on the Mac the 1Password app accepts it.
- **`windows.onFocusChanged` has to really fire.** 1Password followed the app's lock only once the browser reported window focus changes, as Chrome does. Of the seven missing APIs, this one can't be a do-nothing stand-in.
- **Electron drops messages sent to a service worker that is still starting.** The bridge holds them until the worker runs.
- **`chrome.action` needs a toolbar.** Electron accepts icon, badge and title calls but never draws them, so the shell has to.
- **Results on the Mac** (Activity Monitor): each space's 1Password process is about 105 MB. One unlock reaches all spaces within 8 ms, and a lock within 142 ms.

**B. Native fill through the app (fallback, S1b).**
- The `op` CLI is signed by 1Password and goes through the desktop app's integration, so one Touch ID unlock covers every space. That still meets D2.
- Bulkhead offers matching logins on a sign-in page and fills username, password and TOTP into the active space's page.
- You lose the extension's inline menu, saving new items from the browser, and passkeys.
- A zero-build stopgap while this is built: 1Password's own Universal Autofill (`⌘\`), which fills into the focused field of any Mac app. S1 verifies that it works inside our web content.

**C. CEF in Chrome style (the middle path).**
- CEF ships prebuilt Chromium, and its Chrome-style windows run Chrome's own extension system. If that includes native messaging (unverified), the real extension and shared lock come without building Chromium.
- The cost is a native shell in Objective-C++/C++ instead of TypeScript, so most of the UI work is redone. Do a one-day probe of this before considering a fork.

**D. Chromium fork.**
- Native messaging is built in. The same signing and *additional browsers* steps apply. Shipping Chromium forks such as Wavebox show this works.
- It is the highest-cost path for a one-person shop ([D1](decisions.md#d1-audience-one-user-first-then-techs-maybe-source-available-later)).

**Recommendation.** If A passes, Electron is confirmed. If A fails, live on B for a week of real client work. If B isn't enough, probe C before committing to D.

## Footprint

The weight people associate with Electron comes from two places:

1. **Every Electron app ships its own Chromium** and runs it beside your real browser. Slack, Teams and Discord together are three extra Chromiums.
2. **Bloated app layers:** heavy frameworks, large dependency trees, and work done in JavaScript that the engine could do.

For Bulkhead, the first is not overhead. Chromium *is* the browser, the same engine Wavebox, Arc or a fork carries, and Bulkhead replaces Wavebox rather than running beside it. The second is entirely ours to control. [D6](decisions.md#d6-footprint-small-by-rule) makes it a rule.

**Budgets.** These are checked in Phase 0 and enforced in CI after that.

| Measure | Budget |
|---|---|
| DMG download | ≤ 120 MB |
| Installed app | ≤ 300 MB |
| Idle memory, no tabs (main + shell UI + GPU + network processes) | ≤ 250 MB |
| A space you haven't opened this session | ~0 MB (nothing created) |
| Shell UI JavaScript | ≤ 250 KB gzipped |
| Direct production dependencies | ≤ 12, each with a written reason |

**How the app stays small:**
- **Packaging:**
  - Apple Silicon only, no universal binary
  - English-only Chromium locales
  - main and preload bundled to single files with esbuild
  - no source maps or dev tooling in release builds
- **Shell UI:** Preact with signals (a few KB) instead of React, hand-written CSS, no component kit.
- **No frameworks in the main process.**
  - The MCP server and CDP proxy are small JSON-RPC and WebSocket code we write ourselves, not a web framework.
  - The extension APIs 1Password needs are implemented directly. The whole `electron-chrome-extensions` package is pulled in only if the spike shows it's needed.
- **Lazy spaces.** A space's session, extension instances and apps are created the first time you open it, not at launch.
- **Space sleep.** A space untouched for hours has its tabs slept and its extension workers stopped. It wakes instantly to its app bar and reloads pages as you open them.
- **Tab lifecycle** ([policies](concept.md#tab-lifecycle-sleeping-awake-ephemeral)) is the biggest memory lever, and it works the same as in any Chromium browser.

**Inherent to the design, whatever the engine.** Isolation plus an extension instance per space means a dozen *open* spaces run a dozen 1Password instances. Chrome profiles and a fork pay the same cost.
- **Measured in spike S1:** each space's 1Password background worker is its own process, at about 200 MB (Linux working set; the Mac figure is pending). A dozen open spaces would spend 2 GB or more on 1Password alone.
- **1Password never goes idle on its own.** It keeps a native-messaging port open, which keeps its worker alive, as in Chrome.

**Extension sleep, made cheap by the shared lock.** A space you haven't used for a while unloads its extensions. When you come back, 1Password reloads and reconnects to the app.
- In the spike that took about 4 seconds from load to *unlocked*, with no prompt, because the app holds the lock.
- So the memory saving costs a short delay on the first fill, not a sign-in.
- The idle threshold becomes a lifecycle setting, alongside tab sleep.

## Lifecycle manager

| State | Electron mechanism |
|---|---|
| Frozen | `Page.setWebLifecycleState({ state: 'frozen' })` over CDP, plus background throttling. Resume with `active`. The state holds after the debugger detaches, so nothing stays attached. |
| Sleeping | Save the navigation entries with their page state (`navigationHistory.getAllEntries()`, which includes scroll position and form values), the title, the favicon and the top frame's `sessionStorage`. Destroy the `WebContents`. On activation, create a new one in the same partition and `navigationHistory.restore()` the entries. A tab preload puts `sessionStorage` back before the page's scripts run. |
| Closed | Ephemeral only: close after the unseen timer and keep a history entry. |

Lifecycle validation findings for the build:
- **A frozen page runs nothing.** That includes `executeJavaScript`, which never returns. Read what a sleep would lose (`sessionStorage`, dirty forms) just before freezing.
- **Don't send CDP page commands to a fresh `WebContents`.** It has no renderer until it navigates, and those commands never return. That's why `sessionStorage` goes back through the preload. The main process answers once per wake, and only for the top frame at the snapshot's origin.
- **Don't discard in place** (`forcefullyCrashRenderer` and reload). It loses the scroll position and typed text, and can take down other tabs that share the process.
- **Ask the page before sleeping it; a `beforeunload` listener alone means nothing.** YouTube registers one and never asks. At sleep time, close with `close({ waitForBeforeUnload: true })`. If `will-prevent-unload` fires, the page stays, frozen, until you look at it.
  - Electron honors that request even from a page you never touched, unlike Chrome. So only ask pages that have had a click or key press since they loaded (`input-event`). Pages you haven't touched just close.
- **Audio:** `audio-state-changed` stays audible while a tab is muted, so muted music is still protected. Chromium reports silence about 370 ms after audio stops, and the grace period starts then.
- **Occlusion:** macOS marks the pages of a covered window `hidden` and throttles their timers. That's separate from the lifecycle's own idea of hidden (any tab not on screen).
- **No Widevine in stock Electron,** so DRM media won't play. See [Open questions](roadmap.md#open-questions) (DRM media).

- **Policy resolution:** tab override → app → site rule → app group → space default (apps or ad-hoc tabs) → global. The resolved policy and the rule that set it are shown on hover.
- **Protection signals:**
  - audible state (`audio-state-changed`)
  - an active media session, plus a grace period after pause (from MediaHub)
  - camera, mic or screen-capture use (permission grants plus a page-side shim)
  - a dirty form (blocks sleep, not freeze)
  - a page you've used asking to stay when it's closed (blocks sleep, not freeze)
  - an active download or upload
  - `region = agent`
  - docked and visible in the companion panel
  - *Keep awake*
- **Memory pressure:** poll system memory. Under pressure, tighten every policy one step. Protections still hold.

## Media hub

- **Detection:** `audio-state-changed` per view drives the speaker overlays on tabs and spaces.
- **Metadata and controls:** a small script runs in the page's main world. It wraps `navigator.mediaSession.setActionHandler` to capture the page's own handlers and reports `metadata` and `playbackState`. The hub calls play, pause, next, previous, seek and stop through those handlers, and falls back to the page's `<video>` and `<audio>` elements.
- **Browser-wide volume:** Electron only exposes mute per page. Version 1 scales media-element volume and inserts a gain node for Web Audio through the same shim, and uses `setAudioMuted` for mute. The fork track can add a real gain stage in Chromium's audio output.

## Capture

| Capture | Electron mechanism |
|---|---|
| Visible area | `webContents.capturePage()` on the view |
| Full page | CDP `Page.captureScreenshot({ captureBeyondViewport: true })` |
| Region | A selection overlay in the shell UI, then a crop of the visible capture |
- **Output:** PNG screenshots written to `<space download folder>/Captures/` and copied to the clipboard. Capture belongs to the space of the view being captured, not to the panel you clicked from.
- **OS permission:** screenshots need no macOS *Screen Recording* permission because `capturePage` reads Bulkhead's own views.
- **Not implemented (future):** tab/window video recording, capture-safe recording blur, and automatic agent video recordings are not implemented in the current release.

## Configuration

- **Format:** YAML that people can edit by hand, validated against a JSON Schema generated from the TypeScript (Zod) types.
  - Every object has a stable UUID.
  - Order is always an explicit array, never inferred. This is the fix for drift.
- **Layers:**

| Layer | Examples | Exported? |
|---|---|---|
| Mirrored sources (read-only, optionally signed) | Company template groups, standard client spaces | Referenced, not copied |
| Local config | Your spaces, apps, rules, overrides of mirrored items | Yes |
| Runtime state | Open tabs, Follow-mode last pages, window size and position, sleeping-tab snapshots | Only if asked |
| Session data | Cookies, storage, cache | **Never** |

- **Mirroring:** a source can be an HTTPS URL, a git repo or a shared folder, and is polled. It can be signed with an ed25519 key that you pin when you subscribe. Mirrored objects carry `source:` and are read-only locally. Local changes go in `overrides:`, keyed by ID.
- **Templates are golden images ([D4](decisions.md#d4-templates-are-golden-images)):**
  - A space holds a *reference* to a template (`templates: [tpl-m365]`), never a copy, so nothing exists per space that could drift.
  - The schema rejects per-space fields on a placement, and `overrides:` can't target a template.
  - SpaceManager re-renders every placement when the template changes.
  - Placement runtime state (a Follow app's last page) is kept per space and dropped when its app leaves the template.
- **History:** every save is a version, so you can roll back a layout change.

## Security hardening

- **Electron fuses:** `RunAsNode` off, `EnableNodeOptionsEnvironmentVariable` off, `EnableNodeCliInspectArguments` off, `EnableEmbeddedAsarIntegrityValidation` on, `OnlyLoadAppFromAsar` on, `EnableCookieEncryption` on.
- **All web content:** `sandbox: true`, `contextIsolation: true`, no `nodeIntegration`, and the smallest possible preload.
- **Shell UI:** the only privileged renderer. It has a strict CSP, and every IPC message is schema-validated.
- **Agent bridge:** on this Mac, loopback only, a random token per agent, and nothing listening while no token exists. From another machine, TLS 1.3 with both certificates pinned, and nothing listening unless a pairing code is waiting or something is lent there. One switch turns every way in off, and Bulkhead listens only on the networks that are ticked, never on a LAN by itself ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). Either way an allow-list for CDP, each agent reaching only its own, and every action logged.
- **Releases:** signed and notarized on macOS (manual DMG download from GitHub Releases; no built-in auto-updater yet). Signing is also what 1Password needs in order to trust the browser on the fork track.

## Repository layout

The product is one package, [`app/`](../app/README.md), in layers. A unit test fails if a layer reaches around the one below it.

```
app/src/core/             Domain model: config types, lifecycle policy, layout edits (pure, engine-agnostic)
app/src/engine/           Engine adapter: the interface below, and nothing else
app/src/config/           Config file: schema check, load, autosave, history, watching
app/src/browser/          Product logic: spaces, tabs, apps, lifecycle, restore, agents and grants. Knows nothing about Electron.
app/src/agent/            The agent bridge: scoped CDP proxy, MCP server, the listeners for this Mac and for other machines. Plain Node.
app/src/link/             What Bulkhead and the helper share: frames, certificates, the protocol's version. Plain Node.
app/src/connect/          The bulkhead-connect helper, for an agent's machine. Built as one file. Plain Node.
app/src/engine-electron/  The adapter for Electron: partitions, views, CDP, audio, extensions and the 1Password bridge
app/src/main/             Electron main process: the window, menus, dialogs, the log
app/src/preload/          Preloads: the shell's, every page's, extension contexts'
app/src/shell/            Preact UI: rail, app bar, tabs, companion panel, agent area and agent line
docs/
```

These are the packages first proposed here (`packages/core`, `packages/engine-electron`, `packages/shell-ui`, `packages/config`) as folders of one package. Splitting them into workspace packages waits until something else needs one of them. The agent bridge (`packages/agent-bridge` in the proposal) arrives with Phase 2.

**Engine adapter.** This is the seam that makes a later move to a fork a contained job:

```ts
interface Engine {
  createPartition(space: SpaceId, opts: { wipeOnClose: boolean; proxy?: ProxyConfig; downloadDir?: string }): Partition;
  createView(partition: Partition, url: string): EngineView;
  place(view: EngineView, region: Region, bounds: Rect): void;
  cdp(view: EngineView): CdpChannel;
  freeze(view: EngineView): void;
  resume(view: EngineView): void;
  sleep(view: EngineView): SleepSnapshot;
  wake(snapshot: SleepSnapshot): EngineView;
  setMuted(view: EngineView, muted: boolean): void;
  loadExtension(partition: Partition, extensionDir: string): Promise<ExtensionHandle>;
}
```

**The interface as built** is in [`app/src/engine/engine.ts`](../app/src/engine/engine.ts). It differs from the sketch above in a few places that building it settled:
- **`partition()` is lazy and idempotent,** so an unopened space has nothing.
- **Views report events** (navigation, title, audio, a page asking for a new tab) instead of the product reaching into them.
- **`close()` can ask the page first,** which is how a leave-page warning is honored at sleep time.
- **Extensions' toolbar buttons and popups** are part of the interface, because Electron draws neither.
- **`cdp()` became five calls** with the agent bridge in Phase 2:
  - `attach` and `detach`: the page's one debugging channel, and ending it
  - `guard`: the sites a lent page may go to
  - `hold`: keeping a lent page live while it is out of sight
  - `shield`: keeping your input off a page while an agent drives it

**Stack:** TypeScript, Electron 45.5.0, Preact with signals, `yaml`, and a small hand-written schema check, all within the [footprint budgets](#footprint).
- **Bundling:** esbuild, into one file for the main process, one per preload, and one for the shell UI.
- **Tests:** Node's own test runner for unit tests, which runs the TypeScript directly, and a test of the real app in Electron driven through a control port that only the test bundle has. Vitest and Playwright were the first plan; neither turned out to be needed.
- **Media volume (v1):** Bulkhead's global volume slider transparently scales `HTMLMediaElement.prototype.volume` (returning the page's own volume on reads, tracking `new Audio()`/`src`/`autoplay`/`play`, and re-applying on `volumechange` against pristine-setter bypasses). Volume scaling is renderer-side and best-effort (and pure Web Audio `AudioContext` graphs are unscaled in v1), whereas global/space mute and the `⌃⌥⌘M` Silence hotkey are enforced at Chromium's audio output (`setAudioMuted`) and cannot be bypassed by page scripts.
- **Target:** macOS on Apple Silicon only ([D3](decisions.md#d3-macos-only)), signed with an Apple Developer ID from the first spike onward.
