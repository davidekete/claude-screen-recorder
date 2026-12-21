# claude-screen-recorder

A small MCP server that lets Claude record a window on macOS. Claude starts a recording, drives the browser and stops it. The server then renders an edited copy that zooms in on each action and draws the pointer.

Recording happens on your Mac at full frame rate (30 to 60 fps). Only the finished file travels to Claude.

## Tools

| Tool | What it does |
| --- | --- |
| `list_windows` | Visible windows with app, title and bounds, plus the screen's Retina scale |
| `start_recording` | Records the main screen, cropped to a window (`app`, `title`) or a `region`. Returns an id |
| `mark` | Logs an action (`kind`, `x`, `y`, `label`) with its time in the video |
| `stop_recording` | Finishes the MP4 cleanly and writes `<name>.marks.json` beside it |
| `open_editor` | Opens the video editor for a recording in your browser and returns its URL |
| `plan_zooms` | Creates the edit `<name>.edit.json` if needed and returns its zooms: one per burst of clicks or typing |
| `render_edit` | Renders `<name>.edited.mp4` with the edit: cuts, speed, zooms, text, background and a drawn pointer. Runs in the background |
| `render_status` | Progress of a render |

## Setup

1. Install ffmpeg:

   ```sh
   brew install ffmpeg
   which ffmpeg   # /opt/homebrew/bin/ffmpeg on Apple Silicon, /usr/local/bin/ffmpeg on Intel
   which node     # you need this path in step 3
   ```

2. Build:

   ```sh
   npm install
   npm run build
   ```

3. Add it to Claude: in the Claude desktop app, open **Settings > Developer > Edit Config** and add this to `claude_desktop_config.json` (use your own paths):

   ```json
   {
     "mcpServers": {
       "screen-recorder": {
         "command": "/opt/homebrew/bin/node",
         "args": ["/Users/YOU/code/claude-screen-recorder/dist/index.js"],
         "env": {
           "FFMPEG_PATH": "/opt/homebrew/bin/ffmpeg",
           "RECORDINGS_DIR": "/Users/YOU/Movies/claude-recordings"
         }
       }
     }
   }
   ```

   Use full paths for `node` and `ffmpeg`. Claude starts MCP servers without your shell's `PATH`.

4. Restart Claude. The first recording makes macOS ask for **Screen Recording** permission for Claude. Allow it in **System Settings > Privacy & Security > Screen & System Audio Recording**, then restart Claude again.

5. In the chat where Claude will record, use **+ > Add folder** to connect your `RECORDINGS_DIR`. That's how Claude picks up the finished files.

## The editor

`open_editor` (or `npm run editor -- demo.mp4` in a terminal) opens a local editor in your browser:

- **Preview** that plays exactly like the export: the same camera, pointer and text, drawn from the same code.
- **Clips**: split at the playhead (`S`), drag a clip's edges to trim it, cut a clip out, or play it at 0.25× to 16×. You can also hide the pointer in one clip.
- **Zooms**: drag to move, drag the edges to resize, double-click the Zooms lane to add one. Set the zoom level, follow the clicks or hold a fixed point (click the frame to aim), edge snapping, and cut instead of animate.
- **Text**: double-click the Text lane (or press `T`) to add text. Set the font, size, colours, background box, wrap width, alignment and fade, and drag it into place in the preview. macOS draws the text, so the preview and export look the same.
- **Background**: a gradient or solid colour around the recording, with padding, rounded corners and a shadow.
- **Pointer**: show or hide it, its size, click rings, and how smoothly it moves.
- Undo and redo (`⌘Z`, `⇧⌘Z`), keyboard shortcuts, and **Export** with progress.

Edits are saved to `<name>.edit.json` as you make them. The server listens on `127.0.0.1` only, and every request needs the random token in the editor URL. If the recording file changes (a new take with the same name), the old edit is kept as `<name>.edit.previous-<time>.json` and a new one starts.

## Zooms and the edited video

Each `mark` with `x` and `y` tells the renderer where an action happens:

- `kind: "click"`, `"double-click"`, `"right-click"` or `"type"` creates a zoom; `"move"` and `"scroll"` only move the pointer.
- `space: "region"` (default): points from the recorded area's top-left. `"screen"`: screen points. `"page"`: web page pixels, which needs `page_origin` (where the page's top-left sits inside the recorded area, in points) in `start_recording`.

How zooms are planned:

