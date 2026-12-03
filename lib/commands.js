/**
 * Allowlisted Hive CLI commands.
 *
 * Every command is built from fixed argv templates; user/card-controlled values
 * are validated by regular expression and shell-quoted before they enter the
 * `bash -c` string the shell seam takes. The supervisor only ever runs
 * `hive-tasks ready|claim|show|done|fail`, the hive-consensus
 * `hive guard|release|renew|mode|recall` verbs (plus fixed `git rev-parse HEAD`
 * and a card's own acceptance command).
 *
 * No `node:child_process` here: execution goes through `lib/shell.js`.
 */
import { ROLE_RE } from './config.js';
import { createShellRunner } from './shell.js';

/** A coded failure from the Hive command layer. */
export class HiveCommandError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'HiveCommandError';
    this.code = code;
    this.details = details;
  }
}

export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TTL_RE = /^\d{1,4}[smhd]$/;
export const SHA_RE = /^[0-9a-f]{7,64}$/;

/** npm package(s) behind each Hive bin; used only when the PATH name is missing. */
export const BIN_PACKAGES = Object.freeze({
  tasks: Object.freeze(['hive-tasks']),
  hive: Object.freeze(['hive-consensus']),
});

/** The executable name inside each published package. */
const BIN_EXECUTABLES = Object.freeze({ tasks: 'hive-tasks', hive: 'hive' });

/** Which Hive bin a verb uses; null verbs (git, the card's own acceptance) cap no fallback. */
const VERB_BINS = Object.freeze({
  ready: 'tasks',
  claim: 'tasks',
  show: 'tasks',
  done: 'tasks',
  fail: 'tasks',
  board: 'hive',
  guard: 'hive',
  release: 'hive',
  renew: 'hive',
  mode: 'hive',
  recall: 'hive',
  head: null,
  acceptance: null,
});

/** POSIX single-quote one argv token. */
export function quote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

/** Last `max` characters of command output, collapsed to one line. */
export function tail(text, max = 300) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  return normalized.length <= max ? normalized : '…' + normalized.slice(-max);
}

function needMatch(re, value, name) {
  if (typeof value !== 'string' || !re.test(value)) {
    throw new HiveCommandError('hive/invalid-argument', name + ' must match ' + re);
  }
  return value;
}

/** Non-empty, shell-quoted path / scope-key list for hive-consensus verbs. */
function scopeArgs(paths, name) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new HiveCommandError('hive/invalid-argument', name + ' needs at least one path/scope key');
  }
  const keys = paths
    .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
    .map((entry) => entry.trim());
  if (keys.length === 0) throw new HiveCommandError('hive/invalid-argument', name + ' needs a non-empty path/scope key');
  return keys.map(quote).join(' ');
}

/**
 * Build one allowlisted shell command string.
 * @param {'ready'|'claim'|'show'|'done'|'fail'|'board'|'head'|'acceptance'|'guard'|'release'|'renew'|'mode'|'recall'} verb
 * @param {Record<string, unknown>} [args]
 * @param {{ tasks?: string, hive?: string, git?: string }} [bins]
 * @returns {string}
 */
