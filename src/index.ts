#!/usr/bin/env node
// screen-recorder-mcp: a screen recorder MCP server for macOS, for any agent.
// Records a window (or the whole main screen) while the agent works, saves what it did as marks,
// then edits and renders the take into a polished video.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, realpath, rm, mkdtemp, readFile } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { defaultRecordingsDir } from "./defaults.js";
import { getJob, loadSession, pathsFor, startRender } from "./edit.js";
import { startEditor, closeAllEditors } from "./editor-server.js";
import { children, probeVideo } from "./render.js";
import type { CursorShape, Mark, MarkKind } from "./zooms.js";

// With a command (setup, doctor, uninstall, --help), this is the installer's CLI; with none, it's the MCP server.
if (process.argv[2]) {
  const { main } = await import("./setup.js");
  process.exit(await main(process.argv.slice(2)));
}

const run = promisify(execFile);

// Desktop MCP clients start servers with a minimal PATH, so use absolute paths.
const FFMPEG = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
const OUT_DIR = process.env.RECORDINGS_DIR ?? defaultRecordingsDir();
// ScreenCaptureKit helper, built with `npm run build:helper`. Tried first; ffmpeg and screencapture are fallbacks.
const SCK = process.env.SCK_RECORDER_PATH ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "sck-recorder");
// The same helper wrapped as an app. Launched with `open`, macOS treats it as its own app for Screen Recording,
// instead of holding the node that runs this server responsible.
const SCK_APP = process.env.SCK_RECORDER_APP ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "SCKRecorder.app");
const SCK_APP_EXEC = path.join(SCK_APP, "Contents", "MacOS", "sck-recorder");
// Only a bundle with its executable can launch; a bare folder would just cost a silent startup timeout.
const hasSckApp = () => existsSync(SCK_APP_EXEC);
const statInfo = (file: string) => {
  try { const st = statSync(file); return st.isDirectory() ? "folder" : `file, ${st.size} bytes`; }
  catch (e) { return `not visible (${(e as NodeJS.ErrnoException).code ?? "error"})`; }
};
const hasSck = () => hasSckApp() || existsSync(SCK);

type Rect = { x: number; y: number; w: number; h: number };
type WindowInfo = Rect & { id: number; app: string; title: string };
type Point = { x: number; y: number };
type Recording = {
  id: string;
  file: string;
  proc: ChildProcess;
  region: Rect | null;
  scale: number;          // video pixels per point
  cropPx: Point;          // top-left of the recorded area on screen, in pixels
  pageOrigin: Point | null; // where the web page's (0,0) sits inside the region, in points
  startedAt: number;      // when ffmpeg was spawned
  firstFrameAt: number;   // when ffmpeg reported its first frame; marks are timed from here
  marks: Mark[];
  log: string;
  backend: "sck" | "ffmpeg" | "screencapture";
  rawFile?: string;       // sck writes a variable-frame-rate .sck.mp4; stop_recording turns it into the .mp4
  fps?: number;
  sckApp?: { dir: string; out: string; err: string; stop: string }; // SCKRecorder.app: its output files and stop file
  movFile?: string;       // screencapture writes a .mov; stop_recording converts it to the .mp4
  expectedW: number;      // expected video width in pixels (used to rescale screencapture marks)
};
const recordings = new Map<string, Recording>();
const starting = new Set<string>();  // target files of start_recording calls still in progress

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
const screen = $.NSScreen.screens.count > 0 ? $.NSScreen.screens.objectAtIndex(0) : $.NSScreen.mainScreen;
const f = screen.frame;
JSON.stringify({ scale: screen.backingScaleFactor, screen: { w: f.size.width, h: f.size.height }, windows });
`;

async function readScreen(): Promise<{ scale: number; screen: { w: number; h: number }; windows: WindowInfo[] }> {
  const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", JXA_WINDOWS]);
  return JSON.parse(stdout.trim());
}

// avfoundation lists cameras first, so the screen's device number varies by machine.
async function screenDevice(): Promise<{ dev: string | null; log: string }> {
  let stderr = "";
  try {
    const res = await run(FFMPEG, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""]);
    stderr = String(res.stderr ?? "");
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === "ENOENT" || err.code === "EACCES") {
      throw new Error(`Cannot run ffmpeg at "${FFMPEG}" (${err.code}). Set FFMPEG_PATH to your ffmpeg binary.`);
    }
    stderr = String(err.stderr ?? err.message ?? "");
  }
  const m = stderr.match(/\[(\d+)\] Capture screen 0/);
  return { dev: m ? m[1] : null, log: stderr };
}

// Desktop clients start this server with cwd "/", so relative paths mean the recordings folder, and ~ means home.
function recordingPath(p: string): string {
  const expanded = p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
  return path.resolve(OUT_DIR, expanded);
}

function sanitizeStem(name: string | undefined): string {
  const cleaned = (name ?? "")
    .replace(/\.mp4$/i, "")
    .replace(/[^\w.-]+/g, "_")
    .replace(/^\.+/, "");
  return cleaned || new Date().toISOString().replace(/[:.]/g, "-");
}

function clampRectToScreen(rect: Rect, screen: { w: number; h: number }): Rect {
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
  const x1 = Math.min(screen.w, rect.x + rect.w);
  const y1 = Math.min(screen.h, rect.y + rect.h);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 2 || h < 2) {
    throw new Error(
      `The selected window/region (${rect.x},${rect.y} ${rect.w}×${rect.h}) is outside the primary display (${screen.w}×${screen.h}). ` +
      "Move the window onto the main display and try again.",
    );
  }
  return { x: x0, y: y0, w, h };
}

const openDetached = (args: string[]) => {
  execFile("/usr/bin/open", args, () => {});
};

const safeWriteStdin = (proc: ChildProcess, data: string) => {
  if (proc.exitCode === null && proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
    try { proc.stdin.write(data); } catch {}
  }
};

// When the helper says recording began. It is noticed up to 0.1 s later, which would make every mark that much early.
const sckStartedAt = (log: string) => Number(log.match(/^STARTED_AT (\d+)$/m)?.[1]) || Date.now();
const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
const text = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

const VERSION: string = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;
// Sent to the agent when it connects, so it knows when to use these tools and how they fit together.
const INSTRUCTIONS = `Records a window on this Mac while you work, then turns the take into a polished video: smooth zooms on each action, \
a drawn pointer that moves like a hand, cuts, speed-ups, text and a background. Use it when the user asks for a screen recording, \
a demo or tutorial video, a walkthrough, or to show how something is done.

