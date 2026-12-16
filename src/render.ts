// Renders a recording with zooms and a drawn cursor.
// ffmpeg decodes to raw YUV 4:2:0, each frame is resampled here with bilinear filtering (so slow pans
// move by fractions of a pixel instead of jumping), the cursor is painted on, and ffmpeg encodes the result.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { Spring, CAMERA_SPRING, CURSOR_SPRING, PRESS_SPRING } from "./spring.js";
import { CameraPlanner, cursorTargetAt, positioned, pressTargetAt, type Mark, type ZoomPlan } from "./zooms.js";

export type VideoInfo = { width: number; height: number; fps: number; durationMs: number };

export async function probeVideo(ffmpeg: string, file: string): Promise<VideoInfo> {
  const proc = spawn(ffmpeg, ["-hide_banner", "-i", file], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  await once(proc, "close");
  const video = err.split("\n").find(l => /Stream #.*Video:/.test(l));
  const size = video?.match(/(\d{2,5})x(\d{2,5})/);
  const fps = video?.match(/([\d.]+) fps/) ?? video?.match(/([\d.]+) tbr/);
  const dur = err.match(/Duration: (\d+):(\d+):([\d.]+)/);
  if (!size || !fps || !dur) throw new Error(`Could not read video info from ${file}:\n${err.slice(-1500)}`);
  return {
    width: Math.floor(+size[1] / 2) * 2,
    height: Math.floor(+size[2] / 2) * 2,
    fps: Math.max(1, Math.round(+fps[1])),
    durationMs: ((+dur[1] * 60 + +dur[2]) * 60 + +dur[3]) * 1000,
  };
}

export type RenderOptions = {
  ffmpeg: string;
  input: string;
  output: string;
  marks: Mark[];          // positions in video pixels
  plan: ZoomPlan;
  pointScale: number;     // video pixels per screen point (2 on Retina); sizes the cursor
  cursor: boolean;
  cursorSize: number;     // 1 = system size
  clickRing: boolean;
  bitrate?: string;
  onProgress?: (frame: number, total: number) => void;
};

export async function renderEdit(o: RenderOptions): Promise<{ frames: number; video: VideoInfo }> {
  const video = await probeVideo(o.ffmpeg, o.input);
  const { width: W, height: H, fps } = video;
  const frameMs = 1000 / fps;
  const total = Math.max(1, Math.round((video.durationMs / 1000) * fps));
  const ySize = W * H, cSize = (W / 2) * (H / 2), frameSize = ySize + 2 * cSize;

  const camera = new CameraPlanner(o.plan.zooms, o.marks, W, H);
  const marks = positioned(o.marks);
  const scale = new Spring(1, CAMERA_SPRING, 0.0005);
  const panX = new Spring(0.5, CAMERA_SPRING, 0.2 / W);
  const panY = new Spring(0.5, CAMERA_SPRING, 0.2 / H);
  let heldPan = { x: 0.5, y: 0.5 };
  const start = cursorTargetAt(marks, 0);
  const curX = new Spring(start?.x ?? W / 2, CURSOR_SPRING, 0.05);
  const curY = new Spring(start?.y ?? H / 2, CURSOR_SPRING, 0.05);
  const press = new Spring(1, PRESS_SPRING, 0.001);

  const dec = spawn(o.ffmpeg, [
    "-v", "error", "-i", o.input, "-map", "0:v:0", "-an",
    "-vf", "crop=trunc(iw/2)*2:trunc(ih/2)*2", "-fps_mode", "cfr", "-r", String(fps),
    "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const enc = spawn(o.ffmpeg, [
    "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${W}x${H}`, "-r", String(fps), "-i", "pipe:0",
    "-c:v", "h264_videotoolbox", "-b:v", o.bitrate ?? "16M", "-pix_fmt", "yuv420p", "-movflags", "+faststart", o.output,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  const logs = { dec: "", enc: "" };
  dec.stderr!.on("data", (d: Buffer) => (logs.dec = (logs.dec + d).slice(-4000)));
  enc.stderr!.on("data", (d: Buffer) => (logs.enc = (logs.enc + d).slice(-4000)));
  const encClosed = exitCode(enc);
  const decClosed = exitCode(dec);
  enc.stdin!.on("error", () => {}); // a dead encoder is reported through its exit code below

  const renderFrame = (src: Buffer, n: number): Buffer => {
    const t = n * frameMs;
    const target = camera.targetAt(t);
    if (target) heldPan = { x: target.panX, y: target.panY };
    const want = { s: target?.scale ?? 1, x: heldPan.x, y: heldPan.y };
    if (camera.isCutAt(t)) {
      scale.snap(want.s); panX.snap(want.x); panY.snap(want.y);
    } else {
      scale.step(want.s, frameMs); panX.step(want.x, frameMs); panY.step(want.y, frameMs);
    }
    const s = Math.max(1, scale.value);
    const left = panX.value * W * (1 - 1 / s);
    const top = panY.value * H * (1 - 1 / s);

    let out: Buffer;
    if (s < 1.0005) {
      out = Buffer.from(src);
    } else {
      out = Buffer.allocUnsafe(frameSize);
      resample(src, 0, W, H, out, 0, W, H, left, top, 1 / s);
      resample(src, ySize, W / 2, H / 2, out, ySize, W / 2, H / 2, left / 2, top / 2, 1 / s);
      resample(src, ySize + cSize, W / 2, H / 2, out, ySize + cSize, W / 2, H / 2, left / 2, top / 2, 1 / s);
    }

    if (o.cursor && marks.length) {
      const toOut = (x: number, y: number) => ({ x: (x - left) * s, y: (y - top) * s });
      if (o.clickRing) {
        for (const m of marks) {
          const age = t - m.t;
          if (age < 0 || age > RING_MS || m.kind === "move" || m.kind === "scroll" || m.kind === "type") continue;
          const p = age / RING_MS;
          const c = toOut(m.x, m.y);
          const unit = o.pointScale * s;
          paintRing(out, W, H, c.x, c.y, (5 + 20 * (1 - (1 - p) ** 3)) * unit, 1.6 * unit, 0.55 * (1 - p));
        }
      }
      const aim = cursorTargetAt(marks, t)!;
      const pos = toOut(curX.step(aim.x, frameMs), curY.step(aim.y, frameMs));
      const k = o.pointScale * o.cursorSize * s * press.step(pressTargetAt(marks, t), frameMs);
      paintCursor(out, W, H, pos.x, pos.y, k);
    }
    return out;
  };

  let n = 0;
  let frame = Buffer.allocUnsafe(frameSize);
  let filled = 0;
  try {
    for await (const chunk of dec.stdout as AsyncIterable<Buffer>) {
      for (let off = 0; off < chunk.length;) {
        const take = Math.min(frameSize - filled, chunk.length - off);
        chunk.copy(frame, filled, off, off + take);
        filled += take; off += take;
        if (filled < frameSize) continue;
        const out = renderFrame(frame, n++);
        filled = 0;
        if (!enc.stdin!.write(out)) await Promise.race([once(enc.stdin!, "drain"), encClosed]);
        if (enc.exitCode !== null) throw new Error("encoder stopped early");
        if (n % 15 === 0) o.onProgress?.(n, total);
      }
    }
    enc.stdin!.end();
  } catch (e) {
    dec.kill("SIGKILL");
    enc.kill("SIGKILL");
    throw new Error(`Render failed at frame ${n}: ${(e as Error).message}\n${logs.dec}${logs.enc}`.trim());
  }
  const [dc, ec] = await Promise.all([decClosed, encClosed]);
  if (dc !== 0) throw new Error(`ffmpeg could not decode ${o.input} (exit ${dc}):\n${logs.dec}`);
  if (ec !== 0) throw new Error(`ffmpeg could not encode ${o.output} (exit ${ec}):\n${logs.enc}`);
  if (n === 0) throw new Error(`No frames decoded from ${o.input}.`);
  o.onProgress?.(n, n);
  return { frames: n, video };
}

const exitCode = (p: ChildProcess) =>
  p.exitCode !== null ? Promise.resolve(p.exitCode) : new Promise<number | null>(res => p.once("close", code => res(code)));

// --- Resampling -----------------------------------------------------------------------------------

/** Fill a destination plane by sampling the source at (x0 + (i+0.5)·step − 0.5, y0 + (j+0.5)·step − 0.5). */
function resample(src: Buffer, srcOff: number, sw: number, sh: number, dst: Buffer, dstOff: number,
                  dw: number, dh: number, x0: number, y0: number, step: number) {
  const xi0 = new Int32Array(dw), xi1 = new Int32Array(dw), fx = new Float32Array(dw);
  for (let i = 0; i < dw; i++) {
    const sx = Math.min(Math.max(x0 + (i + 0.5) * step - 0.5, 0), sw - 1);
    const i0 = Math.floor(sx);
    xi0[i] = i0;
    xi1[i] = Math.min(i0 + 1, sw - 1);
    fx[i] = sx - i0;
  }
  let o = dstOff;
  for (let j = 0; j < dh; j++) {
    const sy = Math.min(Math.max(y0 + (j + 0.5) * step - 0.5, 0), sh - 1);
    const j0 = Math.floor(sy);
    const fy = sy - j0;
    const rowA = srcOff + j0 * sw;
    const rowB = srcOff + Math.min(j0 + 1, sh - 1) * sw;
    for (let i = 0; i < dw; i++) {
      const a = src[rowA + xi0[i]], b = src[rowA + xi1[i]];
      const c = src[rowB + xi0[i]], d = src[rowB + xi1[i]];
      const f = fx[i];
      const top = a + (b - a) * f;
      const bottom = c + (d - c) * f;
      dst[o++] = top + (bottom - top) * fy + 0.5;
    }
  }
}

// --- Painting into YUV 4:2:0 (video range) ----------------------------------------------------------

type Yuv = [number, number, number];
const WHITE: Yuv = [235, 128, 128];
const BLACK: Yuv = [16, 128, 128];
const RING: Yuv = [122, 186, 92];   // a clear blue
const RING_MS = 450;

/**
 * Blend a colour into the frame inside a pixel box, using `coverage(x, y)` (0..1, at pixel centres)
 * times `opacity`. Chroma is blended per 2×2 block from the average coverage.
 */
function paint(frame: Buffer, W: number, H: number, box: [number, number, number, number],
               color: Yuv, opacity: number, coverage: (x: number, y: number) => number) {
  const x0 = Math.max(0, Math.floor(box[0]) & ~1), y0 = Math.max(0, Math.floor(box[1]) & ~1);
  const x1 = Math.min(W, Math.ceil(box[2]) + 2), y1 = Math.min(H, Math.ceil(box[3]) + 2);
  if (x1 <= x0 || y1 <= y0 || opacity <= 0) return;
  const bw = x1 - x0;
  const alpha = new Float32Array(bw * (y1 - y0));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const a = coverage(x + 0.5, y + 0.5) * opacity;
      if (a <= 0) continue;
      alpha[(y - y0) * bw + (x - x0)] = a;
      const i = y * W + x;
      frame[i] = frame[i] + (color[0] - frame[i]) * a + 0.5;
    }
  }
  const cw = W / 2, uOff = W * H, vOff = uOff + cw * (H / 2);
  for (let y = y0; y + 1 < y1; y += 2) {
    for (let x = x0; x + 1 < x1; x += 2) {
      const r = (y - y0) * bw + (x - x0);
      const a = (alpha[r] + alpha[r + 1] + alpha[r + bw] + alpha[r + bw + 1]) / 4;
      if (a <= 0) continue;
      const i = (y / 2) * cw + x / 2;
      frame[uOff + i] = frame[uOff + i] + (color[1] - frame[uOff + i]) * a + 0.5;
      frame[vOff + i] = frame[vOff + i] + (color[2] - frame[vOff + i]) * a + 0.5;
    }
  }
}

// Arrow pointer, in points, tip at (0, 0). Drawn here rather than taken from macOS.
const ARROW_OUTLINE: [number, number][] = [[0, 0], [0, 17], [4, 13.2], [6.8, 19.6], [9.6, 18.4], [6.9, 12.2], [12.2, 12.2]];
const ARROW_FILL: [number, number][] = [[1.2, 2.9], [1.2, 14.2], [4.3, 11.2], [7.4, 18.1], [8.2, 17.7], [5.1, 10.9], [9.3, 10.9]];
const SUB = [1 / 6, 1 / 2, 5 / 6]; // 3×3 supersampling for smooth edges

function inside(poly: [number, number][], x: number, y: number) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function polygonCoverage(poly: [number, number][], ox: number, oy: number, k: number) {
  return (px: number, py: number) => {
    let n = 0;
    for (const sy of SUB) for (const sx of SUB) if (inside(poly, (px - 0.5 + sx - ox) / k, (py - 0.5 + sy - oy) / k)) n++;
    return n / 9;
  };
}

/** Cursor with its tip at (x, y); `k` is output pixels per point. */
function paintCursor(frame: Buffer, W: number, H: number, x: number, y: number, k: number) {
  const box: [number, number, number, number] = [x - 2, y - 2, x + 13 * k + 2, y + 21 * k + 2];
  const shadow = Math.max(1, 0.8 * k);
  paint(frame, W, H, [box[0], box[1], box[2] + shadow, box[3] + shadow], BLACK, 0.25, polygonCoverage(ARROW_OUTLINE, x, y + shadow, k));
  paint(frame, W, H, box, WHITE, 1, polygonCoverage(ARROW_OUTLINE, x, y, k));
  paint(frame, W, H, box, BLACK, 1, polygonCoverage(ARROW_FILL, x, y, k));
}

function paintRing(frame: Buffer, W: number, H: number, cx: number, cy: number, radius: number, thickness: number, opacity: number) {
  const r = radius + thickness;
  paint(frame, W, H, [cx - r, cy - r, cx + r, cy + r], RING, opacity, (px, py) => {
    const d = Math.hypot(px - cx, py - cy);
    return Math.min(1, Math.max(0, thickness / 2 + 0.5 - Math.abs(d - radius)));
  });
}
