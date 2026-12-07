/**
 * Read-only cross-repository contract watches.
 *
 * <repo>/.hive/watch.json lists other repositories/refs to observe. The runner
 * only reads the target ref (never writes it); a changed file whose target gate
 * is green records cross_repo_change locally and optionally creates an adapter
 * task in this repository.
 */
import fs from 'node:fs';
import path from 'node:path';

export const WATCH_FILE = path.join('.hive', 'watch.json');
export const DEFAULT_WATCH_BACKOFF_MS = 5 * 60_000;

function textValue(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** Read and normalize <repo>/.hive/watch.json; [] means no watches. */
export function readWatchConfig(repo) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(repo, WATCH_FILE), 'utf8'));
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.watches)) return [];
  const watches = [];
  for (const entry of parsed.watches) {
    if (entry === null || typeof entry !== 'object') continue;
    const target = textValue(entry.repo);
    const name = textValue(entry.name);
    const ref = textValue(entry.ref);
    if (target === null || name === null || ref === null) continue;
    const paths = Array.isArray(entry.paths)
      ? entry.paths.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
      : [];
    if (paths.length === 0) continue;
    watches.push({ name, repo: target, ref, paths, createTasks: entry.createTasks === true });
  }
  return watches;
}

/** Read one target snapshot: matching file blob SHAs and gate-green status. */
export async function readTargetSnapshot(commands, targetRepo, ref, paths) {
  if (typeof commands?.gitRead !== 'function') throw new Error('watch requires a gitRead command provider');
  const head = (await commands.gitRead(targetRepo, ['rev-parse', '--verify', ref], { timeoutMs: 30_000 })).trim();
  if (head === '') throw new Error('watch: ref resolved to an empty SHA');
  const tree = await commands.gitRead(targetRepo, ['ls-tree', '-r', '-z', ref, '--', ...paths], { timeoutMs: 30_000 });
  const files = {};
  for (const record of tree.split('\u0000')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(/\s+/);
    const file = record.slice(tab + 1);
    if (meta.length >= 3 && meta[1] === 'blob') files[file] = meta[2];
  }
  let gateGreen = false;
  try {
    const gate = (await commands.gitRead(targetRepo, ['cat-file', '-p', 'refs/hive/v1/gate'], { timeoutMs: 30_000 })).trim();
    const parsed = JSON.parse(gate);
    gateGreen = parsed?.green === true || parsed?.releaseReady === true || parsed?.phase === 'released';
  } catch {
    gateGreen = false;
  }
  return { head, files, gateGreen };
}

const keyOf = (localRepo, watch) => localRepo + '|' + watch.name;

/**
 * Create the cross-repo watch controller used by patrol.
 * @param {{
 *   listRepos?: () => string[],
 *   readSnapshot?: (targetRepo: string, ref: string, paths: string[]) => Promise<{files: Record<string,string>,gateGreen:boolean}>,
 *   appendEvent?: (repo: string, event: object) => void,
 *   addTask?: (repo: string, task: object) => Promise<object|null>,
 *   now?: () => number,
 *   backoffMs?: number,
 *   log?: Function,
 * }} [options]
 */
