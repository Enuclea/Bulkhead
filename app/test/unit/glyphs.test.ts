// The built-in icons and the colour wheel's arithmetic. Both live with the shell UI, and both are
// plain functions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { GLYPHS, GLYPH_ALIASES, GLYPH_NAMES, graphemeCount, hexToHsv, hsvToHex, iconText, matchGlyphs, wheelAt, wheelPoint } from '../../src/shell/glyphs.ts';
import { SPACE_COLORS } from '../../src/core/layout.ts';
import { MAX_ICON } from '../../src/config/schema.ts';

const example = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'docs', 'examples', 'bulkhead.config.yaml'), 'utf8');

test('every built-in icon has a plain name the config can hold, and a drawing', () => {
  assert.ok(GLYPH_NAMES.length >= 40);
  for (const name of GLYPH_NAMES) {
    assert.match(name, /^[a-z]+$/);
    assert.ok(name.length <= MAX_ICON);
    assert.match(GLYPHS[name]!, /^(<(path|rect|circle|ellipse) [^<>]*\/>)+$/, name);
  }
});

test('the example config lists exactly the icons there are, and the ones it uses exist', () => {
  const listed = /^# Built-in icons: ([\s\S]*?)\n#\n/m.exec(example)?.[1]?.replace(/\n#/g, ' ').split(/[\s,]+/).filter(Boolean);
  assert.deepEqual(listed, [...GLYPH_NAMES]);
  const config = parse(example) as { spaces: { icon?: string; apps?: { icon?: string }[] }[]; templates: { apps: { icon?: string }[] }[] };
  const used = [...config.spaces.map((s) => s.icon), ...config.spaces.flatMap((s) => s.apps ?? []).map((a) => a.icon), ...config.templates.flatMap((t) => t.apps).map((a) => a.icon)].filter((i): i is string => Boolean(i));
  assert.ok(used.length >= 2, 'the example shows icons in use');
  for (const icon of used) assert.ok(GLYPHS[icon] || [...icon].length <= 4, `${icon} is neither a built-in icon nor short text`);
});

test('an icon that is not a built-in name is short text: two characters at most, as a person counts them', () => {
  assert.equal(iconText('HQ'), 'HQ');
  assert.equal(iconText(' Contoso '), 'Co');
  assert.equal(iconText('🏥'), '🏥');
  assert.equal(iconText('👩‍💻👨‍👩‍👧x'), '👩‍💻👨‍👩‍👧', 'an emoji made of several code points is one character');
});

test('a colour survives the trip to the wheel and back', () => {
  for (const hex of [...SPACE_COLORS, '#7a3fe0', '#ffffff', '#000000', '#123abc', '#ff0000', '#00ff00', '#0000ff']) assert.equal(hsvToHex(hexToHsv(hex)), hex, hex);
  assert.deepEqual(hexToHsv('#ff0000'), { h: 0, s: 1, v: 1 });
  assert.equal(hsvToHex({ h: 120, s: 1, v: 1 }), '#00ff00');
  assert.equal(hsvToHex({ h: 240, s: 0.5, v: 1 }), '#8080ff');
  assert.equal(hsvToHex(hexToHsv('not a colour')), '#818c97', 'anything else reads as grey');
});

test('the wheel: hue around, saturation outward, and a point maps back to where it was picked', () => {
  assert.deepEqual(wheelAt(84, 84, 168), { h: 0, s: 0 });
  assert.deepEqual(wheelAt(168, 84, 168), { h: 0, s: 1 });
  assert.equal(Math.round(wheelAt(84, 168, 168).h), 90);
  assert.equal(wheelAt(1000, 84, 168).s, 1, 'outside the wheel is its edge');
  for (const [x, y] of [[100, 60], [30, 120], [84, 20]] as const) {
    const back = wheelPoint(wheelAt(x, y, 168), 168);
    assert.ok(Math.abs(back.x - x) < 1e-6 && Math.abs(back.y - y) < 1e-6);
  }
});

test('Pass 3H: 56 built-in icons (4x14 even grid), 10 new classic names, safe SVG primitives, and live search/aliases', () => {
  assert.equal(GLYPH_NAMES.length, 56);
  assert.equal(GLYPH_NAMES.length % 14, 0);
  const added = ['paintbrush', 'gear', 'wifi', 'cpu', 'clipboard', 'card', 'sparkle', 'sun', 'rocket', 'compass'];
  for (const name of added) {
    assert.ok(GLYPH_NAMES.includes(name), `missing classic icon: ${name}`);
    assert.match(GLYPHS[name]!, /^(<(path|rect|circle|ellipse) [^<>]*\/>)+$/, name);
  }
  for (const name of GLYPH_NAMES) {
    assert.doesNotMatch(GLYPHS[name]!, /script|on[a-z]+=|href|xlink|javascript:/i, `unsafe attribute in ${name}`);
  }
  for (const key of Object.keys(GLYPH_ALIASES)) {
    assert.ok(GLYPHS[key], `alias key ${key} must exist in GLYPHS`);
  }

  assert.deepEqual(matchGlyphs(''), GLYPH_NAMES);
  assert.deepEqual(matchGlyphs('   '), GLYPH_NAMES);
  assert.deepEqual(matchGlyphs('paint'), ['paintbrush']);
  assert.deepEqual(matchGlyphs('BRUSH'), ['paintbrush']);
  assert.ok(matchGlyphs('settings').includes('gear'));
  assert.ok(matchGlyphs('unifi').includes('wifi'));
  assert.ok(matchGlyphs('network').includes('wifi'));
  assert.ok(matchGlyphs('ai').includes('sparkle'));
  assert.ok(matchGlyphs('solar').includes('sun'));
  assert.ok(matchGlyphs('billing').includes('card'));
  assert.ok(matchGlyphs('check').includes('clipboard'));
  assert.deepEqual(matchGlyphs('xyzzy-no-match'), []);

  assert.equal(graphemeCount(''), 0);
  assert.equal(graphemeCount('HQ'), 2);
  assert.equal(graphemeCount('🎨'), 1);
  assert.equal(graphemeCount('👩‍💻👨‍👩‍👧'), 2);
  assert.equal(graphemeCount('paint'), 5);
});
