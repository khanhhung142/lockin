# Perf gate (per ticket, baseline first)

A ticket gets a perf gate only when it can move a number someone cares about.
Most tickets do not, and the global p95 run in the final gate still covers the whole system.

## When a ticket gets the perf gate

The orchestrator marks the ticket `Perf: required` in the wave checkpoint (see SKILL.md step 3) when any of these hold:

- The spec or the ticket names a budget (latency, p95, throughput, memory, bundle size, query count).
- The ticket touches a hot path: a request handler on the gateway/proxy path, a per-message or per-row loop, a DB query on a list endpoint, a render loop for a long list.
- The ticket swaps an algorithm, a data structure, an index, or a caching layer.
- The ticket's scope touches the code of one of the project's critical flows (`## Critical flows` in its `AGENTS.md`), judged from the ticket itself, since no diff exists yet; only the tickets that touch it, not every ticket of a critical feature, and `required` when unsure.

Otherwise the ticket is `Perf: n/a - <reason>`, and the implementer skips this file.

A `Perf: required` ticket of a service with an envelope (a row in the project's `docs/resource-budget.md`, or limits, RAM peak and traffic per pod the user approved in `SOLUTION.md`'s Load section), whose code is on a request path or a prod-traffic job, also gets the Budget run below, beside the four boxes; any other ticket gets the four boxes only.
A hotfix on the quick path runs no Budget run: it ships on targeted tests and the RAM arithmetic, and the Budget run belongs to the full path.

## The four boxes

The implementer fills all four in the ticket file under a `## Perf` heading before reporting `done`.

1. **Metric**: one number, with its unit and direction, for example `p95 latency of POST /v1/chat, ms, lower is better`.
2. **Probe**: the exact command that produces the number, targeted at the code the ticket touches.
   Go: `go test -run '^$' -bench <BenchName> -benchmem -count 6 ./internal/<pkg>/`.
   HTTP: the repo's own load script against the local stack, or a `hey`/`k6` one-liner with fixed concurrency and duration (the Budget run needs a constant rate instead, below).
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
   A few ms of time on a shared host is noise; check time only against an absolute budget, never as a percentage of the baseline, except the Budget run's condition 5, which the user set.
   Default otherwise: the spec budget when one exists, otherwise worse than baseline by more than 10% (or by more than the run-to-run noise you saw across `-count 6`, whichever is larger).

## Outcome

- Treatment beats or holds the fail line: record treatment output next to the baseline, gate passes.
- Treatment crosses the fail line and you can fix it without changing behaviour: fix it, re-measure, record both runs.
- Treatment crosses the fail line and fixing it would change behaviour or scope: return `blocked`.
  Accepting a budget miss is a business question for the user, never a default.
- A Budget run condition still fails after any fix that keeps behaviour: return `blocked` with the Budget run table, baseline and treatment; grind sets the ticket `needs-human` with those numbers.

## Budget run

A load test against one production pod's envelope (its CPU and RAM limits, RAM peak and traffic per pod), read from `docs/resource-budget.md` (`~/.claude/skills/warmup/references/resource-budget.md`), or from `SOLUTION.md`'s Load section for a service without a row.
Two places run it, with the same five conditions:

- The Solution step (`~/.claude/skills/grind/references/solution-step.md`): for a critical task with code on a request path or a job that takes prod traffic, each huddle seat runs it on its prototype; a miss goes into `SOLUTION.md` with its numbers, and the user decides it at the Solution gate.
- The build: a `Perf: required` ticket with the same kind of code and an envelope runs it beside the four boxes; a miss is the `blocked` outcome above.
  A miss the user accepted at the Solution gate (its numbers in `SOLUTION.md`) is the build's pass line for that condition, so only a reading worse than the accepted one is a miss; condition 4 keeps the accepted rise in percentage points over the build's own baseline, condition 5 the accepted ratio to its baseline mean.

### Setup

- **Host**: before the run, `docker info --format '{{.NCPU}} {{.MemTotal}} {{.CgroupVersion}} {{.Architecture}}'` must show more CPU and RAM than the cap plus what the other services and the load tool use (`MemTotal` is in bytes; the services' use from `docker stats --no-stream` of the running stack, the load tool's as a stated allowance), and cgroup `2`; otherwise report a setup miss to the user, never a lower cap.
  Record the architecture and CPU model (`sysctl -n machdep.cpu.brand_string` on macOS, `lscpu` on Linux) beside the readings, and build the touched service for the host's native architecture, since an emulated image throttles far more.