export function buildCommand(verb, args = {}, bins = {}) {
  const tasks = bins.tasks ?? 'hive-tasks';
  const hive = bins.hive ?? 'hive';
  const git = bins.git ?? 'git';
  switch (verb) {
    case 'ready': {
      const limit = args.limit;
      if (limit !== undefined && limit !== null && (!Number.isInteger(limit) || limit <= 0 || limit > 10_000)) {
        throw new HiveCommandError('hive/invalid-argument', 'ready.limit must be an integer in 1..10000');
      }
      const role = args.role === undefined || args.role === null ? null : needMatch(ROLE_RE, args.role, 'ready.role');
      const limitFlag = limit === undefined || limit === null ? '' : ' --limit ' + String(limit);
      return tasks + ' ready --json' + limitFlag + (role === null ? '' : ' --role ' + quote(role));
    }
    case 'claim': {
      const id = needMatch(ID_RE, args.id, 'claim.id');
      const agent = needMatch(AGENT_RE, args.agent, 'claim.agent');
      const ttl = needMatch(TTL_RE, args.ttl, 'claim.ttl');
      return tasks + ' claim ' + quote(id) + ' --agent ' + quote(agent) + ' --ttl ' + quote(ttl);
    }
    case 'show': {
      const id = needMatch(ID_RE, args.id, 'show.id');
      return tasks + ' show ' + quote(id) + ' --json';
    }
    case 'done': {
      const id = needMatch(ID_RE, args.id, 'done.id');
      const sha = needMatch(SHA_RE, args.sha, 'done.sha');
      const verdict = args.verdict ?? 'pass';
      if (verdict !== 'pass' && verdict !== 'fail') {
        throw new HiveCommandError('hive/invalid-argument', 'done.verdict must be pass or fail');
      }
      return tasks + ' done ' + quote(id) + ' --sha ' + quote(sha) + ' --verdict ' + quote(verdict);
    }
    case 'fail': {
      const id = needMatch(ID_RE, args.id, 'fail.id');
      const reason = args.reason === undefined || args.reason === null ? 'runner failure' : String(args.reason);
      return tasks + ' fail ' + quote(id) + ' --reason ' + quote(reason.slice(0, 1000));
    }
    case 'board':
      return hive + ' board --json';
    case 'guard': {
      const keys = scopeArgs(args.paths, 'guard.paths');
      const agent = ' --agent ' + quote(needMatch(AGENT_RE, args.agent, 'guard.agent'));
      const task = args.id === undefined || args.id === null ? '' : ' --task ' + quote(needMatch(ID_RE, args.id, 'guard.id'));
      const ttl = args.ttl === undefined || args.ttl === null ? '' : ' --ttl ' + quote(needMatch(TTL_RE, args.ttl, 'guard.ttl'));
      return hive + ' guard ' + keys + agent + task + ttl + ' --json';
    }
    case 'release':
      return hive + ' release ' + scopeArgs(args.paths, 'release.paths')
        + (args.agent === undefined || args.agent === null ? '' : ' --agent ' + quote(needMatch(AGENT_RE, args.agent, 'release.agent')));
    case 'renew':
      return hive + ' renew ' + scopeArgs(args.paths, 'renew.paths')
        + ' --agent ' + quote(needMatch(AGENT_RE, args.agent, 'renew.agent'))
        + ' --ttl ' + quote(needMatch(TTL_RE, args.ttl, 'renew.ttl'));
    case 'mode':
      return hive + ' mode';
    case 'recall': {
      if (typeof args.query !== 'string' || args.query.trim() === '') {
        throw new HiveCommandError('hive/invalid-argument', 'recall.query must be a non-empty string');
      }
      return hive + ' recall ' + quote(args.query.trim()) + ' --json';
    }
    case 'head':
      return git + ' rev-parse HEAD';
    case 'acceptance': {
      if (typeof args.command !== 'string' || args.command.trim() === '') {
        throw new HiveCommandError('hive/invalid-argument', 'acceptance.command must be a non-empty string');
      }
      return 'sh -c ' + quote(args.command);
    }
    default:
      throw new HiveCommandError('hive/unknown-command', 'unknown Hive command ' + JSON.stringify(verb));
  }
}

/**
 * The npx fallback for one allowlisted command: the same argv, prefixed with
 * `npx -y -p <published package> ... <bin>`. Only a bare PATH name gets a
 * fallback; an explicitly configured absolute path is the operator's choice.
 * @param {'ready'|'claim'|'show'|'done'|'fail'|'board'|'head'|'acceptance'|'guard'|'release'|'renew'|'mode'|'recall'} verb
 * @param {Record<string, unknown>} [args]
 * @param {{ tasks?: string, hive?: string, git?: string }} [bins]
 * @returns {string | null} the fallback command string, or null when none applies.
 */
export function npxFallbackCommand(verb, args = {}, bins = {}) {
  const key = VERB_BINS[verb];
  if (key === undefined || key === null) return null;
  const executable = typeof bins[key] === 'string' && bins[key] !== '' ? bins[key] : BIN_EXECUTABLES[key];
  if (executable.includes('/') || executable.includes('\\')) return null;
  const packages = BIN_PACKAGES[key];
  if (packages === undefined) return null;
  const prefix = ['npx', '-y', ...packages.flatMap((pkg) => ['-p', pkg]), BIN_EXECUTABLES[key]].map(quote).join(' ');
  const command = buildCommand(verb, args, bins);
  return prefix + command.slice(executable.length);
}

