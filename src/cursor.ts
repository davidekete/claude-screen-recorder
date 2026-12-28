// Human-like pointer motion between marks, planned ahead so every render (and the editor preview) moves
// the same way. How a hand moves a mouse:
//  - Speed follows a minimum-jerk profile: from rest, speeds up, slows down, stops. No kick at either end.
//  - Duration grows with distance the way Fitts's law says: long moves take longer, but not proportionally.
//  - The path is a gentle arc, not a ruler line, because the hand pivots at the wrist.
//  - Long moves overshoot the target a hair and correct back, the way people land on a button.
//  - The pointer arrives and settles just before the button goes down.
// Positions are recording pixels; `pointScale` converts to screen points.

import { pressStrokes, type CursorShape, type PositionedMark } from "./zooms.js";

type Pt = { x: number; y: number };

export const MOTION = {
  settleMs: 120,       // the pointer has landed this long before the button goes down
  releaseMs: 80,       // and stays this long after the button comes back up before setting off
  fittsAMs: 220,       // duration = a + b·log2(1 + distance / target), in ms
  fittsBMs: 130,
  targetPt: 18,        // typical button size in points, for Fitts's law
  minMoveMs: 120,
  maxMoveMs: 1400,
  arc: { base: 0.035, sideways: 0.065, maxPt: 70 },  // bulge as a share of the distance
  overshoot: { fromPt: 120, share: 0.018, maxPt: 5, correction: 0.14 },
};

// A resting hand isn't perfectly still: the pointer wanders a few points, slowly, while nothing happens.
// It eases in once the pointer has settled and back out before the next move or press, so every click
// still lands exactly on its mark. Smooth and repeatable (sums of slow sines), so preview and export agree.
// Times are output ms (see idleDrift).
export const DRIFT = {
  amplitudePt: 3,      // furthest it strays from where it rests
  afterMs: 400,        // it starts this long after the pointer comes to rest
  easeInMs: 900,
  beforeMs: 120,       // and is back in place this long before the next move or press
  easeOutMs: 450,
};
const DRIFT_WAVES = {
  x: [[0.11, 0.55, 0.3], [0.23, 0.3, 2.1], [0.41, 0.15, 4.4]],  // [Hz, weight, phase]
  y: [[0.13, 0.55, 1.7], [0.19, 0.3, 5.2], [0.37, 0.15, 0.6]],
} as const;
const wave = (parts: readonly (readonly number[])[], t: number) =>
  parts.reduce((sum, [hz, w, phase]) => sum + w * Math.sin((2 * Math.PI * hz * t) / 1000 + phase), 0);
const smooth = (x: number) => { const c = clamp(x, 0, 1); return c * c * (3 - 2 * c); };

/** The resting hand's drift at output time `out`, in screen points. `busy` (output ms, sorted) is when the pointer
 *  must stay on its path. Worked out in output time so it carries on smoothly across cuts and keeps its slow
 *  pace inside sped-up clips. */
export function idleDrift(out: number, busy: [number, number][]): Pt {
  let since = Infinity, until = Infinity;
  for (const [a, b] of busy) {
    if (out >= a && out <= b) return { x: 0, y: 0 };
    if (b < out) since = Math.min(since, out - b);
    else if (a > out) { until = a - out; break; }
  }
  const r = DRIFT.amplitudePt * smooth((since - DRIFT.afterMs) / DRIFT.easeInMs) * smooth((until - DRIFT.beforeMs) / DRIFT.easeOutMs);
  return r > 0 ? { x: r * wave(DRIFT_WAVES.x, out), y: r * wave(DRIFT_WAVES.y, out) } : { x: 0, y: 0 };
}

// The pointer changes shape as it crosses onto or off its target: these shares of a move are spent over each.
const SHAPE = { leaves: 0.12, arrives: 0.88 };

/** Pace multiplies move durations; null jumps straight to each mark (no movement). */
export type Pace = number | null;

type Move = { start: number; end: number; from: Pt; to: Pt; bulge: Pt; over: Pt | null; split: number; shapes: [CursorShape, CursorShape] };

const minJerk = (x: number) => x * x * x * (10 + x * (-15 + 6 * x));
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** When the pointer must be in place for a mark, and when it is free to leave it. */
function arriveBy(m: PositionedMark) {
  const strokes = pressStrokes(m);
  return strokes.length ? strokes[0][0] - MOTION.settleMs : m.t;
}
function freeAfter(m: PositionedMark) {
  const strokes = pressStrokes(m);
  return strokes.length ? strokes[strokes.length - 1][1] + MOTION.releaseMs : m.t;
}

export class CursorPath {
  readonly moves: Move[] = [];
  private readonly rest: Pt;
  private readonly setOffByMark = new Map<PositionedMark, number>();
  private readonly busy: [number, number][] = [];   // moves and presses, when the pointer must not drift

