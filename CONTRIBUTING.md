# Contributing to Bulkhead

Bulkhead is **Source-Available** under the Business Source License 1.1 ([LICENSE](LICENSE)). Pull requests, bug reports, and security audits are welcome.

## Requirements

- **Platform:** Apple Silicon macOS (`arm64`) only for building and running the desktop app.
- **Node.js:** `24.x` or newer (`npm ci`).
- **Signing & Notarization:** Official signed and notarized releases are built exclusively by maintainers in CI. Local contributor builds use `--no-install` by default.

## Local Development Workflow

```bash
cd app
npm ci
npm run typecheck
npm test
npm run build
npm run e2e
```

All changes must keep:
- `npm run check` (`typecheck`, unit tests, and real-Electron E2E suite) green.
- `app/test/unit/boundaries.test.ts` and `app/test/unit/budgets.test.ts` green (strict layer boundaries, <= 12 direct production dependencies, strict 9-file release `dist/` allowlist).
- Zero secrets, private customer data, or internal infrastructure references.

## License Note

By submitting a contribution, you agree that your contribution is licensed under the repository's BUSL-1.1 license (converting to Apache-2.0 on the applicable Change Date).
