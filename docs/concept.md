# Bulkhead: product concept

## Who it's for

An MSP operator or technician who signs in as, or on behalf of, a dozen clients in an hour. Each client is a separate identity: their Microsoft 365 tenant, firewall portal, line-of-business apps, vendor consoles. The browser has to keep those identities apart completely while the tools you carry stay at hand everywhere: 1Password, your own company's AI, PSA, documentation and RMM.

It starts as one person's daily driver on a Mac, then rolls out to techs as they join ([decisions](decisions.md)).

## What goes wrong today

- **Browser profiles** isolate well, but each profile is a separate window with its own extensions, its own 1Password unlock, and its own layout. A dozen profiles means a dozen windows.
- **Wavebox-style spaces** come closer: one window, a space rail, pages promoted to apps. But layouts drift. Things land in the wrong space and spaces get jumbled, and the agent has nowhere of its own to work.
- **Agents in browsers** either drive your live window (extensions, "computer use") or get a clean browser with none of your logins. Neither fits the common case: *"I've signed in and passed MFA, now you take it from here while I do something else."*

## Principles

1. **A space is an identity.** A page's cookies, storage and cache come from the space that owns it. Where the page is displayed (main area, companion panel, agent area) never changes whose it is.
2. **Resources travel, identities don't.** Extensions, templates, settings and the companion panel are available in every space. Cookies and logins never cross a space boundary.
3. **Nothing moves unless you move it.** Links open in the space they were clicked in. Popups stay with their opener. The layout is a saved document with stable IDs, never something the browser rearranges for you.
4. **The agent has its own lane.** It works in its own space, in plain view, at the bottom of the rail. It touches your sessions only when you warp a tab, an app or an app group to it, and then only what you warped.
5. **Configuration is a file you own.** You can read it, diff it, export it and mirror it.

## Vocabulary

| Term | Meaning |
|---|---|
| **Space** | An isolated identity with its own storage partition, settings, apps and tabs. Usually one per client, plus your own company and personal spaces. |
| **Space group / separator** | Organization in the left rail. Groups collapse (e.g. *Internal*, *Clients*, *Vendors*); separators are plain dividers. |
| **Tab** | An ad-hoc page in the current space's tab strip. |
| **App** | A page promoted to a permanent icon on a space's app bar, in *Return* or *Follow* mode. |
| **App group** | A named cluster of apps on the app bar. It is *local* by default: it belongs to one space and never appears anywhere else. |
| **Template group** | An app group defined once and placed in many spaces. Each placement runs with the host space's identity and settings. |
| **Companion group** | An app group that belongs to one space but is shown in the right-hand fly-out over whatever space you're in. |
| **Agent area** | The group at the bottom of the rail, always last. It has one entry per agent with access. Right under each agent are the spaces it has something from, and under each space, the tabs, apps and app groups it holds. |
| **Agent space** | An agent's own space, for its own tabs in its own identity (accounts made for the agent, never yours). |
| **Warp / return** | Lend a tab, an app or a whole app group to an agent without changing whose session it is, and bring it back. |
| **Agent line** | A small strip top right, under the toolbar's icons, always there. Active agents post short updates to it. |
| **Open left** | Send a link from the companion panel to the space you're working in as a new tab. Only the URL crosses. |
| **Carry-along extension** | An extension installed once and active in every space (1Password, an ad blocker). |
| **Lifecycle policy** | How eagerly a tab sleeps: *Always awake*, *Standard*, *Aggressive*, or *Ephemeral*. |

## Layout

```
┌────────────┬──────────────────────────────────────────────────────────────┬──────┐
│ ● ● ●      │ ‹ › ⟳  [● Contoso] entra.microsoft.com/…   search dl ext ♪ ⚙ │      │
│            ├──────────────────────────────────────────────────────────────┤      │
│ INTERNAL   │ [Admin][Entra][Intune] M365 ▾ │ [Wiki]  ● Claude: 2 of 5  ×  │  AI  │
│  Enuclea   ├──────────────────────────────────────────────────────────────┤      │
│  Personal ♪│ Entra · Users │ Exchange │ ┄With Claude┄ │ Firewall ☾ │ +    │      │
│ CLIENTS  ▾ ├──────────────────────────────────────────────────────────────┤ PSA  │
│  Contoso   │▌                                                             │      │
│  Fabrikam  │▌                                                             │ Docs │
│  Northwind │▌                                                             │      │
│ ───────    │▌          page content (edge band = Contoso's colour)        │      │
│  Scratch ◌ │▌                                                             │      │
│ ───────    │▌                                                             │      │
│ AGENTS     │▌                                                             │      │
│ ◆ Claude  ◐│▌                                                             │      │
│  ▪ Contoso │▌                                                             │      │
│    ○ MFA   │▌                                                             │      │
│ ◆ Nightly ●│▌                                                             │      │
│  ▪ Fabrikam│▌                                                             │      │
│    ▣ M365  │▌                                                             │      │
└────────────┴──────────────────────────────────────────────────────────────┴──────┘
  space rail    address + toolbar / app bar + agent line / tab strip / content   companion
```

