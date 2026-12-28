// The motion track: for every output frame, which source moment it shows and where the camera, cursor,
// click rings and text overlays are. Both the renderer and the browser preview draw from this, so the
// preview moves exactly like the export.
//
// Coordinates are "composition" pixels: the output frame at 1×, with the recording inside its padding.
// The camera shows the rectangle (left, top, W/scale, H/scale) of the composition.

import { Spring, EasedSpring, CAMERA_STYLES, DEFAULT_CAMERA_STYLE, PRESS_DOWN_SPRING, PRESS_UP_SPRING, settleMs, type SpringConfig } from "./spring.js";
import { CameraPlanner, CURSOR, isPressedAt, panFromPoint, positioned, pressStrokes, type CursorShape, type Mark, type ZoomRange } from "./zooms.js";
import { CursorPath, idleDrift, tiltFor, type Pace } from "./cursor.js";
import { TimeMap, contentRect, rgb, type EditProject, type Smoothing } from "./project.js";

export type FrameState = {
  src: number;                                       // source ms shown in this frame
  scale: number;
  left: number;
  top: number;
  // tip position; scale = composition px per point (already shrunk by a press); press = how far the
  // mouse button is down, 0..1, which also tucks the pointer's shadow in (see cursorShadow)
  // angle = degrees clockwise around the tip, the lean while moving (0 at rest)
  cursor: { x: number; y: number; scale: number; press: number; angle: number; shape: CursorShape } | null;
  rings: { x: number; y: number; radius: number; thickness: number; opacity: number }[];
  overlays: { index: number; alpha: number }[];      // index into project.overlays
  cut: boolean;                                      // the camera or pointer jumped here instead of moving
};
export type Track = { fps: number; frames: FrameState[]; map: TimeMap };

