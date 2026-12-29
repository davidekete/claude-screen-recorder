import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile, readdir, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Spring, CAMERA_SPRING } from "../dist/spring.js";
import { defaultProject, normalizeProject, TimeMap, contentRect } from "../dist/project.js";
import { planZooms, panFromPoint, pressTargetAt, cursorTargetAt, positioned } from "../dist/zooms.js";
import { computeTrack } from "../dist/motion.js";
import { saveProject, pathsFor, startRender, StaleEditError, tidyRecording } from "../dist/edit.js";

test("normalizeProject rejects prototype keys for overlay font", () => {
  const proj = normalizeProject({
    overlays: [{ start: 100, end: 1000, text: "hi", font: "toString" }],
  }, 5000);
  assert.equal(proj.overlays[0].font, "helvetica");

  const proj2 = normalizeProject({
    overlays: [{ start: 100, end: 1000, text: "hi", font: "constructor" }],
  }, 5000);
  assert.equal(proj2.overlays[0].font, "helvetica");
});

test("normalizeProject clamps zoom and overlay bounds to recording duration", () => {
  const proj = normalizeProject({
    zooms: [{ start: -500, end: 9000, zoom: 2, mode: "auto", snap: 0.25, instant: false, disabled: false }],
    overlays: [{ start: -100, end: 8000, text: "hello" }],
  }, 5000);
  assert.equal(proj.zooms[0].start, 0);
  assert.equal(proj.zooms[0].end, 5000);
  assert.equal(proj.overlays[0].start, 0);
  assert.equal(proj.overlays[0].end, 5000);
});

test("TimeMap converts source and output times across cuts and speeds", () => {
  const map = new TimeMap([
    { id: "a", start: 1000, end: 3000, speed: 2, hideCursor: false }, // out: 0..1000
    { id: "b", start: 6000, end: 8000, speed: 1, hideCursor: false }, // out: 1000..3000
  ]);
  assert.equal(map.duration, 3000);
  assert.equal(map.outToSrc(0), 1000);
  assert.equal(map.outToSrc(500), 2000);
  assert.equal(map.outToSrc(1000), 6000);
  assert.equal(map.outToSrc(2500), 7500);
  assert.equal(map.srcToOut(2000), 500);
  // Cut-out region collapses to the boundary of the next clip.
  assert.equal(map.srcToOut(4000), 1000);
  assert.equal(map.srcToOut(5000), 1000);
});

test("pressTargetAt ignores 'other' mark kind just like click rings", () => {
  const marks = positioned([
    { t: 1000, label: "other", kind: "other", x: 100, y: 100 },
    { t: 2000, label: "click", kind: "click", x: 200, y: 200 },
  ]);
  assert.equal(pressTargetAt(marks, 1000), 1);
  assert.ok(pressTargetAt(marks, 2000) < 1);
  assert.deepEqual(cursorTargetAt(marks, 1000), marks[0]);
});

test("computeTrack handles instant zooms at 16x speed", () => {
  const proj = defaultProject({ width: 1000, height: 1000 }, 10000, [
    { id: "z1", start: 2000, end: 5000, zoom: 3, mode: "manual", target: { x: 0.2, y: 0.2 }, snap: 0.25, instant: true, disabled: false },
  ]);
  proj.clips[0].speed = 16;
  const track = computeTrack(proj, [], 30, 2);
  // Find first frame inside the zoom; scale must snap immediately to 3 (not animate from 1).
  const inside = track.frames.find(f => f.src >= 2000 && f.src <= 5000);
  assert.ok(inside, "expected frame inside instant zoom");
  assert.equal(inside.scale, 3);
  // First frame after the zoom exits must snap immediately back to 1.
  const after = track.frames.find(f => f.src > 5000);
  assert.ok(after, "expected frame after instant zoom");
  assert.equal(after.scale, 1);
});

test("computeTrack snaps camera and cursor across hard cuts and skips zero-length cut overlays", () => {
  const proj = defaultProject({ width: 1000, height: 1000 }, 10000, [
    { id: "z1", start: 6500, end: 9500, zoom: 2, mode: "manual", target: { x: 0.9, y: 0.9 }, snap: 0.25, instant: false, disabled: false },
  ]);
  proj.clips = [
    { id: "c1", start: 0, end: 2000, speed: 1, hideCursor: false },
    { id: "c2", start: 7000, end: 9000, speed: 1, hideCursor: false },
  ];
  // Overlay completely inside the cut-out gap [3000, 4000] with fadeMs = 0.
  proj.overlays = [{
    id: "o1", start: 3000, end: 4000, text: "cut out", x: 0.5, y: 0.5, size: 0.05, width: 0.5,
    font: "helvetica", bold: true, align: "center", color: "#ffffff", box: "#000000", boxOpacity: 0.8, fadeMs: 0,
  }];
  const marks = [
    { t: 500, label: "first", kind: "click", x: 100, y: 100 },
    { t: 7000, label: "after cut", kind: "click", x: 900, y: 900 },
  ];
  const track = computeTrack(proj, marks, 30, 2);
  // Zero-length cut overlay must never appear on any frame.
  assert.equal(track.frames.some(f => f.overlays.length > 0), false);
  // At the first frame of clip 2 (src >= 7000), scale and cursor should snap immediately.
  const firstClip2 = track.frames.find(f => f.src >= 7000);
  assert.ok(firstClip2);
  assert.equal(firstClip2.scale, 2);
  assert.ok(firstClip2.cursor && Math.abs(firstClip2.cursor.x - 900) < 1 && Math.abs(firstClip2.cursor.y - 900) < 1);
});

