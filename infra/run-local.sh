#!/usr/bin/env bash
# Run backend (node dist/main.js, :3001) and frontend (vite, :5173) on the deployment host as plain node processes.
# Usage (from infra/): ./run-local.sh {start|stop|restart|status} [backend|frontend|all]
# Ports are deployment-configurable. Build first when code changed: (cd backend && npm run build).
# Config: backend/.env (0600, deployer-configured, not synced back).
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd); RUN=$ROOT/infra/run; LOG=$ROOT/logs; mkdir -p "$RUN" "$LOG"
what=${2:-all}
cmd_of() { case $1 in
  backend)  echo "cd $ROOT/backend && exec node dist/main.js" ;;
  frontend) echo "cd $ROOT/frontend && exec npx vite --host --port 5173 --no-open" ;;
esac; }
alive() { [ -f "$RUN/$1.pid" ] && kill -0 "$(cat "$RUN/$1.pid")" 2>/dev/null; }
start() { alive $1 && { echo "$1 already running"; return; }
  setsid nohup bash -c "$(cmd_of $1)" >>"$LOG/$1.log" 2>&1 & echo $! >"$RUN/$1.pid"; echo "$1 started pid $(cat "$RUN/$1.pid")"; }
stop() { alive $1 && kill "$(cat "$RUN/$1.pid")" && echo "$1 stopped"; rm -f "$RUN/$1.pid"; }
for s in $([ "$what" = all ] && echo backend frontend || echo "$what"); do
  case ${1:-status} in
    start) start $s ;; stop) stop $s ;; restart) stop $s; sleep 1; start $s ;;
    status) alive $s && echo "$s up pid $(cat "$RUN/$s.pid")" || echo "$s down" ;;
  esac
done
