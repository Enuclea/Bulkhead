# Bulkhead Browser

*A bulkhead is the watertight wall that keeps one compartment of a ship from flooding the next.*

**Bulkhead Browser** is a **source-available** ([BUSL-1.1](LICENSE)) Chromium-based multi-tenant MSP browser for Apple Silicon macOS (`arm64`). Born in MSP operations, Bulkhead Browser is built for anyone who manages many organizations or accounts in one sitting — MSP engineers, agencies, consultants, bookkeepers/CPAs, DevOps and cloud engineers, or anyone who wants strict work/personal separation. Each context gets a **Space** with its own isolated cookies, storage, cache, permissions, proxy, and downloads. Your own tools stay docked beside every Space without sharing a single cookie.

- **Website:** https://runbulkhead.com
- **Downloads:** [Latest Signed & Notarized Release](https://github.com/Enuclea/Bulkhead/releases/latest)
- **Quick-Start Guide:** [Quick-Start Guide (PDF, 4 pages)](docs/Bulkhead-Quick-Start-Guide-v0.2.0.pdf)
- **Repository:** https://github.com/Enuclea/Bulkhead
- **Contact:** `bulkhead@enuclea.com`
- **License:** [BUSL-1.1](LICENSE) — **free forever for personal, non-commercial use**. Enuclea LLC also separately grants Bulkhead **free forever to accredited education and registered non-profits (501(c)(3) / NPOs)**, with in-kind software donation letters available on request via `bulkhead@enuclea.com`. Public Alpha builds are free for commercial evaluation during the Alpha window; upon `v1.0`, commercial production use requires an offline-signed annual license (*Solo*, *Small Team*, or *Site*). Converts to **Apache-2.0** after 4 years.

![Bulkhead Browser showing the Northwind Legal client Space on the left beside the pinned Enuclea Runbooks Companion Panel on the right](docs/images/space-and-companion.webp)

*Client Space (`Northwind Legal`, signed in as `admin@northwindlegal.example`) beside the Pinned Companion Panel (`Enuclea Runbooks`, signed in as `ops@enuclea.example`) — two separate identities side by side, zero shared cookies.*

## Install (Signed & Notarized macOS Release)

Requires an **Apple Silicon Mac (`arm64`)** running **macOS 13 (Ventura) or later**.

### Install via Homebrew

```bash
brew install --cask enuclea/tap/bulkhead
```

To upgrade later:

```bash
brew upgrade --cask bulkhead
```

Published in the official **[Enuclea/homebrew-tap](https://github.com/Enuclea/homebrew-tap)** repository *(on Homebrew 7+, run `brew trust enuclea/tap` first if prompted that it is an untrusted third-party tap)*.

### Direct DMG Download

Download the latest `.dmg` and `SHA256SUMS.txt` from **[GitHub Releases](https://github.com/Enuclea/Bulkhead/releases/latest)**, open the DMG, and drag **Bulkhead.app** to `/Applications`.

Every official release build is:

- **Apple Developer ID–signed** with the **hardened runtime** and a **secure timestamp**
- **Apple-notarized and stapled**, and **Gatekeeper-verified**
- Published with **`SHA256SUMS.txt`** checksums
- Backed by **GitHub Sigstore build provenance attestations**

Verify a downloaded DMG before opening it:

```bash
shasum -a 256 -c SHA256SUMS.txt
gh attestation verify Bulkhead-0.3.0-arm64.dmg --repo Enuclea/Bulkhead
```

New to Bulkhead? Grab the printable **[Quick-Start Guide (PDF, 4 pages)](docs/Bulkhead-Quick-Start-Guide-v0.2.0.pdf)** for Spaces, Companion, Agent Warp, Privacy Lock, Import & Migrate, and keyboard shortcuts.

## Core Capabilities

| Feature | What it does |
|---|---|
| **Watertight Spaces** | Every Space owns its own partition for cookies, storage, cache, permissions, proxy, and downloads. Nothing crosses between clients or between work and personal accounts. |
| **Apps & Golden Templates** | Pin core portals as permanent Apps (*Return* snaps back to home; *Follow* remembers where you left off) or deploy parameterized Templates across client Spaces. |
| **Pinned Companion Panel** | Keep your internal PSA, runbooks, or AI assistant docked on the right beside any client Space — separate identity, URL-only *Open Left* links, stays pinned as you switch Spaces. |
| **Non-Blocking Agent Warp & Site Fence** | Lend a single logged-in tab, app, or group to a local (MCP/CDP) or paired remote agent over pinned TLS. The agent works off-screen without hijacking your cursor or blocking your other Spaces — watch live, hit *Take Control* at any moment, pull back with *Return*, or stop everything with the latched *Kill Switch*. |
| **Built-In Capture & Markup** | Capture a tab or region directly into the active Space's folder, annotate with Arrow, Box, and Blur redaction tools, and copy straight to the clipboard. |
| **Daily-Driver Polish** | Global ticket/inbox count chips, an always-present MediaBar with one-click *Silence* and *Solo*, per-space/app tab sleep policies, 56 built-in icons, and *Slate*, *Graphite*, and *Paper* chrome themes. |
| **Own Your Config** | Spaces, templates, apps, and site rules live in one plain local YAML file (`bulkhead.config.yaml`) with validated export and consent-gated import — no forced cloud account. |
| **Import & Migrate** | Overlay profiles, apps, and bookmarks from Wavebox (`.waveboxdata`), Chrome/Chromium, Safari (`Bookmarks.plist`), or Firefox (`bookmarks.html`) inside a non-destructive sandbox with pre-apply backups and a 30-day **Ghosted** holding Space. Original browser profiles and export files are strictly read-only, so even if you delete or expire **Ghosted**, you can always re-import the original source later. |

### Non-Blocking Background Agent Warp

![Bulkhead Browser Agent Warp Watch Mode showing an AI agent working inside Northwind Legal with Take Control, Return, and the top-right Agent Line](docs/images/agent-warp-watch.webp)

*Watch Mode while an agent works inside a lent `Northwind Legal` tab: your cursor, keyboard, and other Spaces stay 100% yours, with instant **Take Control**, **Return**, and the live top-right **Agent Line**.*

## How Bulkhead Compares

See **[docs/comparison.md](docs/comparison.md)** for a full architectural comparison, including where alternatives win today.

| Capability | Bulkhead Browser | Chrome Profiles | Firefox Containers | Wavebox | Screen-Takeover Agents |
|---|---|---|---|---|---|
| Isolated Spaces in one window | ✓ | Separate windows | Cookie containers (tab-level) | ✓ | — |
| Pinned cross-identity Companion Panel | ✓ | — | — | Partial (split view) | — |
| Per-app sleep & parameterized Templates | ✓ | — | — | Sleep only | — |
| Non-blocking, site-fenced MCP Agent Warp | ✓ | — | — | — | Blocks cursor / screen |
| No forced cloud account + source-available | ✓ (BUSL-1.1 → Apache-2.0) | Local profiles (closed) | ✓ (MPL-2.0) | Cloud account (closed) | Varies |

## Building from Source (Contributors)

For local development on macOS Apple Silicon (Node.js 24+):

```bash
cd app
npm ci
npm run build
npm start
```

Run the full verification suite (`typecheck`, unit tests, and Electron E2E):

```bash
cd app
npm run check
```

To build a local unsigned DMG for contributor testing (strictly for local builds without Enuclea's Developer ID certificate; leaves `/Applications/Bulkhead.app` untouched):

```bash
cd app
./scripts/mac-build.sh --unsigned
```

## Documentation

- [Quick-Start Guide (PDF, 4 pages)](docs/Bulkhead-Quick-Start-Guide-v0.2.0.pdf) — Print-ready 4-page walkthrough of Spaces, Companion, Agent Warp, Privacy Lock, Import & Migrate, shortcuts, config, and licensing
- [docs/comparison.md](docs/comparison.md) — How Bulkhead Browser compares to Chrome Profiles, Firefox Containers, Wavebox, and screen-takeover agents
- [app/README.md](app/README.md) — Architecture, build, testing, and code layout
- [docs/concept.md](docs/concept.md) — Product model, vocabulary, and feature design
- [docs/architecture.md](docs/architecture.md) — Isolation model, Warp mechanics, agent bridge, extensions, and lifecycle
- [docs/decisions.md](docs/decisions.md) — Key engineering decisions and tradeoffs
- [docs/roadmap.md](docs/roadmap.md) — Build phases and roadmap
- [docs/examples/bulkhead.config.yaml](docs/examples/bulkhead.config.yaml) — Annotated example configuration
- [SECURITY.md](SECURITY.md) — Vulnerability reporting and security scope (`bulkhead@enuclea.com`)
- [CONTRIBUTING.md](CONTRIBUTING.md) — Contributor guidelines

## License

Bulkhead Browser is **source-available** under the [Business Source License 1.1 (BUSL-1.1)](LICENSE) (Licensor: **Enuclea LLC**).

- **Free forever:** Personal, non-commercial use by an individual, plus security auditing, testing, and non-production development.
- **Education & non-profits (501(c)(3) / NPOs):** Enuclea LLC separately grants Bulkhead **free forever to accredited education and registered non-profits (501(c)(3) / NPOs)**, with in-kind software donation letters available on request via `bulkhead@enuclea.com`.
- **Public Alpha window:** Public Alpha builds may be used free of charge for evaluation (including commercial evaluation) during the Alpha window. Upon general release (`v1.0`), commercial production use of Alpha builds sunsets and requires a paid, offline-signed annual Bulkhead license (**Solo**, **Small Team**, or **Site**).
- **Change License:** Each released version automatically converts to the **Apache License, Version 2.0** four (4) years after its first public release date.
- **Third-party notices:** Bundled Electron, Chromium, and FFmpeg (LGPL-2.1) components remain governed by their respective open-source licenses.
- **Inquiries:** Visit https://runbulkhead.com or contact `bulkhead@enuclea.com`.
