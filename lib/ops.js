/**
 * Queen-only operational commands (`hive_ops`).
 *
 * Commands are parsed into argv and checked against a read-only default policy
 * plus optional `<repo>/.hive/ops.yaml` extensions. They run through the DSH
 * shell seam (sandbox + cancellation), never child_process, with a hard timeout,
 * 64 KiB output cap, and a durable `hive_ops` event per execution.
 *
 * @module dsh-hive-runner/ops
 */
import fs from 'node:fs';
import path from 'node:path';

import { appendEvent } from './events.js';

/** Hard output cap for one hive_ops result (stdout + stderr). */
export const OPS_MAX_OUTPUT_BYTES = 64 * 1024;
/** Hard timeout for one hive_ops command. */
export const OPS_TIMEOUT_MS = 120_000;
/** Exact message for dev/serve/watch attempts. */
export const OPS_LONG_RUNNING_MESSAGE = '长驻服务用 service 任务声明（.hive/services.yaml），由 worker 用 setsid/nohup 启动并由 supervisor 守护';

/** The complete action enum. Nothing outside this list is callable. */
export const OPS_ACTIONS = Object.freeze([
  'status', 'pause', 'resume', 'limits', 'run-round', 'health',
  'diagnose', 'test', 'typecheck', 'build', 'services',
]);

const GIT_DIAGNOSE = new Set(['status', 'log', 'diff', 'show']);
const GIT_MUTATING = new Set(['add', 'am', 'apply', 'checkout', 'cherry-pick', 'clean', 'commit', 'config', 'merge', 'mv', 'pull', 'push', 'rebase', 'reset', 'restore', 'revert', 'rm', 'stash', 'switch', 'tag', 'update-index', 'update-ref', 'fetch', 'gc', 'prune']);

