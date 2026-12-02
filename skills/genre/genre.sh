#!/usr/bin/env bash
# Usage log and index for the genre skill's playbooks. Bash 3.2 compatible.
#
#   genre.sh show <name>  log the use, then print the playbook; the only way to load one, so every use is counted
#   genre.sh report       every playbook with use count and last-used date, sorted by count
#   genre.sh list         playbook names
#   genre.sh selftest     exercise the commands against a temp log
#
# Log line: ISO-date<TAB>name<TAB>$PWD<TAB>agent<TAB>session id ('-' when the tool exposes none).
# The agent comes from the tool's own env (PI_CODING_AGENT, CLAUDECODE, CURSOR_AGENT), else $AGENT, else 'unknown'.
# Env: PLAYBOOK_LOG (default ~/.agents/playbook-usage.tsv).
# The log path and env name predate the rename from `playbook`; they stay so existing usage data keeps counting.
set -eu

dir=$(cd "$(dirname "$0")" && pwd)
self="$dir/$(basename "$0")"
pbdir="$dir/playbooks"
log="${PLAYBOOK_LOG:-$HOME/.agents/playbook-usage.tsv}"

list() {
	for f in "$pbdir"/*.md; do
		b=${f##*/}
		echo "${b%.md}"
	done
}

agent() {
	if [ -n "${PI_CODING_AGENT:-}" ]; then echo pi
	elif [ -n "${CLAUDECODE:-}" ]; then echo claude-code
	elif [ -n "${CURSOR_AGENT:-}" ]; then echo cursor
	else echo "${AGENT:-unknown}"; fi
}

show() {
	name="${1:-}"
	if [ -z "$name" ] || ! list | grep -qx -- "$name"; then
		echo "unknown playbook: '$name'. Known:" >&2
		list >&2
		exit 2
	fi
	mkdir -p "$(dirname "$log")"
	printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" "$PWD" "$(agent)" "${PI_SESSION_ID:--}" >>"$log"
	cat "$pbdir/$name.md"
}

report() {
	printf 'COUNT\tLAST_USED\tPLAYBOOK\n'
	list | awk -F'\t' -v logf="$log" '
		BEGIN {
			while ((getline line < logf) > 0) {
				n = split(line, f, "\t")
				if (n < 2) continue
				c[f[2]]++
				if (f[1] > last[f[2]]) last[f[2]] = f[1]
			}
		}
		{ printf "%d\t%s\t%s\n", c[$0] + 0, ($0 in last) ? substr(last[$0], 1, 10) : "-", $0 }
	' | sort -t "$(printf '\t')" -k1,1nr -k3,3
}

fail() {
	echo "selftest FAIL: $*" >&2
	exit 1
}

selftest() {
	tmp=$(mktemp -d)
	trap 'rm -rf "$tmp"' EXIT
	t="$tmp/usage.tsv"
	total=$(list | wc -l | tr -d ' ')
	[ "$total" -gt 0 ] || fail "no playbooks found in $pbdir"

	clean="env -u PI_CODING_AGENT -u CLAUDECODE -u CURSOR_AGENT -u PI_SESSION_ID -u AGENT PLAYBOOK_LOG=$t"
	$clean AGENT=selftest "$self" show bug-fix | grep -q '^# Bug fix' || fail "show must print the playbook"
	$clean PI_CODING_AGENT=true PI_SESSION_ID=s1 AGENT=claude-code "$self" show bug-fix >/dev/null
	$clean "$self" show feature >/dev/null
	if $clean "$self" show no-such-playbook 2>/dev/null; then fail "unknown name accepted"; fi
	if $clean "$self" show 2>/dev/null; then fail "empty name accepted"; fi

	[ "$(wc -l <"$t" | tr -d ' ')" = 3 ] || fail "expected 3 log lines"
	awk -F'\t' 'NF != 5 { exit 1 }' "$t" || fail "log line without 5 tab fields"
	awk -F'\t' '$1 !~ /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$/ { exit 1 }' "$t" || fail "bad ISO date"
	head -1 "$t" | cut -f4,5 | grep -qx "selftest	-" || fail "AGENT fallback or session placeholder not recorded"
	sed -n 2p "$t" | cut -f4,5 | grep -qx "pi	s1" || fail "tool env must win over a hand-typed AGENT"
	sed -n 3p "$t" | cut -f4 | grep -qx unknown || fail "agent default not 'unknown'"
	head -1 "$t" | cut -f3 | grep -qx "$PWD" || fail "PWD not recorded"

	out=$(PLAYBOOK_LOG="$t" "$self" report)
	echo "$out" | sed -n 2p | grep -q "^2	[0-9-]*	bug-fix$" || fail "bug-fix should lead with count 2"
	echo "$out" | sed -n 3p | grep -q "^1	[0-9-]*	feature$" || fail "feature should be second with count 1"
	[ "$(echo "$out" | sed 1d | wc -l | tr -d ' ')" = "$total" ] || fail "report must list all $total playbooks"
	echo "$out" | grep -q "^0	-	figure-it-out$" || fail "zero-use playbook missing"
	[ "$(PLAYBOOK_LOG="$tmp/missing.tsv" "$self" report | sed 1d | grep -c '^0	-	')" = "$total" ] \
		|| fail "report with no log should list every playbook at zero"

	echo "selftest ok: $total playbooks, show/report/list behave"
}

case "${1:-}" in
show) shift; show "$@" ;;
report) report ;;
list) list ;;
selftest) selftest ;;
*) sed -n '2,/^set -eu/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2 ;;
esac