- **Cap**: only the touched service is capped, in one container at one pod's CPU and RAM limits: `docker run --restart=on-failure --cpus=<cpu limit> --memory=<ram limit> --memory-swap=<ram limit>` (equal values, so swap cannot hide memory pressure; the restart policy, as Kubernetes would, makes a crash count as a restart), or `restart: on-failure`, `cpus`, `mem_limit` and `memswap_limit` in compose.
  Every other service runs uncapped, as the verify stack starts it.
- **Native service**: a service the verify stack runs natively (a dev server, a binary on the host) gets a container built from the worktree for the run, named and labelled like any container the unit creates, and removed after.
- **Load**: 2 x the service's `Peak traffic per pod, 30 days` row (query `traffic-per-pod`: the traffic divided by the available replicas at the same step, at its 30-day high): twice one pod's share of the peak, in requests per second (messages or rows per second for a job).
  Drive it at a constant arrival rate (k6 `constant-arrival-rate`, `vegeta`, `wrk2`), never fixed concurrency, which lets a slower build take less load and hides latency; record the achieved rate, since a run below the target rate is void or a miss.
  It is a condition 4 or 5 miss when the service queues or times out; it is void when the tool ran out (k6 drops iterations while the service's p99 stays within condition 5's line, or the tool's own CPU is saturated): give the tool more VUs or CPU and rerun once, and a second void run is a setup miss for the user.
- **Baseline**: two runs of the same cap and load against the code before the change (the integration branch tip at build, the base commit at the Solution step), because conditions 4 and 5 compare against them.
  A new path or job has no baseline: conditions 4 and 5 read against stated absolutes instead, the spec's budget or an `assumption:` proposed in the Load section at the Solution step and approved at its gate; at build with neither, return `blocked` with proposed absolutes, and grind asks the user.
- **One at a time**: Budget runs go one after another on a quiet host, never beside another load run or benchmark; take the same lock as the benches above and record `uptime` before each.
- **Duration**: hold the load until RAM stops rising: at least 10 minutes, and until the RAM samples have risen by no more than 1% of the limit over 5 minutes.
  Stop at 60 minutes at the latest.
  Baseline and treatment hold the load for the same time: the treatment runs first and sets it, so condition 5 compares like with like.

Run in this order:

1. Check the host and build the treatment and baseline images.
2. Treatment: take the lock, start the capped container, read `cpu.stat`, drive the load for the Duration while sampling RAM every 5 s, read `cpu.stat` and `docker inspect`, remove the container, release the lock.
3. Baseline: step 2 twice on the baseline image, each held as long as the treatment (none for a new path).
4. Read the five conditions.

### The five conditions

The run passes only when all five hold.

| # | Condition | How it is read |
| --- | --- | --- |
| 1 | No OOM and no restart | After the run, `docker inspect -f '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}' <container>` prints `running false 0`; a crash shows in the status and the count, a child killed by OOM only in `OOMKilled`. |
| 2 | Peak RAM at most 80% of the limit, and not still rising at 60 minutes | The highest of `docker stats --no-stream --format '{{.MemPerc}}' <container>`, sampled every 5 s for the whole run; it reports the working set, the measure the budget's RAM peak uses. RAM still rising at the 60-minute bound (Duration) is a miss, reported with its slope. |
| 3 | CPU throttled in under 10% of periods | `docker exec <container> cat /sys/fs/cgroup/cpu.stat` before and after the load; the change in `nr_throttled` divided by the change in `nr_periods` is under 0.10. An image without `cat` is read from the host's tree: `docker run --rm --cgroupns=host -v /sys/fs/cgroup:/cg:ro <any small image> cat /cg/docker/<full container id>/cpu.stat` (cgroupfs driver; the systemd driver puts it under `system.slice/docker-<id>.scope`). |
| 4 | Error rate not above baseline | The load tool's failed requests (non-2xx, timeouts, transport errors) divided by all requests, at most the higher of the two baseline runs'. |
| 5 | p99 not more than 10% worse than baseline | The load tool's p99 latency, at most 1.1 x the mean of two baseline runs; when those two differ by more than 10%, or their `uptime` load averages differ widely, the host is too noisy: rerun the pair once, and still noisy is a setup miss for the user, never a wider line. |

Record the run under the ticket's `## Perf` heading (or the seat's evidence at the Solution step) as one row per condition: the condition, the raw reading, baseline and treatment, pass or miss, plus the load, the cap and the commands used.
