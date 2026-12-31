#!/usr/bin/env bash
# FortaFlow backup-and-restore gate. Takes one complete, consistent backup of the production
# database, restores it into a separate local stack, proves the copy is the same and works, and
# only then keeps it, encrypted.
#
#   backup-gate.sh --production   asks for the connection string, the password and a passphrase
#   backup-gate.sh --preflight    only looks: right project, connection, permissions, objects. Takes nothing
#   backup-gate.sh --rehearse     the same steps as --production against the local test stack
#
# The source must be at 0000-0024, or at that plus the first migrations of the release (release/order.txt).
#
# Production is only read. Nothing is uploaded. Needs bash, Docker, Node.js (npx), openssl, curl
# and git; macOS, Linux, or Windows with WSL. What it covers and does not: README.md beside it.
#
# Secrets: typed at a hidden prompt, kept in unexported variables, and given only to the single
# `docker exec` or `openssl` process that needs them. Never an argument, a file or a log line.
case "$-" in *x*) set +x; echo "STOP  run this without 'bash -x': tracing would print passwords" >&2; exit 2 ;; esac
set +a -euo pipefail
unset DBPW BKPW AGAIN URL PASTED
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
CLI_VERSION=3.2.0             # the version CI pins
PG_IMAGE_TAG=17.12.0.000
PROJECT=fortaflow-restore; DB=supabase_db_$PROJECT; NET=$PROJECT-local-only
LABEL="label=com.supabase.cli.project=$PROJECT"
export SUPABASE_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1

case "${1:-}:$#" in
  --production:1) MODE=production ;;
  --rehearse:1) MODE=rehearsal ;;
  --preflight:1) MODE=preflight ;;
  *) echo "usage: backup-gate.sh --preflight | --production | --rehearse" >&2; exit 2 ;;
esac

# A file is beside this script in the package, and in its own folder in the repository.
beside() { local f; for f in "$HERE/$1" "$HERE/$2"; do [ -f "$f" ] && { echo "$f"; return; }; done; return 1; }
RELEASE="$(beside target.sh ../release/target.sh)" || { echo "STOP  target.sh is missing" >&2; exit 2; }
. "$RELEASE"; RELEASE="$(dirname "$RELEASE")"

# --- private folders: made here, marked, and the only things this script ever deletes -------------
private() { local d; d="$(cd "$1" && pwd -P)"; d="$(mktemp -d "${d%/}/fortaflow-gate.XXXXXXXX")"; : > "$d/.fortaflow-gate"; echo "$d"; }
made_here() {   # only decides, deletes nothing
  local d="${1:-}"
  [[ "$d" =~ ^(/.*)?/fortaflow-gate\.[A-Za-z0-9]{8}$ && "$d" != *..* ]] && [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] && [ -f "$d/.fortaflow-gate" ]
}
wipe() {
  local d="${1:-}"
  [ -n "$d" ] || return 0
  made_here "$d" || { echo "WARNING: did not delete '$d': it is not a folder this script made" >&2; return 1; }
  rm -rf -- "${d:?}"
}

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BASE="${BACKUP_DIR:-$HOME/fortaflow-backups}"; mkdir -p "$BASE"; BASE="$(cd "$BASE" && pwd -P)"
if git -C "$BASE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "STOP  $BASE is inside a Git repository; choose another BACKUP_DIR" >&2; exit 2; fi
OUT="$BASE/$STAMP-$MODE-$$"; mkdir "$OUT"
E="$OUT/evidence.txt"; W=""; P=""; STARTED=0; KEPT=0
say() { echo "$*" | tee -a "$E"; }
stop() { say "STOP  $*"; say "RESULT: GATE NOT PASSED"; exit 1; }
# Error text can quote a row's values, and a hash can be compared with a guess: show neither.
safe() { sed -E "s/(\"|\\()[^\")]*[@ ][^\")]*(\"|\\))/<hidden>/g; s/(invalid input[^:]*: ).*/\\1<hidden>/; s/^([<>] (rows|role) [^ ]+ ?[0-9]*).*/\\1/" | cut -c1-160 | sed -n '1,12p'; }

