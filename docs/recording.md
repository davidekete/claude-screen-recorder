# Recording

The MCP server gives your agent these tools. When it connects, it also tells the agent how to use them, and it offers a `record_demo` prompt that walks through a whole recording. A typical session is `list_windows` → `start_recording` → (`mark` before or after each action) → `stop_recording` → `open_editor` or `render_edit`.

## Tools

| Tool | What it does |
| --- | --- |
| `list_windows` | Visible windows with app, title and bounds (points), plus the main screen's size and Retina scale |
| `check_permission` | Checks Screen Recording permission and which recorder will be used, with advice when something's missing |
| `start_recording` | Starts recording a window (`app`, `title`) or a `region`. Returns a recording id |
| `mark` | Logs an action (`kind`, `x`, `y`, `label`, `cursor`) with its time in the video |
| `stop_recording` | Finishes the MP4 and saves the marks |
| `open_editor` | Opens the editor for a recording in your browser and returns its URL |
| `plan_zooms` | Creates the edit if needed and returns its zooms |
| `render_edit` | Renders `<name>.edited.mp4` in the background. Returns a job id |
| `render_status` | Progress of a render |

### `start_recording`

| Parameter | Default | Meaning |
| --- | --- | --- |
| `app` | | Record the largest window of this app, e.g. `"Google Chrome"` or `"Safari"` |
| `title` | | Narrow to a window whose title contains this text |
| `region` | | `{x, y, w, h}` in screen points, top-left origin. Overrides `app` and `title` |
| `fps` | 30 | 10 to 60 |
| `name` | timestamp | File name stem |
| `page_origin` | | Where the web page's top-left sits inside the recorded area, in points. Lets `mark` take page coordinates |
| `capture_cursor` | true | Record the real mouse pointer. Turn it off when the agent drives a browser, so only the drawn pointer shows |

### `mark`

| Parameter | Meaning |
| --- | --- |
| `id` | The recording id |
| `label` | What happens, e.g. `"click Sign up"`. Shown in the marks file |
| `kind` | `click` (default), `double-click`, `right-click`, `type`, `scroll`, `move` or `other` |
| `x`, `y` | Where it happens. Clicks and typing create zooms; moves and scrolls only move the pointer |
| `space` | What `x`, `y` are measured from: `region` (default, points from the recorded area's top-left), `screen` (screen points) or `page` (web page pixels) |
| `viewport_height` | The page's `window.innerHeight`. With `space: "page"`, places the page at the bottom of the recorded window, which stays right when a browser bar pushes the page down |
| `at_epoch_ms` | When the action really happened (`Date.now()` in the page). Default: now |
| `cursor` | The pointer to draw on the target: `arrow`, `hand` or `text` |

### `render_edit`

| Parameter | Meaning |
| --- | --- |
| `file` | The recording's `.mp4` (relative paths are in `RECORDINGS_DIR`) |
| `output` | Output `.mp4`; relative paths go next to the recording |
| `zoom` | Zoom level (1 to 6), used only when the edit is created |
| `replan` | Rebuild the zooms from the marks |
| `cursor`, `cursor_size`, `click_ring` | Pointer settings, saved to the edit |
| `zoom_animation` | `studio`, `quick`, `mellow`, `slow` or `rapid`, saved to the edit |
| `motion_blur` | Camera motion blur, 0 to 1 (0.5 matches Screen Studio), saved to the edit |
| `trim_idle` | Cut the waits between actions. Replaces the edit's clips |
| `resolution` | `source`, `1080p`, `1440p` or `4k` |

## Exact marks when the agent drives a browser

A `mark` sent just before a browser action lands 1 to 2 seconds early, because the action takes that long to happen. For exact timing, have the page note the real moment and mark it afterwards:

1. In the page, before acting:

   ```js
   addEventListener('click', e => {
     window.__at = { t: Date.now(), x: e.clientX, y: e.clientY,
                     cursor: getComputedStyle(e.target).cursor, h: innerHeight };
   }, true);
   ```

2. Act, then read `window.__at`. Keep it in `sessionStorage` if the click navigates away.
3. Call `mark` with `at_epoch_ms`, `x`, `y`, `space: "page"`, `viewport_height` (the `h` above) and `cursor` (`pointer` → `hand`, `text` → `text`, anything else → `arrow`).

## Recorders

The server records with the first of these that works:

1. **SCK Recorder** (`dist/SCKRecorder.app`), a small Swift helper built on ScreenCaptureKit. With `app`, it records that window's own pixels: windows on top don't show, and it can be on another Space. Visible windows are preferred over minimised ones. The server launches it with `open`, so macOS asks for Screen Recording permission for **SCK Recorder** by name.
2. **`dist/sck-recorder` run directly**, if the app bundle is missing. Then the `node` running the server needs the permission instead (`check_permission` prints its path).
3. **ffmpeg** (AVFoundation screen capture), cropped to the window's bounds.
4. **`screencapture -v`**, macOS's built-in recorder.

On macOS 26 and later, ffmpeg and `screencapture` can stop delivering frames, so the helper matters there. Rebuilding the helper signs it ad hoc, so macOS may ask for permission again afterwards.

Video is encoded with Apple's hardware encoder (`h264_videotoolbox`) at 16 Mbps, which keeps text sharp without loading the CPU.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `FFMPEG_PATH` | `/opt/homebrew/bin/ffmpeg` | ffmpeg to use for encoding and rendering |
| `RECORDINGS_DIR` | `~/Movies/screen-recordings` (`~/Movies/claude-recordings` if it already exists) | Where recordings and edits go |
| `SCK_RECORDER_APP` | `dist/SCKRecorder.app` | The recorder app bundle |
| `SCK_RECORDER_PATH` | `dist/sck-recorder` | The recorder binary, when run directly |

## Notes

- **Your own mouse is recorded** with `capture_cursor: true` (the default), clicks included.
- **Mark times can be about 0.1 s early**: the clock starts when the recorder reports its first frame, slightly after the frame itself.
- **A browser built into an AI app is part of that app's window.** Record the app itself, such as `app: "Claude"`, and crop to the browser pane when editing.
- To let a chat app pick up the finished files, connect `RECORDINGS_DIR` to it. In Claude Desktop, that's **+ → Add folder**.

## Where the files go

The recordings folder only shows videos: `<name>.mp4` and, once rendered, `<name>.edited.mp4`. Everything else goes in a hidden `.screen-recorder` folder beside them:

| File | What it is |
| --- | --- |
| `.screen-recorder/<name>.marks.json` | Every action the agent marked: time, kind, position, pointer shape |
| `.screen-recorder/<name>.edit.json` | The edit, described in [Rendering](rendering.md#the-edit-file) |
| `.screen-recorder/<name>.edit-assets/` | Cached images of text overlays |

Versions before 0.3.1 kept these beside the video. They're moved into the hidden folder the first time the recording is opened or rendered. In Finder, press ⌘⇧. to show hidden files.
