# Changelog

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