test("computeTrack clamps camera viewport within frame even if spring overshoots", () => {
  const proj = defaultProject({ width: 1000, height: 1000 }, 6000, [
    { id: "z1", start: 0, end: 5000, zoom: 2, mode: "auto", snap: 0.25, instant: false, disabled: false },
  ]);
  const marks = [
    { t: 500, label: "right", kind: "click", x: 980, y: 980 },
    { t: 1200, label: "left", kind: "click", x: 20, y: 20 },
  ];
  const track = computeTrack(proj, marks, 30, 2);
  for (const f of track.frames) {
    assert.ok(f.left >= 0 && f.left <= 1000 * (1 - 1 / f.scale) + 1e-6, `left out of bounds: ${f.left}`);
    assert.ok(f.top >= 0 && f.top <= 1000 * (1 - 1 / f.scale) + 1e-6, `top out of bounds: ${f.top}`);
  }
});

test("planZooms merges nearby actions and respects margins", () => {
  const zooms = planZooms([
    { t: 1000, label: "a", kind: "click", x: 200, y: 200 },
    { t: 2500, label: "b", kind: "type", x: 220, y: 210 },
    { t: 9500, label: "too late", kind: "click", x: 500, y: 500 },
  ], 10000, 2.5);
  assert.equal(zooms.length, 1);
  assert.equal(zooms[0].zoom, 2.5);
  assert.equal(zooms[0].start, 700);
  assert.equal(zooms[0].end, 5000);
});

test("panFromPoint and contentRect behave predictably", () => {
  assert.equal(panFromPoint(0, 2, 0.25), 0);
  assert.equal(panFromPoint(0.5, 2, 0.25), 0.5);
  assert.equal(panFromPoint(1, 2, 0.25), 1);

  const p = defaultProject({ width: 1000, height: 500 }, 1000, []);
  p.background.enabled = true;
  p.background.padding = 0.1;
  const r = contentRect(p);
  assert.ok(Math.abs(r.x - 100) < 1e-6 && Math.abs(r.width - 800) < 1e-6);
});

test("Spring converges and ignores non-finite targets", () => {
  const s = new Spring(0, CAMERA_SPRING, 0.001);
  s.step(Number.NaN, 33);
  assert.equal(s.value, 0);
  for (let i = 0; i < 100; i++) s.step(1, 33);
  assert.equal(s.value, 1);
  assert.equal(s.velocity, 0);
});

