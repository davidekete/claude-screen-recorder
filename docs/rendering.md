# Rendering and the edit file

## The render CLI

```sh
screen-recorder-mcp-render <recording.mp4> [options]
```

With no edit yet, it plans one from the marks, saves it as the edit file, then renders `<name>.edited.mp4`.

| Option | Meaning |
| --- | --- |
| `--plan-only` | Create the edit and list its zooms, without rendering |
| `--zoom 2` | Zoom level for newly planned zooms |
| `--replan` | Rebuild the zooms from the marks |
| `--trim-idle` | Cut the waits between actions (replaces the edit's clips) |
| `--zoom-animation studio` | `studio`, `quick`, `mellow`, `slow` or `rapid` |
| `--motion-blur 0.5` | Camera motion blur, 0 to 1 |
| `--cursor` / `--no-cursor` | Draw or hide the pointer |
| `--cursor-size 1.5` | Pointer size, 0.5 to 4 |
| `--height 1080` | Output height; the width follows the recording's shape |
| `--out file.mp4` | Output path |

Pointer and animation options are saved into the edit, so the editor and later renders use them too.

Rendering composites frames on all but one of your Mac's cores (fewer on Macs with less memory), then encodes with Apple's hardware encoder. When the camera holds still on an unchanged screen, the last frame's picture is reused instead of being redrawn. A 1080p export with motion blur takes about 1.4 times the video's length on an M3 Pro. The video is written to a `.partial` file and moved into place only when the render succeeds, so a failed render never replaces a good one.

## The edit file

The edit is saved as `.screen-recorder/<name>.edit.json`, in a hidden folder beside the video.

The edit holds everything except the recording. The editor writes it, but it's plain JSON you can change by hand. Times are milliseconds in the original recording.

```json
{
  "version": 2,
  "video": { "width": 3600, "height": 2084 },
  "clips": [{ "id": "a1", "start": 0, "end": 26833, "speed": 1, "hideCursor": false }],
  "zooms": [{ "id": "z1", "start": 1500, "end": 7400, "zoom": 1.8, "mode": "auto", "snap": 0.12, "instant": false, "disabled": false }],
  "overlays": [],
  "background": { "enabled": false, "colors": ["#1e3a5f", "#d97757"], "angle": 35, "padding": 0.06, "radius": 18, "shadow": 0.6 },
  "cursor": { "visible": true, "size": 1.5, "clickRings": false, "smoothing": "default", "tilt": true, "blur": true },
  "camera": { "style": "studio", "blur": 0.5 }
}
```

### `clips`

The parts of the recording that are kept, in order, without overlaps.

| Field | Meaning |
| --- | --- |
| `start`, `end` | The kept span, in recording ms |
| `speed` | 0.25, 0.5, 1, 1.5, 2, 4, 8 or 16 |
| `hideCursor` | Hide the drawn pointer in this clip |

### `zooms`

Zooms must not overlap.

| Field | Meaning |
| --- | --- |
| `start`, `end` | When the zoom holds, in recording ms. The camera starts moving early enough to arrive by the first click |
| `zoom` | 1 to 6 |
| `mode` | `auto` follows the marks; `manual` holds `target` |
| `target` | `{x, y}`, 0 to 1 across the recording, for `manual` |
| `snap` | 0 to 0.45: how soon the view sits flush against the screen edges |
| `instant` | Cut in and out instead of animating |
| `disabled` | Keep the zoom but don't use it |

### `overlays`

| Field | Meaning |
| --- | --- |
| `start`, `end` | When the text shows, in recording ms |
| `text` | The text; `\n` for new lines |
| `x`, `y` | Centre of the text box, 0 to 1 of the output |
| `size` | Font size as a share of the output height |
| `width` | Longest line before wrapping, as a share of the output width |
| `font` | `helvetica`, `arial`, `georgia` or `courier` |
| `bold`, `align` | `align` is `left`, `center` or `right` |
| `color`, `box`, `boxOpacity` | Text colour, background box colour (`#rrggbb`), and box opacity (0 = no box) |
| `fadeMs` | Fade in and out, 0 to 2000 |

### `background`

| Field | Meaning |
| --- | --- |
| `enabled` | Draw the recording on a background |
| `colors` | Gradient from and to; the same colour twice for a solid fill |
| `angle` | Degrees: 0 is left to right, 90 top to bottom |
| `padding` | Space around the recording, 0 to 0.2 of the frame |
| `radius` | Corner radius in output pixels |
| `shadow` | 0 to 1 |

### `cursor`

| Field | Meaning |
| --- | --- |
| `visible` | Draw the pointer |
| `size` | 0.5 to 4 |
| `clickRings` | A ring on each press |
| `smoothing` | `off` (Jump: no movement), `fast`, `default` or `slow` |
| `tilt` | Lean while moving |
| `blur` | Motion blur on the moving pointer in exports |

### `camera`

| Field | Meaning |
| --- | --- |
| `style` | How long a zoom or pan takes to settle: `rapid` (0.6 s), `studio` (0.7 s, matched to a Screen Studio export), `quick` (0.9 s), `mellow` (1.2 s) or `slow` (1.7 s) |
| `blur` | Camera motion blur: the share of each frame's movement that is smeared. 0.5 matches Screen Studio; 0 is off |

Edits saved by older versions open with the settings they had: `mellow` and no camera blur.
