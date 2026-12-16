# claude-screen-recorder

A small MCP server that lets Claude record a window on macOS. Claude starts a recording, drives the browser, stops it, then pulls the MP4 into its workspace to edit.

Recording happens on your Mac at full frame rate (30 to 60 fps). Only the finished file travels to Claude.

## Tools

| Tool | What it does |
| --- | --- |
| `list_windows` | Visible windows with app, title and bounds, plus the screen's Retina scale |
| `start_recording` | Records the main screen, cropped to a window (`app`, `title`) or a `region`. Returns an id |
| `mark` | Logs a moment ("right-click MyToken.sol at 120,340") with its time in the video |
| `stop_recording` | Finishes the MP4 cleanly and writes `<name>.marks.json` beside it |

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

## Good to know

- **It records a region of the screen, not the window itself.** Anything that covers the window ends up in the video, so keep the window in front. Main display only for now.
- **Clicks Claude makes through browser tools are invisible to the recorder.** Those tools send events straight to the page, so the real pointer never moves. That's what `mark` is for: Claude logs each action and its position, then draws a pointer and zooms there in the edit.
- **Your own mouse is recorded**, clicks included. Keep it out of the window while Claude works.
- **The browser built into the Claude app is part of Claude's window.** Record `app: "Claude"`, and Claude crops to the browser pane when editing. For Chrome, use `app: "Google Chrome"`.
- Video is encoded with Apple's hardware encoder (`h264_videotoolbox`) at 16 Mbps, which keeps text sharp without loading the CPU.

## Ideas for v2

- Real window capture with ScreenCaptureKit (a small Swift helper), so covered windows and other displays work.
- Record the Claude browser pane alone by passing its bounds.
