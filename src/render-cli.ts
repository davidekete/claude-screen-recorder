#!/usr/bin/env node
// Render a recording from the command line:
//   claude-screen-recorder-render <recording.mp4> [--zoom 2] [--replan] [--plan-only] [--no-cursor] [--out file.mp4]

import { parseArgs } from "node:util";
import { planFor, renderFile } from "./edit.js";

const FFMPEG = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    zoom: { type: "string" },
    replan: { type: "boolean", default: false },
    "plan-only": { type: "boolean", default: false },
    "no-cursor": { type: "boolean", default: false },
    "cursor-size": { type: "string" },
    out: { type: "string" },
  },
});
const file = positionals[0];
if (!file) {
  console.error("usage: claude-screen-recorder-render <recording.mp4> [--zoom 2] [--replan] [--plan-only] [--no-cursor] [--cursor-size 1.5] [--out file.mp4]");
  process.exit(2);
}
const zoom = values.zoom ? Number(values.zoom) : undefined;

process.on("uncaughtException", (e: Error) => {
  console.error(`\nError: ${e.message}`);
  process.exit(1);
});

const { path, created, plan } = await planFor(FFMPEG, file, { zoom, replan: values.replan });
console.log(`${created ? "Wrote" : "Using"} ${path}: ${plan.zooms.length} zoom(s)`);
for (const z of plan.zooms) {
  console.log(`  ${(z.start / 1000).toFixed(2)}s–${(z.end / 1000).toFixed(2)}s  ${z.zoom}×  ${z.mode}${z.disabled ? "  (disabled)" : ""}`);
}
if (values["plan-only"]) process.exit(0);

const started = Date.now();
let last = -1;
const result = await renderFile(FFMPEG, file, {
  output: values.out,
  cursor: !values["no-cursor"],
  cursorSize: values["cursor-size"] ? Number(values["cursor-size"]) : undefined,
  onProgress: (frame, total) => {
    const pct = Math.floor((100 * frame) / total / 10) * 10;
    if (pct !== last) { last = pct; process.stdout.write(`\r  rendering ${pct}%`); }
  },
});
console.log(`\rRendered ${result.frames} frames (${result.video.width}×${result.video.height} @ ${result.video.fps} fps) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
