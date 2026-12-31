#!/usr/bin/env bash
# The machine's half of the restore acceptance report (docs/operations/recovery-certification.md). READ-ONLY.
#
#   restore-acceptance.sh integrity <fingerprint.txt>   after restore-close.sql, before the deletions are repeated
#   restore-acceptance.sh final     <fingerprint.txt>   after restore-open.sql
#
# fingerprint.txt is in the backup file and describes production at the moment of the backup. The restored database is
# SUPABASE_DB_URL, with PGSSLROOTCERT, as in account-data-runbook.md. Never production: it refuses that project.
#
# `integrity` compares every row we must not lose and every definition and permission. `final` no longer compares rows,
# because the replay removed people on purpose; it compares the protections and tries them.
# Any FAIL: do not go on. A person fills in the rest of the report. This tool approves nothing.
case "$-" in *x*) set +x; echo "STOP  run this without 'bash -x': tracing would print passwords" >&2; exit 2 ;; esac
set +a -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
stop() { echo "STOP  $*" >&2; exit 2; }
. "$HERE/target.sh"
PHASE="${1:-}"; FP="${2:-}"
case "$PHASE:$#" in integrity:2|final:2) ;; *) sed -n '4,5p' "${BASH_SOURCE[0]}" >&2; exit 2 ;; esac
[ -s "$FP" ] && grep -q '^rows auth.users ' "$FP" && grep -q '^role authenticator ' "$FP" || stop "'$FP' is not the fingerprint.txt of a backup"
URL="${SUPABASE_DB_URL:-}"; unset SUPABASE_DB_URL PGOPTIONS PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGPASSWORD PGSERVICE
[[ "$URL" =~ ^postgres(ql)?://([^:@/]+):([^@]*)@([^:/@]+):([0-9]+)/([a-z_]+)$ ]] || stop "SUPABASE_DB_URL is not set, or is not a plain connection string"
export PGUSER="${BASH_REMATCH[2]}" PGPASSWORD="${BASH_REMATCH[3]}" PGHOST="${BASH_REMATCH[4]}" PGPORT="${BASH_REMATCH[5]}" PGDATABASE="${BASH_REMATCH[6]}"; unset URL
[[ "$PGUSER$PGHOST" != *"$REF"* ]] || stop "that is production"
if [ "$PGHOST" = 127.0.0.1 ]; then export PGSSLMODE=disable; else export PGSSLMODE=verify-full; [ -f "${PGSSLROOTCERT:-}" ] || stop "PGSSLROOTCERT is not set"; fi
export PGCONNECT_TIMEOUT=20 PGAPPNAME=fortaflow-acceptance

W="$(mktemp -d)"; trap 'rm -rf -- "${W:?}"' EXIT
FAILED=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); }
q() { psql -X -q -At -v ON_ERROR_STOP=1 "$@"; }
is() { local got; got="$(q -c "$2" 2>/dev/null)" || got=error; if [ "$got" = "$3" ]; then pass "$1"; else fail "$1 (expected $3, found $got)"; fi; }

