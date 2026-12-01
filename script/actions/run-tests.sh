#!/bin/bash
set -euo pipefail

export DISPLAY=:99
Xvfb :99 -screen 0 1024x768x16 -ac &
XVFB_PID=$!

for _ in {1..100}; do
	if [[ -S /tmp/.X11-unix/X99 ]]; then
		break
	fi
	sleep 0.1
done

# Without a window manager nothing acts on minimize, maximize or restore
# requests, so the window state specs cannot pass. The config in fluxbox/ turns
# off window decorations so that windows keep the bounds the specs ask for.
# fluxbox rewrites its config files on exit, so it gets a copy in a HOME of its
# own.
FLUXBOX_HOME="$(mktemp -d)"
FLUXBOX_LOG="$FLUXBOX_HOME/fluxbox.log"
cp -r "$(dirname "$0")/fluxbox" "$FLUXBOX_HOME/.fluxbox"
HOME="$FLUXBOX_HOME" fluxbox >"$FLUXBOX_LOG" 2>&1 &
FLUXBOX_PID=$!

check_fluxbox() {
	if ! kill -0 "$FLUXBOX_PID" 2>/dev/null; then
		echo "fluxbox exited $1:" >&2
		cat "$FLUXBOX_LOG" >&2
		exit 1
	fi
}

sleep 1
check_fluxbox "on startup"

status=0
node "$@" || status=$?

check_fluxbox "while the tests were running"
kill "$FLUXBOX_PID"
exit "$status"
