/**
 * Per-repository role concurrency with separate persistent cap and in-memory
 * runtime values.
 *
 * File: `<repo>/.hive/limits.json` (plain `{ role: n }`, safe to commit).
 *   - cap: human/panel/config value; persistent.
 *   - runtime: queen-selected 1..cap; memory only, never written to disk.
 *   - effective = min(cap, runtime); dispatch uses effective.
 *
 * A fresh process starts with runtime == cap. A human cap write clamps any
 * runtime above the new cap. Old structured limit files are read by their
 * `base` map for backward compatibility; overrides are not persisted anymore.
 *
 * @module dsh-hive-runner/limits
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

/** Keys an old panel wrote as queue counters; never role names. */
export const LEGACY_LIMIT_KEYS = new Set(['completed', 'inFlight', 'queued', 'pending', 'failed', 'running', 'total']);

/** Drop legacy queue counters from a validated role -> cap map. */
function stripLegacy(limits) {
  const clean = {};
  for (const [role, cap] of Object.entries(limits)) {
    if (!LEGACY_LIMIT_KEYS.has(role)) clean[role] = cap;
  }
  return clean;
}

/** Top-level role names from <repo>/.hive/roles.yaml (queen excluded). */
function rolesFromContractFiles(repo, io) {
  const names = new Set();
  try {
    const text = io.readFileSync(path.join(repo, '.hive', 'roles.yaml'), 'utf8');
    for (const line of String(text).split('\n')) {
      const match = /^([A-Za-z][A-Za-z0-9._-]*):\s*(?:#.*)?$/.exec(line);
      if (match === null) continue;
      const name = match[1];
      if (name !== 'queen' && ROLE_RE.test(name) && !LEGACY_LIMIT_KEYS.has(name)) names.add(name);
    }
  } catch {
    // No roles.yaml: fall back to the contract file names below.
  }
  if (names.size === 0) {
    try {
      for (const file of io.readdirSync(path.join(repo, '.hive', 'roles'))) {
        const match = /^([a-z][a-z0-9-]*)\.md$/.exec(file);
        if (match !== null && match[1] !== 'queen') names.add(match[1]);
      }
    } catch {
      // No roles directory either.
    }
  }
  return names;
}

function parseBase(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('limits file must be a role map or { base }');
  }
  // Legacy structured file: read only its persistent base; runtime is memory-only.
  if (Object.hasOwn(value, 'base')) return stripLegacy(validateRoleLimits(value.base ?? {}));
  if (Object.hasOwn(value, 'override')) return {};
  return stripLegacy(validateRoleLimits(value));
}

/**
 * Synchronous caps store with mtime-based hot reload plus an in-memory runtime map.
 */
export class RepoLimits {
  constructor(options = {}) {
    this.config = {
      roleConcurrency: options.roleConcurrency ?? {},
      repoRoleConcurrency: options.repoRoleConcurrency ?? {},
      defaultRoleConcurrency: options.defaultRoleConcurrency ?? 5,
    };
    this.io = options.io ?? fs;
    /** @type {Map<string, { mtimeMs: number | null, size: number, base: Record<string, number>, loaded: boolean, error: string | null }>} */
    this.cache = new Map();
    /** @type {Map<string, Map<string, number>>} repo -> role -> runtime (memory only) */
    this.runtime = new Map();
  }

  filePath(repo) {
    return path.join(repo, LIMITS_FILE);
  }

