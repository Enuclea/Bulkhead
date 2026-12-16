// Native menus: the app menu with its keyboard shortcuts, the menus the shell asks for (a tab, a
// space, an app, a group, the rail), and the menu on a page. Native menus draw above the page, so
// nothing in the shell has to fit around it.

import { Menu, clipboard, nativeImage, shell, type BrowserWindow, type MenuItemConstructorOptions, type NativeImage, type WebContents } from 'electron';
import { companionItemId, type Browser } from '../browser/browser.ts';
import type { Command, ShellState } from '../browser/shell-state.ts';
import type { ContextMenuInfo } from '../engine/engine.ts';
import { POLICY_LABELS } from '../core/lifecycle.ts';
import { formatCount } from '../core/counts.ts';
import { LISTEN_NETWORKS, NETWORK_LABELS, barredBy, type ListenNetwork } from '../core/listen.ts';
import { POLICY_NAMES, type PolicyName } from '../core/types.ts';
import { isAllowedUrl, pasteAndGo } from '../core/address.ts';
import { templateMark } from '../core/mark.ts';
import type { AgentServices } from './agents.ts';

export type MenuDeps = {
  browser: Browser;
  window: () => BrowserWindow | null;
  // The page on screen, for zoom, print and the developer tools.
  activeContents: () => WebContents | null;
  contentsOf: (itemId: string) => WebContents | null;
  configFile: string;
  logFile: string;
  // Asks the shell to edit something in place (a name), since native menus can't hold a text field.
  edit: (kind: string, id: string | null) => void;
  exportConfig: () => void;
  importConfig: () => void;
  // Asks for a folder holding an unpacked extension. Null if none was chosen.
  pickFolder: () => Promise<string | null>;
  searchUrl: () => string;
  // The text on the clipboard, for the address bar's Paste and Go. The test bundle's is its own.
  clipboardText: () => Promise<string>;
  // Where agents connect, once it has started: tokens, pairing codes, the kill switch's key.
  agents: () => AgentServices | null;
};

const COLOR_NAMES: Record<string, string> = {
  '#df7a9b': 'Rose',
  '#e47d6d': 'Coral',
  '#d98941': 'Amber',
  '#be9a2a': 'Ochre',
  '#94aa44': 'Olive',
  '#5cb572': 'Emerald',
  '#00b8a1': 'Teal',
  '#00b3cb': 'Cyan',
  '#44a8e7': 'Azure',
  '#7f99ef': 'Indigo',
  '#ab8be3': 'Violet',
  '#cb7fc5': 'Orchid',
};

// What each of MCP's networks is for, as the pointer rests on it.
const MCP_TIPS: Record<ListenNetwork, string> = {
  this_mac: 'Agents on this Mac connect here, with a token (MCP and CDP). Nothing off this Mac can reach it.',
  zerotier: "Agents on other machines connect to this Mac's ZeroTier address, through bulkhead-connect: TLS 1.3, both certificates pinned.",
  tailscale: "Agents on other machines connect to this Mac's Tailscale address, through bulkhead-connect: TLS 1.3, both certificates pinned.",
  private_lan: "Agents on other machines connect to this Mac's address on the local network, through bulkhead-connect. Anything on that network can reach the port; only an agent you have paired gets past it.",
};

// The template mark as a menu picture: where a menu names a template, the mark says so, as it
// does on the app bar, and the word isn't needed. macOS colours it to suit the menu.
let markImage: NativeImage | null = null;
function templateIcon(): NativeImage {
  if (!markImage) {
    const size = 32;
    const alpha = templateMark(size);
    const pixels = Buffer.alloc(size * size * 4);
    for (let i = 0; i < alpha.length; i++) pixels[i * 4 + 3] = alpha[i]!;
    markImage = nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 });
    markImage.setTemplateImage(true);
  }
  return markImage;
}

