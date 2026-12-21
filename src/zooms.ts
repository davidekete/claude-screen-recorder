// Zoom planning: turn marks into zoom ranges, and work out where the camera and cursor should be at any time.
// Times are milliseconds from the first frame; positions are pixels in the recorded video.

export type MarkKind = "click" | "double-click" | "right-click" | "type" | "scroll" | "move" | "other";
export type Mark = { t: number; label: string; kind?: MarkKind; x?: number; y?: number };
export type PositionedMark = Mark & { x: number; y: number };

export type ZoomRange = {
  id?: string;
  start: number;
  end: number;
  zoom: number;                       // 1 = no zoom, 2 = twice as close
  mode: "auto" | "manual";            // auto follows the marks; manual holds `target`
  target?: { x: number; y: number };  // manual mode, 0..1 of the video
  snap: number;                       // 0..0.45: near an edge, lock the view to that edge
  instant: boolean;                   // cut instead of animating in and out
  disabled: boolean;
};
export type ZoomPlan = { version: 1; video: { width: number; height: number }; zooms: ZoomRange[] };

export const ZOOM = {
  level: 2,
  leadMs: 300,          // start zooming in just before the action
  holdMs: 2500,         // stay zoomed after it
  mergeGapMs: 2500,     // actions closer than this share one zoom, so the camera doesn't pump
  ignoreLastMs: 1000,   // no new zoom in the final second
  endMarginMs: 800,     // always zoomed out again by the end
  minMs: 1000,
  snap: 0.25,
  clusterWidth: 0.5,    // a camera "stop" may cover this share of the zoomed view...
  clusterHeight: 0.7,   // ...before the camera pans to the next group of actions
  instantWindowMs: 100,
  panLeadMs: 650,       // start panning to the next group as the cursor sets off (see CURSOR.anticipateMs)
};
// pressScale: pointer size while the button is down. holdMs: how long the button stays down per press.
// doubleGapMs: time between the two presses of a double-click.
// anticipateMs: the pointer sets off for an action this early, so it has landed and stopped before the
// button goes down, like a hand would.
export const CURSOR = { anticipateMs: 650, pressScale: 0.82, holdMs: 100, doubleGapMs: 90 };

const ANCHOR_KINDS: ReadonlySet<MarkKind> = new Set(["click", "double-click", "right-click", "type"]);
export const CLICK_KINDS: ReadonlySet<MarkKind | undefined> = new Set(["click", "double-click", "right-click", undefined]);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function positioned(marks: Mark[]): PositionedMark[] {
  return marks
    .filter((m): m is PositionedMark => Number.isFinite(m.x) && Number.isFinite(m.y))
    .sort((a, b) => a.t - b.t);
}

/** One zoom per burst of clicks or typing, merged when they are close in time. */
export function planZooms(marks: Mark[], durationMs: number, zoom = ZOOM.level): ZoomRange[] {
  const windows = positioned(marks)
    .filter(m => ANCHOR_KINDS.has(m.kind ?? "click") && m.t < durationMs - ZOOM.ignoreLastMs)
    .map(m => [Math.max(m.t - ZOOM.leadMs, 0), Math.min(m.t + ZOOM.holdMs, durationMs - ZOOM.endMarginMs)] as [number, number])
    .filter(([s, e]) => e > s);

  const merged: [number, number][] = [];
  for (const w of windows) {
    const last = merged.at(-1);
    if (last && w[0] <= last[1] + ZOOM.mergeGapMs) last[1] = Math.max(last[1], w[1]);
    else merged.push([w[0], w[1]]);
  }
  return merged
    .filter(([s, e]) => e - s >= ZOOM.minMs)
    .map(([start, end]) => ({
      id: Math.random().toString(36).slice(2, 10),
      start: Math.round(start), end: Math.round(end), zoom, mode: "auto", snap: ZOOM.snap, instant: false, disabled: false,
    }));
}

export function findZoom(zooms: ZoomRange[], t: number): ZoomRange | null {
  return zooms.find(z => !z.disabled && z.zoom > 1 && t >= z.start && t <= z.end) ?? null;
}

// lead: how long before t0 the camera starts panning to this group (when the pointer sets off for it).
type Cluster = { t0: number; lead: number; minX: number; maxX: number; minY: number; maxY: number };
export type SetOff = (m: PositionedMark) => number | undefined;

/** Group a zoom's actions into stops that each fit inside the zoomed view. */
function clustersFor(zoom: ZoomRange, marks: PositionedMark[], width: number, height: number, setOff?: SetOff): Cluster[] {
  // Only clicks and typing steer the camera; moves and scrolls just move the pointer.
  const inside = marks.filter(m => m.t >= zoom.start && m.t <= zoom.end && ANCHOR_KINDS.has(m.kind ?? "click"));
  // A zoom with no actions inside (edited by hand) aims at the last known position before it.
  const points = inside.length ? inside : marks.filter(m => m.t <= zoom.start).slice(-1);
  const maxW = (width / zoom.zoom) * ZOOM.clusterWidth;
  const maxH = (height / zoom.zoom) * ZOOM.clusterHeight;
  const clusters: Cluster[] = [];
  for (const m of points) {
    const c = clusters.at(-1);
    if (c && Math.max(c.maxX, m.x) - Math.min(c.minX, m.x) <= maxW && Math.max(c.maxY, m.y) - Math.min(c.minY, m.y) <= maxH) {
      c.minX = Math.min(c.minX, m.x); c.maxX = Math.max(c.maxX, m.x);
      c.minY = Math.min(c.minY, m.y); c.maxY = Math.max(c.maxY, m.y);
    } else {
      const off = setOff?.(m);
      const lead = off === undefined ? ZOOM.panLeadMs : clamp(m.t - off, 0, 2500);
      clusters.push({ t0: m.t, lead, minX: m.x, maxX: m.x, minY: m.y, maxY: m.y });
    }
  }
  return clusters;
}