left() { docker ps -aq --filter "$LABEL"; docker volume ls -q --filter "$LABEL"; docker network ls -q --filter "name=^$NET\$"; }
teardown() {   # in its own process group, so that pressing Ctrl-C again cannot stop it
  [ "$STARTED" = 1 ] || return 0
  local try
  for try in 1 2 3; do
    set -m
    (cd "$W/stack" && $CLI stop --no-backup; docker network rm "$NET") >/dev/null 2>&1 </dev/null &
    set +m
    wait $! || true
    [ -n "$(left)" ] || { STARTED=0; return 0; }
    sleep 1
  done
  return 1
}
# Runs once however the script ends, and nothing can cut it short: a signal that is already waiting
# either runs all of it, or finds it running and does nothing.
FINISHING=0
finish() {
  local code="$1"
  [ "$FINISHING" = 0 ] || return 0
  FINISHING=1; trap '' INT TERM HUP PIPE; set +e
  exec 1>&3 2>&3; cd /
  unset DBPW BKPW AGAIN URL PASTED
  if ! teardown; then code=1; echo "WARNING: the local copy '$PROJECT' could not be removed. It may hold customer data: remove its containers and volumes in Docker." | tee -a "$E"; fi
  wipe "$W" || code=1; wipe "$P" || code=1
  [ "$KEPT" = 1 ] || [ "$MODE" = preflight ] || echo "Not finished. No backup was kept; what happened is in $E"
  trap - EXIT; exit "$code"
}
exec 3>&1
trap 'finish $?' EXIT; trap 'finish 130' INT; trap 'finish 143' TERM; trap 'finish 129' HUP; trap 'finish 141' PIPE

say "FortaFlow backup gate, $MODE, started $(date -u +%Y-%m-%dT%H:%M:%SZ)"

# --- 1. where from: only this project, only its session pooler, only over verified TLS ------------
if [ $MODE != rehearsal ]; then
  ask_target
  SRC_SSL=verify-full; CLI="npx --yes supabase@$CLI_VERSION"
else
  SRC_USER=postgres SRC_HOST=supabase_db_fortaflow-ai-trader SRC_PORT=5432 SRC_SSL=disable; CLI="${SUPABASE_CLI:-npx --yes supabase@$CLI_VERSION}"
fi

# --- 2. this computer is ready, and Docker is on this computer -------------------------------------
AUDIT="$(beside connection-audit.sql ../connection-audit.sql)" || stop "connection-audit.sql is missing"
CLOSE="$(beside restore-close.sql ../restore-close.sql)" && OPEN="$(beside restore-open.sql ../restore-open.sql)" || stop "restore-close.sql or restore-open.sql is missing"
ORDER="$(release_order "$RELEASE/order.txt")" || stop "order.txt is missing or damaged"
VERSIONS="$(awk '{print $1}' <<<"$ORDER" | paste -sd' ' -)"
while read -r v name up down; do
  f="$(beside "${v}_$name.sql" "../../../supabase/migrations/${v}_$name.sql")" && [ "$(sha "$f")" = "$up" ] || stop "migration $v is missing, or is not the file that was tested"
  f="$(beside "${v}_rollback.sql" "../../../supabase/rollback/${v}_rollback.sql")" && [ "$(sha "$f")" = "$down" ] || stop "the rollback of $v is missing, or is not the file that was tested"
