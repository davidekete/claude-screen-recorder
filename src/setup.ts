// `screen-recorder-mcp setup | doctor | uninstall`: from a fresh install to recording in your AI app in one command.
// setup checks the Mac, installs ffmpeg if it's missing (with permission), adds the server to every MCP client it
// finds (Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, Gemini CLI, Codex) with full paths, creates the
// recordings folder, and asks macOS for Screen Recording permission.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { ReadStream } from "node:tty";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultRecordingsDir } from "./defaults.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "dist", "index.js");
const APP = path.join(ROOT, "dist", "SCKRecorder.app");
const NAME = "screen-recorder";          // the server's name in every client's config
const CLI = "screen-recorder-mcp";
const VERSION: string = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
const DOCS = "https://github.com/davidekete/screen-recorder-mcp#readme";

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint("1"), dim = paint("2"), green = paint("32"), yellow = paint("33"), red = paint("31");
const ok = (s: string) => console.log(`  ${green("✓")} ${s}`);
const warn = (s: string) => console.log(`  ${yellow("!")} ${s}`);
const fail = (s: string) => console.log(`  ${red("✗")} ${s}`);
const note = (s: string) => console.log(`    ${dim(s)}`);
const heading = (s: string) => console.log(`\n${bold(s)}`);

// --- Running and finding things ------------------------------------------------------------------------------

const run = (cmd: string, args: string[], opts: { inherit?: boolean; timeout?: number } = {}) =>
  spawnSync(cmd, args, { encoding: "utf8", stdio: opts.inherit ? "inherit" : "pipe", timeout: opts.timeout });
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const home = (...p: string[]) => path.join(os.homedir(), ...p);

function which(cmd: string): string | null {
  const dirs = [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const d of dirs) if (d && existsSync(path.join(d, cmd))) return path.join(d, cmd);
  return null;
}

/** The node to put in client configs: a stable link to this same node (one that survives `brew upgrade`), if there is one. */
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

// --- MCP clients ------------------------------------------------------------------------------------------------

type Entry = { command: string; args: string[]; env: Record<string, string> };

/** An app that can run MCP servers. `configured` gives the server path it runs, null if it isn't set up,
 *  or undefined if that can't be told. */
type Client = {
  id: string;
  aliases?: string[];
  label: string;
  installed: () => boolean;
  add: (entry: Entry) => string;      // what was done; throws on failure
  remove: () => boolean;
  configured: () => string | null | undefined;
  after?: string;                     // what to do after setup, e.g. restart the app
};

function readJson(file: string): { config: Record<string, unknown>; exists: boolean } {
  if (!existsSync(file)) return { config: {}, exists: false };
  const text = readFileSync(file, "utf8");
  try {
    const config = text.trim() ? JSON.parse(text) : {};
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("not an object");
    return { config, exists: true };
  } catch {
    throw new Error(`${file} isn't valid JSON, so it was left alone. Fix it, then run setup again.`);
  }
}

function writeWithBackup(file: string, text: string, existed: boolean) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existed) copyFileSync(file, `${file}.backup`);
  writeFileSync(file, text);
}

/** A client configured by a JSON file with servers under `key`, each shaped by `shape`. */
function jsonClient(o: {
  id: string; aliases?: string[]; label: string; file: () => string; key: string; installed: () => boolean;
  shape?: (e: Entry) => Record<string, unknown>; after?: string;
}): Client {
  const shape = o.shape ?? ((e: Entry) => ({ ...e }));
  const servers = (config: Record<string, unknown>) =>
    (config[o.key] && typeof config[o.key] === "object" ? config[o.key] : {}) as Record<string, Record<string, unknown>>;
  return {
    id: o.id, aliases: o.aliases, label: o.label, installed: o.installed, after: o.after,
    add(entry) {
      const file = o.file();
      const { config, exists } = readJson(file);
      const all = servers(config);
      const want = shape(entry);
      if (JSON.stringify(all[NAME]) === JSON.stringify(want)) return "already set up";
      all[NAME] = want;
      config[o.key] = all;
      writeWithBackup(file, `${JSON.stringify(config, null, 2)}\n`, exists);
      return exists ? `${dim(file)} (previous file saved as ${path.basename(file)}.backup)` : dim(file);
    },
    remove() {
      const file = o.file();
      const { config, exists } = readJson(file);
      const all = servers(config);
      if (!exists || !all[NAME]) return false;
      delete all[NAME];
      writeWithBackup(file, `${JSON.stringify(config, null, 2)}\n`, true);
      return true;
    },
    configured() {
      const entry = servers(readJson(o.file()).config)[NAME] as { args?: string[] } | undefined;
      return entry ? entry.args?.[0] ?? "" : null;
    },
  };
}

