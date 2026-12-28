# Install

## The quick way

```sh
curl -fsSL https://raw.githubusercontent.com/davidekete/claude-screen-recorder/main/install.sh | bash
```

[`install.sh`](../install.sh) is short; read it first if you like. It:

1. Installs Node.js 20+ with Homebrew if it's missing (asking first).
2. Installs the latest release with npm. If npm's global folder needs admin rights, it installs into `~/.local` instead of using `sudo`.
3. Runs `claude-screen-recorder setup`.

To answer yes to everything: `curl -fsSL …/install.sh | bash -s -- --yes`.

## What setup does

`claude-screen-recorder setup`:

- **Checks your Mac**: macOS 15+ on Apple silicon for the ScreenCaptureKit recorder (older Macs fall back to ffmpeg), and Node 20+.
- **Installs ffmpeg** with Homebrew if it's missing, after asking.
- **Creates the recordings folder**, `~/Movies/claude-recordings` by default.
- **Adds the server to Claude Desktop**: it writes the `screen-recorder` entry in `~/Library/Application Support/Claude/claude_desktop_config.json` with full paths to `node`, the server and ffmpeg, and keeps everything else in the file. The previous file is saved as `claude_desktop_config.json.backup`.
- **Adds the server to Claude Code** for all your projects (`claude mcp add -s user`).
- **Checks Screen Recording permission** for SCK Recorder, and offers to open the page in System Settings where you turn it on.

Options:

| Option | Meaning |
| --- | --- |
| `-y`, `--yes` | Answer yes to every question |
| `--desktop`, `--no-desktop` | Add to Claude Desktop, or don't. By default it asks, if Claude Desktop is installed |
| `--code`, `--no-code` | Add to Claude Code, or don't. By default it asks, if Claude Code is installed |
| `--recordings <folder>` | Where recordings go |
| `--no-permission` | Skip the permission check |

Running setup again is safe: it updates the entries to the current install.

## Checking an install

```sh
claude-screen-recorder doctor
```

Checks macOS, Node, ffmpeg, the recorder helper, both Claude apps' settings and Screen Recording permission, without changing anything. It says what to fix for anything that fails.

## Updating

Run the install line again, or:

```sh
npm install -g https://github.com/davidekete/claude-screen-recorder/releases/latest/download/claude-screen-recorder.tgz
claude-screen-recorder doctor
```

A new release can come with a rebuilt recorder helper. macOS ties Screen Recording permission to the exact build, so it may ask again: turn **SCK Recorder** back on in System Settings. If an old entry is listed, remove it with **−** first.

## Uninstalling

```sh
claude-screen-recorder uninstall          # removes it from Claude Desktop and Claude Code
npm uninstall -g claude-screen-recorder   # removes the program
```

Your recordings stay in `~/Movies/claude-recordings`.

## Setting it up by hand

For other MCP clients, or to manage the config yourself, run the server with Node and give full paths. MCP clients start servers without your shell's `PATH`.

```sh
which node                                                  # e.g. /opt/homebrew/bin/node
which ffmpeg                                                # e.g. /opt/homebrew/bin/ffmpeg
echo "$(npm root -g)/claude-screen-recorder/dist/index.js"  # the server
```

Claude Desktop (`claude_desktop_config.json`):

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

Claude Code:

```sh
claude mcp add -s user screen-recorder \
  -e FFMPEG_PATH=/opt/homebrew/bin/ffmpeg \
  -e RECORDINGS_DIR="$HOME/Movies/claude-recordings" \
  -- "$(which node)" "$(npm root -g)/claude-screen-recorder/dist/index.js"
```

## Troubleshooting

- **"Screen Recording isn't allowed"**: turn on **SCK Recorder** in System Settings → Privacy & Security → Screen & System Audio Recording, then run `claude-screen-recorder doctor`. There's no need to restart Claude.
- **The tools don't show up in Claude Desktop**: quit it fully (⌘Q) and open it again. Check `claude-screen-recorder doctor`, and the logs in `~/Library/Logs/Claude/mcp-server-screen-recorder.log`.
- **Node was upgraded or moved**: run `claude-screen-recorder setup` again to point Claude at the new one.
- **`npm install -g` fails with EACCES**: use the install line, which installs into `~/.local`, or fix npm's folder ownership.
