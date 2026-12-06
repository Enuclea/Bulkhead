// A space's colour tints the window; it doesn't paint it. These check that whatever is picked,
// however loud, the large surfaces stay within the same quiet bounds, still lean the right way,
// and leave text as readable as it is on the plain window.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RECIPES, contrast, fromOklch, inkOn, toOklch, tones, type Scheme } from '../../src/core/tone.ts';
import { SPACE_COLORS } from '../../src/core/layout.ts';
import { THEMES, THEME_NAMES } from '../../src/core/theme.ts';

// The loudest things a colour wheel can give, some dark ones, and the edges.
const LOUD = ['#a6ff00', '#00ff00', '#ff00ff', '#ff0000', '#ffff00', '#00ffff', '#ff8800', '#ff1493', '#7a3fe0', '#0000ff'];
const DARK = ['#000080', '#3b0764', '#052e16', '#450a0a', '#1e293b'];
const EDGES = ['#ffffff', '#000000', '#818c97'];
const ALL = [...LOUD, ...DARK, ...EDGES, ...SPACE_COLORS];
const SCHEMES: Scheme[] = ['dark', 'light'];
// The text the window draws over these surfaces, from shell.css.
const TEXT = { dark: { fg: '#e2e8ec', muted: '#8693a0' }, light: { fg: '#17202a', muted: '#596673' } };

const hueGap = (a: number, b: number): number => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

test('colours go to OKLCH and back unchanged', () => {
  for (const hex of ALL) assert.equal(fromOklch(toOklch(hex)), hex, hex);
  const lime = toOklch('#a6ff00');
  assert.ok(lime.l > 0.88 && lime.c > 0.2 && hueGap(lime.h, 128) < 6, JSON.stringify(lime));
  assert.ok(toOklch('#818c97').c < 0.03, 'grey is weak');
  assert.equal(fromOklch(toOklch('not a colour')), '#818c97', 'anything else reads as grey');
});

test('the side bar and the frame around the page are never the colour itself: every tone stays under its ceiling', () => {
  for (const scheme of SCHEMES) {
    for (const hex of ALL) {
      const t = tones(hex, scheme);
      for (const key of ['railTop', 'railBottom', 'band'] as const) {
        const got = toOklch(t[key]);
        const recipe = RECIPES[scheme][key];
        // Rounding to whole colour steps moves a tone a hair; nothing more.
        assert.ok(got.c <= recipe.most + 0.004, `${scheme} ${key} of ${hex} is ${t[key]}, strength ${got.c.toFixed(3)}`);
        assert.ok(Math.abs(got.l - recipe.l) <= 0.012, `${scheme} ${key} of ${hex} is ${t[key]}, lightness ${got.l.toFixed(3)}`);
      }
      // Nothing large comes anywhere near a vivid colour: under a quarter of lime's strength.
      assert.ok(Math.max(toOklch(t.railBottom).c, toOklch(t.band).c) < 0.06, `${scheme} ${hex}`);
    }
  }
});

test('a loud pick comes out as calm as a dark one of the same hue', () => {
  for (const scheme of SCHEMES) {
    // Vivid blue and navy; vivid green and a near-black green.
    for (const [loud, dark] of [['#0000ff', '#000080'], ['#00ff00', '#052e16']] as const) {
      const a = tones(loud, scheme);
      const b = tones(dark, scheme);
      for (const key of ['railBottom', 'band'] as const) {
        const [x, y] = [toOklch(a[key]), toOklch(b[key])];
        assert.ok(Math.abs(x.l - y.l) < 0.02 && Math.abs(x.c - y.c) < 0.03, `${scheme} ${key}: ${a[key]} against ${b[key]}`);
      }
    }
  }
});

