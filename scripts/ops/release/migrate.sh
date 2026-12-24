#!/usr/bin/env bash
# Applies or rolls back ONE migration of the release, in the order of order.txt and in no other.
#
#   migrate.sh status   local|production      what is applied, and the counts of connection-audit.sql
#   migrate.sh apply    local|production <version> [backup evidence.txt, required for production]
#   migrate.sh rollback local|production <version>
#
# One transaction holds the check of the ledger, the migration and its ledger row. If anything fails, or
# the connection breaks, nothing has changed. Two people cannot run it at once. It never sends
# `supabase db push`: that would also apply 0026 and 0027.
#
# For production it needs the owner's approval for this one migration (docs/operations/production-release.md,
# gate 2). The password is typed at a hidden prompt and is never an argument, a file or a log line.
case "$-" in *x*) set +x; echo "STOP  run this without 'bash -x': tracing would print passwords" >&2; exit 2 ;; esac
set +a -euo pipefail
unset DBPW PGPASSWORD PGOPTIONS PGSERVICE PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGPASSFILE
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"; ROOT="$(cd "$HERE/../../.." && pwd -P)"
stop() { echo "STOP  $*" >&2; echo "Nothing was changed." >&2; exit 1; }
usage() { sed -n '4,6p' "${BASH_SOURCE[0]}" >&2; exit 2; }
. "$HERE/target.sh"
DO="${1:-}"; WHERE="${2:-}"; V="${3:-}"; EVIDENCE="${4:-}"
case "$DO:$WHERE:$#" in status:local:2|status:production:2|apply:local:3|apply:production:4|rollback:local:3|rollback:production:3) ;; *) usage ;; esac

ORDER="$(release_order "$HERE/order.txt")" || stop "order.txt is damaged"
VERSIONS="$(awk '{print $1}' <<<"$ORDER" | paste -sd' ' -)"
if [ "$DO" != status ]; then
  LINE="$(grep "^$V " <<<"$ORDER")" || stop "$V is not part of this release"
  read -r _ NAME SUM_UP SUM_DOWN <<<"$LINE"
  if [ "$DO" = apply ]; then FILE="$ROOT/supabase/migrations/${V}_$NAME.sql"; SUM=$SUM_UP; else FILE="$ROOT/supabase/rollback/${V}_rollback.sql"; SUM=$SUM_DOWN; fi
  [ "$(sha "$FILE" 2>/dev/null)" = "$SUM" ] || stop "$(basename "$FILE") is missing, or is not the file that was tested"
fi

PSQL="${PSQL:-psql}"; command -v "$PSQL" >/dev/null || stop "psql is not installed"
if [ "$WHERE" = local ]; then
  export PGHOST=127.0.0.1 PGPORT="${LOCAL_DB_PORT:-54322}" PGUSER=postgres PGDATABASE=postgres PGPASSWORD=postgres PGSSLMODE=disable
else
  if [ "$DO" = apply ]; then
    # Not proof: a file can be edited. It stops a mistake, not a lie. The owner reads the evidence.
    [ -f "$EVIDENCE" ] || stop "there is no backup evidence at '$EVIDENCE'"
    grep -q '^RESULT: RESTORED AND VERIFIED ON THIS COMPUTER' "$EVIDENCE" && ! grep -q '^STOP' "$EVIDENCE" || stop "that evidence is not of a production backup that was restored and passed"
    taken="$(sed -n 's/^FortaFlow backup gate, production, started \([0-9T:Z-]*\)$/\1/p' "$EVIDENCE")"
    # An empty date would be read as "today".
    [ -n "$taken" ] || stop "that evidence does not say when production was backed up"
    age=$(( $(date +%s) - $(date -u -d "$taken" +%s 2>/dev/null || date -u -j -f %Y-%m-%dT%H:%M:%SZ "$taken" +%s 2>/dev/null || echo 0) ))
    [ "$age" -ge 0 ] && [ "$age" -lt 86400 ] || stop "the backup is not less than 24 hours old; take a new one"
  fi
  CA="$HERE/../backup-gate/supabase-root-2021-ca.crt"; check_certificate "$CA"
  ask_target
  [ -t 0 ] || stop "type the password yourself; it is not read from a file or pipe"
  IFS= read -rsp "Database password (hidden, not saved): " DBPW; echo; [ -n "$DBPW" ] || stop "no password was entered"
  export PGHOST="$SRC_HOST" PGPORT="$SRC_PORT" PGUSER="$SRC_USER" PGDATABASE=postgres PGSSLMODE=verify-full PGSSLROOTCERT="$CA" PGPASSWORD="$DBPW"
  unset DBPW
