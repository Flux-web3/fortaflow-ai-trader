#!/usr/bin/env bash
# Puts the backup gate and everything it needs in one folder, for a trusted computer without the repository.
#
#   package.sh <new folder>
#
# Only from a commit, so that the folder can be made again and compared. SHA256SUMS names the commit.
# Check a folder before using it:   cd <folder> && sha256sum -c SHA256SUMS     (macOS: shasum -a 256 -c SHA256SUMS)
# A package made before this script existed (one had no README, one stopped at 0024 only) is out of date: do not use it.
set -euo pipefail
export LC_ALL=C   # the same order of files on every computer
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"; ROOT="$(cd "$HERE/../../.." && pwd -P)"
stop() { echo "STOP  $*" >&2; exit 1; }
. "$HERE/target.sh"
[ $# = 1 ] || { sed -n '4p' "${BASH_SOURCE[0]}" >&2; exit 2; }
[ ! -e "$1" ] || stop "$1 already exists"
FILES="scripts/ops/backup-gate/backup-gate.sh scripts/ops/backup-gate/README.md scripts/ops/backup-gate/fingerprint.sql
scripts/ops/backup-gate/behaviour.sql scripts/ops/backup-gate/supabase-root-2021-ca.crt scripts/ops/connection-audit.sql
scripts/ops/restore-close.sql scripts/ops/restore-open.sql scripts/ops/release/target.sh scripts/ops/release/order.txt
scripts/ops/release/preflight.sql"
while read -r v name _; do FILES+=" supabase/migrations/${v}_$name.sql supabase/rollback/${v}_rollback.sql"; done < <(release_order "$HERE/order.txt")
cd "$ROOT"
[ -z "$(git status --porcelain -- $FILES)" ] || stop "these files are not committed: $(git status --porcelain -- $FILES | awk '{print $2}' | paste -sd' ' -)"
mkdir -p "$1"; OUT="$(cd "$1" && pwd -P)"
for f in $FILES; do cp "$f" "$OUT/"; done
chmod +x "$OUT/backup-gate.sh"
cd "$OUT"; for f in *; do echo "$(sha "$f")  $f"; done > ../.sums.$$; mv ../.sums.$$ SHA256SUMS
echo "Package of commit $(git -C "$ROOT" rev-parse HEAD): $(wc -l < SHA256SUMS | tr -d ' ') files in $OUT"
echo "SHA-256 of SHA256SUMS: $(sha SHA256SUMS)"