test("saveProject serializes atomic writes and startRender rejects input === output", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "csr-test-"));
  try {
    const mp4 = path.join(dir, "demo.mp4");
    await writeFile(mp4, "fake-mp4");
    const p1 = defaultProject({ width: 100, height: 100 }, 1000, []);
    const p2 = defaultProject({ width: 100, height: 100 }, 1000, []);
    p2.cursor.size = 3;
    await Promise.all([saveProject(mp4, p1), saveProject(mp4, p2)]);
    const saved = JSON.parse(await readFile(pathsFor(mp4).project, "utf8"));
    assert.equal(saved.cursor.size, 3);
    assert.throws(() => startRender("/usr/bin/false", mp4, { output: mp4 }), /different from the input/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("working files live in a hidden folder, and old ones beside the video are moved there", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "csr-test-"));
  try {
    const mp4 = path.join(dir, "demo.mp4");
    await writeFile(mp4, "fake-mp4");
    assert.equal(path.dirname(pathsFor(mp4).marks), path.join(dir, ".screen-recorder"));
    assert.equal(pathsFor(mp4).edited, path.join(dir, "demo.edited.mp4"));

    await writeFile(path.join(dir, "demo.marks.json"), '{"marks":[]}');
    await writeFile(path.join(dir, "demo.edit.json"), '{"old":true}');
    await mkdir(path.join(dir, "demo.edit-assets"));
    await writeFile(path.join(dir, "demo.edit-assets", "t.png"), "png");
    await tidyRecording(mp4);
    assert.deepEqual((await readdir(dir)).sort(), [".screen-recorder", "demo.mp4"]);
    assert.equal(await readFile(pathsFor(mp4).marks, "utf8"), '{"marks":[]}');
    assert.equal(await readFile(path.join(pathsFor(mp4).assets, "t.png"), "utf8"), "png");

    // A newer file already in the hidden folder wins over an old one beside the video.
    await writeFile(path.join(dir, "demo.edit.json"), '{"stale":true}');
    await tidyRecording(mp4);
    assert.equal(await readFile(pathsFor(mp4).project, "utf8"), '{"old":true}');

    const other = path.join(dir, "fresh.mp4");
    await writeFile(other, "fake-mp4");
    await saveProject(other, defaultProject({ width: 100, height: 100 }, 1000, []));
    assert.ok(!(await readdir(dir)).includes("fresh.edit.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Eased camera (Screen Studio-style zoom animation styles)
import { EasedSpring, CAMERA_STYLES, CAMERA_STYLE_NAMES, DEFAULT_CAMERA_STYLE } from "../dist/spring.js";

const runSpring = (spring, target, ms, frameMs = 1000 / 60) => {
  const values = [];
  for (let t = 0; t < ms; t += frameMs) values.push(spring.step(target, frameMs));
  return values;
};

test("eased camera starts gently where the old single spring jolts", () => {
  const eased = runSpring(new EasedSpring(0, CAMERA_STYLES.mellow, 1e-5), 1, 100);
  const single = runSpring(new Spring(0, CAMERA_SPRING, 1e-5), 1, 100);
  assert.ok(eased[0] < 0.001, `first frame moved ${eased[0]}`);
  assert.ok(single[0] > 10 * eased[0], "the single spring should move far more on its first frame");
  // Speed keeps rising over the first frames instead of starting at full acceleration.
  const steps = eased.slice(0, 5).map((v, i) => v - (i ? eased[i - 1] : 0));
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] > steps[i - 1], "frame-to-frame motion should grow at the start");
});

test("every camera style lands without overshoot within its settle time", () => {
  const settle = { studio: 640, slow: 1500, mellow: 1100, quick: 800, rapid: 550 };
  const halfway = {};
  for (const name of CAMERA_STYLE_NAMES) {
    const values = runSpring(new EasedSpring(1, CAMERA_STYLES[name], 0.0005), 2, 2500);
    assert.ok(Math.max(...values) <= 2 + 1e-9, `${name} overshot to ${Math.max(...values)}`);
    const at = Math.round((settle[name] + 60) / (1000 / 60));
    assert.ok(values[at] > 1.99, `${name} not settled by ${settle[name]} ms (${values[at]})`);
    halfway[name] = values.findIndex(v => v >= 1.5);
  }
  assert.ok(halfway.slow > halfway.mellow && halfway.mellow > halfway.quick && halfway.quick > halfway.rapid,
    `styles should be ordered slow > mellow > quick > rapid: ${JSON.stringify(halfway)}`);
});

test("EasedSpring follows a target that changes mid-move without jumping", () => {
  const s = new EasedSpring(1, CAMERA_STYLES.quick, 0.0005);
  const a = runSpring(s, 2, 300);
  const b = runSpring(s, 1.4, 300);
  const joined = [...a, ...b];
  const steps = joined.slice(1).map((v, i) => Math.abs(v - joined[i]));
  assert.ok(Math.max(...steps) < 0.05, `largest per-frame step ${Math.max(...steps)}`);
  s.snap(3);
  assert.equal(s.step(Number.NaN, 16), 3);
});

test("camera style defaults to mellow and rejects unknown styles", () => {
  assert.equal(DEFAULT_CAMERA_STYLE, "mellow");
  const old = normalizeProject({ video: { width: 1920, height: 1080 } }, 5000);
  assert.equal(old.camera.style, "mellow");
  assert.equal(normalizeProject({ video: { width: 1920, height: 1080 }, camera: { style: "warp" } }, 5000).camera.style, "mellow");
  assert.equal(normalizeProject({ video: { width: 1920, height: 1080 }, camera: { style: "rapid" } }, 5000).camera.style, "rapid");
});

test("computeTrack zooms in gently with the eased camera", () => {
  const proj = defaultProject({ width: 1920, height: 1080 }, 6000, [
    { id: "z", start: 1000, end: 4500, zoom: 2, mode: "manual", target: { x: 0.5, y: 0.5 }, snap: 0, instant: false, disabled: false },
  ]);
  proj.camera.style = "mellow";
  const track = computeTrack(proj, [], 60, 1);
  const first = track.frames.findIndex(f => f.scale > 1);
  assert.ok(first > 0);
  const grow = [1, 2, 3].map(i => track.frames[first + i].scale - track.frames[first + i - 1].scale);
  assert.ok(grow[0] < grow[1] && grow[1] < grow[2], `zoom should accelerate gradually: ${grow}`);
  assert.ok(track.frames[first + 1].scale - 1 < 0.002, "no visible kick on the first frames");
  const settled = track.frames[Math.round(3 * 60)];
  assert.ok(Math.abs(settled.scale - 2) < 0.01, `zoom should arrive (scale ${settled.scale})`);
});

// ---- Click simulation: the pointer presses down and pops back like a real mouse button
import { pressStrokes } from "../dist/zooms.js";
import { cursorShadow } from "../dist/motion.js";

const clickTrack = (kind, t = 1000) => {
  const proj = defaultProject({ width: 1920, height: 1080 }, 3000, []);
  proj.cursor.clickRings = true;
  const marks = [{ t: 200, label: "start", kind: "move", x: 900, y: 500 }, { t, label: kind, kind, x: 900, y: 500 }];
  const track = computeTrack(proj, marks, 60, 1);
  const at = ms => track.frames[Math.round(ms / (1000 / 60))].cursor;
  const base = track.frames[Math.round(600 / (1000 / 60))].cursor.scale;
  return { track, at, base };
};

test("a click presses the pointer down before it registers, then pops back", () => {
  const { at, base } = clickTrack("click");
  assert.ok(Math.abs(at(850).scale - base) < 1e-6, "button still up 150 ms before the click");
  assert.ok(at(1000).scale < base * 0.86, `pressed at the click (${at(1000).scale / base})`);
  assert.ok(at(1000).press > 0.9, "press reported for the shadow");
  const after = [];
  for (let ms = 1020; ms <= 1250; ms += 1000 / 60) after.push(at(ms).scale / base);
  assert.ok(Math.max(...after) > 1.01, `release should pop past full size (${Math.max(...after)})`);
  assert.ok(Math.abs(at(1600).scale / base - 1) < 0.002, "settled after the release");
});

test("a double-click is two separate presses, a right-click presses at the mark", () => {
  const { track, base } = clickTrack("double-click");
  const s = track.frames.map(f => f.cursor.scale / base);
  let dips = 0;
  for (let i = 1; i < s.length - 1; i++) if (s[i] < 0.9 && s[i] <= s[i - 1] && s[i] < s[i + 1]) dips++;
  assert.equal(dips, 2);
  assert.equal(pressStrokes({ t: 1000, label: "", kind: "double-click" }).length, 2);
  const r = clickTrack("right-click");
  assert.ok(Math.abs(r.at(970).scale - r.base) < 1e-3, "right-click not pressed before the mark");
  assert.ok(r.at(1060).scale < r.base * 0.86, "right-click pressed just after the mark");
  assert.deepEqual(pressStrokes({ t: 1000, label: "", kind: "move" }), []);
});

test("each press gets its own click ring and the shadow tucks in while pressed", () => {
  const { at } = clickTrack("double-click");
  const [[d1], [d2]] = pressStrokes({ t: 1000, label: "", kind: "double-click" });
  assert.equal(at(d2 + 20).rings === undefined, true); // rings live on the frame, not the cursor
  const { track } = clickTrack("double-click");
  const ringsAt = ms => track.frames[Math.round(ms / (1000 / 60))].rings.length;
  assert.equal(ringsAt(d1 + 20), 1);
  assert.equal(ringsAt(d2 + 20), 2);
  assert.ok(cursorShadow(1).offset < cursorShadow(0).offset && cursorShadow(1).opacity > cursorShadow(0).opacity);
});

// ---- Human-like pointer movement
import { CursorPath, MOTION } from "../dist/cursor.js";
import { CameraPlanner } from "../dist/zooms.js";

const twoClicks = (x2, y2, t2 = 3000) => positioned([
  { t: 1000, label: "a", kind: "click", x: 100, y: 500 },
  { t: t2, label: "b", kind: "click", x: x2, y: y2 },
]);

test("a move starts from rest, arcs, and lands settled before the button goes down", () => {
  const marks = twoClicks(1700, 500);
  const path = new CursorPath(marks, 2, 1);
  const [mv] = path.moves;
  const down = pressStrokes(marks[1])[0][0];
  assert.ok(mv.end <= down - MOTION.settleMs + 1e-6, "arrives before the settle window");
  // Gentle start: almost no movement in the first 1/60 s.
  assert.ok(path.at(mv.start + 16.7).x - 100 < 0.5, `moved ${path.at(mv.start + 16.7).x - 100}px in the first frame`);
  // Settled: on target and still just before the press.
  const p = path.at(down - 30), v = path.velocity(down - 30);
  assert.ok(Math.abs(p.x - 1700) < 0.01 && Math.abs(p.y - 500) < 0.01);
  assert.ok(Math.hypot(v.x, v.y) < 1e-6);
  // Arc: halfway through, the path bulges upward off the straight line.
  const mid = path.at((mv.start + mv.end) / 2);
  assert.ok(500 - mid.y > 0.03 * 1600, `bulge ${500 - mid.y}px`);
});

test("longer moves take longer, but much less than proportionally (Fitts's law)", () => {
  const dur = d => { const [mv] = new CursorPath(twoClicks(100 + d, 500, 9000), 2, 1).moves; return mv.end - mv.start; };
  const short = dur(200), long = dur(1600);
  assert.ok(long > short, `${long} > ${short}`);
  assert.ok(long < short * 2, "8x the distance takes far less than 8x the time");
  const slow = new CursorPath(twoClicks(900, 500, 9000), 2, 1.3).moves[0];
  const quick = new CursorPath(twoClicks(900, 500, 9000), 2, 0.75).moves[0];
  assert.ok(slow.end - slow.start > quick.end - quick.start);
});

test("long moves overshoot a hair and correct; short ones don't; Jump teleports", () => {
  const far = new CursorPath(twoClicks(1700, 500), 2, 1);
  const [mv] = far.moves;
  let maxX = 0;
  for (let t = mv.start; t <= mv.end; t += 2) maxX = Math.max(maxX, far.at(t).x);
  assert.ok(maxX > 1700 && maxX <= 1700 + MOTION.overshoot.maxPt * 2 + 1e-6, `peak ${maxX}`);
  const near = new CursorPath(twoClicks(300, 500), 2, 1);
  for (let t = near.moves[0].start; t <= near.moves[0].end; t += 2) assert.ok(near.at(t).x <= 300 + 1e-6);
  const jump = new CursorPath(twoClicks(1700, 500), 2, null);
  const [j] = jump.moves;
  assert.equal(j.start, j.end);
  assert.equal(jump.at(j.start - 1).x, 100);
  assert.equal(jump.at(j.start).x, 1700);
});

test("the pointer leans into sideways moves and stands up again at rest", () => {
  const proj = defaultProject({ width: 1920, height: 1080 }, 4000, []);
  const right = computeTrack(proj, twoClicks(1700, 500), 60, 2).frames.map(f => f.cursor.angle);
  const left = computeTrack(proj, positioned([
    { t: 1000, label: "a", kind: "click", x: 1700, y: 500 }, { t: 3000, label: "b", kind: "click", x: 100, y: 500 },
  ]), 60, 2).frames.map(f => f.cursor.angle);
  assert.ok(Math.max(...right) > 3 && Math.max(...right) <= 10.5, `right lean ${Math.max(...right)}`);
  assert.ok(Math.min(...left) < -3, `left lean ${Math.min(...left)}`);
  assert.ok(Math.abs(right[Math.round(3.6 * 60)]) < 0.2, "upright again after landing");
  proj.cursor.tilt = false;
  assert.ok(computeTrack(proj, twoClicks(1700, 500), 60, 2).frames.every(f => f.cursor.angle === 0));
});

test("the camera starts panning to the next group when the pointer sets off for it", () => {
  const marks = twoClicks(1800, 900, 6000);
  const zoom = { id: "z", start: 500, end: 7000, zoom: 2, mode: "auto", snap: 0, instant: false, disabled: false };
  const path = new CursorPath(marks, 2, 1);
  const cam = new CameraPlanner([zoom], marks, 1920, 1080, m => path.setOff(m));
  const off = path.moves[0].start;
  assert.ok(Math.abs(cam.focusAt(off - 20).x - 100) < 1, "still on the first group before the pointer leaves");
  assert.ok(Math.abs(cam.focusAt(off + 20).x - 1800) < 1, "on its way to the second as the pointer sets off");
});

// ---- Regressions from code review

test("Jump (smoothing 'off') teleports the pointer in the rendered track and doesn't lean", () => {
  const proj = defaultProject({ width: 1920, height: 1080 }, 4000, []);
  proj.cursor.smoothing = "off";
  const frames = computeTrack(proj, twoClicks(1700, 500), 60, 2).frames;
  const xs = frames.map(f => f.cursor.x);
  const between = xs.filter(x => x > 300 && x < 1500);
  assert.equal(between.length, 0, "no frame mid-glide");
  assert.ok(frames.every(f => f.cursor.angle === 0), "no tilt without movement");
});

test("the release pop dips below zero (keeps the underdamped spring)", () => {
  const proj = defaultProject({ width: 1920, height: 1080 }, 4000, []);
  const frames = computeTrack(proj, twoClicks(1700, 500), 120, 2).frames;
  const base = 2 * proj.cursor.size * contentRect(proj).f;
  // With the stiff press spring cutting in below zero, the pop peaked near 1.3% over full size; it should reach ~2.9%.
  const pop = Math.max(...frames.map(f => f.cursor.scale / base - 1));
  assert.ok(pop > 0.02, `pointer pops past full size after a click (peak ${pop.toFixed(4)})`);
});

test("a failed save rejects for the caller without an unhandled rejection", async () => {
  let unhandled = null;
  const onUnhandled = e => { unhandled = e; };
  process.on("unhandledRejection", onUnhandled);
  try {
    const p = defaultProject({ width: 100, height: 100 }, 1000, []);
    await assert.rejects(saveProject(path.join(os.tmpdir(), "csr-missing-dir", "x", "demo.mp4"), p));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled, null);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("saving an old take's edit over a new recording is refused", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "csr-test-"));
  try {
    const mp4 = path.join(dir, "demo.mp4");
    await writeFile(mp4, "take-one");
    const { stat } = await import("node:fs/promises");
    const s = await stat(mp4);
    const take = { bytes: s.size, modified: Math.round(s.mtimeMs) };
    const p = defaultProject({ width: 100, height: 100 }, 1000, []);
    await saveProject(mp4, p, take);
    await writeFile(mp4, "take-two, longer");
    await assert.rejects(saveProject(mp4, p, take), StaleEditError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every module the editor imports is served by the editor's allowlist", async () => {
  const src = await readFile(new URL("../src/editor-server.ts", import.meta.url), "utf8");
  const allowed = new Set(JSON.parse(src.match(/BROWSER_JS = new Set\((\[[^\]]*\])\)/)[1]));
  const seen = new Set(), queue = ["editor/app.js"];
  while (queue.length) {
    const mod = queue.pop();
    if (seen.has(mod)) continue;
    seen.add(mod);
    const code = await readFile(new URL(`../dist/${mod}`, import.meta.url), "utf8");
    for (const [, spec] of code.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"(\.[^"]+)"/gm)) {
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(mod), spec)));
    }
  }
  for (const mod of seen) assert.ok(allowed.has(mod), `${mod} is imported by the editor but not served`);
});