  #entry(repo) {
    let entry = this.cache.get(repo);
    if (entry === undefined) {
      entry = { mtimeMs: null, size: -1, base: {}, loaded: false, error: null };
      this.cache.set(repo, entry);
    }
    return entry;
  }

  /** Reload the persistent base when mtime/size changed. */
  refresh(repo) {
    const entry = this.#entry(repo);
    let stat;
    try {
      stat = this.io.statSync(this.filePath(repo));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        entry.mtimeMs = null;
        entry.size = -1;
        entry.base = {};
        entry.loaded = true;
        entry.error = null;
        return { limits: {}, base: {}, error: null };
      }
      entry.loaded = true;
      entry.error = 'cannot stat limits file: ' + String(error?.message ?? error);
      return { limits: entry.base, base: entry.base, error: entry.error };
    }
    if (entry.loaded && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) {
      return { limits: entry.base, base: entry.base, error: entry.error };
    }
    try {
      const base = parseBase(JSON.parse(this.io.readFileSync(this.filePath(repo), 'utf8')));
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
      const changed = entry.loaded;
      entry.base = base;
      entry.loaded = true;
      entry.error = null;
      if (changed) this.runtime.delete(repo);
      return { limits: base, base, error: null };
    } catch (error) {
      entry.mtimeMs = stat.mtimeMs;
      entry.size = stat.size;
      entry.loaded = true;
      entry.error = 'invalid limits file: ' + String(error?.message ?? error);
      return { limits: entry.base, base: entry.base, error: entry.error };
    }
  }

  /** Persisted human cap values only. */
  fileLimits(repo) {
    return this.refresh(repo).base;
  }

  baseLimits(repo) {
    return this.fileLimits(repo);
  }

  configuredLimit(repo, role) {
    return roleLimitForRepo(this.config, repo, role);
  }

  /** Persistent cap: base file > config > default. */
  capFor(repo, role) {
    this.refresh(repo);
    const entry = this.#entry(repo);
    return Object.hasOwn(entry.base, role) ? entry.base[role] : this.configuredLimit(repo, role);
  }

  #runtimeMap(repo, create = false) {
    let map = this.runtime.get(repo);
    if (map === undefined && create) {
      map = new Map();
      this.runtime.set(repo, map);
    }
    return map;
  }

  /** Queen-selected runtime, clamped to the current cap; defaults to cap. */
  runtimeFor(repo, role) {
    const cap = this.capFor(repo, role);
    const map = this.#runtimeMap(repo);
    const value = map?.get(role);
    if (!Number.isInteger(value)) return cap;
    return Math.max(0, Math.min(cap, value));
  }

  /** Effective dispatch value: min(cap, runtime). */
  limitFor(repo, role) {
    return Math.min(this.capFor(repo, role), this.runtimeFor(repo, role));
  }


  /**
   * Where the effective value comes from.
   * @returns {'runtime' | 'limits.json' | 'config' | 'default'}
   */
  sourceFor(repo, role) {
    const cap = this.capFor(repo, role);
    const runtime = this.runtimeFor(repo, role);
    if (runtime < cap) return 'runtime';
    const entry = this.#entry(repo);
    if (Object.hasOwn(entry.base, role)) return 'limits.json';
    const overrides = this.config.repoRoleConcurrency?.[repo];
    if (overrides !== undefined && Object.hasOwn(overrides, role)) return 'config';
    if (Object.hasOwn(this.config.roleConcurrency ?? {}, role)) return 'config';
    return 'default';
  }

  errorFor(repo) {
    return this.#entry(repo).error;
  }

  rolesFor(repo, extra = []) {
    const names = new Set([
      ...roleNamesForRepo(this.config, repo, extra),
      ...rolesFromContractFiles(repo, this.io),
      ...Object.keys(this.fileLimits(repo)),
      ...(this.#runtimeMap(repo)?.keys() ?? []),
    ]);
    return [...names];
  }

  /**
   * Human/panel cap write: merge into the persistent base, clamp runtime, and
   * write the plain map (no override section).
   * @param {string} repo
   * @param {Record<string, number>} roleLimits
   * @returns {Record<string, number>} the new base/cap map
   */
  write(repo, roleLimits) {
    const validated = validateRoleLimits(roleLimits);
    const base = { ...this.baseLimits(repo), ...validated };
    const file = this.filePath(repo);
    this.io.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.' + process.pid + '.tmp';
    this.io.writeFileSync(temporary, JSON.stringify(base, null, 2) + '\n');
    this.io.renameSync(temporary, file);
    const stat = this.io.statSync(file);
    this.cache.set(repo, { mtimeMs: stat.mtimeMs, size: stat.size, base, loaded: true, error: null });
    // A cap change resets that role's runtime to the new cap (the runtime default).
    const map = this.#runtimeMap(repo);
    if (map !== undefined) {
      for (const role of Object.keys(validated)) map.delete(role);
    }
    return base;
  }

  /**
   * Queen runtime write (memory only). Each value must be 1..cap.
   * @param {string} repo
   * @param {Record<string, number>} roleLimits
   * @returns {{ runtime: Record<string, number>, cap: Record<string, number>, effective: Record<string, number> }}
   */
  setRuntime(repo, roleLimits) {
    const validated = validateRoleLimits(roleLimits);
    for (const [role, value] of Object.entries(validated)) {
      const cap = this.capFor(repo, role);
      if (cap < 1) throw new RangeError('role ' + role + ' has cap 0; runtime cannot be set');
      if (value < 1) throw new RangeError('runtime.' + role + ' must be at least 1');
      if (value > cap) throw new RangeError('runtime.' + role + ' must be <= cap ' + String(cap));
    }
    const map = this.#runtimeMap(repo, true);
    for (const [role, value] of Object.entries(validated)) map.set(role, value);
    const status = this.statusFor(repo);
    return { runtime: status.runtime, cap: status.cap, effective: status.effective };
  }

  /** Reset runtime to caps (memory only). */
  clearRuntime(repo) {
    this.runtime.delete(repo);
  }

  /** Status view: persistent cap, runtime and effective dispatch values per role. */
  statusFor(repo) {
    this.refresh(repo);
    const roles = this.rolesFor(repo);
    const cap = {};
    const runtime = {};
    const effective = {};
    for (const role of roles) {
      cap[role] = this.capFor(repo, role);
      runtime[role] = this.runtimeFor(repo, role);
      effective[role] = this.limitFor(repo, role);
    }
    return { base: { ...this.#entry(repo).base }, cap, runtime, effective };
  }
}
