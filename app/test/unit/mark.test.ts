import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateMark } from '../../src/core/mark.ts';

test('the template mark for menus: two squares, one behind the other, on a clear ground', () => {
  for (const size of [16, 32]) {
    const m = templateMark(size);
    const at = (fx: number, fy: number): number => m[Math.floor(fy * size) * size + Math.floor(fx * size)]!;
    assert.equal(m.length, size * size);
    const drawn = m.filter((a) => a > 128).length / m.length;
    assert.ok(drawn > 0.12 && drawn < 0.4, `${size}: ${drawn.toFixed(2)} of it is drawn`);
    // The corners of the picture are clear, and so is the inside of the square in front.
    for (const [x, y] of [[0.02, 0.02], [0.98, 0.02], [0.02, 0.98], [0.98, 0.98], [0.6, 0.6]] as const) assert.ok(at(x, y) < 40, `${size}: ${x},${y} is ${at(x, y)}`);
    // Walking in from the left at mid-height, and down from the top at mid-width, crosses the
    // line of the square in front. Higher up and further left is the line of the one behind.
    const strongest = (points: (readonly [number, number])[]): number => Math.max(...points.map(([x, y]) => at(x, y)));
    const span = (from: number, to: number): number[] => Array.from({ length: 12 }, (_, i) => from + ((to - from) * i) / 11);
    assert.ok(strongest(span(0.25, 0.45).map((x) => [x, 0.62] as const)) > 140 && strongest(span(0.25, 0.45).map((y) => [0.62, y] as const)) > 140, `${size}: the square in front`);
    assert.ok(strongest(span(0.04, 0.22).map((y) => [0.36, y] as const)) > 140 && strongest(span(0.04, 0.22).map((x) => [x, 0.36] as const)) > 140, `${size}: the square behind`);
  }
});