**Feel.** It handles the way Wavebox does: a rail of spaces on the left, each space's apps across the top, then its tabs. The differences are in the rail.

- **Space rail (left):** spaces in groups with separators, and the agent area always at the bottom. Status overlays: ♪ playing audio, ◌ incognito, agent activity.
  - **Boxy icons:** each space is a square tile, not a circle: a light centre with a ring in the space's color, holding its initials or an icon you pick.
  - **List or tiles:** *List* shows icon and name in one column. *Tiles* puts spaces side by side, three to a row with a short name under each, so a long client list fits without scrolling.
  - **The rail leans toward the current space's color:** a quiet tone of its hue, in a gradient that deepens toward the bottom. Switching spaces changes the whole side of the window, so you know whose identity you're in before you read anything. It's a tone and never the color itself: a lime-green space gives a dark, greenish rail, not a lime one. The color at full strength is kept for small marks, such as the ring on the tile.
- **Agent area (bottom of the rail):** each agent with access, the spaces it has something from right under it, and under each space what it holds. It stays under everything else, and *Rearrange* can't move it. See [agent area and warp](#agent-area-and-warp).
- **Address row:** navigation, an identity chip showing which space you're in, and the toolbar: capture, search, downloads, extensions, media hub, settings.
- **Agent line (top right):** a small strip just under the toolbar's icons, always there in every space, where active agents post short updates.
- **App bar:** the current space's apps, local app groups, and template group placements, in the order you set. An app or a group lent to an agent stays in its place, dimmed, with the agent's mark.
- **Tab strip:** ad-hoc pages. A tab lent to an agent leaves a placeholder. Sleeping tabs are dimmed.
- **Identity band:** a thin edge around the page in a quiet tone of the space's color. It's a constant cue for which tenant you're about to change, and it never pulls the eye off the page.
- **Companion rail (right):** companion groups. Click one to fly it out over the page, or pin it to dock beside the page.

See the current interface in [space-and-companion.webp](images/space-and-companion.webp) (a client Space beside the pinned Companion Panel) and [agent-warp-watch.webp](images/agent-warp-watch.webp) (Agent Warp Watch Mode), or the [README](../README.md).

---

## Spaces

**Isolation.** Each space has its own storage partition: cookies, local and session storage, IndexedDB, Cache Storage, service workers, HTTP cache, site permissions (camera, mic, notifications), site settings, history, HTTP auth and client-certificate choices. Signing into `admin.microsoft.com` in Contoso has no effect on Fabrikam.

