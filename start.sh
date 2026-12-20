#!/bin/sh
# Azeroth Exchange start script (POSIX).
# - Creates the data directory when missing.
# - Installs dependencies only when node_modules/ is missing.
# - Loads a gitignored data/local.env (KEY=VALUE lines) into the environment when present.
# - When the port is already listening: exits quietly with code 0 if it is OUR app
#   (logon-triggered starts never double-run), or fails loudly when another program holds it.
# - Opens a browser after the server answers, unless AZEROTH_SILENT=1 is set.

cd "$(dirname "$0")" || exit 1

if [ ! -d data ]; then
  mkdir -p data
fi

if [ ! -d node_modules ]; then
  echo "First run: installing dependencies, please wait"
  if ! npm install --no-fund --no-audit; then
    echo "npm install failed. Install Node.js 20 or newer, then run this script again."
    exit 1
  fi
fi

if [ -f data/local.env ]; then
  set -a
  . ./data/local.env
  set +a
fi

PROBE="$(node scripts/probe-port.js 2>/dev/null || echo FREE)"

if [ "$PROBE" = "OURS" ]; then
  echo "Azeroth Exchange is already running on http://localhost:4780"
  exit 0
fi
if [ "$PROBE" = "OTHER" ]; then
  echo "PORT 4780 IS BUSY: another program is listening on it and it is not this app."
  echo "Stop that program, or change the port on the settings page, then run this script again."
  exit 1
fi

if [ "$AZEROTH_SILENT" != "1" ]; then
  (
    i=0
    while [ "$i" -lt 30 ]; do
      PROBE_NOW="$(node scripts/probe-port.js 2>/dev/null || echo FREE)"
      if [ "$PROBE_NOW" = "OURS" ] || [ "$PROBE_NOW" = "OTHER" ]; then
        break
      fi
      sleep 1
      i=$((i + 1))
    done
    if command -v xdg-open >/dev/null 2>&1; then
      xdg-open http://localhost:4780 >/dev/null 2>&1 || true
    fi
  ) &
fi

node src/server.js
