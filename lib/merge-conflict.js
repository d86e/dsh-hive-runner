/**
 * Automatic follow-up for merge conflicts created by a worker commit.
 *
 * A merge-on-commit result may carry trailers:
 *
 *   Merge-Conflict: src/a.ts
 *   Conflicted-Paths: src/a.ts src/b.ts
 *
 * When present, the runner creates one coder task for the conflicted paths and
 * records a merge_conflict_created event. Duplicate follow-ups are skipped.
 */
import { appendEvent } from './events.js';

export const MERGE_CONFLICT_KIND = 'merge_conflict_created';
/** In-process guard against two workers creating the same follow-up concurrently. */
const creating = new Set();

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/** Parse trailer values; paths are comma/whitespace separated. */
export function parseMergeConflictTrailer(message) {
  if (typeof message !== 'string' || message === '') return null;
  const paths = [];
  let conflictId = null;
  let sawMergeConflict = false;
  for (const rawLine of message.split('\n')) {
    const line = rawLine.trim();
    const merge = /^Merge-Conflict:\s*(.+)$/i.exec(line);
    if (merge !== null) {
      sawMergeConflict = true;
      for (const part of merge[1].split(/[,\s]+/)) {
        if (part !== '' && !paths.includes(part)) paths.push(part);
      }
      continue;
    }
    const conflicted = /^Conflicted-Paths:\s*(.+)$/i.exec(line);
    if (conflicted !== null) {
      for (const part of conflicted[1].split(/[,\s]+/)) {
        if (part !== '' && !paths.includes(part)) paths.push(part);
      }
      continue;
    }
    const id = /^Merge-Conflict-ID:\s*(\S+)/i.exec(line);
    if (id !== null) conflictId = id[1];
  }
  if (!sawMergeConflict || paths.length === 0) return null;
  return { paths, conflictId };
}

/** Acceptance: no conflict markers in any path, then the package build. */
export function mergeConflictAcceptance(paths) {
  const quoted = paths.map(shellQuote).join(' ');
  return "! git grep -n '<<<<<<<' -- " + quoted + ' && pnpm -s build';
}

export function mergeConflictTitle(path) {
  return '解决合并冲突：' + path;
}

function conflictTag(conflictId) {
  return 'merge-conflict:' + conflictId;
}

/**
 * Create (or deduplicate) a merge-conflict follow-up task.
 * @param {{ repo: string, taskId: string, sha: string, message: string, commands: object, options?: object, log?: Function }} input
 * @returns {Promise<{created: boolean, conflictId: string, paths: string[], followUpTask: string|null}|null>}
 */
export async function createMergeConflictFollowUp({
  repo,
  taskId,
  sha,
  message,
  commands,
  options = {},
  log = () => {},
} = {}) {
  const trailer = parseMergeConflictTrailer(message);
  if (trailer === null) return null;
  const paths = trailer.paths;
  const conflictId = trailer.conflictId ?? ('mc-' + String(sha).slice(0, 12));
  const title = mergeConflictTitle(paths[0]);
  const tag = conflictTag(conflictId);
  const lockKey = repo + '\u0000' + conflictId;
  if (creating.has(lockKey)) return { created: false, conflictId, paths, followUpTask: null };
  creating.add(lockKey);
  try {
  const goal = '自动跟进合并冲突 ' + conflictId + '（原任务 ' + taskId + '，提交 ' + String(sha).slice(0, 12) + '）。'
    + '冲突路径：' + paths.join(', ') + '。请先核对当前 HEAD 与冲突标记，保留双方语义完成合并，跑通 acceptance。';

  let existing = null;
  if (typeof commands?.list === 'function') {
    try {
      const tasks = await commands.list(repo, options);
      if (Array.isArray(tasks)) {
        existing = tasks.find((task) => task !== null && typeof task === 'object'
          && (task.title === title
            || (Array.isArray(task.tags) && task.tags.includes(tag))
            || (typeof task.goal === 'string' && task.goal.includes(conflictId)))) ?? null;
      }
    } catch (error) {
      log('warn', 'merge-conflict follow-up list failed', error);
    }
  }

  if (existing !== null) {
    try {
      appendEvent(repo, {
        ts: new Date().toISOString(),
        actor: 'supervisor',
        kind: MERGE_CONFLICT_KIND,
        task: taskId,
        commit: sha,
        conflictPaths: paths,
        paths,
        conflictId,
        followUpTask: typeof existing.id === 'string' ? existing.id : null,
        created: false,
      });
    } catch (error) {
      log('warn', 'merge-conflict event failed', error);
    }
    return { created: false, conflictId, paths, followUpTask: typeof existing.id === 'string' ? existing.id : null };
  }

  const created = await commands.add(repo, {
    title,
    role: 'coder',
    scope: paths,
    goal,
    acceptance: mergeConflictAcceptance(paths),
    tags: ['merge-conflict', tag],
  }, options);
  const followUpTask = created !== null && typeof created === 'object' && typeof created.id === 'string' ? created.id : null;
  try {
    appendEvent(repo, {
      ts: new Date().toISOString(),
      actor: 'supervisor',
      kind: MERGE_CONFLICT_KIND,
      task: taskId,
      commit: sha,
      conflictPaths: paths,
      paths,
      conflictId,
      followUpTask,
      created: true,
    });
  } catch (error) {
    log('warn', 'merge-conflict event failed', error);
  }
  return { created: true, conflictId, paths, followUpTask };
  } finally {
    creating.delete(lockKey);
  }
}
