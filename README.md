# screen-recorder-mcp

Polished screen recordings, made by your AI agent. An MCP server for macOS that lets any agent record a window while it works, then turns the raw take into a Screen Studio–style video: smooth auto-zooms on every click, a drawn pointer that moves like a real hand, cuts, speed-ups, text, and a background.

Works with any MCP client: Claude Desktop, Claude Code, Cursor, VS Code (GitHub Copilot), Windsurf, Codex, Gemini CLI, Zed and more.

- **Record**: your agent starts a recording, does the task (in a browser or any app), and marks each action as it goes.
- **Edit**: a local browser editor with a live preview, timeline, zooms, text and styling. What plays in the preview is what exports.
- **Render**: an MP4 with zooms that arrive before each click, a pointer that glides, presses and leans, and motion blur.

Recording runs on your Mac at up to 60 fps with Apple's ScreenCaptureKit. Nothing is uploaded: the files stay in a folder on your Mac, and the editor listens on `127.0.0.1` only.

## Install

Paste this in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/davidekete/screen-recorder-mcp/main/install.sh | bash
```

It installs everything and sets it up, asking before each change:

1. Installs Node.js and ffmpeg with Homebrew, if they're missing.
2. Installs screen-recorder-mcp.
3. Adds it to every AI app it finds: Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, Gemini CLI and Codex.
4. Asks macOS for Screen Recording permission, and opens the right page in System Settings if it's needed.

Then restart your AI app. That's it. Needs macOS 15 or later on Apple silicon.

**Any other MCP client**: add it as a stdio server that runs `npx -y screen-recorder-mcp`. In the common JSON format:

```json
{
  "mcpServers": {
    "screen-recorder": { "command": "npx", "args": ["-y", "screen-recorder-mcp"] }
  }
}
```

Desktop apps start servers without your shell's `PATH`, so if your app can't find `npx` or ffmpeg, run `npx -y screen-recorder-mcp setup` once: it writes full paths. [Install](docs/install.md) has the setup for each app, updating, and troubleshooting.

Something not working? `screen-recorder-mcp doctor` checks the install and says what to fix. `screen-recorder-mcp uninstall` removes it from every app.

## Use it

Ask your agent something like:

> Record the Chrome window while you sign up for the newsletter on example.com, then open the editor.

The agent lists the windows, starts recording, marks each click and keystroke as it acts, stops, and opens the editor. From there you can tweak the edit and export, or ask the agent to render it. Apps that show MCP prompts also offer **record_demo**: give it a task, and it walks the agent through the whole recording.

The server tells every agent how to use it when it connects, so you don't need to explain the steps. Files go to `~/Movies/screen-recordings` (or `RECORDINGS_DIR`):

| File | What it is |
| --- | --- |
| `<name>.mp4` | The raw recording |
| `<name>.marks.json` | Every action the agent marked: time, kind, position, pointer shape |
| `<name>.edit.json` | The edit: clips, zooms, text, background, pointer and camera settings |
| `<name>.edited.mp4` | The rendered video |

You can also open the editor or render from a terminal:

```sh
screen-recorder-mcp-editor ~/Movies/screen-recordings/demo.mp4
screen-recorder-mcp-render ~/Movies/screen-recordings/demo.mp4 --trim-idle --height 1080
```

## How it works

### Recording

Your agent starts a recording through the MCP server. The server launches SCK Recorder, a small ScreenCaptureKit helper, which records the window as plain video. The pointer, zooms and styling are not in this video. They're added later, so you can still change them.

![Your agent calls start_recording on the screen-recorder MCP server, which launches SCK Recorder; it records the window to demo.mp4 as plain video](docs/images/recording-start.svg)

As the agent works, it tells the recorder what it just did. Each action is saved as a *mark*: what kind of action it was, where, and when. The video keeps recording the whole time.

![While demo.mp4 records continuously, each of the agent's actions (click, type, click) becomes a mark in demo.marks.json with its time and position](docs/images/recording-marks.svg)

### Motion

The marks are turned into zooms, which you can change in the editor. From the marks and your edit, everything that moves is worked out ahead of time into a *motion track*, one state per frame. The editor preview and the export both draw from that same track, so what you preview is exactly what you export.

![demo.marks.json gives planned zooms in demo.edit.json; both feed one motion track, which the editor preview and the export both draw from](docs/images/motion-overview.svg)

**Zooms.** Each action gets a window, from just before it to 2.5 s after. Windows that overlap or sit close together merge into one zoom, so the camera doesn't bounce in and out between nearby clicks.

![Three actions close together have overlapping windows that merge into one zoom; a later action on its own gets its own zoom](docs/images/zoom-planning.svg)

**The camera arrives before the click.** Each zoom starts early enough to have settled before the button goes down, so the click lands on a steady frame. The camera eases in without overshooting.

![A graph of zoom over time: the camera starts moving early, eases from 1× to 2×, and is settled before the click](docs/images/camera-timing.svg)

**The pointer moves like a hand.** It follows a gentle arc, speeding up and then slowing down into the target. On a click it squeezes to 76% of its size, holds, then pops back just past full size.

![Left: dots along an arc, close together at the start and end and spread out in the middle. Right: pointer size dips to 76% on press and pops back past 100% on release](docs/images/pointer.svg)

[How the motion works](docs/motion.md) has the details.

### Exporting

ffmpeg decodes the recording into raw frames in shared memory. Worker threads, one per spare core, each draw a few frames at a time. The finished frames are put back in order and sent to Apple's hardware encoder.

![ffmpeg decodes demo.mp4 into shared memory; threads 1 to N each draw a few frames; the frames go back in order to ffmpeg's hardware H.264 encoder, giving demo.edited.mp4](docs/images/export-pipeline.svg)

Each thread draws a frame in layers, from the bottom up. When the camera holds still on a screen that hasn't changed, the thread reuses the last frame it drew. The video is written to a separate file and moved into place only when the export succeeds, so a failed export never replaces a good video.

![The layers of a frame, bottom to top: background, recording zoomed with rounded corners, motion blur, click rings, pointer, text](docs/images/frame-layers.svg)

## Docs

- [Install](docs/install.md): what setup does, setup for each app, updating, uninstalling and troubleshooting
- [Recording](docs/recording.md): the MCP tools, marks, exact timing in browsers, and the ScreenCaptureKit helper
- [The editor](docs/editor.md): timeline, zooms, text, background, pointer, camera, shortcuts
- [Rendering and the edit file](docs/rendering.md): the render CLI and every field of `<name>.edit.json`
- [How the motion works](docs/motion.md): zoom planning, the camera, and the pointer
- [Development](docs/development.md): building from source, tests, project layout, releasing
- [Changelog](CHANGELOG.md)

## Good to know

- **Browser automation doesn't move the real pointer.** Browser tools send events straight to the page, so the recorder can't see them. That's what `mark` is for: the renderer draws the pointer from the marks. Start with `capture_cursor: false` so your own pointer doesn't appear too.
- **With the ScreenCaptureKit helper, a window recording shows only that window's pixels**: windows on top don't appear. Without it, recording falls back to a screen region, and anything covering the window is recorded.
- **A browser built into an AI app is part of that app's window.** Record the app itself, such as `app: "Claude"`. For Chrome, use `app: "Google Chrome"`.
- Rendering uses all your Mac's cores: a 1080p export with motion blur takes about 1.4 times the video's length, a full-size Retina export about 1.6 times.

## License

[MIT](LICENSE)
