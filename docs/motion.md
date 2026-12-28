# How the motion works

Everything that moves (camera, pointer, rings, text fades) is computed ahead of time into a *motion track*, one state per output frame. The renderer and the editor preview both draw from it, so the preview moves exactly like the export, and every render of the same edit is identical.

## Planning zooms

Each `mark` with a position tells the planner where an action happens. Clicks, double-clicks, right-clicks and typing create zooms; moves and scrolls only move the pointer.

- Each action gets a window from 0.3 s before it to 2.5 s after it. Windows less than 2.5 s apart merge into one zoom, so the camera doesn't bounce in and out. Nothing new starts in the last second, and every zoom ends 0.8 s before the video does.
- Inside a zoom, actions that fit in about half the zoomed view form one *stop*. The camera holds still on a stop and pans when the next action is outside it. Near an edge it sits flush with the edge rather than showing past it.

## The camera

- **It arrives before the click.** Each zoom and each pan to a new stop starts early enough to have settled before the button goes down. The run-up is measured in output time, so a sped-up clip still gets the full settle time on screen. It never starts before the previous zoom ends, never reaches back across a cut, and never leaves a stop while you're still clicking there.
- **It eases like Screen Studio's.** A lone spring jumps off the line when it gets a new target, so the camera spring follows a faster *lead* spring: it starts from rest, picks up speed, then lands softly and never overshoots. A zoom that changes target mid-move carries its speed into the new move.
- **Zooming grows around one point.** At 1× the pan is set straight away, so a zoom grows around a fixed point instead of sliding sideways while it grows.
- **Styles** set the pace. `studio` is fitted frame by frame to a Screen Studio export: 90% of the way in 0.4 s, settled in 0.7 s. The others settle in 0.6 s (`rapid`), 0.9 s (`quick`), 1.2 s (`mellow`) and 1.7 s (`slow`).
- **Motion blur** averages several moments inside each frame's exposure, like a camera shutter. More moments for fast moves and fewer for slow ones, so the smear never breaks up into ghosts. Still frames cost nothing extra.

## The pointer

Browser tools don't move the real pointer, so the renderer draws one from the marks, planned to move like a hand on a mouse.

- **Speed** follows a minimum-jerk profile: from rest, it speeds up, slows down and stops, with no kick at either end.
- **Duration** follows Fitts's law: long moves take longer, but much less than proportionally.
- **Path**: a gentle arc, because the hand pivots at the wrist. Long moves overshoot by a hair and correct back.
- **Timing**: it lands 0.12 s before the button goes down and stays 0.08 s after it comes back up.
- **Idle drift**: at rest, a hand isn't perfectly still. About 0.4 s after the pointer settles, it starts wandering slowly, up to 3 points. It's back in place before the next move or press, so every click lands exactly on its mark. Drift runs in output time, so it carries on smoothly across cuts and keeps its slow pace inside sped-up clips.
- **Lean**: while moving, the pointer tilts with its sideways speed, through a soft spring so it trails a little. About 6° for a medium move, approaching 12° only at full speed.
- **Clicks**: the pointer squeezes to 76% of its size (about 90% of the way in 70 ms), with its shadow tucked in as if pressed against the screen. It holds for 0.1 s, then springs back with a small pop past full size. A left click registers on release, so the press ends at the mark; a right-click opens its menu on press, so the press starts at the mark; a double-click is two quick presses.
- **Shape**: a mark's `cursor` (`arrow`, `hand` or `text`) is the pointer drawn on that target. It changes shape as it lands.
- **Motion blur**: in exports the moving pointer is smeared, separately from the camera, as in Screen Studio. Turn it off with the pointer's blur setting.
- **Movement** sets the pace: Quick, Smooth (default), Slow, or Jump, which skips the movement and the drift.

## Trimming idle time

`trim_idle` (`--trim-idle`) cuts the waits between actions. It cuts only while the camera and pointer are at rest, keeps the camera's run-up before each zoom, and leaves time after each action to see what it did. It replaces the edit's clips.
