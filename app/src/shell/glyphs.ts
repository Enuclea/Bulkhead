// The built-in icons a space or an app can take in place of its initials or its site's icon.
// Their names are what the config file holds (`icon: server`), so a name here is never renamed.
// Each is the inside of a 24×24 SVG, drawn as a line like the rest of the shell's icons.
// docs/examples/bulkhead.config.yaml lists the names; test/unit/glyphs.test.ts keeps the two in step.

export const GLYPHS: Record<string, string> = {
  building: '<path d="M5 20V5.5h9V20"/><path d="M14 9.5h5V20"/><path d="M3.5 20h17"/><path d="M8 9h3M8 12.500h3M8 16h3"/>',
  store: '<path d="M4 9.500 5.500 4.500h13L20 9.500"/><path d="M4 9.500a2.700 2.700 0 0 0 5.300 0 2.700 2.700 0 0 0 5.400 0 2.700 2.700 0 0 0 5.300 0"/><path d="M5.500 12.500v7h13v-7"/>',
  home: '<path d="M4.500 11 12 4.500l7.500 6.500"/><path d="M6.500 9.500V19.500h11V9.500"/><path d="M10 19.500v-5h4v5"/>',
  briefcase: '<rect x="3.500" y="7.500" width="17" height="11.500" rx="2"/><path d="M9 7.500V5.500h6v2"/><path d="M3.500 12.500h17"/>',
  person: '<circle cx="12" cy="8" r="3.500"/><path d="M5 19.500c.800-3.600 3.600-5.500 7-5.500s6.200 1.900 7 5.500"/>',
  people: '<circle cx="9" cy="8.500" r="3"/><path d="M3.500 19c.600-3 2.800-4.500 5.500-4.500s4.900 1.500 5.500 4.500"/><circle cx="16.500" cy="9" r="2.500"/><path d="M17 14.500c2 .200 3.300 1.600 3.800 4"/>',
  heart: '<path d="M12 19.500S4.500 15 4.500 9.500A3.800 3.800 0 0 1 12 8a3.800 3.800 0 0 1 7.500 1.500C19.500 15 12 19.500 12 19.500z"/>',
  medical: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/>',
  law: '<path d="M12 4.500v15M8 19.500h8M5.500 7.500h13"/><path d="m5.500 7.500-2.500 6a2.700 2.700 0 0 0 5 0zM18.500 7.500l-2.500 6a2.700 2.700 0 0 0 5 0z"/>',
  bank: '<path d="M4 9.500 12 5l8 4.500z"/><path d="M6.500 9.500V17M10.200 9.500V17M13.800 9.500V17M17.500 9.500V17"/><path d="M4 19.500h16"/>',
  cap: '<path d="M2.500 9.500 12 5l9.500 4.500L12 14z"/><path d="M6.500 11.500V16c1.500 1.500 3.500 2 5.500 2s4-.500 5.500-2v-4.500"/>',
  cart: '<path d="M3.500 5H6l2 10h9.500l2-7H7"/><circle cx="9.500" cy="18.500" r="1.300"/><circle cx="16.500" cy="18.500" r="1.300"/>',
  truck: '<path d="M3.500 6.500H14v10H3.500z"/><path d="M14 10h3.500l3 3v3.500H14"/><circle cx="7.500" cy="17.500" r="1.800"/><circle cx="17" cy="17.500" r="1.800"/>',
  plane: '<path d="m3.500 11.500 17-7-7 17-2.500-7.500z"/>',
  leaf: '<path d="M5 19c0-8 5-13.500 14.500-14.500C19.500 13 15 19 7 19z"/><path d="M5 19c2.500-4 5.500-7 9.500-9"/>',
  cup: '<path d="M5 8.500h11v6a4.500 4.500 0 0 1-4.500 4.500h-2A4.500 4.500 0 0 1 5 14.500z"/><path d="M16 10h1.500a2.500 2.500 0 0 1 0 5H16M8.500 5.500V4M12 5.500V4"/>',
  music: '<path d="M9 17.500V6l10-2v11.500"/><circle cx="6.500" cy="17.500" r="2.500"/><circle cx="16.500" cy="15.500" r="2.500"/>',
  book: '<path d="M12 6.500c-2-1.500-4.500-2-7.500-2V18c3 0 5.500.500 7.500 2 2-1.500 4.500-2 7.500-2V4.500c-3 0-5.500.500-7.500 2z"/><path d="M12 6.500V20"/>',
  wrench: '<path d="M14.500 5.500a4 4 0 0 0-4.900 5.300L4.500 16a2 2 0 0 0 2.800 2.800l5.200-5.100a4 4 0 0 0 5.300-4.900l-2.600 2.600-2.300-.600-.600-2.300z"/>',
  server: '<rect x="4" y="4.500" width="16" height="6" rx="1.500"/><rect x="4" y="13.500" width="16" height="6" rx="1.500"/><path d="M7.500 7.500h.010M7.500 16.500h.010"/>',
  database: '<ellipse cx="12" cy="6.500" rx="7" ry="2.800"/><path d="M5 6.500v11c0 1.500 3.100 2.800 7 2.800s7-1.300 7-2.800v-11"/><path d="M5 12c0 1.500 3.100 2.800 7 2.800s7-1.300 7-2.800"/>',
  cloud: '<path d="M7.500 18.500a4 4 0 0 1-.500-8 5.500 5.500 0 0 1 10.600 1.500 3.300 3.300 0 0 1-.600 6.500z"/>',
  monitor: '<rect x="3.500" y="4.500" width="17" height="12" rx="2"/><path d="M9 20h6M12 16.500V20"/>',
  terminal: '<rect x="3.500" y="4.500" width="17" height="15" rx="2"/><path d="m7.500 9.500 3 2.500-3 2.500M12.500 15h4"/>',
  code: '<path d="m8.500 7.500-5 4.500 5 4.500M15.500 7.500l5 4.500-5 4.500M13.500 5l-3 14"/>',
  bug: '<rect x="8" y="8" width="8" height="11" rx="4"/><path d="M9.500 8a2.500 2.500 0 0 1 5 0M4.500 13.500H8M16 13.500h3.500M5.500 8l3 2M18.500 8l-3 2M5.500 19.500l3-2.500M18.500 19.500l-3-2.500"/>',
  shield: '<path d="M12 3.500 5 6v5.500c0 4.500 3 7.500 7 9 4-1.500 7-4.500 7-9V6z"/>',
  lock: '<rect x="5" y="10.500" width="14" height="9.500" rx="2"/><path d="M8 10.500V8a4 4 0 0 1 8 0v2.500"/>',
  key: '<circle cx="8" cy="15.500" r="3.500"/><path d="m10.500 13 8.500-8.500M16 7.500l2.500 2.500M13.500 10l2 2"/>',
  globe: '<circle cx="12" cy="12" r="8.500"/><path d="M3.500 12h17"/><path d="M12 3.500c2.500 2.500 3.500 5.300 3.500 8.500s-1 6-3.500 8.500c-2.500-2.500-3.500-5.300-3.500-8.500s1-6 3.500-8.500z"/>',
  chart: '<path d="M4.500 4.500v15h15"/><path d="M8.500 15.500v-4M12.500 15.500v-8M16.500 15.500v-6"/>',
  mail: '<rect x="3.500" y="5.500" width="17" height="13" rx="2"/><path d="m4 7 8 6 8-6"/>',
  chat: '<path d="M4.500 5.500h15V16h-8L7 19.500V16H4.500z"/>',
  phone: '<path d="M6 4.500h3l1.500 4-2 1.500a10 10 0 0 0 5.500 5.500l1.500-2 4 1.500v3a1.500 1.500 0 0 1-1.500 1.500C10.500 19.500 4.500 13.500 4.500 6A1.500 1.500 0 0 1 6 4.500z"/>',
  calendar: '<rect x="4" y="5.500" width="16" height="14" rx="2"/><path d="M4 10h16M8.500 3.500v4M15.500 3.500v4"/>',
  clock: '<circle cx="12" cy="12" r="8.500"/><path d="M12 7.500V12l3 2"/>',
  doc: '<path d="M6.500 3.500H14l4 4v13H6.500z"/><path d="M14 3.500v4h4M9.500 12h5M9.500 15.500h5"/>',
  folder: '<path d="M3.500 6.500h6l2 2.500h9v10h-17z"/>',
  ticket: '<path d="M3.500 8A1.500 1.500 0 0 1 5 6.500h14A1.500 1.500 0 0 1 20.500 8v2a2 2 0 0 0 0 4v2a1.500 1.500 0 0 1-1.500 1.500H5A1.500 1.500 0 0 1 3.500 16v-2a2 2 0 0 0 0-4z"/><path d="M14.500 9v1.500M14.500 13.500V15"/>',
  tag: '<path d="M4 4.500h7.500L20 13l-7.500 7.500L4 12z"/><circle cx="8" cy="8.500" r="1.200"/>',
  flag: '<path d="M5.500 20.500v-16"/><path d="M5.500 5.500H17l-2.500 4 2.500 4H5.500"/>',
  star: '<path d="m12 4 2.400 5 5.400.700-4 3.800 1 5.400-4.800-2.600-4.800 2.600 1-5.400-4-3.800 5.400-.700z"/>',
  bolt: '<path d="M13 3.500 5.500 13.500H11l-1 7 7.500-10H12z"/>',
  bell: '<path d="M6.500 16.500V11a5.500 5.500 0 0 1 11 0v5.500L19 18H5z"/><path d="M10.500 20.500h3"/>',
  pin: '<path d="M12 20.500s6-5.500 6-10.500a6 6 0 0 0-12 0c0 5 6 10.500 6 10.500z"/><circle cx="12" cy="10" r="2.200"/>',
  camera: '<rect x="3.500" y="7" width="17" height="12" rx="2.500"/><path d="M8.500 7 10 4.500h4L15.500 7"/><circle cx="12" cy="13" r="3.200"/>',
  paintbrush: '<path d="M18.5 3.5a2.1 2.1 0 0 1 2 2c0 .6-.2 1.2-.7 1.7l-7.3 7.3-3-3 7.3-7.3c.5-.5 1.1-.7 1.7-.7z"/><path d="M9.5 11.5c-2.2 0-3.8 1.5-4 3.7-.2 1.6-.8 2.8-2 3.8 1.6.9 3.8 1 5.6.3 2-.8 3.4-2.5 3.4-4.8z"/>',
  gear: '<circle cx="12" cy="12" r="2.8"/><circle cx="12" cy="12" r="6"/><path d="M12 3.5V6M12 18v2.5M3.5 12H6M18 12h2.5M6 6l1.8 1.8M16.2 16.2 18 18M18 6l-1.8 1.8M7.8 16.2 6 18"/>',
  wifi: '<path d="M4 9.5a11.5 11.5 0 0 1 16 0M6.8 12.8a7.5 7.5 0 0 1 10.4 0M9.6 16a3.6 3.6 0 0 1 4.8 0"/><circle cx="12" cy="19" r="1"/>',
  cpu: '<rect x="6.5" y="6.5" width="11" height="11" rx="1.8"/><rect x="9.5" y="9.5" width="5" height="5" rx=".6"/><path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3"/>',
  clipboard: '<rect x="8.5" y="3.5" width="7" height="3.2" rx="1"/><path d="M8.5 5H6.5A1.5 1.5 0 0 0 5 6.5v12.5A1.5 1.5 0 0 0 6.5 20.5h11a1.5 1.5 0 0 0 1.5-1.5V6.5A1.5 1.5 0 0 0 17.5 5h-2M8.5 11.5h7M8.5 15.5h5"/>',
  card: '<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M3.5 10h17M7 14.5h4"/>',
  sparkle: '<path d="M11 3.5c.8 4.4 2.6 6.2 7 7-4.4.8-6.2 2.6-7 7-.8-4.4-2.6-6.2-7-7 4.4-.8 6.2-2.6 7-7z"/><path d="M18.5 15.5c.3 1.4.9 2 2.3 2.3-1.4.3-2 .9-2.3 2.3-.3-1.4-.9-2-2.3-2.3 1.4-.3 2-.9 2.3-2.3z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6 18 18M18 6l-1.4 1.4M7.4 16.6 6 18"/>',
  rocket: '<path d="M12 3.5c3 2.2 4.5 5.5 4.5 9.5v1.5h-9V13c0-4 1.5-7.3 4.5-9.5z"/><path d="M7.5 12.5 4.5 15.5v2.5l3-1M16.5 12.5l3 3v2.5l-3-1M9.5 17.5c.6 1.5 1.5 2.5 2.5 3 1-.5 1.9-1.5 2.5-3"/><circle cx="12" cy="10" r="1.5"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="m15.5 8.5-2.2 5.2-4.8 1.8 2.2-5.2z"/>',
};