const LONG_RUNNING_TOKENS = new Set(['dev', 'serve', 'watch']);
const DENIED_COMMANDS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'touch', 'mkdir', 'chmod', 'chown', 'ln', 'tee',
  'dd', 'truncate', 'shred', 'bash', 'sh', 'zsh', 'fish', 'node', 'python',
  'python3', 'ruby', 'perl', 'env', 'nohup', 'sudo', 'su', 'kill', 'pkill',
]);
const CURL_WRITE_FLAGS = new Set(['-o', '--output', '-O', '--remote-name', '-T', '--upload-file', '-d', '--data', '--data-raw', '--data-binary', '-F', '--form']);
const SHELL_META = /[;&|<>$`\n\r]/;
const OPS_YAML_KEYS = new Set(['allow', 'allowed', 'commands', 'allowed_commands', 'ops']);

function bad(message, code = 'denied') {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Tokenize a command into argv, rejecting shell metacharacters. */
export function tokenizeOpsCommand(command) {
  if (typeof command !== 'string' || command.trim() === '') throw bad('hive_ops needs command');
  if (SHELL_META.test(command)) throw bad('运维命令不允许 shell 元字符（; | & < > $ \` 换行）');
  const argv = [];
  let current = '';
  let quote = null;
  for (const ch of command.trim()) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== '') {
        argv.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) throw bad('运维命令引号未闭合');
  if (current !== '') argv.push(current);
  if (argv.length === 0) throw bad('hive_ops needs command');
  return argv;
}

/** Shell-quote argv so the shell seam receives exactly the validated tokens. */
export function quoteOpsArgv(argv) {
  return argv.map((arg) => {
    if (/^[A-Za-z0-9_./:=@%+,-]+$/.test(arg)) return arg;
    return "'" + arg.replace(/'/g, "'\\''") + "'";
  }).join(' ');
}

/** Parse the small YAML subset accepted in .hive/ops.yaml. */
export function parseOpsYaml(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const entries = [];
  let section = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*#.*$/, '');
    if (line.trim() === '') continue;
    const item = line.match(/^\s*-\s*(.*)$/);
    if (item !== null) {
      if (!section) continue;
      let value = item[1].trim();
      if (value === '') continue;
      const commandMatch = value.match(/^command\s*:\s*(.*)$/);
      if (commandMatch !== null) value = commandMatch[1].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (value !== '') entries.push(value);
      continue;
    }
    const header = line.match(/^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (header !== null) {
      const key = header[1];
      const rest = header[2].trim();
      section = OPS_YAML_KEYS.has(key);
      if (section && rest.startsWith('[') && rest.endsWith(']')) {
        for (const part of rest.slice(1, -1).split(',')) {
          const value = part.trim().replace(/^["']|["']$/g, '');
          if (value !== '') entries.push(value);
        }
      }
      continue;
    }
  }
  return entries;
}

/** Load the optional per-repository extension entries (absolute repo path). */
export function loadOpsPolicy(repo, options = {}) {
  const readFileSync = options.readFileSync ?? fs.readFileSync;
  const existsSync = options.existsSync ?? fs.existsSync;
  const file = path.join(repo, '.hive', 'ops.yaml');
  let text = '';
  try {
    if (!existsSync(file)) return { entries: [], file: null };
    text = String(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('cannot read .hive/ops.yaml: ' + (error instanceof Error ? error.message : String(error)));
  }
  const entries = [];
  for (const value of parseOpsYaml(text)) {
    const argv = tokenizeOpsCommand(value);
    entries.push({ command: value, argv });
  }
  return { entries, file };
}

function withinRepo(repo, value) {
  if (typeof value !== 'string' || value === '') return false;
  if (path.isAbsolute(value)) return false;
  const resolved = path.resolve(repo, value);
  return resolved === repo || resolved.startsWith(repo + path.sep);
}

function validateCurl(argv) {
  const urls = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (CURL_WRITE_FLAGS.has(token)) throw bad('curl 只允许只读 GET 请求');
    if (token === '-X' || token === '--request') {
      const method = argv[i + 1];
      if (typeof method !== 'string' || method.toUpperCase() !== 'GET') throw bad('curl 只允许只读 GET 请求');
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    urls.push(token);
  }
  if (urls.length === 0) throw bad('curl 需要 127.0.0.1 地址');
  for (const url of urls) {
    if (!/^https?:\/\/127\.0\.0\.1(?::\d+)?(?:\/|$)/i.test(url)) {
      throw bad('curl 只允许访问 127.0.0.1');
    }
  }
}

function validatePaths(repo, argv) {
  for (const token of argv.slice(1)) {
    if (token.startsWith('-')) continue;
    if (!withinRepo(repo, token)) throw bad('路径必须位于当前仓库内：' + token);
  }
}

/**
 * Validate one argv against the default policy + ops.yaml extensions.
 * @param {string[]} argv
 * @param {{ repo: string, policy?: { entries?: Array<{ argv: string[] }> } }} options
 * @returns {string} the command name
 */
export function validateOpsCommand(argv, { repo, policy = { entries: [] } } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) throw bad('hive_ops needs command');
  if (typeof repo !== 'string' || repo === '') throw bad('hive_ops needs repo');
  for (const token of argv) {
    if (LONG_RUNNING_TOKENS.has(token)) throw bad(OPS_LONG_RUNNING_MESSAGE, 'long-running');
  }
  const command = argv[0];
  if (DENIED_COMMANDS.has(command)) throw bad('禁止修改源码或启动交互命令：' + command);
  if (command === 'git') {
    const sub = argv[1];
    if (argv.some((token) => token.startsWith('--output') || token === '--ext-diff' || token === '--textconv')) {
      throw bad('git 运维命令不允许写文件或执行外部 diff 程序');
    }
    if (sub !== undefined && GIT_MUTATING.has(sub)) throw bad('diagnose 的 git 只允许 status/log/diff/show');
    if (sub === undefined || !GIT_DIAGNOSE.has(sub)) {
      if (!matchesExtension(argv, policy)) throw bad('diagnose 的 git 只允许 status/log/diff/show');
    }
    return command;
  }
  if (command === 'curl') {
    validateCurl(argv);
    return command;
  }
  if (command === 'ls') {
    validatePaths(repo, argv);
    return command;
  }
  if (command === 'lsof') return command;
  if (matchesExtension(argv, policy)) return command;
  throw bad('diagnose 命令不在白名单：' + argv.join(' '));
}

/** Normalize the free-form args field into shell tokens + host payload. */
function parseActionArgs(args) {
  if (args === undefined || args === null || args === '') return { tokens: [], data: {} };
  if (Array.isArray(args)) return { tokens: args.map((token) => String(token)), data: {} };
  if (typeof args === 'string') return { tokens: tokenizeOpsCommand(args), data: {} };
  if (typeof args === 'object') {
    const command = args.command ?? args.cmd;
    const tokens = Array.isArray(command)
      ? command.map((token) => String(token))
      : (typeof command === 'string' ? tokenizeOpsCommand(command) : []);
    return { tokens, data: args };
  }
  throw bad('hive_ops args must be an array, string or object');
}

/**
 * Turn one enum action into a host plan or a validated shell argv. This is the
 * single gate between the model-facing action enum and host capabilities.
 * @param {string} action
 * @param {unknown} [args]
 * @param {{ repo: string, policy?: object }} [options]
 */
export function planOpsAction(action, args, { repo, policy = { entries: [] } } = {}) {
  if (!OPS_ACTIONS.includes(action)) throw bad('unknown hive_ops action: ' + String(action));
  const parsed = parseActionArgs(args);
  for (const token of parsed.tokens) {
    if (LONG_RUNNING_TOKENS.has(token)) throw bad(OPS_LONG_RUNNING_MESSAGE, 'long-running');
  }
  if (action === 'diagnose') {
    const argv = parsed.tokens.length > 0 ? parsed.tokens : ['git', 'status'];
    validateOpsCommand(argv, { repo, policy });
    return { kind: 'shell', action, argv };
  }
  if (action === 'test' || action === 'typecheck' || action === 'build') {
    if (parsed.tokens.length > 0) throw bad(action + ' does not accept args');
    return { kind: 'shell', action, argv: ['pnpm', action] };
  }
  return { kind: 'host', action, args, tokens: parsed.tokens, data: parsed.data };
}
function matchesExtension(argv, policy) {
  const entries = Array.isArray(policy?.entries) ? policy.entries : [];
  return entries.some((entry) => Array.isArray(entry.argv)
    && entry.argv.length > 0
    && entry.argv.length <= argv.length
    && entry.argv.every((token, index) => argv[index] === token));
}

/** UTF-8 byte-aware truncation with an explicit marker. */
export function truncateOpsOutput(text, maxBytes = OPS_MAX_OUTPUT_BYTES) {
  const value = String(text ?? '');
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { text: value, truncated: false };
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const next = Buffer.byteLength(ch, 'utf8');
    if (bytes + next > maxBytes) break;
    out += ch;
    bytes += next;
  }
  return { text: out + '\n…[truncated at ' + String(maxBytes) + ' bytes]', truncated: true };
}

/**
 * Execute one validated command and append a hive_ops event.
 * @param {{
 *   repo: string,
 *   command?: string,
 *   argv?: string[],
 *   action?: string,
 *   actor?: string,
 *   validate?: boolean,
 *   run: Function,
 *   session?: object,
 *   signal?: AbortSignal,
 *   policy?: object,
 *   timeoutMs?: number,
 *   append?: Function,
 *   now?: () => number,
 * }} options
 */
export async function runOpsCommand({
  repo,
  command,
  argv: inputArgv,
  action = 'diagnose',
  actor = 'supervisor',
  validate = true,
  run,
  session,
  signal,
  policy,
  timeoutMs = OPS_TIMEOUT_MS,
  append = appendEvent,
  now = () => Date.now(),
} = {}) {
  if (typeof run !== 'function') throw new TypeError('runOpsCommand: run is required');
  const argv = Array.isArray(inputArgv) ? inputArgv : tokenizeOpsCommand(command);
  for (const token of argv) {
    if (LONG_RUNNING_TOKENS.has(token)) throw bad(OPS_LONG_RUNNING_MESSAGE, 'long-running');
  }
  if (validate) validateOpsCommand(argv, { repo, policy });
  const startedAt = now();
  let result;
  try {
    result = await run(quoteOpsArgv(argv), {
      workdir: repo,
      session,
      signal,
      timeoutMs,
      stdoutMaxBytes: OPS_MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    const event = {
      ts: new Date(startedAt).toISOString(),
      actor: 'hive-runner',
      kind: 'hive_ops',
      actor,
      action,
      command: argv.join(' '),
      exitCode: null,
      timedOut: false,
      truncated: false,
      durationMs: now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
    append(repo, event);
    if (error !== null && typeof error === 'object') error.opsEventRecorded = true;
    throw error;
  }
  const stdout = truncateOpsOutput(result?.stdout ?? '', OPS_MAX_OUTPUT_BYTES);
  let stderrBudget = OPS_MAX_OUTPUT_BYTES - Buffer.byteLength(stdout.text, 'utf8');
  if (stderrBudget < 0) stderrBudget = 0;
  const stderr = truncateOpsOutput(result?.stderr ?? '', stderrBudget);
  const event = {
    ts: new Date(startedAt).toISOString(),
    actor: 'hive-runner',
    kind: 'hive_ops',
    actor,
    action,
    command: argv.join(' '),
    exitCode: result?.exitCode ?? null,
    signal: result?.signal ?? null,
    timedOut: result?.timedOut === true,
    truncated: stdout.truncated || stderr.truncated,
    durationMs: now() - startedAt,
  };
  append(repo, event);
  return {
    command: argv.join(' '),
    exitCode: result?.exitCode ?? null,
    signal: result?.signal ?? null,
    timedOut: result?.timedOut === true,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: stdout.truncated || stderr.truncated,
    event,
  };
}

/** Short deny helper used by the tool layer to record denied attempts. */
export function opsDeniedEvent(repo, action, args, error, sessionId = null, actor = 'supervisor') {
  return {
    ts: new Date().toISOString(),
    actor,
    kind: 'hive_ops',
    action: typeof action === 'string' ? action : null,
    args: args ?? null,
    allowed: false,
    reason: error instanceof Error ? error.message : String(error),
    sessionId,
  };
}
