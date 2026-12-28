// The browser editor. It draws the preview from the same motion track as the renderer (camera, pointer,
// rings, text timing), so what plays here is what exports.

import { TimeMap, contentRect, newId, newOverlay, LIMITS, FONTS, type CameraStyle, type EditProject, type FontKey, type Smoothing, type TextOverlay } from "../project.js";
import { computeTrack, backdropSampler, cursorShadow, overlayOutSpan, RING_COLOR, type FrameState, type Track } from "../motion.js";
import { SHAPES, rotated, type Poly } from "../shapes.js";
import { positioned, panFromPoint, ZOOM, type Mark, type ZoomRange } from "../zooms.js";

type SessionData = {
  file: string; name: string;
  video: { width: number; height: number; fps: number; durationMs: number };
  marks: Mark[]; pointScale: number; project: EditProject; notes: string[];
};
type Kind = "clip" | "zoom" | "text";
type Selection = { kind: Kind; id: string } | null;
type Job = { state: "idle" | "running" | "done" | "failed"; frame?: number; total?: number; error?: string; output?: string };

// --- Server ---------------------------------------------------------------------------------------

const token = new URLSearchParams(location.search).get("t") ?? "";
async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "x-editor-token": token, "content-type": "application/json" } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body as T;
}

// --- DOM helpers ----------------------------------------------------------------------------------

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k in el) (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const ICONS = {
  play: '<svg viewBox="0 0 24 24" class="is-play"><path class="fill" d="M7 5.2v13.6a1 1 0 0 0 1.5.86l11-6.8a1 1 0 0 0 0-1.72l-11-6.8A1 1 0 0 0 7 5.2Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><rect class="fill" x="6" y="5" width="4.2" height="14" rx="1.2"/><rect class="fill" x="13.8" y="5" width="4.2" height="14" rx="1.2"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
  chevron: '<svg viewBox="0 0 24 24"><path d="m7 10 5 5 5-5"/></svg>',
  split: '<svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8 7.5 19 17M8 16.5 19 7"/></svg>',
  wand: '<svg viewBox="0 0 24 24"><path d="m4 20 11-11M14 4v3M18.5 5.5l-2 2M20 10h-3M12.5 5.5l1.5 1.5"/></svg>',
  zoom: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 7V5h14v2M12 5v14M9 19h6"/></svg>',
} as const;
/** An inline icon (our own static SVG strings, never user text). */
function icon(name: keyof typeof ICONS, cls = "icon") {
  const s = h("span", { class: cls, "aria-hidden": "true" });
  s.innerHTML = ICONS[name];
  s.style.display = "inline-flex";
  return s;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const fmt = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
};
const fmtShort = (ms: number) => (ms >= 60000 ? fmt(ms).replace(/\.\d+$/, "") : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`);

// --- State ----------------------------------------------------------------------------------------

let S!: SessionData;
let project!: EditProject;
let map!: TimeMap;
let track: Track | null = null;
let selection: Selection = null;
let playhead = 0;      // output ms
let playing = false;
let playClip = 0;
let pps = 90; // timeline pixels per second
let userScaled = false; // until the timeline zoom is changed, the timeline fits its width
const undoStack: string[] = [];
const redoStack: string[] = [];
let lastKey = "";
let lastKeyAt = 0;

const video = $<HTMLVideoElement>("video");
const canvas = $<HTMLCanvasElement>("preview");
const ctx = canvas.getContext("2d")!;
const scroller = $("timeline-scroll");
const inner = $("timeline-inner");
const ruler = $("ruler");
const lanes: Record<Kind, HTMLElement> = {
  clip: inner.querySelector('[data-lane="clip"]')!,
  zoom: inner.querySelector('[data-lane="zoom"]')!,
  text: inner.querySelector('[data-lane="text"]')!,
};
const inspector = $("inspector");
const PAD = 12; // timeline left inset, so the first handle can be grabbed

// --- Project changes, history, saving ---------------------------------------------------------------

const clone = (p: EditProject): EditProject => structuredClone(p);

/** Replace the project. Changes with the same key in quick succession (a slider drag) are one undo step. */
function setProject(next: EditProject, opts: { key?: string; inspector?: boolean } = {}) {
  const now = performance.now();
  const coalesce = !!opts.key && opts.key === lastKey && now - lastKeyAt < 1500;
  if (!coalesce) {
    undoStack.push(JSON.stringify(project));
    if (undoStack.length > 300) undoStack.shift();
  }
  redoStack.length = 0;
  lastKey = opts.key ?? "";
  lastKeyAt = now;
  applyProject(next, opts.inspector !== false);
}

function edit(fn: (p: EditProject) => void, opts: { key?: string; inspector?: boolean } = {}) {
  const next = clone(project);
  fn(next);
  setProject(next, opts);
}

function applyProject(next: EditProject, rebuildInspector: boolean) {
  if (playing) pause();
  project = next;
  map = new TimeMap(project.clips);
  track = null;
  playhead = Math.min(playhead, map.duration);
  if (selection && !selectedItem()) selection = null;
  renderTimeline();
  if (rebuildInspector) renderInspector();
  $<HTMLButtonElement>("undo").disabled = !undoStack.length;
  $<HTMLButtonElement>("redo").disabled = !redoStack.length;
  scheduleSave();
  requestDraw();
}

function undo() {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(JSON.stringify(project));
  lastKey = "";
  applyProject(JSON.parse(prev), true);
}
function redo() {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(JSON.stringify(project));
  lastKey = "";
  applyProject(JSON.parse(next), true);
}

let saveTimer = 0;
let saveQueue: Promise<void> = Promise.resolve();
let flashTimer = 0;
let editRev = 0;
let savedRev = 0;
let saveError: string | null = null;
let saveInFlight = false;
function setStatus(text: string, error = false) {
  const el = $("save-state");
  el.textContent = text;
  el.classList.toggle("error", error);
}
function refreshSaveStatus() {
  if (saveError) setStatus(`Not saved: ${saveError}`, true);
  else if (saveInFlight) setStatus("Saving…");
  else if (editRev !== savedRev) setStatus("Unsaved changes");
  else setStatus("Saved");
}
function flash(text: string) {
  setStatus(text, true);
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => { flashTimer = 0; refreshSaveStatus(); }, 2600);
}
function scheduleSave() {
  editRev++;
  saveError = null;
  if (!flashTimer) refreshSaveStatus();
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => { void save().catch(() => {}); }, 400);
}
function save(): Promise<void> {
  clearTimeout(saveTimer);
  const rev = editRev;
  const body = JSON.stringify(project);
  const run = saveQueue.then(async () => {
    saveInFlight = true;
    saveError = null;
    if (!flashTimer) refreshSaveStatus();
    try {
      await api("/api/project", { method: "PUT", body });
      savedRev = Math.max(savedRev, rev);
    } catch (e) {
      saveError = (e as Error).message;
      throw e;
    } finally {
      saveInFlight = false;
      if (!flashTimer) refreshSaveStatus();
    }
  });
  saveQueue = run.catch(() => {});
  return run;
}

// --- Selection ------------------------------------------------------------------------------------

function listFor(kind: Kind, p = project): { id?: string; start: number; end: number }[] {
  return kind === "clip" ? p.clips : kind === "zoom" ? p.zooms : p.overlays;
}
function selectedItem() {
  if (!selection) return null;
  return listFor(selection.kind).find(i => i.id === selection!.id) ?? null;
}
function select(next: Selection) {
  selection = next;
  renderTimeline();
  renderInspector();
  requestDraw();
}

// --- Motion track and time ---------------------------------------------------------------------------

function getTrack() {
  if (!track) track = computeTrack(project, S.marks, S.video.fps, S.pointScale);
  return track;
}
function frameAt(out: number): FrameState {
  const t = getTrack();
  return t.frames[clamp(Math.floor((out * t.fps) / 1000 + 1e-6), 0, t.frames.length - 1)];
}
function setPlayhead(out: number) {
  playhead = clamp(out, 0, map.duration);
  requestDraw();
}

// --- Playback ---------------------------------------------------------------------------------------

function setPlaybackRate(speed: number) {
  try { video.playbackRate = speed; } catch {}
}

function play() {
  if (playhead >= map.duration - 1) playhead = 0;
  playClip = map.clipIndexAtOut(playhead);
  video.currentTime = map.outToSrc(playhead) / 1000;
  setPlaybackRate(project.clips[playClip].speed);
  playing = true;
  video.play().catch(() => pause());
  updatePlayButton();
  requestDraw();
}
function pause() {
  playing = false;
  video.pause();
  updatePlayButton();
  requestDraw();
}
function togglePlay() { playing ? pause() : play(); }
function updatePlayButton() {
  const b = $("play");
  b.replaceChildren(icon(playing ? "pause" : "play"));
  b.setAttribute("aria-label", playing ? "Pause" : "Play");
}

/** While playing, follow the video and hop over cuts. */
function followVideo() {
  const c = project.clips[playClip];
  const src = video.currentTime * 1000;
  if (src >= c.end - 0.5 || video.ended) {
    const next = project.clips[playClip + 1];
    if (!next) { playhead = map.duration; pause(); return; }
    playClip++;
    if (Math.abs(next.start - c.end) > 1) video.currentTime = next.start / 1000;
    setPlaybackRate(next.speed);
    playhead = map.outStarts[playClip];
  } else {
    playhead = map.outStarts[playClip] + Math.max(0, src - c.start) / c.speed;
  }
}

// --- Preview ----------------------------------------------------------------------------------------

let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    if (!S) return;
    if (playing) followVideo();
    draw();
    updatePlayhead();
    if (playing) requestDraw();
  });
}

function layoutCanvas() {
  if (!S) return;
  const r = $("preview-wrap").getBoundingClientRect();
  const { width: W, height: H } = project.video;
  const wide = window.matchMedia("(min-width: 1024px)").matches;
  const availW = Math.max(50, r.width - 56), availH = wide ? Math.max(50, r.height - 56) : Infinity; // .preview-wrap padding
  const scale = Math.min(availW / W, availH / H);
  const cssW = Math.floor(W * scale), cssH = Math.floor(H * scale);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.min(W, Math.round(cssW * dpr));
  canvas.height = Math.min(H, Math.round(cssH * dpr));
  requestDraw();
}

function seekVideo(src: number) {
  if (Math.abs(video.currentTime * 1000 - src) > 2 && !video.seeking) video.currentTime = src / 1000;
  else if (video.seeking) pendingSeek = src;
}
let pendingSeek: number | null = null;
video.addEventListener("seeked", () => {
  if (pendingSeek !== null && !playing) { const s = pendingSeek; pendingSeek = null; seekVideo(s); }
  requestDraw();
  pickerRedraw?.();
});
video.addEventListener("loadeddata", () => requestDraw());

function roundRectPath(c: CanvasRenderingContext2D, x: number, y: number, w: number, hh: number, r: number) {
  c.beginPath();
  c.roundRect(x, y, w, hh, r);
}

let backdrop: { key: string; canvas: HTMLCanvasElement } | null = null;
function getBackdrop() {
  const key = `${JSON.stringify(project.background)}:${canvas.width}x${canvas.height}`;
  if (backdrop?.key === key) return backdrop.canvas;
  const w = canvas.width, hh = canvas.height;
  const off = document.createElement("canvas");
  off.width = w; off.height = hh;
  const g = off.getContext("2d")!;
  const img = g.createImageData(w, hh);
  const sample = backdropSampler(project);
  const sx = project.video.width / w, sy = project.video.height / hh;
  for (let j = 0, o = 0; j < hh; j++) {
    for (let i = 0; i < w; i++, o += 4) {
      const [r, gg, b] = sample((i + 0.5) * sx, (j + 0.5) * sy);
      img.data[o] = r; img.data[o + 1] = gg; img.data[o + 2] = b; img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  backdrop = { key, canvas: off };
  return off;
}

function polygons(polys: Poly[], x: number, y: number, s: number) {
  const p = new Path2D();
  for (const poly of polys) {
    poly.forEach(([px, py], i) => (i ? p.lineTo(x + px * s, y + py * s) : p.moveTo(x + px * s, y + py * s)));
    p.closePath();
  }
  return p;
}

let overlayBoxes: { id: string; x: number; y: number; w: number; h: number }[] = [];

function draw() {
  const { width: W, height: H } = project.video;
  const k = canvas.width / W;
  const st = frameAt(playhead);
  if (!playing) seekVideo(st.src);

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const z = k * st.scale;
  ctx.setTransform(z, 0, 0, z, -st.left * z, -st.top * z);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const c = contentRect(project);
  const drawVideo = () => { if (video.readyState >= 2) ctx.drawImage(video, c.x, c.y, c.width, c.height); };
  if (project.background.enabled) {
    ctx.drawImage(getBackdrop(), 0, 0, W, H);
    ctx.save();
    roundRectPath(ctx, c.x, c.y, c.width, c.height, Math.min(project.background.radius, c.width / 2, c.height / 2));
    ctx.clip();
    drawVideo();
    ctx.restore();
  } else drawVideo();

  for (const ring of st.rings) {
    ctx.beginPath();
    ctx.arc(ring.x, ring.y, ring.radius, 0, Math.PI * 2);
    ctx.strokeStyle = RING_COLOR;
    ctx.globalAlpha = ring.opacity;
    ctx.lineWidth = ring.thickness;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  if (st.cursor) {
    const { x, y, scale, press, angle, shape } = st.cursor;
    const layers = SHAPES[shape].map(l => ({ white: l.white, polys: rotated(l.polys, angle) }));
    const sh = cursorShadow(press);
    ctx.globalAlpha = sh.opacity;
    ctx.fillStyle = "#000";
    ctx.fill(polygons(layers[0].polys, x, y + sh.offset * scale, scale));
    ctx.globalAlpha = 1;
    for (const l of layers) {
      ctx.fillStyle = l.white ? "#fff" : "#000";
      ctx.fill(polygons(l.polys, x, y, scale));
    }
  }

  // Text stays fixed on screen, above the camera.
  ctx.setTransform(k, 0, 0, k, 0, 0);
  overlayBoxes = [];
  for (const { index, alpha } of st.overlays) {
    const o = project.overlays[index];
    const img = overlayImage(o);
    if (!img) continue;
    const w = img.naturalWidth, hh = img.naturalHeight, x = o.x * W - w / 2, y = o.y * H - hh / 2;
    ctx.globalAlpha = alpha;
    ctx.drawImage(img, x, y, w, hh);
    ctx.globalAlpha = 1;
    overlayBoxes.push({ id: o.id, x, y, w, h: hh });
    if (selection?.kind === "text" && selection.id === o.id) {
      ctx.setLineDash([6 / k, 4 / k]);
      ctx.lineWidth = 1.5 / k;
      ctx.strokeStyle = "#ffffff";
      ctx.strokeRect(x - 3 / k, y - 3 / k, w + 6 / k, hh + 6 / k);
      ctx.setLineDash([]);
    }
  }
  canvas.classList.toggle("can-drag", overlayBoxes.length > 0);
  $("time-now").textContent = fmt(playhead);
  pickerRedraw?.();
}

// Text images come from the server (macOS draws them), so the preview matches the export exactly.
const textImages = new Map<string, { img: HTMLImageElement; url?: string }>();
const lastImage = new Map<string, HTMLImageElement>();
const wantedText = new Map<string, TextOverlay>();
let textTimer = 0;
const stylePayload = (o: TextOverlay) => ({
  text: o.text, font: o.font, bold: o.bold, size: o.size, width: o.width,
  align: o.align, color: o.color, box: o.box, boxOpacity: o.boxOpacity,
});
const styleKey = (o: TextOverlay) => JSON.stringify(stylePayload(o));
function overlayImage(o: TextOverlay): HTMLImageElement | null {
  const key = styleKey(o);
  const entry = textImages.get(key);
  if (entry?.img.complete && entry.img.naturalWidth) { lastImage.set(o.id, entry.img); return entry.img; }
  if (!entry) {
    wantedText.set(key, o);
    if (!textTimer) textTimer = window.setTimeout(fetchTextImages, 160);
  }
  return lastImage.get(o.id) ?? null;
}
function pruneTextCache(current: Set<string>) {
  if (textImages.size <= 120) return;
  for (const [k, entry] of textImages) {
    if (current.has(k)) continue;
    if (entry.url) URL.revokeObjectURL(entry.url);
    textImages.delete(k);
    if (textImages.size <= 100) break;
  }
}
function fetchTextImages() {
  textTimer = 0;
  const current = new Set(project.overlays.map(styleKey));
  pruneTextCache(current);
  for (const [key, o] of wantedText) {
    if (!current.has(key) || textImages.has(key)) continue;
    const img = new Image();
    const entry: { img: HTMLImageElement; url?: string } = { img };
    textImages.set(key, entry);
    void fetch("/api/text.png", {
      method: "POST",
      headers: { "x-editor-token": token, "content-type": "application/json" },
      body: JSON.stringify(stylePayload(o)),
    }).then(async res => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      entry.url = url;
      img.onload = () => requestDraw();
      img.onerror = () => {
        URL.revokeObjectURL(url);
        textImages.delete(key);
        flash("Couldn't draw that text.");
      };
      img.src = url;
    }).catch(() => {
      textImages.delete(key);
      flash("Couldn't draw that text.");
    });
  }
  wantedText.clear();
}

// Drag text in the preview to move it.
canvas.addEventListener("pointerdown", e => {
  if (!S) return;
  const k = canvas.width / project.video.width;
  const px = (e.offsetX * canvas.width) / canvas.clientWidth / k, py = (e.offsetY * canvas.height) / canvas.clientHeight / k;
  const hit = [...overlayBoxes].reverse().find(b => px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h);
  if (!hit) return;
  if (playing) pause();
  if (selection?.id !== hit.id) select({ kind: "text", id: hit.id });
  const o = project.overlays.find(o => o.id === hit.id)!;
  const start = { x: o.x, y: o.y, px, py };
  const key = `move-text:${performance.now()}`;
  canvas.setPointerCapture(e.pointerId);
  const move = (ev: PointerEvent) => {
    const mx = (ev.offsetX * canvas.width) / canvas.clientWidth / k, my = (ev.offsetY * canvas.height) / canvas.clientHeight / k;
    edit(p => {
      const t = p.overlays.find(t => t.id === hit.id)!;
      t.x = clamp(start.x + (mx - start.px) / project.video.width, 0, 1);
      t.y = clamp(start.y + (my - start.py) / project.video.height, 0, 1);
    }, { key, inspector: false });
  };
  const up = () => {
    canvas.removeEventListener("pointermove", move);
    canvas.removeEventListener("pointerup", up);
    canvas.removeEventListener("pointercancel", up);
    renderInspector();
  };
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);
});

// --- Timeline ---------------------------------------------------------------------------------------

const xOf = (out: number) => PAD + (out / 1000) * pps;
const outOfX = (x: number) => clamp(((x - PAD) / pps) * 1000, 0, map.duration);

function fitTimeline() {
  const width = scroller.clientWidth - PAD * 2 - 8;
  pps = clamp(width / Math.max(1, map.duration / 1000), 20, 400);
  $<HTMLInputElement>("timeline-scale").value = String(Math.round(pps));
  paintRange($<HTMLInputElement>("timeline-scale"));
}

function renderTimeline() {
  if (!S) return;
  inner.style.width = `${xOf(map.duration) + 40}px`;
  $("time-total").textContent = fmt(map.duration); // changes with cuts and speed

  // Ruler
  ruler.replaceChildren();
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = steps.find(s => s * pps >= 70) ?? 600;
  const minor = step / 5;
  for (let t = 0; t <= map.duration / 1000 + 1e-9; t += minor) {
    const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
    const tick = h("div", { class: major ? "tick" : "tick minor" }, major ? h("span", {}, fmtShort(t * 1000)) : null);
    tick.style.left = `${xOf(t * 1000)}px`;
    ruler.append(tick);
  }

  // Clips
  lanes.clip.replaceChildren(...project.clips.map((c, i) => {
    const w = ((c.end - c.start) / c.speed / 1000) * pps;
    return item("clip", c.id, xOf(map.outStarts[i]), w, `${c.speed !== 1 ? `${c.speed}× · ` : ""}${fmtShort((c.end - c.start) / c.speed)}`, c.hideCursor ? "no pointer" : "", false, 1, 0);
  }));

  // Zooms and text sit at their output time. Overlapping text items share the lane in rows.
  const zoomItems = project.zooms.map(z => {
    const s = map.srcToOut(z.start), e = map.srcToOut(z.end);
    return item("zoom", z.id!, xOf(s), ((e - s) / 1000) * pps, `${z.zoom}×`, z.mode === "manual" ? "fixed" : "", z.disabled, 1, 0);
  });
  lanes.zoom.replaceChildren(...zoomItems, ...(project.zooms.length ? [] : [h("div", { class: "empty-hint" }, "Double-click to add a zoom")]));

  const rows: number[] = [];
  const placed = project.overlays.map(o => {
    const span = overlayOutSpan(map, o);
    let row = rows.findIndex(end => end <= span.start);
    if (row < 0) { row = rows.length; rows.push(0); }
    rows[row] = span.end;
    return { o, span, row };
  });
  lanes.text.replaceChildren(
    ...placed.map(({ o, span, row }) =>
      item("text", o.id, xOf(span.start), ((span.end - span.start) / 1000) * pps, o.text.split("\n")[0] || "Text", "", false, Math.max(1, rows.length), row)),
    ...(project.overlays.length ? [] : [h("div", { class: "empty-hint" }, "Double-click to add text")]),
  );
  updatePlayhead();
}

function item(kind: Kind, id: string, x: number, w: number, label: string, badge: string, disabled: boolean, rows: number, row: number) {
  const sel = selection?.kind === kind && selection.id === id;
  const el = h("div", {
    class: `item ${kind}${sel ? " selected" : ""}${disabled ? " disabled" : ""}`,
    role: "button", tabindex: 0, "aria-label": `${kind} ${label}`, "data-kind": kind, "data-id": id,
  },
  h("div", { class: "handle start", "data-handle": "start" }),
  kind !== "clip" ? icon(kind, "item-icon") : null,
  h("span", { class: "label" }, label),
  badge ? h("span", { class: "badge" }, badge) : null,
  h("div", { class: "handle end", "data-handle": "end" }));
  el.style.left = `${x}px`;
  el.style.width = `${Math.max(6, w)}px`;
  if (rows > 1) {
    const laneH = 46 - 14, gap = 2, hh = (laneH - gap * (rows - 1)) / rows; // lane height and insets as in editor.css
    el.style.top = `${7 + row * (hh + gap)}px`;
    el.style.bottom = "auto";
    el.style.height = `${hh}px`;
  }
  return el;
}

function updatePlayhead() {
  if (!S) return;
  const x = xOf(playhead);
  $("playhead").style.left = `${x}px`;
  if (playing) {
    const view = scroller.scrollLeft, width = scroller.clientWidth;
    if (x < view || x > view + width - 40) scroller.scrollLeft = x - 60;
  }
}

const timelineX = (e: PointerEvent | MouseEvent) => e.clientX - inner.getBoundingClientRect().left;

// Scrub on the ruler.
ruler.addEventListener("pointerdown", e => {
  if (!S) return;
  if (playing) pause();
  ruler.setPointerCapture(e.pointerId);
  setPlayhead(outOfX(timelineX(e)));
  const move = (ev: PointerEvent) => setPlayhead(outOfX(timelineX(ev)));
  const up = () => {
    ruler.removeEventListener("pointermove", move);
    ruler.removeEventListener("pointerup", up);
    ruler.removeEventListener("pointercancel", up);
  };
  ruler.addEventListener("pointermove", move);
  ruler.addEventListener("pointerup", up);
  ruler.addEventListener("pointercancel", up);
});

// Drag items: move zooms and text, resize anything, trim clips.
inner.addEventListener("pointerdown", e => {
  if (!S) return;
  const target = e.target as HTMLElement;
  const el = target.closest<HTMLElement>(".item");
  const lane = target.closest<HTMLElement>(".lane");
  if (!el) {
    if (lane) { // empty lane: move the playhead and clear the selection
      if (playing) pause();
      setPlayhead(outOfX(timelineX(e)));
      if (selection) select(null);
    }
    return;
  }
  const kind = el.dataset.kind as Kind, id = el.dataset.id!;
  const handle = (target.dataset.handle as "start" | "end" | undefined) ?? "body";
  if (playing) pause();
  const startX = e.clientX;
  const base = clone(project);
  const baseMap = new TimeMap(base.clips);
  const key = `drag:${performance.now()}`;
  let moved = false;
  // Capture on `inner`, not `el`, because renderTimeline() replaces `.item` elements during drag.
  inner.setPointerCapture(e.pointerId);

  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - startX;
    if (kind === "clip" && handle === "body") return;
    if (!moved && Math.abs(dx) < 3) return;
    moved = true;
    const dMs = (dx / pps) * 1000;
    const next = clone(base);
    if (kind === "clip") {
      const i = next.clips.findIndex(c => c.id === id);
      const c = next.clips[i];
      const lo = Math.ceil(i > 0 ? next.clips[i - 1].end : 0);
      const hi = Math.floor(i < next.clips.length - 1 ? next.clips[i + 1].start : S.video.durationMs);
      if (handle === "start") c.start = Math.round(clamp(c.start + dMs * c.speed, lo, Math.max(lo, c.end - LIMITS.minClipMs)));
      else c.end = Math.round(clamp(c.end + dMs * c.speed, Math.min(hi, c.start + LIMITS.minClipMs), hi));
    } else {
      const list = listFor(kind, next) as { id: string; start: number; end: number }[];
      const i = list.findIndex(x => x.id === id);
      const it = list[i];
      const min = kind === "zoom" ? LIMITS.minZoomMs : LIMITS.minOverlayMs;
      // Zooms can't overlap each other; text can.
      const lo = Math.ceil(kind === "zoom" && i > 0 ? list[i - 1].end : 0);
      const hi = Math.floor(kind === "zoom" && i < list.length - 1 ? list[i + 1].start : S.video.durationMs);
      const outS = baseMap.srcToOut(it.start), outE = baseMap.srcToOut(it.end);
      if (handle === "body") {
        const len = Math.min(it.end - it.start, Math.max(0, hi - lo));
        const s = Math.round(clamp(baseMap.outToSrc(outS + dMs), lo, Math.max(lo, hi - len)));
        it.start = s; it.end = Math.min(hi, Math.round(s + len));
      } else if (handle === "start") {
        const maxStart = Math.max(lo, it.end - min);
        it.start = Math.round(clamp(baseMap.outToSrc(outS + dMs), lo, maxStart));
      } else {
        const minEnd = Math.min(hi, it.start + min);
        it.end = Math.round(clamp(baseMap.outToSrc(outE + dMs), minEnd, hi));
      }
      list.sort((a, b) => a.start - b.start);
    }
    setProject(next, { key, inspector: false });
  };
  const up = () => {
    inner.removeEventListener("pointermove", move);
    inner.removeEventListener("pointerup", up);
    inner.removeEventListener("pointercancel", up);
    if (!moved) {
      select({ kind, id });
      // Show the selected item in the preview.
      const it = selectedItem();
      if (it && kind !== "clip") {
        const s = map.srcToOut(it.start), en = map.srcToOut(it.end);
        if (playhead < s || playhead > en) setPlayhead(kind === "zoom" ? (s + en) / 2 : Math.min(en, s + 400));
      }
    } else renderInspector();
  };
  inner.addEventListener("pointermove", move);
  inner.addEventListener("pointerup", up);
  inner.addEventListener("pointercancel", up);
});

inner.addEventListener("dblclick", e => {
  const target = e.target as HTMLElement;
  if (target.closest(".item")) return;
  const lane = target.closest<HTMLElement>(".lane")?.dataset.lane;
  const src = map.outToSrc(outOfX(timelineX(e)));
  if (lane === "zoom") addZoom(src);
  if (lane === "text") addText(src);
});

$<HTMLInputElement>("timeline-scale").addEventListener("input", e => {
  const center = outOfX(scroller.scrollLeft + scroller.clientWidth / 2);
  pps = Number((e.target as HTMLInputElement).value);
  userScaled = true;
  renderTimeline();
  scroller.scrollLeft = xOf(center) - scroller.clientWidth / 2;
});

// --- Editing actions -------------------------------------------------------------------------------

function addZoom(src: number) {
  const zs = project.zooms;
  const prev = [...zs].reverse().find(z => z.start <= src);
  const next = zs.find(z => z.start > src);
  if (prev && prev.end > src) { select({ kind: "zoom", id: prev.id! }); flash("There's already a zoom here."); return; }
  const lo = prev?.end ?? 0, hi = Math.min(next?.start ?? Infinity, S.video.durationMs);
  if (hi - lo < LIMITS.minZoomMs) { flash("Not enough room for a zoom here."); return; }
  const start = clamp(src - ZOOM.leadMs, lo, Math.max(lo, hi - LIMITS.minZoomMs));
  const end = Math.min(hi, start + 3000);
  const follow = positioned(S.marks).some(m => m.t >= start && m.t <= end);
  const z: ZoomRange = {
    id: newId(), start: Math.round(start), end: Math.round(end), zoom: ZOOM.level,
    mode: follow ? "auto" : "manual", target: follow ? undefined : { x: 0.5, y: 0.5 },
    snap: ZOOM.snap, instant: false, disabled: false,
  };
  edit(p => { p.zooms.push(z); p.zooms.sort((a, b) => a.start - b.start); });
  select({ kind: "zoom", id: z.id! });
}

function addText(src: number) {
  const dur = S.video.durationMs;
  if (dur <= 0) return;
  const start = Math.min(src, Math.max(0, dur - 3000));
  const end = Math.min(dur, start + 3000);
  if (end <= start) return;
  const o = newOverlay(Math.round(start), Math.round(end));
  edit(p => { p.overlays.push(o); p.overlays.sort((a, b) => a.start - b.start); });
  select({ kind: "text", id: o.id });
  const s = map.srcToOut(o.start), en = map.srcToOut(o.end);
  if (playhead < s || playhead > en) setPlayhead(Math.min(en, s + 300));
}

function splitAtPlayhead() {
  const src = map.outToSrc(playhead);
  const i = map.clipIndexAtSrc(src);
  const c = project.clips[i];
  if (!c || src - c.start < LIMITS.minClipMs || c.end - src < LIMITS.minClipMs) { flash("Move the playhead inside a clip to split it."); return; }
  const id = newId();
  edit(p => {
    p.clips.splice(i, 1, { ...c, end: Math.round(src) }, { ...c, id, start: Math.round(src) });
  });
  select({ kind: "clip", id });
}

function deleteSelected() {
  if (!selection) return;
  const { kind, id } = selection;
  if (kind === "clip" && project.clips.length === 1) { flash("The last clip can't be removed."); return; }
  edit(p => {
    if (kind === "clip") p.clips = p.clips.filter(c => c.id !== id);
    if (kind === "zoom") p.zooms = p.zooms.filter(z => z.id !== id);
    if (kind === "text") p.overlays = p.overlays.filter(o => o.id !== id);
  });
  select(null);
}

// --- Inspector --------------------------------------------------------------------------------------

/** Paint a range input's filled part (the track shows the value as a bar). */
function paintRange(input: HTMLInputElement) {
  const min = Number(input.min || 0), max = Number(input.max || 100);
  input.style.setProperty("--fill", `${((Number(input.value) - min) / (max - min || 1)) * 100}%`);
}
document.addEventListener("input", e => {
  const t = e.target as HTMLInputElement;
  if (t instanceof HTMLInputElement && t.type === "range") paintRange(t);
});

type SliderOpts = { min: number; max: number; step: number; format: (v: number) => string; hint?: string };
function slider(label: string, value: number, o: SliderOpts, onInput: (v: number) => void) {
  const id = `f-${newId()}`;
  const out = h("span", { class: "value" }, o.format(value));
  const input = h("input", { type: "range", id, min: o.min, max: o.max, step: o.step, value });
  paintRange(input);
  input.addEventListener("input", () => { const v = Number(input.value); out.textContent = o.format(v); onInput(v); });
  return h("div", { class: "field" }, h("div", { class: "field-head" }, h("label", { htmlFor: id }, label), out), input,
    o.hint ? h("div", { class: "hint" }, o.hint) : null);
}
function switchInput(label: string, checked: boolean, onChange: (v: boolean) => void) {
  const input = h("input", { type: "checkbox", role: "switch", checked, "aria-label": label, title: label });
  input.addEventListener("change", () => onChange(input.checked));
  return input;
}
function toggle(label: string, checked: boolean, onChange: (v: boolean) => void) {
  const input = h("input", { type: "checkbox", role: "switch", checked });
  input.addEventListener("change", () => onChange(input.checked));
  return h("label", { class: "switch" }, h("span", {}, label), input);
}
function segmented<T extends string | number>(label: string, options: { value: T; label: string }[], current: T, onChange: (v: T) => void, cols = 0) {
  const group = h("div", { class: cols ? "segmented wrap" : "segmented", role: "radiogroup", "aria-label": label });
  if (cols) group.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  for (const opt of options) {
    const b = h("button", { type: "button", role: "radio", class: opt.value === current ? "on" : "", "aria-checked": String(opt.value === current) }, opt.label);
    b.addEventListener("click", () => {
      group.querySelectorAll("button").forEach(x => { x.classList.remove("on"); x.setAttribute("aria-checked", "false"); });
      b.classList.add("on");
      b.setAttribute("aria-checked", "true");
      onChange(opt.value);
    });
    group.append(b);
  }
  return h("div", { class: "field" }, h("div", { class: "field-head" }, h("span", { class: "label" }, label)), group);
}
function color(label: string, value: string, onInput: (v: string) => void) {
  const id = `f-${newId()}`;
  const input = h("input", { type: "color", id, value });
  const hex = h("span", { class: "hex" }, value);
  input.addEventListener("input", () => { hex.textContent = input.value; onInput(input.value); });
  return h("div", { class: "field inline" }, h("label", { htmlFor: id }, label), h("label", { class: "color-well", htmlFor: id }, input, hex));
}
function section(heading: string, action: Child, ...children: Child[]) {
  return h("section", { class: "section" }, h("div", { class: "section-head" }, h("h3", {}, heading), action), ...children);
}
const hint = (text: string) => h("p", { class: "hint" }, text);
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** The inspector's title bar: for a selected item, a way back to the project settings and a delete button. */
function head(title: string, sub: string, item?: { kind: Kind; remove: string; canRemove?: boolean }) {
  return h("div", { class: "inspector-head" },
    item ? h("button", { class: "icon-btn back", type: "button", title: "Back to project settings (Esc)", "aria-label": "Back to project settings", onclick: () => select(null) }, icon("back")) : null,
    h("div", { class: "head-text" },
      h("div", { class: "head-title" }, item ? h("span", { class: `chip ${item.kind}` }) : null, title),
      h("div", { class: "head-sub" }, sub)),
    item ? h("button", { class: "icon-btn danger", type: "button", title: item.remove, "aria-label": item.remove, onclick: deleteSelected, disabled: item.canRemove === false }, icon("trash")) : null);
}

/** Edit the selected item in place (no inspector rebuild, so sliders keep focus). */
function editSelected<T>(kind: Kind, field: string, fn: (item: T) => void, rebuild = false) {
  const id = selection!.id;
  edit(p => fn(listFor(kind, p).find(i => i.id === id) as T), { key: `${field}:${id}`, inspector: rebuild });
}

let pickerRedraw: (() => void) | null = null;

function renderInspector() {
  pickerRedraw = null;
  const scroll = inspector.scrollTop;
  inspector.replaceChildren();
  if (!S) return;
  const it = selectedItem();
  if (!it || !selection) renderProjectPanel();
  else if (selection.kind === "clip") renderClipPanel();
  else if (selection.kind === "zoom") renderZoomPanel(it as ZoomRange);
  else renderTextPanel(it as TextOverlay);
  inspector.scrollTop = scroll;
}

const BACKGROUNDS: [string, string][] = [
  ["#1e3a5f", "#d97757"], ["#0f172a", "#334155"], ["#3b0764", "#db2777"],
  ["#064e3b", "#a3e635"], ["#f5f0e8", "#e2d5c0"], ["#111111", "#111111"],
];

function renderProjectPanel() {
  const bg = project.background, cur = project.cursor;
  const presets = h("div", { class: "presets", role: "group", "aria-label": "Background presets" },
    ...BACKGROUNDS.map(([a, b]) => {
      const on = bg.colors[0] === a && bg.colors[1] === b;
      const btn = h("button", { type: "button", "aria-label": `Gradient ${a} to ${b}`, "aria-pressed": String(on), class: on ? "on" : "" });
      btn.style.background = `linear-gradient(135deg, ${a}, ${b})`;
      btn.addEventListener("click", () => edit(p => { p.background.colors = [a, b]; p.background.enabled = true; }));
      return btn;
    }));
  const setBg = (field: string, fn: (b: EditProject["background"]) => void) => edit(p => fn(p.background), { key: `bg:${field}`, inspector: false });
  const setCur = (field: string, fn: (c: EditProject["cursor"]) => void) => edit(p => fn(p.cursor), { key: `cur:${field}`, inspector: false });
  const positionedMarks = positioned(S.marks).length;

  inspector.append(
    head("Project", "Select a clip, zoom or text in the timeline to edit it."),

    section("Background", switchInput("Show background", bg.enabled, v => edit(p => { p.background.enabled = v; })),
      ...(bg.enabled ? [
        presets,
        color("From", bg.colors[0], v => setBg("c0", b => { b.colors[0] = v; })),
        color("To", bg.colors[1], v => setBg("c1", b => { b.colors[1] = v; })),
        slider("Angle", bg.angle, { min: 0, max: 359, step: 1, format: v => `${v}°` }, v => setBg("angle", b => { b.angle = v; })),
        slider("Padding", bg.padding, { min: 0, max: 0.2, step: 0.005, format: pct }, v => setBg("padding", b => { b.padding = v; })),
        slider("Corner radius", bg.radius, { min: 0, max: 80, step: 1, format: v => `${v}px` }, v => setBg("radius", b => { b.radius = v; })),
        slider("Shadow", bg.shadow, { min: 0, max: 1, step: 0.05, format: pct }, v => setBg("shadow", b => { b.shadow = v; })),
      ] : [])),

    section("Pointer", S.marks.length ? switchInput("Show pointer", cur.visible, v => edit(p => { p.cursor.visible = v; })) : null,
      ...(S.marks.length ? [
        slider("Size", cur.size, { min: 0.5, max: 4, step: 0.1, format: v => `${v.toFixed(1)}×` }, v => setCur("size", c => { c.size = v; })),
        segmented<Smoothing>("Movement", [
          { value: "off", label: "Jump" }, { value: "fast", label: "Quick" }, { value: "default", label: "Smooth" }, { value: "slow", label: "Slow" },
        ], cur.smoothing, v => edit(p => { p.cursor.smoothing = v; }, { inspector: false })),
        toggle("Click rings", cur.clickRings, v => edit(p => { p.cursor.clickRings = v; }, { inspector: false })),
        toggle("Tilt while moving", cur.tilt, v => edit(p => { p.cursor.tilt = v; }, { inspector: false })),
        toggle("Motion blur in exports", cur.blur, v => edit(p => { p.cursor.blur = v; }, { inspector: false })),
      ] : [hint("This recording has no marks, so there's no pointer to draw.")])),

    section("Camera", null,
      segmented<CameraStyle>("Zoom animation", [
        { value: "studio", label: "Studio" }, { value: "quick", label: "Quick" }, { value: "mellow", label: "Mellow" }, { value: "slow", label: "Slow" }, { value: "rapid", label: "Rapid" },
      ], project.camera.style, v => edit(p => { p.camera.style = v; }, { inspector: false })),
      toggle("Camera motion blur in exports", project.camera.blur > 0, v => edit(p => { p.camera.blur = v ? 0.5 : 0; }, { inspector: false })),
      h("p", { class: "stat" }, `${project.zooms.length} zoom${project.zooms.length === 1 ? "" : "s"} · ${positionedMarks} click${positionedMarks === 1 ? "" : "s"} and keystrokes to follow`),
      h("div", { class: "actions" },
        h("button", { class: "secondary", type: "button", onclick: replanZooms, disabled: !positionedMarks }, icon("wand"), "Rebuild zooms from clicks"))),

    h("details", { class: "section" },
      h("summary", {}, "Keyboard shortcuts", icon("chevron")),
      h("div", { class: "kbd-list" },
        ...([["Space", "Play or pause"], ["← →", "Step a frame (⇧ for a second)"], ["S", "Split clip at playhead"], ["Z", "Add a zoom"],
          ["T", "Add text"], ["⌫", "Delete selected"], ["⌘Z", "Undo (⇧ to redo)"], ["Esc", "Back to project settings"]] as const)
          .flatMap(([k, d]) => [h("kbd", {}, k), h("span", {}, d)]))),
  );
}

async function replanZooms() {
  try {
    const { zooms } = await api<{ zooms: ZoomRange[] }>("/api/plan-zooms", { method: "POST", body: JSON.stringify({ zoom: ZOOM.level }) });
    edit(p => { p.zooms = zooms; });
  } catch (e) { flash((e as Error).message); }
}

function renderClipPanel() {
  const i = project.clips.findIndex(c => c.id === selection!.id);
  const c = project.clips[i];
  inspector.append(
    head(`Clip ${i + 1} of ${project.clips.length}`, `${fmt(c.start)} – ${fmt(c.end)} of the recording`,
      { kind: "clip", remove: "Cut this clip out", canRemove: project.clips.length > 1 }),
    section("Playback", h("span", { class: "head-sub" }, `plays for ${fmt((c.end - c.start) / c.speed)}`),
      segmented("Speed", LIMITS.speeds.map(s => ({ value: s, label: `${s}×` })), c.speed,
        v => editSelected<typeof c>("clip", "speed", x => { x.speed = v; }, true), 4),
      toggle("Hide the pointer", c.hideCursor, v => editSelected<typeof c>("clip", "hide", x => { x.hideCursor = v; }))),
    section("Trim", null,
      hint("Drag a clip's edges in the timeline to trim it. Cut a clip to remove that part; drag a neighbour's edge to bring it back."),
      h("div", { class: "actions" }, h("button", { class: "secondary", type: "button", onclick: splitAtPlayhead }, icon("split"), "Split at playhead"))),
  );
}

function renderZoomPanel(z: ZoomRange) {
  const set = (field: string, fn: (x: ZoomRange) => void, rebuild = false) => editSelected<ZoomRange>("zoom", field, fn, rebuild);
  inspector.append(
    head(`Zoom ${z.zoom.toFixed(1)}×`, `${fmt(z.start)} – ${fmt(z.end)} of the recording`, { kind: "zoom", remove: "Delete zoom" }),
    section("Zoom", switchInput("Zoom enabled", !z.disabled, v => set("disabled", x => { x.disabled = !v; }, true)),
      slider("Level", z.zoom, { min: 1.1, max: 6, step: 0.1, format: v => `${v.toFixed(1)}×` }, v => set("zoom", x => { x.zoom = Math.round(v * 10) / 10; })),
      toggle("Cut in and out instead of animating", z.instant, v => set("instant", x => { x.instant = v; }))),
    section("Focus", null,
      segmented("Look at", [{ value: "auto", label: "Follow clicks" }, { value: "manual", label: "Fixed point" }], z.mode,
        v => set("mode", x => { x.mode = v as ZoomRange["mode"]; if (v === "manual" && !x.target) x.target = { x: 0.5, y: 0.5 }; }, true)),
      z.mode === "manual" ? zoomPicker(z) : hint("The camera moves to each click or keystroke inside this zoom, and arrives just before it."),
      slider("Edge snapping", z.snap, { min: 0, max: 0.45, step: 0.01, format: pct, hint: "Higher values hold the view against the screen edges sooner." },
        v => set("snap", x => { x.snap = v; }))),
  );
}

function zoomPicker(z: ZoomRange) {
  const { width: W, height: H } = project.video;
  const cv = h("canvas", { class: "picker", "aria-label": "Click to choose where the zoom looks" });
  cv.width = 560;
  cv.height = Math.round((560 * H) / W);
  const g = cv.getContext("2d")!;
  const redraw = () => {
    const cur = project.zooms.find(x => x.id === z.id);
    if (!cur) return;
    g.fillStyle = "#000";
    g.fillRect(0, 0, cv.width, cv.height);
    const c = contentRect(project);
    const rx = (c.x / W) * cv.width, ry = (c.y / H) * cv.height;
    const rw = (c.width / W) * cv.width, rh = (c.height / H) * cv.height;
    if (video.readyState >= 2) g.drawImage(video, rx, ry, rw, rh);
    const t = cur.target ?? { x: 0.5, y: 0.5 };
    const cx = (c.x + t.x * W * c.f) / W;
    const cy = (c.y + t.y * H * c.f) / H;
    const vw = cv.width / cur.zoom, vh = cv.height / cur.zoom;
    const left = panFromPoint(cx, cur.zoom, cur.snap) * (cv.width - vw);
    const top = panFromPoint(cy, cur.zoom, cur.snap) * (cv.height - vh);
    g.fillStyle = "rgba(0,0,0,0.55)";
    g.fillRect(0, 0, cv.width, top);
    g.fillRect(0, top + vh, cv.width, cv.height - top - vh);
    g.fillRect(0, top, left, vh);
    g.fillRect(left + vw, top, cv.width - left - vw, vh);
    g.strokeStyle = "#a091ff";
    g.lineWidth = 3;
    g.beginPath();
    g.roundRect(left, top, vw, vh, 6);
    g.stroke();
    g.fillStyle = "#a091ff";
    g.beginPath();
    g.arc(cx * cv.width, cy * cv.height, 6, 0, Math.PI * 2);
    g.fill();
  };
  cv.addEventListener("click", e => {
    const c = contentRect(project);
    const px = (e.offsetX / cv.clientWidth) * W;
    const py = (e.offsetY / cv.clientHeight) * H;
    const x = clamp((px - c.x) / c.width, 0, 1), y = clamp((py - c.y) / c.height, 0, 1);
    editSelected<ZoomRange>("zoom", "target", it => { it.target = { x, y }; });
    redraw();
  });
  pickerRedraw = redraw;
  requestAnimationFrame(redraw);
  return h("div", { class: "field" }, cv, h("div", { class: "hint" }, "Click the frame to choose where the zoom looks."));
}

function renderTextPanel(o: TextOverlay) {
  const H = project.video.height;
  const set = (field: string, fn: (x: TextOverlay) => void, rebuild = false) => editSelected<TextOverlay>("text", field, fn, rebuild);
  const area = h("textarea", { "aria-label": "Text", value: o.text, rows: 3, placeholder: "Type something…" });
  area.addEventListener("input", () => set("text", x => { x.text = area.value; }));
  area.addEventListener("blur", () => renderTimeline());
  const font = h("select", { id: "f-font" },
    ...Object.entries(FONTS).map(([k, f]) => h("option", { value: k, selected: k === o.font }, f.label)));
  font.addEventListener("change", () => set("font", x => { x.font = font.value as FontKey; }));
  const span = overlayOutSpan(map, o);

  inspector.append(
    head("Text", `${fmt(span.start)} – ${fmt(span.end)} in the video`, { kind: "text", remove: "Delete text" }),
    section("Content", null,
      h("div", { class: "field" }, area),
      h("div", { class: "field" }, h("div", { class: "field-head" }, h("label", { htmlFor: "f-font" }, "Font")), font),
      slider("Size", o.size, { min: 0.015, max: 0.2, step: 0.005, format: v => `${Math.round(v * H)}px` }, v => set("size", x => { x.size = v; })),
      segmented("Align", [{ value: "left", label: "Left" }, { value: "center", label: "Centre" }, { value: "right", label: "Right" }], o.align,
        v => set("align", x => { x.align = v as TextOverlay["align"]; })),
      toggle("Bold", o.bold, v => set("bold", x => { x.bold = v; }))),
    section("Style", null,
      color("Text colour", o.color, v => set("color", x => { x.color = v; })),
      color("Box colour", o.box, v => set("box", x => { x.box = v; })),
      slider("Box opacity", o.boxOpacity, { min: 0, max: 1, step: 0.05, format: v => (v === 0 ? "No box" : pct(v)) }, v => set("boxOpacity", x => { x.boxOpacity = v; })),
      slider("Wrap width", o.width, { min: 0.1, max: 1, step: 0.01, format: pct }, v => set("width", x => { x.width = v; })),
      slider("Fade", o.fadeMs, { min: 0, max: 1500, step: 50, format: v => (v ? `${v} ms` : "None") }, v => set("fade", x => { x.fadeMs = v; }))),
    section("Position", null,
      slider("Across", o.x, { min: 0, max: 1, step: 0.005, format: pct }, v => set("x", x => { x.x = v; })),
      slider("Down", o.y, { min: 0, max: 1, step: 0.005, format: pct, hint: "Or drag the text in the preview." }, v => set("y", x => { x.y = v; }))),
  );
}

// --- Export -----------------------------------------------------------------------------------------

let pollTimer = 0;
async function startExport() {
  if (playing) pause();
  try {
    await save();
    showJob(await api<Job>("/api/export", { method: "POST" }));
  } catch (e) { flash((e as Error).message); }
}
function showJob(job: Job) {
  const area = $("export-area");
  clearTimeout(pollTimer);
  if (job.state === "running") {
    const pctDone = job.total ? Math.round((100 * (job.frame ?? 0)) / job.total) : 0;
    const bar = h("span");
    bar.style.width = `${pctDone}%`;
    area.replaceChildren(h("span", { class: "save-state" }, `Exporting ${pctDone}%`), h("div", { class: "progress", role: "progressbar", "aria-valuenow": pctDone, "aria-valuemin": 0, "aria-valuemax": 100 }, bar));
    pollTimer = window.setTimeout(async () => showJob(await api<Job>("/api/export").catch(() => job)), 500);
    return;
  }
  const again = h("button", { class: "primary", type: "button", onclick: startExport }, job.state === "idle" ? "Export" : "Export again");
  if (job.state === "done") {
    area.replaceChildren(h("span", { class: "save-state" }, "Exported"),
      h("button", { class: "secondary", type: "button", onclick: () => api("/api/reveal", { method: "POST" }) }, "Show in Finder"), again);
  } else if (job.state === "failed") {
    area.replaceChildren(h("span", { class: "save-state error", title: job.error ?? "" }, "Export failed"), again);
    console.error(job.error);
  } else area.replaceChildren(again);
}

// --- Keyboard ---------------------------------------------------------------------------------------

document.addEventListener("keydown", e => {
  if (!S) return;
  const typing = (e.target as HTMLElement).closest("input, textarea, select");
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "z" && !(typing && (e.target as HTMLElement).matches("textarea, input[type=text]"))) {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
    return;
  }
  if (typing || mod) return;
  const frameMs = 1000 / S.video.fps;
  switch (e.key) {
    case " ": e.preventDefault(); togglePlay(); break;
    case "ArrowLeft": e.preventDefault(); if (playing) pause(); setPlayhead(playhead - (e.shiftKey ? 1000 : frameMs)); break;
    case "ArrowRight": e.preventDefault(); if (playing) pause(); setPlayhead(playhead + (e.shiftKey ? 1000 : frameMs)); break;
    case "Home": setPlayhead(0); break;
    case "s": case "S": splitAtPlayhead(); break;
    case "z": case "Z": addZoom(map.outToSrc(playhead)); break;
    case "t": case "T": addText(map.outToSrc(playhead)); break;
    case "Backspace": case "Delete": if (selection) { e.preventDefault(); deleteSelected(); } break;
    case "Escape": if (selection) select(null); break;
    case "Enter": {
      const el = (e.target as HTMLElement).closest<HTMLElement>(".item");
      if (el) select({ kind: el.dataset.kind as Kind, id: el.dataset.id! });
      break;
    }
  }
});

// --- Start ------------------------------------------------------------------------------------------

$("play").addEventListener("click", togglePlay);
updatePlayButton();
$("to-start").addEventListener("click", () => { if (playing) pause(); setPlayhead(0); });
$("undo").addEventListener("click", undo);
$("redo").addEventListener("click", redo);
$("export").addEventListener("click", startExport);
$("add-zoom").addEventListener("click", () => addZoom(map.outToSrc(playhead)));
$("add-text").addEventListener("click", () => addText(map.outToSrc(playhead)));
$("split").addEventListener("click", splitAtPlayhead);
window.addEventListener("beforeunload", e => { if (editRev !== savedRev || saveError) e.preventDefault(); });

async function start() {
  try {
    S = await api<SessionData>("/api/session");
  } catch (e) {
    $("file-name").textContent = "Couldn't open the editor";
    inspector.replaceChildren(h("p", { class: "stat" }, (e as Error).message));
    return;
  }
  project = S.project;
  map = new TimeMap(project.clips);
  document.title = `${S.name} · Editor`;
  $("file-name").textContent = S.name;
  $("file-name").title = S.file;
  $("file-meta").textContent = `${S.video.width}×${S.video.height} · ${Math.round(S.video.fps)} fps`;
  $("time-total").textContent = fmt(map.duration);
  if (S.notes.length) { const n = $("notes"); n.hidden = false; n.textContent = S.notes.join(" "); }
  video.src = `/video?t=${token}`;
  new ResizeObserver(layoutCanvas).observe($("preview-wrap"));
  new ResizeObserver(() => { if (!userScaled) { fitTimeline(); renderTimeline(); } }).observe(scroller);
  fitTimeline();
  renderTimeline();
  renderInspector();
  layoutCanvas();
  setStatus("Saved");
  $<HTMLButtonElement>("undo").disabled = true;
  $<HTMLButtonElement>("redo").disabled = true;
  showJob(await api<Job>("/api/export").catch(() => ({ state: "idle" } as Job)));
}

start();
