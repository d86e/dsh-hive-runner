/**
 * Per-repository runtime concurrency limits persisted on disk.
 *
 * File: `<repo>/.hive/limits.json` (a plain `{ role: n }` map).
 * Precedence for one role in one repository:
 *   persisted file entry  >  config.roleConcurrency (repo override)  >
 *   config.roleConcurrency (global role entry)  >  config.defaultRoleConcurrency.
 *
 * The config map is the initial/fallback value; the file is runtime state
 * written by `POST /api/hive-runner?op=limits` and re-read whenever its
 * mtime/size changes (hot reload at the start of every drain).
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROLE_RE, roleLimitForRepo, roleNamesForRepo } from './config.js';

/** Path of the per-repository limits file, relative to the repository root. */
export const LIMITS_FILE = path.join('.hive', 'limits.json');

/**
 * Validate a role -> limit object (0 pauses the role, 999 is the maximum).
 * @param {unknown} value
 * @returns {Record<string, number>}
 */
export function validateRoleLimits(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('roleLimits must be an object of role -> integer');
  }
  const limits = {};
  for (const [role, limit] of Object.entries(value)) {
    if (!ROLE_RE.test(role)) throw new TypeError('roleLimits role ' + JSON.stringify(role) + ' must match ' + ROLE_RE);
    if (!Number.isInteger(limit) || limit < 0 || limit > 999) {
      throw new TypeError('roleLimits.' + role + ' must be an integer in 0..999');
    }
    limits[role] = limit;
  }
  return limits;
}

/**
 * Synchronous limits store with mtime-based hot reload.
 */
export class RepoLimits {
  /**
   * @param {object} [options]
   * @param {Record<string, number>} [options.roleConcurrency] global role caps
   * @param {Record<string, Record<string, number>>} [options.repoRoleConcurrency] config repo overrides
   * @param {number} [options.defaultRoleConcurrency] fallback for unlisted roles
   * @param {typeof fs} [options.io] injectable fs for tests
   */
  constructor(options = {}) {
    this.config = {
      roleConcurrency: options.roleConcurrency ?? {},
      repoRoleConcurrency: options.repoRoleConcurrency ?? {},
      defaultRoleConcurrency: options.defaultRoleConcurrency ?? 5,
    };
    this.io = options.io ?? fs;
    /** @type {Map<string, { mtimeMs: number | null, size: number, limits: Record<string, number>, loaded: boolean, error: string | null }>} */
    this.cache = new Map();
  }

  /** @param {string} repo */
  filePath(repo) {
    return path.join(repo, LIMITS_FILE);
  }

  configuredLimit(repo, role) {
    return roleLimitForRepo(this.config, repo, role);
  }

  #entry(repo) {
    let entry = this.cache.get(repo);
    if (entry === undefined) {
      entry = { mtimeMs: null, size: -1, limits: {}, loaded: false, error: null };
      this.cache.set(repo, entry);
    }
    return entry;
  }

  /**
   * Reload the limits file when its mtime/size changed. Keeps the previous
   * known values on a parse/validation error and records `error`.
   * @param {string} repo
   * @returns {{ limits: Record<string, number>, error: string | null }}
   */
  refresh(repo) {
    const entry = this.#entry(repo);
    let stat;
    try {
      stat = this.io.statSync(this.filePath(repo));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        entry.mtimeMs = null;
        entry.size = -1;
        entry.limits = {};
        entry.loaded = true;
        entry.error = null;
        return { limits: {}, error: null };
      }
      entry.loaded = true;
      entry.error = 'cannot stat limits file: ' + String(error?.message ?? error);
      return { limits: entry.limits, error: entry.error };
    }
    if (entry.loaded && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) {
      return { limits: entry.limits, error: entry.error };
    }
    try {
      const parsed = JSON.parse(this.io.readFileSync(this.filePath(repo), 'utf8'));
      const limits = validateRoleLimits(parsed);
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
      entry.limits = limits;
      entry.loaded = true;
      entry.error = null;
      return { limits, error: null };
    } catch (error) {
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
      entry.loaded = true;
      entry.error = 'invalid limits file: ' + String(error?.message ?? error);
      return { limits: entry.limits, error: entry.error };
    }
  }

  /** Persisted values only (after a refresh). */
  fileLimits(repo) {
    return this.refresh(repo).limits;
  }

  /**
   * Where the effective limit came from: persisted limits.json, config, or default.
   * @param {string} repo
   * @param {string} role
   * @returns {'limits.json' | 'config' | 'default'}
   */
  sourceFor(repo, role) {
    const entry = this.#entry(repo);
    if (!entry.loaded) this.refresh(repo);
    const current = this.#entry(repo);
    if (Object.hasOwn(current.limits, role)) return 'limits.json';
    const overrides = this.config.repoRoleConcurrency?.[repo];
    if (overrides !== undefined && Object.hasOwn(overrides, role)) return 'config';
    if (Object.hasOwn(this.config.roleConcurrency ?? {}, role)) return 'config';
    return 'default';
  }

  /** Current reload error, if any. */
  errorFor(repo) {
    return this.#entry(repo).error;
  }

  /**
   * Effective limit for one role: persisted file > config > default.
   * @param {string} repo
   * @param {string} role
   * @returns {number}
   */
  limitFor(repo, role) {
    const entry = this.#entry(repo);
    if (!entry.loaded) this.refresh(repo);
    const current = this.#entry(repo);
    if (Object.hasOwn(current.limits, role)) return current.limits[role];
    return this.configuredLimit(repo, role);
  }

  /** Roles worth reporting for a repository: config roles, file keys, extras. */
  rolesFor(repo, extra = []) {
    const names = new Set([
      ...roleNamesForRepo(this.config, repo, extra),
      ...Object.keys(this.fileLimits(repo)),
    ]);
    return [...names];
  }

  /**
   * Merge role limits into the persisted file (atomic write) and return the
   * new persisted map. Callers use `limitFor` for the effective values.
   * @param {string} repo
   * @param {Record<string, number>} roleLimits
   * @returns {Record<string, number>}
   */
  write(repo, roleLimits) {
    const validated = validateRoleLimits(roleLimits);
    const current = this.fileLimits(repo);
    const merged = { ...current, ...validated };
    const file = this.filePath(repo);
    this.io.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.' + process.pid + '.tmp';
    this.io.writeFileSync(temporary, JSON.stringify(merged, null, 2) + '\n');
    this.io.renameSync(temporary, file);
    const stat = this.io.statSync(file);
    this.cache.set(repo, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      limits: merged,
      loaded: true,
      error: null,
    });
    return merged;
  }
}
