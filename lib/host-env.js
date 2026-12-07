/**
 * Scoped `HIVE_AGENT` / `HIVE_INSTANCE` injection for worker subagents.
 *
 * DSH's subagent seam runs workers in the host process and the model-facing
 * bash tool inherits ambient environment variables (grep/subprocess scrub only
 * credential-shaped and DSH_* names). The plugin therefore injects the identity
 * explicitly while a worker is alive, so the worker's `hive guard`,
 * `hive release`, `hive recall` and `git commit` commands agree with the
 * runner's own consensus calls.
 *
 * `HIVE_AGENT` is the shared runner identity; `HIVE_INSTANCE` distinguishes
 * the concurrent workers of one runner. hive-consensus falls back to the agent
 * name when `HIVE_INSTANCE` is unset, which would make two workers of the same
 * runner look like the same announcer and hide every overlap — so the runner
 * passes the card id as the per-card instance.
 *
 * The values are reference-counted; the previous environment is restored when
 * the last worker finishes. Several workers can be alive at once in one drain,
 * so the most recently acquired identity is the one visible to the model-facing
 * bash tool (the runner's own Hive commands always pass the identity explicitly).
 */

const holders = [];
let saved;

function remember() {
  return {
    agent: process.env.HIVE_AGENT,
    instance: process.env.HIVE_INSTANCE,
    eventActor: process.env.HIVE_EVENT_ACTOR,
    taskId: process.env.HIVE_TASK_ID,
    taskScope: process.env.HIVE_TASK_SCOPE,
  };
}

function apply(holder) {
  process.env.HIVE_AGENT = holder.agent;
  process.env.HIVE_INSTANCE = holder.instance;
  if (holder.eventActor === undefined) delete process.env.HIVE_EVENT_ACTOR;
  else process.env.HIVE_EVENT_ACTOR = holder.eventActor;
  if (holder.taskId === undefined) delete process.env.HIVE_TASK_ID;
  else process.env.HIVE_TASK_ID = holder.taskId;
  if (holder.taskScope === undefined) delete process.env.HIVE_TASK_SCOPE;
  else process.env.HIVE_TASK_SCOPE = holder.taskScope;
}

function restore(values) {
  if (values === undefined) return;
  if (values.agent === undefined) delete process.env.HIVE_AGENT;
  else process.env.HIVE_AGENT = values.agent;
  if (values.instance === undefined) delete process.env.HIVE_INSTANCE;
  else process.env.HIVE_INSTANCE = values.instance;
  if (values.eventActor === undefined) delete process.env.HIVE_EVENT_ACTOR;
  else process.env.HIVE_EVENT_ACTOR = values.eventActor;
  if (values.taskId === undefined) delete process.env.HIVE_TASK_ID;
  else process.env.HIVE_TASK_ID = values.taskId;
  if (values.taskScope === undefined) delete process.env.HIVE_TASK_SCOPE;
  else process.env.HIVE_TASK_SCOPE = values.taskScope;
}

/**
 * Set worker-only Hive environment for the duration of one worker:
 * `HIVE_AGENT`, `HIVE_INSTANCE`, `HIVE_EVENT_ACTOR`, `HIVE_TASK_ID`, and
 * `HIVE_TASK_SCOPE` (JSON array; `[]` when the task has no scope).
 * @param {string} agent claim identity
 * @param {string} [instance] per-card instance (the card id); defaults to the agent
 * @param {string} [eventActor] worker actor (e.g. worker:coder)
 * @param {string} [taskId] task id; defaults to the instance
 * @param {string[]} [scope] task scope paths
 * @returns {() => void} idempotent release
 */
export function acquireHiveAgentEnv(agent, instance, eventActor, taskId, scope) {
  if (typeof agent !== 'string' || agent.trim() === '') return () => {};
  const agentName = agent.trim();
  const instanceName = typeof instance === 'string' && instance.trim() !== '' ? instance.trim() : agentName;
  const taskName = typeof taskId === 'string' && taskId.trim() !== '' ? taskId.trim() : instanceName;
  const scoped = Array.isArray(scope) ? scope.filter((entry) => typeof entry === 'string') : [];
  if (holders.length === 0) saved = remember();
  const holder = {
    agent: agentName,
    instance: instanceName,
    eventActor: typeof eventActor === 'string' && eventActor.trim() !== '' ? eventActor.trim() : undefined,
    taskId: taskName,
    taskScope: JSON.stringify(scoped),
    released: false,
  };
  holders.push(holder);
  apply(holder);
  return () => {
    if (holder.released) return;
    holder.released = true;
    const index = holders.indexOf(holder);
    if (index !== -1) holders.splice(index, 1);
    if (holders.length === 0) {
      restore(saved);
      saved = undefined;
    } else {
      apply(holders[holders.length - 1]);
    }
  };
}

/** Current number of active worker env holders (diagnostics/tests). */
export function activeHiveAgentHolders() {
  return holders.length;
}
