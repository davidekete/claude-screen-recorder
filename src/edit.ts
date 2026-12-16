// Files around a recording, and the zoom plan / render steps that use them:
//   name.mp4          the recording
//   name.marks.json   written by stop_recording
//   name.zooms.json   the zoom plan: generated once, then safe to edit by hand
//   name.edited.mp4   the render

import { readFile, writeFile, access } from "node:fs/promises";
import { renderEdit, probeVideo } from "./render.js";
import { planZooms, readPlan, ZOOM, type Mark, type ZoomPlan } from "./zooms.js";

export const pathsFor = (file: string) => {
  const stem = file.replace(/\.mp4$/i, "");
  return { marks: `${stem}.marks.json`, zooms: `${stem}.zooms.json`, edited: `${stem}.edited.mp4` };
};

const exists = (p: string) => access(p).then(() => true, () => false);

export type MarksFile = {
  file: string;
  seconds: number;
  scale?: number;           // video pixels per point
  time_unit?: "ms";         // absent in version 0.1 files, which used seconds
  marks: Mark[];            // x, y in video pixels
};

export async function readMarks(file: string): Promise<MarksFile> {
  const p = pathsFor(file).marks;
  if (!(await exists(p))) throw new Error(`No marks file at ${p}. It is written by stop_recording.`);
  const data = JSON.parse(await readFile(p, "utf8")) as MarksFile;
  if (!Array.isArray(data.marks)) throw new Error(`${p} has no marks array.`);
  // Files from version 0.1 stored mark times in seconds.
  if (data.time_unit !== "ms") data.marks = data.marks.map(m => ({ ...m, t: m.t * 1000 }));
  return data;
}

/** Return the zoom plan for a recording, creating it from the marks if there is none yet (or `replan`). */
export async function planFor(ffmpeg: string, file: string, opts: { zoom?: number; replan?: boolean } = {}) {
  const { zooms: zoomsPath } = pathsFor(file);
  if (!opts.replan && (await exists(zoomsPath))) {
    return { path: zoomsPath, created: false, plan: readPlan(JSON.parse(await readFile(zoomsPath, "utf8"))) };
  }
  const [{ marks }, video] = await Promise.all([readMarks(file), probeVideo(ffmpeg, file)]);
  const plan: ZoomPlan = {
    version: 1,
    video: { width: video.width, height: video.height },
    zooms: planZooms(marks, video.durationMs, opts.zoom ?? ZOOM.level),
  };
  await writeFile(zoomsPath, JSON.stringify(plan, null, 2));
  return { path: zoomsPath, created: true, plan };
}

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
  zooms?: number;
};

export type EditOptions = {
  output?: string; zoom?: number; replan?: boolean; cursor?: boolean; cursorSize?: number; clickRing?: boolean;
  onProgress?: (frame: number, total: number) => void;
};

export async function renderFile(ffmpeg: string, file: string, opts: EditOptions, job?: RenderJob) {
  const [{ plan }, marksFile] = await Promise.all([planFor(ffmpeg, file, opts), readMarks(file)]);
  if (job) job.zooms = plan.zooms.filter(z => !z.disabled).length;
  return renderEdit({
    ffmpeg,
    input: file,
    output: opts.output ?? pathsFor(file).edited,
    marks: marksFile.marks,
    plan,
    pointScale: marksFile.scale ?? 2,
    cursor: opts.cursor ?? true,
    cursorSize: opts.cursorSize ?? 1.5,
    clickRing: opts.clickRing ?? true,
    onProgress: (frame, total) => {
      if (job) { job.frame = frame; job.total = total; }
      opts.onProgress?.(frame, total);
    },
  });
}
