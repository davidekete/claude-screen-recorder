// A render thread: composites jobs of frames for renderProject (see Pool in render.ts).

import { parentPort, workerData } from "node:worker_threads";
import { makeCompositor, type CompositeSetup } from "./render.js";

const composite = makeCompositor(workerData as CompositeSetup);

parentPort!.on("message", (job: { frames: { n: number; src: number }[]; sources: [number, SharedArrayBuffer][] }) => {
  try {
    const sources = new Map(job.sources.map(([i, sab]) => [i, Buffer.from(sab)]));
    const outs = job.frames.map(f => {
      const out = composite(sources.get(f.src)!, f.n, f.src);
      // Hand the frame back without copying when it owns its memory.
      return out.byteOffset === 0 && out.byteLength === out.buffer.byteLength && !(out.buffer instanceof SharedArrayBuffer)
        ? out.buffer as ArrayBuffer
        : out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
    });
    parentPort!.postMessage({ outs }, outs);
  } catch (e) {
    parentPort!.postMessage({ error: (e as Error).stack ?? String(e) });
  }
});