echo "Restore acceptance, $PHASE, $(date -u +%Y-%m-%dT%H:%M:%SZ), fingerprint SHA-256 $(sha "$FP")"
ARMED=0; ! grep -q '^rows public\.database_gate [1-9]' "$FP" || ARMED=1
NEW_LEDGER="$(q -c "select count(*) from supabase_migrations.schema_migrations")" || stop "could not sign in to the restored database"
as_restored "$FP" > "$W/a"; q -f "$HERE/../backup-gate/fingerprint.sql" > "$W/b.raw" 2> "$W/err" || stop "the restored database could not be read completely"
as_restored "$W/b.raw" > "$W/b"
# What restore-close.sql puts there and restore-open.sql takes away, and the row that says which database this is.
closing='^(trigger (auth\.(users|sessions|refresh_tokens)|storage\.objects) a_closed_after_restore |policy storage\.objects closed after a restore |function public\.closed_after_restore\(\) |rows public\.database_gate )'
grep -Ev "$closing" "$W/b" > "$W/b.ours"; grep -Ev "$closing" "$W/a" > "$W/a.ours"
if [ $PHASE = integrity ]; then sed -i.bak '/^schema public /d' "$W/a.ours" "$W/b.ours"; fi   # closed: the next check but one looks at it
platform='auth|storage|vault|extensions|graphql|graphql_public|pgbouncer|realtime|public|supabase_migrations'
extra="$(awk -v p="^($platform)\$" '$1=="schema" && $2 !~ p {print $2}' "$W/a" | paste -sd'|' -)"; 
if [ $PHASE = final ] && [ -n "$extra" ]; then   # an old copy that the replay reported and two people removed
  here=""; for s in ${extra//|/ }; do if grep -q "^schema $s " "$W/b"; then here="$here${here:+|}$s"; else echo "NOTE  schema $s was in the backup and is not here. Somebody must have removed it on purpose"; fi; done; extra="$here"
fi
mine="public|supabase_migrations${extra:+|$extra}"
same() {
  grep -E "$2" "$W/a.ours" > "$W/x" || { fail "$1: the backup's list has none, so nothing can be compared"; return; }
  grep -E "$2" "$W/b.ours" > "$W/y" || true
  if diff "$W/x" "$W/y" > "$W/d"; then pass "$1: identical ($(wc -l < "$W/x" | tr -d ' '))"; else
    fail "$1: $(grep -c '^[<>]' "$W/d") lines differ. The first, by name only:"; grep '^[<>]' "$W/d" | awk '{print "        " $1, $2, $3}' | head -5; fi
}
[ $PHASE = final ] || same "rows, by content" "^rows ($mine|vault)\.|^rows auth\.(users|identities|sessions|refresh_tokens|mfa_factors) |^rows storage\.(buckets|objects) "
had="$(sed -n 's/^rows supabase_migrations.schema_migrations \([0-9]*\) .*/\1/p' "$W/a")"
if [ $PHASE = final ] && [ "$had" != "$NEW_LEDGER" ]; then
  echo "NOTE  $had migrations in the backup and $NEW_LEDGER here, so definitions are not compared again. 'integrity' compared them before that"
else
same "tables, columns, keys, indexes, types and views" "^(constraint|index|column|view|type) ($mine)\."
[ $PHASE = final ] || same "sequences" "^sequence ($mine|auth)\."
same "row-level security and policies" "^(rls|policy) ($mine)\.|^policy (auth|storage)\."
same "triggers, with ours in Auth and Storage" "^trigger ($mine|auth)\.|^trigger storage\.objects refuse_file_without_account |^eventtrigger ensure_rls "
same "functions and every permission, none wider" "^(function|grant|columngrant) ($mine)\.|^schema ($mine) |^default-grant public "
same "the 4 roles that the API uses, with their settings" "^role (anon|authenticated|service_role|authenticator) "
fi
looked="$(q -f "$HERE/preflight.sql")" || looked=""
if [ "$(grep -cE '^(PASS|STOP|NOTYET|NOTE) ' <<<"$looked")" = 25 ] && ! { grep '^STOP' <<<"$looked" | grep -v 'closed after a restore' > "$W/look"; }; then pass "roles, extensions, row-level security, triggers and Storage policies are there (preflight.sql)"; else fail "preflight.sql: $(head -3 "$W/look" 2>/dev/null)"; fi
is "journal-images is there and private" "select count(*) from storage.buckets where id = 'journal-images' and not public" 1
is "every login has its profile" "select count(*) from auth.users u left join public.profiles p on p.id = u.id where p.id is null" 0
is "every login has a way to sign in" "select count(*) from auth.users u where not exists (select 1 from auth.identities i where i.user_id = u.id)" 0
is "no strategy version, run or trade lost what it belongs to" "select (select count(*) from public.strategy_versions v left join public.strategies s on s.id = v.strategy_id where s.id is null or s.user_id <> v.user_id) + (select count(*) from public.backtest_trades t left join public.backtests b on b.id = t.backtest_id where b.id is null or b.user_id <> t.user_id)" 0
closed="(select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'closed after a restore %') || ' ' || (select count(*) from pg_trigger where tgname = 'a_closed_after_restore') || ' ' || (select count(*) from unnest(array['anon', 'authenticated', 'service_role']) r where has_schema_privilege(r, 'public', 'usage'))"
if [ $PHASE = integrity ]; then
  is "closed by restore-close.sql: Storage, Auth and the API" "select $closed" "1 4 0"
else
  is "nothing of the closure is left" "select $closed" "0 0 3"
  if [ "$(q -c "select to_regclass('public.database_gate') is not null")" = t ]; then
    [ $ARMED = 0 ] || is "the gate is open for this database" "select public.database_gate_state()" open
    is "a replay of the deletions finished, with a proof" "select exists (select 1 from public.deletion_replays where finished_at is not null and proof <> 'none')" t
    is "nobody on record as deleted is here, and nobody is undecided" "select jsonb_array_length(v -> 'due') || ' ' || jsonb_array_length(v -> 'undecided') from public.deletion_replay_check() v" "0 0"
    is "every place for personal data is known, and no old copy came back" "select count(*) from public.personal_data_places() where problem is not null" 0
    is "the deletion records are in order" "select public.deletion_history_check()" "[]"
  else
    fail "this database has no 0034, so repeated deletions cannot be checked. Apply the migrations first"
  fi
  if q < "$HERE/../backup-gate/behaviour.sql" > "$W/beh" 2>&1; then grep '^PASS' "$W/beh"; else fail "the copy does not protect its data: $(grep -m1 ERROR "$W/beh" | cut -c1-120)"; fi
fi
[ $ARMED = 1 ] || echo "NOTE  this backup is from before the gate was armed: it did not close itself"
if [ $FAILED = 0 ]; then echo "RESULT: $PHASE CHECKS PASSED. Not a certification: people still have to fill in and sign the report"; else echo "RESULT: $FAILED FAILED. Do not go on"; exit 1; fi
