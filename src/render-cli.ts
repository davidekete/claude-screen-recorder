#!/usr/bin/env node
// Render a recording from the command line:
//   screen-recorder-mcp-render <recording.mp4> [--zoom 2] [--replan] [--plan-only] [--no-cursor|--cursor] [--cursor-size 1.5] [--zoom-animation mellow] [--out file.mp4]
// Pointer and zoom-animation flags are saved into the recording's edit file, so later renders and the editor keep them.

import { parseArgs } from "node:util";
import { loadSession, pathsFor, renderFile } from "./edit.js";
import { CAMERA_STYLE_NAMES, type CameraStyle } from "./spring.js";

const FFMPEG = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
const USAGE = "usage: screen-recorder-mcp-render <recording.mp4> [--zoom 2] [--replan] [--plan-only] [--no-cursor|--cursor] [--cursor-size 1.5] [--zoom-animation studio|slow|mellow|quick|rapid] [--motion-blur 0.5] [--trim-idle] [--height 1080] [--out file.mp4]\n(pointer and zoom-animation flags are saved into the edit)";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    zoom: { type: "string" },
    replan: { type: "boolean", default: false },
    "plan-only": { type: "boolean", default: false },
    "no-cursor": { type: "boolean", default: false },
    cursor: { type: "boolean", default: false },
    "cursor-size": { type: "string" },
    "zoom-animation": { type: "string" },
    "motion-blur": { type: "string" },
    "trim-idle": { type: "boolean", default: false },
    height: { type: "string" },
    out: { type: "string" },
  },
});
const file = positionals[0];
if (!file) {
  console.error(USAGE);
  process.exit(2);
}

function numberOption(name: string, raw: string | undefined, min: number, max: number) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    console.error(`--${name} must be a number from ${min} to ${max} (got "${raw}").\n${USAGE}`);
    process.exit(2);
  }
  return n;
}
if (values["no-cursor"] && values.cursor) {
  console.error(`Use --cursor or --no-cursor, not both.\n${USAGE}`);
  process.exit(2);
}
const zoom = numberOption("zoom", values.zoom, 1, 6);
const cursorSize = numberOption("cursor-size", values["cursor-size"], 0.5, 4);
const blur = numberOption("motion-blur", values["motion-blur"], 0, 1);
const height = numberOption("height", values.height, 240, 4320);
const zoomAnimation = values["zoom-animation"];
if (zoomAnimation !== undefined && !(CAMERA_STYLE_NAMES as readonly string[]).includes(zoomAnimation)) {
  console.error(`--zoom-animation must be one of ${CAMERA_STYLE_NAMES.join(", ")} (got "${zoomAnimation}").\n${USAGE}`);
  process.exit(2);
}

process.on("uncaughtException", (e: Error) => {
  console.error(`\nError: ${e.message}`);
  process.exit(1);
});

const session = await loadSession(FFMPEG, file, { zoom, replan: values.replan, trimIdle: values["trim-idle"] });
for (const note of session.notes) console.log(note);
const { project } = session;
console.log(`Edit: ${pathsFor(file).project}`);
console.log(`  ${project.clips.length} clip(s), ${project.zooms.length} zoom(s), ${project.overlays.length} text overlay(s)`);
for (const z of project.zooms) {
  console.log(`  zoom ${(z.start / 1000).toFixed(2)}s–${(z.end / 1000).toFixed(2)}s  ${z.zoom}×  ${z.mode}${z.disabled ? "  (disabled)" : ""}`);
}
if (values["plan-only"]) process.exit(0);

const started = Date.now();
let last = -1;
const result = await renderFile(FFMPEG, file, {
  output: values.out,
  session,
  height,
  cursor: { visible: values["no-cursor"] ? false : values.cursor ? true : undefined, size: cursorSize },
  camera: { style: zoomAnimation as CameraStyle | undefined, blur },
  onProgress: (frame, total) => {
    const pct = total ? Math.floor((100 * frame) / total / 10) * 10 : 0;
    if (pct !== last) { last = pct; process.stdout.write(`\r  rendering ${pct}%`); }
  },
});
console.log(`\rRendered ${result.frames} frames (${result.video.width}×${result.video.height} @ ${result.video.fps} fps) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
