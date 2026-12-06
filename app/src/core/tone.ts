// The quiet tones a space's colour gives the window. The colour itself, at full strength, belongs
// on small marks only: the ring on the space's tile, a dot. Anything large (the side bar, the
// frame around the page) takes a tone that leans toward the colour's hue and no further, so a
// lime-green space is recognisably the green one without anything large being lime green.
//
// Every tone has a set lightness and a ceiling on how strong it can be, whatever was picked. A
// loud pick and a dark one therefore come out equally calm, and the text drawn over them stays
// as readable as it is on the plain window. Worked in OKLCH, where "the same hue, lighter and
// weaker" means what it says.
//
// Pure: no Electron, no Node, no DOM.

export type Scheme = 'dark' | 'light';

export type Oklch = { l: number; c: number; h: number };

// What a space's colour becomes. All are "#rrggbb".
export type Tones = {
  // The side bar's background runs from one to the other, top to bottom.
  railTop: string;
  railBottom: string;
  // The frame around the page.
  band: string;
  // Text and small drawings in the space's hue: an app's initials, the name in the identity chip.
  ink: string;
  // The glass tile centre and its ink (replacing harsh #eef1f3 squares in dark mode).
  tile: string;
  tileInk: string;
};

// For each tone: its lightness, how much of the picked colour's strength it keeps, and the most
// it may have. (Strength is OKLCH chroma; a vivid screen colour is about 0.25.)
type Recipe = { l: number; share: number; most: number };

export const RECIPES: Record<Scheme, Record<keyof Tones, Recipe>> = {
  dark: {
    railTop: { l: 0.2, share: 0.12, most: 0.014 },
    railBottom: { l: 0.285, share: 0.4, most: 0.042 },
    band: { l: 0.43, share: 0.45, most: 0.05 },
    ink: { l: 0.84, share: 0.9, most: 0.1 },
    tile: { l: 0.3, share: 0.5, most: 0.06 },
    tileInk: { l: 0.92, share: 0.35, most: 0.04 },
  },
  light: {
    railTop: { l: 0.955, share: 0.1, most: 0.008 },
    railBottom: { l: 0.89, share: 0.35, most: 0.034 },
    band: { l: 0.75, share: 0.45, most: 0.055 },
    ink: { l: 0.42, share: 0.9, most: 0.11 },
    tile: { l: 0.955, share: 0.25, most: 0.025 },
    tileInk: { l: 0.35, share: 0.55, most: 0.07 },
  },
};

const HEX = /^#[0-9a-f]{6}$/i;
const GREY = '#818c97';

const toLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const fromLinear = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

function channels(hex: string): [number, number, number] {
  const n = parseInt((HEX.test(hex) ? hex : GREY).slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => toLinear(v / 255)) as [number, number, number];
}

export function toOklch(hex: string): Oklch {
  const [r, g, b] = channels(hex);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { l: L, c: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

export function fromOklch({ l: L, c, h }: Oklch): string {
  const A = c * Math.cos((h * Math.PI) / 180);
  const B = c * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const rgb = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  return `#${rgb.map((v) => Math.round(Math.max(0, Math.min(1, fromLinear(Math.max(0, v)))) * 255).toString(16).padStart(2, '0')).join('')}`;
}

export function tones(color: string, scheme: Scheme): Tones {
  const picked = toOklch(color);
  const one = ({ l, share, most }: Recipe): string => fromOklch({ l, c: Math.min(picked.c * share, most), h: picked.h });
  const r = RECIPES[scheme];
  return {
    railTop: one(r.railTop),
    railBottom: one(r.railBottom),
    band: one(r.band),
    ink: one(r.ink),
    tile: one(r.tile),
    tileInk: one(r.tileInk),
  };
}

// What to draw in on a colour someone picked for a tile's background: black or white, whichever
// stands out more. One of the two always reaches the contrast small text needs (4.5).
export function inkOn(background: string): string {
  return contrast('#000000', background) >= contrast('#ffffff', background) ? '#000000' : '#ffffff';
}

// How far apart two colours are to the eye, as text against a background (WCAG contrast, 1–21).
export function contrast(a: string, b: string): number {
  const lum = (hex: string): number => {
    const [r, g, bl] = channels(hex);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
