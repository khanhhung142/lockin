# Perf gate (per ticket, baseline first)

A ticket gets a perf gate only when it can move a number someone cares about.
Most tickets do not, and the global p95 run in the final gate still covers the whole system.

## When a ticket gets the perf gate

The orchestrator marks the ticket `Perf: required` in the wave checkpoint (see SKILL.md step 3) when any of these hold:

- The spec or the ticket names a budget (latency, p95, throughput, memory, bundle size, query count).
- The ticket touches a hot path: a request handler on the gateway/proxy path, a per-message or per-row loop, a DB query on a list endpoint, a render loop for a long list.
- The ticket swaps an algorithm, a data structure, an index, or a caching layer.
- The ticket's scope touches the code of a critical flow (`## Critical flows` in the project `AGENTS.md`), judged from the ticket, `required` when unsure, and only the tickets that touch it.

Otherwise the ticket is `Perf: n/a - <reason>`, and the implementer skips this file.

A `Perf: required` ticket whose code is on a request path or a prod-traffic job, of a service with an envelope (its row in the project's `docs/resource-budget.md`, or the values the user approved in `SOLUTION.md`'s Load section), also gets the Budget run below.
A hotfix on the quick path runs none (`~/.claude/skills/genre/playbooks/bug-fix.md`).

## The four boxes

The implementer fills all four in the ticket file under a `## Perf` heading before reporting `done`.

1. **Metric**: one number, with its unit and direction, for example `p95 latency of POST /v1/chat, ms, lower is better`.
2. **Probe**: the exact command that produces the number, targeted at the code the ticket touches.
   Go: `go test -run '^$' -bench <BenchName> -benchmem -count 6 ./internal/<pkg>/`.
   HTTP: the repo's own load script against the local stack, or a `hey`/`k6` one-liner with fixed concurrency and duration.
   Frontend: a Playwright trace or a `performance.mark` probe on the touched screen.
   Never a whole-suite run; the `test-guard` hook still applies.
3. **Baseline**: the same probe run on the integration branch tip **before** the change, recorded with its raw output.
   Measure it first, in your worktree, before writing code.
   A number with no baseline is not evidence.
   Baseline and treatment run one after the other on a quiet host, never beside another benchmark (yours or another implementer's): record `uptime` next to each run, and rerun a pair whose load averages differ widely.
   A run beside others is noise, and slowness can break the probe itself (one project's volume bench went from 10 to 58 minutes beside two others, then failed on a 92-day window).
   Benches that share a host take one lock per probe run, through the repo's `make bench-*` targets when it has them, otherwise `lockf -k <file>`: without `-k` lockf deletes the file on release and the waiters race instead of queueing.
   A bug that shows only when things are slow (a time window, a timeout, a lock order) gets its own deterministic test (fake clock, injected delay, two writers at once), not a loaded benchmark.
4. **Fail line**: the number that fails the gate, written down before the treatment run.
   For a DB read, the fail line is its rows examined (or queries) per request: counts do not move with host load, so one baseline and one treatment run decide it.
   A few ms of time on a shared host is noise; check time only against an absolute budget, never as a percentage of the baseline, except the Budget run's condition 5.
   Default otherwise: the spec budget when one exists, otherwise worse than baseline by more than 10% (or by more than the run-to-run noise you saw across `-count 6`, whichever is larger).

## Outcome

- Treatment beats or holds the fail line: record treatment output next to the baseline, gate passes.
- Treatment crosses the fail line and you can fix it without changing behaviour: fix it, re-measure, record both runs.
- Treatment crosses the fail line and fixing it would change behaviour or scope: return `blocked`.
  Accepting a budget miss is a business question for the user, never a default.
- A Budget run miss that no behaviour-keeping fix closes: return `blocked` with its table; grind sets the ticket `needs-human`.

## Budget run

A load test of one production pod's envelope (CPU and RAM limits, RAM peak, traffic per pod), from `docs/resource-budget.md` or `SOLUTION.md`'s Load section.
A miss in a huddle seat's run goes to the Solution gate; at build it is the `blocked` outcome above, unless the user accepted it at the Solution gate: then only a reading worse than the accepted one, each against its own run's baselines, is a miss.

- **Load**: 2 x the `Peak traffic per pod, 30 days` row, at a constant arrival rate (k6 `constant-arrival-rate`, `vegeta`, `wrk2`), never fixed concurrency.
  A run below the target rate is a miss when the service queued or timed out, and void when the load tool ran out: rerun once with more for the tool; a second void run is a setup miss for the user.
- **Host**: cgroup v2, the service built for the native architecture, and room for the cap plus the rest of the stack and the load tool under load; otherwise a setup miss for the user, never a lower cap.
- **Cap**: only the touched service is capped, in one container at one pod's limits: `docker run --restart=on-failure --cpus=<cpu limit> --memory=<ram limit> --memory-swap=<ram limit>`; a natively run service gets a container built from the worktree.
- **Baseline**: two runs of the same cap and load on the code before the change.
  A new path or job has none: conditions 4 and 5 use absolutes from the spec or an `assumption:` approved at the Solution gate; at build with neither, return `blocked` with proposed absolutes.
- **Duration**: hold the load until RAM stops rising (at least 10 minutes, then no more than 1% of the limit over 5 minutes), 60 minutes at most; each baseline run holds as long as the treatment.

One Budget run at a time on a quiet host, under the bench lock above, `uptime` recorded before each:

1. Treatment: start the capped container, read `cpu.stat`, drive the load while sampling RAM every 5 s, read `cpu.stat` and `docker inspect`, remove the container.
2. Baseline: the same, twice (none for a new path).
3. Record under the ticket's `## Perf` heading (a seat's `evidence.txt` at the Solution step) one row per condition below (reading, baseline, treatment, pass or miss), with the load, the cap and the commands.

| # | Condition (all five must hold) | How it is read |
| --- | --- | --- |
| 1 | No OOM and no restart | `docker inspect -f '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}' <container>` prints `running false 0`. |
| 2 | Peak RAM at most 80% of the limit, and not still rising at 60 minutes | The highest `docker stats --no-stream --format '{{.MemPerc}}'` sample; still rising at 60 minutes is a miss, reported with its slope. |
| 3 | CPU throttled in under 10% of periods | The change in `nr_throttled` over the change in `nr_periods` of `/sys/fs/cgroup/cpu.stat` inside the container is under 0.10. |
| 4 | Error rate not above baseline | Failed requests (non-2xx, timeouts, transport errors) over all requests, at most the higher baseline run's. |
| 5 | p99 not more than 10% worse than baseline | At most 1.1 x the mean of two baseline runs; baselines more than 10% apart mean a noisy host: rerun the pair once, and still noisy is a setup miss for the user. |
