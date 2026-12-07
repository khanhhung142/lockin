#!/usr/bin/env bash
# grind.sh - mechanical state ops for the `grind` skill, so the orchestrator
# agent spends no tokens computing progress or the frontier.
# Assumes /to-tickets local format: files .scratch/<feature>/issues/NN-*.md with
# a "**Status:** <x>" line and a "**Blocked by:** ..." line (numbers or "None").
# A ticket is "done" when its Status line contains the word done.
#
# usage:
#   grind.sh status   <feature-dir>          progress table + summary + frontier
#   grind.sh frontier <feature-dir>          ready ticket numbers (blockers all done), one per line
#   grind.sh set      <ticket-file> <status> stamp the Status line (done refuses an open "- [ ]" box or a ticked one without Proof)
#   grind.sh tick     <ticket-file> <n> <proof> tick acceptance box n (1-based, file order) and put "  Proof: <proof>" under it
#   grind.sh tick     <ticket-file> --from-evidence  tick each row "<n>\t<proof>" of evidence/<NN>/acceptance.tsv (the
#                                            implementer writes it); a box already ticked keeps its proof
#   grind.sh recheck  [--fresh] <ticket-file> <dir> [<cmd>...]  rerun the implementer's commands in <dir> (the integration
#                                            worktree, after the merge); appends to evidence/<NN>/recheck.log, ends "recheck: pass|fail";
#                                            with no <cmd>, the lines of evidence/<NN>/tests.sh (blank and # lines skipped);
#                                            skips journeys.sh commands (journeys run once, at the final gates' last step)
#   grind.sh new      <feature-dir> <slug>   file a ticket at the next free number, atomically (another session may file
#                                            in the same dir at once); prints the new file's path
#   grind.sh reviewed <feature-dir> "<## Wave heading>" <report|"skip: why">  record a wave's review on the ledger
#                                            outside the feature dir; set done refuses while a wave before the newest has none
#   grind.sh evidence <feature-dir> <dest> <file>...  copy wave-review evidence into <feature-dir>/evidence/<dest>/,
#                                            the hidden review's paths cut from text files; prints each path to cite
#   grind.sh repos    <feature-dir>          repos the tickets touch (multi-repo projects)
#   grind.sh live     <feature-dir>          what runs now: processes inside the project's worktrees (longest first),
#                                            each busy worktree's branch and last commit, the Mac's sleep periods since the
#                                            oldest of them started (macOS), pi subagent sessions written in the last 2 h
#                                            with their last tool call, ticket counts, a rough ETA
#   grind.sh finish   <feature-dir> [branch] remove the integration worktree(s) (branch feature/<feature> or <feature>,
#                                            or the one named) and done tickets' worktrees, when clean and idle; branches stay
#   grind.sh reread   <feature-dir>          record the lockin commit as loaded, after re-reading the pack files status,
#                                            frontier and set name in a NOTICE (pi loads skills once per session)
#   grind.sh metrics  <feature-dir>... | --all <project-dir>  gate metrics per feature (tickets, done, fix rounds,
#                                            rechecks, flaky, waves, review findings, spar, questions) and totals; read-only
#   grind.sh selftest                        exercise the commands on temp git repos (both feature dir layouts)
#   grind.sh check    <feature-dir>          fail unless every ticket names exactly one existing repo,
#                                            or when a feature-dir file mentions the hidden wave review,
#                                            or a DECISIONS.md follow-up has no route ("-> ticket NN", POLISH N, QUESTIONS N, docs sync),
#                                            or a route to POLISH N (DECISIONS, QUESTIONS answers) lands on an item not carrying it,
#                                            or two tickets share a number
# set ... done also removes the ticket's worktree <project>/.worktrees/[<repo>/]<feature>-<NN>-* once it is clean and its
# commits are on another branch (the branch stays).
# Multi-repo projects (project folder is not a git repo): each ticket has a
# "**Repo:** <dir>" line naming a child git repo of the project folder.
set -euo pipefail

issues_dir(){ local d=$1; [ -d "$d/issues" ] && echo "$d/issues" || echo "$d"; }
num_of(){ basename "$1" | grep -oE '^[0-9]+' ; }                       # NN from filename
status_of(){ grep -iE '^\**Status:' "$1" | head -1 | sed -E 's/^\**Status:\**[[:space:]]*//' | tr -d '*' | xargs || echo "?"; }
is_done(){ status_of "$1" | grep -qi done; }
repo_of(){ grep -iE '^\**Repo:' "$1" | head -1 | sed -E 's/^\**Repo:\**[[:space:]]*//' | tr -d '*`' | xargs || true; }
project_of(){ (cd "$1/../.." && pwd -P); }                             # <project>/.scratch/<feature>
# The checkout that owns .worktrees/: a feature dir inside a worktree (.scratch tracked on the branch) maps to the main one.
home_of(){ local p c; p=$(project_of "$1"); c=$(git -C "$p" rev-parse --git-common-dir 2>/dev/null) || { echo "$p"; return; }
  (cd "$p" && cd "$c/.." && pwd -P); }
feature_of(){ local d; d=$(dirname "$1"); [ "$(basename "$d")" = issues ] && dirname "$d" || echo "$d"; }
BOX='^[[:space:]]*[-*] \[[ xX]\]'
# Implementers read every file in the feature dir; the wave review stays hidden from them (wave-review.md "Secrecy").
leaks(){ grep -rIniE 'wave[- ]?review' "$1" 2>/dev/null || true; }
# The pack files implementers are pointed at, next to this script (installed or in the lockin repo).
pack_leaks(){ local d; d=$(dirname "$0")
  grep -HniE 'wave[- ]?review' "$d/../../agents/implementer.md" "$d/references/implementer-brief.md" "$d/references/ui-gate.md" \
    "$d/../scout/references/journeys.md" 2>/dev/null || true; }
# An implementer logs what its unit leaves to others as "<id> - follow-up for <repo|Hung|docs>: <what>"; left
# unrouted, consumers built on the old contract (agency-itoken: five follow-ups, four ticketed waves later, retro 2026-11-28).
# Older wordings ("found, not fixed", "note, not built") count too; "no contract follow-up" does not (retro 2026-11-29).
followups(){ [ -f "$1/DECISIONS.md" ] && grep -nIiE 'follow-up for|found[^,]*, not fixed|note, not built' "$1/DECISIONS.md" \
  | grep -viE -- '-> *(ticket [0-9]+|POLISH [0-9]+|QUESTIONS [0-9]+|docs sync)' || true; }
# Each wave's review goes on a ledger outside the feature dir (wave-review.md, Secrecy); set done refuses while a wave
# before the newest has none. customer-wallet ran waves 14-28 unreviewed, the third run to drift so (retro 2026-12-05).
ledger_of(){ local fd; fd=$(cd "$1" && pwd -P); echo "$(dirname "$fd")/.wave-review/$(basename "$fd")/LEDGER"; }
unreviewed(){ local w="$1/WAVES.md" l; [ -f "$w" ] || return 0; l=$(ledger_of "$1")
  grep -E '^## Wave' "$w" | sed '$d' | awk -v l="$l" 'BEGIN{FS="\t"; while ((getline x < l) > 0) { split(x, a, "\t"); r[a[1]]=1 }} !($0 in r)'; }
