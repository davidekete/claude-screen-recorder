// The pointers, drawn by us so they stay sharp at any zoom. Shared by the renderer and the editor preview.
// Units are screen points with the hot spot at (0, 0). A shape is painted layer by layer; the polygons in
// one layer are merged, so they may overlap.

import type { CursorShape } from "./zooms.js";

export type Poly = [number, number][];
export type Layer = { white: boolean; polys: Poly[] };

/** Same winding for every polygon, so overlapping ones merge instead of cancelling out. */
function wound(p: Poly): Poly {
  let area = 0;
  p.forEach(([x, y], i) => { const [nx, ny] = p[(i + 1) % p.length]; area += x * ny - nx * y; });
  return area < 0 ? [...p].reverse() : p;
}
/** A line with round ends. */
function capsule(x0: number, y0: number, x1: number, y1: number, r: number): Poly {
  const a = Math.atan2(y1 - y0, x1 - x0), out: Poly = [], n = 9;
  for (let i = 0; i <= n; i++) { const t = a + Math.PI / 2 + (Math.PI * i) / n; out.push([x0 + r * Math.cos(t), y0 + r * Math.sin(t)]); }
  for (let i = 0; i <= n; i++) { const t = a - Math.PI / 2 + (Math.PI * i) / n; out.push([x1 + r * Math.cos(t), y1 + r * Math.sin(t)]); }
  return wound(out);
}
/** A polygon grown by r on every side, with rounded corners. */
const grown = (p: Poly, r: number): Poly[] =>
  [wound(p), ...p.map(([x, y], i) => { const [nx, ny] = p[(i + 1) % p.length]; return capsule(x, y, nx, ny, r); })];

const ARROW_OUTLINE: Poly = [[0, 0], [0, 17], [4, 13.2], [6.8, 19.6], [9.6, 18.4], [6.9, 12.2], [12.2, 12.2]];
const ARROW_FILL: Poly = [[1.2, 2.9], [1.2, 14.2], [4.3, 11.2], [7.4, 18.1], [8.2, 17.7], [5.1, 10.9], [9.3, 10.9]];

// Pointing hand: index finger up, three folded fingers, thumb. The hot spot is the fingertip.
const FINGERS: [number, number, number, number, number][] = [
  [0, 2.1, 0, 12, 1.35], [3.1, 8.2, 3.1, 12, 1.35], [6.1, 8.8, 6.1, 12, 1.3], [8.9, 9.9, 8.9, 13, 1.15],
  [-4.3, 10.9, -0.6, 15.2, 1.3],
];
const PALM: Poly = [[-0.6, 11.5], [9.3, 11.5], [9.3, 14.6], [7.8, 19], [1.3, 19], [-0.6, 15.6]];
const hand = (extra: number): Poly[] =>
  [...FINGERS.map(([a, b, c, d, r]) => capsule(a, b, c, d, r + extra)), ...grown(PALM, 0.75 + extra)];
const KNUCKLES: Poly[] = [1.55, 4.6, 7.5].map(x => capsule(x, 10.2, x, 12.4, 0.35));

const beam = (r: number): Poly[] => [
  capsule(0, -6.6, 0, 6.6, r),
  capsule(0, -6.6, -1.9, -8, r), capsule(0, -6.6, 1.9, -8, r),
  capsule(0, 6.6, -1.9, 8, r), capsule(0, 6.6, 1.9, 8, r),
];

export const SHAPES: Record<CursorShape, Layer[]> = {
  arrow: [{ white: true, polys: [wound(ARROW_OUTLINE)] }, { white: false, polys: [wound(ARROW_FILL)] }],
  hand: [{ white: false, polys: hand(0.95) }, { white: true, polys: hand(0) }, { white: false, polys: KNUCKLES }],
  text: [{ white: true, polys: beam(1.35) }, { white: false, polys: beam(0.6) }],
};

/** Polygons rotated clockwise by `deg` around the hot spot. */
export function rotated(polys: Poly[], deg: number): Poly[] {
  if (!deg) return polys;
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return polys.map(p => p.map(([x, y]) => [x * c - y * s, x * s + y * c]));
}