export const GLYPH_NAMES: readonly string[] = Object.keys(GLYPHS);

// Extra search keywords for live filtering in the icon picker (names themselves always match).
export const GLYPH_ALIASES: Readonly<Record<string, readonly string[]>> = {
  home: ['house', 'personal'],
  briefcase: ['work', 'business', 'office'],
  medical: ['health', 'doctor', 'hospital'],
  bank: ['money', 'finance'],
  music: ['audio', 'spotify', 'media'],
  wrench: ['tools', 'fix', 'ops', 'rmm'],
  terminal: ['shell', 'ssh', 'cli', 'console'],
  shield: ['security', 'firewall', 'protect'],
  lock: ['password', 'security', 'vault'],
  chart: ['analytics', 'metrics', 'stats', 'graph'],
  mail: ['email', 'inbox'],
  chat: ['message', 'slack', 'teams'],
  doc: ['document', 'file', 'page'],
  camera: ['photo', 'video', 'image'],
  paintbrush: ['paint', 'brush', 'art', 'design', 'draw', 'theme', 'color'],
  gear: ['settings', 'config', 'admin', 'cog', 'preferences', 'system'],
  wifi: ['network', 'wireless', 'unifi', 'router', 'lan', 'internet'],
  cpu: ['hardware', 'compute', 'chip', 'processor'],
  clipboard: ['check', 'checklist', 'onboarding', 'tasks', 'todo', 'notes'],
  card: ['billing', 'payment', 'credit', 'invoice', 'finance'],
  sparkle: ['ai', 'assistant', 'magic', 'llm', 'bot'],
  sun: ['solar', 'energy', 'light', 'weather', 'day'],
  rocket: ['launch', 'project', 'ship', 'deploy', 'startup'],
  compass: ['browse', 'explore', 'navigate', 'safari', 'web'],
};

