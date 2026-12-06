# Bulkhead: roadmap

Decisions so far are in [decisions.md](decisions.md):
- **D1:** one user first, then techs
- **D2:** 1Password shared lock required
- **D3:** macOS only
- **D4:** templates are golden images
- **D5:** Electron first, provisional
- **D6:** small by rule
- **D7:** remote warp with one-time codes and pinned TLS, nothing listening by default
- **D8:** remote agents pair once, and hold nothing without a warp
- **D14 to D21,** recorded as Phase 2 was built (D9 to D13 aren't in the file yet):
  - **D14:** scheduled agents hold a standing grant, where the space opts in
  - **D15:** a lent group stays as it was lent
  - **D16:** a dropped connection gets 30 seconds
  - **D17:** the kill switch has one key for the whole Mac
  - **D18:** the agent line sits under the toolbar's icons
  - **D19:** every agent is lent to in a mode, and no mode reads cookies
  - **D20:** a lent page is kept live out of sight, and asks nothing of you
  - **D21:** agents on this Mac get one token each, on loopback, only while a token exists

## Before the spikes: Apple Developer Program (done)

Spike S1 needs a properly signed app, because 1Password only connects to browsers whose code signature it trusts. Giving the app to techs later needs the same signing and notarization. Enrollment is complete.

## Phase 0: spikes that decide the engine

These are short, throwaway prototypes, each with a pass/fail bar. Together they confirm or reverse D5 before any product code is written.

| Spike | Question | Passes when |
|---|---|---|
| **S1: 1Password shared lock** | **S1a:** In a signed, notarized Electron app added to 1Password's additional browsers, can our own native-messaging bridge connect the real 1Password extension in every space to the 1Password app? **S1b** (only if S1a fails): native fill through `op`, plus Universal Autofill as a stopgap. | **S1a:** one app unlock covers 3+ spaces for a full workday, with the real extension's inline menu, saving and passkeys. Memory per open space with 1Password is measured. **S1b:** the same single unlock, with fill and TOTP. |
| **S2: Sign-in compatibility** | Do the portals you live in work inside partitions? Test Microsoft 365 admin, Entra, Azure portal, Intune, Exchange admin, Google Workspace admin, your PSA/RMM/documentation tools, and 2–3 firewall or vendor portals. MFA: Authenticator push, FIDO2 key, passkeys with Touch ID. | Everything signs in and stays signed in, popups included, with no "unsupported browser" walls. |
| **S3: Warp** | Can a signed-in view move between regions without reloading? Does Playwright `connectOverCDP` through the filtering proxy see only the agent's targets? Does input arbitration hold? | Warp and pull-back with no reload. The agent can't see or touch a non-warped tab. Take control and hand back both work. |
| **S4: Lifecycle** | Do freeze, sleep and wake preserve history and scroll position? Does audio protection keep YouTube and Spotify alive? | Wake restores the page in the right identity. Audible tabs are never put to sleep. |
| **S5: Footprint** | Does a bare shell with lazy spaces fit the [D6 budgets](decisions.md#d6-footprint-small-by-rule)? | DMG ≤ 120 MB, installed ≤ 300 MB, idle ≤ 250 MB, unopened spaces cost nothing. |

**S1a status (2026-12-01): built, waiting on the Mac test.** See [earlier prototypes](docs/architecture.md).
- The native-messaging bridge works end to end in Electron 45. The fixture end-to-end test passes all 9 checks across 3 isolated spaces.
- The real 1Password extension (v8.12.46.29) loads in 3 spaces under its Web Store ID and calls `connectNative('com.1password.1password')` through the bridge in each one.
- **Mac run 1 (2026-12-01):** T1 to T3 pass.
  - The app is signed and notarized.
  - 1Password v8.12.48.25 loaded in all three spaces.
  - In every space, 1Password's own helper (`1Password-BrowserSupport`) started from Bulkhead and exchanged messages with the extension without disconnecting.
- **Mac run 2 (2026-12-02): the shared lock works.**
  - The three spaces' separate 1Password instances came up **unlocked within 71 ms of each other**, with no sign-in or prompt in any space. They took their state from the 1Password app.
  - Run 1's connections stayed up for 3 h 15 min with no bridge errors. That included a 1.5-hour quiet stretch, probably the Mac sleeping, after which traffic resumed without reconnecting.
  - 1Password also accepted a build that was Developer ID-signed but not notarized. Notarization is still needed to give the app to techs.
- **Memory (S5), first look.** Summed working sets came to 2.4 GB with three GitHub pages open, but that sum counts shared memory once per process.
  - In Linux, the attribution shows each space's 1Password worker as its own process of about 200 MB.
  - The next Mac run measures Activity Monitor's figure against a `--no-extension` baseline.
- **Mac run 3 (2026-12-02, scripted):**
  - **T6 passes:** 1Password's inline menu appeared and filled a login.
  - **S5 measured:** each space's 1Password process is **about 105 MB** (Activity Monitor). The shell and three blank spaces come to about 136 MB without the GPU process, inside the D6 budget. The GPU process swings between 40 and 440 MB with what's on screen, so comparisons leave it out.
  - Pages on real sites run 60–140 MB each, as in Chrome.
- **Mac run 4 (2026-12-02): S1a passes.**
  - **T4:** locking the 1Password app locked all three spaces within 142 ms.
  - **T5:** one unlock unlocked all three within 8 ms.
  - The unlock arrived while Bulkhead's window wasn't focused, so 1Password pushes the change. The run before window-focus events were added never saw a lock, so the real build must fire `chrome.windows.onFocusChanged`.
- **Mac run 5 (2026-12-02): the sign-in tests.**
  - **T7 passes:** a real sign-in in Alpha left Bravo and Charlie signed out.
  - **T9 passes:** 1Password saved a passkey and signed in with it.
  - **T8 failed:** 1Password never offered to save a new login. The cause was Electron's missing `chrome.webNavigation` API: the spike's stand-in never fired, and the save follows the navigation after a sign-in form.
  - **The fix:** the spike now provides real `webNavigation` events and frame lookups, and the fixture test passes all 16 checks.
  - **T8 passes after the fix (retest 2026-12-02):** 1Password offered to save the new login, and the item appeared in 1Password. Two page loads were reported to it during the test, and there were no errors.
- **Not yet checked:** a full workday (T11).

**S2 status (2026-12-02): partly checked.**
- Some portals work.
- **Microsoft 365 admin** signs in through a popup. In it, 1Password's menu appeared, but picking an account filled nothing.
  - **Cause:** the spike didn't treat popup windows as tabs. Frame lookups and navigation events covered only each space's main page.
  - **Fix, waiting for a Mac retest:** popups are now tabs, and the fixture test checks a fill delivered into a popup. Retest with `./scripts/mac-test.sh build`, then `./scripts/mac-test.sh popup`.
  - **Closed by the maintainer (2026-12-04):** "I just signed in to MS, that issue can close." It was in the installed app (`2faa5ef`), where popups are tabs to extensions from the start, in a space made for it. The app's log shows Microsoft 365 admin (`admin.cloud.microsoft`) open there and a page of it closing itself, as a sign-in popup does. The log doesn't say whether 1Password did the filling; the maintainer's word closes it.
- **Google refused a sign-in in the installed app (2026-12-04).** Signing in to Gmail in a new space ended at "Couldn't sign you in: this browser or app may not be secure". A Google sign-in in another space had gone through a few minutes earlier, in the same build.
  - **How it was looked into:** a page in Bulkhead and the same page in Chrome were asked the same questions on this Mac, and the requests each sent were compared header by header. No one signed in to anything for it.
  - **Found, 1: Electron doesn't answer the way its user agent says it will.** Chromium tells a secure site which browser it is in request headers (client hints), and tells a site that asks with `Accept-CH` more. Google's sign-in page asks for nine details. Electron sends none of these headers with a page load, only the basic three with a script's request, and never the detailed ones. To Google, that's a browser that says Chrome and doesn't behave like one.
  - **Found, 2: Bulkhead's own watch on camera and microphone use showed in every page,** as two built-in functions that had plainly been replaced.
  - **Found, 3: gaps that are Electron's own.** `window.chrome` is empty, there are no Touch ID passkeys and no Widevine, and a page is told one language where Chrome tells it two.
  - **Fixed: 1 and 2.** Each space now sends the headers Chromium would, with the values a page's own script is already given, and remembers what each site asked for. The watch no longer shows. Measured again, a page load and a script's request from Bulkhead carry the same headers in the same order as Chrome's. What they say differs, truthfully: Chromium 156, not Google Chrome.
  - **Not fixed: 3.** Electron has no way to provide them, and a made-up `window.chrome` is one more thing a site could catch. They're listed in the [app's README](../app/README.md#not-built-yet-and-worth-knowing).
  - **Retest (2026-12-04): still refused.** Manual verification signed in again in the same space, in the build with the fix (`8cd20bd`): google.com, the sign-in page, then the same refusal with the same code in its address (`rrk=46`). So findings 1 and 2 aren't what Google goes by, or aren't all of it.
  - **It goes by the account, not the space or the pages.** The sign-in that passed went through the same pages (`GlifWebSignIn`, `ServiceLogin`) in the same build, and 1Password was loaded in both spaces. Google refuses straight after the address is entered, so it decides knowing which account it is. Not known: what about the account. One is a company's and the other a personal Gmail one, which may be it; that wasn't checked.
  - **Google's published rules say no to a browser like this one.** Its [2020 notice to developers](https://developers.googleblog.com/en/guidance-to-developers-affected-by-our-effort-to-block-less-secure-browsers-and-applications/) lists what a browser must do to be let in. Three of the rules bear on Bulkhead:
    - No sign-in from browsers built on frameworks like CEF. Electron isn't named, but it's the same kind of thing.
    - A browser must name itself in its user agent on `accounts.google.com` and not use Chrome's or Firefox's. Bulkhead's is Chrome's, word for word.
    - It must not contain Node.js or rewrite request headers. Electron contains Node.js, and finding 1's fix adds headers.
  - **Google's [help page](https://support.google.com/accounts/answer/7675428) for the message** tells developers on CEF to move sign-in to the system browser. That answers an app with a sign-in window, not a browser.
  - **What another Electron browser does:** Min sends Firefox's user agent to `accounts.google.com` and nowhere else, in the request header only ([its source](https://github.com/minbrowser/min/blob/master/main/UASwitcher.js), read 2026-12-04). People in [its issue 868](https://github.com/minbrowser/min/issues/868) report that no Chrome user agent got through and Firefox's did. Whether that still works isn't known; nothing found says so for 2026.
  - **This is S2 failing on Electron,** in the sense of the gate below, for some Google accounts. The choices are the maintainer's:
    - **Name Bulkhead in the user agent there,** which is what the rules ask. the maintainer chose to try this first; see the next entry. An Electron app's usual user agent names itself too, next to Chrome's own words, and that is the case everyone reports as refused. This one doesn't use Chrome's words.
    - **Send Firefox's user agent to Google's sign-in host,** as Min does. It may work and is quick to try. It's against the rule above, Google can close it any day, and a product that depends on it depends on Google not looking.
    - **Take it as the engine's answer.** The rules let in a full browser, which means the fork, or CEF in Chrome style if Google accepts that. From memory it does; that wasn't confirmed today and is a day's probe ([D5](decisions.md#d5-engine-electron-first-confirmed-by-spike-s1a-2026-12-02) already names it).
  - **Trial: Bulkhead names itself to Google's sign-in host (2026-12-04).** design note: "Name ourselves, send our own headers -- match what Firefox sends but with our name and build info."
    - **What Google's host is told:** `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7; Chromium 156.0.8078.109) Bulkhead/0.1.0 (<build>)`, and no client hints. That is Firefox's shape with Bulkhead's facts: the engine and its version, then the browser's name, version and build. It doesn't say Electron; say so if it should.
    - **Only on `accounts.google.com`,** when it is the page in the tab. Every other site is told Chrome's as before, and so is a frame from that host inside another site's page.
    - **The request and the page's own script agree, and the page is loaded once.** Electron lets a tab's user agent change cleanly only as a page load starts. Changed once the page is there, the page is loaded twice; changed on a redirect, Electron 45.5.0 crashes. So a redirect that crosses to or from the host is stopped and started again as its own load, with the Referer it had.
    - **Checked without signing in:** loaded in the installed copy (`2faa5ef`, signed, not notarized) on a throwaway profile, Google's sign-in host got that user agent and no client hints on the page load and on the page's own requests, the page's script read the same, and Google served its ordinary sign-in page (the address box and Next). Nothing was typed or submitted.
    - **Retest (2026-12-04): accepted.** Manual verification signed in to Gmail in the space where it had been refused twice, from a new tab, in the installed copy (`2faa5ef`). A passkey kept in 1Password worked too. The log shows the tab going to Google's sign-in host under Bulkhead's own name.
    - **Two things changed since the refusals, not one:** the name, and that space's cookies and caches, which were set aside first at the maintainer's request. The name is the likelier cause, since each refused try also started from a fresh sign-in page, but one sign-in doesn't separate them.
    - **What this settles and what it doesn't.** For Google, S2 no longer fails on Electron: the account that was refused under Chrome's name is let in under Bulkhead's. It is one account on one day. Google's notice still says no to browsers built on embedding frameworks, and nothing obliges it to keep letting in a name it doesn't know. If it stops, the choices above are still there.
  - **Not tried, on purpose:** filling in `window.chrome` and the other gaps of finding 3 with stand-ins made to read as built in. That is what tools for hiding automation from a site do, and Google's check is there to catch it.

**Decision gate:** S1a passed, so Electron is confirmed for 1Password ([D5](decisions.md#d5-engine-electron-first-confirmed-by-spike-s1a-2026-12-02)). The original rules were:
- **S1a passes:** Electron is confirmed.
- **S1a fails:** live on S1b for a week of real client work. If that's not enough, probe CEF in Chrome style for a day, then decide on the fork.
- **S2 fails on Electron:** that also points away from Electron.

**S3 status (2026-12-03): passes in a Linux container and on the Mac.** See [earlier prototypes](docs/architecture.md).
- **Mac run (2026-12-03):** all 49 end-to-end checks pass on a signed developer Mac, remote warp included (over loopback). Remote warp across two real machines (the remote host) is still to try.
- **Warp:**
  - A signed-in tab moves to the agent and back without reloading.
  - Playwright's `connectOverCDP` drives it through the scoped proxy, and sees only the agent's tabs.
  - Cookies are out of reach, and take control and hand back work.
- **Remote warp,** added after the maintainer's request:
  - one-time codes with pinned TLS
  - three modes
  - allowed sites enforced by the browser
  - a banner and Stop all
  - a listener that exists only while something is lent
- **Tests:** 18 unit tests and 49 end-to-end checks pass.

**S4 status (2026-12-03): passes on the Mac.** See [earlier prototypes](docs/architecture.md).
- **Freeze:** a frozen tab keeps its process and runs no scripts or timers. Showing it resumes it without a reload.
- **Sleep and wake:** sleeping frees the renderer: about 100 MB for the test page, 329 MB for YouTube, 226 MB for a Wikipedia article. Waking takes one reload of 70–130 ms and brings back:
  - the same identity
  - back and forward history
  - the scroll position
  - typed form text
  - `sessionStorage`, which the spike carries across itself
- **Audio:** a hidden tab playing audio, muted or not, is never frozen or slept. That includes a real YouTube video, which kept playing. After a pause, a grace period holds it, then it sleeps.
- **Leave-page warnings:** a page you've used that asks to stay is kept, frozen. A page you never touched sleeps anyway, as in Chrome, and so does YouTube, whose `beforeunload` listener never asks.
- **Ephemeral:** a tab closes on time, and Reopen brings it back in its own space with its history.
- **Tests:** 11 unit tests and 31 end-to-end checks pass, plus 5 more on YouTube and Wikipedia.
- **Spotify's web player can't play in stock Electron:** it needs Widevine (open question 5).
- **Not yet checked:**
  - a real workday with tabs asleep for hours
  - detecting camera, microphone, capture and downloads
  - macOS memory pressure
  - Microsoft 365 portals waking signed in (with S2)

**S5 status (2026-12-03): passes, measured on the real app.** The app measured is the first Phase 1 build as installed in `/Applications` (0.1.0, commit `6cf78b3`, signed and notarized), not a bare spike, so the figures include everything it ships with. The later build is the same size. Measure again with `node scripts/footprint.mjs` in [`app/`](../app/README.md).

| Measure | Budget | Measured |
|---|---|---|
| DMG download | ≤ 120 MB | **112 MB** |
| Installed app | ≤ 300 MB | **250 MB** |
| Idle memory, no tabs (main + shell UI + GPU + network processes) | ≤ 250 MB | **114 MB** (main 49, shell UI 29, GPU 28, network 8) |
| A space you haven't opened this session | ~0 MB | **0 MB.** Twelve spaces in the config and two cost the same: 114 and 112 MB, in the same four processes. |
| Shell UI JavaScript | ≤ 250 KB gzipped | **15 KB** |
| Direct production dependencies | ≤ 12 | **3:** `preact`, `@preact/signals`, `yaml` |

- **How it's measured:** each process's memory is the figure Activity Monitor shows (macOS's physical footprint), with one space open, no tabs, and no extensions, 20 seconds after start.
- **1Password in one open space adds about 157 MB:** its background worker is its own process at 128 MB, and the main process grows by about 27 MB. A dozen open spaces would spend about 1.5 GB on 1Password, as [architecture](architecture.md#footprint) expected. Space sleep is the answer to that, and it's on the Phase 1 list.
- **The GPU process is 28 MB at rest. What it costs in real use is still to measure.**
  - In the end-to-end test, which runs the unsigned development Electron with a fixture extension, it reads about 500 MB every time, whether or not the Mac's screen is locked. So it isn't what's being drawn.
  - In the installed app with one page restored it read 29 MB, but that was behind the lock screen, where nothing is drawn.
  - **To do with the maintainer at the Mac:** open a few real pages in the installed app and read the GPU process in Activity Monitor.
- **The last two rows are checked by a unit test on every build.** The memory and size rows aren't enforced in CI yet; that's the last item on the Phase 1 list.

## Phase 1: daily driver

The goal is to replace Wavebox for one person, on one Mac.

**Status (2026-12-04): the app is installed, every item on the list below is built, and the nine changes the maintainer asked for after first using it are in. Four gaps found in daily use are closed and so is a fifth, opening a server whose certificate can't be checked; all five are installed. **The installed copy can crash while a server opened past its certificate is in use; the fix is on the branch and not installed yet** (see the certificate item below). Of the two lists of polish the maintainer asked for since, the four visual items are built and installed; the rest are listed below.** The real app is in [`app/`](../app/README.md), on Electron 45.5.0 behind the engine adapter, and `./scripts/mac-build.sh` signs, notarizes and installs it to `/Applications`. 202 unit tests pass. The 233 end-to-end checks passed at `6f56bcc`, none skipped, and have not been run since the crash fix below.

- **What's installed right now is signed with the Developer ID but not notarized.**
  - The first build (`6cf78b3`) was notarized, and Gatekeeper accepted it.
  - The builds after it were installed with `./scripts/mac-build.sh quick`: first because the Mac's screen was locked, when Apple's notary credentials in the Keychain can't be read, and since then because the maintainer said not to notarize for now.
  - That's enough for this Mac and for 1Password, which checks the signature. It isn't enough to hand the app to someone else.
  - **To notarize:** with the Mac unlocked, run `./scripts/mac-build.sh` in `app/`. It takes about five minutes.
  - **The copy in `/Applications` is `6f56bcc`,** installed on 2026-12-04 at the maintainer's word ("Install now"). It has the four gaps closed below, the certificate work after them, and the four visual polish items. Checked in it by `mac-build.sh verify`: it starts, loads 1Password, the 1Password app answers through the bridge (*unlocked*), and it opens no debugging port when started with one.
  - **The end-to-end test no longer takes the keyboard.** Electron brings the whole app forward to put the cursor in a page, and a test doing that took two of the maintainer's keystrokes. The test bundle now never asks for the keyboard unless one of its windows was clicked into. Its windows still show on screen while it runs.

- **After the maintainer's first use (2026-12-04): nine changes to the interface, all built.**
  1. **A template is marked, not labelled.** The word *Template* is gone from the window: a small mark stands for it after a template group's name on the app bar, beside *Return app* or *Follow app* in the address row, and as the picture beside a template's name in menus. Its tooltip says how many spaces the template is in and its version.
     - **Where the word is kept:** in menu commands that act on a template (*Add to Template*, *Add This Tab to the Template*, *Make It a Template*, *Edit in the … Template*, *Remove from the Template…*, *Delete Template…*, and the *Templates* list in a space's menu), in the questions those commands ask, in the mark's own tooltip, and in the sentence in the icon panel that says whose app it is. A mark alone wouldn't say what those do.
  2. **A template you just made can be added to.** This was a bug: once a group became a template, an app's *Group* menu no longer listed it, and the template's *Add This Tab* was greyed out unless a tab was in front. Now an app's *Group* menu lists the space's templates, the template's menu has *Add an App from This Space*, and a tab's menu has *Add to Template*. An end-to-end check walks the maintainer's own three steps: make a template group called *Defaults*, make an app called *Google* beside it, put *Google* in *Defaults*.
  3. **Any colour for a space.** *Colour → Other…* opens a panel with a colour wheel, a brightness slider and a colour code, beside the ten colours. It's `color: "#rrggbb"` in the config, as before.
  4. **An icon in place of a space's initials.** Initials stay the default. *Icon…* in a space's menu offers 46 built-in icons, or a letter or two, or an emoji. It's `icon:` on the space.
  5. **A space's tile has a light centre and a ring in its colour,** in place of a filled tile.
  6. **An app on the app bar is an icon,** with its name in the tooltip: the icon picked for it (`icon:` on the app), else the site's own, else its initials. The site's icon is kept in the saved state, so it shows before the app is opened.
  7. **Every app group sits in a faint outline,** templates and local groups alike. A group's name is small and quiet beside it, and a long one is cut short with the whole of it in the tooltip. It stays visible because it's what you right-click and what you drag.
  8. **Rearranging is a deliberate step.** Nothing on the rail or the app bar can be dragged until *Rearrange…* is chosen: a button at the top of the rail, every menu on the rail and the app bar, and the View menu. Then spaces, rail groups, separators, apps and the groups on the app bar all drag. *Done*, Esc, or two minutes without a move ends it.
     - **Why a mode, and not a drag distance, a modifier key or a long press:** the layout is locked until an explicit step unlocks it, and a careless hand or a tool driving the app can produce a long drag or a long press without meaning to. The mode can also be seen and found, is the same step for everything, and shows a bar that says what state the layout is in.
     - **How it stands up to a stray or automated drag:**
       - Locked, nothing on the rail or the app bar can be picked up at all. Chromium itself refuses to start the drag, and a drop is refused even if one is forced.
       - Only a drag the shell itself started can move anything. A picture or link dragged out of a page, a drag inside a remote session or a game, or something dragged in from another app never rearranges, locked or not, whatever it claims to carry.
       - A click or a key press in any page ends rearranging at once, so the layout is never loose while you work in a page.
       - A tool that deliberately chooses *Rearrange…* and then drags can rearrange, as a person can. The agent bridge in Phase 2 must not offer it.
     - **Tabs are the exception.** They reorder among themselves by dragging at any time, as in every browser, and their order isn't part of the layout. But a tab dropped on the app bar becomes an app only while rearranging, since that changes the layout.
     - **The groups on the app bar share one order now** (`app_bar:` on the space), so a local group can sit before a template. Loose apps still come last.
  9. **A space's colour tints the window; it doesn't paint it.** The side bar and the frame around the page take quiet tones of the colour's hue, worked out in OKLCH with a set lightness and a ceiling on strength, so lime green comes out as calm as navy. The colour at full strength is kept for small marks: the ring on the tile, the dot in the identity chip. Text over the tones stays readable whatever was picked; before, lime mixed into the side bar left the small print at a contrast of 1.8. A unit test holds the tones within their bounds for ten loud colours, five dark ones and the edges.
  - **[`mockup.html`](mockup.html) is kept as the earlier design** and says so at its top, with a list of where the app's look has moved on. The copy published from it hasn't been republished.

- **Polish the maintainer asked for next (2026-12-04): three items, all built.** design note: "Left bar needs to be a gradient, subtle, to give depth and transition more smoothly. Copy button/option after creating a screenshot for immediate paste in to ticketing or email. Color changing for space icon backgrounds as well." the maintainer's word to build them: "Let's do the visual polish first."
  1. **The left bar is a gradient down and across.**
     - **What was there:** two quiet tones of the space's hue, top to bottom, and a hard line where the bar met the rest of the window.
     - **Now:** the tone is fullest at the outer edge, where a little shade gives the bar depth, and eases into the window's own surface at the inner edge. The line is gone, so the bar and the rows beside it meet without a seam.
     - **Text on it only gains.** The surface it eases into reads at least as well as the tones do, which the unit test on the tones still holds to.
  2. **Copy after a screenshot.**
     - **What was there:** a screenshot was already put on the clipboard as it was taken, and the notice ended "… and copied".
     - **Now:** the notice begins "Screenshot copied to the clipboard", and has *Copy*, which puts the picture there again after something else has taken its place. It says *Copied* for a moment. The same holds for a marked-up copy.
     - **Still not known:** why the maintainer asked. If a paste gave nothing after a screenshot, that is a fault in the copy itself and not in what the window says. The test bundle never touches the clipboard of whoever is at the Mac, so the copy is checked as far as the app asking for it.
  3. **A colour behind a space's icon,** as well as its ring.
     - **Now:** *Behind the icon* in the appearance panel: the usual light tile, the space's own colour, one of the ten, or any colour by its code. It is `icon_background:` on the space.
     - **The icon or initials are drawn in black or white,** whichever shows on the colour picked. A unit test holds that one of the two always reads, for every colour it tries.

- **More polish, a second list from the maintainer (2026-12-04): the first item is built, the rest are listed.** design note: "Round the browser corners. Dedicated notification space (mappable? ie new mail count, new ticket, etc. + agent short string "FYI"). Customize space icons + make rounded square as well. Circle still as a tab, billing portals as an app. Auto accept local cert when promoted to an app -- in that state (warn on change from anticipated version). Still no agent dedicated space + warp (just reminding). Right window - any app can be sent there from any space (default). Alternately an entire application group or space could be parked on the right, providing the icons to select which app needs to be front at the time."
  1. **Round the browser's corners. Built.**
     - **Read as:** the page's own corners, rounded inside the frame in the space's tone.
     - **Now:** the page, and the page in the right-hand panel, have rounded corners. The frame is a little wider, five points all round, so they show.
     - **How it's checked, and what isn't:** the shell's side (the place the page goes, and the frame) is checked end to end. The page itself is a separate layer that Electron rounds; no picture taken from inside the app shows the two together, so that half is for the maintainer's eye.
  2. **A dedicated place for notifications:** counts such as new mail and new tickets, and a short line from an agent ("FYI").
     - **What's there now:** nothing collects them. A site may ask to show notifications, per space, and that is all.
     - **To settle:**
       - Where it sits. Read here as a part of the window, not a space in the rail; say if it's the other.
       - "Mappable": which apps feed it, and from what. A page offers a count in several ways: in its title ("(3) Inbox"), through the badge it sets for itself, or as notifications it sends. Which to take is a rule per app.
       - The agent's line belongs with Phase 2, which is where an agent first exists. the maintainer has since placed it: a small strip top right, just under the toolbar's icons ([Phase 2](#phase-2-agent)). It is built there. The counts, when they are built, go with the toolbar's icons above it ([D18](decisions.md#d18-the-agent-line-sits-under-the-toolbars-icons)).
  3. **Shapes that say what a thing is, and more say over a space's icon:** a circle for a tab, a rounded square for an app, and a rounded square for a space's icon as a choice.
     - **What's there now:** everything is a rounded square: a space's tile (with its ring), an app's icon, and a tab's small icon. A space's icon can be one of 46 built-in pictures, a letter or two, or an emoji, in any colour.
     - **To settle:** whether a space's icon gets a shape of its own to choose (circle or rounded square), or whether "customize" means more than that, such as a picture of your own. This joins item 3 of the first list (a colour for the icon's background).
  4. **An app made from a page on a local device carries the device's certificate:** opening the app accepts it without a question, and warns when the device shows a different one.
     - **What's there now:** the exception built today is the space's, not the app's. A page opened anyway and then promoted to an app does open without a question from then on, and a different certificate is refused with a warning that it changed. But the accepted certificate lives in the saved state, not on the app.
     - **What this adds:** the certificate is kept with the app, so it is part of the layout: it survives a reinstall, and goes where the app goes.
     - **To settle:**
       - Whether promoting is itself the acceptance, with no *Open Anyway* first, for a device on a local address.
       - An app from a template. Each client's device has its own certificate, so a template can't carry one; each placement would.
       - Whether a certificate in an exported config is wanted. An exception that travels in a file is one a tech never agreed to.
  5. **A reminder: there is still no agent space and no warp.** Both are Phase 2, below, and nothing of it is built in the app yet. The S3 spike proved the parts.
  6. **The right-hand window takes more:**
     - **Any app can be sent there from any space,** by default.
     - **A whole app group, or a whole space, can be parked there,** with its icons to pick which app is in front.
     - **What's there now:** the panel shows only the groups a space lists under `companion_groups`, each with its own apps and their icons. Nothing can be sent there from the app bar.
     - **This is Phase 3's "*Send to companion*", widened.** Sending an app there keeps the app's own space as its identity, as the panel does now.

- **Built, from the list below:**
  - spaces with isolated partitions, created lazily, and the rail with groups, separators, drag to reorder (while rearranging) and saved order
  - tabs, and apps with Return, Follow and *Set this page as home*
  - local app groups, each with its own sleep policy
  - template groups: placements that fill in space variables, flag a missing one, and can't be edited from a space
  - editing a template in the app: its menu and its apps' menus change the template in every space it's placed in, say how many that is, and raise its version. *Set This Page as Home* turns the space's own values back into `{{variables}}`. Detach gives one space its own copy, and a local group can become a template. *Roll Back To* in the template's menu restores an earlier version from the config's history, for every space at once.
  - incognito spaces, wiped when they close, at quit and at startup
  - the speaker on a space's icon, and mute per space
  - lifecycle policies (global, space, app group, app, site rule and per tab) with the protections that can be detected today: audio, a grace period after it stops, unsaved input, a page that asks to stay, and Keep awake
  - space sleep: a space left alone for two hours sleeps its tabs and unloads its extensions, which frees 1Password's worker. Coming back reloads them with no prompt.
  - the companion panel: a group opens beside the page in its own space's identity, can be pinned and resized, and comes back after a restart. A space can hide it (`hide_companion`), and an incognito group gets a throwaway identity that's wiped when the panel closes.
  - Open left from the panel: the page menu, ⌘-click, a plain click in a `links: left` group, and a link dragged onto the tab strip. Only the URL crosses.
  - screenshots of the visible area, the full page or a dragged region, saved to the space's own `Captures` folder and copied, with markup: arrow, box and blur, saved as a copy
  - the extensions list: turn an extension on or off in the space you're in, switch it between carry-along and space-local, add one by Chrome Web Store link or folder, remove one
  - five more protections: a page using the camera, the microphone or a screen share is never frozen, in its own frame or in one embedded from another site; nor is a page that is uploading; and a page with a download in progress is frozen but not slept
  - memory pressure: when macOS reports it (`kern.memorystatus_vm_pressure_level`, read twice a minute), every policy tightens one step. Electron has no event for this.
  - 1Password through the path that passed S1: the real extension in every open space, with the shared lock
  - the config file with autosave and history, and export and import (merge or replace)
  - the quick switcher (⌘K) across spaces, apps and open tabs
  - the size budgets stop the build: `mac-build.sh` fails over 120 MB (DMG) or 300 MB (app), and `footprint.mjs` fails over any budget. There's no CI service yet, so the build script is the gate.
- **Checked in the installed app:**
  - It starts, loads the real 1Password extension (8.12.48.25), and the 1Password app answers it through Bulkhead's bridge. It reported *locked*; watching every space unlock together needs the maintainer's Touch ID.
  - **The nine interface changes,** on a throwaway profile, read from the installed copy's own window through Chromium's debugging port (which the app has refused since; see the four gaps below): ring tiles, icons on spaces and apps, apps with no name beside them, the faint group outlines and small group names, the template mark with no word *Template*, and the colour and icon panel.
  - **A lime-green space and a dark-blue one:** in each the side bar and the frame around the page are the quiet tones the unit test expects, and only the tile's ring is the colour itself.
  - **Dragging with the mouse,** sent through Chromium's own input and drag handling in the installed copy: in normal use pressing and moving on a space or an app starts no drag and moves nothing; while rearranging, a space, a rail group, an app and a group on the app bar each move to where they're dropped. A drag the shell didn't start, dropped on the rail while rearranging, moved nothing; and a click in a page ended rearranging.
  - **The light appearance,** by asking the installed copy's window to draw as macOS's light mode would: the tiles, outlines and panel read as they do in dark.
- **Found while building it:**
  - **A region screenshot dragged and released very quickly was cancelled instead of taken.** The screenshot checks found it the first time they could run. The rectangle is now read when the button comes up.
  - **Electron drops session cookies when the app quits,** so a restart would sign you out of every site that doesn't set a lasting cookie. Bulkhead now keeps each space's session cookies between runs, encrypted with a key in the Keychain.
  - **The state saved at quit depended on another save being pending.** The end-to-end test caught the tab in front sometimes being forgotten.
- **How three of these differ from the first description, for now:**
  - **The companion panel sits beside the page instead of floating over it.** The page narrows to make room. A panel you haven't pinned closes when you change space.
  - **In a `links: left` group, links to *other sites* open left.** Links within the panel's own site stay in the panel, so a runbook can still be browsed.
  - **A region screenshot is chosen on a still picture of the page,** shown in the page's place.
- **Nothing on the list below is unbuilt.** Two items are built in a narrower form than their wording:
  - **"Footprint budgets enforced in CI":** there's no CI service, by the maintainer's choice to build and test on this Mac. The size budgets stop `mac-build.sh`, two more are unit tests, and `footprint.mjs` fails over any of them.
  - **Config history:** every save is kept, and a template rolls back from its menu. Going back to an earlier whole layout is *File → Import Config…* on a file from the history folder, not a list of its own.
- **Four gaps found in daily use, closed (2026-12-04).** the maintainer's word on what to do next: "Gaps first." Built and tested on the branch, and in the installed copy.
  1. **The browser's own sign-in box.** A firewall, a router or a proxy that asks for a user name and password before it sends a page used to get nothing, and the page failed. Now a box is drawn in the window's own frame, above the page.
     - It names the server as the connection knows it, quotes what the server says, warns when the password would go in the clear, and says when the last one was refused.
     - A picture or a frame from another site inside a page can't raise it. Chromium drops the picture's request itself; Bulkhead refuses the frame's.
     - What's typed goes to the server and is kept nowhere by Bulkhead. The end-to-end test checks that it isn't in the log.
  2. **Find in page:** ⌘F, ⌘G and ⇧⌘G, with a bar that says which match is marked, of how many.
  3. **Downloads go straight into their space's own folder,** under a name nothing there has, with a button and a list in the toolbar and a notice that offers *Open* and *Show in Finder*. `defaults.ask_where_to_save: true` brings the Save dialog back. This is the first half of Phase 3's "per-space download folders".
  4. **A debugging port or pipe is refused.** Any program on the Mac could start Bulkhead with `--remote-debugging-port` and drive it, real profile included. The switch now comes off before Chromium acts on it.
     - **For any profile, not only the real one** as in Chrome: even a throwaway profile here has 1Password's extension, connected to the 1Password app.
     - **How it's checked:** the end-to-end test starts the app with a debugging port and finds nothing listening, then starts the test bundle told to allow it and finds the same kind of port open. `mac-build.sh` makes the first check on the installed copy at every install.
     - **What it costs:** an installed copy can no longer be looked into through that port, which is how the nine interface changes were checked above. The test bundle still can be.
  - **Two faults found on the way, both fixed:**
    - **Electron doesn't mark a download as from the internet,** as Chrome does. Without the mark macOS doesn't check a downloaded app or script before it first runs. Bulkhead now puts it on each file before saying the download is done.
    - **A page that failed to load showed nothing at all:** no page, and no reason. The reason was set and wiped a moment later. It now stays until another load starts. No end-to-end check had looked at a failed load before.
  - **Not checked:**
    - a real firewall or router, and a proxy that asks for a password. The test's "router" is the local test site.
    - that macOS does stop a downloaded app on first run. The mark is on the file; seeing the check needs a person in front of the macOS dialog.
  - **Still open, found or confirmed here:**
    - A site whose certificate the Mac doesn't trust couldn't be opened, and most firewalls and routers have one. Built next: see the entry below.
    - The sign-in box isn't offered in a sign-in popup.
    - Links from other apps (Teams, Outlook) don't open in Bulkhead: that needs the space picker, which is Phase 3.
    - Only the debugging switches are refused. Electron documents others it takes from whoever starts the app (a proxy, a network log, ignoring certificate errors); what they do here hasn't been looked at.
- **A certificate the Mac can't check: built next (2026-12-04).** the maintainer's word: "Do this task here." Most firewalls, routers and management cards make their own certificate, so their pages were refused with no way through.
  - **What it does:** the refused page gives way to the window's own account of what is wrong, with the certificate's names, its expiry and its fingerprint. *Open Anyway…* asks once more, then accepts that one certificate, from that one server and port, in that one space.
  - **Choices made:**
    - **Remembered by the certificate, not asked every session.** A question asked every day gets clicked through; remembered this way, the warning comes back only when the server shows a different certificate, and the window then says so. In an incognito space an exception lasts until the space closes. Exceptions are in `state.json`, never in the config, so an exported layout doesn't carry one.
    - **Seen and taken back in two places:** *Not verified* in the address row while such a page is in front, and *Certificates Opened Anyway* in the space's menu.
    - **Narrower than Chrome in one way:** the server's content inside another site's page stays refused. Chrome lets it through once an exception exists.
    - **No exception for a site that only allows checked connections (HSTS), or for a fault a device's own certificate doesn't have,** such as a certificate its issuer withdrew.
    - **Nothing turns the check off as a whole.**
  - **What Electron does that shaped it:**
    - **It doesn't say which sites allow only checked connections.** Chromium knows and refuses an exception there in Chrome; Electron drops that. So Chromium is asked in a way that sends nothing: a plain-http request to the host on a port Chromium never connects to, which it either turns into https (such a site) or refuses.
    - **Chromium goes on using a connection it has already made on an accepted certificate,** for anything in the space, without raising the certificate again. The first build let the server's picture load inside another site's page, and went on opening the page after the exception was taken back. Now every request to such a server is checked against the rule, and taking an exception back closes the space's connections so the certificate has to be shown again. A download in progress in that space breaks off when that happens.
    - **The decision is made per page load** (Electron's `certificate-error` on the page). Its other hook, a verify procedure on the session, has its answers cached by Chromium, so an exception couldn't be taken back.
  - **Checked end to end,** against a local https server with a certificate it made itself:
    - refused, with the fingerprint the window shows equal to the certificate's own
    - a no to the question changes nothing; a yes opens the page, and what the page asks of the same server arrives
    - *Not verified* in the address row
    - still refused in another space, and as a picture inside another site's page
    - a different certificate on the same port is refused again, and the window says it changed
    - taken back from the address row, the page is refused at once
    - accepted before a quit, it is still accepted after, and is taken back from the space's menu
    - a name under a domain Chromium ships knowing to allow only checked connections gets no *Open Anyway*, and the log shows that answer came from Chromium
    - for an ordinary server, the question ended inside Chromium with the port refused: nothing went out
    - a request to the server that comes from no page is stopped, so the tab's icon is never fetched
  - **Not checked:** a real firewall or router; the companion panel; a space with a proxy set.
  - **It crashed the installed copy (2026-12-04). Fixed on the branch, not installed yet.** Seven minutes after the maintainer opened a router's page past its certificate, the whole browser went down.
    - **Cause:** Electron hands a certificate error to the page's listeners and then to the app's, and reads the request's address a second time to do it. Bulkhead answered inside the first, for a server it holds an exception for, and answering frees that address inside Chromium. Usually the freed memory still holds the address. This time it didn't.
    - **How it was found:** macOS's crash report puts the fault in Electron's second hand-over of `certificate-error`, reading the address; Electron's source (`AllowCertificateError` in `electron_api_app.cc`, 45.5.0) shows the two hand-overs. Its main branch read the same on that day, so a newer Electron doesn't fix it.
    - **Fix:** the answer is given on a later turn, once Electron has finished with the event (`src/engine-electron/after-emit.ts`). A unit test pins the timing.
    - **Not checked:** the end-to-end test hasn't been run with the fix. The crash wasn't reproduced on demand: it depends on what the freed memory holds at that moment.
    - **Until the fix is installed,** a page on a server opened past its certificate can bring the browser down again.
  - **Limits** are in the [app's README](../app/README.md#not-built-yet-and-worth-knowing): no *Open Anyway* in the panel or a sign-in popup, no way past a device that only speaks old TLS, and no site icon for such a page.
- **Limits of what was built:**
  - extensions, 1Password included, don't run in an incognito companion group
  - a real memory-pressure reading hasn't been seen yet: this Mac reported *normal* throughout, so the trigger is tested with made-up readings
  - the concept's option to leave client-specific items out of an export isn't there
- **Not checked yet:**
  - the new look with a person's hand on the mouse. The drags above went through Chromium's input, not macOS's.
  - screen sharing, which needs a person at the Mac to pick what's shared
  - dragging a real link from the panel to the tab strip. The drop itself is tested.
- **Where the open Phase 0 items plug in** is in the [app's README](../app/README.md#where-the-open-phase-0-items-plug-in): S6 (DRM) and the full workday of S1 (T11). Neither blocks this work. The third, the S2 Microsoft 365 popup retest, was closed by the maintainer on 2026-12-04.

- Spaces with isolated partitions, created lazily; a rail with groups and separators; drag to reorder; saved order
- Tabs, plus apps with Return/Follow and *Set this page as home*
- Local app groups
- **Template groups as golden images:** live updates to every placement, read-only placements, space variables, flags for missing variables, version history
- Incognito spaces (wipe on close and at startup)
- Audio overlay on space icons, mute per space
- Lifecycle policies (global, space, app and per-tab, plus the protections) and space sleep
- Companion panel: fly out, pin and resize, owned by its space
- **Open left** from the companion panel (context menu, modifier-click, `links: left` groups), URL only
- Screenshots: visible area, full page, region, saved to the space's folder
- Carry-along extensions, with 1Password through whichever path passed S1
- Config file with autosave, history, export and import
- Quick switcher
- Footprint budgets enforced in CI

## Phase 2: agent

**Status (2026-12-05): built, tested and reviewed by the maintainer; not signed or installed.** Every item on the list below is built, in [`app/`](../app/README.md), and so is the one change the Phase 2 design review asked for ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). 393 unit tests pass, and so do 428 end-to-end checks in the real app: the browser's 234 and 194 of agents. Five more of the browser's, which compare pictures of the window, were skipped because the Mac's screen was locked for the whole of the work.

- **What was left to settle is settled as proposed,** and recorded: [D14](decisions.md#d14-scheduled-agents-hold-a-standing-grant-where-the-space-opts-in) (scheduled agents), [D15](decisions.md#d15-a-lent-group-stays-as-it-was-lent) (a template that changes, and apps that aren't open), [D16](decisions.md#d16-a-dropped-connection-gets-30-seconds) (a dropped connection), [D17](decisions.md#d17-the-kill-switch-has-one-key-for-the-whole-mac) (the kill switch's key), [D18](decisions.md#d18-the-agent-line-sits-under-the-toolbars-icons) (the agent line and the counts).
- **Three choices the documents had left open** were made the stricter way, and recorded: [D19](decisions.md#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies) (a mode for every agent, and no cookies in any), [D20](decisions.md#d20-a-lent-page-is-kept-live-out-of-sight-and-asks-nothing-of-you) (a lent page out of sight), [D21](decisions.md#d21-agents-on-this-mac-one-token-each-on-loopback-only-while-a-token-exists) (tokens on this Mac).
- **the Phase 2 design review (2026-12-05) settled the five calls that had been left to them.** None of them is open any more:
  1. **An agent goes on seeing a lent page while you drive it.** Kept. To stop it looking, return the page. [D23](decisions.md#d23-while-you-drive-a-lent-page-its-agent-can-still-see-it).
  2. **The warp sheet starts an agent on this Mac at *Interactive + scripts*.** Kept. Warping to an agent is where you decide. [D24](decisions.md#d24-an-agent-on-this-mac-is-lent-to-with-scripts-unless-you-choose-less).
  3. **The kill switch leaves tokens and pairings in place.** Kept. A pairing is the standing arrangement; warp, Return and the kill switch are the working gate; taking a token away and unpairing stay separate acts. [D25](decisions.md#d25-the-kill-switch-leaves-tokens-and-pairings-alone).
  4. **With no overlay network, Bulkhead listened on the LAN by itself.** Changed, and built: MCP has a switch (*MCP On*) and a list of networks (*MCP Listen On*), in the *Agents* menu, the agent area's menu and the *Bulkhead* menu. As it comes it listens on this Mac and on ZeroTier and Tailscale. A private LAN is listened on only if you tick it, and one network never stands in for another. [D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose).
  5. **Your password manager's menu stays shut on a lent page, even while you drive it.** Kept, until the page is returned. Lending a session never lends a key; an agent that needs credentials gets separate 1Password service access. [D26](decisions.md#d26-a-session-is-not-a-key-your-vault-stays-out-of-a-lent-page-until-it-is-returned).
- **What the end-to-end test checks, in the real app and real Chromium.** Two agents on this Mac connect over CDP and over MCP, and one "on another machine" is the `bulkhead-connect` helper, run as the separate program it is, over pinned TLS to this Mac's own loopback address. The test presents that address as this Mac's address on Tailscale, so that it never listens on a real network.
  - **Nothing listens without a reason.** With no token and no pairing, nothing listens. A token opens `127.0.0.1` and only that; a web page can't use it even with the token; whatever is wrong, the answer is the same empty 404. For other machines, the listener is open exactly while a pairing code waits or something is lent there, and it is closed again after Return, the kill switch, a cancelled code, and a quit.
  - **An agent reaches only its own.** With nothing lent it sees no page of yours, and naming one by its real id gets the same answer as naming one that doesn't exist. A second agent sees nothing the first holds, by id or by session, over CDP or MCP. An agent's own tabs are in its own partition, where nobody is signed in.
  - **A lent page is the same page:** not reloaded, still in its space's partition, still signed in. The agent acts as the session and can't take it away: cookies, request interception, other tabs, browser-wide commands, passkeys and certificate checks are refused even to an agent lent the page with scripts, and the session cookie is in nothing the agent hears. (That they are refused in every mode is a unit test.)
  - **Modes and sites hold.** Lent as interactive, an agent has no scripts, markup, network or console; a password field reads as dots. Outside its sites, a navigation, a link, a frame, a request and a new tab are all stopped.
  - **Return cuts the agent off first.** A command sent the moment Return comes back is refused, a script still running never gets its answer, and nothing lands on the page afterwards. The same for one app out of a lent group, *Return All* on a group, a space and an agent, a space that stops lending in its config, and the kill switch, which also ends every connection.
  - **Take Control.** While the agent drives, your click lands on an inert cover and the page hears nothing. Once you take control, everything the agent does is refused as `USER_IN_CONTROL`, by command and by tool, and it can still look. *Hand Back* reverses it.
  - **Remote warp.** The listener speaks TLS 1.3 and nothing else. A pairing code works once; five wrong tries cancel it. A paired agent that holds nothing is turned away before anything is said. Lending starts narrower than on this Mac: no scripts, and only the page's own site. Through the helper the agent has its one page and the same limits, and no way to bring this Mac's files into it or open a tab. A grant whose agent doesn't turn up comes back by itself. Unpairing forgets the key at once.
  - **MCP on and off, and where it listens** ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). The two choices are in the *Bulkhead* menu, the *Agents* menu and the agent area's own, and the test chooses the built items in each. As it comes, MCP is on and listens on this Mac and the overlay networks.
    - **Turned off,** both kinds of agent are disconnected at once and both ports close. What is lent stays lent, and the window says so. What is lent to the agent on the other machine comes back by itself, with MCP as the reason. No token and no pairing code is made. The agent area and every menu say that MCP is off. Turned on again, the same token works and the helper connects again.
    - **This Mac unticked:** the agents on this Mac are cut off and their port closes, and the agent on the other machine is untouched.
    - **A private LAN and no overlay network:** nothing listens for other machines, on the LAN or on this Mac's own address in its place, and the window says why. Ticked, Bulkhead listens there, with a warning of what a LAN is. Unticked again, the listener closes at once. A helper that is cut off is told only that the address it came in by is closed.
    - **On the networks this Mac was really on** (a LAN and no overlay), with MCP as it comes, nothing listened anywhere for other machines.
    - **Both settings are in the saved state and not in the config.** After a restart they are as they were left, and MCP turned off stays off: nothing listens when the app starts, though an agent still has its token.
  - **Standing grants.** The opt-in lends nothing; the sheet says beforehand that this one stays; after a restart it alone is lent again, as narrowly as before; the kill switch ends it and nothing is saved that would lend it again.
  - **A lent page out of sight** is drawn in full and takes the agent's clicks and typing, a frame from another site included, in a window that is never shown. Its questions, its file field and its `print()` put nothing on your screen.
  - **Your password manager.** In a page of yours an extension's menu shows, in a frame of the extension's own, and a pick in it fills. In a lent page that frame never loads. One left open as the page is lent is emptied before the agent can attach, and returned, the page has its menu again. An agent's own tabs have none of your extensions.
  - **The agent line** shows one plain line of at most 80 characters, and nothing an agent sends becomes an element, a link or a picture, or sets who is speaking. An update that comes too soon waits, and the newest replaces it. A request for you stays until it's dealt with.
  - **The activity log** has what was lent and returned, what agents did and were refused, and who connected. It exports as CSV, whole or for one space, and is kept where only you can read it, with no token and no session cookie in it.
- **Covered by unit tests only:** a connection that drops while something is lent and comes back within the 30 seconds, or doesn't; the 10 minutes unused; a template that changes while its group is lent; which network an address is on, from the address and its interface; a saved MCP setting that isn't exactly one; an MCP tool stopped at the step it is on when its conversation ends; a helper that pairs at another address than its code names.
- **Not checked:**
  - **Two machines.** The helper ran on this Mac. Pairing one on the remote host, over a private overlay network, is the first thing to do by hand.
  - **A real overlay network.** This Mac was on a LAN, and on neither ZeroTier nor Tailscale. How each is recognised ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)) is tested against made-up lists of interfaces only. On a Mac that is on one, *MCP Listen On* should show its address beside that network's name. If the address shows beside *Private LAN* instead, the network wasn't recognised, and nothing listens there unless that is ticked.
  - **A person at the Mac.** The screen was locked throughout, so a lent page being watched on an unlocked screen, the token and pairing dialogs, the MCP choices as the menus draw them, and the kill switch's key while another app is in front have not been seen working by anyone.
  - **The real 1Password extension on a lent page.** The test's extension shows its menu the way 1Password's does, in a frame of its own, and that frame is kept out. That 1Password's own menu stays shut there is for the signed build, where the extension runs.
  - **Real agents and real clients.** The clients were the test's own, speaking CDP and MCP directly. A unit test holds that what Playwright and Puppeteer send to a page is allowed to a scripted agent, but neither has been connected to this build, and nor have Claude Code or the Remote agents. (Playwright against the spike's proxy passed in [S3](docs/architecture.md).)
  - **The footprint budgets** ([D6](decisions.md#d6-footprint-small-by-rule)) on a build with this in it. One production dependency was added (`ws`), which makes four of the twelve allowed.
- **Limits** are in the [app's README](../app/README.md#not-built-yet-and-worth-knowing). The ones that matter most:
  - The Mac's print panel can still be raised on purpose from a lent page, and a file field in a frame from another site isn't covered ([D20](decisions.md#d20-a-lent-page-is-kept-live-out-of-sight-and-asks-nothing-of-you)).
  - An agent lent a page with scripts runs as the page. It can read what the page's own scripts can, and what its scripts changed stays until the page is reloaded.
  - Taking control stops an agent acting, not looking. What you type into a lent page is the agent's to see. the maintainer kept this: to stop an agent looking, return the page ([D23](decisions.md#d23-while-you-drive-a-lent-page-its-agent-can-still-see-it)).
  - Your extensions still run in a lent page. A password manager's menu doesn't open there, so one that fills only on a pick fills nothing; one that fills by itself still does.
  - The kill switch leaves tokens and pairings in place, on purpose. the maintainer kept this ([D25](decisions.md#d25-the-kill-switch-leaves-tokens-and-pairings-alone)). *MCP On*, turned off, leaves them too, and leaves what is lent where it is: the kill switch is what takes things back.
  - ZeroTier and Tailscale are recognised by rule, and the rule hasn't met a real one ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)).
- **Left for the maintainer to decide** (none of them weakens anything as built):
  - whether Return should offer to reload a page that a scripted agent worked on
  - whether Bulkhead should keep the Mac awake while something is lent
  - whether an agent should ever be given a space's cookies (`cookie_access`), which this build refuses
  - D9 to D13, which the code refers to (D11, D13) and no document records
  - **New with [D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose),** where the review left room. Each is built to follow the review's own words, and each is the maintainer's to change:
    - **Whether turning MCP off should also take back what is lent.** It doesn't. The review describes the switch as stopping the listeners, and keeps taking things back a separate act ([D25](decisions.md#d25-the-kill-switch-leaves-tokens-and-pairings-alone)). So what is lent on this Mac waits, out of reach, and what is lent to another machine comes back after 30 seconds. Taking everything back as well would be the stricter choice. What it would close: something lent before MCP went off is within its agent's reach again when MCP goes on. The window says so at both moments.
    - **Whether the two settings should ever be settable from a config.** They aren't. The review says to persist them "in config/settings"; they are kept in the saved state and changed only in a menu at this Mac, so that an imported config can't open a network.
    - **Whether MCP should come switched on.** It does, with nothing listening until there is a token, a pairing code or something lent, as before.

**Phase 2 additions (2026-12-04).** design note: "Extend it to also allow application or application group. The agent's working area should be a group on the left side, under everything else -- always. Each agent granted access the browser will show their name or identifying data and land the spaces they have access to right under them. Clicking on an agent used space allows the user to watch. Right click there to select return OR right click on the placeholder in the users space to select return. Missing is an agent notification area where an active agent can present simple updates or notifications -- this would be visible to the user at all times and always present in the browser -- likely under the notification/icon area top right. Small and discrete." They're folded into the list below. How each one behaves is in [concept](concept.md#agent-area-and-warp).

**Phase 2 priority (2026-12-04): remote warp comes first, not last.** design note: "Don't treat Remote Warp (`earlier prototypes`) as a Phase 2 afterthought".
- **Why:** Claude Code runs on the workstation beside Bulkhead, but the Remote agents (*Atlas*, *Billing-Agent*, *Ops-Agent*) run on the remote host and connect over a private overlay network.
- **What it buys:** one scoped MCP, with a token per agent, that works the same locally and over remote warp serves both kinds of agent from day one. It also unblocks the work the remote host's agents are running against web-only billing and PSA portals.
- **What it settles:** it answers [open question 1](#open-questions).
- **Three more details:**
  - return one app from a lent group, or everything at once, with a kill switch
  - strict isolation between agents
  - a tighter agent line

All of it is folded into the list below.

- **The first agents are both kinds, from the start:**
  - **Claude Code** on this Mac, over local MCP.
  - **The Remote agents** on the remote host, over remote warp ([D7](decisions.md#d7-remote-warp-one-time-codes-pinned-tls-nothing-listening-by-default)).

  Remote warp is built alongside local warp, not after it.
  - **One protocol for both.** A remote agent gets the same scoped MCP tools as a local one, as well as CDP. `bulkhead-connect` carries both over its pinned TLS connection, with the agent's paired key.
  - **A remote agent pairs once, then holds nothing without a warp** ([D8](decisions.md#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp), amending D7). design note: "a one time handshake is good middle ground as long as we can guarantee an agent has access to nothing if a warp isn't sitting in their hands."
    - **Pairing:** you make a one-time code for a named agent, such as *Atlas*, and paste it on the remote host once. The two sides swap and pin keys. The name comes from your config, never from the agent.
    - **Warping:** *Warp to Atlas*, with no code. Atlas's helper connects with its key.
    - **Nothing in hand, nothing reachable:** Bulkhead listens only while a remote agent holds something, and turns away any paired agent with nothing lent during the TLS handshake. When the last grant returns, the connection and the listener close.
    - **The guarantee is tested:** a paired agent with nothing lent can't connect. One holding a grant reaches only that grant, and is cut off the moment it returns.
  - **Scheduled and background agents are opt-in per space,** never a silent takeover. By default, an agent running with nobody at the Mac gets only what you lend it by hand. A space has to opt in before such an agent may work in it, and the agent still shows in the agent area and the activity log.
- **The agent area: a group at the bottom of the rail, under everything else, always.** *Rearrange* can't move it, and nothing can be put below it. It replaces the agent space pinned at the top.
  - **One entry per agent with access,** showing its name and colour and what identifies it: *on this Mac*, or the machine it connects from. Its status is beside it: *idle*, *working*, *needs you* or *done*.
  - **Right under each agent, the spaces it has something from,** each with that space's own tile. **Under each space, what the agent holds from it:** each tab, app or app group, with its own icon.
    - A space appears there when the first thing from it is warped to that agent, and goes when the last thing comes back.
  - **Click an agent, a space or an item** to watch it live, view-only, with *Take control*.
- **Warp lends a tab, an app or a whole app group,** each with a placeholder where it was in your own space:
  - a tab leaves *With Claude* in the tab strip
  - an app stays on the app bar, dimmed, with the agent's mark
  - an app group keeps its place and outline on the app bar, dimmed, with the agent's mark
- **Return, from either end, one thing or all of it.** Return cuts the agent off at once: a command already on its way is refused, and its debugging sessions on those pages end.
  - **One thing:** right-click it under the agent, or right-click its placeholder in your space, and choose *Return to Contoso*. That works for a tab, an app or a whole group.
  - **One app from a lent group:** right-click that app, in the group under the agent or in the dimmed group on the app bar. The rest of the group stays with the agent.
  - ***Return All*** sits on a space under an agent (everything that agent has from that space), on a lent group (the whole group), and on the agent itself (everything it has, from every space).
  - **The kill switch:** one shortcut returns everything from every agent and ends every remote grant at once. It works even when Bulkhead isn't the app in front, and it takes over from *Stop all remote*.
  - The menu names the space so it can't be read as an app's *Return* mode. Earlier documents and the S3 spike call this *pull back*.
- **Each agent reaches only its own.** Every agent has its own token. With several in the agent area at once (Claude Code, Atlas, Billing-Agent), each token lists and reaches only that agent's own tabs and what's lent to it, never another agent's. Tests check this locally and over remote warp.
- **The agent line: a small strip top right, just under the toolbar's icons, always there, in every space.**
  - **Each update is a pill:** the dot of the space it's about, the agent's name, and up to 80 characters of plain text. No links, markup or pictures, so it can't pass for the browser's own words.
  - **Click a pill** to watch the tab it's about. **×** dismisses it.
  - **A light rate limit,** so a chatty agent can't fill the corner. A faster update replaces the one waiting.
  - Older updates are one click away. *Needs you* stays until it's dealt with.
- Scoped CDP proxy and MCP server, per-agent tokens. The MCP server gains `notify`, for the agent line.
- **Remote warp:** lend a tab, an app or an app group to a paired agent on another machine, as above. *Pair an Agent…* sits in the agent area's menu, and *Unpair…* in each remote agent's. A paired agent stays in the agent area, dimmed, with nothing under it, so you can drag something onto it.
- **MCP on or off, and where it listens** (added by the Phase 2 design review, 2026-12-05). *MCP On* and *MCP Listen On* sit in the *Agents* menu, the agent area's menu and the *Bulkhead* menu. Off, every agent is disconnected and nothing listens. On, Bulkhead listens only on the networks that are ticked: this Mac, ZeroTier and Tailscale as it comes, and a private LAN only if you tick it ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)).
- Take control and hand back, `USER_IN_CONTROL` errors
- Per-space agent policy:
  - whether tabs, apps and groups may be warped
  - navigation domains
  - whether new tabs may open in the client's identity
  - scheduled and background agents, off unless the space opts in
- Activity log with export, including optional automatic recording of what's lent, and every update an agent posts to the agent line
- **The config's `agent:` rail entry goes.** The agent area is always last and is drawn from `agents:` and from what's lent. A config that still has the entry loads with a warning, and the entry is dropped.

**Settled (2026-12-04), each as it was proposed:**
- **A template group lent while the template changes.** The lent placement stays as it was while the agent has it, and catches up when it returns, so a page never changes under the agent. [D15](decisions.md#d15-a-lent-group-stays-as-it-was-lent).
- **Apps in a lent group that aren't open yet.** They're listed to the agent as closed, and each opens when the agent asks for it, not all at once. [D15](decisions.md#d15-a-lent-group-stays-as-it-was-lent).
- **The kill switch's key.** ⌃⌥⌘., registered with macOS for the whole system. If another app already holds it, Bulkhead says so and doesn't take it; the menu and the button still work. [D17](decisions.md#d17-the-kill-switch-has-one-key-for-the-whole-mac).
- **How a space opts in to scheduled agents, and what such an agent may take.** A standing grant that you make: the space's policy names one agent and one app or group, and you still lend it yourself, once. It is read-only unless the entry says otherwise. [D14](decisions.md#d14-scheduled-agents-hold-a-standing-grant-where-the-space-opts-in).
- **A dropped connection while something is lent.** The grant waits 30 seconds for the same agent's key to reconnect, then returns. [D16](decisions.md#d16-a-dropped-connection-gets-30-seconds).
- **The agent line and the place for counts.** The agent line is at the right end of the app bar's row, just under the toolbar's icons. The counts, when they're built, go with the icons above it. [D18](decisions.md#d18-the-agent-line-sits-under-the-toolbars-icons).

**Settled by the Phase 2 design review (2026-12-05):** the five calls listed under the status above. Four keep the build as it was and one changes it. They are recorded as [D22 to D26](decisions.md#the-owners-review-of-phase-2-d22-to-d26).

## Phase 3: Daily-driver polish & MSP power

**Phase 3 polish passes (in progress):**
- **Pass 3A-1 (Theme Lab) — built:** Standalone Theme Lab outside `src/` (`app/lab/`, `--lab` build mode, DPR-2 Electron shot script).
- **Pass 3A-2 (Visual & Theme Pass + Custom Image Icons) — built:** `Slate` / `Graphite` / `Paper` themes (`System` default, chrome-only per [D27](decisions.md#d27-three-chrome-themes-slate-graphite-paper-system-by-default-never-flipping-websites)), deep OKLCH-tinted glass tiles, translucent machined hairlines, recessed viewport frame, shape grammar, 12-colour OKLCH palette (6×2 grid + *Other…* disclosure), and safe main-process custom raster image icons for Spaces and Apps ([D28](decisions.md#d28-custom-raster-image-icons-for-spaces-and-apps-are-main-process-only-128128-png-and-invisible-to-agents)).
- **Pass 3B (Status Bar & Alerts) — built:** Opt-in per-app unread counts (`count`, `count_from`), main-frame-only `setAppBadge` / `Notification` preload hooks (zero Dock badge leak), background space **doze** with 30-second opt-in auto-warm ([D29](decisions.md#d29-opt-in-global-status-bar-counts-background-space-doze-and-30-second-auto-warm-d6-opt-in-exception)), and global chips in `.tools`.
- **Pass 3C (Media Controls) — built:** Always-present fixed-width `<MediaBar>` in `.tools`, main-world MediaSession + `HTMLMediaElement` preload hooks, global volume & composed mute, Media menu, and system-wide `⌃⌥⌘M` Silence hotkey ([D30](decisions.md#d30-always-present-media-controls-multi-source-recency-lent-page-audio-boundaries-and-global-silence-hotkey)).
- **Pass 3D (Right Companion UI) — built:** Send any local or template App or App Group to the right Companion rail from context menus (zero YAML), mix Apps from multiple Spaces in one Companion group while each App preserves its originating Space credentials/partition, instant mini-browser icon strip flipping with state preserved, rail/app right-click management, and verified `Open Link in <Active Space>` ([D31](decisions.md#d31-cross-space-companion-ui-per-app-credential-preservation-and-right-pane-mini-browser-strip)).
- **Pass 3E (App Properties Panel & Startup Wake Reliability) — built:** Unified `Properties…` sheet for local Space Apps, template-backed Apps, and Companion Apps (exact Home URL editing with strict `http:`/`https:` and template `{{var}}` scheme validation, `Save` / `Save & Go` / `Use current page`, Name, Return/Follow mode, Sleep Policy, Status Bar Count & `count_from` source, custom Icon, and Remembered Agent Sites), incognito-to-Companion refusal, and fixes for stale Follow/sleeping URL snapshots and first-launch slept/unopened app loads ([D32](decisions.md#d32-unified-app-properties-exact-url-validation-and-startup-wake-reliability)).
- **Pass 3F (Smart MediaBar) — built:** Steady-stream priority (`STEADY_MS = 4000` ms) so short notification dings never hijack continuous music streams or leave ghost entries, **Quiet Other Apps (Solo)** mode muting every other live view cleanly with auto-release on close/sleep/ignore, and per-App `media_ignore` (Space Apps, Template Apps, and Companion Apps) editable from App `Properties…` and the MediaBar chevron menu ([D33](decisions.md#d33-smart-mediabar-steady-stream-priority-quiet-other-apps-solo-and-per-app-media_ignore)).
- **Pass 3G (Live Bugfix Trio) — built:** Multi-entry wake recovery preserving Back/Forward history + freeze/resume visibility ordering & dead-stick recovery, widened App Properties panel (`760px`) with wrapping Home URL textarea, and Space-scoped exact host:port + SHA-256 fingerprint-pinned `wss://` support via `secureServerOf()` in `certificateError()` and `barred()` so trusted local device certs (e.g. UniFi OS on `192.168.1.1`) work for `wss://` WebSockets while preserving immediate `certificate-forget` revocation before and after restart ([D34](decisions.md#d34-space-scoped-fingerprint-pinned-wss-certificate-handling-and-multi-entry-wake-recovery)).

- **Pass 3H (Icon Picker Polish) — built:** Added 10 classic 24×24 line icons (`paintbrush`, `gear`, `wifi`, `cpu`, `clipboard`, `card`, `sparkle`, `sun`, `rocket`, `compass`; 56 total), refactored the Icon section in both Space Look and App/Companion Properties into a dedicated top action row (`Initials`/`Site icon` + `Choose image…`), a 4×14 even icon grid, and a full-width live-search/custom-text field below that filters by name/alias without blur-clobbering clicks while preserving 1–2 letter and emoji entry.

**Later Phase 3 items:**

- Link routing rules and the space picker; act as the macOS default browser
- Site rules for lifecycle (e.g. `pinterest.com` → Ephemeral)
- Media hub with browser-wide volume
- Video capture: tab or window, mic narration, capture-safe window mode, quick markup on screenshots
- *Open in space…* (*Send to companion* shipped in Pass 3D)
- Per-space download folders and proxy
- Presentation mode
- Space-local and multi-instance extensions

## Phase 4: techs

- Signed, notarized DMG with auto-update. Signing already exists from S1.
- **Team config source:**
  - golden templates and standard client spaces, mirrored and signed, pushed to every tech
  - local overrides allowed for anything except templates
- **Onboarding a tech:** install the app, sign in to 1Password, subscribe to the team source. They have every client space and template.
- Revisit CEF or the fork track if extension limits are costing more than a switch would

## Later, if it's a hit

- source-available release: pick a license, check the history for anything client-specific, make the repo public
- A Windows port, if growth demands it

## Open questions

1. **Agents (answered 2026-12-04):** both kinds from the start. Claude Code runs on this Mac over local MCP. The Remote agents (*Atlas*, *Billing-Agent*, *Ops-Agent*) run on the remote host and connect over remote warp, over a private overlay network, with the same scoped MCP. Scheduled and background agents are opt-in per space. Built: see [Phase 2](#phase-2-agent).
2. **One space, one identity, strictly?** Some clients have two tenants, or you sign in both with GDAP partner access and with a client-native account. Should that be two spaces, or one space with sub-identities?
3. **Lifecycle defaults:** is 1 min to freeze and 5 min to sleep right for "aggressive"? Should ephemeral tabs close, or only sleep?
4. **Team config source** (not needed until the first tech joins): a git repo, SharePoint, or a URL?
5. **DRM media (Spotify, Netflix):** stock Electron has no Widevine, so Spotify's web player won't play ([S4](docs/architecture.md)). Options:
   - build on castlabs' Electron for Content Security, which adds Widevine and needs their signing service at build time
   - leave DRM media to Spotify's own app
