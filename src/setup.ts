// `claude-screen-recorder setup | doctor | uninstall`: from a fresh install to recording in Claude in one command.
// setup checks the Mac, installs ffmpeg if it's missing (with permission), adds the server to Claude Desktop and
// Claude Code with full paths, creates the recordings folder, and asks macOS for Screen Recording permission.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { ReadStream } from "node:tty";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "dist", "index.js");
const APP = path.join(ROOT, "dist", "SCKRecorder.app");
const NAME = "screen-recorder";
const VERSION: string = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const DESKTOP_CONFIG = process.env.CLAUDE_DESKTOP_CONFIG
  ?? path.join(os.homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
const SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint("1"), dim = paint("2"), green = paint("32"), yellow = paint("33"), red = paint("31");
const ok = (s: string) => console.log(`  ${green("✓")} ${s}`);
const warn = (s: string) => console.log(`  ${yellow("!")} ${s}`);
const fail = (s: string) => console.log(`  ${red("✗")} ${s}`);
const note = (s: string) => console.log(`    ${dim(s)}`);
const heading = (s: string) => console.log(`\n${bold(s)}`);

type Flags = { yes: boolean; desktop?: boolean; code?: boolean; permission: boolean; recordings?: string };

function parse(args: string[]): Flags {
  const f: Flags = { yes: false, permission: true };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-y" || a === "--yes") f.yes = true;
    else if (a === "--desktop") f.desktop = true;
    else if (a === "--no-desktop") f.desktop = false;
    else if (a === "--code") f.code = true;
    else if (a === "--no-code") f.code = false;
    else if (a === "--no-permission") f.permission = false;
    else if (a === "--recordings") f.recordings = args[++i];
    else throw new Error(`Unknown option: ${a}`);
  }
  return f;
}

// --- Asking ------------------------------------------------------------------------------------------------

let input: NodeJS.ReadableStream | null | undefined;
function terminal(): NodeJS.ReadableStream | null {
  if (input !== undefined) return input;
  if (process.stdin.isTTY) return (input = process.stdin);
  try { return (input = new ReadStream(openSync("/dev/tty", "r"))); } catch { return (input = null); } // piped from curl
}
async function confirm(question: string, flags: Flags, byDefault = true): Promise<boolean> {
  const tty = terminal();
  if (flags.yes || !tty) return byDefault;
  const rl = createInterface({ input: tty, output: process.stdout });
  const answer = (await rl.question(`  ${bold("?")} ${question} ${dim(byDefault ? "[Y/n]" : "[y/N]")} `)).trim().toLowerCase();
  rl.close();
  return answer ? answer.startsWith("y") : byDefault;
}

// --- Finding things ----------------------------------------------------------------------------------------

const run = (cmd: string, args: string[], opts: { inherit?: boolean; timeout?: number } = {}) =>
  spawnSync(cmd, args, { encoding: "utf8", stdio: opts.inherit ? "inherit" : "pipe", timeout: opts.timeout });
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

function which(cmd: string): string | null {
  const dirs = [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const d of dirs) if (d && existsSync(path.join(d, cmd))) return path.join(d, cmd);
  return null;
}

/** The node to put in Claude's config: a stable link to this same node (one that survives `brew upgrade`), if there is one. */
function stableNode(): string {
  const me = real(process.execPath);
  for (const c of [which("node"), "/opt/homebrew/bin/node", "/usr/local/bin/node"]) if (c && real(c) === me) return c;
  return process.execPath;
}

function findFfmpeg(): string | null {
  for (const c of [process.env.FFMPEG_PATH, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", which("ffmpeg")]) {
    if (c && existsSync(c)) return c;
  }
  return null;
}

// --- Checks ------------------------------------------------------------------------------------------------

type Mac = { major: number; version: string; arm: boolean };
function checkMac(): Mac {
  const version = run("/usr/bin/sw_vers", ["-productVersion"]).stdout?.trim() || "unknown";
  const major = Number(version.split(".")[0]) || 0;
  const arm = os.arch() === "arm64";
  if (process.platform !== "darwin") throw new Error("claude-screen-recorder only runs on macOS.");
  if (major >= 15 && arm) ok(`macOS ${version} on Apple silicon`);
  else warn(`macOS ${version}${arm ? "" : " on Intel"}: the ScreenCaptureKit recorder needs macOS 15+ on Apple silicon, so recording falls back to ffmpeg`);
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= 20) ok(`Node ${process.versions.node}`);
  else fail(`Node ${process.versions.node}: needs Node 20 or later`);
  return { major, version, arm };
}

async function ensureFfmpeg(flags: Flags, install: boolean): Promise<string | null> {
  const found = findFfmpeg();
  if (found) { ok(`ffmpeg ${dim(found)}`); return found; }
  const brew = which("brew");
  if (install && brew && await confirm("ffmpeg isn't installed. Install it with Homebrew now?", flags)) {
    console.log(dim("    brew install ffmpeg"));
    run(brew, ["install", "ffmpeg"], { inherit: true });
    const now = findFfmpeg();
    if (now) { ok(`ffmpeg ${dim(now)}`); return now; }
  }
  fail("ffmpeg not found");
  note(brew ? "Install it with: brew install ffmpeg" : "Install Homebrew (https://brew.sh), then: brew install ffmpeg");
  return null;
}

