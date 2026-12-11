# Resource budget

`docs/resource-budget.md`, beside the project `AGENTS.md`, records what each production pod is given and really uses; `/warmup` creates it, the Solution step keeps it fresh.
Commit it when its folder is a git repo.

It holds the numbers of the template below only, each with its query and the date it was measured; latency, DB pools and queues stay out.

## Reading production

Read production only through the Grafana MCP the project already has.
Run read queries only, and never ask for a new token, role or datasource.
A number it cannot see is written `not visible`, never guessed.

1. **Datasource**: the datasource list may be hidden, so search dashboards for `kubernetes` (or `k8s`), read the Prometheus datasource variable of one, and query that uid.
2. **Prod cluster**: read the values of the cluster label; when none is plainly production, ask the user once which one is, and write the answer at the top of the file.
3. **Services**: one section per deployed service, matched by its `namespace` and `container` labels; `kube_horizontalpodautoscaler_info{cluster="<prod>", namespace="<namespace>", scaletargetref_name="<workload>"}` names its HPA.
4. **Queries**: run the starter queries below, adjusted to the names the datasource has.

## Template

```markdown
# Resource budget

Prod cluster: `cluster="<value>"` (<how it was confirmed: the user, date>)
Datasource: `<uid>`, found through dashboard "<title>"

## <service>

Labels: `namespace="<namespace>", container="<container>"`, workload `<workload>`, HPA `<hpa>` (or `none`), traffic `<traffic>`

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

<each query you ran, by name, with `<sel>`, `<dep>` and `<prod>` written out; only the Labels line's placeholders stay>
```

## Starter queries

These use the generic kube-state-metrics and cAdvisor metric names; `<sel>` stands for `cluster="<prod>", namespace="<namespace>", container="<container>"`, and `<dep>` for `cluster="<prod>", namespace="<namespace>"` plus `deployment="<workload>"`, or `statefulset="<workload>"` for a statefulset.

- `cpu-req`, `cpu-limit`: `max(kube_pod_container_resource_requests{<sel>, resource="cpu"})`, and `kube_pod_container_resource_limits` likewise.
- `ram-req`, `ram-limit`: the same two metrics with `resource="memory"`.
- `hpa-min`, `hpa-max`: `kube_horizontalpodautoscaler_spec_min_replicas{cluster="<prod>", namespace="<namespace>", horizontalpodautoscaler="<hpa>"}` and `kube_horizontalpodautoscaler_spec_max_replicas` likewise; without an HPA, `max(kube_deployment_spec_replicas{<dep>})` for both, `max(kube_statefulset_replicas{<dep>})` for a statefulset.
- `cpu-peak`: `max_over_time(max(rate(container_cpu_usage_seconds_total{<sel>}[5m]))[30d:5m])`, in cores per pod.
- `ram-peak`: `max_over_time(max(container_memory_working_set_bytes{<sel>})[30d:5m])`, per pod.
- `oom-scraped`: `count(kube_pod_container_status_restarts_total{<sel>}) and count(last_over_time(kube_pod_container_status_last_terminated_reason{cluster="<prod>"}[30d]))`.
- `oom`: `sum(max_over_time(kube_pod_container_status_last_terminated_reason{<sel>, reason="OOMKilled"}[30d]))`; it counts containers, so write a non-zero count as `at least <n>`, and no series as `0` when `oom-scraped` returned a value, `not visible` only when it returned nothing.
- `traffic-peak`: `max_over_time(sum(rate(<traffic>[5m]))[30d:5m])`, where `<traffic>` is the service's own request counter, or the ingress controller's for its host, with `cluster="<prod>"` in its selector.
- `traffic-per-pod`: `max_over_time((sum(rate(<traffic>[5m])) / clamp_min(max(kube_deployment_status_replicas_available{<dep>}), 1))[30d:5m])` (`kube_statefulset_status_replicas_available` for a statefulset).
- A job has no replicas: `<dep>` ends in `job_name=~"<workload>(-[0-9]+)?"`, `<traffic>` counts the messages or rows it processes, the Replicas row is `max(kube_job_spec_parallelism{<dep>})` for both min and max, and `traffic-per-pod` divides by `max(kube_job_status_active{<dep>})` instead.
