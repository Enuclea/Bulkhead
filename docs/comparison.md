# How Bulkhead Browser Compares

**Bulkhead Browser** is a Chromium-based multi-tenant MSP browser built for people who work across many isolated organizations or accounts in one sitting — MSP engineers, agencies, consultants, bookkeepers/CPAs, DevOps and cloud engineers, and anyone separating work from personal browsing.

This page compares Bulkhead Browser's architecture honestly against the four alternatives people most often use today, including where those alternatives are a better fit right now.

## Quick Comparison

| Dimension | Bulkhead Browser | Chrome Profiles | Firefox Multi-Account Containers | Wavebox | Screen-Takeover / Computer-Use Agents |
|---|---|---|---|---|---|
| **Isolation boundary** | Per-Space partition (cookies, storage, cache, permissions, proxy, downloads) | Per-profile OS window | Per-container cookie jar within shared browser chrome | Per-cookie-container workspace | Shares user's live desktop & browser session |
| **Workspace ergonomics** | Single window, left Space rail, Space-coloured frame & identity chip | Separate OS windows per profile | Tab color underlines & container menus | Single window, sidebar workspaces | Takes over the foreground window |
| **Pinned cross-identity Companion** | Built-in right Companion Panel (stays pinned across Space switches, URL-only *Open Left*) | — | — | Split view (no Space-bound URL-only handoff) | — |
| **Parameterized App Templates & Return/Follow** | Built-in (`{{variable}}` templates across Spaces, per-app Return/Follow & sleep policy) | Bookmarks per profile only | — | App pins + tab sleep (no parameterized Space templates) | — |
| **AI agent delegation** | **Non-blocking off-screen Agent Warp** (MCP/CDP, single tab/app/group, site-fenced, instant *Take Control* / *Return* / latched *Kill Switch*) | Full remote debugging port or manual extension | None built-in | None built-in | Drives real cursor & keyboard; blocks user's screen |
| **Account & config ownership** | Plain local `bulkhead.config.yaml`; **zero forced cloud account** | Local or Google account sync | Local or Mozilla account sync | Cloud account / subscription | Varies |
| **Source availability & personal use** | Source-available ([BUSL-1.1](../LICENSE) → Apache-2.0 after 4 yr); **free forever for personal non-commercial use** | Closed source (Chromium open-source base) | Open source (MPL-2.0) | Closed source SaaS | Varies |
| **Platforms today** | macOS Apple Silicon (`arm64`, macOS 13+) shipped today; Windows planned (`v0.1.x` → `v1.0`, Azure Artifact Signing setup in progress); Linux not planned | macOS, Windows, Linux, mobile | macOS, Windows, Linux, mobile | macOS, Windows, Linux | OS-dependent |

---

## Bulkhead Browser vs. Chrome Profiles

Chrome Profiles provide strong cookie and storage isolation, which is why many multi-tenant engineers start there. The friction appears once you cross 5–30 client tenants:

- **Window sprawl:** Every Chrome Profile is its own OS window. Switching between 15 clients means hunting through Mission Control, Command-Tab, or a crowded Dock — and accidentally pasting into the wrong tenant window looks visually almost identical. Bulkhead keeps every Space in one window with an unmistakable Space colour, identity chip, and keyboard switcher.
- **No pinned cross-identity Companion:** Your internal PSA, runbooks, password manager context, or AI chat cannot stay pinned beside every client profile without juggling manual side-by-side OS windows. Bulkhead's right Companion Panel holds your internal identity beside whichever client Space is open on the left, with URL-only *Open Left* handoffs that never leak cookies.
- **No repeatable client setup:** Setting up the same 5 portals (Entra, Exchange, Intune, Defender, Firewall) across 20 profiles means repeating bookmarks manually. Bulkhead's Golden Templates parameterize URLs per Space in one local YAML file (`bulkhead.config.yaml`) and enforce per-app *Return*/*Follow* navigation and sleep policies.
- **No scoped agent lending:** Opening Chrome's `--remote-debugging-port` exposes the entire browser profile (cookies, extensions, every open tab). Bulkhead refuses external debugging ports and instead lends one explicitly chosen tab, app, or group through a filtered MCP/CDP bridge with site fencing and password-manager shielding.

## Bulkhead Browser vs. Firefox Multi-Account Containers

Firefox Multi-Account Containers are open source, free, and great for lightweight separation of a handful of logins inside one window. Bulkhead differs in five architectural ways:

- **Full Space boundaries, not just cookie jars:** Bulkhead isolates downloads folders, site permissions, per-Space proxy settings, capture/markup folders, and persistent pinned App bars per Space — not just cookie attributes on tabs.
- **Pinned Companion Panel:** Firefox Containers have no persistent cross-identity side panel that stays anchored while switching between client workspaces.
- **Per-app sleep & Return/Follow:** Bulkhead lets you sleep idle client apps aggressively while keeping critical consoles awake, and reset "Return" apps back to their home dashboard instead of leaving stale sub-pages behind.
- **Chromium engine compatibility:** Many enterprise admin portals (Microsoft 365 / Entra, Fortinet, cloud consoles, WebAuthn/passkey flows) are built and tested Chromium-first. Bulkhead runs on stock Chromium via Electron.
- **Non-blocking Agent Warp:** Firefox Containers have no built-in, site-fenced MCP/CDP agent delegation with Watch Mode, *Take Control*, *Return*, and a latched *Kill Switch*.

