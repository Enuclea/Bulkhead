// MCP: whether agents can connect to Bulkhead at all, and the networks it listens on for them.
// These are the two choices under "MCP" in the Agents menu (decision D22).
//
// "MCP" here is every way an agent connects: MCP and CDP on this Mac, and remote warp from
// another machine.
//
// The rules kept here:
// - Off, nothing listens and no agent can reach anything, whatever else is so.
// - On, Bulkhead listens on a network only if that network is chosen:
//     this_mac     127.0.0.1, for agents on this Mac, by token
//     zerotier     this Mac's addresses on a ZeroTier network   \
//     tailscale    this Mac's Tailscale address                  > for agents on other machines,
//     private_lan  this Mac's other private addresses           /  through bulkhead-connect
//   A network that isn't chosen is never listened on. There is no falling back from one
//   network to another: with none of the chosen ones there, nothing listens for other machines.
// - An address that is on none of these (a public one, a carrier's, a link-local one, anything
//   that isn't IPv4) is never listened on and can't be chosen.
// - As it comes: on, with This Mac, ZeroTier and Tailscale chosen. A plain LAN has to be chosen.
//
// Pure: no Electron, no Node.

export type ListenNetwork = 'this_mac' | 'zerotier' | 'tailscale' | 'private_lan';
// In the order they are listed, which is also the order a pairing code prefers them in.
export const LISTEN_NETWORKS: readonly ListenNetwork[] = ['this_mac', 'zerotier', 'tailscale', 'private_lan'];
export type RemoteNetwork = Exclude<ListenNetwork, 'this_mac'>;

export const NETWORK_LABELS: Record<ListenNetwork, string> = { this_mac: 'This Mac', zerotier: 'ZeroTier', tailscale: 'Tailscale', private_lan: 'Private LAN' };

export type McpSettings = { readonly on: boolean; readonly listenOn: readonly ListenNetwork[] };

export const DEFAULT_LISTEN_ON: readonly ListenNetwork[] = ['this_mac', 'zerotier', 'tailscale'];
export const DEFAULT_MCP: McpSettings = { on: true, listenOn: DEFAULT_LISTEN_ON };

// The networks named in a list, each once, in the order they are always listed in.
export function listenList(names: readonly unknown[]): ListenNetwork[] {
  return LISTEN_NETWORKS.filter((n) => names.includes(n));
}

// What was saved, read back. Nothing saved is the settings as they come. Anything saved that
// isn't exactly a setting is read as the narrower one: MCP is on only if it says `true`, and
// listens only on networks it names.
export function readMcp(saved: unknown): McpSettings {
  if (saved === undefined || saved === null) return DEFAULT_MCP;
  if (typeof saved !== 'object' || Array.isArray(saved)) return { on: false, listenOn: [] };
  const s = saved as { on?: unknown; listenOn?: unknown };
  return { on: s.on === true, listenOn: Array.isArray(s.listenOn) ? listenList(s.listenOn) : [] };
}

/* ---------- this Mac's networks ---------- */

// One address of one of this Mac's network interfaces, as the system lists them.
export type InterfaceAddress = { address: string; family: string | number; internal: boolean };
export type Interfaces = Readonly<Record<string, readonly InterfaceAddress[] | undefined>>;

// An address of this Mac that MCP could listen on for other machines, and the network it is on.
export type Present = { network: RemoteNetwork; address: string; name: string };

// No more of one network's addresses than this are listened on.
export const MAX_ADDRESSES = 4;

type Octets = readonly [number, number, number, number];

function octets(address: string): Octets | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!m) return null;
  const o = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  return o.every((n) => n <= 255) ? o : null;
}

// The addresses set aside for private networks, and the range overlay networks give out.
const isPrivate = ([a, b]: Octets): boolean => a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
const isShared = ([a, b]: Octets): boolean => a === 100 && b >= 64 && b < 128;

