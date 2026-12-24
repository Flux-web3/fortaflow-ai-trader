#!/usr/bin/env bash
# LOCAL restore drill (FFB-024): back up the local database, restore it into a separate, empty
# database, and prove the copy is the same and still protects its data.
#
#   scripts/ops/restore-drill.sh        (the local stack must be running)
#
# What it proves: the documented commands work, nothing in the customer tables, policies,
# triggers, constraints, functions or grants is lost, versions and runs still point at each
# other, one person still cannot read another's rows, and an account deleted AFTER the backup
# is found and deleted again from the copy.
# What it does not prove: anything about a hosted project, its backups, or how long a restore
# takes there. Uploaded files are not in a database backup; only their index is.
#
# It only ever talks to the local container. The drill database is dropped at the end.
set -euo pipefail
cd "$(dirname "$0")/../.."
C="$(docker ps --format '{{.Names}}' | grep -m1 '^supabase_db_')" || { echo "local stack is not running"; exit 2; }
DRILL=fortaflow_restore_drill
IN="docker exec -i -e PGPASSWORD=postgres $C"
sql() { $IN psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U supabase_admin -d "$1" "${@:2}"; }
W="$(mktemp -d)"
finish() {
  sql postgres -c "drop database if exists $DRILL with (force)" >/dev/null 2>&1 || true
  $IN rm -f /tmp/drill.dump
  rm -rf "$W"
}
trap finish EXIT
fail() { echo "FAIL  $*"; exit 1; }

started=$(date +%s)
$IN pg_dump -h 127.0.0.1 -U supabase_admin -Fc -f /tmp/drill.dump postgres
echo "PASS  backup written ($($IN stat -c %s /tmp/drill.dump) bytes)"
sql postgres < scripts/ops/state-fingerprint.sql > "$W/source.txt"

sql postgres -c "drop database if exists $DRILL with (force)" -c "create database $DRILL template template0 owner postgres"
$IN pg_restore -h 127.0.0.1 -U supabase_admin -d "$DRILL" /tmp/drill.dump 2> "$W/restore.txt" || true
# Two known gaps, both about the event trigger that switches RLS on for new tables: a restore
# run by a superuser may not create it, because its function belongs to `postgres`. Any other
# complaint is a failure.
grep '^pg_restore: error' "$W/restore.txt" |
  grep -v 'Superuser owned event trigger must execute a superuser owned function\|event trigger "ensure_rls" does not exist' > "$W/errors.txt" || true
[ -s "$W/errors.txt" ] && { cat "$W/errors.txt"; fail "the restore reported errors"; }
# So the runbook's step 6 creates it, as its owner. The comparison below fails without this.
$IN psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d "$DRILL" < scripts/ops/after-restore.sql
echo "PASS  restored into an empty database"
state() { sql "$DRILL" -At -c "select public.database_gate_state()"; }
[ "$(state)" = closed ] || fail "the copy is open to everybody before anybody closed it"
echo "PASS  the copy closed itself"

sql "$DRILL" < scripts/ops/state-fingerprint.sql > "$W/copy.txt"
diff "$W/source.txt" "$W/copy.txt" > "$W/diff.txt" || { head -20 "$W/diff.txt"; fail "the copy differs"; }
rows=$(grep -c '^rows ' "$W/source.txt"); all=$(wc -l < "$W/source.txt")
echo "PASS  identical: $rows tables by content, $((all - rows)) protections by definition"

# Closing it by hand and opening it again must leave no trace, except which database was opened.
for f in restore-close restore-open; do
  { echo "set fortaflow.no_deletions_ever = 'on';"; cat "scripts/ops/$f.sql"; } |
    $IN psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d "$DRILL" >/dev/null
  [ "$f" = restore-open ] || [ "$(state)" = closed ] || fail "restore-close.sql did not close it"
done
[ "$(state)" = open ] || fail "restore-open.sql did not open it"
sql "$DRILL" < scripts/ops/state-fingerprint.sql > "$W/opened.txt"
diff "$W/source.txt" "$W/opened.txt" | grep '^[<>]' > "$W/diff.txt" || true
if [ "$(wc -l < "$W/diff.txt")" != 2 ] || [ "$(grep -c '^[<>] rows public.database_gate 1 ' "$W/diff.txt")" != 2 ]; then
  head -20 "$W/diff.txt"
  fail "closing and opening left something behind"
fi
echo "PASS  closed and opened again: only the gate's own row is new"

sql "$DRILL" < scripts/ops/restore-checks.sql || fail "the restored copy does not behave"
echo "PASS  lineage, isolation, immutability and repeat deletion hold on the copy"
echo "Took $(( $(date +%s) - started ))s on this machine with test data; not a recovery-time figure."