How to record:
1. list_windows to find the window to record (for example app "Google Chrome"). If recording fails, run check_permission.
2. start_recording with app (and title to pick one window). Set capture_cursor to false when you act through browser or \
automation tools: they don't move the real pointer, so the video gets a drawn pointer from your marks instead.
3. For every action, call mark right before it (or right after, with at_epoch_ms) with its kind (click, type, scroll, move) \
and the x, y where it happens. Marks place the zooms and the drawn pointer: an action without a mark gets neither. \
Leave a moment between steps so viewers can follow.
4. stop_recording when the task is done.
5. open_editor so the user can review and adjust the video, or render_edit (then poll render_status) to make the finished \
<name>.edited.mp4 directly. trim_idle cuts the waiting.

Files are saved in the recordings folder (${OUT_DIR}). The record_demo prompt walks through all of this for one task.`;

const server = new McpServer({ name: "screen-recorder", title: "Screen Recorder", version: VERSION }, { instructions: INSTRUCTIONS });

server.registerPrompt("record_demo", {
  title: "Record a demo video",
  description: "Record yourself doing a task on this Mac and turn it into a polished demo video",
  argsSchema: {
    task: z.string().describe("What to do on camera, e.g. 'sign up for the newsletter on example.com'"),
    app: z.string().optional().describe("The app to record, e.g. 'Google Chrome' (default: the app you'll use)"),
    finish: z.enum(["editor", "render"]).optional().describe("Open the editor at the end (default), or render the video directly"),
  },
}, ({ task, app, finish }) => ({
  messages: [{
    role: "user" as const,
    content: {
      type: "text" as const,
      text: [
        `Record a demo video of this task: ${task}`,
        "",
        "Use the screen-recorder tools:",
        `1. list_windows${app ? ` with app "${app}"` : ""} to find the window, then start_recording on it. Set capture_cursor to false if you'll act through browser or automation tools.`,
        "2. Do the task one step at a time. Right before each click, keystroke or scroll, call mark with its kind and the x, y where it happens, so the video zooms there and draws the pointer.",
        "3. Leave a short pause between steps, then stop_recording when the task is done.",
        finish === "render"
          ? "4. render_edit with trim_idle true, poll render_status until it's done, and give me the path of the finished video."
          : "4. open_editor so I can review and adjust the video, and give me its URL.",
      ].join("\n"),
    },
  }],
}));

server.registerTool("list_windows", {
  title: "List windows",
  description: "List visible windows with their app, title and bounds (in points), plus the main screen's size and Retina scale. " +
    "Call it first when recording, to find the window to pass to start_recording.",
  inputSchema: { app: z.string().optional().describe("Only windows whose app name contains this text, e.g. 'Chrome' or 'Safari'") },
}, async ({ app }) => {
  const s = await readScreen();
  const windows = app ? s.windows.filter(w => w.app.toLowerCase().includes(app.toLowerCase())) : s.windows;
  return text({ scale: s.scale, screen: s.screen, windows });
});

// --- Screen Recording permission ---
// Without it, macOS gives ffmpeg no frames (it just waits) and hides other apps' window titles.
const JXA_PERMISSION = `
ObjC.import('CoreGraphics');
let preflight = null, requested = null;
try { preflight = $.CGPreflightScreenCaptureAccess(); } catch (e) {}
try { if (preflight !== true) requested = $.CGRequestScreenCaptureAccess(); } catch (e) {}
JSON.stringify({ preflight, requested });
`;

// Who macOS may hold responsible: this server and its parents, up to the app that launched it.
async function processChain(): Promise<string[]> {
  const chain: string[] = [];
  let pid = process.pid;
  for (let i = 0; i < 8 && pid > 1; i++) {
    const { stdout } = await run("/bin/ps", ["-o", "ppid=,comm=", "-p", String(pid)]).catch(() => ({ stdout: "" }));
    const m = String(stdout).trim().match(/^(\d+)\s+(.+)$/);
    if (!m) break;
    chain.push(`${pid} ${m[2]}`);
    pid = Number(m[1]);
  }
  return chain;
}

