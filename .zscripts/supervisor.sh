#!/bin/sh
# Nobar dev supervisor — keeps Next.js + cdn-proxy alive.
# Started detached via setsid. Restarts children if they die.

cd /home/z/my-project
export NODE_OPTIONS="--max-old-space-size=768"
export NEXT_TELEMETRY_DISABLED=1

LOG=/home/z/my-project/dev.log
CDN_LOG=/home/z/my-project/cdn-proxy.log
PIDFILE=/home/z/my-project/.zscripts/supervisor.pid
echo $$ > "$PIDFILE"

# Kill any stale instances
pkill -9 -f "next dev" 2>/dev/null
pkill -9 -f "cdn-proxy/index" 2>/dev/null
sleep 1

next_pid=""
cdn_pid=""

start_next() {
  /home/z/my-project/node_modules/.bin/next dev -p 3000 >>"$LOG" 2>&1 &
  next_pid=$!
}

start_cdn() {
  cd /home/z/my-project/mini-services/cdn-proxy
  bun run dev >>"$CDN_LOG" 2>&1 &
  cdn_pid=$!
  cd /home/z/my-project
}

start_next
start_cdn

# Supervisor loop — restart dead children
while true; do
  if ! kill -0 "$next_pid" 2>/dev/null; then
    echo "[$(date)] next dev died, restarting..." >>"$LOG"
    start_next
  fi
  if ! kill -0 "$cdn_pid" 2>/dev/null; then
    echo "[$(date)] cdn-proxy died, restarting..." >>"$CDN_LOG"
    start_cdn
  fi
  sleep 5
done
