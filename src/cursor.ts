// Human-like pointer motion between marks, planned ahead so every render (and the editor preview) moves
// the same way. How a hand moves a mouse:
//  - Speed follows a minimum-jerk profile: from rest, speeds up, slows down, stops. No kick at either end.
//  - Duration grows with distance the way Fitts's law says: long moves take longer, but not proportionally.
//  - The path is a gentle arc, not a ruler line, because the hand pivots at the wrist.
//  - Long moves overshoot the target a hair and correct back, the way people land on a button.
//  - The pointer arrives and settles just before the button goes down.
// Positions are recording pixels; `pointScale` converts to screen points.

import { pressStrokes, type PositionedMark } from "./zooms.js";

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

/** Pace multiplies move durations; null jumps straight to each mark (no movement). */
export type Pace = number | null;

type Move = { start: number; end: number; from: Pt; to: Pt; bulge: Pt; over: Pt | null; split: number };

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

  constructor(marks: PositionedMark[], private pointScale: number, pace: Pace) {
    this.rest = marks.length ? { x: marks[0].x, y: marks[0].y } : { x: 0, y: 0 };
    let earliest = -Infinity;
    for (let i = 1; i < marks.length; i++) {
      const prev = marks[i - 1], m = marks[i];
      earliest = Math.max(earliest, freeAfter(prev));
      const from = { x: prev.x, y: prev.y }, to = { x: m.x, y: m.y };
      const dx = to.x - from.x, dy = to.y - from.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.5) continue;
      const arrive = arriveBy(m);
      if (pace === null) {
        const at = Math.max(earliest, arrive);
        this.moves.push({ start: at, end: at, from, to, bulge: { x: 0, y: 0 }, over: null, split: 1 });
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
      });
      this.setOffByMark.set(m, start);
      earliest = start + duration;
    }
  }

  /** Where the pointer tip is at source time t. */
  at(t: number): Pt {
    let pos = this.rest;
    for (const mv of this.moves) {
      if (t < mv.start) return pos;
      if (t < mv.end) return this.during(mv, (t - mv.start) / (mv.end - mv.start));
      pos = mv.to;
    }
    return pos;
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
// long fast move keeps reacting to its speed (about 5° for a medium move, near 9° only at full tilt).
export const TILT = { degPerPtPerSec: 0.005, maxDeg: 9 };
export function tiltFor(vxPtPerSec: number) {
  return TILT.maxDeg * Math.tanh((vxPtPerSec * TILT.degPerPtPerSec) / TILT.maxDeg);
}