server.registerTool("check_permission", {
  title: "Check Screen Recording permission",
  description:
    "Check whether this server may record the screen. If not, it asks macOS for access, which shows a prompt naming the program " +
    "macOS holds responsible. Also reports whether other apps' window titles are visible (hidden without the permission), " +
    "and the node and ffmpeg paths to allow in System Settings if no prompt appears.",
  inputSchema: {},
}, async () => {
  const sck = hasSck() ? await sckRun(["--check"]) : null;
  const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", JXA_PERMISSION]);
  const perm = JSON.parse(String(stdout).trim()) as { preflight: boolean | null; requested: boolean | null };
  const s = await readScreen();
  const titlesVisible = s.windows.some(w => w.title);
  // When the helper is built it does the recording (and a permission refusal there doesn't fall back), so its answer
  // decides. Window titles and preflight describe this process's chain, which can be allowed while the helper isn't.
  const granted = sck ? sck.ok : perm.preflight === true || titlesVisible;
  return text({
    granted,
    screencapturekit: sck ? (sck.ok ? sck.stdout.trim() : sck.stderr.trim().slice(0, 600)) : `helper not built at ${SCK} (npm run build:helper)`,
    helper_route: hasSckApp() ? "SCKRecorder.app via open" : hasSck() ? "sck-recorder run directly (macOS holds node responsible)" : "none",
    server_file: fileURLToPath(import.meta.url),
    sck_app: { path: SCK_APP, bundle: statInfo(SCK_APP), executable: statInfo(SCK_APP_EXEC) },
    preflight: perm.preflight,
    requested: perm.requested,
    titles_visible: titlesVisible,
    node: await realpath(process.execPath).catch(() => process.execPath),
    ffmpeg: await realpath(FFMPEG).catch(() => FFMPEG),
    process_chain: await processChain(),
    advice: granted
      ? "Screen Recording looks allowed."
      : sck && hasSckApp()
      ? "SCK Recorder isn't allowed to record. In System Settings > Privacy & Security > Screen & System Audio Recording, turn on " +
        "\"SCK Recorder\" (after a rebuild, remove the old entry with − and allow it again), then try again. No need to restart your AI app."
      : "Not allowed yet. In System Settings > Privacy & Security > Screen & System Audio Recording, turn on the app named in " +
        "macOS's prompt. If no prompt appeared, add the node and ffmpeg paths above with + (Cmd+Shift+G to paste a path). " +
        "Then quit and reopen the app that runs this server.",
  });
});

// screencapture saves a .mov; the rest of the pipeline expects an .mp4.
async function toMp4(mov: string, mp4: string): Promise<void> {
  try {
    await run(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-i", mov, "-map", "0:v:0", "-c:v", "copy", "-movflags", "+faststart", mp4]);
  } catch {
    await run(FFMPEG, [
      "-hide_banner", "-loglevel", "error", "-y", "-i", mov, "-map", "0:v:0",
      "-c:v", "h264_videotoolbox", "-b:v", "16M", "-pix_fmt", "yuv420p",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "+faststart", mp4,
    ]);
  }
  await rm(mov, { force: true });
}

const wait = (ms: number) => new Promise<"timeout">(res => setTimeout(() => res("timeout"), ms));

// --- ScreenCaptureKit helper ---
type SckWindow = WindowInfo & { onScreen: boolean };

const sleep = (ms: number) => new Promise<void>(res => setTimeout(res, ms));
const readText = (file: string) => readFile(file, "utf8").catch(() => "");

const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

// Wait for a recording SCKRecorder.app to finish its file. "ERROR capture stopped" isn't final: the helper still
// finishes the file and prints DONE. Stops early when the helper is gone without DONE.
async function waitForSckApp(io: { out: string; err: string }, ms: number): Promise<0 | 1 | "timeout"> {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(150)) {
    const o = await readText(io.out), e = await readText(io.err);
    if (/^DONE$/m.test(o)) return 0;
    if (/^ERROR(?! capture stopped)/m.test(e)) return 1;
    const pid = Number(o.match(/^PID (\d+)$/m)?.[1]);
    if (pid && !pidAlive(pid)) return /^DONE$/m.test(await readText(io.out)) ? 0 : 1;
  }
  return "timeout";
}