// Codex keeps its servers in TOML: [mcp_servers.<name>] with an [mcp_servers.<name>.env] table.
const CODEX_CONFIG = () => process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, "config.toml") : home(".codex", "config.toml");
const tomlString = (s: string) => JSON.stringify(s); // TOML basic strings use the same escapes
function withoutCodexServer(text: string): { text: string; found: boolean } {
  const lines = text.split("\n"), out: string[] = [];
  let skipping = false, found = false;
  for (const line of lines) {
    const header = line.trim().match(/^\[([^\]]+)\]$/);
    if (header) skipping = header[1] === `mcp_servers.${NAME}` || header[1].startsWith(`mcp_servers.${NAME}.`);
    if (skipping) { found = true; continue; }
    out.push(line);
  }
  return { text: out.join("\n").replace(/\n{3,}/g, "\n\n"), found };
}
const codex: Client = {
  id: "codex", label: "Codex",
  installed: () => !!which("codex") || existsSync(path.dirname(CODEX_CONFIG())) || existsSync("/Applications/Codex.app"),
  add(entry) {
    const file = CODEX_CONFIG(), exists = existsSync(file);
    const { text } = withoutCodexServer(exists ? readFileSync(file, "utf8") : "");
    const section = [
      `[mcp_servers.${NAME}]`,
      `command = ${tomlString(entry.command)}`,
      `args = [${entry.args.map(tomlString).join(", ")}]`,
      "",
      `[mcp_servers.${NAME}.env]`,
      ...Object.entries(entry.env).map(([k, v]) => `${k} = ${tomlString(v)}`),
    ].join("\n");
    const next = `${text.trimEnd()}${text.trim() ? "\n\n" : ""}${section}\n`;
    if (exists && next === readFileSync(file, "utf8")) return "already set up";
    writeWithBackup(file, next, exists);
    return exists ? `${dim(file)} (previous file saved as config.toml.backup)` : dim(file);
  },
  remove() {
    const file = CODEX_CONFIG();
    if (!existsSync(file)) return false;
    const { text, found } = withoutCodexServer(readFileSync(file, "utf8"));
    if (found) writeWithBackup(file, `${text.trimEnd()}\n`, true);
    return found;
  },
  configured() {
    const file = CODEX_CONFIG();
    if (!existsSync(file)) return null;
    const text = readFileSync(file, "utf8");
    const at = text.indexOf(`[mcp_servers.${NAME}]`);
    if (at < 0) return null;
    return text.slice(at).match(/^args\s*=\s*\[\s*"((?:[^"\\]|\\.)*)"/m)?.[1] ?? "";
  },
  after: "Restart Codex so it loads the recorder.",
};

