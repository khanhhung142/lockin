#!/usr/bin/env bash
# Install lockin into Claude Code, pi and Cursor by symlink. Idempotent; safe to rerun after a pull.
# usage: ./install.sh [--check]
#   --check      report what is installed or missing, change nothing
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd -P)
CHECK=0
for a in "$@"; do case $a in --check) CHECK=1 ;; *) echo "unknown arg $a"; exit 2 ;; esac; done

say(){ printf '%s\n' "$*"; }
LOCALS="" # files --check reported as LOCAL or STALE (a real run moves or removes them), one per line

# link <target> <link path>: create or repoint a symlink; never touch a real file or dir.
link(){
  local t=$1 l=$2
  if [ -L "$l" ] && [ "$(readlink "$l")" = "$t" ]; then return 0; fi
  if [ -e "$l" ] && [ ! -L "$l" ]; then
    case $'\n'$LOCALS in *$'\n'"$l"$'\n'*) return 0 ;; esac # already reported as LOCAL: a real install moves it, then links
    say "  SKIP $l exists and is not a symlink"; return 0
  fi
  if [ $CHECK = 1 ]; then say "  MISSING $l -> $t"; return 0; fi
  mkdir -p "$(dirname "$l")"; ln -sfn "$t" "$l"; say "  linked $l"
}

# Is ~/.agents/hooks/<name> still run by a hook entry of a config? (A mention elsewhere, such as a permission rule, is not a call.)
named(){ node "$ROOT/wire-hooks.ts" --calls "$1"; }

# retire <file> [hook]: a hand-kept local copy of something lockin now ships (the notify hook, its pi extension, the rtk
# wrapper) moves to a backup, so the pack's link takes its place and nothing runs twice; a hook file moves only once no
# hook config calls it.
BACKUP=~/.agents/lockin/backup/$(date +%Y%m%d-%H%M%S)
retire(){
  local f=$1
  [ -f "$f" ] && [ ! -L "$f" ] || return 0
  if [ $CHECK = 1 ]; then say "  LOCAL $f: ./install.sh moves it to ~/.agents/lockin/backup/"; LOCALS+="$f"$'\n'; return 0; fi
  if [ "${2:-}" = hook ] && named "$f"; then say "  KEPT $f: a hook config still calls it"; return 0; fi
  mkdir -p "$BACKUP"; mv "$f" "$BACKUP/"; say "  moved $f to $BACKUP/"
}

say "skills"
for d in "$ROOT"/skills/*/; do
  n=$(basename "$d")
  for dst in ~/.claude/skills ~/.pi/agent/skills ~/.cursor/skills; do link "$ROOT/skills/$n" "$dst/$n"; done
done

say "agents"
for f in "$ROOT"/agents/*.md; do
  [ -e "$f" ] || continue
  n=$(basename "$f")
  for dst in ~/.claude/agents ~/.cursor/agents; do link "$f" "$dst/$n"; done
done

say "hooks"
for f in "$ROOT"/hooks/*.ts; do [ -e "$f" ] || continue; link "$f" ~/.agents/hooks/"$(basename "$f")"; done

say "bin"
for f in "$ROOT"/bin/*; do [ -e "$f" ] || continue; link "$f" ~/.agents/bin/"$(basename "$f")"; done

say "pi extensions"
retire ~/.pi/agent/extensions/notify.ts
for e in "$ROOT"/pi/extensions/*; do link "$e" ~/.pi/agent/extensions/"$(basename "$e")"; done

say "hook wiring"
# Wiring runs before the stale-link step, so a hook link is removed only once no config calls it: a failed or
# interrupted rewire keeps every old link and entry, and a rerun finishes the job.
# A hook file missing after a pull blocks nothing: node exits 1 on a missing file, and both tools block only on exit 2
# (Cursor also on a malformed reply, and node prints none); install.test.ts proves it.
# wire-hooks.ts exits 3 after naming each config it could not rewrite; any other failure is node's own, printed above.
rc=0; node "$ROOT/wire-hooks.ts" $([ $CHECK = 1 ] && echo --check) || rc=$?
if [ $rc != 0 ]; then
  [ $rc = 3 ] || say "hook wiring failed: node exited $rc (reason above); every hook link stays. Fix it and rerun ./install.sh." >&2
  exit 1
fi

say "local copies"
for f in notify.py rtk_claude.py; do retire ~/.agents/hooks/$f hook; done

say "stale links"
# A renamed or deleted skill/agent/hook leaves a dangling symlink into this repo; remove only those, and only once no
# hook config names it. A pi or Claude Code session started before this install still calls the hook and bin paths it
# started with, so while one lives such a path becomes a forwarding shim (shim.ts), dropped by a later install once no
# session older than the shim lives.
while IFS= read -r f; do
  if [ $CHECK = 1 ]; then say "  STALE $f"; LOCALS+="$f"$'\n'; else rm "$f"; say "  removed $f"; fi
done < <(node "$ROOT/shim.ts" stale ~/.agents/hooks ~/.agents/bin)
for dir in ~/.claude/skills ~/.pi/agent/skills ~/.cursor/skills ~/.claude/agents ~/.cursor/agents ~/.agents/hooks ~/.agents/bin ~/.pi/agent/extensions; do
  for l in "$dir"/*; do
    [ -L "$l" ] && [ ! -e "$l" ] || continue
    case $(readlink "$l") in "$ROOT"/*) ;; *) continue ;; esac
    if [ $CHECK = 1 ]; then say "  STALE $l"; LOCALS+="$l"$'\n'
    elif named "$l"; then say "  KEPT $l: a hook config still calls it"
    elif case $dir in "$HOME/.agents/hooks" | "$HOME/.agents/bin") node "$ROOT/shim.ts" write "$l" ;; *) false ;; esac; then
      say "  shimmed $l: a pi or Claude Code session older than this install may still call it"
    else rm "$l"; say "  removed $l"; fi
  done
done
# The hooks were Python before the port, and Python's bytecode cache outlives the last .py hook: it goes once no .py is
# left in ~/.agents/hooks (--check: none but those reported LOCAL or STALE above, which a real run moves or removes).
pyc=~/.agents/hooks/__pycache__
if [ -d "$pyc" ] && [ ! -L "$pyc" ]; then
  left=0
  for f in ~/.agents/hooks/*.py; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    case $'\n'$LOCALS in *$'\n'"$f"$'\n'*) ;; *) left=1 ;; esac
  done
  if [ $left = 1 ]; then :
  elif [ $CHECK = 1 ]; then say "  STALE $pyc"
  else rm -rf "$pyc"; say "  removed $pyc"; fi
fi

if [ $CHECK = 1 ]; then
  # The pack's writing rules (AGENTS.md): TypeScript only, English only, nothing private.
  node "$ROOT/pack-check.ts" "$ROOT" || { say "pack rules failed: fix each FAIL line above" >&2; exit 1; }
fi

say "done. New skills, agents and hooks load in the next session."
