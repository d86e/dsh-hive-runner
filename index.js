/**
 * dsh-hive-runner — DSH host half for Hive.
 *
 * Owns:
 *   - `HiveSupervisor`: a resident, repository-scoped scheduler (Cordis service +
 *     effect-owned timer) that keeps taking Hive cards while the Web UI is closed;
 *   - `GET /api/hive-runner?op=status`, `POST ?op=pause|resume`: observability and
 *     manual control over the same-origin Connection Fetch route;
 *   - four model-facing tools: run one round now, read ready cards, read the
 *     board, read supervisor status.
 *
 * Everything the supervisor/tool does with a shell goes through `ctx.shell`
 * (allowlisted `hive-tasks ready|claim|show|done|fail`, fixed `git rev-parse
 * HEAD`, and a card's own acceptance command). This plugin never imports
 * `node:child_process`: direct spawning would bypass the sandbox, the session
 * sandbox policy, credential scrubbing, output caps and cancellation.
 * Card workers are DSH subagents (`ctx.subagents`), not child processes.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';

import { createCommands } from './lib/commands.js';
import { normalizeRepoKey, resolveConfig } from './lib/config.js';
import { discoverRepos } from './lib/discover.js';
import { createHiveRunnerRoute } from './lib/http.js';
import { RepoLimits } from './lib/limits.js';
import { drainQueue } from './lib/queue.js';
import { createRoundRunner } from './lib/round.js';
import { HiveSupervisor } from './lib/supervisor.js';
import { SupervisorSession } from './lib/supervisor-session.js';

export const name = 'hive-runner';
/** Host services that must exist before the plugin loads. */
export const inject = ['tools', 'shell', 'subagents'];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config);
  const commands = createCommands({ ctx, config: resolved });
  const limits = new RepoLimits({
    roleConcurrency: resolved.roleConcurrency,
    repoRoleConcurrency: resolved.repoRoleConcurrency,
    defaultRoleConcurrency: resolved.defaultRoleConcurrency,
  });
  const log = (level, ...args) => {
    const write = console[level];
    if (typeof write === 'function') write.call(console, '[hive-runner]', ...args);
    else console.warn('[hive-runner]', ...args);
  };
  // Every worker is parented to this dedicated host session, not to the user's
  // current chat. Creation is attempted in the background; the round runner
  // falls back to a live agent only if the host cannot create it.
  const supervisorSession = new SupervisorSession({ ctx, config: resolved, log });
  let parentProviderImpl;
  const runner = createRoundRunner({
    ctx,
    config: resolved,
    commands,
    limitFor: (repo, role) => limits.limitFor(repo, role),
    parentProvider: (explicit) => parentProviderImpl(explicit),
    log,
  });
  parentProviderImpl = async (explicit) => {
    const agent = await supervisorSession.ensure();
    if (agent !== undefined && agent !== null) {
      return { agent, source: 'dedicated', sessionId: supervisorSession.sessionId };
    }
    const fallback = runner.resolveParent(explicit);
    return {
      agent: fallback,
      source: 'fallback',
      sessionId: fallback?.session?.id ?? fallback?.id,
    };
  };

  const supervisor = new HiveSupervisor({
    repos: resolved.repos,
    paused: resolved.paused,
    intervalMs: resolved.intervalMs,
    idleBackoffMs: resolved.idleBackoffMs,
    maxConcurrentRepos: resolved.maxConcurrentRepos,
    maxConsecutiveFailures: resolved.maxConsecutiveFailures,
    roleConcurrency: resolved.roleConcurrency,
    repoRoleConcurrency: resolved.repoRoleConcurrency,
    defaultRoleConcurrency: resolved.defaultRoleConcurrency,
    limits,
    capacityRetryMs: resolved.capacityRetryMs,
    autoDiscover: resolved.autoDiscover,
    discoverIntervalMs: resolved.discoverIntervalMs,
    discover: resolved.autoDiscover
      ? () => discoverRepos({ roots: resolved.discoverRoots, depth: resolved.discoverDepth })
      : undefined,
    listReady: runner.listReady,
    runCard: runner.runCard,
    preflight: runner.preflight,
    activeRuns: (repo) => runner.activeRuns(repo),
    supervisorInfo: () => supervisorSession.status(),
    readMode: (repo) => commands.mode(repo),
    logger: console,
    debug: resolved.debug,
  });

  // Cordis service + effect-owned timer: the supervisor follows the plugin's
  // lifecycle (host composition), not any browser tab.
  ctx.provide('hiveSupervisor', supervisor);
  ctx.effect(() => {
    supervisor.start();
    return () => supervisor.stop();
  });
  // Create and keep the dedicated supervisor session alive with the plugin
  // lifecycle. This does not depend on any user session; while it is missing
  // the retry timer keeps trying and status reports source=degraded/fallback.
  ctx.effect(() => {
    void supervisorSession.ensure();
    const retry = setInterval(() => {
      void supervisorSession.ensure();
    }, 30_000);
    retry.unref?.();
    return async () => {
      clearInterval(retry);
      await supervisorSession.dispose();
    };
  });

  // Optional: the Web/desktop composition provides `connection`. In a headless
  // CLI composition without it the supervisor still runs and the tools work.
  ctx.inject(['connection'], (scope) => scope.connection.fetch.register(createHiveRunnerRoute(supervisor)));

  if (resolved.debug) {
    console.info('[hive-runner] repositories:', resolved.repos.length, 'autoDiscover:', resolved.autoDiscover);
  }

  /** Resolve the repository a tool call should act on. */
  function repoOf(args = {}) {
    if (args.repo === undefined || args.repo === null || args.repo === '') return resolved.cwd;
    const key = normalizeRepoKey(String(args.repo));
    if (supervisor.hasRepo(key) || key === resolved.cwd) return key;
    throw new Error(
      'repo ' + JSON.stringify(key) + ' is not a configured Hive repository; '
      + 'add it to config.repos or use the configured cwd ' + JSON.stringify(resolved.cwd),
    );
  }

  ctx.tools.register(defineTool({
    name: 'hive_run_round',
    description:
      'Run one Hive round now in one repository: fetch every ready card and run card workers bounded by the '
      + 'effective per-role limits (config + <repo>/.hive/limits.json), verify the commit and the card acceptance, '
      + 'then record done or fail. DSH subagent capacity rejections stay queued and are retried, not dropped. '
      + 'Returns per-card results and per-role state as JSON. The resident supervisor runs these rounds on its own schedule.',
    parameters: {
      repo: { type: 'string', description: 'Repository path. Default: the configured cwd.' },
      ttl: { type: 'string', description: 'Claim TTL, for example 5m.' },
      agent: { type: 'string', description: 'Identity used for claims. Default: config.agent.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const signal = exec?.signal;
      const session = exec?.agent?.session;
      runner.preflight(repo);
      const cards = await runner.listReady(repo, { signal, session });
      const outcome = await drainQueue({
        queue: cards.map((card) => ({ role: card.role, card, claimed: false })),
        roleNames: limits.rolesFor(repo, cards.map((card) => card.role)),
        limitFor: (role) => limits.limitFor(repo, role),
        runCard: (item) => runner.runCard({
          repo,
          card: item.card,
          claimed: item.claimed === true,
          signal,
          session,
          parent: exec?.agent,
          agent: args.agent,
          ttl: args.ttl,
        }),
        capacityRetryMs: resolved.capacityRetryMs,
        signal,
      });
      if (outcome.error !== undefined) throw outcome.error;
      return JSON.stringify({
        repo,
        results: outcome.results,
        state: outcome.state,
        queued: outcome.queue.length,
      }, null, 2);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'hive_tasks_ready',
    description: 'List the Hive task cards that are ready right now in one repository, best first.',
    parameters: {
      repo: { type: 'string', description: 'Repository path. Default: the configured cwd.' },
      role: { type: 'string', description: 'Filter by Hive role, for example coder or tester.' },
      limit: { type: 'number', description: 'Maximum number of cards.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const cards = await commands.ready(repo, {
        limit: args.limit,
        role: args.role,
        signal: exec?.signal,
        session: exec?.agent?.session,
      });
      return JSON.stringify(cards, null, 2);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'hive_board',
    description: 'Show which agents are on the Hive board right now in one repository.',
    parameters: {
      repo: { type: 'string', description: 'Repository path. Default: the configured cwd.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const board = await commands.board(repo, { signal: exec?.signal, session: exec?.agent?.session });
      return JSON.stringify(board, null, 2);
    },
  }));

  ctx.tools.register(defineTool({
    name: 'hive_supervisor_status',
    description:
      'Show the resident Hive supervisor state: per-repository state (idle/running/backoff/paused), '
      + 'last round time, last error, in-flight flag and pause reason. Same data as GET /api/hive-runner?op=status.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => JSON.stringify(supervisor.status(), null, 2),
  }));
}
