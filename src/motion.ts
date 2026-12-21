// The motion track: for every output frame, which source moment it shows and where the camera, cursor,
// click rings and text overlays are. Both the renderer and the browser preview draw from this, so the
// preview moves exactly like the export.
//
// Coordinates are "composition" pixels: the output frame at 1×, with the recording inside its padding.
// The camera shows the rectangle (left, top, W/scale, H/scale) of the composition.

import { Spring, EasedSpring, CAMERA_STYLES, DEFAULT_CAMERA_STYLE, PRESS_DOWN_SPRING, PRESS_UP_SPRING, type SpringConfig } from "./spring.js";
import { CameraPlanner, CURSOR, isPressedAt, panFromPoint, positioned, pressStrokes, type Mark, type ZoomRange } from "./zooms.js";
import { CursorPath, tiltFor, type Pace } from "./cursor.js";
import { TimeMap, contentRect, rgb, type EditProject, type Smoothing } from "./project.js";

export type FrameState = {
  src: number;                                       // source ms shown in this frame
  scale: number;
  left: number;
  top: number;
  // tip position; scale = composition px per point (already shrunk by a press); press = how far the
  // mouse button is down, 0..1, which also tucks the pointer's shadow in (see cursorShadow)
  // angle = degrees clockwise around the tip, the lean while moving (0 at rest)
  cursor: { x: number; y: number; scale: number; press: number; angle: number } | null;
  rings: { x: number; y: number; radius: number; thickness: number; opacity: number }[];
  overlays: { index: number; alpha: number }[];      // index into project.overlays
};
export type Track = { fps: number; frames: FrameState[]; map: TimeMap };

// Pointer "Movement" setting: how long moves take (see cursor.ts). Jump skips the movement.
const PACE: Record<Smoothing, Pace> = { off: null, fast: 0.75, default: 1, slow: 1.3 };
// The lean follows the motion through a soft spring, so it trails a little, like chasing the mouse.
const TILT_SPRING: SpringConfig = { stiffness: 300, damping: 30, mass: 1 };

/** A polygon in points rotated clockwise by `deg` around the tip (0, 0). Shared by renderer and preview. */
export function rotatePolygon(poly: [number, number][], deg: number): [number, number][] {
  if (!deg) return poly;
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return poly.map(([x, y]) => [x * c - y * s, x * s + y * c]);
}

// Look shared by renderer and preview. Arrow pointer in points, tip at (0, 0).
export const ARROW_OUTLINE: [number, number][] = [[0, 0], [0, 17], [4, 13.2], [6.8, 19.6], [9.6, 18.4], [6.9, 12.2], [12.2, 12.2]];
export const ARROW_FILL: [number, number][] = [[1.2, 2.9], [1.2, 14.2], [4.3, 11.2], [7.4, 18.1], [8.2, 17.7], [5.1, 10.9], [9.3, 10.9]];
export const RING_COLOR = "#3b82f6";
export const RING_MS = 450;

/** The pointer's drop shadow in points: it sits closer and darker while the button is down, as if the
 *  pointer is pressed against the screen. Shared by renderer and preview. */
