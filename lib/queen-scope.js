/**
 * Mechanical repository scope for queen hive_* calls.
 *
 * A queen Session may only operate on the repository it lives in: the explicit
 * `repo` argument must resolve to its cwd, and an omitted repo defaults to cwd.
 * This is enforced in the registered tool wrapper before any tool body runs.
 *
 * @module dsh-hive-runner/queen-scope
 */
import path from 'node:path';

/** Exact rejection text (red-line requirement). */
export const QUEEN_REPO_SCOPE_MESSAGE = '女王只能操作自己所在的仓库';

/**
 * @param {{
 *   isQueen: boolean,
 *   cwd?: string | null,
 *   repo?: string | null,
 *   hasRepoParam?: boolean,
 * }} options
 * @returns {{ allowed: boolean, repo: string | null, message?: string }}
 */
export function enforceQueenRepoScope({ isQueen = false, cwd = null, repo = null, hasRepoParam = true } = {}) {
  if (isQueen !== true || hasRepoParam !== true) return { allowed: true, repo: repo ?? cwd ?? null };
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { allowed: false, repo: null, message: QUEEN_REPO_SCOPE_MESSAGE };
  }
  const own = path.resolve(cwd);
  const requested = typeof repo === 'string' && repo.trim() !== '' ? path.resolve(repo) : own;
  if (requested !== own) return { allowed: false, repo: requested, message: QUEEN_REPO_SCOPE_MESSAGE };
  return { allowed: true, repo: own };
}

export default enforceQueenRepoScope;
/**
 * Build the mechanical hive_* wrapper used by the plugin. Queen Sessions may
 * only pass a repo equal to their cwd; omitted repo defaults to cwd.
 * @param {{
 *   isQueenSession?: (sessionId: string) => boolean,
 *   resolveCwd?: (agent: object | undefined, session: object | undefined) => string | null,
 *   hasQueenRole?: (cwd: string) => boolean,
 *   isSuppressed?: (session: object) => boolean,
 *   onBlocked?: (info: object) => void,
 *   log?: (level: string, ...args: unknown[]) => void,
 * }} hooks
 * @returns {(name: string, parameters: object, args: object, exec?: object) => object}
 */
export function createQueenHiveScopeEnforcer({
  isQueenSession,
  resolveCwd,
  hasQueenRole,
  isSuppressed,
  onBlocked,
  log = () => {},
} = {}) {
  return function enforce(name, parameters, args, exec = {}) {
    if (typeof name !== 'string' || !name.startsWith('hive_')) return args;
    const session = exec?.agent?.session;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return args;
    let cwd = null;
    try {
      cwd = typeof resolveCwd === 'function' ? resolveCwd(exec.agent, session) : null;
    } catch {
      cwd = null;
    }
    let queen = false;
    try {
      queen = typeof isQueenSession === 'function' && isQueenSession(sessionId) === true;
    } catch {
      queen = false;
    }
    if (!queen && typeof hasQueenRole === 'function' && typeof cwd === 'string' && cwd !== '') {
      try {
        queen = hasQueenRole(cwd) === true;
      } catch {
        queen = false;
      }
    }
    if (!queen) return args;
    try {
      if (typeof isSuppressed === 'function' && isSuppressed(session) === true) return args;
    } catch {
      // Conservative: enforce scope.
    }
    const hasRepoParam = parameters !== null && typeof parameters === 'object'
      && Object.prototype.hasOwnProperty.call(parameters, 'repo');
    if (!hasRepoParam) return args;
    const repo = typeof args?.repo === 'string' ? args.repo : null;
    const scope = enforceQueenRepoScope({ isQueen: true, cwd, repo, hasRepoParam: true });
    if (!scope.allowed) {
      try {
        onBlocked?.({ tool: name, repo, cwd, at: new Date().toISOString() });
      } catch {
        // Counting must never change the veto.
      }
      log('warn', 'queen cross-repository tool call blocked:', name, 'cwd', cwd, 'repo', repo);
      throw new Error(QUEEN_REPO_SCOPE_MESSAGE);
    }
    return repo === null ? { ...(args ?? {}), repo: scope.repo } : args;
  };
}
