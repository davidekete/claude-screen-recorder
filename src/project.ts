// The edit project: everything about an edit except the recording itself, saved as <name>.edit.json.
// Shared by the Node renderer and the browser editor, so it must not import Node modules.
//
// All times are in source milliseconds (time in the original recording). Clips say which parts of the
// recording are kept and how fast they play; TimeMap converts between source time and output time.

import { ZOOM, type ZoomRange } from "./zooms.js";
import { CAMERA_STYLE_NAMES, DEFAULT_CAMERA_STYLE, type CameraStyle } from "./spring.js";

export type Clip = { id: string; start: number; end: number; speed: number; hideCursor: boolean };

export const FONTS = {
  helvetica: { label: "Helvetica Neue", regular: "HelveticaNeue", bold: "HelveticaNeue-Bold" },
  arial: { label: "Arial", regular: "ArialMT", bold: "Arial-BoldMT" },
  georgia: { label: "Georgia", regular: "Georgia", bold: "Georgia-Bold" },
  courier: { label: "Courier New", regular: "CourierNewPSMT", bold: "CourierNewPS-BoldMT" },
} as const;
export type FontKey = keyof typeof FONTS;

export type TextOverlay = {
  id: string;
  start: number;
  end: number;
  text: string;
  x: number;            // centre of the text box, 0..1 of the output width
  y: number;            // centre, 0..1 of the output height
  size: number;         // font size as a share of the output height
  width: number;        // longest line before wrapping, share of the output width
  font: FontKey;
  bold: boolean;
  align: "left" | "center" | "right";
  color: string;        // #rrggbb
  box: string;          // background box colour, #rrggbb
  boxOpacity: number;   // 0 = no box
  fadeMs: number;
};

export type Background = {
  enabled: boolean;
  colors: [string, string];  // gradient from → to; use the same colour twice for a solid fill
  angle: number;             // degrees, 0 = left to right, 90 = top to bottom
  padding: number;           // share of the frame around the recording, 0..0.2
  radius: number;            // corner radius in output pixels
  shadow: number;            // 0..1
};

export type Smoothing = "off" | "fast" | "default" | "slow";
export type { CameraStyle } from "./spring.js";
/** Zoom animation style (Screen Studio's Slow, Mellow, Quick, Rapid). */
export type CameraSettings = { style: CameraStyle };
// tilt: lean the pointer while it moves, like Screen Studio's "Rotate cursor while moving".
export type CursorSettings = { visible: boolean; size: number; clickRings: boolean; smoothing: Smoothing; tilt: boolean };

export type EditProject = {
  version: 2;
  video: { width: number; height: number };
  clips: Clip[];
  zooms: ZoomRange[];
  overlays: TextOverlay[];
  background: Background;
  cursor: CursorSettings;
  camera: CameraSettings;
};

export const LIMITS = {
  minClipMs: 100,
  minZoomMs: ZOOM.minMs,
  minOverlayMs: 300,
  speeds: [0.25, 0.5, 1, 1.5, 2, 4, 8, 16],
};

export const newId = () => Math.random().toString(36).slice(2, 10);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const hex = (v: unknown, fallback: string) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);

export const DEFAULT_BACKGROUND: Background = {
  enabled: false, colors: ["#1e3a5f", "#d97757"], angle: 35, padding: 0.06, radius: 18, shadow: 0.6,
};
export const DEFAULT_CURSOR: CursorSettings = { visible: true, size: 1.5, clickRings: true, smoothing: "default", tilt: true };
export const DEFAULT_CAMERA: CameraSettings = { style: DEFAULT_CAMERA_STYLE };

export function newOverlay(start: number, end: number): TextOverlay {
  return {
    id: newId(), start, end, text: "Your text", x: 0.5, y: 0.86, size: 0.05, width: 0.8,
    font: "helvetica", bold: true, align: "center", color: "#ffffff", box: "#111827", boxOpacity: 0.8, fadeMs: 250,
  };
}