function appCheck(): { granted: boolean; detail: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "csr-check-"));
  const out = path.join(dir, "out"), err = path.join(dir, "err");
  run("/usr/bin/open", ["-W", "-n", "-g", "-j", "--stdout", out, "--stderr", err, APP, "--args", "--check"], { timeout: 60000 });
  const stdout = existsSync(out) ? readFileSync(out, "utf8") : "", stderr = existsSync(err) ? readFileSync(err, "utf8") : "";
  rmSync(dir, { recursive: true, force: true });
  const answered = stdout.split("\n").some(l => /^[[{]/.test(l.trim()));
  return { granted: answered && !/^ERROR/m.test(stderr), detail: stderr.trim().split("\n")[0] ?? "" };
}

async function checkPermission(mac: Mac, flags: Flags, ask: boolean): Promise<boolean> {
  if (!existsSync(APP) || !mac.arm || mac.major < 15) {
    warn("Screen Recording permission: macOS asks on the first recording");
    return true;
  }
  const { granted } = appCheck();
  if (granted) { ok("Screen Recording allowed for SCK Recorder"); return true; }
  fail("Screen Recording isn't allowed for SCK Recorder yet");
  note("Turn on \"SCK Recorder\" in System Settings → Privacy & Security → Screen & System Audio Recording.");
  if (ask && await confirm("Open that page in System Settings now?", flags)) run("/usr/bin/open", [SETTINGS_URL]);
  return false;
}

// --- Claude clients -------------------------------------------------------------------------------------------

type Entry = { command: string; args: string[]; env: Record<string, string> };

function readDesktop(): { config: Record<string, unknown>; exists: boolean } {
  if (!existsSync(DESKTOP_CONFIG)) return { config: {}, exists: false };
  const text = readFileSync(DESKTOP_CONFIG, "utf8");
  try {
    const config = text.trim() ? JSON.parse(text) : {};
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("not an object");
    return { config, exists: true };
  } catch {
    throw new Error(`${DESKTOP_CONFIG} isn't valid JSON, so it was left alone. Fix it, then run setup again.`);
  }
}
const desktopInstalled = () => existsSync(path.dirname(DESKTOP_CONFIG)) || existsSync("/Applications/Claude.app");

function writeDesktop(config: Record<string, unknown>, existed: boolean) {
  mkdirSync(path.dirname(DESKTOP_CONFIG), { recursive: true });
  if (existed) copyFileSync(DESKTOP_CONFIG, `${DESKTOP_CONFIG}.backup`);
  writeFileSync(DESKTOP_CONFIG, `${JSON.stringify(config, null, 2)}\n`);
}

function addToDesktop(entry: Entry) {
  const { config, exists } = readDesktop();
  const servers = (config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {}) as Record<string, unknown>;
  const before = JSON.stringify(servers[NAME]);
  servers[NAME] = entry;
  config.mcpServers = servers;
  if (before === JSON.stringify(entry)) { ok("Claude Desktop already set up"); return; }
  writeDesktop(config, exists);
  ok(`Added to Claude Desktop ${dim(DESKTOP_CONFIG)}`);
  if (exists) note(`Your previous config is saved as ${path.basename(DESKTOP_CONFIG)}.backup`);
}

function addToCode(entry: Entry): boolean {
  const claude = which("claude")!;
  run(claude, ["mcp", "remove", NAME, "-s", "user"]);
  const env = Object.entries(entry.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const r = run(claude, ["mcp", "add", "-s", "user", ...env, NAME, "--", entry.command, ...entry.args]);
  if (r.status === 0) { ok("Added to Claude Code (all projects)"); return true; }
  fail(`Couldn't add it to Claude Code: ${(r.stderr || r.stdout || "").trim().split("\n")[0]}`);
  return false;
}

// --- Commands -------------------------------------------------------------------------------------------------

async function setup(flags: Flags): Promise<number> {
  console.log(`${bold("claude-screen-recorder")} ${dim(`v${VERSION}`)} setup`);
  heading("Checking your Mac");
  const mac = checkMac();
  const ffmpeg = await ensureFfmpeg(flags, true);

  const recordings = path.resolve((flags.recordings ?? path.join(os.homedir(), "Movies", "claude-recordings")).replace(/^~(?=\/|$)/, os.homedir()));
  mkdirSync(recordings, { recursive: true });
  ok(`Recordings go to ${dim(recordings)}`);

  heading("Adding it to Claude");
  const entry: Entry = {
    command: stableNode(),
    args: [SERVER],
    env: { FFMPEG_PATH: ffmpeg ?? "/opt/homebrew/bin/ffmpeg", RECORDINGS_DIR: recordings },
  };
  let added = 0;
  const wantDesktop = flags.desktop ?? (desktopInstalled() && await confirm("Add it to Claude Desktop?", flags));
  if (wantDesktop) {
    try { addToDesktop(entry); added++; } catch (e) { fail((e as Error).message); }
  }
  const hasCode = !!which("claude");
  const wantCode = flags.code ?? (hasCode && await confirm("Add it to Claude Code?", flags));
  if (wantCode) {
    if (hasCode) { if (addToCode(entry)) added++; } else fail("Claude Code isn't installed (no `claude` command)");
  }
  if (!added) {
    warn("Not added to any Claude app. To add it by hand, use:");
    note(`command: ${entry.command}`);
    note(`args:    ${entry.args[0]}`);
    note(`env:     FFMPEG_PATH=${entry.env.FFMPEG_PATH}  RECORDINGS_DIR=${entry.env.RECORDINGS_DIR}`);
  }

  heading("Screen Recording permission");
  const allowed = flags.permission ? await checkPermission(mac, flags, true) : (warn("Skipped"), true);

  heading(ffmpeg && allowed ? green("Ready") : yellow("Almost ready"));
  if (!ffmpeg) note("Install ffmpeg, then run `claude-screen-recorder doctor`.");
  if (!allowed) note("Allow SCK Recorder in System Settings, then run `claude-screen-recorder doctor` to check.");
  if (wantDesktop) note("Restart Claude Desktop (⌘Q, then open it again) so it loads the recorder.");
  console.log(`\n  Try asking Claude: ${bold("“Record the Chrome window while you search example.com, then open the editor.”")}`);
  console.log(dim(`  Docs: https://github.com/davidekete/claude-screen-recorder#readme\n`));
  return ffmpeg ? 0 : 1;
}

async function doctor(): Promise<number> {
  console.log(`${bold("claude-screen-recorder")} ${dim(`v${VERSION}`)} doctor`);
  heading("Your Mac");
  const mac = checkMac();
  const ffmpeg = await ensureFfmpeg({ yes: false, permission: true }, false);
  existsSync(APP) ? ok(`Recorder helper ${dim(APP)}`) : warn("Recorder helper not built: recording falls back to ffmpeg");

  heading("Claude");
  let desktop: Entry | undefined;
  try { desktop = (readDesktop().config.mcpServers as Record<string, Entry> | undefined)?.[NAME]; } catch (e) { fail((e as Error).message); }
  if (!desktop) warn("Not in Claude Desktop's config");
  else if (desktop.args?.[0] !== SERVER) warn(`Claude Desktop runs a different copy: ${desktop.args?.[0]}`);
  else ok("Claude Desktop is set up");
  if (desktop && desktop.command && !existsSync(desktop.command)) fail(`Claude Desktop's node is missing: ${desktop.command} (run setup again)`);
  if (which("claude")) {
    const r = run(which("claude")!, ["mcp", "get", NAME]);
    r.status === 0 ? ok("Claude Code is set up") : warn("Not in Claude Code");
  }

  heading("Screen Recording permission");
  const allowed = await checkPermission(mac, { yes: false, permission: true }, false);
  console.log();
  return ffmpeg && allowed ? 0 : 1;
}

async function uninstall(flags: Flags): Promise<number> {
  console.log(`${bold("claude-screen-recorder")} uninstall`);
  try {
    const { config, exists } = readDesktop();
    const servers = config.mcpServers as Record<string, unknown> | undefined;
    if (exists && servers?.[NAME]) {
      delete servers[NAME];
      writeDesktop(config, true);
      ok("Removed from Claude Desktop");
    }
  } catch (e) { fail((e as Error).message); }
  if (which("claude") && run(which("claude")!, ["mcp", "remove", NAME, "-s", "user"]).status === 0) ok("Removed from Claude Code");
  note("Your recordings are kept. To remove the program too: npm uninstall -g claude-screen-recorder");
  void flags;
  return 0;
}

const HELP = `claude-screen-recorder ${VERSION}

  claude-screen-recorder setup       Set up everything: ffmpeg, Claude Desktop, Claude Code, permission
  claude-screen-recorder doctor      Check the install without changing anything
  claude-screen-recorder uninstall   Remove it from Claude Desktop and Claude Code

Setup options:
  -y, --yes                Answer yes to every question
  --desktop / --no-desktop Add to Claude Desktop, or don't (default: ask if it's installed)
  --code / --no-code       Add to Claude Code, or don't (default: ask if it's installed)
  --recordings <folder>    Where recordings go (default: ~/Movies/claude-recordings)
  --no-permission          Skip the Screen Recording check

Run with no command, it's the MCP server itself (that's how Claude starts it).
Also: claude-screen-recorder-editor <file.mp4>, claude-screen-recorder-render <file.mp4>`;

/** Run a CLI command; returns the exit code. */
export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  try {
    if (command === "--version" || command === "-v") { console.log(VERSION); return 0; }
    if (command === "--help" || command === "-h" || command === "help") { console.log(HELP); return 0; }
    if (command === "setup") return await setup(parse(rest));
    if (command === "doctor") return await doctor();
    if (command === "uninstall") return await uninstall(parse(rest));
    console.error(`Unknown command: ${command}\n\n${HELP}`);
    return 2;
  } catch (e) {
    fail((e as Error).message);
    return 1;
  } finally {
    if (input && input !== process.stdin) (input as ReadStream).destroy();
  }
}