export function createWatchController(options = {}) {
  const listRepos = typeof options.listRepos === 'function' ? options.listRepos : () => [];
  const readSnapshot = options.readSnapshot;
  const appendEvent = typeof options.appendEvent === 'function' ? options.appendEvent : () => {};
  const addTask = typeof options.addTask === 'function' ? options.addTask : async () => null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const backoffMs = Number.isFinite(options.backoffMs) && options.backoffMs > 0 ? options.backoffMs : DEFAULT_WATCH_BACKOFF_MS;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const states = new Map();
  const seen = new Set();
  const statuses = new Map();

  function stateFor(localRepo, watch) {
    const key = keyOf(localRepo, watch);
    let state = states.get(key);
    if (state === undefined) {
      state = { snapshot: null, nextTryAt: 0, lastError: null, lastCheckedAt: null };
      states.set(key, state);
    }
    return state;
  }

  function publish(localRepo, watch, state, extra = {}) {
    const key = keyOf(localRepo, watch);
    const list = statuses.get(localRepo) ?? [];
    const entry = {
      name: watch.name,
      repo: watch.repo,
      ref: watch.ref,
      paths: watch.paths,
      createTasks: watch.createTasks,
      lastCheckedAt: state.lastCheckedAt,
      lastError: state.lastError,
      nextRetryAt: state.nextTryAt > now() ? new Date(state.nextTryAt).toISOString() : null,
      gateGreen: state.snapshot?.gateGreen ?? null,
      files: state.snapshot?.files ?? {},
      ...extra,
    };
    const index = list.findIndex((item) => item.name === watch.name);
    if (index === -1) list.push(entry);
    else list[index] = entry;
    statuses.set(localRepo, list);
  }

  async function tick() {
    if (typeof readSnapshot !== 'function') return [];
    for (const localRepo of listRepos()) {
      const watches = readWatchConfig(localRepo);
      if (watches.length === 0) {
        statuses.set(localRepo, []);
        continue;
      }
      for (const watch of watches) {
        const state = stateFor(localRepo, watch);
        if (now() < state.nextTryAt) {
          publish(localRepo, watch, state);
          continue;
        }
        state.lastCheckedAt = new Date(now()).toISOString();
        let snapshot;
        try {
          snapshot = await readSnapshot(watch.repo, watch.ref, watch.paths);
        } catch (error) {
          state.lastError = error instanceof Error ? error.message : String(error);
          state.nextTryAt = now() + backoffMs;
          publish(localRepo, watch, state);
          log('warn', 'cross-repo watch failed for ' + watch.name + ': ' + state.lastError);
          continue;
        }
        state.lastError = null;
        const previous = state.snapshot;
        if (previous === null) {
          // First successful read is the baseline; it never triggers.
          state.snapshot = snapshot;
          publish(localRepo, watch, state);
          continue;
        }
        const changed = [];
        for (const [file, sha] of Object.entries(snapshot.files)) {
          if (previous.files[file] !== sha) changed.push({ path: file, oldSha: previous.files[file] ?? null, newSha: sha });
        }
        if (changed.length > 0 && snapshot.gateGreen !== true) {
          // Not green: keep the old baseline so the eventual green change still fires.
          state.snapshot = { ...snapshot, files: previous.files, gateGreen: false };
          publish(localRepo, watch, state);
          continue;
        }
        if (changed.length > 0) {
          for (const change of changed) {
            const dedupe = watch.repo + '|' + change.path + '|' + change.newSha;
            if (seen.has(dedupe)) continue;
            seen.add(dedupe);
            try {
              appendEvent(localRepo, {
                ts: new Date(now()).toISOString(),
                actor: 'supervisor',
                kind: 'cross_repo_change',
                watch: watch.name,
                repo: watch.repo,
                path: change.path,
                oldSha: change.oldSha,
                newSha: change.newSha,
                gate: true,
              });
            } catch (error) {
              log('warn', 'cross_repo_change event failed', error);
            }
            if (watch.createTasks === true) {
              try {
                await addTask(localRepo, {
                  title: '适配 ' + watch.repo + ' 契约变更：' + change.path,
                  role: 'coder',
                  scope: [change.path],
                  goal: '订阅 ' + watch.name + ' 的契约变更：' + watch.repo + ' ' + change.path + ' 从 ' + String(change.oldSha) + ' 变为 ' + change.newSha + '（gate green）。请适配本仓实现。',
                  acceptance: 'true',
                  tags: ['cross-repo', 'watch:' + watch.name],
                });
              } catch (error) {
                log('warn', 'cross-repo follow-up task failed for ' + watch.name, error);
              }
            }
          }
        }
        state.snapshot = snapshot;
        publish(localRepo, watch, state);
      }
    }
    return statuses;
  }

  function status(localRepo) {
    return Array.isArray(statuses.get(localRepo)) ? statuses.get(localRepo).map((entry) => ({ ...entry })) : [];
  }

  return { tick, status };
}
