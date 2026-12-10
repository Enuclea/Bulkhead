# Changelog

All notable changes to Bulkhead are documented here.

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