// ---- Matching Screen Studio
import { exposures } from "../dist/motion.js";
import { trimIdle } from "../dist/project.js";
import { SHAPES } from "../dist/shapes.js";

test("the studio style follows the zoom curve measured from a Screen Studio export", () => {
  // Zoom level, frame by frame at 30 fps, from the first frame that moved (1x to 2.06x).
  const measured = [1.059, 1.179, 1.309, 1.442, 1.56, 1.661, 1.749, 1.821, 1.88, 1.927, 1.963, 1.991, 2.013, 2.029, 2.04, 2.05];
  let best = Infinity;
  for (let lead = 0; lead < 60; lead += 2) {   // the export doesn't say when within a frame the zoom began
    const s = new EasedSpring(1, CAMERA_STYLES.studio, 0.0005);
    s.step(2.06, lead);
    best = Math.min(best, Math.max(...measured.map(z => Math.abs(s.step(2.06, 1000 / 30) - z))));
  }
  assert.ok(best < 0.035, `off by up to ${best.toFixed(3)}x`);
});

test("a zoom grows around one fixed point", () => {
  const proj = defaultProject({ width: 2000, height: 1000 }, 5000, [
    { id: "z", start: 1000, end: 4500, zoom: 2, mode: "manual", target: { x: 0.7, y: 0.3 }, snap: 0.25, instant: false, disabled: false },
  ]);
  const moving = computeTrack(proj, [], 30, 2).frames.filter(f => f.scale > 1.05);
  for (const f of moving) {
    assert.ok(Math.abs(f.left / (1 - 1 / f.scale) / 2000 - 0.9) < 1e-6);
    assert.ok(Math.abs(f.top / (1 - 1 / f.scale) / 1000 - 0.1) < 1e-6);
  }
});