done <<<"$ORDER"
CA="$HERE/supabase-root-2021-ca.crt"; check_certificate "$CA"
for t in docker openssl curl npx; do command -v $t >/dev/null || stop "$t is not installed"; done
where="${DOCKER_HOST:-$(docker context inspect -f '{{.Endpoints.docker.Host}}' 2>/dev/null || true)}"
[[ "$where" =~ ^(unix|npipe):// ]] || stop "Docker is not running on this computer; customer data must not be restored elsewhere"
docker info >/dev/null 2>&1 || stop "Docker is not running"

# What the source is. Reads the answers of preflight.sql, and sets K: how many of the release's migrations it has.
look() {   # $@ runs psql on the source
  local out files ledger
  out="$("$@" -f - < "$RELEASE/preflight.sql")" || stop "could not sign in to the source, or its certificate is not Supabase's"
  sed 's/^/      /' <<<"$out" | tee -a "$E"
  [ "$(grep -cE '^(PASS|STOP|NOTYET|NOTE) ' <<<"$out")" = 25 ] || stop "the preflight is incomplete"
  ! grep -q '^STOP' <<<"$out" || stop "the source is not what it should be"
  ledger="$("$@" -c "select string_agg(version, ' ' order by version) from supabase_migrations.schema_migrations")" || stop "could not read the ledger"
  K="$(applied_count "$ledger" "$VERSIONS")" || stop "expected 0000-0024 plus the first migrations of the release ($VERSIONS); it has $ledger"
  FILES="$(sed -n 's/^NOTE .*does NOT hold: //p' <<<"$out")"; ARMED=0; ! grep -q '^NOTE .*restore gate: armed' <<<"$out" || ARMED=1
  say "Source: $([ $MODE != rehearsal ] && echo "$REF, over TLS verified against Supabase's own certificate" || echo "LOCAL TEST DATA, not production"); $K of $(wc -w <<<"$VERSIONS" | tr -d ' ') release migrations"
  [ "$FILES" = 0 ] || [ $MODE = rehearsal ] || say "STOP  there are $FILES uploaded files. A database backup does not contain them; they need their own copy first"
  if grep -q '^NOTYET' <<<"$out"; then READY=no; else READY=yes; fi
}

if [ $MODE = preflight ]; then
  [ -t 0 ] || stop "type the password yourself; it is not read from a file or pipe"
  IFS= read -rsp "Database password (hidden, not saved): " DBPW; echo; [ -n "$DBPW" ] || stop "no password was entered"
  peek() { PGPASSWORD="$DBPW" docker run --rm -i -v "$CA:/ca.crt:ro" -e PGPASSWORD -e PGUSER="$SRC_USER" -e PGHOST="$SRC_HOST" -e PGPORT="$SRC_PORT" -e PGSSLMODE=verify-full -e PGSSLROOTCERT=/ca.crt -e PGCONNECT_TIMEOUT=20 -e PGOPTIONS='-c default_transaction_read_only=on' --entrypoint psql "${SUPABASE_INTERNAL_IMAGE_REGISTRY:-public.ecr.aws}/supabase/postgres:$PG_IMAGE_TAG" -d postgres -X -q -At -v ON_ERROR_STOP=1 "$@"; }
  look peek
  [ "$FILES" = 0 ] || stop "copy the uploaded files first"
  say "RESULT: PREFLIGHT PASSED. Ready for a backup: yes. Ready for migrations after that: $READY. Nothing was copied or changed"
  exit 0
fi
[ -z "$(left)" ] || stop "something named $PROJECT already exists in Docker; look at it first"
[ "$($CLI --version 2>/dev/null | tail -1)" = "$CLI_VERSION" ] || stop "the Supabase CLI is not $CLI_VERSION"

if [ $MODE = production ]; then
  [ -t 0 ] || stop "type the password and passphrase yourself; they are not read from a file or pipe"
  IFS= read -rsp "Database password (hidden, not saved): " DBPW; echo; [ -n "$DBPW" ] || stop "no password was entered"
  IFS= read -rsp "Choose a passphrase for the backup file (16 or more characters): " BKPW; echo
  [ ${#BKPW} -ge 16 ] || stop "the passphrase is too short"
  IFS= read -rsp "The passphrase again: " AGAIN; echo; [ "$BKPW" = "$AGAIN" ] || stop "the passphrases differ"
  [ "$BKPW" != "$DBPW" ] || stop "use a passphrase that is not the database password"
  unset AGAIN
else
  DBPW=postgres; BKPW="rehearsal-only-$STAMP"
fi

# --- 3. an empty, pinned local stack that only this computer can reach ----------------------------
W="$(private "${TMPDIR:-/tmp}")"; P="$(private "$OUT")"; mkdir "$W/stack"
cd "$W/stack"; $CLI init >/dev/null 2>&1 || stop "the Supabase CLI could not start a project"
sed -i.bak "s/^project_id.*/project_id = \"$PROJECT\"/; s/= 5432\\([0-9]\\)/= 5532\\1/; s/= 8083/= 8093/" supabase/config.toml
grep -q "^project_id = \"$PROJECT\"" supabase/config.toml || stop "could not configure the local stack"
STARTED=1
docker network create -o com.docker.network.bridge.host_binding_ipv4=127.0.0.1 "$NET" >/dev/null || stop "could not make a private network"
$CLI start --network-id "$NET" -x studio,imgproxy,realtime,edge-runtime,logflare,vector,supavisor,mailpit,postgres-meta >"$W/start.log" 2>&1 || stop "the local stack did not start (are ports 55321 and 55322 free?)"
ports="$(docker ps --filter "$LABEL" --format '{{.Ports}}' | tr ',' '\n' | grep -e '->' || true)"
[ -n "$ports" ] && ! grep -vE '^ *127\.0\.0\.1:' <<<"$ports" >/dev/null || stop "the local copy would be reachable from the network"
docker inspect -f '{{.Config.Image}}' $DB | grep -q ":$PG_IMAGE_TAG\$" || stop "unexpected local Postgres image"
say "Local copy: Supabase CLI $CLI_VERSION, Postgres image $PG_IMAGE_TAG, reachable only from this computer"
[ $MODE = production ] || docker network connect "$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' $SRC_HOST)" $DB || stop "the local test stack is not running"
docker cp -q "$HERE/fingerprint.sql" $DB:/tmp/fingerprint.sql; docker cp -q "$CA" $DB:/tmp/ca.crt; docker exec -u 0 $DB chmod 644 /tmp/fingerprint.sql /tmp/ca.crt
src() { PGPASSWORD="$DBPW" docker exec -i -e PGPASSWORD -e PGUSER="$SRC_USER" -e PGHOST="$SRC_HOST" -e PGPORT="$SRC_PORT" -e PGSSLMODE=$SRC_SSL -e PGSSLROOTCERT=/tmp/ca.crt -e PGCONNECT_TIMEOUT=20 $DB "$@"; }
loc() { docker exec -i -e PGPASSWORD=postgres $DB psql -h 127.0.0.1 -U "$1" -d "$2" -X -q -At -v ON_ERROR_STOP=1 "${@:3}"; }

# --- 4. the source is in the expected state (read only) -------------------------------------------
look src psql -d postgres -X -q -At -v ON_ERROR_STOP=1 -c "set default_transaction_read_only = on"
[ "$FILES" = 0 ] || [ $MODE = rehearsal ] || stop "copy the uploaded files first"

# --- 5. one snapshot: the archive and the reference list describe the same instant -----------------
AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
src bash -s 2>"$W/dump.err" <<'IN' || { safe < "$W/dump.err" | tee -a "$E"; stop "the backup failed"; }
set -euo pipefail
umask 077
coproc H { psql -d postgres -X -q -At -v ON_ERROR_STOP=1; }
echo "begin isolation level repeatable read read only; select pg_export_snapshot();" >&"${H[1]}"
read -r -t 60 snap <&"${H[0]}"
[[ "$snap" =~ ^[0-9A-F-]+$ ]]
{ echo "begin isolation level repeatable read read only; set transaction snapshot '$snap';"; cat /tmp/fingerprint.sql; echo "rollback;"; } | psql -d postgres -X -q -At -v ON_ERROR_STOP=1 > /tmp/source.txt
pg_dump -d postgres -Fc --lock-wait-timeout=10000 --snapshot="$snap" -f /tmp/fortaflow.dump
echo "rollback;" >&"${H[1]}"
pg_dumpall --roles-only --no-role-passwords --lock-wait-timeout=10000 --database=postgres -f /tmp/roles.sql
IN
unset DBPW    # the source is not contacted again
docker exec $DB pg_restore -l /tmp/fortaflow.dump > "$W/toc.txt"
docker cp -q $DB:/tmp/source.txt "$W/fingerprint.txt"; as_restored "$W/fingerprint.txt" > "$W/source.txt"; docker cp -q $DB:/tmp/roles.sql "$W/roles.sql"
n() { grep -cE "$1" "$2" || true; }
say "Backup taken $AT: $(docker exec $DB stat -c %s /tmp/fortaflow.dump) bytes, $(n '^[0-9]' "$W/toc.txt") objects"
has() { [ "$(n "$1" "$W/toc.txt")" -ge "${3:-1}" ] || stop "missing from the backup: $2"; say "PASS  in the backup: $2"; }
has ' EVENT TRIGGER - ensure_rls ' 'ensure_rls, which protects new tables'
has ' TRIGGER auth users on_auth_user_created ' 'on_auth_user_created, which gives new people a profile'
for v in readable writable updatable deletable; do [ "$(n " POLICY storage objects journal images are $v by their owner " "$W/toc.txt")" = 1 ] || stop "missing from the backup: the image policy '$v'"; done
say "PASS  in the backup: the 4 Storage policies on journal images"
t="$(n '^rls public\.' "$W/source.txt")"; [ "$t" -gt 0 ] && [ "$(n '^rls public\..* true ' "$W/source.txt")" = "$t" ] && [ "$(n ' ROW SECURITY public ' "$W/toc.txt")" = "$t" ] || stop "row-level security is missing somewhere"
[ "$(n ' POLICY public ' "$W/toc.txt")" = "$(n '^policy public\.' "$W/source.txt")" ] || stop "a policy is missing from the backup"
say "PASS  in the backup: row-level security on all $t public tables, and $(n '^policy public\.' "$W/source.txt") policies"
has ' TABLE DATA auth users ' 'sign-in accounts'; has ' TABLE DATA storage buckets ' 'Storage bucket settings'
while read -r _ role _; do grep -qE "^CREATE ROLE \"?$role\"?;" "$W/roles.sql" || stop "a role is missing from the backup"; done < <(grep '^role ' "$W/source.txt")
say "PASS  in the backup: all $(n '^role ' "$W/source.txt") roles, without their passwords"
say "Rows at that instant (tables with any):"; awk '$1=="rows" && $3>0 {print "      " $2 " " $3}' "$W/source.txt" | tee -a "$E"

# --- 6. proof A: the whole archive into an empty database, compared line by line ------------------
sed -n 's/^CREATE ROLE \(.*\);$/\1/p' "$W/roles.sql" > "$W/roles.txt"
while IFS= read -r r; do
  [[ "$r" =~ ^\"?[A-Za-z0-9_.-]+\"?$ ]] || stop "a role has an unexpected name"
  loc supabase_admin postgres -c "do \$\$ begin if to_regrole('$r') is null then create role $r; end if; end \$\$" </dev/null
done < "$W/roles.txt"
restore() { docker exec -e PGPASSWORD=postgres "${@:2}" $DB pg_restore -h 127.0.0.1 -U supabase_admin -d "$1" ${LIST:-} /tmp/fortaflow.dump; }
list() { docker exec -e PGPASSWORD=postgres $DB psql -h 127.0.0.1 -U supabase_admin -d "$1" -X -q -At -v ON_ERROR_STOP=1 -f /tmp/fingerprint.sql > "$2"; }
docker exec -e PGPASSWORD=postgres $DB createdb -h 127.0.0.1 -U supabase_admin -T template0 gate_archive
restore gate_archive 2> "$W/a.err" || true
# A superuser may not create ensure_rls, because its function belongs to `postgres`; its owner does
# so on the next line, and the comparison fails if it is not then the same. Nothing else may fail.
grep '^pg_restore: error' "$W/a.err" | grep -vE 'Superuser owned event trigger must execute a superuser owned function|event trigger "ensure_rls" does not exist' > "$W/a.bad" || true
[ ! -s "$W/a.bad" ] || { safe < "$W/a.bad" | tee -a "$E"; stop "the archive restored with errors"; }
RLS="create event trigger ensure_rls on ddl_command_end when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') execute function public.rls_auto_enable()"
loc postgres gate_archive -c "$RLS"
list gate_archive "$W/archive.txt"
# The one known exception: who may use Supabase's own GraphQL schemas. It holds only while they hold
# no tables. Roles belong to the server, not to one database; section 7 compares those that matter.
[ "$(n '^(rls|column) graphql(_public)?\.' "$W/source.txt")" = 0 ] || stop "the GraphQL schemas are not empty, so the known exception does not apply"
known='^schema (graphql|graphql_public) |^role '
diff <(grep -vE "$known" "$W/source.txt") <(grep -vE "$known" "$W/archive.txt") > "$W/a.diff" || { grep '^[<>]' "$W/a.diff" | safe | tee -a "$E"; stop "the restored archive differs from the source"; }
say "PASS  archive restored into an empty database: identical, $(n '^rows ' "$W/source.txt") tables by content and $(grep -vE "$known" "$W/source.txt" | grep -vc '^rows ') definitions and permissions"
say "NOTE  known exception, not compared: permissions on Supabase's own empty schemas graphql and graphql_public"

# Our own triggers on Storage's tables (0032 adds one). Storage's own are in the local stack already.
ours_on_storage="$(loc supabase_admin gate_archive -c "select coalesce(string_agg(t.tgname, '|'), 'none') from pg_trigger t join pg_proc p on p.oid = t.tgfoid where t.tgrelid::regclass::text like 'storage.%' and p.pronamespace = 'public'::regnamespace")"
[[ "$ours_on_storage" =~ ^[a-z_|]+$ ]] || stop "a trigger on Storage has an unexpected name"
# Done with. The gate would rightly report it below as one more copy of everybody.
docker exec -e PGPASSWORD=postgres $DB dropdb -h 127.0.0.1 -U supabase_admin gate_archive

# --- 7. proof B: a working copy behind real Auth, API and Storage ---------------------------------
platform='auth|storage|vault|extensions|graphql|graphql_public|pgbouncer|realtime|public'
ours="$(awk -v p="^($platform)\$" '$1=="schema" && $2 !~ p {print $2}' "$W/source.txt" | paste -sd'|' -)"
full="$(awk '$1=="rows" && $3>0 && $2 ~ /^(auth|storage|vault)\./ && $2 !~ /migrations$/ {sub(/\./," ",$2); print $2}' "$W/source.txt" | paste -sd'|' -)"
awk -v o="$ours" -v f="$full" -v s="$ours_on_storage" '
  /^;/ {next}
  { line=$0; sub(/^[0-9]+; [0-9]+ [0-9]+ /,"",line) }
  line ~ "^SCHEMA - (" o ") " || line ~ "^ACL - SCHEMA (public|" o ") " {print; next}
  line ~ "^(TABLE DATA|SEQUENCE SET) (auth|storage|vault) " { if (line ~ "^TABLE DATA (" f ") " || line ~ "^SEQUENCE SET auth ") print; next }
  line ~ "^TRIGGER storage [a-z_]+ (" s ") " {print; next}
  line ~ "^TRIGGER auth " || line ~ "^POLICY (auth|storage) " {print; next}
  line ~ "^[A-Z ]+ (public|" o ") " && line !~ "^(SCHEMA|EVENT TRIGGER|EXTENSION)" {print}
' "$W/toc.txt" > "$W/list.txt"
docker cp -q "$W/list.txt" $DB:/tmp/list.txt
# A new Supabase project gives anon and authenticated access to everything created in `public`, and a
# backup does not take that back: functions would be open to more people than in production. Clear
# those automatic grants first; the archive then sets production's own.
loc supabase_admin postgres <<'SQL'
do $$ declare d record; begin
  for d in select a.defaclrole::regrole r, case a.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' end o,
                  (select string_agg(distinct case x.grantee when 0 then 'public' else x.grantee::regrole::text end, ', ') from pg_catalog.aclexplode(a.defaclacl) x) g
           from pg_catalog.pg_default_acl a where a.defaclnamespace = 'public'::regnamespace loop
    execute format('alter default privileges for role %s in schema public revoke all on %s from %s', d.r, d.o, d.g);
  end loop;
end $$;
SQL
# Replica mode: the stack's own Auth and Storage tables already have their foreign keys, and rows
# arrive table by table. Keys the archive adds are still checked when they are added.
LIST="--exit-on-error --single-transaction -L /tmp/list.txt" restore postgres -e PGOPTIONS='-c session_replication_role=replica' 2> "$W/b.err" || { grep error "$W/b.err" | safe | tee -a "$E"; stop "the working copy did not restore"; }
loc postgres postgres -c "$RLS"; loc postgres postgres -c "notify pgrst, 'reload schema'"
# Which function the API asks before each request belongs to a role, so it is not in the archive but in roles.sql.
if [ $ARMED = 1 ]; then
  grep -qE "^ALTER ROLE authenticator SET \"?pgrst.db_pre_request\"? TO 'public.request_gate';" "$W/roles.sql" || stop "missing from the backup: the setting that makes a restored copy close itself"
  loc postgres postgres -c "alter role authenticator set pgrst.db_pre_request = 'public.request_gate'" -c "notify pgrst, 'reload config'"
fi
list postgres "$W/copy.txt"
same() { grep -E "$1" "$W/source.txt" > "$W/x" || stop "nothing to compare: $2"; grep -E "$1" "$W/copy.txt" > "$W/y" || true; diff "$W/x" "$W/y" > "$W/b.diff" || { grep '^[<>]' "$W/b.diff" | safe | tee -a "$E"; stop "the working copy differs: $2"; }; say "PASS  working copy identical: $2 ($(wc -l < "$W/x" | tr -d ' '))"; }
same "^rows (public|vault|supabase_migrations${ours:+|$ours})\.|^rows auth\.(users|identities|sessions|refresh_tokens|mfa_factors) |^rows storage\.(buckets|objects) " "tables by content"
same "^(rls|policy|trigger|constraint|index|column|view|type|sequence) (public|supabase_migrations${ours:+|$ours})\.|^policy (auth|storage)\.|^trigger auth\.|^trigger storage\.[a-z_]+ ($ours_on_storage) |^eventtrigger ensure_rls " "tables, policies, triggers and types"
same "^(function|grant|columngrant) (public|supabase_migrations${ours:+|$ours})\.|^schema (public|supabase_migrations${ours:+|$ours}) |^default-grant public " "functions and every permission, none wider"
same "^role (anon|authenticated|service_role|authenticator) " "the 4 roles the app's API uses, with their limits and memberships"
loc supabase_admin postgres < "$HERE/behaviour.sql" 2>"$W/beh.err" | tee -a "$E" || { grep ERROR "$W/beh.err" | safe | tee -a "$E"; stop "the copy does not protect its data"; }

# --- 8. the copy through its real API: two new test people ----------------------------------------
$CLI status -o env > "$W/status.env" 2>/dev/null || stop "the local stack is not answering"
value() { sed -n "s/^$1=\"\\{0,1\\}\\([^\"]*\\)\"\\{0,1\\}\$/\\1/p" "$W/status.env"; }
API="$(value API_URL)"; ANON="$(value ANON_KEY)"
[[ "$API" =~ ^http://127\.0\.0\.1:55321$ ]] && [ -n "$ANON" ] || stop "unexpected local API address"
curlq() { curl --noproxy '*' -s --max-time 20 -H "apikey: $ANON" "$@"; }
code() { curlq -o /dev/null -w '%{http_code}' "$@"; }
for i in $(seq 1 30); do [ "$(code "$API/rest/v1/profiles?select=id&limit=1" || true)" != 503 ] && break; sleep 1; done
[ $ARMED = 0 ] || {
  # Closed before anybody did anything: the backup knows that this is another database.
  [ "$(loc postgres postgres -c "select public.database_gate_state()")" = closed ] || stop "the copy of an armed database did not close itself"
  for i in $(seq 1 30); do [ "$(code "$API/rest/v1/profiles?select=id&limit=1" || true)" = 503 ] && break; [ $i != 30 ] || stop "the closed copy still answers the API"; sleep 1; done
  c="$(code "$API/auth/v1/signup" -H 'content-type: application/json' -d '{"email":"gate-early@example.test","password":"local-gate-early-only"}')"
  [[ "$c" = 5* || "$c" = 4* ]] || stop "somebody can sign up on the closed copy ($c)"
  say "PASS  the copy closed itself: no answer from the API and no sign-up"
  # Opened for the checks below, on this throwaway copy only. A real restore is opened after a replay of the deletions.
  loc postgres postgres < "$CLOSE" >/dev/null 2>"$W/gate.err" && { echo "set fortaflow.no_deletions_ever = 'on';"; cat "$OPEN"; } | loc postgres postgres >/dev/null 2>>"$W/gate.err" ||
    { grep ERROR "$W/gate.err" | safe | tee -a "$E"; stop "the copy could not be opened for the checks. It may hold people on record as deleted"; }
  for i in $(seq 1 30); do [ "$(code "$API/rest/v1/profiles?select=id&limit=1" || true)" = 200 ] && break; sleep 1; done
  # Closing ended the connections of Auth and Storage; each finds that out on its next calls. Wait for 15 good answers in a row.
  good=0
  for i in $(seq 1 120); do
    a="$(code "$API/auth/v1/token?grant_type=password" -H 'content-type: application/json' -d '{"email":"nobody@example.test","password":"nobody-at-all"}')"
    b="$(code "$API/storage/v1/object/list/journal-images" -H "authorization: Bearer $ANON" -H 'content-type: application/json' -d '{"prefix":""}')"
    if [ "$a" = 400 ] && [ "$b" = 200 ]; then good=$((good + 1)); else good=0; sleep 0.2; fi
    [ $good -lt 15 ] || break
  done
  [ $good = 15 ] || stop "Auth or Storage does not come back after the copy was opened"
}
person() { curlq "$API/auth/v1/signup" -H 'content-type: application/json' -d "{\"email\":\"gate-$1@example.test\",\"password\":\"local-gate-$1-only\"}"; }
token() { sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p' | head -1; }
r="$(person a)"; TA="$(token <<<"$r")"; IA="$(sed -n 's/.*"user":{"id":"\([^"]*\)".*/\1/p' <<<"$r")"; r="$(person b)"; TB="$(token <<<"$r")"
[ -n "$TA" ] && [ -n "$TB" ] && [ -n "$IA" ] || stop "sign-up does not work on the copy"
get() { curlq "$API/rest/v1/$2" -H "authorization: Bearer $1"; }
[ "$(get "$TA" 'profiles?select=id')" = "[{\"id\":\"$IA\"}]" ] || stop "sign-up made no profile, or shows too much"
say "PASS  API: a new sign-up gets a profile, and sees only that one"
trade="{\"user_id\":\"$IA\",\"instrument\":\"EURUSD\",\"traded_at\":\"2026-01-05T10:00:00Z\",\"direction\":\"long\",\"entry_price\":1.1,\"exit_price\":1.2,\"outcome\":\"win\",\"session\":\"London\"}"
c="$(code -X POST "$API/rest/v1/journal_entries" -H "authorization: Bearer $TA" -H 'content-type: application/json' -d "$trade")"; [ "$c" = 201 ] || stop "a trade could not be saved through the API ($c)"
[ "$(get "$TB" 'journal_entries?select=id')" = "[]" ] && [ "$(get "$TA" 'journal_entries?select=instrument')" = '[{"instrument":"EURUSD"}]' ] || stop "journal isolation failed"
say "PASS  API: a saved trade is visible to its owner and not to another person"
printf '\x89PNG\r\n\x1a\ngate' > "$W/a.png"; O="$API/storage/v1/object"
up() { code -X POST "$O/journal-images/$IA/$2" -H "authorization: Bearer $1" -H 'content-type: image/png' --data-binary @"$W/a.png"; }
[ "$(up "$TA" a.png)" = 200 ] || stop "an image could not be uploaded"
curlq "$O/authenticated/journal-images/$IA/a.png" -H "authorization: Bearer $TA" | cmp -s - "$W/a.png" || stop "the image came back different"
[[ "$(up "$TB" b.png)" = 4* && "$(code "$O/authenticated/journal-images/$IA/a.png" -H "authorization: Bearer $TB")" = 4* && "$(code "$O/public/journal-images/$IA/a.png")" = 4* ]] || stop "another person can reach an image"
say "PASS  Storage: the owner uploads and reads back an image; another person and the public are refused"

# --- 9. the rest of the release on this throwaway copy, never on the source: forwards, back, forwards ----
audit() {
  loc supabase_admin postgres < "$AUDIT" > "$W/audit.txt" || stop "the audit did not run"
  [ "$(n '^problem\|' "$W/audit.txt")" = 23 ] || stop "the audit is incomplete"
  grep '^problem|' "$W/audit.txt" | grep -v '|0$' | tee -a "$E" | grep . && stop "the audit found problems $1"
  say "PASS  audit $1: all 23 problem counts are 0"
}
audit "before the release's migrations"
PENDING="$(tail -n +$((K + 1)) <<<"$ORDER")"
step() {   # up|down version name
  local f row
  if [ "$1" = up ]; then f="$(beside "$2_$3.sql" "../../../supabase/migrations/$2_$3.sql")"; row="insert into supabase_migrations.schema_migrations (version, name) values ('$2', '$3')"
  else f="$(beside "$2_rollback.sql" "../../../supabase/rollback/$2_rollback.sql")"; row="delete from supabase_migrations.schema_migrations where version = '$2'"; fi
  docker cp -q "$f" $DB:/tmp/step.sql; docker exec -u 0 $DB chmod 644 /tmp/step.sql
  loc postgres postgres --single-transaction -c "set local lock_timeout = '5s'" -f /tmp/step.sql -c "$row" </dev/null >/dev/null 2>"$W/step.err" ||
    { grep ERROR "$W/step.err" | safe | tee -a "$E"; stop "$2 does not go $1 on the copy"; }
}
if [ -n "$PENDING" ]; then
  list postgres "$W/before.txt"
  while read -r v name _; do step up "$v" "$name"; done <<<"$PENDING"
  audit "after $(wc -l <<<"$PENDING" | tr -d ' ') pending migrations on the local copy"
  while read -r v name _; do step down "$v" "$name"; done < <(tail -r <<<"$PENDING" 2>/dev/null || tac <<<"$PENDING")
  list postgres "$W/after.txt"
  diff "$W/before.txt" "$W/after.txt" > "$W/r.diff" || { grep '^[<>]' "$W/r.diff" | safe | tee -a "$E"; stop "rolling the migrations back does not give the same database"; }
  while read -r v name _; do step up "$v" "$name"; done <<<"$PENDING"
  say "PASS  on the copy, $(awk '{print $1}' <<<"$PENDING" | paste -sd' ' -) apply in that order, roll back to an identical database, and apply again"
else
  say "NOTE  the source already has the whole release; no migration to rehearse"
fi

# --- 10. encrypt, open again, compare --------------------------------------------------------------
docker cp -q $DB:/tmp/fortaflow.dump "$W/fortaflow.dump"
(cd "$W" && tar cf bundle.tar fortaflow.dump roles.sql fingerprint.txt)
aes() { BKP="$BKPW" openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -pass env:BKP "$@"; }
aes -salt -in "$W/bundle.tar" -out "$P/backup.enc" || stop "encryption failed"
mkdir "$W/check"; aes -d -in "$P/backup.enc" -out "$W/check.tar" && tar xf "$W/check.tar" -C "$W/check" || stop "the encrypted file does not open"
for f in fortaflow.dump roles.sql fingerprint.txt; do cmp -s "$W/check/$f" "$W/$f" || stop "the encrypted file does not hold the same $f"; done
docker cp -q "$W/check/fortaflow.dump" $DB:/tmp/check.dump; docker exec $DB pg_restore -l /tmp/check.dump | grep '^[0-9]' | cmp -s - <(grep '^[0-9]' "$W/toc.txt") || stop "the decrypted archive cannot be read"
if (BKPW="not-$BKPW"; aes -d -in "$P/backup.enc" -out "$W/wrong.tar" && cmp -s "$W/wrong.tar" "$W/bundle.tar") 2>/dev/null; then stop "the file opens with a wrong passphrase"; fi
unset BKPW
say "PASS  encrypted; opens again to the same files, and not with another passphrase"

# --- 11. remove every unencrypted copy, and only then keep the encrypted one -----------------------
SIZE="$(wc -c < "$P/backup.enc" | tr -d ' ')"; SUM="$(sha "$P/backup.enc")"; F="$OUT/fortaflow-$STAMP.tar.enc"
teardown || stop "the local copy could not be removed"
cd /; wipe "$W" || stop "the unencrypted working folder could not be removed"; W=""
say "PASS  the local copy and every unencrypted file are removed"
[ ! -e "$F" ] && mv "$P/backup.enc" "$F" || stop "the encrypted file could not be saved"; KEPT=1
say "File: $(basename "$F"), $SIZE bytes, SHA-256 $SUM"
say "Not in it: uploaded files ($FILES at the time), Auth and email settings, Edge Functions and their secrets, API keys, Vercel settings, role passwords"
if [ $MODE = production ]; then
  say "RESULT: RESTORED AND VERIFIED ON THIS COMPUTER. The release gate still needs the off-computer copy, a named keeper and approval (production-release.md, gate 1)"
else
  say "RESULT: REHEARSAL PASSED. Test data; this is not a production backup"
fi
echo; echo "Encrypted file: $F"; echo "Evidence, safe to share: $E"
[ $MODE = rehearsal ] || echo "Now copy the encrypted file off this computer and keep the passphrase somewhere else."
