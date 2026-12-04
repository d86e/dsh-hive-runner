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

worker 跑在**女王会话**里：你打开 Hive 面板并完成 `hive init`（或女王接管）的那个会话。
面板会把这个 Session 登记给 supervisor；之后每张卡的 worker 都以它为 parent——
子智能体就出现在同一个会话里，你可以直接点开。

- 女王会话登记前不派发：status 显示 `waiting: no-queen-session`，这是启动顺序提示，不是错误。
- supervisor 始终使用登记的那个 Session，绝不会换成别的聊天窗口。
- 登记之后，即使没有别的用户会话、面板/界面关闭，也会继续派发和运行。

## 女王作为协调者 / 监督者 / 复审者

从 0.7 起，注册的女王会话不只是拆卡器，而是蜂群的**协调、监督与复审者**：runner 把动作交给
她，并把必须处理的异常投递给她。权威契约是 `hive init` 写出的
`<repo>/.hive/roles/queen.md` 与 `hive-queen` skill，本节说明宿主侧的行为。

### 她可用的动作

| 工具 | 女王用它做什么 |
| --- | --- |
| `hive_board`、`hive_tasks_ready` | 看谁在做什么、现在哪些卡可跑 |
| `hive_tasks` | `list`/`show`（卡 + 最近一次 run 记录：输出尾部、心跳、overlap）与 `add`/`reopen`/`retry`/`rm`，用于排序、拆分、处置失败 |
| `hive_arch_review` | 对已验收（done）的卡做架构复审并落一条 `arch_review` 事件 `{ card, verdict, findings }` 到 `.hive/events.jsonl` |
| `hive_events` | 读事件尾部（例如哪些已完成的卡还没复审） |
| `hive_lesson_add`、`hive_recall` | 知识管理：规划前读经验，一轮结束后写 lesson |
| `hive_roles` | `list`/`add`/`rm`，管理 `.hive/roles.yaml` 里的角色 |
| `hive_supervisor_status`、`hive_supervisor_control` | 查状态；`pause`/`resume` 仓库、`limits` 调每角色并发上限（节流） |
| `hive_anomalies` | `list`/`ack` 待处理异常摘要，`patrol` 立即巡检一次 |
| `hive_run_round` | 手动跑一轮 |

硬边界不变：女王**不领卡、不结卡**（`hive-tasks claim` / `done` 只属于 worker 和
supervisor），**不改代码、不 commit**。卡片元数据（add/reopen/retry/rm）、角色和经验属于
协调状态，不是代码。

### supervisor 什么时候找女王

runner 把监督事件——`card-failed`、`card-timeout`、`heartbeat-warn`、
`worker-aborted`、`round-failed`、`auto-paused`、`environment-error`——
压缩成一条摘要，并通过 DSH 公开的 Agent inbox **注入女王会话**：

```text
agent.followup({ id, role: 'user', content: [{ type: 'text', text: digest }],
                 source: { kind: 'hive-runner' } })
```

（`followup` 排一个普通下一轮并唤醒女王；`steer`/`inject` 是兜底。带插件 source kind 的
user 消息能通过 session 日志校验，不需要改 DSH。）同类事件按
`(kind, repo, card)` 在 10 分钟窗口内合并，卡级事件防抖 3 秒，一分钟的噪声只会变成
**一条**消息。

两条静默保证：

- **只有异常才投递。** 蜂群健康时一条消息都不发；周期性**巡检**（`patrolMs`，默认 5
  分钟）重读 supervisor 状态，发现自动暂停、心跳告警、卡超时且确有积压时才投递。
- **没有女王时不丢。** 面板关掉或会话不在，摘要留在待处理列表：`hive_anomalies`
  可列出/确认，`hive_supervisor_status` 报告 `pendingAnomalies`，下一个注册的女王会话
  会把队列冲掉。`notifyQueen: false` 表示只保留待处理列表、不注入。

### 女王编排的门禁

1. **单卡**：worker 提交且卡片的 acceptance 命令通过；
2. **架构复审**：女王对每张已验收的卡复审（可下一轮巡检批量做）——目录/模块边界、依赖方向、
   命名、重复实现、错误处理、文档/ADR、与现有模式一致性、测试覆盖；`pass` 落
   `arch_review` 事件，`reject` 用 `reopen --reason` 打回并补细粒度修复卡；
3. **功能组测试**：同一功能单元的一组卡落地后，派发模块级集成测试卡；
4. **总体测试**：交付前分别成卡——冒烟、端到端、回归、性能、兼容/跨平台、安全、文档与示例
   一致性，每张都有可执行验收；
5. **发版**：只有全部门禁全绿才继续；任何一道失败都变成修复卡 + `after` 依赖，不静默重试。

### 门禁标签与发版就绪

门禁顺序是机械执行的，不只是文字约定。两个标签把看板变成流水线，supervisor 在上一道门禁
全绿前不会派下一道：