// Run SCKRecorder.app once and wait for it to quit: its stdout and stderr go to files, because `open` doesn't hand them back.
async function sckRunApp(args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sck-"));
  const out = path.join(dir, "out.txt"), err = path.join(dir, "err.txt");
  let openError = "";
  try {
    await run("/usr/bin/open", ["-W", "-n", "-g", "-j", "--stdout", out, "--stderr", err, SCK_APP, "--args", ...args], { timeout: timeoutMs });
  } catch (e) {
    openError = String((e as { message?: string }).message ?? e);
  }
  const stdout = await readText(out), stderr = (await readText(err)) || openError;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  // The helper always prints "PID n" first, so only its JSON answer (--check, --list) counts as success.
  const answered = stdout.split("\n").some(l => /^[[{]/.test(l.trim()));
  if (!answered) {
    // Timed out or crashed: don't leave the app running.
    const pid = Number(stdout.match(/^PID (\d+)$/m)?.[1]);
    if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
  }
  const failed = /^ERROR/m.test(stderr) || !answered;
  return { ok: !failed, stdout, stderr, code: /ERROR permission/.test(stderr) ? 3 : failed ? 1 : 0 };
}

async function sckRun(args: string[], timeoutMs = 15000): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  if (hasSckApp()) return sckRunApp(args, timeoutMs);
  try {
    const { stdout, stderr } = await run(SCK, args, { timeout: timeoutMs });
    return { ok: true, stdout: String(stdout), stderr: String(stderr), code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return { ok: false, stdout: String(err.stdout ?? ""), stderr: String(err.stderr || err.message || ""), code: typeof err.code === "number" ? err.code : null };
  }
}

// Windows from ScreenCaptureKit: includes windows on other Spaces, with titles once permission is granted.
async function sckWindows(): Promise<SckWindow[] | null> {
  if (!hasSck()) return null;
  const r = await sckRun(["--list"]);
  if (!r.ok) return null;
  const line = r.stdout.split("\n").find(l => l.trim().startsWith("["));
  try { return line ? (JSON.parse(line) as SckWindow[]) : null; } catch { return null; }
}

// ScreenCaptureKit only sends frames when something changes; the renderer wants a steady frame rate.
async function normalizeToMp4(raw: string, mp4: string, fps: number): Promise<void> {
  const input = ["-hide_banner", "-loglevel", "error", "-y", "-i", raw, "-map", "0:v:0", "-vf", `fps=${fps}`];
  const color = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
  try {
    await run(FFMPEG, [...input, "-c:v", "h264_videotoolbox", "-b:v", "16M", "-pix_fmt", "yuv420p", ...color, "-movflags", "+faststart", mp4]);
  } catch {
    await run(FFMPEG, [...input, "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", ...color, "-movflags", "+faststart", mp4]);
  }
  await rm(raw, { force: true });
}

server.registerTool("start_recording", {
  title: "Start recording",
  description:
    "Start recording a window or region of the screen. Use it when the user wants a screen recording, demo, tutorial or " +
    "walkthrough of something you do on their Mac. Returns a recording id. Then call mark for every action, and stop_recording at the end. " +
    "Region capture: anything on top of the window is recorded too, so keep the window in front. " +
    "The real mouse pointer and real clicks are recorded; clicks sent by browser tools are not, so call mark before each action. " +
    "Records with the ScreenCaptureKit helper when it's built: with app, it records that window's own pixels, so windows on top " +
    "don't show and it may sit on another Space. Falls back to ffmpeg, then macOS's screencapture. If recording fails, run check_permission.",
  inputSchema: {
    app: z.string().optional().describe("Record the largest window of this app, e.g. 'Google Chrome' or 'Safari'"),
    title: z.string().optional().describe("Narrow to a window whose title contains this text"),
    region: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional()
      .describe("Explicit region in points, top-left origin. Overrides app/title."),
    fps: z.number().int().min(10).max(60).default(30),
    name: z.string().optional().describe("File name stem; defaults to a timestamp"),
    page_origin: z.object({ x: z.number(), y: z.number() }).optional()
      .describe("Where the web page's top-left corner sits inside the recorded region, in points. Lets mark take page coordinates (space: 'page')."),
    capture_cursor: z.boolean().default(true)
      .describe("Record the real mouse pointer. Turn off when you act through browser or automation tools: they don't move the real pointer, and render_edit draws one from the marks."),
  },
}, async ({ app, title, region, fps, name, page_origin, capture_cursor }) => {
  const stem = sanitizeStem(name);
  const target = path.join(OUT_DIR, `${stem}.mp4`);
  const filesOf = (f: string) => [f, f.replace(/\.mp4$/, ".sck.mp4"), f.replace(/\.mp4$/, ".capture.mov")];
  const busy = new Set([...recordings.values()].flatMap(r => filesOf(r.file)).concat([...starting].flatMap(filesOf)));
  if (filesOf(target).some(f => busy.has(f))) {
    throw new Error(`A recording to ${target} (or one sharing its files) is already running. Stop it first, or pick another name.`);
  }
  // Reserved until this call returns, so a concurrent start with the same name can't slip past the check above.
  starting.add(target);
  try {
    return await startRecording(target, { app, title, region, fps, name, page_origin, capture_cursor });
  } finally {
    starting.delete(target);
  }
});

async function startRecording(target: string, { app, title, region, fps, page_origin, capture_cursor }: {
  app?: string; title?: string; region?: Rect; fps: number; name?: string;
  page_origin?: Point; capture_cursor: boolean;
}) {
  const s = await readScreen();
  let sckNote = "";  // why the ScreenCaptureKit helper wasn't used, when it falls back

  // 1. ScreenCaptureKit helper.
  if (hasSck()) {
    let winId: number | null = null;
    let sckRect: Rect | null = region ?? null;
    if (!region && app) {
      const list = (await sckWindows()) ?? s.windows.map(w => ({ ...w, onScreen: true }));
      const matches = list
        .filter(w => w.app.toLowerCase().includes(app.toLowerCase()))
        .filter(w => !title || w.title.toLowerCase().includes(title.toLowerCase()))
        // Visible windows first (the list also has minimized, hidden and other-Space windows), then the largest.
        .sort((a, b) => Number(b.onScreen) - Number(a.onScreen) || b.w * b.h - a.w * a.h);
      if (!matches.length) throw new Error(`No window for app "${app}"${title ? ` with title "${title}"` : ""}.`);
      const m = matches[0];
      winId = m.id;
      sckRect = { x: m.x, y: m.y, w: m.w, h: m.h };
    }
    await mkdir(OUT_DIR, { recursive: true });
    const sckFile = target;
    const raw = sckFile.replace(/\.mp4$/, ".sck.mp4");
    await rm(raw, { force: true }).catch(() => {});
    const args = [
      "--out", raw, "--fps", String(fps),
      ...(capture_cursor ? ["--cursor"] : []),
      ...(winId !== null ? ["--window-id", String(winId)]
        : sckRect ? ["--rect", `${sckRect.x},${sckRect.y},${sckRect.w},${sckRect.h}`] : []),
    ];
    if (hasSckApp()) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "sck-rec-"));
      const io = { dir, out: path.join(dir, "out.txt"), err: path.join(dir, "err.txt"), stop: path.join(dir, "stop") };
      const opener = spawn("/usr/bin/open",
        // --parent-pid: the app isn't our child, so it stops by itself if this server dies without writing the stop file.
        ["-n", "-g", "-j", "--stdout", io.out, "--stderr", io.err, SCK_APP, "--args", ...args, "--stop-file", io.stop, "--parent-pid", String(process.pid)],
        { stdio: ["ignore", "ignore", "pipe"] });
      let openerLog = "", openerExit: number | null = null;
      opener.stderr?.on("data", (d: Buffer) => { openerLog = (openerLog + d.toString()).slice(-4000); });
      opener.on("error", e => { openerLog += `\n${e.message}`; openerExit = -1; });
      opener.on("exit", c => { openerExit = c ?? -1; });
      let outcome: "started" | "permission" | "failed" = "failed";
      let appLog = "";
      for (const until = Date.now() + 12000; Date.now() < until; await sleep(100)) {
        const o = await readText(io.out), e = await readText(io.err);
        appLog = o + e;
        if (/^STARTED$/m.test(o)) { outcome = "started"; break; }
        if (/ERROR permission/.test(e)) { outcome = "permission"; break; }
        if (/^ERROR/m.test(e)) break;
        if (openerExit !== null && openerExit !== 0) { appLog += `\nopen exited with ${openerExit}: ${openerLog.trim()}`; break; }
      }
      if (outcome === "started") {
        const startedAt = sckStartedAt(appLog);
        const rec: Recording = {
          id: randomUUID().slice(0, 8), file: sckFile, proc: opener, region: sckRect, scale: s.scale,
          cropPx: sckRect ? { x: Math.round(sckRect.x * s.scale), y: Math.round(sckRect.y * s.scale) } : { x: 0, y: 0 },
          pageOrigin: page_origin ?? null,
          startedAt, firstFrameAt: startedAt, marks: [], log: appLog, backend: "sck", rawFile: raw, fps, sckApp: io,
          expectedW: sckRect ? even(sckRect.w * s.scale) : even(s.screen.w * s.scale),
        };
        recordings.set(rec.id, rec);
        return text({ id: rec.id, file: sckFile, backend: "sck (app)", window_id: winId, region_points: sckRect, scale: s.scale, fps });
      }
      writeFileSync(io.stop, "q"); // in case it's still starting
      // Give a half-started app a moment to stop, so it can't recreate the raw file after we remove it.
      await waitForSckApp(io, 3000);
      await rm(raw, { force: true }).catch(() => {});
      await rm(io.dir, { recursive: true, force: true }).catch(() => {});
      if (outcome === "permission") {
        throw new Error(
          "SCK Recorder isn't allowed to record yet. macOS should have shown a prompt for \"SCK Recorder\": allow it in " +
          "System Settings > Privacy & Security > Screen & System Audio Recording, then try again (no need to restart your AI app).\n\n" +
          appLog.slice(-800));
      }
      // Anything else (e.g. a helper built for another Mac, or a window that sends no frames): fall through to ffmpeg.
      sckNote = "SCK Recorder didn't start recording:\n" + appLog.slice(-800);
    } else {
      const sckProc = spawn(SCK, args, { stdio: ["pipe", "pipe", "pipe"] });
      sckProc.stdin?.on("error", () => {});
      let sckLog = "";
      const result = await new Promise<"started" | "permission" | "failed">(resolve => {
        let settled = false;
        const done = (r: "started" | "permission" | "failed") => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
        const timer = setTimeout(() => done("failed"), 8000);
        sckProc.stdout!.on("data", (d: Buffer) => { sckLog = (sckLog + d.toString()).slice(-20000); if (/^STARTED$/m.test(sckLog)) done("started"); });
        sckProc.stderr!.on("data", (d: Buffer) => { sckLog = (sckLog + d.toString()).slice(-20000); });
        sckProc.on("error", e => { sckLog += `\n${e.message}`; done("failed"); });
        sckProc.on("exit", c => done(c === 3 ? "permission" : "failed"));
      });
      if (result === "started") {
        const startedAt = sckStartedAt(sckLog);
        const rec: Recording = {
          id: randomUUID().slice(0, 8), file: sckFile, proc: sckProc, region: sckRect, scale: s.scale,
          cropPx: sckRect ? { x: Math.round(sckRect.x * s.scale), y: Math.round(sckRect.y * s.scale) } : { x: 0, y: 0 },
          pageOrigin: page_origin ?? null,
          startedAt, firstFrameAt: startedAt, marks: [], log: sckLog, backend: "sck", rawFile: raw, fps,
          expectedW: sckRect ? even(sckRect.w * s.scale) : even(s.screen.w * s.scale),
        };
        recordings.set(rec.id, rec);
        return text({ id: rec.id, file: sckFile, backend: "sck", window_id: winId, region_points: sckRect, scale: s.scale, fps });
      }
      if (sckProc.exitCode === null) sckProc.kill("SIGKILL");
      await rm(raw, { force: true }).catch(() => {});
      if (result === "permission") {
        throw new Error("ScreenCaptureKit says Screen Recording isn't allowed for this server. Run check_permission.\n\n" + sckLog.slice(-800));
      }
      // Anything else: fall through to ffmpeg, then screencapture.
      sckNote = "The ScreenCaptureKit helper didn't start recording:\n" + sckLog.slice(-800);
    }
  }

  let rect: Rect | null = region ?? null;
  if (!rect && app) {
    const matches = s.windows
      .filter(w => w.app.toLowerCase().includes(app.toLowerCase()))
      .filter(w => !title || w.title.toLowerCase().includes(title.toLowerCase()))
      .sort((a, b) => b.w * b.h - a.w * a.h);
    if (!matches.length) {
      throw new Error(`No visible window for app "${app}"${title ? ` with title "${title}"` : ""}.` + (sckNote ? `\n\n${sckNote}` : ""));
    }
    const { x, y, w, h } = matches[0];
    rect = { x, y, w, h };
  }
  if (rect) {
    // Keep the crop on the main screen; windows on other displays are not supported in this version.
    rect = clampRectToScreen(rect, s.screen);
  }

  await mkdir(OUT_DIR, { recursive: true });
  const file = target;
  const { dev, log: deviceLog } = await screenDevice();

  const expectedW = rect ? even(rect.w * s.scale) : even(s.screen.w * s.scale);
  let proc: ChildProcess | null = null;
  let ffmpegLog = deviceLog;
  let ffmpegOk = false;
  let firstFrameAt = 0;

  if (dev) {
    const vf = rect
      ? ["-vf", `crop=${even(rect.w * s.scale)}:${even(rect.h * s.scale)}:${even(rect.x * s.scale)}:${even(rect.y * s.scale)}`]
      : [];
    const args = [
      "-hide_banner", "-y", "-stats_period", "0.1", // frequent progress lines, so the first-frame time is accurate
      "-f", "avfoundation", "-framerate", String(fps),
      "-capture_cursor", capture_cursor ? "1" : "0", "-capture_mouse_clicks", capture_cursor ? "1" : "0",
      "-pixel_format", "nv12", "-i", `${dev}:none`,
      ...vf,
      // Hardware encoder: light on the CPU, so the capture keeps up. High bitrate keeps text sharp.
      "-c:v", "h264_videotoolbox", "-b:v", "16M", "-pix_fmt", "yuv420p",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "+faststart",
      file,
    ];
    proc = spawn(FFMPEG, args, { stdio: ["pipe", "ignore", "pipe"] });
    proc.stdin?.on("error", () => {});
    ffmpegLog = "";

    // Wait until frames are flowing, so the first mark lines up with the video.
    ffmpegOk = await new Promise<boolean>(resolve => {
      const p = proc!;
      let settled = false;
      const done = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
      const timer = setTimeout(() => done(false), 4000);
      p.on("error", e => { ffmpegLog = (ffmpegLog + `\n${e.message}`).slice(-20000); done(false); });
      p.stderr!.on("data", (d: Buffer) => {
        ffmpegLog = (ffmpegLog + d.toString()).slice(-20000);
        if (!firstFrameAt && /frame=\s*[1-9]\d*/.test(ffmpegLog)) {
          firstFrameAt = Date.now();
          done(true);
        }
      });
      p.on("exit", () => done(false));
    });
  }

  let rec: Recording;
  if (ffmpegOk && proc) {
    rec = {
      id: randomUUID().slice(0, 8), file, proc, region: rect, scale: s.scale,
      cropPx: rect ? { x: even(rect.x * s.scale), y: even(rect.y * s.scale) } : { x: 0, y: 0 },
      pageOrigin: page_origin ?? null,
      startedAt: Date.now(), firstFrameAt, marks: [], log: ffmpegLog, backend: "ffmpeg", expectedW,
    };
    recordings.set(rec.id, rec);
  } else {
    // ffmpeg's screen input uses AVFoundation, which recent macOS versions can stop feeding.
    // macOS's own screencapture uses ScreenCaptureKit, so try it before giving up.
    if (proc && proc.exitCode === null) proc.kill("SIGKILL");
    await rm(file, { force: true }).catch(() => {});
    const mov = file.replace(/\.mp4$/, ".capture.mov");
    const scRect = rect
      ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) }
      : null;
    const scArgs = [
      "-v", "-x",
      ...(capture_cursor ? ["-C", "-k"] : []),
      ...(scRect ? ["-R", `${scRect.x},${scRect.y},${scRect.w},${scRect.h}`] : []),
      mov,
    ];
    const startedAt = Date.now();
    const scProc = spawn("/usr/sbin/screencapture", scArgs, { stdio: ["pipe", "pipe", "pipe"] });
    scProc.stdin?.on("error", () => {});
    let scLog = "";
    const started = await new Promise<boolean>(resolve => {
      let settled = false;
      const done = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
      const onData = (d: Buffer) => { scLog = (scLog + d.toString()).slice(-20000); };
      scProc.stdout!.on("data", onData);
      scProc.stderr!.on("data", onData);
      scProc.on("error", e => { scLog = (scLog + `\n${e.message}`).slice(-20000); done(false); });
      const timer = setTimeout(() => done(scProc.exitCode === null), 1500);
      scProc.on("exit", () => done(false));
    });
    if (!started) {
      await rm(mov, { force: true }).catch(() => {});
      throw new Error(
        "ffmpeg got no frames in 4 s, and screencapture stopped too. That is almost always Screen Recording permission: run check_permission.\n\n" +
        (sckNote ? sckNote + "\n\n" : "") +
        "ffmpeg:\n" + ffmpegLog.slice(-800) + "\n\nscreencapture:\n" + scLog.slice(-800));
    }
    rec = {
      id: randomUUID().slice(0, 8), file, proc: scProc, region: scRect, scale: s.scale,
      cropPx: scRect ? { x: Math.round(scRect.x * s.scale), y: Math.round(scRect.y * s.scale) } : { x: 0, y: 0 },
      pageOrigin: page_origin ?? null,
      startedAt, firstFrameAt: startedAt, marks: [], log: scLog, backend: "screencapture", movFile: mov,
      expectedW: scRect ? scRect.w * s.scale : s.screen.w * s.scale,
    };
    recordings.set(rec.id, rec);
  }

  return text({
    id: rec.id, file, backend: rec.backend, region_points: rec.region, scale: s.scale, fps,
    ...(sckNote ? { sck_fallback: sckNote.slice(0, 600) } : {}),
  });
}

