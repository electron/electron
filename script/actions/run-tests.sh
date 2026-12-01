#!/bin/bash
set -euo pipefail

XVFB_PID=
OPENBOX_PID=
OPENBOX_HOME=
cleanup() {
	if [[ -n "$OPENBOX_PID" ]]; then
		kill "$OPENBOX_PID" >/dev/null 2>&1 || true
	fi
	if [[ -n "$XVFB_PID" ]]; then
		kill "$XVFB_PID" >/dev/null 2>&1 || true
	fi
	if [[ -n "$OPENBOX_HOME" ]]; then
		rm -rf "$OPENBOX_HOME"
	fi
}
trap cleanup EXIT

# The CI jobs run this script under xvfb-run, which has started an X server and
# set DISPLAY already. Start one only when there is none.
export DISPLAY="${DISPLAY:-:99}"
if ! xprop -root >/dev/null 2>&1; then
	Xvfb "${DISPLAY%.*}" -screen 0 1024x768x16 -ac &
	XVFB_PID=$!
	for _ in {1..100}; do
		if xprop -root >/dev/null 2>&1; then
			break
		fi
		sleep 0.1
	done
fi

# Without a window manager nothing acts on minimize, maximize or restore
# requests, so the window state specs cannot pass. The config in openbox/rc.xml
# turns off window decorations, so that windows keep the bounds the specs ask
# for, and has no key bindings, so that openbox grabs none of the keys the
# globalShortcut specs register. openbox gets a HOME of its own so that it
# reads no other config and writes nothing into the real one.
OPENBOX_HOME="$(mktemp -d)"
OPENBOX_LOG="$OPENBOX_HOME/openbox.log"
# The path is absolute because openbox does not find a relative one, and then
# falls back to its default config without saying so.
HOME="$OPENBOX_HOME" openbox --sm-disable --config-file "$(cd "$(dirname "$0")" && pwd)/openbox/rc.xml" >"$OPENBOX_LOG" 2>&1 &
OPENBOX_PID=$!

check_openbox() {
	if ! kill -0 "$OPENBOX_PID" 2>/dev/null; then
		echo "openbox exited $1:" >&2
		cat "$OPENBOX_LOG" >&2
		exit 1
	fi
}

# openbox sets _NET_SUPPORTING_WM_CHECK on the root window once it manages the
# display.
openbox_ready=false
for _ in {1..100}; do
	check_openbox "on startup"
	if xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id'; then
		openbox_ready=true
		break
	fi
	sleep 0.1
done
if [[ "$openbox_ready" != true ]]; then
	echo "openbox did not start managing the display:" >&2
	cat "$OPENBOX_LOG" >&2
	exit 1
fi

status=0
node "$@" || status=$?

check_openbox "while the tests were running"
exit "$status"