// Pointer "Movement" setting: how long moves take (see cursor.ts). Jump skips the movement.
const PACE: Record<Smoothing, Pace> = { off: null, fast: 0.75, default: 1, slow: 1.3 };
// The lean follows the motion through a soft spring, so it trails a little, like chasing the mouse.
const TILT_SPRING: SpringConfig = { stiffness: 300, damping: 30, mass: 1 };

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
  // Camera: eased springs, so zooms and pans start gently and land softly (see CAMERA_STYLES).
  const cameraStyle = CAMERA_STYLES[project.camera?.style ?? DEFAULT_CAMERA_STYLE] ?? CAMERA_STYLES[DEFAULT_CAMERA_STYLE];
  // Zooms and pans start early enough to have settled before the click they're for. Worked out in output
  // time, so a sped-up clip still gives the camera its full settle time on screen.
  const settle = settleMs(cameraStyle);
  const preroll = (t: number) => {
    // Not back across a cut: the camera snaps at a cut, so a zoom started before one would jump there.
    let i = map.clipIndexAtSrc(t);
    if (i < 0) return t;
    while (i > 0 && project.clips[i - 1].end === project.clips[i].start) i--;
    return Math.max(project.clips[i].start, map.outToSrc(Math.max(0, map.srcToOut(t) - settle)));
  };
  // Pans start as the pointer sets off for the next group (or earlier, see preroll), so it never leaves the view.
  const camera = new CameraPlanner(project.zooms, marks, W, H, m => path.setOff(m), preroll);
  const toComp = (x: number, y: number) => ({ x: content.x + x * content.f, y: content.y + y * content.f });
  const scale = new EasedSpring(1, cameraStyle, 0.0005);
  const panX = new EasedSpring(0.5, cameraStyle, 0.2 / W);
  const panY = new EasedSpring(0.5, cameraStyle, 0.2 / H);
  let held = { x: 0.5, y: 0.5 };
  const tilt = new Spring(0, TILT_SPRING, 0.01);
  const press = new Spring(0, PRESS_DOWN_SPRING, 0.001);  // 0 = button up, 1 = down
  const overlaySpans = project.overlays.map(o => overlayOutSpan(map, o));
  const busySrc = path.busyTimes();
  const busyOut = busySrc?.map(([a, b]): [number, number] => [map.srcToOut(a), map.srcToOut(b)]).sort((a, b) => a[0] - b[0]);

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
    // At 1x the pan has no effect on the picture, so set it now: the zoom then grows around one fixed point,
    // as Screen Studio's does, instead of sliding sideways while it grows.
    if (scale.value <= 1.0005) { panX.snap(held.x); panY.snap(held.y); }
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
      cursor: null, rings: [], overlays: [], cut: n === 0 || hardCut || instantTransition,
    };

    // Cursor: always simulated so it stays continuous, drawn only where it's visible.
    if (marks.length) {
      // The path is planned ahead from the marks, so across a cut the pointer is simply where it should be.
      const planned = path.at(src), drift = busyOut ? idleDrift(out, busyOut) : { x: 0, y: 0 };
      const x = planned.x + drift.x * pointScale, y = planned.y + drift.y * pointScale;
      const shape = path.shapeAt(src);
      const pressAim = isPressedAt(marks, src) ? 1 : 0;
      const tiltAim = project.cursor.tilt && pace !== null && shape !== "text" ? tiltFor(path.velocity(src).x) : 0;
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
        state.cursor = { x: c.x, y: c.y, scale: pointScale * project.cursor.size * content.f * squash, press: clamp(k, 0, 1), angle, shape };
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

/** One moment inside a frame's exposure: the camera, and where the pointer is. */
export type Exposure = { scale: number; left: number; top: number; cursor: { x: number; y: number } | null };

/**
 * Motion blur, as a camera shutter makes it: the moments to average for frame n. `shutter` is how much of the
 * frame's movement is smeared; 0.5 (a 180 degree shutter) is what Screen Studio exports measure. Few moments for
 * slow moves, many for fast ones, so the smear never breaks up into ghosts. Null when nothing visibly moves.
 * (Spaced in recording pixels even for a smaller export: spacing them in output pixels leaves ghosts of sharp text.)
 */
export function exposures(track: Track, n: number, shutter: number, W: number, H: number): Exposure[] | null {
  const b = track.frames[n], a = track.frames[n - 1];
  if (shutter <= 0 || !a || b.cut) return null;
  const at = (u: number): Exposure => ({
    scale: a.scale * (b.scale / a.scale) ** u,
    left: a.left + (b.left - a.left) * u,
    top: a.top + (b.top - a.top) * u,
    cursor: a.cursor && b.cursor ? { x: a.cursor.x + (b.cursor.x - a.cursor.x) * u, y: a.cursor.y + (b.cursor.y - a.cursor.y) * u } : b.cursor,
  });
  const onScreen = (e: Exposure, x: number, y: number) => [(x - e.left) * e.scale, (y - e.top) * e.scale];
  let travel = 0;
  // How far the corners of the view move, and the pointer.
  for (const [x, y] of [[b.left, b.top], [b.left + W / b.scale, b.top], [b.left, b.top + H / b.scale], [b.left + W / b.scale, b.top + H / b.scale]]) {
    const p = onScreen(a, x, y), q = onScreen(b, x, y);
    travel = Math.max(travel, Math.hypot(p[0] - q[0], p[1] - q[1]));
  }
  if (a.cursor && b.cursor) {
    const p = onScreen(a, a.cursor.x, a.cursor.y), q = onScreen(b, b.cursor.x, b.cursor.y);
    travel = Math.max(travel, Math.hypot(p[0] - q[0], p[1] - q[1]));
  }
  travel *= shutter;
  if (travel < 1) return null;
  const count = clamp(Math.ceil(travel / 5), 3, 32);
  // Centred on the frame, so blurred and sharp frames line up.
  return Array.from({ length: count }, (_, i) => at(1 + shutter * ((i + 0.5) / count - 0.5)));
}
