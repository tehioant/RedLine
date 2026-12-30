#!/bin/bash
# Double-click to start RedLine, or run it from a terminal.
exec python3 "$(cd "$(dirname "$0")" && pwd)/server.py" "$@"