test("motion blur covers half a frame around it, only while something moves, never across a cut", () => {
  const proj = defaultProject({ width: 2000, height: 1000 }, 5000, [
    { id: "z", start: 1000, end: 4500, zoom: 2, mode: "manual", target: { x: 0.5, y: 0.5 }, snap: 0.25, instant: false, disabled: false },
  ]);
  proj.clips = [{ id: "a", start: 0, end: 1200, speed: 1, hideCursor: false }, { id: "b", start: 3000, end: 5000, speed: 1, hideCursor: false }];
  const track = computeTrack(proj, [], 30, 2);
  assert.equal(exposures(track, 10, 0.5, 2000, 1000), null, "still");
  assert.equal(exposures(track, 34, 0, 2000, 1000), null, "off");
  const e = exposures(track, 34, 0.5, 2000, 1000);
  const [a, b] = [track.frames[33], track.frames[34]];
  assert.ok(e.length >= 3 && e.length <= 32);
  const mid = (e[0].scale * e.at(-1).scale) ** 0.5;
  assert.ok(Math.abs(mid - b.scale) < 1e-6, "centred on the frame");
  assert.ok(e.at(-1).scale / e[0].scale < (b.scale / a.scale) ** 0.5 + 1e-9);
  const cut = track.frames.findIndex(f => f.src >= 3000);
  assert.equal(track.frames[cut].cut, true);
  assert.equal(exposures(track, cut, 0.5, 2000, 1000), null, "cut");
});

