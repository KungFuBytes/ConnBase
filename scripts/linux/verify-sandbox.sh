#!/bin/sh
# Exercise the AppImage launcher on a restricted test host without changing host security settings.
set -eu
test "$(id -u)" != 0
test "$#" = 1 && test -x "$1" || { echo 'Provide the executable AppImage' >&2; exit 2; }
for tool in unshare xvfb-run xdotool timeout; do command -v "$tool" >/dev/null; done
if unshare -Ur true 2>/dev/null; then
  echo 'Requires a test environment without unprivileged user namespaces' >&2
  exit 2
fi

# The only window receiving keyboard input is on our private virtual display.
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
export LC_ALL=C.UTF-8
timeout 35s xvfb-run -a sh -eu -s -- "$1" "$temp" <<'CHECK'
"$1" --user-data-dir="$2/profile" >"$2/start.log" 2>&1 &
child=$!
for i in $(seq 1 100); do
  if grep -q 'ConnBase: SANDBOX_REQUIRED' "$2/start.log"; then break; fi
  sleep 0.2
done
grep -F 'ConnBase: SANDBOX_REQUIRED' "$2/start.log"
dialog=$(xdotool search --sync --onlyvisible --name '^Error$' | head -1)
test -n "$dialog"
xdotool windowfocus --sync "$dialog"
xdotool key Return
status=0
wait "$child" || status=$?
echo "CHECK exit code $status"
test "$status" = 1
test ! -e "$2/profile/nexusdb-store.json"
test ! -e "$2/profile/plugins"
test ! -e "$2/profile/bridge.json"
echo 'PASS unsafe AppImage refused with native warning and without a workspace, plugins or bridge'
CHECK
