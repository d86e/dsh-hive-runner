/**
 * In-runner task-board cache keyed by refs/hive/v1/tasks.
 *
 * The board and gate/lease queries reuse the last materialized task list until
 * the tasks ref SHA moves. A missing ref or unreadable repository falls back to
 * the provided loader; the cache never invents empty boards.
 */
/**
 * Cache key for the ready list: the task ref alone is not enough. Freeze mode
 * (hive mode freeze) and per-role caps (cap 0 filters cards in listReady) change
 * which tasks are ready without touching the tasks ref; keying only by the tasks
 * SHA kept a frozen/empty ready list after unfreezing.
 */
export function readyCacheKey(tasksSha, modeSha, capSignature) {
  if (typeof tasksSha !== "string" || tasksSha === "") return null;
  return [tasksSha, String(modeSha ?? ""), String(capSignature ?? "")].join("|");
}

export class TaskIndexCache {
  /**
   * @param {{ readSha: (repo: string) => Promise<string|null>, load: (repo: string, options: object) => Promise<object[]>, now?: Function }} options
   */
  constructor({ readSha, load, now = () => Date.now() } = {}) {
    if (typeof readSha !== 'function') throw new TypeError('TaskIndexCache: readSha is required');
    if (typeof load !== 'function') throw new TypeError('TaskIndexCache: load is required');
    this.readSha = readSha;
    this.load = load;
    this.now = now;
    this.cache = new Map();
    this.stats = { hits: 0, misses: 0, fallbacks: 0 };
  }

  /**
   * @param {string} repo
   * @param {{ force?: boolean, [key: string]: unknown }} [options]
   * @returns {Promise<object[]>}
   */
  async get(repo, options = {}) {
    let sha = null;
    try {
      sha = await this.readSha(repo);
    } catch {
      sha = null;
    }
    if (typeof sha !== 'string' || sha === '') {
      // No index/ref available: always fall back to the loader.
      this.stats.fallbacks += 1;
      return this.load(repo, options);
    }
    const cached = this.cache.get(repo);
    if (options.force !== true && cached !== undefined && cached.sha === sha) {
      this.stats.hits += 1;
      return cached.tasks;
    }
    const tasks = await this.load(repo, options);
    this.cache.set(repo, { sha, tasks, at: this.now() });
    this.stats.misses += 1;
    return tasks;
  }

  invalidate(repo) {
    this.cache.delete(repo);
  }

  statsFor(repo) {
    return this.cache.get(repo) ?? null;
  }
}