test('the tones still lean toward the colour: its hue is kept, and a grey stays grey', () => {
  for (const scheme of SCHEMES) {
    for (const hex of [...LOUD, ...DARK]) {
      const picked = toOklch(hex);
      const t = tones(hex, scheme);
      for (const key of ['railBottom', 'band', 'ink'] as const) {
        const got = toOklch(t[key]);
        assert.ok(hueGap(got.h, picked.h) < 14, `${scheme} ${key} of ${hex} is ${t[key]}: hue ${got.h.toFixed(0)} against ${picked.h.toFixed(0)}`);
        assert.ok(got.c > 0.012, `${scheme} ${key} of ${hex} has gone grey: ${t[key]}`);
      }
    }
    for (const hex of EDGES) assert.ok(toOklch(tones(hex, scheme).band).c < 0.015, `${scheme} ${hex}`);
    // Different picks stay different: green, blue, red and magenta give four frames you can tell apart.
    const bands = ['#00ff00', '#0000ff', '#ff0000', '#ff00ff'].map((hex) => toOklch(tones(hex, scheme).band).h);
    for (let i = 0; i < bands.length; i++) for (let j = i + 1; j < bands.length; j++) assert.ok(hueGap(bands[i]!, bands[j]!) > 55, `${scheme}: ${bands}`);
  }
});

test('text stays readable on the side bar whatever the colour, and the hue-tinted ink reads on the window', () => {
  const chrome = { dark: '#141a1f', light: '#f6f8f9' };
  for (const scheme of SCHEMES) {
    for (const hex of ALL) {
      const t = tones(hex, scheme);
      for (const bg of [t.railTop, t.railBottom]) {
        assert.ok(contrast(TEXT[scheme].fg, bg) >= 9, `${scheme} ${hex}: names on ${bg} are ${contrast(TEXT[scheme].fg, bg).toFixed(1)}`);
        assert.ok(contrast(TEXT[scheme].muted, bg) >= 3.9, `${scheme} ${hex}: small print on ${bg} is ${contrast(TEXT[scheme].muted, bg).toFixed(1)}`);
      }
      assert.ok(contrast(t.ink, chrome[scheme]) >= 6, `${scheme} ${hex}: ink ${t.ink} is ${contrast(t.ink, chrome[scheme]).toFixed(1)}`);
    }
  }
  // What this replaces: lime mixed into the side bar at the old strength left small print unreadable.
  assert.ok(contrast(TEXT.dark.muted, '#4b7210') < 2.2);
});

test("whatever colour is picked for behind a space's icon, the icon is drawn in black or white and can be read", () => {
  const greys = Array.from({ length: 52 }, (_, i) => `#${(i * 5).toString(16).padStart(2, '0').repeat(3)}`);
  for (const bg of [...ALL, ...greys]) {
    const ink = inkOn(bg);
    assert.ok(ink === '#000000' || ink === '#ffffff', bg);
    assert.ok(contrast(ink, bg) >= 4.5, `${bg}: ${ink} on it is ${contrast(ink, bg).toFixed(2)}`);
  }
  assert.equal(inkOn('#16324f'), '#ffffff');
  assert.equal(inkOn('#ffe066'), '#000000');
});

test('glass space tiles stay readable (contrast >= 4.5) in dark and light, and Graphite rail tones stay readable', () => {
  for (const scheme of SCHEMES) {
    for (const hex of ALL) {
      const t = tones(hex, scheme);
      assert.ok(contrast(t.tileInk, t.tile) >= 4.5, `${scheme} ${hex}: tileInk ${t.tileInk} on tile ${t.tile} is ${contrast(t.tileInk, t.tile).toFixed(2)}`);
    }
  }
  for (const themeName of THEME_NAMES) {
    const th = THEMES[themeName];
    for (const hex of ALL) {
      const t = tones(hex, th.scheme);
      for (const bg of [t.railTop, t.railBottom, th.chrome]) {
        assert.ok(contrast(th.fg, bg) >= 9, `${themeName} ${hex}: fg on ${bg} is ${contrast(th.fg, bg).toFixed(2)}`);
        assert.ok(contrast(th.muted, bg) >= 3.9, `${themeName} ${hex}: muted on ${bg} is ${contrast(th.muted, bg).toFixed(2)}`);
      }
      assert.ok(contrast(t.ink, th.chrome) >= 6, `${themeName} ${hex}: ink on chrome is ${contrast(t.ink, th.chrome).toFixed(2)}`);
    }
  }
});
