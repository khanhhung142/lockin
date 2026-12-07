#!/usr/bin/env python3
"""Routes to POLISH.md that land on an item which does not carry them; grind.sh check and set done call it.

A DECISIONS.md line routed "-> POLISH N", or a QUESTIONS.md answer sending its build to "POLISH N", must find item N
carrying it: customer-wallet renumbered POLISH.md mid-run, and six follow-ups and two answers then pointed at unrelated,
finished items, so nobody built them (retro 2026-12-05).

An item carries a line when its source (the words before the first " - ", after a leading "(status)") is the line's id,
the item says "also <id>" (or "QUESTIONS <n>" for an answer), or it quotes the line (a backticked name, four words in a row).
Prints each miss with the item it landed on; exit 1 when there is one.
"""
import re
import sys


def norm(x):
    return re.sub(r"[-_\s]+", " ", x.strip().lower())


def key(x):
    m = re.search(r"\d+", x)
    return str(int(m.group())) if m else norm(x)


def source(item):
    item = re.sub(r"^\([^)]*\)\s*", "", item)
    m = re.match(r"(.+?) - ", item)
    return m.group(1) if m else ""


def shares(line, item):
    """The item quotes the line: a backticked name, or four words in a row, of the line's text after its first colon."""
    text = line.split(":", 1)[-1]
    if any(len(t) >= 4 and f"`{t}`" in item for t in re.findall(r"`([^`]+)`", text)):
        return True
    w, iw = re.findall(r"[a-z0-9]+", text.lower()), " " + " ".join(re.findall(r"[a-z0-9]+", item.lower())) + " "
    return any(f" {' '.join(w[i:i + 4])} " in iw for i in range(len(w) - 3))


def main(d):
    try:
        pol = open(f"{d}/POLISH.md").read().splitlines()
        dec = open(f"{d}/DECISIONS.md").read().splitlines()
    except FileNotFoundError:
        return 0
    items = {}
    for l in pol:
        m = re.match(r"^(\d+)\.\s+(.*)", l)
        if m:
            items.setdefault(int(m.group(1)), []).append(m.group(2))
    bad = 0
    for i, l in enumerate(dec, 1):
        m = re.match(r"^- (.+?) - ", l)
        if not m:
            continue
        lid = m.group(1)
        ids = [lid] + re.findall(r"\(([^)]+)\)", lid)  # "POLISH 36 (polish-b)" is also "polish-b"
        for n in re.findall(r"-> *POLISH (\d+)", l):
            its = items.get(int(n), [])
            ok = any(key(source(it)) == key(x) or norm(source(it)) == norm(x)
                     or re.search(r"\balso " + re.escape(norm(x)) + r"\b", norm(it)) for it in its for x in ids)
            ok = ok or any(shares(l, it) for it in its)
            if not ok:
                bad = 1
                print(f"{i}: {l[:140]}  [POLISH {n}: {(its[0][:70] if its else 'no such item')}]")
    # An answer in QUESTIONS.md that sends its build to "POLISH N" (not a question citing its source, "N. (POLISH M) ...").
    try:
        qs = open(f"{d}/QUESTIONS.md").read().splitlines()
    except FileNotFoundError:
        qs = []
    answers = False
    for i, l in enumerate(qs, 1):
        if l.startswith("#"):
            answers = "answer" in l.lower()
            continue
        m = re.match(r"^(\d+)\. (?!\(POLISH)", l)
        if not (answers and m):
            continue
        for n in re.findall(r"POLISH (\d+)", l):
            its = items.get(int(n), [])
            if not any(re.search(rf"\bQUESTIONS {m.group(1)}\b", it) or shares(l, it) for it in its):
                bad = 1
                print(f"QUESTIONS.md {i}: {l[:140]}  [POLISH {n}: {(its[0][:70] if its else 'no such item')}]")
    return bad


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
