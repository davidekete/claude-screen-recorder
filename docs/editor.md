# The editor

Open it with the `open_editor` tool, or from a terminal:

```sh
claude-screen-recorder-editor ~/Movies/claude-recordings/demo.mp4 [--port 4321] [--no-open]
```

It runs a small local server and opens the editor in your browser. Edits save to `<name>.edit.json` as you make them; there's no Save button.

## Layout

- **Top bar**: the recording's name and size, undo and redo, save status, and **Export**.
- **Preview**: plays exactly like the export, drawn from the same camera, pointer and text code. Motion blur is the one thing it doesn't show.
- **Settings** (right): with nothing selected, the project settings. Select a clip, zoom or text in the timeline to edit it; the back arrow or `Esc` returns to the project.
- **Control bar**: add a zoom or text at the playhead, split the clip, play and pause, the timecode, and timeline zoom.
- **Timeline**: three lanes, Clips, Zooms and Text. Click the ruler or drag across it to move the playhead.

## Clips

Clips are the parts of the recording that are kept.

- **Split** at the playhead with `S` or the Split button.
- **Trim** by dragging a clip's edges. Dragging a neighbour's edge back brings cut footage back.
- **Cut** a clip out with the delete button or `⌫`.
- **Speed**: 0.25× to 16×, for speeding through waits.
- **Hide the pointer** in a clip.

## Zooms

- **Add** one with `Z`, the Zoom button, or a double-click on the Zooms lane. **Move** it by dragging, **resize** it by its edges.
- **Level**: 1.1× to 6×. Retina recordings stay sharp up to 2×.
- **Look at**: *Follow clicks* moves the camera to each click and keystroke inside the zoom, arriving just before each one. *Fixed point* holds one spot; click the frame to aim it.
- **Edge snapping** holds the view against the screen edges sooner, so it doesn't show past them.
- **Cut in and out instead of animating** jumps straight to the zoom.
- Turn a zoom off without deleting it with the switch in its header.

The camera starts moving before a zoom's bar on the timeline, up to about 0.6 s with Studio animation, so it has arrived by the first click.

## Text

- **Add** text with `T`, the Text button, or a double-click on the Text lane. Drag it in the preview to place it.
- Font (Helvetica Neue, Arial, Georgia, Courier New), size, alignment, bold, colour, a background box with its colour and opacity, wrap width and fade.
- macOS draws the text for both the preview and the export, so they match.

## Project settings

- **Background**: a gradient or solid colour around the recording, with padding, rounded corners and a shadow. Six presets to start from.
- **Pointer**: show or hide it, its size, how it moves (Jump, Quick, Smooth, Slow), click rings, tilt while moving, and motion blur in exports.
- **Camera**: the zoom animation (Studio, Quick, Mellow, Slow, Rapid), camera motion blur in exports, and **Rebuild zooms from clicks**.

## Export

**Export** renders `<name>.edited.mp4` next to the recording, with progress in the top bar. When it's done, **Show in Finder** reveals the file.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play or pause |
| `←` `→` | Step a frame (`⇧` for a second) |
| `Home` | Go to the start |
| `S` | Split clip at playhead |
| `Z` | Add a zoom |
| `T` | Add text |
| `⌫` | Delete the selected item |
| `⌘Z` / `⇧⌘Z` | Undo / redo |
| `Esc` | Back to project settings |

## Safety

The server listens on `127.0.0.1` only, and every request needs the random token in the editor's URL. If the recording changes (a new take with the same name), the old edit is kept as `<name>.edit.previous-<time>.json` and a new one starts.
