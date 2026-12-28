// A small local web server for the editor. Listens on 127.0.0.1 only; every API call must carry the
// random token from the editor URL, so other web pages open in the browser can't use it.

import http from "node:http";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getJob, loadSession, pathsFor, runningJobFor, saveProject, startRender, StaleEditError, type Session } from "./edit.js";
import { normalizeProject } from "./project.js";
import { planZooms, ZOOM } from "./zooms.js";
import { textImage, textSpec } from "./textimage.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC: Record<string, [string, string]> = {
  "/": [path.join(ROOT, "editor", "index.html"), "text/html; charset=utf-8"],
  "/editor.css": [path.join(ROOT, "editor", "editor.css"), "text/css; charset=utf-8"],
};
const BROWSER_JS = new Set(["project.js", "motion.js", "zooms.js", "spring.js", "cursor.js", "shapes.js", "editor/app.js"]);

type Editor = { url: string; close: () => Promise<void> };
const editors = new Map<string, Promise<Editor>>();

/** Start (or reuse) the editor for a recording and return its URL. */
export function startEditor(ffmpeg: string, file: string, port = 0): Promise<Editor> {
  const key = path.resolve(file);
  let editor = editors.get(key);
  if (!editor) {
    editor = createEditor(ffmpeg, key, port);
    editors.set(key, editor);
    editor.catch(() => editors.delete(key));
  }
  return editor;
}

/** Close all running editor servers (e.g. when the MCP server exits). */
export async function closeAllEditors(): Promise<void> {
  const active = [...editors.values()];
  editors.clear();
  await Promise.allSettled(active.map(async p => (await p).close()));
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function createEditor(ffmpeg: string, file: string, port: number): Promise<Editor> {
  const token = randomUUID();
  let session: Session = await loadSession(ffmpeg, file);
  let lastJobId: string | null = null;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(body));
      };

      if (req.method === "GET" && STATIC[url.pathname]) {
        const [p, type] = STATIC[url.pathname];
        res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
        return res.end(await readFile(p));
      }
      // Compiled editor code and the shared modules it imports.
      const js = url.pathname.match(/^\/js\/((?:editor\/)?[a-z0-9-]+\.js)$/);
      if (req.method === "GET" && js && BROWSER_JS.has(js[1])) {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        return res.end(await readFile(path.join(ROOT, "dist", js[1])));
      }

      const authorized = url.searchParams.get("t") === token || req.headers["x-editor-token"] === token;
      if (!authorized) return send(403, { error: "Missing or wrong editor token. Open the editor from its full URL." });

      if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/video") return serveVideo(file, req, res);

      if (req.method === "GET" && url.pathname === "/api/session") {
        // Reload from disk so external edits (plan_zooms, render_edit, hand-edits, new takes) are picked up.
        session = await loadSession(ffmpeg, file);
        return send(200, {
          file, name: path.basename(file), video: session.video, marks: session.marks,
          pointScale: session.pointScale, project: session.project, notes: session.notes,
        });
      }

      if (req.method === "PUT" && url.pathname === "/api/project") {
        const project = normalizeProject(parseJson(await readBody(req)), session.video.durationMs);
        project.video = { width: session.video.width, height: session.video.height };
        session = { ...session, project };
        await saveProject(file, project, session.source);
        return send(200, { project });
      }

      if (req.method === "POST" && url.pathname === "/api/plan-zooms") {
        const { zoom } = parseJson((await readBody(req)) || "{}") as { zoom?: number };
        const level = Number.isFinite(zoom) ? Math.min(6, Math.max(1, zoom!)) : ZOOM.level;
        return send(200, { zooms: planZooms(session.marks, session.video.durationMs, level) });
      }

      if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/text.png") {
        const raw = req.method === "POST"
          ? parseJson(await readBody(req))
          : parseJson(url.searchParams.get("o") ?? "null");
        const candidate = raw && typeof raw === "object" ? { start: 0, end: 1, ...raw } : raw;
        const [overlay] = normalizeProject({ overlays: [candidate] }, Math.max(1, session.video.durationMs)).overlays;
        const png = await textImage(textSpec(overlay, session.video), pathsFor(file).assets);
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": req.method === "GET" ? "max-age=31536000, immutable" : "no-store",
        });
        return res.end(await readFile(png));
      }

      if (req.method === "POST" && url.pathname === "/api/export") {
        // A render started elsewhere (e.g. render_edit) loaded the edit before this save: don't report it as ours.
        const running = runningJobFor(pathsFor(file).edited);
        if (running && running.id !== lastJobId) {
          throw new HttpError(409, "Another export of this recording is already running. Export again when it finishes so your latest edits are included.");
        }
        const job = startRender(ffmpeg, file);
        lastJobId = job.id;
        return send(200, job);
      }
      if (req.method === "GET" && url.pathname === "/api/export") {
        const job = lastJobId ? getJob(lastJobId) : null;
        return send(200, job ?? { state: "idle" });
      }
      if (req.method === "POST" && url.pathname === "/api/reveal") {
        execFile("/usr/bin/open", ["-R", pathsFor(file).edited], () => {});
        return send(200, { ok: true });
      }
      send(404, { error: "Not found" });
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      const err = e as NodeJS.ErrnoException;
      const status = e instanceof HttpError ? e.status : e instanceof StaleEditError ? 409 : err.code === "ENOENT" ? 404 : 400;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}/?t=${token}`,
    close: () => new Promise(res => {
      server.close(() => res());
      server.closeAllConnections();  // a paused <video> range response would otherwise hold close() open forever
    }),
  };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON.");
  }
}

async function readBody(req: http.IncomingMessage, limit = 4 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > limit) throw new HttpError(413, "Request too large.");
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function streamFile(file: string, res: http.ServerResponse, opts?: { start: number; end: number }) {
  const stream = createReadStream(file, opts);
  const cleanup = () => { if (!stream.destroyed) stream.destroy(); };
  res.once("close", cleanup);
  stream.once("error", () => {
    if (!res.headersSent) { res.writeHead(500); res.end(); }
    else res.destroy();
  });
  stream.pipe(res);
}

/** Serve the recording with byte ranges, so the browser can seek. */
async function serveVideo(file: string, req: http.IncomingMessage, res: http.ServerResponse) {
  const { size } = await stat(file);
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (!range) {
    res.writeHead(200, { "content-type": "video/mp4", "content-length": size, "accept-ranges": "bytes" });
    if (req.method === "HEAD") return res.end();
    return streamFile(file, res);
  }
  const start = range[1] ? +range[1] : Math.max(0, size - +range[2]);
  const end = range[1] && range[2] ? Math.min(+range[2], size - 1) : size - 1;
  if (start >= size || start > end) {
    res.writeHead(416, { "content-range": `bytes */${size}` });
    return res.end();
  }
  res.writeHead(206, {
    "content-type": "video/mp4", "accept-ranges": "bytes",
    "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1,
  });
  if (req.method === "HEAD") return res.end();
  streamFile(file, res, { start, end });
}