/** True when a shell result means the executable itself was missing. */
export function missingBinary(result) {
  if (result === undefined || result === null) return false;
  if (result.exitCode === 127) return true;
  return /command not found|: not found|No such file or directory/i.test(String(result.stderr ?? ''));
}

/** Actionable install hint for a bin whose PATH name and npx fallback both failed. */
export function missingBinaryHint(verb, bins = {}) {
  const key = VERB_BINS[verb];
  if (key === undefined || key === null) return null;
  const configured = typeof bins[key] === 'string' && bins[key] !== '' ? bins[key] : BIN_EXECUTABLES[key];
  const packages = BIN_PACKAGES[key];
  const configKey = key === 'tasks' ? 'tasksBin' : 'hiveBin';
  return '[hive-runner] ' + configured + ' was not found on the shell PATH and the npx fallback did not run it; '
    + 'install it with "npm i -g ' + packages.join(' ') + '" or set ' + configKey + '.';
}

/** Append one diagnostic line to a result's stderr without dropping the CLI output. */
export function appendStderr(result, line) {
  const stderr = String(result.stderr ?? '');
  return { ...result, stderr: stderr === '' ? line : stderr.replace(/\s+$/, '') + '\n' + line };
}

function parseJson(text, label) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new HiveCommandError('hive/bad-json', label + ' did not return JSON: ' + tail(trimmed));
  }
}

function failure(result, label) {
  const detail = result.stderr.trim() !== '' ? result.stderr : result.stdout;
  return new HiveCommandError(
    'hive/exec-failed',
    label + ' exited ' + String(result.exitCode) + (result.timedOut ? ' (timed out)' : '') + ': ' + tail(detail),
    { command: result.command, exitCode: result.exitCode, timedOut: result.timedOut, stdout: result.stdout, stderr: result.stderr },
  );
}

/**
 * Bind the command allowlist to one shell runner and one config.
 * @param {{ ctx: object, config: object }} options
 */
