# Resource budget

`docs/resource-budget.md`, beside the project `AGENTS.md`, records what each production pod is given and what it really uses, so a design can be checked against production before it is built.
`/warmup` creates it; the Solution step (`~/.claude/skills/grind/references/solution-step.md`) adds a missing service and remeasures a row older than 30 days.
Commit it when its folder is a git repo; otherwise it stays local, like the project `AGENTS.md`.

The file holds numbers only, each with its query and the date it was measured.
Per service: pod CPU and RAM request and limit, replicas (HPA min-max), the 30-day real peak CPU and RAM against the limit, the OOMKilled count, and the 30-day peak traffic.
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
4. **Queries.**
   Run the starter queries below over the last 30 days, adjusted to the metric and label names the datasource really has, and write each one you ran under `## Queries`.
   A 30-day subquery may time out; then take the max of shorter windows and say so beside the number.

## Template

```markdown
# Resource budget

Prod cluster: `cluster="<value>"` (<how it was confirmed: the user, date>)
Datasource: `<uid>`, found through dashboard "<title>"

## <service>

Labels: `namespace="<namespace>", container="<container>"`

| Item | Value | Of the limit | Query | Measured |
| --- | --- | --- | --- | --- |
| CPU request / limit per pod | <cores> / <cores> | - | cpu-req, cpu-limit | <YYYY-MM-DD> |
| RAM request / limit per pod | <MiB> / <MiB> | - | ram-req, ram-limit | <YYYY-MM-DD> |
| Replicas (HPA min-max) | <min>-<max> | - | hpa-min, hpa-max | <YYYY-MM-DD> |
| Peak CPU, 30 days | <cores> | <n>% | cpu-peak | <YYYY-MM-DD> |
| Peak RAM, 30 days | <MiB> | <n>% | ram-peak | <YYYY-MM-DD> |
| OOMKilled, 30 days | <count> | - | oom | <YYYY-MM-DD> |
| Peak traffic, 30 days | <req/s> at <replicas> replicas | - | traffic-peak, replicas-at-peak | <YYYY-MM-DD> |

## Queries

<each query you ran, under its name, with `<namespace>` and `<container>` as its only placeholders>
```

## Starter queries

These use the generic kube-state-metrics and cAdvisor metric names; `<sel>` stands for `cluster="<prod>", namespace="<namespace>", container="<container>"`.

- `cpu-req`, `cpu-limit`: `max(kube_pod_container_resource_requests{<sel>, resource="cpu"})`, and `kube_pod_container_resource_limits` likewise.
- `ram-req`, `ram-limit`: the same two metrics with `resource="memory"`.
- `hpa-min`, `hpa-max`: `kube_horizontalpodautoscaler_spec_min_replicas` and `kube_horizontalpodautoscaler_spec_max_replicas` for the service's HPA; without an HPA, `kube_deployment_spec_replicas` for both.
- `cpu-peak`: `max_over_time(max(rate(container_cpu_usage_seconds_total{<sel>}[5m]))[30d:5m])`, in cores per pod.
- `ram-peak`: `max_over_time(max(container_memory_working_set_bytes{<sel>})[30d:5m])`, per pod.
- `oom`: `sum(max_over_time(kube_pod_container_status_last_terminated_reason{<sel>, reason="OOMKilled"}[30d]))`, the containers OOMKilled at least once in the window; it counts containers, not repeated kills of one, so write a non-zero count as `at least <n>`.
- `traffic-peak`: the service's own request counter, or the ingress controller's for its host, as `max_over_time(sum(rate(<counter>{...}[5m]))[30d:5m])`.
- `replicas-at-peak`: `kube_deployment_status_replicas_available{cluster="<prod>", namespace="<namespace>", deployment="<deployment>"}` evaluated at the time of the traffic peak.
  One pod's share of the peak is the peak divided by this count; the Budget run in `~/.claude/skills/grind/references/perf-gate.md` uses twice that share.