test("the pointer turns into the target's shape as it lands", () => {
  const marks = twoClicks(1700, 500);
  marks[1].cursor = "hand";
  const p = new CursorPath(marks, 2, 1), [mv] = p.moves;
  assert.equal(p.shapeAt(500), "arrow");
  assert.equal(p.shapeAt((mv.start + mv.end) / 2), "arrow");
  assert.equal(p.shapeAt(mv.end - 5), "hand");
  assert.equal(p.shapeAt(5000), "hand");
  for (const layers of Object.values(SHAPES)) assert.ok(layers.length >= 2);
});

test("trimIdle cuts long waits, with the camera and pointer at rest on both sides", () => {
  const marks = positioned([
    { t: 5000, label: "a", kind: "click", x: 300, y: 300 },
    { t: 20000, label: "b", kind: "click", x: 1500, y: 800 },
    { t: 24000, label: "c", kind: "type", x: 1500, y: 800 },
    { t: 45000, label: "d", kind: "move", x: 200, y: 200 },
  ]);
  const zooms = planZooms(marks, 60000);
  const clips = trimIdle(marks, zooms, 60000, 2);
  assert.ok(clips.reduce((n, c) => n + c.end - c.start, 0) < 26000, JSON.stringify(clips));
  for (const m of marks) assert.ok(clips.some(c => c.start <= m.t - 300 && c.end >= m.t + 1000), `keeps ${m.label}`);
  const full = defaultProject({ width: 1920, height: 1080 }, 60000, zooms);
  const frames = computeTrack(full, marks, 60, 2).frames;
  const at = t => frames[Math.min(frames.length - 1, Math.round(t * 60 / 1000))];
  // The pointer drifts a little at rest (in output time), so it's checked in the trimmed video: no jump at a cut.
  const trimmed = computeTrack({ ...full, clips }, marks, 60, 2);
  for (let i = 1; i < clips.length; i++) {
    const a = at(clips[i - 1].end), b = at(clips[i].start);
    assert.ok(Math.abs(a.scale - b.scale) < 0.01, `camera jumps at cut ${i}: ${a.scale} to ${b.scale}`);
    const n = Math.round(trimmed.map.outStarts[i] * 60 / 1000);
    const p = trimmed.frames[n - 1].cursor, q = trimmed.frames[n].cursor;
    assert.ok(Math.hypot(p.x - q.x, p.y - q.y) < 1, `pointer jumps at cut ${i}`);
  }
  assert.equal(trimIdle([], [], 5000, 2).length, 1);
});

test("old edits keep their look; new ones start matched to Screen Studio", () => {
  const old = normalizeProject({ video: { width: 100, height: 100 }, camera: { style: "mellow" } }, 1000);
  assert.deepEqual(old.camera, { style: "mellow", blur: 0 });
  assert.deepEqual(defaultProject({ width: 100, height: 100 }, 1000, []).camera, { style: "studio", blur: 0.5 });
});

// ---- The camera arrives before the click

const zoomOf = (start, end, extra = {}) => ({ id: "z", start, end, zoom: 2, mode: "auto", snap: 0, instant: false, disabled: false, ...extra });
// How far the camera still has to go (share of its move) when the button goes down for each click.
function leftAtPress(project, marks) {
  const track = computeTrack(project, marks, 60, 2);
  const at = t => track.frames[Math.round((track.map.srcToOut(t) / 1000) * 60)];
  return marks.filter(m => m.kind === "click").map(m => {
    const f = at(pressStrokes(m)[0][0]), end = at(m.t + 1500);
    const span = Math.abs(end.scale - 1) + Math.abs(end.left) + Math.abs(end.top) || 1;
    return (Math.abs(end.scale - f.scale) + Math.abs(end.left - f.left) + Math.abs(end.top - f.top)) / span;
  });
}

test("each zoom starts early enough to have settled before its first click, whatever the style", () => {
  for (const style of ["studio", "mellow", "slow"]) {
    const proj = defaultProject({ width: 1920, height: 1080 }, 8000, [zoomOf(1800, 6000)]);
    proj.camera = { style, blur: 0 };
    const marks = positioned([{ t: 2000, label: "a", kind: "click", x: 1500, y: 800 }]);
    const [left] = leftAtPress(proj, marks);
    assert.ok(left < 0.03, `${style}: ${(left * 100).toFixed(1)}% of the zoom still to go at the click`);
  }
});