- Each action gets a window from 0.3 s before it to 2.5 s after it. Windows less than 2.5 s apart merge into one zoom, so the camera doesn't bounce in and out. Nothing new starts in the last second, and every zoom ends 0.8 s before the video does.
- Inside a zoom, actions that fit in about half the zoomed view are one "stop". The camera holds still on a stop and pans when the next action is outside it. Near an edge it sits flush with the edge rather than showing past it.
- The camera moves on springs stepped at a fixed rate, so every render gives the same motion.
- The pointer moves like a hand on a mouse, planned ahead from the marks: it starts from rest, speeds up and slows to a stop (a minimum-jerk speed profile, with no kick at either end), takes longer for longer moves but much less than proportionally (Fitts's law), follows a gentle arc because the hand pivots at the wrist, and on long moves overshoots by a hair and corrects back. It lands 0.12 s before the button goes down and stays 0.08 s after it comes back up. Movement sets the pace: Quick, Smooth (default), Slow, or Jump (no movement). The camera starts panning to the next group as the pointer sets off for it.
- While it moves, the pointer leans into the direction of travel, up to about 9°, and stands up again when it stops, like Screen Studio's "Rotate cursor while moving". Turn it off with Tilt while moving in the editor (`cursor.tilt` in the edit).
- Clicks are pressed like a real mouse button. The pointer goes down fast to 82% of its size with its shadow tucked in, as if pushed against the screen, holds for 0.1 s, then springs back up with a small pop past full size. A left click registers on release, so the press ends at the mark; a right-click opens its menu on press, so the press starts at the mark; a double-click is two quick presses. Each press starts a blue ring.
- Zooms and pans ease in and out the way Screen Studio's do. A lone spring jumps off the line when it gets a new target, so the camera spring is fed through a faster "lead" spring: the camera starts from rest, picks up speed, then lands softly, and never overshoots. A zoom that changes target mid-move carries its speed into the new move.
- `camera.style` in the edit sets how fast that happens, named after Screen Studio's zoom animation styles: `slow` (settles in about 1.5 s), `mellow` (1.1 s, the default), `quick` (0.8 s) and `rapid` (0.55 s). Pick it under Zooms → Animation in the editor, with `zoom_animation` in `render_edit`, or with `--zoom-animation` on the command line. Edits saved before this setting existed open as `mellow`.

Zooms live in `<name>.edit.json` with the rest of the edit. Change them in the editor or in the file: `start`/`end` (ms in the recording), `zoom` (1–6), `mode` (`"auto"` follows the marks, `"manual"` holds `target: {x, y}` in 0–1), `snap` (0–0.45), `instant` (cut instead of animate) and `disabled`. Zooms must not overlap. Pass `replan: true` to rebuild them from the marks. A `<name>.zooms.json` from an earlier version is used to start the edit.

From a terminal:

```sh
npm run render -- ~/Movies/claude-recordings/demo.mp4               # plan if needed, then render
npm run render -- ~/Movies/claude-recordings/demo.mp4 --plan-only   # just create the edit and list it
npm run editor -- ~/Movies/claude-recordings/demo.mp4               # open the editor
npm run render -- demo.mp4 --zoom 2.5 --replan --cursor-size 2 --out demo-final.mp4
npm run render -- demo.mp4 --zoom-animation quick                    # faster zoom animation, saved to the edit
npm run render -- demo.mp4 --no-cursor                               # hide the pointer (saved; --cursor brings it back)
```

Rendering runs on the CPU and takes about 2.5 times the video's length for a 2400×1600 recording (a 1-minute video takes about 2.5 minutes). Zooming in on a Retina recording stays sharp up to 2×. The video is written to a `.partial` file and moved into place only when the render succeeds, so a failed render never replaces a good one.

## Recording on macOS 26 and later (ScreenCaptureKit helper)

On recent macOS versions ffmpeg's screen capture (AVFoundation) and `screencapture -v` can stop delivering frames. The server then uses a small Swift helper built on ScreenCaptureKit, Apple's current capture API. Build it once (needs the Xcode command line tools):

```sh
npm run build:helper            # writes dist/sck-recorder and dist/SCKRecorder.app (Apple silicon, macOS 15+)
./dist/sck-recorder --check     # from Terminal: checks (and asks for) Screen Recording permission
```

With the helper, `start_recording` with `app` records that window's own pixels: windows on top of it don't show, and it can sit on another Space. Visible windows are preferred over minimized or hidden ones.

The server launches `dist/SCKRecorder.app` with `open`, so macOS asks for Screen Recording permission for **SCK Recorder** by name; allow it in System Settings > Privacy & Security > Screen & System Audio Recording. The build signs the app ad hoc, so after a rebuild macOS may ask again. If the app isn't built, the server runs `dist/sck-recorder` directly, and then the `node` that runs this server needs the permission instead (`check_permission` prints its path). If the helper can't start for any other reason, recording falls back to ffmpeg, then `screencapture`.

## Good to know

- **Without the helper, it records a region of the screen, not the window itself.** Anything that covers the window ends up in the video, so keep the window in front. Main display only. Build the ScreenCaptureKit helper (above) to record the window's own pixels.
- **Clicks Claude makes through browser tools are invisible to the recorder.** Those tools send events straight to the page, so the real pointer never moves. That's what `mark` is for: Claude logs each action and its position, and `render_edit` zooms there and draws the pointer.
- **Your own mouse is recorded**, clicks included, unless you start with `capture_cursor: false`. Use that when Claude drives, so the video doesn't show two pointers.
- **Mark times can be about 0.1 s early**: the clock starts when ffmpeg reports its first frame, slightly after the frame itself.
- **The browser built into the Claude app is part of Claude's window.** Record `app: "Claude"`, and Claude crops to the browser pane when editing. For Chrome, use `app: "Google Chrome"`.
- Video is encoded with Apple's hardware encoder (`h264_videotoolbox`) at 16 Mbps, which keeps text sharp without loading the CPU.

## Ideas for v2

- Record the Claude browser pane alone by passing its bounds.
