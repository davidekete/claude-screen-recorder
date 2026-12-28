# Install

screen-recorder-mcp is a standard MCP server that runs over stdio, so it works with any MCP client. It needs macOS 15 or later on Apple silicon (older Macs fall back to ffmpeg for recording), Node.js 20 or later, and ffmpeg.

## The quick way

```sh
curl -fsSL https://raw.githubusercontent.com/davidekete/screen-recorder-mcp/main/install.sh | bash
```

[`install.sh`](../install.sh) is short; read it first if you like. It:

1. Installs Node.js 20+ with Homebrew if it's missing (asking first).
2. Replaces `claude-screen-recorder`, this package's name before 0.3.0, if it's installed.
3. Installs the latest release with npm. If npm's global folder needs admin rights, it installs into `~/.local` instead of using `sudo`.
4. Runs `screen-recorder-mcp setup`.

To answer yes to everything: `curl -fsSL …/install.sh | bash -s -- --yes`.

## With npx

If you'd rather not install anything globally, point your client at `npx`:

```json
{
  "mcpServers": {
    "screen-recorder": { "command": "npx", "args": ["-y", "screen-recorder-mcp"] }
  }
}
```

Desktop apps start servers without your shell's `PATH`. If yours can't find `npx` or ffmpeg, give full paths (`which npx`, `which ffmpeg`) and set `FFMPEG_PATH`, or run `npx -y screen-recorder-mcp setup` once, which writes full paths for every app it finds.

## What setup does

`screen-recorder-mcp setup`:

- **Checks your Mac**: macOS 15+ on Apple silicon for the ScreenCaptureKit recorder, and Node 20+.
- **Installs ffmpeg** with Homebrew if it's missing, after asking.
- **Creates the recordings folder**: `~/Movies/screen-recordings`, or `~/Movies/claude-recordings` if you already have that one from an earlier version.
- **Adds the server to each AI app it finds**, asking first for each. It writes a `screen-recorder` entry with full paths to `node`, the server and ffmpeg, keeps everything else in the file, and saves the previous file next to it with `.backup` on the end.
- **Checks Screen Recording permission** for SCK Recorder, and offers to open the page in System Settings where you turn it on.

The apps it knows:

| App | `--only` name | Where the entry goes |
| --- | --- | --- |
| Claude Desktop | `claude-desktop` | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Code | `claude-code` | `claude mcp add -s user` (all projects) |
| Cursor | `cursor` | `~/.cursor/mcp.json` |
| VS Code (GitHub Copilot) | `vscode` | `~/Library/Application Support/Code/User/mcp.json` |
| Windsurf | `windsurf` | `~/.codeium/windsurf/mcp_config.json` |
| Gemini CLI | `gemini` | `~/.gemini/settings.json` |
| Codex | `codex` | `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) |

Options:

| Option | Meaning |
| --- | --- |
| `-y`, `--yes` | Answer yes to every question |
| `--only <apps>` | Only these apps, comma-separated, e.g. `--only cursor,vscode` |
| `--<app>`, `--no-<app>` | Add to this app or don't, e.g. `--no-claude-desktop`. By default it asks about each app it finds |
| `--recordings <folder>` | Where recordings go |
| `--no-permission` | Skip the permission check |

Running setup again is safe: it updates the entries to the current install.

## Setting it up by hand

Any MCP client needs a stdio server with a command, its arguments, and two environment variables. Use full paths: clients start servers without your shell's `PATH`.

```sh
which node                                               # e.g. /opt/homebrew/bin/node
which ffmpeg                                             # e.g. /opt/homebrew/bin/ffmpeg
echo "$(npm root -g)/screen-recorder-mcp/dist/index.js"  # the server
```

Most apps (Claude Desktop, Cursor, Windsurf, Gemini CLI, Cline, and others) use this JSON shape:

```json
{
  "mcpServers": {
    "screen-recorder": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/opt/homebrew/lib/node_modules/screen-recorder-mcp/dist/index.js"],
      "env": {
        "FFMPEG_PATH": "/opt/homebrew/bin/ffmpeg",
        "RECORDINGS_DIR": "/Users/YOU/Movies/screen-recordings"
      }
    }
  }
}
```

VS Code's `mcp.json` uses `servers` instead of `mcpServers`, and each entry has `"type": "stdio"`.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.screen-recorder]
command = "/opt/homebrew/bin/node"
args = ["/opt/homebrew/lib/node_modules/screen-recorder-mcp/dist/index.js"]

[mcp_servers.screen-recorder.env]
FFMPEG_PATH = "/opt/homebrew/bin/ffmpeg"
RECORDINGS_DIR = "/Users/YOU/Movies/screen-recordings"
```

Claude Code:

```sh
claude mcp add -s user screen-recorder \
  -e FFMPEG_PATH=/opt/homebrew/bin/ffmpeg \
  -e RECORDINGS_DIR="$HOME/Movies/screen-recordings" \
  -- "$(which node)" "$(npm root -g)/screen-recorder-mcp/dist/index.js"
```

Zed: setup doesn't edit Zed's settings, because the file can hold comments. In Zed, use **Add Custom Server** in the Agent Panel's settings, with the same command, arguments and environment variables.

## Checking an install

```sh
screen-recorder-mcp doctor
```

Checks macOS, Node, ffmpeg, the recorder helper, each AI app's settings, and Screen Recording permission, without changing anything. It says what to fix for anything that fails.

## Updating

Run the install line again, or:

```sh
npm install -g screen-recorder-mcp
screen-recorder-mcp doctor
```

A new release can come with a rebuilt recorder helper. macOS ties Screen Recording permission to the exact build, so it may ask again: turn **SCK Recorder** back on in System Settings. If an old entry is listed, remove it with **−** first.

### Coming from claude-screen-recorder

This package was called `claude-screen-recorder` before 0.3.0. The install line replaces it for you. By hand:

```sh
npm uninstall -g claude-screen-recorder
npm install -g screen-recorder-mcp
screen-recorder-mcp setup
```

The old command names (`claude-screen-recorder`, `-editor` and `-render`) still work. The server keeps its `screen-recorder` name in your apps, and recordings stay in `~/Movies/claude-recordings`.

## Uninstalling

```sh
screen-recorder-mcp uninstall          # removes it from every AI app
npm uninstall -g screen-recorder-mcp   # removes the program
```

Your recordings stay where they are.

## Troubleshooting

- **"Screen Recording isn't allowed"**: turn on **SCK Recorder** in System Settings → Privacy & Security → Screen & System Audio Recording, then run `screen-recorder-mcp doctor`. There's no need to restart your AI app.
- **The tools don't show up**: restart the app fully. Run `screen-recorder-mcp doctor`, and check the app's MCP logs. Claude Desktop's are in `~/Library/Logs/Claude/mcp-server-screen-recorder.log`.
- **Node was upgraded or moved**: run `screen-recorder-mcp setup` again to point your apps at the new one.
- **`npm install -g` fails with EACCES**: use the install line, which installs into `~/.local`, or fix npm's folder ownership.
- **`npm install -g` fails with EEXIST**: the old `claude-screen-recorder` package is still installed. Remove it with `npm uninstall -g claude-screen-recorder` first.
