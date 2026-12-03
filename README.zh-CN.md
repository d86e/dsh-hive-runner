<div align="center">

# dsh-hive-runner

[English](README.md) · **简体中文**

**DSH 里的常驻 Hive supervisor。** DSH 开着时，它为你配置的仓库持续接 ready 任务卡，每张卡跑一个 DSH subagent（「蜂」），并遵守你在 Hive 面板里设置的每角色 worker 上限。

[![CI](https://img.shields.io/github/actions/workflow/status/d86e/dsh-hive-runner/ci.yml?style=for-the-badge&logo=github)](https://github.com/d86e/dsh-hive-runner/actions)
[![npm](https://img.shields.io/npm/v/dsh-hive-runner?style=for-the-badge&logo=npm&color=cb3837)](https://www.npmjs.com/package/dsh-hive-runner)
[![License](https://img.shields.io/badge/license-MIT-yellow?style=for-the-badge)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen?style=for-the-badge&logo=node.js)](https://nodejs.org)

</div>

---

[Hive](https://github.com/d86e/hive) 让一群 AI agent 在 git 里协调：带验收命令的任务卡、路径公告、在场看板、提交时合并，全部存在仓库自己的 refs 和文件里。[hive-runner](https://github.com/d86e/hive-runner) CLI 跑**一轮**就退出。

**dsh-hive-runner** 把这个循环常驻进 DSH：supervisor 活在 DSH 宿主进程里（不在浏览器 tab 里），关掉面板或窗口都照常工作，只要 DSH 还在运行。worker 是 DSH subagent，所有命令都走 DSH 自己的 shell 执行层，受部署 sandbox 约束——插件不会绕过 harness 直接 spawn 进程。

## 它做什么

- 对每个已配置的仓库读取 ready 任务卡，每张卡派一个 worker subagent。
- **只有在飞的 worker 占名额**：排队等名额的卡不占；一张卡完成，名额立刻释放，同角色下一张等待的卡马上补上。
- 每个角色有独立上限，未单独配置的角色**默认 5 个在飞 worker**。
- **0 表示暂停该角色**：它的 ready 卡留在 Hive 看板上，不派活。
- 单仓库一次只处理一轮；不同仓库可以并行（默认 2 个仓库）。
- 卡片没产生 commit、验收命令失败或 worker 提前停止，会在 Hive 里记为失败，队列继续跑其余卡。
- 仓库连续失败会退避，连续 3 次异常自动暂停；暂停的仓库不会自己恢复。
- worker 遵循 Hive consensus 公告协议：派发前 supervisor 用 `hive guard` 公告卡片的每个 scope 项（包括 `resource:` 键），结束后清除自己的公告。路径已被其他 agent 公告时只是提示：worker 照常干活，由 merge-on-commit 在提交时做三方合并（未解决的冲突会保留成标记）。
- 经验是「开工读取、收工写入」的一对：每张卡派发前 supervisor 对每个 scope 路径加仓库根各跑一次 `hive recall`，把去重后的命中结果注入 worker prompt 顶部；worker 发现真正的新知识用 `hive lesson add` 写回。写经验与读取经验缺一不可，只写不读不会积累。
- 提交受 merge-on-commit 约束：仓库必须装好 merge-on-commit 的 pre-commit 钩子（`hive init` 会装），只有 HEAD 经过该钩子推进的卡才算 done。
- 仓库处于 Hive freeze 模式时，非 fix 卡留在看板上，而不是记为失败。

## Worker 会话归属

worker **不会**跑在你当前的聊天会话里。插件启动时会创建并保持一个专用宿主会话
**Hive supervisor**，每张卡的 worker 都以它为 parent。因此：

- 你自己的会话保持干净——卡片 worker 不会出现在你的会话下面。
- 派活不依赖你打开会话：零个用户会话时 supervisor 仍能派发 ready 卡，界面关闭也照跑。
- 面板会显示专用会话（含 session id），并把仓库的 parent source 标成 `dedicated`；
  也能打开每个在跑 worker 自己的会话。
- 如果宿主创建不了专用会话（或它被 dispose），supervisor 会把它标成
  `degraded`/`fallback` 并在状态里写明原因，最后才回退到 live agent。

## 环境要求

- DSH 0.2.2-rc.5，`desktop` 或 `web` profile——插件按这个版本开发；Node 22.19 或更新。
- [hive](https://github.com/d86e/hive) 与 [hive-tasks](https://github.com/d86e/hive-tasks)。
  `hive-tasks` 和 `hive` 默认按 PATH 名调用，shell 找不到时自动用 `npx` 重试；`tasksBin`/`hiveBin` 可以显式固定可执行文件。
- 已经用 Hive 初始化过的仓库（`hive init`），除非开启自动发现。
- [Hive 面板](https://github.com/d86e/dsh-hive-panel)不是必须的，但它是改上限、暂停/恢复仓库最方便的方式。

## 安装

装到启动目标 DSH 宿主所用的 profile 里。请使用与 DSH 运行时同版本的 `dsh` CLI（本插件声明兼容 DSH 0.2.2-rc.5）：

1. **完全退出 DSH Desktop。** `desktop` profile 归桌面应用管理，应用运行时是锁住的。
   如果桌面应用从没打开过，先启动一次让它生成 `~/.dsh/profiles/desktop/package.json`，再退出。

2. **把插件装进 profile。** `dsh` 和 `pnpm` 需要在 PATH 上；命令会同时更新
   `dependencies` 和 `dsh.profile.bundles`：

   ```bash
   dsh plugin --profile desktop add dsh-hive-runner
   ```

   CLI profile（例如 `web`）用 `dsh plugin --profile web add dsh-hive-runner`，
   重启方式换成 `dsh web`。

3. 在该 profile 的 `cordis.patch.yml` 的 `hive-runner` 条目里配置仓库，重启 DSH，打开 Hive 面板的 **Runner** 标签页。

<details>
<summary>手工改 profile（效果相同，仅在 CLI 不可用时使用）</summary>

在 DSH Desktop 退出时，把 `"dsh-hive-runner": "^0.6.6"` 加进 profile 的
`dependencies`、把 `dsh-hive-runner` 加进 `dsh.profile.bundles`，然后
`cd ~/.dsh/profiles/desktop && pnpm install`。

</details>

## 五分钟上手

1. **安装**插件并重启 DSH（见上）。
2. **加一个仓库**到 `hive-runner` 配置：

   ```yaml
   - id: hive-runner
     name: dsh-hive-runner
     config:
       repos:
         - /absolute/path/to/your/repo
   ```

3. **建一张 ready 卡**（在仓库根目录用 Hive CLI）：

   ```bash
   hive tasks add --title "add token refresh" --role coder \
     --scope src/auth.ts --acceptance "npm test -- auth"
   ```

4. **看它跑起来**：supervisor 每 30 秒 tick 一次，认领卡片并为它启动一个 DSH subagent worker。Hive 面板的 Runner 标签页显示每角色上限、在飞 worker 和等待名额的卡数；worker 提交后验收命令通过，卡片就变成 done。
5. **调整蜂群**：在面板里改每角色 worker 数（0 暂停角色），或用同一个标签页暂停整个仓库。改动立即生效。

面板关掉 supervisor 也照常跑。要停掉所有工作，暂停仓库或从 `repos` 里移除它。

## 怎么改「蜂」的数量

全部在 **Hive 面板**里操作：

1. 打开 DSH 的 Hive 面板，进入 **Runner** 标签页。
2. 在 **每角色蜂数量（Per-role workers）** 里给每个角色填数字：表示该仓库里这个角色同时最多跑多少个在飞 worker。填 0 表示暂停该角色。
3. 改完**立即生效**，不需要重启或重载插件。
4. 数值会写入 `<repo>/.hive/limits.json`，DSH 重启后仍然保留。这个文件是普通 JSON，**可以提交进仓库**，让同一仓库的每台机器/每个同事共享同一套上限。

要暂停/恢复整个仓库，用同一个 Runner 标签页里的 **暂停 / 恢复** 按钮。暂停会阻止后续调度；已经在跑的卡会跑完，恢复后在下一个 tick 重新参与调度。

面板会按角色显示：当前上限、正在跑的 worker 数、等待名额的卡数。对正在跑的卡，
面板会显示 worker Session（可直接打开该会话）、开始时间，以及长时间无输出时的
heartbeat 告警；卡住的任务会在 `cardTimeoutMs`（默认 15 分钟）到点时被 abort 并判失败。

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
| `cardTimeoutMs` | `900000` | 每张卡的硬超时：到点 abort worker 并判失败 |
| `heartbeatWarnMs` / `heartbeatIntervalMs` | `300000` / `30000` | 运行中的 worker 多久无输出标记 heartbeat 告警 / 检查间隔 |
| `roleConcurrency` | `{ coder: 5, tester: 5 }` | 每角色 worker 数的初始值/兜底值 |
| `defaultRoleConcurrency` | `5` | 未在 `roleConcurrency` 中列出的角色的兜底值 |
| `paused` | `[]` | 启动即暂停的仓库（绝对路径） |
| `agent` / `ttl` | `dsh` / `20m` | claim 身份 / claim TTL（队列很长时调大 `ttl`） |
| `provider` | `spawn` | 卡片 worker 使用的 DSH subagent provider |
| `parentSession` | `null` | 可选的、作为 worker parent 的 live session |
| `tasksBin` / `hiveBin` | `null` | 显式指定 `hive-tasks` / `hive` 可执行文件（PATH 名或绝对路径）。默认用 PATH 名，找不到时用 `npx -y -p hive-tasks` / `npx -y -p hive-consensus` 重试一次 |
| `gitBin` | `git` | git 可执行文件 |
| `cliTimeoutMs` / `headTimeoutMs` / `acceptanceTimeoutMs` | `120000` / `30000` / `900000` | 命令超时 |
| `debug` | `false` | supervisor 详细日志 |

`roleConcurrency` 只是初始值和兜底；面板写入 `.hive/limits.json` 的每仓库数值优先。也可以在这份配置里用绝对路径 key 写仓库级默认值，例如 `{ "/abs/repo": { "coder": 3 } }`。

`hive-tasks` 和 `hive` 默认从 DSH shell 的 `PATH` 解析。PATH 找不到时，supervisor 会把同一条命令用 `npx -y -p <hive-tasks|hive-consensus>` 重试一次；仍然失败时错误里带安装提示（`npm i -g ...` 和该设置的 `tasksBin`/`hiveBin`）。首次使用需要联网让 npx 填充缓存；离线机器请全局安装或把 `tasksBin`/`hiveBin` 固定成绝对路径。DSH 的 shell 服务不可用时插件会直接报错，不会绕过 sandbox。

## 架构

```
DSH 宿主进程（应用开着就一直在）
  dsh-hive-runner
   |
   +-- HiveSupervisor：每 30 秒 tick、每仓库退避、暂停/恢复
   |     |
   |     +-- 仓库注册表：config.repos、自动发现、<repo>/.hive/limits.json
   |     +-- ready 卡：经 DSH shell 执行层调用 hive-tasks（受 sandbox 约束）
   |     +-- 每角色队列：只在飞占名额，默认 5，0 暂停角色
   |     |
   |     +-- 一张卡的一轮
   |           claim -> DSH subagent worker（「蜂」）-> commit + 验收
   |                 -> 校验 -> 在 Hive 看板上 done | fail
   |
   +-- Hive 面板 Runner 标签页：每角色上限、在飞数、暂停/恢复
```

节奏归 supervisor 自己（tick、退避、持久化、暂停状态）。卡片 worker 是普通的 DSH subagent，它的命令和 shell 都经 harness 在适用的 sandbox 策略下执行。

## 与 Hive 其他仓库的关系

| 仓库 | 作用 | 与本插件的关系 |
| --- | --- | --- |
| [hive](https://github.com/d86e/hive) | 统一入口：init、roles、tasks、run、board、commit、doctor | supervisor 通过 Hive CLI 读状态和任务卡 |
| [hive-tasks](https://github.com/d86e/hive-tasks) | 带依赖、优先级、验收命令的任务卡 | ready 卡的读取、认领、完成、失败都经它 |
| [hive-consensus](https://github.com/d86e/hive-consensus) | 路径公告、在场看板、冻结模式、共享经验 | `hive guard` 公告每个 worker 的路径；重叠只是提示，由 merge-on-commit 合并并发写入 |
| [hive-runner](https://github.com/d86e/hive-runner) | 每次调用跑一轮（`hive-run --once`） | 本插件复用同样的轮次原语，但常驻在 DSH 里 |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | 提交时三方合并 | worker 的提交和普通提交一样经过仓库钩子 |
| [hive-panel](https://github.com/d86e/hive-panel) | DSH 之外的独立只读看板 | 不需要；DSH 原生看板是 [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) |
| [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) | DSH Web 里的 Hive 视图 | 可选界面：显示 supervisor 状态、修改每角色上限 |

## 与 `hive-run --watch` 的关系

`hive-run --watch` 是在单个 CLI 进程里对单个仓库循环跑。本插件**不调用** `--watch`，也不改 `hive-runner` CLI：节奏归 supervisor（30s tick、没活退避、每仓库持久化上限、面板暂停/恢复）。`hive-run --once` 仍可手工使用；supervisor 在同一仓库上运行时不要重复跑。

## 常见问题与已知限制

**同时能跑多少只蜂？** 每仓库每角色的上限（默认 5）个在飞 worker。跨仓库最多 `maxConcurrentRepos` 个仓库同时处理；再往下的硬天花板是 DSH 的 `subagent.maxActiveSubagents`。放不下的卡只会等待重试，所以把上限调得很大并不会自动提高真实吞吐，token 成本随并发增长。

**卡片被 claim 了却迟迟不跑。** 仓库队列里的卡会持有 Hive claim；等待时间超过 claim TTL（`ttl`，默认 20m）后 claim 过期、卡片可被重新认领。队列很长时请调大 `ttl`。

**仓库显示在等待。** worker 需要一个 live DSH agent 作为 parent。没有 live session 时仓库会等待（面板会说明原因），而不是直接失败。

**仓库暂停后不会自己恢复。** 这是故意的：连续 3 次失败后的自动暂停和面板手动暂停，都需要显式恢复。

**它会不问就写吗？** 它通过仓库正常的 Hive 和 git 流程认领卡片、提交。验收命令来自卡片，也就是来自仓库——把仓库当作可信输入。只读部署无法 claim/写卡。

**DSH 重启后什么还在？** 每角色上限（`.hive/limits.json`）和 Hive 状态（git refs）都在；内存队列不在，已 claim 的卡会在 claim TTL 后回到看板。

**必须要装 Hive 面板吗？** 不必须。面板只是改上限和暂停/恢复的便捷前端；只靠 `cordis.patch.yml` supervisor 也能工作。

## 开发

```bash
npm test          # node --test test/*.test.js（124 项）
npm run check     # node --check index.js 和 lib/
npm pack --dry-run
```

测试是纯 shim（不启动 DSH、不真定时器、不跑真实 CLI），覆盖：默认每角色 5 个、只在飞占名额且完成立刻补位、排队不占名额、0 暂停角色、写入后立即生效且重启后从文件恢复、非法值 400、状态机、卡片 done/fail 路径、仓库发现、命令白名单，以及「不直接 spawn 子进程」的架构守卫。

协议见 [SPEC.md](SPEC.md)，实现说明见 [docs/DESIGN.md](docs/DESIGN.md)。

## License

MIT © Tommy，见 [LICENSE](LICENSE)。
