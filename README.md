<div align="center">

# dsh-hive-runner

**English** · [简体中文](README.zh-CN.md)

**A resident Hive supervisor inside DSH.** While DSH is open it keeps taking ready tasks
for your repositories and runs one DSH subagent per task, inside the per-role
agent limits you set in the Hive panel.

[![CI](https://img.shields.io/github/actions/workflow/status/d86e/dsh-hive-runner/ci.yml?style=for-the-badge&logo=github)](https://github.com/d86e/dsh-hive-runner/actions)
[![npm](https://img.shields.io/npm/v/dsh-hive-runner?style=for-the-badge&logo=npm&color=cb3837)](https://www.npmjs.com/package/dsh-hive-runner)
[![dsh-plugin](https://img.shields.io/badge/dsh--plugin-4D6BFE?style=for-the-badge)](https://github.com/topics/dsh-plugin)
[![License](https://img.shields.io/badge/license-MIT-yellow?style=for-the-badge)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen?style=for-the-badge&logo=node.js)](https://nodejs.org)

</div>

---

[Hive](https://github.com/d86e/hive) coordinates a swarm of coding agents inside git:
tasks with acceptance commands, path announcements, a presence board and a commit-time
merge, all stored as refs and files in the repository itself. The
[hive-runner](https://github.com/d86e/hive-runner) CLI runs **one** round and exits.

**dsh-hive-runner** makes that loop resident inside DSH. It runs a supervisor in the DSH
host process — not in the browser tab — so closing the panel or the window does not stop
it; it keeps working as long as DSH is running. Agents are DSH subagents, and every shell
call goes through DSH's own shell seam, so the work stays inside the deployment sandbox:
the plugin never spawns processes outside the harness.

## At a glance

![Hive panel preview](docs/hive-panel.svg)

*The Hive tab this supervisor feeds — board lanes, queen chat and the prompt (layout preview).*

| | |
| --- | --- |
| **Install** | `dsh plugin --profile desktop add dsh-hive-panel dsh-hive-runner`, or add both packages by name from the DSH Desktop plugin menu |
| **Supported profiles** | `desktop` (DSH Desktop) and CLI profiles such as `web`; one supervisor runs per DSH host |
| **License** | MIT |
| **Permissions** | dispatches DSH subagents and runs Hive commands through DSH's shell seam — no processes outside the harness; scoped to the configured repositories (git refs, `.hive/`); network only when the shell resolves a missing Hive CLI via `npx` |
| **Compatibility** | DSH 0.2.2-rc.5; Node ≥ 22.19; per-role limits are shared with the panel (needs `dsh-hive-panel`) |

## What it does

- For every configured repository it reads the ready tasks and dispatches one DSH
  subagent per task.
- **Only running agents count against a slot.** A task waiting for a slot is not
  counted; when an agent finishes its task the slot is freed immediately and the next
  waiting task of the same role starts.
- Each role has its own limit. The default is **5 live agents per role** for roles that
  are not configured.
- **0 pauses a role**: its ready tasks stay on the Hive board and are not dispatched.
- A repository is always processed one drain at a time; different repositories can run in
  parallel (2 by default).
- A task that produces no commit, fails its acceptance command, or whose agent stops
  early is recorded as failed in Hive; the rest of the queue continues.
- If a repository keeps failing, it backs off and is auto-paused after three consecutive
  failures. Paused repositories never resume by themselves.
- Agents follow the Hive consensus announcement protocol: before an agent starts, the
  supervisor announces the task's scope with `hive guard` (every scope entry, including
  `resource:` keys) and clears those announcements afterwards. An overlap with another
  agent's announcement is advisory only: the agent keeps working, and merge-on-commit
  three-way merges the concurrent edits at commit time (unresolved conflicts stay as
  markers).
- Lessons are read before every task and written after it: the supervisor runs
  `hive recall` for every scope path plus the repository root and injects the
  deduplicated matches at the top of the agent prompt; agents record genuinely new
  knowledge with `hive lesson add`. Writing a lesson and reading it at the start of the
  next task are a pair — one without the other does not compound.
- Commits are verified against merge-on-commit: the repository must have the
  merge-on-commit pre-commit hook (`hive init` installs it), and a task only counts as
  done when HEAD moved through that hook.
- While the repository is in Hive freeze mode, non-fix tasks stay on the board instead of
  failing.
- **Distributed nodes.** With `.hive/sync.json` a repository runs as a hub or a worker node: a
  worker runs `hive sync once` before every dispatch tick; a failed sync blocks new claims for
  that round (backoff, a `sync-failed` anomaly, a `sync_failed` event), and peer nodes are
  derived from unexpired claims — there is no heartbeat ref. Without the file the repository
  stays a local single node (`node: null`).
- **Merge-conflict follow-up.** When a finished task's commit carries merge-on-commit's
  `Merge-Conflict:` / `Conflicted-Paths:` trailers, the supervisor creates one deduplicated
  coder task to resolve those paths (tag `merge-conflict:<id>`, acceptance checks the markers
  are gone and the package build passes) and records a `merge_conflict_created` event. It is
  best-effort and never blocks or fails the original task.
- **Token discipline.** Worker prompts inject at most `lessonPromptLimit` (default 3)
  scope-matched lessons and only the announcements appended since the previous run, capped at
  16 KB. A task's `model`/`effort` hints are capability-gated: they reach the new worker only
  while the host's "subagents may choose their own model" switch is on and the value is on its
  authorized list (the host list is authoritative; the runner keeps none). Switch off,
  unauthorized or unsupported → the worker inherits the parent, the run record records the
  capability gap, and the task never fails; a host rejection is retried once without hints.
  Subagents inherit the parent by default, so a thinking parent can still have `off`/`low`
  workers. After dispatch the child Session's actual model/effort is checked, and a mismatch
  is recorded as a capability gap. On the DeepSeek runtime the strength ids are
  `off`/`low`/`high`/`max`; Hive's `none` maps to `off` and `medium` to `high`. See hive
  [docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md).
- **Queen self model selection.** The plugin registers `hive_set_model(provider?, model?,
  reasoningEffort?)` for the queen: it changes only the calling queen's next step, validates
  the route and effort against the live LLM runtime (unsupported values are rejected), and
  rejects non-queen callers. It never targets a worker Session.

### Read-only cross-repository watches

`.hive/watch.json` lists other repositories to observe (`name`, `repo`, `ref`, `paths`,
`createTasks`). Patrol reads each watched ref's blob SHAs and the target's
`refs/hive/v1/gate`: the first successful read is a baseline, a change fires only behind a
green gate, `(repo, path, newSha)` is deduplicated, unreachable targets back off, and the
watched repository is never written. A fired change appends a `cross_repo_change` event
locally and, with `createTasks: true`, creates a coder task
`适配 <repo> 契约变更：<path>` (`createTasks` defaults to `false`: a subscription records
the event without creating a task). The watch list and its gate state are exposed in status;
format and behavior map live in
[hive docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md).

Lesson outcomes feed back into the shared memory: the lesson ids injected into a task are
stored on its run record, and after `done`/`failed` the supervisor calls
`hive lesson record` with `pass`/`fail` (best effort; a failure never changes the task
result).

## Agent sessions

Agents run in the **queen conversation**: the Session where you opened the Hive panel
and finished `hive init` (or where the queen took over — the panel's queen mode,
`autoQueen`, does this automatically for an initialised repository, and `/queen on` /
`/queen off` control it). The panel registers that Session with the supervisor, and from
then on each task's agent is parented to it — the agents show up as subagents in that
same conversation, so you can open them from your own session.

- Nothing is dispatched before the queen Session is registered: status reports
  `waiting: no-queen-session`, a startup-order hint rather than an error.
- The registration lives in plugin memory and is never replaced by another chat; after a
  plugin restart the panel registers the same Session again on its next access.
- Once registered, dispatch works with zero other user sessions and keeps running when
  the panel/UI is closed.

## The queen as coordinator

Since 0.7 the registered queen Session is a **coordinator, supervisor and reviewer**, not
only a task splitter. The runner gives her the actions below and feeds her the anomalies
she must act on. The authoritative contract is `<repo>/.hive/roles/queen.md` (written by
`hive init`) plus the `hive-queen` skill; this section documents the host behaviour.

### Her actions

| Tool | What the queen uses it for |
| --- | --- |
| `hive_board`, `hive_tasks_ready` | who is doing what, what is ready now |
| `hive_tasks` | `list`/`show` (task + last-run record: output tail, heartbeat, overlaps) and `add`/`edit`/`split`/`supersede`/`reopen`/`retry`/`rm` for goal evolution, ordering, splitting and remediation |
| `hive_arch_review` | record the architecture review of an accepted (done) task: appends a durable `arch_review` event `{ kind, task, verdict, findings }` to `.hive/events.jsonl` |
| `hive_events` | read the event tail (for example every `arch_review` still missing) |
| `hive_lesson_add`, `hive_recall` | knowledge management: read before planning, write after an episode |
| `hive_roles` | `list`/`add`/`rm` roles in `.hive/roles.yaml` |
| `hive_supervisor_status`, `hive_supervisor_control` | status; `pause`/`resume` a repository, panel `limits` for persistent caps, and queen `concurrency` for temporary in-memory runtime |
| `hive_anomalies` | `list`/`ack` the pending anomaly digest, `patrol` runs one audit tick now |
| `hive_intervene` | act on a stuck task (reopen/split/reassign/remove/rebuild/pause/fail/guide/escalate) and record it as an event |
| `hive_run_round` | run one round on demand (a registered queen Session is required) |
| `hive_ops` | queen-only operational actions: `status`/`pause`/`resume`/`limits`/`run-round`/`health`/`services` plus the whitelisted `diagnose` and fixed `test`/`typecheck`/`build`; no shell escape, 120 s timeout, 64 KiB cap |

The tool surface keeps the boundary: none of the queen's tools claims or finishes a task
(`hive-tasks claim` / `done` belong to agents and the supervisor), and none edits or
commits code. The boundary is enforced, not just documented: the runner registers a
DSH `ctx.tools.guard`, so a queen Session calling a delegation tool (`subagent`,
`subagent_fork`, `subagent_claude_code`) or a mutation tool (`write`, `edit`, `bash`,
`apply_patch`, notebook/office/terminal tools, ...) directly gets a failed
tool result telling her `女王可以用 hive_* 与只读工具，实现请交给 worker`;
read-only tools (`read`, `grep`, `glob`, `web_*`, `hive_*`, `list_agents`, ...) stay
available. `run_code` is allowed (it is the PTC transport), while a nested
write/edit/bash dispatch inside the program still passes the same guard and is
vetoed. The attempt is recorded as a `queen_boundary_violation` event (with an
anomaly digest for self-correction). The
guard recognizes the queen by registration or by an ordinary chat Session whose cwd
is a Hive-initialized repository (`.hive/roles/queen.md`), so it works without the
panel; `/queen off` explicitly exempts that Session, and detection registers it
idempotently so the panel can show it. Task
metadata (add/reopen/retry/rm), roles and lessons are coordination state, not code.
Worker Sessions are exempt first: the guard asks the supervisor's
`isWorkerSession(sessionId)` registry (activeRuns, including a child id reserved
before activation) and falls back to `parentSession === queenSessionId` or
`origin: "subagent"`, so a task worker keeps write/edit/bash even when its cwd is
the initialized repository. The veto covers only the queen's own tool calls;
supervisor dispatch (`ctx.subagents.startActivation`) and a worker's own subagent
calls are not tool calls and remain allowed.

### When the queen hears from the supervisor

The runner turns supervision events — `card-failed`, `card-timeout`,
`heartbeat-warn`, `worker-aborted`, `round-failed`, `auto-paused`,
`environment-error` — into one compact digest and **injects it into the queen
conversation** through DSH's public Agent inbox:

```text
agent.followup({ id, role: 'user', content: [{ type: 'text', text: digest }],
                 source: { kind: 'hive-runner' } })
```

(`followup` queues an ordinary next turn and wakes the queen; `steer`/`inject` are
fallbacks. The user-role message with a plugin source kind passes the session-log
contract, so no DSH change is needed.) Duplicate events coalesce per
`(kind, repo, task)` (coalesced on the task id) in a ten-minute window and task events debounce for three seconds,
so a noisy minute becomes **one** message, not ten.

Two guarantees keep this quiet:

- **Only anomalies are delivered.** A healthy swarm produces no message at all; the
  periodical **patrol** (`patrolIntervalMs`, default 5 seconds) re-reads the supervisor status,
  reports auto-paused repositories, environment errors, stalled heartbeats and agents
  past their deadline, and delivers only when something is pending.
- **Nothing is lost when no queen is live.** If the panel is closed or the Session is
  gone the digest stays in the pending list: `hive_anomalies` lists and acknowledges it,
  `hive_supervisor_status` reports `pendingAnomalies`, and the next registered queen
  Session flushes the queue. `notifyQueen: false` keeps the pending list only.
Progress is reported separately from anomalies: when the queue drains (the first
checkpoint after a restart needs only 5 seconds of drained state; later ones use
`checkpointDrainMs`, default 10 minutes), when every task is done, when a gate phase
advances (these fire immediately on the worker/gate event), or when no task is ready
for `checkpointIdleMs` (default 10 minutes) while work remains, the queen gets a
checkpoint digest with task counts, recently completed titles, gate state and the last
10 minutes of events. The first one is labelled `supervisor 刚启动`. It asks her to
evaluate the goal and either split the next batch or summarize and ask the human to
confirm release. The same state is sent once; a state change re-arms it. With no live
queen Session the checkpoint stays pending (`pendingCheckpoints` in status) and is
flushed on the next patrol/registration.

### Long-running services

Long-running processes are agent work, not a human step. A repository can declare
its services in `.hive/services.yaml` (`name`, `command`, `port`, optional 127.0.0.1
`health`). A `service`-role task's worker prompt carries the declared start command;
the worker starts it in the exact detached form
`setsid nohup <command> >> .hive/services/<name>.log 2>&1 &` and records
`.hive/services/<name>.json` (PID/port). The acceptance command is a local health
check, so the task can be done while the service keeps running. The patrol reads the
records, probes the declared ports, and creates/reopens a service task when a service
is down, recording `service_down` / `service_started` events. `hive_ops action=services`
shows declared/running state; commands and ports outside `.hive/services.yaml` are
rejected.

### The gates the queen orchestrates

1. **Single task**: the agent commits and the task acceptance command must pass.
2. **Architecture review**: the queen reviews every accepted task (batched at the next
   patrol is fine) against directory/module boundaries, dependency direction, naming,
   duplicated capabilities, error handling, docs/ADR updates, consistency with existing
   patterns and test coverage; `pass` is recorded as an `arch_review` event,
   `reject` reopens the task with a reason and spawns one or more fine-grained fix tasks.
3. **Functional-group tests**: after a related set of tasks (one functional unit) lands,
   she dispatches module-level integration test tasks.
4. **Overall tests**: before release/delivery, separate tasks for smoke, end-to-end,
   regression, performance, compatibility/cross-platform, security, and docs/examples
   consistency — each with an executable acceptance command.
5. **Release**: only after every gate is green; a failure at any gate becomes fix tasks
   plus `after` links, never a silent retry.

### Gate labels and release readiness

The gate order is mechanical, not just prose. Two labels turn the board into a
pipeline, and the supervisor refuses to dispatch a gate before the previous one is
all green:

| Tag | Tasks | Dispatches when |
| --- | --- | --- |
| (none) | ordinary work tasks | always |
| `gate:group` | module / functional-group integration tests | every base task is `done` |
| `gate:overall` | overall tests (smoke, e2e, regression, performance, compatibility, security, docs) | every `gate:group` task is `done` |

A phase is "all green" only when every task in it is `done`: a `failed` or `claimed`
task keeps the next gate closed, so the queen has to reopen/remove/fix it. This is a
tag plus ordinary dependencies — the four task states are unchanged. Status exposes the
computed `gate` per repository:

```json
"gate": { "phase": "base|group|overall|released|no-overall|unknown",
          "base": { "total": 3, "done": 1, "outstanding": 2, "failed": 0 },
          "group": { ... }, "overall": { ... },
          "releaseReady": false, "reason": "waiting for 2 base tasks to finish" }
```

`releaseReady` is true only when an overall gate task exists and every gate is green —
the fact a release must be checked against. A repository with no `gate:overall` task
reports `phase: "no-overall"` and cannot be released.

### Interventions on stuck tasks

The queen acts, not just reports. `hive_intervene` performs one action **and** records a
durable `queen_intervention` event `{ kind, task, action, reason, newCards?, removed? }`
in `.hive/events.jsonl`:

| Action | When | What happens |
| --- | --- | --- |
| `reopen` | the implementation path was wrong; the task itself is fine | reopens the task with the guidance in its `reason` — the next agent prompt opens with `## Queen guidance for this attempt`, so the diagnosis is the main guidance channel |
| `split` | the task is too coarse | creates fine-grained tasks (each needs `acceptance`), reopens the original with the new ids |
| `reassign` | the role/implementation route is wrong | creates tasks for another role, reopens the original |
| `remove` | the task content has no value or repeats are meaningless | deletes the task, but records its title/state/scope in the event first — nothing disappears silently |
| `rebuild` | title/scope/acceptance/dependencies were wrong | deletes and recreates it (new tasks reference the old id in `reason`/`after`); allowed at most twice per task |
| `pause` | the cause is environmental (missing external dependency) | pauses dispatch for the repository; status carries the reason |
| `fail` | no solution exists | only confirms a task an agent already failed (the queen never changes a task state) and records why |
| `guide` | an agent is live and a nudge helps | delivers the guidance message to that agent Session (optional path; the reopen reason remains the main channel) |
| `escalate` | a human must decide | records the escalation; after more than **3** interventions on one task the runner also writes a `queen_escalation` event and raises the error-severity `queen-escalation` anomaly (the red flag) |

Every action requires a reason with evidence. A reopen writes the guidance into the task's
reason, so the panel's task drawer shows it and the next agent prompt opens with it; the
events tail (`hive_events` / the panel's event list) shows every intervention and, for a
deletion, the removed task's summary.

### Goal evolution and task lifecycle

The human's messages are the primary input. Every turn, classify the message before acting:
is this a goal change — **add / modify / delete / narrow / widen**? Say the interpretation out
loud ("this narrows the goal to X") and only then act. The queen does not change the goal
silently, and a change to the goal itself goes to the human — but inside the confirmed goal
frame she decides autonomously and reports afterwards.

**Autonomy.** The queen decides on her own: splitting, editing task details, splitting/removing
tasks, ordering, pausing/resuming, retrying, arch-review reject, superseding. She reports
"what changed and why" after the fact instead of asking for permission in advance. Only four
things go to the human: (1) the goal itself changed, or is too ambiguous to judge the scope;
(2) two requirements conflict with no self-consistent trade-off; (3) an irreversible or
high-cost action (release, repo-level data deletion, external publication); (4) the same task
was handled three times without progress.

The task tree is a living structure, not a one-shot plan:

- **edit** — `hive_tasks action=edit` partially updates a pending/failed task: title,
  role, priority, acceptance, scope (replace: the runner translates it to scope add/remove),
  dependencies (replace), tags and the superseded flag. Goal and draft cannot be edited; the
  CLI refuses claimed/done tasks (reopen first).
- **split** — `hive_tasks action=split` atomically replaces one task with **at least two**
  fine-grained tasks (each with its own acceptance or the parent's) and marks the original
  superseded in the same transaction (`replacedBy` = first child), without changing its
  state. Each child may override role/scope/acceptance/after; priority and tags are inherited.
- **supersede** — `hive_tasks action=supersede` marks a task as superseded **without changing
  its state** (a reason is required), so a claimed/running task can be marked and allowed to
  finish; it is never dispatched again and never gates the pipeline.
- **rm** — `hive_tasks action=rm` deletes a task whose content has no value; the queen records
  an intervention event with the task summary first, so the deletion is visible in the history.

Decomposition is continuous: plan only what can be determined now, and add/edit/split tasks as
later messages and discoveries arrive. Every change also evaluates its impact:

| Situation | Queen action |
| --- | --- |
| an affected task is running | `hive_intervene action=pause` (stop new dispatch for the repo) or `action=abort` (stop that worker now; the task is recorded failed with the reason), or let it finish and `action=supersede` it |
| an affected task is claimed but waiting | `hive_tasks action=edit` (priority/after) or `supersede`, then reopen/rebuild as needed |
| a done task was overturned | reopen it (with guidance) or add a fine-grained correction task linked with `after` |
| a dependency disappeared | edit the dependents' `after` list, or split them again |

Events make the history auditable: hive-tasks writes `task_edit`, `task_split` and
`task_supersede` to `.hive/events.jsonl`; the runner writes `queen_intervention
{ card, action, reason }` for the queen's decisions. Every report states **what changed, why,
and which tasks were affected**.

### Architecture review is audited

A `done` task must carry an `arch_review` event. Every patrol checks the board; a done
task with no review older than `archReviewGraceMs` (10 minutes) becomes an
`arch-review-missing` anomaly, is logged as a warning and appears in the queen's pending
digest. The queen reviews at the next patrol (batched) through
`hive_arch_review { card, verdict: pass|reject, findings[] }`, which appends an
`arch_review` event `{ kind, task, verdict, findings }`; a reject reopens the task and
spawns fine-grained fix tasks.

The queen contract's same-class rule: a third occurrence of one problem (three rejected
reviews of the same kind, three identical failures) is promoted to a convention —
written to `docs/CONVENTIONS.md` / `AGENTS.md` / an ADR, not just remembered in the chat.

### New configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `patrolIntervalMs` | `5000` (5 s) | queen/checkpoint patrol period; board reads are cached for 2 s |
| `notifyQueen` | `true` | inject the digest into the registered queen Session; `false` = pending list only |
| `anomalyDebounceMs` | `3000` | coalescing window before one digest is sent |
| `anomalyMax` | `50` | bound on the undelivered anomaly queue |
| `archReviewGraceMs` | `600000` (10 min) | grace before a done task without an `arch_review` event is flagged |
| `checkpointDrainMs` | `600000` (10 min) | minimum gap between drained-queue progress checkpoints |
| `checkpointIdleMs` | `600000` (10 min) | no-ready time before the idle progress checkpoint fires |
| `rolesBin` | `null` | executable for `hive roles` (umbrella `@d86e/hive`); falls back to `hiveBin` |

## Requirements

- DSH 0.2.2-rc.5 with the `desktop` or `web` profile — the version the plugin is
  developed against. Node 22.19 or newer.
- The [hive](https://github.com/d86e/hive) and
  [hive-tasks](https://github.com/d86e/hive-tasks) packages. `hive-tasks` and `hive`
  are called by their PATH names by default and retried through `npx` when the shell
  cannot find them; `tasksBin`/`hiveBin`/`rolesBin` pin an explicit executable instead.
- Repositories already initialised with Hive (`hive init`); auto-discovery only finds
  repositories that were initialised.
- The [Hive panel](https://github.com/d86e/dsh-hive-panel) **0.2.3 or newer**. It
  registers the queen conversation when a Session becomes the queen there (on `hive
  init`, or when opening an already-initialised repository in queen mode) and
  re-registers it on every panel access; without that registration the supervisor waits
  and dispatches nothing.

## Install

Install into the profile that boots the DSH host where the supervisor should run. Use the
`dsh` CLI of the same version as the DSH runtime (this plugin declares compatibility with
DSH 0.2.2-rc.5):

1. **Quit DSH Desktop completely.** The `desktop` profile belongs to the Desktop app and
   is locked while it runs. If the app has never been opened, start it once so it creates
   `~/.dsh/profiles/desktop/package.json`, then quit.

2. **Install the panel and the plugin into the profile.** `dsh` and `pnpm` must be on
   PATH; the command updates both `dependencies` and `dsh.profile.bundles`. The panel is
   required: it registers the queen Session and exposes the supervisor controls.

   ```bash
   dsh plugin --profile desktop add dsh-hive-panel dsh-hive-runner
   ```

   For a CLI profile such as `web`, use
   `dsh plugin --profile web add dsh-hive-panel dsh-hive-runner` and restart with
   `dsh web`.

3. Add your repositories to the `hive-runner` entry in that profile's
   `cordis.patch.yml`, restart DSH, and open an initialised repository in the Hive panel
   so the Session becomes the queen.

<details>
<summary>Manual profile edit (same result, only needed when the CLI is unavailable)</summary>

While DSH Desktop is not running, add `"dsh-hive-panel": "^1.0.0"` and
`"dsh-hive-runner": "^1.0.0"` to the profile's `dependencies`, add both names to
`dsh.profile.bundles`, then `cd ~/.dsh/profiles/desktop && pnpm install`.

</details>

## Five-minute quickstart

1. **Install** the panel and the plugin as above and restart DSH.
2. **Add one repository** to the `hive-runner` config entry:

   ```yaml
   - id: hive-runner
     name: dsh-hive-runner
     config:
       repos:
         - /absolute/path/to/your/repo
   ```

3. **Create a ready task** in that repository (the Hive CLI, from the repository root):

   ```bash
   hive tasks add --title "add token refresh" --role coder \
     --scope src/auth.ts --acceptance "npm test -- auth"
   ```

4. **Watch it run.** The supervisor ticks every 30 seconds, claims the task and starts a
   DSH subagent for it. The Hive panel shows the supervisor state and running agent count,
   and its agent-concurrency settings show the per-role limits with tasks waiting for a
   slot; the task moves to done when the agent commits and the acceptance command passes.
5. **Adjust the swarm.** Set the per-role agent limits in the panel's **Agent
   concurrency** settings (0 pauses a role); changes take effect on the next dispatch.
   To stop a repository, ask the queen to pause it (`hive_supervisor_control pause`) or
   list it under `paused` in the config and restart.

The supervisor keeps running with the panel closed. To stop all work, pause the
repository (queen or config) or remove it from `repos`.

## Changing the number of agents

The per-role limits are controlled from the **Hive panel**:

1. Open the Hive panel in DSH and open the repository's **Settings → Concurrency limit**
   (设置 → 并发上限) dialog.
2. Under **Agent concurrency** (智能体的并发上限) set the **Concurrency limit** (并发上限)
   for each role: how many live agents of that role may run in that repository at the same
   time. Use 0 to pause a role. The dialog also shows Running (运行) and Waiting (等待).
3. Changes take effect on the next dispatch (no restart, no plugin reload).
4. The value is saved to `<repo>/.hive/limits.json`, so it also survives DSH restarts.
   The file is plain JSON and **safe to commit** into the repository, which shares the same
   limits with every teammate and every machine. These are the persistent **base** limits.

   The queen may set a **runtime concurrency** below the cap through
   `hive_supervisor_control action=concurrency` (memory only). Dispatch uses
   `min(cap, runtime)`. Runtime resets to cap on restart or when the human changes
   the cap; the panel always edits the persistent cap.

The supervisor strip at the top of the Hive view shows the repository state (idle,
running, backoff, paused), the running agent count and a **resume** control. Pause stops
new work from being scheduled (tasks already running finish); resume makes the repository
eligible again on the next tick. Pausing is a queen decision (`hive_supervisor_control
pause` / `hive_intervene pause`) or a startup setting (`paused` in the config).

The concurrency dialog shows, per role, the configured limit, how many agents are running
right now and how many tasks are waiting for a slot. For a running task the panel exposes
the agent Session (so you can open that conversation), the start time and a heartbeat
warning when the agent has produced no commit/output for a while; stuck tasks are aborted
and failed at `cardTimeoutMs` (default 30 minutes).

## How many agents should I set?

The limits are user settings, not a hardcoded number. Small values (the default 5 per
role) keep token cost predictable. Only when you set the values very high does the
supervisor approximate "as many agents as ready tasks", because the real ceiling is DSH's
subagent capacity plus the model provider's rate limits:

- DSH's profile setting `subagent.maxActiveSubagents` (check your profile) caps how many
  subagents can exist at once across the whole app. If more tasks become ready than the
  capacity allows, they wait and are retried; no task is dropped.
- Token consumption grows roughly linearly with the number of concurrent agents. Measure a
  small repository first, then raise the numbers.
- If you want more parallelism than the default, raise both the panel limits and
  `subagent.maxActiveSubagents` (for example to 128), and confirm the provider rate limits.

## Configuration

Deployment defaults live in [`cordis.patch.yml`](cordis.patch.yml); the same keys are
accepted as plugin `config`. User-facing keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `repos` | `[]` | Absolute repository paths to drive |
| `autoDiscover` | `false` | Find initialised Hive repositories under `discoverRoots` |
| `discoverRoots` | `[]` | Roots to scan when auto-discovering; empty = parents of `repos` |
| `intervalMs` / `idleBackoffMs` | `30000` / `120000` | How often to look for work / how long to wait when a repository is empty |
| `maxConcurrentRepos` | `2` | How many repositories may work at the same time |
| `cardTimeoutMs` | `1800000` | Hard limit per task: abort the agent and fail the task at the deadline |
| `lessonPromptLimit` | `3` | Max scope-matched lessons injected into one worker prompt (top-k by weight) |
| `workerEffort` | `low` | Reasoning effort for a task without an explicit `effort` hint; explicit `none`/`off` lowers it and never falls back to `low`; hints apply only with the host model-selection capability, otherwise the worker inherits the parent and the run record notes the gap |
| `heartbeatWarnMs` / `heartbeatIntervalMs` | `300000` / `30000` | Mark a running agent as heartbeat-warn after this long without output / how often to check |
| `roleConcurrency` | `{ coder: 5, tester: 5 }` | Initial/fallback per-role agent limits |
| `defaultRoleConcurrency` | `5` | Fallback for roles not listed in `roleConcurrency` |
| `paused` | `[]` | Repositories paused at startup (absolute paths) |
| `agent` / `ttl` | `dsh` / `20m` | Claim identity / claim TTL. Keep `ttl` at least `cardTimeoutMs` so a long run does not outlive its claim; the TTL never aborts a running agent |
| `provider` | `spawn` | DSH subagent provider used for agents |
| `parentSession` | `null` | Legacy fallback parent for agents, used only when the registered queen Session is not live |
| `tasksBin` / `hiveBin` / `rolesBin` | `null` | Explicit `hive-tasks` / `hive` / `hive roles` executables (PATH name or absolute path). Default: the PATH name, retried once through `npx -y -p hive-tasks` / `npx -y -p hive-consensus` / `npx -y -p @d86e/hive` when missing; `rolesBin` falls back to `hiveBin` |
| `gitBin` | `git` | Git executable |
| `cliTimeoutMs` / `headTimeoutMs` / `acceptanceTimeoutMs` | `120000` / `30000` / `900000` | Command timeouts |
| `debug` | `false` | Verbose supervisor logging |

`roleConcurrency` is only the initial value and the fallback; the per-repository
**base** values in `.hive/limits.json` take precedence for the roles they contain.
A queen runtime value (memory only) below the persistent cap limits dispatch until it
is raised again or reset by a restart/cap change; the panel always edits the cap.
Repository-specific defaults can also be written in the config with absolute-path keys,
for example `{ "/abs/repo": { "coder": 3 } }`.

`hive-tasks` and `hive` are resolved from the DSH shell's `PATH` by default. When a
PATH lookup misses, the supervisor retries the same command once through `npx -y -p
<hive-tasks|hive-consensus>`; if that also fails, the error carries an install hint
(`npm i -g ...` plus the `tasksBin`/`hiveBin` key to set). First use needs network
access for npx to populate its cache; on an offline machine install the CLIs globally or
pin `tasksBin`/`hiveBin` to absolute paths. If DSH's shell service is unavailable the
plugin fails loudly instead of bypassing the sandbox.

Distributed nodes are configured per repository in `.hive/sync.json` — for example
`{"role":"worker","remote":"git@host:/srv/repo.git","name":"m2"}` — not in the plugin config.
Status then exposes `node { name, role, remote, online, lastSyncAt, lastSyncError, peers }` for
that repository, and `hive nodes list` shows the same view from the CLI. A worker without a
usable `hive sync` hook reports `hive sync once is not configured` and blocks dispatch.

## Architecture

```
DSH host process (alive as long as the app runs)
  dsh-hive-runner
   |
   +-- HiveSupervisor: tick every 30 s, per-repository backoff, pause/resume
   |     |
   |     +-- repository registry: config.repos, discovery, <repo>/.hive/limits.json
   |     +-- ready tasks: hive-tasks through DSH's shell seam (sandbox applies)
   |     +-- per-role queues: live-only slots, default 5, 0 pauses a role
   |     |
   |     +-- one task round
   |           claim -> DSH subagent -> commit + acceptance
   |                 -> verify -> done | fail on the Hive board
   |
   +-- Hive panel: supervisor strip (state, running count, resume)
   |     and agent-concurrency settings (per-role limits)
```

The supervisor owns the cadence (tick, backoff, persistence, pause state). A task's agent
is a normal DSH subagent; its commands and shell run through the harness under the
applicable sandbox policy.

## Relationship to the other Hive projects

| Project | What it does | How this plugin relates |
| --- | --- | --- |
| [hive](https://github.com/d86e/hive) | One CLI entry point: init, roles, tasks, plan, run, board, commit, stats, doctor | The supervisor reads state and tasks through the Hive CLIs |
| [hive-tasks](https://github.com/d86e/hive-tasks) | Tasks with dependencies, priority and acceptance | Ready tasks are fetched, claimed, completed or failed through it |
| [hive-consensus](https://github.com/d86e/hive-consensus) | Path announcements, presence board, freeze mode, shared lessons | `hive guard` publishes each agent's paths; overlaps are advisory and merge-on-commit resolves the concurrent writes |
| [hive-runner](https://github.com/d86e/hive-runner) | One execution round per invocation (`hive-run --once`) | This plugin uses the same round primitives, resident and DSH-native |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | Three-way merge at commit time | Agents' commits go through the repository hook like any other commit |
| [hive-panel](https://github.com/d86e/hive-panel) | Standalone read-only board outside DSH | Not needed; [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) is the DSH-native board |
| [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) | Hive view inside DSH Web | Required for queen registration; shows the supervisor status, edits the per-role limits and resumes a paused repository |

## Relation to `hive-run --watch`

`hive-run --watch` loops inside one CLI process over one repository. This plugin does
**not** invoke `--watch` and does not modify the `hive-runner` CLI: the supervisor owns
the cadence (tick every 30 s, back off when empty, persist per-role limits, resume from
the panel). `hive-run --once` still works manually; do not run it against a
repository while the supervisor is active on the same repository.

## FAQ and known limits

**How many agents run at once?** Per role and per repository, the configured limit (default
5) of live agents. Across repositories, at most `maxConcurrentRepos` drains run at the
same time; DSH's `subagent.maxActiveSubagents` is the hard ceiling below that. Tasks that
do not fit wait and are retried, so very large limits do not increase real throughput by
themselves, and token cost grows with concurrency.

**A task stays claimed but never starts.** A claim is taken right before its agent
starts; an agent that ends without a verdict can leave one behind. It expires after the
claim TTL (`ttl`, default 20m) and the task becomes claimable again. Keep `ttl` at least
`cardTimeoutMs` so a long run does not outlive its claim.

**A repository says it is waiting.** Agents are parented to the registered queen
Session. Until the panel registers it (`waiting: no-queen-session`) nothing is
dispatched; the supervisor waits instead of failing. Re-open the repository in the Hive
panel after a restart to restore the registration.

**A repository is paused and does not restart.** That is deliberate: auto-pause after
three consecutive failures, and a queen/config pause, both require an explicit resume
(the panel's resume control, `hive_supervisor_control resume`, or removing the path
from `paused`).

**Does it write without asking?** It claims tasks and commits through the normal Hive and
git flows of the repository. The acceptance command comes from the task, i.e. from the
repository; treat the repository as trusted input. A read-only deployment cannot claim or
write tasks.

**What survives a DSH restart?** Per-role limits (in `.hive/limits.json`) and the Hive
state (in git refs) survive. In-memory queues and the queen registration do not, and
the panel re-registers the queen Session on its next access. Claims left by the previous
supervisor process itself are recovered on the first tick: their announcements are
released and the tasks are reopened (`orphaned by supervisor restart`), so they do not
look in-progress for the whole claim TTL. Claims owned by other agents are left alone.

**Do I need the Hive panel?** Yes. The supervisor itself starts from `cordis.patch.yml`
alone, but nothing is dispatched until a live Session registers as the queen; the panel
is what registers it (on init/queen mode) and exposes the limits and resume controls.

## Development

```bash
npm test          # node --test test/*.test.js (197 tests)
npm run check     # node --check on index.js and lib/
npm pack --dry-run
```

The test suite is a pure shim (no DSH process, no real timers, no real CLI) and covers the
default five-per-role limits, live-only slot accounting with immediate refill, queued tasks
not counting against a slot, 0 pausing a role, persisted limits taking effect immediately
and surviving a restart, invalid limit updates being rejected, the state machine, task
round paths, discovery, the gate pipeline, queen-session dispatch and parenting, the
anomaly feed/patrol/notifier pipeline, arch-review and intervention events, the command
allowlist, and an architecture guard that the plugin never spawns child processes.

The protocol is specified in [SPEC.md](SPEC.md); implementation notes are in
[docs/DESIGN.md](docs/DESIGN.md).

## License

MIT © Tommy. See [LICENSE](LICENSE).