UNREVIEWED_FIX='Review each listed wave (references/wave-review.md), then record it: grind.sh reviewed <feature-dir> "<heading, as in WAVES.md>" <report path>; a wave no user or caller can observe records "skip: <reason>".'

# A route must land on what carries it: POLISH.md renumbered mid-run sent six follow-ups and two answers to unrelated,
# finished items, so nobody built them (customer-wallet, retro 2026-12-05). polish_routes.py lists each miss.
misroutes(){ python3 "$(dirname "$0")/polish_routes.py" "$1" || true; }
MISROUTE_FIX='Point each line at the POLISH item that carries it, or append a new item for it ("<id> - <what, where, expected>"); a cross-reference adds "(also <id>)" to the item. Never renumber POLISH.md: routes cite its numbers.'
FOLLOWUP_FIX='Route each line, then end it with the route: "-> ticket NN" (a contract change: a ticket in the repo that owns the contract, consumers blocked by it; another defect: a needs-triage ticket), "-> POLISH N", "-> QUESTIONS N" (a business call for the human) or "-> docs sync".'
unproven(){ # ticked boxes whose block (box line to the next box, heading or blank line) has no Proof: line
  B="$BOX" awk '
    function flush(){ if (open_box != "" && !proof) print open_box; open_box=""; proof=0 }
    $0 ~ ENVIRON["B"] { flush(); if ($0 ~ /\[[xX]\]/) open_box=FNR": "$0; next }
    /^[[:space:]]*$/ || /^#/ { flush(); next }
    /^[[:space:]]+Proof:/ { proof=1 }
    END { flush() }' "$1"
}
blockers_of(){ # numbers on the Blocked by line; empty if None
  local line; line=$(grep -iE '^\**Blocked by:' "$1" | head -1 || true)
  echo "$line" | grep -qi none && return 0
  echo "$line" | grep -oE '[0-9]+' || true
}

# pi loads skills once per session, so a 19 h orchestrator never saw the pack edits made mid-run (hanbubble v2, retro
# 2026-12-07). The feature dir keeps the lockin commit its run loaded; status, frontier and set name what changed since.
LOCKIN_REPO=${GRIND_LOCKIN_REPO:-$(git -C "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")" rev-parse --show-toplevel 2>/dev/null || true)}
PACK_PATHS=(skills/grind agents skills/scout/references/journeys.md)
lockin_head(){ [ -n "$LOCKIN_REPO" ] && git -C "$LOCKIN_REPO" rev-parse HEAD 2>/dev/null; }
pack_notice(){
  local fd=$1 f head old changed; f="$1/.lockin-rev"
  [ -d "$fd" ] && head=$(lockin_head) || return 0
  [ -s "$f" ] || { echo "$head" > "$f"; return 0; }
  old=$(head -1 "$f"); [ "$old" != "$head" ] || return 0
  changed=$(git -C "$LOCKIN_REPO" diff --name-only "$old" HEAD -- "${PACK_PATHS[@]}" 2>/dev/null | sed "s|^|  $LOCKIN_REPO/|") \
    || changed="  every file under ${PACK_PATHS[*]} in $LOCKIN_REPO (recorded commit $old is not in its history)"
  [ -n "$changed" ] || return 0
  { echo "NOTICE: the lockin pack changed since this run loaded it ($old):"; echo "$changed"
    echo "re-read them, then grind.sh reread $fd"; } >&2
}
cmd_reread(){
  local head; [ -d "${1:-}" ] || { echo "usage: grind.sh reread <feature-dir>" >&2; return 1; }
  head=$(lockin_head) || { echo "no lockin git repo found beside grind.sh" >&2; return 1; }
  echo "$head" > "$1/.lockin-rev"; echo "recorded lockin $head as loaded"
}

cmd_status(){
  local dir; dir=$(issues_dir "$1"); local done=0 total=0 fr
  printf "%-4s %-16s %-24s %s\n" "NN" "STATUS" "REPO" "BLOCKED-BY"
  for f in "$dir"/[0-9]*.md; do
    [ -e "$f" ] || continue
    total=$((total+1))
    local n s b r; n=$(num_of "$f"); s=$(status_of "$f"); b=$(blockers_of "$f" | paste -sd, - ); r=$(repo_of "$f")
    printf "%-4s %-16s %-24s %s\n" "$n" "$s" "${r:--}" "${b:-none}"
    if is_done "$f"; then done=$((done+1)); fi
  done
  fr=$(cmd_frontier "$1" | paste -sd' ' -)
  local ready; ready=$(cmd_frontier "$1" | grep -c . || true)
  echo "---"
  echo "done $done / $total   ready(frontier): ${fr:-none}   blocked: $((total-done-ready))"
}

cmd_frontier(){
  local dir; dir=$(issues_dir "$1") done_nums=" "
  for f in "$dir"/[0-9]*.md; do [ -e "$f" ] || continue; is_done "$f" && done_nums="$done_nums$(num_of "$f") "; done
  for f in "$dir"/[0-9]*.md; do
    [ -e "$f" ] || continue
    is_done "$f" && continue
    local ok=1
    for b in $(blockers_of "$f"); do case "$done_nums" in *" $b "*) ;; *) ok=0 ;; esac; done
    if [ "$ok" = 1 ]; then num_of "$f"; fi  # an && here returned 1 when the last ticket was blocked, failing status under set -e
  done
}

