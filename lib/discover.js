/**
 * Automatic repository discovery.
 *
 * A repository is discovered when its git directory has a `refs/hive/v1`
 * namespace (loose ref directory or packed refs): the same hard fact the Hive
 * tools use to decide that a repository was initialised. The scan is bounded by
 * depth and skips `node_modules` and `.git` directories; a discovered
 * repository's own tree is not descended into.
 */
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git']);

function refsExist(gitDir) {
  try {
    if (fs.existsSync(path.join(gitDir, 'refs', 'hive', 'v1'))) return true;
  } catch {
    // fall through to packed-refs
  }
  try {
    const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
    return /(?:^|\n)[0-9a-f]{40,64} refs\/hive\/v1\//.test(packed);
  } catch {
    return false;
  }
}

/**
 * Whether this directory is a git worktree whose git dir carries
 * `refs/hive/v1` (loose or packed). Supports worktrees where `.git` is a file.
 * @param {string} repoPath
 * @returns {boolean}
 */
export function hasHiveRef(repoPath) {
  try {
    const dotGit = path.join(repoPath, '.git');
    const stat = fs.statSync(dotGit);
    let gitDir;
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else if (stat.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (match === null) return false;
      gitDir = path.resolve(repoPath, match[1].trim());
    } else {
      return false;
    }
    let commonDir = gitDir;
    try {
      const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      if (common !== '') commonDir = path.resolve(gitDir, common);
    } catch {
      // no commondir: plain repository
    }
    return refsExist(gitDir) || refsExist(commonDir);
  } catch {
    return false;
  }
}

/**
 * Scan configured roots for Hive-initialised repositories.
 * @param {{ roots?: string[], depth?: number, maxRepos?: number }} [options]
 * @returns {string[]} sorted absolute repository paths
 */
export function discoverRepos({ roots = [], depth = 3, maxRepos = 500 } = {}) {
  const found = new Set();
  const visited = new Set();

  function walk(directory, level) {
    if (found.size >= maxRepos || visited.has(directory)) return;
    visited.add(directory);
    if (hasHiveRef(directory)) {
      found.add(directory);
      return; // do not descend into a repository we already registered
    }
    if (level >= depth) return;
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(directory, entry.name), level + 1);
    }
  }

  for (const root of roots) {
    walk(path.resolve(root), 0);
  }
  return [...found].sort();
}
