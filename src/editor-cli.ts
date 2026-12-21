#!/usr/bin/env node
// Open the editor for a recording:  claude-screen-recorder-editor <recording.mp4> [--port 4321] [--no-open]

import { parseArgs } from "node:util";
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { startEditor } from "./editor-server.js";

const FFMPEG = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: "string" }, "no-open": { type: "boolean", default: false } },
});
const file = positionals[0];
if (!file) {
  console.error("usage: claude-screen-recorder-editor <recording.mp4> [--port 4321] [--no-open]");
  process.exit(2);
}
let port = 0;
if (values.port !== undefined) {
  port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`--port must be an integer from 0 to 65535 (got "${values.port}").`);
    process.exit(2);
  }
}
try {
  await access(file);
  const editor = await startEditor(FFMPEG, file, port);
  console.log(`Editor: ${editor.url}\nEdits are saved as you make them. Press Ctrl+C to stop.`);
  if (!values["no-open"]) execFile("/usr/bin/open", [editor.url], () => {});
} catch (e) {
  console.error(`Error: ${(e as Error).message}`);
  process.exit(1);
}
