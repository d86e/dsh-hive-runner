/**
 * Distributed-node runner support (see hive/docs/DISTRIBUTED.md).
 *
 * A repository opts in with <repo>/.hive/sync.json. Workers run `hive sync once`
 * before every dispatch round; the hub records its own heartbeat. Node
 * heartbeats are local JSON files under .hive/nodes; the hive sync CLI owns the
 * ref-level replication.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SYNC_FILE = path.join('.hive', 'sync.json');
export const NODES_DIR = path.join('.hive', 'nodes');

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

function nodeFile(repo, name) {
  return path.join(repo, NODES_DIR, String(name).replace(/[^A-Za-z0-9_.-]/g, '_') + '.json');
}

/** Write this node's local heartbeat (safe no-op for an invalid/absent sync config). */
export function writeNodeHeartbeat(repo, config, at = Date.now()) {
  if (config === null || config === undefined) return null;
  const heartbeatAt = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
  const payload = {
    v: 1,
    name: config.name,
    role: config.role,
    remote: config.remote,
    heartbeatAt,
    ttlSec: config.ttlSec,
  };
  try {
    const file = nodeFile(repo, config.name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(payload, null, 2) + '\n');
    fs.renameSync(temporary, file);
  } catch {
    // Heartbeat failures must never block a runner tick.
  }
  return payload;
}

/** Peers from local heartbeat files, online when their ttl has not elapsed. */
export function readPeers(repo, { selfName = null, at = Date.now() } = {}) {
  let names;
  try {
    names = fs.readdirSync(path.join(repo, NODES_DIR)).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const now = Number.isFinite(at) ? at : Date.now();
  const peers = [];
  for (const name of names) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(path.join(repo, NODES_DIR, name), 'utf8'));
    } catch {
      continue;
    }
    if (payload === null || typeof payload !== 'object') continue;
    if (selfName !== null && payload.name === selfName) continue;
    const beat = Date.parse(payload.heartbeatAt);
    const ttl = Number.isInteger(payload.ttlSec) && payload.ttlSec > 0 ? payload.ttlSec : 90;
    peers.push({
      name: typeof payload.name === 'string' ? payload.name : name.replace(/\.json$/, ''),
      role: typeof payload.role === 'string' ? payload.role : null,
      remote: typeof payload.remote === 'string' ? payload.remote : null,
      online: Number.isFinite(beat) && now - beat < ttl * 1000,
      lastHeartbeatAt: typeof payload.heartbeatAt === 'string' ? payload.heartbeatAt : null,
    });
  }
  return peers.sort((left, right) => String(left.name).localeCompare(String(right.name)));
}
