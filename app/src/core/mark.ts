// The template mark as a small picture, for places that can't draw the shell's own icon: a
// native menu. Two squares, one behind the other: "the same thing in more than one place". It is
// the same drawing as the mark beside a template group's name on the app bar.
//
// Pure: it gives back how solid each dot is, and the caller makes a picture of it.

// Distance from a point to the edge of a rounded square (negative inside).
function toEdge(x: number, y: number, cx: number, cy: number, half: number, radius: number): number {
  const qx = Math.abs(x - cx) - (half - radius);
  const qy = Math.abs(y - cy) - (half - radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

// A size × size grid, one number from 0 (clear) to 255 (solid) for each dot, row by row.
export function templateMark(size: number): Uint8Array {
  const out = new Uint8Array(size * size);
  const u = size / 32; // drawn on a 32-dot grid and scaled
  const line = 2.6 * u;
  const half = 8.6 * u;
  const radius = 3.2 * u;
  const front = { x: 19.5 * u, y: 19.5 * u };
  const back = { x: 12.5 * u, y: 12.5 * u };
  const solid = (distance: number): number => Math.max(0, Math.min(1, 0.5 + line / 2 - Math.abs(distance)));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const df = toEdge(px, py, front.x, front.y, half, radius);
      // The square behind shows only where it clears the one in front, with a gap between them.
      const clear = Math.max(0, Math.min(1, df - line / 2 - 1.6 * u));
      const a = Math.max(solid(df), solid(toEdge(px, py, back.x, back.y, half, radius)) * clear);
      out[y * size + x] = Math.round(a * 255);
    }
  }
  return out;
}
