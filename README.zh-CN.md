# dsh-hive-runner

DSH 的 [Hive](https://github.com/d86e/hive) 宿主插件。把原来「一次工具调用跑一轮」的 runner 升级为**常驻 supervisor**：一个 Cordis service + effect 持有的定时器，按仓库注册表持续接卡，浏览器界面关掉后仍在宿主进程里运行。

并发是**按需派生**的：每张 ready 卡一个 subagent，蜂的数量 = 当前 ready 任务数，不是配置里写死的数字。真正的天花板是 DSH 的 `subagent.maxActiveSubagents` 和模型 provider 的限流；超出容量时 supervisor **排队并重试**，不会丢卡。

不新增 HTTP 服务/端口：复用 DSH 自己的命令执行层（`ctx.shell`）、子代理服务（`ctx.subagents`）和同源 Connection Fetch route。插件不 import `node:child_process`；直接 spawn 会绕过 sandbox、会话策略、凭证擦除、输出上限与取消（见 `dsh-hive-panel/docs/RESEARCH.md` §1）。

[English](README.md) | 中文

## 提供什么

| 接口 | 作用 |
| --- | --- |
| `HiveSupervisor`（`ctx.hiveSupervisor`） | 常驻、按仓库调度的状态机：tick、排空 ready 队列、退避、自动暂停 |
| `GET /api/hive-runner?op=status` | 每仓库 `{ repo, state, lastRoundAt, lastError, inFlight, paused, backlog }` |
| `POST /api/hive-runner?op=pause` | 暂停单个仓库（`repo` 放 JSON body 或 query） |
| `POST /api/hive-runner?op=resume` | 恢复单个仓库并清零失败计数 |
| `hive_run_round` 工具 | 立即排空某个仓库的 ready 队列（模型触发） |
| `hive_tasks_ready` 工具 | `hive-tasks ready --json` |
| `hive_board` 工具 | `hive board --json` |
| `hive_supervisor_status` 工具 | 与 `op=status` 相同的数据 |

## 蜂的数量

- **一张 ready 卡 = 一只子代理。** 仓库的 worker 数就是当前 ready 的卡数：十张 ready 卡起十个 worker，两张起两个。数量由任务卡决定，不是配置里写死的。
- **`roleConcurrency` 只是运维限流，不是 worker 数。** 默认 `null`（不限）；只有配置了才按角色限制单仓库并发，未列出的角色仍然不限，`0` 表示禁用该角色（例如 `{ coder: 5 }`、`{ queen: 0 }`）。
- **真正的上限是 DSH 的子代理容量。** DSH profile 的 `subagent.maxActiveSubagents`（再加模型 provider 的限流）决定同时能跑多少。DSH 以 `ACTIVATION_LIMIT_REACHED` 拒绝启动时，已 claim 的卡会放回队列，等 `capacityRetryMs`（默认 2 秒）后重试，不会丢卡；`status` 用 `backlog: { queued, inFlight, completed }` 显示这个队列。
- **在同一条路由上观察和控制。** `GET /api/hive-runner?op=status` 列出每个仓库的状态和 backlog；`POST ?op=pause` / `?op=resume` 带 `{ "repo": "/abs/repo" }` 暂停或恢复一个仓库。默认连续 3 次轮次异常会自动暂停，`resume` 会清零失败预算。

```bash
# 每个仓库排队/正在跑多少
curl -s 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=status' | jq '.repos[] | {repo, state, backlog}'

# 暂停和恢复一个仓库
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=pause' \
  -H 'content-type: application/json' -d '{"repo":"/abs/repo"}'
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=resume' \
  -H 'content-type: application/json' -d '{"repo":"/abs/repo"}'
```

更细的运维细节（调大 `maxActiveSubagents`、token 成本、大队列下的 claim TTL 注意事项）见下面的「容量：到底能同时飞多少蜂」小节。

## Supervisor 语义

一轮 = 读**全部** ready 卡 → 逐张 claim → 作为 DSH subagent 执行 → 校验 HEAD 前进且卡片 acceptance 通过 → 记录 `done`/`fail`。
所有 Hive/git 命令都走 `ctx.shell`，命令白名单为 `hive-tasks ready|claim|show|done|fail --json`（外加固定的 `git rev-parse HEAD` 探针和卡片自己的 acceptance 命令）。

- **一任务一子代理**：默认不限并发，worker 数 = 当前 ready 卡数。
- **单仓库串行**：单个仓库同时只有一个排空流程；跨仓库受 `maxConcurrentRepos`（默认 2）限制。
- **roleConcurrency 只是可选上限**：默认 `null` 不限；配了才作为运维限流，对象里列出的角色受限、未列出的角色仍不限、`0` 表示禁用该角色（例如 `{ coder: 5 }` 或 `{ queen: 0 }`）。
- **容量超限排队不丢卡**：DSH 以 `ACTIVATION_LIMIT_REACHED`（`subagent.maxActiveSubagents` 满）拒绝启动时，已 claim 的卡放回内存队列头部，等 `capacityRetryMs` 后重试；status 用 `backlog: { queued, inFlight, completed }` 暴露队列。

```text
        new / resume
             │
             ▼
          ┌──────┐  tick 到期且 ready 有卡   ┌─────────┐   排空完成   ┌──────┐
          │ idle │ ───────────────────────▶ │ running │ ───────────▶ │ idle │
          └──────┘                          └─────────┘              └──────┘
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
| `running` | 该仓库一轮排空正在执行（`inFlight: true`） | 本轮结束 |
| `backoff` | 无 ready 卡，或上一轮抛异常 | 无卡：120s；异常：`min(idleBackoffMs, intervalMs·2^failures)` → 60s、120s |
| `paused` | 每次 tick 都跳过，必须人工 resume | 无 |

- **暂停**有三种：加载时配置 `paused: ["/abs/repo"]`、`POST ?op=pause`、连续 `maxConsecutiveFailures`（默认 3）次**轮次异常**后自动暂停。
- **恢复**：`POST ?op=resume`（body/query 带 `repo`）。恢复会清零 `consecutiveFailures` 与 `lastError`；自动暂停的仓库不会自己恢复，这正是失败预算的意义。
- 卡片级失败**不算**轮次异常：没产生 commit / acceptance 失败会被记录为 `fail`，然后继续排空队列。
- 环境性错误（没有 live DSH agent 可作为 subagent 的 parent、没有 subagent provider）是**可延迟**的：写 `lastError` 并按 `idleBackoffMs` 退避，但不计入自动暂停。
- supervisor 启动时立刻 tick 一次，之后每 `intervalMs` tick；每仓库独立到期时间，因此某个仓库的长排空不会阻塞其他仓库。
- 定时器挂在 Cordis effect 上，跟随宿主插件生命周期：浏览器 tab 关掉照跑，插件卸载时停止。

### 容量：到底能同时飞多少蜂

`roleConcurrency` 和 supervisor 自己的限制**不是**真正的天花板。真正的天花板是 DSH profile 的 `subagent.maxActiveSubagents`（桌面 profile 默认 80，以实际 profile 为准）加上模型 provider 的限流。

- 一次 tick 发现 200 张 ready 卡，supervisor 就排 200 个 work item，启动 DSH 允许启动的数量；其余显示在 `backlog.queued`，每 `capacityRetryMs`（默认 2s）重试直到完成。
- 想提高并发，在 DSH profile 调大 `subagent.maxActiveSubagents`（例如 128），同时确认 provider 限流。token 消耗随并发近似线性增长，先在小编队仓库测量再逐步拉高。
- 需要确定性的运维上限（降载、控成本）再用 `roleConcurrency`，例如 `{ coder: 5, tester: 2 }`。

### 为什么可能需要 live agent

DSH 的子代理服务要求每个 child 都挂在一个 Agent 下。工具触发的轮次用调用方 agent；supervisor 的轮次没有工具调用，所以优先用 `parentSession`，否则用第一个 live agent。如果一个 session 都不 live，本轮按可延迟错误退避（`lastError` 说明原因，不自动暂停），等有 session 打开后自动继续，不需要动 supervisor。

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
| `maxConcurrentRepos` | `2` | 跨仓库并发上限（单仓库一个排空流程） |
| `maxConsecutiveFailures` | `3` | 自动暂停阈值 |
| `paused` | `[]` | 启动即暂停的仓库绝对路径 |
| `agent` / `ttl` | `dsh` / `5m` | claim 身份 / claim TTL |
| `roleConcurrency` | `null` | 可选的角色并发上限；`null`=不限，未列出的角色不限，`0`=禁用 |
| `capacityRetryMs` | `2000` | 容量排队后的重试间隔 |
| `provider` | `spawn` | 卡片 worker 使用的 subagent provider |
| `parentSession` | `null` | 把 supervisor 排空固定挂到某个 live session |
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
  "roleConcurrency": null,
  "capacityRetryMs": 2000,
  "lastTickAt": "2026-12-04T00:00:00.000Z",
  "lastDiscoverError": null,
  "repos": [
    {
      "repo": "/abs/repo",
      "state": "running",
      "lastRoundAt": "2026-12-04T00:00:01.000Z",
      "lastError": null,
      "inFlight": true,
      "paused": false,
      "pausedBy": null,
      "pausedReason": null,
      "nextAttemptAt": null,
      "consecutiveFailures": 0,
      "lastCards": 0,
      "lastResults": 0,
      "backlog": { "queued": 37, "inFlight": 80, "completed": 12 }
    }
  ]
}
```

`backlog.queued` = 等 DSH 容量（或角色上限）的卡；`backlog.inFlight` = 正在跑的 card worker；`backlog.completed` = 本轮/上次排空已完成的卡。未知 `op` → `400`；缺 `repo` → `400`；未知 `repo` → `404`。

## 安装

装到启动 DSH 宿主的那个 profile 里。**desktop** profile（DSH Desktop 应用跑的那个）只能手工改：`dsh plugin --profile desktop ...` 会以 `profile "desktop" is managed exclusively by the Electron application` 拒绝。

`~/.dsh/profiles/desktop/package.json`：

```diff
   "dependencies": {
+    "dsh-hive-runner": "link:/path/to/dsh-hive-runner",
   },
   "dsh": {
     "profile": {
       "bundles": [
+        "dsh-hive-runner"
       ]
     }
   }
```

```bash
cd ~/.dsh/profiles/desktop
pnpm install
```

行尾 JSON 逗号按实际位置调整：后面还有依赖就保留，是最后一项就去掉。在 profile 的 `cordis.patch.yml` 里给 `hive-runner` entry 配 `config.repos`（或 `autoDiscover`），然后重启 DSH。用 `dsh web` 这类 CLI profile 时，也可以 `dsh plugin --profile web add /path/to/dsh-hive-runner`，装完确认该 profile `package.json` 的 `bundles` 里有 `dsh-hive-runner`。

## 测试

```bash
npm test          # 等价于 node --test test/*.test.js
```

测试是纯 shim（不启动 DSH、不真定时器、不跑真实 CLI），覆盖：默认不限并发一次派完 N 张 ready 卡、DSH 容量超限时排队且不丢卡、roleConcurrency 上限与超限排队、tick 状态机（有卡→跑、无卡→退避、paused→跳过、连续 3 次失败→自动暂停）、pause/resume 路由、命令白名单与引号转义、仓库发现、卡片 done/fail 路径，以及「不直接 spawn 子进程」的架构守卫。

## 风险与限制

- 依赖 DSH 0.2.2-rc.* 的公开宿主 API（`ctx.shell`、`ctx.subagents`、`ctx.tools`、`connection.fetch.register`）；升级 DSH 需回归测试。
- **容量由外部决定且有限**：DSH 的 `subagent.maxActiveSubagents`（桌面 profile 默认 80，以实际 profile 为准）和 provider 限流决定真实并行度。超出的卡停在 `backlog.queued` 并重试；调大 `maxActiveSubagents`（例如 128）可提高吞吐，但 token 消耗随并发近似线性增长——先在小编队仓库测量再逐步拉高。需要确定性上限时用 `roleConcurrency`。
- 排队中的卡会一直持有 Hive claim；如果队列等待超过 claim TTL（`ttl`，默认 5m），卡片会变成可重新认领，队列里的旧副本会以「claim held/lost」跳过。大队列请调大 `ttl`。
- supervisor 排空没有 session：使用部署默认 sandbox 模式，并把仓库固定为 policy 的 workspace root。`read-only` 部署下 claim/写操作会失败（体现在 `lastError`），这是设计边界。
- 卡片 worker 需要 live parent Agent（见上）；没有时排空延迟而非暂停。
- 卡片 `acceptance` 是仓库可控的 shell，在同样的 sandbox policy 下执行；视仓库为可信输入。
- 队列非空时排空会一直等 DSH 容量（按 `capacityRetryMs` 重试）；若其他 agent 长期占满 subagent 槽位，请通过 API 暂停该仓库，而不是等它超时。
- 内存队列不跨 DSH 重启；已 claim 的卡会在 TTL 后回到看板。
- `hive-tasks` 必须在宿主 PATH 或显式配置。

## License

MIT