export function defaultProject(video: { width: number; height: number }, durationMs: number, zooms: ZoomRange[]): EditProject {
  return {
    version: 2,
    video,
    clips: [{ id: newId(), start: 0, end: Math.round(durationMs), speed: 1, hideCursor: false }],
    zooms: zooms.map(z => ({ ...z, id: z.id ?? newId() })),
    overlays: [],
    background: { ...DEFAULT_BACKGROUND, colors: [...DEFAULT_BACKGROUND.colors] },
    cursor: { ...DEFAULT_CURSOR },
    camera: { ...DEFAULT_CAMERA },
  };
}

/** Bring a saved or hand-edited project into a valid state, or throw with what is wrong. */
export function normalizeProject(json: unknown, durationMs: number): EditProject {
  const p = json as Partial<EditProject>;
  if (!p || typeof p !== "object") throw new Error("Project is not an object.");
  const video = { width: num(p.video?.width, 0), height: num(p.video?.height, 0) };

  const clips = (Array.isArray(p.clips) ? p.clips : [])
    .filter(c => c && typeof c === "object")
    .map(c => ({
      id: typeof c.id === "string" ? c.id : newId(),
      start: clamp(num(c.start, 0), 0, durationMs),
      end: clamp(num(c.end, durationMs), 0, durationMs),
      speed: clamp(num(c.speed, 1), 0.25, 16),
      hideCursor: !!c.hideCursor,
    }))
    .filter(c => c.end - c.start >= LIMITS.minClipMs)
    .sort((a, b) => a.start - b.start);
  for (let i = 1; i < clips.length; i++) {
    if (clips[i].start < clips[i - 1].end) throw new Error(`clips[${i}] overlaps the clip before it.`);
  }
  if (!clips.length) clips.push({ id: newId(), start: 0, end: Math.round(durationMs), speed: 1, hideCursor: false });

  const isObject = (v: unknown, what: string) => {
    if (!v || typeof v !== "object") throw new Error(`${what} must be an object.`);
    return true;
  };
  const zooms = (Array.isArray(p.zooms) ? p.zooms : []).map((z, i) => {
    isObject(z, `zooms[${i}]`);
    if (!(Number.isFinite(z.start) && Number.isFinite(z.end) && z.end > z.start)) throw new Error(`zooms[${i}]: needs start < end (ms).`);
    if (!(Number.isFinite(z.zoom) && z.zoom >= 1 && z.zoom <= 6)) throw new Error(`zooms[${i}]: zoom must be between 1 and 6.`);
    const start = durationMs > 0 ? clamp(z.start, 0, durationMs) : Math.max(0, z.start);
    const end = durationMs > 0 ? clamp(z.end, 0, durationMs) : z.end;
    if (!(end > start)) throw new Error(`zooms[${i}]: needs start < end within the recording.`);
    const target = z.target && Number.isFinite(z.target.x) && Number.isFinite(z.target.y)
      ? { x: clamp(z.target.x, 0, 1), y: clamp(z.target.y, 0, 1) } : undefined;
    return {
      id: typeof z.id === "string" ? z.id : newId(),
      start, end, zoom: z.zoom,
      mode: z.mode === "manual" ? "manual" as const : "auto" as const,
      target, snap: clamp(num(z.snap, ZOOM.snap), 0, 0.45), instant: !!z.instant, disabled: !!z.disabled,
    };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < zooms.length; i++) {
    if (zooms[i].start < zooms[i - 1].end) throw new Error(`zooms[${i}] overlaps the zoom before it.`);
  }

  const overlays = (Array.isArray(p.overlays) ? p.overlays : []).map((o, i) => {
    isObject(o, `overlays[${i}]`);
    if (!(Number.isFinite(o.start) && Number.isFinite(o.end) && o.end > o.start)) throw new Error(`overlays[${i}]: needs start < end (ms).`);
    const start = durationMs > 0 ? clamp(o.start, 0, durationMs) : Math.max(0, o.start);
    const end = durationMs > 0 ? clamp(o.end, 0, durationMs) : o.end;
    if (!(end > start)) throw new Error(`overlays[${i}]: needs start < end within the recording.`);
    const d = newOverlay(start, end);
    return {
      id: typeof o.id === "string" ? o.id : d.id,
      start, end,
      text: typeof o.text === "string" ? o.text.slice(0, 2000) : d.text,
      x: clamp(num(o.x, d.x), 0, 1), y: clamp(num(o.y, d.y), 0, 1),
      size: clamp(num(o.size, d.size), 0.01, 0.3), width: clamp(num(o.width, d.width), 0.1, 1),
      font: (typeof o.font === "string" && Object.hasOwn(FONTS, o.font) ? o.font : d.font) as FontKey,
      bold: typeof o.bold === "boolean" ? o.bold : d.bold,
      align: (["left", "center", "right"] as const).includes(o.align as "left") ? o.align as TextOverlay["align"] : d.align,
      color: hex(o.color, d.color), box: hex(o.box, d.box),
      boxOpacity: clamp(num(o.boxOpacity, d.boxOpacity), 0, 1), fadeMs: clamp(num(o.fadeMs, d.fadeMs), 0, 2000),
    };
  }).sort((a, b) => a.start - b.start);

  const b = p.background ?? DEFAULT_BACKGROUND;
  const background: Background = {
    enabled: !!b.enabled,
    colors: [hex(b.colors?.[0], DEFAULT_BACKGROUND.colors[0]), hex(b.colors?.[1], DEFAULT_BACKGROUND.colors[1])],
    angle: ((num(b.angle, DEFAULT_BACKGROUND.angle) % 360) + 360) % 360,
    padding: clamp(num(b.padding, DEFAULT_BACKGROUND.padding), 0, 0.2),
    radius: clamp(num(b.radius, DEFAULT_BACKGROUND.radius), 0, 80),
    shadow: clamp(num(b.shadow, DEFAULT_BACKGROUND.shadow), 0, 1),
  };
  const c = p.cursor ?? DEFAULT_CURSOR;
  const cursor: CursorSettings = {
    visible: c.visible !== false,
    size: clamp(num(c.size, DEFAULT_CURSOR.size), 0.5, 4),
    clickRings: c.clickRings !== false,
    smoothing: (["off", "fast", "default", "slow"] as const).includes(c.smoothing as Smoothing) ? c.smoothing as Smoothing : "default",
    tilt: c.tilt !== false,
  };
  const style = p.camera?.style;
  const camera: CameraSettings = { style: CAMERA_STYLE_NAMES.includes(style as CameraStyle) ? style as CameraStyle : DEFAULT_CAMERA.style };
  return { version: 2, video, clips, zooms, overlays, background, cursor, camera };
}

/** Converts between source time and output time, given the kept clips and their speeds. */
export class TimeMap {
  readonly outStarts: number[] = [];
  readonly duration: number;

  constructor(readonly clips: Clip[]) {
    let acc = 0;
    for (const c of clips) {
      this.outStarts.push(acc);
      acc += (c.end - c.start) / c.speed;
    }
    this.duration = acc;
  }

  clipIndexAtOut(out: number): number {
    for (let i = this.clips.length - 1; i >= 0; i--) if (out >= this.outStarts[i]) return i;
    return 0;
  }

  outToSrc(out: number): number {
    const i = this.clipIndexAtOut(Math.max(0, out));
    const c = this.clips[i];
    return Math.min(c.end, c.start + (Math.max(0, out) - this.outStarts[i]) * c.speed);
  }

  /** Index of the clip containing a source time, or -1 if that moment was cut. */
  clipIndexAtSrc(src: number): number {
    return this.clips.findIndex(c => src >= c.start && src <= c.end);
  }

  /** Output time of a source time. A cut moment maps to where the cut is (the start of the next clip). */
  srcToOut(src: number): number {
    for (let i = 0; i < this.clips.length; i++) {
      const c = this.clips[i];
      if (src < c.start) return this.outStarts[i];
      if (src <= c.end) return this.outStarts[i] + (src - c.start) / c.speed;
    }
    return this.duration;
  }
}

/** Where the recording sits in the output frame once the background padding is applied. */
export function contentRect(project: EditProject) {
  const { width: W, height: H } = project.video;
  const f = project.background.enabled ? 1 - 2 * project.background.padding : 1;
  return { x: (W * (1 - f)) / 2, y: (H * (1 - f)) / 2, width: W * f, height: H * f, f };
}

/** Parse #rrggbb into 0..255 channels. */
export function rgb(hexColor: string): [number, number, number] {
  const n = parseInt(hexColor.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
