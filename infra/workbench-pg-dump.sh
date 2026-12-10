#!/bin/sh
# Nightly dump of workbench-pg only (STO §7 / D-12): pg_dump -Fc to <dir>/workbench-<ts>.dump (tmp + rename), keep 14.
# <dir> is STO_BACKUP_DIR (default /var/lib/postgresql/backups), the same default workbench-restore-drill.sh and the backend use.
# The backend (STO BackupService) records each finished dump in backup_run and writes its artifact manifest.
# Installed on the deployment host as /usr/local/bin/workbench-pg-dump.sh, run by workbench-pg-dump.timer at 02:30.
set -e
D=${STO_BACKUP_DIR:-/var/lib/postgresql/backups}; T=$(date +%Y%m%d-%H%M%S)
mkdir -p "$D"
TMP="$D/workbench-$T.dump.tmp"
# A failed dump leaves no half-written .tmp behind (set -e would otherwise exit with it in place).
if ! nice -n 19 ionice -c3 docker exec workbench-pg pg_dump -U workbench -Fc workbench > "$TMP"; then
  rm -f "$TMP"
  echo "pg_dump failed" >&2
  exit 1
fi
mv "$TMP" "$D/workbench-$T.dump"
# keep the newest 14 (the backend prunes the same way; this covers a stopped backend)
ls -1 "$D"/workbench-*.dump | head -n -14 | while read -r f; do rm -f "$f" "$f.manifest.jsonl"; done