| 标签 | 卡片 | 何时派发 |
| --- | --- | --- |
| （无） | 普通工作卡 | 总是 |
| `gate:group` | 模块/功能组集成测试卡 | 所有普通卡 `done` |
| `gate:overall` | 总体测试卡（冒烟、端到端、回归、性能、兼容、安全、文档） | 所有 `gate:group` 卡 `done` |

只有该阶段每张卡都是 `done` 才算「全绿」：`failed` / `claimed` 的卡会把下一道门禁关着，
女王必须 reopen/删除/修复。这只是标签 + 普通依赖，四态不变。status 每个仓库会给出算好的
`gate`（`phase` 为 base|group|overall|released|no-overall|unknown，含各组 total/done/
outstanding/failed 与 `releaseReady`、`reason`）。`releaseReady` 为 true 的唯一条件是：
存在 `gate:overall` 卡且全部门禁全绿；没有 overall 卡的仓库是 `no-overall`，不允许发版。

### 卡住时的处置

女王是动手处置，不只是报告。`hive_intervene` 执行一个动作，并落一条持久的
`queen_intervention { card, action, reason }` 事件：

| 动作 | 何时用 | 会发生什么 |
| --- | --- | --- |
| `reopen` | 实现路径错了，卡本身没错 | reopen 并把指导写进卡片的 `reason`；下一次 worker prompt 顶部就是 `## Queen guidance for this attempt`，这是指导的主通道 |
| `split` | 卡太粗 | 新建细粒度卡（每张必须有 `acceptance`），reopen 原卡并登记新卡 id |
| `reassign` | 角色/实现路线错了 | 为另一个角色新建卡，reopen 原卡 |
| `remove` | 卡内容无价值或反复失败无意义 | 删除卡片，但事件里先记下标题/状态/scope，卡不会无声消失 |
| `rebuild` | 标题/scope/验收/依赖本身写错了 | 删除并重建（新卡在 `reason`/`after` 引用旧 id）；同一张卡最多重建两次 |
| `pause` | 原因是环境问题（外部依赖缺失） | 暂停该仓库派发，status 带原因 |
| `fail` | 确认无解 | 只确认 worker 已经判失败的卡（女王不改变卡状态）并记录原因 |
| `guide` | worker 还活着、补一句有用 | 直接给该 worker 会话注入指导消息（可选路径；reopen reason 仍是主通道） |
| `escalate` | 需要人类决策 | 记录升级；同一张卡被处置超过 **3** 次时，runner 还会写 `queen_escalation` 事件并抛出 error 级 `queen-escalation` 异常（红旗） |

每个动作都必须带证据式 reason。reopen 会把指导写进卡片的 reason，面板的卡片抽屉能看到它，
下一次 worker prompt 也会以它开头；事件尾部（`hive_events` / 面板事件列表）能看到每次处置
记录，删除类事件还带被删卡摘要。

### 架构复审会被审计

每张 `done` 卡必须有一条 `arch_review` 事件。每次巡检都会核对看板：done 超过
`archReviewGraceMs`（默认 10 分钟）仍无复审的卡会变成 `arch-review-missing` 异常，
记 warning 并进入女王待处理摘要。女王下一轮巡检批量复审并记录
`hive_arch_review { card, verdict: pass|reject, findings[] }`；reject 会 reopen 原卡并
新建细粒度修复卡。

同一类问题出现 3 次就升级为规范：写进 `docs/CONVENTIONS.md` / `AGENTS.md` / ADR，
而不是只留在对话里。

### 新增配置

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `patrolMs` | `300000`（5 分钟） | 女王巡检周期；只在有待处理项时投递 |
| `notifyQueen` | `true` | 把摘要注入已注册的女王会话；`false` 只留待处理列表 |
| `anomalyDebounceMs` | `3000` | 合并成一条摘要前的防抖时间 |
| `anomalyMax` | `50` | 待投递异常队列上限 |
| `archReviewGraceMs` | `600000`（10 分钟） | done 卡缺少 `arch_review` 事件多久后被标记 |
| `rolesBin` | `null` | `hive roles` 的可执行文件（umbrella `@d86e/hive`），默认退回 `hiveBin` |

## 环境要求

- DSH 0.2.2-rc.5，`desktop` 或 `web` profile——插件按这个版本开发；Node 22.19 或更新。
- [hive](https://github.com/d86e/hive) 与 [hive-tasks](https://github.com/d86e/hive-tasks)。
  `hive-tasks` 和 `hive` 默认按 PATH 名调用，shell 找不到时自动用 `npx` 重试；`tasksBin`/`hiveBin` 可以显式固定可执行文件。
- 已经用 Hive 初始化过的仓库（`hive init`），除非开启自动发现。
- [Hive 面板](https://github.com/d86e/dsh-hive-panel) **0.2.3 或更新**。在面板里初始化仓库时会登记女王会话（每次面板访问都会重新登记）；没有这个登记 supervisor 会一直等待、不派发。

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

在 DSH Desktop 退出时，把 `"dsh-hive-runner": "^0.7.0"` 加进 profile 的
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