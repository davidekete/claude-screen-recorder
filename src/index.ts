#!/usr/bin/env node
// Screen recorder MCP server for macOS.
// Records a window (or the whole main screen) with ffmpeg's avfoundation input,
// so Claude can start a recording, drive a browser, stop it, and pull the MP4.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);

// Claude desktop starts MCP servers with a minimal PATH, so use absolute paths.
const FFMPEG = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
const OUT_DIR = process.env.RECORDINGS_DIR ?? path.join(os.homedir(), "Movies", "claude-recordings");

type Rect = { x: number; y: number; w: number; h: number };
type WindowInfo = Rect & { id: number; app: string; title: string };
type Mark = { t: number; label: string };
type Recording = {
  id: string;
  file: string;
  proc: ChildProcess;
  region: Rect | null;
  startedAt: number;      // when ffmpeg was spawned
  firstFrameAt: number;   // when ffmpeg reported its first frame; marks are timed from here
  marks: Mark[];
  log: string;
};
const recordings = new Map<string, Recording>();

// --- Windows and screen, via JXA (no extra installs, no Accessibility permission) ---
// Window titles come back empty until the app running this server has Screen Recording permission.
const JXA_WINDOWS = `
ObjC.import('CoreGraphics');
ObjC.import('AppKit');
const raw = $.CGWindowListCopyWindowInfo(1 | 16, 0); // on-screen only, no desktop elements
const list = ObjC.deepUnwrap(ObjC.castRefToObject(raw)) || [];
const windows = list
  .filter(w => w.kCGWindowLayer === 0 && w.kCGWindowBounds && w.kCGWindowBounds.Width > 80)
  .map(w => ({ id: w.kCGWindowNumber, app: w.kCGWindowOwnerName || '', title: w.kCGWindowName || '',
               x: w.kCGWindowBounds.X, y: w.kCGWindowBounds.Y, w: w.kCGWindowBounds.Width, h: w.kCGWindowBounds.Height }));
const screen = $.NSScreen.mainScreen;
const f = screen.frame;
JSON.stringify({ scale: screen.backingScaleFactor, screen: { w: f.size.width, h: f.size.height }, windows });
`;

async function readScreen(): Promise<{ scale: number; screen: { w: number; h: number }; windows: WindowInfo[] }> {
  const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", JXA_WINDOWS]);
  return JSON.parse(stdout.trim());
}

// avfoundation lists cameras first, so the screen's device number varies by machine.
async function screenDevice(): Promise<string> {
  const res: { stderr?: string } = await run(FFMPEG, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""])
    .catch((e: { stderr?: string }) => e);
  const m = String(res.stderr ?? "").match(/\[(\d+)\] Capture screen 0/);
  if (!m) throw new Error("ffmpeg found no 'Capture screen 0'. Allow Screen Recording for Claude in System Settings > Privacy & Security, then restart Claude.");
  return m[1];
}

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
const text = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

const server = new McpServer({ name: "screen-recorder", version: "0.1.0" });

server.registerTool("list_windows", {
  title: "List windows",
  description: "List visible windows with their app, title and bounds (in points), plus the main screen's size and Retina scale.",
  inputSchema: { app: z.string().optional().describe("Only windows whose app name contains this text, e.g. 'Claude' or 'Chrome'") },
}, async ({ app }) => {
  const s = await readScreen();
  const windows = app ? s.windows.filter(w => w.app.toLowerCase().includes(app.toLowerCase())) : s.windows;
  return text({ scale: s.scale, screen: s.screen, windows });
});

