// Theme resolution, shell.css token parity with THEMES, and the chrome-only invariant.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { THEMES, THEME_NAMES, resolveTheme, type ThemeName } from '../../src/core/theme.ts';

const root = path.join(import.meta.dirname, '..', '..');

function extractThemeBlock(css: string, theme: ThemeName): string {
  const re = new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([^}]+)\\}`);
  const m = re.exec(css);
  assert.ok(m, `missing :root[data-theme="${theme}"] block in src/shell/shell.css`);
  return m[1]!;
}

function cssProp(block: string, prop: string): string {
  const re = new RegExp(`(?:^|[;\\s])${prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+);`);
  const m = re.exec(block);
  assert.ok(m, `missing ${prop} in CSS block`);
  return m[1]!.trim().toLowerCase();
}

test('resolveTheme maps System to Slate in dark mode and Paper in light mode, and respects manual picks', () => {
  assert.equal(resolveTheme('system', true), 'slate');
  assert.equal(resolveTheme('system', false), 'paper');
  assert.equal(resolveTheme(undefined, true), 'slate');
  assert.equal(resolveTheme(undefined, false), 'paper');
  for (const manual of THEME_NAMES) {
    assert.equal(resolveTheme(manual, true), manual);
    assert.equal(resolveTheme(manual, false), manual);
  }
});

test('shell.css declares every theme token matching core/theme.ts THEMES', () => {
  const css = fs.readFileSync(path.join(root, 'src', 'shell', 'shell.css'), 'utf8');
  // First-paint fallback equals Slate.
  assert.match(css, /:root:not\(\[data-theme\]\),\s*:root\[data-theme="slate"\]/);
  for (const name of THEME_NAMES) {
    const block = extractThemeBlock(css, name);
    const want = THEMES[name];
    assert.equal(cssProp(block, 'color-scheme'), want.scheme, `${name} color-scheme`);
    assert.equal(cssProp(block, '--chrome'), want.chrome, `${name} --chrome`);
    assert.equal(cssProp(block, '--rail'), want.rail, `${name} --rail`);
    assert.equal(cssProp(block, '--web'), want.web, `${name} --web`);
    assert.equal(cssProp(block, '--fg'), want.fg, `${name} --fg`);
    assert.equal(cssProp(block, '--muted'), want.muted, `${name} --muted`);
  }
});

test('production main process never sets nativeTheme.themeSource (chrome-only invariant)', () => {
  const mainSrc = fs.readFileSync(path.join(root, 'src', 'main', 'main.ts'), 'utf8');
  const noComments = mainSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.equal(/\bthemeSource\b/.test(noComments), false, 'main.ts must never touch nativeTheme.themeSource');
});
