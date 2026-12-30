# Bulkhead Browser Roadmap

**Current status:** **`v0.4.3` Public Alpha** (macOS Apple Silicon).

- **Releases & Verification:** [GitHub Releases](https://github.com/Enuclea/Bulkhead/releases/latest)
- **Release Notes:** [CHANGELOG.md](../CHANGELOG.md)
- **Product Concept & Architecture:** [concept.md](concept.md) · [architecture.md](architecture.md) · [decisions.md](decisions.md) · [comparison.md](comparison.md)

---

## Shipped in `v0.1.0` – `v0.4.3` Public Alpha (macOS Apple Silicon)

Phases 1–3 of the core browser, agent isolation model, Privacy Lock, Import & Migrate, and daily-driver polish are shipped:

- **Watertight Spaces:** Isolated per-Space Electron partitions for cookies, storage, cache, site permissions, downloads folders, optional per-Space proxy, and incognito wipe-on-close.
- **Apps, Golden Templates & Lifecycle:** Promoted *Return* / *Follow* apps, parameterized `{{variable}}` templates across Spaces, per-Space/app/group sleep policies, and `site_rules` for lifecycle overrides.
- **Extensions & Native 1Password Integration:** Carry-along and space-local extensions with per-Space enablement, including first-class 1Password integration (native messaging to the 1Password 8 desktop app, live lock/unlock toolbar state, and automatic autofill-menu shielding on lent pages).
- **Pinned Companion Panel & Open Left:** Right-hand cross-identity Companion Panel that stays docked across Space switches, with URL-only *Open Left* handoffs that never share cookies.
- **Non-Blocking Agent Warp & Site Fence:** Scoped MCP/CDP lending of a single tab, app, or app group to local or paired remote (pinned TLS) agents with `interactive`, `read-only`, and `scripted` modes, Site Fence (including ServiceWorker/SharedWorker and `blob:`/`data:` guards), Watch Mode, *Take Control*, *Return*, live top-right Agent Line, and a latched *Kill Switch* that shuts down MCP until re-enabled.
- **Built-In Capture & Markup:** One-click screenshot capture (`visible`, `full`, or `region`) saved directly into the active Space's `Captures/` folder, native Arrow/Box/Blur redaction markup, and clipboard copy.
- **Daily-Driver Polish:** Always-present MediaBar with *Silence* and *Solo*, global ticket/inbox count chips, *Slate* / *Graphite* / *Paper* themes, 56-icon picker with live search, and `Cmd+K` Quick Switcher.
- **Privacy Lock & Import & Migrate (`v0.1.2` – `v0.2.0`):** Instant screen-share concealment of non-exempt Spaces with Touch ID / macOS LocalAuthentication unlock, plus a non-destructive Import & Migrate sandbox with a 30-day Ghosted holding Space.
- **Native Floating Overlay & Rail Polish (`v0.3.0`):** Native zero-shift floating overlay (`#14`), pinned/searchable rail groups, tab right-click Close Right / Close All, scoped H6 site fence (`#13`), and sleeping app wake recovery (`#15`).
- **Default-Browser Space Picker & Google/Gemini Auth (`v0.4.0`):** macOS `http`/`https` default-browser registration with a strictly picker-first external link Space Picker (explicit opt-in `link_rules`, shared SSO host safeguards, URL credential masking, ephemeral Incognito, Privacy Lock protection) and Google/Gemini Chromium-derivative auth (`#20`).
- **Upstream Dependency & Runtime Update (`v0.4.1`):** Maintenance release rolling in upstream updates for Electron (`45.8.2`), `preact` (`11.3.0`), `@preact/signals` (`2.12.0`), `ws` (`8.23.4`), and `typescript` (`7.1.2`).
- **UI Shell Polish & Window Bounds Clamping (`v0.4.2`):** Refined Space Rail, Pinned Apps bar, active tab framing, Privacy Lock banner contrast across *Slate*/*Graphite*/*Paper*, narrow-window (`<= 1120px`) tool row wrapping, and `workArea`-clamped initial window bounds (`#26`).
- **Tab Sleep Fix (`v0.4.3`):** Hidden tabs no longer stay in memory because of form controls nobody filled in, plus Electron `45.8.3`.
- **Hardened Packaging & Supply Chain:** Space-scoped private-IP/local-only TOFU HTTPS/WSS certificate pinning, CRX3 publisher verification, consent-gated YAML config import/export, and official macOS `arm64` DMG releases signed with Apple Developer ID (hardened runtime + secure timestamp), notarized/stapled, checksummed (`SHA256SUMS.txt`), and backed by GitHub Sigstore build provenance attestations.

---

## Near-Term (v0.4.x to v1.0)

- **Windows build (`Azure Artifact Signing` setup in progress):** Bring full Space isolation, templates, Companion Panel, and daily-driver parity to Windows.
- **Signed auto-updates:** Verified in-app updates for official signed release builds.
- **`v1.0` Commercial Licensing:** Offline-signed annual license files (*Solo*, *Small Team*, *Site*) with no forced cloud account or online license phone-home. Personal, non-commercial use stays **free forever** under [BUSL-1.1](../LICENSE) (converting to Apache-2.0 after 4 years).
- **Built-in video capture:** Tab and window recording with optional microphone narration, pause/resume, and automatic masking of other Space names and the Companion Panel.

---

## Phase 4 — Teams & Per-Space Networking

- **Shared team templates & Space blueprints:** Distribute golden client app groups and standard Space layouts across an engineering team without ever syncing cookies, tokens, or vault secrets (transport TBD — read-only Git repo, SharePoint, or signed HTTPS URL).
- **Per-Space isolated network exits:** Route individual Spaces through dedicated PoP / userspace WireGuard, Tailscale `tsnet`, or self-hosted relay exits with a fail-closed kill switch — allowing two Spaces to reach overlapping private LANs (for example, `192.168.1.1` on two different client firewalls) simultaneously without colliding.
- **Engine track review:** Revisit CEF or a Chromium fork only if Electron's extension API ceiling ever outweighs its maintenance tradeoff (see [architecture.md](architecture.md#engine-options) and [D5](decisions.md#d5-engine-electron-first-confirmed-by-spike-s1a-2026-12-02)).

---

## Open questions

1. **One Space, one identity — strictly?** Some clients require both a GDAP partner sign-in and a client-native admin account. Should that remain two separate Spaces, or should a Space support sub-identities?
2. **Team config distribution transport:** For Phase 4 shared templates and blueprints, what is the cleanest default source — a read-only Git repository, a SharePoint/OneDrive folder, or a signed HTTPS URL?
3. **Lifecycle tuning:** Are the current freeze/sleep thresholds right for *Aggressive* vs. *Standard* policies, and should *Ephemeral* tabs close or only sleep?
4. **DRM media (Widevine):** Stock Electron omits Widevine, so DRM-protected web players (Spotify web, Netflix) do not play inside the browser (see [architecture.md](architecture.md#media-hub)). Trade-off: adopt castlabs' Electron with VMP signing at release time, or leave DRM media to native apps.