fi
export PGCONNECT_TIMEOUT=20 PGAPPNAME=fortaflow-release
q() { "$PSQL" -X -q -At -v ON_ERROR_STOP=1 "$@"; }
ledger() { q -c "set default_transaction_read_only = on" -c "select string_agg(version, ' ' order by version) from supabase_migrations.schema_migrations"; }

BEFORE="$(ledger)" || stop "could not sign in, or the certificate is not Supabase's"
DONE="$(applied_count "$BEFORE" "$VERSIONS")" || stop "the ledger is not 0000-0024 plus the first migrations of the release, in order. It has: $BEFORE"
read -ra ALL <<<"$VERSIONS"
echo "Target: $WHERE. Applied from this release: $DONE of ${#ALL[@]} (${ALL[*]:0:$DONE}). Next: ${ALL[$DONE]:-none}"
if [ "$DO" = status ]; then
  # Counts only, no customer data. Read-only.
  q -c "set default_transaction_read_only = on" -f "$HERE/../connection-audit.sql" || stop "the audit could not be read"
  exit 0
fi

if [ "$DO" = apply ]; then
  [ "${ALL[$DONE]:-}" = "$V" ] || stop "$V is not next. Next is ${ALL[$DONE]:-nothing: the release is complete}"
  LEDGER_ROW="insert into supabase_migrations.schema_migrations (version, name) values ('$V', '$NAME')"
else
  [ "$DONE" -gt 0 ] && [ "${ALL[$((DONE - 1))]}" = "$V" ] || stop "$V is not the last one applied. Undo the newest first"
  # Most rollback files leave the ledger row. Left there, the next person would believe it is applied.
  LEDGER_ROW="delete from supabase_migrations.schema_migrations where version = '$V'"
fi
if [ "$WHERE" = production ]; then
  echo "File $(basename "$FILE"), SHA-256 $SUM"
  IFS= read -rp "Type '$DO $V on production' if the owner has approved exactly this: " said
  [ "$said" = "$DO $V on production" ] || stop "not confirmed"
fi

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# The ledger is locked and read again inside the transaction: somebody else may have been first.
q --single-transaction -c "set local lock_timeout = '5s'" \
  -c "lock table supabase_migrations.schema_migrations in share row exclusive mode" \
  -c "do \$\$ begin if (select string_agg(version, ' ' order by version) from supabase_migrations.schema_migrations) <> '$BEFORE' then raise exception 'the ledger changed since it was read' using errcode = '55000'; end if; end \$\$" \
  -f "$FILE" -c "$LEDGER_ROW" -c "notify pgrst, 'reload schema'" >/dev/null && OK=1 || OK=0
# A connection that breaks at the very end leaves the answer open, so ask the database and not psql.
AFTER="$(ledger)" || { echo "UNKNOWN  the database does not answer. Go on only after: migrate.sh status $WHERE" >&2; exit 3; }
if [ "$OK" = 0 ]; then
  [ "$AFTER" != "$BEFORE" ] || stop "$V failed; the message is above. The transaction was undone"
  echo "UNKNOWN  this run failed, and yet the ledger changed. Somebody else was at work, or the last answer was lost. Find out which before going on. It now has: $AFTER" >&2; exit 3
fi
NOW="$(applied_count "$AFTER" "$VERSIONS")" || NOW=unknown
WANT=$((DONE + 1)); [ "$DO" = apply ] || WANT=$((DONE - 1))
[ "$NOW" = "$WANT" ] || { echo "UNKNOWN  the ledger is not what it should be now: $AFTER" >&2; exit 3; }
echo "DONE  $DO $V on $WHERE, started $STARTED, finished $(date -u +%Y-%m-%dT%H:%M:%SZ), file SHA-256 $SUM, $NOW of ${#ALL[@]} applied"
