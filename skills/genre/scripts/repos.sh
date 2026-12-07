#!/usr/bin/env bash
# repos.sh - one branch operation across a project's repos, in throwaway worktrees, so no checkout is switched
# and no worktree is left holding a branch.
#
#   repos.sh merge [--push] <src> <dst> [repo...]   merge <src> into <dst> in each repo
#   repos.sh --selftest
#
# Repos: the ones named, else the current repo, else every child git repo of the current (project) folder.
# Each side is read as origin/<name> after a fetch, or the local branch when it is ahead (unpushed commits) or only local.
# The merge runs detached in <project>/.worktrees/<repo>/merge-<dst>-<pid>, removed afterwards. Then the local <dst>
# moves to the result (fast-forward, in the worktree that has it checked out when that one is clean), and with --push
# origin/<dst> too. A conflict aborts that repo's merge and lists the files; the other repos still run.
# Hung asked "merge X vào Y cả 2 repo rồi push" about ten times in two weeks; agents rebuilt the loop each time and once
# left the branch in a worktree he could not check out (retro 2026-12-06).
set -euo pipefail
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

side(){ # <repo> <branch>: the ref to read for <branch>, or nothing
  local r=$1 b=$2 l="refs/heads/$2" o="refs/remotes/origin/$2"
  if git -C "$r" rev-parse -q --verify "$o" >/dev/null; then
    if git -C "$r" rev-parse -q --verify "$l" >/dev/null && [ "$(git -C "$r" rev-parse "$l")" != "$(git -C "$r" rev-parse "$o")" ]; then
      if git -C "$r" merge-base --is-ancestor "$o" "$l"; then echo "$b"; return; fi  # local is ahead
      git -C "$r" merge-base --is-ancestor "$l" "$o" || { echo "DIVERGED"; return; }
    fi
    echo "origin/$b"
  elif git -C "$r" rev-parse -q --verify "$l" >/dev/null; then echo "$b"; fi
}

merge_one(){ # <repo> <src> <dst> <push 0|1> <dir for its throwaway worktree>
  local r=$1 src=$2 dst=$3 push=$4 root=$5 s d wt base sha holder name
  name=$(basename "$(cd "$r" && pwd)")
  git -C "$r" fetch -q origin 2>/dev/null || echo "$name: fetch failed, using what is on disk"
  s=$(side "$r" "$src"); d=$(side "$r" "$dst")
  [ -n "$s" ] && [ "$s" != DIVERGED ] || { echo "$name: SKIP, $src is ${s:-missing}"; return 1; }
  [ -n "$d" ] && [ "$d" != DIVERGED ] || { echo "$name: SKIP, $dst is ${d:-missing} (local and origin diverged: settle it first)"; return 1; }
  base=$(git -C "$r" rev-parse "$d")
  if git -C "$r" merge-base --is-ancestor "$s" "$base"; then echo "$name: already up to date ($dst has $s)"; sha=$base
  else
    wt="$root/merge-${dst//\//-}-$$"; mkdir -p "$root"
    git -C "$r" worktree add -q --detach "$wt" "$base"
    if git -C "$wt" merge -q --no-edit -m "Merge $src into $dst" "$s" >/dev/null 2>&1; then
      sha=$(git -C "$wt" rev-parse HEAD); echo "$name: merged $s into $d -> $(git -C "$wt" log -1 --format=%h)"
    else
      echo "$name: CONFLICT merging $s into $d:"; git -C "$wt" diff --name-only --diff-filter=U | sed 's/^/  /'
      git -C "$wt" merge --abort 2>/dev/null || true
    fi
    git -C "$r" worktree remove --force "$wt"
    [ -n "${sha:-}" ] || return 1
  fi
  # Move local <dst>: in the worktree that has it checked out (only when clean), else the ref itself.
  holder=$(git -C "$r" worktree list --porcelain | awk -v b="branch refs/heads/$dst" '/^worktree /{w=substr($0,10)} $0==b{print w}')
  if ! git -C "$r" rev-parse -q --verify "refs/heads/$dst" >/dev/null; then :
  elif [ -n "$holder" ]; then
    if [ -z "$(git -C "$holder" status --porcelain --untracked-files=no)" ]; then git -C "$holder" merge -q --ff-only "$sha" && echo "$name: $dst fast-forwarded in $holder"
    else echo "$name: $dst is checked out with uncommitted edits in $holder; left it, result is $sha"; fi
  else git -C "$r" update-ref "refs/heads/$dst" "$sha" && echo "$name: local $dst -> $(git -C "$r" rev-parse --short "$sha")"; fi
  if [ "$push" = 1 ]; then git -C "$r" push -q origin "$sha:refs/heads/$dst" && echo "$name: pushed origin/$dst"; fi
}

