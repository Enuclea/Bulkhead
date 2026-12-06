# Bulkhead

*A bulkhead is the watertight wall that keeps one compartment of a ship from flooding the next.*

Bulkhead is a **source-available** (BUSL-1.1) Chromium-based browser for Apple Silicon macOS (`arm64`), built for people who manage many client organizations in one sitting — starting with MSP engineers. Each client gets a **Space** with its own isolated identity: cookies, storage, cache, permissions, and downloads. Your own tools travel beside every Space without sharing a single cookie.

- **Website:** https://runbulkhead.com
- **Repository:** https://github.com/Enuclea/Bulkhead
- **License:** Source-Available under [BUSL-1.1](LICENSE) — Public Alpha builds are free for evaluation (including commercial evaluation) during the Alpha window; upon general release (`v1.0`), commercial production use of Alpha builds sunsets and requires a paid Bulkhead license (*Solo*, *Small Team*, or *Site*). Converts to Apache-2.0 after 4 years.

## Core Capabilities

| Feature | What it does |
|---|---|
| **Watertight Spaces** | Every Space owns its own partition for cookies, storage, cache, permissions, proxy, and downloads. Nothing crosses between clients. |
| **Apps & Golden Templates** | Pin core portals as permanent Apps (*Return* snaps back to home; *Follow* remembers where you left off) or deploy parameterized Templates across client Spaces. |
| **Pinned Companion Panel** | Keep your internal PSA, runbooks, or AI assistant docked on the right beside any client Space — separate identity, URL-only *Open Left* links, stays pinned as you switch Spaces. |
| **Agent Warp & Site Fence** | Lend a single logged-in tab, app, or group to a local (MCP/CDP) or paired remote agent over pinned TLS. Watch live, hit *Take Control* at any moment, pull back with *Return*, or stop everything with the latched *Kill Switch*. |
| **Built-In Capture & Markup** | Capture a tab or region directly into the active Space's folder, annotate with Arrow, Box, and Blur redaction tools, and copy straight to the clipboard. |
| **Daily-Driver Polish** | Global ticket/inbox count chips, an always-present MediaBar with one-click *Silence* and *Solo*, per-space/app tab lifecycle, 56 built-in icons, and *Slate*, *Graphite*, and *Paper* chrome themes. |
| **Own Your Config** | Spaces, templates, apps, and site rules live in one plain YAML file (`bulkhead.config.yaml`) with validated export and consent-gated import. |

## Quick Start (macOS Apple Silicon)

```bash
cd app
npm ci
npm run build
npm start
```

Run the full verification suite:

```bash
cd app
npm run check
```

To build a local unsigned DMG without replacing `/Applications/Bulkhead.app`:

```bash
cd app
./scripts/mac-build.sh --unsigned
```

## Documentation

- [app/README.md](app/README.md) — Architecture, build, testing, and code layout
- [docs/concept.md](docs/concept.md) — Product model, vocabulary, and feature design
- [docs/architecture.md](docs/architecture.md) — Isolation model, Warp mechanics, agent bridge, extensions, and lifecycle
- [docs/decisions.md](docs/decisions.md) — Key engineering decisions and tradeoffs
- [docs/roadmap.md](docs/roadmap.md) — Build phases and roadmap
- [docs/examples/bulkhead.config.yaml](docs/examples/bulkhead.config.yaml) — Annotated example configuration
- [SECURITY.md](SECURITY.md) — Vulnerability reporting and security scope
- [CONTRIBUTING.md](CONTRIBUTING.md) — Contributor guidelines

## License

Bulkhead is **source-available** under the [Business Source License 1.1 (BUSL-1.1)](LICENSE) (Licensor: **Enuclea LLC**).

- **Free use:** Personal, non-commercial use, security auditing, testing, and non-production development.
- **Public Alpha window:** Public Alpha builds may be used free of charge for evaluation (including commercial evaluation) during the Alpha window. Upon general release (`v1.0`), commercial production use of Alpha builds sunsets and requires a paid Bulkhead license (**Solo**, **Small Team**, or **Site**).
- **Change License:** Each released version automatically converts to the **Apache License, Version 2.0** four (4) years after its first public release date.
- **Third-party notices:** Bundled Electron, Chromium, and FFmpeg (LGPL-2.1) components remain governed by their respective open-source licenses.
