#!/usr/bin/env bash
# grind.sh - mechanical state ops for the `grind` skill, so the orchestrator
# agent spends no tokens computing progress or the frontier.
# Assumes /to-tickets local format: files .scratch/<feature>/issues/NN-*.md with
# a "**Status:** <x>" line and a "**Blocked by:** ..." line (numbers or "None").
# A ticket is "done" when its Status line contains the word done.
#
# usage:
#   grind.sh status   <feature-dir>          progress table + summary + frontier, then the user's messages in the run's
#                                            sessions (the Event log's) since it began
#   grind.sh status   --json <feature-dir>   (or <feature-dir> --json) the same as JSON: feature, tickets (number, status, repo, blockers),
#                                            counts (done, total, ready, blocked, needsHuman), frontier, eta (left, recent,
#                                            minutes: live's ETA, null while unknown; next: epoch second it next
#                                            changes with time alone, or null)
#   grind.sh frontier <feature-dir>          ready ticket numbers (buildable: not done, needs-human, needs-triage,
#                                            wontfix or cancelled; blockers all done), one per line
#   grind.sh set      <ticket-file> <status> stamp the Status line (done refuses an open "- [ ]" box, a ticked one without Proof,
#                                            or a ticked Corpus box without "residual <pattern>: <n>")
#   grind.sh tick     <ticket-file> <n> <proof> tick acceptance box n (1-based, file order) and put "  Proof: <proof>" under it
#   grind.sh tick     <ticket-file> --from-evidence  tick each row "<n>\t<proof>" of evidence/<NN>/acceptance.tsv (the
#                                            implementer writes it); a box already ticked keeps its proof
#   grind.sh recheck  [--fresh] <ticket-file> <dir> [<cmd>...]  rerun the implementer's commands in <dir> (the integration
#                                            worktree, after the merge; any other dir refuses); appends to evidence/<NN>/recheck.log, ends "recheck: pass|fail";
#                                            with no <cmd>, the lines of evidence/<NN>/tests.sh (blank and # lines skipped);
#                                            skips journeys.sh commands (the final gates' journeys step runs them all);
#                                            a red command's Playwright traces are copied to evidence/<NN>/red-<n>/ before
#                                            anything reruns, and set done refuses a red-then-green at one commit until
#                                            FLAKY.md names that dir
#   grind.sh recheck  --bg <log> <dir> <ticket-file>...  the same for several tickets in order (each its tests.sh), in the
#                                            background; <log> ends "RECHECK DONE: <n> pass, <n> fail (<ids>)"
#   grind.sh new      <feature-dir> <slug>   file a ticket at the next free number, atomically (another session may file
#                                            in the same dir at once); prints the new file's path; the first ticket opts
#                                            the dir into Link IDs when its records already pass the link check
#   grind.sh init     <feature-dir>          create a feature dir opted into Link IDs (tactics, to-spec and genre call it
#                                            before writing the dir's first line); an existing dir only with no ticket
#                                            and records that pass the link check
#   grind.sh reviewed <feature-dir> "<## Wave heading>"|<n> <report|"skip: why">  record a wave's review on the ledger
#                                            outside the feature dir; set done refuses while a wave before the newest has none;
#                                            "skip: tier standard" refuses on a critical run
#   grind.sh sync     <feature-dir> [--base <branch>] [--force "<reason>"] [<repo>...]  merge origin/<base> (recorded by
#                                            the first --base) into each integration branch, no ticket: a clean merge commits
#                                            and runs the tests its diff touches (vitest related, the Go packages); a
#                                            conflict or a red test undoes it and asks for a sync ticket; refuses a second
#                                            sync within 24 h without --force; after gate suite, a base change to a file the
#                                            feature changed clears suite and the later gates (gate suite records its base)
#   grind.sh suite    <feature-dir> <name>=<cmd>...  the final suites, one step after another, detached: <name> is
#                                            <repo>:<step> (<step> in a single-repo project), run in its integration worktree,
#                                            logged to evidence/suite/<name>.log and a line of evidence/suite/suite.log (exit,
#                                            minutes against <project>/.agents/suite-budgets, over it a POLISH item); pings
#                                            the user when a step runs past twice its last green time; recheck refuses meanwhile
#   grind.sh budgets  <project-dir>          the proposed <home>/.agents/suite-budgets per grind home (budgets.ts): its lines as
#                                            written, a line per measured step it lacks (median green run + 25%), hand-built
#                                            runs as comments; nothing measured, no line; read-only
#   grind.sh tier     <feature-dir>          "standard" or "critical" and why: the run's diff touches a glob of
#                                            <project>/.agents/critical-paths or adds a screen; read-only
#   grind.sh wave     <feature-dir> <NN>...  append "## Wave <n>" to WAVES.md with its ticket list and four items as TODO,
#                                            add each ticket's worktree <feature>-<NN>-<slug> (slug from its file name) off its
#                                            repo's integration branch, create evidence/<NN>/, set each in-progress, print the
#                                            tests.sh rules; refuses before any of it a finished ticket and what set
#                                            in-progress refuses; writes the heading last, none when the newest unreviewed
#                                            wave lists the same tickets (a rerun)
#   grind.sh merge    <ticket-file>          merge the ticket worktree's branch --no-ff into the worktree holding its repo's
#                                            integration branch; refuses a conflict (aborted, a failed abort said), an index.lock,
#                                            uncommitted changes in either worktree (untracked ones in the ticket's), a merge
#                                            already in progress, a branch already merged, a fix round the pace refuses;
#                                            a failing git (a hook) exits with its code; prints the SHA
#   grind.sh tips     <feature-dir>          "<repo> <integration branch> <tip>" per repo, the SHAs reports cite; read-only
#                                            (gate suite, gate deploy and finish refuse an artifact, DEPLOY.md or the newest
#                                            REVIEW*.html of the feature dir lacking a repo's current tip, or that page
#                                            carrying a screenshot)
#   grind.sh ask      <feature-dir> <n>...   send each open QUESTIONS.md item through notify.ts say grind, then stamp it
#                                            "asked <UTC>"; check and set in-progress refuse while a question of the run
#                                            (past RUN's floor) is unanswered and unsent, or last sent over 12 h ago
#   grind.sh pace     <feature-dir> night|deadline|ask  the user's fix-round pace for this run (default ask), which status
#                                            and live show; night lasts until 08:00 local time, then reads as ask;
#                                            set in-progress, merge and recheck on a 2nd or later "## Fix round": night runs
#                                            it (marking the round "Pace: night"), deadline refuses, ask wants an answered Q:
#                                            cited in the round; under deadline, recheck never refuses for the pace and
#                                            files a stale test of a ticket in a fix round in POLISH.md
#   grind.sh plan     <feature-dir> <NN>...  add tickets of a batch the user approved mid-run (a second /to-tickets) to the
#                                            run's planned tickets (RUN), so they start without an **Origin:** line; refuses
#                                            a needs-triage ticket
#   grind.sh stale    <ticket-file>          tests and journeys still asserting text the ticket removed (stale.ts), each
#                                            covered by tests.sh, its evidence dir or a DECISIONS.md follow-up or not;
#                                            exit 1 on one not covered (recheck refuses then); read-only
# set in-progress also refuses a ticket filed after the run's start (RUN beside the ledger) without an **Origin:** line
# (T:, Q: or gate <name>), and one marked "older than this run" without an answered Q: there; gate refuses while an
# answer naming a prerequisite ("before the MR", "first") has no ticket citing it (questions.ts prereqs).
# merge, recheck, gate and finish refuse while an integration branch holds a commit made outside grind.sh merge since
# the run's start tip (RUN): a first-parent commit that is no merge, touches more than .scratch/, and no other branch holds.
#   grind.sh static   <feature-dir>          scan each repo's integration worktree against the run's diff base (static.ts):
#                                            dead code and dependency vulnerabilities the run adds, written to
#                                            evidence/static/static.md (the first report also kept as first.md), each
#                                            polish line filed in POLISH.md once
#   grind.sh gate     <feature-dir> <gate> <artifact|"skip: why">  record a final gate (static review coverage verify
#                                            fixwave suite deploy journeys replay, in that order; an earlier one missing refuses,
#                                            naming the one due; recording one again clears every later one) beside the ledger;
#                                            a journeys skip cites an answered Q: while the project has a journeys runner;
#                                            static refuses a bug line whose vulnerability no ticket names; a run that
#                                            recorded review before static existed is not due for static
#   grind.sh gate     <feature-dir>          the gates recorded (artifact or skip reason), and the next due; read-only
#   grind.sh evidence <feature-dir> <dest> <file>...  copy wave-review evidence into <feature-dir>/evidence/<dest>/,
#                                            the hidden review's paths cut from text files; prints each path to cite
#   grind.sh findings <feature-dir> <report>  file a review report: each `bug` into its ticket's fix round, each `polish`
#                                            into POLISH.md (findings.ts); a bug with no `- Ticket: <NN>` line writes nothing
#   grind.sh repos    <feature-dir>          repos the tickets touch (multi-repo projects)
#   grind.sh live     <feature-dir>          what runs now: processes inside the project's worktrees (longest first),
#                                            each busy worktree's branch and last commit, the Mac's sleep periods since the
#                                            oldest of them started (macOS), pi subagent sessions written in the last 2 h
#                                            with their last tool call, ticket counts, a rough ETA
#   grind.sh finish   <feature-dir> [branch] refuse while a final gate is missing; then remove the integration
#                                            worktree(s) (branch feature/<feature> or <feature>, or the one named) and
#                                            done tickets' worktrees, when clean and idle; branches stay
#   grind.sh reread   <feature-dir>          record the lockin commit as loaded, after re-reading the pack files that
#                                            status and set name in a NOTICE, and frontier and set in-progress refuse
#                                            over (pi loads skills once per session)
#   grind.sh metrics  <feature-dir>... | --all <project-dir>  gate metrics per feature (tickets, done, fix rounds,
#                                            rechecks, flaky, waves, review findings, spar, questions) and totals; read-only;
#                                            from a feature's Event log also refusals per gate and wall time per done ticket
# Every command but the read-only ones (READ_ONLY at the bottom) appends one line to the Event log (see `logged`),
# refusals and usage errors included.
#   grind.sh selftest                        exercise the commands on temp git repos (both feature dir layouts)
#   grind.sh check    <feature-dir>          fail unless every ticket names exactly one existing repo,
#                                            or when a feature-dir file mentions the hidden wave review,
#                                            or a DECISIONS.md follow-up has no route ("-> ticket NN", POLISH N, QUESTIONS N, docs sync),
#                                            or a route to POLISH N (DECISIONS, QUESTIONS answers) lands on an item not carrying it,
#                                            or two tickets share a number,
#                                            or (a dir with the .link-ids marker `init` or `new` writes) a top-level
#                                            DECISIONS.md bullet or numbered item lacks its T:<feature>#<NN>, a Q:/T: link is
#                                            malformed, or a code fence is unclosed,
#                                            or a QUESTIONS.md Reversal ("reverses Q:<feature>#<n>") omits a record
#                                            `precedent.ts deps` reports for that question that existed before it
# set ... done also removes the ticket's worktree <project>/.worktrees/[<repo>/]<feature>-<NN>[-*] once it is clean and its
# commits are on another branch (the branch stays); every side effect lands before stdout is written.
# recheck's run header carries the hash of tests.sh, and set done compares only runs of the same one, but refuses a new
# tests.sh dropping a command red in the last run of the old one (or before --fresh) its latest fix round does not name; tick --from-evidence
# fills a corpus box's "<N> of <M>" and "<n>" from its row.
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
# Skipped: a huddle seat's raw output (huddle/<seat>/prototype.patch, measure.txt, evidence.txt); on a pack change it
# names grind's own files, which that repo's worktrees hold anyway.
leaks(){ local d=${1%/}; { grep -rIniE 'wave[- ]?review' "$d" 2>/dev/null || true; } | awk -v p="$d/huddle/" 'index($0, p) != 1 || substr($0, length(p) + 1) !~ /^[^\/]+\/(prototype\.patch|measure\.txt|evidence\.txt):/'; }
# The pack files implementers are pointed at, next to this script (installed or in the lockin repo).
pack_leaks(){ local d; d=$(dirname "$0")
  grep -HniE 'wave[- ]?review' "$d/../../agents/implementer.md" "$d/references/implementer-brief.md" "$d/references/ui-gate.md" \
    "$d/../scout/references/journeys.md" 2>/dev/null || true; }
# An implementer logs what its unit leaves to others as "<id> - follow-up for <repo|the user|docs>: <what>"; left
# unrouted, consumers built on the old contract (one run: five follow-ups, four ticketed waves later, retro 2026-11-28).
# Older wordings ("found, not fixed", "note, not built") count too; "no contract follow-up" does not (retro 2026-11-29).
followups(){ [ -f "$1/DECISIONS.md" ] && grep -nIiE 'follow-up for|found[^,]*, not fixed|note, not built' "$1/DECISIONS.md" \
  | grep -viE -- '-> *(ticket [0-9]+|POLISH [0-9]+|QUESTIONS [0-9]+|docs sync)' || true; }
# A draft SOLUTION.md binds nothing (solution-step.md "After the gate"), so a spec or tickets beside one were built on an
# unapproved how. Prints the draft path, or nothing.
draft_solution(){ local s=$1/SOLUTION.md; [ -f "$s" ] && ! grep -q '^Approved: yes' "$s" \
  && { [ -f "$1/spec.md" ] || ls "$1"/issues/[0-9]*.md >/dev/null 2>&1 || ls "$1"/[0-9]*.md >/dev/null 2>&1; } && echo "$s" || true; }
DRAFT_FIX="Finish its Solution gate (solution-step.md, 4): the user approves it and the file says Approved: yes."
# The run's records that implementers must not read (wave reviews, LEDGER, GATES.tsv, EVENTS.tsv) sit outside the
# feature dir, in <home>/.scratch/.wave-review/<feature>/, home being the checkout that owns .worktrees/.
# A feature dir tracked inside the integration worktree once kept them inside that worktree: finish refused it for
# untracked files, or, with them git-ignored, removing it deleted the Event log and the gate list.
# A run started before that moves its records out the first time it names the dir, merged into the records already
# there: one run wrote its wave reports to the main checkout while its LEDGER stayed in the worktree, so set done
# refused every reviewed wave and finish would have deleted the LEDGER.
ledger_dir(){ local fd p new old; fd=$(cd "$1" && pwd -P); p=$(dirname "$fd")
  new="$(home_of "$fd")/$(basename "$p")/.wave-review/$(basename "$fd")"; old="$p/.wave-review/$(basename "$fd")"
  if [ "$old" != "$new" ] && [ -d "$old" ]; then merge_ledger "$old" "$new" >/dev/null 2>&1 || true; fi
  echo "$new"; }
# Move the old ledger dir's files into the new one: a file only there moves; a record file (LEDGER, GATES.tsv,
# EVENTS.tsv) gains the old lines it lacks, old ones first (they predate the move), paths into the old dir pointed at
# the new one; a report both hold that differs stays as <name>.from-worktree. Each old file goes only once it landed, so
# an interrupted merge reruns with the next command and adds no duplicate line. Commands run at once (a wave's
# implementers) merge under a mkdir lock, treated as stale after about 2 s.
merge_ledger(){ local o=$1 n=$2 r f lock=$2.merging i
  mkdir -p "$(dirname "$n")"
  for i in $(seq 40); do mkdir "$lock" 2>/dev/null && break; sleep 0.05; done
  if [ -d "$o" ]; then mkdir -p "$n"
    (cd "$o" && find . -type f) | while IFS= read -r r; do r=${r#./}; f=$n/$r
      case $r in
        LEDGER|GATES.tsv|EVENTS.tsv) [ -e "$f" ] || : > "$f"
          O="$o/" N="$n/" awk 'function fix(s,  o, out, i) { o = ENVIRON["O"]; out = ""
              while ((i = index(s, o)) > 0) { out = out substr(s, 1, i - 1) ENVIRON["N"]; s = substr(s, i + length(o)) } return out s }
            { $0 = fix($0) } !seen[$0]++' "$o/$r" "$f" > "$f.tmp" && mv "$f.tmp" "$f" && rm "$o/$r" ;;
        *) if [ ! -e "$f" ]; then mkdir -p "$(dirname "$f")" && mv "$o/$r" "$f"
           elif cmp -s "$o/$r" "$f"; then rm "$o/$r"
           else mv "$o/$r" "$f.from-worktree"; fi ;;
      esac
    done
    find "$o" -depth -type d -empty -delete; rmdir "$(dirname "$o")" 2>/dev/null || true  # .wave-review, once no feature's records are left
  fi
  rmdir "$lock" 2>/dev/null || true; }
# Each wave's review goes on the ledger (wave-review.md, Secrecy); set done refuses while a wave before the newest has
# none. One run ran waves 14-28 unreviewed, the third run to drift so (retro 2026-12-05).
ledger_of(){ echo "$(ledger_dir "$1")/LEDGER"; }
unreviewed(){ local w="$1/WAVES.md" l; [ -f "$w" ] || return 0; l=$(ledger_of "$1")
  grep -E '^## Wave' "$w" | sed '$d' | awk -v l="$l" 'BEGIN{FS="\t"; while ((getline x < l) > 0) { split(x, a, "\t"); r[a[1]]=1 }} !($0 in r)'; }
UNREVIEWED_FIX='Review each listed wave (references/wave-review.md), then record it: grind.sh reviewed <feature-dir> "<heading, as in WAVES.md>" <report path>; a wave no user or caller can observe records "skip: <reason>".'

# A route must land on what carries it: POLISH.md renumbered mid-run sent six follow-ups and two answers to unrelated,
# finished items, so nobody built them (retro 2026-12-05). polish_routes.ts lists each miss.
misroutes(){ node "$(dirname "$0")/polish_routes.ts" "$1" || true; }
# Link IDs let scripts follow references between records that lived only as prose (question numbers, tickets).
# A dir opts in through this marker, which `init` writes when a skill creates a feature dir (tactics, to-spec,
# genre) and `new` with a dir's first ticket, while the dir's records already pass links.ts: tactics records answers
# before any ticket exists, and a dir from before Link IDs, whose old lines would fail check on every line (a multi-repo
# run cannot start while check fails), stays out. links.ts lists each malformed or missing link.
LINK_MARKER=.link-ids
# A node checker's report (exit 1 with one line per problem); one failing without a report (a crash) is reported with its
# error, so check never passes on a checker that did not run. Its warnings go to stderr as they came.
checker_report(){ local c=0 out e; e=$(mktemp); out=$(node "$@" 2>"$e") || c=$?
  if [ "$c" = 0 ] || { [ "$c" = 1 ] && [ -n "$out" ]; }; then cat "$e" >&2; [ -z "$out" ] || echo "$out"
  else echo "$(basename "$1") ${*:2} failed (exit $c) without a report: $(grep -m1 -E 'Error' "$e" || head -1 "$e")"; fi
  rm -f "$e"; }
bad_links(){ [ -f "$1/$LINK_MARKER" ] || return 0; checker_report "$(dirname "$0")/links.ts" "$1"; }
has_tickets(){ ls "$(issues_dir "$1")" 2>/dev/null | grep -qE '^[0-9]+-.*\.md$'; }
opt_in(){ [ ! -e "$1/$LINK_MARKER" ] && node "$(dirname "$0")/links.ts" "$1" >/dev/null 2>&1 || return 0
  echo 'Link IDs on: DECISIONS.md lines start with T:<feature>#<NN>, citations use Q:<feature>#<n>; grind.sh check enforces them.' > "$1/$LINK_MARKER"; }
LINKS_FIX='Start each top-level DECISIONS.md bullet with its ticket'"'"'s Link ID ("- T:<feature>#<NN> - <question> - <decision> - <why>", T:<feature>#00 before any ticket exists), cite an answer as Q:<feature>#<n> and a ticket as T:<feature>#<NN>; a commit sha or a session id may follow.'
# Reversal: a QUESTIONS.md answer carrying `reverses Q:<feature>#<n>` (any case, optional colon or brackets) lists the
# Link ID of every record `precedent.ts deps` reports for that question, so no record that relied on the old answer is
# forgotten. Opted-in dirs only, as for Link IDs: a dir without the marker passes check as before. Node starts only for
# a Reversal.
bad_reversals(){ [ -f "$1/$LINK_MARKER" ] || return 0
  grep -qiE 'reverses[[:space:]]*:?[[:space:]]*\[?[[:space:]]*Q:' "$1/QUESTIONS.md" 2>/dev/null || return 0
  checker_report "$(dirname "$0")/../lore/scripts/precedent.ts" check "$1"; }
REVERSAL_FIX='List each missing Link ID in the Reversal'"'"'s QUESTIONS.md item, with the user'"'"'s call on it ("dependents: T:<feature>#<NN> (keep), Q:<feature>#<n> (changes -> ticket NN)"); a question it cannot find is a typo in its Link ID.'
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

