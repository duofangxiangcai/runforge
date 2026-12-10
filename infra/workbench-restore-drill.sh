#!/bin/bash
# Restore drill (STO §7 / D-12): restore the newest nightly dump of workbench-pg into the scratch database
# wb_restore_drill, time it, check table count and row census, check the artifact manifest against the artifact
# filesystem, write <backup dir>/drill/<ts>.json (the backend records it as backup_run kind drill), then drop the scratch DB.
# Touches only container workbench-pg and only the database wb_restore_drill. Run on the deployment host as the deployer.
set -u
D=${STO_BACKUP_DIR:-/var/lib/postgresql/backups}; ART=${STO_ROOT:-/srv/workbench/artifacts}
C=workbench-pg; DB=wb_restore_drill
pg() { docker exec -i "$C" psql -U workbench -d "${1}" -v ON_ERROR_STOP=1 -At "${@:2}"; }
mkdir -p "$D/drill"
TS=$(date +%Y%m%d-%H%M%S); OUT="$D/drill/$TS.json"
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ); T0=$(date +%s)
DUMP=$(ls -1 "$D"/workbench-*.dump 2>/dev/null | tail -1)
finish() { # ok restoreSeconds error extra-json
  local fin; fin=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf '{"ok":%s,"startedAt":"%s","finishedAt":"%s","restoreSeconds":%s,"dump":"%s","error":"%s"%s}\n' \
    "$1" "$STARTED" "$fin" "${2:-0}" "$(basename "${DUMP:-none}")" "$(printf '%s' "${3:-}" | tr -d '"\n\\' | cut -c1-300)" "${4:-}" > "$OUT"
  pg postgres -c "drop database if exists $DB" >/dev/null 2>&1   # always leave no scratch database behind
  cat "$OUT"; [ "$1" = true ]
}
[ -n "$DUMP" ] || finish false 0 "no dump found in $D"
pg postgres -c "drop database if exists $DB" >/dev/null || finish false 0 "cannot drop stale scratch db"
pg postgres -c "create database $DB" >/dev/null || finish false 0 "cannot create scratch db"
if ! ERR=$(docker exec -i "$C" pg_restore -U workbench -d "$DB" --no-owner --exit-on-error < "$DUMP" 2>&1); then
  finish false 0 "pg_restore failed: $ERR"
fi
RS=$(( $(date +%s) - T0 ))
EXPECT=$(docker exec -i "$C" pg_restore -l < "$DUMP" | grep -c ' TABLE DATA ')
TABLES=$(pg "$DB" -c "select count(*) from pg_tables where schemaname not in ('pg_catalog','information_schema')")
ROWS=$(pg "$DB" -c "select coalesce(sum((xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint),0) from pg_tables where schemaname not in ('pg_catalog','information_schema')")
[ "$TABLES" -ge "$EXPECT" ] || finish false "$RS" "restored $TABLES tables, dump lists $EXPECT table data entries"
# FF-09 census of the mutable stores + artifact manifest check (missing files are reported, not a failure: G-STO-2)
SCH=$(pg "$DB" -c "select schemaname from pg_tables where tablename='artifact' limit 1")
CENSUS=""; MISSING=0; STORED=0
if [ -n "$SCH" ]; then
  for t in ledger_entry pending_item artifact; do
    n=$(pg "$DB" -c "select count(*) from $SCH.$t"); CENSUS="$CENSUS\"$t\":$n,"
  done
  while IFS= read -r p; do STORED=$((STORED+1)); [ -f "$ART/$p" ] || MISSING=$((MISSING+1)); done \
    < <(pg "$DB" -c "select path from $SCH.artifact where state='stored'")
fi
finish true "$RS" "" ",\"tables\":$TABLES,\"rows\":$ROWS,\"census\":{${CENSUS%,}},\"artifactsStored\":$STORED,\"artifactsMissing\":$MISSING"