  constructor(private marks: PositionedMark[], private pointScale: number, private pace: Pace) {
    this.rest = marks.length ? { x: marks[0].x, y: marks[0].y } : { x: 0, y: 0 };
    let earliest = -Infinity;
    for (let i = 1; i < marks.length; i++) {
      const prev = marks[i - 1], m = marks[i];
      earliest = Math.max(earliest, freeAfter(prev));
      const from = { x: prev.x, y: prev.y }, to = { x: m.x, y: m.y };
      const shapes: [CursorShape, CursorShape] = [prev.cursor ?? "arrow", m.cursor ?? "arrow"];
      const dx = to.x - from.x, dy = to.y - from.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.5) continue;
      const arrive = arriveBy(m);
      if (pace === null) {
        const at = Math.max(earliest, arrive);
        this.moves.push({ start: at, end: at, from, to, bulge: { x: 0, y: 0 }, over: null, split: 1, shapes });
        this.setOffByMark.set(m, at);
        earliest = at;
        continue;
      }
      const distPt = dist / pointScale;
      let duration = pace * (MOTION.fittsAMs + MOTION.fittsBMs * Math.log2(1 + distPt / MOTION.targetPt));
      duration = clamp(duration, MOTION.minMoveMs, MOTION.maxMoveMs * Math.max(1, pace));
      let start = arrive - duration;
      if (start < earliest) {
        // Not enough time between actions: leave as soon as possible and hurry, but never take less than minMoveMs.
        start = earliest;
        duration = Math.max(MOTION.minMoveMs, arrive - start);
      }
      const ux = dx / dist, uy = dy / dist;
      // Bulge: upward for sideways moves (the wrist pivots below the hand), to the right for vertical ones.
      let nx = -uy, ny = ux;
      if (Math.abs(uy) < 0.85 ? ny > 0 : nx < 0) { nx = -nx; ny = -ny; }
      const bow = Math.min(dist * (MOTION.arc.base + MOTION.arc.sideways * Math.abs(ux)), MOTION.arc.maxPt * pointScale);
      const tiny = distPt < 3;
      const os = !tiny && distPt > MOTION.overshoot.fromPt
        ? Math.min(dist * MOTION.overshoot.share, MOTION.overshoot.maxPt * pointScale) : 0;
      this.moves.push({
        start, end: start + duration, from, to,
        bulge: tiny ? { x: 0, y: 0 } : { x: nx * bow, y: ny * bow },
        over: os > 0 ? { x: ux * os, y: uy * os } : null,
        split: os > 0 ? 1 - MOTION.overshoot.correction : 1,
        shapes,
      });
      this.setOffByMark.set(m, start);
      earliest = start + duration;
    }
    for (const mv of this.moves) this.busy.push([mv.start, mv.end]);
    for (const m of marks) for (const [down, up] of pressStrokes(m)) this.busy.push([down - MOTION.settleMs, up + MOTION.releaseMs]);
    this.busy.sort((a, b) => a[0] - b[0]);
  }

  /** When the pointer must stay on its path (moving, or around a press), in source ms, sorted. Null for Jump,
   *  which has no hand to drift. */
  busyTimes(): [number, number][] | null {
    return this.pace === null ? null : this.busy;
  }

  /** Where the pointer tip is at source time t (before idle drift, which motion.ts adds in output time). */
  at(t: number): Pt {
    let pos = this.rest;
    for (const mv of this.moves) {
      if (t < mv.start) return pos;
      if (t < mv.end) return this.during(mv, (t - mv.start) / (mv.end - mv.start));
      pos = mv.to;
    }
    return pos;
  }

  /** What the pointer looks like at source time t. */
  shapeAt(t: number): CursorShape {
    for (const mv of this.moves) {
      if (t < mv.start || t >= mv.end) continue;
      const tau = (t - mv.start) / (mv.end - mv.start);
      return tau < SHAPE.leaves ? mv.shapes[0] : tau >= SHAPE.arrives ? mv.shapes[1] : "arrow";
    }
    // At rest: the shape for the last mark the pointer has reached.
    let shape = this.marks[0]?.cursor ?? "arrow";
    for (const m of this.marks) {
      const reached = this.moves.find(mv => mv.start === this.setOffByMark.get(m))?.end ?? arriveBy(m);
      if (reached <= t) shape = m.cursor ?? "arrow";
    }
    return shape;
  }

  /** Velocity in screen points per second at source time t. */
  velocity(t: number): Pt {
    const a = this.at(t - 4), b = this.at(t + 4);
    return { x: ((b.x - a.x) / this.pointScale) * 125, y: ((b.y - a.y) / this.pointScale) * 125 };
  }

  /** When the pointer sets off towards a mark, if it has to move to reach it. */
  setOff(m: PositionedMark): number | undefined {
    return this.setOffByMark.get(m);
  }

  private during(mv: Move, tau: number): Pt {
    const end = mv.over ? { x: mv.to.x + mv.over.x, y: mv.to.y + mv.over.y } : mv.to;
    if (tau < mv.split) {
      const s = minJerk(tau / mv.split), arc = 4 * s * (1 - s);
      return {
        x: mv.from.x + (end.x - mv.from.x) * s + mv.bulge.x * arc,
        y: mv.from.y + (end.y - mv.from.y) * s + mv.bulge.y * arc,
      };
    }
    const s = minJerk((tau - mv.split) / (1 - mv.split));   // the small correction back onto the target
    return { x: end.x + (mv.to.x - end.x) * s, y: end.y + (mv.to.y - end.y) * s };
  }
}

/** Screen Studio-style lean while moving: the pointer tilts with its sideways speed, as if chasing the mouse. */
// Soft limit: the lean grows with speed and eases towards maxDeg instead of hitting a wall, so even a
// long fast move keeps reacting to its speed (about 6° for a medium move, near 12° only at full tilt).
export const TILT = { degPerPtPerSec: 0.0065, maxDeg: 12 };
export function tiltFor(vxPtPerSec: number) {
  return TILT.maxDeg * Math.tanh((vxPtPerSec * TILT.degPerPtPerSec) / TILT.maxDeg);
}