test("a pan to the next group has settled before its click, but never leaves the last group early", () => {
  const proj = defaultProject({ width: 1920, height: 1080 }, 9000, [zoomOf(500, 8000)]);
  proj.camera = { style: "mellow", blur: 0 };
  const marks = positioned([
    { t: 1500, label: "a", kind: "click", x: 200, y: 200 },
    { t: 3000, label: "b", kind: "click", x: 1700, y: 900 },
  ]);
  const track = computeTrack(proj, marks, 60, 2);
  const frame = t => track.frames[Math.round((t / 1000) * 60)];
  const panEnd = frame(5000).left;
  assert.ok(Math.abs(frame(pressStrokes(marks[1])[0][0]).left - panEnd) / panEnd < 0.03, "arrived at b before its click");
  // Even when the next click is so close that the run-up would start before this one, the camera stays put
  // until shortly after it.
  const close = positioned([marks[0], { ...marks[1], t: 2000 }]);
  const planner = new CameraPlanner([zoomOf(500, 8000)], close, 1920, 1080, undefined, t => t - 1100);
  assert.equal(planner.focusAt(1640).x, 200, "still on a just after its click");
  assert.equal(planner.focusAt(1660).x, 1700, "then straight on to b");
});

test("the camera's run-up never reaches back across a cut, and an instant zoom stays instant", () => {
  const proj = defaultProject({ width: 1920, height: 1080 }, 8000, [zoomOf(3100, 6000)]);
  proj.clips = [
    { id: "a", start: 0, end: 2000, speed: 1, hideCursor: false },
    { id: "b", start: 3000, end: 8000, speed: 1, hideCursor: false },
  ];
  const marks = positioned([{ t: 3300, label: "a", kind: "click", x: 1500, y: 800 }]);
  const track = computeTrack(proj, marks, 60, 2);
  assert.ok(track.frames.filter(f => f.src < 2000).every(f => f.scale === 1), "no zooming before the cut");
  const planner = new CameraPlanner([zoomOf(3100, 6000, { instant: true })], marks, 1920, 1080, undefined, t => t - 800);
  assert.equal(planner.beginOf(planner["zooms"][0]), 3100);
});

// ---- The pointer at rest, and on a click

import { idleDrift, DRIFT } from "../dist/cursor.js";

test("a resting pointer drifts a few points, smoothly, and is back in place for every move and click", () => {
  const marks = positioned([
    { t: 1000, label: "a", kind: "click", x: 400, y: 400 },
    { t: 9000, label: "b", kind: "click", x: 1400, y: 700 },
  ]);
  const proj = defaultProject({ width: 1920, height: 1080 }, 12000, []);
  const track = computeTrack(proj, marks, 60, 2);
  const path = new CursorPath(marks, 2, 1);
  const off = track.frames.map(f => { const p = path.at(f.src); return Math.hypot(f.cursor.x - p.x, f.cursor.y - p.y); });
  const most = Math.max(...off);
  assert.ok(most > 2 && most <= DRIFT.amplitudePt * 2 * 1.01, `drifts up to ${most.toFixed(2)} px`);
  for (const m of marks) for (const [down, up] of pressStrokes(m)) {
    for (let t = down - 100; t <= up; t += 1000 / 60) assert.equal(off[Math.round(t * 60 / 1000)], 0, `still at ${t} for ${m.label}`);
  }
  for (let i = 1; i < track.frames.length; i++) {
    const a = track.frames[i - 1].cursor, b = track.frames[i].cursor;
    if (off[i] || off[i - 1]) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 0.5, `drift is slow (frame ${i})`);
  }
  assert.deepEqual(idleDrift(5000, [[0, 10000]]), { x: 0, y: 0 });
  const jump = defaultProject({ width: 1920, height: 1080 }, 12000, []);
  jump.cursor.smoothing = "off";
  assert.ok(computeTrack(jump, marks, 60, 2).frames.every(f => f.cursor.x === 400 || f.cursor.x === 1400), "Jump doesn't drift");
});

test("a click squeezes the pointer visibly, then it pops back past full size", () => {
  const marks = positioned([{ t: 1000, label: "a", kind: "click", x: 400, y: 400 }]);
  const proj = defaultProject({ width: 1920, height: 1080 }, 3000, []);
  proj.cursor.tilt = false;
  const frames = computeTrack(proj, marks, 60, 2).frames;
  const full = frames[30].cursor.scale;
  const sizes = frames.slice(55, 90).map(f => f.cursor.scale / full);
  const [down, up] = pressStrokes(marks[0])[0];
  const at = t => frames[Math.round(t * 60 / 1000)].cursor.scale / full;
  assert.ok(at(down + 17) > 0.85, "eases in rather than snapping");
  assert.ok(Math.min(...sizes) < 0.8, `squeezes to ${Math.min(...sizes).toFixed(2)}`);
  assert.ok(Math.max(...sizes) > 1.01, "pops past full size on release");
  assert.ok(Math.abs(at(up + 600) - 1) < 0.005, "and settles");
});

// ---- Rendering on worker threads