const claudeCode: Client = {
  id: "claude-code", aliases: ["code"], label: "Claude Code",
  installed: () => !!which("claude"),
  add(entry) {
    const claude = which("claude")!;
    run(claude, ["mcp", "remove", NAME, "-s", "user"]);
    const env = Object.entries(entry.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const r = run(claude, ["mcp", "add", "-s", "user", ...env, NAME, "--", entry.command, ...entry.args]);
    if (r.status !== 0) throw new Error((r.stderr || r.stdout || "").trim().split("\n")[0] || "claude mcp add failed");
    return "all projects";
  },
  remove: () => run(which("claude")!, ["mcp", "remove", NAME, "-s", "user"]).status === 0,
  configured: () => (run(which("claude")!, ["mcp", "get", NAME]).status === 0 ? undefined : null),
};

const VSCODE_USER = () => home("Library", "Application Support", "Code", "User");

export const CLIENTS: Client[] = [
  jsonClient({
    id: "claude-desktop", aliases: ["desktop"], label: "Claude Desktop", key: "mcpServers",
    file: () => process.env.CLAUDE_DESKTOP_CONFIG ?? home("Library", "Application Support", "Claude", "claude_desktop_config.json"),
    installed: () => existsSync(home("Library", "Application Support", "Claude")) || existsSync("/Applications/Claude.app"),
    after: "Restart Claude Desktop (⌘Q, then open it again) so it loads the recorder.",
  }),
  claudeCode,
  jsonClient({
    id: "cursor", label: "Cursor", key: "mcpServers", file: () => home(".cursor", "mcp.json"),
    installed: () => existsSync(home(".cursor")) || existsSync("/Applications/Cursor.app"),
    after: "In Cursor, check Settings → MCP that screen-recorder is on.",
  }),
  jsonClient({
    id: "vscode", label: "VS Code", key: "servers", file: () => path.join(VSCODE_USER(), "mcp.json"),
    installed: () => existsSync(VSCODE_USER()) || existsSync("/Applications/Visual Studio Code.app"),
    shape: e => ({ type: "stdio", ...e }),
    after: "In VS Code, start screen-recorder from the MCP: List Servers command if it doesn't start by itself.",
  }),
  jsonClient({
    id: "windsurf", label: "Windsurf", key: "mcpServers", file: () => home(".codeium", "windsurf", "mcp_config.json"),
    installed: () => existsSync(home(".codeium", "windsurf")) || existsSync("/Applications/Windsurf.app"),
    after: "Restart Windsurf, or refresh its MCP servers, so it loads the recorder.",
  }),
  jsonClient({
    id: "gemini", label: "Gemini CLI", key: "mcpServers", file: () => home(".gemini", "settings.json"),
    installed: () => !!which("gemini") || existsSync(home(".gemini")),
  }),
  codex,
];

// --- Flags -------------------------------------------------------------------------------------------------------

type Flags = { yes: boolean; clients: Map<string, boolean>; permission: boolean; recordings?: string };

function clientById(id: string): Client | undefined {
  return CLIENTS.find(c => c.id === id || c.aliases?.includes(id));
}

function parse(args: string[]): Flags {
  const f: Flags = { yes: false, clients: new Map(), permission: true };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const flag = a.match(/^--(no-)?([a-z-]+)$/);
    if (a === "-y" || a === "--yes") f.yes = true;
    else if (a === "--no-permission") f.permission = false;
    else if (a === "--recordings") f.recordings = args[++i];
    else if (a === "--only") {
      const ids = (args[++i] ?? "").split(",").map(s => s.trim()).filter(Boolean);
      for (const c of CLIENTS) f.clients.set(c.id, false);
      for (const id of ids) {
        const c = clientById(id);
        if (!c) throw new Error(`Unknown app: ${id}. Known: ${CLIENTS.map(c => c.id).join(", ")}`);
        f.clients.set(c.id, true);
      }
    }
    else if (flag && clientById(flag[2])) f.clients.set(clientById(flag[2])!.id, !flag[1]);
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
async function confirm(question: string, flags: Pick<Flags, "yes">, byDefault = true): Promise<boolean> {
  const tty = terminal();
  if (flags.yes || !tty) return byDefault;
  const rl = createInterface({ input: tty, output: process.stdout });
  const answer = (await rl.question(`  ${bold("?")} ${question} ${dim(byDefault ? "[Y/n]" : "[y/N]")} `)).trim().toLowerCase();
  rl.close();
  return answer ? answer.startsWith("y") : byDefault;
}

// --- Checks ------------------------------------------------------------------------------------------------

type Mac = { major: number; version: string; arm: boolean };
function checkMac(): Mac {
  const version = run("/usr/bin/sw_vers", ["-productVersion"]).stdout?.trim() || "unknown";
  const major = Number(version.split(".")[0]) || 0;
  const arm = os.arch() === "arm64";
  if (process.platform !== "darwin") throw new Error(`${CLI} only runs on macOS.`);
  if (major >= 15 && arm) ok(`macOS ${version} on Apple silicon`);
  else warn(`macOS ${version}${arm ? "" : " on Intel"}: the ScreenCaptureKit recorder needs macOS 15+ on Apple silicon, so recording falls back to ffmpeg`);
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= 20) ok(`Node ${process.versions.node}`);
  else fail(`Node ${process.versions.node}: needs Node 20 or later`);
  return { major, version, arm };
}

async function ensureFfmpeg(flags: Pick<Flags, "yes">, install: boolean): Promise<string | null> {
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
  const dir = mkdtempSync(path.join(os.tmpdir(), "srm-check-"));
  const out = path.join(dir, "out"), err = path.join(dir, "err");
  run("/usr/bin/open", ["-W", "-n", "-g", "-j", "--stdout", out, "--stderr", err, APP, "--args", "--check"], { timeout: 60000 });
  const stdout = existsSync(out) ? readFileSync(out, "utf8") : "", stderr = existsSync(err) ? readFileSync(err, "utf8") : "";
  rmSync(dir, { recursive: true, force: true });
  const answered = stdout.split("\n").some(l => /^[[{]/.test(l.trim()));
  return { granted: answered && !/^ERROR/m.test(stderr), detail: stderr.trim().split("\n")[0] ?? "" };
}

async function checkPermission(mac: Mac, flags: Pick<Flags, "yes">, ask: boolean): Promise<boolean> {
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

/** The pre-rename package, if it's still installed globally: its commands would clash with this one's aliases. */
function oldPackage(): string | null {
  const bin = which("claude-screen-recorder");
  if (!bin) return null;
  const dir = path.resolve(path.dirname(real(bin)), "..");
  try { return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).name === "claude-screen-recorder" ? dir : null; }
  catch { return null; }
}

// --- Commands -------------------------------------------------------------------------------------------------

async function setup(flags: Flags): Promise<number> {
  console.log(`${bold(CLI)} ${dim(`v${VERSION}`)} setup`);
  heading("Checking your Mac");
  const mac = checkMac();
  const ffmpeg = await ensureFfmpeg(flags, true);
  if (oldPackage()) {
    warn("The old claude-screen-recorder package is still installed. Remove it with: npm uninstall -g claude-screen-recorder");
  }

  const recordings = path.resolve((flags.recordings ?? defaultRecordingsDir()).replace(/^~(?=\/|$)/, os.homedir()));
  mkdirSync(recordings, { recursive: true });
  ok(`Recordings go to ${dim(recordings)}`);

  heading("Adding it to your AI apps");
  const entry: Entry = {
    command: stableNode(),
    args: [SERVER],
    env: { FFMPEG_PATH: ffmpeg ?? "/opt/homebrew/bin/ffmpeg", RECORDINGS_DIR: recordings },
  };
  const done: Client[] = [];
  for (const c of CLIENTS) {
    const asked = flags.clients.get(c.id);
    const installed = c.installed();
    if (asked === false || (asked === undefined && !installed)) continue;
    if (asked && !installed) { fail(`${c.label} doesn't seem to be installed`); continue; }
    if (asked === undefined && !await confirm(`Add it to ${c.label}?`, flags)) continue;
    try { ok(`${c.label}: ${c.add(entry)}`); done.push(c); } catch (e) { fail(`${c.label}: ${(e as Error).message}`); }
  }
  if (!done.length) {
    warn("Not added to any app. For any MCP client, add a stdio server with:");
  } else {
    note("For any other MCP client, add a stdio server with:");
  }
  note(`command: ${entry.command}`);
  note(`args:    ${entry.args[0]}`);
  note(`env:     FFMPEG_PATH=${entry.env.FFMPEG_PATH}  RECORDINGS_DIR=${entry.env.RECORDINGS_DIR}`);

  heading("Screen Recording permission");
  const allowed = flags.permission ? await checkPermission(mac, flags, true) : (warn("Skipped"), true);

  heading(ffmpeg && allowed ? green("Ready") : yellow("Almost ready"));
  if (!ffmpeg) note(`Install ffmpeg, then run \`${CLI} doctor\`.`);
  if (!allowed) note(`Allow SCK Recorder in System Settings, then run \`${CLI} doctor\` to check.`);
  for (const c of done) if (c.after) note(c.after);
  console.log(`\n  Try asking your agent: ${bold("“Record the Chrome window while you search example.com, then open the editor.”")}`);
  console.log(dim(`  Docs: ${DOCS}\n`));
  return ffmpeg ? 0 : 1;
}

async function doctor(): Promise<number> {
  console.log(`${bold(CLI)} ${dim(`v${VERSION}`)} doctor`);
  heading("Your Mac");
  const mac = checkMac();
  const ffmpeg = await ensureFfmpeg({ yes: false }, false);
  existsSync(APP) ? ok(`Recorder helper ${dim(APP)}`) : warn("Recorder helper not built: recording falls back to ffmpeg");
  if (oldPackage()) warn("The old claude-screen-recorder package is still installed: npm uninstall -g claude-screen-recorder");

  heading("AI apps");
  let any = false;
  for (const c of CLIENTS) {
    if (!c.installed()) continue;
    let server: string | null | undefined;
    try { server = c.configured(); } catch (e) { fail(`${c.label}: ${(e as Error).message}`); continue; }
    if (server === null) { note(`${c.label}: not set up (run \`${CLI} setup\` to add it)`); continue; }
    any = true;
    if (server && server !== SERVER) warn(`${c.label} runs a different copy: ${server} (run \`${CLI} setup\` to point it here)`);
    else ok(`${c.label} is set up`);
  }
  if (!any) warn(`No app is set up yet: run \`${CLI} setup\``);

  heading("Screen Recording permission");
  const allowed = await checkPermission(mac, { yes: false }, false);
  console.log();
  return ffmpeg && allowed ? 0 : 1;
}

async function uninstall(): Promise<number> {
  console.log(`${bold(CLI)} uninstall`);
  for (const c of CLIENTS) {
    if (!c.installed()) continue;
    try { if (c.remove()) ok(`Removed from ${c.label}`); } catch (e) { fail(`${c.label}: ${(e as Error).message}`); }
  }
  note(`Your recordings are kept. To remove the program too: npm uninstall -g ${CLI}`);
  return 0;
}

const HELP = `${CLI} ${VERSION}

  ${CLI} setup       Set up everything: ffmpeg, your AI apps, Screen Recording permission
  ${CLI} doctor      Check the install without changing anything
  ${CLI} uninstall   Remove it from every AI app

Setup adds the recorder to these apps when it finds them (asking first):
  ${CLIENTS.map(c => `${c.id} (${c.label})`).join(", ")}

Setup options:
  -y, --yes                Answer yes to every question
  --only <apps>            Only these apps, e.g. --only cursor,vscode
  --<app> / --no-<app>     Add to this app, or don't, e.g. --no-claude-desktop
  --recordings <folder>    Where recordings go (default: ~/Movies/screen-recordings)
  --no-permission          Skip the Screen Recording check

Run with no command, it's the MCP server itself (that's how your AI app starts it).
Also: ${CLI}-editor <file.mp4>, ${CLI}-render <file.mp4>`;

/** Run a CLI command; returns the exit code. */
export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  try {
    if (command === "--version" || command === "-v") { console.log(VERSION); return 0; }
    if (command === "--help" || command === "-h" || command === "help") { console.log(HELP); return 0; }
    if (command === "setup") return await setup(parse(rest));
    if (command === "doctor") return await doctor();
    if (command === "uninstall") return await uninstall();
    console.error(`Unknown command: ${command}\n\n${HELP}`);
    return 2;
  } catch (e) {
    fail((e as Error).message);
    return 1;
  } finally {
    if (input && input !== process.stdin) (input as ReadStream).destroy();
  }
}