cmd_merge(){
  local push=0; [ "${1:-}" = --push ] && { push=1; shift; }
  [ $# -ge 2 ] || { sed -n '5,6p' "$SELF" | sed 's/^# *//'; return 1; }
  local src=$1 dst=$2 root top bad=0 r; shift 2
  if [ $# -gt 0 ]; then root="$PWD/.worktrees"
  elif top=$(git rev-parse --show-toplevel 2>/dev/null); then set -- "$top"; root="$top/.worktrees"
  else for r in */; do [ -e "$r/.git" ] && set -- "$@" "${r%/}"; done; root="$PWD/.worktrees"; fi
  [ $# -gt 0 ] || { echo "no git repo here" >&2; return 1; }
  # A single-repo project keeps worktrees at <repo>/.worktrees/<name>, a multi-repo one at <project>/.worktrees/<repo>/<name>.
  for r in "$@"; do
    if [ "$root" = "${top:-}/.worktrees" ]; then merge_one "$r" "$src" "$dst" "$push" "$root" || bad=1
    else merge_one "$r" "$src" "$dst" "$push" "$root/$(basename "$(cd "$r" && pwd)")" || bad=1; fi
  done
  return "$bad"
}

selftest(){
  local t; t=$(mktemp -d); trap 'rm -rf "$t"' RETURN
  export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  git init -q --bare "$t/origin.git"; mkdir "$t/proj"; git clone -q "$t/origin.git" "$t/proj/a" 2>/dev/null
  cd "$t/proj/a"; echo base > f; git add f; git commit -qm base; git branch -M main; git push -q origin main
  git branch dev; git push -q origin dev
  git checkout -q -b hot; echo hot > g; git add g; git commit -qm hot; git push -q origin hot; git checkout -q main
  git clone -q "$t/origin.git" "$t/proj/b" 2>/dev/null; (cd "$t/proj/b" && git checkout -q dev 2>/dev/null)
  cd "$t/proj"
  "$SELF" merge --push hot dev >/dev/null
  [ "$(git -C a show origin/dev:g 2>/dev/null)" = hot ] || { echo "FAIL a not merged"; return 1; }
  [ "$(cat b/g 2>/dev/null)" = hot ] || { echo "FAIL b dev not fast-forwarded in its checkout"; return 1; }
  [ -z "$(git -C a worktree list | sed 1d)" ] || { echo "FAIL worktree left"; return 1; }
  git -C a checkout -q dev; echo x > a/f; git -C a commit -qam x; git -C a checkout -q -b c2 origin/hot; echo y > a/f; git -C a commit -qam y
  git -C a checkout -q main
  out=$("$SELF" merge c2 dev a || true)
  echo "$out" | grep -q 'CONFLICT' && echo "$out" | grep -q '  f' || { echo "FAIL conflict not reported: $out"; return 1; }
  [ -z "$(git -C a worktree list | sed 1d)" ] || { echo "FAIL worktree left after conflict"; return 1; }
  cd a; out=$("$SELF" merge hot main)  # single repo: run from inside it
  echo "$out" | grep -q 'merged origin/hot into origin/main' || { echo "FAIL single repo: $out"; return 1; }
  [ "$(git show main:g)" = hot ] && [ ! -e .worktrees/../merge-main-$$ ] || { echo "FAIL single repo result"; return 1; }
  echo "selftest ok"
}

case "${1:-}" in
  merge) shift; cmd_merge "$@" ;;
  --selftest) selftest ;;
  *) sed -n '5,6p' "$SELF" | sed 's/^# *//'; exit 1 ;;
esac
