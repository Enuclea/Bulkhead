# Bulkhead: the app

This is the product, not a spike. It implements the daily-driver browser and scoped agent bridge shipped in `v0.1.0` (see the [roadmap](../docs/roadmap.md#shipped-in-v010-public-alpha-macos-apple-silicon)), built on Electron 45.6.1 behind the engine adapter that [architecture](../docs/architecture.md#repository-layout) and [D5](../docs/decisions.md#d5-engine-electron-first-confirmed-by-spike-s1a-2026-12-02) call for. Currently ships for macOS on Apple Silicon ([D3](../docs/decisions.md#d3-macos-only)).

## Build and install

```bash
cd app && npm ci
```

```bash
./scripts/mac-build.sh
```

That takes about five minutes, most of it Apple's notary. It does the following:

1. Checks the Mac: Node 24 or newer, a Developer ID Application certificate in the login keychain, and notarization credentials under the Keychain profile `bulkhead-notary`.
2. Runs the type check, the unit tests and the end-to-end test.
3. Bundles the app, and builds and signs it with the Developer ID and the hardened runtime.
4. Notarizes it with Apple and attaches the ticket.
5. Makes the DMG and prints its size.
6. Installs to `/Applications`. If Bulkhead is running, it's asked to quit first, and it saves what's open.
7. Starts the installed app once on a throwaway data folder and reads its log: did it start, load 1Password, and reach the 1Password app?

Other modes:

| Command | What it does |
|---|---|
| `./scripts/mac-build.sh quick` | Signs and installs without notarizing, in about a minute. Enough for this Mac and for 1Password, which checks the signature. Not enough to give the app to someone else. |
| `./scripts/mac-build.sh dmg` | The default, and also notarizes the DMG for handing out. |
| `./scripts/mac-build.sh verify` | Only starts the installed app once and checks its log. |
| `--skip-tests` | Skips step 2. |
| `--no-install` | Leaves `/Applications` alone. |

**Which build am I looking at?** The version, commit and build time are at the bottom of the rail, in *Bulkhead → About Bulkhead*, and on the first line of the log. A `+` after the commit means the build had uncommitted changes.

## The first time you open it

- **1Password.** Bulkhead downloads the 1Password extension from the Chrome Web Store (about 18 MB) and loads it into each space you open. If its button stays locked while the 1Password app is unlocked, add Bulkhead in 1Password: *Settings → Browser → additional browsers*, from `/Applications`.
- **Two spaces to start with:** Work and Personal. Add your own with *Add space* at the bottom of the rail.

## Where things are on disk

| What | Where |
|---|---|
| Config: the layout you own | `~/Library/Application Support/Bulkhead/config/bulkhead.config.yaml` |
| Earlier versions of the config | `config/history/` next to it, the newest 50 |
| What was open, the window's place, site permissions; agents' tokens (as hashes), pairings and standing grants; whether MCP is on, and the networks it listens on | `~/Library/Application Support/Bulkhead/state.json` |
| What agents did | `~/Library/Application Support/Bulkhead/agent-activity.jsonl`, and `.1` beside it once it passes 8 MB |
| Bulkhead's own key and certificate, for agents on other machines | `~/Library/Application Support/Bulkhead/remote-identity.json` |
| Pictures of what was lent, where a space records them | `Captures/Agents/<agent>/` in the space's folder |
| Each space's cookies, storage and cache | `~/Library/Application Support/Bulkhead/Partitions/space-<id>/` |
| Each space's session cookies between runs, encrypted | `~/Library/Application Support/Bulkhead/SessionCookies/` |
| Log | `~/Library/Logs/Bulkhead/bulkhead.log` |

The *Bulkhead* menu opens the config file and shows the log in Finder.

**The config** follows [the example](../docs/examples/bulkhead.config.yaml).
- **It autosaves.** A save rewrites only the sections that changed, so your comments elsewhere stay.
- **Edit it by hand** and Bulkhead picks the change up without a restart.
- **A file with an error is never written over.** Bulkhead keeps running on the last good version, shows why, and waits for you to fix the file or replace it.

Options, for trying a build without touching your real data:

| Option | |
|---|---|
| `--user-data-dir=PATH` | Use another data folder. |
| `--config=PATH` | Use another config file. |

## What works now

- **Spaces.**
  - Each is an isolated persistent partition, created the first time you open it. A space you haven't opened this session has no session, no extension and no process.
  - The rail has groups, separators, list and tiles layouts.
  - **The window leans toward the current space's color; it's never painted in it.** The side bar and the frame around the page take quiet tones of the color's hue, the same strength whether the pick is lime green or navy, so text on them stays readable. The color itself is kept for small marks: the ring on a tile, the dot in the identity chip.
  - **The side bar is a gradient down and across.** Its tone deepens toward the bottom, is fullest at the outer edge where a little shade gives it depth, and eases into the window's own surface at the inner edge, so the bar and the rows beside it meet without a line.
  - **The page has rounded corners,** inside a frame in the space's tone. The radius is one number (`src/core/frame.ts`) that the shell and the engine share.
  - Add, rename, move, mute and remove spaces. Removing one deletes what it stored, after asking.
  - **A space's tile** has a light centre and a ring in the space's color. It shows the space's initials, or an icon you pick: *Icon…* in the space's menu opens a panel with the built-in icons and a field for a letter or two, or an emoji.
  - **The centre can take a colour too** (*Behind the icon* in the same panel; `icon_background:` on the space): the space's own colour, one of the ten, or any colour by its code. The icon or initials are then drawn in black or white, whichever shows on it.
  - **Any color.** The ten in the *Colour* menu, or *Other…* for a color wheel, a brightness slider and a color code.
  - Incognito spaces are wiped when they close, at quit and at startup.
- **Tabs.**
  - New, close, reorder, duplicate, reopen closed.
  - A link that asks for a new tab opens next to the tab that asked, in the same space, with its opener.
  - A sized window, such as a sign-in popup, opens as a window in the same space.
- **Apps.** Promote a tab to the app bar with its live page. Return and Follow modes, *Set this page as home*, per-app sleep policy.
  - **An app on the bar is an icon,** with its name in the tooltip, so a long bar stays short. It's the icon you pick (*Icon…* in the app's menu), else the site's own, else the app's initials.
  - The site's icon is remembered, so it's there before the app has been opened in a session.
- **Local app groups.** A named cluster of apps on one space's app bar, with its own sleep policy. Make one from the app bar's menu, and put apps into it from an app's *Group* menu. Every group sits in a faint outline, with its name small beside it; a long name is cut short and shown whole in the tooltip.
- **Template groups.** A template placed in a space shows its apps with the space's variables filled in. A missing variable is flagged instead of opening a broken link. Placements are read-only. A small mark after the group's name says it's a template, and its tooltip says how many spaces it's in. The same mark stands in the address row when a template's app is in front, and beside a template's name in menus; the word is kept only in commands that act on a template.
- **Adding to a template.** One of the space's own apps moves into a template from the app's *Group* menu, which lists the templates the space has, or from the template's menu (*Add an App from This Space*). A tab goes in from its menu (*Add to Template*). Each asks first when the template is in other spaces too.
- **Rearranging.** Nothing on the rail or the app bar can be dragged in normal use, so a slip of the hand can't jumble the layout.
  - *Rearrange…* switches dragging on: the arrows button at the top of the rail, any menu on the rail or the app bar, or *View → Rearrange Spaces and Apps*. A bar across the window says it's on.
  - Then everything with an order can be dragged: spaces, rail groups and separators, apps, and the groups on the app bar. A tab dropped on the app bar becomes an app; dropped on a template, an app in it.
  - *Done* or Esc ends it. So does a click or a key press in any page, and two minutes without a move. A restart never comes back rearranging.
  - Only a drag that started on the rail or the app bar can move anything. A picture or a link dragged out of a page, a drag inside a remote session or a game, or something dragged in from another app never rearranges, with rearranging on or off.
  - Tabs are the exception: they reorder among themselves at any time, as in any browser.
- **Editing a template.** Right-click the template's name, or one of its apps and choose *Edit in the … Template*. The change goes to every space the template is placed in, the menu says how many, and the template's version goes up by one. *Detach* gives one space its own copy; *Make It a Template* on a local group goes the other way. *Roll Back To* restores an earlier version, taken from the config's history folder.
- **1Password in every open space, one unlock.** The real extension, through Bulkhead's own native-messaging bridge, with its toolbar button and popup.
- **Tab lifecycle** with the [D11](../docs/decisions.md) defaults: freeze, sleep and wake, the protections, Ephemeral close and Reopen. Set per tab, app, app group, site rule and space.
- **Space sleep.** A space left alone for two hours (`defaults.space_sleep_after`) sleeps its tabs and unloads its extensions, which frees 1Password's worker. Coming back reloads them; 1Password takes its lock state from the app again, with no prompt. Anything playing, or set to Always awake, keeps its space up.
- **Companion panel.** Groups under a space's `companion_groups` show in a rail on the right. Opening one puts its page beside the page you're on, signed in as the group's own space; the header says whose. Pin it to keep it as you change space, and drag its edge to resize.
  - A space can keep it out of sight: *Hide the Companion Panel Here* in the space's menu.
  - A group with `incognito: true` gets a throwaway identity of its own, wiped when the panel closes.
- **Open left.** A link in the panel opens as a new tab in the space you're working in, and only the URL crosses: no cookies, referrer or opener. Use the page menu (*Open in ⟨space⟩*), ⌘-click, a plain click on a link to another site in a group with `links: left`, or drag the link onto the tab strip.
- **Screenshots.** The camera button or *File → Screenshot*: the visible area (⇧⌘S), the full page, or a region you drag. Each is saved to the space's own folder (`<downloads>/Captures`, or `~/Downloads/Bulkhead/<space>/Captures`) and copied to the clipboard. The notice says so, and its *Copy* puts the picture on the clipboard again, for when something else has been copied since. *Mark Up* adds an arrow, a box or a blur and saves a copy beside the original, which is copied in its turn.
- **Extensions list.** The puzzle button in the toolbar: turn an extension on or off in the space you're in, make it carry-along or space-local, add one from the Chrome Web Store or a folder, or remove it.
- **Calls, uploads and downloads are protected.** A hidden tab using the camera, the microphone or a screen share is never frozen, whether the call is the page itself or a frame embedded from another site. Nor is a tab that is uploading. A hidden tab with a download in progress is frozen but not slept, and the download finishes.
- **The browser's own sign-in box.** A firewall, a router or a proxy that asks for a user name and password before it sends a page gets a box in the window's own frame, above the page, where no page can draw.
  - It names the server as the connection knows it, and quotes what the server says it is protecting.
  - It says when the password would be sent in the clear (plain http), and when the last one wasn't accepted.
  - It is offered for the page being loaded, for what a page loads from its own site, and for the proxy. A picture or a frame from another site inside the page can't raise it; that request is left to fail.
  - What's typed goes to that server. Bulkhead keeps it nowhere and never logs it; Chromium remembers it for that server until the app quits.
  - 1Password doesn't fill it: the box is the browser's, not a page. A tab that isn't in front shows its box when you go to it.
- **A server whose certificate the Mac can't check can be opened anyway, one server at a time.** Most firewalls, routers and management cards make their own certificate, which no Mac can check.
  - Such a page is refused, and the window says so in its own frame, where no page can draw: what is wrong with the certificate, who it was issued to and by, when it expires, and its fingerprint, to compare with what the device itself shows.
  - *Open Anyway…* asks once more, then accepts that one certificate, from that one server (its name and port), in that one space. Another space still refuses it. So does that server's content inside another site's page.
  - **It is remembered, by the certificate itself.** Next time the page opens without a question. If the server ever shows a different certificate it is refused again, and the window says it isn't the one accepted before. In an incognito space the exception lasts until the space closes.
  - **Why remembered, and not asked every session:** a question asked every day gets clicked through. Remembered by the certificate, the warning comes only when something has changed, which is when it matters. SSH treats a server's key the same way.
  - While such a page is in front the address row says *Not verified*. Clicking that shows the certificate and *Stop Opening … Anyway*; a space's menu lists everything the space has accepted (*Certificates Opened Anyway*). Taking one back closes that space's open connections, so the server has to show its certificate again; a download in progress in that space breaks off.
  - **Not offered** where the fault isn't one a device's own certificate has (a certificate its issuer withdrew, for one), or where the site only allows connections that can be checked (HSTS), as in Chrome. Electron doesn't say which sites those are, so Chromium is asked in a way that sends nothing over the network (`demandsChecked` in `src/engine-electron/engine.ts`).
  - Nothing turns the check off as a whole: there is no setting and no switch for it.
  - Exceptions are kept in `state.json` (`certificates`), not in the config, so an exported layout never carries one. The rules are in `src/core/certificates.ts`.
- **Find in page.** ⌘F, or *Edit → Find in Page…*. Return or ⌘G goes to the next match, ⇧Return or ⇧⌘G to the one before, and Esc or *Done* closes the bar. The bar says which match is marked, of how many. It belongs to the tab it was opened on, and looks again when that tab goes to another page.
- **Downloads go straight into their space's own folder:** the one the space names (`downloads:`), else `~/Downloads/Bulkhead/<space>`. One client's files never land among another's.
  - A name that's taken gets a number (`report (1).pdf`), so nothing is written over.
  - A button appears in the toolbar with the first download. It fills as files arrive, and its menu lists the session's downloads, newest first, each with *Open*, *Show in Finder* or *Cancel*. When one finishes, a notice offers *Open* and *Show in Finder*.
  - Each file is marked as downloaded from the internet, as Chrome's are, so macOS checks an app or a script before it first runs. Electron leaves that mark off.
  - `defaults.ask_where_to_save: true` asks where to save each one instead, starting in the space's folder.
- **Nothing outside can drive it.** Started with Chromium's debugging port or pipe (`--remote-debugging-port` and its relatives, listed in `src/core/switches.ts`), Bulkhead takes the switch off before Chromium acts on it, opens no port, and says so in its log.
  - Chrome ignores the switch for a real profile. Bulkhead refuses it for any profile, because even a throwaway one has 1Password's extension in it, connected to the 1Password app.
  - `mac-build.sh` starts the installed copy with a debugging port at every install and fails if one opens.
  - Only the test bundle can be told to allow it (`--allow-remote-debugging`), for looking into a build. The release bundle has no such word in it; a unit test checks.
- **Memory pressure.** When macOS reports it, every sleep policy tightens one step until it passes. Protections still hold, and so does Always awake.
- **Quick switcher.** ⌘K, a few letters of a space, an app or an open tab anywhere, and Return.
- **Config export and import.** *File → Export Config…* writes the layout to a file. *Import Config…* merges a file in (only what you don't have yet) or replaces your layout with it; what's replaced goes to history.
- **Everything comes back after a quit,** asleep until you look at it. That includes session cookies, which Electron would otherwise drop.
- **Site permissions** (camera, microphone, location, notifications and the rest) are asked per site and remembered per space.
- **A site sees a Chromium browser that answers like one.**
  - The user agent is Chrome's, with no mention of Electron or Bulkhead, to every site but the one below.
  - A secure site is told which browser this is in the request headers Chromium sends for that (client hints), and a site that asks for more detail gets it from its next request on. Google's sign-in page asks for nine of them.
  - Electron sends none of these with a page load and never the detailed ones, so Bulkhead adds them, with the same values a page's own script is given. They say Chromium of this version; nothing claims to be Google Chrome.
  - What a site asked for is kept per space, until the app quits.
- **Google's sign-in host is told Bulkhead's own name.** Google's rules ask a browser to name itself on `accounts.google.com` and not to use another browser's user agent.
  - There, and only there, the user agent reads like `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Bulkhead/0.2.0 (1366dfb)`: Chromium's standard compatibility string followed by Bulkhead's name, version and build, in the Chromium-derivative shape used by Edge, Opera and Vivaldi. It doesn't say Electron.
  - Chromium's client hints go with it (`Sec-CH-UA*` naming `"Chromium"`, matching `navigator.userAgentData`, never claiming `"Google Chrome"`), so HTTP headers and the page's own script agree. (An earlier Firefox-shape user agent with stripped client hints caused `accounts.google.com` to serve legacy `WebLiteSignIn` and contradicted `navigator.userAgentData`; see [D35](../docs/decisions.md#d35-google-accounts--gemini-sign-in-user-agent--client-hint-consistency).)
  - The request and the page's own script say the same, and the page is loaded once. The tab switches as a page load starts; a redirect that crosses to or from the host is started again as a load of its own (`introduce` in `src/engine-electron/engine.ts`, the rules in `src/core/user-agent.ts`).
  - A page from that host shown inside another site's page is still told Chrome's.
  - Naming Bulkhead on `accounts.google.com` began as a trial on 2026-12-04 after Google refused an account under bare Chrome's name; see S2 below and [D35](../docs/decisions.md#d35-google-accounts--gemini-sign-in-user-agent--client-hint-consistency).
  - The watch Bulkhead keeps on a page's camera and microphone use leaves nothing a page can find: the page's own functions still read as the browser's.

- **Agents** (Phase 2; how it behaves is in [concept](../docs/concept.md#agent-area-and-warp), what was decided in [D14 to D21](../docs/decisions.md#phase-2-decisions-d14-to-d21), and what the Phase 2 design review settled in [D22 to D26](../docs/decisions.md#the-phase-2-design-review-of-phase-2-d22-to-d26)).
  - **The agent area** is at the bottom of the rail, always last: each agent from `agents:` in the config, the spaces it has something from, and what it holds. Click to watch; *Take Control* and *Hand Back* are on the bar above the page.
  - **Warp** a tab, an app or an app group from its menu, with ⌃⌘W for the page in front, or by dragging it onto an agent. A sheet asks first: the mode, the sites, and what you ask of the agent. Nothing is lent until *Lend*.
  - **Return** from either end: one thing, one app out of a lent group, or *Return All* on a space, a group or an agent. The kill switch is ⌃⌥⌘., the button at the top of the agent area, and a command in the *Agents* menu.
  - **MCP on or off, and where it listens** ([D22](../docs/decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). *MCP On* and *MCP Listen On* are in the *Agents* menu, the agent area's menu and the *Bulkhead* menu. "MCP" here is every way an agent connects.
    - Off, every agent is disconnected at once and nothing listens until it is turned on again. No token and no pairing code is made.
    - On, Bulkhead listens only on the networks that are ticked: *This Mac*, *ZeroTier* and *Tailscale* as it comes, and *Private LAN* only if you tick it. It never uses one network in place of another.
    - What is lent, tokens and pairings stay either way. The kill switch is what takes things back.
    - Both settings are kept in `state.json` and changed only from those menus. The config can't set them.
  - **An agent on this Mac** connects with a token (*New Token…* in its menu, shown once): MCP at `http://127.0.0.1:9333/mcp`, CDP at `http://127.0.0.1:9333/agent/<token>`. Nothing listens while no agent has a token, while MCP is off, or while *This Mac* isn't ticked.
  - **An agent on another machine** is paired once: *Pair an Agent* in the *Agents* menu makes the code, and *Save the bulkhead-connect Helper…* writes out the helper to run there (`node bulkhead-connect.cjs pair <code>`). After that it is lent to like any other. Nothing listens unless a pairing code is waiting or something is lent to such an agent, and then only on the networks that are ticked. The code names one of this Mac's addresses there. If the helper reaches this Mac at another, add `--bulkhead-host <address>`; the pairing dialog lists them.
  - **Each agent reaches only its own tabs and what it was lent,** in the mode and on the sites it was lent with. The rules are one file, `src/core/agent-policy.ts`.
  - **Your password manager's menu doesn't open on a lent page,** whoever is driving it, you included once you have taken control, until the page is returned ([D26](../docs/decisions.md#d26-a-session-is-not-a-key-your-vault-stays-out-of-a-lent-page-until-it-is-returned)). An agent's own tabs have none of your extensions. To fill a password, sign in before you lend, or return the page first.
  - **A space's agent policy** (`agent:` on the space) says whether its pages may be lent at all, which sites a lent page may go to, whether an agent may open tabs in the space's identity, whether pictures are kept, and which app or group an agent may keep with nobody at the Mac (`standing:`).
  - **The agent line** is at the right end of the app bar's row: what agents post, as plain text.
  - **The activity log** exports as CSV from the *Agents* menu, or one space's from that space's menu.
  - **A config with an `agent:` entry in its rail** loads with a warning, and the entry is dropped: the agent area isn't a rail entry.
  - The stand-in Bulkhead puts in front of a page's `print()` (so that a page only an agent is at can't raise the Mac's print panel) leaves the function reading as the browser's, like the watch on the camera and microphone.

Current release status and upcoming work are tracked in the [roadmap](../docs/roadmap.md).

## Tests

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run e2e
```

- **`npm test`** runs the unit tests with Node's own test runner. They cover the lifecycle policy, the config schema and store, layout edits, the address bar, S1's protocol code, and the product logic against a fake engine. They also check the layering below and the footprint rules that don't need a running app.
- **`npm run e2e`** builds the test bundle and drives the real app in real Electron: isolation between spaces, lazy spaces, a fixture extension and fake native host standing in for 1Password and its helper (including one unlock reaching every open space), popups as tabs, freeze, sleep and wake, space sleep, the companion panel and Open left, the quick switcher, screenshots, the config file, the sign-in box, a certificate that can't be checked, find in page, downloads, a debugging port refused, and quit and reopen. The window shows on screen while it runs, without taking the keyboard: the test bundle never asks for it, because Electron brings the whole app forward to put the cursor in a page, and that took the keys of whoever was typing at the Mac. One policy minute is 200 ms.
- **For agents,** the unit tests cover the policy for every mode, the bridge against a fake engine, tokens and pairing codes, warp and return, the agent line and the activity log, the two MCP settings and how a network is recognised, and both listeners over real sockets on loopback: the one for this Mac, and the one for other machines with the helper on the other end of real pinned TLS.
- **The end-to-end test has two parts,** each with its own config and its own app. `E2E_ONLY=browser npm run e2e` runs the browser's, `E2E_ONLY=agents npm run e2e` the agents'; without it both run.
  - **The agents' part** lends pages to real clients over the real listeners: two agents on this Mac, over CDP and over MCP, and one "on another machine", which is the `bulkhead-connect` helper run as the separate program it is, over pinned TLS to this Mac's own loopback address. The test presents that address as this Mac's address on Tailscale, so it never listens on a real network. It checks what each can reach and what it can't, Return and the kill switch, *Take Control*, a space's policy, standing grants across a restart, MCP turned off and on and each network unticked and ticked (from the menus as built, and across a restart), what a lent page may put on your screen, that a password manager's menu stays out of a lent page, and the agent line.
  - **It never registers the kill switch's key,** so a test run can't take a key from whoever is at the Mac.
- **Screenshot checks are skipped while the Mac's screen is locked,** because macOS draws nothing behind the lock screen. The run says so; it doesn't count them as passed.
- **The test bundle has a control port; the release bundle doesn't.** `scripts/build.mjs --e2e` compiles it in, and a unit test checks that a release build has no trace of it.
- **Shutdown leaves no error dialogs.** The app catches a closed output pipe and views destroyed after their window, and the test waits for the app to exit before it does.

```bash
node scripts/footprint.mjs
```

That measures the [D6 budgets](../docs/decisions.md#d6-footprint-small-by-rule) on the installed app (spike S5).

```bash
node scripts/build.mjs --e2e && node scripts/demo.mjs shots
```

That saves pictures of the window with a sample layout, for looking at the shell while working on it.

## Layout

One package, in layers. A unit test (`test/unit/boundaries.test.ts`) fails if a layer reaches around the one below it.

| Folder | What it is | May import |
|---|---|---|
| `src/core/` | The domain: config types, lifecycle policy, layout edits, the address bar. Pure. | nothing |
| `src/engine/` | The engine adapter: an interface, and nothing else. | `core` |
| `src/config/` | The config file: schema check, load, autosave, history, watching. | `core`, Node |
| `src/browser/` | The product logic: spaces, tabs, apps, lifecycle, restore, agents and what is lent to them. It drives the engine interface and knows nothing about Electron. | `core`, `engine`, `config`, Node |
| `src/agent/` | The agent bridge: the scoped CDP proxy, the MCP server, and the listeners for this Mac and for other machines. No Electron. | `core`, `engine`, `browser`, `link`, `ws`, Node |
| `src/link/` | What Bulkhead and the helper share: the frames on the wire, certificates, the protocol's version. | `core`, Node |
| `src/connect/` | The `bulkhead-connect` helper for an agent's machine, built as one file (`bulkhead-connect.cjs`). | `core`, `link`, `ws`, Node |
| `src/engine-electron/` | The adapter for Electron: partitions, views, lifecycle mechanics, and extensions with the 1Password bridge. | Electron |
| `src/main/` | The main process: the window, menus, dialogs, the log, and the wiring. | everything |
| `src/preload/` | Three preloads: the shell's, every page's, and extension contexts'. | Electron's preload API |
| `src/shell/` | The shell UI: Preact with signals and hand-written CSS. | `preact`, shared types |

This is the [proposed repository layout](../docs/architecture.md#repository-layout) as folders of one package instead of workspace packages. Splitting them out waits until something else needs one of them.

**Four production dependencies:** `preact`, `@preact/signals`, `yaml` and `ws` (the WebSocket that CDP clients, the bridge and the helper speak). The budget is 12 ([D6](../docs/decisions.md#d6-footprint-small-by-rule)).

## What the engine does that shaped the code

Things found the hard way, each with where the answer lives. They are here so they travel with the code.

- **Electron drops session cookies at quit.** Sites that don't set a lasting cookie would sign you out on every restart. The app keeps each space's session cookies between runs in `SessionCookies/<space>.cookies`, encrypted with `safeStorage` (Keychain). Code: `src/engine-electron/session-cookies.ts`.
- **The state saved at quit used to depend on another save being pending,** so the tab in front was sometimes forgotten. Found by the end-to-end test; fixed in `Browser.shutdown`.
- **`window.opener` survives a new tab** only if the tab's view adopts the `webContents` Electron already made (`createWindow` in `setWindowOpenHandler`). Code: `wireOpens` in `src/engine-electron/engine.ts`. A plain `target=_blank` link has no opener in any browser, by the HTML spec.
- **An extension unloaded and loaded again at once could be left dead.** Chromium stops a removed extension's worker a moment after `removeExtension`; a load before that let the late stop close the new worker's native port, and nothing restarted it. The end-to-end test failed two runs in four on it. Unloading now waits for the worker to be gone (in the same per-space queue as loading), and a loaded extension whose worker isn't running a few seconds later is started. Five runs in a row have passed since. Code: `unload`, `stopped` and the start check in `src/engine-electron/extensions/host.ts`.
- **Memory pressure on macOS:** Electron 45 has no event, and `process.getSystemMemoryInfo()` has no pressure figure on macOS (its docs name one for Linux only). The kernel's `kern.memorystatus_vm_pressure_level` (1 normal, 2 warning, 4 critical) is the signal; it's read with `sysctl` twice a minute. Code: `src/main/memory-pressure.ts`.
- **`nodeIntegrationInSubFrames: true` with a sandbox and context isolation** only means preloads run in every frame. That's how a call embedded from another site is noticed. The extension preload skips embedded frames, so 1Password's inline menu frame is as S1 left it.
- **Electron 45 isn't finished with a `certificate-error` when the page's listener returns.** It hands the same event to the app's listeners next and reads the request's address again to do it, and answering the event frees that address. Answered inside the listener, the installed copy crashed (2026-12-04). The answer is given on a later turn: `src/engine-electron/after-emit.ts`. A promise or `process.nextTick` is still too early.
- **Electron 45's request filter has no `other` type;** uploads are watched on `mainFrame`, `subFrame` and `xhr` (which covers fetch).
- **`contextBridge.executeInMainWorld` passes a function argument across worlds** (as a proxy), so the tab preload can watch the page's `getUserMedia` without leaving a global on the page that would give the browser away.
- **Chromium's pretend camera** (`--use-fake-device-for-media-stream`, test bundle only) lets the end-to-end test check "a call keeps its tab awake" with no device and no macOS prompt.
- **Electron 45's `clipboard` is the new asynchronous API** (`clipboard.write([new ClipboardItem(…)])`, `writeText` returns a promise). `clipboard.writeImage` is gone.
- **Native views sit above the shell's page,** so anything the shell draws over the page area is hidden. The app uses native menus, puts the companion panel beside the page, and takes the page off screen while the quick switcher or the region picker is shown in its place.
- **esbuild keeps dead `if (false)` bodies unless `minifySyntax` is on.** The release bundle is built with it so nothing of the test control port remains; a unit test checks.
- **A hand edit to the config and a change in the app within the same quarter second:** the file wins and the app's change is dropped, with a log line. The app saves 400 ms after a change, so the window is small.
- **1Password's helper answered a Developer ID-signed Bulkhead without Bulkhead being added by hand** as an additional browser (it reported lock state from `release/`, and from `/Applications`). Whether an *unlock* is followed still needs the maintainer.
- **Electron's `findInPage` option `findNext` means the opposite of its name:** true starts a new search, false steps to the next match. The end-to-end test steps through three matches, so a change in a later Electron shows up.
- **Electron raises `login` for a frame from another site but not for a picture from one:** Chromium drops the picture's request itself. `signIn` in `engine.ts` refuses the frame's.
- **Electron's downloads carry no `com.apple.quarantine` mark.** `markFromInternet` in `engine.ts` writes it with `/usr/bin/xattr` before a download is announced as finished. Whether macOS then stops a downloaded app on first run wasn't watched: it needs a person at the dialog.
- **A failed page load is reported as fail, then stop, then "here is where the tab is" once more.** The last used to wipe the error the first set, so a failed load showed nothing. `failedLoad` on the item keeps it.
- **`app.commandLine.removeSwitch` at the top of the main script is early enough** to stop Chromium opening a debugging port: the main script runs before Chromium starts its services. The end-to-end test checks both that the port stays shut and that the same port opens when the test bundle is told to allow it (`--allow-remote-debugging`, test bundle only).
- **An installed copy can no longer be read through the debugging port.** The earlier checks of the installed copy's window used it. Use the test bundle with `--allow-remote-debugging`, or the end-to-end control port.
- **Test downloads never touch the real Downloads folder:** the test bundle's base folder is inside its own data folder unless a test names one.
- **Chromium goes on using a connection already made on an accepted certificate,** for anything in the space, without raising `certificate-error` again. So the exception's limits can't rest on that event: `barred` checks every request to such a server, and taking an exception back calls `session.closeAllConnections()`.
- **Electron drops Chromium's "this site allows no exception" (HSTS).** `demandsChecked` asks by starting a plain-http request to the host on port 9: Chromium turns it into https for an HSTS host (a `redirect` on the request) and refuses the port (`ERR_UNSAFE_PORT`) for any other, before anything goes out. The end-to-end test uses a name under `.dev`, which Chromium ships knowing, pointed at the Mac with `--host-resolver-rules`.
- **`session.setCertificateVerifyProc` wasn't used** because Chromium caches its answers, so an exception couldn't be taken back.
- **Only one `onBeforeRequest` listener per session:** `watchRequests` registers it again, for every request, while the space has an accepted certificate, and with the narrow upload filter otherwise.
- **Electron's `webContents.focus()` brings the whole app forward on macOS.** A test that puts the cursor in a page therefore took the keys of whoever was typing at the Mac. The test bundle is told it may not (`takesKeyboard` on the engine, `mayTakeKeyboard` in `src/main/main.ts`), and shows its popups without making them the front window.
- **A page's rounded corners are Electron's to draw** (`setBorderRadius` on the view). The shell rounds the place underneath to the same radius (`src/core/frame.ts`); nothing taken from inside the app shows the two layers together.

## Working on it from another machine

- **Anywhere with Node 24 or newer:** `npm ci`, then `npm run typecheck` and `npm test`.
- **The end-to-end test** (`npm run e2e`) has only ever run on this project's Mac (Apple Silicon). It needs a desktop to draw on and `openssl` on the path. One check, the from-the-internet mark on a download, is macOS's own and is skipped elsewhere.
- **Its windows show on screen while it runs** and stay above other windows, because macOS doesn't draw the pages of a covered window. They don't take the keyboard.
- **Only a signed developer Mac can sign, install and check against 1Password:** `scripts/mac-build.sh` needs the Developer ID certificate and the notary profile in its Keychain, and the 1Password app.
- **What is built and what is planned next** is tracked in [`docs/roadmap.md`](../docs/roadmap.md).

## Where the open Phase 0 items plug in

- **S2, sign-in compatibility.** Popups are tabs to extensions here from the start (`src/engine-electron/engine.ts`, `wireOpens`), which is the fix the Microsoft 365 retest was waiting for. Manual verification signed in to Microsoft in the installed app on 2026-12-04 and closed that item. Still to try under S2: a security key, and the other portals on the roadmap's list.
  - **Google sign-in works when Bulkhead names itself.** Under bare Chrome's name Google let one account in and refused another ("This browser or app may not be secure"), in the same build and through the same pages, and telling it about the browser the way Chromium does (`src/core/client-hints.ts`) didn't change that. Told Bulkhead's own name on its sign-in host, the earlier Firefox-shape user agent let the refused account in on 2026-12-04, passkey from 1Password included, but caused `accounts.google.com` to serve legacy `WebLiteSignIn` instead of modern `GlifWebSignIn` (and triggered "Your browser is not supported anymore" on Gemini sign-in, `#20`). [D35](../docs/decisions.md#d35-google-accounts--gemini-sign-in-user-agent--client-hint-consistency) updates the named-host user agent to the Chromium-derivative shape with matching Chromium client hints (`GlifWebSignIn`, consistent `User-Agent` and `Sec-CH-UA*`), verified live on 2026-12-15 with Dan's real Google account and 1Password passkey through to `gemini.google.com`. Google's published rules still don't allow a browser built on an embedding framework, so this can change on its side. See [D5](../docs/decisions.md#d5-engine-electron-first-confirmed-by-spike-s1a-2026-12-02) and the [roadmap](../docs/roadmap.md#phase-4--teams--per-space-networking) for the engine fallback track if Google changes that policy.
- **S6, DRM through castlabs' Electron ([D13](../docs/decisions.md)).** Three places, each marked:
  1. `package.json`: the `electron` dependency.
  2. `scripts/mac-build.sh`: `vmp_sign`, which runs before Apple's code signing.
  3. `build/entitlements.mac.plist`: the entitlement Widevine needs.

  `src/engine-electron/distribution.ts` already waits for Widevine when the distribution has it. The fuses in `electron-builder.yml` have to be checked against what castlabs' signing service allows.
- **T11, a full workday of 1Password.** Once a minute the log records, for each open space, whether its native-messaging ports are still open and how much traffic passed. Use the installed app for a day and read `bulkhead.log`.

## Not built yet, and worth knowing

- **Agents:**
  - **The Mac's print panel can still be raised on purpose** from a lent page: by a page that prints from a frame it has just made by script and never loaded, or by an agent lent a page with scripts that makes a script world of its own. Electron gives an app no way to refuse the panel. One click dismisses it ([D20](../docs/decisions.md#d20-a-lent-page-is-kept-live-out-of-sight-and-asks-nothing-of-you)).
  - **A file field in a frame from another site** isn't covered by what keeps file panels off your screen. On a lent page you are watching, an agent's click on one can bring the panel up.
  - **No MCP tool answers a page's question** (`alert`, `confirm`) **or puts a file in a file field.** For an agent that uses only MCP, a question is answered no. An agent on CDP can answer, and one on this Mac that was lent the page with scripts can name a file.
  - **A read-only agent that listens to the page** hears a question it isn't allowed to answer, so the page waits the full 60 seconds for its "no".
  - **Nothing keeps the Mac awake while something is lent.** If the Mac sleeps, so do its agents' pages.
  - **A lent tab's placeholder has no picture of the page.** Click it to watch.
  - **What a scripted agent's scripts changed in a page stays changed after Return,** until the page is reloaded. Nothing offers the reload.
  - **A page whose *Copy* button copies the older way** (`execCommand`, which asks nobody) **still writes the Mac's clipboard** when an agent clicks it. No lent page can read the clipboard.
  - **Your extensions still run in a lent page.** A password manager's menu doesn't open there: it is a frame of the extension's own, a lent page loads none, and one left open is emptied as the page is lent ([D19](../docs/decisions.md#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies)). So one that fills only on a pick has nothing to pick there. One that fills a field by itself when it gets the focus, or draws its menu as part of the page, still does. This is tested with a stand-in extension whose menu is a frame of its own, as 1Password's is; the real extension on a lent page hasn't been tried.
  - **Taking control stops an agent acting, not looking.** What you type into a lent page is the agent's to see: all of it for an agent lent the page with scripts, and for any other everything but what is in a password field. Return the page before you type a secret. the maintainer kept this: to stop an agent looking, return the page ([D23](../docs/decisions.md#d23-while-you-drive-a-lent-page-its-agent-can-still-see-it)).
  - **Requests a page's workers make** aren't held to a grant's list of sites; the page's own are.
  - **The kill switch leaves tokens and pairings in place.** Taking an agent's way in away is *Take Its Token Away* or *Unpair…*, in its menu. the maintainer kept this ([D25](../docs/decisions.md#d25-the-kill-switch-leaves-tokens-and-pairings-alone)).
  - **Turning MCP off takes nothing back.** It shuts every way in and leaves what is lent, tokens and pairings. What is lent on this Mac waits out of reach, and comes within its agent's reach again when MCP is turned on; the window says so both times. What is lent to another machine comes back after 30 seconds. The kill switch is what takes things back.
  - **ZeroTier and Tailscale haven't been tried between two machines.** Both were recognised on a real Mac, and pairing and lending worked over its Tailscale address with the helper on the same Mac. On a Mac that is on both, a pairing code names the ZeroTier address first: a machine that is only on Tailscale pairs with `--bulkhead-host <address>`. They are recognised by rule: a 100.64.0.0/10 address on a tunnel interface is Tailscale, and a private or 100.64.0.0/10 address on a `feth…` or `zt…` interface is ZeroTier. An overlay network that isn't recognised shows beside *Private LAN* under *MCP Listen On*, and nothing listens there unless that is ticked. Another VPN's address counts as a private LAN.
  - **Nothing listens on IPv6,** or on a public address.
  - **If another app already holds ⌃⌥⌘.,** Bulkhead says so and doesn't take it. The button, the menu, and the key while Bulkhead is in front still work. The key can't be changed yet.
  - **Counts beside the toolbar's icons** aren't built; the agent line under them is.
  - **Not tried between two machines.** Remote warp is tested with the helper running on this Mac, over this Mac's loopback address standing in for a network. Pairing a helper on the remote host is the first thing to try by hand.
- **Certificates that can't be checked:**
  - *Open Anyway* isn't offered in the companion panel or in a sign-in popup. Open the server in a tab of the same space first. The exception is the space's, so the panel should then open it too, unless its group is incognito; that hasn't been checked.
  - A device that only speaks old versions of TLS still can't be opened. That is a different refusal (`ERR_SSL_VERSION_OR_CIPHER_MISMATCH`), not a fault in a certificate.
  - A page of such a server gets no site icon, and a service worker of its own can't reach it: a request that comes from no page isn't covered by the exception.
  - *Not verified* stays for the rest of the session even if the device is given a proper certificate meanwhile.
- **The sign-in box isn't offered in a sign-in popup** (a sized window): a server that asks there is refused.
- **Downloads:** nothing warns about a kind of file before it's saved, a download that broke off can't be picked up again, and the list isn't kept after a quit. The files stay where they were saved.
- **Only the debugging switches are refused.** Electron's documentation lists others it takes from whoever starts the app, among them a proxy, a network log and ignoring certificate errors. What they do in Bulkhead hasn't been looked at.
- **A menu for the 1Password extension's own right-click items and keyboard shortcuts.**
- **Links from other apps** (Teams, Outlook) don't open in Bulkhead yet: it isn't registered as a browser.
- **A site can still tell this isn't Google Chrome,** if it looks. Google's sign-in did, and refused an account until Bulkhead named itself there (see S2 above). Where another sign-in page refuses the browser, start here:
  - `window.chrome` exists but has none of Chrome's own entries (`app`, `csi`, `loadTimes`). Electron doesn't have them.
  - No passkeys kept by the Mac itself (Touch ID): a site is told there is no built-in authenticator. A security key hasn't been tried yet (part of S2).
  - No Widevine until S6.
  - A page is told only the first of the Mac's languages (`en-US`), where Chrome adds the plain language after it (`en-US, en`). The header can be changed but not what a page's script sees, and the two have to agree.
  - A site that hasn't been given a notification answer reads as refused, not as unasked.
