# Sourced by migrate.sh and backup-gate.sh: where production is, and nothing else counts as it.
REF=mviixxdgkwjbkqnsozkr      # Flux-web3's Project
REGION=eu-west-1
CA_SHA256=807025AD50D4ED219D2C9C7D299C004F824EB00CF7F65AFEF607D07B72E6CAFA   # Supabase Root 2021 CA
BASE_VERSIONS="$(seq -f '%04g' 0 24 | paste -sd' ' -)"   # production before this release

# Reads the connection string and sets SRC_USER, SRC_HOST, SRC_PORT. Only this project, only its session pooler.
ask_target() {
  local url pasted
  echo "In the Supabase dashboard open the project, choose Connect, then 'Session pooler', and paste"
  IFS= read -rp "the connection string exactly as shown, WITHOUT your password: " url || stop "nothing was entered"
  [[ "$url" =~ ^postgres(ql)?://([^:@/]+)(:([^@]*))?@([^:/@]+):([0-9]+)/postgres$ ]] || stop "that is not the session pooler connection string"
  SRC_USER="${BASH_REMATCH[2]}"; pasted="${BASH_REMATCH[4]}"; SRC_HOST="${BASH_REMATCH[5]}"; SRC_PORT="${BASH_REMATCH[6]}"
  [[ -z "$pasted" || "$pasted" = "[YOUR-PASSWORD]" ]] || stop "leave the password out of the connection string"
  [ "$SRC_USER" = "postgres.$REF" ] || stop "that is a different project or user"
  [[ "$SRC_HOST" =~ ^aws-[0-9]+-$REGION\.pooler\.supabase\.com$ ]] || stop "that host is not this project's pooler"
  [ "$SRC_PORT" = 5432 ] || stop "use the SESSION pooler (port 5432)"
}

check_certificate() {
  [ "$(openssl x509 -in "$1" -noout -fingerprint -sha256 2>/dev/null | sed 's/.*=//; s/://g')" = "$CA_SHA256" ] || stop "Supabase's certificate beside this script is missing or changed"
}

sha() { openssl dgst -sha256 "$1" | sed 's/.*= *//'; }

# order.txt without its comments. A line that does not fit stops everything.
release_order() {
  local v n m r
  while read -r v n m r; do
    [[ "$v" =~ ^00[0-9]{2}$ && "$n" =~ ^[a-z0-9_]+$ && "$m" =~ ^[0-9a-f]{64}$ && "$r" =~ ^[0-9a-f]{64}$ ]] || return 1
    echo "$v $n $m $r"
  done < <(grep -v '^#' "$1")
}

# How many of the release's migrations a database has. $1 its versions, one space between, sorted; $2 the order's
# versions. Fails unless it is the baseline plus the FIRST n of the order, whatever was applied.
applied_count() {
  local want n=0 v
  want="$BASE_VERSIONS"
  [ "$1" = "$want" ] && { echo 0; return; }
  for v in $2; do
    n=$((n + 1)); want="$(tr ' ' '\n' <<<"$want $v" | sort | paste -sd' ' -)"
    [ "$1" = "$want" ] && { echo $n; return; }
  done
  return 1
}

# Two of 0034's triggers come back from any dump with other brackets, "(a or b) or c" as "a or b or c", so their hash
# differs and nothing else does. Exactly these two pairs are accepted; any other difference still counts.
as_restored() {
  sed -e '/^trigger auth\.identities note_identity_change O /s/b21d9c370949688ae1aaf341c46b580f$/f4950fb35f3b5a5321d8ae981d10158b/' \
      -e '/^trigger auth\.mfa_factors note_factor_change O /s/99efb6e88a1088a2709019efe1ecd0a7$/daf1a8654f64b596edb6eeab3868ac38/' "$@"
}
