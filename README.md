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
| `plan_zooms` | Writes `<name>.zooms.json`: one zoom per burst of clicks or typing. Edit it before rendering if you like |
| `render_edit` | Renders `<name>.edited.mp4` with the zooms and a drawn pointer. Runs in the background |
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

## Zooms and the edited video

Each `mark` with `x` and `y` tells the renderer where an action happens:

- `kind: "click"`, `"double-click"`, `"right-click"` or `"type"` creates a zoom; `"move"` and `"scroll"` only move the pointer.
- `space: "region"` (default): points from the recorded area's top-left. `"screen"`: screen points. `"page"`: web page pixels, which needs `page_origin` (where the page's top-left sits inside the recorded area, in points) in `start_recording`.

How zooms are planned:

- Each action gets a window from 0.3 s before it to 2.5 s after it. Windows less than 2.5 s apart merge into one zoom, so the camera doesn't bounce in and out. Nothing new starts in the last second, and every zoom ends 0.8 s before the video does.
- Inside a zoom, actions that fit in about half the zoomed view are one "stop". The camera holds still on a stop and pans when the next action is outside it. Near an edge it sits flush with the edge rather than showing past it.
- The camera and pointer move on springs stepped at a fixed rate, so every render gives the same motion. The pointer heads for an action 0.5 s before it happens, and shrinks briefly as it clicks. A blue ring marks each click.

`<name>.zooms.json` is created once and then left alone, so you can edit it: `start`/`end` (ms), `zoom` (1–6), `mode` (`"auto"` follows the marks, `"manual"` holds `target: {x, y}` in 0–1), `snap` (0–0.45), `instant` (cut instead of animate) and `disabled`. Zooms must not overlap. Pass `replan: true` to rebuild it from the marks.

From a terminal:

```sh
npm run render -- ~/Movies/claude-recordings/demo.mp4               # plan if needed, then render
npm run render -- ~/Movies/claude-recordings/demo.mp4 --plan-only   # just write zooms.json
npm run render -- demo.mp4 --zoom 2.5 --replan --cursor-size 2 --out demo-final.mp4
```

Rendering runs on the CPU at about a third of real time for a 2400×1600 recording (a 1-minute video takes about 3 minutes). Zooming in on a Retina recording stays sharp up to 2×.

## Good to know

- **It records a region of the screen, not the window itself.** Anything that covers the window ends up in the video, so keep the window in front. Main display only for now.
- **Clicks Claude makes through browser tools are invisible to the recorder.** Those tools send events straight to the page, so the real pointer never moves. That's what `mark` is for: Claude logs each action and its position, and `render_edit` zooms there and draws the pointer.
- **Your own mouse is recorded**, clicks included, unless you start with `capture_cursor: false`. Use that when Claude drives, so the video doesn't show two pointers.
- **Mark times can be about 0.1 s early**: the clock starts when ffmpeg reports its first frame, slightly after the frame itself.
- **The browser built into the Claude app is part of Claude's window.** Record `app: "Claude"`, and Claude crops to the browser pane when editing. For Chrome, use `app: "Google Chrome"`.
- Video is encoded with Apple's hardware encoder (`h264_videotoolbox`) at 16 Mbps, which keeps text sharp without loading the CPU.

## Ideas for v2

- Real window capture with ScreenCaptureKit (a small Swift helper), so covered windows and other displays work.
- Record the Claude browser pane alone by passing its bounds.
