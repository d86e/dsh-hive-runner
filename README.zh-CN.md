# dsh-hive-runner

DSH 的 [Hive](https://github.com/d86e/hive) 宿主插件。它在 DSH 里运行一个**常驻 supervisor**：应用开着时，按仓库持续接 ready 卡，每张卡运行一个 DSH subagent（「蜂」），并遵守你在 Hive 面板里设置的每角色并发数。

supervisor 活在 DSH 宿主进程里（不在浏览器 tab 里）：关掉面板或窗口，只要 DSH 还在运行，它照常工作。所有命令都走 DSH 自己的 shell / subagent 服务，受部署 sandbox 约束，不会绕过 harness 直接 spawn 进程。

[English](README.md) | 中文

## 它做什么

- 对每个已配置的仓库读取 ready 任务卡，每张卡派一个 worker subagent。
- **只有在飞的 worker 占名额**：排队等名额的卡不占；一张卡完成，名额立刻释放，同角色下一张等待的卡马上补上。
- 每个角色有独立上限，**默认每个角色 5 个在飞 worker**（未单独列出的角色也默认 5）。
- **0 表示暂停该角色**：它的 ready 卡留在 Hive 看板上，不派活。
- 单仓库一次只处理一轮；不同仓库可以并行（默认 2 个仓库）。
- 卡片没产生 commit、acceptance 失败或 worker 提前停止，会在 Hive 里记为失败，队列继续跑其余卡。
- 仓库连续失败会退避，连续 3 次异常自动暂停；暂停的仓库不会自己恢复。

## 怎么改「蜂」的数量

全部在 **Hive 面板**里操作：

1. 打开 DSH 的 Hive 面板，进入 **Runner** 标签页。
2. 在 **每角色蜂数量（Per-role workers）** 里给每个角色填数字：表示该仓库里这个角色同时最多跑多少个在飞 worker。填 0 表示暂停该角色。
3. 改完**立即生效**，不需要重启或重载插件。
4. 数值会写入 `<repo>/.hive/limits.json`，DSH 重启后仍然保留。这个文件是普通 JSON，**可以提交进仓库**，让同一仓库的每台机器/每个同事共享同一套上限。

要暂停/恢复整个仓库，用同一个 Runner 标签页里的 **暂停 / 恢复** 按钮。暂停会阻止后续调度；已经在跑的卡会跑完，恢复后在下一个 tick 重新参与调度。

面板会按角色显示：当前上限、正在跑的 worker 数、等待名额的卡数。

## 设多少只蜂合适？

并发是用户设置项，不是写死的数字。默认每角色 5 只，token 成本可预期；只有把数值调得很大时，才等价于「有多少 ready 任务就派多少只蜂」——因为真正的天花板是 DSH 的 subagent 容量和模型 provider 限流：

- DSH profile 的 `subagent.maxActiveSubagents`（桌面 profile 默认 80，以实际 profile 为准）限制整个应用同时存在的 subagent 总数。ready 卡超过容量时只会等待并重试，不会丢卡。
- token 消耗随并发近似线性增长。先在小编队仓库测量，再逐步调高。
- 想要比默认更高的并行度：同时调高面板里的每角色上限和 `subagent.maxActiveSubagents`（例如 128），并确认 provider 限流。

## 配置

部署默认值在 [`cordis.patch.yml`](cordis.patch.yml)，同样的 key 也可作为插件 `config`。用户关心的项：

| Key | 默认 | 含义 |
| --- | --- | --- |
| `repos` | `[]` | 要驱动的仓库绝对路径 |
| `autoDiscover` | `false` | 在 `discoverRoots` 下自动发现已初始化的 Hive 仓库 |
| `discoverRoots` | `[]` | 自动发现的扫描根目录；空 = 使用 `repos` 的父目录 |
| `intervalMs` / `idleBackoffMs` | `30000` / `120000` | 多久找一次活 / 仓库没活时等多久 |
| `maxConcurrentRepos` | `2` | 同时工作的仓库数 |
| `roleConcurrency` | `{ coder: 5, tester: 5 }` | 每角色 worker 数的初始值/兜底值 |
| `defaultRoleConcurrency` | `5` | 未在 `roleConcurrency` 中列出的角色的兜底值 |
| `paused` | `[]` | 启动即暂停的仓库（绝对路径） |
| `agent` / `ttl` | `dsh` / `5m` | claim 身份 / 租约 TTL |
| `provider` | `spawn` | 卡片 worker 使用的 DSH subagent provider |
| `parentSession` | `null` | 可选的、作为 worker parent 的 live session |

`roleConcurrency` 只是初始值和兜底；面板写入 `.hive/limits.json` 的每仓库数值优先。也可以在这份配置里用绝对路径 key 写仓库级默认值，例如 `{ "/abs/repo": { "coder": 3 } }`。

`hive-tasks` 必须在 DSH 宿主进程的 `PATH` 里（或配置 `tasksBin`）。DSH 的 shell 服务不可用时插件会直接报错，不会绕过 sandbox。

## 与 `hive-run --watch` 的关系

`hive-run --watch` 是在单个 CLI 进程里对单个仓库循环跑。本插件**不调用** `--watch`，也不改 `hive-runner` CLI：节奏归 supervisor（30s tick、没活退避、每仓库持久化上限、面板暂停/恢复）。`hive-run --once` 仍可手工使用；supervisor 在同一仓库上运行时不要重复跑。

## 安装

装到启动目标 DSH 宿主所用的 profile 里。**desktop** profile 由 DSH Desktop 应用
管理，`dsh plugin --profile desktop ...` 会拒绝修改，需要手动编辑：

1. 在 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 里加
   `"dsh-hive-runner": "link:/path/to/dsh-hive-runner"`，并在
   `dsh.profile.bundles` 里加 `"dsh-hive-runner"`。
2. 执行 `cd ~/.dsh/profiles/desktop && pnpm install`。
3. 在该 profile 的 `cordis.patch.yml` 的 `hive-runner` 条目里配置仓库，
   重启 DSH，打开 Hive 面板的 Runner 标签页。

CLI profile（例如 `web`）也可以用 `dsh plugin --profile web add /path/to/dsh-hive-runner`，
确认 `dsh.profile.bundles` 里列出了 `dsh-hive-runner`。

## 内部文档

传输协议、请求/响应结构、状态机内部、持久化优先级等实现细节只给维护者：[docs/DESIGN.md](docs/DESIGN.md)。

## 测试

```bash
npm test          # 等价于 node --test test/*.test.js
```

测试是纯 shim（不启动 DSH、不真定时器、不跑真实 CLI），覆盖：默认每角色 5 个、只在飞占名额且完成立刻补位、排队不占名额、0 暂停角色、写入后立即生效且重启后从文件恢复、非法值 400、状态机、卡片 done/fail 路径、仓库发现、命令白名单，以及「不直接 spawn 子进程」的架构守卫。

## 风险与限制

- 真正的天花板是 DSH 的 `subagent.maxActiveSubagents` 和 provider 限流；超出时卡只会等待重试，所以把上限调得很大并不会自动提高真实吞吐。token 成本随并发增长。
- 仓库队列里的卡会持有 Hive claim；如果等待时间超过 claim TTL（`ttl`，默认 5m），claim 会过期、卡片可被重新认领。队列很长时请调大 `ttl`。
- worker 需要一个 live DSH agent 作为 parent。没有 live session 时仓库会等待（面板会说明原因），而不是直接失败。
- supervisor 的轮次没有 session：使用部署默认 sandbox 策略，并把仓库固定为 workspace root。`read-only` 部署无法 claim/写卡。
- 卡片 `acceptance` 是仓库可控的 shell，在同样的 sandbox 策略下执行；视仓库为可信输入。
- 队列在内存里；DSH 重启后，已 claim 的卡会在 TTL 后回到看板。
- `hive-tasks` 必须在宿主 PATH 或显式配置。

## License

MIT