export function installMenus(deps: MenuDeps) {
  const { browser } = deps;
  const run = (cmd: Command) => () => void browser.dispatch(cmd);
  const sep: MenuItemConstructorOptions = { type: 'separator' };

  // Dragging moves nothing until this is on (and it turns itself off when left alone), so the
  // layout can't be jumbled by a slip of the hand. Every menu on the rail and the app bar has it.
  const arrangeItem = (): MenuItemConstructorOptions => {
    const on = browser.shellState().arranging;
    return { label: on ? 'Done Rearranging' : 'Rearrange…', click: run({ type: 'arrange', on: !on }) };
  };

  const policyItems = (current: PolicyName | null, inherited: string, pick: (p: PolicyName | undefined) => Command): MenuItemConstructorOptions[] => [
    { label: inherited, type: 'radio', checked: current === null, click: run(pick(undefined)) },
    ...POLICY_NAMES.map((p): MenuItemConstructorOptions => ({ label: POLICY_LABELS[p], type: 'radio', checked: current === p, click: run(pick(p)) })),
  ];

  // Screenshots go to the folder of the space whose page it is, and onto the clipboard.
  const captureMenu = (): MenuItemConstructorOptions[] => [
    { label: 'Visible Area', accelerator: 'Shift+Cmd+S', click: run({ type: 'capture', mode: 'visible' }) },
    { label: 'Full Page', click: run({ type: 'capture', mode: 'full' }) },
    { label: 'Region…', click: run({ type: 'capture', mode: 'region' }) },
    sep,
    { label: 'Mark Up the Last Screenshot', click: run({ type: 'markup-open' }) },
    { label: "Show This Space's Captures", click: run({ type: 'show-captures' }) },
  ];

  function appMenu(): void {
    const tabNumbers: MenuItemConstructorOptions[] = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ label: `Tab ${n}`, accelerator: `Cmd+${n}`, visible: false, click: run({ type: 'tab-index', index: n - 1 }) }));
    const zoom = (delta: number | null) => () => {
      const wc = deps.activeContents();
      if (wc) wc.setZoomLevel(delta === null ? 0 : wc.getZoomLevel() + delta);
    };
    const template: MenuItemConstructorOptions[] = [
      {
        label: 'Bulkhead',
        submenu: [
          { role: 'about' },
          sep,
          { label: 'Settings…', accelerator: 'Cmd+,', click: run({ type: 'settings-open' }) },
          sep,
          { label: 'Open Config File', click: () => void shell.openPath(deps.configFile) },
          { label: 'Show Config in Finder', click: () => shell.showItemInFolder(deps.configFile) },
          { label: 'Show Log in Finder', click: () => shell.showItemInFolder(deps.logFile) },
          sep,
          ...mcpItems(),
          sep,
          { role: 'services' },
          sep,
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          sep,
          { role: 'quit' },
        ],
      },
      {
        label: 'File',
        submenu: [
          { label: 'New Tab', accelerator: 'Cmd+T', click: run({ type: 'new-tab' }) },
          { label: 'New Space…', accelerator: 'Shift+Cmd+N', click: () => deps.edit('new-space', null) },
          sep,
          { label: 'Open Location…', accelerator: 'Cmd+L', click: run({ type: 'focus-address' }) },
          { label: 'Quick Switcher', accelerator: 'Cmd+K', click: run({ type: 'switcher' }) },
          sep,
          { label: 'Close Tab', accelerator: 'Cmd+W', click: run({ type: 'close-item' }) },
          { label: 'Reopen Closed Tab', accelerator: 'Shift+Cmd+T', click: run({ type: 'reopen-closed' }) },
          sep,
          { label: 'Screenshot', submenu: captureMenu() },
          { label: 'Print…', accelerator: 'Cmd+P', click: () => deps.activeContents()?.print() },
          sep,
          { label: 'Import & Migrate…', click: run({ type: 'import-migrate-open', ghosted: false }) },
          { label: 'Export Config…', click: () => deps.exportConfig() },
          { label: 'Import Config…', click: () => deps.importConfig() },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          sep,
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'pasteAndMatchStyle' },
          { role: 'delete' },
          { role: 'selectAll' },
          sep,
          { label: 'Find in Page…', accelerator: 'Cmd+F', click: run({ type: 'find' }) },
          { label: 'Find Next', accelerator: 'Cmd+G', click: run({ type: 'find-step', delta: 1 }) },
          { label: 'Find Previous', accelerator: 'Shift+Cmd+G', click: run({ type: 'find-step', delta: -1 }) },
        ],
      },
      {
        label: 'View',
        submenu: [
          { label: 'Reload', accelerator: 'Cmd+R', click: run({ type: 'reload' }) },
          { label: 'Stop', accelerator: 'Cmd+.', click: run({ type: 'stop' }) },
          sep,
          { label: 'Actual Size', accelerator: 'Cmd+0', click: zoom(null) },
          { label: 'Zoom In', accelerator: 'Cmd+Plus', click: zoom(0.5) },
          { label: 'Zoom Out', accelerator: 'Cmd+-', click: zoom(-0.5) },
          sep,
          {
            label: 'Appearance',
            submenu: [
              { label: 'System', type: 'radio', checked: browser.themePref() === 'system', click: run({ type: 'set-theme', theme: 'system' }) },
              sep,
              { label: 'Slate', type: 'radio', checked: browser.themePref() === 'slate', click: run({ type: 'set-theme', theme: 'slate' }) },
              { label: 'Graphite', type: 'radio', checked: browser.themePref() === 'graphite', click: run({ type: 'set-theme', theme: 'graphite' }) },
              { label: 'Paper', type: 'radio', checked: browser.themePref() === 'paper', click: run({ type: 'set-theme', theme: 'paper' }) },
            ],
          },
          sep,
          { label: 'Spaces as a List', click: run({ type: 'rail-mode', mode: 'list' }) },
          { label: 'Spaces as Tiles', click: run({ type: 'rail-mode', mode: 'tiles' }) },
          { label: 'Rearrange Spaces and Apps', click: run({ type: 'arrange' }) },
          sep,
          { role: 'togglefullscreen' },
          { label: 'Developer Tools for This Page', accelerator: 'Alt+Cmd+I', click: () => deps.activeContents()?.openDevTools({ mode: 'detach' }) },
        ],
      },
      {
        label: 'History',
        submenu: [
          { label: 'Back', accelerator: 'Cmd+[', click: run({ type: 'back' }) },
          { label: 'Forward', accelerator: 'Cmd+]', click: run({ type: 'forward' }) },
          { label: 'Home', accelerator: 'Shift+Cmd+H', click: run({ type: 'home' }) },
        ],
      },
      {
        label: 'Tab',
        submenu: [
          { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: run({ type: 'cycle-tab', delta: 1 }) },
          { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: run({ type: 'cycle-tab', delta: -1 }) },
          { label: 'Next Tab', accelerator: 'Shift+Cmd+]', visible: false, click: run({ type: 'cycle-tab', delta: 1 }) },
          { label: 'Previous Tab', accelerator: 'Shift+Cmd+[', visible: false, click: run({ type: 'cycle-tab', delta: -1 }) },
          ...tabNumbers,
          { label: 'Last Tab', accelerator: 'Cmd+9', visible: false, click: run({ type: 'tab-index', index: -1 }) },
        ],
      },
      {
        label: 'Space',
        submenu: (() => {
          const locked = Boolean(browser.shellState().privacyLock);
          return [
            { label: 'Next Space', accelerator: 'Alt+Cmd+Down', click: run({ type: 'cycle-space', delta: 1 }) },
            { label: 'Previous Space', accelerator: 'Alt+Cmd+Up', click: run({ type: 'cycle-space', delta: -1 }) },
            sep,
            ...(locked
              ? [{ label: 'Unlock Privacy Lock…', accelerator: 'Alt+Cmd+L', click: run({ type: 'privacy-unlock' }) }]
              : [
                  { label: 'Privacy Lock', accelerator: 'Alt+Cmd+L', click: run({ type: 'privacy-lock', keepCurrent: false }) },
                  { label: 'Privacy Lock (Keep Current Space)', accelerator: 'Shift+Alt+Cmd+L', click: run({ type: 'privacy-lock', keepCurrent: true }) },
                ]),
          ];
        })(),
      },
      { label: 'Media', submenu: mediaAppMenu() },
      { label: 'Agents', submenu: agentsMenu(true) },
      { role: 'windowMenu' },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  /* ---------- MCP: whether agents can connect, and where Bulkhead listens for them ---------- */

  // The two choices, the same wherever a menu offers them (the Bulkhead menu, the Agents menu,
  // the agent area's own): MCP on or off, and the networks it listens on. They are made here,
  // in a menu at this Mac, and nowhere else: not by the window's page, not by the config, and
  // never by an agent.
  function mcpItems(): MenuItemConstructorOptions[] {
    const settings = browser.mcp();
    const status = deps.agents()?.mcpStatus() ?? null;
    const networks = LISTEN_NETWORKS.map((id): MenuItemConstructorOptions => {
      const addresses = status?.networks.find((n) => n.id === id)?.addresses ?? (id === 'this_mac' ? ['127.0.0.1'] : []);
      return {
        label: `${NETWORK_LABELS[id]} (${addresses.length ? addresses.join(', ') : 'not on this Mac now'})`,
        type: 'checkbox',
        checked: settings.listenOn.includes(id),
        toolTip: MCP_TIPS[id],
        click: () => browser.setMcpListen(id, !browser.mcp().listenOn.includes(id)),
      };
    });
    const now = !settings.on ? 'MCP is off: nothing is listening' : status?.listening.length ? `Listening now: ${status.listening.join(', ')}` : 'Nothing is listening now';
    return [
      { label: 'MCP On', type: 'checkbox', checked: settings.on, toolTip: 'Whether agents can connect to Bulkhead at all. Off, every agent is disconnected and nothing listens. What is lent stays lent.', click: () => browser.setMcp(!browser.mcp().on) },
      { label: 'MCP Listen On', submenu: [...networks, sep, { label: now, enabled: false }] },
    ];
  }

  /* ---------- agents: warp, return, tokens and pairing ---------- */

  // "Warp to": every agent this could go to. Choosing one opens the sheet that asks how much
  // the agent may do with it; nothing is lent by the menu itself. An agent it can't go to is
  // there too, with the reason.
  function warpTo(what: 'tab' | 'app' | 'group', id: string, space?: string, label = 'Warp to'): MenuItemConstructorOptions {
    const list = browser.agentList();
    if (!list.length) return { label, submenu: [{ label: 'No agents yet', enabled: false }, sep, ...addAgentItems()] };
    return {
      label,
      submenu: list.map((a): MenuItemConstructorOptions => {
        const no = browser.warpDefaults(a.id, what, id, space).refused;
        return { label: no ? `${a.name}: ${no}` : `${a.name}…`, enabled: !no, click: run({ type: 'warp-ask', what, id, agent: a.id, ...(space ? { space } : {}) }) };
      }),
    };
  }

  const addAgentItems = (): MenuItemConstructorOptions[] => [
    { label: 'Add an Agent on This Mac…', click: () => deps.edit('new-agent', null) },
    { label: 'Add an Agent on Another Machine…', click: () => deps.edit('new-remote-agent', null) },
  ];

  // The kill switch, wherever a menu offers it. Its key is the whole Mac's when macOS gave it
  // to Bulkhead; the menu's own copy of the key works while Bulkhead is in front either way.
  const killItem = (withKey: boolean): MenuItemConstructorOptions => ({
    label: 'Kill Switch: Return Everything and Disconnect Every Agent',
    ...(withKey ? { accelerator: deps.agents()?.killSwitch.accelerator ?? 'Control+Alt+Command+.' } : {}),
    click: run({ type: 'kill-switch' }),
  });

  // What a menu says of a standing grant: the one kind that doesn't end by itself.
  const STANDING = 'Standing: it stays lent until you return it';

  // Something that is in an agent's hands: watch it, drive it yourself, bring it back.
  function lentItemMenu(id: string): MenuItemConstructorOptions[] {
    const lent = browser.lentInfo(id);
    if (!lent) return [];
    const info = browser.info(id);
    const open = Boolean(info && info.state !== 'blank');
    const items: MenuItemConstructorOptions[] = [
      { label: lent.own ? `One of ${lent.agentName}'s own tabs` : `With ${lent.agentName}, from ${lent.spaceName}`, enabled: false },
      { label: STANDING, enabled: false, visible: lent.standing },
      sep,
      { label: 'Watch', enabled: open, click: run({ type: 'watch', item: id }) },
      lent.controller === 'user' ? { label: `Hand Back to ${lent.agentName}`, click: run({ type: 'hand-back', id }) } : { label: 'Take Control', enabled: open, click: run({ type: 'take-control', id }) },
      sep,
    ];
    // Its own tabs were never yours, and a page it opened beside a lent one has nowhere of its
    // own to go back to: those close. What you lent goes back.
    if (lent.own || !lent.root) items.push({ label: 'Close', click: run({ type: 'close-item', id }) });
    if (!lent.own && lent.root) items.push({ label: `Return to ${lent.spaceName}`, click: run({ type: 'return', id }) });
    if (!lent.own && lent.group) items.push({ label: `Return All of ${lent.group} to ${lent.spaceName}`, click: run({ type: 'return-grant', id: lent.grant }) });
    if (!lent.own && id.startsWith('app:')) items.push(sep, { label: 'Remembered Sites…', click: run({ type: 'look', kind: 'app', id }) });
    if (info && /^https?:/i.test(info.url)) items.push(sep, { label: 'Copy Address', click: () => void clipboard.writeText(info.url).catch(() => {}) });
    return items;
  }

  // A whole group in an agent's hands, on the app bar or under the agent.
  function lentGroupMenu(grant: string): MenuItemConstructorOptions[] {
    const g = browser.grantList().find((x) => x.id === grant);
    if (!g) return [];
    const name = browser.agentList().find((a) => a.id === g.agent)?.name ?? g.agent;
    return [
      { label: `With ${name}, from ${browser.spaceName(g.space)}`, enabled: false },
      { label: STANDING, enabled: false, visible: g.standing },
      sep,
      { label: 'Watch', click: run({ type: 'watch', grant }) },
      { label: `Return All to ${browser.spaceName(g.space)}`, click: run({ type: 'return-grant', id: grant }) },
    ];
  }

  // One agent: what it holds, and how it connects.
  function agentMenu(id: string): MenuItemConstructorOptions[] {
    const a = browser.agentList().find((x) => x.id === id);
    if (!a) return [];
    const svc = deps.agents();
    const connects: MenuItemConstructorOptions[] = a.remote
      ? [
          { label: a.paired ? 'Pair Again…' : 'Pair…', enabled: Boolean(svc), click: () => void svc?.pair(id) },
          { label: 'Unpair…', enabled: a.paired && Boolean(svc), click: () => void svc?.unpair(id) },
        ]
      : [
          { label: svc?.hasToken(id) ? 'Replace Its Token…' : 'New Token…', enabled: Boolean(svc), click: () => void svc?.newToken(id) },
          { label: 'Take Its Token Away', enabled: Boolean(svc?.hasToken(id)), click: () => void svc?.revokeToken(id) },
        ];
    const barred = barredBy(browser.mcp(), a.remote)?.short;
    return [
      { label: `${a.name} · ${a.where} · ${barred ? `can't connect: ${barred}` : a.links ? 'connected' : a.remote && !a.paired ? 'not paired' : 'not connected'}`, enabled: false },
      sep,
      { label: 'Watch Its Own Tabs', visible: a.ownSpace, click: run({ type: 'watch', agent: id }) },
      { label: `Return All from ${a.name}`, enabled: a.holds > 0, click: run({ type: 'return-all', agent: id }) },
      sep,
      ...connects,
      sep,
      { label: 'Remove Agent…', click: run({ type: 'remove-agent', id }) },
    ];
  }

  // The agent area's own menu, and the Agents menu in the menu bar.
  function agentsMenu(bar: boolean): MenuItemConstructorOptions[] {
    const list = browser.agentList();
    const svc = deps.agents();
    const unpaired = list.filter((a) => a.remote);
    const front = (): void => {
      const a = browser.shellState().active;
      if (a) void browser.dispatch({ type: 'warp-ask', what: a.kind, id: a.id });
    };
    return [
      ...(bar ? [{ label: 'Warp This Page…', accelerator: 'Ctrl+Cmd+W', click: front } as MenuItemConstructorOptions, sep] : []),
      { label: 'Return Everything from Every Agent', enabled: !bar || list.some((a) => a.holds > 0), click: run({ type: 'return-all' }) },
      killItem(bar),
      sep,
      ...mcpItems(),
      sep,
      ...(bar ? list.map((a): MenuItemConstructorOptions => ({ label: a.name, submenu: agentMenu(a.id) })) : []),
      ...(bar && list.length ? [sep] : []),
      { label: 'Pair an Agent', enabled: unpaired.length > 0 && Boolean(svc), submenu: unpaired.length ? unpaired.map((a): MenuItemConstructorOptions => ({ label: `${a.name} (${a.where})${a.paired ? ', again' : ''}…`, click: () => void svc?.pair(a.id) })) : [{ label: 'No agent on another machine yet', enabled: false }] },
      ...addAgentItems(),
      { label: 'Save the bulkhead-connect Helper…', enabled: Boolean(svc), click: () => void svc?.saveHelper() },
      sep,
      { label: 'Export Activity Log…', enabled: Boolean(svc), click: () => void svc?.exportActivity() },
    ];
  }

  // What agents have posted lately, newest first: the pill's count opens it.
  function lineMenu(): MenuItemConstructorOptions[] {
    const posts = browser.shellState().line.posts;
    if (!posts.length) return [{ label: 'Nothing from any agent', enabled: false }];
    return [
      ...posts.slice(0, 12).map((p): MenuItemConstructorOptions => ({ label: `${p.needsYou ? 'Needs you · ' : ''}${p.name}${p.spaceName ? ` · ${p.spaceName}` : ''}: ${p.text}`, enabled: p.opens, click: run({ type: 'line-open', id: p.id }) })),
      sep,
      { label: 'Dismiss All', click: run({ type: 'line-dismiss' }) },
    ];
  }

  // The agent area changes what the menu bar offers: who there is, and whether anything is
  // lent. So does MCP: how it is set, the networks this Mac is on, and where Bulkhead is
  // listening. The bar is built again when any of that changes, and at no other time.
  let barSignature = '';
  const signature = (): string =>
    JSON.stringify([
      browser.agentList().map((a) => [a.id, a.name, a.where, a.remote, a.paired, a.holds > 0, a.ownSpace, deps.agents()?.hasToken(a.id) ?? false]),
      Boolean(deps.agents()),
      browser.mcp(),
      deps.agents()?.mcpStatus() ?? null,
      browser.mediaMenuSignature(),
      Boolean(browser.shellState().privacyLock),
    ]);
  function refresh(): void {
    const next = signature();
    if (next === barSignature) return;
    barSignature = next;
    appMenu();
  }

  const find = (state: ShellState, id: string) => {
    for (const r of state.rail) if (r.kind !== 'separator') for (const s of r.spaces) if (s.id === id) return s;
    return null;
  };

  function spaceMenu(id: string): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    const s = find(state, id);
    if (!s) return [];
    if (s.ghostedExpiresAt) {
      return [
        { label: `Ghosted 30-day hold (expires ${s.ghostedExpiresAt})`, enabled: false },
        sep,
        { label: 'Open in Import & Migrate…', click: run({ type: 'import-migrate-open', ghosted: true }) },
        sep,
        { label: 'Delete Ghosted Space', click: run({ type: 'delete-ghosted-space' }) },
      ];
    }
    const life = browser.spaceLifecycle(id);
    const groups = state.rail.filter((r) => r.kind === 'group');
    return [
      { label: 'Rename…', click: () => deps.edit('space', id) },
      {
        label: 'Colour',
        submenu: [
          ...state.colors.map((c): MenuItemConstructorOptions => ({ label: COLOR_NAMES[c] ?? c, type: 'radio', checked: s.color.toLowerCase() === c, click: run({ type: 'recolor-space', id, color: c }) })),
          sep,
          // Any colour at all: the appearance panel has a colour wheel.
          { label: 'Other…', type: 'radio', checked: !state.colors.includes(s.color.toLowerCase()), click: run({ type: 'look', kind: 'space', id }) },
        ],
      },
      { label: 'Icon…', click: run({ type: 'look', kind: 'space', id }) },
      {
        label: 'Move to',
        submenu: [...groups.map((g): MenuItemConstructorOptions => ({ label: g.kind === 'group' ? g.name : '', click: run({ type: 'move-space', id, group: g.kind === 'group' ? g.id : undefined }) })), ...(groups.length ? [sep] : []), { label: 'No Group', click: run({ type: 'move-space', id }) }],
      },
      sep,
      { label: 'Tabs Sleep', submenu: policyItems(life.tabs ?? null, 'Default', (policy) => ({ type: 'set-space-lifecycle', id, kind: 'tabs', policy })) },
      { label: 'Apps Sleep', submenu: policyItems(life.apps ?? null, 'Default', (policy) => ({ type: 'set-space-lifecycle', id, kind: 'apps', policy })) },
      { label: 'Templates', visible: browser.templates().length > 0, submenu: browser.templates().map((t): MenuItemConstructorOptions => ({ label: t.name, type: 'checkbox', checked: t.spaces.includes(id), click: run({ type: 'template-place', id: t.id, space: id, on: !t.spaces.includes(id) }) })) },
      { label: 'Incognito', type: 'checkbox', checked: s.incognito, click: run({ type: 'set-space-incognito', id, on: !s.incognito }) },
      { label: 'Visible During Privacy Lock', type: 'checkbox', checked: s.privacyLockExempt, enabled: !state.privacyLock, click: run({ type: 'set-space-privacy-exempt', id, exempt: !s.privacyLockExempt }) },
      { label: s.muted ? 'Unmute Space' : 'Mute Space', click: run({ type: 'mute-space', id }) },
      { label: 'Hide the Companion Panel Here', type: 'checkbox', checked: s.hideCompanion, visible: state.companions.length > 0 || s.hideCompanion, click: run({ type: 'set-space-companion', id, hidden: !s.hideCompanion }) },
      // The servers opened here although their certificate can't be checked: each can be taken back.
      {
        label: 'Certificates Opened Anyway',
        visible: browser.certificatesIn(id).length > 0,
        submenu: browser.certificatesIn(id).map((c): MenuItemConstructorOptions => ({ label: c.server, submenu: [...certificateLines(c), sep, { label: `Stop Opening ${c.server} Anyway`, click: run({ type: 'certificate-forget', space: id, server: c.server }) }] })),
      },
      // What agents did in this space, as a file: a client's audit trail.
      { label: `Export Agent Activity in ${s.name}…`, enabled: Boolean(deps.agents()), click: () => void deps.agents()?.exportActivity(id) },
      { label: `Return Everything from ${s.name}'s Agents`, visible: state.agents.some((a) => a.spaces.some((x) => x.id === id)), click: run({ type: 'return-all', space: id }) },
      sep,
      arrangeItem(),
      sep,
      { label: 'Close All Tabs in This Space', enabled: s.open, click: run({ type: 'close-space', id }) },
      { label: 'Remove Space…', click: run({ type: 'remove-space', id }) },
    ];
  }

  const reach = (n: number): string => (n === 1 ? '1 space' : `${n} spaces`);

  function tabMenu(id: string): MenuItemConstructorOptions[] {
    const info = browser.info(id);
    if (!info) return [];
    // A placeholder: what's behind it is in an agent's hands, and this is the way to get it back.
    if (info.lent) return lentItemMenu(id);
    const isTab = info.kind === 'tab';
    const web = /^https?:/i.test(info.url);
    // The templates this tab's space has: the tab can become an app in any of them.
    const here = browser.templates().filter((t) => t.spaces.includes(info.spaceId));
    return [
      ...(isTab
        ? [
            { ...warpTo('tab', id), enabled: web },
            sep,
            { label: 'Promote to App', enabled: web, click: run({ type: 'promote-tab', id }) },
            ...(here.length ? [{ label: 'Add to Template', enabled: web, submenu: here.map((t): MenuItemConstructorOptions => ({ label: `${t.name} (in ${reach(t.spaces.length)})`, icon: templateIcon(), click: run({ type: 'template-add-tab', id: t.id, tab: id }) })) } as MenuItemConstructorOptions] : []),
            { label: 'Duplicate', enabled: web, click: run({ type: 'duplicate-tab', id }) },
            sep,
          ]
        : []),
      { label: 'Sleep Policy', submenu: policyItems(info.override, isTab ? 'From the Space or Site Rule' : 'From the App', (policy) => (isTab ? { type: 'set-policy', id, policy } : { type: 'set-app-lifecycle', id, policy })) },
      { label: 'Keep Awake', type: 'checkbox', checked: info.keepAwake, click: run({ type: 'keep-awake', id }) },
      { label: 'Sleep Now', enabled: !info.visible && (info.state === 'awake' || info.state === 'frozen'), click: run({ type: 'sleep-item', id }) },
      sep,
      { label: 'Copy Address', enabled: web, click: () => void clipboard.writeText(info.url).catch(() => {}) },
      sep,
      { label: isTab ? 'Close Tab' : 'Close App Page', click: run({ type: 'close-item', id }) },
      ...(isTab
        ? [
            { label: 'Close Tabs to the Right', enabled: browser.closeableTabsRightCount(id) > 0, click: run({ type: 'close-tabs-right', id }) },
            { label: 'Close All Tabs', enabled: browser.closeableTabsCount(info.spaceId) > 0, click: run({ type: 'close-all-tabs', id }) },
          ]
        : []),
    ];
  }

  function appMenuFor(id: string): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    const app = state.groups.flatMap((g) => g.apps).find((a) => a.id === id);
    if (!app) return [];
    const info = browser.info(id);
    // Lent, by itself or with its group: the app is a placeholder until it's back.
    if (app.lent) return lentItemMenu(id);
    const locked = Boolean(app.template);
    const incognito = Boolean(state.space?.incognito);
    const lifecycle = browser.appLifecycle(id);
    const localGroups = state.groups.filter((g) => g.kind === 'local');
    const inGroup = localGroups.find((g) => g.apps.some((a) => a.id === id));
    const templateGroups = state.groups.filter((g) => g.kind === 'template');
    return [
      { label: 'Open', click: run({ type: 'open-app', id }) },
      { label: 'Go to Its Home Page', enabled: Boolean(info && info.state !== 'blank'), click: () => void browser.dispatch({ type: 'open-app', id }).then(() => browser.dispatch({ type: 'home' })) },
      { label: 'Send to Companion', enabled: !app.needs && !incognito, click: run({ type: 'send-app-to-companion', id }) },
      {
        label: 'Add to Companion Group',
        enabled: !app.needs && !incognito,
        submenu: (() => {
          const targets = browser.companionGroupList().filter((g) => !g.incognito);
          return [
            ...targets.map((g): MenuItemConstructorOptions => ({ label: g.name, click: run({ type: 'add-app-to-companion', app: id, group: g.id }) })),
            ...(targets.length ? [sep] : []),
            { label: 'New Companion Group…', click: () => deps.edit('new-companion-group', id) },
          ];
        })(),
      },
      { ...warpTo('app', id), enabled: !app.needs },
      sep,
      ...(locked ? [templateAppMenu(id, app, Boolean(info && /^https?:/i.test(info.url)), lifecycle), sep] : []),
      { label: 'Rename…', enabled: !locked, click: () => deps.edit('app', id) },
      { label: 'Return: always reopen at its home page', type: 'radio', enabled: !locked, checked: app.mode === 'return', click: run({ type: 'set-app-mode', id, mode: 'return' }) },
      { label: 'Follow: reopen where you left off', type: 'radio', enabled: !locked, checked: app.mode === 'follow', click: run({ type: 'set-app-mode', id, mode: 'follow' }) },
      { label: 'Set This Page as Home', enabled: !locked && Boolean(info && /^https?:/i.test(info.url)), click: run({ type: 'set-app-home', id }) },
      { label: 'Sleep Policy', enabled: !locked, submenu: policyItems(lifecycle, 'From the Space', (policy) => ({ type: 'set-app-lifecycle', id, policy })) },
      { label: 'Keep Awake', type: 'checkbox', enabled: Boolean(info), checked: Boolean(info?.keepAwake), click: run({ type: 'keep-awake', id }) },
      { label: 'Include Count in Status Bar', type: 'checkbox', checked: app.count, click: run({ type: 'set-count', app: id, on: !app.count, ...(locked ? { template: true } : {}) }) },
      { label: 'Properties…', click: run({ type: 'look', kind: 'app', id }) },
      {
        label: 'Group',
        visible: !locked,
        enabled: !locked,
        submenu: [
          { label: 'None', type: 'radio', checked: !inGroup, click: run({ type: 'set-app-group', id }) },
          ...localGroups.map((g): MenuItemConstructorOptions => ({ label: g.name, type: 'radio', checked: g === inGroup, click: run({ type: 'set-app-group', id, group: g.id }) })),
          // A group that was made a template is still somewhere this app can go: it moves into
          // the template, and so into every space the template is placed in.
          ...(templateGroups.length ? [sep] : []),
          // The mark beside the name says it's a template, as on the app bar; the words say how far it reaches.
          ...templateGroups.map((g): MenuItemConstructorOptions => ({ label: `${g.name} (in ${reach(g.usedIn ?? 1)})`, icon: templateIcon(), click: run({ type: 'template-add-app', id: g.id, app: id }) })),
          sep,
          { label: 'New Group…', click: () => deps.edit('new-app-group', null) },
        ],
      },
      arrangeItem(),
      sep,
      { label: 'Close App Page', enabled: Boolean(info && info.state !== 'blank'), click: run({ type: 'close-item', id }) },
      { label: 'Remove App', enabled: !locked, click: run({ type: 'remove-app', id }) },
    ];
  }

  // An app that comes from a template: its own menu edits the template, in every space, and says so.
  function templateAppMenu(id: string, app: { name: string; mode: string; template: string | null; count: boolean }, onPage: boolean, lifecycle: PolicyName | null): MenuItemConstructorOptions {
    const group = browser.shellState().groups.find((g) => g.kind === 'template' && g.apps.some((a) => a.id === id));
    const reach = group?.usedIn === 1 ? '1 space' : `${group?.usedIn ?? 0} spaces`;
    return {
      label: `Edit in the ${app.template} Template (changes ${reach})`,
      submenu: [
        { label: 'Rename…', click: () => deps.edit('template-app', id) },
        { label: 'Return: always reopen at its home page', type: 'radio', checked: app.mode === 'return', click: run({ type: 'set-app-mode', id, mode: 'return', template: true }) },
        { label: 'Follow: reopen where you left off', type: 'radio', checked: app.mode === 'follow', click: run({ type: 'set-app-mode', id, mode: 'follow', template: true }) },
        { label: 'Set This Page as Home', enabled: onPage, click: run({ type: 'set-app-home', id, template: true }) },
        { label: 'Sleep Policy', submenu: policyItems(lifecycle, 'From the Space', (policy) => ({ type: 'set-app-lifecycle', id, policy, template: true })) },
        { label: 'Include Count in Status Bar', type: 'checkbox', checked: app.count, click: run({ type: 'set-count', app: id, on: !app.count, template: true }) },
        { label: 'Properties…', click: run({ type: 'look', kind: 'app', id }) },
        sep,
        { label: 'Remove from the Template…', click: run({ type: 'remove-app', id, template: true }) },
      ],
    };
  }

  // A template group on the app bar: the golden image, the same in every space it's placed in.
  function templateMenu(id: string): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    const tpl = browser.templates().find((t) => t.id === id);
    const here = browser.activeSpaceId();
    if (!tpl) return [];
    // This space's placement of it is in an agent's hands, whole.
    const lent = here ? browser.lentGroup(here, id) : null;
    if (lent) return lentGroupMenu(lent.grant);
    const spaces = state.rail.flatMap((r) => (r.kind === 'separator' ? [] : r.spaces));
    const tab = state.active?.kind === 'tab' && /^https?:/i.test(state.active.url);
    const versions = browser.templateVersions(id);
    // The space's own apps: any of them can move into the template.
    const own = tpl.spaces.includes(here ?? '') ? state.groups.filter((g) => g.kind !== 'template').flatMap((g) => g.apps) : [];
    return [
      { label: `${tpl.name} · version ${tpl.version} · placed in ${reach(tpl.spaces.length)}`, icon: templateIcon(), enabled: false },
      sep,
      // Lends this space's placement of it, with this space's identity. The template itself,
      // and its placements in other spaces, stay as they are.
      { ...warpTo('group', id, here ?? undefined, `Warp the Group in ${here ? browser.spaceName(here) : 'This Space'} to`), enabled: Boolean(here && tpl.spaces.includes(here)) },
      (() => {
        const tg = state.groups.find((g) => g.kind === 'template' && g.id === id);
        const canSend = Boolean(here && !state.space?.incognito && tpl.spaces.includes(here) && tg && tg.apps.some((a) => !a.needs) && !tg.apps.some((a) => Boolean(a.lent)));
        return { label: 'Send Group to Companion', enabled: canSend, click: run({ type: 'send-group-to-companion', id, kind: 'template' }) };
      })(),
      sep,
      { label: 'Rename…', click: () => deps.edit('template', id) },
      { label: 'Add This Tab to the Template', enabled: Boolean(tab), click: run({ type: 'template-add-tab', id }) },
      { label: 'Add an App from This Space', enabled: own.length > 0, submenu: own.map((a): MenuItemConstructorOptions => ({ label: a.name, click: run({ type: 'template-add-app', id, app: a.id }) })) },
      {
        label: 'Roll Back To',
        enabled: versions.length > 0,
        submenu: versions.slice(0, 12).map((v): MenuItemConstructorOptions => {
          const when = new Date(v.savedAt);
          const saved = Number.isNaN(when.getTime()) ? '' : ` · until ${when.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
          return { label: `Version ${v.version} · ${v.name} · ${v.apps.length === 1 ? '1 app' : `${v.apps.length} apps`}${saved}`, click: run({ type: 'template-rollback', id, version: v.version }) };
        }),
      },
      { label: 'Placed In', submenu: spaces.map((s): MenuItemConstructorOptions => ({ label: s.name, type: 'checkbox', checked: tpl.spaces.includes(s.id), click: run({ type: 'template-place', id, space: s.id, on: !tpl.spaces.includes(s.id) }) })) },
      arrangeItem(),
      sep,
      { label: `Detach in ${here ? browser.spaceName(here) : 'This Space'}…`, enabled: Boolean(here && tpl.spaces.includes(here)), click: run({ type: 'template-detach', id }) },
      { label: 'Delete Template…', click: run({ type: 'template-remove', id }) },
    ];
  }

  // A local app group on the app bar.
  function appGroupMenu(id: string): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    const g = state.groups.find((x) => x.id === id && x.kind === 'local');
    if (!g) return [];
    if (g.lent) return lentGroupMenu(g.lent.grant);
    const anyLent = g.apps.some((a) => Boolean(a.lent));
    const incognito = Boolean(state.space?.incognito);
    return [
      { ...warpTo('group', id, browser.activeSpaceId() ?? undefined, 'Warp the Group to'), enabled: g.apps.length > 0 && !anyLent },
      { label: 'Send Group to Companion', enabled: !incognito && g.apps.length > 0 && !anyLent, click: run({ type: 'send-group-to-companion', id, kind: 'local' }) },
      sep,
      { label: 'Rename…', click: () => deps.edit('app-group', id) },
      { label: 'Sleep Policy for Its Apps', submenu: policyItems(g.lifecycle, 'From the Space', (policy) => ({ type: 'set-app-group-lifecycle', id, policy })) },
      { label: 'Make It a Template', click: run({ type: 'template-from-group', id }) },
      arrangeItem(),
      sep,
      { label: 'Remove Group (keeps its apps)', click: run({ type: 'remove-app-group', id }) },
    ];
  }

  // Right-click menu on a Companion Rail group button.
  function companionMenu(id: string): MenuItemConstructorOptions[] {
    const g = browser.companionGroupList().find((x) => x.id === id);
    if (!g) return [];
    return [
      { label: g.open ? 'Close' : 'Open', click: run(g.open ? { type: 'companion-close' } : { type: 'companion-open', id }) },
      {
        label: 'Rename…',
        click: () => {
          if (!g.open) void browser.dispatch({ type: 'companion-open', id });
          deps.edit('companion-group', id);
        },
      },
      { label: 'Open External Links in Main Window', type: 'checkbox', checked: g.linksLeft, click: run({ type: 'set-companion-links', id, left: !g.linksLeft }) },
      sep,
      { label: 'Remove from Companion', click: run({ type: 'remove-companion-group', id }) },
    ];
  }

  // Right-click menu on an app icon in the Companion top strip ("groupId|appId").
  function companionAppMenu(spec: string): MenuItemConstructorOptions[] {
    const idx = spec.indexOf('|');
    if (idx <= 0) return [];
    const groupId = spec.slice(0, idx);
    const appId = spec.slice(idx + 1);
    const g = browser.companionGroupList().find((x) => x.id === groupId);
    if (!g || !appId) return [];
    const itemId = companionItemId(g.spaceId, appId);
    return [
      {
        label: 'Reload',
        click: () => void browser.dispatch({ type: 'companion-app', id: itemId }).then(() => browser.dispatch({ type: 'companion-reload', id: itemId })),
      },
      { label: 'Go to Home Page', click: run({ type: 'companion-home', group: groupId, app: appId }) },
      { label: 'Properties…', click: run({ type: 'look', kind: 'companion-app', id: spec }) },
      sep,
      { label: 'Remove from Companion', click: run({ type: 'remove-companion-app', group: groupId, app: appId }) },
    ];
  }

  function groupMenu(id: string): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    const g = state.rail.find((r) => r.kind === 'group' && r.id === id);
    if (!g || g.kind !== 'group') return [];
    const locked = Boolean(state.privacyLock);
    const assigned = new Set((g.templates ?? []).map((t) => t.id));
    const templates = browser.templates();
    const windowLabel = g.recentWindow || '24h';
    return [
      { label: 'Rename…', enabled: !locked, click: () => deps.edit('group', id) },
      { label: 'New Space Here…', enabled: !locked, click: () => deps.edit('new-space', id) },
      sep,
      {
        label: g.pinned ? 'Unpin section' : 'Pin section to top',
        enabled: !locked,
        click: run({ type: 'set-group-pinned', id, pinned: !g.pinned }),
      },
      {
        label: `Search mode (${windowLabel} active list)`,
        type: 'checkbox',
        checked: Boolean(g.search),
        enabled: !locked,
        click: run({ type: 'set-group-search', id, search: !g.search }),
      },
      {
        label: 'Group templates',
        enabled: !locked,
        submenu: templates.length
          ? templates.map((t): MenuItemConstructorOptions => ({
              label: t.name,
              type: 'checkbox',
              checked: assigned.has(t.id),
              icon: templateIcon(),
              click: run({ type: 'set-group-template', id, template: t.id, on: !assigned.has(t.id) }),
            }))
          : [{ label: 'No templates defined yet', enabled: false }],
      },
      sep,
      arrangeItem(),
      sep,
      { label: 'Remove Group (keeps its spaces)', enabled: !locked, click: run({ type: 'remove-group', id }) },
    ];
  }

  // The extensions list: what travels with you, and where each one is on. One instance of an
  // extension runs per open space, each in that space's identity.
  function extensionsMenu(): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    const here = browser.activeSpaceId();
    const name = here ? browser.spaceName(here) : 'this space';
    const list = browser.extensionList();
    return [
      ...list.map(
        (x): MenuItemConstructorOptions => {
          const action = state.actions.find((a) => (x.loadedId && a.extensionId === x.loadedId) || a.name === x.name);
          return {
            label: `${x.name}${x.version ? ` ${x.version}` : ''}${x.on ? '' : ' (off here)'}`,
            submenu: [
              ...(action?.hasOptions
                ? [{ label: 'Settings / Options…', click: run({ type: 'extension-options', extensionId: action.extensionId }) }, sep]
                : []),
              { label: `On in ${name}`, type: 'checkbox', checked: x.on, enabled: Boolean(here), click: run({ type: 'extension-toggle', id: x.id }) },
              sep,
              { label: 'Carry Along: in every space', type: 'radio', checked: x.mode === 'carry_along', click: run({ type: 'extension-mode', id: x.id, mode: 'carry_along' }) },
              { label: 'Space-Local: only where you turn it on', type: 'radio', checked: x.mode === 'space_local', click: run({ type: 'extension-mode', id: x.id, mode: 'space_local' }) },
              sep,
              { label: `From ${x.from}`, enabled: false },
              { label: 'Remove…', click: run({ type: 'extension-remove', id: x.id }) },
            ],
          };
        },
      ),
      ...(list.length ? [sep] : []),
      { label: 'Add from the Chrome Web Store…', click: () => deps.edit('add-extension', null) },
      {
        label: 'Add an Unpacked Folder…',
        click: () => void deps.pickFolder().then((dir) => (dir ? browser.dispatch({ type: 'extension-add', source: dir }) : undefined)),
      },
    ];
  }

  function actionMenu(extensionId: string): MenuItemConstructorOptions[] {
    const action = browser.shellState().actions.find((a) => a.extensionId === extensionId);
    if (!action) return [];
    const items: MenuItemConstructorOptions[] = [{ label: action.name, enabled: false }, sep];
    if (action.hasOptions) {
      items.push({ label: 'Settings / Options…', click: run({ type: 'extension-options', extensionId }) });
    }
    return items.length > 2 ? items : [{ label: `${action.name} (no options page)`, enabled: false }];
  }

  function privacyLockMenu(): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    if (state.privacyLock) {
      return [{ label: 'Unlock Privacy Lock…', click: run({ type: 'privacy-unlock' }) }];
    }
    const here = state.space;
    return [
      { label: 'Lock All Non-Exempt Spaces', click: run({ type: 'privacy-lock', keepCurrent: false }) },
      ...(here ? [{ label: `Lock (Keep ${here.name} Visible)`, click: run({ type: 'privacy-lock', keepCurrent: true }) }] : []),
    ];
  }

  function railMenu(): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    return [
      { label: 'New Space…', click: () => deps.edit('new-space', null) },
      { label: 'New Group…', click: () => deps.edit('new-group', null) },
      { label: 'New Separator', click: run({ type: 'add-separator' }) },
      arrangeItem(),
      sep,
      { label: 'List', type: 'radio', checked: state.railMode === 'list', click: run({ type: 'rail-mode', mode: 'list' }) },
      { label: 'Tiles', type: 'radio', checked: state.railMode === 'tiles', click: run({ type: 'rail-mode', mode: 'tiles' }) },
    ];
  }

  function mediaAppMenu(): MenuItemConstructorOptions[] {
    const m = browser.shellState().media;
    const target = m.target ? m.sources.find((s) => s.item === m.target) ?? null : null;
    return [
      { label: target?.state === 'playing' ? 'Pause' : 'Play / Pause', accelerator: 'Alt+Cmd+P', enabled: Boolean(target), click: run({ type: 'media', action: 'toggle' }) },
      { label: 'Next Track', accelerator: 'Alt+Cmd+Right', enabled: Boolean(target?.can.next), click: run({ type: 'media', action: 'nexttrack' }) },
      { label: 'Previous Track', accelerator: 'Alt+Cmd+Left', enabled: Boolean(target?.can.prev), click: run({ type: 'media', action: 'previoustrack' }) },
      sep,
      { label: 'Quiet Other Apps (Solo)', type: 'checkbox', checked: m.solo, enabled: Boolean(target) || m.solo, click: run({ type: 'media-solo' }) },
      { label: 'Mute All', type: 'checkbox', checked: m.muted, accelerator: 'Alt+Cmd+M', click: run({ type: 'mute-all' }) },
      { label: 'Silence (Pause & Mute All)', accelerator: 'Control+Alt+Cmd+M', click: run({ type: 'silence' }) },
    ];
  }

  function mediaChevronMenu(): MenuItemConstructorOptions[] {
    const m = browser.shellState().media;
    const items: MenuItemConstructorOptions[] = [];
    if (m.sources.length === 0) {
      items.push({ label: 'Nothing playing', enabled: false });
    } else {
      for (const s of m.sources) {
        const prefix = s.app ? `${s.app} · ` : '';
        const mark = s.item === m.target ? '● ' : '';
        const tag = s.lent ? ' · lent' : s.state === 'playing' ? ' · playing' : ' · paused';
        items.push({
          label: `${mark}${prefix}${s.title} (${s.spaceName})${tag}`,
          submenu: [
            { label: 'Control This', type: 'checkbox', checked: s.item === m.target, click: run({ type: 'media-target', item: s.item }) },
            { label: 'Go to Tab', click: run({ type: 'select-item', id: s.item }) },
            { label: s.state === 'playing' ? 'Pause' : 'Play', click: run({ type: 'media', action: 'toggle', item: s.item }) },
          ],
        });
      }
    }
    const ign = m.target ? browser.mediaIgnoreTarget(m.target) : null;
    items.push(
      sep,
      { label: 'Quiet Other Apps (Solo)', type: 'checkbox', checked: m.solo, enabled: Boolean(m.target) || m.solo, click: run({ type: 'media-solo' }) },
      ...(ign
        ? [
            {
              label: `Ignore ${ign.name} in Media Controls`,
              click: run(
                ign.kind === 'app'
                  ? { type: 'set-app-media-ignore', app: ign.id, ignore: true, ...(ign.template ? { template: true } : {}) }
                  : { type: 'set-companion-app-media-ignore', group: ign.group, app: ign.app, ignore: true },
              ),
            } as MenuItemConstructorOptions,
          ]
        : []),
      sep,
      { label: 'Pause All', enabled: m.sources.some((s) => s.state === 'playing' && !s.lent), click: run({ type: 'media-pause-all' }) },
      { label: 'Silence', click: run({ type: 'silence' }) },
      { label: 'Mute All', type: 'checkbox', checked: m.muted, click: run({ type: 'mute-all' }) },
    );
    return items;
  }

  function settingsMenu(): MenuItemConstructorOptions[] {
    const state = browser.shellState();
    return [
      { label: `Bulkhead ${state.build.version} (${state.build.commit})`, enabled: false },
      sep,
      { label: 'Settings…', click: run({ type: 'settings-open' }) },
      { label: 'Import & Migrate…', enabled: !state.privacyLock, click: run({ type: 'import-migrate-open', ghosted: false }) },
      sep,
      { label: 'Open Config File', click: () => void shell.openPath(deps.configFile) },
      { label: 'Show Config in Finder', click: () => shell.showItemInFolder(deps.configFile) },
      { label: 'Show Log in Finder', click: () => shell.showItemInFolder(deps.logFile) },
      ...(state.configProblem ? [sep, { label: 'Replace the Config File with the Layout on Screen', click: run({ type: 'replace-config' }) } as MenuItemConstructorOptions] : []),
      sep,
      { label: 'Reopen Closed Tab', enabled: state.closed > 0, click: run({ type: 'reopen-closed' }) },
    ];
  }

  // What an accepted certificate is, as lines to read: a menu can't be copied from, but it can
  // be compared with what the device itself shows.
  const certificateLines = (c: { addedAt: number; issuedTo: string; issuedBy: string; expires: string; fingerprint: string }): MenuItemConstructorOptions[] => [
    { label: `Opened anyway since ${new Date(c.addedAt).toISOString().slice(0, 10)}`, enabled: false },
    { label: `Issued to ${c.issuedTo || 'no name'}, by ${c.issuedBy || 'no name'}`, enabled: false },
    { label: `Expires ${c.expires}`, enabled: false },
    { label: `Fingerprint ${c.fingerprint.slice(0, 47)}…`, enabled: false },
    { label: 'Copy Fingerprint', click: () => void clipboard.writeText(c.fingerprint).catch(() => {}) },
  ];

  // Under "Not verified" in the address row: the certificate the page in front was opened on,
  // and the way to stop accepting it.
  function certificateMenu(): MenuItemConstructorOptions[] {
    const c = browser.certificateInFront();
    if (!c) return [];
    return [{ label: `${c.server} can’t be checked: its certificate isn’t one this Mac trusts`, enabled: false }, { label: `Accepted in ${c.spaceName} only`, enabled: false }, ...certificateLines(c), sep, { label: `Stop Opening ${c.server} Anyway`, click: run({ type: 'certificate-forget', space: c.spaceId, server: c.server }) }];
  }

  // This session's downloads, newest first: each with what can be done with it. A file is opened
  // or shown only once it has arrived whole.
  function downloadsMenu(): MenuItemConstructorOptions[] {
    const list = browser.downloadsList();
    const items: MenuItemConstructorOptions[] = list.slice(0, 12).map((d): MenuItemConstructorOptions => {
      const label = `${d.name} · ${d.detail}`;
      if (d.state === 'progressing') return { label, submenu: [{ label: `From ${d.spaceName}`, enabled: false }, { label: 'Cancel', click: run({ type: 'download-cancel', id: d.id }) }] };
      if (d.state !== 'completed') return { label, enabled: false };
      return { label, submenu: [{ label: `From ${d.spaceName}`, enabled: false }, { label: 'Open', click: run({ type: 'download-open', id: d.id }) }, { label: 'Show in Finder', click: run({ type: 'download-show', id: d.id }) }] };
    });
    if (!items.length) items.push({ label: 'No downloads yet', enabled: false });
    const space = browser.shellState().space;
    return [...items, sep, { label: space ? `Show ${space.name}’s Folder` : 'Show Folder', enabled: Boolean(space), click: run({ type: 'show-downloads' }) }, { label: 'Clear List', enabled: list.some((d) => d.state !== 'progressing'), click: run({ type: 'downloads-clear' }) }];
  }

  // The menu on one of the shell's own text fields: the address bar, find, the switcher, a name.
  // The shell says what it knows about the field, in words: `address` for the address bar, and
  // `selected`, `secret` (a password), `readonly` and `empty`. Cut, Copy and Paste act on the
  // shell, where the field has the cursor, and not on whatever window is in front: a right-click
  // doesn't bring a window at the back forward. A paste goes through the field's own handling.
  function textMenu(id: string | null, clip: string): MenuItemConstructorOptions[] {
    const is = new Set((id ?? '').split(' '));
    const writable = !is.has('readonly');
    const onShell = (act: (contents: WebContents) => void) => () => {
      const w = deps.window();
      if (w && !w.isDestroyed()) act(w.webContents);
    };
    const items: MenuItemConstructorOptions[] = [
      { label: 'Cut', enabled: writable && is.has('selected') && !is.has('secret'), click: onShell((w) => w.cut()) },
      { label: 'Copy', enabled: is.has('selected') && !is.has('secret'), click: onShell((w) => w.copy()) },
      { label: 'Paste', enabled: writable && clip !== '', click: onShell((w) => w.paste()) },
    ];
    if (is.has('address')) {
      const go = pasteAndGo(clip, deps.searchUrl());
      items.push({ label: go?.label ?? 'Paste and Go', enabled: go !== null, click: go ? run({ type: 'navigate', input: go.input }) : undefined });
    }
    items.push(sep, { label: 'Select All', enabled: !is.has('empty'), click: onShell((w) => w.selectAll()) });
    return items;
  }

  // What a menu the shell asked for holds. Only a text field's waits, for the clipboard.
  async function itemsFor(kind: string, id: string | null): Promise<MenuItemConstructorOptions[]> {
    if (kind === 'text') return textMenu(id, await deps.clipboardText().catch(() => ''));
    if (kind === 'space' && id) return spaceMenu(id);
    if (kind === 'tab' && id) return tabMenu(id);
    if (kind === 'app' && id) return appMenuFor(id);
    if (kind === 'group' && id) return groupMenu(id);
    if (kind === 'app-group' && id) return appGroupMenu(id);
    if (kind === 'template' && id) return templateMenu(id);
    if (kind === 'appbar') return [{ label: 'New App Group…', click: () => deps.edit('new-app-group', null) }, arrangeItem()];
    if (kind === 'separator' && id) return [arrangeItem(), sep, { label: 'Remove Separator', click: run({ type: 'remove-separator', id }) }];
    if (kind === 'rail') return railMenu();
    if (kind === 'extensions') return extensionsMenu();
    if (kind === 'action' && id) return actionMenu(id);
    if (kind === 'privacy-lock') return privacyLockMenu();
    if (kind === 'capture') return captureMenu().map((i) => ({ ...i, accelerator: undefined }));
    if (kind === 'settings') return settingsMenu();
    if (kind === 'media') return mediaChevronMenu();
    if (kind === 'companion' && id) return companionMenu(id);
    if (kind === 'companion-app' && id) return companionAppMenu(id);
    if (kind === 'counts') {
      const all = browser.shellState().counts;
      const list = all.length > 6 ? all.slice(6) : all;
      if (!list.length) return [{ label: 'No unread counts', enabled: false }];
      return list.map((c): MenuItemConstructorOptions => ({
        label: `${c.name} · ${c.spaceName} (${c.n !== null ? formatCount(c.n) : '0'})${c.stale ? ' · stale' : ''}`,
        click: run({ type: 'open-count', space: c.space, app: c.app }),
      }));
    }
    if (kind === 'downloads') return downloadsMenu();
    if (kind === 'certificate') return certificateMenu();
    // The agent area: its heading, an agent, a space under an agent ("agent|space"), a lent
    // group (by its grant), one thing an agent holds, and the agent line's list.
    if (kind === 'agents') return agentsMenu(false);
    if (kind === 'agent' && id) return agentMenu(id);
    if (kind === 'agent-space' && id) {
      const [agent, space] = id.split('|');
      const a = browser.agentList().find((x) => x.id === agent);
      if (!a || !space || !browser.grantList().some((g) => g.agent === agent && g.space === space)) return [];
      return [{ label: `${a.name} in ${browser.spaceName(space)}`, enabled: false }, sep, { label: 'Watch', click: run({ type: 'watch', agent, space }) }, { label: `Return All to ${browser.spaceName(space)}`, click: run({ type: 'return-all', agent, space }) }];
    }
    if (kind === 'agent-group' && id) return lentGroupMenu(id);
    if (kind === 'agent-item' && id) return lentItemMenu(id);
    if (kind === 'line') return lineMenu();
    return [];
  }

  // A menu the shell asked for, at a point in the window.
  async function popup(kind: string, id: string | null, at: { x: number; y: number }): Promise<void> {
    const items = await itemsFor(kind, id);
    const win = deps.window();
    if (!items.length || !win || win.isDestroyed()) return;
    Menu.buildFromTemplate(items).popup({ window: win, x: Math.round(at.x), y: Math.round(at.y) });
  }

  // The menu on a page. Links and searches open in the page's own space, never another.
  function page(target: { spaceId: string; itemId: string }, info: ContextMenuInfo): void {
    const wc = deps.contentsOf(target.itemId);
    const win = deps.window();
    if (!wc || !win || win.isDestroyed()) return;
    const items: MenuItemConstructorOptions[] = [];
    const open = (url: string, background: boolean) => () => browser.openUrl(target.spaceId, url, { background, after: target.itemId });
    const from = browser.info(target.itemId);
    const here = browser.activeSpaceId();
    // In the companion panel: hand the link to the space you're working in. Only the URL crosses.
    if (from?.kind === 'companion' && info.linkURL && /^https?:/i.test(info.linkURL)) {
      if (here) items.push({ label: `Open Link in ${browser.spaceName(here)}`, click: () => void browser.dispatch({ type: 'open-left', url: info.linkURL }) });
      items.push({ label: 'Copy Link Address', click: () => void clipboard.writeText(info.linkURL).catch(() => {}) }, sep);
    }
    if (info.linkURL && isAllowedUrl(info.linkURL) && from?.kind !== 'companion') {
      items.push({ label: `Open Link in New Tab in ${browser.spaceName(target.spaceId)}`, click: open(info.linkURL, true) }, { label: 'Copy Link Address', click: () => void clipboard.writeText(info.linkURL).catch(() => {}) }, sep);
    }
    if (info.mediaType === 'image' && info.srcURL) {
      if (isAllowedUrl(info.srcURL)) items.push({ label: 'Open Image in New Tab', click: open(info.srcURL, false) });
      items.push({ label: 'Copy Image', click: () => wc.copyImageAt(info.x, info.y) }, { label: 'Copy Image Address', click: () => void clipboard.writeText(info.srcURL).catch(() => {}) }, sep);
    }
    if (info.isEditable) {
      for (const word of info.suggestions.slice(0, 5)) items.push({ label: word, click: () => wc.replaceMisspelling(word) });
      if (info.misspelledWord) items.push({ label: 'Add to Dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(info.misspelledWord) }, sep);
      items.push({ role: 'cut', enabled: info.canCut }, { role: 'copy', enabled: info.canCopy }, { role: 'paste', enabled: info.canPaste }, { role: 'selectAll', enabled: info.canSelectAll }, sep);
    } else if (info.selectionText.trim()) {
      const text = info.selectionText.trim();
      const short = text.length > 30 ? `${text.slice(0, 30)}…` : text;
      items.push({ role: 'copy' }, { label: `Search for “${short}”`, click: open(deps.searchUrl().replace('{query}', encodeURIComponent(text)), false) }, sep);
    }
    items.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Reload', click: () => wc.reload() },
      sep,
      { label: 'Inspect Element', click: () => wc.inspectElement(info.x, info.y) },
    );
    Menu.buildFromTemplate(items).popup({ window: win });
  }

  refresh();
  browser.subscribe(refresh);
  return { popup, page, itemsFor, refresh };
}
