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
#   grind.sh recheck  [--fresh] <ticket-file> <dir> <cmd>...  rerun the implementer's commands in <dir> (the integration
#                                            worktree, after the merge); appends to evidence/<NN>/recheck.log, ends "recheck: pass|fail"
#   grind.sh repos    <feature-dir>          repos the tickets touch (multi-repo projects)
#   grind.sh check    <feature-dir>          fail unless every ticket names exactly one existing repo,
#                                            or when a feature-dir file mentions the hidden wave review,
#                                            or a DECISIONS.md follow-up has no route ("-> ticket NN", POLISH N, QUESTIONS N, docs sync)
# Multi-repo projects (project folder is not a git repo): each ticket has a
# "**Repo:** <dir>" line naming a child git repo of the project folder.
set -euo pipefail

issues_dir(){ local d=$1; [ -d "$d/issues" ] && echo "$d/issues" || echo "$d"; }
num_of(){ basename "$1" | grep -oE '^[0-9]+' ; }                       # NN from filename
status_of(){ grep -iE '^\**Status:' "$1" | head -1 | sed -E 's/^\**Status:\**[[:space:]]*//' | tr -d '*' | xargs || echo "?"; }
is_done(){ status_of "$1" | grep -qi done; }
repo_of(){ grep -iE '^\**Repo:' "$1" | head -1 | sed -E 's/^\**Repo:\**[[:space:]]*//' | tr -d '*`' | xargs || true; }
project_of(){ (cd "$1/../.." && pwd -P); }                             # <project>/.scratch/<feature>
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
    [ "$ok" = 1 ] && num_of "$f"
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
  local fu; fu=$(followups "$(feature_of "$f")")
  if echo "$st" | grep -qi done && [ -n "$fu" ]; then
    echo "DECISIONS.md has a follow-up with no route:" >&2
    echo "$fu" >&2
    echo "$FOLLOWUP_FIX" >&2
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
}

cmd_tick(){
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
  local f=$1 dir=$2; shift 2
  [ $# -ge 1 ] && [ -d "$dir" ] || { echo "usage: grind.sh recheck [--fresh] <ticket-file> <dir> <cmd>..." >&2; return 1; }
  local ev; ev="$(feature_of "$f")/evidence/$(num_of "$f")"; mkdir -p "$ev"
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
  awk '/^# recheck /{n++} /^\$ /{c=substr($0,3); seen[c]=1; last[n SUBSEP c]=1}
    END{for (c in seen) if (!((n SUBSEP c) in last)) print c}' "$1"
}

cmd_repos(){
  local dir; dir=$(issues_dir "$1")
  for f in "$dir"/[0-9]*.md; do [ -e "$f" ] && repo_of "$f"; done | grep . | sort -u || true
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

case "${1:-}" in
  status)   cmd_status "$2" ;;
  frontier) cmd_frontier "$2" ;;
  set)      cmd_set "$2" "$3" ;;
  tick)     shift; cmd_tick "$@" ;;
  recheck)  shift; cmd_recheck "$@" ;;
  repos)    cmd_repos "$2" ;;
  check)    cmd_check "$2" ;;
  *) echo "usage: grind.sh {status <dir>|frontier <dir>|set <ticket-file> <status>|tick <ticket-file> <n> <proof>|recheck [--fresh] <ticket-file> <dir> <cmd>...|repos <dir>|check <dir>}"; exit 1 ;;
esac
