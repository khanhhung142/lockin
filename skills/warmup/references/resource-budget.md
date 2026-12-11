# Resource budget

`docs/resource-budget.md`, beside the project `AGENTS.md`, records what each production pod is given and what it really uses, so a design can be checked against production before it is built.
`/warmup` creates it; the Solution step (`~/.claude/skills/grind/references/solution-step.md`) adds a missing service and remeasures a row older than 30 days.
Commit it when its folder is a git repo; otherwise it stays local, like the project `AGENTS.md`.

The file holds numbers only, each with its query and the date it was measured.
Per service: pod CPU and RAM request and limit, replicas (HPA min-max), the 30-day real peak CPU and RAM against the limit, the OOMKilled count, and the 30-day peak traffic, in total and per pod.
Latency, DB pools and queues stay out.

## Reading production

Read production only through the Grafana MCP the project already has.
Run read queries only (dashboard search and read, datasource queries); never create or edit a dashboard, alert or annotation, and never ask for a new token, role or datasource.
Record what it can see; a number it cannot see is written `not visible`, never guessed.

1. **Datasource.**
   The datasource list may be empty for the account, so find it through a dashboard: search dashboards for `kubernetes` (or `k8s`, `compute resources`), read the Prometheus datasource variable of one, and query that uid.
   Write the uid and the dashboard title at the top of the file.
2. **Prod cluster.**
   Read the cluster label's values (`cluster`, or the label the dashboard's cluster variable reads).
   When none is plainly production, ask the user once which one is, and write the answer at the top of the file; later runs read it from there and never ask again.
3. **Services.**
   One section per service the project deploys, matched by its `namespace` and `container` labels (a `pod=~"<name>-.*"` pattern also matches other services sharing the prefix).
   Its Labels line also names its deployment (or statefulset), its HPA (`kube_horizontalpodautoscaler_info{scaletargetref_name="<deployment>"}` gives the HPA's name, which may differ) and its traffic counter with that counter's selector.
4. **Queries.**
   Run the starter queries below over the last 30 days, adjusted to the metric and label names the datasource really has, and write each one you ran under `## Queries`.
   A 30-day subquery may time out; then take the max of shorter windows and say so beside the number.

## Template

```markdown
# Resource budget

Prod cluster: `cluster="<value>"` (<how it was confirmed: the user, date>)
Datasource: `<uid>`, found through dashboard "<title>"

## <service>

Labels: `namespace="<namespace>", container="<container>"`, deployment `<deployment>`, HPA `<hpa>` (or `none`), traffic `<traffic>` (for example `<counter>{namespace="<namespace>", service="<service>"}`)

| Item | Value | Of the limit | Query | Measured |
| --- | --- | --- | --- | --- |
| CPU request / limit per pod | <cores> / <cores> | - | cpu-req, cpu-limit | <YYYY-MM-DD> |
| RAM request / limit per pod | <MiB> / <MiB> | - | ram-req, ram-limit | <YYYY-MM-DD> |
| Replicas (HPA min-max) | <min>-<max> | - | hpa-min, hpa-max | <YYYY-MM-DD> |
| Peak CPU, 30 days | <cores> | <n>% | cpu-peak | <YYYY-MM-DD> |
| Peak RAM, 30 days | <MiB> | <n>% | ram-peak | <YYYY-MM-DD> |
| OOMKilled, 30 days | <count> | - | oom-scraped, oom | <YYYY-MM-DD> |
| Peak traffic, 30 days | <req/s> | - | traffic-peak | <YYYY-MM-DD> |
| Peak traffic per pod, 30 days | <req/s> | - | traffic-per-pod | <YYYY-MM-DD> |

## Queries

<each query you ran, under its name, with `<sel>`, `<dep>` and the prod cluster written out, and the Labels line's values as its only placeholders: `<namespace>`, `<container>`, `<deployment>`, `<hpa>` and `<traffic>`>
```

## Starter queries

These use the generic kube-state-metrics and cAdvisor metric names; `<sel>` stands for `cluster="<prod>", namespace="<namespace>", container="<container>"`, and `<dep>` for `cluster="<prod>", namespace="<namespace>", deployment="<deployment>"`.

- `cpu-req`, `cpu-limit`: `max(kube_pod_container_resource_requests{<sel>, resource="cpu"})`, and `kube_pod_container_resource_limits` likewise.
- `ram-req`, `ram-limit`: the same two metrics with `resource="memory"`.
- `hpa-min`, `hpa-max`: `kube_horizontalpodautoscaler_spec_min_replicas{cluster="<prod>", namespace="<namespace>", horizontalpodautoscaler="<hpa>"}` and `kube_horizontalpodautoscaler_spec_max_replicas` likewise; without an HPA, `kube_deployment_spec_replicas{<dep>}` for both.
- `cpu-peak`: `max_over_time(max(rate(container_cpu_usage_seconds_total{<sel>}[5m]))[30d:5m])`, in cores per pod.
- `ram-peak`: `max_over_time(max(container_memory_working_set_bytes{<sel>})[30d:5m])`, per pod.
- `oom-scraped`: `count(kube_pod_container_status_restarts_total{<sel>}) and count(last_over_time(kube_pod_container_status_last_terminated_reason{cluster="<prod>"}[30d]))`, run before `oom`.
  It returns a value when kube-state-metrics scrapes this service's containers and keeps the terminated-reason metric at all.
- `oom`: `sum(max_over_time(kube_pod_container_status_last_terminated_reason{<sel>, reason="OOMKilled"}[30d]))`, the containers OOMKilled at least once in the window; it counts containers, not repeated kills of one, so write a non-zero count as `at least <n>`.
  The metric has a series only for a container that terminated, so a healthy service returns no series: write `0` when `oom-scraped` returned a value, and `not visible` only when it returned nothing.
- `traffic-peak`: `max_over_time(sum(rate(<traffic>[5m]))[30d:5m])`, where `<traffic>` is the service's own request counter, or the ingress controller's for its host.
- `traffic-per-pod`: `max_over_time((sum(rate(<traffic>[5m])) / clamp_min(sum(kube_deployment_status_replicas_available{<dep>}), 1))[30d:5m])`, the busiest 5 minutes of one pod's share: the traffic divided by the pods available at the same step (`kube_statefulset_status_replicas_available` with `statefulset=` for a statefulset).
  The Budget run in `~/.claude/skills/grind/references/perf-gate.md` loads one pod at twice this value.
