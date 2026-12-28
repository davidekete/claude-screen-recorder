#!/usr/bin/env bash
# Install screen-recorder-mcp and set it up for your AI apps, in one line:
#
#   curl -fsSL https://raw.githubusercontent.com/davidekete/screen-recorder-mcp/main/install.sh | bash
#
# Installs Node and ffmpeg with Homebrew if they're missing (asking first), installs the latest release with npm,
# then runs `screen-recorder-mcp setup`. Arguments are passed to setup: `| bash -s -- --yes` answers yes to all.
set -eo pipefail

PACKAGE="https://github.com/davidekete/screen-recorder-mcp/releases/latest/download/screen-recorder-mcp.tgz"

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
die() { printf '\033[31m✗\033[0m %s\n' "$1" >&2; exit 1; }
# Whether there's a terminal to ask on: /dev/tty can exist yet fail to open (no controlling terminal, e.g. in CI).
has_tty() { (exec < /dev/tty) 2>/dev/null; }
ask() { # ask "question" → 0 for yes (default yes; yes when there's no terminal to ask on)
  local answer=""
  if has_tty; then read -r -p "  ? $1 [Y/n] " answer < /dev/tty || true; fi
  case "$answer" in [nN]*) return 1 ;; *) return 0 ;; esac
}

[ "$(uname -s)" = "Darwin" ] || die "screen-recorder-mcp runs on macOS only."
bold "Installing screen-recorder-mcp"

# Homebrew's usual places, in case this shell's PATH doesn't have them.
for dir in /opt/homebrew/bin /usr/local/bin; do
  case ":$PATH:" in *":$dir:"*) ;; *) [ -d "$dir" ] && PATH="$dir:$PATH" ;; esac
done

node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ]; }
if ! node_ok; then
  if command -v brew >/dev/null 2>&1 && ask "Node.js 20 or later is needed. Install it with Homebrew?"; then
    brew install node
  fi
  node_ok || die "Install Node.js 20 or later (https://nodejs.org, or Homebrew: brew install node), then run this again."
fi

# npm's global folder, unless it needs sudo: then a folder in your home.
ROOT="$(npm root -g)"; PREFIX="$(npm prefix -g)"

# This package was called claude-screen-recorder before 0.3.0. The new one still answers to the old command names,
# so the old package has to go first, or npm refuses to install over its commands.
for prefix in "$PREFIX" "$HOME/.local"; do
  if [ -d "$prefix/lib/node_modules/claude-screen-recorder" ]; then
    echo "  Replacing claude-screen-recorder, this package's old name."
    npm uninstall -g --prefix "$prefix" --no-fund --no-audit claude-screen-recorder >/dev/null
  fi
done

if [ -w "$ROOT" ] && [ -w "$PREFIX/bin" ]; then
  npm install -g --no-fund --no-audit "$PACKAGE"
  BIN="$PREFIX/bin/screen-recorder-mcp"
else
  echo "  npm's global folder needs admin rights, so installing into ~/.local instead."
  npm install -g --no-fund --no-audit --prefix "$HOME/.local" "$PACKAGE"
  BIN="$HOME/.local/bin/screen-recorder-mcp"
fi

echo
if has_tty; then "$BIN" setup "$@" < /dev/tty; else "$BIN" setup "$@" < /dev/null; fi
