# Research notes

## ego lite

Repository: [citrolabs/ego-lite](https://github.com/citrolabs/ego-lite) (MIT). Read at commit `56589ea` (Nov 2026).

**What it is.** The repository holds the source-available `ego-browser` agent harness and skill package. **The ego lite browser itself is closed source** and downloaded separately. The harness is Node.js. It drives the browser through `globalThis.ego` bindings that the ego lite app injects, plus raw CDP. Agents (Claude Code, Codex, Cursor) write one JavaScript snippet that calls snapshot, fill, click and wait, and the harness runs it in a single pass.

**Concepts worth borrowing:**

| ego lite | Bulkhead equivalent |
|---|---|
| Task spaces, each with an `ownership` of `agent` or `user` | The agent space, plus per-view `controller` |
| `handOffTaskSpace()` / `takeOverTaskSpace()` | *Take control* / *Hand back* |
| `EGO_TASK_SPACE_USER_IN_CONTROL` error while the user drives | `USER_IN_CONTROL` from the bridge |
| `claimTaskSpace(id)` to adopt a user's space | Warp, but per **tab**, not per space |
| `completeTaskSpace()` leaves the space open for the user | *Hand back* when finished |
| `setAgentTaskState('Waiting for checkout page')` | Agent status line on the placeholder and in the rail |
| Snapshot with short-lived `@N` refs and stable locators | MCP `snapshot` tool |
| Profile chosen when a task space is created | Fixed partition per view |

**Where Bulkhead differs.** In ego lite, task spaces inherit a *profile's* logins. The pitch is that "the agent can always reach your real logins." That suits one person with one identity. For an MSP it's backwards: the agent should have *no* client logins by default, and should get exactly one client session, one tab at a time, by warp. Our isolation is per space (per client). ego lite's is per workspace on top of a shared identity.

**Reuse.** The harness is MIT. If Bulkhead implements the documented subset of `globalThis.ego` (task spaces, tabs, snapshot, CDP send/receive, handoff), the harness and its site "learnings" could run here. It's worth evaluating after the agent phase. Snapshot quality in ego lite depends on engine changes we wouldn't have, so ours would be built from the accessibility tree and DOM over CDP.

## Wavebox

**Keep:**
- the space rail with groups
- pages promoted into apps on an app bar
- groups of apps
- per-extension *space mode*: all spaces, one space, or multiple instances each signed in to its own account

**Fix:**
- **Drift:** things land in the wrong space and spaces get jumbled. Bulkhead treats layout as a config document with stable IDs and explicit order, and never moves anything implicitly.
- **No place for an agent:** Bulkhead adds the agent space and warp.

**Lesson on the engine.** Wavebox started on Electron and moved to Chromium in 2020. 1Password X began working there after the move. That's why 1Password is spike S1, and why the architecture keeps an engine adapter.

## 1Password and custom browsers

- **The desktop-app link needs native messaging,** and 1Password only accepts browsers it trusts.
- **Trusting a custom browser:**
  - **Linux:** add it to `custom_allowed_browsers`
  - **macOS:** it must be code-signed, then added in the app
  - **Windows:** it must be installed under Program Files (per-user AppData installs are rejected), then added
- **Electron has no native messaging,** so an Electron shell can't use the desktop-app link with the extension. Hence the tiered plan in [architecture](architecture.md#1password-plan).
- **Signature checks on macOS:**
  - 1Password's app verifies the code signature of the browser on the other end of the connection.
  - 1Password staff have said the additional-browsers feature only works with code-signed browsers, with no workaround.
  - One user who signed a custom Chromium build with their own developer certificate reported a `BrowserVerificationFailed` error, unresolved. That's why spike S1a uses a proper Apple Developer ID and notarization from the start.
- **No sign of `connectNative` in Electron:** neither Electron's extension docs nor `electron-chrome-extensions` list it. An Electron user on the Chromium extensions group in 2024 hit disconnects while hand-wiring a native host. Building the bridge ourselves (S1a) means implementing Chrome's documented native-messaging protocol in the main process.
- **CEF:** the Chromium Embedded Framework removed its older "Alloy" style around M127/M128. Chrome's extension API is supported only in Chrome-style windows. Whether native messaging works there is unverified, so it's the middle path to probe before any fork.

## Sources

- [citrolabs/ego-lite README, AGENTS.md, docs/native-bindings-api.md](https://github.com/citrolabs/ego-lite)
- [Electron: Chrome extension support](https://electronjs.org/docs/latest/api/extensions)
- [electron-chrome-extensions](https://npmjs.com/package/electron-chrome-extensions) (supported APIs; no native messaging listed)
- [1Password: connect additional browsers](https://support.1password.com/additional-browsers/)
- [1Password community: Windows trusted-browser support](https://1password.community/discussion/comment/719420)
- [1Password community: Wavebox Preview is now Chromium (works with 1Password X)](https://1password.community/discussion/comment/543938/)
- [Wavebox: 1Password extension](https://wavebox.io/kb/1password-extension)
- [Wavebox: extensions with multiple accounts](https://hub.wavebox.io/extensions-multiple-accounts/)
- [chromium-dev: Establishing contextual identities in Chromium](https://groups.google.com/a/chromium.org/g/chromium-dev/c/IZ7peQHHWiE)
- [1Password community: Connect to additional browsers (signed Chromium)](https://1password.community/discussion/144325)
- [1Password community: Support unsigned custom browsers](https://1password.community/discussion/146671/support-unsigned-custom-browsers)
- [Chrome: native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
- [Chromium extensions group: native messaging and EPIPE (Electron)](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/etY3BUx9qD4)
- [CEF announcement: Alloy bootstrap deprecation](https://groups.google.com/g/cef-announce/c/s1WaovAopFo)
- [CEF issue 1947: extension support](https://github.com/chromiumembedded/cef/issues/1947)
