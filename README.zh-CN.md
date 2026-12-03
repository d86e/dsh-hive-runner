# dsh-hive-runner

DSH 的 [Hive](https://github.com/d86e/hive) 宿主插件。把原来「一次工具调用跑一轮」的 runner 升级为**常驻 supervisor**：一个 Cordis service + effect 持有的定时器，按仓库注册表持续接卡，浏览器界面关掉后仍在宿主进程里运行。

不新增 HTTP 服务/端口：复用 DSH 自己的 shell seam（`ctx.shell`）、subagent seam（`ctx.subagents`）和同源 Connection Fetch route。插件不 import `node:child_process`；直接 spawn 会绕过 sandbox、会话策略、凭证擦除、输出上限与取消（见 `dsh-hive-panel/docs/RESEARCH.md` §1）。

[English](README.md) | 中文

## 提供什么

| 接口 | 作用 |
| --- | --- |
| `HiveSupervisor`（`ctx.hiveSupervisor`） | 常驻、按仓库调度的状态机：tick、跑一轮、退避、自动暂停 |
| `GET /api/hive-runner?op=status` | 每仓库 `{ repo, state, lastRoundAt, lastError, inFlight, paused }` |
| `POST /api/hive-runner?op=pause` | 暂停单个仓库（`repo` 放 JSON body 或 query） |
| `POST /api/hive-runner?op=resume` | 恢复单个仓库并清零失败计数 |
| `hive_run_round` 工具 | 立即在某个仓库跑一轮（模型触发） |
| `hive_tasks_ready` 工具 | `hive-tasks ready --json` |
| `hive_board` 工具 | `hive board --json` |
| `hive_supervisor_status` 工具 | 与 `op=status` 相同的数据 |

## Supervisor 语义

一轮 = 读 ready 卡 → 逐张 claim → 作为 DSH subagent 执行 → 校验 HEAD 前进且卡片的 acceptance 通过 → 记录 `done`/`fail`。
所有 Hive/git 命令都走 `ctx.shell`，命令白名单为 `hive-tasks ready|claim|show|done|fail --json`（外加固定的 `git rev-parse HEAD` 探针和卡片自己的 acceptance 命令）。

单仓库永远串行（同时最多一轮）；跨仓库并发上限 `maxConcurrentRepos`（默认 2）。

```text
        new / resume
             │
             ▼
          ┌──────┐  tick 到期且 ready 有卡   ┌─────────┐  一轮成功   ┌──────┐
          │ idle │ ───────────────────────▶ │ running │ ──────────▶ │ idle │
          └──────┘                          └─────────┘             └──────┘
             │                                  │   ▲
             │ tick 到期但无 ready 卡            │   │ 轮次异常（第 1、2 次）
             ▼                                  ▼   │
          ┌─────────┐     idleBackoffMs 120s   ┌─────────┐
          │ backoff │ ◀──────────────────────── │ running │
          └─────────┘                           └─────────┘
                                                │ 连续 3 次异常
                                                ▼
                                           ┌────────┐  POST ?op=resume
                                           │ paused │ ──────────────▶ idle
                                           └────────┘
```

| 状态 | 含义 | 下次尝试 |
| --- | --- | --- |
| `idle` | 已注册、等待中（上一轮成功或尚未跑过） | 下一个 tick（默认 30s 后） |
| `running` | 该仓库一轮正在执行（`inFlight: true`） | 本轮结束 |
| `backoff` | 无 ready 卡，或上一轮抛异常 | 无卡：120s；异常：`min(idleBackoffMs, intervalMs·2^failures)` → 60s、120s |
| `paused` | 每次 tick 都跳过，必须人工 resume | 无 |

- **暂停**有三种：加载时配置 `paused: ["/abs/repo"]`、`POST ?op=pause`、连续 `maxConsecutiveFailures`（默认 3）次**轮次异常**后自动暂停。
- **恢复**：`POST ?op=resume`（body/query 带 `repo`）。恢复会清零 `consecutiveFailures` 与 `lastError`；自动暂停的仓库不会自己恢复，这正是失败预算的意义。
- 卡片级失败**不算**轮次异常：没产生 commit / acceptance 失败会被记录为 `fail`，然后本轮继续处理下一张卡。
- 环境性错误（没有 live DSH agent 可作为 subagent 的 parent、没有 subagent provider）是**可延迟**的：写 `lastError` 并按 `idleBackoffMs` 退避，但不计入自动暂停。
- supervisor 启动时立刻 tick 一次，之后每 `intervalMs` tick；每仓库独立到期时间，因此某个仓库的长轮次不会阻塞其他仓库。
- 定时器挂在 Cordis effect 上，跟随宿主插件生命周期：浏览器 tab 关掉照跑，插件卸载时停止。

### 为什么可能需要 live agent

DSH 的 subagent seam 要求每个 child 都挂在一个 Agent 下。工具触发的轮次用调用方 agent；supervisor 的轮次没有工具调用，所以优先用 `parentSession`，否则用第一个 live agent。如果一个 session 都不 live，本轮按可延迟错误退避（`lastError` 说明原因，不自动暂停），等有 session 打开后自动继续，不需要动 supervisor。

## 与 `hive-run --watch` 的关系

`hive-run --watch` 是在单个 CLI 进程里对单个仓库循环跑轮，自带短退避。本插件**不调用** `--watch`，也不改 `hive-runner` CLI；节奏完全归 supervisor：30s tick、120s 空闲退避、每仓库状态、失败预算、暂停 API。`hive-run --once` 仍可手工使用；supervisor 运行时不要对同一仓库同时跑（claim/lease 能保证安全，但会重复干活）。

## 配置

默认值和注释在 [`cordis.patch.yml`](cordis.patch.yml)，同样的 key 也作为插件 `config` 使用：

| Key | 默认 | 含义 |
| --- | --- | --- |
| `repos` | `[]` | 要驱动的仓库绝对路径 |
| `autoDiscover` | `false` | 扫描 `discoverRoots` 下带 `refs/hive/v1` 的仓库 |
| `discoverRoots` | `[]` | 扫描根目录绝对路径；空 = 使用 `repos` 的父目录 |
| `discoverDepth` | `3` | 扫描深度上限；跳过 `node_modules`/`.git` |
| `discoverIntervalMs` | `600000` | 重新发现周期 |
| `intervalMs` | `30000` | tick 周期 |
| `idleBackoffMs` | `120000` | 无活时的退避 |
| `maxConcurrentRepos` | `2` | 跨仓库并发上限（单仓库一轮） |
| `maxConsecutiveFailures` | `3` | 自动暂停阈值 |
| `paused` | `[]` | 启动即暂停的仓库绝对路径 |
| `agent` / `ttl` | `dsh` / `5m` | claim 身份 / claim TTL |
| `concurrency` | `3` | 每轮读取的 ready 卡数量上限 |
| `provider` | `spawn` | 卡片 worker 使用的 subagent provider |
| `parentSession` | `null` | 把 supervisor 轮次固定挂到某个 live session |
| `cwd` | `process.cwd()` | 工具不传 `repo` 时的默认仓库 |
| `tasksBin` / `hiveBin` / `gitBin` | PATH | 二进制覆盖；前两个可被 `HIVE_TASKS_BIN` / `HIVE_BIN` 覆盖 |
| `cliTimeoutMs` / `headTimeoutMs` / `acceptanceTimeoutMs` | `120000` / `30000` / `900000` | 命令超时 |
| `debug` | `false` | supervisor 详细日志 |

`hive-tasks` 必须在 DSH 宿主进程的 `PATH` 里（或用 `tasksBin` / `HIVE_TASKS_BIN` 指定）。`ctx.shell` 缺失时插件会直接报错，不会退回 `child_process`。

## 观测与控制

```bash
# 状态（同源、带 DSH Web 会话认证）
curl -s 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=status' | jq

# 暂停一个仓库
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=pause&repo=%2Fabs%2Frepo'

# 恢复一个仓库
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=resume&repo=%2Fabs%2Frepo'
```

`op=status` 返回（每仓库一条，另含诊断字段）：

```json
{
  "ok": true,
  "op": "status",
  "started": true,
  "intervalMs": 30000,
  "idleBackoffMs": 120000,
  "maxConcurrentRepos": 2,
  "maxConsecutiveFailures": 3,
  "lastTickAt": "2026-12-04T00:00:00.000Z",
  "lastDiscoverError": null,
  "repos": [
    {
      "repo": "/abs/repo",
      "state": "backoff",
      "lastRoundAt": "2026-12-04T00:00:01.000Z",
      "lastError": null,
      "inFlight": false,
      "paused": false,
      "pausedBy": null,
      "pausedReason": null,
      "nextAttemptAt": "2026-12-04T00:02:00.000Z",
      "consecutiveFailures": 0,
      "lastCards": 0,
      "lastResults": 0
    }
  ]
}
```

未知 `op` → `400`；缺 `repo` → `400`；未知 `repo` → `404`。

## 安装

```bash
dsh plugin --profile desktop add /path/to/dsh-hive-runner
# 重启 DSH，然后配置 config.repos 或 autoDiscover
```

## 测试

```bash
npm test          # 等价于 node --test test/*.test.js
```

测试是纯 shim（不启动 DSH、不真定时器、不跑真实 CLI），覆盖 tick 决策（有卡→跑、无卡→退避、paused→跳过、连续 3 次失败→自动暂停）、pause/resume 路由、命令白名单与引号转义、仓库发现、轮次 runner（done/fail 路径），以及「不直接 spawn 子进程」的架构守卫。

## 风险与限制

- 依赖 DSH 0.2.2-rc.* 的公开宿主 API（`ctx.shell`、`ctx.subagents`、`ctx.tools`、`connection.fetch.register`）；升级 DSH 需回归测试。
- supervisor 轮次没有 session：使用部署默认 sandbox 模式，并把仓库固定为 policy 的 workspace root。`read-only` 部署下 claim/写操作会失败（体现在 `lastError`），这是设计边界。
- 卡片 worker 需要 live parent Agent（见上）；没有时轮次延迟而非暂停。
- 卡片 `acceptance` 是仓库可控的 shell，在同样的 sandbox policy 下执行；视仓库为可信输入。
- claim TTL（`ttl`，默认 5m）在 subagent 运行期间不会续租；长卡请调大 `ttl`。
- `hive-tasks` 必须在宿主 PATH 或显式配置。

## License

MIT
