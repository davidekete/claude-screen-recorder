# Development

## Build from source

Needs Node.js 20+, ffmpeg, and the Xcode command line tools (`xcode-select --install`) for the recorder helper.

```sh
git clone https://github.com/davidekete/claude-screen-recorder.git
cd claude-screen-recorder
npm install
npm run build          # TypeScript → dist/
npm run build:helper   # Swift → dist/sck-recorder and dist/SCKRecorder.app (Apple silicon, macOS 15+)
npm test               # builds, then runs the tests
```

Then `node dist/index.js setup` adds your clone to Claude Desktop and Claude Code (see [Install](install.md)). Check the helper's permission from Terminal with `./dist/sck-recorder --check`.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run build` | Compile TypeScript into `dist/` |
| `npm run build:helper` | Build and ad-hoc sign the ScreenCaptureKit helper |
| `npm test` | Build, then run `test/*.test.mjs` with `node --test` |
| `npm start` | Run the MCP server on stdio |
| `npm run editor -- <file.mp4>` | Open the editor |
| `npm run render -- <file.mp4>` | Render from the command line |

## Layout

| Path | What's there |
| --- | --- |
| `src/index.ts` | The MCP server: windows, recording, marks, and the editor and render tools |
| `helper/sck-recorder.swift` | The ScreenCaptureKit recorder, run as `SCKRecorder.app` |
| `src/zooms.ts` | Marks, zoom planning and the camera planner (where the camera looks, and when it starts moving) |
| `src/cursor.ts` | The pointer's planned path, idle drift and lean |
| `src/spring.ts` | Springs and the camera animation styles |
| `src/motion.ts` | The motion track: camera, pointer, rings and text per output frame, plus motion blur exposures |
| `src/project.ts` | The edit file's types, defaults, validation, time mapping (cuts and speed) and idle trimming |
| `src/render.ts`, `src/render-worker.ts` | The renderer: decodes with ffmpeg, composites frames on worker threads, encodes with ffmpeg |
| `src/shapes.ts`, `src/textimage.ts` | Pointer shapes, and text drawn by macOS |
| `src/edit.ts` | Loading and saving edits, planning, and render jobs |
| `src/editor-server.ts`, `src/editor/app.ts`, `editor/` | The editor's local server, its browser code, and its page and styles |
| `src/render-cli.ts`, `src/editor-cli.ts` | The command-line entry points |
| `src/setup.ts`, `install.sh` | `claude-screen-recorder setup`, `doctor` and `uninstall`, and the one-line installer |
| `test/core.test.mjs` | Tests for planning, motion, the edit file and rendering helpers |

`src/project.ts`, `src/zooms.ts`, `src/cursor.ts`, `src/spring.ts`, `src/shapes.ts` and `src/motion.ts` run in both Node and the browser, so they must not import Node modules.

## Releasing

1. Update `version` in `package.json` and add an entry to `CHANGELOG.md`.
2. `npm test`
3. `npm pack`. This builds the TypeScript and the helper (`prepack`) and writes `claude-screen-recorder-<version>.tgz`.
4. Create a GitHub release tagged `v<version>` and attach the tarball twice: once as `claude-screen-recorder-<version>.tgz` and once as `claude-screen-recorder.tgz`, which `install.sh` and the README download from the latest release.

macOS ties Screen Recording permission to the helper's exact build. Leave `helper/` (including `Info.plist`'s version) unchanged unless the helper itself changes, so people who update don't have to allow it again.
