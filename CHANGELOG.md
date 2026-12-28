# Changelog

## 0.2.2

- **Faster exports**: frames are composited on all but one core (sized to the Mac's memory), and a still camera on an unchanged screen reuses the last frame's picture. The Arkiv tutorial at 1080p went from 116 s to 37 s, with byte-identical output.

## 0.2.1

- **One-line install**: `curl -fsSL https://raw.githubusercontent.com/davidekete/claude-screen-recorder/main/install.sh | bash` installs Node and ffmpeg if needed, installs the package, and sets it up.
- **`claude-screen-recorder setup`** adds the server to Claude Desktop and Claude Code with full paths (backing up your config), creates the recordings folder, installs ffmpeg with Homebrew if it's missing, and checks Screen Recording permission, opening System Settings if needed.
- **`claude-screen-recorder doctor`** checks an install and says what to fix; **`uninstall`** removes it from both Claude apps.
- New [install guide](docs/install.md) with manual setup, updating and troubleshooting.

## 0.2.0

- **Zooms arrive before the click.** Each zoom, and each pan to a new group of actions, starts early enough to settle before the button goes down, whatever the animation style. Idle trimming keeps that run-up.
- **A livelier pointer.** It drifts slightly at rest like a hand on a mouse, squeezes visibly on a click and pops back, leans further while moving, and is motion-blurred in exports, with its own on/off setting (`cursor.blur`).
- **A redesigned editor.** Full-width timeline with one control bar for tools, playback and timeline zoom; grouped settings with a back button for selected items; drawn icons; filled sliders; Avenir Next type; light mode kept.
- Packaged for installing with `npm install -g` from a GitHub release, with the recorder helper included.
- Docs: a new README and guides for recording, the editor, rendering and the edit file, the motion, and development.
- `check_permission` reports SCK Recorder's permission correctly when it records through the app bundle.

## 0.1.0

- MCP server that records a window on macOS with ScreenCaptureKit (falling back to ffmpeg and `screencapture`), with marks for each action.
- Zoom planning, a camera on eased springs, a drawn pointer with human-like motion, click presses and rings.
- Browser editor with preview, clips, zooms, text, background and export; render CLI.