cmd_set(){
  local f=$1 st=$2 open bare leak
  leak=$(leaks "$(feature_of "$f")")
  if [ -n "$leak" ]; then
    echo "feature dir mentions the hidden wave review; implementers read these files:" >&2
    echo "$leak" >&2
    echo "Copy cited evidence into .scratch/<feature>/evidence/ and cite that path; write findings as plain defects." >&2
    return 1
  fi
  local ur; ur=$(echo "$st" | grep -qi done && unreviewed "$(feature_of "$f")" || true)
  if [ -n "$ur" ]; then
    echo "$(basename "$f"): not done, a wave before the current one has no review on record:" >&2
    echo "$ur" >&2
    echo "$UNREVIEWED_FIX" >&2
    return 1
  fi
  local fu; fu=$(followups "$(feature_of "$f")")
  if echo "$st" | grep -qi done && [ -n "$fu" ]; then
    echo "DECISIONS.md has a follow-up with no route:" >&2
    echo "$fu" >&2
    echo "$FOLLOWUP_FIX" >&2
    return 1
  fi
  local mr; mr=$(echo "$st" | grep -qi done && misroutes "$(feature_of "$f")" || true)
  if [ -n "$mr" ]; then
    echo "a route to POLISH.md lands on an item that does not carry it:" >&2
    echo "$mr" >&2
    echo "$MISROUTE_FIX" >&2
    return 1
  fi
  # done means every acceptance box is proven; several runs stamped done over unticked boxes,
  # then blanket-ticked every box with sed (retro 2026-11-27).
  if echo "$st" | grep -qi done && open=$(grep -nE '^[[:space:]]*[-*] \[ \]' "$f"); then
    echo "$(basename "$f"): not done, acceptance boxes still open:" >&2
    echo "$open" >&2
    echo "Tick each box the implementer's acceptance field proves (grind.sh tick <file> <n> <proof>), or set needs-human with what is left." >&2
    return 1
  fi
  # done means the orchestrator reran the proof itself; implementers reported green tests that were red or never ran (Hung, 2026-12-02).
  local rl; rl="$(feature_of "$f")/evidence/$(num_of "$f")/recheck.log"
  if echo "$st" | grep -qi done && ! { [ -f "$rl" ] && [ "$(tail -1 "$rl")" = "recheck: pass" ]; }; then
    echo "$(basename "$f"): not done, no passing recheck at $rl" >&2
    echo "After the merge, rerun the implementer's tests yourself: grind.sh recheck <ticket-file> <integration worktree> '<cmd>' ..." >&2
    return 1
  fi
  local dropped; dropped=$(echo "$st" | grep -qi done && recheck_dropped "$rl" || true)
  if [ -n "$dropped" ]; then
    echo "$(basename "$f"): not done, the last recheck left out commands an earlier one ran:" >&2
    echo "$dropped" >&2
    echo "Rerun the whole set (grind.sh recheck), or start over with --fresh only after a fix round changed the tests." >&2
    return 1
  fi
  if echo "$st" | grep -qi done && bare=$(unproven "$f") && [ -n "$bare" ]; then
    echo "$(basename "$f"): not done, ticked boxes without a Proof: line:" >&2
    echo "$bare" >&2
    echo "Add each box's proof from the implementer's acceptance field (grind.sh tick <file> <n> <proof>), or reopen the box." >&2
    return 1
  fi
  grep -qiE '^\**Status:' "$f" \
    && sed -i '' -E "s/^(\**Status:\**[[:space:]]*).*/\1$st/" "$f" \
    || printf '\n**Status:** %s\n' "$st" >> "$f"
  echo "set $(num_of "$f") -> $st"
  if echo "$st" | grep -qi done; then drop_worktrees "$f"; fi
}

# A done ticket's worktree is dead weight (a node_modules or Go build copy each): the journeys run held 53 GB of them
# and ran the disk under 1 GB, and the cleanup by name that followed removed another feature's worktrees (retro
# 2026-12-04). Removed here, by the ticket's own name, once clean and merged elsewhere; the branch stays.
# The root is home_of, as for live and finish: with project_of a feature dir inside a worktree found nothing, and 67
# merged worktrees held 32 GB (hanbubble v2, retro 2026-12-07).
drop_worktrees(){
  local fd feat n proj repo w own why
  fd=$(feature_of "$1"); feat=$(basename "$fd"); n=$(num_of "$1"); proj=$(home_of "$fd"); repo=$(repo_of "$1")
  for w in ${repo:+"$proj/.worktrees/$repo/$feat-$n-"*} "$proj/.worktrees/$feat-$n-"*; do
    [ -d "$w" ] && git -C "$w" rev-parse --is-inside-work-tree >/dev/null 2>&1 || continue
    own=$(git -C "$w" symbolic-ref -q --short HEAD || true); why=""
    [ -z "$(git -C "$w" status --porcelain)" ] || why="uncommitted or untracked files"
    [ -n "$why" ] || git -C "$w" for-each-ref --contains HEAD --format='%(refname:short)' refs/heads | grep -vxF "${own:-HEAD}" | grep -q . \
      || why="its HEAD is on no other branch"
    if [ -z "$why" ] && git -C "$w" worktree remove "$w" >/dev/null 2>&1; then echo "removed worktree $w (branch ${own:-detached} kept)"
    else echo "kept worktree $w: ${why:-git worktree remove failed}"; fi
  done
}

# Next free number under a mkdir lock: two sessions filing at once each get their own (retro 2026-12-04: three clashes
# in two days, customer-wallet 55 and 57, calls-archive 34).
cmd_new(){
  local dir slug n f lock i=0; slug=${2:-}
  echo "$slug" | grep -qE '^[a-z0-9][a-z0-9-]*$' && [ -d "${1:-}" ] || { echo "usage: grind.sh new <feature-dir> <slug> (lowercase, digits, dashes)" >&2; return 1; }
  dir=$(issues_dir "$1"); ls "$dir"/[0-9]*.md >/dev/null 2>&1 || dir="$1/issues"
  mkdir -p "$dir"; lock="$dir/.new.lock"
  until mkdir "$lock" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -lt 100 ] || { rmdir "$lock" 2>/dev/null || true; i=0; }  # a lock older than ~10 s is a dead filer's
    sleep 0.1
  done
  n=$( (ls "$dir" | grep -oE '^[0-9]+' || true) | sed 's/^0*//' | sort -n | tail -1); n=$(( ${n:-0} + 1 ))
  f="$dir/$(printf '%02d' "$n")-$slug.md"
  printf '# %02d: %s\n\n**Status:** needs-triage\n' "$n" "$slug" > "$f"
  rmdir "$lock"; echo "$f"
}

dup_numbers(){ { ls "$(issues_dir "$1")" 2>/dev/null || true; } | { grep -E '^[0-9]+-.*\.md$' || true; } \
  | awk -F- '{n=$1+0; s[n]=s[n] " " $0; c[n]++} END{for (n in c) if (c[n]>1) print n ":" s[n]}'; }

# The orchestrator retyped implementers' proofs and commands into its own scripts, and one slip dropped an ANDROID_HOME=
# prefix for a false red (hanbubble v2, retro 2026-12-07); the implementer's evidence files are read as written.
tick_from_evidence(){
  local f=$1 tsv n proof total bad
  tsv="$(feature_of "$f")/evidence/$(num_of "$f")/acceptance.tsv"
  [ -s "$tsv" ] || { echo "no $tsv (the implementer writes one row \"<box n>\t<proof>\" per proven box)" >&2; return 1; }
  total=$(grep -cE "$BOX" "$f" || true)
  bad=$(awk -F'\t' -v t="$total" 'NF && !($1 ~ /^[0-9]+$/ && $1 >= 1 && $1 <= t && $2 ~ /[^[:space:]]/) {print FNR": "$0}' "$tsv")
  [ -z "$bad" ] || { echo "$tsv: rows need \"<box n, 1-$total>\t<proof>\"; nothing ticked:" >&2; echo "$bad" >&2; return 1; }
  while IFS=$'\t' read -r n proof || [ -n "$n" ]; do
    [ -n "$n" ] || continue
    if grep -E "$BOX" "$f" | sed -n "${n}p" | grep -q '\[[xX]\]'; then echo "box $n already ticked, its proof kept"; continue; fi
    cmd_tick "$f" "$n" "$proof"
  done < "$tsv"
}

