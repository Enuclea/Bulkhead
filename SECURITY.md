# Security Policy

Bulkhead is a source-available browser designed to isolate administrative sessions across client Spaces and enforce strict boundaries around AI agent automation. We take security reports seriously.

## Supported Versions

| Version | Supported |
|---|---|
| `0.1.x` (Public Alpha, macOS arm64) | Yes |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Report vulnerabilities privately through either:
1. **GitHub Private Vulnerability Reporting:** https://github.com/Enuclea/Bulkhead/security/advisories/new
2. **Email:** `bulkhead@enuclea.com`

Include:
- Bulkhead version and macOS version (`arm64`)
- Clear reproduction steps or a minimal proof of concept
- Affected security boundary (Space cookie/storage isolation, Agent Warp / site fence, certificate pinning, popup/navigation controls, extension verification, or config import)
- Expected vs. actual behavior

## Disclosure Timeline

- **Acknowledgment:** Within 2 business days.
- **Triage & Severity Assessment:** Within 5 business days.
- **Remediation:** Critical/High issues are prioritized for immediate patch release; we coordinate disclosure timing with the reporter once a fix is published.

## Out of Scope

- Vulnerabilities inside third-party websites opened within a Space (unless Bulkhead violates cross-Space isolation or its documented security controls).
- Local attacker scenarios that already possess full unprivileged code execution as the same macOS user (except where Bulkhead explicitly documents defense-in-depth such as extension signature verification and config import validation).