server.registerTool("mark", {
  title: "Mark a moment",
  description:
    "Note what is about to happen, with its time in the recording (seconds). Call it for every action during a recording, right before it, " +
    "or right after with at_epoch_ms for exact timing: take Date.now() in the page's own click or input event. " +
    "Give x and y (where the action happens) so render_edit can zoom there and draw the pointer: clicks and typing create zooms, " +
    "moves and scrolls only move the pointer.",
  inputSchema: {
    id: z.string(),
    label: z.string().describe("e.g. 'right-click MyToken.sol'"),
    kind: z.enum(["click", "double-click", "right-click", "type", "scroll", "move", "other"]).default("click"),
    x: z.number().optional(),
    y: z.number().optional(),
    space: z.enum(["region", "screen", "page"]).default("region")
      .describe("What x, y are measured from: 'region' = points from the recorded area's top-left, 'screen' = screen points, " +
        "'page' = web page pixels (needs page_origin from start_recording, or viewport_height)"),
    viewport_height: z.number().positive().optional()
      .describe("The page's window.innerHeight now. With space 'page', places the page at the bottom of the recorded window, " +
        "which stays right when a browser bar opens above the page and pushes it down."),
    at_epoch_ms: z.number().optional()
      .describe("When the action really happened, from Date.now() in the page on this Mac. Default: now, which is 1-2 s early if the action follows."),
    cursor: z.enum(["arrow", "hand", "text"]).optional()
      .describe("Pointer to draw on the target, from the page's getComputedStyle(el).cursor: pointer = hand, text = text, else arrow"),
  },
}, async ({ id, label, kind, x, y, space, viewport_height, at_epoch_ms, cursor }) => {
  const rec = recordings.get(id);
  if (!rec) throw new Error(`No active recording ${id}`);
  const now = Date.now();
  if (at_epoch_ms !== undefined && (at_epoch_ms < rec.firstFrameAt || at_epoch_ms > now + 1000)) {
    throw new Error(`at_epoch_ms ${at_epoch_ms} is outside this recording (${rec.firstFrameAt} to ${now}).`);
  }
  const ms = (at_epoch_ms ?? now) - rec.firstFrameAt;
  const mark: Mark = { t: Math.round(ms), label, kind: kind as MarkKind, ...(cursor ? { cursor: cursor as CursorShape } : {}) };
  if (x !== undefined && y !== undefined) {
    let pt: Point;
    if (space === "page") {
      const origin = viewport_height && rec.region ? { x: rec.pageOrigin?.x ?? 0, y: rec.region.h - viewport_height } : rec.pageOrigin;
      if (!origin) throw new Error("space 'page' needs viewport_height, or page_origin given to start_recording.");
      pt = { x: origin.x + x, y: origin.y + y };
    } else if (space === "screen") {
      pt = { x: x - rec.cropPx.x / rec.scale, y: y - rec.cropPx.y / rec.scale };
    } else {
      pt = { x, y };
    }
    // Stored in video pixels, which is what the renderer works in.
    mark.x = Math.round(pt.x * rec.scale);
    mark.y = Math.round(pt.y * rec.scale);
  }
  rec.marks.push(mark);
  rec.marks.sort((a, b) => a.t - b.t);
  return text({ t: +(ms / 1000).toFixed(2), video_px: mark.x !== undefined ? { x: mark.x, y: mark.y } : null });
});