cmd_tick(){
  [ "${2:-}" = --from-evidence ] && { tick_from_evidence "$1"; return; }
  local f=$1 n=$2; shift 2; local proof="$*"
  [ -n "$proof" ] || { echo "usage: grind.sh tick <ticket-file> <n> <proof>" >&2; return 1; }
  local total; total=$(grep -cE "$BOX" "$f" || true)
  [ "$n" -ge 1 ] 2>/dev/null && [ "$n" -le "$total" ] || { echo "$(basename "$f"): box $n not found ($total boxes)" >&2; return 1; }
  local tmp; tmp=$(mktemp)
  # proof goes in through ENVIRON, not -v, so backslashes and % in it stay as written
  P="$proof" B="$BOX" awk -v n="$n" '
    $0 ~ ENVIRON["B"] { i++; if (i == n) { sub(/\[[ xX]\]/, "[x]"); print; match($0, /^[[:space:]]*/); print substr($0, 1, RLENGTH) "  Proof: " ENVIRON["P"]; next } }
    { print }' "$f" > "$tmp" && cat "$tmp" > "$f" && rm -f "$tmp"
  echo "ticked $(num_of "$f") box $n"
}

cmd_recheck(){
  local fresh=0; [ "${1:-}" = --fresh ] && { fresh=1; shift; }
  local f=${1:-} dir=${2:-}; shift 2 2>/dev/null || true
  [ -f "$f" ] && [ -d "$dir" ] || { echo "usage: grind.sh recheck [--fresh] <ticket-file> <dir> [<cmd>...]" >&2; return 1; }
  local ev l; ev="$(feature_of "$f")/evidence/$(num_of "$f")"
  if [ $# = 0 ]; then
    [ -f "$ev/tests.sh" ] || { echo "no commands given and no $ev/tests.sh (the implementer writes its tests field there)" >&2; return 1; }
    while IFS= read -r l || [ -n "$l" ]; do case "$l" in ''|'#'*) ;; *) set -- "$@" "$l" ;; esac; done < "$ev/tests.sh"
    [ $# -ge 1 ] || { echo "$ev/tests.sh has no command" >&2; return 1; }
  fi
  mkdir -p "$ev"
  local log="$ev/recheck.log" verdict=pass code c
  for c in "$@"; do
    # The orchestrator decides which checkouts a rerun reads; a command naming its own would prove the implementer's tree.
    if echo "$c" | grep -qE 'VERIFY_[A-Z0-9_]+_DIR='; then echo "recheck: refused, a command sets VERIFY_<REPO>_DIR: $c" >&2; return 1; fi
  done
  # Reruns append, so a later run that drops a command is caught by set done; --fresh starts over after a fix round.
  [ "$fresh" = 1 ] && : > "$log"
  local r; r=$(repo_of "$f")
  # The verify skill's runners read the ticket's repo from its integration worktree, not the main checkout.
  [ -n "$r" ] && export "VERIFY_$(echo "$r" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9\n' '_')_DIR=$(cd "$dir" && pwd)"
  echo "# recheck $(date '+%Y-%m-%dT%H:%M:%S') $(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null)@$(git -C "$dir" rev-parse --short HEAD 2>/dev/null) in $dir" >> "$log"
  local guard=~/.agents/hooks/test_guard.py
  for c in "$@"; do
    # Journeys are the slowest check; a run proves them once, after Hung's go at the final gates (Hung, 2026-12-04).
    if echo "$c" | grep -q 'journeys\.sh'; then echo "skipped, journeys run at the final gates: $c" >> "$log"; continue; fi
    # The hook sees this command quoted, so it would miss a whole suite inside it.
    if [ -f "$guard" ] && ! python3 "$guard" --check "$c" >/dev/null; then echo "recheck: refused" >> "$log"; return 1; fi
    echo "\$ $c" >> "$log"
    # set -e must not stop the loop on a failing command
    code=0; (cd "$dir" && bash -c "$c") >> "$log" 2>&1 || code=$?
    echo "exit=$code" >> "$log"
    if [ "$code" != 0 ]; then verdict=fail; echo "FAIL ($code): $c"; fi
  done
  echo "recheck: $verdict" >> "$log"
  echo "recheck: $verdict ($log)"
  [ "$verdict" = pass ]
}

# Commands an earlier recheck run of this log ran that its last run left out.
recheck_dropped(){
  awk '/^# recheck /{n++} /^\$ / && !/journeys\.sh/{c=substr($0,3); seen[c]=1; last[n SUBSEP c]=1}
    END{for (c in seen) if (!((n SUBSEP c) in last)) print c}' "$1"
}

cmd_reviewed(){
  local fd=${1:-} h=${2:-} r=${3:-} l
  [ -f "$fd/WAVES.md" ] && [ -n "$h" ] && [ -n "$r" ] || { echo 'usage: grind.sh reviewed <feature-dir> "<## Wave heading>" <report path | "skip: <reason>">' >&2; return 1; }
  grep -qxF -- "$h" "$fd/WAVES.md" || { echo "no heading '$h' in $fd/WAVES.md (copy it whole, '## Wave ...' included)" >&2; return 1; }
  case "$r" in "skip: "?*) ;; *) [ -s "$r" ] || { echo "no report at $r" >&2; return 1; } ;; esac
  l=$(ledger_of "$fd"); mkdir -p "$(dirname "$l")"
  printf '%s\t%s\t%s\n' "$h" "$r" "$(date '+%Y-%m-%dT%H:%M')" >> "$l"; echo "recorded: $h"
}

cmd_repos(){
  local dir; dir=$(issues_dir "$1")
  for f in "$dir"/[0-9]*.md; do [ -e "$f" ] && repo_of "$f"; done | grep . | sort -u || true
}

# "pid cwd" for every process; lsof reads all cwds in one call.
cwds(){ lsof -nP -d cwd -Fpn 2>/dev/null | awk '/^p/{p=substr($0,2)} /^n/{print p, substr($0,2)}'; }
secs(){ awk -F'[-:]' '{ if (NF==4) print $1*86400+$2*3600+$3*60+$4; else if (NF==3) print $1*3600+$2*60+$3; else print $1*60+$2 }'; }  # ps etime [[dd-]hh:]mm:ss

