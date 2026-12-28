# Installing screen-recorder-mcp (for AI agents)

These are steps for an AI agent setting up this MCP server for a user. screen-recorder-mcp records a window on the user's Mac while the agent works, then turns the take into a polished demo video.

## Requirements

- macOS 15 or later on Apple silicon (check with `sw_vers -productVersion` and `uname -m`, which should print `arm64`). Older Macs work, but record with ffmpeg instead of ScreenCaptureKit.
- Node.js 20 or later (`node --version`).
- ffmpeg (`which ffmpeg`). If it's missing, ask the user before installing it with `brew install ffmpeg`.

## Install

Pick one.

1. **Recommended: let setup configure the user's apps.** This finds Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, Gemini CLI and Codex, and writes full paths for each:

   ```sh
   npx -y screen-recorder-mcp setup --yes
   ```

   Use `--only <apps>` to limit it, for example `--only cursor`. Run `npx -y screen-recorder-mcp doctor` afterwards to check.

2. **Add it to one client's MCP config yourself**, as a stdio server:

   ```json
   {
     "mcpServers": {
       "screen-recorder": {
         "command": "npx",
         "args": ["-y", "screen-recorder-mcp"],
         "env": { "FFMPEG_PATH": "/opt/homebrew/bin/ffmpeg" }
       }
     }
   }
   ```

   Use the full path from `which ffmpeg` for `FFMPEG_PATH`. Desktop apps start servers without the shell's `PATH`, so if the client can't find `npx`, use its full path (`which npx`). `RECORDINGS_DIR` sets where recordings go (default `~/Movies/screen-recordings`).

## Screen Recording permission

macOS must allow recording. The first recording shows a prompt for **SCK Recorder**. If recording fails, tell the user to turn on **SCK Recorder** in System Settings → Privacy & Security → Screen & System Audio Recording. The `check_permission` tool, or `npx -y screen-recorder-mcp doctor`, shows whether it's allowed.

## After installing

Tell the user to restart their AI app so it loads the server. Then they can ask for something like "Record the Chrome window while you sign up on example.com, then open the editor." The server explains its tools to the agent when it connects.