server.registerTool("stop_recording", {
  title: "Stop recording",
  description: "Stop a recording, finish the MP4, and save its marks next to it as JSON. Returns both paths. " +
    "Next, open_editor lets the user review and adjust the video; render_edit makes the finished video directly.",
  inputSchema: { id: z.string() },
}, async ({ id }) => {
  const rec = recordings.get(id);
  if (!rec) throw new Error(`No active recording ${id}`);
  const seconds = +((Date.now() - rec.firstFrameAt) / 1000).toFixed(2);
  let code: number | null | "timeout" = rec.proc.exitCode;
  if (rec.sckApp) {
    // SCKRecorder.app watches for its stop file, finishes the file, prints DONE and quits.
    const io = rec.sckApp;
    writeFileSync(io.stop, "q");
    code = await waitForSckApp(io, 20000);
    if (code === "timeout") {
      const pid = Number((await readText(io.out)).match(/^PID (\d+)$/m)?.[1]);
      let signalled = false;
      if (pid) { try { process.kill(pid, "SIGINT"); signalled = true; } catch {} }
      // The helper gives itself 15 s to finish the file after a stop request.
      if (signalled) code = await waitForSckApp(io, 16000);
    }
    rec.log += await readText(io.err);
    await rm(io.dir, { recursive: true, force: true }).catch(() => {});
  } else if (code === null) {
    const exited = new Promise<number | null>(res => rec.proc.once("exit", res));
    if (rec.backend === "screencapture") {
      // screencapture -v stops cleanly and finalizes the .mov on SIGINT.
      rec.proc.kill("SIGINT");
      code = await Promise.race([exited, wait(15000)]);
    } else if (rec.backend === "sck") {
      // The helper stops on "q" + Enter and prints DONE once the file is complete.
      safeWriteStdin(rec.proc, "q\n");
      code = await Promise.race([exited, wait(20000)]);
      if (code === "timeout") {
        rec.proc.kill("SIGINT");
        code = await Promise.race([exited, wait(10000)]);
      }
    } else {
      // ffmpeg stops cleanly on 'q' and writes the MP4 index so it plays.
      safeWriteStdin(rec.proc, "q");
      code = await Promise.race([exited, wait(15000)]);
      if (code === "timeout") {
        rec.proc.kill("SIGINT");
        code = await Promise.race([exited, wait(15000)]);
      }
    }
    if (code === "timeout") rec.proc.kill("SIGKILL");
  }
  recordings.delete(id);
  const marksFile = pathsFor(rec.file).marks;
  // Mark times are in milliseconds from the first frame; positions are in video pixels.
  // They go in the hidden .screen-recorder folder: people only see the videos.
  const writeMarks = async () => (await mkdir(path.dirname(marksFile), { recursive: true }), writeFile(marksFile, JSON.stringify({
    file: rec.file, seconds, region_points: rec.region, scale: rec.scale, page_origin: rec.pageOrigin,
    time_unit: "ms", marks: rec.marks,
  }, null, 2)));
  try {
    if (rec.backend === "sck" && rec.rawFile) await normalizeToMp4(rec.rawFile, rec.file, rec.fps ?? 30);
    if (rec.backend === "screencapture" && rec.movFile) await toMp4(rec.movFile, rec.file);
  } catch (e) {
    // Never lose the session: keep the raw capture (the converters delete it only on success) and the marks.
    await writeMarks().catch(() => {});
    const kept = rec.rawFile ?? rec.movFile;
    throw new Error(
      `Couldn't finish ${rec.file} (helper exit: ${code}): ${(e as Error).message.slice(-600)}\n` +
      `The raw capture was kept at ${kept} and the marks were saved to ${marksFile}.\n\n${rec.log.slice(-800)}`);
  }
  if (rec.backend !== "ffmpeg") {
    // screencapture and ScreenCaptureKit may not record at the screen's pixel scale; rescale mark positions to the real video size.
    const info = await probeVideo(FFMPEG, rec.file).catch(() => null);
    if (info && rec.expectedW > 0) {
      const f = info.width / rec.expectedW;
      if (Math.abs(f - 1) > 0.02) {
        for (const m of rec.marks) {
          if (m.x !== undefined && m.y !== undefined) { m.x = Math.round(m.x * f); m.y = Math.round(m.y * f); }
        }
        rec.scale *= f;
      }
    }
  }
  await writeMarks();
  return text({ file: rec.file, marks_file: marksFile, seconds, backend: rec.backend, marks: rec.marks, exit: code });
});

