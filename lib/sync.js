/**
 * Distributed-node runner support (see hive/docs/DISTRIBUTED.md).
 *
 * A repository opts in with <repo>/.hive/sync.json. Workers run `hive sync once`
 * before every dispatch round. There is no heartbeat blob: node liveness is
 * derived from unexpired claims in the lease/task refs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SYNC_FILE = path.join('.hive', 'sync.json');

function textValue(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** Read and normalize sync.json; null means local single-node behaviour. */
export function readSyncConfig(repo) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(repo, SYNC_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const role = parsed.role === 'hub' ? 'hub' : parsed.role === 'worker' ? 'worker' : null;
  if (role === null) return null;
  const remote = textValue(parsed.remote);
  const name = textValue(parsed.name) ?? os.hostname();
  const heartbeatSec = Number.isInteger(parsed.heartbeatSec) && parsed.heartbeatSec > 0 ? parsed.heartbeatSec : 30;
  const ttlSec = Number.isInteger(parsed.ttlSec) && parsed.ttlSec > 0 ? parsed.ttlSec : Math.max(90, heartbeatSec * 3);
  return { v: 1, role, remote, name, heartbeatSec, ttlSec };
}

/**
 * Derive peers from claimed tasks (the lease carrier). A peer is online while at
 * least one of its claims has an unexpired lease; lastActivity is the latest
 * lease timestamp seen for that owner.
 * @param {object[]} tasks claimed tasks
 * @param {{ selfName?: string|null, at?: number }} [options]
 * @returns {Array<{name: string, tasks: string[], task: string|null, lastActivity: string|null, online: boolean}>}
 */
export function peersFromClaims(tasks, { selfName = null, at = Date.now() } = {}) {
  const now = Number.isFinite(at) ? at : Date.now();
  const groups = new Map();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task === null || typeof task !== 'object') continue;
    const owner = textValue(task.owner ?? task.agent);
    if (owner === null) continue;
    if (selfName !== null && owner === selfName) continue;
    const id = typeof task.id === 'string' ? task.id : null;
    let group = groups.get(owner);
    if (group === undefined) {
      group = { name: owner, tasks: [], lastActivity: null, online: false };
      groups.set(owner, group);
    }
    if (id !== null && !group.tasks.includes(id)) group.tasks.push(id);
    const lease = Date.parse(task.claimedUntil ?? task.leaseUntil ?? '');
    if (Number.isFinite(lease)) {
      if (!group.online && lease > now) group.online = true;
      const iso = task.claimedUntil ?? task.leaseUntil;
      if (typeof iso === 'string' && (group.lastActivity === null || Date.parse(iso) > Date.parse(group.lastActivity))) {
        group.lastActivity = iso;
      }
    } else if (typeof task.updatedAt === 'string') {
      if (group.lastActivity === null || Date.parse(task.updatedAt) > Date.parse(group.lastActivity)) {
        group.lastActivity = task.updatedAt;
      }
    }
  }
  return [...groups.values()]
    .map((group) => ({
      name: group.name,
      tasks: group.tasks,
      task: group.tasks[0] ?? null,
      lastActivity: group.lastActivity,
      online: group.online,
    }))
    .sort((left, right) => String(left.name).localeCompare(String(right.name)));
}