export function matchGlyphs(query: string): readonly string[] {
  const q = query.trim().toLowerCase();
  if (!q) return GLYPH_NAMES;
  return GLYPH_NAMES.filter((name) => name.includes(q) || (GLYPH_ALIASES[name]?.some((a) => a.includes(q)) ?? false));
}

const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function graphemeCount(text: string): number {
  let n = 0;
  for (const _ of GRAPHEME_SEG.segment(text.trim())) n += 1;
  return n;
}

// An icon that isn't one of the built-in names is short text: a letter or two, or an emoji.
// Two characters at most are shown, counted the way a person counts them.
export function iconText(icon: string): string {
  return [...GRAPHEME_SEG.segment(icon.trim())]
    .slice(0, 2)
    .map((s) => s.segment)
    .join('');
}

/* ---------- colour: the wheel in the appearance panel ---------- */

export type Hsv = { h: number; s: number; v: number };

export function hexToHsv(hex: string): Hsv {
  const n = /^#[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.slice(1), 16) : 0x818c97;
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d + 6) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return { h: h * 60, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToRgb({ h, s, v }: Hsv): [number, number, number] {
  const f = (n: number): number => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return [f(5), f(3), f(1)];
}

export function hsvToHex(c: Hsv): string {
  return `#${hsvToRgb(c)
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('')}`;
}

// The wheel: hue around, saturation outward. Where a point in a square of `size` falls on it.
export function wheelAt(x: number, y: number, size: number): { h: number; s: number } {
  const r = size / 2;
  const dx = x - r;
  const dy = y - r;
  return { h: ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360, s: Math.min(1, Math.hypot(dx, dy) / r) };
}

// And the reverse: where a colour sits on the wheel.
export function wheelPoint(c: { h: number; s: number }, size: number): { x: number; y: number } {
  const r = size / 2;
  const a = (c.h * Math.PI) / 180;
  return { x: r + Math.cos(a) * c.s * r, y: r + Math.sin(a) * c.s * r };
}