// --- Editing ---

server.registerTool("open_editor", {
  title: "Open editor",
  description:
    "Open the video editor for a recording in the browser: preview, cut and speed up parts, adjust zooms, add text, " +
    "set a background and the pointer style, then export. Edits are saved as they're made. Returns the editor URL.",
  inputSchema: {
    file: z.string().describe("The recording's .mp4 path (relative paths are in the recordings folder)"),
    open: z.boolean().default(true).describe("Open the URL in the default browser"),
  },
}, async ({ file: given, open }) => {
  const file = recordingPath(given);
  const editor = await startEditor(FFMPEG, file);
  if (open) openDetached([editor.url]);
  return text({ url: editor.url, project_file: pathsFor(file).project });
});

server.registerTool("plan_zooms", {
  title: "Plan zooms",
  description:
    "Create (or read) the edit project for a recording and return its zooms: one per burst of clicks or typing. " +
    "Zooms can be changed in the editor (open_editor) or in the file: start/end (ms), zoom (1-6), mode ('auto' follows the marks, " +
    "'manual' holds target {x,y} in 0..1), snap, instant, disabled.",
  inputSchema: {
    file: z.string().describe("The recording's .mp4 path (relative paths are in the recordings folder)"),
    zoom: z.number().min(1).max(6).optional().describe("Zoom level for new zooms; default 2"),
    replan: z.boolean().default(false).describe("Rebuild the zooms from the marks, replacing zoom edits"),
  },
}, async ({ file: given, zoom, replan }) => {
  const file = recordingPath(given);
  const session = await loadSession(FFMPEG, file, { zoom, replan });
  return text({ project_file: pathsFor(file).project, zooms: session.project.zooms, notes: session.notes });
});

