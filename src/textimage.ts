// Text overlays are drawn by macOS (AppKit, through JavaScript for Automation) into PNGs, cached on disk.
// The editor preview shows these same PNGs, so the text looks identical in the preview and the export.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, access, open } from "node:fs/promises";
import path from "node:path";
import { FONTS, rgb, type TextOverlay } from "./project.js";

const run = promisify(execFile);

// Draws the text (and its rounded background box) into a transparent PNG and prints its size.
const JXA = `
ObjC.import('AppKit');
function run(argv) {
  const o = JSON.parse(argv[0]);
  let font = $.NSFont.fontWithNameSize(o.font, o.size);
  if (!font || font.isNil()) font = $.NSFont.systemFontOfSize(o.size);
  const para = $.NSMutableParagraphStyle.alloc.init;
  para.alignment = o.align === 'left' ? 0 : o.align === 'right' ? 2 : 1;
  para.lineSpacing = o.size * 0.12;
  const c = o.color;
  const attrs = $.NSMutableDictionary.alloc.init;
  attrs.setObjectForKey(font, $.NSFontAttributeName);
  attrs.setObjectForKey($.NSColor.colorWithSRGBRedGreenBlueAlpha(c[0] / 255, c[1] / 255, c[2] / 255, 1), $.NSForegroundColorAttributeName);
  attrs.setObjectForKey(para, $.NSParagraphStyleAttributeName);
  const str = $(o.text.length ? o.text : ' ');
  const opts = 1 | 2;
  const bound = str.boundingRectWithSizeOptionsAttributes($.NSMakeSize(o.maxWidth, 100000), opts, attrs);
  const tw = Math.ceil(bound.size.width), th = Math.ceil(bound.size.height);
  const W = tw + o.padding * 2, H = th + o.padding * 2;
  const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, W, H, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext(ctx);
  if (o.boxOpacity > 0) {
    const b = o.box;
    $.NSColor.colorWithSRGBRedGreenBlueAlpha(b[0] / 255, b[1] / 255, b[2] / 255, o.boxOpacity).setFill;
    $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(0, 0, W, H), o.radius, o.radius).fill;
  }
  str.drawWithRectOptionsAttributes($.NSMakeRect(o.padding, o.padding, tw, th), opts, attrs);
  ctx.flushGraphics;
  $.NSGraphicsContext.restoreGraphicsState;
  const ok = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically($(o.out), true);
  if (!ok) throw new Error('Failed to write PNG: ' + o.out);
  return JSON.stringify({ width: W, height: H });
}
`;

export type TextSpec = {
  text: string; font: string; size: number; maxWidth: number; align: string;
  color: [number, number, number]; box: [number, number, number]; boxOpacity: number; padding: number; radius: number;
};

/** Pixel-exact drawing parameters for an overlay in an output frame of the given size. */
export function textSpec(o: TextOverlay, frame: { width: number; height: number }): TextSpec {
  const size = Math.max(6, Math.round(o.size * frame.height));
  return {
    text: o.text, font: o.bold ? FONTS[o.font].bold : FONTS[o.font].regular, size,
    maxWidth: Math.round(o.width * frame.width), align: o.align,
    color: rgb(o.color), box: rgb(o.box), boxOpacity: o.boxOpacity,
    padding: Math.round(o.boxOpacity > 0 ? size * 0.55 : size * 0.15), radius: Math.round(size * 0.3),
  };
}

const exists = (p: string) => access(p).then(() => true, () => false);
const pending = new Map<string, Promise<string>>();

// Cap concurrent osascript renders so rapid slider drags don't flood macOS with JXA processes.
const MAX_JXA = 3;
let jxaActive = 0;
const jxaWaiters: (() => void)[] = [];
async function withJxaSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (jxaActive >= MAX_JXA) await new Promise<void>(res => jxaWaiters.push(res));
  jxaActive++;
  try {
    return await fn();
  } finally {
    jxaActive--;
    jxaWaiters.shift()?.();
  }
}

/** PNG for a text spec, drawn once and then served from `dir`. */
export async function textImage(spec: TextSpec, dir: string): Promise<string> {
  const key = createHash("sha1").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
  const out = path.join(dir, `text-${key}.png`);
  if (await exists(out)) return out;
  let job = pending.get(out);
  if (!job) {
    job = withJxaSlot(async () => {
      if (await exists(out)) return out;
      await mkdir(dir, { recursive: true });
      await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", JXA, JSON.stringify({ ...spec, out })], { timeout: 20000 });
      return out;
    }).finally(() => pending.delete(out));
    pending.set(out, job);
  }
  return job;
}

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Read PNG width/height directly from the IHDR header without spawning ffmpeg. */
async function pngDimensions(file: string): Promise<{ width: number; height: number }> {
  const fh = await open(file, "r");
  try {
    const hdr = Buffer.alloc(24);
    const { bytesRead } = await fh.read(hdr, 0, 24, 0);
    if (bytesRead < 24 || !hdr.subarray(0, 8).equals(PNG_SIG) || hdr.subarray(12, 16).toString("ascii") !== "IHDR") {
      throw new Error(`Invalid PNG header in ${file}`);
    }
    const width = hdr.readUInt32BE(16);
    const height = hdr.readUInt32BE(20);
    if (!width || !height) throw new Error(`Invalid PNG dimensions in ${file}`);
    return { width, height };
  } finally {
    await fh.close();
  }
}

/** Decode a PNG to straight-alpha RGBA bytes with ffmpeg. */
export async function decodeRgba(ffmpeg: string, file: string): Promise<{ width: number; height: number; data: Buffer }> {
  const { width, height } = await pngDimensions(file);
  const proc = spawn(ffmpeg, ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  proc.stderr!.on("data", (d: Buffer) => { err = (err + d).slice(-2000); });
  const closed = new Promise<number | null>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", code => resolve(code));
  });
  const chunks: Buffer[] = [];
  for await (const c of proc.stdout as AsyncIterable<Buffer>) chunks.push(c);
  const code = await closed;
  if (code !== 0) throw new Error(`ffmpeg failed decoding ${file} (exit ${code}): ${err}`.trim());
  const data = Buffer.concat(chunks);
  if (data.length !== width * height * 4) throw new Error(`Image ${file} decoded to ${data.length} bytes, expected ${width * height * 4}`);
  return { width, height, data };
}