**Shared on purpose.** Carry-along extensions, browser settings, the companion panel (which keeps its own space's identity), and the OS clipboard.

**Per-space settings.** Name, icon, color, incognito, lifecycle defaults, download folder, optional proxy (shipped in v0.1.0 for clients that allowlist a specific egress IP), default search, extension enablement, agent policy, and template variables (see [template groups](#app-groups)).

**Organizing.** Spaces sit in collapsible groups and can be split by separators. You drag to reorder, and the order is saved in config. Dragging is switched on with *Rearrange* and off again when you're done, so a slip while clicking moves nothing, and nothing reorders itself.

**Incognito spaces.** Every app, tab and page in an incognito space is incognito. The layout persists (its apps stay on the app bar) but its sessions don't: storage is wiped when the space closes and again at startup.

**Audio overlay.** A speaker appears on a space's icon while any page in it is making sound. Click the speaker to mute that space.

**Quick switcher.** `Cmd/Ctrl+K` searches spaces, apps and open tabs everywhere, and shows each result with its space's color.

**Presentation mode (planned).** Hides the rail, companion panel, and other clients' names while sharing your screen with a client.

## Apps: promote, don't bookmark

Promote any page (from the tab menu, or by dragging the tab onto the app bar while rearranging) and it becomes a permanent app in the current space, with its live session intact. On the app bar an app is an icon, its site's own or one you pick, with its name in the tooltip.

| Mode | Opening the app in a new browser session | Switching away and back | Pressing Home inside the app |
|---|---|---|---|
| **Return** | Goes to the marked page | Keeps where you were | Goes to the marked page |
| **Follow** | Reopens where you left off | Keeps where you were | Goes to the marked page |

- *Set this page as home* re-marks an app.
- Links inside the app's own site stay in the app. Links elsewhere open as a tab in the same space.
- Each app can have its own lifecycle policy, e.g. *Always awake* for a music app.
- A sleeping app is not a "new session". When it wakes it returns to where it was, in either mode.

## App groups

An app group is a named cluster of apps on the app bar. There are three kinds:

1. **Local (default).** Belongs to one space and never appears elsewhere.
2. **Template: a golden image.** Defined once and placed in many spaces, e.g. *M365 Admin* (admin center, Entra, Intune, Exchange, Defender) placed in every client space. Every placement is identical and stays that way:
   - **Changing the template updates every space it's in, immediately.** Add Defender to *M365 Admin* and it appears in every client space.
   - **A space can't change apps inside a placement.** It can't add, remove, reorder or re-mode them. Editing from any space edits the template, and the editor tells you how many spaces will change.
   - **Each placement opens with its host space's identity.** Per-space differences come only from **space variables**, so one template opens the right tenant everywhere: `https://portal.azure.com/#@{{tenant.domain}}/` becomes `https://portal.azure.com/#@contoso.onmicrosoft.com/` in the Contoso space.
   - **A missing variable is flagged.** A space without one shows the app as *needs tenant.domain* instead of opening a broken link.
   - **One client needs something extra?** Add a local app beside the template group.
   - **Detach** turns one placement into a local group that stops updating. It's explicit and one-way.
   - **When techs join,** templates come from the team config source, so the golden image is the same on every machine.
3. **Companion.** Belongs to one space logically and uses that space's identity, but is shown in the right-hand fly-out. Examples: your company's AI assistant, your PSA, your documentation. A companion group can be incognito, e.g. a scratch search panel that never remembers anything.

## Companion panel

- The companion rail on the right lists companion groups. Click one to fly it out over the page, pin it to dock beside the page, and drag to resize.
- It keeps its own identity. You can have your company's AI open beside Contoso's Entra admin center with zero shared cookies. When you paste between them, that's the OS clipboard, which you chose to use.
- The panel can follow you across every space or be hidden per space (e.g. hidden in Personal).

## Open left: hand a link across, URL only

**The workflow.** You're onboarding Northwind. The onboarding runbook (or your tooling, or the GDAP approval link from Partner Center) is open in the companion panel, in the Enuclea space. The link has to be opened *as the client*, in the Northwind space where you're signed in as their admin. Copy and paste works, but it's friction a dozen times a day.

**Open left** sends a link from the companion panel to the space you're working in, as a new tab:

- Right-click a link in the panel and choose **Open in Northwind**. The menu always names the target space.
- Or use a modifier-click (default `⇧⌘-click`) for the same thing without the menu.
- Or drag the link onto the tab strip.
- A companion group can make this its default (`links: left`), so in a runbook panel a plain click opens left. Good for runbooks and onboarding checklists.

**Only the URL crosses.** No cookies, referrer, `window.opener`, form data or session. Only `http(s)` links are sent, and the new tab opens with the target space's identity and lifecycle defaults. This is the one deliberate hole in the bulkhead, and it carries the least that could get through.

**The general form** is **Open in space…** on any link, in any space. It sends the URL only to a space you pick. Two shortcuts cover the common cases:
- **Open left:** companion → current space
- **Send to companion** (e.g. a client portal URL into your PSA note)

Both follow the same rule.

## Agent area and warp

**The agent area.** A group at the bottom of the rail, under every space, group and separator, always. *Rearrange* can't move it, and nothing can be put below it, so agents are always in the same place and never mixed in with clients. It has one entry for each agent with access to the browser:
- **The agent:** its name and colour, and what identifies it: *on this Mac*, or the machine it connects from. Its status is beside it: *idle*, *working*, *needs you* or *done*. Hover for the rest: how it connects, and whether it is connected now.
- **Right under it, the spaces it has something from,** each with that space's own tile, so you can see whose sessions the agent is in. A space appears there when you warp the first thing from it to that agent, and goes when the last thing comes back.
- **Under each space, what the agent holds from it:** each tab, app or app group, with its own icon.

**Watching and taking control.**
- **Click an agent** to watch its own tabs, in its own space and identity (accounts made for the agent, never yours).
- **Click a space under an agent** to watch everything that agent has from that space. **Click an item** to watch just that tab, app or group. Either way it's shown in the space's colour, so you can see whose it is.
- Pages in the agent area are view-only for you, with a *Take control* button. Taking control pauses the agent on that page; it gets a clear "user in control" error. *Hand back* resumes the agent.

**Warp.** Lend a tab, an app or a whole app group to an agent: choose *Warp to* and the agent from its menu, press ⌃⌘W for the page in front, or drag it onto the agent in the rail.
- **A sheet asks first, every time:** to which agent, in which mode, on which sites, and what you ask of it (*"Reset MFA for jdoe and require re-registration."*). Nothing is lent until you press *Lend*. What the sheet starts with is in [D19](decisions.md#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies).
- What you warp moves to the agent **with its session intact**. It's still signed in as you, in Contoso.
- Something stays where it was, so you can see what's lent:
  - **a tab** leaves a placeholder in your tab strip (*With Claude*). It can't be closed from there; its menu watches it, takes control of it or returns it.
  - **an app** stays on the app bar, dimmed, with the agent's mark
  - **an app group** keeps its place and its outline on the app bar, dimmed, with the agent's mark. Every app in it goes with it. Apps in it that weren't open are listed to the agent as closed, and open in the agent area when it asks for them.
- Click a placeholder to watch it in the agent area. You keep working in everything else.
- What's lent still belongs to its space. Storage, lifecycle and download folder all stay Contoso's. Popups it opens go with it to the agent and come back with it.

**Return.** Return takes the agent off what it had at once: a command already on its way is refused, and the agent's debugging sessions on those pages end. Right-click and choose *Return to Contoso* to bring back:
- **one tab, app or group:** right-click it under the agent, or its placeholder in your own space
- **one app from a lent group:** right-click that app, in the group under the agent or in the dimmed group on your app bar. The rest of the group stays with the agent.

***Return All*** brings back more at once. It's on:
- a space under an agent: everything that agent has from that space
- a lent group: the whole group
- the agent itself: everything it has, from every space

**The kill switch.** One shortcut, ⌃⌥⌘. (Control-Option-Command-period), returns everything from every agent, standing grants included, and disconnects every agent, on this Mac and elsewhere. It works even when Bulkhead isn't the app in front. It is also a button at the top of the agent area and a command in the *Agents* menu. Tokens and pairings stay, so pressing it costs nothing ([D17](decisions.md#d17-the-kill-switch-has-one-key-for-the-whole-mac)). A pairing is the standing arrangement with an agent, and the kill switch is the working gate. Ending the arrangement is a separate act: *Take Its Token Away*, or *Unpair* ([D25](decisions.md#d25-the-kill-switch-leaves-tokens-and-pairings-alone)).

**MCP on or off, and where it listens** ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). Two choices decide whether agents can connect at all, and from where. They are in the *Agents* menu, the agent area's menu and the *Bulkhead* menu. "MCP" here means every way an agent connects, on this Mac or from another machine.
- ***MCP On.*** It's there if you want it. Turned off, every agent is disconnected at once and nothing listens until you turn it on again: not after a restart, and not for a token, a pairing code or something lent. The agent area says *MCP off*, and so does each agent in it.
- ***MCP Listen On.*** The networks Bulkhead may listen on, each with a tick and this Mac's address on it:
  - *This Mac*, for agents on this Mac
  - *ZeroTier*, *Tailscale* and *Private LAN*, for agents on other machines

  As it comes, a private LAN isn't ticked. Bulkhead never listens on a network you haven't ticked, and never uses one in place of another. If this Mac is on none of the ticked ones, nothing listens for other machines, and the window says why.
- **Neither takes anything away.** What is lent stays lent, and tokens and pairings stay. That is the difference from the kill switch, which takes everything back and latches MCP off until you explicitly re-enable it. The window says what is still lent when MCP goes off, and what comes back within an agent's reach when it goes on.

**A lent page asks nothing of you** ([D20](decisions.md#d20-a-lent-page-is-kept-live-out-of-sight-and-asks-nothing-of-you)).
- A page an agent is working on that you aren't watching is kept live out of sight. The agent works the same with your window in front, covered or minimised, or with the screen locked.
- A question the page asks (`alert`, `confirm`) puts no box on your screen. The agent is told and may answer; with no answer, the answer is no.
- A file field opens no panel while the agent drives, and the page's own `print()` does nothing. The two known exceptions are in D20.
- Once you take control, boxes and panels come up as on any page of yours.

**A lent page is out of your vault's reach** ([D26](decisions.md#d26-a-session-is-not-a-key-your-vault-stays-out-of-a-lent-page-until-it-is-returned)).
- Your password manager's menu doesn't open on a page while it is lent, whoever is driving it. That includes you, after *Take Control*. It opens again once the page is returned. To fill a password, sign in before you lend, or return the page first.
- **A session is not a key.** An agent acts as a session you signed in to. It is never given what would sign it in. An agent that needs credentials of its own gets separate 1Password service access, never your browser's vault.
- Taking control stops the agent acting, not looking ([D23](decisions.md#d23-while-you-drive-a-lent-page-its-agent-can-still-see-it)). It goes on seeing the page, so what you type there is its to read. To stop it looking, return the page.

The agent can also finish and hand back. However it comes back, each tab goes to its slot and each app to its place, and a group comes back whole. The menu names the space so it can't be read as an app's *Return* mode.

**The agent line.** A small strip top right, just under the toolbar's icons, in every space. It's always there, even with no agent connected, so it never shifts the window. An active agent posts short updates to it as pills: *● Claude: MFA reset for 2 of 5 users*.
- **A pill has three parts:** the dot of the space it's about, the agent's name, and up to 80 characters of plain text, with no links, markup or pictures. The agent can't choose its own name or colour there, so a pill can't pass for the browser's own words.
- **Click a pill** to watch the tab it's about. **×** dismisses it.
- **It shows the newest pill,** with a count when more are waiting. Click the count for the last few updates from every agent.
- **With nothing new,** it shows a small mark for each connected agent, in that agent's status.
- **Needs you** (the agent asking for you, such as "please approve the MFA prompt") stays until you've dealt with it, and × doesn't clear it.
- **It's quiet.** Nothing makes a sound or goes to macOS's notifications. A light rate limit keeps a chatty agent from filling the corner: one update every 4 seconds for each agent, and one that comes sooner replaces the one waiting. Every update goes in the activity log.

**Boundaries.** An agent sees and acts on only what's under it in the agent area: its own tabs and what you've lent it. It can't list or read your other tabs or spaces, or what you've lent to another agent. Per-space agent policy controls:
- whether tabs, apps and app groups from the space may be warped at all
- whether scheduled and background agents may work in the space. It's off unless the space opts in, so an agent running with nobody at the Mac gets only what you lend it by hand.
  - **The opt-in is a standing grant** ([D14](decisions.md#d14-scheduled-agents-hold-a-standing-grant-where-the-space-opts-in)): the space's policy names one agent and one app or group. That lends nothing. You still lend it yourself, once, and then it stays lent, across restarts, until you return it.
  - It is marked *Standing* wherever it shows: in the sheet before you lend it, in the agent area, in its menu and on the bar while you watch it.
- which domains what's lent may navigate to
- whether the agent may open new tabs with the client's identity
- whether pictures of what's lent are kept with the activity log

Reading cookies through the debugging protocol is something no agent can do in this build, whatever the policy says ([D19](decisions.md#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies)).

**Remote warp.** Your agents may not run on the Mac you work on. They might be on a remote host on the shelf, a home server or a VPS. Remote warp lends a tab, an app or an app group to such an agent, so you don't have to fight a remote browser session you can't see.

**Pair once** ([D8](decisions.md#d8-remote-agents-pair-once-and-hold-nothing-without-a-warp)):
1. In the agent area's menu, choose *Pair an Agent…* and pick the agent from your config (*Nightly*, on the remote host). Bulkhead makes a one-time pairing code.
2. Save the helper from the *Agents* menu (*Save the bulkhead-connect Helper…*) and copy it to the agent's machine; it is one file and needs Node. Paste the code into it there: `node bulkhead-connect.cjs pair <code>`. The two sides swap keys and each remembers the other's. The helper then runs as a service there. It gives the agent the same scoped MCP tools a local agent has, and an ordinary CDP address (`http://127.0.0.1:9222`), so Playwright, Playwright MCP and browser-use work unchanged.
3. *Nightly* now sits in the agent area, dimmed, with nothing under it. Pairing lends nothing.

**Then warp as you would to a local agent:** *Warp to Nightly*, or drag onto it. Pick a mode and the sites it may use; the defaults come from the agent and the space. There's no code to paste. What you lent appears under *Nightly* with a banner such as *Remote · Contoso · Interactive · remote host*, and *Take control* and *Return to Contoso*. Your eyes stay on it, and one click ends it.

The rules:
- **No warp in hand, nothing to reach.** With nothing lent to any remote agent, Bulkhead doesn't listen at all, even if a machine on your network goes bad at 3 a.m. While something is lent, it lets in only the paired agent holding it. Any other paired agent is turned away at the first step of the connection, before it can ask for anything.
- **Only on the networks you ticked.** While it listens, it listens on this Mac's addresses on ZeroTier and Tailscale, and on a private LAN only if you ticked that under *MCP Listen On* ([D22](decisions.md#d22-mcp-has-a-switch-and-listens-only-on-the-networks-you-choose)). With MCP off, it doesn't listen at all.
- **A pairing code works once,** and expires if it's unused for 90 seconds. It carries Bulkhead's address on one of those networks and its certificate's fingerprint, so one paste sets up keys that both sides check every time. A machine in the middle gets nothing. If the helper reaches this Mac at another of its addresses, the pairing dialog gives the option to add to the command.
- **The agent's name comes from your config,** never from the agent.
- **Unpair** from the agent's menu: its key is forgotten at once, and anything it holds comes back.
- **A grant is one tab, app or app group, one mode and a list of allowed sites.** Its popups come with it. Navigations, frames, fetches and WebSockets to other sites are blocked, whoever starts them.
- **It ends when:**
  - you return it, close it or press the kill switch
  - the agent has no connection for 30 seconds, counted from when it was lent or from when its connection dropped
  - the agent leaves it unused for 10 minutes

  A standing grant is the one exception to the last two ([D16](decisions.md#d16-a-dropped-connection-gets-30-seconds)). Everything in the grant then goes back to its space. When an agent holds nothing, its connection closes, and the listener closes once no remote agent holds anything.

**Every grant has a mode,** for an agent on this Mac as much as for one elsewhere ([D19](decisions.md#d19-every-agent-is-lent-to-in-a-mode-and-no-mode-reads-cookies)):

| Mode | The agent can | The agent can't |
|---|---|---|
| **Read-only** | take screenshots and read the page's accessibility tree | click, type, navigate or run scripts |
| **Interactive** | also click, type and navigate within the allowed sites | run scripts, so it can't read what the page keeps in web storage |
| **Interactive + scripts** | also run scripts in the page and read its markup, its network traffic and its console. Playwright needs this mode. | read your cookies. But its scripts run as the page, so they can read whatever the page's own scripts can. That includes sign-in tokens that some sites, Microsoft 365 and Entra among them, keep in web storage. Use this mode only with agents you'd trust with that session. |

An agent on another machine gets less again in every mode: no file from this Mac can be put into a page, its key presses can't copy or paste, and it can never open a tab of its own.

**Activity log.** Each warp records what the agent did, on which space and page, and when, along with what was refused and every update the agent posted. *Export Activity Log…* in the *Agents* menu saves all of it as CSV, and a space's own menu saves that space's, as a client audit trail. A space can also keep pictures of what's lent while an agent works on it (`record: true` in its agent policy); they go in the space's own folder.

**More than one agent.** Each agent gets its own entry in the agent area, its own space and its own token (e.g. *Claude*, *Nightly checks*). An agent on this Mac connects with a token you make for it from its menu (*New Token…*); it is shown once ([D21](decisions.md#d21-agents-on-this-mac-one-token-each-on-loopback-only-while-a-token-exists)). What you lend goes to one agent. With several connected at once, each one's token lists and reaches only its own tabs and what's lent to it, never another agent's. Any agent can connect over MCP or the Chrome DevTools Protocol, locally or through remote warp (see [architecture](architecture.md#agent-bridge)).

## Tab lifecycle: sleeping, awake, ephemeral

A tab moves through these states:

| State | What happens | Coming back |
|---|---|---|
| **Awake** | Running normally | — |
| **Frozen** | Paused: no scripts or timers run, memory kept | Instant |
| **Sleeping** | Memory released; URL, history and scroll position kept | Reloads the page |
| **Closed** | Ephemeral tabs only: closed after a period unseen | Reopen from history |

**Policies.**

| Policy | Freeze after hidden | Sleep after hidden | Close after unseen |
|---|---|---|---|
| **Always awake** | never | never | never |
| **Standard** (default) | 10 min | 60 min | never |
| **Aggressive** | 1 min | 5 min | never |
| **Ephemeral** | 1 min | 5 min | 15 min |

All of these times are editable.

**Where policies are set.** The most specific setting wins:
per-tab override → app → site rule → app group → space (separate defaults for apps and ad-hoc tabs) → global default.

Examples:
- The YouTube app in *Personal* is set to **Always awake**.
- The site rule `pinterest.com` is set to **Ephemeral (15 min)**. A quick look doesn't hang around.
- Every client space has apps on **Standard** and ad-hoc tabs on **Aggressive**.
- The *Scratch* incognito space is set to **Ephemeral** everywhere.

**Never put to sleep, whatever the policy.** A tab is protected while it is:
- playing audio or running an active media session, plus a grace period after pause (default 30 min), so pausing music for a call doesn't kill it
- using the camera, microphone or screen share
- holding form input you entered and haven't saved (not what the page filled in itself), or has registered a leave-page warning
- uploading or downloading
- warped to or controlled by the agent
- docked and visible in the companion panel
- pinned with *Keep awake*

**Memory pressure.** When the OS reports memory pressure, every policy tightens one step. Protections and *Always awake* still hold.

**What you see.** Frozen and sleeping tabs are dimmed with a moon. Ephemeral tabs show a small ring that empties as their time runs out. Hover a tab to see its policy and which rule set it.

## Toolbar and media hub

**Toolbar (top right):** capture, search (across spaces, apps, tabs and the web), downloads, extensions, media hub, settings.

**Media hub.** Lists every page playing media across all spaces, with artwork and title, and lets you play/pause, go back or forward, seek, stop, or jump to the tab. Music and video sites (YouTube, YouTube Music, Spotify, SoundCloud and others that publish media-session info) are detected automatically and shown on top.

**Browser volume.** Volume up, down and mute apply to all browser audio, separate from the OS volume. You can also mute per space from the rail.

## Capture: screenshots and recordings

In v0.1.0, one-click screenshot capture, Space-folder saving, arrow/box/blur markup, and clipboard copy are built in with no extra app or helper; video recording is planned.

| Capture | Options |
|---|---|
| **Screenshot** | Visible area, full page (scrolls for you), or a region you drag. Optional quick markup: arrow, box, blur. |
| **Video (planned)** | This tab, or the whole browser window. Optional microphone narration. Pause and resume. A recording indicator with a timer and Stop sits in the top bar. |

- **Lands in the right client's folder.** Captures save to the space's own folder (`~/Downloads/Clients/Contoso/Captures/`) and are copied to the clipboard. Client evidence never mixes.
- **Safe by default (planned with video capture).** A window recording blurs other spaces' names in the rail and hides the companion panel unless you include it (the same idea as planned presentation mode). A tab recording shows only that tab.
- **For techs (planned with video capture):** record a fix once and drop it into the runbook or the ticket, or record a walkthrough for a new tech without installing anything.
- **For the agent:** what's lent can be recorded automatically while the agent works, so "what did the agent do in Contoso's tenant?" has an answer you can look at. In v0.1.0 that is a picture every few seconds, kept in the space's folder and noted in the activity log (`record: true` in the space's agent policy); video recording is planned.

## Extensions and 1Password

- **Carry-along:** installed once, active in every space (1Password, ad blocker).
- **Space-local:** active only in chosen spaces, e.g. a client's vendor plug-in, or an extension signed in to a different account per client (Wavebox calls this "multiple instances").
- **Per-space off switch** for any extension.
- **1Password everywhere, one unlock (shipped in v0.1.0).** Bulkhead ships a first-class, tested 1Password integration: the carry-along extension runs in every Space, connects over native messaging to the 1Password 8 desktop app with live lock/unlock state in the toolbar, and has its autofill menus emptied on lend and blocked while a page is warped to an agent. Unlocking the 1Password app unlocks autofill in every Space after a one-time trust step in 1Password (*Settings → Browser* → add the signed Bulkhead app from `/Applications`). See [architecture](architecture.md#1password-plan).

## Link routing & Space Picker

- Links clicked inside a space stay in that space.
- Links from outside the browser (Teams, Outlook, Slack, a PSA ticket) are **picker-first by default**: Bulkhead never auto-matches external links heuristically because multi-tenant portals (`admin.microsoft.com`, `entra.microsoft.com`, `dash.cloudflare.com`, `docs.google.com`) belong to many spaces.
- Every incoming external `http(s)` link opens the compact, keyboard-first **Space Picker** (showing the destination URL with credentials masked and the hostname highlighted, instant type-to-filter, `1`–`9` hotkeys, **Open in Incognito** for an ephemeral session wiped on close, and an unchecked-by-default **"Always open `<host>` in this Space"** opt-in).
- Only explicitly saved exact-hostname rules (`link_rules` in `bulkhead.config.yaml`, manageable in **Settings**) auto-route future links for that hostname, and Privacy Lock always suppresses rules targeting locked spaces, hides non-exempt spaces from the picker, and refuses to overwrite hidden locked rules while locked.
- **Shared sign-in hosts are never routed on their own:** multi-tenant SSO/sign-in hosts (such as `login.microsoftonline.com`, `login.live.com`, `login.windows.net`, `sts.windows.net`, `accounts.google.com`, `appleid.apple.com`, and `idmsa.apple.com`) stay in the space where a sign-in started and cannot be saved as auto-routing `link_rules`; external links to them always open the Space Picker.

## Configuration: save, transfer, mirror

- **What's in config:** spaces, groups, separators, apps, template and companion groups, link rules, lifecycle policies, extension list, agent policy, layout. **What's never in config:** cookies, storage, passwords.
- **Save:** automatic, with version history, so you can undo a layout change.
- **Transfer:** export to a file and import on another machine, either merged or replacing what's there. Exports can optionally strip client-specific items before sharing.
- **Mirror:** subscribe to a source (URL, git repo, file share). Mirrored items, such as the company's template groups and standard client spaces, arrive read-only and update automatically. You can layer local overrides on top of anything except templates, which stay golden. Sources can be signed so a tampered source can't push a phishing URL into every tech's app bar.

## Import & Migrate

Open **File → Import & Migrate…** (or the Settings gear menu) on Day 1 or Day 30 to overlay apps, profiles, and bookmarks from **Wavebox** (`.waveboxdata` export or plain local bookmarks), **Chrome / Chromium** (`Bookmarks`), **Safari** (`Bookmarks.plist` or HTML export), or **Firefox / generic Netscape `bookmarks.html`** onto your running Bulkhead layout.

- **Strictly non-destructive on original sources:** Import & Migrate runs 100% locally and read-only. Bulkhead never modifies, deletes, or writes back to Wavebox, Chrome, Safari, Firefox, or any exported file, and never reads OS-encrypted stores (`EncryptedBookmarks2`), cookies, saved passwords, or session tokens.
- **Sandbox first, backup before Apply:** Changes happen in an editable sandbox copy of your running `bulkhead.config.yaml` with **Undo (`⌘Z`)**, **Preview YAML**, and **Reset**. Clicking **Apply to Bulkhead** saves an automatic pre-change snapshot to `config/history/` before committing the merged layout and preserving all existing Space IDs, order, and apps.
- **30-day `Ghosted` holding Space:** Any un-imported profile (kept fully constructed with all its apps and tabs intact) or leftover item is automatically parked inside a quiet **Ghosted** Space for 30 days unless you explicitly delete it beforehand. Click **Ghosted** on the rail at any time to rescue an entire profile or a single app back onto your Space Bar, or click **Delete Space** to remove the holding copy early.
- **Re-importing later:** If you delete the **Ghosted** Space or let it expire automatically after 30 days, only Bulkhead's temporary holding copy is removed. Because your original browser profiles and export files are never altered, you can always re-import the original source again later.

See [examples/bulkhead.config.yaml](examples/bulkhead.config.yaml).

