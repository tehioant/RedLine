#!/bin/bash
# Double-click to start RedLine, or run it from a terminal.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" # where Homebrew puts node and gh
if ! command -v node >/dev/null; then
  echo "RedLine needs Node.js. Install it with: brew install node"
  exit 1
fi
exec node "$(cd "$(dirname "$0")" && pwd)/server.js" "$@"
