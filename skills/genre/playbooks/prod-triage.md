# Prod triage

**You own a verdict backed by evidence the user can check, on an issue that happened in production.**
The input is a customer or colleague report, a pasted log line, a trace id, or a screenshot; you have no direct production access.
No code change until the user asks; once the cause is known, hand off to `bug-fix`.

1. Read the code path the report is about, from the branch that runs in production (`origin/<prod branch>` in the project's repo table), and cite `file:line`.
2. Pull the evidence yourself where you can: query logs and traces through the Grafana MCP (Loki, Tempo) when it is connected, with the exact query and time range.
3. Where you cannot, give the user exact lookups to run: log search strings (trace id, request id, level, service), and read-only DB or Redis queries.
   Every query is read-only and names the database or key prefix it runs against.
4. Judge only from evidence: each claim cites a log line, a query result or a code line.
   A claim from Grafana carries an Explore deeplink (the Grafana MCP's deeplink tool) over the exact query and time range, so the user can open the proof.
   In that link, name every series with `legendFormat` in the user's language and keep one unit per chart; split a query into several links rather than mixing units.
   Every number you quote comes from re-running the linked query over that same window.
   Data you cannot reach (a production database) is asked of the user, never guessed.
   A gap in the evidence is stated as a gap, with the one lookup that would close it.
   Done when every claim has its proof beside it or sits under Hypotheses.
5. Launch a local stack only when the user asks, or when the evidence points at a reproducible bug; then follow `bug-fix` (`~/.claude/skills/genre/genre.sh show bug-fix`) from its first line, which asks the hotfix question of a critical flow before reproducing.

**Reply:** **Conclusions** (proven claims, each with its link, query or `file:line` beside it) kept apart from **Hypotheses** (unproven, each with the lookup that would prove it), the lookups for the user to run, and a paste-ready summary for whoever reported it, in their language (English for an English report).
