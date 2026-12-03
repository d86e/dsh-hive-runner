/**
 * Dedicated host session used as the parent of every Hive card worker.
 *
 * Workers must not appear under the user's current chat session. At plugin
 * startup the supervisor creates its own Agent + Session through the host-side
 * `ctx.agents.create()` factory, titles it `Hive supervisor` through
 * `ctx.sessionTitle.rename()`, and parents every worker activation to it.
 *
 * If the host cannot create the session (no agent factory, session persistence
 * unavailable, plugin composition without agents, ...) the supervisor falls
 * back to a live agent (or the configured `parentSession`) and reports
 * `parentSource: "fallback"` in status. Creation is retried with a small
 * backoff so a transient startup race can still promote the supervisor to a
 * dedicated session.
 */
import { randomUUID } from 'node:crypto';

/** Session title shown in the host UI. */
export const SUPERVISOR_SESSION_TITLE = 'Hive supervisor';
/** Retry window for a failed creation attempt. */
export const DEFAULT_CREATE_RETRY_MS = 5_000;

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

export class SupervisorSession {
  /**
   * @param {object} options
   * @param {object} options.ctx cordis context
   * @param {object} [options.config] resolved plugin config (uses `cwd`)
   * @param {string} [options.title]
   * @param {(level: string, ...args: unknown[]) => void} [options.log]
   * @param {() => number} [options.now]
   * @param {number} [options.retryMs]
   */
  constructor({ ctx, config = {}, title = SUPERVISOR_SESSION_TITLE, log = () => {}, now = () => Date.now(), retryMs = DEFAULT_CREATE_RETRY_MS }) {
    this.ctx = ctx;
    this.config = config;
    this.title = title;
    this.log = log;
    this.now = now;
    this.retryMs = retryMs;
    /** @type {import('@deepseek-ai/dsh-agent').Agent | undefined} */
    this.agent = undefined;
    this.handle = undefined;
    this.sessionId = undefined;
    this.source = 'fallback';
    this.lastError = null;
    this.attemptedAt = -Infinity;
    this.creating = undefined;
  }

  /** Serializable status for the supervisor status payload. */
  status() {
    const alive = this.#alive();
    const degraded = this.source === 'dedicated' && !alive;
    return {
      source: degraded ? 'degraded' : this.source,
      sessionId: this.sessionId ?? null,
      title: this.source === 'dedicated' && alive ? this.title : null,
      alive,
      error: this.lastError ?? (degraded
        ? 'dedicated Hive supervisor session is no longer live; it will be recreated on the next dispatch'
        : null),
    };
  }

  #alive() {
    if (this.agent === undefined || this.sessionId === undefined) return false;
    const agents = this.ctx.get('agents');
    return typeof agents?.get === 'function' ? agents.get(this.sessionId) === this.agent : true;
  }

  /**
   * Ensure the dedicated session exists. Returns the parent Agent, or
   * `undefined` when the host cannot provide one (callers fall back).
   * Concurrent callers share one in-flight creation.
   * @returns {Promise<object | undefined>}
   */
  async ensure() {
    if (this.agent !== undefined && this.#alive()) return this.agent;
    if (this.creating !== undefined) return this.creating;
    if (this.agent === undefined && this.now() - this.attemptedAt < this.retryMs) return undefined;
    this.creating = this.#create().finally(() => {
      this.creating = undefined;
    });
    return this.creating;
  }

  async #create() {
    this.attemptedAt = this.now();
    try {
      const agents = this.ctx.get('agents');
      if (agents === undefined || typeof agents.create !== 'function') {
        throw new Error('ctx.agents.create is unavailable in this host composition');
      }
      const sessionId = randomUUID();
      const handle = await agents.create({
        sessionId,
        meta: { cwd: this.config.cwd ?? process.cwd() },
      });
      this.handle = handle;
      this.agent = handle.agent;
      this.sessionId = handle.agent?.session?.id ?? sessionId;
      try {
        const sessionTitle = this.ctx.get('sessionTitle');
        if (typeof sessionTitle?.rename === 'function') {
          sessionTitle.rename(handle.agent.session, this.title);
        }
      } catch (error) {
        // A title is cosmetic; the dedicated session still works without it.
        this.log('warn', 'could not title the dedicated Hive session', messageOf(error));
      }
      this.source = 'dedicated';
      this.lastError = null;
      this.log('info', 'created dedicated Hive supervisor session', this.sessionId);
      return this.agent;
    } catch (error) {
      this.agent = undefined;
      this.handle = undefined;
      this.sessionId = undefined;
      this.source = 'fallback';
      this.lastError = messageOf(error);
      this.log('warn', 'dedicated Hive supervisor session unavailable; falling back to a live agent', this.lastError);
      return undefined;
    }
  }

  /** Dispose the dedicated agent/session on plugin unload. */
  async dispose() {
    const handle = this.handle;
    this.handle = undefined;
    this.agent = undefined;
    this.sessionId = undefined;
    this.source = 'fallback';
    if (handle !== undefined && typeof handle.dispose === 'function') {
      try {
        await handle.dispose();
      } catch (error) {
        this.log('warn', 'could not dispose the dedicated Hive session', messageOf(error));
      }
    }
  }
}
