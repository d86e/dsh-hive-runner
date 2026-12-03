/**
 * merge-on-commit guard for Hive card workers.
 *
 * Hive's `hive init` installs a `.git/hooks/pre-commit` hook that performs a
 * three-way merge (merge-on-commit / moc) before every commit. Card workers
 * must land their work through that ordinary `git commit` path; bypassing the
 * hook (`--no-verify`, amend, update-ref/reset) would lose the other side's
 * changes.
 *
 * The supervisor checks the hook before every drain (a missing hook is an
 * environment error: retry later, do not fail the card, do not auto-pause) and
 * once more before marking a card done.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Coded, deferrable environment error: the repository is not ready for runs. */
export const PRE_COMMIT_HOOK_ERROR_CODE = 'hive/no-pre-commit-hook';

export class MergeOnCommitHookError extends Error {
  constructor(repo, detail) {
    super(
      'merge-on-commit pre-commit hook is not ready in ' + JSON.stringify(repo) + ': ' + detail
      + '. Run `hive init` first (先跑 hive init), then retry.',
    );
    this.name = 'MergeOnCommitHookError';
    this.code = PRE_COMMIT_HOOK_ERROR_CODE;
    this.deferrable = true;
    this.repo = repo;
  }
}

/** Resolve the repository's git directory, supporting worktrees where .git is a file. */
export function gitDirOf(repo) {
  const dotGit = path.join(repo, '.git');
  const stat = fs.statSync(dotGit);
  if (stat.isDirectory()) return dotGit;
  if (stat.isFile()) {
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (match === null) throw new Error('.git file in ' + repo + ' has no gitdir line');
    return path.resolve(repo, match[1].trim());
  }
  throw new Error('.git in ' + repo + ' is neither a directory nor a file');
}

/** Absolute path of the repository's pre-commit hook. */
export function preCommitHookPath(repo) {
  return path.join(gitDirOf(repo), 'hooks', 'pre-commit');
}

/**
 * Read the hook content, or null when it does not exist.
 * @param {string} repo
 * @returns {string | null}
 */
export function readPreCommitHook(repo) {
  try {
    return fs.readFileSync(preCommitHookPath(repo), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Whether the hook script mentions merge-on-commit / moc. */
export function isMergeOnCommitHook(content) {
  return typeof content === 'string' && /(merge[-_ ]?on[-_ ]?commit|\bmoc\b)/i.test(content);
}

/**
 * Throw a deferrable environment error unless the repository has a
 * merge-on-commit pre-commit hook installed.
 * @param {string} repo
 * @returns {{ path: string, content: string }}
 */
export function assertMergeOnCommitHook(repo) {
  let hookPath;
  let content;
  try {
    hookPath = preCommitHookPath(repo);
    content = readPreCommitHook(repo);
  } catch (error) {
    throw new MergeOnCommitHookError(repo, 'cannot read .git/hooks/pre-commit (' + String(error?.message ?? error) + ')');
  }
  if (content === null) {
    throw new MergeOnCommitHookError(repo, 'missing .git/hooks/pre-commit');
  }
  if (!isMergeOnCommitHook(content)) {
    throw new MergeOnCommitHookError(repo, hookPath + ' does not reference merge-on-commit/moc');
  }
  return { path: hookPath, content };
}
