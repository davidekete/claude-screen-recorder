// Files around a recording. Only the videos show in the recordings folder; the working files
// live in a hidden .screen-recorder folder beside them:
//   name.mp4                            the recording
//   name.edited.mp4                     the render
//   .screen-recorder/name.marks.json    written by stop_recording
//   .screen-recorder/name.edit.json     the edit: cuts, speeds, zooms, text, background, cursor
//   .screen-recorder/name.edit-assets/  cached text images
// Before 0.3.1 these sat beside the video; they're moved into the hidden folder the first time
// the recording is opened. (name.zooms.json from version 0.2 is read once, to start the edit project.)

import { readFile, writeFile, access, stat, rename, unlink, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { renderProject, probeVideo, type VideoInfo } from "./render.js";
import { planZooms, readPlan, ZOOM, type Mark } from "./zooms.js";
import { defaultProject, normalizeProject, trimIdle, type CameraSettings, type CursorSettings, type EditProject } from "./project.js";

export const DATA_DIR = ".screen-recorder";

export const pathsFor = (file: string) => {
  const stem = file.replace(/\.mp4$/i, "");
  const hidden = path.join(path.dirname(stem), DATA_DIR, path.basename(stem));
  return {
    dataDir: path.join(path.dirname(stem), DATA_DIR),
    marks: `${hidden}.marks.json`,
    project: `${hidden}.edit.json`,
    assets: `${hidden}.edit-assets`,
    edited: `${stem}.edited.mp4`,
    legacyZooms: `${stem}.zooms.json`,
  };
};

const exists = (p: string) => access(p).then(() => true, () => false);

/** Move working files that versions before 0.3.1 kept beside the video into the hidden folder. */
export async function tidyRecording(file: string): Promise<void> {
  const paths = pathsFor(file);
  const stem = file.replace(/\.mp4$/i, "");
  const moves: [string, string][] = [
    [`${stem}.marks.json`, paths.marks],
    [`${stem}.edit.json`, paths.project],
    [`${stem}.edit-assets`, paths.assets],
  ];
  for (const [from, to] of moves) {
    if (!(await exists(from)) || (await exists(to))) continue;
    await mkdir(paths.dataDir, { recursive: true });
    await rename(from, to).catch(() => {});
  }
}

export type MarksFile = {
  file: string;
  seconds: number;
  scale?: number;           // video pixels per point
  time_unit?: "ms";         // absent in version 0.1 files, which used seconds
  marks: Mark[];            // x, y in video pixels
};

export async function readMarks(file: string): Promise<MarksFile | null> {
  await tidyRecording(file);
  const p = pathsFor(file).marks;
  if (!(await exists(p))) return null;
  const data = JSON.parse(await readFile(p, "utf8")) as MarksFile;
  if (!Array.isArray(data.marks)) throw new Error(`${p} has no marks array.`);
  data.marks = data.marks.filter(m => m && typeof m === "object" && Number.isFinite(m.t));
  // Files from version 0.1 stored mark times in seconds.
  if (data.time_unit !== "ms") data.marks = data.marks.map(m => ({ ...m, t: m.t * 1000 }));
  return data;
}

/** Identifies the recording a project was made for, so a new take with the same name starts fresh. */
export type Fingerprint = { bytes: number; modified: number };
async function fingerprint(file: string): Promise<Fingerprint> {
  const s = await stat(file);
  return { bytes: s.size, modified: Math.round(s.mtimeMs) };
}
const sameTake = (a: Fingerprint, b: Fingerprint) => a.bytes === b.bytes && a.modified === b.modified;

/** Thrown when saving an edit made for a take that has since been replaced by a new recording. */
export class StaleEditError extends Error {
  constructor() { super("The recording changed since this edit was loaded. Reload to start editing the new take."); }
}

export type Session = {
  file: string; video: VideoInfo; marks: Mark[]; pointScale: number; project: EditProject; notes: string[];
  source: Fingerprint;      // the take this session was loaded for
};

/** Load (or create) everything needed to edit or render a recording. */
export async function loadSession(ffmpeg: string, file: string, opts: { zoom?: number; replan?: boolean; trimIdle?: boolean } = {}): Promise<Session> {
  const paths = pathsFor(file);
  await tidyRecording(file);
  const [video, marksFile, source] = await Promise.all([probeVideo(ffmpeg, file), readMarks(file), fingerprint(file)]);
  const marks = marksFile?.marks ?? [];
  const notes: string[] = [];
  const plan = () => planZooms(marks, video.durationMs, opts.zoom ?? ZOOM.level);

  let project: EditProject | null = null;
  let changed = false;
  if (await exists(paths.project)) {
    const saved = JSON.parse(await readFile(paths.project, "utf8"));
    if (saved?.source && !sameTake(saved.source, source)) {
      const kept = paths.project.replace(/\.json$/, `.previous-${Date.now()}.json`);
      await rename(paths.project, kept);
      notes.push(`The recording changed since the edit was made, so a new edit was started. The old one is in ${kept}.`);
    } else {
      project = normalizeProject(saved, video.durationMs);
    }
  }
  if (!project) {
    let zooms = null;
    if (await exists(paths.legacyZooms)) {
      const [zs, vs] = await Promise.all([stat(paths.legacyZooms), stat(file)]);
      if (zs.mtimeMs >= vs.mtimeMs) zooms = readPlan(JSON.parse(await readFile(paths.legacyZooms, "utf8"))).zooms;
    }
    project = defaultProject({ width: video.width, height: video.height }, video.durationMs, zooms ?? plan());
    changed = true;
  }
  if (opts.replan) {
    project.zooms = plan();
    changed = true;
  }
  if (opts.trimIdle) {
    project.clips = trimIdle(marks, project.zooms, video.durationMs, marksFile?.scale ?? 2, project.camera?.style);
    changed = true;
  }
  project.video = { width: video.width, height: video.height };
  if (changed) await saveProject(file, project, source);
  return { file, video, marks, pointScale: marksFile?.scale ?? 2, project, notes, source };
}

const saveQueues = new Map<string, Promise<void>>();

/**
 * Atomically write the project file, serialized per recording so concurrent saves never corrupt it.
 * Pass `take` (the session's fingerprint) to refuse saving an old take's edit over a new recording.
 */
export function saveProject(file: string, project: EditProject, take?: Fingerprint): Promise<void> {
  const target = path.resolve(pathsFor(file).project);
  const prev = saveQueues.get(target) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`;
    const current = await fingerprint(file);
    if (take && !sameTake(take, current)) throw new StaleEditError();
    const payload = JSON.stringify({ ...project, source: current }, null, 2);
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(tmp, payload);
      await rename(tmp, target);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  });
  saveQueues.set(target, next);
  const done = () => { if (saveQueues.get(target) === next) saveQueues.delete(target); };
  next.then(done, done);  // the caller handles the rejection; this branch must not leave one unhandled
  return next;
}

// --- Render jobs ----------------------------------------------------------------------------------

export type RenderJob = {
  id: string;
  file: string;
  output: string;
  state: "running" | "done" | "failed";
  frame: number;
  total: number;
  startedAt: number;
  finishedAt?: number;
  error?: string;
};

export type RenderOptions = {
  output?: string;
  zoom?: number;
  replan?: boolean;
  trimIdle?: boolean;                 // replace the clips with ones that skip the waits between actions
  height?: number;                    // output height in pixels; default: the recording's own size
  cursor?: Partial<CursorSettings>;   // overrides saved into the edit before rendering
  camera?: Partial<CameraSettings>;   // zoom animation style override, saved the same way
  session?: Session;                  // optional pre-loaded session to avoid re-probing
  onProgress?: (frame: number, total: number) => void;
};

const jobs = new Map<string, RenderJob>();
export const getJob = (id: string) => jobs.get(id);
/** The render currently writing to `output`, if any. */
export const runningJobFor = (output: string) =>
  [...jobs.values()].find(j => j.state === "running" && j.output === path.resolve(output));

function pruneJobs() {
  if (jobs.size <= 100) return;
  for (const [id, job] of jobs) {
    if (job.state !== "running") jobs.delete(id);
    if (jobs.size <= 100) break;
  }
}

/** Render in the background. A render already running to the same output is returned instead of a second one. */
export function startRender(ffmpeg: string, file: string, opts: RenderOptions = {}): RenderJob {
  const resolvedInput = path.resolve(file);
  const output = path.resolve(opts.output ?? pathsFor(file).edited);
  if (output === resolvedInput) {
    throw new Error("Render output path must be different from the input recording.");
  }
  const running = [...jobs.values()].find(j => j.state === "running" && j.output === output);
  if (running) return running;
  pruneJobs();
  const job: RenderJob = { id: randomUUID().slice(0, 8), file: resolvedInput, output, state: "running", frame: 0, total: 0, startedAt: Date.now() };
  jobs.set(job.id, job);
  renderFile(ffmpeg, resolvedInput, { ...opts, output }, job)
    .then(() => { job.state = "done"; })
    .catch((e: Error) => { job.state = "failed"; job.error = e.message.slice(-3000); })
    .finally(() => { job.finishedAt = Date.now(); });
  return job;
}

export async function renderFile(ffmpeg: string, file: string, opts: RenderOptions, job?: RenderJob) {
  const resolvedInput = path.resolve(file);
  const output = path.resolve(opts.output ?? pathsFor(file).edited);
  if (output === resolvedInput) {
    throw new Error("Render output path must be different from the input recording.");
  }
  const session = opts.session ?? await loadSession(ffmpeg, file, opts);
  const overrides = Object.fromEntries(Object.entries(opts.cursor ?? {}).filter(([, v]) => v !== undefined));
  const cameraOverrides = Object.fromEntries(Object.entries(opts.camera ?? {}).filter(([, v]) => v !== undefined));
  if (Object.keys(overrides).length || Object.keys(cameraOverrides).length) {
    session.project = normalizeProject({
      ...session.project,
      cursor: { ...session.project.cursor, ...overrides },
      camera: { ...session.project.camera, ...cameraOverrides },
    }, session.video.durationMs);
    await saveProject(file, session.project, session.source);
  }
  return renderProject({
    ffmpeg,
    input: file,
    output,
    project: session.project,
    marks: session.marks,
    pointScale: session.pointScale,
    assetsDir: pathsFor(file).assets,
    video: session.video,
    height: opts.height,
    onProgress: (frame, total) => {
      if (job) { job.frame = frame; job.total = total; }
      opts.onProgress?.(frame, total);
    },
  });
}
