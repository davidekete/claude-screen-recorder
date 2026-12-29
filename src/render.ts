// Renders an edit project to MP4.
// ffmpeg decodes the recording to raw YUV 4:2:0. For each output frame we pick the source frame the
// motion track asks for (that's how cuts and speed changes work), composite it here (background, rounded
// recording, bilinear zoom so slow pans move by fractions of a pixel, cursor, click rings, text), and pipe
// the result to ffmpeg's hardware encoder.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { rename, unlink } from "node:fs/promises";
import { backdropSampler, computeTrack, cursorShadow, exposures, roundRectDistance, RING_COLOR, type FrameState, type Track } from "./motion.js";
import { SHAPES, rotated, type Poly } from "./shapes.js";
import { contentRect, rgb, type EditProject } from "./project.js";
import { decodeRgba, textImage, textSpec } from "./textimage.js";
import type { CursorShape, Mark } from "./zooms.js";

export type VideoInfo = { width: number; height: number; fps: number; durationMs: number };

export async function probeVideo(ffmpeg: string, file: string): Promise<VideoInfo> {
  const proc = spawn(ffmpeg, ["-hide_banner", "-i", file], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  await once(proc, "close");
  const video = err.split("\n").find(l => /Stream #.*Video:/.test(l));
  const size = video?.match(/,\s*(\d{2,5})x(\d{2,5})\b/) ?? video?.match(/\b(\d{2,5})x(\d{2,5})\b/);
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
  project: EditProject;
  marks: Mark[];          // positions in video pixels
  pointScale: number;     // video pixels per screen point (2 on Retina); sizes the cursor
  assetsDir: string;      // where text images are cached
  video?: VideoInfo;      // optional pre-probed video info to avoid probing again
  bitrate?: string;
  height?: number;        // output height in pixels, keeping the shape; default: the recording's own size
  onProgress?: (frame: number, total: number) => void;
  workers?: number;       // threads compositing frames; default: from the CPU count and memory (1 = this thread only)
  onFrame?: (n: number, frame: Buffer) => void;  // each finished frame, in order, before encoding (for tests)
};

export type Planes = { y: Uint8Array; u: Uint8Array; v: Uint8Array };
export type OverlayImage = { x: number; y: number; w: number; h: number; Y: Uint8Array; U: Uint8Array; V: Uint8Array; A: Float32Array; Ac: Float32Array };

export async function renderProject(o: RenderOptions): Promise<{ frames: number; video: VideoInfo }> {
  const video = o.video ?? await probeVideo(o.ffmpeg, o.input);
  const { width: W, height: H, fps } = video;
  const project: EditProject = { ...o.project, video: { width: W, height: H } };
  const frameSize = W * H * 1.5;

  const outH = o.height ? Math.round(o.height / 2) * 2 : H;
  const outW = o.height ? Math.round((W * outH) / H / 2) * 2 : W;
  const shutter = project.camera?.blur ?? 0;
  // The pointer has its own blur setting, as in Screen Studio: it can smear while the camera stays sharp, or not.
  const pointerShutter = project.cursor.blur === false ? 0 : Math.max(shutter, POINTER_SHUTTER);
  const track = computeTrack(project, o.marks, fps, o.pointScale);
  const total = track.frames.length;
  const backdrop = project.background.enabled ? makeBackdrop(project) : null;
  const overlays = await Promise.all(project.overlays.map(async ov => {
    const png = await textImage(textSpec(ov, { width: W, height: H }), o.assetsDir);
    return toOverlayImage(await decodeRgba(o.ffmpeg, png), ov.x * W, ov.y * H);
  }));

  const dec = spawn(o.ffmpeg, [
    "-v", "error", "-i", o.input, "-map", "0:v:0", "-an",
    "-vf", "crop=trunc(iw/2)*2:trunc(ih/2)*2", "-fps_mode", "cfr", "-r", String(fps),
    "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  // Encode to a side file and move it into place only when everything succeeded, so a failed or
  // interrupted render never replaces a good one with a truncated file.
  // It's a dot file, so it stays out of sight in Finder.
  const partial = path.join(path.dirname(o.output), "." + path.basename(o.output).replace(/(\.[^./]+)?$/, ".partial$1"));
  const enc = spawn(o.ffmpeg, [
    "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${W}x${H}`, "-r", String(fps), "-i", "pipe:0",
    ...(outW !== W || outH !== H ? ["-vf", `scale=${outW}:${outH}:flags=lanczos`] : []),
    "-c:v", "h264_videotoolbox", "-b:v", o.bitrate ?? "16M", "-pix_fmt", "yuv420p",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    "-movflags", "+faststart",
    "-f", "mp4", partial,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  children.add(dec); children.add(enc);
  const logs = { dec: "", enc: "" };
  dec.on("error", e => (logs.dec += `\n${e.message}`));
  enc.on("error", e => (logs.enc += `\n${e.message}`));
  dec.stderr!.on("data", (d: Buffer) => (logs.dec = (logs.dec + d).slice(-4000)));
  enc.stderr!.on("data", (d: Buffer) => (logs.enc = (logs.enc + d).slice(-4000)));
  const encClosed = exitCode(enc);
  const decClosed = exitCode(dec);
  enc.stdin!.on("error", () => {}); // a dead encoder is reported through its exit code below

  // Source frames arrive in order; each output frame takes the newest one at or before its source time.
  // They're in shared memory, so worker threads read them without a copy.
  const sharedFrame = () => Buffer.from(new SharedArrayBuffer(frameSize));
  async function* sourceFrames() {
    let frame = sharedFrame();
    let filled = 0;
    for await (const chunk of dec.stdout as AsyncIterable<Buffer>) {
      for (let off = 0; off < chunk.length;) {
        const take = Math.min(frameSize - filled, chunk.length - off);
        chunk.copy(frame, filled, off, off + take);
        filled += take; off += take;
        if (filled === frameSize) {
          yield frame;
          frame = sharedFrame();
          filled = 0;
        }
      }
    }
  }

  /** The background and the recording as the camera sees them, without pointer, rings or text. */

  const setup: CompositeSetup = {
    W, H, project, frames: track.frames, shutter, pointerShutter, backdrop, overlays,
  };
  const threads = o.workers ?? defaultWorkers(frameSize, total);

  // Output frames in jobs of a few consecutive ones, each with the source frames it shows.
  async function* jobs(): AsyncGenerator<Job> {
    const frames = sourceFrames();
    let current: Buffer | null = null;
    let currentIndex = -1;
    let ended = false;
    for (let n0 = 0; n0 < total; n0 += JOB_FRAMES) {
      const job: Job = { frames: [], sources: [] };
      for (let n = n0; n < Math.min(total, n0 + JOB_FRAMES); n++) {
        const want = Math.round((track.frames[n].src * fps) / 1000);
        while (!ended && currentIndex < want) {
          const r = await frames.next();
          if (r.done) { ended = true; break; }
          current = r.value;
          currentIndex++;
        }
        if (!current) throw new Error("no frames decoded");
        if (job.sources.at(-1)?.[0] !== currentIndex) job.sources.push([currentIndex, current.buffer as SharedArrayBuffer]);
        job.frames.push({ n, src: currentIndex });
      }
      yield job;
    }
  }

  let written = 0;
  const write = async (frame: Buffer) => {
    o.onFrame?.(written, frame);
    if (!enc.stdin!.write(frame)) await Promise.race([once(enc.stdin!, "drain"), encClosed]);
    if (enc.exitCode !== null) throw new Error("encoder stopped early");
    written++;
    if (written % 15 === 0) o.onProgress?.(written, total);
  };

  let killedDecoder = false;
  const pool = threads > 1 ? new Pool(threads, setup) : null;
  try {
    if (!pool) {
      const composite = makeCompositor(setup);
      for await (const job of jobs()) {
        const sources = new Map(job.sources.map(([i, sab]) => [i, Buffer.from(sab)]));
        for (const f of job.frames) await write(composite(sources.get(f.src)!, f.n, f.src));
      }
    } else {
      // Jobs finish out of order; frames go to the encoder in order.
      const done = new Map<number, Buffer>();
      let flushing: Promise<void> = Promise.resolve();
      const flush = async () => {
        for (let f = done.get(written); f; f = done.get(written)) { done.delete(written); await write(f); }
      };
      // The first failure stops the render. Every job's failure is caught here, so jobs still running when the
      // render stops can't reject unhandled and take the whole server down with them.
      let failed: { error: unknown } | null = null;
      const running = new Set<Promise<void>>();
      for await (const job of jobs()) {
        while (running.size >= threads && !failed) await Promise.race(running);
        if (failed) break;
        const task: Promise<void> = pool.run(job).then(outs => {
          outs.forEach((f, i) => done.set(job.frames[i].n, f));
          flushing = flushing.then(flush);
          return flushing;
        }).catch(error => { failed ??= { error }; }).finally(() => running.delete(task));
        running.add(task);
      }
      await Promise.all(running);
      if (failed) throw (failed as { error: unknown }).error;
    }
    if (written !== total) throw new Error(`only ${written} of ${total} frames were made`);
    enc.stdin!.end();
    if (dec.exitCode === null) { killedDecoder = true; dec.kill("SIGKILL"); } // the rest of the recording was cut
    dec.stdout!.destroy(); // drop frames nobody will read; otherwise the decoder's "close" never fires and the render hangs
  } catch (e) {
    dec.kill("SIGKILL");
    dec.stdout?.destroy();
    enc.kill("SIGKILL");
    await Promise.all([decClosed, encClosed]);
    await unlink(partial).catch(() => {});
    throw new Error(`Render failed at frame ${written}: ${(e as Error).message}\n${logs.dec}${logs.enc}`.trim());
  } finally {
    await pool?.close();
    children.delete(dec); children.delete(enc);
  }
  const [dc, ec] = await Promise.all([decClosed, encClosed]);
  const failure = dc !== 0 && !killedDecoder ? `ffmpeg could not decode ${o.input} (exit ${dc}):\n${logs.dec}`
    : ec !== 0 ? `ffmpeg could not encode ${o.output} (exit ${ec}):\n${logs.enc}` : null;
  if (failure) {
    await unlink(partial).catch(() => {});
    throw new Error(failure);
  }
  await rename(partial, o.output);
  o.onProgress?.(total, total);
  return { frames: total, video };
}

// --- Compositing, in this thread or in workers --------------------------------------------------------

/** Everything needed to composite frames: plain data, so it can be sent to worker threads. */
export type CompositeSetup = {
  W: number; H: number;
  project: EditProject;
  frames: FrameState[];
  shutter: number;           // camera motion blur
  pointerShutter: number;    // pointer motion blur
  backdrop: Planes | null;
  overlays: OverlayImage[];
};
type Job = { frames: { n: number; src: number }[]; sources: [number, SharedArrayBuffer][] };
const JOB_FRAMES = 4;

/** Threads to composite with: one per spare core, as many as memory comfortably allows. Short renders stay in this thread. */
function defaultWorkers(frameSize: number, total: number): number {
  if (total < 90) return 1;
  const cores = Math.max(1, (os.availableParallelism?.() ?? os.cpus().length) - 1);
  // Measured: about 24 frames' worth of memory per worker (its job's source and output frames, the cached scene,
  // blur buffers, and garbage not yet collected). Use at most a fifth of the Mac's memory, and 4 GB.
  const perWorker = frameSize * 24;
  const budget = Math.min(os.totalmem() / 5, 4 * 1024 ** 3);
  return Math.max(1, Math.min(cores, 8, Math.floor(budget / perWorker)));
}

/** Worker threads that composite jobs of frames. */
class Pool {
  private readonly all: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly waiting: ((w: Worker) => void)[] = [];
  constructor(size: number, setup: CompositeSetup) {
    for (let i = 0; i < size; i++) {
      const w = new Worker(new URL("./render-worker.js", import.meta.url), { workerData: setup });
      w.unref();
      this.all.push(w);
      this.idle.push(w);
    }
  }
  async run(job: Job): Promise<Buffer[]> {
    const w = this.idle.pop() ?? await new Promise<Worker>(res => this.waiting.push(res));
    try {
      return await new Promise<Buffer[]>((resolve, reject) => {
        const done = () => { w.off("message", onMessage); w.off("error", onError); w.off("exit", onExit); };
        const onMessage = (m: { outs?: ArrayBuffer[]; error?: string }) => {
          done();
          if (m.error) reject(new Error(`a render thread failed: ${m.error}`));
          else resolve(m.outs!.map(b => Buffer.from(b)));
        };
        const onError = (e: Error) => { done(); reject(e); };
        const onExit = (code: number) => { done(); reject(new Error(`a render thread stopped (exit ${code})`)); };
        w.on("message", onMessage); w.once("error", onError); w.once("exit", onExit);
        w.postMessage(job);
      });
    } finally {
      const next = this.waiting.shift();
      if (next) next(w); else this.idle.push(w);
    }
  }
  async close() {
    await Promise.all(this.all.map(w => w.terminate()));
  }
}

/** Composites frame n of the track from its source frame. Keeps the last scene, so a still camera on an unchanged
 *  screen (common in screen recordings) costs a copy instead of a resample. */
export function makeCompositor(setup: CompositeSetup): (src: Buffer, n: number, srcIndex: number) => Buffer {
  const { W, H, project, frames, shutter, pointerShutter, backdrop, overlays } = setup;
  const ySize = W * H, cw = W / 2, ch = H / 2, cSize = cw * ch, frameSize = ySize + 2 * cSize;
  const bg = project.background;
  const content = contentRect(project);
  const track = { frames } as Track;

  const scene = (src: Buffer, view: { scale: number; left: number; top: number }): Buffer => {
    const s = view.scale, L = view.left, T = view.top, step = 1 / s;
    const out = Buffer.allocUnsafe(frameSize);
    const dst: Planes = { y: out.subarray(0, ySize), u: out.subarray(ySize, ySize + cSize), v: out.subarray(ySize + cSize) };
    const srcP: Planes = { y: src.subarray(0, ySize), u: src.subarray(ySize, ySize + cSize), v: src.subarray(ySize + cSize) };
    const still = s < 1.0005;

    if (!backdrop) {
      // The recording fills the frame: zoom it directly.
      if (still) src.copy(out);
      else {
        resample(srcP.y, W, H, dst.y, W, H, L, T, step);
        resample(srcP.u, cw, ch, dst.u, cw, ch, L / 2, T / 2, step);
        resample(srcP.v, cw, ch, dst.v, cw, ch, L / 2, T / 2, step);
      }
    } else {
      if (still) { dst.y.set(backdrop.y); dst.u.set(backdrop.u); dst.v.set(backdrop.v); }
      else {
        resample(backdrop.y, W, H, dst.y, W, H, L, T, step);
        resample(backdrop.u, cw, ch, dst.u, cw, ch, L / 2, T / 2, step);
        resample(backdrop.v, cw, ch, dst.v, cw, ch, L / 2, T / 2, step);
      }
      const rx = (content.x - L) * s, ry = (content.y - T) * s, rw = content.width * s, rh = content.height * s;
      const r = Math.min(bg.radius * s, rw / 2, rh / 2);
      const vstep = 1 / (s * content.f);
      const x0 = (L - content.x) / content.f, y0 = (T - content.y) / content.f;
      drawContent(srcP.y, W, H, dst.y, W, H, rx, ry, rw, rh, r, x0, y0, vstep);
      drawContent(srcP.u, cw, ch, dst.u, cw, ch, rx / 2, ry / 2, rw / 2, rh / 2, r / 2, x0 / 2, y0 / 2, vstep);
      drawContent(srcP.v, cw, ch, dst.v, cw, ch, rx / 2, ry / 2, rw / 2, rh / 2, r / 2, x0 / 2, y0 / 2, vstep);
    }

    return out;
  };

  let last: { src: Buffer; srcIndex: number; scale: number; left: number; top: number; out: Buffer } | null = null;
  const sceneOnce = (src: Buffer, srcIndex: number, view: { scale: number; left: number; top: number }): Buffer => {
    const same = last && last.scale === view.scale && last.left === view.left && last.top === view.top &&
      (last.srcIndex === srcIndex || last.src.equals(src));
    if (!same) last = { src, srcIndex, scale: view.scale, left: view.left, top: view.top, out: scene(src, view) };
    return Buffer.from(last!.out);  // a copy: the pointer, rings and text are drawn onto it
  };

  return (src: Buffer, n: number, srcIndex: number): Buffer => {
    const st = frames[n];
    const { scale: s, left: L, top: T } = st;
    const moments = exposures(track, n, shutter, W, H);
    const pointerMoments = pointerShutter === shutter ? moments : exposures(track, n, pointerShutter, W, H);
    const cameraMoves = moments !== null && (moments[0].scale !== s || moments[0].left !== L || moments[0].top !== T);
    const out = moments && cameraMoves ? average(moments.map(m => () => scene(src, m)), frameSize) : sceneOnce(src, srcIndex, st);

    for (const ring of st.rings) {
      paintRing(out, W, H, (ring.x - L) * s, (ring.y - T) * s, ring.radius * s, ring.thickness * s, ring.opacity);
    }
    if (st.cursor) {
      const c = st.cursor;
      const draw = (x: number, y: number) => paintCursor(out, W, H, x, y, c.scale * s, c.press, c.angle, c.shape);
      const spots = (pointerMoments ?? []).map(m => [(m.cursor!.x - m.left) * m.scale, (m.cursor!.y - m.top) * m.scale]);
      const ends = spots.length ? Math.hypot(spots[0][0] - spots.at(-1)![0], spots[0][1] - spots.at(-1)![1]) : 0;
      if (ends < 1) draw((c.x - L) * s, (c.y - T) * s);
      else smear(out, W, H, spots, 26 * c.scale * s, draw);
    }
    for (const { index, alpha } of st.overlays) blendOverlay(out, W, H, overlays[index], alpha);
    return out;
  };
}

/** ffmpeg processes of renders in progress, so the server can stop them when it exits. */
export const children = new Set<ChildProcess>();

const exitCode = (p: ChildProcess) =>
  p.exitCode !== null ? Promise.resolve(p.exitCode) : new Promise<number | null>(res => {
    p.once("close", code => res(code));
    p.once("error", () => res(-1));
  });

// --- Motion blur ------------------------------------------------------------------------------------

/** The average of several frames, made one at a time to keep memory flat. */
function average(make: (() => Buffer)[], size: number): Buffer {
  const sum = new Uint16Array(size);   // 32 frames of 255 fit easily
  for (const f of make) {
    const frame = f();
    for (let i = 0; i < size; i++) sum[i] += frame[i];
  }
  const out = Buffer.allocUnsafe(size), n = make.length, half = n >> 1;
  for (let i = 0; i < size; i++) out[i] = (sum[i] + half) / n;
  return out;
}

/** Draw something at several spots and average the results, touching only the pixels around them. */
const POINTER_SHUTTER = 0.5;

function smear(frame: Buffer, W: number, H: number, spots: number[][], reach: number, draw: (x: number, y: number) => void) {
  const xs = spots.map(p => p[0]), ys = spots.map(p => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs) - reach) & ~1), y0 = Math.max(0, Math.floor(Math.min(...ys) - reach) & ~1);
  const x1 = Math.min(W, (Math.ceil(Math.max(...xs) + reach) + 1) & ~1), y1 = Math.min(H, (Math.ceil(Math.max(...ys) + reach) + 1) & ~1);
  if (x1 <= x0 || y1 <= y0) return;
  const cw = W / 2, u = W * H, v = u + cw * (H / 2);
  const rows: [number, number][] = [];   // [start, length] of every row of the box in each plane
  for (let y = y0; y < y1; y++) rows.push([y * W + x0, x1 - x0]);
  for (const plane of [u, v]) for (let y = y0 / 2; y < y1 / 2; y++) rows.push([plane + y * cw + x0 / 2, (x1 - x0) / 2]);
  const total = rows.reduce((n, r) => n + r[1], 0);
  const base = new Uint8Array(total), sum = new Uint16Array(total);
  let o = 0;
  for (const [at, len] of rows) { base.set(frame.subarray(at, at + len), o); o += len; }
  for (const [x, y] of spots) {
    draw(Math.round(x), Math.round(y));  // whole pixels: the smear hides it, and the pointer mask is reused
    o = 0;
    for (const [at, len] of rows) {
      for (let i = 0; i < len; i++) sum[o + i] += frame[at + i];
      frame.set(base.subarray(o, o + len), at);
      o += len;
    }
  }
  const n = spots.length, half = n >> 1;
  o = 0;
  for (const [at, len] of rows) { for (let i = 0; i < len; i++) frame[at + i] = (sum[o + i] + half) / n; o += len; }
}

// --- Colour ---------------------------------------------------------------------------------------

/** sRGB (0..255) to BT.709 video-range YUV. */
function toYuv(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  return [
    16 + 219 * (0.2126 * r + 0.7152 * g + 0.0722 * b),
    128 + 224 * (-0.1146 * r - 0.3854 * g + 0.5 * b),
    128 + 224 * (0.5 * r - 0.4542 * g - 0.0458 * b),
  ];
}

/** The background at 1×: gradient plus the soft shadow under the recording, as YUV planes. */
function makeBackdrop(project: EditProject): Planes {
  const { width: W, height: H } = project.video;
  const sample = backdropSampler(project);
  const y = new Uint8Array(W * H), u = new Float32Array((W / 2) * (H / 2)), v = new Float32Array((W / 2) * (H / 2));
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const [Y, U, V] = toYuv(...sample(i + 0.5, j + 0.5));
      y[j * W + i] = Y + 0.5;
      const ci = (j >> 1) * (W / 2) + (i >> 1);
      u[ci] += U / 4; v[ci] += V / 4;
    }
  }
  return { y, u: Uint8Array.from(u, x => x + 0.5), v: Uint8Array.from(v, x => x + 0.5) };
}

function toOverlayImage(img: { width: number; height: number; data: Buffer }, cx: number, cy: number): OverlayImage {
  // Pad up to even dimensions so odd-sized text boxes never lose a 1px edge.
  const w = (img.width + 1) & ~1, h = (img.height + 1) & ~1;
  const Y = new Uint8Array(w * h), A = new Float32Array(w * h);
  const U = new Uint8Array((w / 2) * (h / 2)), V = new Uint8Array((w / 2) * (h / 2)), Ac = new Float32Array((w / 2) * (h / 2));
  const uAcc = new Float32Array(U.length), vAcc = new Float32Array(V.length);
  for (let j = 0; j < img.height; j++) {
    for (let i = 0; i < img.width; i++) {
      const p = (j * img.width + i) * 4;
      const a = img.data[p + 3] / 255;
      const [y, u, v] = toYuv(img.data[p], img.data[p + 1], img.data[p + 2]);
      Y[j * w + i] = y + 0.5;
      A[j * w + i] = a;
      const ci = (j >> 1) * (w / 2) + (i >> 1);
      Ac[ci] += a / 4; uAcc[ci] += (u * a) / 4; vAcc[ci] += (v * a) / 4;
    }
  }
  for (let i = 0; i < U.length; i++) {
    U[i] = Ac[i] > 0 ? uAcc[i] / Ac[i] + 0.5 : 128;
    V[i] = Ac[i] > 0 ? vAcc[i] / Ac[i] + 0.5 : 128;
  }
  // Even position so the chroma grid lines up.
  return { x: Math.round((cx - img.width / 2) / 2) * 2, y: Math.round((cy - img.height / 2) / 2) * 2, w, h, Y, U, V, A, Ac };
}

function blendOverlay(frame: Buffer, W: number, H: number, img: OverlayImage, alpha: number) {
  const cw = W / 2, uOff = W * H, vOff = uOff + cw * (H / 2);
  for (let j = 0; j < img.h; j++) {
    const fy = img.y + j;
    if (fy < 0 || fy >= H) continue;
    for (let i = 0; i < img.w; i++) {
      const fx = img.x + i;
      if (fx < 0 || fx >= W) continue;
      const a = img.A[j * img.w + i] * alpha;
      if (a <= 0) continue;
      const k = fy * W + fx;
      frame[k] = frame[k] + (img.Y[j * img.w + i] - frame[k]) * a + 0.5;
    }
  }
  const iw = img.w / 2;
  for (let j = 0; j < img.h / 2; j++) {
    const fy = img.y / 2 + j;
    if (fy < 0 || fy >= H / 2) continue;
    for (let i = 0; i < iw; i++) {
      const fx = img.x / 2 + i;
      if (fx < 0 || fx >= cw) continue;
      const a = img.Ac[j * iw + i] * alpha;
      if (a <= 0) continue;
      const k = fy * cw + fx;
      frame[uOff + k] = frame[uOff + k] + (img.U[j * iw + i] - frame[uOff + k]) * a + 0.5;
      frame[vOff + k] = frame[vOff + k] + (img.V[j * iw + i] - frame[vOff + k]) * a + 0.5;
    }
  }
}

// --- Resampling -----------------------------------------------------------------------------------

/** Fill a whole destination plane by sampling the source at (x0 + (i+0.5)·step − 0.5, y0 + (j+0.5)·step − 0.5). */
function resample(src: Uint8Array, sw: number, sh: number, dst: Uint8Array, dw: number, dh: number,
                  x0: number, y0: number, step: number) {
  const xi0 = new Int32Array(dw), xi1 = new Int32Array(dw), fx = new Float32Array(dw);
  for (let i = 0; i < dw; i++) {
    const sx = Math.min(Math.max(x0 + (i + 0.5) * step - 0.5, 0), sw - 1);
    const i0 = Math.floor(sx);
    xi0[i] = i0; xi1[i] = Math.min(i0 + 1, sw - 1); fx[i] = sx - i0;
  }
  let o = 0;
  for (let j = 0; j < dh; j++) {
    const sy = Math.min(Math.max(y0 + (j + 0.5) * step - 0.5, 0), sh - 1);
    const j0 = Math.floor(sy), fy = sy - j0;
    const rowA = j0 * sw, rowB = Math.min(j0 + 1, sh - 1) * sw;
    for (let i = 0; i < dw; i++) {
      const a = src[rowA + xi0[i]], b = src[rowA + xi1[i]], c = src[rowB + xi0[i]], d = src[rowB + xi1[i]];
      const top = a + (b - a) * fx[i], bottom = c + (d - c) * fx[i];
      dst[o++] = top + (bottom - top) * fy + 0.5;
    }
  }
}

/**
 * Draw the recording into a rounded rectangle (rx, ry, rw, rh) of the destination, blending the
 * anti-aliased edges and corners over what's already there (the background).
 */
function drawContent(src: Uint8Array, sw: number, sh: number, dst: Uint8Array, dw: number, dh: number,
                     rx: number, ry: number, rw: number, rh: number, r: number, x0: number, y0: number, step: number) {
  const i0 = Math.max(0, Math.floor(rx)), i1 = Math.min(dw, Math.ceil(rx + rw));
  const j0 = Math.max(0, Math.floor(ry)), j1 = Math.min(dh, Math.ceil(ry + rh));
  if (i1 <= i0 || j1 <= j0) return;
  const n = i1 - i0;
  const xa = new Int32Array(n), xb = new Int32Array(n), fx = new Float32Array(n), xEdge = new Uint8Array(n);
  const edge = Math.max(r, 1) + 1;
  for (let k = 0; k < n; k++) {
    const i = i0 + k;
    const sx = Math.min(Math.max(x0 + (i + 0.5) * step - 0.5, 0), sw - 1);
    const a = Math.floor(sx);
    xa[k] = a; xb[k] = Math.min(a + 1, sw - 1); fx[k] = sx - a;
    xEdge[k] = i + 0.5 < rx + edge || i + 0.5 > rx + rw - edge ? 1 : 0;
  }
  for (let j = j0; j < j1; j++) {
    const sy = Math.min(Math.max(y0 + (j + 0.5) * step - 0.5, 0), sh - 1);
    const ya = Math.floor(sy), fy = sy - ya;
    const rowA = ya * sw, rowB = Math.min(ya + 1, sh - 1) * sw;
    const yEdge = j + 0.5 < ry + edge || j + 0.5 > ry + rh - edge;
    let o = j * dw + i0;
    for (let k = 0; k < n; k++, o++) {
      const a = src[rowA + xa[k]], b = src[rowA + xb[k]], c = src[rowB + xa[k]], d = src[rowB + xb[k]];
      const top = a + (b - a) * fx[k], bottom = c + (d - c) * fx[k];
      const value = top + (bottom - top) * fy;
      if (!yEdge && !xEdge[k]) { dst[o] = value + 0.5; continue; }
      const cover = Math.min(1, Math.max(0, 0.5 - roundRectDistance(i0 + k + 0.5, j + 0.5, rx, ry, rw, rh, r)));
      if (cover <= 0) continue;
      dst[o] = dst[o] + (value - dst[o]) * cover + 0.5;
    }
  }
}

// --- Painting into YUV 4:2:0 ------------------------------------------------------------------------

type Yuv = [number, number, number];
const WHITE: Yuv = [235, 128, 128];
const BLACK: Yuv = [16, 128, 128];
const RING: Yuv = toYuv(...rgb(RING_COLOR));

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

const SUB = [1 / 6, 1 / 2, 5 / 6]; // 3×3 supersampling for smooth edges

function inside(poly: [number, number][], x: number, y: number) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

// ox, oy: where the mask's top-left pixel sits relative to the shape's origin (negative when a shape
// reaches left of or above it, like a tilted pointer).
type Mask = { w: number; h: number; alpha: Float32Array; ox?: number; oy?: number };

type Box = [number, number, number, number];
const boxOf = (points: Poly): Box => points.reduce<Box>(
  (b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);

/** Coverage of merged polygons (in points, scaled by k) offset by a sub-pixel amount, as an alpha mask. */
function polygonMask(polys: Poly[], k: number, fx: number, fy: number, w: number, h: number, ox: number, oy: number): Mask {
  const alpha = new Float32Array(w * h);
  const boxed = polys.map(poly => ({ poly, box: boxOf(poly) }));
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      let n = 0;
      for (const sy of SUB) for (const sx of SUB) {
        const x = (i + ox + sx - fx) / k, y = (j + oy + sy - fy) / k;
        if (boxed.some(({ poly, box: b }) => x >= b[0] && y >= b[1] && x <= b[2] && y <= b[3] && inside(poly, x, y))) n++;
      }
      alpha[j * w + i] = n / 9;
    }
  }
  return { w, h, alpha, ox, oy };
}

// The cursor is redrawn every frame, so its masks are cached by shape, size and sub-pixel offset.
const cursorMasks = new Map<string, { white: boolean; mask: Mask }[]>();

function cursorMask(shape: CursorShape, k: number, fx: number, fy: number, angle: number) {
  const key = `${shape}:${k.toFixed(2)}:${fx}:${fy}:${angle}`;
  let m = cursorMasks.get(key);
  if (!m) {
    if (cursorMasks.size > 400) cursorMasks.clear();
    const layers = SHAPES[shape].map(l => ({ white: l.white, polys: rotated(l.polys, angle) }));
    const [minX, minY, maxX, maxY] = boxOf(layers.flatMap(l => l.polys.flat()));
    const ox = Math.floor(minX * k) - 1, oy = Math.floor(minY * k) - 1;
    const w = Math.ceil(maxX * k) - ox + 3, h = Math.ceil(maxY * k) - oy + 3;
    m = layers.map(l => ({ white: l.white, mask: polygonMask(l.polys, k, fx, fy, w, h, ox, oy) }));
    cursorMasks.set(key, m);
  }
  return m;
}

function paintMask(frame: Buffer, W: number, H: number, x0: number, y0: number, mask: Mask, color: Yuv, opacity: number) {
  paint(frame, W, H, [x0, y0, x0 + mask.w, y0 + mask.h], color, opacity, (px, py) => {
    const i = Math.floor(px) - x0, j = Math.floor(py) - y0;
    return i >= 0 && j >= 0 && i < mask.w && j < mask.h ? mask.alpha[j * mask.w + i] : 0;
  });
}

/** Cursor with its tip at (x, y); `k` is output pixels per point; `press` (0..1) tucks the shadow in;
 *  `angle` leans it clockwise around the tip, in degrees. */
function paintCursor(frame: Buffer, W: number, H: number, x: number, y: number, k: number, press = 0, angle = 0, shape: CursorShape = "arrow") {
  const q = (v: number) => Math.round((v - Math.floor(v)) * 4) / 4; // quarter-pixel positioning
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const layers = cursorMask(shape, Math.round(k * 50) / 50, q(x), q(y), Math.round(angle * 2) / 2);
  const outline = layers[0].mask;      // the first layer is the whole silhouette
  const mx = x0 + (outline.ox ?? 0), my = y0 + (outline.oy ?? 0);
  const sh = cursorShadow(press);
  const shadow = Math.max(press > 0.5 ? 0 : 1, Math.round(sh.offset * k));
  paintMask(frame, W, H, mx, my + shadow, outline, BLACK, sh.opacity);
  for (const l of layers) paintMask(frame, W, H, mx, my, l.mask, l.white ? WHITE : BLACK, 1);
}

function paintRing(frame: Buffer, W: number, H: number, cx: number, cy: number, radius: number, thickness: number, opacity: number) {
  const r = radius + thickness;
  paint(frame, W, H, [cx - r, cy - r, cx + r, cy + r], RING, opacity, (px, py) => {
    const d = Math.hypot(px - cx, py - cy);
    return Math.min(1, Math.max(0, thickness / 2 + 0.5 - Math.abs(d - radius)));
  });
}
