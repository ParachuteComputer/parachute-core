#!/bin/bash
# T-476 structsims throwaway hub: N=<n> PORT=<port> CORE=<candidate> tools/hub.sh start|restart|stop|token <scope>
#   CORE=<candidate dir> tools/hub.sh start|stop|token <scope>
set -e
H=${H:-$TMPDIR/structsims-t476/hub$N}; CORE=${CORE:-$TMPDIR/structsims-t476/cand-base}; BIN=$CORE/bin/parachute-core; PORT=${PORT:-47800}
ORIGIN=${ORIGIN:-http://127.0.0.1:$PORT}
case "$1" in
  start)
    [ -f "$H/pid" ] && kill -0 "$(cat "$H/pid")" 2>/dev/null && { echo "hub already up"; exit 0; }
    rm -rf "$H"; mkdir -p "$H"; head -c 18 /dev/urandom | base64 | tr -d '/+=' > "$H/pw"; chmod 600 "$H/pw"
    PARACHUTE_HOME=$H/home "$BIN" bootstrap --embedded --home "$H/home" --username owner --password-file "$H/pw" --vault demo --json >/dev/null
    PARACHUTE_HOME=$H/home PARACHUTE_HUB_ORIGIN=$ORIGIN nohup setsid "$BIN" serve --embedded --parent-pid 1 --home "$H/home" --listen 127.0.0.1:$PORT --vault-listen 127.0.0.1:$((PORT+1)) > "$H/log" 2>&1 < /dev/null & disown
    echo $! > "$H/pid"
    for i in $(seq 1 150); do grep -q "ready: hub" "$H/log" 2>/dev/null && break; sleep 0.2; done
    grep -q "ready: hub" "$H/log" || { tail -20 "$H/log"; exit 1; }
    for s in admin write read; do "$0" token "vault:demo:$s" > "$H/${s}token"; chmod 600 "$H/${s}token"; done; echo "hub up on $PORT ($CORE)";;
  restart)  # same home and data, another candidate
    if [ -f "$H/pid" ]; then kill -- -$(ps -o pgid= $(cat "$H/pid") | tr -d ' ') 2>/dev/null || true; fi
    for i in $(seq 1 50); do ss -ltn | grep -q ":$PORT " || break; sleep 0.2; done
    PARACHUTE_HOME=$H/home PARACHUTE_HUB_ORIGIN=$ORIGIN nohup setsid "$BIN" serve --embedded --parent-pid 1 --home "$H/home" --listen 127.0.0.1:$PORT --vault-listen 127.0.0.1:$((PORT+1)) > "$H/log" 2>&1 < /dev/null & disown
    echo $! > "$H/pid"
    for i in $(seq 1 150); do grep -q "ready: hub" "$H/log" 2>/dev/null && break; sleep 0.2; done; echo restarted;;
  stop)
    if [ -f "$H/pid" ] && grep -q parachute "/proc/$(cat "$H/pid")/cmdline" 2>/dev/null; then kill -- -$(ps -o pgid= $(cat "$H/pid") | tr -d ' ') 2>/dev/null || true; fi
    for i in $(seq 1 50); do ss -ltn | grep -q ":$PORT " || break; sleep 0.2; done; rm -rf "$H"; echo stopped;;
  token)
    PARACHUTE_HOME=$H/home PORT=$PORT PARACHUTE_HUB_ORIGIN=$ORIGIN "$BIN" auth mint-token --scope "$2" --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])';;
esac