## Bulkhead Browser vs. Wavebox

Wavebox is a mature, cross-platform Chromium workspace browser for power users managing many web apps and accounts. The key differences are ownership, licensing model, and agent architecture:

- **No forced cloud account or SaaS lock-in:** Bulkhead requires no vendor cloud account to run or sync. Your entire workspace definition lives in a plain, human-readable `bulkhead.config.yaml` file you can back up, version in Git, or move between machines.
- **Source-available & free forever for personal use:** Bulkhead's full source code is inspectable under [BUSL-1.1](../LICENSE) (converting automatically to Apache-2.0 after four years). Personal, non-commercial use is **free forever**. Commercial production use is free during the Public Alpha window and moves to an offline-signed annual license (*Solo*, *Small Team*, or *Site*) at `v1.0` — no online license-server phone-home required to launch your browser.
- **Non-blocking Agent Warp:** Bulkhead is designed from the ground up around lending scoped, logged-in browser surfaces to local or paired remote AI agents without handing over the whole browser or blocking your screen.

## Bulkhead Browser vs. Screen-Takeover / Computer-Use Agents

OS-level computer-use agents automate web apps by capturing your screen and driving the real mouse cursor and keyboard. That works for arbitrary desktop apps, but creates two major problems for browser workflows:

- **Your computer is hijacked while the agent works:** You cannot type an email, read a ticket, or switch to another client while a screen-takeover agent owns the pointer and foreground window. In Bulkhead, a lent tab or app runs **off-screen in the background** — your cursor, keyboard, clipboard, and every other Space remain 100% yours while the agent works.
- **Blast radius and secrets exposure:** A screen-takeover agent sees whatever window is on screen, can click into password-manager autofill overlays, and can navigate anywhere. Bulkhead's Agent Warp enforces:
  - **Explicit per-item lending** (one tab, app, or group — never other Spaces or unlent tabs).
  - **Site Fence** (navigation and ServiceWorker fetches stay clamped to allowed hosts; `blob:`/`data:` top-level navigations blocked).
  - **Password-manager & cookie shielding** (extension menus are emptied on lend and blocked while lent; cookies and raw auth headers are stripped from CDP events).
  - **Human override at any moment** (*Watch* live, *Take Control* with unblockable security reload, *Return* with forced cleanup reload, or a latched *Kill Switch* that cuts off every agent and shuts down the MCP listener).

See [docs/architecture.md](architecture.md) for the exact isolation and Warp mechanics.

---

## Where Alternatives Win Today

Being honest about current limits matters more than a clean checkmark row:

- **Cross-platform availability:** Bulkhead ships first on **macOS Apple Silicon (`arm64`, macOS 13+)**. A Windows build is planned on the [v0.1.x → v1.0 roadmap](roadmap.md#near-term-v01x-to-v10) (Azure Artifact Signing setup in progress), and Linux is not on the current plan (see [D3](decisions.md#d3-macos-only)). If you need Windows, Linux, or Intel Mac today, Chrome Profiles, Firefox Containers, and Wavebox are available right now.
- **Arbitrary Chrome extensions:** Bulkhead gives **1Password** a first-class, tested seat (including native messaging to the desktop app and sign-in popups), but Electron implements only a subset of Chrome's extension APIs. If your daily workflow depends on a large suite of arbitrary Chrome Web Store extensions, Chrome or Wavebox will support them more reliably today.
- **Native desktop GUI automation:** Agent Warp scopes agents strictly to web pages inside Bulkhead. If an agent must click native macOS/Windows desktop applications outside the browser, OS-level computer-use tools are still needed for those steps.
- **General-purpose browser maturity:** Bulkhead is in **Public Alpha (`v0.1.x`)**. If you want cross-device cloud bookmark/history sync, mobile companion apps, or deep Chrome DevTools extensions, Chrome and Firefox remain more mature general-purpose browsers.

## Further Reading

- [README.md](../README.md) — Signed macOS install, verification, and quick start
- [docs/concept.md](concept.md) — Spaces, Apps, Templates, Companion Panel, and Agent Warp
- [docs/architecture.md](architecture.md) — Security boundaries, partitions, and agent bridge details
- [docs/decisions.md](decisions.md) — Architectural tradeoffs behind Bulkhead
- [LICENSE](../LICENSE) — BUSL-1.1 license terms and Apache-2.0 conversion schedule
- [SECURITY.md](../SECURITY.md) — Threat model and vulnerability reporting (`bulkhead@enuclea.com`)
