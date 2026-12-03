/**
 * Scoped `HIVE_AGENT` injection for worker subagents.
 *
 * DSH's subagent seam runs workers in the host process and the model-facing
 * bash tool inherits ambient environment variables (grep/subprocess scrub only
 * credential-shaped and DSH_* names). The plugin therefore injects
 * `HIVE_AGENT` explicitly while a worker is alive, so the worker's
 * `git commit` and `hive` calls pass the merge-on-commit lease check instead of
 * printing "HIVE_AGENT is not set".
 *
 * The value is reference-counted; the previous value is restored when the last
 * worker finishes. All workers of one supervisor drain share the configured
 * claim identity, so overlapping holders agree in normal operation.
 */

let depth = 0;
let saved;

/**
 * Set `process.env.HIVE_AGENT` for the duration of one worker.
 * @param {string} agent claim identity
 * @returns {() => void} idempotent release
 */
export function acquireHiveAgentEnv(agent) {
  if (typeof agent !== 'string' || agent.trim() === '') return () => {};
  if (depth === 0) saved = process.env.HIVE_AGENT;
  depth += 1;
  process.env.HIVE_AGENT = agent;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    depth = Math.max(0, depth - 1);
    if (depth === 0) {
      if (saved === undefined) delete process.env.HIVE_AGENT;
      else process.env.HIVE_AGENT = saved;
      saved = undefined;
    }
  };
}

/** Current number of active worker env holders (diagnostics/tests). */
export function activeHiveAgentHolders() {
  return depth;
}