server.registerTool("render_edit", {
  title: "Render edit",
  description:
    "Render a recording with its edit (cuts, speed, zooms, text, background, drawn pointer) into <name>.edited.mp4. " +
    "Uses the recording's edit, creating it first if needed. Runs in the background: poll render_status with the returned job id. " +
    "A render already running to the same output is returned instead of starting another.",
  inputSchema: {
    file: z.string().describe("The recording's .mp4 path (relative paths are in the recordings folder)"),
    output: z.string().optional().describe("Output .mp4; a relative path is next to the recording"),
    zoom: z.number().min(1).max(6).optional().describe("Zoom level, used only when the edit is created"),
    replan: z.boolean().default(false),
    cursor: z.boolean().optional().describe("Draw the pointer and click rings (saved to the edit)"),
    cursor_size: z.number().min(0.5).max(4).optional().describe("Pointer size (saved to the edit)"),
    click_ring: z.boolean().optional().describe("Draw click rings (saved to the edit)"),
    zoom_animation: z.enum(["studio", "slow", "mellow", "quick", "rapid"]).optional()
      .describe("How zooms and pans move, like Screen Studio's zoom animation styles; new edits use studio, matched to a Screen Studio export (saved to the edit)"),
    motion_blur: z.number().min(0).max(1).optional()
      .describe("Share of each frame's movement to smear: 0 = off, 0.5 = like Screen Studio, the default for new edits (saved to the edit)"),
    trim_idle: z.boolean().default(false)
      .describe("Cut the waits between marks, only while the camera and pointer rest. Replaces the edit's clips (saved to the edit)"),
    resolution: z.enum(["source", "1080p", "1440p", "4k"]).default("source")
      .describe("Output height; the width follows the recording's shape"),
  },
}, async ({ file: given, output, zoom, replan, cursor, cursor_size, click_ring, zoom_animation, motion_blur, trim_idle, resolution }) => {
  const file = recordingPath(given);
  const job = startRender(FFMPEG, file, {
    // A relative output goes next to the recording.
    output: output ? path.resolve(path.dirname(file), output.replace(/^~(?=\/|$)/, os.homedir())) : undefined,
    zoom, replan, trimIdle: trim_idle,
    height: { source: undefined, "1080p": 1080, "1440p": 1440, "4k": 2160 }[resolution],
    cursor: { visible: cursor, size: cursor_size, clickRings: click_ring },
    camera: { style: zoom_animation, blur: motion_blur },
  });
  return text({ job: job.id, output: job.output });
});

server.registerTool("render_status", {
  title: "Render status",
  description: "Progress of a render_edit job. Poll it every few seconds until state is 'done' (then give the user the output path) or 'failed' (see error).",
  inputSchema: { job: z.string() },
}, async ({ job: id }) => {
  const job = getJob(id);
  if (!job) throw new Error(`No render job ${id}`);
  const seconds = +(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000).toFixed(1);
  const percent = job.total ? Math.round((100 * job.frame) / job.total) : 0;
  return text({ ...job, percent, seconds });
});

// Never leave ffmpeg, screencapture, or editor servers running if the client closes the server.
const stopAll = () => {
  for (const r of recordings.values()) {
    if (r.backend === "screencapture") r.proc.kill("SIGINT");
    else if (r.sckApp) { try { writeFileSync(r.sckApp.stop, "q"); } catch {} }
    else if (r.backend === "sck") safeWriteStdin(r.proc, "q\n");
    else safeWriteStdin(r.proc, "q");
  }
  for (const c of children) c.kill("SIGKILL"); // unfinished renders: their partial files are left behind, never the output
  void closeAllEditors();
};
process.on("SIGINT", () => { stopAll(); setTimeout(() => process.exit(0), 1500).unref(); });
process.on("SIGTERM", () => { stopAll(); setTimeout(() => process.exit(0), 1500).unref(); });
process.stdin.on("close", () => { stopAll(); });

await server.connect(new StdioServerTransport());
