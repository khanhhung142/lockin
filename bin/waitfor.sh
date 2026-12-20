#!/usr/bin/env bash
# Wait for a condition instead of a blind `sleep N`: returns as soon as it holds (retro 2026-12-07: an implementer
# slept 1700 s after its test had already failed).
# usage: waitfor.sh (--pid <pid> | --log <file> --until <regex> | --port <n> | --load-below <n>)... [--log <file>] --timeout <s>
#   --pid <pid>      done when the process has exited
#   --log <file>     with --until: done when the extended regex matches a line; always: its tail is printed at the end
#   --port <n>       done when 127.0.0.1:<n> accepts a connection
#   --load-below <n> done when the host's 1-minute load average is under n (before a FULL=1 suite, test-guard names it)
#   --timeout <s>    required; exit 124 when nothing held by then
# Several conditions: done when the first one holds. Polls every 5 s (WAITFOR_INTERVAL overrides, for tests).
# Exit 0 on the condition, 124 on timeout, 2 on bad usage. Prints what held, the elapsed seconds and the log tail.
# example: go test ./internal/x/... > /tmp/t.log 2>&1 & ~/.agents/bin/waitfor.sh --pid $! --log /tmp/t.log --timeout 1800
# go test's end lines are "FAIL<TAB>pkg", "ok  <TAB>pkg" or a bare "FAIL": match them with '^(FAIL|ok)([[:space:]]|$)',
# never '^(FAIL|ok) ' (a trailing space matched nothing and kept two agents waiting 21 min, 2026-12-17); prefer --pid.
set -uo pipefail

usage(){ sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

selftest(){
  local me=$0 t out rc port
  t=$(mktemp -d); export WAITFOR_INTERVAL=0.2
  sleep 1 & out=$("$me" --pid $! --timeout 10); rc=$?
  [ $rc = 0 ] && [[ $out == *"pid "*" exited after "* ]] || { echo "FAIL pid: rc=$rc $out"; return 1; }
  (sleep 0.5; echo "--- FAIL: TestX"; printf 'FAIL\tx\t0.1s\nFAIL\n') > "$t/l" &
  out=$("$me" --log "$t/l" --until '^(FAIL|ok)([[:space:]]|$)' --timeout 10); rc=$?
  [ $rc = 0 ] && [[ $out == *"matched"* && $out == *"--- FAIL: TestX"* ]] || { echo "FAIL log: rc=$rc $out"; return 1; }
  echo "still running" > "$t/slow"
  out=$("$me" --log "$t/slow" --until DONE --timeout 1); rc=$?
  [ $rc = 124 ] && [[ $out == *"timeout after"* && $out == *"still running"* ]] || { echo "FAIL timeout: rc=$rc $out"; return 1; }
  port=$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')
  node -e "setTimeout(() => { const s = require('net').createServer().listen($port, '127.0.0.1'); setTimeout(() => s.close(), 3000); }, 500)" &
  out=$("$me" --port "$port" --timeout 10); rc=$?
  [ $rc = 0 ] && [[ $out == *"port $port answers"* ]] || { echo "FAIL port: rc=$rc $out"; return 1; }
  sleep 30 & local long=$!
  out=$("$me" --pid $long --timeout 1); rc=$?; kill $long; wait $long 2>/dev/null
  [ $rc = 124 ] || { echo "FAIL pid timeout: rc=$rc"; return 1; }
  "$me" --pid 1 2>/dev/null; rc=$?
  [ $rc = 2 ] || { echo "FAIL missing --timeout: rc=$rc"; return 1; }
  "$me" --log "$t/l" --until "^FAIL " --timeout 5 2>/dev/null; rc=$?
  [ $rc = 2 ] || { echo "FAIL trailing space: rc=$rc"; return 1; }
  "$me" --log "$t/l" --timeout 5 2>/dev/null; rc=$?
  [ $rc = 2 ] || { echo "FAIL no condition: rc=$rc"; return 1; }
  "$me" --load-below 1000000 --timeout 5 >/dev/null; rc=$?
  [ $rc = 0 ] || { echo "FAIL load-below: rc=$rc"; return 1; }
  "$me" --load-below 0 --timeout 1 >/dev/null; rc=$?
  [ $rc = 124 ] || { echo "FAIL load-below timeout: rc=$rc"; return 1; }
  rm -rf "$t"; echo "selftest ok: pid, log, port, timeout 124, usage 2"
}

[ "${1:-}" = --selftest ] && { selftest; exit; }

pid= log= until= port= load= timeout=
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case $1 in
    --pid) pid=$2 ;; --log) log=$2 ;; --until) until=$2 ;; --port) port=$2 ;; --load-below) load=$2 ;; --timeout) timeout=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ $timeout =~ ^[0-9]+$ ]] || { echo "waitfor: --timeout <seconds> is required" >&2; usage; }
[ -n "$until" ] && [ -z "$log" ] && { echo "waitfor: --until needs --log" >&2; usage; }
[ -n "$pid$until$port$load" ] || { echo "waitfor: give --pid, --log with --until, --port or --load-below" >&2; usage; }
[[ $until == *" " ]] && { echo "waitfor: --until ends with a space, which go test's tab-separated end lines never match; use '([[:space:]]|$)'" >&2; exit 2; }

held(){
  # a zombie (exited, not yet reaped by its parent) still answers kill -0
  if [ -n "$pid" ] && { ! kill -0 "$pid" 2>/dev/null || [[ $(ps -o stat= -p "$pid" 2>/dev/null) == Z* ]]; }; then
    echo "pid $pid exited"; return 0
  fi
  if [ -n "$until" ] && [ -f "$log" ] && grep -Eq -- "$until" "$log"; then echo "log $log matched /$until/"; return 0; fi
  if [ -n "$port" ] && (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port answers"; return 0; fi
  if [ -n "$load" ]; then
    local now; now=$(node -p 'require("os").loadavg()[0].toFixed(1)')
    if awk -v a="$now" -v b="$load" 'BEGIN { exit !(a < b) }'; then echo "load $now is under $load"; return 0; fi
  fi
  return 1
}

finish(){
  echo "waitfor: $1 after $(( $(date +%s) - start ))s"
  if [ -n "$log" ]; then echo "--- tail $log"; tail -n 20 "$log" 2>/dev/null; fi
}

start=$(date +%s)
while :; do
  if what=$(held); then finish "$what"; exit 0; fi
  [ $(( $(date +%s) - start )) -ge "$timeout" ] && { finish "timeout"; exit 124; }
  sleep "${WAITFOR_INTERVAL:-5}"
done
