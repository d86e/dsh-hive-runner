# dsh-hive-runner — design and wire protocol

This document is for maintainers. User documentation lives in
[`README.md`](../README.md) / [`README.zh-CN.md`](../README.zh-CN.md) and does
not describe transport details.

## 1. Host surfaces

| Surface | Registration | Purpose |
| --- | --- | --- |
| `HiveSupervisor` | `ctx.provide('hiveSupervisor', supervisor)` | Resident scheduler service |
| Timer | `ctx.effect(() => { supervisor.start(); patrol.start(); return () => { patrol.stop(); supervisor.stop(); }; })` | Ticks + queen patrol while DSH runs, independent of browser tabs |
| Fetch route | `ctx.connection.fetch.register({ path: '/api/hive-runner', methods: ['GET','POST'], requestBody: 'buffered', fetch })` | Same-origin control/observability |
| Tools | `ctx.tools.register(defineTool(...))` | `hive_run_round`, `hive_tasks_ready`, `hive_board`, `hive_supervisor_status`, `hive_tasks`, `hive_arch_review`, `hive_events`, `hive_lesson_add`, `hive_recall`, `hive_roles`, `hive_supervisor_control`, `hive_anomalies`, `hive_intervene` |
| Queen notifier | `agent.followup(createUserMessage(...))` on the registered queen Session | One anomaly digest per flush; pending list when no live Session |

All shell work goes through `ctx.shell.resolve` + `ctx.shell.execute`; task
agents are DSH subagents via `ctx.subagents.startActivation`. No
`node:child_process` anywhere (architecture test enforces this).

## 2. HTTP protocol

Path: `/api/hive-runner`. JSON request/response. Unknown `op` → `400`;
missing `repo` → `400`; unknown `repo` → `404`.

Ops: `GET status`, `GET pending[&all=1]`, `POST ack {ids}`, `POST pause`,
`POST resume`, `POST limits`, `POST queen`.

### `GET ?op=status`

Response:

```json
{
  "ok": true,
  "op": "status",
  "started": true,
  "intervalMs": 30000,
  "idleBackoffMs": 120000,
  "maxConcurrentRepos": 2,
  "maxConsecutiveFailures": 3,
  "roleConcurrency": { "coder": 5, "tester": 5 },
  "repoRoleConcurrency": {},
  "defaultRoleConcurrency": 5,
  "capacityRetryMs": 2000,
  "queens": [{ "repo": "/abs/repo", "sessionId": "queen-session-id" }],
  "queenSessionId": "queen-session-id",
  "waiting": null,
  "queenBoundaryViolations": 0,
  "lastQueenBoundaryViolation": null,
  "crossRepoBlocked": 0,
  "lastCrossRepoBlocked": null,
  "lastTickAt": "2026-12-04T00:00:00.000Z",
  "lastDiscoverError": null,
  "pendingAnomalies": 0,
  "pendingCheckpoints": 0,
  "queenTools": ["hive_arch_review", "run_code"],
  "queenToolsSessionId": "queen-session-id",
  "queenToolsListedAt": "2026-12-05T09:00:00.000Z",
  "queenToolsError": null,
  "repoCount": 1,
  "claimedButOrphaned": 0,
  "workerSessionIds": ["worker-session-id"],
  "repos": [
    {
      "repo": "/abs/repo",
      "state": "running",
      "lastRoundAt": "2026-12-04T00:00:01.000Z",
      "lastError": null,
      "inFlight": true,
      "paused": false,
      "pausedBy": null,
      "pausedReason": null,
      "lastCheckAt": "2026-12-04T00:00:02.000Z",
      "nextAttemptAt": null,
      "consecutiveFailures": 0,
      "lastCards": 0,
      "lastResults": 0,
      "queenSessionId": "queen-session-id",
      "unmanaged": false,
      "waiting": null,
      "claimedButOrphaned": 0,
      "orphanRecovered": 0,
      "orphanRecoveryAt": null,
      "backlog": { "queued": 3, "inFlight": 5, "completed": 12 },
      "roles": {
        "coder": { "limit": 5, "live": 5, "queued": 3 },
        "tester": { "limit": 5, "live": 0, "queued": 0 }
      },
      "workers": [
        {
          "cardId": "readme-89ab",
          "role": "coder",
          "agent": "dsh",
          "sessionId": "session-id",
          "agentName": "agent-1",
          "startedAt": "2026-12-04T00:00:03.000Z",
          "lastOutputAt": "2026-12-04T00:02:00.000Z",
          "heartbeat": "ok",
          "claimDeadline": "2026-12-04T00:05:03.000Z",
          "timeoutAt": "2026-12-04T00:15:03.000Z"
        }
      ],
      "limitsError": null,
      "environmentError": null,
      "mode": null,
      "frozenSkipped": 0,
      "lastSkipReason": null,
      "gate": null
    }
  ]
}
```

