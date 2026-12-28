# claude-screen-recorder

Polished screen recordings, made by Claude. An MCP server for macOS that lets Claude record a window while it works, then turns the raw take into a Screen Studio–style video: smooth auto-zooms on every click, a drawn pointer that moves like a real hand, cuts, speed-ups, text, and a background.

- **Record**: Claude starts a recording, does the task (in a browser or any app), and marks each action as it goes.
- **Edit**: a local browser editor with a live preview, timeline, zooms, text and styling. What plays in the preview is what exports.
- **Render**: an MP4 with zooms that arrive before each click, a pointer that glides, presses and leans, and motion blur.

Recording runs on your Mac at up to 60 fps with Apple's ScreenCaptureKit. Nothing is uploaded: only the finished file goes to Claude, and the editor listens on `127.0.0.1` only.

## Requirements

- macOS 15 or later on Apple silicon (the recorder helper is built for arm64)
- Node.js 20 or later
- ffmpeg: `brew install ffmpeg`
- Claude Desktop, Claude Code, or another MCP client

## Install

Install the latest release from GitHub:

```sh
npm install -g https://github.com/davidekete/claude-screen-recorder/releases/latest/download/claude-screen-recorder.tgz
```

The package includes the built recorder helper (`SCKRecorder.app`). To build from source instead, see [Development](docs/development.md).

Then find the paths you'll need for the config:

```sh
which node                                         # e.g. /opt/homebrew/bin/node
which ffmpeg                                       # e.g. /opt/homebrew/bin/ffmpeg
echo "$(npm root -g)/claude-screen-recorder/dist/index.js"
```

### Claude Desktop

Open **Settings → Developer → Edit Config** and add the server to `claude_desktop_config.json`, using your own paths:

```json
{
  "mcpServers": {
    "screen-recorder": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/opt/homebrew/lib/node_modules/claude-screen-recorder/dist/index.js"],
      "env": {
        "FFMPEG_PATH": "/opt/homebrew/bin/ffmpeg",
        "RECORDINGS_DIR": "/Users/YOU/Movies/claude-recordings"
      }
    }
  }
}
```

Use full paths: Claude Desktop starts servers without your shell's `PATH`. Restart Claude afterwards.

### Claude Code

```sh
claude mcp add screen-recorder \
  -e FFMPEG_PATH=/opt/homebrew/bin/ffmpeg \
  -e RECORDINGS_DIR="$HOME/Movies/claude-recordings" \
  -- "$(which node)" "$(npm root -g)/claude-screen-recorder/dist/index.js"
```

### Screen Recording permission

The first recording makes macOS ask for **Screen Recording** permission for **SCK Recorder**. Allow it in **System Settings → Privacy & Security → Screen & System Audio Recording**. If recording fails, ask Claude to run `check_permission`: it reports what's missing and what to do.

## Use it

Ask Claude something like:

> Record the Chrome window while you sign up for the newsletter on example.com, then open the editor.

Claude lists the windows, starts recording, marks each click and keystroke as it acts, stops, and opens the editor. From there you can tweak the edit and export, or ask Claude to render it (`render_edit`). Files go to `RECORDINGS_DIR` (default `~/Movies/claude-recordings`):

| File | What it is |
| --- | --- |
| `<name>.mp4` | The raw recording |
| `<name>.marks.json` | Every action Claude marked: time, kind, position, pointer shape |
| `<name>.edit.json` | The edit: clips, zooms, text, background, pointer and camera settings |
| `<name>.edited.mp4` | The rendered video |

You can also open the editor or render from a terminal:

```sh
claude-screen-recorder-editor ~/Movies/claude-recordings/demo.mp4
claude-screen-recorder-render ~/Movies/claude-recordings/demo.mp4 --trim-idle --height 1080
```

## Docs

- [Recording](docs/recording.md): the MCP tools, marks, exact timing in browsers, and the ScreenCaptureKit helper
- [The editor](docs/editor.md): timeline, zooms, text, background, pointer, camera, shortcuts
- [Rendering and the edit file](docs/rendering.md): the render CLI and every field of `<name>.edit.json`
- [How the motion works](docs/motion.md): zoom planning, the camera, and the pointer
- [Development](docs/development.md): building from source, tests, project layout, releasing
- [Changelog](CHANGELOG.md)

## Good to know

- **Claude's browser clicks don't move the real pointer.** Browser tools send events straight to the page, so the recorder can't see them. That's what `mark` is for: the renderer draws the pointer from the marks. Start with `capture_cursor: false` so your own pointer doesn't appear too.
- **With the ScreenCaptureKit helper, a window recording shows only that window's pixels**: windows on top don't appear. Without it, recording falls back to a screen region, and anything covering the window is recorded.
- **The browser built into the Claude app is part of Claude's window.** Record `app: "Claude"`. For Chrome, use `app: "Google Chrome"`.
- Rendering runs on the CPU at about 2 to 5 times the video's length, depending on size and motion blur.

## License

[MIT](LICENSE)
