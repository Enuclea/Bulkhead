# Decisions

Each entry gives the decision, why it was made, and what it changes. Recorded 2026-12-01.

## D1. Audience: one user first, then techs, maybe source-available later

**Decision.** Build for one daily user, the maintainer. Design for techs from the start wherever that's cheap. An source-available release is possible if it's a hit.

**Why.** Bulkhead is designed first for solo operators and small MSP teams, then scales to multi-technician practices.

**What it changes.**
- Phase 1 is a single-user daily driver. No multi-user features until techs join.
- Config mirroring and golden templates (D4) are designed in from the start, because they're how a new tech gets set up in minutes.
- The repo never holds client data. Real client config lives outside the repo, and examples use fictional companies.
- Only permissively licensed dependencies (MIT, Apache-2.0, BSD), so a later source-available release doesn't need a rewrite. The license gets picked when the repo goes public.
- A Chromium fork is a poor fit for a one-person shop: 100+ GB checkouts, multi-hour builds, and a rebase every four weeks. It stays the fallback, not the plan (D5).

## D2. 1Password shared lock is required

**Decision.** Unlocking the 1Password app once must unlock 1Password in every space. A sign-in or unlock per space is not acceptable.

**Why.** With a dozen client spaces, anything else is a dozen unlocks.

**What it changes.**
- 1Password becomes the gate for the engine decision ([spike S1](roadmap.md#shipped-in-v010-public-alpha-macos-apple-silicon)).
- Shared lock runs through the 1Password desktop app. The app only connects to browsers whose code signature it trusts. On macOS that means a properly signed app, added to the 1Password app's list of additional browsers.
- So Apple Developer ID signing is needed from the first spike, not just at release.
- Electron has no native messaging, so a plain extension can't reach the app. Spike S1 tests building that bridge ourselves. See [architecture](architecture.md#1password-plan).

## D3. macOS only

**Decision.** macOS on Apple Silicon only, until the browser is a hit or growth demands a port. Techs will be encouraged to work on Macs.

**What it changes.**
- One platform to build and test:
  - Touch ID for 1Password
  - Keychain for cookie encryption
  - the Screen Recording permission for capture
  - macOS default-browser registration
- Distribution is a signed, notarized DMG (auto-update is not implemented yet).
- **Update (`v0.1.x` → `v1.0`):** macOS Apple Silicon remains the first shipped release (`v0.1.0`), and a Windows build (with Azure Artifact Signing setup in progress) is now on the [v0.1.x → v1.0 roadmap](roadmap.md#near-term-v01x-to-v10); Linux remains out of the current plan (notes stay in [research](research.md)).

## D4. Templates are golden images

**Decision.** A template group is the single source of truth. Every space it's placed in shows exactly the template, and changing the template updates every placement immediately.

**Rules.**
- **Placements are read-only.** A space can't add, remove, reorder or re-mode an app inside a placement.
- **Editing from any placement edits the template,** and the editor says how many spaces will change.
- **Per-space differences come only from space variables** (`{{tenant.domain}}`, `{{tenant.id}}`) and the space's own identity and settings. If one client needs something extra, it goes in a local app beside the template group.
- **A missing variable is flagged** on the app ("needs tenant.domain") instead of opening a broken URL.
- **Removing an app from the template removes it from every space.** Sign-in sessions stay, because they belong to the space, not the app.
- **Every template change is versioned.** You roll back the template, never a single space.
- **Detach is an explicit, one-way action.** It turns one placement into a local group that stops updating.
- **The golden image spans machines too.** When techs join, templates come from the team config source, so every tech sees the same template.

## D5. Engine: Electron first (confirmed by spike S1a, 2026-12-02)

**Decision.** Build on Electron behind an engine adapter. Spike S1 confirms or reverses this.

**Why.**
- D1: one person, building in TypeScript with Claude Code, not C++ against a 100 GB tree.
- D3: one platform.
- The product's value is mostly the model and the UI, and Electron makes those cheap.

**Confirmed.** Spike S1a ran on a signed developer Mac with the real 1Password extension in three isolated spaces:
- One unlock of the 1Password app unlocked all three within 8 ms.
- Locking it locked all three within 142 ms.
- The extension's inline menu filled a login.
- Each space's 1Password process costs about 105 MB.

D2 is met with the real extension, so the native-fill fallback (S1b), CEF and a fork are not needed for 1Password.

**Since then:**
- A real sign-in stays in its space (T7).
- Passkeys work (T9).
- Saving a new login (T8) works too. It first failed because Electron has no `chrome.webNavigation`; the spike now provides it, and the retest passed.

A real build has to provide `webNavigation` the same way.

**Still to check:** a full workday (T11).
- S3 (warp) and S4 (lifecycle) have passed on the Mac without reversing this.
- S2 (sign-in compatibility) still could.

## D6. Footprint: small by rule

**Decision.** Keep the app layer light, with no large imports. Budgets are checked in Phase 0 and enforced in CI:

| Measure | Budget |
|---|---|
| DMG download | ≤ 120 MB |
| Installed app | ≤ 300 MB |
| Idle memory, no tabs | ≤ 250 MB |
| A space you haven't opened this session | ~0 MB |
| Shell UI JavaScript | ≤ 250 KB gzipped |
| Direct production dependencies | ≤ 12 |

**Why.** Past Electron apps have felt heavy. Most of that weight is a second Chromium running beside your browser, plus bloated JavaScript. For Bulkhead, Chromium *is* the browser, and it replaces Wavebox rather than adding another engine. The rest is in our control.

**What it changes.**
- The shell UI uses Preact with signals instead of React.
- The MCP server and CDP proxy are written directly, not on a web framework.
- Builds are Apple Silicon only, with English-only locales.
- Spaces are created lazily and put to sleep when idle.
- Every new production dependency needs a written reason in its pull request. Details are in [architecture](architecture.md#footprint).

## D7. Remote warp: one-time codes, pinned TLS, nothing listening by default

**Amended by [D8](#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp) (2026-12-04):** the one-time code is now used once per agent, to pair it, not once per warp.

**Carried further when Phase 2 was built (2026-12-04):** a dropped connection gets 30 seconds ([D16](#d16-a-dropped-connection-gets-30-seconds)), the kill switch takes over from *Stop all* ([D17](#d17-the-kill-switch-has-one-key-for-the-whole-mac)), and the three modes apply to agents on this Mac as well ([D19](#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies)).

**Amended by [D22](#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose) (2026-12-05):** Bulkhead listens for remote agents only on the networks ticked under *MCP Listen On*, on each of this Mac's addresses there, and not at all while MCP is off. It no longer picks an address by itself.

**Decision.** An agent on another machine gets a warped tab through a one-time code made for that warp. Recorded 2026-12-02.
- The code carries Bulkhead's address, a one-time secret and the fingerprint of Bulkhead's TLS certificate.
- Bulkhead listens for remote agents only while a code is unused or a tab is lent.

**Why.**
- Headless agents run headless on a different machine from the daily driver, where the maintainer works and 1Password lives. Driving a browser through a remote session is friction, and it takes the browser out of sight.
- A standing network token would be the weakest point. A per-warp code that dies at pull back means a compromised machine on the network finds nothing to connect to.
- One paste has to be enough. The code carries what TLS pinning needs, so there's no certificate setup on either side.

**What it changes.** This follows the initial design spec, with three adjustments:
1. **Format.** The code is `bhk1_` plus base64url JSON rather than `bhk_<host>_<otp>_<fp>`. Host names and IPv6 addresses can contain the separator.
2. **Three modes, not two.**
   - **Read-only.**
   - **Interactive:** input and navigation, but no scripts, so web-storage tokens stay in the page.
   - **Interactive + scripts:** what Playwright needs. It can read anything the page can, and the UI says so.
3. **A helper on the agent's machine** (`bulkhead-connect`) does the pinning. Playwright can't pin a self-signed certificate, and the helper gives agents an ordinary local CDP address.

**Details** are in [architecture](architecture.md#remote-warp) and [concept](concept.md#agent-area-and-warp):
- grants and when they end
- allowed sites, enforced by the browser
- the banner and Stop all
- failed-attempt handling

## D8. Remote agents pair once, and hold nothing without a warp

**Narrowed by [D22](#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose) (2026-12-05):** Bulkhead listens as below, and then only on the networks ticked under *MCP Listen On*, and never while MCP is off. No pairing code is made while nothing could listen for it.

**Confirmed by the maintainer (2026-12-05):** a pairing is the standing arrangement with an agent, and it is ended only by unpairing ([D25](#d25-the-kill-switch-leaves-tokens-and-pairings-alone)).

**Decision.** Recorded 2026-12-04; it amends D7. design note: "I suspect a one time handshake is good middle ground as long as we can guarantee an agent has access to nothing if a warp isn't sitting in their hands."
- **Pair once per agent.** You make a pairing code for a named agent from your config and paste it into `bulkhead-connect` on that agent's machine. Three agents on one remote host are three pairings, each with its own key.
  - The two sides swap keys. The helper makes its own key pair, and each side pins the other's certificate.
  - Pairing lends nothing.
- **After that, warping needs no code.** *Warp to Nightly* lends the item, and Nightly's helper connects with its paired key.
- **No warp in hand: no access, and no connection.**
  - Bulkhead listens only while a pairing code is waiting or a remote agent holds something. With nothing lent to any remote agent, nothing listens, as in D7.
  - While it listens, it accepts only a paired agent that holds a grant at that moment. The agent's certificate is checked in the TLS handshake, before anything else is read, so a paired agent with nothing lent is turned away there.
  - When an agent's last grant ends, its connection is closed. The listener closes as soon as no remote agent holds anything.
- **Unpairing** forgets the agent's key at once and returns anything it holds.

**Why.**
- **Realistic use.** The remote host's agents run unattended. A code per warp means going to the remote host, or into a remote session on it, every time, which is the friction remote warp exists to remove.
- **D7's guarantee still holds whenever nothing is lent:** a machine on the network finds nothing to connect to.
- **What a pairing key changes.** A stolen key works without a new code. But it works only while that agent holds a grant, and only for what that grant holds, under its mode and allowed sites. That is about as much as a per-warp code taken in flight would give.
- **A key is stronger than a shared secret.** With mutual TLS and pins on both sides, the helper's private key never leaves the agent's machine, and after pairing no secret crosses the network.

**What it changes.**
- **D7's per-warp code becomes a pairing code,** used once per agent. It keeps the same format (`bhk1_`, address, one-time secret, certificate fingerprint) and the 90-second expiry.
- **When Bulkhead listens.** D7's "only while a code is unused or a tab is lent" becomes "only while a pairing code is unused or something is lent to a remote agent".
- **The helper runs as a service** on the agent's machine. It tries to connect every few seconds and is refused until something is lent to its agent.
- **Pairings live in Bulkhead's saved state, never in the config,** like accepted certificates. An exported config never carries a key.
- **Mode and allowed sites are chosen at each warp.** The defaults come from the agent's entry and the space's agent policy.

**Details** are in [architecture](architecture.md#remote-warp) and [concept](concept.md#agent-area-and-warp).

## Phase 2 decisions: D14 to D21

Recorded 2026-12-04, as Phase 2 was built.
- **D14 to D18** settle the items the roadmap listed as "to settle" for Phase 2. Each is settled as the roadmap proposed it.
- **D19 to D21** record three choices the build had to make that the documents had left open. Each takes the stricter of the readings available.

**About the numbers.** D9 to D13 are not in this file. The code and the app's README refer to two of them: D11 (the tab lifecycle's defaults) and D13 (castlabs' Electron for DRM media). Those records are the maintainer's to write down, and nothing here guesses at them. Phase 2 starts at D14 so that their numbers stay free.

## D14. Scheduled agents hold a standing grant, where the space opts in

**Decision.** An agent that works with nobody at the Mac gets what you lent it by hand and nothing else. A space opts in to more with a *standing grant*.
- **The opt-in is an entry in the space's agent policy.** It names one agent and one app or one app group of that space. It may name a mode and a list of sites. Without a mode it means read-only.

  ```yaml
  agent:
    standing:
      - { agent: ag-nightly, app: app-contoso-fw, mode: read_only }
  ```
- **The entry lends nothing.** You still lend that app or group to that agent yourself, once, through the same sheet as any warp. The sheet says beforehand that this one would stay.
  - Lent with no more than the entry allows (its mode or less, inside its sites), it is a standing grant.
  - Lent with more, it is an ordinary grant and ends like one.
- **A standing grant stays.** It doesn't end when its agent disconnects or leaves it unused. Bulkhead lends it again each time it starts, as long as the space still opts in, the agent is still in the config and, for an agent on another machine, it is still paired.
- **It ends when you say so, or when the opt-in goes:**
  - Return, *Return All* and the kill switch end it.
  - So does removing the entry, narrowing it below what was lent, removing the agent, or unpairing it.

  Once it has ended, nothing lends it again but you.
- **It is always in view.** It sits in the agent area like any grant and is marked *Standing* there, in its menu and on the bar while you watch it. It is in the activity log. *Take Control* and *Return* work on it as on anything lent.
- **A tab can't be a standing grant.** Only what the config can name: an app or an app group.

**Why.**
- the maintainer's rule for scheduled and background agents: opt-in per space, never a silent takeover.
- **Two hands, not one.** The config says what *may* stand. Lending it is still something you do in the window. So a config that is edited by hand, imported, or (in Phase 4) pushed from a team source can never hand an agent a session by itself.
- **It keeps the cost in sight.** For an agent on another machine, a standing grant is the one thing that keeps Bulkhead listening with nobody at the Mac ([D8](#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp)). One app, read-only where that is enough, is the narrowest thing that does the job. That is why an entry that names no mode means read-only.

**What it changes.**
- `agent.standing` in a space's policy. An entry that names more than one thing is an error. An entry for an agent the config doesn't have is dropped with a warning.
- Standing grants you made are remembered in Bulkhead's saved state, never in the config, and are forgotten the moment they end.
- While a standing grant to an agent on another machine lasts, the listener for other machines stays open. Who gets in is unchanged: a paired key, checked as the TLS handshake ends, for what that grant holds and nothing else.
- An ordinary grant never comes back by itself. After a restart, nothing is lent except standing grants.

## D15. A lent group stays as it was lent

**Decision.**
- **What an agent holds is what it was lent.** An app or an app group is lent with its apps as they stand at that moment. If its template changes while it is lent (an app added, removed or pointed somewhere else), the lent placement stays as it was. An app that left the template keeps its page until it comes back, and goes then. An app that joined isn't the agent's.
- **It catches up when it returns.** The moment the grant ends, the placement follows the template again.
- **A lent template placement can't be detached** into a local group until it's back.
- **Apps that aren't open are lent closed.** The agent sees each as a closed entry. One opens when the agent asks for it, in the space's own identity and in the agent's hands. They don't all open at once.

**Why.**
- A page must never change, close or appear under an agent that is working on it.
- A template is one edit away from every client. An edit made for another reason must not widen what an agent already holds.
- Opening a whole group at once would start pages, and sign-ins, that nobody asked for.

**What it changes.**
- A grant keeps its own list of apps. The config is read for it when it is lent, and not again until it ends.
- An agent may open a closed app of its grant and may close tabs it opened itself. It can't close what it was lent.

## D16. A dropped connection gets 30 seconds

**Decision.** A grant to an agent on another machine doesn't outlast the agent.
- **30 seconds to arrive or come back.** If the agent has no connection for 30 seconds, counted from the moment it was lent or from the moment its last connection dropped, the grant returns.
- **10 minutes unused.** If the agent is connected but does nothing with the grant for 10 minutes, it returns.
- **Only the same key counts.** Coming back means the paired key presenting itself again and passing the same check as the first time. Nothing is remembered about the old connection.
- **A standing grant ([D14](#d14-scheduled-agents-hold-a-standing-grant-where-the-space-opts-in)) is the exception,** and the only one.
- **A grant to an agent on this Mac doesn't end by itself.** It stays until you return it or Bulkhead quits.

**Why.** Under [D7](#d7-remote-warp-one-time-codes-pinned-tls-nothing-listening-by-default) a disconnect returned the tab at once, because a code couldn't be used again. A paired key can reconnect, and overlay networks such as ZeroTier do drop. Thirty seconds rides out a dropped link without leaving a session lent to an agent that has gone.

**What it changes.**
- When a grant returns this way, the window says which one and why, and the activity log records it.
- While the grant waits, Bulkhead is still listening for that agent. The wait is short for that reason.

## D17. The kill switch has one key for the whole Mac

**Confirmed by the maintainer (2026-12-05):** the kill switch leaves tokens and pairings, as below ([D25](#d25-the-kill-switch-leaves-tokens-and-pairings-alone)).

**Decision.**
- **The key is ⌃⌥⌘. (Control-Option-Command-period).** Command-period is the Mac's "stop". Bulkhead registers the key with macOS for the whole system, so it works when another app is in front.
- **If another app already holds that key,** macOS refuses the registration. Bulkhead then says so in the window and in the log. The kill switch still works from the *Agents* menu, from the button at the top of the agent area, and by the same key while Bulkhead is in front. Bulkhead never takes a key from another app.
- **What it does, at once and in this order:**
  1. Everything lent comes back from every agent, on this Mac and elsewhere, standing grants included.
  2. Every agent's connection ends: CDP, MCP and remote.
  3. Every pairing code that was waiting is cancelled, and the listener for other machines closes.
- **What it leaves:** tokens and pairings. An agent can connect again afterwards and finds nothing of yours. Taking an agent's way in away for good is *Take Its Token Away* or *Unpair*, in its menu.
- An agent's own tabs, in its own space, stay open. The agent is disconnected from them like everything else.

**Why.**
- It has to work when Bulkhead isn't the app in front, which is exactly when an agent is working unwatched.
- It takes over from the spike's *Stop all remote*, and covers agents on this Mac too.
- It keeps tokens and pairings so that pressing it costs nothing. A switch that means pairing three helpers again afterwards is a switch you hesitate to press.

**What it changes.**
- A system-wide shortcut, registered when the app starts and released when it quits. The test build never registers it, so a test run can't take a key from whoever is at the Mac.
- The kill switch is one cut for everything: no page is still in an agent's hands while the others come back.

## D18. The agent line sits under the toolbar's icons

**Decision.**
- **The agent line is at the right end of the app bar's row,** which is the row just under the toolbar's icons, in every space. It has a fixed place and a fixed height and is there with no agent connected, so nothing in the window moves when an agent speaks.
- **Counts, when they are built, go with the toolbar's icons above it.** The line itself carries only what agents say. (Global counts subsequently shipped in `v0.1.0`; see [Shipped](roadmap.md#shipped-in-v010-public-alpha-macos-apple-silicon).)
- **What a post may be** is as the roadmap set it: one line of plain text, 80 characters at most, drawn as the dot of the space it's about, the agent's name, and the text. The name, the colour and the dot are Bulkhead's, from the config and from what is lent. Nothing an agent sends can set them.
- **The numbers:** one post every 4 seconds for each agent. One that comes sooner waits, and a newer one replaces it. The last 24 posts are kept for the list behind the count.

**Why.** the maintainer placed it: "the notification/icon area top right". Putting it in the app bar's row costs no height.

**What it changes.**
- A post's text is put into the window as text. No part of it is ever read as markup, a link or a picture, and characters that would turn the text around or break the line are removed before it is shown.
- A post can be about a tab only if the agent holds that tab. Otherwise it has no dot.

## D19. Every agent is lent to in a mode, and no mode reads cookies

**Confirmed by the maintainer (2026-12-05):** three of the choices below were put to the maintainer and kept as built.
- An agent goes on seeing a lent page while you drive it ([D23](#d23-while-you-drive-a-lent-page-its-agent-can-still-see-it)).
- The sheet starts an agent on this Mac at *Interactive + scripts* ([D24](#d24-an-agent-on-this-mac-is-lent-to-with-scripts-unless-you-choose-less)).
- Your password manager's menu stays shut on a lent page until the page is returned ([D26](#d26-a-session-is-not-a-key-your-vault-stays-out-of-a-lent-page-until-it-is-returned)).

**Decision.**
- **Every grant has a mode, for agents on this Mac too.** [D7](#d7-remote-warp-one-time-codes-pinned-tls-nothing-listening-by-default) gave modes to remote grants only. The three are the same: *Read-only*, *Interactive* and *Interactive + scripts*.
- **Each mode is a list of what is allowed.** Whatever isn't on the list is refused. The debugging protocol grows with every Chromium, and a list of what's refused would miss what's new.
  - *Read-only* and *Interactive* see the page's surface: pictures of it and its accessibility tree. They don't get its markup, its network traffic or its console.
  - *Interactive + scripts* is what Playwright needs. Its scripts run as the page.
- **Every warp from the window goes through a sheet first:** to which agent, in which mode, on which sites, and what you ask of it. Nothing is lent until you press *Lend*. What the sheet starts with:

  | The agent | Mode | Sites |
  |---|---|---|
  | On this Mac | Interactive + scripts | any, unless the space names sites |
  | On another machine | its `remote_mode`, or Interactive | always a list: yours, the space's, or the site of the page being lent |
  | Under a standing opt-in | the entry's, or Read-only | the entry's, within the space's |

- **No mode reads or changes cookies through the debugging protocol.** A space's policy has a `cookie_access` setting. This build refuses `true` for it, with a warning, and leaves it off.
- **An agent on another machine gets less again:** no file from this Mac can be put into a page, its key presses can't copy or paste, and it can never open a tab of its own.
- **No lent page may read the Mac's clipboard,** whoever it is lent to, and a lent page that asks to write to it is refused as well. What remains: a page whose *Copy* button copies the older way (`execCommand`), which asks nobody, still writes to it when an agent clicks the button.
- **Your password manager's menu doesn't open on a lent page,** whoever is driving it. A password manager shows its menu as a page of the extension's own, in a frame over the page, and a pick in it fills from your vault. A lent page loads no frame that isn't on the web. A menu that was open as the page was lent is emptied before the agent is given any way in to the page. To fill a password, sign in before you lend, or return the page first.

**Why.**
- An agent should be able to act *as* a session and never take the session away. Session cookies are how it would be taken away.
- Nobody has asked for an agent to read cookies. Building the "on" side would hand an agent the session cookies that a page's own scripts can't read, which is the one thing the bridge exists to prevent. If a case for it turns up, it is a decision of its own.
- One set of modes for both kinds of agent means one policy to read, test and trust.
- An agent never uses your vault ([architecture](architecture.md#agent-bridge)). A pick in a password manager's menu is a fill from it, and nothing in the protocol marks an agent's click as other than a person's. So the menu isn't there to be clicked.

**What it changes.**
- The policy is one file, `app/src/core/agent-policy.ts`. Every command from every agent passes through it, however it arrived.
- `cookie_access: true` in a config loads with a warning. Nothing else about that config changes.
- The limit that remains is stated where you choose the mode. A scripted agent can read what the page's own scripts can, including sign-in tokens some sites keep in web storage, and what its scripts changed in the page stays changed after Return until the page is reloaded.
- **Taking control stops an agent acting, not looking.** While you drive a lent page its agent goes on seeing it: all of it for an agent lent the page with scripts, and for any other everything but what is in a password field. A secret you type into a page while it is lent is the agent's to read. Return the page first.
- **Your extensions still run in a lent page.** A password manager that fills only on a pick in its menu has nothing to pick there. One that fills by itself when a field gets the focus, or that draws its menu as part of the page itself, still does, for an agent's click as for yours.
- **Tried with a stand-in, not with 1Password itself.** The end-to-end test's extension shows its menu the way 1Password's does (its own page, in a frame). The real extension on a lent page is for the signed build.

## D20. A lent page is kept live out of sight, and asks nothing of you

**Decision.**
- **A page in an agent's hands that you aren't watching is kept in a window of its own that is never shown.** It is no part of your window. That window has no frame and can't take the keyboard or a click. It exists only while something is lent.
- **While an agent has a debugging channel on a lent page, the page counts as the page in front,** whatever your window and your screen are doing. This is Chromium's own switch for automation (focus emulation). Bulkhead switches it on and off itself. An agent's request to change it is answered as done and never sent.
- **A lent page is always awake.** It isn't slowed down, frozen or put to sleep while it is lent.
- **A question a lent page asks puts no box on your screen** (`alert`, `confirm`, a page that asks before it is left):
  - The agent is told of it in the protocol's own way, and an agent lent it as Interactive or more may answer.
  - If no answer comes within 60 seconds, or nobody was listening, the answer is no. An alert is closed.
  - It is also answered no when the page comes back or you take control, so a page is never left stuck on something you can't see.
  - A page of yours, and a lent page you have taken control of, get the box as before.
- **A file field puts no panel on your screen while an agent drives.** An agent that listens to the page is told that a chooser was wanted. An agent on this Mac that was lent the page with scripts may then name the files itself; for any other agent the click does nothing. An agent can't get the panel back, by asking for it or by switching off the part of the protocol the switch depends on. While you have taken control, a file field opens its panel as on any page.
- **A lent page's own `print()` does nothing while only an agent is at it,** in the page and in every frame of it that was loaded, and by its older name too (`document.execCommand('print')`). The Mac's print panel is modal for the whole app. An agent that wants the page on paper asks for a PDF, which comes back in its reply.

**Why.** The first build kept such a page far outside the window's edge. Measured on Electron 45.5 (Chromium 156), that was wrong twice over, and an agent's click could fail to land:
- Electron hides a view that lies wholly outside its window. The page drew about one frame a second and its paints never arrived.
- A page that has just navigated starts as its window is. In a window that is covered, minimised or behind a locked screen, that is hidden: no frame and no first paint. Chromium drops input to a page until its first paint.
- A view inside a window is drawn at the full rate, 61 frames a second measured, even when that window is never shown. With focus emulation on, so is a frame from another site, which runs in a process of its own.

A box or a panel from a lent page would also be a way for a page you aren't looking at to interrupt you, and it would stop the agent until you came back. Measured for the two panels:
- **The print panel** comes up on the screen even from the window that is never shown. While it is up the page stops answering and the app can't so much as quit.
- **A file field's panel** can't come up from the window that is never shown (the field is told "cancelled"). From a page you are watching it would come up over your window.

**What it changes.**
- Agents work the same whether the window is in front, covered or minimised, or the screen is locked.
- **A lent page costs what a page in front costs,** in memory and in power, for as long as it is lent. Nothing keeps the Mac itself awake. If the Mac sleeps, so do its agents' pages.
- **No tool yet answers a page's question over MCP.** An agent that uses only the MCP tools has every question answered no. An agent on CDP can answer.
- **The dialog handling relies on the event Electron uses internally** to hand a page's dialog to the app, which isn't part of its documented interface. If a later Electron hands dialogs over another way, the log says so once at start, and the end-to-end test fails.
- **A file field in a frame from another site isn't covered.** Such a frame runs in a process of its own, which the switch doesn't reach. In the window that is never shown its panel can't come up. On a lent page you are watching, an agent's click on such a field can bring the Mac's file panel up over your window. Whether to pick a file there is still yours to decide.
- **While an agent drives, the engine holds the protocol's Page domain on for the page,** because Chromium's switch for file choosers only works with it (measured). An agent's request to switch the domain off is answered as done, and from then on the agent hears nothing of the page, which is what it asked for.
- **The print panel can still be raised on purpose.** Electron gives an app no way to refuse the panel itself, so `print()` is stood in for inside the page. Two ways round that are known and left open, because closing them would mean altering far more of every page you open:
  - a page that prints from a frame it has just made by script and never loaded, where Electron runs nothing of the app's
  - an agent lent a page as *Interactive + scripts* that makes a script world of its own, where `print()` is the browser's

  Either puts one panel on the screen, which one click dismisses. Neither reaches anything.
- **Every page carries the stand-in,** lent or not, since a page is lent without loading again. On a page of yours it asks and then prints as before.

## D21. Agents on this Mac: one token each, on loopback, only while a token exists

**Narrowed by [D22](#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose) (2026-12-05):** the listener is there only while MCP is on and *This Mac* is ticked under *MCP Listen On*. Otherwise nothing listens and no token is made.

**Decision.**
- **One token is one agent.** Who an agent is comes from its token and from nothing else in a request.
- **A token is shown once,** when you make it. Bulkhead keeps a salted hash of it, never the token.
- **Making a new token ends the old one at once,** and every connection made with it. *Take Its Token Away* does the same and leaves the agent no way in.
- **The listener is on `127.0.0.1` only, port 9333,** and only while some agent on this Mac has a token. With no token, nothing listens.
- **A web page can't use it.** A request that carries an Origin, or that a browser marks as a page's, or that names any host but the listener's own, is refused.
- **Whatever is wrong with a request, the answer is the same empty 404.**
- **An agent that leaves the config loses everything at once:** what it was lent, its own tabs, its token and its pairing.

**Why.**
- The roadmap asked for a token per agent. A shared token couldn't keep agents apart: each agent's reach is worked out from who it is.
- Nothing should listen without a reason, on this Mac as on the network ([D7](#d7-remote-warp-one-time-codes-pinned-tls-nothing-listening-by-default)).
- A local port is reachable by every program running as you, and by any web page that knows the port. The token answers the first, and the checks on the request answer the second.

**What it changes.**
- Tokens live in Bulkhead's saved state as hashes, never in the config. An exported config carries no token.
- An agent is given two addresses: MCP at `http://127.0.0.1:9333/mcp`, with the token in the `Authorization` header, and CDP at `http://127.0.0.1:9333/agent/<token>`, for clients that can only be given an address.
- Any program running as you that has an agent's token can use it. That is the trust a local agent already has, and it is why a token is one agent's and can be taken away at once.

**Details** for D14 to D21 are in [architecture](architecture.md#agent-bridge) and [concept](concept.md#agent-area-and-warp).

## the Phase 2 design review of Phase 2: D22 to D26

Recorded 2026-12-05. the maintainer read Phase 2 as it was built and settled the five calls that had been left to them. One changes the build ([D22](#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). The other four keep it as built, and say why (D23 to D26). None of the five is open any more. Words in quotation marks are from the Phase 2 design review, as it was sent to the build.

| The call | Settled as | Record |
|---|---|---|
| 1. An agent goes on seeing a lent page while you drive it | Kept. To stop it looking, return the page. | [D23](#d23-while-you-drive-a-lent-page-its-agent-can-still-see-it) |
| 2. The warp sheet starts an agent on this Mac at *Interactive + scripts* | Kept. Warping is where you decide. | [D24](#d24-an-agent-on-this-mac-is-lent-to-with-scripts-unless-you-choose-less) |
| 3. The kill switch leaves tokens and pairings in place | Kept. Taking those away stays a separate act. | [D25](#d25-the-kill-switch-leaves-tokens-and-pairings-alone) |
| 4. With no overlay network, Bulkhead listened on the LAN by itself | Changed. MCP has a switch and a list of networks, and a LAN is listened on only if you tick it. | [D22](#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose) |
| 5. Your password manager's menu stays shut on a lent page, even while you drive it | Kept, until the page is returned. | [D26](#d26-a-session-is-not-a-key-your-vault-stays-out-of-a-lent-page-until-it-is-returned) |

## D22. MCP has a switch, and listens only on the networks you choose

**Decision.** Two choices, the same wherever a menu offers them: the *Agents* menu, the agent area's own menu, and the *Bulkhead* menu. "MCP" here means every way an agent connects: MCP and CDP on this Mac, and remote warp from another machine.
- **MCP On.** From the review: "it's there if you want it". Turned off:
  - every agent is disconnected at once, on this Mac and elsewhere
  - nothing listens, and nothing starts to until it is turned on again: not after a restart, and not for a token, a pairing code or something lent
  - no token and no pairing code is made. Each is refused, with the reason.
- **MCP Listen On.** The networks Bulkhead may listen on. Each has a tick, and each is shown with this Mac's address on it:

  | Network | What listens there | As it comes |
  |---|---|---|
  | This Mac | the listener for agents on this Mac, on `127.0.0.1` ([D21](#d21-agents-on-this-mac-one-token-each-on-loopback-only-while-a-token-exists)) | ticked |
  | ZeroTier | the listener for other machines, on this Mac's ZeroTier address | ticked |
  | Tailscale | the same, on its Tailscale address | ticked |
  | Private LAN | the same, on its address on the local network | not ticked |

  Unticking one closes what was listening there and disconnects whoever came in that way, at once.
- **One network never stands in for another.** If this Mac is on none of the ticked networks, nothing listens for other machines. Bulkhead doesn't fall back to the LAN, or to this Mac's own address. The window says why, and names the network this Mac is on that isn't ticked.
- **Neither choice takes anything away.** What is lent stays lent, and tokens and pairings stay ([D25](#d25-the-kill-switch-leaves-tokens-and-pairings-alone)).
  - What is lent to an agent on this Mac waits, out of the agent's reach, until it can connect again. So does a standing grant ([D14](#d14-scheduled-agents-hold-a-standing-grant-where-the-space-opts-in)).
  - Anything else lent to an agent on another machine comes back by itself when the 30 seconds of [D16](#d16-a-dropped-connection-gets-30-seconds) run out, and the window gives MCP as the reason.
  - Lending is still yours to do while an agent can't connect. The sheet says first that it can't.
  - The window says what is still lent when MCP goes off. When MCP goes on, or a network is ticked, it says what that puts back within an agent's reach.
- **It isn't the kill switch.** *MCP On*, turned off, shuts every way in and leaves what is lent where it is. The kill switch takes everything back from every agent — and as hardened before `v0.1.0`, also latches MCP off until you explicitly re-enable it so existing tokens cannot reconnect automatically.

**Why.**
- **Which network a port is open on is a decision, and nobody was being asked.** The first build picked one address by itself: an overlay network's if this Mac was on one, and otherwise the LAN's. On a client's network or a hotel's, that put the listener, whenever it was open, in front of every machine there. Only a paired key gets past it ([D8](#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp)), but nobody had chosen to open it there. From the review: "Never silently fall back to plain private LAN unless explicitly selected by the user; default sensibly to local/overlay interfaces only."
- **The overlay networks are ticked as it comes** because that is how the maintainer's agents reach this Mac (from the remote host, over a private overlay network), and because an overlay network holds only machines that were joined to it. A LAN holds whoever is in the building.
- **A switch that is plainly off is easier to trust** than "nothing listens without a reason". Both hold now.

**What it changes.**
- **The two settings are kept in Bulkhead's saved state, not in the config,** beside tokens ([D21](#d21-agents-on-this-mac-one-token-each-on-loopback-only-while-a-token-exists)), pairings ([D8](#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp)) and standing grants ([D14](#d14-scheduled-agents-hold-a-standing-grant-where-the-space-opts-in)), and for the same reason. A config that is edited by hand, imported or (in Phase 4) pushed from a team source can never turn MCP on or add a network. The config has no setting for either.
- **They are changed in a menu at this Mac and nowhere else.** The window's page can't change them, and no agent can.
- **A setting is on the disk before it takes effect,** so a crash never brings back a wider one.
- **What was saved is read no wider than it was written.** With nothing saved, the settings are as they come. Anything saved that isn't exactly a setting is taken as the narrower one: MCP is on only if it says so, and listens only on the networks it names.
- **One listener for each address,** on port 9334: every address this Mac has on a ticked network, up to four for each network. This replaces the single address of [D7](#d7-remote-warp-one-time-codes-pinned-tls-nothing-listening-by-default). When they listen is unchanged: only while a pairing code is waiting or something is lent to an agent on another machine ([D8](#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp)).
  - A pairing code names one of them, and the pairing dialog lists the others.
  - `bulkhead-connect pair` takes `--bulkhead-host` and `--bulkhead-port`, for a helper that reaches this Mac by another of them. The pin in the code still decides who the helper is talking to, whatever address it was given.
- **How one network is told from another** (`app/src/core/listen.ts`; IPv4 only):
  - *Tailscale:* an address in 100.64.0.0/10 on a tunnel interface (`utun…`, `tailscale…`).
  - *ZeroTier:* a private address, or one in 100.64.0.0/10, on one of ZeroTier's interfaces (`feth…`, `zt…`).
  - *Private LAN:* a private address (10/8, 172.16/12, 192.168/16) on any other interface. Another VPN's address counts as this.
  - *Never offered:* a public address, a link-local one, IPv6, and a 100.64.0.0/10 address on an ordinary interface, which is a carrier's network and not Tailscale.
- **It is enforced in more than one place.** Each listener closes as the setting changes, and asks again for every connection and every request. The bridge drops every agent that may no longer connect. And for an agent that is kept out, every command is answered as if it held nothing.
- **A helper that is cut off is told only what concerns it:** that MCP keeps its agent out, or that the address it came in by is closed. It isn't told which other networks this Mac is on, or its addresses there.
- **The agent area says so:** *MCP off*, or *No network*, beside the kill switch, and the reason under each agent that can't connect.
- **An MCP tool stops at the step it is on when its conversation ends,** and nothing it found is given back. This was tightened while D22 was built, and it holds for a token that is replaced or taken away and for the kill switch too. What a tool had already sent to the page can't be called back.

**Limits.**
- **Not tried between two machines on an overlay network.** Telling ZeroTier and Tailscale apart is tested against made-up lists of interfaces, and was checked by hand on 2026-12-30 on a Mac that was on both. Pairing, lending and returning a page worked over its real Tailscale address, with the helper on the same Mac. If an overlay network isn't recognised, its address shows beside *Private LAN* in the menu, and nothing listens there unless that is ticked.
- **A ZeroTier network that gives out addresses outside the private ranges** isn't offered.
- **Nothing listens on IPv6.**

## D23. While you drive a lent page, its agent can still see it

**Decision.** This settles call 1 and keeps what [D19](#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies) built.
- ***Take Control* stops an agent acting on a page. It doesn't stop the agent looking.** While you drive a lent page its agent goes on seeing it: all of it for an agent lent the page with scripts, and for any other everything but what is in a password field.
- **To stop an agent seeing a page, return it.** From the review: "if you don't want the agent to see, Return/Recall the tab."

**Why.**
- Taking control is for working beside the agent. You step in to approve a prompt or correct a field, and the agent carries on from what it sees when you hand back. An agent that saw nothing while you drove would have to guess at what you had done.
- One rule is easier to keep than two: what is lent can be seen, and what is returned can't.

**What it changes.** Nothing in the build. It is said where you would need to know it: on the bar above a page you are driving, in [concept](concept.md#agent-area-and-warp) and in the app's README.
- A secret typed into a lent page is the agent's to read. Return the page first.

## D24. An agent on this Mac is lent to with scripts, unless you choose less

**Decision.** This settles call 2 and keeps the table in [D19](#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies).
- **The warp sheet starts an agent on this Mac at *Interactive + scripts*,** on any site unless the space names sites. From the review: "warping to an agent is the decision gate."
- **The sheet still asks every time.** Nothing is lent until you press *Lend*, and a narrower mode is one pick away.
- **The other two rows of the table stand.** An agent on another machine starts at its `remote_mode` or *Interactive*, always with a list of sites. A standing grant starts at the entry's mode or *Read-only*.

**Why.**
- Whether to trust an agent with a session is decided when you warp to it. A sheet that started narrower would ask a second question about the same decision every time, and a question asked every time gets clicked through.
- The agents on this Mac are the ones that drive with tools like Playwright, which can't work without scripts.

**What it changes.** Nothing in the build. The limit that comes with the mode is stated where it is chosen: a scripted agent can read what the page's own scripts can, including sign-in tokens that some sites keep in web storage.

## D25. The kill switch leaves tokens and pairings alone

**Decision.** This settles call 3 and confirms [D17](#d17-the-kill-switch-has-one-key-for-the-whole-mac). From the review: "pairing is the standing business arrangement; warp/Return/kill-switch is the active working gate, and revoking/unpairing stays separate."
- **A pairing, or a token, is the standing arrangement with an agent:** that it may be lent to at all.
- **Warp, Return and the kill switch are the working gate:** what the agent holds right now.
- **The kill switch shuts the working gate for every agent at once and leaves the arrangement as it was.** Ending the arrangement is a separate act, done for one agent at a time: *Take Its Token Away*, or *Unpair*.

**Why.**
- A token or a pairing reaches only what is lent. After the kill switch nothing is lent, so an agent that connects again finds nothing of yours.
- A switch that costs nothing gets pressed. One that meant pairing three helpers again would make you hesitate at the moment it matters.

**What it changes.** Nothing in the build. *MCP On* ([D22](#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)) treats tokens and pairings the same way: turned off, it disconnects every agent and keeps both.

## D26. A session is not a key: your vault stays out of a lent page until it is returned

**Decision.** This settles call 5 and keeps what [D19](#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies) built.
- **Your password manager's menu doesn't open on a lent page, whoever is driving it.** That includes you, after *Take Control*. It opens again once the page has been returned.
- **Lending a session never lends a key.** From the review: "Session access must never equate to key access". An agent acts as a session you signed in to. It is never given what would sign it in: not your vault, and not a fill from it.
- **An agent that needs credentials of its own gets separate 1Password service access,** set up outside Bulkhead. It never gets them from the browser's vault.

**Why.**
- Taking control doesn't stop an agent looking ([D23](#d23-while-you-drive-a-lent-page-its-agent-can-still-see-it)). A password filled into a page the agent can see, and with scripts can read, would be handed to it.
- A session ends: you return it, it runs out, or the site ends it. A password read out of a page doesn't end.
- Nothing in the debugging protocol marks an agent's click as other than a person's. A menu that opened for you would open for the agent.

**What it changes.** Nothing in the build.
- **To fill a password,** sign in before you lend, or return the page, fill it, and lend it again.
- **What remains is as D19 says.** An extension that fills by itself when a field gets the focus, or that draws its menu as part of the page, still does so in a lent page. The real 1Password extension on a lent page hasn't been tried; that is for the signed build.

**Details** for D22 to D26 are in [architecture](architecture.md#agent-bridge) and [concept](concept.md#agent-area-and-warp).


## D27. Three chrome themes (Slate, Graphite, Paper), System by default, never flipping websites

**Decision.** Bulkhead ships three window-chrome themes — **Slate** (default dark), **Graphite** (manual neutral carbon dark), and **Paper** (default light) — controlled by `defaults.theme` (`system` | `slate` | `graphite` | `paper`, defaulting to `system`) and **View → Appearance**.
- **`system` resolves to Slate when macOS is dark and Paper when macOS is light.**
- **Themes apply to Bulkhead's chrome only.** `nativeTheme.themeSource` is never set, so choosing Paper or Graphite never flips `prefers-color-scheme` for websites.
- **Shape grammar and glass tiles.** Ephemeral tabs use circular favicons (`50%`); promoted Apps and Spaces use ~27% rounded squares with deep OKLCH-tinted glass surfaces (`>= 4.5:1` contrast, replacing bright `#eef1f3` tiles in dark mode); agents use circles confined to the agent area. The space picker ships 12 gamut-clamped OKLCH swatches (6×2 grid) with custom HSV/hex under *Other…*.

**Why.**
- Technicians switching between bright offices and dim rooms want a light or deeper-dark chrome without breaking dark-mode SaaS consoles or flipping every site's appearance.
- A consistent shape grammar lets you distinguish tabs, promoted apps/spaces, and agents at a glance without reading labels.

## D28. Custom raster image icons for Spaces and Apps are main-process-only, 128×128 PNG, and invisible to agents

**Decision.** The Appearance panel offers **Choose image…** for both Spaces and Apps (including template-backed Apps, preserving template scope).
- **Main-process safe import.** The shell sends a `fromShell`-gated `pick-icon` command; the main process opens the native file dialog restricted to PNG and JPEG (`png`, `jpg`, `jpeg` — no SVG in v1), rejects symlinks/FIFOs/non-regular files via `lstat`, enforces a 5 MB max file size before reading, probes PNG `IHDR` / JPEG `SOF` headers to enforce `<= 8192×8192` pixels before `nativeImage` decodes (blocking decompression bombs), center-crops and resizes to `128×128` PNG (stripping EXIF/metadata), hashes the PNG (first 16 hex chars of SHA-256), and writes atomically (`0600`) inside `<configDir>/icons/` (`0700`).
- **Config reference & CSP-safe rendering.** `config.yaml` stores `icon: "image:<16hex>.png"`, validated strictly against `^image:[a-f0-9]{16}\.png$` (invalid `image:` refs warn and are dropped). The main process resolves valid refs to `data:image/png;base64,…` in `ShellState` (honoring `img-src data:`, zero `file://` paths in the renderer). Missing files degrade cleanly to Initials / Site icon.
- **Agent isolation.** Custom icon references, data URIs, and theme state exist only in `ShellState` and are never exposed to agent MCP tools (`list_tabs`, `snapshot`) or the activity log.

### D29. Opt-in global status bar counts, background space doze, and 30-second auto-warm (D6 opt-in exception)

- **Decision:** Apps can opt in to global unread counts (`count: true`, optional `count_from: auto | title | badge | notifications`). Non-zero counts render as up to six compact chips (space colour dot, app icon, tabular count pill, plus `+N` overflow menu) in the address row's `.tools` strip above the agent line ([D18](#d18-the-agent-line-sits-under-the-toolbars-icons)), and never set the macOS Dock badge.
- **Signals & isolation:** `title` parses conservative numeric prefixes (`(3) Inbox`, `Inbox (12)`, `(99+)`, `[5]`) while rejecting bare years and mid-title numbers; `badge` proxies `navigator.setAppBadge` / `clearAppBadge` in the page's main world and resolves without calling the native implementation so the Dock never leaks counts, accepting only main-frame IPC rate-limited per view; `notifications` counts hidden-page `Notification` / `showNotification` calls until the app is shown. `ShellState.counts` carries only the integer count, app/space identifiers, icon, colour, and `stale`/`lent` flags — never page title text. Service workers in every space run a preload suppressing `WorkerNavigator.prototype.setAppBadge/clearAppBadge` and frames synchronously wrap dynamically created same-origin `about:blank`/`srcdoc` subwindows paired with a 500 ms main-process `app.dock` backstop so there is no lasting Dock badge (<=0.5 s flash possible on exotic DOM routes outside the renderer patch list); `bulkhead:badge` uses trailing-edge 10/s coalescing so rapid bursts converge on the latest count, and `bulkhead:notified` requires both `Notification.permission === 'granted'` and main-frame origin. Lent apps freeze their chip as stale with the agent mark and remain tainted-stale after return until the user triggers a fresh reload/navigation (or wake), blocking timers planted while lent from spoofing counts; agent MCP responses and the activity log never expose counts. Incognito spaces never persist counts to `state.json` and are skipped by auto-warm.
- **Lifecycle (space doze & 30-second auto-warm):** Under normal memory, opted-in counted apps stay awake so alerts arrive reliably even when their space goes idle; idle spaces enter **doze** (sleeping non-counted tabs and unloading extensions while leaving counted apps live) and reload extensions on return. Under memory pressure, counted apps freeze like any other tab and their chip dims (`stale: true`) showing the last count. As an explicit opt-in exception to [D6](#d6-footprint-small-by-rule) (spaces open on demand), 30 seconds after launch Bulkhead quietly warms spaces that contain opted-in counted apps in background doze mode (loading only the counted apps, never extensions or other tabs) so unread counts appear without switching through every client space.

### D30. Always-present media controls, multi-source recency, lent-page audio boundaries, and global Silence hotkey

- **Decision:** Bulkhead renders a fixed-width (~232 px) `<MediaBar>` as the first item of `.tools` across all spaces and states so toolbar geometry never shifts when audio starts or stops. When multiple sources play concurrently, Bulkhead does **not** auto-pause earlier sources; controls follow the user-pinned source or the most recently started playing source (falling back to the most recently paused source within the media grace period, tiebroken by the active space).
- **Web-standards hook & global volume:** Each tab frame installs `watchMedia` in the main world via `contextBridge.executeInMainWorld` (preserving native `toString()`, zero site-specific DOM hacks, zero `executeJavaScript` from main). `MediaSession.prototype.setActionHandler` / `metadata` / `playbackState` are proxied; sites without MediaSession fall back to the most recently playing `HTMLMediaElement`. `HTMLMediaElement.prototype.volume` scales output by Bulkhead's global volume (`0..1`) while returning the page's own volume on reads; mute composes `global || space` via `effectiveMuted`.
- **Lent pages & isolation:** Lent sources appear with the agent mark so the user retains mute and global volume control, while transport commands (`play`/`pause`/`next`/`prev`) are refused with a notice ("Lent to X — take control first"). `ShellState.media` is shell-only and never exposed to agent MCP responses, snapshots, or the activity log; `Media.*`, `WebAudio.*`, and `Browser.*` remain refused in CDP policy.
- **Global Silence hotkey:** `⌃⌥⌘M` pauses non-lent playback and mutes all views globally, registered via `globalShortcut` like the kill switch ([D17](#d17-the-kill-switch-has-one-key-for-the-whole-mac)) and never registered in E2E test builds.

### D31. Cross-space Companion UI, per-app credential preservation, and right-pane mini-browser strip

- **Decision:** Any local or template-backed App or App Group can be sent to the right-hand Companion panel from its context menu (*Send to Companion*, *Add to Companion Group*, *Send Group to Companion*) with zero YAML editing. Sending copies the resolved App definition(s) into `companion_groups` (minting fresh unique IDs and leaving the originating Space's App bar untouched), opens the Companion panel immediately, and auto-pins it so it stays docked while switching Spaces.
- **Per-app credential preservation:** Each App inside a non-incognito `CompanionGroupDef.apps` may carry an optional `space` field (validated against known Space IDs in `config/schema.ts`; ignored/stripped on `incognito` companion groups, which stay in their throwaway partition). At runtime, `Browser` opens each Companion App in `app.space ?? ownerSpace.id`'s partition so a single Companion group (e.g., Onboarding: Checklist + Gemini + Ticket) can combine Apps from different Spaces while every App stays static and holds the exact cookies, storage, and sign-ins of the Space it came from. Deleting a Space closes and prunes any Companion Apps targeting it (and removes empty Companion groups).
- **Mini-browser strip & Open Left:** The Companion top strip (`.comp-apps`) renders all group Apps with custom image/favicon/glyph icons and a source-Space colour dot on mixed-Space groups; the Companion header badge (`.idchip`) reflects the currently active App's Space identity. All Apps in the currently open Companion group are protected from lifecycle freeze/sleep so clicking between them flips instantaneously without losing page state. Right-clicking any `http:`/`https:` link in a Companion page offers *Open Link in <Active Space>* (plus *Copy Link Address*), opening strictly the URL as a new tab in the active main Space with zero cookies, referrer, opener, or storage crossing. Companion views and commands remain strictly shell-only and invisible to agent MCP tools.

### D32. Unified App Properties, exact URL validation, and startup wake reliability

- **Decision:** The App appearance sheet is now a unified **Properties…** panel for local Space Apps, template-backed Apps, and Companion Apps (while Space **Icon…** / **Other…** keeps the Space colour-and-icon sheet). From one context-menu entry (*Properties…*, replacing split *Icon…* / *Remembered Sites…*), users can edit Name, exact Home URL (with inline validation, *Save*, *Save & Go*, and *Use current page*), Open behavior (*Return* / *Follow*), Sleep policy, Status Bar Count toggle + *Count source* (`auto` | `title` | `badge` | `notifications`), Icon (including *Choose image…*), and Remembered Agent Sites (Space Apps only). Companion App Properties preserve the app's originating Space/Incognito identity chip read-only while editing Name, Home URL, Mode, and Icon.
- **Strict URL & template scheme guard:** Every exact URL edit is validated in `src/core/address.ts` (`validateAppUrl` / `validateTemplateAppUrl`) and re-validated in main-process `Browser`: only literal `http://` or `https://` URLs up to 2048 characters with no whitespace or control characters are accepted. Template Apps allow `{{var}}` placeholders in host, path, query, or fragment while strictly forbidding scheme placeholders (`{{scheme}}://`, `${scheme}://`) and dangerous schemes (`javascript:`, `file:`, `data:`, `chrome:`, `about:`, `blob:`, `vbscript:`). All property-edit commands are strictly `fromShell`-gated and invisible/refused to agent MCP. Incognito Space Apps and Groups are refused when sent to Companion (leaving Companion config unchanged).
- **Home URL sync & startup wake reliability:** Changing an App's Home URL via `set-app-home`, `set-app-url`, or `set-companion-app-url` clears stale saved Follow URLs in `state.json` and refreshes the sleeping snapshot when the app is asleep (without clobbering an awake page unless the user chooses *Save & Go* or *Go to Home Page*). In `engine-electron`, `wake()` calls `loadURL()` directly for single-entry snapshots without `pageState` (including startup-restored Return apps) and falls back to `loadURL()` if `navigationHistory.restore()` errors or resolves without starting a load; `layout()` always wakes/resumes active sleeping or frozen items even if already marked visible.

### D33. Smart MediaBar: steady-stream priority, Quiet Other Apps (Solo), and per-app `media_ignore`

- **Steady-stream priority (`STEADY_MS = 4000` ms):** A source qualifies as a **steady stream** immediately if it reports an active playing `MediaSession`, or once a non-`MediaSession` source sustains continuous playback/audibility for at least 4 seconds (promoted by a lightweight one-shot timer cleaned up on pause/stop/close). `pickTarget()` strictly prioritizes: (1) pinned target, (2) most recent steady playing source, (3) most recent paused-within-grace steady source, and only falls back to a transient audible source if nothing steady exists. A transient <4s non-`MediaSession` notification ding never hijacks an existing steady stream and is dropped immediately when silent (no post-pause grace window or ghost switcher entry).
- **Quiet Other Apps (Solo):** `media-solo` (`fromShell`-gated, invisible to agent MCP) extends `effectiveMuted({ global, space, soloedOut })` so every live view other than the solo'd target is muted (including views created/attached while Solo is active) while preserving independent `mute-space` and `mute-all` states on release. Switching targets via `media-target` transfers Solo to the new target; closing, sleeping, destroying, or setting `media_ignore: true` on the solo'd item automatically releases Solo and restores normal mute state so no view is ever left stuck muted.
- **Per-App `media_ignore`:** Optional `media_ignore?: boolean` on `AppDef` (supported on local Space Apps, Template Apps, and Companion Apps; omitted when false so existing configs stay byte-identical) excludes the App from `MediaBar` sources, target selection, and switcher menus while keeping its audio obedient to `mute-all`, `mute-space`, `Solo`, and `Silence`. Editable from App `Properties…` and the `MediaBar` chevron menu; all commands remain `fromShell`-only and invisible to agent MCP.

### D34. Space-scoped fingerprint-pinned `wss://` certificate handling and multi-entry wake recovery

- **Local device `wss://` WebSockets:** In Electron 45, page-initiated `wss://` TLS failures are routed through `wc.on('certificate-error')` (with `isMainFrame = false`), which previously dropped them because `certificateError()` called `serverOf(url)` (`https:` only), causing local self-signed management consoles (such as UniFi OS on `https://192.168.1.1`) to hang post-login. Both `certificateError()` and `barred()` now use `secureServerOf(url)` (`https:` + `wss:`) so same-server `wss://` handshakes are accepted strictly when pinned to `(Space partition, exact host:port, exact SHA-256 leaf fingerprint, maySetAside)` while preserving the *Not verified* pill, blocking cross-site `wss://` and no-page requests, maintaining Space isolation, refusing swapped certificates loudly (`changed: true`), and revoking both HTTPS and `wss://` immediately on `certificate-forget` (`distrustCertificate` + `closeAllConnections()`). `session.setCertificateVerifyProc` was deliberately rejected because Chromium's network-service `CachingCertVerifier` caches `callback(0)` accept verdicts even across `setCertificateVerifyProc(null)` and `closeAllConnections()`, which broke immediate post-restart `certificate-forget` revocation.
- **Multi-entry wake & freeze/resume recovery:** In `engine.wake()`, multi-entry snapshots (e.g. Follow SPAs like YouTube restored from `state.json` without `pageState`) monitor `did-navigate` / `did-finish-load` / `did-fail-load` / `did-stop-loading` around `navigationHistory.restore()`; if Chromium resolves or stops loading without committing a real document or reporting a real error, one recovery `reload()` (preserving the restored Back/Forward stack) or `loadURL()` runs automatically. `layout()` places frozen views before `doResume()`; `doResume()` recreates destroyed views and leaves live views `frozen` on transient CDP resume failure so retry runs cleanly; and `openApp` / `openCompanion` / `select-item` recover any dead-stick `awake` view stuck at an empty/`about:blank` URL.
- **Roomy Properties Home URL:** The App & Companion App Properties sheet widens to `min(760px, 100%)` (Space Look stays `560px`) with a wrapping vertical-resizable monospace `<textarea>` (`data-k="prop-url"`, Enter saves, newlines stripped on input/paste).

### D35. Google Accounts / Gemini sign-in User-Agent & Client-Hint consistency

- **Decision:** For `NAMED_HOSTS` (`accounts.google.com`), `ownUserAgent()` presents the standard Chromium-derivative User-Agent (`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36 Bulkhead/<version> (<build>)`) and keeps Chromium's honest Client Hints (`Sec-CH-UA*` advertising `"Chromium"`, matching `navigator.userAgentData`, never claiming `"Google Chrome"`). Every other site continues to receive bare `chromeUserAgent()` + Chromium Client Hints.
- **Background (2026-12-04 S2 evidence, see `app/README.md`):** Under bare Chrome's User-Agent (even with Chromium Client Hints), Google admitted one account and refused another (*"This browser or app may not be secure"*) in the same build and flow, showing that rejection is account-dependent. Switching `accounts.google.com` to Bulkhead's earlier Firefox-shape `ownUserAgent()` (omitting Chrome compatibility tokens and stripping `Sec-CH-UA*`) let that refused account sign in on 2026-12-04, including a 1Password passkey. However, when signing into `gemini.google.com` on `v0.2.0` (`1366dfb`), Dan hit *"Your browser is not supported anymore"*.
- **Observed live evidence (Electron 45.6.1 / Chromium 156, unauthenticated throwaway profiles):**
  - *Previous Firefox-shape `ownUserAgent()` (`Chromium <ver> Bulkhead/<ver>`, stripping `Sec-CH-UA*`):* Landing on `accounts.google.com` from `gemini.google.com`'s Sign-in link downgraded `ServiceLogin` to legacy `WebLiteSignIn` (reproduced 2/2 independently by `Work-QA`; local throwaway repro observed `WebLiteSignIn` rather than the unsupported-browser wall directly, while contradicting `navigator.userAgentData` in JS).
  - *Removing `accounts.google.com` from `NAMED_HOSTS` (bare `chromeUserAgent()`):* Landed on `GlifWebSignIn`, and on a local identifier probe reproduced *"Couldn't sign you in — This browser or app may not be secure"* (`rrk=46`, 3/3 local runs on one identifier), consistent with the 2026-12-04 account refusal under bare Chrome.
  - *Chromium-derivative `ownUserAgent()` + matching `Sec-CH-UA*` hints:* Landed on modern `GlifWebSignIn` (verified 5/5 independently by `Work-QA`) with full HTTP/JS consistency (`User-Agent == navigator.userAgent`, `Sec-CH-UA* == navigator.userAgentData`, never claiming `"Google Chrome"`), and kept Chromium-compatible `navigator.userAgent` even across `307`/`308` POST redirects (`keepsBody`).
- **Real-account verification (2026-12-15, `#20` — PASS):** Dan verified live on commit `090cba1` that his real Google account (the account refused under bare Chrome on 2026-12-04) + 1Password passkey signed cleanly into `https://gemini.google.com/` through `accounts.google.com` with zero `rrk=46` and zero unsupported-browser errors, clearing the pre-merge manual verification gate.

### D36. macOS Default-Browser Registration & Picker-First External Link Space Picker

- **Decision:** Bulkhead registers `http` and `https` URL schemes in `app/electron-builder.yml` (`protocols` → `CFBundleURLTypes` with `role: Viewer`), handles cold-launch and warm `app.on('open-url')` and `second-instance` URLs with strict `http:`/`https:` validation, exposes a **Settings** panel (`Cmd+,` / gear menu) for Default Browser registration and saved rule management, and routes every incoming external link through a **picker-first Space Picker** by default.
- **Why picker-first (never auto-match by default):** In multi-tenant consulting and MSP workflows, shared portals (`admin.microsoft.com`, `entra.microsoft.com`, `dash.cloudflare.com`, `docs.google.com`) belong to dozens of different client Spaces. Heuristic or App-URL auto-matching would silently open a client link inside the wrong tenant's authenticated session. Bulkhead therefore **always** opens the Space Picker for incoming external links unless the user explicitly opted in by checking *"Always open `<host>` in this Space"* (persisted as exact hostname `{ host, space }` entries under top-level `link_rules` in `bulkhead.config.yaml`).
- **Safety & Privacy Lock invariants:**
  - Only `http:` and `https:` external URLs are accepted; `javascript:`, `file:`, `data:`, `blob:`, `chrome:`, `chrome-extension:`, and malformed inputs are silently rejected.
  - **URL credential masking:** Embedded URL passwords (`https://user:pass@host/...`) are masked (`user:••••@`) in both the Space Picker display and tooltip (and never sent unmasked into shell state) so screen shares never expose credentials in clear while routing still opens the actual URL safely.
  - **Shared sign-in/SSO host safeguard:** Shared multi-tenant sign-in hosts (`login.microsoftonline.com`, `login.live.com`, `login.windows.net`, `sts.windows.net`, `accounts.google.com`, `appleid.apple.com`, `idmsa.apple.com`) are blocked from saving `link_rules` (disabled in the Space Picker with an explanation, rejected in Settings/IPC, warned and ignored in config validation, and never auto-routed even if manually edited into YAML).
  - **Exact-hostname validation:** `link_rules` matches exact normalized hostnames only; wildcard patterns containing `*` (such as `*.contoso.com`) emit a config validation warning and are ignored.
  - Saved `link_rules` never auto-route to deleted, Ghosted (`ghosted_expires_at`), or incognito Spaces (falling back to the Space Picker).
  - Under **Privacy Lock**, saved rules targeting locked Spaces are suppressed (never silently switching into or revealing a locked Space), the Space Picker lists ONLY `privacy_lock_exempt` (allowed) Spaces plus **Open in Incognito** and an **Unlock Privacy Lock** action, Settings hides rules targeting locked Spaces, and both the Space Picker and Settings refuse to overwrite or delete any hidden rule whose target Space is locked (returning a non-leaking notice instead).
  - **Open in Incognito** launches the URL inside an ephemeral runtime-only session (`incognito@ephemeral`, zero extensions, zero shared cookies, never persisted to `config.yaml` or `state.json`, wiped automatically when its last tab closes or on quit) and never saves a link rule.
  - Multiple external links arriving while the picker is open (or during cold startup) queue FIFO (`1 of N links`) with a bounded cap (`MAX_EXTERNAL_LINK_QUEUE = 50`) so runaway bursts cannot grow unbounded.
- **`Option` (`Alt`) rule bypass & macOS limitation:** The pure router (`resolveExternalLink`), `Browser.receiveExternalLink`, `second-instance` (`--bypass-link-rules`), and E2E control hook support `bypassRules: true` to force the Space Picker even when a saved host rule exists. Stock Electron on macOS does not expose `NSEvent.modifierFlags` on `app.on('open-url')` without a native Objective-C addon (deliberately avoided per D6/footprint); saved rules can always be edited or deleted with one click in **Settings → External Link Rules**.
- **Test isolation:** Isolated E2E runs (`__E2E__` with `--user-data-dir`) skip `app.requestSingleInstanceLock()` so automated tests never collide with a live Bulkhead instance, and simulate `setAsDefaultProtocolClient` in-memory so running E2E never modifies the user's real macOS default browser.
