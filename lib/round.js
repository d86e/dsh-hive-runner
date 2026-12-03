/**
 * One Hive round for one repository.
 *
 * A round mirrors the pre-supervisor behaviour: read ready cards, claim each
 * one, run it as a DSH subagent (the harness runs the agent; no child process
 * for the model), verify that HEAD moved and that the card's acceptance command
 * passes, then record done/fail with the Hive CLI. All Hive/git commands go
 * through the allowlisted `lib/commands.js` layer, hence through `ctx.shell`.
 *
 * The subagent seam requires a parent Agent. Tool-triggered rounds use the
 * calling agent; supervisor rounds use a live agent (or the configured
 * `parentSession`). When none exists the round defers (`hive/no-parent-agent`,
 * not a failure) instead of tearing the supervisor down.
 */
import { HiveCommandError, tail } from './commands.js';

/** A round-level failure that the supervisor may treat as deferrable. */
export class RoundError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'RoundError';
    this.code = code;
    this.deferrable = options.deferrable === true;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * Render the worker prompt for one card.
 * @param {object} card Hive task card
 * @returns {string}
 */
export function renderPrompt(card) {
  const lines = [
    '# Task ' + card.id + ': ' + card.title,
    '',
    'You are working as: ' + (card.role || 'worker') + '.',
    '',
  ];
  if (card.goal) lines.push('## Goal', card.goal, '');
  if (card.scope && card.scope.length) {
    lines.push('## Scope (edit only these paths)');
    for (const entry of card.scope) lines.push('- ' + entry);
    lines.push('');
  }
  if (card.acceptance) lines.push('## Acceptance (the runner will run this)', '    ' + card.acceptance, '');
  if (card.reason) lines.push('## Previous attempt failed with', card.reason, '');
  lines.push('## How to finish');
  lines.push('1. Edit only the scope paths.');
  lines.push('2. Commit before you exit: the runner checks that HEAD moved.');
  lines.push('3. Do not run hive-tasks done; the runner records it.');
  return lines.join('\n');
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Bind a round runner to the DSH runtime and the Hive command layer.
 * @param {{ ctx: object, config: object, commands: object }} options
 */
export function createRoundRunner({ ctx, config, commands }) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') {
    throw new TypeError('createRoundRunner: ctx with ctx.get() is required');
  }
  if (commands === undefined || commands === null) throw new TypeError('createRoundRunner: commands are required');

  function subagents() {
    const service = ctx.get('subagents');
    if (service === undefined || service === null) {
      throw new RoundError('hive/no-subagents', 'ctx.subagents is unavailable; the Hive supervisor cannot start card subagents');
    }
    return service;
  }

  /**
   * Resolve the Agent that owns subagent runs. Prefer the caller's agent (tool
   * calls); otherwise the explicitly pinned session, then any live agent.
   */
  function resolveParent(explicit) {
    if (explicit !== undefined && explicit !== null) return explicit;
    const agents = ctx.get('agents');
    if (config.parentSession) {
      const pinned = typeof agents?.get === 'function' ? agents.get(config.parentSession) : undefined;
      if (pinned !== undefined) return pinned;
      throw new RoundError(
        'hive/no-parent-agent',
        'parentSession ' + JSON.stringify(config.parentSession) + ' is not live; open that session or remove parentSession',
        { deferrable: true },
      );
    }
    const live = typeof agents?.list === 'function' ? agents.list() : [];
    if (live.length > 0) return live[0];
    throw new RoundError(
      'hive/no-parent-agent',
      'no live DSH agent to parent Hive subagent runs; open a session or set parentSession (deferred, not counted as a failure)',
      { deferrable: true },
    );
  }

  function assertProvider(providerName) {
    const service = subagents();
    const provider = typeof service.getProvider === 'function' ? service.getProvider(providerName) : undefined;
    if (provider === undefined) {
      throw new RoundError('hive/no-provider', 'no subagent provider named ' + JSON.stringify(providerName) + ' is registered');
    }
    return service;
  }

  async function verify({ repo, before, card, signal, session }) {
    const head = await commands.head(repo, { signal, session });
    if (head === before) return { ok: false, reason: 'no commit produced' };
    if (card.acceptance) {
      const result = await commands.acceptance(repo, card.acceptance, { signal, session });
      if (result.exitCode !== 0) {
        const detail = result.stderr.trim() !== '' ? result.stderr : result.stdout;
        return { ok: false, reason: 'acceptance failed: ' + tail(detail) };
      }
    }
    return { ok: true, head };
  }

  return {
    resolveParent,

    /** Ready cards for one repository. */
    async listReady(repo, { limit = config.concurrency, signal, session } = {}) {
      return commands.ready(repo, { limit, signal, session });
    },

    /**
     * Run the given cards serially inside one repository.
     * @param {{ repo: string, cards: object[], signal?: AbortSignal, parent?: object, session?: object, agent?: string, ttl?: string }} request
     * @returns {Promise<Array<{ id: string, state: 'done'|'failed'|'skipped', sha?: string, reason?: string }>>}
     */
    async runRound({ repo, cards, signal, parent, session, agent, ttl }) {
      if (typeof repo !== 'string' || repo === '') throw new TypeError('runRound: repo is required');
      if (!Array.isArray(cards) || cards.length === 0) return [];
      const service = assertProvider(config.provider);
      const owner = resolveParent(parent);
      const results = [];

      for (const snapshot of cards) {
        const id = snapshot?.id;
        if (typeof id !== 'string' || id === '') {
          results.push({ id: String(id), state: 'skipped', reason: 'card has no id' });
          continue;
        }
        let card = snapshot;
        try {
          const shown = await commands.show(repo, id, { signal, session });
          if (shown !== null && typeof shown === 'object') card = shown;
        } catch {
          // The ready snapshot is enough to render the prompt.
        }
        const before = await commands.head(repo, { signal, session });
        const claim = await commands.claim(repo, id, { signal, session, agent, ttl });
        if (claim.exitCode !== 0) {
          results.push({ id, state: 'skipped', reason: tail(claim.stderr || claim.stdout) || 'claim rejected' });
          continue;
        }

        let activation;
        try {
          activation = await service.startActivation({
            provider: config.provider,
            label: 'hive:' + id,
            prompt: [{ type: 'text', text: renderPrompt(card) }],
            cwd: repo,
            parent: owner,
            signal,
            delivery: 'caller',
          });
          const outcome = await activation.result;
          if (outcome.stopReason !== 'completed') {
            const detail = outcome.diagnostic ? ': ' + tail(outcome.diagnostic) : '';
            const reason = 'subagent stopped: ' + outcome.stopReason + detail;
            await commands.fail(repo, id, { reason, signal, session });
            results.push({ id, state: 'failed', reason });
            continue;
          }
          const verdict = await verify({ repo, before, card, signal, session });
          if (verdict.ok) {
            await commands.done(repo, id, { sha: verdict.head, verdict: 'pass', signal, session });
            results.push({ id, state: 'done', sha: verdict.head });
          } else {
            await commands.fail(repo, id, { reason: verdict.reason, signal, session });
            results.push({ id, state: 'failed', reason: verdict.reason });
          }
        } catch (error) {
          // Infrastructure failure: best-effort release the claim, then let the
          // supervisor record the round error and back off.
          if (activation === undefined) {
            await commands.fail(repo, id, { reason: 'runner error: ' + tail(messageOf(error)), signal, session }).catch(() => {});
          }
          throw error instanceof RoundError
            ? error
            : new RoundError('hive/round-failed', messageOf(error), { cause: error });
        } finally {
          if (activation !== undefined) {
            await Promise.resolve(activation.dispose?.()).catch(() => {});
          }
        }
      }
      return results;
    },
  };
}

export { HiveCommandError };
