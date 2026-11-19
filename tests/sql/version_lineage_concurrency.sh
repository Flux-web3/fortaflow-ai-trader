#!/usr/bin/env bash
# =============================================================================
# FFB-006 concurrency tests for migration 0023: two REAL sessions at once.
#
#   DATABASE_URL=postgresql://postgres@127.0.0.1:55418/<scratch db> tests/sql/version_lineage_concurrency.sh
#
# Needs a LOCAL disposable database at 0023 (refuses any non-local host). Data is
# committed (concurrency cannot be tested inside one rolled-back transaction) and removed
# at the end by deleting the test user, which cascades.
#
#   1. Two clients edit from the same version at once: one saves, the other gets 40001
#      (no lost update, no merge); exactly one new version.
#   2. The same save retried twice at once (same request id): one version; both calls
#      return its id (the second replays after the lock).
#   3. The same create retried twice at once: one strategy and one first version; both
#      return the same ids (the loser of the unique race replays).
#   4. A backtest racing an UNCOMMITTED confirmation is refused; after the confirmation
#      commits, the same insert succeeds. No unconfirmed version enters a backtest.
# =============================================================================
set -uo pipefail
URL=${DATABASE_URL:?set DATABASE_URL to a local scratch database}
case "$URL" in *@127.0.0.1*|*@localhost*|*host=/tmp*|*@/tmp*) ;; *) echo "REFUSING: not a local database"; exit 2 ;; esac
P=(psql "$URL" -X -v ON_ERROR_STOP=1 -At -q)
ALICE=cccccccc-0000-4000-8000-0000000000a1
TMP=$(mktemp -d)
pass=0; failn=0
check() { if [ "$2" = "1" ]; then pass=$((pass+1)); echo "PASS  $1"; else failn=$((failn+1)); echo "FAIL  $1 ${3:-}"; fi; }
as_alice="set role authenticated; select set_config('request.jwt.claims', '{\"sub\":\"$ALICE\",\"role\":\"authenticated\"}', false) \\g /dev/null"

cleanup() { "${P[@]}" -c "delete from auth.users where id = '$ALICE'" >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT
"${P[@]}" -c "delete from auth.users where id = '$ALICE'" >/dev/null 2>&1
"${P[@]}" -c "insert into auth.users (id, email) values ('$ALICE', 'concurrency@lineage.test')" >/dev/null

# Seed: one strategy at v1.0, committed.
V0=$("${P[@]}" <<SQL
$as_alice
select (public.create_strategy('{"name":"Concurrent","timeframe":"H1","entry_conditions":[{"id":"a","category":"indicator","subject":"RSI(14)","operator":"above","value":"60","join":"IF"}]}'::jsonb,'c',null,'dddddddd-0000-4000-8000-000000000000') ->> 'version_id');
SQL
)
S=$("${P[@]}" -c "select strategy_id from public.strategy_versions where id = '$V0'")
[ -n "$S" ] || { echo "seed failed"; exit 1; }

session() { # $1 out file, $2 sql (after auth), $3 hold seconds before commit
  "${P[@]}" >"$1" 2>&1 <<SQL
$as_alice
begin;
$2
select pg_sleep($3) \\g /dev/null
commit;
SQL
  echo "exit=$?" >>"$1"
}

# 1. Concurrent edits from the same version.
session "$TMP/a1" "select public.save_strategy_version('$S','{\"name\":\"edit A\"}'::jsonb,'A','$V0','dddddddd-0000-4000-8000-0000000000a1') ->> 'version_id';" 2 &
sleep 0.5
session "$TMP/b1" "select public.save_strategy_version('$S','{\"name\":\"edit B\"}'::jsonb,'B','$V0','dddddddd-0000-4000-8000-0000000000b1') ->> 'version_id';" 0 &
wait
check "1 the first edit saved" "$(grep -c 'exit=0' "$TMP/a1")"
check "1 the concurrent edit from the same version got a conflict (40001), not a merge" \
  "$(grep -qE 'changed since you opened it' "$TMP/b1" && echo 1 || echo 0)" "$(tail -2 "$TMP/b1")"
check "1 exactly one new version, and the strategy holds edit A" \
  "$("${P[@]}" -c "select (select count(*) from public.strategy_versions where strategy_id='$S') = 2 and (select name='edit A' from public.strategies where id='$S')" | sed 's/t/1/;s/f/0/')"
V1=$("${P[@]}" -c "select id from public.strategy_versions where strategy_id='$S' and version='1.1'")

# 2. The same save retried twice at once.
SAME="select public.save_strategy_version('$S','{\"name\":\"retry\"}'::jsonb,'R','$V1','dddddddd-0000-4000-8000-0000000000c2') ->> 'version_id';"
session "$TMP/a2" "$SAME" 2 &
sleep 0.5
session "$TMP/b2" "$SAME" 0 &
wait
ida=$(grep -E '^[0-9a-f-]{36}$' "$TMP/a2"); idb=$(grep -E '^[0-9a-f-]{36}$' "$TMP/b2")
check "2 both retries succeeded and returned the same version id" "$([ -n "$ida" ] && [ "$ida" = "$idb" ] && echo 1 || echo 0)" "a=$ida b=$idb $(tail -2 "$TMP/b2")"
check "2 only one version was created by the two retries" \
  "$("${P[@]}" -c "select count(*) = 3 from public.strategy_versions where strategy_id='$S'" | sed 's/t/1/;s/f/0/')"

# 3. The same create retried twice at once.
CREATE="select (public.create_strategy('{\"name\":\"Twice\",\"timeframe\":\"H1\"}'::jsonb,'c',null,'dddddddd-0000-4000-8000-0000000000d3') ->> 'version_id');"
session "$TMP/a3" "$CREATE" 2 &
sleep 0.5
session "$TMP/b3" "$CREATE" 0 &
wait
ca=$(grep -E '^[0-9a-f-]{36}$' "$TMP/a3"); cb=$(grep -E '^[0-9a-f-]{36}$' "$TMP/b3")
check "3 both creates returned the same first version" "$([ -n "$ca" ] && [ "$ca" = "$cb" ] && echo 1 || echo 0)" "a=$ca b=$cb $(tail -2 "$TMP/b3")"
check "3 exactly one strategy 'Twice' exists" \
  "$("${P[@]}" -c "select count(*) = 1 from public.strategies where user_id='$ALICE' and name='Twice'" | sed 's/t/1/;s/f/0/')"

# 4. A backtest racing an uncommitted confirmation.
DEF_SQL="(select definition from public.strategy_versions where id='$V0')"
session "$TMP/a4" "select public.confirm_strategy_version('$V0', $DEF_SQL, '[]'::jsonb) \\g /dev/null" 2 &
sleep 0.5
RUN="insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status, instrument, timeframe, period_start, period_end) values ('$ALICE','$S','$V0','1.0','running','EURUSD','H1','2025-01-01','2025-06-30');"
session "$TMP/b4" "$RUN" 0
wait
check "4 a backtest during an uncommitted confirmation is refused (55000)" \
  "$(grep -q 'is not confirmed' "$TMP/b4" && echo 1 || echo 0)" "$(tail -2 "$TMP/b4")"
session "$TMP/c4" "$RUN" 0
check "4 after the confirmation commits, the same backtest is accepted" "$(grep -c 'exit=0' "$TMP/c4")" "$(tail -2 "$TMP/c4")"

echo
echo "CONCURRENCY: $pass passed, $failn failed"
[ "$failn" -eq 0 ]