/** What the camera looks at during a zoom: the zoom range and a point in video pixels. */
export type CameraFocus = { zoom: ZoomRange; x: number; y: number };

/**
 * Pan (0..1) for a point at `c` (0..1 of the frame): 0 puts the view against the left/top edge, 1 the right/bottom.
 * [r, 1-r] is remapped to [0, 1], so points near an edge put the view flush against it instead of past it.
 * At r = 1/(2·zoom) the point sits dead centre; larger r locks to edges sooner. Up to 1/zoom it stays in view.
 */
export function panFromPoint(c: number, zoom: number, snap: number): number {
  const r = clamp(snap, 0, Math.min(0.45, 1 / zoom));
  return clamp((c - r) / (1 - 2 * r), 0, 1);
}

export class CameraPlanner {
  private clusterCache = new Map<ZoomRange, Cluster[]>();
  private marks: PositionedMark[];

  constructor(private zooms: ZoomRange[], marks: Mark[], private width: number, private height: number, private setOff?: SetOff) {
    this.marks = positioned(marks);
  }

  zoomAt(t: number) {
    return findZoom(this.zooms, t);
  }

  /** Null outside a zoom: the camera returns to 1× and keeps its last pan. */
  focusAt(t: number): CameraFocus | null {
    const zoom = this.zoomAt(t);
    if (!zoom) return null;
    if (zoom.mode === "manual") {
      return { zoom, x: (zoom.target?.x ?? 0.5) * this.width, y: (zoom.target?.y ?? 0.5) * this.height };
    }
    let clusters = this.clusterCache.get(zoom);
    if (!clusters) this.clusterCache.set(zoom, (clusters = clustersFor(zoom, this.marks, this.width, this.height, this.setOff)));
    let c = clusters[0];
    for (let i = clusters.length - 1; i >= 0; i--) {
      if (clusters[i].t0 - clusters[i].lead <= t) { c = clusters[i]; break; }
    }
    return c ? { zoom, x: (c.minX + c.maxX) / 2, y: (c.minY + c.maxY) / 2 } : { zoom, x: this.width / 2, y: this.height / 2 };
  }

  /** True near the edges of a zoom marked instant, so the springs cut instead of easing. */
  isCutAt(t: number): boolean {
    return this.zooms.some(z => !z.disabled && z.instant &&
      (Math.abs(t - z.start) <= ZOOM.instantWindowMs || Math.abs(t - z.end) <= ZOOM.instantWindowMs));
  }
}

/** Where the drawn cursor heads at time t: towards an action about to happen, else where the last one was. */
export function cursorTargetAt(marks: PositionedMark[], t: number): { x: number; y: number } | null {
  if (!marks.length) return null;
  const next = marks.find(m => m.t >= t);
  if (next && next.t - t <= CURSOR.anticipateMs) return next;
  for (let i = marks.length - 1; i >= 0; i--) {
    if (marks[i].t <= t) return marks[i];
  }
  return marks[0];
}

/** Cursor scale: briefly smaller around a click, like a button press. */
/** When the mouse button is down for an action, as [down, up] ms. Like a real mouse: a click registers
 *  as the button comes back up, so the press ends at the mark; a right-click opens its menu as the button
 *  goes down, so the press starts there; a double-click is two quick presses, the second ending at the mark. */
export function pressStrokes(m: Mark): [number, number][] {
  if (!CLICK_KINDS.has(m.kind)) return [];
  const { holdMs, doubleGapMs } = CURSOR;
  if (m.kind === "right-click") return [[m.t - 10, m.t + holdMs - 10]];
  const last: [number, number] = [m.t - holdMs + 10, m.t + 10];
  if (m.kind !== "double-click") return [last];
  const firstUp = last[0] - doubleGapMs;
  return [[firstUp - holdMs, firstUp], last];
}

export function isPressedAt(marks: PositionedMark[], t: number): boolean {
  return marks.some(m => pressStrokes(m).some(([down, up]) => t >= down && t <= up));
}

/** Pointer scale for a press: CURSOR.pressScale while the button is down, else 1. */
export function pressTargetAt(marks: PositionedMark[], t: number): number {
  return isPressedAt(marks, t) ? CURSOR.pressScale : 1;
}

/** Check a zooms.json someone may have edited by hand. */
export function readPlan(json: unknown): ZoomPlan {
  const p = json as ZoomPlan;
  if (!p || !Array.isArray(p.zooms)) throw new Error("zooms.json has no `zooms` array.");
  p.zooms.forEach((z, i) => {
    const where = `zooms[${i}]`;
    if (!(Number.isFinite(z.start) && Number.isFinite(z.end) && z.end > z.start)) throw new Error(`${where}: needs start < end (ms).`);
    if (!(Number.isFinite(z.zoom) && z.zoom >= 1 && z.zoom <= 6)) throw new Error(`${where}: zoom must be between 1 and 6.`);
    z.mode = z.mode === "manual" ? "manual" : "auto";
    z.snap = Number.isFinite(z.snap) ? clamp(z.snap, 0, 0.45) : ZOOM.snap;
    z.instant = !!z.instant;
    z.disabled = !!z.disabled;
  });
  p.zooms.sort((a, b) => a.start - b.start);
  for (let i = 1; i < p.zooms.length; i++) {
    if (p.zooms[i].start < p.zooms[i - 1].end) throw new Error(`zooms[${i}] overlaps the zoom before it.`);
  }
  return p;
}
