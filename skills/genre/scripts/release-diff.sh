#!/usr/bin/env bash
# release-diff.sh - the mechanical half of the release-prep playbook: what changed between two refs, per repo.
#
#   release-diff.sh [--sql <file>] <from> <to> [repo...]   repos default to the current one
#   release-diff.sh --selftest
#
# Per repo: the commits (for release notes), the migration files added in <from>..<to> in apply order (file name
# order), migrations edited in place (an environment that already ran them misses the edit), and the diff of config
# templates and examples (new, renamed, removed keys). --sql writes every added migration into one file, repo by repo.
# Refs are read as given; pass origin/<branch> after a fetch for what the remote holds.
# The user asked for "all the SQL in one file" in run after run, built by hand each time (retro 2026-12-06).
set -euo pipefail
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

CONFIG_GLOBS=('*.template' '*.example' '*.sample' '.env*' '*config*.yaml' '*config*.yml' 'etc/*.yaml' 'etc/*.yml' '*.toml')

report(){ # <from> <to> <repo> <sql-file or empty>
  local from=$1 to=$2 repo=$3 sql=$4 added edited
  git -C "$repo" rev-parse -q --verify "$from^{commit}" >/dev/null || { echo "$repo: unknown ref $from" >&2; return 1; }
  git -C "$repo" rev-parse -q --verify "$to^{commit}" >/dev/null || { echo "$repo: unknown ref $to" >&2; return 1; }
  echo "################ $repo  $from..$to"
  echo "== commits (no merges)"
  git -C "$repo" log --no-merges --format='%h %ad %s' --date=short "$from..$to" || true
  added=$(git -C "$repo" diff --name-only --diff-filter=A "$from" "$to" -- '*.sql' | awk -F/ '{print $NF "\t" $0}' | sort | cut -f2)
  edited=$(git -C "$repo" diff --name-only --diff-filter=M "$from" "$to" -- '*.sql')
  echo "== migrations added, apply order"
  if [ -z "$added" ]; then echo "none"; else
    printf '%s\n' "$added"
    if [ -n "$sql" ]; then
      printf '%s\n' "$added" | while read -r f; do
        printf -- '-- ==== %s: %s (%s)\n' "$(basename "$(cd "$repo" && pwd)")" "$f" "$to" >> "$sql"
        git -C "$repo" show "$to:$f" >> "$sql"; printf '\n' >> "$sql"
      done
    fi
  fi
  [ -z "$edited" ] || { echo "== migrations EDITED in place (check each environment already ran the old text)"; printf '%s\n' "$edited"; }
  echo "== config templates and examples (diff)"
  local d; d=$(git -C "$repo" diff -U0 "$from" "$to" -- "${CONFIG_GLOBS[@]}" | grep -E '^(\+\+\+|---|\+|-)' | grep -vE '^(\+\+\+|---) /dev/null' || true)
  if [ -z "$d" ]; then echo "none"; else printf '%s\n' "$d"; fi
  echo
}

selftest(){
  local t; t=$(mktemp -d); trap 'rm -rf "$t"' RETURN
  git -C "$t" init -q r && cd "$t/r"
  mkdir -p migrations etc
  echo "CREATE TABLE a (id int);" > migrations/20260101_a.sql; echo "port: 1" > etc/app.yaml.template
  git add -A && git -c user.email=t@t -c user.name=t commit -qm base && git tag base
  echo "ALTER TABLE a ADD b int;" > migrations/20260103_c.sql; echo "CREATE TABLE z (id int);" > migrations/20260102_b.sql
  echo "-- edited" >> migrations/20260101_a.sql; printf 'port: 1\nsecret: x\n' > etc/app.yaml.template
  git add -A && git -c user.email=t@t -c user.name=t commit -qm "feat: c" && git tag tip
  local out; out=$("$SELF" --sql "$t/all.sql" base tip .)
  echo "$out" | grep -q 'feat: c' || { echo "FAIL commits"; return 1; }
  [ "$(grep -c '^-- ====' "$t/all.sql")" = 2 ] || { echo "FAIL sql count"; return 1; }
  grep -n 'CREATE TABLE z' "$t/all.sql" | grep -q '^2:' || { echo "FAIL apply order"; cat "$t/all.sql"; return 1; }
  echo "$out" | grep -A1 'EDITED' | grep -q 20260101_a.sql || { echo "FAIL edited"; return 1; }
  echo "$out" | grep -q '^+secret: x' || { echo "FAIL config"; return 1; }
  echo "selftest ok"
}

[ "${1:-}" = --selftest ] && { selftest; exit; }
sql=""; [ "${1:-}" = --sql ] && { sql=$2; shift 2; : > "$sql"; }
[ $# -ge 2 ] || { sed -n '4,5p' "$0" | sed 's/^# *//'; exit 1; }
from=$1 to=$2; shift 2; [ $# -gt 0 ] || set -- .
for r in "$@"; do report "$from" "$to" "$r" "$sql"; done
[ -z "$sql" ] || echo "SQL bundle: $sql ($(grep -c '^-- ====' "$sql" || true) files)"