export function cursorShadow(press: number) {
  const p = Math.min(1, Math.max(0, press));
  return { offset: 0.8 - 0.6 * p, opacity: 0.25 + 0.15 * p };
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Soft shadow under the recording: offset and blur in composition pixels. */
export function shadowGeometry(project: EditProject) {
  const H = project.video.height;
  return { offsetY: 0.012 * H, blur: 0.04 * H, opacity: 0.55 * project.background.shadow };
}

/** Signed distance from a point to a rounded rectangle (negative inside). */
export function roundRectDistance(px: number, py: number, x: number, y: number, w: number, h: number, r: number) {
  const qx = Math.abs(px - (x + w / 2)) - (w / 2 - r);
  const qy = Math.abs(py - (y + h / 2)) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Colour (sRGB 0..255) of the background at a point in composition pixels: gradient plus the recording's shadow. */
export function backdropSampler(project: EditProject): (x: number, y: number) => [number, number, number] {
  const { width: W, height: H } = project.video;
  const bg = project.background;
  const content = contentRect(project);
  const shadow = shadowGeometry(project);
  const c0 = rgb(bg.colors[0]), c1 = rgb(bg.colors[1]);
  const a = (bg.angle * Math.PI) / 180, dx = Math.cos(a), dy = Math.sin(a);
  const len = Math.abs(W * dx) + Math.abs(H * dy);
  const radius = Math.min(bg.radius, content.width / 2, content.height / 2);
  return (x, y) => {
    const t = Math.min(1, Math.max(0, ((x - W / 2) * dx + (y - H / 2) * dy) / len + 0.5));
    let r = c0[0] + (c1[0] - c0[0]) * t, g = c0[1] + (c1[1] - c0[1]) * t, b = c0[2] + (c1[2] - c0[2]) * t;
    if (shadow.opacity > 0) {
      const d = roundRectDistance(x, y, content.x, content.y + shadow.offsetY, content.width, content.height, radius);
      const k = Math.min(1, Math.max(0, 1 - d / shadow.blur));
      const dark = shadow.opacity * k * k;
      r *= 1 - dark; g *= 1 - dark; b *= 1 - dark;
    }
    return [r, g, b];
  };
}

/** Output time (ms) span of an overlay after cuts and speed changes. */
export function overlayOutSpan(map: TimeMap, o: { start: number; end: number }) {
  return { start: map.srcToOut(o.start), end: map.srcToOut(o.end) };
}

export function computeTrack(project: EditProject, marksIn: Mark[], fps: number, pointScale: number): Track {
  const { width: W, height: H } = project.video;
  const map = new TimeMap(project.clips);
  const content = contentRect(project);
  const marks = positioned(marksIn);
  const pace = project.cursor.smoothing in PACE ? PACE[project.cursor.smoothing] : 1;  // null (Jump) is meaningful: no `??`
  const path = new CursorPath(marks, pointScale, pace);
  // Pans start as the pointer sets off for the next group, so it never leaves the zoomed view.
  const camera = new CameraPlanner(project.zooms, marks, W, H, m => path.setOff(m));
  const toComp = (x: number, y: number) => ({ x: content.x + x * content.f, y: content.y + y * content.f });

  // Camera: eased springs, so zooms and pans start gently and land softly (see CAMERA_STYLES).
  const cameraStyle = CAMERA_STYLES[project.camera?.style ?? DEFAULT_CAMERA_STYLE] ?? CAMERA_STYLES[DEFAULT_CAMERA_STYLE];
  const scale = new EasedSpring(1, cameraStyle, 0.0005);
  const panX = new EasedSpring(0.5, cameraStyle, 0.2 / W);
  const panY = new EasedSpring(0.5, cameraStyle, 0.2 / H);
  let held = { x: 0.5, y: 0.5 };
  const tilt = new Spring(0, TILT_SPRING, 0.01);
  const press = new Spring(0, PRESS_DOWN_SPRING, 0.001);  // 0 = button up, 1 = down
  const overlaySpans = project.overlays.map(o => overlayOutSpan(map, o));

  const frameMs = 1000 / fps;
  const count = Math.max(1, Math.round((map.duration / 1000) * fps));
  const frames: FrameState[] = new Array(count);
  let prevZoom: ZoomRange | null = null;
  let prevClipIndex = -1;
  let prevSrc = 0;
  for (let n = 0; n < count; n++) {
    const out = n * frameMs;
    const src = map.outToSrc(out);
    const clipIndex = map.clipIndexAtOut(out);
    const clip = project.clips[clipIndex];
    const hardCut = n > 0 && clipIndex !== prevClipIndex &&
      Math.abs(src - prevSrc) > frameMs * Math.max(clip.speed, project.clips[prevClipIndex].speed) * 1.5;

    // Camera: zoom and pan springs. Pan is 0..1 between the edges, so the view never leaves the frame.
    const focus = camera.focusAt(src);
    const curZoom = focus?.zoom ?? null;
    let wantScale = 1;
    if (focus) {
      const p = toComp(focus.x, focus.y);
      held = { x: panFromPoint(p.x / W, focus.zoom.zoom, focus.zoom.snap), y: panFromPoint(p.y / H, focus.zoom.zoom, focus.zoom.snap) };
      wantScale = focus.zoom.zoom;
    }
    const instantTransition = curZoom !== prevZoom && (!!curZoom?.instant || !!prevZoom?.instant);
    if (n === 0 || hardCut || instantTransition) {
      scale.snap(wantScale); panX.snap(held.x); panY.snap(held.y);
    } else {
      scale.step(wantScale, frameMs); panX.step(held.x, frameMs); panY.step(held.y, frameMs);
    }
    prevZoom = curZoom;
    const s = Math.max(1, scale.value);
    const px = clamp(panX.value, 0, 1);
    const py = clamp(panY.value, 0, 1);
    const state: FrameState = {
      src, scale: s, left: px * W * (1 - 1 / s), top: py * H * (1 - 1 / s),
      cursor: null, rings: [], overlays: [],
    };

    // Cursor: always simulated so it stays continuous, drawn only where it's visible.
    if (marks.length) {
      // The path is planned ahead from the marks, so across a cut the pointer is simply where it should be.
      const { x, y } = path.at(src);
      const pressAim = isPressedAt(marks, src) ? 1 : 0;
      const tiltAim = project.cursor.tilt && pace !== null ? tiltFor(path.velocity(src).x) : 0;
      let k: number, angle: number;
      if (hardCut) {
        press.snap(pressAim); tilt.snap(tiltAim);
        k = press.value; angle = tilt.value;
      } else {
        press.config = pressAim === 1 ? PRESS_DOWN_SPRING : PRESS_UP_SPRING;  // by aim, so the release pop below 0 keeps its spring
        k = press.step(pressAim, frameMs);
        angle = tilt.step(tiltAim, frameMs);
      }
      if (project.cursor.visible && !clip.hideCursor) {
        const c = toComp(x, y);
        const squash = 1 - (1 - CURSOR.pressScale) * k;  // k dips below 0 on release: a small pop past full size
        state.cursor = { x: c.x, y: c.y, scale: pointScale * project.cursor.size * content.f * squash, press: clamp(k, 0, 1), angle };
        if (project.cursor.clickRings) {
          // One ring per press, starting as the button goes down.
          for (const m of marks) for (const [down] of pressStrokes(m)) {
            const age = src - down;
            if (age < 0 || age > RING_MS) continue;
            const p = age / RING_MS;
            const unit = pointScale * content.f;
            const pos = toComp(m.x, m.y);
            state.rings.push({ x: pos.x, y: pos.y, radius: (5 + 20 * (1 - (1 - p) ** 3)) * unit, thickness: 1.6 * unit, opacity: 0.55 * (1 - p) });
          }
        }
      }
    }

    // Text overlays fade in and out over their output span.
    project.overlays.forEach((o, index) => {
      const span = overlaySpans[index];
      if (span.end <= span.start || out < span.start || out > span.end) return;
      const fade = o.fadeMs > 0 ? Math.min(1, (out - span.start) / o.fadeMs, (span.end - out) / o.fadeMs) : 1;
      if (fade > 0) state.overlays.push({ index, alpha: fade });
    });

    prevClipIndex = clipIndex;
    prevSrc = src;
    frames[n] = state;
  }
  return { fps, frames, map };
}