import { renderProject } from "../dist/render.js";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const FFMPEG = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
test("rendering on worker threads gives exactly the same frames as one thread", { skip: !existsSync(FFMPEG) && "no ffmpeg" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "csr-render-"));
  try {
    const input = path.join(dir, "in.mp4");
    // A moving test pattern that stops for the last second, so the still-scene shortcut is used too.
    execFileSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=3",
      "-vf", "trim=0:2,tpad=stop_mode=clone:stop_duration=1", "-pix_fmt", "yuv420p", input]);
    const marks = positioned([
      { t: 400, label: "a", kind: "click", x: 60, y: 60 },
      { t: 1500, label: "b", kind: "click", x: 260, y: 180 },
    ]);
    const project = defaultProject({ width: 320, height: 240 }, 3000, planZooms(marks, 3000, 2));
    project.background.enabled = true;
    project.cursor.clickRings = true;
    const run = async workers => {
      const frames = [];
      await renderProject({
        ffmpeg: FFMPEG, input, output: path.join(dir, `out-${workers}.mp4`), project, marks, pointScale: 1,
        assetsDir: dir, workers, onFrame: (n, f) => frames.push(createHash("sha1").update(f).digest("hex")),
      });
      return frames;
    };
    const one = await run(1), many = await run(3);
    assert.equal(one.length, 90);
    assert.deepEqual(many, one);
    assert.ok(existsSync(path.join(dir, "out-3.mp4")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Setup for every MCP client, and what the server tells agents

import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_JS = path.resolve("dist/index.js");

test("setup adds the server to every client it finds, keeps their other servers, and uninstall removes only its own", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "srm-home-"));
  try {
    const at = (...p) => path.join(home, ...p);
    const vscode = at("Library", "Application Support", "Code", "User", "mcp.json");
    const desktop = at("Library", "Application Support", "Claude", "claude_desktop_config.json");
    const codex = at(".codex", "config.toml");
    await mkdir(path.dirname(vscode), { recursive: true });
    await mkdir(path.dirname(desktop), { recursive: true });
    await mkdir(at(".cursor"), { recursive: true });
    await mkdir(at(".codeium", "windsurf"), { recursive: true });
    await mkdir(at(".gemini"), { recursive: true });
    await mkdir(at(".codex"), { recursive: true });
    await writeFile(vscode, JSON.stringify({ servers: { other: { type: "stdio", command: "x" } }, inputs: [] }));
    await writeFile(desktop, JSON.stringify({ mcpServers: { other: { command: "y" } }, preferences: { a: 1 } }));
    await writeFile(codex, 'model = "m"\n\n[mcp_servers.other]\ncommand = "z"\n');
    const env = { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, NO_COLOR: "1" };
    delete env.CLAUDE_DESKTOP_CONFIG;
    const cli = (...args) => spawnSync(process.execPath, [SERVER_JS, ...args], { env, encoding: "utf8", input: "" });

    const r = cli("setup", "--yes", "--no-permission", "--no-claude-code", "--recordings", at("rec"));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const json = async f => JSON.parse(await readFile(f, "utf8"));
    for (const [file, key] of [[desktop, "mcpServers"], [at(".cursor", "mcp.json"), "mcpServers"], [vscode, "servers"],
      [at(".codeium", "windsurf", "mcp_config.json"), "mcpServers"], [at(".gemini", "settings.json"), "mcpServers"]]) {
      const entry = (await json(file))[key]["screen-recorder"];
      assert.equal(entry.args[0], SERVER_JS, file);
      assert.equal(entry.env.RECORDINGS_DIR, at("rec"), file);
    }
    assert.equal((await json(vscode)).servers["screen-recorder"].type, "stdio");
    assert.ok((await json(vscode)).servers.other, "VS Code's other server is kept");
    assert.deepEqual((await json(desktop)).preferences, { a: 1 }, "Claude Desktop's other settings are kept");
    const toml = await readFile(codex, "utf8");
    assert.match(toml, /\[mcp_servers\.screen-recorder\]\ncommand = ".+"\nargs = \[".+index\.js"\]/);
    assert.match(toml, /\[mcp_servers\.screen-recorder\.env\]\nFFMPEG_PATH = /);
    assert.match(toml, /\[mcp_servers\.other\]\ncommand = "z"/, "Codex's other server is kept");

    assert.equal(cli("setup", "--yes", "--no-permission", "--no-claude-code", "--recordings", at("rec")).status, 0);
    assert.equal(await readFile(codex, "utf8"), toml, "running setup again changes nothing");

    assert.equal(cli("uninstall").status, 0);
    assert.equal((await json(vscode)).servers["screen-recorder"], undefined);
    assert.ok((await json(vscode)).servers.other);
    assert.equal((await json(desktop)).mcpServers["screen-recorder"], undefined);
    const after = await readFile(codex, "utf8");
    assert.doesNotMatch(after, /screen-recorder/);
    assert.match(after, /model = "m"/);
    assert.match(after, /\[mcp_servers\.other\]/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("setup --only picks apps, and unknown apps are refused", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "srm-home-"));
  try {
    await mkdir(path.join(home, ".cursor"), { recursive: true });
    await mkdir(path.join(home, ".gemini"), { recursive: true });
    const env = { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, NO_COLOR: "1" };
    const cli = (...args) => spawnSync(process.execPath, [SERVER_JS, ...args], { env, encoding: "utf8", input: "" });
    assert.equal(cli("setup", "--yes", "--no-permission", "--only", "cursor", "--recordings", path.join(home, "rec")).status, 0);
    assert.ok(existsSync(path.join(home, ".cursor", "mcp.json")));
    assert.ok(!existsSync(path.join(home, ".gemini", "settings.json")), "gemini was left out");
    const bad = cli("setup", "--only", "notepad");
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /Unknown app: notepad/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the server tells agents when and how to use it, and offers a record_demo prompt", async () => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER_JS], env: { ...process.env, RECORDINGS_DIR: os.tmpdir() } }));
  try {
    const instructions = client.getInstructions();
    assert.match(instructions, /screen recording/);
    for (const tool of ["list_windows", "start_recording", "mark", "stop_recording", "open_editor", "render_edit"]) {
      assert.ok(instructions.includes(tool), tool);
    }
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map(p => p.name), ["record_demo"]);
    const prompt = await client.getPrompt({ name: "record_demo", arguments: { task: "search example.com", app: "Safari", finish: "render" } });
    const text = prompt.messages[0].content.text;
    assert.match(text, /search example\.com/);
    assert.match(text, /app "Safari"/);
    assert.match(text, /render_edit/);
    const { tools } = await client.listTools();
    assert.ok(tools.every(t => !/claude/i.test(JSON.stringify(t))), "no tool assumes a particular agent");
  } finally {
    await client.close();
  }
});