- `roles[role].limit` — effective live-agent cap (persisted file > config >
  `defaultRoleConcurrency`), with `roles[role].source` = `limits.json` | `config` |
  `default`.
- `taskRoles` — roles present on the board even when `roles.yaml`/config omit them;
  they are merged into `roles` with their limit/source so the panel can discover and set
  them.
- `roles[role].live` — task agents running **now**; a completed agent frees
  its slot immediately.
- `roles[role].queued` — fetched tasks waiting for a slot (they do not count
  against `live`).
- `backlog` — aggregate `{ queued, inFlight, completed }` for the current or
  last drain.
- `pendingCheckpoints` — progress checkpoints queued while no live queen Session was
  available; the next patrol/queen registration flushes them.
- `queenTools` — one-shot diagnostic: the tool schema names visible to the registered
  queen Agent (`ctx.tools.schemas(agent)`), plus `queenToolsSessionId`,
  `queenToolsListedAt` and `queenToolsError`. Under the PTC preset the model-facing
  request only exposes `run_code`; this list proves `hive_*` bindings exist inside it.
- `repos` / `repoCount` — the repositories the supervisor currently tracks; this is the
  status-visible registry the panel renders. Runtime additions go through
  `hiveSupervisor.addRepo(repo)` (absolute path, initialized Hive repository, idempotent).
- `queens` — the repo → queen Session mapping (`[{ repo, sessionId }]`, latest
  registration per repo). Workers are parented only to the queen of their own
  repository; `queenSessionId`/`waiting` are a single-queen compatibility view and the
  global id is `null` when several queens are registered.
- `crossRepoBlocked` / `lastCrossRepoBlocked` — mechanical rejections of a queen hive_*
  call whose `repo` differed from her cwd (exact error: `女王只能操作自己所在的仓库`).
- Per-repository `queenSessionId` and `unmanaged` — a repo without a matching queen is
  `unmanaged: true`; it is never dispatched to and receives no notification.
- `queenBoundaryViolations` — how many direct `subagent`/`subagent_fork`/
  `subagent_claude_code` calls from the queen Session the tool guard has vetoed;
  `lastQueenBoundaryViolation` is `{ tool, sessionId, at, repo }` for the most recent.
- `claimedButOrphaned` / `orphanRecovered` / `orphanRecoveryAt` — claims left by
  this runner identity when the process restarted. The first tick releases their
  announcements and reopens the cards (attempt+1, reason
  `orphaned by supervisor restart`) before normal dispatch; `claimedButOrphaned`
  is the count found, `orphanRecovered` the count reopened. Claims owned by other
  agents are not touched. Top-level status aggregates the per-repo counts.
- `workerSessionIds` — all live worker Session ids across repositories. The panel
  reads this (or calls the `hiveSupervisor.isWorkerSession(sessionId)` /
  `workerSessionIds()` service methods) to exempt worker conversations from queen
  prompt injection and the queen tool guard. A local provider's child id is reserved
  and placed in `activeRuns` before activation, so the just-activated window is
  covered too.
- `workers` — live agents in this repository: `cardId`, `role`, `agent`,
  `sessionId`, `agentName`, `startedAt`, `lastOutputAt`, `heartbeat`
  (`ok`/`warn`), `claimDeadline`, `timeoutAt`. The Session id is written into the
  `.hive/runs/<cardId>.json` record as soon as the activation is accepted.
- `state` — `idle` | `running` | `backoff` | `paused`.