# Host pressure. A 19 h run had 8 implementers building and waiting on one emulator at load 40 on 8 CPUs, swap 10 of
# 12 GB, beside another grind (retro 2026-12-06): more implementers only queue and swap.
machine(){
  local load ncpu swap free
  load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}') || true; ncpu=$(sysctl -n hw.ncpu 2>/dev/null || echo 1)
  [ -n "$load" ] || load=$(awk '{print $1}' /proc/loadavg 2>/dev/null || echo 0)
  swap=$(sysctl -n vm.swapusage 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="used") print $(i+2)}') || true
  free=$(memory_pressure -Q 2>/dev/null | grep -oE '[0-9]+%' | tr -d %) || true
  echo "== machine: load $load on $ncpu CPUs, swap used ${swap:-?}, memory free ${free:-?}%"
  if awk -v l="$load" -v n="$ncpu" -v f="${free:-100}" 'BEGIN{exit !(l > 2*n || f < 20)}'; then
    echo "OVERLOADED (load above 2x CPUs or memory free under 20%): launch no new implementer or bench until it eases; say so in the answer, and name the other heavy sessions (another grind, emulators, dev stacks)."
  fi
}

# Sleep periods in a `pmset -g log` on stdin from <start> ("YYYY-MM-DD HH:MM:SS", local): from the first "Entering Sleep"
# to the next full Wake, maintenance dark wakes inside; "start<TAB>end<TAB>why". The Mac idle-slept mid-run on AC and
# two analyses blamed the emulator for the lost hours (retro 2026-12-07).
sleeps(){ awk -v s="$1" '
  substr($0, 1, 19) < s { next }
  $4 == "Sleep" && /Entering Sleep/ { if (z == "") { z = substr($0, 1, 19); w = "?"
      if (match($0, /due to .[^'"'"']*/)) w = substr($0, RSTART + 8, RLENGTH - 8)
      if (match($0, /Using [A-Za-z]+/)) w = w ", " substr($0, RSTART + 6, RLENGTH - 6) }; next }
  ($4 == "Wake" && $5 != "Requests") || /to FullWake/ { if (z != "") { print z "\t" substr($0, 1, 19) "\t" w; z = "" } }
  END { if (z != "") print z "\tnow\t" w }'; }
epoch(){ date -j -f '%Y-%m-%d %H:%M:%S' "$1" +%s 2>/dev/null || date -d "$1" +%s; }
print_sleeps(){ # <start> <file holding sleeps' output>
  local a b w tot=0 m
  echo "== Mac sleep since the oldest process started ($1)"
  [ -s "$2" ] || { echo "none"; return; }
  while IFS=$'\t' read -r a b w; do
    if [ "$b" = now ]; then m=$(( ($(date +%s) - $(epoch "$a")) / 60 )); else m=$(( ($(epoch "$b") - $(epoch "$a")) / 60 )); fi
    tot=$((tot + m)); printf 'asleep %s -> %-19s %5s min  %s\n' "$a" "$b" "$m" "$w"
  done < "$2"
  echo "asleep $tot min in all: work in that time stood still, not slow"
}

# pi subagents save their sessions under sessions/subagents/<parent session id>/<time>_<agent>-<rand>.jsonl; with
# --no-session, 54 subagent-hours of one run left nothing to look at (retro 2026-12-07). One line per file written in
# the last 2 h: agent, parent, age of its last entry, its last tool call.
SUBAGENT_SESSIONS=${GRIND_SUBAGENT_SESSIONS:-$HOME/.pi/agent/sessions/subagents}
subagents(){ [ -d "$SUBAGENT_SESSIONS" ] || return 0
  find "$SUBAGENT_SESSIONS" -name '*.jsonl' -mmin -120 2>/dev/null | python3 -c '
import json, os, re, sys, time
from datetime import datetime
rows = []
for f in sys.stdin.read().split():
    agent = re.sub(r"(-[0-9a-f]{8})?\.jsonl$", "", os.path.basename(f).split("_", 1)[-1])
    last, tool = None, "-"
    for line in open(f, errors="ignore"):
        try:
            o = json.loads(line)
        except ValueError:
            continue
        last = o.get("timestamp", last)
        for c in (o.get("message") or {}).get("content") or []:
            if isinstance(c, dict) and c.get("type") == "toolCall":
                a = c.get("arguments") or {}
                a = a.get("command") if isinstance(a.get("command"), str) else json.dumps(a, ensure_ascii=False)
                tool = c.get("name", "?") + ": " + " ".join(a.split())[:80]
    age = int(time.time() - datetime.fromisoformat(last.replace("Z", "+00:00")).timestamp()) // 60 if last else "?"
    rows.append((str(age), agent, os.path.basename(os.path.dirname(f))[:12], tool))
for age, agent, parent, tool in sorted(rows, key=lambda r: int(r[0]) if r[0].isdigit() else 1e9):
    print(f"{agent:<16} parent {parent:<12} last entry {age:>4} min ago  {tool}")
'; }

# "What is the grind doing / how long left" cost 39-66 tool calls per answer, six times in two weeks (retro 2026-12-06).
cmd_live(){
  local fd proj wt hits now; fd=$(cd "$1" && pwd -P); proj=$(home_of "$fd"); wt="$proj/.worktrees/"; now=$(date +%s)
  hits=$(cwds | awk -v p="$wt" '{c=$0; sub(/^[0-9]+ /, "", c)} index(c,p)==1')
  # pmset -g log takes ~15 s, so it reads in the background while the rest prints
  local oldest start sl=""; oldest=$(printf '%s\n' "$hits" | while read -r pid _; do if [ -n "$pid" ]; then ps -o etime= -p "$pid" 2>/dev/null | xargs | secs; fi; done | sort -n | tail -1)
  if [ -n "$oldest" ] && command -v pmset >/dev/null; then
    start=$(date -r $((now - oldest)) '+%Y-%m-%d %H:%M:%S'); sl=$(mktemp); (pmset -g log 2>/dev/null | sleeps "$start" > "$sl") &
  fi
  machine
  echo "== processes in $wt (longest first; sleep = waiting on a background job)"
  if [ -z "$hits" ]; then echo "none"; else
    printf '%s\n' "$hits" | while read -r pid cwd; do
      local e a; e=$(ps -o etime= -p "$pid" 2>/dev/null | xargs) || continue; [ -n "$e" ] || continue
      a=$(ps -o args= -p "$pid" | cut -c1-110)
      printf '%s\t%-11s %-7s %-44s %s\n' "$(echo "$e" | secs)" "$e" "$pid" "${cwd#"$wt"}" "$a"
    done | sort -t$'\t' -k1,1nr | cut -f2- | head -40
    echo "== busy worktrees"
    # a process whose cwd was a since-removed worktree (adb, an emulator) has no toplevel; under pipefail it ended live here
    printf '%s\n' "$hits" | while read -r _ cwd; do git -C "$cwd" rev-parse --show-toplevel 2>/dev/null || true; done | sort -u | while read -r w; do
      printf '%-44s %-32s last commit %s\n' "${w#"$wt"}" "$(git -C "$w" branch --show-current)" "$(git -C "$w" log -1 --format='%cr: %s' | cut -c1-70)"
    done
  fi
  echo "== pi subagent sessions written in the last 2 h ($SUBAGENT_SESSIONS)"
  local sa; sa=$(subagents); echo "${sa:-none}"
  if [ -n "$sl" ]; then wait; print_sleeps "$start" "$sl"; rm -f "$sl"; fi
  echo "== tickets"
  local dir f n s; dir=$(issues_dir "$fd")
  for f in "$dir"/[0-9]*.md; do [ -e "$f" ] && status_of "$f"; done | sort | uniq -c | sort -rn
  for f in "$dir"/[0-9]*.md; do [ -e "$f" ] && status_of "$f" | grep -qi human && echo "needs-human: $(basename "$f")"; done || true
  # ETA from the pace of the last 24 h: each done ticket's last recheck time (recheck runs right before set done).
  local first="" k=0 left=0 t
  for f in "$dir"/[0-9]*.md; do
    [ -e "$f" ] || continue; n=$(num_of "$f"); s=$(status_of "$f")
    if is_done "$f"; then
      t=$( (grep -h '^# recheck ' "$fd/evidence/$n/recheck.log" 2>/dev/null || true) | tail -1 | awk '{print $3}')  # older tickets have no log
      t=$( [ -n "$t" ] && date -j -f %Y-%m-%dT%H:%M:%S "$t" +%s 2>/dev/null || true)
      if [ -n "$t" ] && [ $((now - t)) -lt 86400 ]; then k=$((k + 1)); { [ -z "$first" ] || [ "$t" -lt "$first" ]; } && first=$t; fi
    elif ! echo "$s" | grep -qiE 'human|triage|wontfix|won.t|cancel'; then left=$((left + 1)); fi
  done
  if [ "$left" = 0 ]; then echo "ETA: no buildable ticket left (final gates, or waiting on needs-human)"
  elif [ "$k" -ge 2 ] && [ $((now - first)) -gt 0 ]; then
    echo "ETA: ~$(( left * (now - first) / k / 60 )) min for $left buildable tickets at the last 24 h pace ($k done), final gates not included"
  else echo "ETA: unknown, fewer than 2 tickets done in the last 24 h ($left buildable left)"; fi
}

# A finished run left feature/<feature> checked out in its integration worktree, so Hung could not check it out
# in his own checkout (retro 2026-12-06). Removing a clean worktree loses nothing: the branch keeps every commit.
cmd_finish(){
  local fd proj feat br repo top w b busy; fd=$(cd "$1" && pwd -P); proj=$(home_of "$fd"); feat=$(basename "$fd"); br=${2:-}
  for f in "$(issues_dir "$fd")"/[0-9]*.md; do [ -e "$f" ] && is_done "$f" && drop_worktrees "$f"; done
  busy=$(cwds | sed -E 's/^[0-9]+ //')
  { if git -C "$proj" rev-parse --show-toplevel >/dev/null 2>&1; then echo "$proj"; else cmd_repos "$fd" | sed "s|^|$proj/|"; fi; } | while read -r repo; do
    git -C "$repo" worktree list --porcelain | awk '/^worktree /{w=substr($0,10)} /^branch /{print w "\t" substr($0,19)}' | while IFS=$'\t' read -r w b; do
      [ "$w" != "$(git -C "$repo" rev-parse --show-toplevel)" ] || continue  # never the main checkout
      if [ -n "$br" ]; then [ "$b" = "$br" ] || continue
      else case "$b" in "feature/$feat"|"$feat") ;; *) continue ;; esac; fi
      if [ -n "$(git -C "$w" status --porcelain)" ]; then echo "kept $w: uncommitted or untracked files"
      elif printf '%s\n' "$busy" | awk -v w="$w" '$0==w || index($0, w "/")==1 {f=1} END{exit !f}'; then echo "kept $w: a process still works in it (grind.sh live)"
      elif git -C "$repo" worktree remove "$w" >/dev/null 2>&1; then echo "removed $w (branch $b kept; check it out anywhere, or git worktree add to resume)"
      else echo "kept $w: git worktree remove failed"; fi
    done
  done
}

# Fix rounds and POLISH items cite evidence copied out of the hidden review; a log or stack trace copied as is carried
# the review's path into the feature dir (customer-ui-refresh wave 5, palette.txt), and each wave rebuilt the cp by hand.
cmd_evidence(){
  local fd=${1:-} dest=${2:-}; shift 2 2>/dev/null || true
  if [ ! -d "$fd" ] || [ -z "$dest" ] || [ $# = 0 ]; then echo "usage: grind.sh evidence <feature-dir> <dest, e.g. 05/fix> <file>..." >&2; return 2; fi
  local out="$fd/evidence/$dest" bad=0 f t
  mkdir -p "$out"
  for f in "$@"; do
    [ -f "$f" ] || { echo "missing: $f" >&2; bad=1; continue; }
    t="$out/$(basename "$f")"
    if grep -Iq . "$f"; then sed -E 's#[^[:space:]"'"'"'(]*\.wave-review/[^/[:space:]]+/##g' "$f" > "$t"; else cp "$f" "$t"; fi
    if grep -IqiE 'wave[- ]?review' "$t"; then
      echo "not copied, it still names the review (reword it in a copy of your own): $f" >&2
      grep -IniE 'wave[- ]?review' "$t" | head -3 >&2; rm -f "$t"; bad=1; continue
    fi
    echo "evidence/$dest/$(basename "$f")"
  done
  return "$bad"
}

cmd_check(){
  local dir proj bad=0 leak; dir=$(issues_dir "$1"); proj=$(project_of "$1")
  leak=$(leaks "$1")
  if [ -n "$leak" ]; then
    echo "feature dir mentions the hidden wave review (implementers read it); cite evidence copied into .scratch/<feature>/evidence/ instead:"
    echo "$leak"; bad=1
  fi
  local fu; fu=$(followups "$1")
  if [ -n "$fu" ]; then
    echo "DECISIONS.md has a follow-up with no route:"; echo "$fu"; echo "$FOLLOWUP_FIX"; bad=1
  fi
  local mr; mr=$(misroutes "$1")
  if [ -n "$mr" ]; then
    echo "a route to POLISH.md lands on an item that does not carry it:"; echo "$mr"; echo "$MISROUTE_FIX"; bad=1
  fi
  local dn; dn=$(dup_numbers "$1")
  if [ -n "$dn" ]; then
    echo "two tickets share a number; renumber the one fewer files cite, and file new tickets with grind.sh new:"; echo "$dn"; bad=1
  fi
  local pk; pk=$(pack_leaks)
  if [ -n "$pk" ]; then
    echo "a file implementers read names the hidden wave review (wave-review.md \"Secrecy\"); reword it:"; echo "$pk"; bad=1
  fi
  if git -C "$proj" rev-parse --show-toplevel >/dev/null 2>&1 && [ "$(git -C "$proj" rev-parse --show-toplevel)" = "$proj" ]; then
    echo "single-repo project ($proj): Repo lines optional"; return "$bad"
  fi
  for f in "$dir"/[0-9]*.md; do
    [ -e "$f" ] || continue
    local r; r=$(repo_of "$f")
    if [ -z "$r" ]; then echo "$(basename "$f"): missing **Repo:** line"; bad=1
    elif echo "$r" | grep -qE '[ ,]'; then echo "$(basename "$f"): one repo per ticket, got '$r' (split the ticket)"; bad=1
    elif [ ! -e "$proj/$r/.git" ]; then echo "$(basename "$f"): repo '$r' is not a git repo under $proj"; bad=1
    fi
  done
  [ "$bad" = 0 ] && echo "ok: $(cmd_repos "$1" | paste -sd' ' -)"
  return "$bad"
}

# Temp repos only; each layout a real run uses: the feature dir in the main checkout, and inside a worktree
# (.scratch tracked on the integration branch, hanbubble v2).
cmd_selftest(){
  local self t fails=0 p fd tk out
  set +e  # a failing command is a FAIL line below, not the end of the selftest
  self="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"; t=$(cd "$(mktemp -d)" && pwd -P)
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  ok(){ echo "ok   $*"; }
  bad(){ echo "FAIL $*"; fails=$((fails + 1)); }
  has(){ printf '%s\n' "$out" | grep -qF -- "$1"; }
  ticket(){ mkdir -p "$1/issues"; printf '# %s\n\n**Status:** in-progress\n**Blocked by:** None\n\n- [ ] it works\n' "$2" > "$1/issues/$2-x.md"; echo "$1/issues/$2-x.md"; }
  # a ticket worktree <dir> of <repo> off <base>, one commit, fast-forwarded into the checkout <into> when given
  ticket_wt(){ local repo=$1 w=$2 base=$3 into=${4:-} name; name=$(basename "$2")
    git -C "$repo" worktree add -q -b "$name" "$w" "$base"
    echo "$name" > "$w/$name.txt"; git -C "$w" add -A; git -C "$w" commit -qm "$name"
    [ -z "$into" ] || git -C "$into" merge -q --ff-only "$name"; }
  finish_ticket(){ "$self" tick "$1" 1 selftest >/dev/null && "$self" recheck "$1" "$2" true >/dev/null; }

  # B. normal layout: feature dir in the main checkout
  p=$t/normal; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.scratch/\n.worktrees/\n' > "$p/.git/info/exclude"
  fd=$p/.scratch/feat; tk=$(ticket "$fd" 01); ticket_wt "$p" "$p/.worktrees/feat-01-x" main "$p"
  finish_ticket "$tk" "$p"; out=$("$self" set "$tk" done 2>&1)
  has "removed worktree $p/.worktrees/feat-01-x" && [ ! -d "$p/.worktrees/feat-01-x" ] && ok "B normal layout: set done removes the merged ticket worktree" || bad "B normal layout: $out"
  tk=$(ticket "$fd" 02); ticket_wt "$p" "$p/.worktrees/feat-02-x" main
  finish_ticket "$tk" "$p"; out=$("$self" set "$tk" done 2>&1)
  has "kept worktree $p/.worktrees/feat-02-x: its HEAD is on no other branch" && ok "B normal layout: an unmerged ticket worktree stays" || bad "B unmerged: $out"

  # B. feature dir inside a worktree: ticket worktrees sit under the main checkout's .worktrees/
  p=$t/inwt; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.worktrees/\n' > "$p/.git/info/exclude"
  git -C "$p" worktree add -q -b v2 "$p/.worktrees/v2" main
  fd=$p/.worktrees/v2/.scratch/v2; tk=$(ticket "$fd" 01); git -C "$p/.worktrees/v2" add -A; git -C "$p/.worktrees/v2" commit -qm tickets
  ticket_wt "$p" "$p/.worktrees/v2-01-x" v2 "$p/.worktrees/v2"
  finish_ticket "$tk" "$p/.worktrees/v2"; out=$("$self" set "$tk" done 2>&1)
  has "removed worktree $p/.worktrees/v2-01-x" && [ ! -d "$p/.worktrees/v2-01-x" ] && ok "B feature dir in a worktree: set done removes the merged ticket worktree" || bad "B in worktree: $out"

  # B. multi-repo project (the project folder is no git repo): <project>/.worktrees/<repo>/<feature>-<NN>-*
  p=$t/multi; git init -q -b main "$p/app"; git -C "$p/app" commit -q --allow-empty -m init
  fd=$p/.scratch/feat; tk=$(ticket "$fd" 01); printf '**Repo:** app\n' >> "$tk"; ticket_wt "$p/app" "$p/.worktrees/app/feat-01-x" main "$p/app"
  finish_ticket "$tk" "$p/app"; out=$("$self" set "$tk" done 2>&1)
  has "removed worktree $p/.worktrees/app/feat-01-x" && [ ! -d "$p/.worktrees/app/feat-01-x" ] && ok "B multi-repo: set done removes the merged ticket worktree" || bad "B multi-repo: $out"

  # D. a pack edit made after the run loaded the pack is named until reread
  local lk=$t/lockin; git init -q -b main "$lk"; mkdir -p "$lk/skills/grind" "$lk/agents"
  echo a > "$lk/skills/grind/SKILL.md"; echo a > "$lk/README.md"; git -C "$lk" add -A; git -C "$lk" commit -qm init
  fd=$t/normal/.scratch/feat; rm -f "$fd/.lockin-rev"
  out=$(GRIND_LOCKIN_REPO=$lk "$self" status "$fd" 2>&1)
  [ "$(cat "$fd/.lockin-rev")" = "$(git -C "$lk" rev-parse HEAD)" ] && ! has NOTICE && ok "D first use records the lockin commit, no notice" || bad "D first use: $out"
  echo b > "$lk/README.md"; git -C "$lk" commit -qam readme
  out=$(GRIND_LOCKIN_REPO=$lk "$self" status "$fd" 2>&1); ! has NOTICE && ok "D a change outside the run's pack files: no notice" || bad "D readme: $out"
  echo b > "$lk/skills/grind/SKILL.md"; git -C "$lk" commit -qam skill
  out=$(GRIND_LOCKIN_REPO=$lk "$self" frontier "$fd" 2>&1); has NOTICE && has "$lk/skills/grind/SKILL.md" && has "grind.sh reread $fd" \
    && ok "D frontier names the changed pack file" || bad "D frontier: $out"
  out=$(GRIND_LOCKIN_REPO=$lk "$self" frontier "$fd" 2>/dev/null); [ -z "$out" ] && ok "D the notice stays off frontier's stdout" || bad "D stdout: $out"
  GRIND_LOCKIN_REPO=$lk "$self" reread "$fd" >/dev/null
  out=$(GRIND_LOCKIN_REPO=$lk "$self" status "$fd" 2>&1); ! has NOTICE && ok "D reread clears the notice" || bad "D reread: $out"

  # H. the implementer's evidence files drive recheck and tick, commands run as written
  fd=$t/normal/.scratch/feat; tk=$(ticket "$fd" 03); printf -- '- [ ] second\n' >> "$tk"; mkdir -p "$fd/evidence/03"
  out=$("$self" recheck "$tk" "$t/normal" 2>&1) && bad "H recheck with no command and no tests.sh must fail" || { has "tests.sh" && ok "H recheck with no tests.sh names the file" || bad "H no tests.sh: $out"; }
  printf '# targeted\n\nFOO_HOME=/x sh -c '"'"'test "$FOO_HOME" = /x'"'"'\ntrue\n' > "$fd/evidence/03/tests.sh"
  out=$("$self" recheck "$tk" "$t/normal" 2>&1); [ "$(grep -c '^\$ ' "$fd/evidence/03/recheck.log")" = 2 ] && has "recheck: pass" \
    && ok "H recheck reads tests.sh, env prefix kept" || bad "H recheck tests.sh: $out $(cat "$fd/evidence/03/recheck.log")"
  printf '1\tran it\n' > "$fd/evidence/03/acceptance.tsv"; "$self" tick "$tk" --from-evidence >/dev/null
  printf '1\tran it\n2\tsaw it\n' > "$fd/evidence/03/acceptance.tsv"; out=$("$self" tick "$tk" --from-evidence 2>&1)
  [ "$(grep -c 'Proof:' "$tk")" = 2 ] && grep -q '  Proof: saw it' "$tk" && has "box 1 already ticked" && ok "H tick --from-evidence ticks each row once" || bad "H tick: $out $(cat "$tk")"
  printf '1\tran it\n7\tno such box\n' > "$fd/evidence/03/acceptance.tsv"; out=$("$self" tick "$tk" --from-evidence 2>&1) \
    && bad "H a row naming a missing box must fail" || { has "2: 7" && ok "H tick --from-evidence refuses a row naming a missing box" || bad "H missing box: $out"; }

  # S. metrics count by the replay's rules (metrics.py has the fixtures)
  out=$(python3 "$(dirname "$self")/metrics.py" --selftest 2>&1); has "selftest ok" && ok "S metrics.py --selftest" || bad "S metrics: $out"

  # A. sleep periods from a pmset log (the 2026-12-05 idle sleep on AC); off macOS live skips them
  printf '%s\n' "2026-12-05 14:00:00 +0700 Sleep               	Entering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%) 61 secs" \
    "2026-12-05 14:21:33 +0700 Sleep               	Entering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%) 761 secs" \
    "2026-12-05 14:31:01 +0700 DarkWake            	DarkWake from Deep Idle [CDNP] : due to rtc/Maintenance Using AC (Charge:100%) 62 secs" \
    "2026-12-05 14:32:03 +0700 Sleep               	Entering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using AC (Charge:100%) 138 secs" \
    "2026-12-05 14:32:05 +0700 Wake Requests       	[process=mDNSResponder request=Maintenance deltaSecs=1563]" \
    "2026-12-05 15:40:21 +0700 Wake                	Wake from Deep Idle [CDNVA] : due to HID Activity Using AC (Charge:100%)" \
    "2026-12-06 10:27:00 +0700 Sleep               	Entering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using Batt (Charge:61%) 9 secs" \
    > "$t/pmset.log"
  sleeps "2026-12-05 14:10:00" < "$t/pmset.log" > "$t/sleeps"; out=$(print_sleeps "2026-12-05 14:10:00" "$t/sleeps")
  has "asleep 2026-12-05 14:21:33 -> 2026-12-05 15:40:21    78 min  Idle Sleep, AC" && has "asleep 2026-12-06 10:27:00 -> now" \
    && [ "$(grep -c '^asleep 2026' <<< "$out")" = 2 ] && ok "A sleep periods from Entering Sleep to the next full Wake" || bad "A sleeps: $out"

  # G. live names each recent subagent session with its last tool call
  mkdir -p "$t/sub/0199abcd-parent"
  printf '%s\n' '{"type":"session","id":"implementer-1a2b3c4d","timestamp":"2026-12-07T08:00:00.000Z","cwd":"/tmp"}' \
    "{\"type\":\"message\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"toolCall\",\"name\":\"bash\",\"arguments\":{\"command\":\"ANDROID_HOME=/sdk ./gradlew test $(printf 'x%.0s' $(seq 100))\"}}]}}" \
    > "$t/sub/0199abcd-parent/2026-12-07T08-00-00-000Z_implementer-1a2b3c4d.jsonl"
  out=$(SUBAGENT_SESSIONS=$t/sub; subagents 2>&1)
  has "implementer      parent 0199abcd-par last entry    0 min ago  bash: ANDROID_HOME=/sdk ./gradlew test xxx" && [ "$(awk -F'bash: ' '{print length($2)}' <<< "$out")" = 80 ] \
    && ok "G live lists a subagent session: agent, parent, age, last tool call cut to 80" || bad "G subagents: $out"

  printf '**Status:** done\n' > "$t/normal/.scratch/feat/issues/04-old.md"; printf '**Status:** wontfix\n' > "$t/normal/.scratch/feat/issues/05-no.md"
  out=$("$self" live "$t/normal/.scratch/feat" 2>&1); has "== tickets" && has " 1 buildable" && ok "G live runs to the end with no process in the worktrees" || bad "G live idle: $out"

  rm -rf "$t"
  [ "$fails" = 0 ] && echo "selftest ok" || { echo "selftest: $fails failed"; return 1; }
}

case "${1:-}" in
  selftest) cmd_selftest ;;
  status)   pack_notice "$2"; cmd_status "$2" ;;
  frontier) pack_notice "$2"; cmd_frontier "$2" ;;
  set)      pack_notice "$(feature_of "$2")"; cmd_set "$2" "$3" ;;
  reread)   cmd_reread "${2:-}" ;;
  metrics)  shift; python3 "$(dirname "$0")/metrics.py" "$@" ;;
  tick)     shift; cmd_tick "$@" ;;
  recheck)  shift; cmd_recheck "$@" ;;
  new)      cmd_new "$2" "$3" ;;
  reviewed) cmd_reviewed "${2:-}" "${3:-}" "${4:-}" ;;
  evidence) shift; cmd_evidence "$@" ;;
  repos)    cmd_repos "$2" ;;
  check)    cmd_check "$2" ;;
  live)     cmd_live "$2" ;;
  finish)   cmd_finish "$2" "${3:-}" ;;
  *) echo "usage: grind.sh {selftest|status <dir>|reread <dir>|metrics <dir>...|metrics --all <project>|live <dir>|finish <dir> [branch]|frontier <dir>|new <dir> <slug>|reviewed <dir> <heading> <report|skip: why>|set <ticket-file> <status>|tick <ticket-file> <n> <proof>|tick <ticket-file> --from-evidence|recheck [--fresh] <ticket-file> <dir> [<cmd>...]|repos <dir>|check <dir>}"; exit 1 ;;
esac