# pi loads skills once per session, so a 19 h orchestrator never saw the pack edits made mid-run (a 93-ticket run, retro
# 2026-12-07). The feature dir keeps the lockin commit its run loaded; status and set name what changed since, and frontier
# and set in-progress refuse until reread: the notice alone was printed 14 times to a session that never reread, and it
# then launched a wave against a rule it had not loaded (retro 2026-12-10).
LOCKIN_REPO=${GRIND_LOCKIN_REPO:-$(git -C "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")" rev-parse --show-toplevel 2>/dev/null || true)}
PACK_PATHS=(skills/grind agents skills/scout/references/journeys.md)
lockin_head(){ [ -n "$LOCKIN_REPO" ] && git -C "$LOCKIN_REPO" rev-parse HEAD 2>/dev/null; }
pack_notice(){ # <feature-dir> [refuse]: with refuse, a change prints as a refusal and returns 1
  local fd=$1 f head old changed; f="$1/.lockin-rev"
  [ -d "$fd" ] && head=$(lockin_head) || return 0
  [ -s "$f" ] || { echo "$head" > "$f"; return 0; }
  old=$(head -1 "$f"); [ "$old" != "$head" ] || return 0
  changed=$(git -C "$LOCKIN_REPO" diff --name-only "$old" HEAD -- "${PACK_PATHS[@]}" 2>/dev/null | sed "s|^|  $LOCKIN_REPO/|") \
    || changed="  every file under ${PACK_PATHS[*]} in $LOCKIN_REPO (recorded commit $old is not in its history)"
  [ -n "$changed" ] || return 0
  { echo "$([ -n "${2:-}" ] && echo REFUSED || echo NOTICE): the lockin pack changed since this run loaded it ($old):"; echo "$changed"
    echo "re-read them, then grind.sh reread $fd"; } >&2
  [ -z "${2:-}" ]
}
cmd_reread(){
  local head; [ -d "${1:-}" ] || { echo "usage: grind.sh reread <feature-dir>" >&2; return 1; }
  head=$(lockin_head) || { echo "no lockin git repo found beside grind.sh" >&2; return 1; }
  echo "$head" > "$1/.lockin-rev"; echo "recorded lockin $head as loaded"
}

# One TypeScript pass reads every ticket for status, frontier and status --json: the grep pipelines per field per
# ticket took 5.8 s on a 93-ticket run, too slow for a script or the pi Board to poll.
tickets(){ [ -d "${2:-}" ] || { echo "usage: grind.sh status [--json] <feature-dir> | frontier <feature-dir>" >&2; return 1; }
  node "$(dirname "$0")/status.ts" "$1" "$2"; }
# --json before or after the dir: written after it, the table once came back with exit 0
cmd_status(){ local m=table; [ "${1:-}" != --json ] || { m=json; shift; }; [ "${2:-}" != --json ] || { m=json; set -- "$1"; }
  [ $# = 1 ] || set -- ""; tickets "$m" "$1" || return $?
  [ "$m" = json ] || [ -z "$1" ] || { echo "pace: $(pace_shown "$1") ($(pace_says "$(pace_of "$1")"); grind.sh pace sets it)"; user_asks "$1"
    node "$(dirname "$0")/trace.ts" alerts "$1" 2>/dev/null || true; }; }  # past 2x the estimate, or more tickets outside the spec (Q:replay-20261220#11)
# The user's messages in the run's sessions (the Event log's) since its first line: a resumed orchestrator never saw two
# asks made in the session before (retro 2026-12-10). Best effort: no Event log or no Node prints nothing.
user_asks(){ local ev ids out
  ev=$(events_of "$1" 2>/dev/null) && [ -s "$ev" ] || return 0
  ids=$(cut -f6 "$ev" | grep . | sort -u) || return 0
  # shellcheck disable=SC2086 # one argument per session id
  out=$(node "$(dirname "$0")/../replay/scripts/sessions.ts" asks --after "$(head -1 "$ev" | cut -f1)" $ids 2>/dev/null) || return 0
  [ -z "$out" ] || printf '\n== the user'"'"'s messages in this run'"'"'s sessions since it began (read each; a resumed session never saw them)\n%s\n' "$out"
}
# On an overloaded host (Q:lockin-cost#2) the wave shrinks by itself: half the ready tickets, never none.
cmd_frontier(){ local out n k; out=$(tickets frontier "${1:-}") || return
  [ -n "$out" ] || return 0
  if overloaded; then n=$(printf '%s\n' "$out" | wc -l | tr -d ' '); k=$(( (n + 1) / 2 ))
    echo "host overloaded ($(host | awk '{print "load " $1 " on " $2 " CPUs, memory free " $3 "%"}')): this wave takes $k of the $n ready tickets" >&2
    printf '%s\n' "$out" | head -n "$k"
  else printf '%s\n' "$out"; fi; }

cmd_set(){
  [ -f "${1:-}" ] && [ -n "${2:-}" ] || { echo "usage: grind.sh set <ticket-file> <status>" >&2; return 1; }
  local f=$1 st=$2 out sk=""
  # A standard run reviews no wave (SKILL.md, Wave review), so its record is bookkeeping: set done writes the skip for each
  # earlier wave itself; forgetting it by hand refused set done in each standard run so far (retro 2026-12-21).
  if echo "$st" | grep -qi done; then local fdx h; fdx=$(feature_of "$f"); sk=$(unreviewed "$fdx")
    if [ -n "$sk" ] && [ -z "$(tier_reasons "$fdx")" ]; then mkdir -p "$(ledger_dir "$fdx")"
      while IFS= read -r h; do printf '%s\t%s\t%s\n' "$h" "skip: tier standard" "$(date '+%Y-%m-%dT%H:%M')" >> "$(ledger_of "$fdx")"; done <<< "$sk"
    else sk=""; fi; fi
  set_refusal "$f" "$st" || return 1
  grep -qiE '^\**Status:' "$f" \
    && sed -i '' -E "s/^(\**Status:\**[[:space:]]*).*/\1$st/" "$f" \
    || printf '\n**Status:** %s\n' "$st" >> "$f"
  # every side effect before the first line printed (logged also holds stdout until the Event log line is written)
  if echo "$st" | grep -qi done; then out=$(drop_worktrees "$f"); fi
  echo "set $(num_of "$f") -> $st"; [ -z "${out:-}" ] || echo "$out"
  [ -z "$sk" ] || echo "recorded skip: tier standard (a standard run): $(paste -sd, - <<< "$sk")"
}

# The run's start, beside the ledger (RUN: started <UTC>, tickets <NN ...>, questions <highest item>), written by the
# first set in-progress: what was filed or asked after it is the run's own and passes the Origin and question gates.
# A run already under way when RUN came in takes its start from the Event log, its tickets less those `new` filed since,
# and the questions it holds now.
run_of(){ echo "$(ledger_dir "$1")/RUN"; }
run_field(){ awk -F'\t' -v k="$2" '$1 == k {print $2; exit}' "$(run_of "$1")" 2>/dev/null || true; }
ensure_run(){ local fd=$1 f ev st late x n ts="" q
  f=$(run_of "$fd"); [ ! -s "$f" ] || return 0
  ev=$(events_of "$fd"); st=$(awk -F'\t' '$2 == "set in-progress" && $4 == 0 {print $1; exit}' "$ev" 2>/dev/null || true)
  [ -z "$st" ] || late=$(awk -F'\t' -v s="$st" '$2 == "new" && $4 == 0 && $1 > s {print $3 + 0}' "$ev" 2>/dev/null || true)
  for x in "$(issues_dir "$fd")"/[0-9]*.md; do [ -e "$x" ] || continue; n=$(num_of "$x")
    printf '%s\n' "${late:-}" | grep -qx "$((10#$n))" || ts="$ts${ts:+ }$n"; done
  q=$(node "$(dirname "$0")/questions.ts" max "$fd" 2>/dev/null) || q=0
  mkdir -p "$(dirname "$f")"
  printf 'started\t%s\ntickets\t%s\nquestions\t%s\n' "${st:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}" "$ts" "$q" > "$f.$$" && mv "$f.$$" "$f"
  repo_dirs "$fd" | while IFS= read -r x; do run_tip "$fd" "$x" >/dev/null || true; done; }

# A repo's integration tip when the run started: "tip\t<sha>\t<repo>" lines in RUN, written with it, and for a repo
# whose integration branch came later (or a run from before them), the first time one is asked for. None without RUN.
run_tip(){ local f=$(run_of "$1") t br; [ -s "$f" ] || return 1
  t=$(awk -F'\t' -v r="$2" '$1 == "tip" && $3 == r {print $2; exit}' "$f")
  if [ -z "$t" ]; then br=$(integration_branch "$2" "$(basename "$(cd "$1" && pwd -P)")" 2>/dev/null) || return 1
    t=$(git -C "$2" rev-parse "refs/heads/$br") && printf 'tip\t%s\t%s\n' "$t" "$2" >> "$f" || return 1; fi
  echo "$t"; }
# Commits on an integration branch made outside grind.sh merge: the orchestrator committed a test fix itself in a chain
# whose gate it piped through `| tail -1`, then wrote that ticket's tests.sh too (a 12-ticket round; prose since
# 2026-11-27). "<short sha> <subject>" per first-parent commit since the run's start tip that is no merge, touches more
# than .scratch/ (the run's own records, committed on the branch when the feature dir lives there) and that no other
# branch, remote-tracking branch or tag holds: base commits a fast-forward brought in (after the feature merged into
# its base) are held by the base, a ticket's commits are behind its merge, and ticket branches cut later do not count.
plain_commits(){ local repo=$1 br=$2 start=$3 feat=$4 c
  git -C "$repo" rev-list --first-parent --no-merges "refs/heads/$br" --not "$start" --exclude="$br" --exclude="$feat-*" --branches \
    --exclude="*/$br" --exclude="*/$feat-*" --remotes --tags 2>/dev/null | while read -r c; do
    git -C "$repo" diff-tree --no-commit-id --name-only -r "$c" | grep -qv '^\.scratch/' && git -C "$repo" log -1 --format='%h %s' "$c" | cut -c1-120
  done || true; }
# Review pages carried a screenshot per requirement, hours of shots the user never opened; he reads the change list and
# how to check each (Q:replay-20261220#5). <what> <feature-dir>: refuse while the newest REVIEW*.html holds an image.
shots_refusal(){ local x s; x=$(ls -t "$2"/REVIEW*.html 2>/dev/null | head -1); [ -n "$x" ] || return 0
  s=$(grep -oiE '<img[^>]*>|url\(data:image[^)]{0,40}' "$x" | cut -c1-120) || return 0
  echo "$1: $(basename "$x") carries $(wc -l <<< "$s" | tr -d ' ') screenshot(s); it holds the change list and how to check each, no image:" >&2
  sed 's/^/  /' <<< "$s" >&2; return 1; }
# <what> ("merge refused", "gate review refused") <feature-dir> [<repo>]: refuse, on stderr, while an integration branch
# (every repo's, or the one named) holds such a commit.
plain_refusal(){ local what=$1 fd=$2 feat r br st pc out=""
  [ -s "$(run_of "$fd")" ] || return 0; feat=$(basename "$(cd "$fd" && pwd -P)")
  while IFS= read -r r; do
    br=$(integration_branch "$r" "$feat" 2>/dev/null) && st=$(run_tip "$fd" "$r") || continue
    pc=$(plain_commits "$r" "$br" "$st" "$feat"); [ -z "$pc" ] || out="$out$(printf '%s\n' "$pc" | sed "s|^|$br in $(basename "$r") (run start ${st:0:8}): |")"$'\n'
  done < <(if [ -n "${3:-}" ]; then echo "$3"; else repo_dirs "$fd"; fi)
  [ -n "$out" ] || return 0
  echo "$what: a commit made outside grind.sh merge sits on an integration branch since the run started: ${out%%$'\n'*}" >&2
  printf '%s' "$out" | sed 1d | sed 's/^/  /' >&2
  echo "Only grind.sh merge writes an integration branch: file the change as a ticket (grind.sh new $fd <slug>, its **Origin:** gate <name> or T:<feature>#<NN>) and build it through grind.sh wave and an implementer; then take the commit off the branch (git reset --hard <sha>^ in its worktree while it is the tip; a revert is one more such commit)." >&2
  return 1; }

# A second /to-tickets batch the user approved mid-run (a phase 2, a spec change) joins the run's planned tickets, so its
# tickets need no **Origin:** line; a needs-triage ticket is a finding awaiting the user's pick and stays out.
ORIGIN_TODO='**Origin:** <T:<feature>#<NN> (a split) | Q:<feature>#<n> (an answer or the user'"'"'s pick) | gate <name>>'
cmd_plan(){
  local fd=${1:-} n f x add=""; shift 2>/dev/null || true
  [ -d "$fd" ] && [ $# -ge 1 ] || { echo "usage: grind.sh plan <feature-dir> <NN>..." >&2; return 1; }
  for n in "$@"; do
    [[ $n =~ ^[0-9]+$ ]] || { echo "plan refused: '$n' is no ticket number" >&2; return 1; }
    f=""; for x in "$(issues_dir "$fd")"/[0-9]*.md; do [ -e "$x" ] && [ $((10#$(num_of "$x"))) = $((10#$n)) ] && f=$x; done
    [ -n "$f" ] || { echo "plan refused: no ticket $n in $fd" >&2; return 1; }
    ! grep -qiE '^\**Status:\**[[:space:]]*needs-triage' "$f" \
      || { echo "plan refused: ticket $n is needs-triage, a finding that waits for the user's pick (SKILL.md, Scope), not part of an approved batch" >&2; return 1; }
    add="$add $(num_of "$f")"; done
  ensure_run "$fd"
  local r; r=$(run_of "$fd"); x=$(printf '%s\n' $(run_field "$fd" tickets) $add | awk '!s[$0]++' | paste -sd' ' -)
  awk -F'\t' -v t="$x" 'BEGIN{OFS="\t"} $1 == "tickets" {$2 = t} {print}' "$r" > "$r.$$" && mv "$r.$$" "$r"
  for n in $add; do for f in "$(issues_dir "$fd")/$n"-*.md; do grep -vxF "$ORIGIN_TODO" "$f" > "$f.$$" || true; cat "$f.$$" > "$f"; rm -f "$f.$$"; done; done
  echo "planned in this run:$add"; }

# Questions of the run (numbered above RUN's floor) unanswered and never sent, or sent over 12 h ago (questions.ts open).
unsent(){ [ -f "$(run_of "$1")" ] || return 0; checker_report "$(dirname "$0")/questions.ts" open "$1" "$(run_field "$1" questions)"; }
UNSENT_FIX='Send each with grind.sh ask <feature-dir> <n>... (Telegram, then its "asked <time>" stamp), and keep building what it does not block; send one again the same way when it is 12 h old with no answer.'

# A ticket filed after the run started was built without the user's pick four times in one run (an older defect each,
# 12.5 h for one of them; retro 2026-12-13), against a Scope rule that was prose since 2026-11-20.
ORIGIN_GATES="static review coverage verify fixwave suite deploy journeys replay recheck sync"
origin_refusal(){ local f=$1 fd feat n o q
  fd=$(feature_of "$f"); feat=$(basename "$(cd "$fd" && pwd -P)"); n=$(num_of "$f")
  o=$(grep -iE '^\**Origin:' "$f" | head -1 | sed -E 's/^\**Origin:\**[[:space:]]*//' || true)
  if [ -f "$(run_of "$fd")" ] && [[ " $(run_field "$fd" tickets) " != *" $n "* ]] \
    && ! printf '%s' "$o" | grep -qE "(^|[[:space:](])([TQ]:[A-Za-z0-9._-]+#[0-9]+|gate ($(echo $ORIGIN_GATES | tr ' ' '|'))([^a-z]|\$))"; then
    echo "$(basename "$f"): not started, it was filed after this run started ($(run_field "$fd" started)) and has no **Origin:** line naming where it came from." >&2
    echo "Add \"**Origin:** T:$feat#<NN>\" (split from that ticket), \"Q:$feat#<n>\" (an answer or the user's pick) or \"gate <name>\" (a final gate's fix: $ORIGIN_GATES); any other finding stays needs-triage for the user's pick (SKILL.md, Scope)." >&2
    return 1; fi
  q=$(printf '%s' "$o" | grep -oE "Q:$feat#[0-9]+" | head -1 | grep -oE '[0-9]+$' || true)
  # POLISH.md is an after-MR list the user picks from at Gate 4: every polish finding opened a fix round, and a
  # week went on polish loops (Q:replay-20261220#1). A ticket filed mid-run whose Origin or slug names polish needs the pick.
  if [ -f "$(run_of "$fd")" ] && [[ " $(run_field "$fd" tickets) " != *" $n "* ]] \
    && { printf '%s' "$o" | grep -qiw polish || [[ $(basename "$f") == *[Pp]olish* ]]; } \
    && { [ -z "$q" ] || ! node "$(dirname "$0")/questions.ts" answered "$fd" "$q"; }; then
    echo "$(basename "$f"): not started, it builds POLISH items, which wait for the user's pick at Gate 4 (REVIEW.html lists them): its **Origin:** cites no answered Q:$feat#<n>." >&2
    echo "Leave it until the user picks; then cite the pick: \"**Origin:** Q:$feat#<n>\"." >&2
    return 1; fi
  if grep -qi 'older than this run' "$f" && { [ -z "$q" ] || ! node "$(dirname "$0")/questions.ts" answered "$fd" "$q"; }; then
    echo "$(basename "$f"): not started, it fixes something older than this run, which only the user's pick brings into it: its **Origin:** line cites no answered Q:$feat#<n>." >&2
    echo "Leave it needs-triage and list it in the end-of-run ask (SKILL.md, Scope); once the user picks it, cite that answer: \"**Origin:** Q:$feat#<n>\"." >&2
    return 1; fi; }

# The fix-round pace is the user's call per run (Q:replay-20261213#4): `night` runs every round, `deadline` none past the
# first, `ask` (the default) a second or later round only with the user's answer cited in it. About ten second rounds
# in one run were each asked by hand, some while the user slept.
# PACE: "<pace>\t<set UTC>[\t<until epoch>]". `night` lasts until the next 08:00 local time (the user: "at night let it run
# on its own until morning"), then reads as `ask`; a PACE without its end (none written so) reads as `ask` too.
pace_file(){ echo "$(ledger_dir "$1")/PACE"; }
pace_of(){ local f p u; f=$(pace_file "$1"); [ -s "$f" ] || { echo ask; return; }
  IFS=$'\t' read -r p _ u < "$f" || true
  if [ "$p" = night ] && ! [ "${u:-0}" -gt "$(date +%s)" ] 2>/dev/null; then echo ask; else echo "${p:-ask}"; fi; }
# "night until <local time>" while a night pace runs, else the pace alone
pace_shown(){ local p u; p=$(pace_of "$1"); [ "$p" = night ] || { echo "$p"; return; }
  u=$(cut -f3 "$(pace_file "$1")"); echo "night until $(date -r "$u" '+%Y-%m-%d %H:%M' 2>/dev/null || date -d "@$u" '+%Y-%m-%d %H:%M')"; }
pace_says(){ case $1 in
  night) echo "a fix round past the first starts without asking, until 08:00" ;;
  deadline) echo "no fix round past the first: its finding goes to POLISH.md or a needs-triage ticket; a stale test of a ticket in a fix round goes to POLISH.md by itself, and recheck never refuses for the pace" ;;
  *) echo "a fix round past the first starts only with the user's answer, its Q: cited in the round" ;; esac; }
# the next 08:00 local time, as an epoch second
next_morning(){ local t; t=$(date -j -v8H -v0M -v0S +%s 2>/dev/null || date -d 'today 08:00' +%s)
  [ "$t" -gt "$(date +%s)" ] || t=$((t + 86400)); echo "$t"; }
cmd_pace(){
  [ -d "${1:-}" ] && [ $# = 2 ] && [[ $2 =~ ^(night|deadline|ask)$ ]] || { echo "usage: grind.sh pace <feature-dir> night|deadline|ask" >&2; return 1; }
  local f; f=$(pace_file "$1"); mkdir -p "$(dirname "$f")"
  printf '%s\t%s%s\n' "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$([ "$2" != night ] || printf '\t%s' "$(next_morning)")" > "$f"
  echo "pace: $(pace_shown "$1") ($(pace_says "$2"))"; }
# A fix round heading: "## Fix round" or "## Fix round <n>...", never "## Fix rounds".
FIXROUND='^## Fix round([^[:alnum:]]|$)'
# The last fix round's section of a ticket file.
last_round(){ awk '/^## /{x=0} /^## Fix round([^[:alnum:]]|$)/{x=1; s=""} x{s=s $0 "\n"} END{printf "%s", s}' "$1"; }
# Why a ticket's second or later fix round may not run under this run's pace, on stderr, exit 1; <what> starts the
# message ("not started", "merge refused", "recheck refused"). Every fix round passes set in-progress, merge and recheck
# (a red recheck's round relaunched an in-progress ticket with no set call). A round that passed under `night` is marked
# "Pace: night" in its section, so the morning's `ask` does not stop its merge; PACE_MARK=0 checks without marking.
fixround_refusal(){ local f=$1 what=${2:-not started} k fd feat q
  k=$(grep -cE "$FIXROUND" "$f" || true); [ "$k" -ge 2 ] || return 0
  last_round "$f" | grep -q '^Pace: night (' && return 0
  fd=$(feature_of "$f"); feat=$(basename "$(cd "$fd" && pwd -P)")
  case $(pace_of "$fd") in
    night) [ "${PACE_MARK:-1}" = 1 ] || return 0  # wave's checks before any side effect mark nothing
      awk -v m="Pace: night ($(date -u +%Y-%m-%dT%H:%MZ)): this round ran without asking." '
        { l[NR] = $0 } /^## /{ e = 0 } /^## Fix round([^[:alnum:]]|$)/{ e = NR } e { last = NR }
        END { while (last > 0 && l[last] == "") last--; for (i = 1; i <= NR; i++) { print l[i]; if (i == last) print "\n" m } }' "$f" > "$f.pace" \
        && cat "$f.pace" > "$f"; rm -f "$f.pace"; return 0 ;;
    deadline) echo "$(basename "$f"): $what, fix round $k and this run's pace is deadline: no fix round past the first." >&2
      echo "Route the finding: a POLISH.md item, or a needs-triage ticket (grind.sh new); then set this ticket done on its last green recheck, or needs-human with what is left." >&2
      return 1 ;;
  esac
  for q in $(last_round "$f" | grep -oE "Q:$feat#[0-9]+" | grep -oE '[0-9]+$' || true); do
    node "$(dirname "$0")/questions.ts" answered "$fd" "$q" && return 0; done
  echo "$(basename "$f"): $what, fix round $k needs the user's go (this run's pace is ask): its section cites no answered Q:$feat#<n>." >&2
  echo "Ask (grind.sh ask), then cite the answer in the round (\"Asked for by the user (Q:$feat#<n>).\"); or the user sets the pace (grind.sh pace <feature-dir> night|deadline)." >&2
  return 1; }

# Why <ticket-file> may not take <status>, on stderr, exit 1; nothing when it may. wave runs it for every ticket before
# any side effect.
set_refusal(){
  local f=$1 st=$2 open bare leak
  if [ "$st" = in-progress ]; then pack_notice "$(feature_of "$f")" refuse || return 1; fi
  local dr; dr=$(draft_solution "$(feature_of "$f")")
  if [ -n "$dr" ] && [ "$st" = in-progress ]; then echo "$(basename "$f"): not started, $dr is a draft (no Approved: yes line)." >&2; echo "$DRAFT_FIX" >&2; return 1; fi
  if [ "$st" = in-progress ]; then
    ensure_run "$(feature_of "$f")"
    origin_refusal "$f" || return 1
    fixround_refusal "$f" || return 1
    local us; us=$(unsent "$(feature_of "$f")")
    if [ -n "$us" ]; then echo "$(basename "$f"): not started, a question of this run is unsent, or unanswered 12 h after its send:" >&2; echo "$us" >&2; echo "$UNSENT_FIX" >&2; return 1; fi
  fi
  # perf-gate.md: the four boxes and any Budget run rows live under ## Perf in the ticket
  if echo "$st" | grep -qi done && grep -qiE '^(\*\*Perf:\*\*|Perf:)[[:space:]]*required' "$f" && ! grep -q '^## Perf' "$f"; then
    echo "$(basename "$f"): not done, it is Perf: required and has no ## Perf section (perf-gate.md, \"The four boxes\")." >&2; return 1; fi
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
  # done means the orchestrator reran the proof itself; implementers reported green tests that were red or never ran (the user, 2026-12-02).
  local rl; rl="$(feature_of "$f")/evidence/$(num_of "$f")/recheck.log"
  if echo "$st" | grep -qi done && ! { [ -f "$rl" ] && [ "$(tail -1 "$rl")" = "recheck: pass" ]; }; then
    echo "$(basename "$f"): not done, no passing recheck at $rl" >&2
    echo "After the merge, rerun the implementer's tests yourself: grind.sh recheck <ticket-file> <integration worktree> '<cmd>' ..." >&2
    return 1
  fi
  local fk; fk=$(echo "$st" | grep -qi done && flaky_unnamed "$rl" "$(feature_of "$f")" || true)
  if [ -n "$fk" ]; then
    echo "$(basename "$f"): not done, a red run went green on the rerun at the same commit and FLAKY.md names none of its traces: $(printf '%s\n' "$fk" | paste -sd' ' -)" >&2
    echo "$FLAKY_FIX" >&2
    return 1
  fi
  local dropped; dropped=$(echo "$st" | grep -qi done && recheck_dropped "$rl" "$f" || true)
  if [ -n "$dropped" ]; then
    echo "$(basename "$f"): not done, the last recheck left out commands an earlier one ran:" >&2
    echo "$dropped" >&2
    echo "Rerun the whole set (grind.sh recheck), or start over with --fresh only after a fix round changed the tests; a red command a fix round drops on purpose is named in that round, with why." >&2
    return 1
  fi
  if echo "$st" | grep -qi done && bare=$(unproven "$f") && [ -n "$bare" ]; then
    echo "$(basename "$f"): not done, ticked boxes without a Proof: line:" >&2
    echo "$bare" >&2
    echo "Add each box's proof from the implementer's acceptance field (grind.sh tick <file> <n> <proof>), or reopen the box." >&2
    return 1
  fi
  # Rules proven on the wordings the implementer thought of left the defect in other wordings of the same data, five
  # fix rounds in one run (retro 2026-12-10); only a count over the whole output shows a match the rule never made.
  local nores; nores=$(echo "$st" | grep -qi done && grep -nE '^[[:space:]]*[-*] \[[xX]\] Corpus:' "$f" | grep -vE 'residual .+: [0-9]+' || true)
  if [ -n "$nores" ]; then
    echo "$(basename "$f"): not done, the corpus box names no residual count:" >&2
    echo "$nores" >&2
    echo 'Count the defect over the whole built output with a pattern broader than the rule, and write "residual <pattern>: <n>" in the box (references/corpus-gate.md, step 3).' >&2
    return 1
  fi
}

# A done ticket's worktree is dead weight (a node_modules or Go build copy each): the journeys run held 53 GB of them
# and ran the disk under 1 GB, and the cleanup by name that followed removed another feature's worktrees (retro
# 2026-12-04). Removed here, by the ticket's own name, once clean and merged elsewhere; the branch stays.
# The root is home_of, as for live and finish: with project_of a feature dir inside a worktree found nothing, and 67
# merged worktrees held 32 GB (a 93-ticket run, retro 2026-12-07).
# A ticket's worktrees: <home>/.worktrees/[<repo>/]<feature>-<NN>-<slug>, or <feature>-<NN> with no slug (21 of one run's
# were never removed). A plain dir there is none: inside the main checkout, rev-parse called it a worktree.
ticket_worktrees(){
  local fd feat n proj repo w
  fd=$(feature_of "$1"); feat=$(basename "$fd"); n=$(num_of "$1"); proj=$(home_of "$fd"); repo=$(repo_of "$1")
  for w in ${repo:+"$proj/.worktrees/$repo/$feat-$n" "$proj/.worktrees/$repo/$feat-$n-"*} "$proj/.worktrees/$feat-$n" "$proj/.worktrees/$feat-$n-"*; do
    [ ! -e "$w/.git" ] || echo "$w"
  done
}
# The git repo holding a ticket's code: the project (single-repo) or <project>/<its Repo line>.
# Single-repo: the project folder is a git repo and no ticket's Repo line names a repo of its own inside it. A project
# folder that is itself a repo of docs and tickets (shared with a second developer) holding the code repos as nested,
# ignored checkouts stays multi-repo: one such workspace was read as single-repo, so merges would have gone to the docs.
single_repo(){ local proj=$1 fd=$2 r; git -C "$proj" rev-parse --show-toplevel >/dev/null 2>&1 || return 1
  for r in $(cmd_repos "$fd"); do [ "$(git -C "$proj/$r" rev-parse --show-toplevel 2>/dev/null)" = "$proj/$r" ] && return 1; done
  return 0; }
ticket_repo(){ local fd proj; fd=$(feature_of "$1"); proj=$(home_of "$fd")
  if single_repo "$proj" "$fd"; then echo "$proj"; else echo "$proj/$(repo_of "$1")"; fi; }
# Every repo of a feature: the project itself, or each repo its tickets name.
repo_dirs(){ local proj; proj=$(home_of "$1")
  if single_repo "$proj" "$1"; then echo "$proj"; else cmd_repos "$1" | sed "s|^|$proj/|"; fi; }
# A repo's integration branch for a feature, feature/<feature> or <feature> (multi-repo.md), as finish names it.
integration_branch(){ local b; for b in "feature/$2" "$2"; do
  git -C "$1" rev-parse -q --verify "refs/heads/$b" >/dev/null && { echo "$b"; return 0; }; done; return 1; }
# The checkout (main or a worktree) that has <branch> checked out, or nothing.
integration_worktree(){ git -C "$1" worktree list --porcelain | awk -v b="branch refs/heads/$2" '/^worktree /{w=substr($0,10)} $0==b{print w}'; }

drop_worktrees(){
  local w own why
  ticket_worktrees "$1" | while IFS= read -r w; do
    own=$(git -C "$w" symbolic-ref -q --short HEAD || true); why=""
    [ -z "$(git -C "$w" status --porcelain)" ] || why="uncommitted or untracked files"
    [ -n "$why" ] || git -C "$w" for-each-ref --contains HEAD --format='%(refname:short)' refs/heads | grep -vxF "${own:-HEAD}" | grep -q . \
      || why="its HEAD is on no other branch"
    if [ -z "$why" ] && git -C "$w" worktree remove "$w" >/dev/null 2>&1; then echo "removed worktree $w (branch ${own:-detached} kept)"
    else echo "kept worktree $w: ${why:-git worktree remove failed}"; fi
  done
}

# A wave's merges were hand loops: one committed over a red Vitest a `| tail` hid, one hit index.lock and printed a SHA
# as if merged (an 86-ticket run, retro 2026-12-13). Prints the merge commit's short SHA, and nothing else, only once committed.
cmd_merge(){
  [ -f "${1:-}" ] && [ $# = 1 ] || { echo "usage: grind.sh merge <ticket-file>" >&2; return 1; }
  local f=$1 n repo br iw ws tb lock fda iwa ex="" dirty out code conf
  n=$(num_of "$f"); repo=$(ticket_repo "$f")
  git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || { echo "merge refused: $repo is not a git repo (the ticket's Repo line; grind.sh check)" >&2; return 1; }
  br=$(integration_branch "$repo" "$(basename "$(feature_of "$f")")") \
    || { echo "merge refused: $repo has no feature/$(basename "$(feature_of "$f")") branch (or one named after the feature)" >&2; return 1; }
  iw=$(integration_worktree "$repo" "$br")
  [ -n "$iw" ] || { echo "merge refused: $br is checked out nowhere; git -C $repo worktree add <path> $br" >&2; return 1; }
  ws=$(ticket_worktrees "$f")
  [ -n "$ws" ] || { echo "merge refused: no worktree for ticket $n (<feature>-$n-<slug> under .worktrees/)" >&2; return 1; }
  [ "$(printf '%s\n' "$ws" | wc -l | tr -d ' ')" = 1 ] || { echo "merge refused: ticket $n has several worktrees; merge the right branch by hand:" >&2; echo "$ws" >&2; return 1; }
  tb=$(git -C "$ws" symbolic-ref -q --short HEAD) || { echo "merge refused: $ws has a detached HEAD, no branch to merge" >&2; return 1; }
  # files the implementer left out of its commit would be merged without them (and the SHA printed as if whole)
  dirty=$(git -C "$ws" status --porcelain)
  [ -z "$dirty" ] || { echo "merge refused: uncommitted or untracked files in the ticket worktree $ws (commit them in the ticket's commit, or remove them):" >&2; echo "$dirty" >&2; return 1; }
  fixround_refusal "$f" "merge refused" || return 1
  plain_refusal "merge refused" "$(feature_of "$f")" "$repo" || return 1
  # a merge someone else started there: aborting it would lose their work
  ! git -C "$iw" rev-parse -q --verify MERGE_HEAD >/dev/null \
    || { echo "merge refused: a merge is already in progress in $iw (not started by grind.sh merge); finish or abort it there first" >&2; return 1; }
  lock=$(git -C "$iw" rev-parse --path-format=absolute --git-path index.lock)
  [ ! -e "$lock" ] || { echo "merge refused: $lock exists (another git process runs in $iw, or one died); merge once it is gone" >&2; return 1; }
  # A feature dir tracked inside the integration worktree carries the run's own uncommitted ticket edits; they never block.
  fda=$(cd "$(feature_of "$f")" && pwd -P); iwa=$(cd "$iw" && pwd -P)
  case $fda/ in "$iwa"/*) ex=":(exclude)${fda#"$iwa"/}" ;; esac
  # untracked files left out: git refuses by itself a merge that would overwrite one
  dirty=$(git -C "$iw" status --porcelain --untracked-files=no -- . ${ex:+"$ex"})
  [ -z "$dirty" ] || { echo "merge refused: uncommitted changes in $iw:" >&2; echo "$dirty" >&2; return 1; }
  ! git -C "$iw" merge-base --is-ancestor "$tb" HEAD || { echo "merge refused: $tb is already in $br ($iw)" >&2; return 1; }
  code=0; out=$(git -C "$iw" merge --no-ff -m "Merge ticket $n ($tb)" "$tb" 2>&1) || code=$?
  if [ "$code" != 0 ]; then
    local ab="merge aborted, $iw is as it was" ae
    conf=$(git -C "$iw" diff --name-only --diff-filter=U | paste -sd' ' -)
    if git -C "$iw" rev-parse -q --verify MERGE_HEAD >/dev/null && ! ae=$(git -C "$iw" merge --abort 2>&1); then
      ab="merge --abort failed ($(oneline "$ae")): $iw is mid-merge, abort it by hand (git -C $iw merge --abort)"; fi
    if [ -n "$conf" ]; then echo "merge refused: conflict in $conf; $ab (resolve by hand with the resolving-merge-conflicts skill)" >&2
    else echo "merge refused: git merge exit $code in $iw; $ab; its output:" >&2; fi
    echo "$out" >&2; return "$code"
  fi
  git -C "$iw" rev-parse --short HEAD
}

# Next free number under a mkdir lock: two sessions filing at once each get their own (retro 2026-12-04: three clashes
# in two days, across two runs).
cmd_new(){
  local dir slug n f lock i=0; slug=${2:-}
  echo "$slug" | grep -qE '^[a-z0-9][a-z0-9-]*$' || { echo "usage: grind.sh new <feature-dir> <slug> (lowercase, digits, dashes)" >&2; return 1; }
  [ -d "$1" ] || { echo "no feature dir $1: create it first (mkdir -p $1), then grind.sh new $1 $slug" >&2; return 1; }
  dir=$(issues_dir "$1"); ls "$dir"/[0-9]*.md >/dev/null 2>&1 || dir="$1/issues"
  mkdir -p "$dir"; lock="$dir/.new.lock"
  until mkdir "$lock" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -lt 100 ] || { rmdir "$lock" 2>/dev/null || true; i=0; }  # a lock older than ~10 s is a dead filer's
    sleep 0.1
  done
  n=$( (ls "$dir" | grep -oE '^[0-9]+' || true) | sed 's/^0*//' | sort -n | tail -1); n=$(( ${n:-0} + 1 ))
  f="$dir/$(printf '%02d' "$n")-$slug.md"
  printf '# %02d: %s\n\n**Status:** needs-triage\n' "$n" "$slug" > "$f"
  # filed mid-run: set in-progress refuses it until this names where it came from (origin_refusal)
  [ ! -f "$(run_of "$1")" ] || printf '%s\n' "$ORIGIN_TODO" >> "$f"
  rmdir "$lock"
  [ "$n" != 1 ] || opt_in "$1"  # with the ticket filed, so a decision line without its ID keeps an older dir out
  echo "$f"
}

# A skill creating a feature dir (tactics before its first QUESTIONS.md line, to-spec, genre) opts it into Link IDs
# from its first line; an existing dir is opted in only while it has no ticket and its records pass links.ts.
cmd_init(){
  [ -n "${1:-}" ] && [ $# = 1 ] || { echo "usage: grind.sh init <feature-dir>" >&2; return 1; }
  mkdir -p "$1"; has_tickets "$1" || opt_in "$1"
  [ -e "$1/$LINK_MARKER" ] && echo "$1: Link IDs on" || echo "$1: Link IDs off (a dir from before them)"
}

dup_numbers(){ { ls "$(issues_dir "$1")" 2>/dev/null || true; } | { grep -E '^[0-9]+-.*\.md$' || true; } \
  | awk -F- '{n=$1+0; s[n]=s[n] " " $0; c[n]++} END{for (n in c) if (c[n]>1) print n ":" s[n]}'; }

# The orchestrator retyped implementers' proofs and commands into its own scripts, and one slip dropped an ANDROID_HOME=
# prefix for a false red (a 93-ticket run, retro 2026-12-07); the implementer's evidence files are read as written.
tick_from_evidence(){
  local f=$1 tsv n proof total bad
  tsv="$(feature_of "$f")/evidence/$(num_of "$f")/acceptance.tsv"
  [ -s "$tsv" ] || { echo "no $tsv (the implementer writes one row \"<box n>\t<proof>\" per proven box)" >&2; return 1; }
  total=$(grep -cE "$BOX" "$f" || true)
  bad=$(awk -F'\t' -v t="$total" 'NF && !($1 ~ /^[0-9]+$/ && $1 >= 1 && $1 <= t && $2 ~ /[^[:space:]]/) {print FNR": "$0}' "$tsv")
  [ -z "$bad" ] || { echo "$tsv: rows need \"<box n, 1-$total>\t<proof>\"; nothing ticked:" >&2; echo "$bad" >&2; return 1; }
  # A corpus box from the template keeps "<N> of <M>" and "residual <pattern>: <n>" open; its row has the counts
  # ("238 of 238", "residual <pattern>: 0"), so they go into the box instead of set done refusing it (six times in one run).
  # "<n>\t<N of M>\t<residual>" per corpus row, "bad\t<n>" for a row missing a count its box leaves open.
  # "<N> of <M>" takes the row's count followed by the word after <M> in the box ("238 of 238 handled"), else the row's
  # only count; a row with several and none so followed lacks it (the first one once filled a box with the wrong count).
  local fills; fills=$(B="$BOX" awk -F'\t' 'function nof(row, box,   w, r, s) {
      w = ""; if (match(box, /<N> of <M>[[:space:]]+[[:alpha:]]+/)) { w = substr(box, RSTART + 10, RLENGTH - 10); gsub(/^[[:space:]]+/, "", w) }
      if (w != "" && match(row, "[0-9]+ of [0-9]+[[:space:]]+" w)) { s = substr(row, RSTART, RLENGTH); match(s, /[0-9]+ of [0-9]+/); return substr(s, RSTART, RLENGTH) }
      r = row; if (gsub(/[0-9]+ of [0-9]+/, "&", r) != 1) return "-"
      match(row, /[0-9]+ of [0-9]+/); return substr(row, RSTART, RLENGTH) }
    NR == FNR { if ($0 ~ ENVIRON["B"]) box[++i] = $0; next }
    NF { b = box[$1]; nm = b ~ /<N> of <M>/; r = b ~ /: <n>/; if (b !~ /Corpus:/ || !(nm || r)) next
      nm = !nm ? "" : nof($2, b)
      r = !r ? "" : match($2, /residual [^:]*: [0-9]+/) ? substr($2, RSTART, RLENGTH) : "-"; sub(/.*: /, "", r)
      if (nm == "-" || r == "-") print "bad\t" $1; else print $1 "\t" nm "\t" r }' "$f" "$tsv")
  bad=$(printf '%s\n' "$fills" | awk -F'\t' '$1 == "bad" {print $2}' | paste -sd' ' -)
  [ -z "$bad" ] || { echo "$tsv: corpus box $bad: the row lacks the counts its box leaves open (\"<N> of <M>\" as \"<count> of <total>\", \"<n>\" as \"residual <pattern>: <count>\"); nothing ticked" >&2; return 1; }
  while IFS=$'\t' read -r n proof || [ -n "$n" ]; do
    [ -n "$n" ] || continue
    if grep -E "$BOX" "$f" | sed -n "${n}p" | grep -q '\[[xX]\]'; then echo "box $n already ticked, its proof kept"; continue; fi
    TICK_NM=$(printf '%s\n' "$fills" | awk -F'\t' -v n="$n" '$1 == n {print $2}'); TICK_R=$(printf '%s\n' "$fills" | awk -F'\t' -v n="$n" '$1 == n {print $3}')
    cmd_tick "$f" "$n" "$proof"; TICK_NM="" TICK_R=""
  done < "$tsv"
}

cmd_tick(){
  [ "${2:-}" = --from-evidence ] && { tick_from_evidence "$1"; return; }
  local f=${1:-} n=${2:-}; shift 2 2>/dev/null || shift $#; local proof="$*"
  [ -f "$f" ] && [ -n "$proof" ] || { echo "usage: grind.sh tick <ticket-file> <n> <proof>" >&2; return 1; }
  local total; total=$(grep -cE "$BOX" "$f" || true)
  [ "$n" -ge 1 ] 2>/dev/null && [ "$n" -le "$total" ] || { echo "$(basename "$f"): box $n not found ($total boxes)" >&2; return 1; }
  local tmp; tmp=$(mktemp)
  # proof goes in through ENVIRON, not -v, so backslashes and % in it stay as written
  P="$proof" B="$BOX" NM="${TICK_NM:-}" R="${TICK_R:-}" awk -v n="$n" '
    $0 ~ ENVIRON["B"] { i++; if (i == n) { sub(/\[[ xX]\]/, "[x]")
        if (ENVIRON["NM"] != "") gsub(/<N> of <M>/, ENVIRON["NM"]); if (ENVIRON["R"] != "") sub(/: <n>/, ": " ENVIRON["R"]); print; match($0, /^[[:space:]]*/); print substr($0, 1, RLENGTH) "  Proof: " ENVIRON["P"]; next } }
    { print }' "$f" > "$tmp" && cat "$tmp" > "$f" && rm -f "$tmp"
  echo "ticked $(num_of "$f") box $n"
}

# A wave's rechecks, in order, in the background: runs used to write a runner script and a polling loop by hand each
# wave (32 runners and 26 polls in one run, retro 2026-12-10). Each ticket runs its own tests.sh through recheck.
recheck_bg(){
  local log=${1:-} dir=${2:-} t self; shift 2 2>/dev/null || shift $#
  [ -n "$log" ] && [ -d "$dir" ] && [ $# -ge 1 ] || { echo "usage: grind.sh recheck --bg <log> <dir> <ticket-file>..." >&2; return 1; }
  for t in "$@"; do [ -f "$t" ] || { echo "no ticket file $t" >&2; return 1; }; integration_dir_refusal "$t" "$dir" || return 1; done
  suite_refusal "$1" || return 1
  self="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"; mkdir -p "$(dirname "$log")"
  nohup bash -c 'self=$1 dir=$2; shift 2; pass=0 failed=""
    for t in "$@"; do echo "== recheck $t"
      if "$self" recheck "$t" "$dir"; then pass=$((pass + 1)); else failed="$failed ${t##*/}"; fi; done
    n=$(echo "$failed" | wc -w | tr -d " "); ids=$(for f in $failed; do echo "${f%%-*}"; done | paste -sd, - | sed "s/,/, /g")
    echo "RECHECK DONE: $pass pass, $n fail${ids:+ ($ids)}"' _ "$self" "$dir" "$@" > "$log" 2>&1 < /dev/null &
  echo "started $# rechecks in the background (pid $!); wait with: waitfor.sh --log $log --until 'RECHECK DONE' --timeout <s>"
}

# Implementers wrote tests.sh lines recheck refuses or skips, and nobody had told them (an 86-ticket run: an inline
# VERIFY_*_DIR, journeys the orchestrator then ran by hand); printed where an evidence dir starts and with each refusal.
TESTS_RULES='tests.sh rules (evidence/<NN>/tests.sh; grind.sh recheck runs each line as written, in the integration worktree):
- one command per line, runnable from the repo root, every prefix it needs kept (ANDROID_HOME=... ./gradlew ...); typecheck and lint included
- each line of <grind home>/.agents/checks whose glob the diff of the ticket touches, copied as written (recheck refuses a tests.sh without it)
- no VERIFY_<REPO>_DIR= prefix: recheck points each repo at its integration worktree itself
- no path into a ticket worktree (.worktrees/<repo>/<feature>-<NN>-...): it is gone or stale by recheck time
- journeys.sh lines are skipped by recheck (the final gates run every journey): prove a journey in evidence/<NN>/ instead (its command and log)'

# recheck --bg given the feature dir ran every pnpm command in .scratch and reported 7 false reds (a 45-ticket run), and a
# repo name pointing at the user's checkout reran the base branch: <dir> is the top of a git worktree and, once the
# ticket's repo has its integration branch, the one holding it. Refuses on stderr, naming that worktree.
integration_dir_refusal(){ local f=$1 dir=$2 wd repo br want
  wd=$(cd "$dir" && pwd -P); repo=$(ticket_repo "$f")
  br=$(integration_branch "$repo" "$(basename "$(cd "$(feature_of "$f")" && pwd -P)")" 2>/dev/null) && want=$(integration_worktree "$repo" "$br") || want=""
  [ -z "$want" ] || want=$(cd "$want" && pwd -P)
  if [ "$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" != "$wd" ]; then
    echo "recheck refused: $dir is not the top of a git worktree; give the integration worktree${want:+ $want}" >&2; return 1; fi
  [ -z "$want" ] || [ "$want" = "$wd" ] || { echo "recheck refused: $dir is not on $br; give the integration worktree $want" >&2; return 1; }; }
# Typecheck and lint were prose in the implementer's rules, and tickets reached the final review with new lint issues
# and gofmt drift (Q:static-checks#3). <home>/.agents/checks (warmup writes it, warmup/references/grind-config.md):
# "<glob> <command>" per line, full-line # comments, globs as in .agents/critical-paths. A home without it rechecks as before.
CHECKS=.agents/checks
# The commands of <checks-file> whose glob a changed path on stdin matches (<repo>/<path> in a multi-repo home) and
# <tests-file> has no line equal to (whitespace trimmed), each once: "<command>\t<path> matches <glob>".
checks_missing(){ local cf=$1 tf=$2 have l g c p i out="" globs=() cmds=()
  have=$(sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' "$tf")
  while IFS= read -r l; do case $l in ''|'#'*) continue ;; esac
    g=${l%%[[:space:]]*}; c=$(sed -E 's/^[[:space:]]+//' <<< "${l#"$g"}"); [ -z "$c" ] || { globs+=("$g"); cmds+=("$c"); }
  done < <(sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' "$cf")
  [ ${#globs[@]} -gt 0 ] || return 0
  while IFS= read -r p; do for i in "${!globs[@]}"; do c=${cmds[$i]}
    # shellcheck disable=SC2053  # the glob matches as a pattern, as in tier_reasons
    [[ $p == ${globs[$i]} ]] && ! grep -qxF -- "$c" <<< "$have" && ! grep -qxF -- "$c" <<< "$out" || continue
    out+=$c$'\n'; printf '%s\t%s matches %s\n' "$c" "$p" "${globs[$i]}"
  done; done; }
# Refuses, on stderr, a ticket's <tests-file> that lacks a .agents/checks line its own diff (ticket_range, earlier merges
# of a fix round included) needs; nothing without the file or a ticket branch to diff.
checks_refusal(){ local f=$1 tf=$2 proj repo base tip earlier x b pre miss
  proj=$(home_of "$(feature_of "$f")"); [ -f "$proj/$CHECKS" ] || return 0
  IFS=$'\t' read -r repo base tip earlier <<< "$(ticket_range "$f")" || true
  [ -n "${tip:-}" ] || return 0
  pre=""; [ "$repo" = "$proj" ] || pre="$(basename "$repo")/"
  miss=$({ git -C "$repo" diff --no-renames --name-only "$base...$tip"
    [ -z "${earlier:-}" ] || while read -r x b; do git -C "$repo" diff --no-renames --name-only "$x...$b"; done <<< "${earlier//,/$'\n'}"
    } | sort -u | sed "s|^|$pre|" | checks_missing "$proj/$CHECKS" "$tf")
  [ -n "$miss" ] || return 0
  echo "recheck refused: tests.sh lacks .agents/checks lines this ticket's diff needs ($tf); add each line below as written:" >&2
  cut -f1 <<< "$miss" >&2
  echo "why: $(cut -f2 <<< "$miss" | paste -sd';' - | sed 's/;/; /g') ($proj/$CHECKS)" >&2
  echo "Send it back as a fix round: the implementer runs each line and writes it into tests.sh." >&2
  return 1; }
# Rechecks beside a suite made two suite rounds fail from host load (8 h for nothing): a running suite holds them.
suite_refusal(){ local feat step pid log; IFS=$'\t' read -r feat step pid log <<< "$(suite_running "$(feature_of "$1")")"; [ -n "$pid" ] || return 0
  echo "recheck refused: suite $feat $step is running (pid $pid); rechecks wait for it: waitfor.sh --log $log --until '^SUITE DONE' --timeout <s>" >&2; return 1; }
cmd_recheck(){
  [ "${1:-}" != --bg ] || { shift; recheck_bg "$@"; return; }
  local fresh=0; [ "${1:-}" = --fresh ] && { fresh=1; shift; }
  local f=${1:-} dir=${2:-}; shift 2 2>/dev/null || true
  [ -f "$f" ] && [ -d "$dir" ] || { echo "usage: grind.sh recheck [--fresh] <ticket-file> <dir> [<cmd>...]" >&2; return 1; }
  integration_dir_refusal "$f" "$dir" || return 1
  suite_refusal "$f" || return 1
  local ev l from_tests=0; ev="$(feature_of "$f")/evidence/$(num_of "$f")"
  if [ $# = 0 ]; then from_tests=1
    [ -f "$ev/tests.sh" ] || { echo "no commands given and no $ev/tests.sh (the implementer writes its tests field there)" >&2; echo "$TESTS_RULES" >&2; return 1; }
    while IFS= read -r l || [ -n "$l" ]; do case "$l" in ''|'#'*) ;; *) set -- "$@" "$l" ;; esac; done < "$ev/tests.sh"
    [ $# -ge 1 ] || { echo "$ev/tests.sh has no command" >&2; echo "$TESTS_RULES" >&2; return 1; }
  fi
  mkdir -p "$ev"
  local log="$ev/recheck.log" verdict=pass code c
  for c in "$@"; do
    # The orchestrator decides which checkouts a rerun reads; a command naming its own would prove the implementer's tree.
    if echo "$c" | grep -qE 'VERIFY_[A-Z0-9_]+_DIR='; then echo "recheck: refused, a command sets VERIFY_<REPO>_DIR: $c" >&2; echo "$TESTS_RULES" >&2; return 1; fi
    # A ticket worktree's path is gone or stale by recheck time (exit 127 twice in one run).
    if echo "$c" | grep -qE '\.worktrees/[^/[:space:]]+/[^/[:space:]]*-[0-9]{2,}-'; then
      echo "recheck: refused, a command names a ticket worktree; write it relative to the repo root, recheck runs it in $dir: $c" >&2; echo "$TESTS_RULES" >&2; return 1; fi
  done
  # commands given on the command line are the orchestrator's own subset (a rerun of one red line): tests.sh is checked
  [ "$from_tests" = 0 ] || checks_refusal "$f" "$ev/tests.sh" || { echo "$TESTS_RULES" >&2; return 1; }
  # Under deadline no round past the first starts (set in-progress and merge refuse it), so a recheck reruns only what
  # merged; refusing it too left a ticket with a stale hit and no green recheck to close on (a 45-ticket run).
  [ "$(pace_of "$(feature_of "$f")")" = deadline ] || fixround_refusal "$f" "recheck refused" || return 1
  plain_refusal "recheck refused" "$(feature_of "$f")" "$(ticket_repo "$f")" || return 1
  # Tests still asserting text the ticket removed run in its set, or the full suite finds them red at the end.
  local cf sr sc=0; cf=$(mktemp); printf '%s\n' "$@" > "$cf"; sr=$(stale_report "$f" "$cf" 2>&1) || sc=$?; rm -f "$cf"
  # the tests that import what the ticket changed run too (related_cmd); a file name holding a space is not expected under src/
  local rc; rc=$(related_cmd "$f") && [ -z "$rc" ] || set -- "$@" "$rc"
  # Under the deadline pace a ticket in a fix round gets no other: its stale tests become known bugs in
  # POLISH.md and the recheck goes on (the user accepts some bugs to finish fast).
  if [ "$sc" = 1 ] && [ "$(pace_of "$(feature_of "$f")")" = deadline ] && grep -qE "$FIXROUND" "$f"; then
    local pl; pl=$(printf '%s\n' "$sr" | grep -- ' - MISSING' | sed 's/^ *//' \
      | node "$(dirname "$0")/findings.ts" polish "$(feature_of "$f")" "$(num_of "$f")") || return 1
    echo "recheck: deadline pace, ticket $(num_of "$f") is in a fix round; stale tests not in its set filed as known bugs: $pl" >&2; sc=0; fi
  if [ "$sc" != 0 ]; then
    echo "recheck: refused, a test still asserting text this ticket removed is not in its targeted set (grind.sh stale $f):" >&2; echo "$sr" >&2
    echo "Send it back as a fix round: the implementer runs each such test (updating a stale one to the new text) and writes it into tests.sh; a journey is proven in evidence/<NN>/, another repo's test gets a DECISIONS.md follow-up line." >&2
    return 1; fi
  # Reruns append, so a later run that drops a command is caught by set done; --fresh starts over after a fix round.
  if [ "$fresh" = 1 ]; then local reds; reds=$({ recheck_reds "$log"; [ ! -f "$log" ] || recheck_dropped "$log" "$f" | sed -n "s/ (red .*)\$//p"; } | sort -u); : > "$log"
    [ -z "$reds" ] || printf '%s\n' "$reds" | sed "s/^/$RED_FRESH/" >> "$log"; fi
  local r; r=$(repo_of "$f")
  # The verify skill's runners read the ticket's repo from its integration worktree, not the main checkout.
  [ -n "$r" ] && export "VERIFY_$(echo "$r" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9\n' '_')_DIR=$(cd "$dir" && pwd)"
  # the tests.sh this run belongs to, so set done compares only runs of one version of it (recheck_dropped)
  local th=none; [ ! -f "$ev/tests.sh" ] || th=$(shasum "$ev/tests.sh" | cut -c1-12)
  echo "# recheck $(date '+%Y-%m-%dT%H:%M:%S') $(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null)@$(git -C "$dir" rev-parse --short HEAD 2>/dev/null) in $dir tests.sh=$th" >> "$log"
  # A missing guard once skipped the check silently; a rerun nobody guarded is no proof.
  local guard=${GRIND_TEST_GUARD:-$HOME/.agents/hooks/test_guard.ts}
  if [ ! -f "$guard" ]; then
    echo "recheck: refused, no test guard at $guard (run ./install.sh in the lockin repo)" | tee -a "$log" >&2; return 1
  fi
  for c in "$@"; do
    # Each journey launches a stack of its own; the final gates' journeys step runs them all once.
    if echo "$c" | grep -q 'journeys\.sh'; then echo "skipped, journeys run at the final gates: $c" >> "$log"; continue; fi
    # The hook sees this command quoted, so it would miss a whole suite inside it.
    local g; if ! g=$(node "$guard" --check "$c"); then echo "recheck: refused" >> "$log"; echo "${g:-test guard refused: $c}" >&2; return 1; fi
    echo "\$ $c" >> "$log"
    # set -e must not stop the loop on a failing command
    local stamp rd; stamp=$(mktemp); code=0; (cd "$dir" && bash -c "$c") >> "$log" 2>&1 || code=$?
    echo "exit=$code" >> "$log"
    if [ "$code" != 0 ]; then verdict=fail; echo "FAIL ($code): $c" >&2  # on stderr, so the Event log keeps the reason
      rd=$(keep_traces "$dir" "$stamp" "$ev"); [ -z "$rd" ] || { echo "red traces: $rd" >> "$log"; echo "red traces kept in $rd: a rerun that goes green at this commit needs a FLAKY.md line naming it" >&2; }; fi
    rm -f "$stamp"
  done
  echo "recheck: $verdict" >> "$log"
  echo "recheck: $verdict ($log)"
  [ "$verdict" = pass ]
}

# Playwright empties test-results/ when it runs again, so a red run's traces went with its rerun: one red was written off
# as host load, another as a load timeout its trace later showed was a race (a 12-ticket round). Copies each
# error-context.md and trace.zip written under a test-results/ dir of <dir> since <stamp> into <evidence>/red-<n>/,
# paths kept, and prints evidence/<NN>/red-<n>; nothing when the command left none.
keep_traces(){ local dir=$1 stamp=$2 ev=$3 n=1 fs f
  fs=$(cd "$dir" && find . \( -name node_modules -o -name .git \) -prune -o -type f \( -name error-context.md -o -name trace.zip \) \
    -path '*/test-results/*' -newer "$stamp" -print 2>/dev/null) || true
  [ -n "$fs" ] || return 0
  while [ -e "$ev/red-$n" ]; do n=$((n + 1)); done
  while IFS= read -r f; do f=${f#./}; mkdir -p "$ev/red-$n/$(dirname "$f")" && cp "$dir/$f" "$ev/red-$n/$f"; done <<< "$fs"
  echo "evidence/$(basename "$ev")/red-$n"; }
# The red traces of a recheck log's runs that a later green run at the same commit followed (a flake), which FLAKY.md
# does not name yet (<feature-dir>/FLAKY.md), one per line. A red at another commit was a fix round's, not a flake.
flaky_unnamed(){ local d
  awk '/^# recheck /{ n++; at[n] = $4 } /^red traces: /{ red[n] = red[n] " " substr($0, 13) } /^recheck: pass$/{ pass[n] = 1 }
    END { for (i = 1; i < n; i++) if (red[i] != "" && pass[n] && at[i] == at[n]) print substr(red[i], 2) }' "$1" 2>/dev/null \
    | tr ' ' '\n' | while read -r d; do [ -z "$d" ] || grep -qE "$d([^0-9]|\$)" "$2/FLAKY.md" 2>/dev/null || echo "$d"; done; }
FLAKY_FIX='Read each trace (npx playwright show-trace <dir>/.../trace.zip, and its error-context.md), then write one FLAKY.md line per red: "- T:<feature>#<NN> - <spec>:<line> - red once, green on the rerun; evidence/<NN>/red-<n>: <what the trace shows: what the step waited for and what the page held>". A trace showing a race or a wait the page satisfied too early is a bug: a fix round, not a flake.'

# The ticket's own code change as "<repo>\t<base>\t<tip>\t<earlier>": its branch (the worktree's, or <feature>-<NN>[-*])
# against the integration branch, or, once merged, against the first parent of its latest merge commit; <earlier> holds
# "<first parent> <second parent>" of each earlier merge of the branch (a fix round re-merged: its range alone missed the
# text the first merge removed), space-separated pairs joined by ",". Nothing when either branch is missing.
ticket_range(){ local f=$1 repo feat n br w tb tip ms
  repo=$(ticket_repo "$f"); feat=$(basename "$(cd "$(feature_of "$f")" && pwd -P)"); n=$(num_of "$f")
  br=$(integration_branch "$repo" "$feat" 2>/dev/null) || return 0
  w=$(ticket_worktrees "$f" | head -1)
  if [ -n "$w" ]; then tb=$(git -C "$w" symbolic-ref -q --short HEAD) || return 0
  else tb=$(git -C "$repo" for-each-ref --format='%(refname:short)' "refs/heads/$feat-$n" "refs/heads/$feat-$n-*" | head -1); fi
  [ -n "$tb" ] && tip=$(git -C "$repo" rev-parse -q --verify "refs/heads/$tb") || return 0
  if git -C "$repo" merge-base --is-ancestor "$tip" "$br"; then
    # the integration branch's merges whose second parent lies on the ticket branch's own first-parent line, newest first
    ms=$(git -C "$repo" rev-list --first-parent --merges --parents "$br" \
      | awk 'NR == FNR { s[$1] = 1; next } ($3 in s) { print $2 " " $3 }' <(git -C "$repo" rev-list --first-parent "$tip") -)
    [ -n "$ms" ] || return 0
    br=$(printf '%s\n' "$ms" | head -1 | cut -d' ' -f1); ms=$(printf '%s\n' "$ms" | sed 1d | paste -sd, -)
  fi
  printf '%s\t%s\t%s\t%s\n' "$repo" "$br" "$tip" "${ms:-}"; }
# stale.ts over the ticket's range: <tests-file> (default its tests.sh) and its evidence dir cover its own repo's tests,
# DECISIONS.md follow-ups the other repos' (at their integration branches). Exit 1 with the report when one is not covered.
stale_report(){ local f=$1 fd feat n repo base tip x b others=() earlier
  IFS=$'\t' read -r repo base tip earlier <<< "$(ticket_range "$f")" || true
  [ -z "${earlier:-}" ] || while read -r x b; do others+=(--range "$x" "$b"); done <<< "${earlier//,/$'\n'}"
  [ -n "${tip:-}" ] || { [ -z "${2:-}" ] || return 0; echo "no ticket branch or integration branch to compare: nothing to check"; return 0; }
  fd=$(feature_of "$f"); feat=$(basename "$(cd "$fd" && pwd -P)"); n=$(num_of "$f")
  while IFS= read -r x; do [ "$x" = "$repo" ] || ! b=$(integration_branch "$x" "$feat") || others+=(--other "$x=$b"); done < <(repo_dirs "$fd")
  # a merge on the ticket branch's own line brings another branch in (the moved release branch, a feature re-merged,
  # the integration branch caught up): the text that branch removed is its own, tested by its own run (sync tickets
  # were refused over 46 tests of the release's module rename); the ticket's own change is its resolution and commits
  while read -r x b; do [ -n "${b:-}" ] && others+=(--upstream "$(git -C "$repo" merge-base "$x" "$b")" "$b"); done \
    < <(git -C "$repo" rev-list --first-parent --merges --parents "$base..$tip" | awk '{ print $2, $3 }')
  node "$(dirname "$0")/stale.ts" "$repo" "$base" "$tip" --tests "${2:-$fd/evidence/$n/tests.sh}" --evidence "$fd/evidence/$n" \
    --decisions "$fd/DECISIONS.md" ${others[@]+"${others[@]}"}; }
# Tests that import a source file the ticket changed run in its recheck whether or not the implementer named them: a
# ticket changed a route's address and the overview test, which opens that route, stayed red until the final suite
# (v15-bugs 19 -> 22; stale.ts reads removed text only, not changed behaviour). The vitest repo's recheck gets one more
# command, `vitest related` over the ticket's changed src files (tests, generated code and locale-free files aside).
# shortcut: Node repos on vitest only; Go repos rely on stale.ts and the implementer's own package list.
related_cmd(){ local f=$1 repo base tip earlier fs
  IFS=$'\t' read -r repo base tip earlier <<< "$(ticket_range "$f")" || true
  [ -n "${tip:-}" ] && grep -q '"vitest"' "$repo/package.json" 2>/dev/null || return 0
  fs=$(git -C "$repo" diff --name-only --diff-filter=ACMR "$base...$tip" -- 'src/*' \
    | grep -vE '\.(test|spec)\.|/(__tests__|generated)/|\.(css|md|json)$' || true)
  [ -n "$fs" ] || return 0
  # shellcheck disable=SC2046
  printf 'pnpm vitest related --run --passWithNoTests %s' "$(printf '%q ' $(printf '%s\n' "$fs" | tr '\n' ' ') | sed 's/ $//')"; }
cmd_stale(){
  [ -f "${1:-}" ] && [ $# = 1 ] || { echo "usage: grind.sh stale <ticket-file>" >&2; return 1; }
  local out c=0; out=$(stale_report "$1") || c=$?
  echo "${out:-no test asserts text this ticket removed from the code}"; return "$c"; }

# Commands an earlier recheck run of this log ran that its last run left out, among runs of the same tests.sh (its hash
# in the header): a fix round that rewrote tests.sh made this refuse 8 times in one run, each cleared by a --fresh rerun.
# Commands given on the command line count under the tests.sh of that moment, so a subset of it is still caught; runs
# from before the hash (no tests.sh= field) compare among themselves.
# A new tests.sh still may not drop a command that was red in the last run under the earlier one (or before --fresh,
# which carries those as "# red before --fresh: <cmd>" lines), unless the ticket's latest fix round (<ticket-file>)
# names it: dropping the red line was a way past set done.
RED_FRESH='# red before --fresh: '
recheck_dropped(){
  R=$(last_round "$2" 2>/dev/null || true) P="$RED_FRESH" awk '
    index($0, ENVIRON["P"]) == 1 { red0[substr($0, length(ENVIRON["P"]) + 1)] = 1; next }
    /^# recheck /{n++; h[n] = match($0, / tests\.sh=[^ ]+$/) ? substr($0, RSTART + 10) : ""; cur = ""}
    /^\$ / && !/journeys\.sh/{c=substr($0,3); seen[c]=1; ran[n SUBSEP c]=1; cur=c}
    /^exit=/ && cur != "" { if ($0 != "exit=0") red[n SUBSEP cur] = 1; cur = "" }
    function named(c) { return index(ENVIRON["R"], c) > 0 }
    END{for (c in seen) if (!((n SUBSEP c) in ran)) for (i = 1; i < n; i++) if (h[i] == h[n] && ((i SUBSEP c) in ran)) { print c; out[c] = 1; break }
      for (p = n - 1; p >= 1 && h[p] == h[n]; p--) ;
      for (k in red) { split(k, a, SUBSEP); c = a[2]
        if (p >= 1 && a[1] == p && !((n SUBSEP c) in ran) && !(c in out) && !named(c)) { print c " (red in the last run of the earlier tests.sh)"; out[c] = 1 } }
      for (c in red0) if (!((n SUBSEP c) in ran) && !(c in out) && !named(c)) print c " (red before --fresh)"}' "$1"
}
# The commands red in a recheck log's last run, and those it carried from before a --fresh and did not run again
# (--fresh carries these and the red ones recheck_dropped names).
recheck_reds(){ [ -f "$1" ] || return 0
  P="$RED_FRESH" awk 'index($0, ENVIRON["P"]) == 1 { red0[substr($0, length(ENVIRON["P"]) + 1)] = 1; next }
    /^# recheck /{n++; cur = ""} /^\$ /{cur = substr($0, 3); ran[n SUBSEP cur] = 1} /^exit=/ && cur != "" { if ($0 != "exit=0") red[n SUBSEP cur] = 1; cur = "" }
    END { for (k in red) { split(k, a, SUBSEP); if (a[1] == n) print a[2] } for (c in red0) if (!((n SUBSEP c) in ran)) print c }' "$1" | sort -u; }

# The risk tier sizes the run's checking (Q:replay-20261220#2): wave reviews of critical flows found 37 bugs (unarchived
# drops, wrong money figures, secrets in logs), those of small features 6 bugs and 27 polish, at the same 20-60 min a
# wave. One line per reason the run is critical, nothing when it is standard: its diff (each integration branch from
# its recorded base, `sync`'s, else from the run's start tip) touches a glob of <project>/.agents/critical-paths, or
# adds a file under a new-screen glob (NEW_SCREENS, plus its `new <glob>` lines), tests aside. A repo with nothing to
# diff from, or a project without the file, counts as critical. Paths are <repo>/<path> in a multi-repo project, <path> in a single-repo one.
CRITICAL_PATHS=.agents/critical-paths
NEW_SCREENS='*/routes/* */pages/* */screens/*'
base_of(){ awk -F'\t' -v r="$2" '$1 == r {b = $2} END {if (b != "") print b}' "$(ledger_dir "$1")/BASE" 2>/dev/null || true; }
# <feature-dir> <repo> <integration branch>: the commit the run's diff of that repo starts from, the merge-base of
# origin/<base> (sync's) and the branch, else the run's start tip; nothing and exit 1 when there is neither.
diff_base(){ local b from=""; b=$(base_of "$1" "$2")
  [ -z "$b" ] || from=$(git -C "$2" merge-base "refs/remotes/origin/$b" "refs/heads/$3" 2>/dev/null) || from=""
  [ -n "$from" ] || from=$(run_tip "$1" "$2") || return 1
  echo "$from"; }
NO_BASE="nothing to diff from (no base recorded by grind.sh sync, no run start)"
tier_reasons(){ local fd feat proj l g r br from pre st path globs=() news=()
  fd=$(cd "$1" && pwd -P); feat=$(basename "$fd"); proj=$(home_of "$fd")
  read -r -a news <<< "$NEW_SCREENS"
  # a project that never listed its critical paths keeps every check, as before the tier
  [ -f "$proj/$CRITICAL_PATHS" ] || { echo "no $proj/$CRITICAL_PATHS (one glob per line; warmup writes it): every run is critical"; return 0; }
  while IFS= read -r l || [ -n "$l" ]; do l=$(sed -E 's/#.*//; s/^[[:space:]]+//; s/[[:space:]]+$//' <<< "$l")
    case $l in '') ;; 'new '*) news+=("${l#new }") ;; *) globs+=("$l") ;; esac
  done < <(cat "$proj/$CRITICAL_PATHS" 2>/dev/null)
  while IFS= read -r r; do br=$(integration_branch "$r" "$feat" 2>/dev/null) || continue
    from=$(diff_base "$fd" "$r" "$br") || { echo "$(basename "$r"): $NO_BASE"; continue; }
    pre=""; [ "$r" = "$proj" ] || pre="$(basename "$r")/"
    git -C "$r" diff --no-renames --name-status "$from" "refs/heads/$br" | while IFS=$'\t' read -r st path; do path=$pre$path
      for g in ${globs[@]+"${globs[@]}"}; do [[ $path == $g ]] && { echo "$path matches $g"; break; }; done
      [ "$st" = A ] && ! [[ $path =~ \.(test|spec)\.|_test\.go$|/__tests__/ ]] || continue
      for g in "${news[@]}"; do [[ $path == $g ]] && { echo "$path is a new screen or route ($g)"; break; }; done
    done
  done < <(repo_dirs "$fd")
  return 0; }
cmd_tier(){ [ -d "${1:-}" ] && [ $# = 1 ] || { echo "usage: grind.sh tier <feature-dir>" >&2; return 1; }
  local out; out=$(tier_reasons "$1")
  if [ -z "$out" ]; then echo standard; else echo critical; printf '%s\n' "$out" | head -20 | sed 's/^/  /'; fi; }

# Dead code was a by-hand grep of POLISH.md's Cleanup line every run, and no agent sees a CVE by reading code
# (Q:static-checks#1, 20 past runs). static.ts scans each repo's integration worktree against the run's diff base
# (diff_base), new findings only; one report for all repos, keys "<repo>/"-prefixed in a multi-repo home. The first
# report stays as first.md, so metrics.ts --checks tells fixed from open by the keys a later scan no longer prints.
# Each polish line goes to POLISH.md once (findings.ts note, mark "(static:<kind>:<key>)"); a bug waits for gate static.
cmd_static(){ [ $# = 1 ] && [ -d "$1" ] && is_feature "$1" || { echo "usage: grind.sh static <feature-dir>" >&2; return 1; }
  local fd feat proj dir r br iw from pre out found="" hdr="" l k pl n
  fd=$(cd "$1" && pwd -P); feat=$(basename "$fd"); proj=$(home_of "$fd"); dir=$fd/evidence/static
  while IFS= read -r r; do br=$(integration_branch "$r" "$feat" 2>/dev/null) || continue
    pre=""; [ "$r" = "$proj" ] || pre="$(basename "$r")/"
    iw=$(integration_worktree "$r" "$br")
    if [ -z "$iw" ]; then found+="skip: ${pre:-the repo }has no worktree with $br checked out"$'\n'; continue; fi
    from=$(diff_base "$fd" "$r" "$br") || { found+="skip: ${pre:-the repo }$NO_BASE"$'\n'; continue; }
    hdr+="- ${pre%/}${pre:+: }$br at $(git -C "$iw" rev-parse --short HEAD), from $(git -C "$r" rev-parse --short "$from")"$'\n'
    out=$(node "$(dirname "$0")/static.ts" "$iw" "$from" 2>&1) || out="skip: static.ts failed: ${out%%$'\n'*}"
    [ -z "$out" ] || found+=$(awk -v p="$pre" '($1 == "bug" || $1 == "polish") && NF > 3 { print $1 " " $2 " " p substr($0, length($1 " " $2 " ") + 1); next }
      /^skip: / && p != "" { print $0 " (" substr(p, 1, length(p) - 1) ")"; next } { print }' <<< "$out")$'\n'
  done < <(repo_dirs "$fd")
  mkdir -p "$dir"; [ -n "$hdr" ] || hdr="- no integration branch to scan"$'\n'
  { printf '# Static scan, %s\n\n%s\n' "$(date -u +%Y-%m-%dT%H:%MZ)" "$hdr"
    for k in bug polish skip:; do grep -E "^$k " <<< "$found" || true; done; } > "$dir/static.md"
  [ -e "$dir/first.md" ] || cp "$dir/static.md" "$dir/first.md"
  n=0; while IFS= read -r l; do k=$(cut -d' ' -f2-3 <<< "$l")
    pl=$(node "$(dirname "$0")/findings.ts" note "$fd" "(static:${k/ /:})" "${l#polish } (grind.sh static)") || pl=""
    [ -z "$pl" ] || [ "$pl" = "POLISH (already filed)" ] || n=$((n + 1))
  done < <(grep -E '^polish ' "$dir/static.md" || true)
  echo "$dir/static.md: $(grep -cE '^bug ' "$dir/static.md") bug, $(grep -cE '^polish ' "$dir/static.md") polish ($n new in POLISH.md), $(grep -cE '^skip: ' "$dir/static.md") skip"
  ! grep -qE '^bug ' "$dir/static.md" || echo "each bug line needs a fix ticket naming its vulnerability ID (**Origin:** gate static) before grind.sh gate $1 static $dir/static.md"; }

cmd_reviewed(){
  local fd=${1:-} h=${2:-} r=${3:-} l
  [ -f "$fd/WAVES.md" ] && [ -n "$h" ] && [ -n "$r" ] || { echo 'usage: grind.sh reviewed <feature-dir> "<## Wave heading>" <report path | "skip: <reason>">' >&2; return 1; }
  # a plain wave number names its heading (the orchestrator retyped headings, and a mismatch refused); so do "Wave 4" and
  # "## Wave 4", refused in four runs while the heading was "## Wave 4" (retro 2026-12-21)
  [[ $h =~ ^(##[[:space:]]*)?[Ww]ave[[:space:]]+([0-9]+)$ ]] && ! grep -qxF -- "$h" "$fd/WAVES.md" && h=${BASH_REMATCH[2]}
  if [[ $h =~ ^[0-9]+$ ]]; then local m; m=$(grep -E "^## Wave $h([^0-9]|\$)" "$fd/WAVES.md" || true)
    [ -n "$m" ] || { echo "no heading '## Wave $h' in $fd/WAVES.md" >&2; return 1; }
    [ "$(printf '%s\n' "$m" | wc -l | tr -d ' ')" = 1 ] || { echo "several headings for wave $h in $fd/WAVES.md; give the whole heading:" >&2; echo "$m" >&2; return 1; }
    h=$m; fi
  grep -qxF -- "$h" "$fd/WAVES.md" || { echo "no heading '$h' in $fd/WAVES.md (copy it whole, '## Wave ...' included, or give its number)" >&2; return 1; }
  case "$r" in "skip: "?*) ;; *) [ -s "$r" ] || { echo "no report at $r" >&2; return 1; } ;; esac
  if [[ $r == "skip: tier standard"* ]]; then l=$(tier_reasons "$fd")
    [ -z "$l" ] || { echo "reviewed refused: this run is tier critical (${l%%$'\n'*}): review the wave (references/wave-review.md)" >&2; return 1; }; fi
  l=$(ledger_of "$fd"); mkdir -p "$(dirname "$l")"
  printf '%s\t%s\t%s\n' "$h" "$r" "$(date '+%Y-%m-%dT%H:%M')" >> "$l"; echo "recorded: $h"
}

# Each repo's integration tip, the one source REVIEW.html, DEPLOY.md and suite reports cite: a sed moving tips across
# four files once put a tip the suite never ran into its report (an 86-ticket run). Exit 1 when a repo has no such branch.
# A tip copied or sed-ed between files went stale: a sed moved DEPLOY.md and the review page to a new tip and missed the
# page's <code> one, so the page kept the old tip until a second sed (a 12-ticket round). <what> <feature-dir> [<file>...]:
# refuse, on stderr, while a file or the newest REVIEW*.html of the feature dir (older ones are past rounds' records)
# lacks a repo's current integration tip (short or full); it names the old tip a file holds instead, a commit on the
# branch's first-parent line (a ticket's own commits are no tips).
tips_refusal(){ local what=$1 fd=$2 feat r br tip fp x hex held out=""; shift 2; feat=$(basename "$(cd "$fd" && pwd -P)")
  x=$(ls -t "$fd"/REVIEW*.html 2>/dev/null | head -1); [ -z "$x" ] || set -- "$@" "$x"
  [ $# -ge 1 ] || return 0
  while IFS= read -r r; do br=$(integration_branch "$r" "$feat" 2>/dev/null) || continue
    tip=$(git -C "$r" rev-parse "refs/heads/$br"); fp=""
    for x in "$@"; do
      hex=$(grep -oE '[0-9a-f]{7,40}' "$x" 2>/dev/null | sort -u) || true
      ! printf '%s\n' "$hex" | awk -v t="$tip" 'index(t, $0) == 1 {f = 1} END {exit !f}' || continue
      [ -n "$fp" ] || fp=$(git -C "$r" rev-list --first-parent "refs/heads/$br")
      held=$(printf '%s\n' "$hex" | grep -E '[a-f]' | grep -E '[0-9]' | while read -r h; do grep -q "^$h" <<< "$fp" && echo "$h"; done | paste -sd' ' -)
      out="$out$(basename "$x") lacks $(basename "$r")'s tip ${tip:0:8} ($br)${held:+, holding $held instead}"$'\n'
    done
  done < <(repo_dirs "$fd")
  [ -n "$out" ] || return 0
  echo "$what: ${out%%$'\n'*}" >&2
  printf '%s' "$out" | sed 1d | sed 's/^/  /' >&2
  echo "Paste grind.sh tips $fd into each file as printed (never a SHA copied or sed-ed from another file), then run this again." >&2
  return 1; }

cmd_tips(){
  [ -d "${1:-}" ] && [ $# = 1 ] || { echo "usage: grind.sh tips <feature-dir>" >&2; return 1; }
  local fd feat r br bad=0; fd=$(cd "$1" && pwd -P); feat=$(basename "$fd")
  while IFS= read -r r; do
    if ! git -C "$r" rev-parse --git-dir >/dev/null 2>&1; then echo "$(basename "$r"): not a git repo"; bad=1
    elif br=$(integration_branch "$r" "$feat"); then echo "$(basename "$r") $br $(git -C "$r" rev-parse --short "$br")"
    else echo "$(basename "$r"): no feature/$feat or $feat branch"; bad=1; fi
  done < <(repo_dirs "$fd")
  return "$bad"
}

# The wave checkpoint by hand was 30 `cat >> WAVES.md` and 33 `worktree add` loops in one run, the worktree names
# drifting between -NN-slug and -NN. Refuses before any side effect when a ticket is missing, finished (done, wontfix,
# cancelled), has no integration branch to start from, or may not start (set_refusal). The heading goes in last, and a
# rerun of the newest wave while it has no review (git failed partway, a retry) adds none: a second heading for the same
# tickets made every set done refuse until that phantom wave had a review.
cmd_wave(){
  local fd=${1:-} n f fs=() rs=() ws=() bs=() r br w x list="" num last st; shift 2>/dev/null || true
  [ -d "$fd" ] && [ $# -ge 1 ] || { echo "usage: grind.sh wave <feature-dir> <NN>..." >&2; return 1; }
  for n in "$@"; do
    [[ $n =~ ^[0-9]+$ ]] || { echo "wave refused: '$n' is no ticket number" >&2; return 1; }
    f=""; for x in "$(issues_dir "$fd")"/[0-9]*.md; do [ -e "$x" ] && [ $((10#$(num_of "$x"))) = $((10#$n)) ] && f=$x; done
    [ -n "$f" ] || { echo "wave refused: no ticket $n in $fd" >&2; return 1; }
    st=$(grep -iE '^\**Status:' "$f" | head -1 | sed -E 's/^\**Status:\**[[:space:]]*//' || true)
    ! printf '%s' "$st" | grep -qiE '(^|[^a-z])(done|wontfix|cancell?ed)([^a-z]|$)' \
      || { echo "wave refused: ticket $n is $st already; a fix round reopens it with set <ticket> in-progress, not a wave" >&2; return 1; }
    PACE_MARK=0 set_refusal "$f" in-progress || return 1
    r=$(ticket_repo "$f"); br=$(integration_branch "$r" "$(basename "$fd")" 2>/dev/null) \
      || { echo "wave refused: ticket $n: $r has no feature/$(basename "$fd") branch to start from" >&2; return 1; }
    num=$(num_of "$f"); x=$(basename "$f" .md); w=$(ticket_worktrees "$f" | head -1)
    [ -n "$w" ] || w="$(home_of "$fd")/.worktrees/$([ "$r" = "$(home_of "$fd")" ] || echo "$(repo_of "$f")/")$(basename "$fd")-$num-${x#*-}"
    fs+=("$f"); rs+=("$r"); bs+=("$br"); ws+=("$w")
    list="$list${list:+, }$num$([ "$r" = "$(home_of "$fd")" ] || echo " ($(repo_of "$f"))")"
  done
  for x in "${!fs[@]}"; do
    f=${fs[$x]} w=${ws[$x]} num=$(num_of "${fs[$x]}")
    if [ -e "$w/.git" ]; then echo "$num: kept worktree $w ($(git -C "$w" branch --show-current))"
    else mkdir -p "$(dirname "$w")"
      if git -C "${rs[$x]}" rev-parse -q --verify "refs/heads/$(basename "$w")" >/dev/null; then git -C "${rs[$x]}" worktree add -q "$w" "$(basename "$w")"
        # an existing branch is reused where it points: say where that is against the integration tip
        echo "$num: worktree $w (existing branch $(basename "$w") at $(git -C "$w" rev-parse --short HEAD), $(git -C "$w" rev-list --left-right --count "${bs[$x]}...HEAD" | awk '{print $2 " ahead of, " $1 " behind"}') ${bs[$x]})"
      else git -C "${rs[$x]}" worktree add -q -b "$(basename "$w")" "$w" "${bs[$x]}"
        echo "$num: worktree $w (branch $(basename "$w") off ${bs[$x]} $(git -C "$w" rev-parse --short HEAD))"; fi; fi
    mkdir -p "$(feature_of "$f")/evidence/$num"
    "$0" set "$f" in-progress >/dev/null || return 1  # through the dispatcher, so the Event log times each ticket
  done
  echo "set in-progress: $(for f in "${fs[@]}"; do num_of "$f"; done | paste -sd' ' -)"
  last=$(grep -oE '^## Wave [0-9]+' "$fd/WAVES.md" 2>/dev/null | grep -oE '[0-9]+$' | sort -n | tail -1 || true)
  local lt; lt=$( [ -z "$last" ] || awk -v h="## Wave $last" '$0 ~ "^" h "([^0-9]|$)" {x = 1; next} /^## /{x = 0} x && /^Tickets:/ {print; exit}' "$fd/WAVES.md")
  if [ -n "$last" ] && [ -n "$(unreviewed_heading "$fd" "$last")" ] \
    && [ -z "$(for f in "${fs[@]}"; do num=$(num_of "$f"); printf '%s' "$lt" | grep -qE "(^|[^0-9])0*$((10#$num))([^0-9]|\$)" || echo "$num"; done)" ]; then
    echo "## Wave $last already lists these tickets and has no review yet: no new heading"
  else
    [ -f "$fd/WAVES.md" ] || printf '# Waves: %s\n' "$(basename "$fd")" > "$fd/WAVES.md"
    printf '\n## Wave %s\n\nTickets: %s.\n\n1. **Blocking first steps**: TODO\n2. **Independent workstreams**: TODO\n3. **Shared mutable state**: TODO\n4. **Smallest safe decomposition**: TODO\n' \
      $((${last:-0} + 1)) "$list" >> "$fd/WAVES.md"
    echo "## Wave $((${last:-0} + 1)) appended to $fd/WAVES.md: replace each TODO (SKILL.md step 3) before launching"; fi
  echo "$TESTS_RULES"
}
# Nothing when wave <n>'s heading has a review on the ledger, else the heading.
unreviewed_heading(){ local h; h=$(grep -E "^## Wave $2([^0-9]|\$)" "$1/WAVES.md" | head -1)
  awk -F'\t' -v h="$h" '$1 == h {r = 1} END {if (!r) print h}' "$(ledger_of "$1")" 2>/dev/null || echo "$h"; }

# A question goes to the user's phone, then gets its stamp: "asked" written by hand meant the user saw some 11 to 16 h
# later, and blocking questionnaires timed out twice while they slept (an 86-ticket run, retro 2026-12-13).
# One message per question (a Telegram message holds 4000 characters); one that fails stops the rest, unstamped.
# Without Telegram credentials (a pack user who has none) each is stamped "in chat only" for the reply to carry.
NOTIFY=${GRIND_NOTIFY:-$HOME/.agents/hooks/notify.ts}
cmd_ask(){
  local fd=${1:-} q n text err now feat sent=""; shift 2>/dev/null || true
  [ -d "$fd" ] && [ $# -ge 1 ] || { echo "usage: grind.sh ask <feature-dir> <n>..." >&2; return 1; }
  q="$(dirname "$0")/questions.ts"; feat=$(basename "$(cd "$fd" && pwd -P)")
  node "$q" text "$fd" "$@" >/dev/null || return 1  # a missing or answered item refuses them all, before any send
  now=$(date -u +%Y-%m-%dT%H:%MZ)
  if [ ! -f "$HOME/.agents/hooks/telegram.json" ]; then
    node "$q" stamp "$fd" "$now (in chat only: no Telegram set up)" "$@"
    echo "no Telegram credentials ($HOME/.agents/hooks/telegram.json): put these in your reply now; stamped asked $now (in chat only)"
    node "$q" text "$fd" "$@"; return 0; fi
  for n in "$@"; do
    text=$(node "$q" text "$fd" "$n") || return 1
    err=$(printf '%s: a question for you (answer in the agent'"'"'s chat with its number; the run keeps building what it does not block)\n\nQ%s. %s\n' "$feat" "$n" "${text#*. }" | node "$NOTIFY" say grind 2>&1 >/dev/null) || err=${err:-notify.ts failed}
    if [ -n "$err" ]; then echo "ask: Q:$feat#$n not sent ($err); not stamped${sent:+, sent before it:$sent}" >&2; return 1; fi
    node "$q" stamp "$fd" "$now" "$n"; sent="$sent Q:$feat#$n"
  done
  echo "sent by Telegram and stamped asked $now:$sent; name them in your reply too"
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
# "<load> <CPUs> <memory free %>"; GRIND_LOAD stands in for the host (selftest).
host(){ [ -z "${GRIND_LOAD:-}" ] || { echo "$GRIND_LOAD"; return; }
  local load ncpu free
  load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}') || true; ncpu=$(sysctl -n hw.ncpu 2>/dev/null || echo 1)
  [ -n "$load" ] || load=$(awk '{print $1}' /proc/loadavg 2>/dev/null || echo 0)
  free=$(memory_pressure -Q 2>/dev/null | grep -oE '[0-9]+%' | tr -d %) || true
  echo "$load $ncpu ${free:-100}"; }
overloaded(){ host | awk '{exit !($1 > 2*$2 || $3 < 20)}'; }
machine(){
  local load ncpu free swap
  read -r load ncpu free <<< "$(host)"
  swap=$(sysctl -n vm.swapusage 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="used") print $(i+2)}') || true
  echo "== machine: load $load on $ncpu CPUs, swap used ${swap:-?}, memory free ${free}%"
  if overloaded; then
    echo "OVERLOADED (load above 2x CPUs or memory free under 20%): frontier lists only half the ready tickets; launch those, no bench, and name the other heavy sessions (another grind, emulators, dev stacks)."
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
# --no-session, 54 subagent-hours of one run left nothing to look at (retro 2026-12-07). subagents.ts lists them.
SUBAGENT_SESSIONS=${GRIND_SUBAGENT_SESSIONS:-$HOME/.pi/agent/sessions/subagents}
subagents(){ [ -d "$SUBAGENT_SESSIONS" ] || return 0; node "$(dirname "$0")/subagents.ts" "$SUBAGENT_SESSIONS"; }

# "What is the grind doing / how long left" cost 39-66 tool calls per answer, six times in two weeks (retro 2026-12-06).
cmd_live(){
  [ $# -ge 1 ] || { echo "usage: grind.sh live <feature-dir>" >&2; return 2; }
  local fd proj wt hits now; fd=$(cd "$1" && pwd -P); proj=$(home_of "$fd"); wt="$proj/.worktrees/"; now=$(date +%s)
  hits=$(cwds | awk -v p="$wt" '{c=$0; sub(/^[0-9]+ /, "", c)} index(c,p)==1')
  # pmset -g log takes ~15 s, so it reads in the background while the rest prints; || true because a process lsof
  # listed may exit before ps reads it (grind.sh's own children when run from a worktree), which ended live here
  local oldest start sl=""; oldest=$(printf '%s\n' "$hits" | while read -r pid _; do if [ -n "$pid" ]; then ps -o etime= -p "$pid" 2>/dev/null | xargs | secs || true; fi; done | sort -n | tail -1)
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
  local dir f; dir=$(issues_dir "$fd")
  for f in "$dir"/[0-9]*.md; do [ -e "$f" ] && status_of "$f"; done | sort | uniq -c | sort -rn
  for f in "$dir"/[0-9]*.md; do [ -e "$f" ] && status_of "$f" | grep -qi human && echo "needs-human: $(basename "$f")"; done || true
  echo "pace: $(pace_shown "$fd") ($(pace_says "$(pace_of "$fd")"))"
  node "$(dirname "$0")/status.ts" eta "$fd"   # one ETA rule with status --json, which the pi Board shows
  node "$(dirname "$0")/trace.ts" alerts "$fd" --telegram 2>/dev/null || true   # each alert kind reaches the user once per run
}

# The end-of-run steps were prose, so their order depended on memory: a run ran the full suite before review and paid two
# more hour-long suites for the fixes after it (retro log, 2026-12). Each step is recorded in this order, on a list
# beside the ledger (outside the feature dir), and finish refuses while one is missing, so a run cannot end silently
# incomplete.
GATES=(static review coverage verify fixwave suite deploy journeys replay)
PREREQ_FIX='File its ticket now (grind.sh new <feature-dir> <slug>, citing the answer'"'"'s Q:<feature>#<n>), so the final gates trial-merge it first; when the answer orders nothing outside this run, end its item with "prerequisite: none - <why>".'
GATE_USE="usage: grind.sh gate <feature-dir> [<gate> <artifact path | \"skip: <reason>\">]; gates in order: ${GATES[*]}"
gates_of(){ echo "$(ledger_dir "$1")/GATES.tsv"; }
# A run whose GATES.tsv holds review began its final gates before static existed: static is not due for it, since
# recording it now would clear every gate after it.
missing_gates(){ local f; f=$(gates_of "$1"); [ -f "$f" ] || { printf '%s\n' "${GATES[@]}"; return; }
  awk -F'\t' -v gs="${GATES[*]}" '{ r[$1] = 1 } END { if ("review" in r) r["static"] = 1; n = split(gs, a, " "); for (i = 1; i <= n; i++) if (!(a[i] in r)) print a[i] }' "$f"; }
cmd_gate(){
  local fd=${1:-} g=${2:-} a=${3:-} f x due="" from="" cleared
  [ -d "$fd" ] || { echo "$GATE_USE" >&2; return 1; }
  f=$(gates_of "$fd")
  if [ -z "$g" ]; then  # gate <dir>: what is recorded, and what is due
    for x in "${GATES[@]}"; do
      due=$(awk -F'\t' -v g="$x" '$1 == g {print $2 "   " $3}' "$f" 2>/dev/null || true); printf '%-9s %s\n' "$x" "${due:--}"
    done
    due=$(missing_gates "$fd"); due=${due%%$'\n'*}
    if [ -n "$due" ]; then echo "next due: $due"; else echo "all ${#GATES[@]} gates recorded"; fi
    return 0
  fi
  [[ " ${GATES[*]} " == *" $g "* ]] || { echo "no gate '$g'; gates in order: ${GATES[*]}" >&2; return 1; }
  [ -n "$a" ] || { echo "$GATE_USE" >&2; return 1; }
  case "$a" in
    skip:*[![:space:]]*) ;;
    skip:*) echo "a skip needs its reason: \"skip: <reason>\"" >&2; return 1 ;;
    *) [ -e "$a" ] || { echo "no artifact at $a (an existing path, or \"skip: <reason>\")" >&2; return 1; }
       a="$(cd "$(dirname "$a")" && pwd -P)/$(basename "$a")" ;;
  esac
  # An answer ordering "merge ticket 74 before this feature's MR" waited for the MR step, 3 h of conflicts at ship time
  # (retro 2026-12-13); its ticket exists before any final gate, so they start with its trial merge (SKILL.md step 5).
  local pq; pq=$(checker_report "$(dirname "$0")/questions.ts" prereqs "$fd")
  if [ -n "$pq" ]; then echo "gate $g refused: an answer names a prerequisite that no ticket cites:" >&2; echo "$pq" >&2; echo "$PREREQ_FIX" >&2; return 1; fi
  plain_refusal "gate $g refused" "$fd" || return 1
  # fixwave means the fix work is finished: a refused `set done` sat in the same command as `gate fixwave`, which recorded
  # the gate over a ticket still in-progress (three runs; retro 2026-12-21). Later gates follow it, and a fix sent back
  # records it again; review, coverage and verify may overlap fix tickets of their own findings.
  case $g in fixwave) local ip
    ip=$(for x in "$(issues_dir "$fd")"/[0-9]*.md; do [ -e "$x" ] && status_of "$x" | grep -qix in-progress && basename "$x" || true; done | paste -sd' ' -)
    [ -z "$ip" ] || { echo "gate $g refused: ticket(s) still in-progress: $ip; finish each (grind.sh set <ticket> done) or set it back, then record the gate" >&2; return 1; } ;; esac
  case $g in suite|deploy) shots_refusal "gate $g refused" "$fd" || return 1 ;; esac
  # A new vulnerability the scan classed bug (CVSS 7 or more, or unscored; Q:static-checks#2, #7) gets a fix ticket
  # before the review starts: each bug line needs a ticket file naming its key's ID or one of its ids.
  if [ "$g" = static ] && [ -f "$a" ]; then local l id ids un=""
    while IFS= read -r l; do ids=$(cut -d' ' -f3 <<< "$l"); ids=${ids##*:}
      [[ $l != *" ids "* ]] || ids+=" ${l##* ids }"
      for id in $ids; do grep -qsF -- "$id" "$(issues_dir "$fd")"/[0-9]*.md && continue 2; done
      un+="  $l"$'\n'
    done < <(grep -E '^bug ' "$a" || true)
    [ -z "$un" ] || { printf 'gate static refused: a bug line names a vulnerability no ticket names:\n%s' "$un" >&2
      echo "File one fix ticket per line (grind.sh new $fd <slug>, **Origin:** gate static, naming its ID); govulncheck tells whether the code reaches it, and the ticket may close on that." >&2; return 1; }; fi
  # A suite log ending "SUITE DONE: 0 pass, 1 fail" was recorded as the suite gate (retro 2026-12-22): a red step needs
  # its reds explained in FLAKY.md (a line naming evidence/suite/) or a fix and a green run.
  if [ "$g" = suite ] && [ -f "$a" ] && grep -qE '^SUITE DONE: .* [1-9][0-9]* fail' "$a" && ! grep -qs 'evidence/suite/' "$fd/FLAKY.md"; then
    echo "gate suite refused: $(grep -E '^SUITE DONE' "$a" | tail -1); fix each red and run the suite again, or, when a rerun of the red tests alone is green, write one FLAKY.md line per cause naming its evidence/suite/ log" >&2; return 1; fi
  # Journeys waited for the user's go at every run's end, though the full set takes minutes: they are a normal step
  # (Q:replay-20261220#8), so with a runner in the project only the user's answer skips them.
  if [[ $g:$a == journeys:skip:* ]]; then local jr q ok=""; jr=$(ls "$(home_of "$fd")"/.agents/skills/verify-*/scripts/journeys.sh 2>/dev/null | head -1 || true)
    for q in $(grep -oE "Q:$(basename "$fd")#[0-9]+" <<< "$a" | grep -oE '[0-9]+$' || true); do node "$(dirname "$0")/questions.ts" answered "$fd" "$q" && ok=1 && break; done
    [ -z "$jr" ] || [ -n "$ok" ] || { echo "gate journeys refused: $jr runs this project's journeys; run them (SKILL.md step 5.7), or cite the user's answer to skip: \"skip: <reason> (Q:$(basename "$fd")#<n>)\"" >&2; return 1; }; fi
  case $g:$a in suite:skip:*|deploy:skip:*) tips_refusal "gate $g refused" "$fd" || return 1 ;; suite:*|deploy:*) tips_refusal "gate $g refused" "$fd" "$a" || return 1 ;; esac
  due=$(missing_gates "$fd"); due=${due%%$'\n'*}
  for x in "${GATES[@]}"; do
    [ "$x" != "$g" ] || break
    [ "$x" != "$due" ] || { echo "gate $g refused: $due is due first (gates in order: ${GATES[*]})" >&2; return 1; }
  done
  mkdir -p "$(dirname "$f")"
  # recording a gate again (after the fix wave loops back) clears it and every later gate: they ran on the old code
  for x in "${GATES[@]}"; do [ "$x" != "$g" ] && [ -z "$from" ] || from="$from $x "; done
  cleared=$(awk -F'\t' -v later="$from" -v g="$g" '$1 != g && index(later, " " $1 " ") { printf "%s%s", s, $1; s = " " }' "$f" 2>/dev/null || true)
  { awk -F'\t' -v later="$from" 'index(later, " " $1 " ") == 0' "$f" 2>/dev/null || true; printf '%s\t%s\t%s\n' "$g" "$(oneline "$a")" "$(date '+%Y-%m-%dT%H:%M')"; } > "$f.tmp"
  mv "$f.tmp" "$f"; echo "recorded gate $g"
  # the base each repo's suite ran on, so a later sync knows which base changes it never saw (cmd_sync)
  if [ "$g" = suite ]; then local r b br; : > "$(dirname "$f")/SUITE_BASE"
    while IFS= read -r r; do b=$(base_of "$fd" "$r"); br=$(integration_branch "$r" "$(basename "$(cd "$fd" && pwd -P)")" 2>/dev/null) || continue
      [ -z "$b" ] || printf '%s\t%s\n' "$r" "$(git -C "$r" merge-base "refs/remotes/origin/$b" "refs/heads/$br" 2>/dev/null || true)" >> "$(dirname "$f")/SUITE_BASE"
    done < <(repo_dirs "$fd"); fi
  # on stderr, so the Event log names them: a silent clear left the run unsure why finish refused
  [ -z "$cleared" ] || echo "cleared gates $cleared: recorded before $g, they ran on the old code; record them again in order" >&2
}

# The base moved 5 times in a week and each move became a sync ticket per feature, with its implementer, recheck and
# wave review (Q:replay-20261220#4). sync merges origin/<base> into each integration branch itself: a clean merge is
# committed and the tests its diff touches run, no ticket; a conflict or a red test undoes it and asks for a sync ticket.
# At most once a day (SYNC beside the ledger), --force "<reason>" aside. After gate suite, a base change to a file the
# feature changed clears suite and the later gates: the suite ran on code that no longer ships.
# shortcut: Go packages are those holding a changed .go file, not their importers; GOWORK=off when the repo is outside
# the go.work Go finds, which breaks a repo that builds only through a parent go.work.
sync_tests(){ local iw=$1 fs=$2 x pre=""
  if grep -q '"vitest"' "$iw/package.json" 2>/dev/null; then
    x=$(grep -E '^src/' <<< "$fs" | grep -vE '\.(test|spec)\.|/(__tests__|generated)/|\.(css|md|json)$' || true)
    # shellcheck disable=SC2046
    [ -z "$x" ] || printf 'pnpm vitest related --run --passWithNoTests %s\n' "$(printf '%q ' $(tr '\n' ' ' <<< "$x") | sed 's/ $//')"
  fi
  if [ -f "$iw/go.mod" ]; then
    x=$(grep -E '\.go$' <<< "$fs" | grep -v '^vendor/' | while read -r f; do d=$(dirname "$f"); [ ! -d "$iw/$d" ] || echo "./$d"; done | sort -u | paste -sd' ' -)
    [ -n "$(cd "$iw" && go env GOWORK 2>/dev/null)" ] && ! (cd "$iw" && go list -m >/dev/null 2>&1) && pre="GOWORK=off "
    [ -z "$x" ] || echo "${pre}go test -count=1 $x"
  fi; }
SYNC_USE='usage: grind.sh sync <feature-dir> [--base <branch>] [--force "<reason>"] [<repo>...]'
cmd_sync(){
  local fd=${1:-} base="" force="" repos=() r; shift 2>/dev/null || true
  [ -d "$fd" ] || { echo "$SYNC_USE" >&2; return 1; }
  while [ $# -gt 0 ]; do case $1 in
    --base) base=${2:-}; [ -n "$base" ] || { echo "$SYNC_USE" >&2; return 1; }; shift 2 ;;
    --force) force=${2:-}; [[ $force =~ [^[:space:]] ]] || { echo "sync: --force needs its reason" >&2; return 1; }; shift 2 ;;
    *) repos+=("$1"); shift ;; esac; done
  local feat proj ld last now; fd=$(cd "$fd" && pwd -P); feat=$(basename "$fd"); proj=$(home_of "$fd"); ld=$(ledger_dir "$fd"); now=$(date +%s)
  last=$(tail -1 "$ld/SYNC" 2>/dev/null | cut -f2 || true)
  if [ -n "$last" ] && [ $((now - last)) -lt 86400 ]; then
    [ -n "$force" ] || { echo "sync refused: the last sync was $(( (now - last) / 3600 )) h ago ($(tail -1 "$ld/SYNC" | cut -f1)); base moves wait for one sync a day (the user, 2026-12-20), or --force \"<reason>\"" >&2; return 1; }
    echo "sync forced within 24 h: $force" >&2; fi
  [ ${#repos[@]} -gt 0 ] || while IFS= read -r r; do integration_branch "$r" "$feat" >/dev/null 2>&1 && repos+=("$r"); done < <(repo_dirs "$fd")
  [ ${#repos[@]} -gt 0 ] || { echo "sync refused: no repo of $feat has its integration branch" >&2; return 1; }
  local i b br iw fda iwa ex dirty out code conf head fs cmds c log g mine theirs sb overlap from x merged="" bad=0
  for i in "${!repos[@]}"; do r=${repos[$i]}; [ -d "$r" ] || r=$proj/$r; [ -d "$r" ] && r=$(cd "$r" && pwd -P); repos[$i]=$r
    integration_branch "$r" "$feat" >/dev/null 2>&1 || { echo "sync refused: $r has no integration branch of $feat" >&2; return 1; }
    b=${base:-$(base_of "$fd" "$r")}
    [ -n "$b" ] || { echo "sync refused: no base recorded for $(basename "$r"); give --base <branch> once (its MR target, from the project AGENTS.md)" >&2; return 1; }
  done
  [ -z "$base" ] || for r in "${repos[@]}"; do mkdir -p "$ld"; printf '%s\t%s\n' "$r" "$base" >> "$ld/BASE"; done
  for r in "${repos[@]}"; do b=$(base_of "$fd" "$r"); br=$(integration_branch "$r" "$feat"); iw=$(integration_worktree "$r" "$br")
    [ -n "$iw" ] || { echo "sync refused: $br is checked out nowhere in $r" >&2; bad=1; continue; }
    fda=$fd; iwa=$(cd "$iw" && pwd -P); ex=""; case $fda/ in "$iwa"/*) ex=":(exclude)${fda#"$iwa"/}" ;; esac
    dirty=$(git -C "$iw" status --porcelain --untracked-files=no -- . ${ex:+"$ex"})
    [ -z "$dirty" ] || { echo "sync refused: uncommitted changes in $iw" >&2; bad=1; continue; }
    out=$(git -C "$r" fetch -q origin "$b" 2>&1) || { echo "sync refused: git fetch origin $b in $r failed: $(oneline "$out")" >&2; bad=1; continue; }
    if git -C "$iw" merge-base --is-ancestor "refs/remotes/origin/$b" HEAD; then echo "$(basename "$r"): $br already holds origin/$b"; continue; fi
    head=$(git -C "$iw" rev-parse HEAD); code=0
    out=$(git -C "$iw" merge --no-ff -m "Merge origin/$b into $br (grind.sh sync)" "refs/remotes/origin/$b" 2>&1) || code=$?
    if [ "$code" != 0 ]; then conf=$(git -C "$iw" diff --name-only --diff-filter=U | paste -sd' ' -)
      git -C "$iw" rev-parse -q --verify MERGE_HEAD >/dev/null && git -C "$iw" merge --abort >/dev/null 2>&1
      echo "sync refused: ${conf:+conflict in $conf }merging origin/$b into $br ($(basename "$r")), merge aborted; open a sync ticket: grind.sh new $fd sync-${b//\//-} (**Origin:** gate sync), built through grind.sh wave" >&2
      [ -n "$conf" ] || echo "$out" >&2; bad=1; continue; fi
    fs=$(git -C "$iw" diff --name-only "$head" HEAD); cmds=$(sync_tests "$iw" "$fs")
    log=$fd/evidence/sync/$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$r").log; mkdir -p "$(dirname "$log")"
    echo "# sync $(basename "$r") $br@$(git -C "$iw" rev-parse --short HEAD) from origin/$b" > "$log"; code=0
    while IFS= read -r c; do [ -n "$c" ] || continue
      g=$(node "${GRIND_TEST_GUARD:-$HOME/.agents/hooks/test_guard.ts}" --check "$c" 2>&1) || { echo "sync: test guard refused $c: $g" >&2; code=1; break; }
      echo "\$ $c" >> "$log"; (cd "$iw" && bash -c "$c") >> "$log" 2>&1 || { code=$?; echo "exit=$code" >> "$log"; break; }; echo "exit=0" >> "$log"
    done <<< "$cmds"
    if [ "$code" != 0 ]; then git -C "$iw" reset -q --hard "$head"
      echo "sync refused: targeted tests red after merging origin/$b into $br ($log); merge undone; open a sync ticket: grind.sh new $fd sync-${b//\//-} (**Origin:** gate sync)" >&2; bad=1; continue; fi
    merged="$merged $(basename "$r")"
    echo "$(basename "$r"): merged origin/$b into $br at $(git -C "$iw" rev-parse --short HEAD); tests: ${cmds:-none touch it}${cmds:+ pass} ($log)"
    echo "  base commits it brought in (a change to security policy is a question for the user):"; git -C "$iw" log --oneline --no-merges "$head..HEAD" | head -20 | sed 's/^/    /'
    # after gate suite: the base's changes since the suite's base against the feature's own files
    if awk -F'\t' '$1 == "suite" {f = 1} END {exit !f}' "$(gates_of "$fd")" 2>/dev/null; then
      sb=$(awk -F'\t' -v r="$r" '$1 == r {s = $2} END {print s}' "$ld/SUITE_BASE" 2>/dev/null || true); [ -n "$sb" ] || sb=$(git -C "$iw" merge-base "$head" "refs/remotes/origin/$b")
      theirs=$(git -C "$iw" diff --name-only "$sb" "refs/remotes/origin/$b"); mine=$(git -C "$iw" diff --name-only "refs/remotes/origin/$b" HEAD)
      overlap=$(comm -12 <(sort -u <<< "$theirs") <(sort -u <<< "$mine") | grep . | head -5 | paste -sd' ' - || true)
      if [ -n "$overlap" ]; then from=""
        for x in "${GATES[@]}"; do [ "$x" != suite ] && [ -z "$from" ] || from="$from $x "; done
        awk -F'\t' -v later="$from" 'index(later, " " $1 " ") == 0' "$(gates_of "$fd")" > "$(gates_of "$fd").tmp" && mv "$(gates_of "$fd").tmp" "$(gates_of "$fd")"
        echo "suite must rerun: the base changed $overlap, which this feature changed too; gate suite and the later gates are cleared" >&2
      else echo "  gate suite stands: the base changed no file this feature changed"; fi
    fi
  done
  [ -z "$merged" ] || { mkdir -p "$ld"; printf '%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%MZ)" "$now" "${merged# }" "$force" >> "$ld/SYNC"
    echo "tips moved: paste grind.sh tips $fd into REVIEW.html and DEPLOY.md again"; }
  return "$bad"; }

# A finished run left feature/<feature> checked out in its integration worktree, so the user could not check it out
# in their own checkout (retro 2026-12-06). Removing a clean worktree loses nothing: the branch keeps every commit.
# A kept worktree is a refusal: finish exits 1 and its reason goes to stderr, so the Event log records it.
cmd_finish(){
  [ -d "${1:-}" ] || { echo "usage: grind.sh finish <feature-dir> [branch]" >&2; return 1; }
  local out miss; miss=$(missing_gates "$1" | paste -sd' ' -)
  if [ -n "$miss" ]; then
    echo "finish refused, final gates not recorded: $miss" >&2
    echo "Record each final step as it ends (grind SKILL.md step 5): grind.sh gate <feature-dir> <gate> <artifact | \"skip: <reason>\">; grind.sh gate <feature-dir> shows the next due." >&2
    return 1
  fi
  plain_refusal "finish refused" "$1" || return 1
  node "$(dirname "$0")/trace.ts" feature "$1" 2>/dev/null | sed -n 1p || true   # where the lead time went (Q:replay-20261220#10)
  local dp; dp=$(awk -F'\t' '$1 == "deploy" {print $2}' "$(gates_of "$1")"); [ -f "$dp" ] || dp=""
  tips_refusal "finish refused" "$1" ${dp:+"$dp"} || return 1
  shots_refusal "finish refused" "$1" || return 1
  out=$(finish_worktrees "$@")
  [ -z "$out" ] || printf '%s\n' "$out" | grep -v '^kept ' || true
  ! printf '%s\n' "$out" | grep '^kept ' >&2
}
finish_worktrees(){
  local fd feat br repo top w b busy; fd=$(cd "$1" && pwd -P); feat=$(basename "$fd"); br=${2:-}
  for f in "$(issues_dir "$fd")"/[0-9]*.md; do [ -e "$f" ] && is_done "$f" && drop_worktrees "$f"; done
  busy=$(cwds | sed -E 's/^[0-9]+ //')
  repo_dirs "$fd" | while read -r repo; do
    # a ticket naming a missing repo (check reports it) once ended finish on git's error, before its list
    git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || { echo "skipped $repo: not a git repo (a ticket's Repo line names it; grind.sh check)"; continue; }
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
# the review's path into the feature dir (one run's wave 5, palette.txt), and each wave rebuilt the cp by hand.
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
  local dr; dr=$(draft_solution "$1")
  if [ -n "$dr" ]; then echo "a spec or tickets sit beside a draft $dr (no Approved: yes line):"; echo "$DRAFT_FIX"; bad=1; fi
  local fu; fu=$(followups "$1")
  if [ -n "$fu" ]; then
    echo "DECISIONS.md has a follow-up with no route:"; echo "$fu"; echo "$FOLLOWUP_FIX"; bad=1
  fi
  local mr; mr=$(misroutes "$1")
  if [ -n "$mr" ]; then
    echo "a route to POLISH.md lands on an item that does not carry it:"; echo "$mr"; echo "$MISROUTE_FIX"; bad=1
  fi
  local lk; lk=$(bad_links "$1")
  if [ -n "$lk" ]; then
    echo "a Link ID is missing or malformed ($LINK_MARKER opts this dir in):"; echo "$lk"; echo "$LINKS_FIX"; bad=1
  fi
  local rv; rv=$(bad_reversals "$1")
  if [ -n "$rv" ]; then
    echo "a Reversal does not list every record that relied on the answer it reverses:"; echo "$rv"; echo "$REVERSAL_FIX"; bad=1
  fi
  local us; us=$(unsent "$1")
  if [ -n "$us" ]; then
    echo "a question of this run is unsent, or unanswered 12 h after its send:"; echo "$us"; echo "$UNSENT_FIX"; bad=1
  fi
  local dn; dn=$(dup_numbers "$1")
  if [ -n "$dn" ]; then
    echo "two tickets share a number; renumber the one fewer files cite, and file new tickets with grind.sh new:"; echo "$dn"; bad=1
  fi
  local pk; pk=$(pack_leaks)
  if [ -n "$pk" ]; then
    echo "a file implementers read names the hidden wave review (wave-review.md \"Secrecy\"); reword it:"; echo "$pk"; bad=1
  fi
  if single_repo "$proj" "$1" && [ "$(git -C "$proj" rev-parse --show-toplevel)" = "$proj" ]; then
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

# The Event log: a refused set printed to stderr and was gone, so nobody could tell which gate fires or never fires.
# Every command not on READ_ONLY goes through `logged`, at the dispatcher, so a command added later is logged too.
# It appends one line beside the ledger, outside the feature dir, so the secrecy check never sees it: UTC time,
# command (set carries its status, recheck its --fresh), ticket number (reviewed: the wave heading), exit status,
# first stderr line, the harness session id.
# A command naming no existing feature dir (a ticket path under one counts) has nowhere to log and is not logged.
# Writing it is best effort and never changes the exit status.
# Each Event log's absolute path goes once into the registry, so replay finds it however the commands named the dir.
events_of(){ echo "$(ledger_dir "$1")/EVENTS.tsv"; }
EVENT_LOGS=${GRIND_EVENT_LOGS:-$HOME/.agents/lockin/event-logs.txt}
oneline(){ printf '%s' "$1" | tr '\t\r\n' '   '; }
# One field of an Event log line, cut to 300 characters: lines over about 1 KB from commands run at once interleaved,
# since the append is then more than one write.
field(){ local x; x=$(oneline "$1"); printf '%s' "${x:0:300}"; }
# A feature dir: it holds issues/ or a ticket file directly.
is_feature(){ [ -d "$1/issues" ] || ls "$1"/[0-9]*.md >/dev/null 2>&1; }
# The session id of the harness running this command, its nearest ancestor process named claude or pi: a Claude Code
# started from a pi shell inherits PI_SESSION_ID, and a pi started from Claude Code CLAUDE_CODE_SESSION_ID.
# Only one id set (or none): that one, with no process listed. Both set and no such ancestor (nohup, no ps): Claude Code's.
session_id(){ local h
  if [ -z "${CLAUDE_CODE_SESSION_ID:-}" ] || [ -z "${PI_SESSION_ID:-}" ]; then echo "${CLAUDE_CODE_SESSION_ID:-${PI_SESSION_ID:-}}"; return; fi
  h=$(ps -A -o pid=,ppid=,comm= 2>/dev/null | awk -v p="$PPID" '{ c = $3; for (i = 4; i <= NF; i++) c = c " " $i; sub(/.*\//, "", c); up[$1] = $2; name[$1] = c }
    END { for (n = 0; p > 1 && (p in up) && n < 100; n++) { if (name[p] == "claude" || name[p] == "pi") { print name[p]; exit } p = up[p] } }')
  case $h in pi) echo "$PI_SESSION_ID" ;; *) echo "$CLAUDE_CODE_SESSION_ID" ;; esac; }
# Add an Event log's path to the registry once. Commands that start at once (a wave's implementers) would each find it
# missing and add it, so the check and the append run under a mkdir lock; a lock left by a killed command is removed
# after about 2 s.
register(){ local f=$1 lock=$EVENT_LOGS.lock i
  grep -qxF "$f" "$EVENT_LOGS" 2>/dev/null && return 0
  mkdir -p "$(dirname "$EVENT_LOGS")"
  for i in $(seq 40); do mkdir "$lock" 2>/dev/null && break; sleep 0.05; done
  grep -qxF "$f" "$EVENT_LOGS" 2>/dev/null || echo "$f" >> "$EVENT_LOGS"
  rmdir "$lock" 2>/dev/null || true; }
logged(){ # <command> <args...>: run cmd_<command>, stderr shown as it comes and its first line kept, then log one line
  local c=$1 fd="" t="" a e o code f x; shift
  # a closed stderr (2>&-) made tee fail, so the command died of SIGPIPE (141) and its reason went unlogged
  [ -e /dev/fd/2 ] || exec 2>/dev/null  # bash's test checks the descriptor itself, silently
  a=${1:-}  # the first argument names the run: a ticket file or the feature dir
  if [ "$c" = recheck ] && [ "$a" = --fresh ]; then a=${2:-}; c="recheck --fresh"; fi
  if [ "$c" = recheck ] && [ "$a" = --bg ]; then  # its first ticket file names the run, wherever a mistyped call put it
    a=""; for x in "${@:3}"; do [ -f "$x" ] && { a=$x; break; }; done; c="recheck --bg"; fi
  if [ -f "$a" ]; then fd=$(feature_of "$a"); t=$(num_of "$a" 2>/dev/null || true)
  elif [ -d "$a" ]; then fd=$a; t=${2:-}          # new: the slug, reviewed: the heading, evidence: the dest, finish: the branch
  elif [ -n "$a" ] && is_feature "$(feature_of "$a")"; then  # a mistyped ticket file, or a glob that matched nothing
    fd=$(feature_of "$a"); t=$(num_of "$a" 2>/dev/null || true); fi
  [ "$c" != set ] || c="set ${2:-}"
  [ "$c" != gate ] || case ${3:-} in skip:*) c="gate skip" ;; esac
  # where to log, found before the command runs: finish may remove the worktree holding the feature dir
  f=""; [ ! -d "$fd" ] || f=$(events_of "$fd" 2>/dev/null) || f=""
  e=$(mktemp 2>/dev/null) || e=/dev/null; o=$(mktemp 2>/dev/null) || o=""
  set +e
  # stdout waits in $o until the Event log line is written, and tee ignores SIGPIPE: `set done | head -1` once died of
  # SIGPIPE (141) between the status write and the worktree removal, 14 times in one run; a closed reader now cuts
  # only output. stderr still streams (a recheck's FAIL lines).
  { (set -e; "cmd_${c%% *}" "$@") 2>&1 1>"${o:-/dev/fd/3}" 3>&- | (trap '' PIPE; exec tee "$e" >&2 2>/dev/null); code=${PIPESTATUS[0]}; } 3>&1
  set -e
  if [ "$c" = new ] && [ "$code" = 0 ]; then  # the number it filed: the newest ticket with that slug
    t=$( (ls "$(issues_dir "$fd")" | grep -E "^[0-9]+-$t\.md\$" | sort -n | tail -1 | grep -oE '^[0-9]+') 2>/dev/null || echo "$t")
  fi
  if [ -n "$f" ]; then
    { mkdir -p "$(dirname "$f")" && printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(field "$c")" "$(field "$t")" "$code" \
      "$(field "$(head -1 "$e")")" "$(field "$(session_id)")" >> "$f"
      register "$f"; } 2>/dev/null || true
  fi
  # The session's REQUEST.md follows the dir it works in (tactics "Shared record"); init names a dir only once it exists.
  [ -n "$fd" ] || { [ "$c" = init ] && [ -d "$a" ] && fd=$a; } || true
  if [ -n "$fd" ] && [ -d "$fd" ]; then local s; s=$(session_id)
    [ -z "$s" ] || node "$(dirname "$0")/../tactics/scripts/request.ts" bind "$s" "$fd" "$(dirname "$(events_of "$fd")")" >/dev/null 2>&1 || true
  fi
  local first=""; [ "$code" = 0 ] || first=$(field "$(head -1 "$e" 2>/dev/null)")
  [ "$e" = /dev/null ] || rm -f "$e"
  [ -z "$o" ] || { cat "$o" 2>/dev/null || true; rm -f "$o"; }
  # The verdict goes last: a refusal ends with its fix hint, and `set ... done 2>&1 | tail -1` showed only the hint, so
  # the orchestrator took the ticket for done and recorded the next gate in the same command (retro 2026-12-21).
  [ "$code" = 0 ] || echo "grind.sh $c${t:+ $t} failed (exit $code)${first:+: $first}" >&2
  return "$code"
}

# Temp repos only; each layout a real run uses: the feature dir in the main checkout, and inside a worktree
# (.scratch tracked on the integration branch, a 93-ticket run).
cmd_selftest(){
  local self t fails=0 p fd tk out w total wall user sys cpu_ms
  set +e  # a failing command is a FAIL line below, not the end of the selftest
  self="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"; t=$(cd "$(mktemp -d)" && pwd -P)
  export GRIND_TEST_GUARD; GRIND_TEST_GUARD=$(dirname "$self")/../../hooks/test_guard.ts  # the repo's guard, not the installed one
  export GRIND_EVENT_LOGS=$t/event-logs.txt  # the Event log registry: never the real home's
  export REQUEST_HOME=$t  # request.ts bindings and transcripts: never the real home's
  export GRIND_LOAD="0 8 100"  # a quiet host, so a busy one never halves a frontier under test
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
  # A recheck log of this output must pass the feature dir check (leaks above): print the hidden ledger dir by role, not by name.
  unleak(){ sed -E "s/[.]?[Ww][Aa][Vv][Ee][- ]?[Rr][Ee][Vv][Ii][Ee][Ww]/the ledger dir/g"; }
  ok(){ echo "ok   $*" | unleak; }
  bad(){ echo "FAIL $*" | unleak; fails=$((fails + 1)); }
  has(){ printf '%s\n' "$out" | grep -qF -- "$1"; }
  ticket(){ mkdir -p "$1/issues"; printf '# %s\n\n**Status:** in-progress\n**Blocked by:** None\n\n- [ ] it works\n' "$2" > "$1/issues/$2-x.md"; echo "$1/issues/$2-x.md"; }
  # a ticket worktree <dir> of <repo> off <base>, one commit, fast-forwarded into the checkout <into> when given
  ticket_wt(){ local repo=$1 w=$2 base=$3 into=${4:-} name; name=$(basename "$2")
    git -C "$repo" worktree add -q -b "$name" "$w" "$base"
    echo "$name" > "$w/$name.txt"; git -C "$w" add -A; git -C "$w" commit -qm "$name"
    [ -z "$into" ] || git -C "$into" merge -q --ff-only "$name"; }
  finish_ticket(){ "$self" tick "$1" 1 selftest >/dev/null && "$self" recheck "$1" "$2" true >/dev/null; }
  # gates <feature-dir> <artifact> <gate>...: record each; a ticket in-progress passes fixwave as done, then is in-progress
  # again (the fixtures keep their tickets open; gate fixwave refuses while one is in-progress)
  gates(){ local fd=$1 a=$2 c f ip; shift 2; ip=$(grep -lx '[*][*]Status:[*][*] in-progress' "$fd"/issues/[0-9]*.md 2>/dev/null || true)
    for c in "$@"; do
      [ "$c" != fixwave ] || for f in $ip; do sed -i '' 's/^[*][*]Status:[*][*] in-progress$/**Status:** done/' "$f"; done
      "$self" gate "$fd" "$c" "$a" >/dev/null 2>&1
      [ "$c" != fixwave ] || for f in $ip; do sed -i '' 's/^[*][*]Status:[*][*] done$/**Status:** in-progress/' "$f"; done
    done; return 0; }

  # B. normal layout: feature dir in the main checkout
  p=$t/normal; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.scratch/\n.worktrees/\n' > "$p/.git/info/exclude"
  fd=$p/.scratch/feat; tk=$(ticket "$fd" 01); ticket_wt "$p" "$p/.worktrees/feat-01-x" main "$p"
  finish_ticket "$tk" "$p"; out=$("$self" set "$tk" done 2>&1)
  has "removed worktree $p/.worktrees/feat-01-x" && [ ! -d "$p/.worktrees/feat-01-x" ] && ok "B normal layout: set done removes the merged ticket worktree" || bad "B normal layout: $out"
  tk=$(ticket "$fd" 02); ticket_wt "$p" "$p/.worktrees/feat-02-x" main
  finish_ticket "$tk" "$p"; out=$("$self" set "$tk" done 2>&1)
  has "kept worktree $p/.worktrees/feat-02-x: its HEAD is on no other branch" && ok "B normal layout: an unmerged ticket worktree stays" || bad "B unmerged: $out"
  # `set done | head -1` closed the pipe and SIGPIPE (exit 141) killed set after the status write, before the worktree
  # removal: 14 calls in one run; `| head -c1` reads one byte and closes it (`| true` might never open it)
  tk=$(ticket "$fd" 51); ticket_wt "$p" "$p/.worktrees/feat-51-x" main "$p"; finish_ticket "$tk" "$p"
  "$self" set "$tk" done 2>&1 | head -c1 >/dev/null
  [ ! -d "$p/.worktrees/feat-51-x" ] && grep -q 'Status:\*\* done' "$tk" && [ "$(tail -1 "$(events_of "$fd")" | cut -f2-4)" = "$(printf 'set done\t51\t0')" ] \
    && ok "B set done into a closed pipe still writes the status, removes the worktree and logs exit 0" || bad "B closed pipe: $(ls "$p/.worktrees") / $(tail -1 "$(events_of "$fd")")"
  # <feature>-<NN> worktrees (no slug) were never removed: 21 cleaned by hand in one run
  tk=$(ticket "$fd" 52); ticket_wt "$p" "$p/.worktrees/feat-52" main "$p"; finish_ticket "$tk" "$p"; out=$("$self" set "$tk" done 2>&1)
  has "removed worktree $p/.worktrees/feat-52 " && [ ! -d "$p/.worktrees/feat-52" ] && ok "B set done removes a merged <feature>-<NN> worktree with no slug" || bad "B no slug: $out"
  # a corpus box proves the rule only with the defect counted over the whole output (retro: five data fix rounds)
  tk=$(ticket "$fd" 31); sed -i '' 's/it works/Corpus: the built dictionary, 40 of 40 handled (evidence\/31\/corpus.md)/' "$tk"
  finish_ticket "$tk" "$p"; out=$("$self" set "$tk" done 2>&1) && bad "B a corpus box without a residual must fail" \
    || { has "names no residual" && ok "B set done refuses a ticked corpus box with no residual count" || bad "B residual: $out"; }
  sed -i '' 's/handled/handled, residual `also written`: 0/' "$tk"; out=$("$self" set "$tk" done 2>&1)
  [ $? = 0 ] && ok "B set done takes a corpus box with its residual count" || bad "B residual given: $out"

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
  printf '**Status:** done\n**Repo:** gone\n' > "$fd/issues/02-gone.md"; git -C "$p/app" worktree add -q -b feature/feat "$p/.worktrees/app/feat"
  gates "$fd" "skip: selftest" "${GATES[@]}"
  out=$("$self" finish "$fd" 2>&1); [ $? = 0 ] && has "skipped $p/gone: not a git repo" && has "removed $p/.worktrees/app/feat " \
    && ok "B multi-repo: finish with a ticket naming a missing repo still removes and lists the worktrees" || bad "B missing repo: $out"

  # D. a pack edit made after the run loaded the pack is named until reread
  local lk=$t/lockin; git init -q -b main "$lk"; mkdir -p "$lk/skills/grind" "$lk/agents"
  echo a > "$lk/skills/grind/SKILL.md"; echo a > "$lk/README.md"; git -C "$lk" add -A; git -C "$lk" commit -qm init
  fd=$t/normal/.scratch/feat; rm -f "$fd/.lockin-rev"
  out=$(GRIND_LOCKIN_REPO=$lk "$self" status "$fd" 2>&1)
  [ "$(cat "$fd/.lockin-rev")" = "$(git -C "$lk" rev-parse HEAD)" ] && ! has NOTICE && ok "D first use records the lockin commit, no notice" || bad "D first use: $out"
  echo b > "$lk/README.md"; git -C "$lk" commit -qam readme
  out=$(GRIND_LOCKIN_REPO=$lk "$self" status "$fd" 2>&1); ! has NOTICE && ok "D a change outside the run's pack files: no notice" || bad "D readme: $out"
  echo b > "$lk/skills/grind/SKILL.md"; git -C "$lk" commit -qam skill
  out=$(GRIND_LOCKIN_REPO=$lk "$self" frontier "$fd" 2>&1) && bad "D frontier over a changed pack must fail" \
    || { has "lockin pack changed" && has "$lk/skills/grind/SKILL.md" && has "grind.sh reread $fd" \
      && ok "D frontier refuses, naming the changed pack file and reread" || bad "D frontier: $out"; }
  tk=$(ticket "$fd" 32); sed -i '' 's/in-progress/ready/' "$tk"
  out=$(GRIND_LOCKIN_REPO=$lk "$self" set "$tk" in-progress 2>&1) && bad "D set in-progress over a changed pack must fail" \
    || { has "lockin pack changed" && has "grind.sh reread $fd" && grep -q 'Status:\*\* ready' "$tk" \
      && ok "D set in-progress refuses and leaves the ticket as it was" || bad "D set in-progress: $out"; }
  rm -f "$tk"
  out=$(GRIND_LOCKIN_REPO=$lk "$self" frontier "$fd" 2>/dev/null); [ -z "$out" ] && ok "D the notice stays off frontier's stdout" || bad "D stdout: $out"
  GRIND_LOCKIN_REPO=$lk "$self" reread "$fd" >/dev/null
  out=$(GRIND_LOCKIN_REPO=$lk "$self" status "$fd" 2>&1); ! has NOTICE && ok "D reread clears the notice" || bad "D reread: $out"

  # H. the implementer's evidence files drive recheck and tick, commands run as written
  fd=$t/normal/.scratch/feat; tk=$(ticket "$fd" 03); printf -- '- [ ] second\n' >> "$tk"; mkdir -p "$fd/evidence/03"
  out=$("$self" recheck "$tk" "$t/normal" 2>&1) && bad "H recheck with no command and no tests.sh must fail" || { has "tests.sh" && ok "H recheck with no tests.sh names the file" || bad "H no tests.sh: $out"; }
  printf '# targeted\n\nFOO_HOME=/x sh -c '"'"'test "$FOO_HOME" = /x'"'"'\ntrue\n' > "$fd/evidence/03/tests.sh"
  out=$("$self" recheck "$tk" "$t/normal" 2>&1); [ "$(grep -c '^\$ ' "$fd/evidence/03/recheck.log")" = 2 ] && has "recheck: pass" \
    && ok "H recheck reads tests.sh, env prefix kept" || bad "H recheck tests.sh: $out $(cat "$fd/evidence/03/recheck.log")"
  local t77; t77=$(ticket "$fd" 77)
  out=$("$self" recheck "$tk" "$t/normal" "bash .worktrees/app/feat-03-x/run.sh" 2>&1) && bad "H a ticket worktree path must be refused" \
    || { has "names a ticket worktree" && "$self" recheck "$t77" "$t/normal" "true .worktrees/app" >/dev/null 2>&1 \
      && ok "H recheck refuses a command naming a ticket worktree, not other .worktrees paths" || bad "H worktree path: $out"; }
  rm -rf "$t77" "$fd/evidence/77"
  # a draft SOLUTION.md: no ticket starts and check fails until the file says Approved: yes
  local sf=$t/sol/.scratch/feat st; git init -q -b main "$t/sol"; st=$(ticket "$sf" 01); sed -i '' 's/in-progress/ready/' "$st"
  printf '# S\n\nApproved: no\n' > "$sf/SOLUTION.md"
  out=$("$self" set "$st" in-progress 2>&1) && bad "H a ticket beside a draft SOLUTION.md must not start" \
    || { has "is a draft" && ! "$self" check "$sf" >/dev/null 2>&1 && ok "H set in-progress and check refuse tickets beside a draft SOLUTION.md" || bad "H draft: $out"; }
  printf '# S\n\nApproved: yes (2026-01-01, user: "ok")\n' > "$sf/SOLUTION.md"
  out=$("$self" set "$st" in-progress 2>&1) && "$self" check "$sf" >/dev/null 2>&1 && ok "H an approved SOLUTION.md lets tickets start" || bad "H approved: $out"
  # Perf: required needs its ## Perf section before done
  printf '**Perf:** required - hot path\n' >> "$st"; "$self" tick "$st" 1 selftest >/dev/null
  out=$("$self" set "$st" done 2>&1); has "no ## Perf section" && ok "H set done refuses a Perf: required ticket with no ## Perf section" || bad "H perf section: $out"
  # an overloaded host halves the wave: frontier lists half the ready tickets (rounded up), never none
  local ff=$t/fr/.scratch/feat i; for i in 01 02 03; do sed -i '' 's/in-progress/ready/' "$(ticket "$ff" $i)"; done
  out=$(GRIND_LOAD="30 8 100" "$self" frontier "$ff" 2>&1)
  [ "$(GRIND_LOAD="30 8 100" "$self" frontier "$ff" 2>/dev/null | wc -l | tr -d ' ')" = 2 ] && has "takes 2 of the 3 ready tickets" \
    && [ "$("$self" frontier "$ff" 2>/dev/null | wc -l | tr -d ' ')" = 3 ] && ok "H frontier on an overloaded host lists half the ready tickets" || bad "H overloaded frontier: $out"
  rm -f "$ff"/issues/0[23]-x.md; out=$(GRIND_LOAD="9 4 10" "$self" frontier "$ff" 2>/dev/null)
  [ "$out" = 01 ] && ok "H an overloaded host still gets one ticket" || bad "H overloaded one: $out"
  # init binds the session to the dir, so the prompt hooks append the user's messages to its REQUEST.md
  env -u CLAUDE_CODE_SESSION_ID PI_SESSION_ID=sess-rq "$self" init "$t/rq/.scratch/feat" >/dev/null 2>&1
  grep -qF "\"dir\":\"$t/rq/.scratch/feat\"" "$t/.agents/lockin/requests/sess-rq" 2>/dev/null \
    && ok "H init binds the session to the dir" || bad "H request binding: $(cat "$t/.agents/lockin/requests/sess-rq" 2>&1)"
  printf '\n## Perf\n\n1. Metric: x\n' >> "$st"; out=$("$self" set "$st" done 2>&1); ! has "no ## Perf section" && ok "H a ## Perf section passes that check" || bad "H perf section kept: $out"
  printf '1\tran it\n' > "$fd/evidence/03/acceptance.tsv"; "$self" tick "$tk" --from-evidence >/dev/null
  printf '1\tran it\n2\tsaw it\n' > "$fd/evidence/03/acceptance.tsv"; out=$("$self" tick "$tk" --from-evidence 2>&1)
  [ "$(grep -c 'Proof:' "$tk")" = 2 ] && grep -q '  Proof: saw it' "$tk" && has "box 1 already ticked" && ok "H tick --from-evidence ticks each row once" || bad "H tick: $out $(cat "$tk")"
  printf '1\tran it\n7\tno such box\n' > "$fd/evidence/03/acceptance.tsv"; out=$("$self" tick "$tk" --from-evidence 2>&1) \
    && bad "H a row naming a missing box must fail" || { has "2: 7" && ok "H tick --from-evidence refuses a row naming a missing box" || bad "H missing box: $out"; }
  # a corpus box left with <N> of <M> and <n> once ticked made set done refuse six times in one run; box and row as written there
  local cb; cb=$(ticket "$fd" 35); mkdir -p "$fd/evidence/35"
  sed -i '' 's/it works/Corpus: every reading with such a note, <N> of <M> handled, residual a sense naming the word itself at its own reading inside a reading with real meanings: <n>, every changed reading listed (`evidence\/35\/corpus.md`)/' "$cb"
  cp "$cb" "$t/cb.md"; printf '1\tlooked at every reading (evidence/35/corpus.md)\n' > "$fd/evidence/35/acceptance.tsv"
  out=$("$self" tick "$cb" --from-evidence 2>&1) && bad "H a corpus row without its counts must not tick the box" \
    || { has "box 1" && has "<N> of <M>" && cmp -s "$cb" "$t/cb.md" && ok "H tick --from-evidence refuses a corpus row without the counts its box leaves open" || bad "H corpus no counts: $out"; }
  printf '1\tevidence/35/corpus.md (run.sh + corpus.go vs v2 321c3fe2): 238 of 238 whole self variant notes beside a real meaning dropped (122 vi, 116 en); residual a sense naming the word itself at its own reading inside a reading with real meanings: 0 (1730 in variant-only readings keep the current handling)\n' > "$fd/evidence/35/acceptance.tsv"
  out=$("$self" tick "$cb" --from-evidence 2>&1); "$self" recheck "$cb" "$t/normal" true >/dev/null 2>&1
  grep -qF -- '- [x] Corpus: every reading with such a note, 238 of 238 handled, residual a sense naming the word itself at its own reading inside a reading with real meanings: 0, every changed' "$cb" \
    && out=$("$self" set "$cb" done 2>&1) && ok "H tick --from-evidence fills a corpus box's <N> of <M> and <n> from its row, and set done takes it" || bad "H corpus fill: $out / $(grep Corpus "$cb")"
  # recheck compares runs of one tests.sh: a fix round's rewritten file starts over (8 refusals in one run), a subset of the same file is caught
  local rh; rh=$(ticket "$fd" 34); "$self" tick "$rh" 1 selftest >/dev/null; mkdir -p "$fd/evidence/34"
  printf 'true\necho slow e2e\n' > "$fd/evidence/34/tests.sh"; "$self" recheck "$rh" "$t/normal" >/dev/null 2>&1; "$self" recheck "$rh" "$t/normal" true >/dev/null 2>&1
  out=$("$self" set "$rh" done 2>&1) && bad "H a rerun dropping a command of the same tests.sh must not pass" \
    || { has "left out commands" && has "echo slow e2e" && ok "H set done refuses a rerun that drops a command of the same tests.sh" || bad "H same tests.sh: $out"; }
  printf 'true\n' > "$fd/evidence/34/tests.sh"; "$self" recheck "$rh" "$t/normal" >/dev/null 2>&1
  out=$("$self" set "$rh" done 2>&1) && ok "H a fix round's rewritten tests.sh starts the comparison over" || bad "H new tests.sh: $out"
  # ...but not past a red command: a fix round that drops the line it failed on passed set done
  local rr; rr=$(ticket "$fd" 36); "$self" tick "$rr" 1 selftest >/dev/null; mkdir -p "$fd/evidence/36"
  printf 'true
false red-e2e
' > "$fd/evidence/36/tests.sh"; "$self" recheck "$rr" "$t/normal" >/dev/null 2>&1
  printf 'true
' > "$fd/evidence/36/tests.sh"; "$self" recheck "$rr" "$t/normal" >/dev/null 2>&1
  out=$("$self" set "$rr" done 2>&1) && bad "H a new tests.sh dropping a red command must not pass" \
    || { has "false red-e2e (red in the last run of the earlier tests.sh)" && ok "H set done refuses a new tests.sh that drops a command red under the old one" || bad "H red dropped: $out"; }
  "$self" recheck --fresh "$rr" "$t/normal" >/dev/null 2>&1
  out=$("$self" set "$rr" done 2>&1) && bad "H --fresh must not clear a red command" \
    || { has "false red-e2e (red before --fresh)" && ok "H recheck --fresh carries the red commands, set done still refuses" || bad "H red fresh: $out"; }
  printf '
## Fix round

- [x] dropped `false red-e2e`: it tested the removed export
  Proof: selftest
' >> "$rr"
  out=$("$self" set "$rr" done 2>&1) && ok "H a red command the latest fix round names may go" || bad "H red named: $out"
  # "<N> of <M>" takes the row's count its box names, not the first count in the row
  local cn; cn=$(ticket "$fd" 37); mkdir -p "$fd/evidence/37"
  sed -i '' 's/it works/Corpus: the dictionary, <N> of <M> handled, residual dup: <n>/' "$cn"
  printf '1	12 of 40 skipped as variants, 238 of 238 handled; residual dup: 0
' > "$fd/evidence/37/acceptance.tsv"
  out=$("$self" tick "$cn" --from-evidence 2>&1); grep -qF -- '- [x] Corpus: the dictionary, 238 of 238 handled, residual dup: 0' "$cn" \
    && ok "H tick --from-evidence takes the count its box names (\"handled\"), not the row's first" || bad "H N of M: $out / $(grep Corpus "$cn")"
  rm -rf "$cn" "$fd/evidence/37"
  # an implementer set VERIFY_<REPO>_DIR inline and nobody told it the rules (an 86-ticket run)
  printf 'VERIFY_SHOP_ADMIN_DIR=/x .agents/skills/verify-shop/scripts/journeys.sh journeys/a.md\n' > "$fd/evidence/34/tests.sh"
  out=$("$self" recheck "$rh" "$t/normal" 2>&1) && bad "H a VERIFY_<REPO>_DIR prefix must be refused" \
    || { has "sets VERIFY_<REPO>_DIR" && has "no VERIFY_<REPO>_DIR= prefix" && has "prove a journey in evidence/<NN>/" && ok "H recheck's refusal prints the tests.sh rules" || bad "H rules: $out"; }
  # recheck --bg: a wave's rechecks in order in the background, one log ending in RECHECK DONE (hand-written runners before)
  local bfd=$t/bg/.scratch/feat bl=$t/bg/rechecks.log b1 b2; b1=$(ticket "$bfd" 41); b2=$(ticket "$bfd" 42)
  mkdir -p "$bfd/evidence/41" "$bfd/evidence/42"; echo true > "$bfd/evidence/41/tests.sh"; echo false > "$bfd/evidence/42/tests.sh"
  out=$("$self" recheck --bg "$bl" "$t/normal" "$b1" "$b2" 2>&1)
  "$(dirname "$self")/../../bin/waitfor.sh" --log "$bl" --until '^RECHECK DONE' --timeout 60 >/dev/null
  has "waitfor.sh --log $bl --until 'RECHECK DONE' --timeout" && [ "$(tail -1 "$bl" 2>/dev/null)" = "RECHECK DONE: 1 pass, 1 fail (42)" ] \
    && [ "$(tail -1 "$bfd/evidence/41/recheck.log")" = "recheck: pass" ] && [ "$(tail -1 "$bfd/evidence/42/recheck.log")" = "recheck: fail" ] \
    && ok "H recheck --bg runs each ticket's recheck in order and ends its log with RECHECK DONE" || bad "H recheck --bg: $out / $(cat "$bl" 2>&1)"
  out=$("$self" recheck --bg "$bl" "$t/normal" "$bfd/issues/99-none.md" 2>&1) && bad "H recheck --bg with a missing ticket must fail" \
    || { has "99-none.md" && ok "H recheck --bg refuses a missing ticket file before starting" || bad "H --bg missing: $out"; }
  # a stray --fresh made the worktree the 4th argument, so the refusal was logged in a new .wave-review beside the repo
  "$self" recheck --bg "$bl" --fresh "$t/normal" "$b1" >/dev/null 2>&1
  tail -1 "$(events_of "$bfd")" 2>/dev/null | grep -q "recheck --bg.*usage" && ok "H a recheck --bg usage error is logged under its ticket's run" || bad "H --bg usage error logged elsewhere"

  # R. recheck runs the test guard, and refuses loudly when the guard file is missing (it once skipped it silently)
  # (HOME=$t below: the guard logs a block to ~/.agents/hooks/test-guard.log, which replay scores)
  out=$(GRIND_TEST_GUARD=$t/no-guard.ts "$self" recheck "$tk" "$t/normal" true 2>&1) && bad "R recheck with no guard must fail" \
    || { has "no test guard at $t/no-guard.ts" && [ "$(tail -1 "$fd/evidence/03/recheck.log")" != "recheck: pass" ] && ok "R recheck refuses when the guard file is missing" || bad "R no guard: $out"; }
  out=$(HOME=$t "$self" recheck "$tk" "$t/normal" 'make test' 2>&1) && bad "R a whole-suite command must be refused" \
    || { [ "$(tail -1 "$fd/evidence/03/recheck.log")" = "recheck: refused" ] && ok "R recheck runs the guard on each command" || bad "R guard: $out"; }

  # U. status shows the user's messages from the run's sessions since it began: a resumed orchestrator lost two asks
  fd=$t/asks/.scratch/feat; ticket "$fd" 01 >/dev/null; mkdir -p "$t/asks/.scratch/.wave-review/feat" "$t/h/.pi/agent/sessions/--w--"
  printf '2026-03-02T10:00:00Z\tset in-progress\t01\t0\t\task-1\n2026-03-04T09:00:00Z\tset done\t01\t0\t\task-2\n' > "$t/asks/.scratch/.wave-review/feat/EVENTS.tsv"
  sess(){ local id=$1; shift; { printf '{"type":"session","id":"%s","timestamp":"2026-03-01T00:00:00Z","cwd":"/w"}\n' "$id"
    for m in "$@"; do printf '{"type":"message","timestamp":"%s","message":{"role":"user","content":[{"type":"text","text":"%s"}]}}\n' "${m%%|*}" "${m#*|}"; done; } \
      > "$t/h/.pi/agent/sessions/--w--/2026-03-01T00-00-00-000Z_$id.jsonl"; }
  sess ask-1 '2026-03-01T09:00:00Z|before the run' '2026-03-02T11:00:00Z|no review page needed'
  sess ask-2 '2026-03-03T08:00:00Z|I will connect the phone for one round at the end'
  sess other '2026-03-02T12:00:00Z|another session'
  out=$(HOME=$t/h "$self" status "$fd" 2>&1)
  has "no review page needed" && has "connect the phone for one round" && ! has "before the run" && ! has "another session" \
    && ok "U status lists the user's messages of the run's sessions since its first Event log line" || bad "U asks: $out"
  out=$(HOME=$t/h "$self" status --json "$fd" 2>&1); ! has "review page" && ok "U status --json stays JSON" || bad "U json: $out"

  # J. status --json carries what the human table shows, from the same parser; the table keeps its content
  fd=$t/json/.scratch/feat; mkdir -p "$fd/issues"
  printf '**Status:** done\n**Repo:** `app`\n**Blocked by:** None\n' > "$fd/issues/01-a.md"
  printf '**Status:** in-progress\n**Blocked by:** 01\n' > "$fd/issues/02-b.md"
  printf '**Status:** needs-human\n**Blocked by:** 02\n' > "$fd/issues/03-c.md"
  printf '**Repo:** api\n**Blocked by:** 1\n\n**Status:** ready-for-agent\n' > "$fd/issues/04-d.md"
  out=$("$self" status "$fd" 2>&1)
  [ "$out" = "$(printf '%s\n' 'NN   STATUS           REPO                     BLOCKED-BY' \
    '01   done             app                      none' '02   in-progress      -                        01' \
    '03   needs-human      -                        02' '04   ready-for-agent  api                      1' '---' \
    'done 1 / 4   ready(frontier): 02 04   blocked: 1' \
    "pace: ask ($(pace_says ask); grind.sh pace sets it)")" ] && ok "J status prints the table, summary line and the run's pace" || bad "J table: $out"
  out=$("$self" status --json "$fd" 2>&1 | TABLE=${out%$'\n'pace: *} node -e '
    const s = JSON.parse(require("fs").readFileSync(0, "utf8")), rows = process.env.TABLE.split("\n"), c = s.counts, bad = [];
    s.tickets.forEach((t, i) => { const r = rows[i + 1].split(/ +/);
      if (r[0] !== t.number || r[1] !== t.status || r[2] !== (t.repo ?? "-") || r[3] !== (t.blockers.join(",") || "none")) bad.push(rows[i + 1]); });
    if (rows.at(-1) !== `done ${c.done} / ${c.total}   ready(frontier): ${s.frontier.join(" ")}   blocked: ${c.blocked}`) bad.push(rows.at(-1));
    if (s.feature !== "feat" || s.tickets.length !== rows.length - 3 || c.ready !== s.frontier.length || c.needsHuman !== 1) bad.push(JSON.stringify(s));
    console.log(bad.length ? bad.join("\n") : "same");' 2>&1)
  [ "$out" = same ] && ok "J status --json matches the table: numbers, statuses, repos, blockers, counts, frontier" || bad "J json: $out"
  [ "$("$self" frontier "$fd" | paste -sd' ' -)" = "02 04" ] && ok "J frontier lists the ready tickets, a blocker 1 waiting on 01" || bad "J frontier"

  # P. status --json answers well under a second on a 100-ticket run (it took ~6 s as grep pipelines, nearly all CPU in
  # forks). The bar is CPU time (user + sys of grind.sh and its children): wall time measured the host, ~100 ms idle but
  # up to 3.9 s at load 60 on 8 cores, while CPU time stayed under 300 ms. A 40 s wall ceiling, 10x that, still catches
  # a stall that burns no CPU (a wait on a lock or the network).
  fd=$t/big/.scratch/big; mkdir -p "$fd/issues"
  for i in $(seq 1 100); do printf '**Repo:** app\n**Blocked by:** %02d\n**Status:** %s\n' $((i - 1)) "$([ $((i % 3)) = 0 ] && echo done || echo ready-for-agent)" > "$fd/issues/$(printf %02d "$i")-t.md"; done
  out=$(LC_ALL=C TIMEFORMAT='%3R %3U %3S'; { time "$self" status --json "$fd" > "$t/big.json" 2>&1; } 2>&1)  # C: a dot decimal
  total=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).counts.total)' "$t/big.json" 2>&1)
  read -r wall user sys <<< "$out"; cpu_ms=$(awk -v u="$user" -v s="$sys" 'BEGIN { printf "%d", (u + s) * 1000 }')
  [ "$total" = 100 ] && [ "$cpu_ms" -lt 1000 ] && awk -v w="$wall" 'BEGIN { exit !(w < 40) }' \
    && ok "P status --json on 100 tickets in $cpu_ms ms of CPU (under 1000) and $wall s of wall time (under 40)" || bad "P 100 tickets: total $total, cpu $cpu_ms ms, time $out"

  # E. one ETA rule: status --json carries the estimate live prints (the pi Board shows the JSON one)
  fd=$t/eta/.scratch/eta; mkdir -p "$fd/issues" "$fd/evidence/01" "$fd/evidence/02" "$fd/evidence/03"
  ago(){ node -e 'const d = new Date(Date.now() - process.argv[1] * 60000), p = (n) => String(n).padStart(2, "0");
    console.log(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`)' "$1"; }
  for n in 01 02 03; do printf '**Status:** done\n**Blocked by:** None\n' > "$fd/issues/$n-d.md"; done
  printf '# recheck %s main@abc in /w\nexit=1\n# recheck %s main@abc in /w\nexit=0\n' "$(ago 200)" "$(ago 60)" > "$fd/evidence/01/recheck.log"
  printf '# recheck %s main@abc in /w\nexit=0\n' "$(ago 30)" > "$fd/evidence/02/recheck.log"
  printf '# recheck %s main@abc in /w\nexit=0\n' "$(ago 1500)" > "$fd/evidence/03/recheck.log"  # older than 24 h: not in the pace
  for n in 04 05 06; do printf '**Status:** ready-for-agent\n**Blocked by:** None\n' > "$fd/issues/$n-r.md"; done
  printf '**Status:** needs-human\n' > "$fd/issues/07-h.md"; printf '**Status:** wontfix\n' > "$fd/issues/08-w.md"
  out=$("$self" status --json "$fd" | node -e 'const e = JSON.parse(require("fs").readFileSync(0, "utf8")).eta, wait = e.next - Date.now() / 1000;
    console.log(JSON.stringify({ ...e, next: wait > 30 && wait <= 40 ? "in 40 s" : wait }))')
  [ "$out" = '{"left":3,"recent":2,"minutes":90,"next":"in 40 s"}' ] && ok "E status --json carries the ETA: 3 buildable at 2 done in 60 min, next (91 min) 40 s on" || bad "E eta json: $out"
  out=$("$self" live "$fd" 2>&1 | grep '^ETA')
  [ "$out" = "ETA: ~90 min for 3 buildable tickets at the last 24 h pace (2 done), final gates not included" ] && ok "E live prints the same ETA" || bad "E live eta: $out"
  rm "$fd/evidence/02/recheck.log"
  out=$("$self" status --json "$fd" | node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(0, "utf8")).eta))')
  [ "$out" = '{"left":3,"recent":1,"minutes":null,"next":null}' ] && [ "$("$self" live "$fd" 2>&1 | grep '^ETA')" = "ETA: unknown, fewer than 2 tickets done in the last 24 h (3 buildable left)" ] \
    && ok "E unknown ETA under 2 recent tickets, in both" || bad "E unknown: $out"
  printf '**Status:** needs-triage\n' > "$fd/issues/09-t.md"
  out=$("$self" status --json "$fd" | node -e 'const s = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(s.frontier.join(" "), s.counts.ready, s.eta.left)')
  [ "$out" = "04 05 06 3 3" ] && [ "$("$self" frontier "$fd" | paste -sd' ' -)" = "04 05 06" ] \
    && ok "E the frontier and ready count leave out needs-human and needs-triage tickets, as the ETA does" || bad "E buildable: $out"
  out=$("$self" status "$fd" --json 2>&1 | node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).feature)' 2>&1)
  [ "$out" = eta ] && ok "E status <dir> --json prints the JSON too" || bad "E --json after the dir: $out"
  out=$("$self" status "$fd" extra 2>&1) && bad "E status with an extra argument must fail" || { has "usage: grind.sh status" && ok "E status with an extra argument prints its usage" || bad "E status extra: $out"; }

  # S. metrics count by the replay's rules (metrics.ts has the fixtures)
  out=$(node "$(dirname "$self")/metrics.ts" --selftest 2>&1); has "selftest ok" && ok "S metrics.ts --selftest" || bad "S metrics: $out"
  out=$(node "$(dirname "$self")/subagents.ts" --selftest 2>&1); has "selftest ok" && ok "S subagents.ts --selftest" || bad "S subagents: $out"
  out=$(node "$(dirname "$self")/findings.ts" --selftest 2>&1); has "selftest ok" && ok "S findings.ts --selftest" || bad "S findings: $out"
  out=$(node "$(dirname "$self")/budgets.ts" --selftest 2>&1); has "selftest ok" && ok "S budgets.ts --selftest" || bad "S budgets: $out"
  out=$(node "$(dirname "$self")/static.ts" --selftest 2>&1); has "selftest ok" && ok "S static.ts --selftest" || bad "S static: $out"

  # A. sleep periods from a pmset log (the 2026-12-05 idle sleep on AC); off macOS live skips them
  printf '%s\n' "2026-12-05 14:00:00 +0000 Sleep               	Entering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%) 61 secs" \
    "2026-12-05 14:21:33 +0000 Sleep               	Entering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%) 761 secs" \
    "2026-12-05 14:31:01 +0000 DarkWake            	DarkWake from Deep Idle [CDNP] : due to rtc/Maintenance Using AC (Charge:100%) 62 secs" \
    "2026-12-05 14:32:03 +0000 Sleep               	Entering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using AC (Charge:100%) 138 secs" \
    "2026-12-05 14:32:05 +0000 Wake Requests       	[process=mDNSResponder request=Maintenance deltaSecs=1563]" \
    "2026-12-05 15:40:21 +0000 Wake                	Wake from Deep Idle [CDNVA] : due to HID Activity Using AC (Charge:100%)" \
    "2026-12-06 10:27:00 +0000 Sleep               	Entering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using Batt (Charge:61%) 9 secs" \
    > "$t/pmset.log"
  sleeps "2026-12-05 14:10:00" < "$t/pmset.log" > "$t/sleeps"; out=$(print_sleeps "2026-12-05 14:10:00" "$t/sleeps")
  has "asleep 2026-12-05 14:21:33 -> 2026-12-05 15:40:21    78 min  Idle Sleep, AC" && has "asleep 2026-12-06 10:27:00 -> now" \
    && [ "$(grep -c '^asleep 2026-' <<< "$out")" = 2 ] && ok "A sleep periods from Entering Sleep to the next full Wake" || bad "A sleeps: $out"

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

  # E. the Event log: one line per state command, refusals included, beside the ledger outside the feature dir
  local ev n0 nosess="env -u PI_SESSION_ID -u CLAUDE_CODE_SESSION_ID"
  git init -q -b main "$t/ev"; fd=$t/ev/.scratch/feat; tk=$(ticket "$fd" 01); ev=$t/ev/.scratch/.wave-review/feat/EVENTS.tsv
  # a harness is the nearest ancestor process named claude or pi; `; :` keeps the shell from exec'ing away its name
  mkdir -p "$t/bin"; ln -s "$(command -v bash)" "$t/bin/claude"; ln -s "$(command -v bash)" "$t/bin/pi"
  under(){ local h=$1; shift; "$t/bin/$h" -c '"$@"; :' _ "$@"; }
  out=$(under pi $nosess PI_SESSION_ID=sess-1 "$self" set "$tk" in-progress 2>&1; tail -1 "$ev" 2>&1)
  printf '%s\n' "$out" | grep -qE $'^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\tset in-progress\t01\t0\t\tsess-1$' \
    && ok "E a state command appends UTC time, command, ticket, exit 0, no error, the session id" || bad "E success: $out"
  out=$($nosess "$self" set "$tk" done 2>&1) && bad "E set done over an open box must fail" \
    || { [ "$(tail -1 "$ev" | cut -f2-6)" = "$(printf 'set done\t01\t1\t01-x.md: not done, acceptance boxes still open:\t')" ] && has "acceptance boxes still open" \
      && ok "E a refused set done is logged with its reason, and still printed" || bad "E refusal: $out / $(tail -1 "$ev")"; }
  if ps -A -o pid=,ppid=,comm= >/dev/null 2>&1; then
    out=$(under claude env PI_SESSION_ID=pi-1 CLAUDE_CODE_SESSION_ID=cc-1 "$self" set "$tk" done 2>&1; tail -1 "$ev" | cut -f6)
    [ "${out##*$'\n'}" = cc-1 ] && ok "E inside Claude Code the log carries Claude Code's session id, not the pi id it inherited" || bad "E claude session: $out"
    out=$(under pi env PI_SESSION_ID=pi-1 CLAUDE_CODE_SESSION_ID=cc-1 "$self" set "$tk" done 2>&1; tail -1 "$ev" | cut -f6)
    [ "${out##*$'\n'}" = pi-1 ] && ok "E inside pi the log carries pi's session id, not a Claude Code id it inherited" || bad "E pi session: $out"
  else echo "skip E the harness by process (ps cannot list processes here)"; fi
  # the fallback order: one id set is that id, with no process listed; both set and no process list, Claude Code's
  mkdir -p "$t/spy" "$t/nops"; printf '#!/bin/sh\necho ran >> "%s"\nexit 1\n' "$t/spy.log" > "$t/spy/ps"; printf '#!/bin/sh\nexit 1\n' > "$t/nops/ps"; chmod +x "$t/spy/ps" "$t/nops/ps"
  out=$(under claude env -u CLAUDE_CODE_SESSION_ID PATH="$t/spy:$PATH" PI_SESSION_ID=pi-2 "$self" set "$tk" done 2>&1; tail -1 "$ev" | cut -f6)
  out=$out,$(under pi env -u PI_SESSION_ID PATH="$t/spy:$PATH" CLAUDE_CODE_SESSION_ID=cc-2 "$self" set "$tk" done 2>&1; tail -1 "$ev" | cut -f6)
  out=$out,$(under pi env PATH="$t/nops:$PATH" PI_SESSION_ID=pi-3 CLAUDE_CODE_SESSION_ID=cc-3 "$self" set "$tk" done 2>&1; tail -1 "$ev" | cut -f6)
  [ "$(printf '%s' "$out" | grep -oE '(pi|cc)-[0-9]' | paste -sd, -)" = pi-2,cc-2,cc-3 ] && [ ! -e "$t/spy.log" ] \
    && ok "E one session id set: that id, no process listed; both set and no process list: Claude Code's" || bad "E fallback: $out $(cat "$t/spy.log" 2>/dev/null)"
  [ "$(grep -cxF "$ev" "$GRIND_EVENT_LOGS")" = 1 ] && [ -z "$(sort "$GRIND_EVENT_LOGS" | uniq -d)" ] \
    && ok "E the registry names each Event log once, by its absolute path" || bad "E registry: $(cat "$GRIND_EVENT_LOGS")"
  local i; mkdir -p "$t/ev/.scratch/many/issues"
  for i in $(seq 10 39); do printf '**Status:** todo\n\n- [ ] it works\n' > "$t/ev/.scratch/many/issues/$i-x.md"; done
  for i in $(seq 10 39); do GRIND_EVENT_LOGS=$t/many-logs.txt "$self" set "$t/ev/.scratch/many/issues/$i-x.md" in-progress >/dev/null 2>&1 & done; wait
  [ "$(wc -l < "$t/many-logs.txt")" -eq 1 ] && [ ! -e "$t/many-logs.txt.lock" ] \
    && ok "E 30 commands at once into a fresh registry list its Event log once" || bad "E concurrent registry: $(cat "$t/many-logs.txt")"
  out=$(env -u GRIND_EVENT_LOGS HOME=$t/h "$self" set "$tk" done 2>&1; cat "$t/h/.agents/lockin/event-logs.txt")
  [ "${out##*$'\n'}" = "$ev" ] && ok "E the registry's default is the lockin data dir, ~/.agents/lockin/event-logs.txt" || bad "E registry default: $out"
  mkdir -p "$t/ev/.scratch/flat"; printf '**Status:** todo\n\n- [ ] it works\n' > "$t/ev/.scratch/flat/05-x.md"
  "$self" set "$t/ev/.scratch/flat/05-x.md" done >/dev/null 2>&1
  [ "$(tail -1 "$t/ev/.scratch/.wave-review/flat/EVENTS.tsv" | cut -f2-4)" = "$(printf 'set done\t05\t1')" ] \
    && ok "E a ticket directly in its feature dir (no issues/) logs to that feature's Event log" || bad "E flat ticket: $(ls -R "$t/ev/.scratch/.wave-review")"
  out=$("$self" new "$fd" extra 2>&1); [ "$(tail -1 "$ev" | cut -f2-4)" = "$(printf 'new\t02\t0')" ] && ok "E new logs the number it filed" || bad "E new: $out / $(tail -1 "$ev")"
  out=$("$self" new "$t/nodir" extra 2>&1) && bad "E new in a missing dir must fail" \
    || { has "no feature dir $t/nodir: create it first" && ok "E new in a missing dir names it" || bad "E new nodir: $out"; }
  "$self" set "$tk" done 2>&-; [ $? = 1 ] && [ "$(tail -1 "$ev" | cut -f2-5)" = "$(printf 'set done\t01\t1\t01-x.md: not done, acceptance boxes still open:')" ] \
    && ok "E with stderr closed a refusal still exits 1 and logs its reason" || bad "E closed stderr: $(tail -1 "$ev")"
  "$self" set "$fd/issues/77-typo.md" done >/dev/null 2>&1; "$self" tick "$fd/issues/88-*.md" 1 p >/dev/null 2>&1
  [ "$(tail -2 "$ev" | cut -f2-4 | paste -sd' ' -)" = "$(printf 'set done\t77\t1 tick\t88\t1')" ] && tail -2 "$ev" | cut -f5 | grep -c '^usage: grind.sh' | grep -qx 2 \
    && ok "E a mistyped ticket path and an empty glob are logged under their feature dir, with the usage line" || bad "E mistyped: $(tail -2 "$ev")"
  local tk9; tk9=$(ticket "$fd" 09)
  out=$("$self" recheck --fresh "$tk9" "$t/ev" true false 2>&1); [ $? = 1 ] && has "FAIL (1): false" \
    && [ "$(tail -1 "$ev" | cut -f2-5)" = "$(printf 'recheck --fresh\t09\t1\tFAIL (1): false')" ] \
    && ok "E a failed recheck logs its reason, and --fresh in the command" || bad "E recheck fail: $out / $(tail -1 "$ev")"
  out=$(HOME=$t "$self" recheck "$tk9" "$t/ev" 'make test' 2>&1); tail -1 "$ev" | cut -f4-5 | grep -q $'^1\ttest-guard: blocked' && has "test-guard: blocked" \
    && ok "E a recheck the test guard refuses logs the guard's reason" || bad "E recheck guard: $out / $(tail -1 "$ev")"
  n0=$(wc -l < "$ev"); local long; long=$t/$(printf 'x%.0s' $(seq 2000))
  for c in $(seq 20); do "$self" evidence "$fd" 01/fix "$long" >/dev/null 2>&1 & done; wait
  [ "$(($(wc -l < "$ev") - n0))" = 20 ] && [ -z "$(tail -20 "$ev" | awk -F'\t' 'NF != 6 || $2 != "evidence" || length($5) != 300')" ] \
    && ok "E 20 commands at once with a 2000-character error: 20 whole lines, the error cut to 300 characters" || bad "E long lines: $(tail -20 "$ev" | cut -c1-120)"
  n0=$(wc -l < "$ev"); "$self" status "$fd" >/dev/null 2>&1; "$self" status --json "$fd" >/dev/null 2>&1; "$self" frontier "$fd" >/dev/null 2>&1
  "$self" check "$fd" >/dev/null 2>&1; "$self" metrics "$fd" >/dev/null 2>&1; "$self" gate "$fd" >/dev/null 2>&1
  [ "$(wc -l < "$ev")" = "$n0" ] && ok "E read-only commands append nothing" || bad "E read-only: $(tail -2 "$ev")"
  out=$("$self" check "$fd" 2>&1) && [ -z "$(find "$fd" -name 'EVENTS*')" ] && ! grep -rqF "$ev" "$fd" \
    && ok "E the log stays outside the feature dir, check (secrecy included) passes" || bad "E secrecy: $out"
  finish_ticket "$tk" "$t/ev"; "$self" set "$tk" done >/dev/null 2>&1
  out=$("$self" metrics "$fd" 2>&1); has "refusals per gate" && has "set: open box" && printf '%s\n' "$out" | grep -qE '^ +[0-9][0-9hms]* +01$' && ! has " 02" \
    && ok "E metrics shows refusals per gate and wall time per done ticket from the log" || bad "E metrics: $out"
  out=$("$self" metrics "$t/json/.scratch/feat" 2>&1); ! has "refusals per gate" && has "1 features" && ok "E metrics without a log prints its table alone" || bad "E metrics no log: $out"
  # every command in the usage line is logged or read-only, a missing argument (usage error) logged like a refusal
  local use cmds c arg miss="" iw last
  use=$("$self" 2>/dev/null); cmds=$(sed 's/^usage: grind.sh {//; s/}$//' <<< "$use" | tr '|' '\n' | awk '$1 ~ /^[a-z]+$/ {print $1}' | sort -u)
  [ "$cmds" = "$(declare -F | awk '$3 ~ /^cmd_/ {print substr($3, 5)}' | sort -u)" ] && ok "E the usage line names every command" || bad "E usage: $cmds"
  for c in $cmds; do
    [ "$c" != selftest ] || continue
    arg=$fd; ! grep -qE "[{|]$c (\[--fresh\] )?<ticket-file>" <<< "$use" || arg=$tk
    n0=$(wc -l < "$ev"); "$self" "$c" "$arg" $([ "$c" != gate ] || echo review) >/dev/null 2>&1  # gate <dir> alone only prints
    if [[ " ${READ_ONLY[*]} " == *" $c "* ]]; then [ "$(wc -l < "$ev")" = "$n0" ] || miss="$miss $c:read-only-but-logged"
    else [ $(($(wc -l < "$ev") - n0)) = 1 ] && [ "$(tail -1 "$ev" | cut -f2 | cut -d' ' -f1)" = "$c" ] || miss="$miss $c:not-logged"
      case $c in finish|reread|init|merge|sync|static) ;; *) tail -1 "$ev" | cut -f4-5 | grep -q $'^[12]\tusage: grind.sh' || miss="$miss $c:no-usage-line" ;; esac; fi
  done
  [ -z "$miss" ] && ok "E each usage-line command is logged (missing argument: its usage line) or on READ_ONLY" || bad "E dispatch:$miss"
  # evidence, finish and reread: success, refusal, usage error
  miss=""
  last(){ tail -1 "$ev" | cut -f2-5; }
  echo text > "$t/a.txt"
  "$self" evidence "$fd" 01/fix "$t/a.txt" >/dev/null 2>&1; [ "$(last)" = "$(printf 'evidence\t01/fix\t0\t')" ] || miss="$miss evidence-ok"
  "$self" evidence "$fd" 01/fix "$t/nope" >/dev/null 2>&1; [ "$(last)" = "$(printf 'evidence\t01/fix\t1\tmissing: %s' "$t/nope")" ] || miss="$miss evidence-refused"
  "$self" evidence "$fd" 01/fix >/dev/null 2>&1; last | grep -q $'^evidence\t01/fix\t2\tusage: grind.sh evidence' || miss="$miss evidence-usage"
  GRIND_LOCKIN_REPO=$t/none "$self" reread "$fd" >/dev/null 2>&1; [ "$(last)" = "$(printf 'reread\t\t1\tno lockin git repo found beside grind.sh')" ] || miss="$miss reread-refused"
  "$self" reread "$fd" >/dev/null 2>&1; [ "$(last)" = "$(printf 'reread\t\t0\t')" ] || miss="$miss reread-ok"
  gates "$fd" "skip: selftest" "${GATES[@]}"
  git -C "$t/ev" commit -q --allow-empty -m init; iw=$t/ev/.worktrees/feat; git -C "$t/ev" worktree add -q -b feature/feat "$iw"; touch "$iw/dirty"
  out=$("$self" finish "$fd" 2>&1 >/dev/null); [ $? = 1 ] && [ "$(last)" = "$(printf 'finish\t\t1\tkept %s: uncommitted or untracked files' "$iw")" ] && has "kept $iw" || miss="$miss finish-refused"
  rm "$iw/dirty"; out=$("$self" finish "$fd" 2>/dev/null); [ $? = 0 ] && [ "$(last)" = "$(printf 'finish\t\t0\t')" ] && has "removed $iw" || miss="$miss finish-ok"
  [ -z "$miss" ] && ok "E evidence, finish and reread log a success, a refusal and a usage error" || bad "E evidence/finish/reread:$miss / $(tail -3 "$ev")"
  # the gates finish needs are recorded first, then the log's dir made unwritable with no log in it
  fd=$t/ro/.scratch/feat; tk=$(ticket "$fd" 01); ev=$t/ro/.scratch/.wave-review/feat
  gates "$fd" "skip: selftest" "${GATES[@]}"; rm -f "$ev/EVENTS.tsv"; chmod 500 "$ev"
  out=$("$self" tick "$tk" 1 proof 2>&1 >/dev/null) && [ -z "$out" ] && ok "E an unwritable log dir: a success still exits 0, nothing on stderr" || bad "E unwritable ok: $out"
  "$self" set "$tk" done >/dev/null 2>&1; [ $? = 1 ] && [ ! -e "$ev/EVENTS.tsv" ] && ok "E an unwritable log dir: a refusal still exits 1" || bad "E unwritable refusal"
  miss=""; out=$("$self" evidence "$fd" 01/fix "$t/a.txt" 2>&1 >/dev/null) && [ -z "$out" ] || miss="$miss evidence-ok"
  "$self" evidence "$fd" 01/fix "$t/nope" >/dev/null 2>&1; [ $? = 1 ] || miss="$miss evidence-refused"
  "$self" evidence "$fd" >/dev/null 2>&1; [ $? = 2 ] || miss="$miss evidence-usage"
  out=$("$self" reread "$fd" 2>&1 >/dev/null) && [ -z "$out" ] || miss="$miss reread-ok"
  GRIND_LOCKIN_REPO=$t/none "$self" reread "$fd" >/dev/null 2>&1; [ $? = 1 ] || miss="$miss reread-refused"
  out=$("$self" finish "$fd" 2>&1 >/dev/null) && [ -z "$out" ] || miss="$miss finish-ok"
  [ -z "$miss" ] && [ ! -e "$ev/EVENTS.tsv" ] && ok "E an unwritable log dir: evidence, finish and reread keep their exit status" || bad "E unwritable:$miss"
  chmod 700 "$ev"

  # F. final gates: recorded in order, each with an artifact or a skip and its reason; finish refuses while one is missing
  git init -q -b main "$t/fg"; git -C "$t/fg" commit -q --allow-empty -m init; printf '.scratch/\n.worktrees/\n' > "$t/fg/.git/info/exclude"
  fd=$t/fg/.scratch/feat; ticket "$fd" 01 >/dev/null; ev=$t/fg/.scratch/.wave-review/feat/EVENTS.tsv
  echo report > "$t/review.md"; echo log > "$t/suite.log"
  # the mistake that made them code: a run ran the full suite before review (retro log, 2026-12 hotfix run)
  out=$("$self" gate "$fd" suite "$t/suite.log" 2>&1) && bad "F the full suite before review must be refused" \
    || { has "static is due first" && [ "$(tail -1 "$ev" | cut -f2-5)" = "$(printf 'gate\tsuite\t1\t%s' "$(head -1 <<< "$out")")" ] \
      && ok "F the full suite before the first gates is refused, naming static, and logged" || bad "F suite first: $out"; }
  # static goes first: a report of skip lines alone passes; a bug line needs a ticket naming one of its vulnerability ids
  printf '# Static scan\n\nskip: knip not installed\n' > "$t/static.md"
  out=$("$self" gate "$fd" static "$t/static.md" 2>&1) && ok "F gate static takes a report of skip lines alone" || bad "F static skips: $out"
  printf 'bug vulnerability api/golang.org/x/net:GO-2026-5023 - Go golang.org/x/net@0.51.0 in go.mod, severity unscored, ids GO-2026-5023 CVE-2026-46595\npolish dead-code api/a.go:F - unreachable func (deadcode -test)\n' >> "$t/static.md"
  out=$("$self" gate "$fd" static "$t/static.md" 2>&1) && bad "F gate static over an unticketed bug must be refused" \
    || { has "gate static refused: a bug line names a vulnerability no ticket names" && has "  bug vulnerability api/golang.org/x/net:GO-2026-5023" && ! has "dead-code" && has "**Origin:** gate static" \
      && ok "F gate static refuses a bug line no ticket names, listing it" || bad "F static bug: $out"; }
  printf '\nBump golang.org/x/net past CVE-2026-46595.\n' >> "$fd/issues/01-x.md"
  out=$("$self" gate "$fd" static "$t/static.md" 2>&1) && ok "F gate static takes it once a ticket names one of the line's ids" || bad "F static ticketed: $out"
  out=$("$self" gate "$fd" review "$t/nope.md" 2>&1) && bad "F a missing artifact must be refused" || { has "no artifact at $t/nope.md" && ok "F a missing artifact path is refused" || bad "F artifact: $out"; }
  out=$("$self" gate "$fd" review "skip: " 2>&1) && bad "F a skip without a reason must be refused" || { has "needs its reason" && ok "F a skip without a reason is refused" || bad "F bare skip: $out"; }
  out=$("$self" gate "$fd" lint "$t/review.md" 2>&1) && bad "F an unknown gate must be refused" || { has "gates in order: static review coverage" && ok "F an unknown gate is refused, the gates listed" || bad "F unknown: $out"; }
  out=$(cd "$t" && "$self" gate "$fd" review review.md 2>&1) && [ "$(tail -1 "$ev" | cut -f2-4)" = "$(printf 'gate\treview\t0')" ] \
    && ok "F review recorded with its report, logged" || bad "F review: $out"
  out=$("$self" gate "$fd" coverage "skip: no spec" 2>&1) && [ "$(tail -1 "$ev" | cut -f2-4)" = "$(printf 'gate skip\tcoverage\t0')" ] \
    && ok "F a skip is recorded and logged as one" || bad "F skip: $out"
  n0=$(wc -l < "$ev"); out=$("$self" gate "$fd" 2>&1)
  [ "$(grep -c '^review ' <<< "$out")" = 1 ] && has "$t/review.md" && has "skip: no spec" && has "next due: verify" && [ "$(wc -l < "$ev")" = "$n0" ] \
    && ok "F gate <dir> prints the recorded gates once each, skips with reasons, the next due, and logs nothing" || bad "F print: $out"
  iw=$t/fg/.worktrees/feat; git -C "$t/fg" worktree add -q -b feature/feat "$iw"; "$self" tips "$fd" >> "$t/suite.log"
  out=$("$self" finish "$fd" 2>&1); [ $? = 1 ] && has "final gates not recorded: verify fixwave suite deploy journeys replay" && [ -d "$iw" ] \
    && [ "$(tail -1 "$ev" | cut -f2-4)" = "$(printf 'finish\t\t1')" ] && ok "F finish refuses while gates are missing, naming them, and keeps the worktree" || bad "F finish: $out"
  "$self" gate "$fd" verify "$t/suite.log" >/dev/null 2>&1
  # a refused set done chained with the gate: fixwave recorded over a ticket still in-progress; the verdict goes last
  out=$("$self" set "$fd/issues/01-x.md" done 2>&1 | tail -1)
  grep -q '^grind.sh set done 01 failed (exit 1): 01-x.md: not done, acceptance boxes still open' <<< "$out" \
    && out=$("$self" gate "$fd" fixwave "$t/suite.log" 2>&1 | tail -1 || true) && has "grind.sh gate fixwave failed (exit 1): gate fixwave refused: ticket(s) still in-progress: 01-x.md" && ! grep -q '^fixwave' "$(dirname "$ev")/GATES.tsv" \
    && ok "F a refused command ends with its verdict; fixwave is refused while a ticket is in-progress" || bad "F in-progress: $out / $(cat "$(dirname "$ev")/GATES.tsv")"
  sed -i '' 's/in-progress/done/' "$fd/issues/01-x.md"
  for c in fixwave suite deploy journeys; do "$self" gate "$fd" "$c" "$t/suite.log" >/dev/null 2>&1; done
  out=$("$self" finish "$fd" 2>&1); [ $? = 1 ] && has "final gates not recorded: replay" && ok "F finish names the one gate left" || bad "F finish one: $out"
  # the fix wave loops back after the suite ran: the suite and every step after it ran on the old code
  local cl; cl=$("$self" gate "$fd" fixwave "$t/review.md" 2>&1 >/dev/null)
  [ "$cl" = "cleared gates suite deploy journeys: recorded before fixwave, they ran on the old code; record them again in order" ] \
    && [ "$(tail -1 "$ev" | cut -f2-5)" = "$(printf 'gate\tfixwave\t0\t%s' "$cl")" ] && ok "F a gate recorded again names each gate it cleared, in its output and the Event log" || bad "F cleared: $cl / $(tail -1 "$ev")"
  out=$("$self" gate "$fd" 2>&1); miss=$("$self" finish "$fd" 2>&1)
  [ "$(grep -c "^fixwave .*$t/review.md" <<< "$out")" = 1 ] && has "next due: suite" && grep -q '^suite  *-$' <<< "$out" && grep -q '^verify .*suite.log' <<< "$out" \
    && grep -q "final gates not recorded: suite deploy journeys replay" <<< "$miss" && [ -d "$iw" ] \
    && ok "F a gate recorded again (after a fix wave) clears every later gate: gate <dir> names the next due, finish refuses until they are rerecorded" || bad "F again: $out / $miss"
  for c in suite deploy journeys; do "$self" gate "$fd" "$c" "$t/suite.log" >/dev/null 2>&1; done
  "$self" gate "$fd" replay "skip: no session" >/dev/null 2>&1; out=$("$self" gate "$fd" 2>&1); has "all 9 gates recorded" || bad "F all: $out"
  out=$("$self" finish "$fd" 2>&1) && has "removed $iw" && ok "F finish runs its worktree checks once every gate is recorded" || bad "F finish all: $out"

  # K. a huddle on a grind change keeps seat raw output naming grind's own files in the feature dir's huddle/
  git init -q -b main "$t/hd"; fd=$t/hd/.scratch/feat; ticket "$fd" 01 >/dev/null; mkdir -p "$fd/huddle/A"
  echo '  + skills/grind/references/wave-review.md' | tee "$fd/huddle/A/"{prototype.patch,measure.txt,evidence.txt} >/dev/null
  out=$("$self" check "$fd" 2>&1) && ok "K check skips a huddle's raw seat output" || bad "K huddle: $out"
  echo 'the wave review' > "$fd/notes.md"; out=$("$self" check "$fd" 2>&1) && bad "K a leak outside huddle/ must fail check" || ok "K check still finds a leak outside huddle/"
  rm "$fd/notes.md"; echo 'the wave review' > "$fd/huddle/A/DESIGN.md"; out=$("$self" check "$fd" 2>&1) && bad "K a leak in a seat's DESIGN.md must fail check" || ok "K check skips only a seat's raw output under huddle/"
  fd=$t/hd/.scratch/huddle; ticket "$fd" 01 >/dev/null; echo 'the wave review' > "$fd/notes.md"; out=$("$self" check "$fd" 2>&1) && bad "K a feature dir named huddle must be checked" || ok "K check finds a leak in a feature dir named huddle"

  # L. Link IDs: new opts a fresh feature dir in (no ticket, no record lines); check validates opted-in dirs only
  git init -q -b main "$t/ln"; fd=$t/ln/.scratch/feat
  mkdir -p "$fd"; "$self" new "$fd" first >/dev/null 2>&1; "$self" new "$fd" second >/dev/null 2>&1
  [ -s "$fd/.link-ids" ] && [ -f "$fd/issues/02-second.md" ] && ok "L new writes the opt-in marker with a dir's first ticket" || bad "L marker: $(ls -a "$fd")"
  local old=$t/ln/.scratch/old; ticket "$old" 01 >/dev/null; "$self" new "$old" more >/dev/null 2>&1
  [ ! -e "$old/.link-ids" ] && ok "L new in a dir that has tickets leaves it opted out" || bad "L old dir opted in"
  local rec; for rec in DECISIONS QUESTIONS; do  # old records the link check fails: a decision without its ID, a bare Q:7
    mkdir -p "$t/ln/.scratch/rec-$rec"; echo "1. an old record, see Q:7" > "$t/ln/.scratch/rec-$rec/$rec.md"; "$self" new "$t/ln/.scratch/rec-$rec" first >/dev/null 2>&1
    [ ! -e "$t/ln/.scratch/rec-$rec/.link-ids" ] && [ -f "$t/ln/.scratch/rec-$rec/issues/01-first.md" ] \
      && ok "L new in a dir with old $rec.md lines the link check fails leaves it opted out" || bad "L $rec dir opted in"
  done
  out=$("$self" init "$t/ln/.scratch/rec-DECISIONS" 2>&1); [ ! -e "$t/ln/.scratch/rec-DECISIONS/.link-ids" ] && has "Link IDs off" \
    && ok "L init leaves a dir with tickets opted out" || bad "L init old: $out"
  # A Reversal recorded during tactics lands before the first ticket (the spar repros tactics-reversal-unchecked and
  # optin-after-tactics): the dir is opted in from its first line, by init or by new, and check fails the Reversal
  # that omits its dependent and a decision without its Link ID.
  local tp rev='1. Refund the fee on handoff? reverses Q:billing#2\n   -> 2026-12-08: no, keep the fee.\n' how
  for how in new init; do  # a project each, so one Reversal is no dependent of the other
    tp=$t/tac-$how; mkdir -p "$tp/.scratch/billing"; git init -q -b main "$tp"
    printf '# Questions\n\n2. Refund the fee on handoff?\n   -> 2026-01-05: yes, refund it.\n' > "$tp/.scratch/billing/QUESTIONS.md"
    printf -- '- T:billing#03 - fee cache - in memory - relies on Q:billing#2\n' > "$tp/.scratch/billing/DECISIONS.md"
    local pd=$tp/.scratch/pay-$how
    if [ $how = new ]; then mkdir -p "$pd"
    else out=$("$self" init "$pd" 2>&1); [ -s "$pd/.link-ids" ] && has "Link IDs on" && ok "L init creates a feature dir opted in from its first line" || bad "L init fresh: $out"; fi
    printf "$rev" > "$pd/QUESTIONS.md"; "$self" new "$pd" first-ticket >/dev/null
    printf -- '- cache the fee table - in memory - simplest\n' > "$pd/DECISIONS.md"
    out=$(HOME=$t "$self" check "$pd" 2>&1) && bad "L $how: a Reversal written before the first ticket must fail check" || {
      [ -s "$pd/.link-ids" ] && has "Q:pay-$how#1 reverses Q:billing#2 but does not list T:billing#03" && has "DECISIONS.md:1: does not start with its ticket's Link ID" \
        && ok "L $how: a dir whose records start before its first ticket is opted in, and check fails what it must" || bad "L $how: $out"; }
  done
  # T:<feature>#00 logs a decision made before any ticket exists (tactics, the Solution step); a real number needs its ticket file.
  local pre=$t/tac-init/.scratch/pre; "$self" init "$pre" >/dev/null 2>&1
  printf -- '- T:pre#00 - council or arena - council - designs compare before code\n' > "$pre/DECISIONS.md"
  out=$(HOME=$t "$self" check "$pre" 2>&1) && [ -s "$pre/.link-ids" ] && [ ! -d "$pre/issues" ] \
    && ok "L check passes a T:<feature>#00 decision in an opted-in dir without any ticket file" || bad "L #00: $out"
  printf -- '- T:pre#01 - cache - in memory - fast\n' >> "$pre/DECISIONS.md"
  out=$(HOME=$t "$self" check "$pre" 2>&1) && bad "L T:pre#01 without its ticket file must fail check" || {
    has "DECISIONS.md:2: no ticket 01 in pre, expected the T: ID of a ticket file here" && [ "$(grep -c '^DECISIONS\.md:' <<< "$out")" = 1 ] \
      && ok "L check still fails T:<feature>#01 without its ticket file, with the same message" || bad "L #01: $out"; }
  printf '%s\n' '# Decisions' '' '- T:feat#01 - cache - in memory - the 10 ms gate (Q:feat#2, Q:billing#14) commit 1a2b3c4 session 0199abcd-1234' \
    '  Each sentence on its own line, see https://wiki.test/T:Cache?q=Q:x and Q:feat#2.' 'A lazy continuation sentence, http://x.test/a/T:b.' \
    '  - a nested bullet: the old note, as T:feat#02' '  | T:feat#01 | 3x |' '| Shape | Ratio |' '| --- | --- |' '| T:feat#01 | 3x |' \
    '```' '- not a decision: T:feat#x Q:0' '```' '  ~~~' '  Q:bad in an indented fence' '  ~~~' '> quoted prose' \
    'T:feat#02 - links - the form `Q:<feature>#<n>` in code is quoted, not a link; Q: why stays prose - see T:other#07' \
    '  A double-backtick span ``Q:bad `x` y`` and a path without its scheme, wiki.test/T:Page.' \
    '````' '```' 'Q:bad inside a four-backtick fence, past an inner three-backtick line' '~~~' '````' > "$fd/DECISIONS.md"
  printf '%s\n' '1. Refund on handoff? (from T:feat#01)' '   Answer (2026-01-05): yes. -> ticket 02' '2. Keep it? reverses Q:feat#1 (dependents: T:feat#01)' \
    '   Recommended: A, see https://wiki.test/T:x/Q:y.' '   - option B: as T:feat#01' '| Q | T: answer |' '```' 'Q:bad T:bad' '```' > "$fd/QUESTIONS.md"
  out=$("$self" check "$fd" 2>&1) && ok "L check passes well-formed links, continuation lines, nested bullets, tables, fences and URLs" || bad "L pass: $out"
  printf '%s\n' '- cache - in memory - fast' '- T:feat#1 - short number' '- T:other#01 - another feature' '- T:feat#09 - no such ticket' '- T:feat#01 - cites Q:feat2 and T:feat#x' \
    '  - nested, cites T:feat#3' '| table, cites Q:feat#x |' '3. a numbered decision - without its ID' '```' 'Q:bad, never checked: the fence above is not closed' >> "$fd/DECISIONS.md"
  printf '%s\n' '3. Undo? reverses Q:feat#0' >> "$fd/QUESTIONS.md"
  out=$("$self" check "$fd" 2>&1) && bad "L malformed links must fail check" || {
    has "DECISIONS.md:25: does not start with its ticket's Link ID, expected \"- T:feat#<NN> - " && has 'DECISIONS.md:26: malformed link "T:feat#1", expected T:<feature>#<NN>' \
      && has "DECISIONS.md:27: starts with another feature's ticket, expected T:feat#<NN>" && has "DECISIONS.md:28: no ticket 09 in feat" \
      && has 'DECISIONS.md:29: malformed link "Q:feat2", expected Q:<feature>#<n>' && has 'DECISIONS.md:29: malformed link "T:feat#x"' \
      && has 'DECISIONS.md:30: malformed link "T:feat#3"' && has 'DECISIONS.md:31: malformed link "Q:feat#x"' \
      && has "DECISIONS.md:32: does not start with its ticket's Link ID" && has 'DECISIONS.md:33: unclosed code fence' \
      && has 'QUESTIONS.md:10: malformed link "Q:feat#0"' && [ "$(grep -c '^[A-Z]*\.md:[0-9]*: ' <<< "$out")" = 11 ] && has "Start each top-level DECISIONS.md bullet" \
      && ok "L check fails on a top-level bullet or numbered item without its ID, on each malformed link, nested and in tables too, and on an unclosed fence, naming the line and the expected form" || bad "L fail: $out"; }
  cp "$fd/DECISIONS.md" "$fd/QUESTIONS.md" "$old/"; out=$("$self" check "$old" 2>&1)
  [ "$out" = "single-repo project ($t/ln): Repo lines optional" ] && ok "L a dir without the marker passes check as before" || bad "L opted out: $out"

  # V. Reversal: an answer carrying `reverses Q:<feature>#<n>` lists every record precedent.ts deps reports for that question
  git init -q -b main "$t/rv"; fd=$t/rv/.scratch/feat; ticket "$fd" 01 >/dev/null; ticket "$fd" 02 >/dev/null
  printf '%s\n' '- T:feat#01 - cache - in memory - refunds stay fast (Q:feat#1)' '- T:feat#02 - receipts - one per refund - Q:feat#1 again' > "$fd/DECISIONS.md"
  mkdir -p "$t/rv/.scratch/other"; printf '%s\n' '1. Refund copy? (relies on Q:feat#1)' '   -> 2026-01-03: "refunded"' > "$t/rv/.scratch/other/QUESTIONS.md"
  printf '%s\n' '1. Refund on handoff?' '   -> 2026-01-02: yes' '2. Quoted only: `reverses Q:feat#5` is no Reversal' '   -> 2026-01-04: ok' \
    '3. Refund on handoff, again?' '   -> 2026-02-01: no; reverses Q:feat#1' '   dependents: T:feat#01 (keep)' > "$fd/QUESTIONS.md"
  touch "$fd/.link-ids"; rv(){ HOME=$t "$self" check "$fd" 2>&1; }  # HOME: no Realm config, so the search stays in this project
  out=$(rv) && bad "V a Reversal missing dependents must fail check" || {
    has "QUESTIONS.md:5: Q:feat#3 reverses Q:feat#1 but does not list Q:other#1, T:feat#02" && [ "$(grep -c 'reverses Q:' <<< "$out")" = 1 ] \
      && ok "V check fails on a Reversal omitting a dependent, naming the missing Link IDs (another feature's too)" || bad "V incomplete: $out"; }
  rm "$fd/.link-ids"; out=$(rv) && ok "V a dir without the Link IDs marker passes check as before" || bad "V opted out: $out"; touch "$fd/.link-ids"
  sed -i.bak 's/^   dependents: .*/   dependents: T:feat#01 (keep), T:feat#02 (changes -> ticket 03), Q:other#1 (ask)/' "$fd/QUESTIONS.md"; rm "$fd/QUESTIONS.md.bak"
  out=$(rv) && ok "V check passes a complete Reversal" || bad "V complete: $out"
  printf '%s\n' '4. Later reliance? -> 2026-02-05: relies on Q:feat#1' >> "$fd/QUESTIONS.md"
  printf '%s\n' '2. Later copy? -> 2026-03-01: relies on Q:feat#1' >> "$t/rv/.scratch/other/QUESTIONS.md"
  out=$(rv) && ok "V records written after a Reversal (a later line, a later date) never fail it" || bad "V later: $out"
  local form; cp "$fd/QUESTIONS.md" "$t/rv-q.md"
  for form in 'Reverses Q:feat#1' 'reverses: Q:feat#1' 'REVERSES [Q:feat#1]'; do
    sed -e "s/reverses Q:feat#1\$/$form/" -e 's/`reverses Q:feat#5`/`Q:feat#5`/' -e 's/^   dependents: .*/   dependents: T:feat#01 (keep)/' "$t/rv-q.md" > "$fd/QUESTIONS.md"
    out=$(rv) && bad "V '$form' must be checked as a Reversal" || {
      has "Q:feat#3 reverses Q:feat#1 but does not list Q:other#1, T:feat#02" && ok "V a Reversal written '$form' is checked" || bad "V $form: $out"; }
  done
  cp "$t/rv-q.md" "$fd/QUESTIONS.md"; mv "$fd/DECISIONS.md" "$t/rv-d.md"; mkdir "$fd/DECISIONS.md"  # both checkers crash on it
  out=$(rv) && bad "V a checker that crashes must fail check" || {
    has "precedent.ts check $fd failed (exit 1) without a report: Error: EISDIR" && has "links.ts $fd failed (exit 1) without a report" \
      && ok "V check fails, with the error, when precedent.ts check or links.ts crashes" || bad "V crash: $out"; }
  rmdir "$fd/DECISIONS.md"; mv "$t/rv-d.md" "$fd/DECISIONS.md"
  local wfd=$t/rv/.worktrees/feat-int/.scratch/feat; git init -q -b main "$t/rv/.worktrees/feat-int"; mkdir -p "$wfd"; cp -R "$fd/issues" "$fd/DECISIONS.md" "$fd/.link-ids" "$wfd/"
  sed 's/^   dependents: .*/   dependents: T:feat#01 (keep)/' "$fd/QUESTIONS.md" > "$wfd/QUESTIONS.md"
  out=$(HOME=$t "$self" check "$wfd" 2>&1) && bad "V a worktree copy's incomplete Reversal must fail check" || {
    has "does not list Q:other#1, T:feat#02" && ok "V check reads a feature dir inside a worktree, not the main checkout's copy" || bad "V worktree: $out"; }
  printf '%s\n' '' '## Answers (2026-03-01)' '' '1. reverses Q:feat#9' >> "$fd/QUESTIONS.md"
  out=$(rv) && bad "V a Reversal of an unknown question must fail check" || {
    has "QUESTIONS.md:1: Q:feat#1 reverses Q:feat#9, which is not found" && ok "V check fails on a Reversal of a question it cannot find (an Answers round)" || bad "V dangling: $out"; }

  # W. the feature dir tracked inside the integration worktree: the run's records live in the main checkout, so finish
  # removes the worktree whether or not git ignores .wave-review, and the Event log and gate list outlive it
  local w excl
  for w in plain ignored; do
    p=$t/w-$w; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init
    excl='.worktrees/'; [ "$w" = plain ] || excl=$'.worktrees/\n.wave-review/'; printf '%s\n' "$excl" > "$p/.git/info/exclude"
    iw=$p/.worktrees/v2; git -C "$p" worktree add -q -b feature/v2 "$iw" main
    fd=$iw/.scratch/v2; mkdir -p "$fd/issues"; printf '# 01\n\n**Status:** done\n' > "$fd/issues/01-x.md"
    git -C "$iw" add .scratch/v2; git -C "$iw" commit -qm tickets; ev=$p/.scratch/.wave-review/v2
    # ignored: a run started before the move kept its records in the worktree; they move out with its next command
    [ "$w" = plain ] || { mkdir -p "$iw/.scratch/.wave-review/v2"; printf 'old\tset in-progress\t01\t0\n' > "$iw/.scratch/.wave-review/v2/EVENTS.tsv"
      out=$("$self" metrics "$fd" 2>&1); has "== v2 event log: 1 commands" || bad "W $w metrics, the first command, reads the old Event log: $out"; }
    gates "$fd" "skip: n/a" "${GATES[@]}"
    out=$("$self" metrics "$fd" 2>&1); has "== v2 event log: " || bad "W $w metrics finds the Event log: $out"
    out=$(cd "$p" && "$self" finish "$fd" 2>&1); c=$?
    [ "$c" = 0 ] && has "removed $iw " && [ ! -d "$iw" ] && [ -s "$ev/GATES.tsv" ] && [ "$(tail -1 "$ev/EVENTS.tsv" | cut -f2-4)" = "$(printf 'finish\t\t0')" ] \
      && grep -qxF "$ev/EVENTS.tsv" "$GRIND_EVENT_LOGS" && { [ "$w" = plain ] || head -1 "$ev/EVENTS.tsv" | grep -q '^old' && [ ! -e "$iw/.scratch/.wave-review" ]; } \
      && ok "W feature dir in the integration worktree ($w ledger dir): finish removes it, the Event log and gate list stay" || bad "W $w: $c $out / $(ls -aR "$p/.scratch" 2>&1 | head)"
  done
  # W. a run upgraded mid-way holds records in both places (one real run: reports in the main checkout, LEDGER in the
  # worktree): the next command merges the old ones in, no line twice, and finish loses none of them
  p=$t/w-merge; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.worktrees/\n.wave-review/\n' > "$p/.git/info/exclude"
  iw=$p/.worktrees/v2; git -C "$p" worktree add -q -b feature/v2 "$iw" main; fd=$iw/.scratch/v2; tk=$(ticket "$fd" 01)
  printf '## Wave 1\n01\n## Wave 2\n02\n' > "$fd/WAVES.md"; git -C "$iw" add .scratch/v2; git -C "$iw" commit -qm tickets
  local ow=$iw/.scratch/.wave-review/v2 x y; ev=$p/.scratch/.wave-review/v2; mkdir -p "$ow/w1" "$ev"
  x=$(printf '2026-01-01T00:00:01Z\treviewed\t## Wave 1\t0\t\t'); y=$(printf '2026-01-02T00:00:00Z\tset done\t02\t0\t\t')
  echo r1 > "$ow/w1/report.md"; echo old > "$ow/notes.md"; echo same > "$ow/same.md"
  printf '## Wave 1\t%s\t2026-01-01T00:00\n' "$ow/w1/report.md" > "$ow/LEDGER"
  printf 'review\tskip: old\t2026-01-01T00:00\ncoverage\tskip: old\t2026-01-01T00:00\n' > "$ow/GATES.tsv"
  printf '2026-01-01T00:00:00Z\tset in-progress\t01\t0\t\t\n%s\n' "$x" > "$ow/EVENTS.tsv"
  echo r2 > "$ev/report-2.md"; echo new > "$ev/notes.md"; echo same > "$ev/same.md"; printf '%s\n%s\n' "$x" "$y" > "$ev/EVENTS.tsv"
  out=$("$self" gate "$fd" 2>&1)
  has "coverage  skip: old" && has "next due: verify" && [ ! -e "$iw/.scratch/.wave-review" ] \
    && ok "W merge: gate <dir> lists the gates the worktree's old ledger recorded, and the old copy is gone" || bad "W merge gate: $out / $(ls -aR "$iw/.scratch" | head)"
  finish_ticket "$tk" "$iw"; out=$("$self" set "$tk" done 2>&1)
  [ $? = 0 ] && ok "W merge: set done sees the wave the old ledger reviewed" || bad "W merge set done: $out"
  gates "$fd" "skip: n/a" "${GATES[@]:3}"
  git -C "$iw" add -A; git -C "$iw" commit -qm done; out=$(cd "$p" && "$self" finish "$fd" 2>&1); c=$?
  [ "$c" = 0 ] && [ ! -d "$iw" ] && [ "$(cat "$ev/w1/report.md" "$ev/report-2.md" "$ev/notes.md" "$ev/notes.md.from-worktree" "$ev/same.md")" = "$(printf 'r1\nr2\nnew\nold\nsame')" ] \
    && [ ! -e "$ev/same.md.from-worktree" ] && [ "$(cat "$ev/LEDGER")" = "$(printf '## Wave 1\t%s\t2026-01-01T00:00' "$ev/w1/report.md")" ] \
    && [ "$(cut -f1 "$ev/GATES.tsv" | paste -sd' ' -)" = "${GATES[*]:1}" ] && [ "$(grep -cxF "$x" "$ev/EVENTS.tsv")" = 1 ] && [ "$(sed -n 3p "$ev/EVENTS.tsv")" = "$y" ] \
    && [ "$(head -1 "$ev/EVENTS.tsv" | cut -f2)" = "set in-progress" ] && [ "$(tail -1 "$ev/EVENTS.tsv" | cut -f2-4)" = "$(printf 'finish\t\t0')" ] \
    && ok "W merge: finish removes the worktree and loses no report, review, gate or Event log line, none twice; static, newer than its review, is never due" \
    || bad "W merge finish: $c $out / $(ls -aR "$ev" | head -20) / $(cat "$ev/LEDGER" "$ev/EVENTS.tsv" 2>&1)"

  # Y. wave: the checkpoint heading, each ticket's worktree and in-progress in one step (one run: 30 `cat >> WAVES.md`,
  # 33 `worktree add` loops, names drifting between -NN-slug and -NN); reviewed takes a plain wave number
  p=$t/wv; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.scratch/\n.worktrees/\n' > "$p/.git/info/exclude"
  git -C "$p" branch feature/feat; fd=$p/.scratch/feat; mkdir -p "$fd/issues"
  printf '**Status:** ready\n**Blocked by:** None\n\n- [ ] a\n' > "$fd/issues/03-alpha-box.md"; cp "$fd/issues/03-alpha-box.md" "$fd/issues/04-beta.md"
  printf '# Waves\n\n## Wave 1\n\n01\n\n## Wave 2 (fix round)\n\n02\n' > "$fd/WAVES.md"; cp "$fd/WAVES.md" "$t/waves.md"
  out=$("$self" wave "$fd" 03 09 2>&1) && bad "Y a wave naming a missing ticket must fail" \
    || { has "09" && cmp -s "$fd/WAVES.md" "$t/waves.md" && [ ! -e "$p/.worktrees" ] && grep -q 'Status:\*\* ready' "$fd/issues/03-alpha-box.md" \
      && ok "Y wave refuses a missing ticket before any heading, worktree or status" || bad "Y missing: $out"; }
  printf 'Approved: no\n' > "$fd/SOLUTION.md"
  out=$("$self" wave "$fd" 03 04 2>&1) && bad "Y a wave beside a draft SOLUTION.md must fail" \
    || { has "is a draft" && cmp -s "$fd/WAVES.md" "$t/waves.md" && [ ! -e "$p/.worktrees" ] && ok "Y wave refuses what set in-progress refuses, before any side effect" || bad "Y draft: $out"; }
  rm "$fd/SOLUTION.md"
  out=$("$self" wave "$fd" 03 04 2>&1); w=$p/.worktrees/feat-03-alpha-box
  [ "$(sed -n '/^## Wave 3$/,$p' "$fd/WAVES.md" | grep -c ': TODO$')" = 4 ] && grep -qxF 'Tickets: 03, 04.' "$fd/WAVES.md" && [ "$(grep -c '^## Wave' "$fd/WAVES.md")" = 3 ] \
    && [ "$(git -C "$w" branch --show-current)" = feat-03-alpha-box ] && [ "$(git -C "$w" rev-parse HEAD)" = "$(git -C "$p" rev-parse feature/feat)" ] \
    && [ -d "$p/.worktrees/feat-04-beta" ] && grep -q 'Status:\*\* in-progress' "$fd/issues/03-alpha-box.md" && grep -q 'Status:\*\* in-progress' "$fd/issues/04-beta.md" \
    && [ -d "$fd/evidence/04" ] && has "no VERIFY_<REPO>_DIR= prefix" && has "$w" \
    && ok "Y wave appends ## Wave 3 with its four items as TODO, adds <feature>-<NN>-<slug> worktrees off the integration branch, sets each in-progress" || bad "Y wave: $out / $(cat "$fd/WAVES.md")"
  cp "$fd/WAVES.md" "$t/waves3.md"; out=$("$self" wave "$fd" 03 04 2>&1)
  cmp -s "$fd/WAVES.md" "$t/waves3.md" && has "already lists these tickets" && has "kept worktree $w" \
    && ok "Y wave rerun on the newest unreviewed wave adds no second heading" || bad "Y rerun: $out / $(grep '^## Wave' "$fd/WAVES.md")"
  sed -i '' 's/in-progress/done/' "$fd/issues/04-beta.md"; out=$("$self" wave "$fd" 03 04 2>&1) && bad "Y a wave naming a done ticket must fail" \
    || { has "ticket 04 is done already" && cmp -s "$fd/WAVES.md" "$t/waves3.md" && grep -q 'Status:\*\* done' "$fd/issues/04-beta.md" \
      && ok "Y wave refuses a done ticket before any side effect" || bad "Y done: $out"; }
  # an existing ticket branch is reused where it points: wave says where that is
  printf '**Status:** ready\n**Origin:** gate review\n**Blocked by:** None\n\n- [ ] a\n' > "$fd/issues/05-gamma.md"; git -C "$p" branch feat-05-gamma main
  git -C "$p" update-ref refs/heads/feature/feat "$(git -C "$p" commit-tree -p feature/feat -m ahead "$(git -C "$p" rev-parse 'feature/feat^{tree}')")"
  out=$("$self" wave "$fd" 05 2>&1); has "existing branch feat-05-gamma at $(git -C "$p" rev-parse --short main), 0 ahead of, 1 behind feature/feat" \
    && ok "Y wave reusing an existing ticket branch prints where it points against the integration branch" || bad "Y existing branch: $out"
  out=$("$self" reviewed "$fd" 2 "skip: selftest" 2>&1) && grep -q $'^## Wave 2 (fix round)\tskip: selftest' "$(ledger_of "$fd")" \
    && ok "Y reviewed takes a plain wave number and records its whole heading" || bad "Y reviewed 2: $out"
  out=$("$self" reviewed "$fd" 7 "skip: selftest" 2>&1) && bad "Y reviewed with no such wave must fail" || { has "no heading" && ok "Y reviewed refuses a wave number with no heading" || bad "Y reviewed 7: $out"; }
  out=$("$self" reviewed "$fd" "Wave 1" "skip: selftest" 2>&1) && out=$("$self" reviewed "$fd" "## Wave 3" "skip: selftest" 2>&1) \
    && grep -q $'^## Wave 1\tskip: selftest' "$(ledger_of "$fd")" && grep -q $'^## Wave 3\tskip: selftest' "$(ledger_of "$fd")" \
    && ok "Y reviewed takes 'Wave 1' and '## Wave 3' as the wave's number" || bad "Y reviewed 'Wave 1': $out"

  # M. merge: --no-ff into the integration worktree, refusing what a hand loop let through (a lock, a conflict, a red hook)
  p=$t/mg; git init -q -b main "$p"; printf 'base\n' > "$p/c.txt"; git -C "$p" add -A; git -C "$p" commit -qm init; printf '.scratch/\n.worktrees/\n' > "$p/.git/info/exclude"
  iw=$p/.worktrees/int-feat; git -C "$p" worktree add -q -b feature/feat "$iw" main; fd=$p/.scratch/feat
  tk=$(ticket "$fd" 07); ticket_wt "$p" "$p/.worktrees/feat-07-x" feature/feat
  out=$("$self" merge "$tk" 2>/dev/null); [ $? = 0 ] && [ "$out" = "$(git -C "$iw" rev-parse --short HEAD)" ] && [ "$(git -C "$iw" rev-parse HEAD^2)" = "$(git -C "$p" rev-parse feat-07-x)" ] \
    && [ "$(git -C "$iw" log -1 --format=%s)" = "Merge ticket 07 (feat-07-x)" ] && [ "$(tail -1 "$(events_of "$fd")" | cut -f2-4)" = "$(printf 'merge\t07\t0')" ] \
    && ok "M merge commits the ticket branch --no-ff into the integration worktree and prints the merge SHA" || bad "M merge: $out / $(git -C "$iw" log --oneline -3)"
  out=$("$self" merge "$tk" 2>&1) && bad "M a merged ticket must not merge twice" || { has "already" && ok "M merge refuses a ticket already in the integration branch" || bad "M twice: $out"; }
  out=$("$self" merge "$(ticket "$fd" 09)" 2>&1) && bad "M a ticket without a worktree must fail" || { has "no worktree" && ok "M merge refuses a ticket with no worktree" || bad "M no worktree: $out"; }
  tk=$(ticket "$fd" 08); ticket_wt "$p" "$p/.worktrees/feat-08-y" feature/feat; local head; head=$(git -C "$iw" rev-parse HEAD)
  # the real loop: "fatal: Unable to write index" from a lock, then "63 -> 3df5eed" printed as if merged
  touch "$(git -C "$iw" rev-parse --git-path index.lock)"; out=$("$self" merge "$tk" 2>"$t/err")
  [ $? = 1 ] && [ -z "$out" ] && grep -q 'index.lock' "$t/err" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] \
    && ok "M merge refuses on an index.lock and prints no SHA" || bad "M lock: $out $(cat "$t/err")"; rm -f "$(git -C "$iw" rev-parse --git-path index.lock)"
  touch "$p/.worktrees/feat-08-y/forgot.txt"; out=$("$self" merge "$tk" 2>&1) && bad "M a ticket worktree with an untracked file must fail" \
    || { has "untracked files in the ticket worktree" && has "forgot.txt" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] && ok "M merge refuses a ticket worktree with files left out of its commit" || bad "M ticket dirty: $out"; }
  rm "$p/.worktrees/feat-08-y/forgot.txt"
  git -C "$p" worktree add -q -b other "$t/other" feature/feat; echo o > "$t/other/o.txt"; git -C "$t/other" add -A; git -C "$t/other" commit -qm o
  git -C "$iw" merge -q --no-ff --no-commit other >/dev/null 2>&1; out=$("$self" merge "$tk" 2>&1) && bad "M a merge someone else started must not be aborted" \
    || { has "a merge is already in progress" && git -C "$iw" rev-parse -q --verify MERGE_HEAD >/dev/null && ok "M merge refuses while another merge is in progress, and leaves it" || bad "M in progress: $out"; }
  git -C "$iw" merge --abort
  echo dirty >> "$iw/c.txt"; out=$("$self" merge "$tk" 2>&1) && bad "M a dirty integration tree must fail" \
    || { has "uncommitted" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] && ok "M merge refuses a dirty integration tree" || bad "M dirty: $out"; }; git -C "$iw" checkout -q c.txt
  # a red check in a hook (one run committed a merge with a red Vitest: `| tail` swallowed the exit code)
  printf '#!/bin/sh\necho "Tests  1 failed | 124 passed (125)"\nexit 1\n' > "$p/.git/hooks/pre-merge-commit"; chmod +x "$p/.git/hooks/pre-merge-commit"
  out=$("$self" merge "$tk" 2>"$t/err"); c=$?
  [ "$c" != 0 ] && [ -z "$out" ] && grep -q 'Tests  1 failed' "$t/err" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] && [ -z "$(git -C "$iw" status --porcelain)" ] \
    && ok "M a failing merge hook fails merge (exit $c), prints no SHA and leaves the integration tree clean" || bad "M hook: $c $out $(cat "$t/err") $(git -C "$iw" status --short)"
  rm "$p/.git/hooks/pre-merge-commit"
  printf 'ticket\n' > "$p/.worktrees/feat-08-y/c.txt"; git -C "$p/.worktrees/feat-08-y" commit -qam conflict
  printf 'int\n' > "$iw/c.txt"; git -C "$iw" commit -qam int; head=$(git -C "$iw" rev-parse HEAD)
  mkdir -p "$t/gshim"; printf '#!/bin/sh\n[ "$3 $4" = "merge --abort" ] && { echo "abort broke" >&2; exit 1; }\nexec %s "$@"\n' "$(command -v git)" > "$t/gshim/git"; chmod +x "$t/gshim/git"
  out=$(PATH=$t/gshim:$PATH "$self" merge "$tk" 2>&1) && bad "M a conflict must fail" \
    || { has "merge --abort failed (abort broke)" && has "is mid-merge" && ! has "as it was" && ok "M a failed abort is reported, not \"as it was\"" || bad "M abort failed: $out"; }
  git -C "$iw" merge --abort
  out=$("$self" merge "$tk" 2>&1) && bad "M a conflict must fail" \
    || { has "conflict" && has "c.txt" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] && [ -z "$(git -C "$iw" status --porcelain)" ] \
      && ok "M merge refuses a conflict, naming the file, and aborts it" || bad "M conflict: $out / $(git -C "$iw" status --short)"; }
  # a feature dir tracked inside the integration worktree (a ticket's status line changed, uncommitted) is no dirty tree
  p=$t/mgw; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.worktrees/\n' > "$p/.git/info/exclude"
  iw=$p/.worktrees/v2; git -C "$p" worktree add -q -b v2 "$iw" main; fd=$iw/.scratch/v2; tk=$(ticket "$fd" 01); git -C "$iw" add -A; git -C "$iw" commit -qm tickets
  ticket_wt "$p" "$p/.worktrees/v2-01-x" v2; sed -i '' 's/in-progress/ready/' "$tk"
  out=$("$self" merge "$tk" 2>&1) && [ "$(git -C "$iw" rev-parse HEAD^2)" = "$(git -C "$p" rev-parse v2-01-x)" ] \
    && ok "M merge into the worktree holding the feature dir, its ticket edits uncommitted" || bad "M feature dir in worktree: $out"

  # T. tips: each repo's integration tip, the one source REVIEW.html, DEPLOY.md and suite reports cite (a sed over four files
  # once put a tip the suite never ran into its report)
  p=$t/tp; for r in api web; do git init -q -b main "$p/$r"; git -C "$p/$r" commit -q --allow-empty -m init; done
  git -C "$p/api" branch feature/feat; fd=$p/.scratch/feat; mkdir -p "$fd/issues"
  printf '**Status:** done\n**Repo:** api\n' > "$fd/issues/01-a.md"; printf '**Status:** done\n**Repo:** web\n' > "$fd/issues/02-w.md"
  out=$("$self" tips "$fd" 2>&1) && bad "T tips with a repo missing its integration branch must fail" \
    || { has "api feature/feat $(git -C "$p/api" rev-parse --short feature/feat)" && has "web: no feature/feat or feat branch" && ok "T tips names a repo without its integration branch and fails" || bad "T missing: $out"; }
  git -C "$p/web" branch feat; out=$("$self" tips "$fd" 2>&1)
  [ "$out" = "$(printf 'api feature/feat %s\nweb feat %s' "$(git -C "$p/api" rev-parse --short feature/feat)" "$(git -C "$p/web" rev-parse --short feat)")" ] \
    && [ ! -e "$p/.scratch/.wave-review/feat/EVENTS.tsv" ] && ok "T tips prints each repo's integration branch and tip, read-only" || bad "T tips: $out"
  # the project folder a repo of its own (docs and tickets) with the code repos nested and ignored: still multi-repo
  git init -q -b main "$p"; printf '/api/\n/web/\n' > "$p/.gitignore"; git -C "$p" add -A; git -C "$p" commit -q -m docs
  out=$("$self" tips "$fd" 2>&1)
  [ "$out" = "$(printf 'api feature/feat %s\nweb feat %s' "$(git -C "$p/api" rev-parse --short feature/feat)" "$(git -C "$p/web" rev-parse --short feat)")" ] \
    && ok "T tips in a workspace repo with nested code repos reads each nested repo" || bad "T workspace: $out"
  out=$("$self" tips "$t/mg/.scratch/feat" 2>&1); [ "$out" = "mg feature/feat $(git -C "$t/mg" rev-parse --short feature/feat)" ] && ok "T tips in a single-repo project" || bad "T single: $out"

  # Q. questions reach the user: written "asked" by hand, one waited 14 h unseen and three were built with no answer (an
  # 86-ticket run); ask sends each by Telegram and stamps it, and the run's tickets wait while one is unsent or stale
  p=$t/qa; git init -q -b main "$p"; fd=$p/.scratch/feat; ticket "$fd" 01 >/dev/null; ticket "$fd" 02 >/dev/null
  sed -i '' 's/in-progress/ready/' "$fd"/issues/0[12]-x.md
  printf '# Questions\n\n1. Keep the old fee?\n   -> 2026-03-01: yes.\n' > "$fd/QUESTIONS.md"
  "$self" set "$fd/issues/01-x.md" in-progress >/dev/null 2>&1
  printf '2. Second fix round on 85?\n   -> recommend: yes.\n' >> "$fd/QUESTIONS.md"
  out=$("$self" set "$fd/issues/02-x.md" in-progress 2>&1) && bad "Q a ticket must not start while a question of the run is unsent" \
    || { has "Q:feat#2 never sent: Second fix round on 85?" && has "grind.sh ask" && ! "$self" check "$fd" >/dev/null 2>&1 && grep -q 'Status:\*\* ready' "$fd/issues/02-x.md" \
      && ok "Q set in-progress and check refuse while a question asked after the run started is unsent" || bad "Q unsent: $out"; }
  local qh=$t/qh; mkdir -p "$qh/.agents/hooks"; echo '{}' > "$qh/.agents/hooks/telegram.json"
  printf 'import { appendFileSync, readFileSync } from "node:fs";\nappendFileSync(process.env.SENT, readFileSync(0, "utf8") + "--\\n");\n' > "$t/notify-ok.mjs"
  printf 'console.error("notify: HTTP 401");\n' > "$t/notify-bad.mjs"
  out=$(HOME=$qh GRIND_NOTIFY=$t/notify-ok.mjs SENT=$t/sent.txt "$self" ask "$fd" 2 2>&1) || true
  grep -q '^Q2\. Second fix round on 85?' "$t/sent.txt" 2>/dev/null && grep -q 'recommend: yes' "$t/sent.txt" && grep -qE '^   asked 20[0-9-]+T[0-9:]+Z$' "$fd/QUESTIONS.md" \
    && has "stamped asked" && [ "$(tail -1 "$(events_of "$fd")" | cut -f2-4)" = "$(printf 'ask\t2\t0')" ] && "$self" set "$fd/issues/02-x.md" in-progress >/dev/null 2>&1 \
    && ok "Q ask sends the question with its recommendation through notify, stamps it, logs it, and the ticket starts" || bad "Q ask: $out / $(cat "$t/sent.txt" 2>&1)"
  out=$(HOME=$qh GRIND_NOTIFY=$t/notify-ok.mjs SENT=$t/sent.txt "$self" ask "$fd" 1 2>&1) && bad "Q ask must refuse an answered question" || { has "item 1 is answered" && ok "Q ask refuses an answered question" || bad "Q answered: $out"; }
  printf '3. Show the pause?\n   asked %s\n' "$(node -e 'console.log(new Date(Date.now() - 13 * 3600e3).toISOString().slice(0, 16) + "Z")')" >> "$fd/QUESTIONS.md"
  tk=$(ticket "$fd" 03); printf '**Origin:** gate verify\n' >> "$tk"
  out=$("$self" set "$tk" in-progress 2>&1) && bad "Q a question sent 13 h ago with no answer must hold the run's tickets" \
    || { has "Q:feat#3 sent" && has "13 h ago" && ok "Q set in-progress refuses while a question sent 13 h ago has no answer and no ask since" || bad "Q stale: $out"; }
  cp "$fd/QUESTIONS.md" "$t/q.md"; out=$(HOME=$qh GRIND_NOTIFY=$t/notify-bad.mjs "$self" ask "$fd" 3 2>&1) && bad "Q a failed send must not stamp" \
    || { has "Q:feat#3 not sent (notify: HTTP 401); not stamped" && cmp -s "$fd/QUESTIONS.md" "$t/q.md" && ok "Q a send notify reports failed stamps nothing" || bad "Q failed send: $out"; }
  out=$(HOME=$t/nohome "$self" ask "$fd" 3 2>&1) || true; has "no Telegram credentials" && has "Show the pause?" && grep -q 'asked .*Z (in chat only' "$fd/QUESTIONS.md" \
    && "$self" set "$tk" in-progress >/dev/null 2>&1 && ok "Q without Telegram, ask prints the question for the reply and stamps it in chat only" || bad "Q no telegram: $out"

  # O. a ticket filed after the run started names its origin (four older defects were built without the user's pick)
  out=$("$self" new "$fd" later 2>&1); tk=$out
  sed -i '' 's/needs-triage/ready/' "$tk"; grep -q '^\*\*Origin:\*\* <T:<feature>#<NN>' "$tk" || { bad "O new mid-run: no Origin line in $tk"; printf '**Origin:** x\n' >> "$tk"; }
  out=$("$self" set "$tk" in-progress 2>&1) && bad "O a mid-run ticket with the Origin template must not start" \
    || { has "filed after this run started" && has "no **Origin:** line" && ok "O set in-progress refuses a ticket filed mid-run until its Origin line is filled" || bad "O template: $out"; }
  sed -i '' 's/^\*\*Origin:\*\* .*/**Origin:** T:feat#02 (split)/' "$tk"; out=$("$self" set "$tk" in-progress 2>&1) && ok "O an Origin naming the ticket it split from passes" || bad "O split: $out"
  tk=$(ticket "$fd" 05); printf '**Found by:** ticket 02 fix round (older than this run)\n**Origin:** gate review\n' >> "$tk"
  out=$("$self" set "$tk" in-progress 2>&1) && bad "O an older defect without the user's pick must not start" \
    || { has "older than this run" && has "answered Q:feat#<n>" && ok "O set in-progress refuses an older-than-this-run ticket whose Origin cites no answer" || bad "O older: $out"; }
  sed -i '' 's/^\*\*Origin:\*\* .*/**Origin:** Q:feat#1/' "$tk"; out=$("$self" set "$tk" in-progress 2>&1) && ok "O the user's pick (an answered Q:) lets it start" || bad "O picked: $out"
  # polish is an after-MR list the user picks from at Gate 4: every finding opened a fix round and a week went on
  # polish loops (Q:replay-20261220#1)
  tk=$(ticket "$fd" 19); printf '**Origin:** gate fixwave, POLISH 1-3\n' >> "$tk"; local tp; tp=$("$self" new "$fd" polish-pass); printf '**Origin:** gate fixwave\n' >> "$tp"
  sed -i '' 's/needs-triage/ready/; /^\*\*Origin:\*\* </d' "$tp"
  out=$("$self" set "$tk" in-progress 2>&1) && bad "O a ticket building POLISH items without the user's pick must not start" \
    || { has "builds POLISH items" && has "Gate 4" && ! "$self" set "$tp" in-progress >/dev/null 2>&1 \
      && ok "O set in-progress refuses a polish ticket (its Origin names POLISH, or its slug) the user did not pick" || bad "O polish: $out"; }
  sed -i '' 's/^\*\*Origin:\*\* .*/**Origin:** Q:feat#1 (the user picked POLISH 1-3)/' "$tk"; out=$("$self" set "$tk" in-progress 2>&1) \
    && ok "O the user's pick cited, a polish ticket starts" || bad "O polish picked: $out"
  # a second /to-tickets batch the user approved (a phase 2) joins the run's planned tickets; a needs-triage one does not
  local pb; pb=$("$self" new "$fd" phase-two 2>&1); out=$("$self" plan "$fd" "$(num_of "$pb")" 2>&1) && bad "O plan must refuse a needs-triage ticket" \
    || { has "is needs-triage" && ok "O plan refuses a needs-triage ticket" || bad "O plan triage: $out"; }
  sed -i '' 's/needs-triage/ready-for-agent/' "$pb"; out=$("$self" plan "$fd" "$(num_of "$pb")" 2>&1) && ! grep -q '^\*\*Origin:' "$pb" \
    && [[ " $(run_field "$fd" tickets) " == *" $(num_of "$pb") "* ]] && "$self" set "$pb" in-progress >/dev/null 2>&1 \
    && ok "O plan adds an approved batch's ticket to the run, its Origin placeholder gone, and it starts" || bad "O plan: $out / $(cat "$pb")"

  # P. the fix-round pace is the user's per run: ask (default) wants the answer cited, deadline refuses, night runs it
  tk=$(ticket "$fd" 06); printf '**Origin:** gate review\n\n## Fix round\n\n- [ ] a\n\n## Fix round 2\n\n- [ ] b\n' >> "$tk"
  out=$("$self" set "$tk" in-progress 2>&1) && bad "P a second fix round without the user's go must not start" \
    || { has "fix round 2 needs the user's go" && ok "P pace ask: set in-progress refuses a second fix round citing no answer" || bad "P ask: $out"; }
  printf '\nAsked for by the user (Q:feat#1).\n' >> "$tk"  # inside the last section, round 2
  out=$("$self" set "$tk" in-progress 2>&1) && ok "P pace ask: a second fix round citing an answered Q: starts" || bad "P ask cited: $out"
  out=$("$self" pace "$fd" deadline 2>&1) || true; out=$("$self" set "$tk" in-progress 2>&1) && bad "P pace deadline must refuse a second fix round" \
    || { has "pace is deadline" && has "POLISH.md" && has "needs-triage" && ok "P pace deadline: set in-progress refuses a second fix round, routing the finding" || bad "P deadline: $out"; }
  sed -i "" "/Asked for by the user/d" "$tk"; "$self" pace "$fd" night >/dev/null 2>&1 || true; out=$("$self" set "$tk" in-progress 2>&1) \
    && grep -q "^pace: night until 20[0-9-]* 08:00 (" <<< "$("$self" status "$fd" 2>&1)" && grep -q "^pace: night" <<< "$("$self" live "$fd" 2>&1)" \
    && [ "$(grep -c $'\tpace\t' "$(events_of "$fd")")" = 2 ] && grep -q '^Pace: night (' "$tk" \
    && ok "P pace night: a second fix round starts unasked, marked; status shows until when, live the pace, the Event log each change" || bad "P night: $out"
  # night lasts until 08:00: past it, or with no end written, it reads as ask
  printf 'night\t2026-01-01T00:00:00Z\t1\n' > "$(pace_file "$fd")"; out=$("$self" status "$fd" 2>&1)
  has "pace: ask (" && printf 'night\t2026-01-01T00:00:00Z\n' > "$(pace_file "$fd")" && grep -q "^pace: ask (" <<< "$("$self" status "$fd" 2>&1)" \
    && ok "P a night pace past its 08:00, or with no end, reads as ask" || bad "P night expiry: $out"
  out=$("$self" set "$tk" in-progress 2>&1) && ok "P a round that started under night keeps going under the morning's ask" || bad "P marked round: $out"
  # the gate sits where every fix round passes: a red recheck's round relaunches an in-progress ticket with no set call
  printf '\n## Fix round 3\n\n- [ ] c\n' >> "$tk"
  out=$("$self" recheck "$tk" "$p" true 2>&1) && bad "P recheck of a third round without the user's go must refuse" \
    || { has "recheck refused, fix round 3 needs the user's go" && ok "P pace ask: recheck refuses a later fix round citing no answer" || bad "P recheck gate: $out"; }
  printf '\nAsked for by the user (Q:feat#1).\n' >> "$tk"; out=$("$self" recheck "$tk" "$p" true 2>&1) && ok "P the answer cited, recheck runs the round" || bad "P recheck cited: $out"
  out=$("$self" pace "$fd" fast 2>&1) && bad "P an unknown pace must fail" || { has "usage: grind.sh pace" && ok "P an unknown pace prints the usage" || bad "P unknown: $out"; }

  # G. an answer naming a prerequisite has its ticket before any final gate (one waited for the MR step: 3 h of conflicts)
  printf "4. Merge the seed?\n   -> 2026-03-01: merge ticket 74 into v1.5 before this feature's MR.\n" >> "$fd/QUESTIONS.md"
  out=$("$self" gate "$fd" static "skip: selftest" 2>&1) && bad "G a gate must refuse while a prerequisite answer has no ticket" \
    || { has "gate static refused: an answer names a prerequisite" && has "Q:feat#4" && [ ! -s "$(gates_of "$fd")" ] && ok "G gate refuses while an answer naming a prerequisite has no ticket citing it" || bad "G prereq: $out"; }
  printf '# 07: trial merge of ticket 74\n\n**Status:** ready\n**Origin:** Q:feat#4\n' > "$fd/issues/07-seed.md"
  out=$("$self" gate "$fd" static "skip: selftest" 2>&1) && ok "G a ticket citing the answer lets the gates run" || bad "G cited: $out"

  # S. a ticket that changes shown text keeps the tests asserting the old text in its set (an 86-ticket run: 24 such
  # tests red only in the final suite)
  p=$t/st; git init -q -b main "$p"; mkdir -p "$p/src" "$p/e2e"; printf '.scratch/\n.worktrees/\n' > "$p/.git/info/exclude"
  printf "export const en = { title: 'Agents and their keys' }\n" > "$p/src/en.ts"; printf "expect(h1).toHaveText('Agents and their keys')\n" > "$p/e2e/a.spec.ts"
  git -C "$p" add -A; git -C "$p" commit -qm init; iw=$p/.worktrees/int-feat; git -C "$p" worktree add -q -b feature/feat "$iw" main
  fd=$p/.scratch/feat; tk=$(ticket "$fd" 08); w=$p/.worktrees/feat-08-x; git -C "$p" worktree add -q -b feat-08-x "$w" feature/feat
  printf "export const en = { title: 'Agents' }\n" > "$w/src/en.ts"; git -C "$w" commit -qam rename; mkdir -p "$fd/evidence/08"; echo true > "$fd/evidence/08/tests.sh"
  out=$("$self" stale "$tk" 2>&1) && bad "S stale must fail on an uncovered test before the merge" \
    || { has 'e2e/a.spec.ts:1 asserts "Agents and their keys" - MISSING' && ok "S stale names a test asserting text the ticket's branch removed, not in tests.sh" || bad "S stale: $out"; }
  "$self" merge "$tk" >/dev/null 2>&1
  # recheck --bg given the feature dir ran every command in .scratch (7 false reds); a repo name pointing at the user's
  # own checkout ran them on the base branch
  out=$("$self" recheck "$tk" "$fd" 2>&1) && bad "I recheck in the feature dir must refuse" \
    || { has "recheck refused: $fd is not the top of a git worktree" && has "$iw" && [ ! -e "$fd/evidence/08/recheck.log" ] \
      && ok "I recheck refuses a dir that is no git worktree (the feature dir), naming the integration worktree" || bad "I feature dir: $out"; }
  out=$("$self" recheck "$tk" "$p" 2>&1) && bad "I recheck in a checkout off the integration branch must refuse" \
    || { has "recheck refused: $p is not on feature/feat" && has "$iw" && [ ! -e "$fd/evidence/08/recheck.log" ] \
      && ok "I recheck refuses a worktree off the integration branch (the user's checkout), naming the integration worktree" || bad "I checkout: $out"; }
  out=$("$self" recheck "$tk" "$iw" 2>&1) && bad "S recheck must refuse a set missing the stale test" \
    || { has "recheck: refused, a test still asserting text this ticket removed" && has "e2e/a.spec.ts" && [ ! -e "$fd/evidence/08/recheck.log" ] \
      && ok "S recheck after the merge refuses, naming the test, and runs nothing" || bad "S recheck: $out"; }
  echo 'echo e2e/a.spec.ts' > "$fd/evidence/08/tests.sh"; out=$("$self" recheck "$tk" "$iw" 2>&1) && has "recheck: pass" \
    && ok "S the test in tests.sh: recheck runs" || bad "S covered: $out"
  # CK. typecheck and lint from <home>/.agents/checks are in tests.sh when the diff touches their glob (Q:static-checks#3);
  # the recheck above ran without the file, as before
  echo '.agents/' >> "$p/.git/info/exclude"; mkdir -p "$p/.agents"; printf '# go\napi/*.go go vet ./...\n' > "$p/.agents/checks"
  out=$("$self" recheck "$tk" "$iw" 2>&1) && has "recheck: pass" && ok "CK a .agents/checks glob the diff does not touch asks nothing" || bad "CK untouched: $out"
  printf '# ts\n  src/*.ts   echo typecheck  \n*.ts echo lint\n*.ts echo typecheck\n' >> "$p/.agents/checks"; local ckn; ckn=$(wc -l < "$fd/evidence/08/recheck.log")
  out=$("$self" recheck "$tk" "$iw" 2>&1) && bad "CK recheck must refuse a tests.sh lacking a check the diff needs" \
    || { [[ $out == "recheck refused: tests.sh lacks .agents/checks"* ]] && [ "$(grep -cx 'echo typecheck' <<< "$out")" = 1 ] && grep -qx 'echo lint' <<< "$out" \
      && has "src/en.ts matches src/*.ts" && ! has "go vet" && [ "$(wc -l < "$fd/evidence/08/recheck.log")" = "$ckn" ] \
      && tail -1 "$(events_of "$fd")" | cut -f5 | grep -q "^recheck refused: tests.sh lacks .agents/checks" \
      && ok "CK recheck refuses a tests.sh lacking the .agents/checks lines the diff touches, each listed once, runs nothing, the Event log keeps the reason" || bad "CK refuse: $out"; }
  out=$("$self" recheck "$tk" "$iw" "echo e2e/a.spec.ts" 2>&1) && ok "CK commands given on the command line are not held to .agents/checks" || bad "CK given: $out"
  printf 'echo e2e/a.spec.ts\n  echo typecheck \necho lint\n' > "$fd/evidence/08/tests.sh"; out=$("$self" recheck "$tk" "$iw" 2>&1) && has "recheck: pass" \
    && ok "CK the lines in tests.sh (whitespace trimmed): recheck runs" || bad "CK pass: $out"
  rm -rf "$p/.agents"; echo 'echo e2e/a.spec.ts' > "$fd/evidence/08/tests.sh"
  # a fix round merged again: the first merge's removed text is still checked
  echo "export const x = 1" > "$w/src/x.ts"; git -C "$w" add -A; git -C "$w" commit -qm fix; "$self" merge "$tk" >/dev/null 2>&1
  echo true > "$fd/evidence/08/tests.sh"; out=$("$self" stale "$tk" 2>&1) && bad "S stale after a second merge must still check the first" \
    || { has 'e2e/a.spec.ts:1 asserts "Agents and their keys" - MISSING' && ok "S stale after a fix round's second merge still checks the text the first merge removed" || bad "S re-merge: $out"; }
  # deadline: a ticket past its first round gets no other, its stale test becomes a known bug and the recheck goes on
  printf '\n## Fix round\n\n- [ ] x\n' >> "$tk"; "$self" pace "$fd" deadline >/dev/null 2>&1
  out=$("$self" recheck "$tk" "$iw" 2>&1) && has "recheck: pass" && has "filed as known bugs: POLISH 1" \
    && grep -q '^1\. Ticket 08\. Stale test e2e/a.spec.ts:1 asserts "Agents and their keys"' "$fd/POLISH.md" \
    && ok "S deadline pace: recheck files a stale test of a ticket past its first round in POLISH.md and runs" || bad "S deadline: $out"
  # a stale refusal under ask, a second round written to add the test, then the user set deadline: recheck refused
  # the round (deadline) and the stale hit (ask), so no green recheck could close the ticket (a 45-ticket run)
  printf '\n## Fix round 2\n\n- [ ] add the stale test\n' >> "$tk"
  out=$("$self" recheck "$tk" "$iw" 2>&1) && has "recheck: pass" && has "filed as known bugs: POLISH 1" \
    && ok "S deadline pace: recheck of a ticket whose second round never started files the stale test and runs" || bad "S deadline round 2: $out"

  # X. a red run's Playwright traces are kept before the rerun empties test-results/ (a 12-ticket round wrote one red off
  # as host load and lost the trace, another "load" red was a race); a red then green at one commit is a flake FLAKY.md
  # explains from that trace before set done
  p=$t/xr; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.scratch/\ntest-results/\n' > "$p/.git/info/exclude"
  fd=$p/.scratch/feat; tk=$(ticket "$fd" 01); mkdir -p "$fd/evidence/01"
  printf '%s\n' "mkdir -p test-results/a-zh && echo ctx > test-results/a-zh/error-context.md && echo zip > test-results/a-zh/trace.zip && { [ -e $t/xr-green ] || { touch $t/xr-green; exit 1; }; }" > "$fd/evidence/01/tests.sh"
  out=$("$self" recheck "$tk" "$p" 2>&1)
  [ "$(cat "$fd/evidence/01/red-1/test-results/a-zh/trace.zip" "$fd/evidence/01/red-1/test-results/a-zh/error-context.md" 2>&1)" = "$(printf 'zip\nctx')" ] \
    && grep -qx 'red traces: evidence/01/red-1' "$fd/evidence/01/recheck.log" && has "red traces kept in evidence/01/red-1" \
    && ok "X a red recheck copies the run's trace.zip and error-context.md to evidence/<NN>/red-<n>/ and logs the dir" || bad "X keep: $out / $(ls -R "$fd/evidence/01")"
  "$self" recheck "$tk" "$p" >/dev/null 2>&1; "$self" tick "$tk" 1 selftest >/dev/null
  out=$("$self" set "$tk" done 2>&1) && bad "X set done after a red then green at one commit must wait for FLAKY.md" \
    || { has "a red run went green on the rerun at the same commit and FLAKY.md names none of its traces: evidence/01/red-1" && has "show-trace" \
      && printf 'grind.sh set 01 done: %s\n' "$(tail -1 "$(events_of "$fd")" | cut -f5)" | node -e 'process.exit(/grind\.sh set \S+ done[^:]*: .*red run[^\n]*FLAKY\.md/.test(require("fs").readFileSync(0, "utf8")) ? 0 : 1)' \
      && ok "X set done refuses a flake FLAKY.md does not explain, naming the traces dir, and the Event log line fits the class Signature" || bad "X refuse: $out"; }
  printf -- '- T:feat#01 - a.spec.ts:3 - red once, green on the rerun; evidence/01/red-10: other\n' > "$fd/FLAKY.md"
  out=$("$self" set "$tk" done 2>&1) && bad "X a FLAKY.md line naming red-10 must not count for red-1" || ok "X a line naming red-10 is no line for red-1"
  printf -- '- T:feat#01 - a.spec.ts:3 - red once, green on the rerun; evidence/01/red-1: the select waited on a dialog still closing\n' >> "$fd/FLAKY.md"
  out=$("$self" set "$tk" done 2>&1) && ok "X with its FLAKY.md line, set done passes" || bad "X named: $out"
  # red, then a fix round moved the commit, then green: a bug fixed, not a flake
  rm -f "$t/xr-green"; tk=$(ticket "$fd" 02); mkdir -p "$fd/evidence/02"; cp "$fd/evidence/01/tests.sh" "$fd/evidence/02/tests.sh"
  "$self" recheck "$tk" "$p" >/dev/null 2>&1; git -C "$p" commit -q --allow-empty -m "fix round"; "$self" recheck "$tk" "$p" >/dev/null 2>&1
  "$self" tick "$tk" 1 selftest >/dev/null; out=$("$self" set "$tk" done 2>&1) && [ -d "$fd/evidence/02/red-1" ] \
    && ok "X a red at an earlier commit (a fix round's) needs no FLAKY.md line" || bad "X fix round: $out"

  # N. reports cite each repo's current tip: a sed moving DEPLOY.md and the review page to a new tip missed the page's
  # <code> one (a 12-ticket round); gate suite, gate deploy and finish refuse a file without it, naming the tip it holds
  p=$t/tps; for r in api web; do git init -q -b main "$p/$r"; git -C "$p/$r" commit -q --allow-empty -m init; git -C "$p/$r" branch feature/feat; done
  fd=$p/.scratch/feat; mkdir -p "$fd/issues"; printf '**Status:** done\n**Repo:** api\n' > "$fd/issues/01-a.md"; printf '**Status:** done\n**Repo:** web\n' > "$fd/issues/02-w.md"
  local wold api; bump(){ git -C "$p/$1" update-ref refs/heads/feature/feat "$(git -C "$p/$1" commit-tree -p feature/feat -m "Merge ticket" "$(git -C "$p/$1" rev-parse 'feature/feat^{tree}')")"; }
  # tips_refusal names an old tip only when it holds a letter and a digit (no plain number): an all-digit short SHA
  # (about 4% of them) failed this case now and then
  until x=$(git -C "$p/web" rev-parse --short feature/feat); [[ $x =~ [a-f] && $x =~ [0-9] ]]; do bump web; done
  wold=$(git -C "$p/web" rev-parse --short feature/feat); bump web; api=$(git -C "$p/api" rev-parse --short feature/feat)
  gates "$fd" "skip: selftest" static review coverage verify fixwave
  "$self" tips "$fd" > "$fd/REPORT.md"; printf '<p>tips <code>%s</code> <code>%s</code></p>\n' "$api" "$wold" > "$fd/REVIEW-round2.html"
  echo 'round 1: 0000aaa1' > "$fd/REVIEW.html"; touch -t 202601010000 "$fd/REVIEW.html"
  out=$("$self" gate "$fd" suite "$fd/REPORT.md" 2>&1) && bad "N gate suite with a stale tip on the newest review page must fail" \
    || { has "gate suite refused: REVIEW-round2.html lacks web's tip" && has "holding $wold instead" && ! has "REVIEW.html" && ! has "lacks api" && has "grind.sh tips" \
      && ok "N gate suite refuses the newest REVIEW*.html holding an old tip, naming repo and old tip; an older round's page and a current tip pass" || bad "N suite: $out"; }
  # the user reads the change list and how to check each, never the screenshots (Q:replay-20261220#5)
  { "$self" tips "$fd"; echo '<p>login</p><img src="evidence/03/login.png">'; } > "$fd/REVIEW-round2.html"
  out=$("$self" gate "$fd" suite "$fd/REPORT.md" 2>&1) && bad "N gate suite with a screenshot on the review page must fail" \
    || { has "gate suite refused: REVIEW-round2.html carries 1 screenshot(s)" && has 'evidence/03/login.png' && ok "N gate suite refuses a review page carrying a screenshot, naming it" || bad "N shots: $out"; }
  "$self" tips "$fd" > "$fd/REVIEW-round2.html"
  cp "$fd/REPORT.md" "$fd/RED.md"; echo 'SUITE DONE: 0 pass, 1 fail (web:e2e)' >> "$fd/RED.md"
  out=$("$self" gate "$fd" suite "$fd/RED.md" 2>&1) && bad "N gate suite on a log with a failed step must fail" \
    || { has "gate suite refused: SUITE DONE: 0 pass, 1 fail" && ok "N gate suite refuses a suite log whose SUITE DONE names a fail, FLAKY.md silent" || bad "N red: $out"; }
  out=$("$self" gate "$fd" suite "$fd/REPORT.md" 2>&1) && ok "N tips pasted into the page, gate suite records" || bad "N suite ok: $out"
  sed "s/web feature\/feat .*/web feature\/feat $wold/" "$fd/REPORT.md" > "$fd/DEPLOY.md"
  out=$("$self" gate "$fd" deploy "$fd/DEPLOY.md" 2>&1) && bad "N gate deploy with a stale tip in DEPLOY.md must fail" \
    || { has "gate deploy refused: DEPLOY.md lacks web's tip" && ok "N gate deploy refuses DEPLOY.md holding an old tip" || bad "N deploy: $out"; }
  "$self" tips "$fd" > "$fd/DEPLOY.md"; "$self" gate "$fd" deploy "$fd/DEPLOY.md" >/dev/null 2>&1
  # journeys are a normal final step, no longer run on the user's go (Q:replay-20261220#8): with a journeys runner in
  # the project, only the user's answer skips them
  mkdir -p "$p/.agents/skills/verify-x/scripts"; touch "$p/.agents/skills/verify-x/scripts/journeys.sh"
  out=$("$self" gate "$fd" journeys "skip: the human said no" 2>&1) && bad "N a journeys skip in a project with journeys must cite the user's answer" \
    || { has "gate journeys refused" && has ".agents/skills/verify-x/scripts/journeys.sh" && has "Q:feat#<n>" && ok "N gate journeys refuses a skip citing no answered Q: while the project has a journeys runner" || bad "N journeys: $out"; }
  printf '1. Run the journeys?\n   -> 2026-12-20: no, the host is reserved\n' > "$fd/QUESTIONS.md"
  out=$("$self" gate "$fd" journeys "skip: the host is reserved (Q:feat#1)" 2>&1) && ok "N a journeys skip citing the user's answer records" || bad "N journeys Q: $out"
  "$self" gate "$fd" replay "skip: selftest" >/dev/null 2>&1
  bump api; out=$("$self" finish "$fd" 2>&1) && bad "N finish after the tip moved must fail" \
    || { has "finish refused: DEPLOY.md lacks api's tip" && has "REVIEW-round2.html lacks api's tip" && ok "N finish refuses DEPLOY.md and the review page once a tip moved after them" || bad "N finish: $out"; }
  "$self" tips "$fd" | tee "$fd/DEPLOY.md" > "$fd/REVIEW-round2.html"; out=$("$self" finish "$fd" 2>&1) && ok "N finish passes once both hold the current tips" || bad "N finish ok: $out"

  # TR. the risk tier sizes the checking (Q:replay-20261220#2): wave reviews, spar and the multi-seat final review only
  # for a run touching a critical path or adding a screen; small features spent a week on them for 6 bugs
  p=$t/tier; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.scratch/\n.worktrees/\n.agents/\n' > "$p/.git/info/exclude"
  iw=$p/.worktrees/int; git -C "$p" worktree add -q -b feature/feat "$iw" main; fd=$p/.scratch/feat; tk=$(ticket "$fd" 01)
  "$self" set "$tk" in-progress >/dev/null 2>&1; printf '# Waves\n\n## Wave 1\n\n## Wave 2\n' > "$fd/WAVES.md"
  mkdir -p "$iw/src/billing" "$iw/src/routes"; echo a > "$iw/src/billing/fee.ts"; git -C "$iw" add -A; git -C "$iw" commit -qm fee
  out=$("$self" tier "$fd" 2>&1); [ "$(head -1 <<< "$out")" = critical ] && has "no $p/.agents/critical-paths" \
    && ok "TR tier: a project without .agents/critical-paths keeps every check (critical)" || bad "TR no file: $out"
  mkdir -p "$p/.agents"; printf '# nothing critical here\n' > "$p/.agents/critical-paths"
  out=$("$self" tier "$fd" 2>&1); [ "$out" = standard ] && out=$("$self" reviewed "$fd" 1 "skip: tier standard" 2>&1) \
    && ok "TR tier: no critical path listed, no new screen: standard, and reviewed records skip: tier standard" || bad "TR standard: $out"
  printf '# money\nsrc/billing/*   # the fee rule\n\n' > "$p/.agents/critical-paths"
  out=$("$self" tier "$fd" 2>&1); [ "$(head -1 <<< "$out")" = critical ] && has "src/billing/fee.ts matches src/billing/*" \
    && ok "TR tier: a diff touching a glob of .agents/critical-paths is critical, naming the path and the glob" || bad "TR critical path: $out"
  out=$("$self" reviewed "$fd" 2 "skip: tier standard" 2>&1) && bad "TR a critical run must not skip its review as standard" \
    || { has "reviewed refused: this run is tier critical" && ! grep -q '^## Wave 2' "$(ledger_of "$fd")" && ok "TR reviewed refuses skip: tier standard on a critical run" || bad "TR reviewed: $out"; }
  printf 'src/other/*\n' > "$p/.agents/critical-paths"; echo s > "$iw/src/routes/agents.tsx"; echo t > "$iw/src/routes/agents.test.tsx"; git -C "$iw" add -A; git -C "$iw" commit -qm screen
  out=$("$self" tier "$fd" 2>&1); [ "$(head -1 <<< "$out")" = critical ] && has "src/routes/agents.tsx is a new screen or route" && ! has "agents.test.tsx" \
    && ok "TR tier: a new screen (an added file under routes/, tests aside) is critical" || bad "TR new screen: $out"
  # a standard run's set done records the skip for each earlier wave itself (forgotten by hand, it refused set done)
  p=$t/tier2; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.scratch/\n.worktrees/\n.agents/\n' > "$p/.git/info/exclude"
  git -C "$p" worktree add -q -b feature/feat "$p/.worktrees/int" main; mkdir -p "$p/.agents"; printf '# nothing critical here\n' > "$p/.agents/critical-paths"
  fd=$p/.scratch/feat; tk=$(ticket "$fd" 01); "$self" set "$tk" in-progress >/dev/null 2>&1; finish_ticket "$tk" "$p/.worktrees/int"
  printf '# Waves\n\n## Wave 1\n\n## Wave 2\n\n## Wave 3\n' > "$fd/WAVES.md"
  out=$("$self" set "$tk" done 2>&1) && [ "$(cut -f1,2 "$(ledger_of "$fd")")" = "$(printf '## Wave 1\tskip: tier standard\n## Wave 2\tskip: tier standard')" ] \
    && has "recorded skip: tier standard (a standard run): ## Wave 1,## Wave 2" \
    && ok "TR set done on a standard run records the skip for each earlier wave itself" || bad "TR auto skip: $out / $(cat "$(ledger_of "$fd")" 2>&1)"

  # ST. grind.sh static: one report for the run's repos, keys <repo>/-prefixed, the first report kept, each polish line
  # filed once (Q:static-checks#1); the tools are stubs answering from .stub/<tool>.json in the dir they scan
  local stubs=$t/stubs r; mkdir -p "$stubs"
  stub(){ printf '#!/bin/sh\ncat .stub/%s.json 2>/dev/null || echo '"'%s'"'\n' "$1" "$2" > "$stubs/$1"; chmod +x "$stubs/$1"; }
  stub deadcode null; stub knip '{"issues":[]}'; stub osv-scanner '{"results":[]}'
  p=$t/st; fd=$p/.scratch/feat; mkdir -p "$fd/issues"
  for r in api web; do git init -q -b main "$p/$r"; git -C "$p/$r" commit -q --allow-empty -m init; git -C "$p/$r" worktree add -q -b feature/feat "$p/.worktrees/$r/feat"
    printf '# %s\n\n**Status:** ready\n**Repo:** %s\n' "$r" "$r" > "$fd/issues/0$([ $r = api ] && echo 1 || echo 2)-$r.md"; done
  "$self" set "$fd/issues/01-api.md" in-progress >/dev/null 2>&1  # RUN: each repo's start tip, the diff base
  iw=$p/.worktrees/api/feat; mkdir -p "$iw/.stub"; printf 'module example.com/api\n' > "$iw/go.mod"; printf 'package main\n' > "$iw/main.go"
  printf '[{"Name":"main","Funcs":[{"Name":"newDead","Position":{"File":"main.go"}}]}]\n' > "$iw/.stub/deadcode.json"
  printf '{"results":[{"source":{"path":"%s/go.mod"},"packages":[{"package":{"name":"golang.org/x/net","version":"0.51.0","ecosystem":"Go"},"groups":[{"ids":["GO-2026-5023"],"aliases":["CVE-2026-46595"],"max_severity":"10.0"}]}]}]}\n' "$iw" > "$iw/.stub/osv-scanner.json"
  git -C "$iw" add -A; git -C "$iw" commit -qm api
  iw=$p/.worktrees/web/feat; mkdir -p "$iw/.stub" "$iw/src"; echo '{}' > "$iw/package.json"; echo 'export const x = 1;' > "$iw/src/a.ts"
  printf '{"issues":[{"file":"src/a.ts","exports":[{"name":"x"}]}]}\n' > "$iw/.stub/knip.json"; git -C "$iw" add -A; git -C "$iw" commit -qm web
  out=$(PATH=$stubs:$PATH "$self" static "$fd" 2>&1); x=$fd/evidence/static
  [ "$(grep -vE '^(#|- |$)' "$x/static.md")" = "$(printf '%s\n' 'bug vulnerability api/golang.org/x/net:GO-2026-5023 - Go golang.org/x/net@0.51.0 in go.mod, severity 10.0, ids GO-2026-5023 CVE-2026-46595' \
    'polish dead-code api/main.go:newDead - unreachable func (deadcode -test)' 'polish dead-code web/src/a.ts:x - unused export (knip)')" ] \
    && grep -qE '^- api: feature/feat at [0-9a-f]+, from [0-9a-f]+$' "$x/static.md" && cmp -s "$x/static.md" "$x/first.md" && has "1 bug, 2 polish (2 new in POLISH.md), 0 skip" \
    && grep -qF '. dead-code api/main.go:newDead - unreachable func (deadcode -test) (grind.sh static) (static:dead-code:api/main.go:newDead)' "$fd/POLISH.md" \
    && has "each bug line needs a fix ticket" && ok "ST static writes one report for both repos, keys prefixed by repo, first.md, each polish line in POLISH.md" || bad "ST static: $out / $(cat "$x/static.md" "$fd/POLISH.md" 2>&1)"
  iw=$p/.worktrees/api/feat; echo null > "$iw/.stub/deadcode.json"; git -C "$iw" commit -qam "drop newDead"
  y=$(cat "$x/first.md"); w=$(cat "$fd/POLISH.md"); out=$(PATH=$stubs:$PATH "$self" static "$fd" 2>&1)
  ! grep -q newDead "$x/static.md" && grep -q 'web/src/a.ts:x' "$x/static.md" && [ "$(cat "$x/first.md")" = "$y" ] && [ "$(cat "$fd/POLISH.md")" = "$w" ] && has "1 polish (0 new in POLISH.md)" \
    && ok "ST a later scan rewrites static.md only: first.md stays, POLISH.md gets nothing twice" || bad "ST rerun: $out / $(cat "$x/static.md")"

  # SY. a base move is grind.sh sync, not a ticket: the base moved 5 times in a week, each a sync ticket per feature
  # with its implementer, recheck and review (Q:replay-20261220#4)
  if command -v go >/dev/null; then
  local o=$t/sy-origin.git up=$t/sy-up head; git init -q --bare -b main "$o"
  p=$t/sy; git init -q -b main "$p"; printf '.scratch/\n.worktrees/\n' > "$p/.git/info/exclude"; mkdir -p "$p/calc"
  printf 'module sy\n\ngo 1.21\n' > "$p/go.mod"; printf 'package calc\n\nfunc Add(a, b int) int { return a + b }\n' > "$p/calc/calc.go"
  printf 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal("add")\n\t}\n}\n' > "$p/calc/calc_test.go"
  echo a > "$p/a.txt"; seq 7 > "$p/notes.txt"; git -C "$p" add -A; git -C "$p" commit -qm init; git -C "$p" remote add origin "$o"; git -C "$p" push -q origin main
  iw=$p/.worktrees/int; git -C "$p" worktree add -q -b feature/feat "$iw" main; fd=$p/.scratch/feat; ticket "$fd" 01 >/dev/null
  echo feat > "$iw/a.txt"; sed -i '' 's/^1$/one/' "$iw/notes.txt"; git -C "$iw" commit -qam feature
  git clone -q "$o" "$up"; upc(){ (cd "$up" && bash -c "$1" && git add -A && git commit -qm "$2" && git push -q origin main); }
  upc 'printf "package calc\n\n// Add sums.\nfunc Add(a, b int) int { return a + b }\n" > calc/calc.go' "doc Add"
  out=$("$self" sync "$fd" 2>&1) && bad "SY sync with no base recorded must refuse" \
    || { has "no base recorded for sy; give --base <branch>" && ok "SY sync refuses without a base, asking for --base once" || bad "SY no base: $out"; }
  out=$("$self" sync "$fd" --base main 2>&1); has "sy: merged origin/main into feature/feat" && has "tests: go test -count=1 ./calc pass" && has "doc Add" \
    && [ "$(git -C "$iw" rev-list --parents -1 HEAD | wc -w | tr -d ' ')" = 3 ] && grep -qx 'exit=0' "$fd"/evidence/sync/*-sy.log \
    && ok "SY a clean base merge is committed with no ticket, the Go packages it touched tested, its commits listed" || bad "SY clean: $out"
  out=$("$self" sync "$fd" 2>&1) && bad "SY a second sync the same day must refuse" \
    || { has "sync refused: the last sync was 0 h ago" && has "--force" && ok "SY a second sync within 24 h refuses without --force" || bad "SY 24 h: $out"; }
  upc 'echo base > a.txt' "base a"; head=$(git -C "$iw" rev-parse HEAD)
  out=$("$self" sync "$fd" --force "selftest conflict" 2>&1) && bad "SY a conflicting base merge must refuse" \
    || { has "conflict in a.txt" && has "open a sync ticket: grind.sh new $fd sync-main" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] \
      && ! git -C "$iw" rev-parse -q --verify MERGE_HEAD >/dev/null && ok "SY a conflict aborts the merge and asks for a sync ticket" || bad "SY conflict: $out"; }
  upc 'echo feat > a.txt; printf "package calc\n\nfunc Add(a, b int) int { return a - b }\n" > calc/calc.go' "break Add"
  out=$("$self" sync "$fd" --force "selftest red" 2>&1) && bad "SY a base merge with a red test must refuse" \
    || { has "targeted tests red after merging origin/main" && has "merge undone" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] \
      && ok "SY a red targeted test undoes the merge and asks for a sync ticket" || bad "SY red: $out"; }
  gates "$fd" "skip: selftest" static review coverage verify fixwave; "$self" gate "$fd" suite "skip: selftest" >/dev/null 2>&1
  [ "$(cut -f2 "$(ledger_dir "$fd")/SUITE_BASE" 2>/dev/null)" = "$(git -C "$p" merge-base refs/remotes/origin/main feature/feat)" ] \
    && ok "SY gate suite records the base commit it ran on" || bad "SY suite base: $(cat "$(ledger_dir "$fd")/SUITE_BASE" 2>&1)"
  upc 'echo x > other.txt; printf "package calc\n\nfunc Add(a, b int) int { return a + b }\n" > calc/calc.go' "fix Add, other"
  out=$("$self" sync "$fd" --force "selftest after suite" 2>&1) && has "gate suite stands" && "$self" gate "$fd" | grep -q '^next due: deploy' \
    && ok "SY after gate suite, a base change to files the feature did not change keeps suite" || bad "SY suite stands: $out"
  upc 'sed -i "" "s/^7\$/seven/" notes.txt' "base notes"
  out=$("$self" sync "$fd" --force "selftest overlap" 2>&1) && has "suite must rerun: the base changed notes.txt" && "$self" gate "$fd" | grep -q '^next due: suite' \
    && ok "SY after gate suite, a base change to a file the feature changed clears suite" || bad "SY suite overlap: $out"
  else ok "SY skipped: no go on this host"; fi

  # SU. the final suites through one runner: hand-built ones wrote a wrong exit=, ran beside rechecks (8 h of host-load
  # reds) and crawled 5 h unwatched (Q:replay-20261220#6); budgets per step, over budget a POLISH item
  p=$t/su; git init -q -b main "$p"; git -C "$p" commit -q --allow-empty -m init; printf '.scratch/\n.worktrees/\n.agents/\n' > "$p/.git/info/exclude"
  iw=$p/.worktrees/int; git -C "$p" worktree add -q -b feature/feat "$iw" main; fd=$p/.scratch/feat; tk=$(ticket "$fd" 01)
  mkdir -p "$p/.agents" "$fd/evidence/01"; printf '# repo step minutes\nsu hold 0.01\nsu red 30\n' > "$p/.agents/suite-budgets"; echo true > "$fd/evidence/01/tests.sh"
  mkdir -p "$p/.scratch/.wave-review"; printf 'su hold\t1\n' > "$p/.scratch/.wave-review/SUITE_TIMES"
  out=$("$self" suite "$fd" 'hold' 2>&1) && bad "SU a step without its command must refuse" || { has "is no <name>=<cmd>" && ok "SU suite refuses a step that is no <name>=<cmd>" || bad "SU usage: $out"; }
  out=$(GRIND_SUITE_POLL=0.2 GRIND_NOTIFY=$t/notify-ok.mjs SENT=$t/su-sent.txt "$self" suite "$fd" 'hold=sleep 4; pwd > where.txt; echo "$SUITE_JOBS $(ps -o nice= -p $$)" > jobs.txt' 'red=exit 3' 2>&1)
  has "started suite (pid" && has "waitfor.sh --log $fd/evidence/suite/suite.log --until '^SUITE DONE'" || bad "SU start: $out"
  WAITFOR_INTERVAL=0.2 "$(dirname "$self")/../../bin/waitfor.sh" --log "$fd/evidence/suite/suite.log" --until '^== hold start' --timeout 20 >/dev/null
  local rc; rc=$("$self" recheck "$tk" "$iw" 2>&1) && bad "SU recheck while the suite runs must refuse" || { grep -qF "recheck refused: suite feat hold is running" <<< "$rc" || bad "SU hold: $rc"; }
  local s2; s2=$("$self" suite "$fd" 'x=true' 2>&1) && bad "SU a second suite must refuse"
  WAITFOR_INTERVAL=0.2 "$(dirname "$self")/../../bin/waitfor.sh" --log "$fd/evidence/suite/suite.log" --until '^SUITE DONE' --timeout 60 >/dev/null; out=$(cat "$fd/evidence/suite/suite.log")
  has "feat suite: hold overran" && grep -q 'hold overran' "$t/su-sent.txt" 2>/dev/null && grep -qF "recheck refused: suite feat hold is running" <<< "$rc" && grep -qF "is still running" <<< "$s2" \
    && ok "SU a step past twice its last green time pings the user once; recheck and another suite wait for the runner" || bad "SU overrun: $out / $rc / $s2"
  has "hold exit=0 took 0.1 min, over its budget of 0.01 min: POLISH 1" && grep -q '^1\. test budget: su hold took 0.1 min, budget 0.01; cut or merge tests' "$fd/POLISH.md" \
    && has "red exit=3 took 0.0 min (budget 30 min)" && has "red has no green run to time it by yet" && has "SUITE DONE: 1 pass, 1 fail (red)" && has "su feature/feat" \
    && [ "$(cat "$iw/where.txt")" = "$iw" ] && grep -qE '^[1-9][0-9]* +10$' "$iw/jobs.txt" && [ -f "$fd/evidence/suite/red.log" ] && grep -qE '^su hold.[4-5]$' "$p/.scratch/.wave-review/SUITE_TIMES" && ! grep -q '^su red' "$p/.scratch/.wave-review/SUITE_TIMES" \
    && ok "SU steps run in order in the integration worktree, at nice 10 with SUITE_JOBS, each logged with its exit and minutes against its budget, over budget a POLISH item, the green times kept" || bad "SU run: $out"
  out=$("$self" recheck "$tk" "$iw" 2>&1) && ok "SU once the suite ends, recheck runs" || bad "SU after: $out"
  out=$("$self" budgets "$p" 2>&1) && has "su hold 0.01" && has "# measured: su hold median 0.1 min over 1 green run (feat), budget 0.01 kept" && ! grep -qE "^su (hold|red) [0-9]+ " <<< "$out" \
    && ok "SU budgets keeps the file's lines and reports a measured step beside its budget, a red step measuring nothing" || bad "SU budgets: $out"

  # C. only grind.sh merge writes an integration branch: a test fix the orchestrator committed there itself (a 12-ticket
  # round) stops merge, recheck, gate and finish, naming it; merges, .scratch/ records and the base's commits a
  # fast-forward brings in once the feature merged into its base do not
  p=$t/pc; git init -q -b main "$p"; echo a > "$p/a.txt"; git -C "$p" add -A; git -C "$p" commit -qm init; printf '.worktrees/\n' > "$p/.git/info/exclude"
  iw=$p/.worktrees/int; git -C "$p" worktree add -q -b feature/feat "$iw" main; fd=$iw/.scratch/feat
  tk=$(ticket "$fd" 01); sed -i '' 's/in-progress/ready/' "$tk"; git -C "$iw" add -A; git -C "$iw" commit -qm tickets
  "$self" set "$tk" in-progress >/dev/null 2>&1
  grep -qx "$(printf 'tip\t%s\t%s' "$(git -C "$iw" rev-parse HEAD)" "$p")" "$(run_of "$fd")" && ok "C the run's first set in-progress records each integration tip in RUN" || bad "C RUN tip: $(cat "$(run_of "$fd")")"
  ticket_wt "$p" "$p/.worktrees/feat-01-x" feature/feat; out=$("$self" merge "$tk" 2>&1)
  git -C "$iw" add -A; git -C "$iw" commit -qm "01 in-progress"  # the run's own records, on the branch holding the feature dir
  gates "$fd" "skip: selftest" static review coverage verify fixwave suite deploy journeys replay
  out=$out,$("$self" gate "$fd" 2>&1)
  [[ $out == *"all 9 gates recorded"* ]] && ok "C grind.sh merge's merges and a .scratch/-only commit pass the gates" || bad "C clean: $out"
  echo fix > "$iw/a.txt"; git -C "$iw" commit -qam "fix the test by hand"; local pc; pc=$(git -C "$iw" rev-parse --short HEAD)
  tk=$(ticket "$fd" 02); ticket_wt "$p" "$p/.worktrees/feat-02-y" feature/feat; head=$(git -C "$iw" rev-parse HEAD)  # cut after it: no excuse
  out=$("$self" merge "$tk" 2>&1) && bad "C merge over a plain commit on the integration branch must fail" \
    || { has "merge refused: a commit made outside grind.sh merge sits on an integration branch since the run started: feature/feat in pc" && has "$pc fix the test by hand" \
      && has "grind.sh wave" && [ "$(git -C "$iw" rev-parse HEAD)" = "$head" ] \
      && printf 'grind.sh merge 02: %s\n' "$(tail -1 "$(events_of "$fd")" | cut -f5)" | grep -qE 'grind\.sh \S+[^:]*: .*outside grind\.sh merge' \
      && ok "C merge refuses a plain commit on the integration branch, naming it, and the Event log line fits the class Signature" || bad "C merge: $out"; }
  miss=""
  "$self" recheck "$fd/issues/01-x.md" "$iw" true >/dev/null 2>&1 && miss="$miss recheck"
  out=$("$self" gate "$fd" replay "skip: again" 2>&1) && miss="$miss gate"; has "gate replay refused: a commit made outside grind.sh merge" || miss="$miss gate-message"
  out=$("$self" finish "$fd" 2>&1) && miss="$miss finish"; has "finish refused: a commit made outside grind.sh merge" && [ -d "$iw" ] || miss="$miss finish-message"
  [ -z "$miss" ] && ok "C recheck, gate and finish refuse it too, finish keeping the worktree" || bad "C refusals:$miss $out"
  git -C "$iw" reset -q --hard HEAD^; out=$("$self" merge "$tk" 2>&1) && ok "C the commit taken off, merge runs" || bad "C reset: $out"
  echo h > "$p/h.txt"; git -C "$p" add -A; git -C "$p" commit -qm hotfix; git -C "$p" merge -q --no-ff -m "Merge feature/feat" feature/feat
  git -C "$iw" merge -q --ff-only main; out=$("$self" gate "$fd" replay "skip: selftest" 2>&1) \
    && ok "C a fast-forward onto the base after the feature merged into it: the base's own commits pass" || bad "C base: $out"

  # CK. in a multi-repo home a check's glob names the repo, as in .agents/critical-paths
  local ch=$t/ck; git init -q -b main "$ch/api"; echo a > "$ch/api/x.go"; git -C "$ch/api" add -A; git -C "$ch/api" commit -qm base
  echo b > "$ch/api/x.go"; git -C "$ch/api" commit -qam tip; mkdir -p "$ch/.agents"; echo 'go test ./x' > "$ch/tests.sh"
  printf 'api/*.go go vet ./...\nweb/*.ts pnpm lint\n*.go gofmt -l .\n' > "$ch/.agents/checks"
  out=$(home_of(){ echo "$ch"; }; ticket_range(){ printf '%s\t%s\t%s\t\n' "$ch/api" HEAD~1 HEAD; }; checks_refusal "$ch/x.md" "$ch/tests.sh" 2>&1) && bad "CK multi-repo: must refuse" \
    || { has "api/x.go matches api/*.go" && has "api/x.go matches *.go" && grep -qx 'go vet ./...' <<< "$out" && ! has "pnpm lint" \
      && ok "CK in a multi-repo home the ticket's paths carry its repo's name for the .agents/checks globs" || bad "CK multi-repo: $out"; }
  rm -rf "$t"
  # related_cmd: a vitest repo's recheck also runs the tests importing the ticket's changed src files (not tests, not css)
  local rr="$t/related-repo" rc; mkdir -p "$rr/src/routes" && git -C "$rr" init -q && echo '{"devDependencies":{"vitest":"1"}}' > "$rr/package.json"
  echo a > "$rr/src/routes/a.tsx"; echo a > "$rr/src/a.css"; git -C "$rr" add -A; git -C "$rr" commit -qm base
  echo b > "$rr/src/routes/a.tsx"; echo b > "$rr/src/a.css"; echo b > "$rr/src/a.test.ts"; git -C "$rr" commit -qam tip
  rc=$(ticket_range(){ printf '%s\t%s\t%s\t\n' "$rr" HEAD~1 HEAD; }; related_cmd x)
  [ "$rc" = "pnpm vitest related --run --passWithNoTests src/routes/a.tsx" ] && ok "related_cmd names the changed src file only" || bad "related_cmd: $rc"
  [ "$fails" = 0 ] && echo "selftest ok" || { echo "selftest: $fails failed"; return 1; }
}

# The final suites ran from hand-built runners: one wrote a wrong exit=, rechecks ran beside them and the host load
# turned two rounds (8 h) into nothing, and an admin e2e crawled for 5 h with nobody told (Q:replay-20261220#6).
# suite runs <name>=<cmd> steps one after another, detached; <name> is <repo>:<step> (<step> alone in a single-repo
# project) and the command runs in that repo's integration worktree. Each step logs to evidence/suite/<name>.log and
# gets a line in evidence/suite/suite.log (exit, minutes against <project>/.agents/suite-budgets, "<repo> <step>
# <minutes>" per line), which starts with the tips and ends "SUITE DONE: <n> pass, <n> fail (<names>)". A step
# running past twice its last green time (SUITE_TIMES beside the ledgers) pings the user once; one over its budget
# goes to POLISH.md as a test-budget item. While it runs, SUITE.lock beside the ledgers holds every recheck and suite.
suite_lock(){ local d; d=$(dirname "$(ledger_dir "$1")"); mkdir -p "$d"; echo "$d/SUITE.lock"; }
# "<feature>\t<step>\t<pid>\t<summary log>" of a suite running in this project, or nothing (a dead runner's lock goes).
suite_running(){ local l pid feat step log; l=$(suite_lock "$1"); [ -f "$l" ] || return 0
  IFS=$'\t' read -r pid feat step log < "$l" || true
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then printf '%s\t%s\t%s\t%s\n' "$feat" "$step" "$pid" "$log"; else rm -f "$l"; fi; }
SUITE_USE='usage: grind.sh suite <feature-dir> <name>=<cmd>... (<name>: <repo>:<step>, or <step> in a single-repo project)'
cmd_suite(){
  local fd=${1:-} s name repo step cmd proj feat br iw guard g sdir run; shift 2>/dev/null || true
  [ -d "$fd" ] && [ $# -ge 1 ] || { echo "$SUITE_USE" >&2; return 1; }
  fd=$(cd "$fd" && pwd -P); feat=$(basename "$fd"); proj=$(home_of "$fd"); sdir=$fd/evidence/suite
  guard=${GRIND_TEST_GUARD:-$HOME/.agents/hooks/test_guard.ts}
  local names=() dirs=() cmds=() keys=()
  for s in "$@"; do name=${s%%=*}; cmd=${s#*=}
    [[ $s == *=* && $name =~ ^([A-Za-z0-9._-]+:)?[A-Za-z0-9._-]+$ && -n $cmd ]] || { echo "suite refused: '$s' is no <name>=<cmd>" >&2; echo "$SUITE_USE" >&2; return 1; }
    step=${name#*:}; repo=""; [ "$step" = "$name" ] || repo=${name%%:*}
    if single_repo "$proj" "$fd"; then [ -z "$repo" ] || [ "$repo" = "$(basename "$proj")" ] || { echo "suite refused: $proj is a single-repo project, not $repo" >&2; return 1; }; repo=$proj
    else [ -n "$repo" ] || { echo "suite refused: name the repo of '$name' (<repo>:<step>=<cmd>), a multi-repo project" >&2; return 1; }; repo=$proj/$repo; fi
    br=$(integration_branch "$repo" "$feat" 2>/dev/null) && iw=$(integration_worktree "$repo" "$br") && [ -n "$iw" ] \
      || { echo "suite refused: $repo has no checked-out integration branch of $feat" >&2; return 1; }
    [ ! -f "$guard" ] || g=$(node "$guard" --check "$cmd") || { echo "suite refused: ${g:-the test guard refused $cmd}" >&2; return 1; }
    names+=("$name"); dirs+=("$iw"); cmds+=("$cmd"); keys+=("$(basename "$repo") $step"); done
  if [ -z "${GRIND_SUITE_FG:-}" ]; then
    run=$(suite_running "$fd")
    [ -z "$run" ] || { echo "suite refused: suite $(cut -f1,2 <<< "$run" | tr '\t' ' ') is still running (pid $(cut -f3 <<< "$run"))" >&2; return 1; }
    mkdir -p "$sdir"; : > "$sdir/suite.log"
    # an overnight suite stalled 3.5 h while the laptop slept (retro 2026-12-22): hold the Mac awake while it runs
    local awake=(); ! command -v caffeinate >/dev/null 2>&1 || awake=(caffeinate -i -s)
    GRIND_SUITE_FG=1 nohup "${awake[@]}" "$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")" suite "$fd" "$@" > "$sdir/suite.out" 2>&1 < /dev/null &
    printf '%s\t%s\t%s\t%s\n' "$!" "$feat" "${names[0]}" "$sdir/suite.log" > "$(suite_lock "$fd")"
    echo "started suite (pid $!): ${names[*]}; rechecks wait for it; wait with: waitfor.sh --log $sdir/suite.log --until '^SUITE DONE' --timeout <s>"
    return 0; fi
  local i sum=$sdir/suite.log times budgets lock last dl start pid code el warned dur mins b line pl pass=0 failed="" log
  times=$(dirname "$(ledger_dir "$fd")")/SUITE_TIMES; budgets=$proj/.agents/suite-budgets; lock=$(suite_lock "$fd")
  # The suite shares the laptop with the user and the other agents: each step runs at nice 10 and gets SUITE_JOBS, half
  # the cores, for the commands to cap their workers with (HARNESS_JOBS=$SUITE_JOBS, --workers=$SUITE_JOBS); a harness at
  # 8 processes held the database at 450% CPU and the host at load 23 (the user, 2026-12-21: run it moderately, never take the whole host).
  local jobs; jobs=${GRIND_SUITE_JOBS:-$(( ($(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 2) + 1) / 2 ))}
  { echo "# suite $(date -u +%Y-%m-%dT%H:%MZ), SUITE_JOBS=$jobs, nice ${GRIND_SUITE_NICE:-10}, tips:"; cmd_tips "$fd" 2>&1 || true; } > "$sum"
  for i in "${!names[@]}"; do name=${names[$i]}; log=$sdir/${name//:/.}.log
    printf '%s\t%s\t%s\t%s\n' "$$" "$feat" "$name" "$sum" > "$lock"
    last=$(awk -F'\t' -v k="${keys[$i]}" '$1 == k {s = $2} END {print s + 0}' "$times" 2>/dev/null || true); last=${last:-0}; dl=$((last * 2))
    echo "== $name start $(date +%H:%M:%S): ${cmds[$i]}" >> "$sum"
    [ "$dl" -gt 0 ] || echo "   $name has no green run to time it by yet: no deadline this run" >> "$sum"
    start=$(date +%s); (cd "${dirs[$i]}" && SUITE_JOBS=$jobs exec nice -n "${GRIND_SUITE_NICE:-10}" bash -c "${cmds[$i]}") > "$log" 2>&1 < /dev/null & pid=$!; warned=0
    while kill -0 "$pid" 2>/dev/null; do sleep "${GRIND_SUITE_POLL:-15}"; el=$(( $(date +%s) - start ))
      if [ "$dl" -gt 0 ] && [ "$el" -gt "$dl" ] && [ "$warned" = 0 ]; then warned=1
        line="$feat suite: $name overran, $((el / 60)) min against $((last / 60)) min on its last green run; it may be stuck or the host overloaded (grind.sh live $fd)"
        echo "   $line" >> "$sum"; printf '%s\n' "$line" | node "$NOTIFY" say grind >/dev/null 2>&1 || true; fi; done
    code=0; wait "$pid" || code=$?; dur=$(( $(date +%s) - start )); mins=$(awk -v d="$dur" 'BEGIN {printf "%.1f", d / 60}')
    b=$(awk -v r="${keys[$i]% *}" -v s="${keys[$i]#* }" '$1 == r && $2 == s {print $3}' "$budgets" 2>/dev/null || true)
    line="$name exit=$code took $mins min"
    if [ -z "$b" ]; then line="$line (no budget in $budgets)"
    elif awk -v d="$dur" -v b="$b" 'BEGIN {exit !(d > b * 60)}'; then
      pl=$(node "$(dirname "$0")/findings.ts" note "$fd" "(suite $(date -u +%Y-%m-%dT%H:%MZ) ${keys[$i]})" "test budget: ${keys[$i]} took $mins min, budget $b; cut or merge tests" 2>&1) || pl="POLISH.md not written: $pl"
      line="$line, over its budget of $b min: $pl"
    else line="$line (budget $b min)"; fi
    echo "$line" >> "$sum"
    if [ "$code" = 0 ]; then pass=$((pass + 1))
      { awk -F'\t' -v k="${keys[$i]}" '$1 != k' "$times" 2>/dev/null || true; printf '%s\t%s\n' "${keys[$i]}" "$dur"; } > "$times.tmp" && mv "$times.tmp" "$times"
    else failed="$failed $name"; fi
  done
  rm -f "$lock"
  echo "SUITE DONE: $pass pass, $(wc -w <<< "$failed" | tr -d ' ') fail${failed:+ (${failed# })}" >> "$sum"
  [ -z "$failed" ]; }

# suite-budgets proposed from the suite times already measured (budgets.ts), so warmup and rescout write measured
# budgets instead of guessed ones.
cmd_budgets(){ [ $# = 1 ] && [ -d "$1" ] || { echo "usage: grind.sh budgets <project-dir>" >&2; return 1; }
  node "$(dirname "$0")/budgets.ts" "$1"; }

# A review report's findings filed by machine: bugs into their tickets' fix rounds, polish into POLISH.md (findings.ts).
cmd_findings(){
  [ $# = 2 ] && [ -d "$1" ] && [ -f "$2" ] || { echo "usage: grind.sh findings <feature-dir> <report>" >&2; return 1; }
  node "$(dirname "$0")/findings.ts" "$1" "$2"; }

# metrics reads the records where ledger_dir keeps them, so a run's old in-worktree ones are merged in first.
# shortcut: --all <project> merges nothing, its feature dirs merge with their next state command.
cmd_metrics(){ local a; for a in "$@"; do [ ! -d "$a" ] || ! is_feature "$a" || ledger_dir "$a" >/dev/null; done
  node "$(dirname "$0")/metrics.ts" "$@"; }
usage(){ echo "usage: grind.sh {selftest|status <dir>|reread <dir>|metrics <dir>...|metrics --all <project>|live <dir>|finish <dir> [branch]|frontier <dir>|init <dir>|new <dir> <slug>|reviewed <dir> <heading> <report|skip: why>|set <ticket-file> <status>|tick <ticket-file> <n> <proof>|tick <ticket-file> --from-evidence|recheck [--fresh] <ticket-file> <dir> [<cmd>...]|recheck --bg <log> <dir> <ticket-file>...|evidence <dir> <dest> <file>...|findings <dir> <report>|gate <dir> [<gate> <artifact|skip: why>]|repos <dir>|check <dir>|wave <dir> <NN>...|merge <ticket-file>|tips <dir>|ask <dir> <n>...|pace <dir> <pace>|plan <dir> <NN>...|stale <ticket-file>|tier <dir>|sync <dir> [--base <branch>] [--force <reason>] [<repo>...]|suite <dir> <name>=<cmd>...|budgets <project>|static <dir>}"; }

# Read-only commands run as they are; any other cmd_<name> is a state command and goes through `logged`, so a command
# added later is logged unless someone puts it here (the selftest checks the usage line against both).
READ_ONLY=(selftest status frontier metrics repos check live tips stale tier budgets)
c=${1:-}; [ $# = 0 ] || shift
if [[ " ${READ_ONLY[*]} " == *" $c "* ]] || { [ "$c" = gate ] && [ $# -le 1 ]; }; then  # gate <dir> alone only prints
  case $c in status) for a in "$@"; do [ "$a" = --json ] || pack_notice "$a"; done ;; frontier) pack_notice "${1:-}" refuse || exit 1 ;; esac
  "cmd_$c" "$@"
elif [ -n "$c" ] && declare -F "cmd_$c" >/dev/null; then
  [ "$c" != set ] || [ ! -f "${1:-}" ] || [ "${2:-}" = in-progress ] || pack_notice "$(feature_of "$1")"
  logged "$c" "$@"
else usage; exit 1; fi