Every task has a hard `cardTimeoutMs` deadline (default 30 min); when it expires
the agent is aborted, the task is recorded failed and its announcements are released.
The claim TTL is observability only (`claimDeadline` in status) and never aborts a
running task. While an agent runs, the repository HEAD is polled as the output signal;
no movement for `heartbeatWarnMs` marks `heartbeat: "warn"` in status/run record.

### `POST ?op=pause` / `POST ?op=resume`

Body or query: `{ "repo": "/abs/repo" }`. Returns
`{ ok: true, op: "pause"|"resume", repo: <repository status> }`.

### `POST ?op=limits`

Body:

```json
{ "repo": "/abs/repo", "roleLimits": { "coder": 2, "tester": 0 } }
```

- `roleLimits` values are integers `0..999`; `0` pauses the role. Role names
  match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`.
- The values merge into `<repo>/.hive/limits.json` (atomic write) and apply to
  the next dispatch immediately; a running drain reads limits only at its start.
- Returns `{ ok: true, op: "limits", repo: <repository status> }`.
- Malformed values → `400` `hive/invalid-role-limits`; non-POST → `405`
  `hive/method-not-allowed`; unknown repo → `404`.

### `POST ?op=queen`

Body: `{ "sessionId": "<live queen Session id>" }`.

- Registers the queen conversation that parents task agents. The panel calls this
  when its init/queen activation succeeds (or calls the `hiveSupervisor`
  service's `setQueenSession()` from the host side). The same activation calls
`hiveSupervisor.addRepo(cwd)` for the initialized repository (idempotent, absolute path
required; an uninitialized path is rejected), so a repo outside `config.repos` appears in
`status.repos` without a restart. Registration is in-memory;
  after a plugin restart the next panel access re-registers it.
- Until registration the supervisor does not dispatch: `status` reports
  `waiting: "no-queen-session"` per repository and at the top level. This is a
  startup-order hint, not an error. While registered, its live Agent is the parent;
  if it cannot be resolved the round falls back to `parentSession` / the first live
  Agent, and defers with `hive/no-parent-agent` when no Agent is live.
- Body `{ sessionId, repo }` (repo is required when several repositories are
  configured; a single-repo deployment may omit it). Returns
  `{ ok: true, op: "queen", queens, queenSessionId, waiting: null, repos: ... }`.
- Missing `sessionId` -> `400` `hive/missing-session-id`; non-POST -> `405`.
## 3. Per-repository limits

Precedence for one role in one repository:

1. `<repo>/.hive/limits.json` role entry (runtime/persisted, written by
   `op=limits`, read at startup and hot-reloaded when mtime/size changes);
2. `config.roleConcurrency["<abs repo>"]` (repo override in the plugin config);
3. `config.roleConcurrency[role]` (global role map; default
   `{ coder: 5, tester: 5 }`);
4. `config.defaultRoleConcurrency` (default `5`; applies to every role not
   listed above).

The persisted file contains only the human cap and is safe to commit. Runtime is in memory. A
malformed file is ignored (previous in-memory values stay, `limitsError` is
reported in status). File shape:

```json
{ "coder": 2, "tester": 0 }
```

## 4. Concurrency and capacity

- Default behaviour: at most 5 **live** agents per role per repository.
- Queued tasks do not use a slot. An agent that finishes a task immediately takes the
  next queued task of the same role.
- `maxConcurrentRepos` (default 2) limits how many repositories may drain at the
  same time. A repository is always serial.
- DSH's `subagent.maxActiveSubagents` is the hard ceiling below the plugin:
  `startActivation` can reject with `ACTIVATION_LIMIT_REACHED`. The queue
  treats that as a retry: the claimed task goes back to its role queue, the
  agent waits `capacityRetryMs` (default 2000), and retries. Nothing is
  dropped.
- A role limit of `0` leaves its ready tasks untouched on the Hive board.
- While one drain is in flight, `wake(repo)` performs a per-role top-up: newly-ready
  cards of any role are started into that role's free slots immediately, without
  waiting for the current worker batch. This is how a new `coder` batch starts while
  `worker` cards are still running; status live counts come from the active worker
  registry.

## 5. Supervisor state machine

```text
idle --tick, ready tasks--> running --drain done--> idle (next tick in intervalMs)
idle --tick, no tasks--> backoff (idleBackoffMs 120s)
running --drain exception--> backoff (intervalMs * 2^failures, capped idleBackoffMs)
running --3 consecutive exceptions--> paused (auto; requires resume)
paused --resume--> idle
```

Task-level failures (no commit / acceptance failure / non-completed subagent)
are recorded in Hive as `fail` and do not count as round exceptions.
Environmental errors (no live parent Agent, no subagent provider) are
deferrable: they set `lastError` and back off for `idleBackoffMs` without
consuming the failure budget.

### Restart claim recovery

On the first tick for each registered repository, the supervisor calls
`runner.recoverOrphans`. It lists claimed cards and handles only claims whose
`owner` equals `config.agent` and whose id is not in the current `activeRuns` (a
worker from this process). For each such orphan it best-effort releases the card
scope announcements (`hive release <scope>`), then reopens the card with
`reason = "orphaned by supervisor restart"` (the Hive CLI increments `attempt`).
The same tick continues with the normal ready-card fetch, so reopened cards are
dispatched immediately instead of waiting for the 20-minute claim TTL. Claims owned
by other agents are never read past the filter: no release, no reopen. A failed
scan/reopen backs off and retries on the next tick without consuming the
auto-pause failure budget; status exposes `claimedButOrphaned`,
`orphanRecovered` and `orphanRecoveryAt` per repository (and an aggregate count).

## 6. Module layout

| File | Responsibility |
| --- | --- |
| `index.js` | Cordis plugin entry: config, limits store, supervisor service/timers, Fetch route, queen tools, anomaly feed + notifier + patrol wiring |
| `lib/supervisor.js` | Repository registry + state machine + per-repo queue/backlog/roles; emits supervision anomalies; exposes pause/resume/setRoleLimits/status (with pendingAnomalies) |
| `lib/queue.js` | Live-only per-role agent pools, immediate slot refill, capacity requeue, per-role state callback |
| `lib/round.js` | One task end to end: claim → announcement/timeout guard (`hive guard` overlaps) + lesson read (`hive recall`) → subagent activation → commit/acceptance verify → done/fail + last-run record; emits task anomalies |
| `lib/runs.js` | `<repo>/.hive/runs/<cardId>.json` last-run records: path validation, 200-line/32-KiB output truncation, optional agent identity, advisory `overlaps`, `lessons` summary, best-effort write and `readRunRecord` for the queen |
| `lib/anomalies.js` | Supervision anomaly feed: coalescing per (kind, repo, task id), bounded queue, pending/delivered state, compact digest |
| `lib/notify.js` | Queen message injection: resolve the live Agent for the registered Session and deliver one identified user-role message (followup/steer/inject) |
| `lib/patrol.js` | 5-minute queen patrol: run the optional audit hook, scan supervisor status for auto-pause/environment/heartbeat/timeout anomalies, flush one digest, stay silent when healthy |
| `lib/checkpoint.js` | Progress checkpoints: drained/all-done/gate-advance/idle triggers, task/event digest, state-signature dedup and pending queue |
| `lib/gates.js` | Gate pipeline: tag classification (`gate:group`, `gate:overall`), phase computation (base -> group -> overall -> released/no-overall), release readiness and dispatch filtering |
| `lib/audit.js` | Patrol audit: done tasks without an `arch_review` event become `arch-review-missing` anomalies; more than three `queen_intervention` events on one stuck task write `queen_escalation` and raise the red-flag anomaly |
| `lib/events.js` | `.hive/events.jsonl` append/read plus the `arch_review`, `queen_intervention`, `queen_escalation` and `queen_boundary_violation` event contracts |
| `lib/queen-boundary.js` | `ctx.tools.guard` veto for queen → `subagent`/`subagent_fork`/`subagent_claude_code`; returns the correction and reports the attempt |
| `lib/limits.js` | `<repo>/.hive/limits.json` read/write/hot-reload and precedence helpers |
| `lib/config.js` | Config defaults/validation (`patrolIntervalMs`, `notifyQueen`, `anomaly*`, `checkpoint*`, `rolesBin`), role map parsing, effective-limit helpers |
| `lib/commands.js` | Allowlisted `hive-tasks` / `hive` / `git` / acceptance commands with shell quoting; queen verbs list/add/edit/split/supersede/reopen/retry/rm/lesson/roles |
| `lib/shell.js` | `ctx.shell.resolve/execute` adapter (sandbox policy per call) |
| `lib/ops.js` | Queen-only `hive_ops` action enum and `diagnose` whitelist: action plan, read-only command validation, 64-KiB truncation, 120-s timeout, `hive_ops` events |
| `lib/services.js` | `.hive/services.yaml` allowlist + `.hive/services/<name>.json` records: detached start command/health acceptance, port probes, patrol `service_down`/`service_started` and service-card redispatch |
| `lib/discover.js` | `refs/hive/v1` repository discovery |
| `lib/http.js` | `/api/hive-runner` Fetch route (status/pending/ack/pause/resume/limits/queen) |

## 7. Security notes

- Commands are built from fixed templates; task ids, roles, agents, TTLs and
  shas are regex-validated, free text is POSIX-quoted before entering `bash -c`.
- Agentless supervisor calls resolve the deployment sandbox policy and pin its
  workspace root to the target repository; tool-triggered calls use the calling
  session's policy.
- Task `acceptance` is repository-controlled shell under the same policy: treat
  the repository as trusted input.

## 8. Tests

`node --test test/*.test.js`. Suites: supervisor state machine, limits
persistence/hot reload, live-only role queue, single-task round paths (announcement
overlaps, lesson reads, timeouts, emitted anomalies), the anomaly feed/patrol/notifier
pipeline, arch-review event log, config, HTTP protocol (including `op=limits` and
`op=pending`/`op=ack` validation), discovery, the command allowlist (including the
queen's task/role/lesson verbs), and an architecture guard (no child processes; README
protocol hygiene).

## 9. Queen coordination

The runner treats the registered queen Session as a coordinator: it gets tools to
order/split/triage tasks, throttle the swarm, record architecture reviews and read
lessons, and the supervisor feeds it anomalies. The design constraints:

- **No board mutation from the supervisor for task decisions**: the supervisor runs
  tasks; the queen decides reopen/retry/add/rm/pause/limits. The two never claim the
  same task.
- **One digest, only on anomalies**: events coalesce and debounce; a healthy swarm
  sends nothing. The patrol exists to catch what the event path missed, not to poll
  the model.
- **Delivery through the public Agent inbox** (DSH 0.2.2-rc.5): `followup` queues an
  ordinary next turn and wakes the driver, `steer` targets the next step, `inject`
  adds context without waking. The message is an identified user message with
  `source.kind = "hive-runner"`; the session log validates any non-empty source kind,
  so no new event type is introduced and replay stays safe.
- **Pending fallback**: every undelivered entry stays in memory and is exposed by
  `hive_anomalies` / `GET ?op=pending`; the next queen registration or patrol flushes
  it. This is the documented degradation path when no Session is live.

### Progress checkpoints

A 5-second patrol also reports progress, not only problems. `lib/checkpoint.js` runs
from the patrol inspect hook for every registered repository and sends a checkpoint
when:

1. the queue is drained (no pending/claimed tasks, including failed ones); the first
   drained checkpoint after a supervisor restart needs only 5 seconds of drained state,
   later ones use `checkpointDrainMs` (default 10 min);
2. all tasks are done, or the gate phase advanced / `releaseReady` flipped true — this
   fires immediately via the `onSettled`/`onGateChange` hooks, without waiting for the
   next patrol tick;
3. no ready task exists while unfinished tasks remain, continuously for
   `checkpointIdleMs` (default 10 min).

The first checkpoint after startup carries `Context: supervisor 刚启动` so the queen
knows the digest is from a fresh process. The digest contains
`done/failed/pending/claimed/total`, the last completed task titles, gate
phase/releaseReady/reason, a bounded summary of events from the last 10 minutes, the
trigger, and the instruction `评估目标是否达成：未达成请继续拆解下一批任务并说明依据；达成请汇总结果并请人类确认发布。`.
It is delivered through the queen notifier. The state signature (counts + gate +
releaseReady + recent completed ids) deduplicates it: the same state is sent once and
only a state change re-arms it. Board reads reuse a 2-second same-repo cache (events
invalidate it); a failing `hive-tasks list` backs off for 15 seconds. Without a live
queen Session the checkpoint is kept in the controller's pending list (status
`pendingCheckpoints`) and flushed by the next patrol or queen registration; it never
falls through to an anomaly digest.

### Tool visibility diagnostic and host fallback

Under the PTC preset the model-facing request declares only `run_code`; the plugin's
`hive_*` tools are still registered globally by `apply()` and are visible to the agent
as schemas inside `run_code` (`tool/ptc-dispatch-start` events for `hive_arch_review`
prove this on the live queen session). The 1.0.11 queen saw `run_code` denied by an
earlier version of the boundary guard and concluded that no tools existed; 1.0.12
allows `run_code`, and its nested `write`/`bash` calls remain vetoed. No per-agent
registration path change is needed for a correctly mounted plugin.

To make this observable, the plugin lists `ctx.tools.schemas(queenAgent)` once per
registered queen Session, logs the names, and exposes them as `queenTools` /
`queenToolsSessionId` / `queenToolsListedAt` / `queenToolsError` in status. If the
agent is not live yet, the patrol retries the listing; the log line is
`queen visible tools (<n>): ...`.

If a queen Session genuinely cannot reach the tool, the host has a tool-independent
fallback: `hiveSupervisor.recordArchReview(repo, { card, verdict, findings, summary })`
writes the same durable `arch_review` event through the shared host writer. The
`hive_events` tool remains read-only and can verify the event; a host/panel caller can
also invoke the service method directly.

### Queen operations and services

`hive_ops` is an action enum, not a shell: `status`, `pause`, `resume`, `limits`,
`run-round`, `health`, `services`, `diagnose`, `test`, `typecheck`, `build`. Only
`diagnose` executes a command, restricted to `git status/log/diff/show`, `ls`,
`curl 127.0.0.1`, `lsof` plus `.hive/ops.yaml` extensions; `test`/`typecheck`/`build`
run only the fixed pnpm script. Shell actions use the DSH shell seam with a 120-second
timeout and 64-KiB output cap. `hive_ops` is queen-only and the common tool wrapper
enforces the repo=cwd rule before the body; every action/denial appends a `hive_ops`
event.

Long-running services are agent work: `.hive/services.yaml` declares name/command/port
and health. A service-role worker starts `setsid nohup <command> >>
.hive/services/<name>.log 2>&1 &`, writes `.hive/services/<name>.json` (PID/port), and
uses the local health URL as acceptance. The patrol probes declared ports, records
`service_down`/`service_started`, and creates or reopens a `service` card when a
service disappears; `hive_ops action=services` reports the declared/running state.
Commands or ports not in the YAML are rejected.

### Repository isolation (hard, mechanical)

Every layer is scoped by repository; the model is never trusted for this:

1. **Delivery**: anomalies are grouped per repo and each digest/checkpoint is delivered
   only through that repo's queen (`repo → sessionId`); no matching queen queues the
   entry as pending. A notifier can never fall back to another repo's Session.
2. **Tools**: every `hive_*` tool with a `repo` parameter is wrapped; for a queen Session
   the repo must resolve to the Session cwd (omitted means cwd), otherwise the call
   fails before the body with `女王只能操作自己所在的仓库` and increments
   `crossRepoBlocked`. This covers `hive_tasks`, `hive_intervene`,
   `hive_arch_review`, `hive_board`, `hive_events`, `hive_run_round`, etc.
3. **Dispatch**: `#runEntry` looks up `queenFor(repo)`; repositories without one are
   `unmanaged` and never dispatch. The round runner passes the repo to the parent
   provider, so a worker's parent is that repo's queen agent.
4. **Concurrency**: pause and role limits are per repository; pausing repo A does not
   stop repo B.
5. **Status**: `queens` is the mapping, each repo carries `queenSessionId`/`unmanaged`
   and its own `workers`; there is no global worker/queen aggregate that could be read
   as cross-repo ownership.
6. **Events**: writers append only under `<repo>/.hive/events.jsonl`; the repo must be an
   absolute path, and the resolved log path is checked after symlink resolution so a
   `.hive` symlink cannot redirect the append outside the repository.
7. **Recovery**: orphan claims are recovered per repository, restricted to this
   runner's identity and excluding live active cards.

### Tool boundary: hard veto through `ctx.tools.guard`

DSH does expose a plugin-side tool veto. `ToolsService.guard(guard)` registers a
monotonic denial evaluated by the shared Native/PTC tool pipeline after
`tools/pre-execute` policy and approval, and **before the tool body runs**. Returning
`{ reason, info }` materializes a failed tool result (`Error: <reason>`) with that
structured identity, so the call never executes. This is a real interception, not a
post-hoc notification; the fallback (supervisor message + status counter) is not
needed and is not implemented.

`lib/queen-boundary.js` registers one global guard from `apply()` inside a
`ctx.effect`:

- predicate: the tool is in one of two classes — delegation (`subagent`,
  `subagent_fork`, `subagent_claude_code`) or mutation (the explicit
  `QUEEN_MUTATING_TOOLS` list: `write`/`edit`/`apply_patch`/`str_replace_editor`,
  `bash`/`pwsh`, notebook editors, `create_worktree`, `office_*`, `ralph*`,
  `terminal_*`, and common aliases). Read-only tools (`read`, `grep`, `glob`,
  `web_*`, `hive_*`, `list_agents`, ...) are not in the list and stay allowed.
  `run_code` is **not** in the list: under the PTC preset it is the queen's only
  transport. Its nested `tools.write`/`tools.edit`/`tools.bash` calls carry the same
  Agent in `ToolExecutionInput` and go through `executor.prepare()` in the PTC
  executor, which invokes the shared pipeline's `tools.checkGuards()` before the body
  (ptc.ts nested dispatch + pipeline.ts guard check). The nested mutation is thus
  still vetoed; only the outer `run_code` call is allowed.
  DSH does not expose a mutability bit on a tool execution, so the name list is
  explicit and must be extended when a new mutation tool is composed. The calling
  Session is a queen in one of two ways:
  1. `exec.agent.session.id` equals the registered `queenSessionId` (legacy/explicit
     panel registration), or
  2. it is an ordinary **non-worker** Session whose cwd contains
     `.hive/roles/queen.md` (a Hive-initialized repository) — this works even when
     the panel never registered it or the user talks to a new chat session;
- an explicitly `/queen off`-suppressed Session is always allowed: the latest
  `command/run { name: "queen", args: "off" | "on" }` event in the Session log wins
  (the scan also covers events that happened before the plugin restarted);
- when path 2 recognizes a Session, the guard calls the supervisor's
  `setQueenSession()` (idempotent) so the panel can display it and future workers
  use it as parent;
- denial: `女王可以用 hive_* 与只读工具，实现请交给 worker（检测到 <tool>
  调用，已拦截）`, with `info.code = QUEEN_BOUNDARY_VIOLATION`;
- the attempt is appended to `<repo>/.hive/events.jsonl` as
  `{ ts, actor: "hive-runner", kind: "queen_boundary_violation", tool, message,
  "sessionId" }` through `appendQueenBoundaryViolation`;
- it also becomes a `queen-boundary-violation` anomaly, so the coalesced anomaly digest
  tells the queen to self-correct; `status` exposes `queenBoundaryViolations` and
  `lastQueenBoundaryViolation`;
- it only vetoes **model-requested tool calls from the queen Session**. Worker
  Sessions are checked first and get **every tool back** (write/edit/bash/...) so a
  card can actually run: the supervisor's `isWorkerSession(sessionId)` registry
  (activeRuns, including a locally reserved child id before activation) is
  authoritative; the Session header (`origin: "subagent"`, positive
  `delegationDepth`, or `parentSession === queenSessionId`) is the restart/provider
  fallback. The supervisor's swarm dispatch (`ctx.subagents.startActivation`) is a
  service call, not a tool execution, so it bypasses `tools.guard` as well.

Tests: `test/queen-boundary.test.js` covers all three delegation tools and the
mutation tools (write/edit/bash/notebook denied; read/grep/web/hive/run_code allowed)
and the nested write/bash veto via the shared PTC pipeline,
the queen-only
predicate, cwd-role detection and auto-registration, `/queen off` suppression,
uninitialized repositories, worker/other Sessions, the durable event, the anomaly and
the status counters; `test/queen-boundary-dispatch.test.js` proves supervisor dispatch
and worker delegation bypass the guard.

The queen must not edit code or commit: delivery is otherwise prompt-level
coordination, and the `hive_arch_review` tool only appends an event.
