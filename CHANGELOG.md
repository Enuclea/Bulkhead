# Changelog

All notable changes to Bulkhead are documented here.

## [0.4.3] - 2026-12-30 - Public Alpha

### Fixed
- **Tabs Kept From Sleeping by Forms Nobody Filled In:** A hidden tab froze but never slept, and kept its memory, when its page had a drop-down with no default marked, a slider, a color picker, or fields filled in by the page's own script. Only input you entered now counts as unsaved.

### Changed
- **`electron`:** `45.8.2` → `45.8.3` (same bundled Chromium `156.0.8078.159`, Node.js `24.24.0` and V8 `15.6.75.113`).
- **Tailscale and ZeroTier Notes:** Both are now recorded as recognised on a real Mac, with pairing and lending checked over a real Tailscale address. Connecting from a second machine over either is still untried.

## [0.4.2] - 2026-12-20 - Public Alpha

### Changed
- **Shell & Privacy Lock Visual Polish (#26):** Refined Space Rail spacing and active edge indicators, Pinned Apps bar pills and active highlights, active tab tint and stage framing, and a cohesive gold Privacy Lock summary card with a higher-contrast **Unlock…** button (WCAG AA contrast across *Slate*, *Graphite*, and *Paper*).
- **Narrow-Window Toolbar Wrapping (#26):** Wrapped the browser chrome tool row cleanly at `<= 1120px` so Settings, Extensions, and Privacy Lock controls no longer clip at `760–800px` window widths.

### Fixed
- **Initial Window Bounds Clamping (#26):** Clamped restored and default `BrowserWindow` dimensions to the matched display's `workArea` so saved bounds never overshoot smaller displays.

## [0.4.1] - 2026-12-20 - Public Alpha

### Upstream Dependency & Runtime Update
Maintenance release rolling in upstream runtime, browser engine, and dependency updates (no user-facing behavior or config schema changes; supersedes Dependabot PRs `#17`, `#22`, `#23`, and `#24`).

- **`electron`:** `45.6.1` → `45.8.2` (updates bundled Chromium `156.0.8078.129` → `156.0.8078.159`, Node.js `24.23.0` → `24.24.0`, V8 `15.6.75.95` → `15.6.75.113`)
- **`preact`:** `11.2.0` → `11.3.0`
- **`@preact/signals`:** `2.11.4` → `2.12.0`
- **`ws`:** `8.23.1` → `8.23.4`
- **`typescript`:** `7.0.2` → `7.1.2`

## [0.4.0] - 2026-12-16 - Public Alpha

### Added
- **macOS Default-Browser Registration & Picker-First Space Picker (D36):** Declares `http`/`https` protocol handling (`CFBundleURLTypes`) so macOS recognizes Bulkhead as a default web browser, wires cold/warm `open-url` and `second-instance` intake with strict `http:`/`https:` validation and bounded external link queues, and adds a **Settings** panel (`Cmd+,` / gear menu) for Default Browser status/registration and saved `link_rules` management. Incoming external links are strictly **picker-first** (never auto-matched by default for multi-tenant safety): the keyboard-first Space Picker highlights the destination hostname while masking URL passwords in both the display and tooltip, supports type-to-filter + `↑`/`↓` + `Enter` + `1`–`9` hotkeys, FIFO queuing for multiple links, one-click **Open in Incognito** (ephemeral session wiped on close, zero extensions, never saves a rule), opt-in **"Always open `<host>` in this Space"** rules persisted in `bulkhead.config.yaml` (blocking shared multi-tenant SSO/sign-in hosts such as `login.microsoftonline.com` and `accounts.google.com`, and warning on unsupported wildcard `*` patterns in config), and strict Privacy Lock / Ghosted Space enforcement (refusing to overwrite hidden Privacy-Locked rules while locked).

### Fixed
- **Google Accounts / Gemini Sign-In Compatibility (#20, D35):** Updated `ownUserAgent()` on `accounts.google.com` to the Chromium-derivative shape (`... Chrome/<major>.0.0.0 Safari/537.36 Bulkhead/<version> (<build>)`) while preserving honest Chromium Client Hints (`Sec-CH-UA*` matching `navigator.userAgentData`, never claiming `"Google Chrome"`), eliminating legacy `WebLiteSignIn` downgrades and *"Your browser is not supported anymore"* errors on `gemini.google.com` while keeping Google passkey sign-in working without `rrk=46` rejections.

## [0.3.0] - 2026-12-11 - Public Alpha

### Added
- **Pinned Sections & Searchable Template Groups:** 3-zone Space Rail layout with pinned top sections (`pinned: true`), scrollable middle rail, and fixed bottom Agents tray. Groups can enable live search & working-set folding (`search: true`, `recent_window`, plus inline **+ Create** and **Show all**) and default group `templates: [...]` inherited by newly created Spaces. Runtime `lastUsedAt` timestamps are tracked in `state.json` with zero YAML churn, and Privacy Lock strictly conceals non-exempt Spaces and blocks locked search/create actions.
- **Native Floating Overlay (#14):** Dedicated transparent topmost `WebContentsView` overlay for notices, screenshot bars (**Copy**, **Mark Up**, **Show**, **Dismiss**), download notices (**Open**, **Show in Finder**, **Dismiss**), and Agent Warp site-access prompts (**Allow**, **Allow & Remember**, **Deny**). Renders cleanly above active Stage and Companion pages with exact 0px layout shift, tight hit-test bounds, zero focus stealing, idle detachment, and automatic hiding whenever full-stage covers (Quick Switcher, Region Capture, Mark Up, Look, or Import & Migrate) are active.
- **Tab Right-Click Menu — Close Tabs to the Right & Close All Tabs:** Added **Close Tabs to the Right** and **Close All Tabs** immediately below **Close Tab** on non-lent tabs with accurate enabled states, server-side Privacy Lock enforcement, lent-tab and Space/Companion App protection, `beforeunload` respect, and **Reopen Closed Tab** support.

### Fixed
- **Space Rail Flex-Shrink Overlap (#12):** Prevented rail groups and Space tiles from collapsing or overlapping vertically when the Space Rail overflows.
- **Agent Site-Fence Scoping on Un-Warped Tabs (#13):** Scoped `H6` partition request enforcement so un-warped user tabs in the same Space as a lent, site-fenced tab suffer zero blocked requests or bogus site-access prompts across favicons, ServiceWorker registrations/updates/fetches, SharedWorkers, DedicatedWorkers, user OAuth/SSO popup windows, and Chrome extensions — while keeping lent-origin ServiceWorker exfiltration and lent direct/redirected favicon exfiltration strictly blocked.
- **Sleeping & Frozen App Wake Recovery (#15):** Hardened `navigationHistory.restore` commit detection with timeout and `loadURL` recovery, preserved `follow`-mode URLs (and `return`-mode home fallback) on empty/blank App snapshots, added immediate loading feedback and rapid double-click race protection, and recovered frozen Apps cleanly after persistent CDP resume failures.

## [0.2.0] - 2026-12-10 - Public Alpha

### Added
- **Import & Migrate Sandbox (#11):** Open from **File → Import & Migrate…**, the Settings menu, or the empty-window screen to detect and read Wavebox, Chrome, Brave, Edge, Arc, Vivaldi, and Safari profiles and bookmarks on your Mac (strictly read-only; never reads cookies, saved passwords, session tokens, or encrypted stores, and never writes to source browser files). Also accepts Firefox or Safari `bookmarks.html`, Chrome `Bookmarks`, Safari `Bookmarks.plist`, and Wavebox `.waveboxdata` exports (including Spaces, Apps, tabs, and Link Engine `sites:` rules) via **Open file…** or drag-and-drop.
- **Non-Destructive Sandbox & Config Backup:** Drag profiles to create Spaces (with inline rename), drop single apps into an existing Space's **Imported** group with URL deduplication, right-click or ⌘-click to ghost items, and review with **Undo** (⌘Z), **Reset**, and **Preview YAML** (Copy or Download) before committing. **Apply to Bulkhead** saves a timestamped backup of `bulkhead.config.yaml` in `history/` before merging while preserving existing Space IDs, order, groups, templates, and policies.
- **30-Day Ghosted Holding Space:** Unplaced profiles and items wait in a **Ghosted** Space for 30 days (`ghosted_expires_at` per Space and group) unless **Skip auto-ghost** is selected. Clicking **Ghosted** reopens Import & Migrate directly on the hold view to rescue profiles or apps back onto Spaces, or delete early with backup; expired holds are pruned automatically.
- **Quick-Start Guide (`v0.2.0`):** Added the updated 4-page [Quick-Start Guide PDF](docs/Bulkhead-Quick-Start-Guide-v0.2.0.pdf) covering Spaces, Companion, Agent Warp, Privacy Lock, and Import & Migrate.

### Notes
- Import & Migrate is unavailable while Privacy Lock is active.
- If macOS TCC blocks direct access to Safari's `Bookmarks.plist`, export bookmarks from Safari (**File → Export → Bookmarks…**) and drop the file into Import & Migrate.

## [0.1.2] - 2026-12-09 - Public Alpha

### Added
- **Privacy Lock Screen-Share Safe Mode (#9, #10):** Instant concealment of non-exempt Spaces across every UI surface (rail, Quick Switcher, global counts, MediaBar, Companion panel, incognito companion side partitions, agent area, downloads, and window title) with per-Space `privacy_lock_exempt` configuration.
- **Engine-Level Suppression & Secure Unlock:** Hides existing sized popup windows without closing or reloading tabs, suppresses new popups, permission sheets, `alert()`/`confirm()` dialogs, and print panels from locked Spaces, aborts already-open permission sheets without persisting denial, gates mutation commands against locked Spaces, integrates macOS 1Password lock, and requires deliberate Touch ID / macOS LocalAuthentication unlock before zero-reload restoration.

### Fixed
- **1Password Extension Settings & Focus (#8, #10):** Implemented Space-isolated `chrome.runtime.openOptionsPage()`, `chrome.tabs.create`/`update`/`remove`, `chrome.windows.create({ url })`, popup `window.open` routing, extension Settings context menu, and live popup/window focus tracking in Electron 45.

## [0.1.1] - 2026-12-08 - Public Alpha

### Added
- **Per-Space Inline Address-Bar Autocomplete (#7):** Strictly Space-isolated inline completion ranking Apps, open tabs, and bounded token-stripped local visit history with Up/Down cycling, zero Incognito persistence, and zero cross-Space or agent/Watch leakage.

### Fixed
- **Agent Warp on Link-Opened Tabs & Promoted Apps (#5, #6):** Only inherit opener family on tabs with a live `window.opener`, and cleanly detach opener-linked or popup-holding views when promoted to an App in the same Space partition so Warp succeeds immediately.

## [0.1.0] - Public Alpha

### Added
- **Watertight Spaces:** Isolated per-client Electron partitions (cookies, storage, cache, permissions, downloads, optional proxy, and incognito wipe-on-close).
- **Apps, Templates & Companion Panel:** Promoted Return/Follow apps, reusable parameterized templates, and a pinned right-hand Companion panel with URL-only Open Left.
- **Agent Warp & Site Fence:** Scoped lending of tabs, apps, or app groups to local (MCP/CDP) or remote (pinned TLS) agents with interactive/read-only/scripted modes, Take Control, live Agent Line, Watch mode, and a latched Kill Switch.
- **Built-In Screenshot & Markup:** One-click capture per Space with native Arrow, Box, and Blur redaction tools.
- **Daily-Driver Polish:** Global status count chips, fixed-width MediaBar with Silence & Solo controls, Slate/Graphite/Paper themes, 56 built-in icons with live search, and keyboard Quick Switcher.
- **Pre-Public Security Hardening:** Strict private-IP/local-only TOFU certificate pinning, hardened popup options with origin display, CRX3 signature & publisher-key verification, manifest-scoped extension permissions, consent-gated config imports, scripted-agent reload-on-return & Take Control CDP suppression, and ServiceWorker/SharedWorker site-fence enforcement.