// Which network an address of this Mac is on, from the address and the interface it is on, or
// null when it is on none that may be listened on.
export function networkOf(name: string, address: string): RemoteNetwork | null {
  const o = octets(address);
  if (!o) return null;
  // ZeroTier's interfaces are called feth… on a Mac, and zt… elsewhere.
  if (/^(zt|feth)/i.test(name)) return isPrivate(o) || isShared(o) ? 'zerotier' : null;
  // Tailscale gives each machine an address in 100.64.0.0/10, on a tunnel of its own. The same
  // range on an ordinary interface is a carrier's network, and that is nobody's private one.
  if (isShared(o)) return /^(utun|tailscale)/i.test(name) ? 'tailscale' : null;
  return isPrivate(o) ? 'private_lan' : null;
}

// The addresses of this Mac that MCP could listen on for other machines, each with its network,
// in the order the networks are listed in. An address is there once, and a network has a few
// at most.
export function presentNetworks(interfaces: Interfaces): Present[] {
  const found: Present[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const a of list ?? []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4)) continue;
      const network = networkOf(name, a.address);
      if (network && !found.some((p) => p.address === a.address)) found.push({ network, address: a.address, name });
    }
  }
  return LISTEN_NETWORKS.flatMap((n) => found.filter((p) => p.network === n).slice(0, MAX_ADDRESSES));
}

/* ---------- what the settings come to ---------- */

export type ListenPlan = {
  // Whether to listen on 127.0.0.1 for agents on this Mac (when one of them has a token).
  local: boolean;
  // The addresses to listen on for agents on other machines (when there is one to listen
  // for), the one a pairing code names first.
  remote: Present[];
};

export function listenPlan(settings: McpSettings, present: readonly Present[]): ListenPlan {
  if (!settings.on) return { local: false, remote: [] };
  return { local: settings.listenOn.includes('this_mac'), remote: LISTEN_NETWORKS.flatMap((n) => (settings.listenOn.includes(n) ? present.filter((p) => p.network === n) : [])) };
}

// "A", "A or B", "A, B or C".
function either(words: readonly string[]): string {
  return words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

// "A", "A and B", "A, B and C".
export function listed(words: readonly string[]): string {
  return words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

// A reason an agent can't connect: `why` finishes a sentence and says what to do about it;
// `short` fits beside the agent's name.
export type Barred = { why: string; short: string };

const OFF: Barred = { why: 'MCP is off (turn it on in the Agents menu)', short: 'MCP off' };

// Why no agent of this kind can connect as MCP is set, or null when one can. `remote`: an
// agent on another machine. This looks at the settings alone, not at which networks are there.
export function barredBy(settings: McpSettings, remote: boolean): Barred | null {
  if (!settings.on) return OFF;
  if (remote) return settings.listenOn.some((n) => n !== 'this_mac') ? null : { why: "MCP isn't set to listen on any network (choose one under MCP Listen On in the Agents menu)", short: 'MCP on no network' };
  return settings.listenOn.includes('this_mac') ? null : { why: "MCP isn't set to listen on This Mac (choose it under MCP Listen On in the Agents menu)", short: 'MCP not on This Mac' };
}

// Why nothing can listen for agents on other machines right now, or null when something can:
// the settings, and the networks this Mac is on.
export function remoteBlocked(settings: McpSettings, present: readonly Present[]): string | null {
  const barred = barredBy(settings, true);
  if (barred) return barred.why;
  if (listenPlan(settings, present).remote.length) return null;
  const chosen = settings.listenOn.filter((n) => n !== 'this_mac').map((n) => NETWORK_LABELS[n]);
  // What this Mac is on that isn't chosen: said, so that choosing it is a decision and never
  // something Bulkhead did by itself.
  const others = [...new Set(present.map((p) => p.network))].map((n) => `${NETWORK_LABELS[n]} (${present.filter((p) => p.network === n).map((p) => p.address).join(', ')})`);
  return `this Mac isn't on ${either(chosen)} right now${others.length ? `; it is on ${listed(others)}, which MCP isn't set to listen on` : ''}`;
}
