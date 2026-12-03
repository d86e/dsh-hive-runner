/**
 * One thin adapter over DSH's shell seam (`ctx.shell.resolve` + `execute`).
 *
 * The shell seam is the only execution path this plugin uses. Deliberately no
 * `node:child_process`: spawning directly would bypass the sandbox, the session
 * sandbox policy, credential scrubbing, output caps and cancellation (see
 * dsh-hive-panel/docs/RESEARCH.md §1).
 *
 * Agent-triggered calls (a tool run) pass the calling `session` so the session's
 * resolved sandbox policy applies. Agentless calls from the supervisor have no
 * session; the deployment default mode is kept, but the resolved policy's
 * workspace root is pinned to the repository being driven, otherwise
 * `workspace-write` would only allow writes under the DSH host cwd.
 */

/** Trusted in-process caller: parse a complete `--json` document, not a tool-sized tail. */
export const DEFAULT_STDOUT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * @param {{ ctx: object, config: { cliTimeoutMs?: number } }} options
 * @returns {(command: string, options?: object) => Promise<object>}
 */
export function createShellRunner({ ctx, config = {} }) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') {
    throw new TypeError('createShellRunner: ctx with ctx.get() is required');
  }
  const shell = ctx.get('shell');
  if (shell === undefined || shell === null) {
    throw new Error(
      'hive-runner: ctx.shell is unavailable; mount a bash executor (dsh-bash-sandbox / dsh-bash-local). '
      + 'Refusing to fall back to child_process because that bypasses the sandbox.',
    );
  }
  const sandboxPolicy = ctx.get('sandboxPolicy');
  const defaultTimeoutMs = config.cliTimeoutMs ?? 120_000;

  /**
   * Run one already-allowlisted command through the shell seam.
   * @param {string} command shell command string (the seam executes it with bash -c)
   * @param {{ workdir?: string, session?: object, signal?: AbortSignal, timeoutMs?: number, stdoutMaxBytes?: number, env?: Record<string, string> }} [options]
   * @returns {Promise<{ command: string, exitCode: number | null, signal: string | null, timedOut: boolean, aborted: boolean, stdout: string, stderr: string, sandbox?: object }>}
   */
  return async function run(command, options = {}) {
    const { workdir, session, signal } = options;
    const request = {
      command,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
      stdoutMaxBytes: options.stdoutMaxBytes ?? DEFAULT_STDOUT_MAX_BYTES,
    };
    if (workdir !== undefined) request.workdir = workdir;
    if (signal !== undefined) request.signal = signal;
    // Ordinary env entries are merged after credential scrubbing by the executor.
    if (options.env !== undefined) request.env = options.env;
    if (sandboxPolicy !== undefined && sandboxPolicy !== null) {
      const base = sandboxPolicy.resolve(session === undefined ? {} : { session });
      request.sandboxPolicy = session === undefined && workdir !== undefined
        ? { ...base, workspaceRoot: workdir }
        : base;
    }
    const spec = shell.resolve(request);
    const execution = await shell.execute(spec);
    const result = await execution.result();
    return {
      command: spec.command,
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      aborted: result.aborted,
      stdout: result.stdout?.text ?? '',
      stderr: result.stderr?.text ?? '',
      sandbox: result.sandbox,
    };
  };
}