export function createCommands({ ctx, config }) {
  const run = createShellRunner({ ctx, config });
  const bins = { tasks: config.tasksBin, hive: config.hiveBin, git: config.gitBin };

  /** Execute one allowlisted verb. @returns {Promise<object>} the raw shell result */
  async function execute(verb, args, options = {}) {
    const command = buildCommand(verb, args, bins);
    // Every Hive/git command carries the claim identity explicitly. Per-card
    // Hive calls also carry a per-card `HIVE_INSTANCE` (the card id), so
    // concurrent workers of one runner are distinct announcers on the consensus
    // board instead of looking like the same instance.
    const env = { HIVE_AGENT: options.agent ?? config.agent };
    const instance = typeof options.instance === 'string' ? options.instance.trim() : '';
    if (instance !== '') env.HIVE_INSTANCE = instance;
    const shellOptions = {
      workdir: options.repo,
      signal: options.signal,
      session: options.session,
      timeoutMs: options.timeoutMs ?? config.cliTimeoutMs,
      env: { ...env, ...(options.env ?? {}) },
    };
    let result = await run(command, shellOptions);
    if (!missingBinary(result)) return result;
    const fallback = npxFallbackCommand(verb, args, bins);
    if (fallback === null) {
      const hint = missingBinaryHint(verb, bins);
      return hint === null ? result : appendStderr(result, hint);
    }
    result = await run(fallback, shellOptions);
    if (!missingBinary(result)) return result;
    const hint = missingBinaryHint(verb, bins);
    return hint === null ? result : appendStderr(result, hint);
  }

  return {
    /** Raw shell runner (used by tests and diagnostics). */
    run,
    /** `hive-tasks ready --json [--limit N] [--role R]` -> parsed card array. */
    async ready(repo, options = {}) {
      const result = await execute('ready', { limit: options.limit, role: options.role }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks ready');
      const cards = parseJson(result.stdout, 'hive-tasks ready');
      if (cards === null) return [];
      if (!Array.isArray(cards)) throw new HiveCommandError('hive/bad-json', 'hive-tasks ready returned a non-array');
      return cards;
    },
    /** Raw claim result: a non-zero exit means the card is contended/stale, not a supervisor failure. */
    async claim(repo, id, options = {}) {
      return execute('claim', {
        id,
        agent: options.agent ?? config.agent,
        ttl: options.ttl ?? config.ttl,
      }, { ...options, repo });
    },
    /** `hive-tasks show <id> --json` -> parsed card (null when the CLI prints nothing). */
    async show(repo, id, options = {}) {
      const result = await execute('show', { id }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks show ' + id);
      return parseJson(result.stdout, 'hive-tasks show');
    },
    async done(repo, id, options = {}) {
      const result = await execute('done', { id, sha: options.sha, verdict: options.verdict ?? 'pass' }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks done ' + id);
      return result;
    },
    async fail(repo, id, options = {}) {
      const result = await execute('fail', { id, reason: options.reason }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks fail ' + id);
      return result;
    },
    /** Current commit sha of the repository. */
    async head(repo, options = {}) {
      const result = await execute('head', {}, { ...options, repo, timeoutMs: options.timeoutMs ?? config.headTimeoutMs });
      if (result.exitCode !== 0) throw failure(result, 'git rev-parse HEAD');
      const sha = result.stdout.trim();
      if (!SHA_RE.test(sha)) throw new HiveCommandError('hive/bad-head', 'git rev-parse HEAD returned ' + JSON.stringify(sha));
      return sha;
    },
    /** Card acceptance command; returns the raw result because a non-zero exit is a card verdict, not an error. */
    async acceptance(repo, command, options = {}) {
      return execute('acceptance', { command }, { ...options, repo, timeoutMs: options.timeoutMs ?? config.acceptanceTimeoutMs });
    },
    /** `hive board --json` -> parsed array. */
    async board(repo, options = {}) {
      const result = await execute('board', {}, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive board');
      const value = parseJson(result.stdout, 'hive board');
      return value ?? [];
    },
    /**
     * `hive guard <scope...> --task <id> --ttl <ttl> --json`: announce the
     * card's scope and publish the board as working. hive-consensus 1.5.0 never
     * blocks on an announcement, so the raw result is returned as-is; the
     * `--json` document carries the advisory `overlaps` array the runner
     * records, and a non-zero exit is only an unexpected CLI problem.
     */
    async guard(repo, paths, options = {}) {
      return execute('guard', {
        paths,
        agent: options.agent ?? config.agent,
        id: options.taskId,
        ttl: options.ttl ?? config.ttl,
      }, { ...options, repo });
    },
    /** `hive release <scope...> --agent A`: clear our announcements (best effort). */
    async release(repo, paths, options = {}) {
      return execute('release', { paths, agent: options.agent ?? config.agent }, { ...options, repo });
    },
    /** `hive renew <scope...> --agent A --ttl T`: refresh announcements we already published. */
    async renew(repo, paths, options = {}) {
      return execute('renew', {
        paths,
        agent: options.agent ?? config.agent,
        ttl: options.ttl ?? config.ttl,
      }, { ...options, repo });
    },
    /** `hive mode` -> `{ mode: 'free' | 'freeze' | ..., reason }`. */
    async mode(repo, options = {}) {
      const result = await execute('mode', {}, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive mode');
      const text = result.stdout.trim();
      const match = /^([a-z_-]+)(?:\s*\((.*)\))?/i.exec(text);
      if (match === null) throw new HiveCommandError('hive/bad-mode', 'hive mode returned ' + JSON.stringify(text));
      return { mode: match[1].toLowerCase(), reason: match[2] ?? '' };
    },
    /** `hive recall <query> --json` -> parsed lesson array. */
    async recall(repo, query, options = {}) {
      const result = await execute('recall', { query }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive recall');
      const value = parseJson(result.stdout, 'hive recall');
      return Array.isArray(value) ? value : [];
    },
  };
}

export { createShellRunner };