server.registerTool("start_recording", {
  title: "Start recording",
  description:
    "Start recording the main screen, cropped to one window or a region. Returns a recording id. " +
    "Region capture: anything on top of the window is recorded too, so keep the window in front. " +
    "The real mouse pointer and real clicks are recorded; clicks sent by browser tools are not, so call mark before each action.",
  inputSchema: {
    app: z.string().optional().describe("Record the largest window of this app, e.g. 'Claude' or 'Google Chrome'"),
    title: z.string().optional().describe("Narrow to a window whose title contains this text"),
    region: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional()
      .describe("Explicit region in points, top-left origin. Overrides app/title."),
    fps: z.number().int().min(10).max(60).default(30),
    name: z.string().optional().describe("File name stem; defaults to a timestamp"),
  },
}, async ({ app, title, region, fps, name }) => {
  const s = await readScreen();
  let rect: Rect | null = region ?? null;
  if (!rect && app) {
    const matches = s.windows
      .filter(w => w.app.toLowerCase().includes(app.toLowerCase()))
      .filter(w => !title || w.title.toLowerCase().includes(title.toLowerCase()))
      .sort((a, b) => b.w * b.h - a.w * a.h);
    if (!matches.length) throw new Error(`No visible window for app "${app}"${title ? ` with title "${title}"` : ""}.`);
    const { x, y, w, h } = matches[0];
    rect = { x, y, w, h };
  }
  if (rect) {
    // Keep the crop on the main screen; windows on other displays are not supported in this version.
    const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
    rect = { x, y, w: Math.min(rect.w, s.screen.w - x), h: Math.min(rect.h, s.screen.h - y) };
  }

  await mkdir(OUT_DIR, { recursive: true });
  const stem = (name ?? new Date().toISOString().replace(/[:.]/g, "-")).replace(/[^\w.-]+/g, "_");
  const file = path.join(OUT_DIR, `${stem}.mp4`);
  const dev = await screenDevice();

  const vf = rect
    ? ["-vf", `crop=${even(rect.w * s.scale)}:${even(rect.h * s.scale)}:${even(rect.x * s.scale)}:${even(rect.y * s.scale)}`]
    : [];
  const args = [
    "-hide_banner", "-y",
    "-f", "avfoundation", "-framerate", String(fps), "-capture_cursor", "1", "-capture_mouse_clicks", "1",
    "-pixel_format", "nv12", "-i", `${dev}:none`,
    ...vf,
    // Hardware encoder: light on the CPU, so the capture keeps up. High bitrate keeps text sharp.
    "-c:v", "h264_videotoolbox", "-b:v", "16M", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    file,
  ];
  const proc = spawn(FFMPEG, args, { stdio: ["pipe", "ignore", "pipe"] });
  const rec: Recording = { id: randomUUID().slice(0, 8), file, proc, region: rect, startedAt: Date.now(), firstFrameAt: 0, marks: [], log: "" };
  recordings.set(rec.id, rec);

  // Wait until frames are flowing, so the first mark lines up with the video.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ffmpeg did not start recording within 8 s:\n" + rec.log.slice(-1500))), 8000);
    proc.stderr!.on("data", (d: Buffer) => {
      rec.log = (rec.log + d.toString()).slice(-20000);
      if (!rec.firstFrameAt && /frame=\s*\d+/.test(rec.log)) {
        rec.firstFrameAt = Date.now();
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("exit", code => {
      if (!rec.firstFrameAt) { clearTimeout(timer); reject(new Error(`ffmpeg exited (${code}) before recording:\n` + rec.log.slice(-1500))); }
    });
  }).catch(e => { recordings.delete(rec.id); proc.kill("SIGKILL"); throw e; });

  return text({ id: rec.id, file, region_points: rect, scale: s.scale, fps });
});

server.registerTool("mark", {
  title: "Mark a moment",
  description: "Note what is about to happen, with its time in the recording (seconds). Call it right before each action, with where it happens, so the edit can zoom and draw a pointer there.",
  inputSchema: {
    id: z.string(),
    label: z.string().describe("e.g. 'right-click MyToken.sol at 120,340 (page px)'"),
  },
}, async ({ id, label }) => {
  const rec = recordings.get(id);
  if (!rec) throw new Error(`No active recording ${id}`);
  const t = +((Date.now() - rec.firstFrameAt) / 1000).toFixed(2);
  rec.marks.push({ t, label });
  return text({ t });
});

server.registerTool("stop_recording", {
  title: "Stop recording",
  description: "Stop a recording, finish the MP4, and save its marks next to it as JSON. Returns both paths.",
  inputSchema: { id: z.string() },
}, async ({ id }) => {
  const rec = recordings.get(id);
  if (!rec) throw new Error(`No active recording ${id}`);
  const seconds = +((Date.now() - rec.firstFrameAt) / 1000).toFixed(2);
  const exited = new Promise<number | null>(res => rec.proc.on("exit", res));
  rec.proc.stdin!.write("q");      // ffmpeg's own clean stop: writes the file's index so it plays
  const code = await Promise.race([exited, new Promise<null>(res => setTimeout(() => res(null), 15000))]);
  if (code === null) rec.proc.kill("SIGINT");
  recordings.delete(id);
  const marksFile = rec.file.replace(/\.mp4$/, ".marks.json");
  await writeFile(marksFile, JSON.stringify({ file: rec.file, seconds, region_points: rec.region, marks: rec.marks }, null, 2));
  return text({ file: rec.file, marks_file: marksFile, seconds, marks: rec.marks, ffmpeg_exit: code });
});

// Never leave ffmpeg running if Claude closes the server.
const stopAll = () => { for (const r of recordings.values()) r.proc.stdin?.write("q"); };
process.on("SIGINT", () => { stopAll(); setTimeout(() => process.exit(0), 1500); });
process.on("SIGTERM", () => { stopAll(); setTimeout(() => process.exit(0), 1500); });

await server.connect(new StdioServerTransport());
