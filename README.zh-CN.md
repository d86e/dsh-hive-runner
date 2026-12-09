<div align="center">

# dsh-hive-runner

[English](README.md) · **简体中文**

**DSH 里的常驻 Hive supervisor。** DSH 开着时，它为你配置的仓库持续接 ready 任务，每个任务跑一个 DSH 子智能体（agent），并遵守你在 Hive 面板里设置的每角色智能体上限。

[![CI](https://img.shields.io/github/actions/workflow/status/d86e/dsh-hive-runner/ci.yml?style=for-the-badge&logo=github)](https://github.com/d86e/dsh-hive-runner/actions)
[![npm](https://img.shields.io/npm/v/dsh-hive-runner?style=for-the-badge&logo=npm&color=cb3837)](https://www.npmjs.com/package/dsh-hive-runner)
[![dsh-plugin](https://img.shields.io/badge/dsh--plugin-4D6BFE?style=for-the-badge)](https://github.com/topics/dsh-plugin)
[![License](https://img.shields.io/badge/license-MIT-yellow?style=for-the-badge)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen?style=for-the-badge&logo=node.js)](https://nodejs.org)

</div>

---

[Hive](https://github.com/d86e/hive) 让一群 AI 智能体在 git 里协调：带验收命令的任务、路径公告、在场看板、提交时合并，全部存在仓库自己的 refs 和文件里。[hive-runner](https://github.com/d86e/hive-runner) CLI 跑**一轮**就退出。

**dsh-hive-runner** 把这个循环常驻进 DSH：supervisor 活在 DSH 宿主进程里（不在浏览器 tab 里），关掉面板或窗口都照常工作，只要 DSH 还在运行。每个任务由一个 DSH 子智能体执行，所有命令都走 DSH 自己的 shell 执行层，受部署 sandbox 约束——插件不会绕过 harness 直接 spawn 进程。

## 一眼看清

![Hive 面板预览](docs/hive-panel.svg)

*这个 supervisor 驱动的 Hive 标签页：泳道看板、女王对话与输入框（布局示意）。*

| | |
| --- | --- |
| **安装** | `dsh plugin --profile desktop add dsh-hive-panel dsh-hive-runner`，或在 DSH Desktop 插件菜单里按包名添加这两个包 |
| **支持的 profile** | `desktop`（DSH Desktop）和 CLI profile（如 `web`）；每个 DSH 宿主只跑一个 supervisor |
| **许可证** | MIT |
| **权限** | 派发 DSH subagent，并通过 DSH 的 shell seam 运行 Hive 命令——不在 harness 之外起进程；只作用于配置的仓库（git ref、.hive/）；仅当 shell 用 `npx` 解析缺失的 Hive CLI 时才联网 |
| **兼容性** | DSH 0.2.2-rc.5；Node ≥ 22.19；按角色的并发上限与面板共用（需要 `dsh-hive-panel`） |

## 它做什么

- 对每个已配置的仓库读取 ready 任务，每个任务派一个子智能体。
- **只有运行中的智能体算并发名额**：排队等名额的任务不算；一个任务完成，名额立刻释放，同角色下一个等待的任务马上补上。
- 每个角色有独立上限，未单独配置的角色**默认 5 个运行中的智能体**。
- **0 表示暂停该角色**：它的 ready 任务留在 Hive 看板上，不派活。
- 单仓库一次只处理一轮；不同仓库可以并行（默认 2 个仓库）。
- 任务没产生 commit、验收命令失败或智能体提前停止，会在 Hive 里记为失败，队列继续跑其余任务。
- 仓库连续失败会退避，连续 3 次异常自动暂停；暂停的仓库不会自己恢复。
- 智能体遵循 Hive consensus 公告协议：派发前 supervisor 用 `hive guard` 公告任务的每个 scope 项（包括 `resource:` 键），结束后清除自己的公告。路径已被其他智能体公告时只是提示：智能体照常干活，由 merge-on-commit 在提交时做三方合并（未解决的冲突会保留成标记）。
- 经验是「开工读取、收工写入」的一对：每个任务派发前 supervisor 对每个 scope 路径加仓库根各跑一次 `hive recall`，把去重后的命中结果注入智能体 prompt 顶部；智能体发现真正的新知识用 `hive lesson add` 写回。写经验与读取经验缺一不可，只写不读不会积累。
- 提交受 merge-on-commit 约束：仓库必须装好 merge-on-commit 的 pre-commit 钩子（`hive init` 会装），只有 HEAD 经过该钩子推进的任务才算 done。
- 仓库处于 Hive freeze 模式时，非 fix 任务留在看板上，而不是记为失败。
- **分布式节点。** 有 `.hive/sync.json` 的仓库按 hub 或 worker 节点运行：worker 在每个派发 tick 前跑一次 `hive sync once`；同步失败会拦住该轮的新认领（退避 + `sync-failed` 异常 + `sync_failed` 事件），对端节点由未过期 claim 推导——没有心跳 ref。没有该文件时仓库保持本地单节点（`node: null`）。
- **合并冲突跟进。** 完成任务的提交里带 merge-on-commit 的 `Merge-Conflict:` / `Conflicted-Paths:` trailer 时，supervisor 建一个去重的 coder 任务解决这些路径（标签 `merge-conflict:<id>`，验收要求标记消失且包构建通过），并记录 `merge_conflict_created` 事件。这是 best-effort，从不阻塞或影响原任务。
- **Token 纪律。** worker prompt 最多注入 `lessonPromptLimit`（默认 3）条 scope 匹配的经验，
  公告只带上次运行以来的增量，整份 prompt 有 16 KB 上限。任务的 `model`/`effort` 提示受
  能力门控：只有宿主「子智能体可选择自己的模型」开关打开、且值在该开关的授权列表里时才传给
  新 worker（授权列表以宿主为准，runner 不维护列表）。开关关闭、未授权或级别不支持 → worker
  继承父级，run record 记录能力缺口，任务绝不失败；宿主拒绝时去掉提示重试一次。子代理默认
  继承父级，所以父级开思考时仍可把 worker 设成 `off`/`low`。派发后会核对子会话实际的
  model/effort，不一致会记为能力缺口。DeepSeek 运行时的强度 id 是 `off`/`low`/`high`/`max`；
  Hive 的 `none` 映射为 `off`、`medium` 映射为 `high`。见 hive
  [docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md)。
- **女王自选模型。** 插件为女王注册 `hive_set_model(provider?, model?, reasoningEffort?)`：只改
  发起调用女王的下一步，provider/模型/强度会先在运行时校验（不支持的值会被拒绝），非女王调用
  会被拒绝；绝不会改到某个 worker 会话。

### 跨仓只读订阅

`.hive/watch.json` 列出要观察的其它仓库（`name`、`repo`、`ref`、`paths`、
`createTasks`）。巡检读取被观察 ref 上这些路径的 blob SHA，以及目标仓库的
`refs/hive/v1/gate`：第一次成功读取是基线；只有 gate 变绿后的变更才触发；`(repo, path, newSha)`
去重；目标不可达时退避；被观察仓库永远不会被写入。触发时在本地追加 `cross_repo_change`
事件，若 `createTasks: true` 再建一个标题为 `适配 <repo> 契约变更：<path>` 的 coder 任务
（`createTasks` 默认 `false`：订阅只记事件，不建任务）。
状态里会暴露 watch 列表与 gate 状态；格式与行为见
[hive docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md)。

经验结果会回流到共享记忆：注入给任务的 lesson id 记录在它的 run record 里，任务
`done`/`failed` 后 supervisor 用 pass/fail 调 `hive lesson record`（best effort，失败不会
改变任务结果）。

## 智能体会话归属

智能体跑在**女王会话**里：你打开 Hive 面板并完成 `hive init`（或女王接管）的那个会话；
面板的女王模式（`autoQueen`）会在打开已初始化仓库时自动把该 Session 变成女王，
`/queen on` 与 `/queen off` 可以进入或退出。面板会把这个 Session 登记给 supervisor；
之后每个任务的智能体都以它为 parent——子智能体就出现在同一个会话里，你可以直接点开。

- 女王会话登记前不派发：status 显示 `waiting: no-queen-session`，这是启动顺序提示，不是错误。
- 登记保存在插件内存里，不会被换成别的聊天窗口；插件重启后，面板下次访问会重新登记同一个 Session。
- 登记之后，即使没有别的用户会话、面板/界面关闭，也会继续派发和运行。

## 女王作为协调者 / 监督者 / 复审者

从 0.7 起，注册的女王会话不只是拆任务的角色，而是蜂群的**协调、监督与复审者**：runner 把动作交给
她，并把必须处理的异常投递给她。权威契约是 `hive init` 写出的
`<repo>/.hive/roles/queen.md` 与 `hive-queen` skill，本节说明宿主侧的行为。

### 她可用的动作

| 工具 | 女王用它做什么 |
| --- | --- |
| `hive_board`、`hive_tasks_ready` | 看谁在做什么、现在哪些任务可跑 |
| `hive_tasks` | `list`/`show`（任务 + 最近一次 run 记录：输出尾部、心跳、overlap）与 `add`/`edit`/`split`/`supersede`/`reopen`/`retry`/`rm`，用于目标演进、排序、拆分、处置失败 |
| `hive_arch_review` | 对已验收（done）的任务做架构复审并落一条 `arch_review` 事件 `{ kind, task, verdict, findings }` 到 `.hive/events.jsonl` |
| `hive_events` | 读事件尾部（例如哪些已完成的任务还没复审） |
| `hive_lesson_add`、`hive_recall` | 知识管理：规划前读经验，一轮结束后写经验 |
| `hive_roles` | `list`/`add`/`rm`，管理 `.hive/roles.yaml` 里的角色 |
| `hive_supervisor_status`、`hive_supervisor_control` | 查状态；`pause`/`resume` 仓库、`limits` 调每角色并发上限（节流） |
| `hive_anomalies` | `list`/`ack` 待处理异常摘要，`patrol` 立即巡检一次 |
| `hive_intervene` | 处置卡住的任务（reopen/split/reassign/remove/rebuild/pause/fail/guide/escalate），并把处置记录成事件 |
| `hive_run_round` | 手动跑一轮（需要已登记的女王会话） |

工具边界不变：女王的工具里没有认领或完成任务这一项（`hive-tasks claim` / `done` 只属于
智能体和 supervisor），也没有改代码或 commit 的工具；女王契约同样禁止改代码。任务元数据
（add/reopen/retry/rm）、角色和经验属于协调状态，不是代码。

worker 会话优先豁免：guard 先查 supervisor 的 `isWorkerSession(sessionId)`（activeRuns，含
activation 前预留的 child id），再用 `parentSession === queenSessionId` 或 `origin: "subagent"`
兜底，因此 worker 的 write/edit/bash 不会被当成女王越界，即使它的 cwd 是已初始化的仓库。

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
`(kind, repo, cardId)` 在 10 分钟窗口内合并，任务级事件防抖 3 秒，一分钟的噪声只会变成
**一条**消息。

两条静默保证：

- **只有异常才投递。** 蜂群健康时一条消息都不发；周期性**巡检**（`patrolIntervalMs`，默认 5
  秒）重读 supervisor 状态；同一仓库的 board 读取缓存 2 秒，发现自动暂停、环境错误、
  心跳告警、任务超时或进度 checkpoint 时才投递。
- **没有女王时不丢。** 面板关掉或会话不在，摘要留在待处理列表：`hive_anomalies`
  可列出/确认，`hive_supervisor_status` 报告 `pendingAnomalies`，下一个注册的女王会话
  会把队列冲掉。`notifyQueen: false` 表示只保留待处理列表、不注入。

### 女王编排的门禁

1. **单任务**：智能体提交且任务的 acceptance 命令通过；
2. **架构复审**：女王对每个已验收的任务复审（可下一轮巡检批量做）——目录/模块边界、依赖方向、
   命名、重复实现、错误处理、文档/ADR、与现有模式一致性、测试覆盖；`pass` 落
   `arch_review` 事件，`reject` 用 `reopen --reason` 打回并补细粒度修复任务；
3. **功能组测试**：同一功能单元的一组任务落地后，派发模块级集成测试任务；
4. **总体测试**：交付前分别建成任务——冒烟、端到端、回归、性能、兼容/跨平台、安全、文档与示例
   一致性，每个都有可执行验收；
5. **发版**：只有全部门禁全绿才继续；任何一道失败都变成修复任务 + `after` 依赖，不静默重试。

### 门禁标签与发版就绪

门禁顺序是机械执行的，不只是文字约定。两个标签把看板变成流水线，supervisor 在上一道门禁
全绿前不会派下一道：

| 标签 | 任务 | 何时派发 |
| --- | --- | --- |
| （无） | 普通工作项 | 总是 |
| `gate:group` | 模块/功能组集成测试任务 | 所有普通任务 `done` |
| `gate:overall` | 总体测试任务（冒烟、端到端、回归、性能、兼容、安全、文档） | 所有 `gate:group` 任务 `done` |

只有该阶段每个任务都是 `done` 才算「全绿」：`failed` / `claimed` 的任务会把下一道门禁关着，
女王必须 reopen/删除/修复。这只是标签 + 普通依赖，四态不变。status 每个仓库会给出算好的
`gate`（`phase` 为 base|group|overall|released|no-overall|unknown，含各组 total/done/
outstanding/failed 与 `releaseReady`、`reason`）。`releaseReady` 为 true 的唯一条件是：
存在 `gate:overall` 任务且全部门禁全绿；没有 overall 任务的仓库是 `no-overall`，不允许发版。

### 卡住时的处置

女王是动手处置，不只是报告。`hive_intervene` 执行一个动作，并落一条持久的
`queen_intervention` 事件 `{ kind, task, action, reason, newCards?, removed? }`（写入
`.hive/events.jsonl`）：

| 动作 | 何时用 | 会发生什么 |
| --- | --- | --- |
| `reopen` | 实现路径错了，任务本身没错 | reopen 并把指导写进任务的 `reason`；下一次智能体 prompt 顶部就是 `## Queen guidance for this attempt`，这是指导的主通道 |
| `split` | 任务太粗 | 新建细粒度任务（每个必须有 `acceptance`），reopen 原任务并登记新任务 id |
| `reassign` | 角色/实现路线错了 | 为另一个角色新建任务，reopen 原任务 |
| `remove` | 任务内容无价值或反复失败无意义 | 删除任务，但事件里先记下标题/状态/scope，任务不会无声消失 |
| `rebuild` | 标题/scope/验收/依赖本身写错了 | 删除并重建（新任务在 `reason`/`after` 引用旧 id）；同一个任务最多重建两次 |
| `pause` | 原因是环境问题（外部依赖缺失） | 暂停该仓库派发，status 带原因 |
| `fail` | 确认无解 | 只确认智能体已经判失败的任务（女王不改变任务状态）并记录原因 |
| `guide` | 智能体还活着、补一句有用 | 直接给该智能体会话注入指导消息（可选路径；reopen reason 仍是主通道） |
| `escalate` | 需要人类决策 | 记录升级；同一个任务被处置超过 **3** 次时，runner 还会写 `queen_escalation` 事件并抛出 error 级 `queen-escalation` 异常（红旗） |

每个动作都必须带证据式 reason。reopen 会把指导写进任务的 reason，面板的任务抽屉能看到它，
下一次智能体 prompt 也会以它开头；事件尾部（`hive_events` / 面板事件列表）能看到每次处置
记录，删除类事件还带被删任务摘要。

### 目标演进与任务生命周期

人类的每次发言是主要输入。每次先判断：这是不是对目标的变更——**新增 / 修改 / 删除 / 收窄 /
放宽**？先把理解明确说出来（"这把目标收窄为 X"）再动手。女王不会悄悄改目标；**目标本身变了**
属于要交给人类的四类情况之一，但在已确认的目标框架内，她自主决定并事后汇报。

**自主性。** 拆任务、改任务细节、拆分、删除任务、调顺序、暂停/恢复、重试、架构复审 reject、
标记 superseded——这些都由女王自己决定，做完汇报「改了什么、为什么」，不需要事前征求同意。
只有四类情况找人类：(1) 目标本身变了，或含糊到无法判断范围；(2) 两个要求互相冲突且无法
自洽取舍；(3) 不可逆或高代价动作（发版、删仓库级数据、对外发布）；(4) 同一任务处置 3 次
仍无进展。

任务树是活的，不是一次性计划：

- **edit** —— `hive_tasks action=edit` 局部修改 pending/failed 任务：标题、角色、优先级、
  验收命令、scope（替换语义：runner 会翻译成 scope add/remove）、依赖（替换）、tags 与
  superseded 标记。goal 与 draft 不能编辑；claimed/done 任务先 reopen，CLI 会拒绝。
- **split** —— `hive_tasks action=split` 在一个事务里用**至少两张**细粒度任务替换原任务
  （每张可带自己的验收，否则继承父任务），原任务标记 superseded（`replacedBy` = 第一张子任务），
  状态不变。子任务可覆盖 role/scope/acceptance/after，priority 与 tags 继承父任务。
- **supersede** —— `hive_tasks action=supersede` 只加 superseded 标记，**不改四态**（必须给
  reason）：正在 claimed/running 的任务也可以标记并让它跑完，此后不再派发、也不参与门禁进度。
- **rm** —— `hive_tasks action=rm` 删除已无价值的任务；女王会先写带任务摘要的处置事件，删除
  不会无声消失。

拆解是持续过程：每轮只产出「现在能确定的」任务，后续消息与新发现再用 add/edit/split 调整。
每次变更都要评估影响面：

| 情况 | 女王动作 |
| --- | --- |
| 受影响任务在运行 | `hive_intervene action=pause`（停该仓库新派发）或 `action=abort`（立刻停掉该 worker，任务按 reason 记 failed），或让它跑完再 `action=supersede` |
| 受影响任务仅被 claim 等待 | `hive_tasks action=edit`（优先级/依赖）或 `supersede`，必要时再 reopen/rebuild |
| 已完成的任务被推翻 | reopen（带指导）或新开细粒度修正任务，用 `after` 关联 |
| 依赖消失 | 改受影响任务的 `after`，或重新拆任务 |

事件保证可追溯：hive-tasks 写 `task_edit` / `task_split` / `task_supersede` 到
`.hive/events.jsonl`；runner 为女王的决策写 `queen_intervention { card, action, reason }`。
每次汇报都要说明**改了什么、为什么、影响了哪些任务**。

### 架构复审会被审计

每个 `done` 任务必须有一条 `arch_review` 事件。每次巡检都会核对看板：done 超过
`archReviewGraceMs`（默认 10 分钟）仍无复审的任务会变成 `arch-review-missing` 异常，
记 warning 并进入女王待处理摘要。女王下一轮巡检批量复审，并通过
`hive_arch_review { card, verdict: pass|reject, findings[] }` 落一条
`arch_review` 事件（`{ kind, task, verdict, findings }`）；reject 会 reopen 原任务并
新建细粒度修复任务。

女王契约的同类问题规则：同一类问题出现 3 次就升级为规范——写进
`docs/CONVENTIONS.md` / `AGENTS.md` / ADR，而不是只留在对话里。

### 新增配置

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `patrolIntervalMs` | `5000`（5 秒） | 女王/进度巡检周期；任务板读取缓存 2 秒 |
| `notifyQueen` | `true` | 把摘要注入已注册的女王会话；`false` 只留待处理列表 |
| `anomalyDebounceMs` | `3000` | 合并成一条摘要前的防抖时间 |
| `anomalyMax` | `50` | 待投递异常队列上限 |
| `archReviewGraceMs` | `600000`（10 分钟） | done 任务缺少 `arch_review` 事件多久后被标记 |
| `checkpointDrainMs` | `600000`（10 分钟） | 队列排空后两次进度 checkpoint 的最小间隔 |
| `checkpointIdleMs` | `600000`（10 分钟） | 无 ready 任务多久后触发 idle 进度 checkpoint |
| `rolesBin` | `null` | `hive roles` 的可执行文件（umbrella `@d86e/hive`），默认退回 `hiveBin` |

## 环境要求

- DSH 0.2.2-rc.5，`desktop` 或 `web` profile——插件按这个版本开发；Node 22.19 或更新。
- [hive](https://github.com/d86e/hive) 与 [hive-tasks](https://github.com/d86e/hive-tasks)。
  `hive-tasks` 和 `hive` 默认按 PATH 名调用，shell 找不到时自动用 `npx` 重试；`tasksBin`/`hiveBin`/`rolesBin` 可以显式固定可执行文件。
- 已经用 Hive 初始化过的仓库（`hive init`）；自动发现只找初始化过的仓库。
- [Hive 面板](https://github.com/d86e/dsh-hive-panel) **0.2.3 或更新**。当某个 Session 在面板里成为女王（做完 `hive init`，或以女王模式打开已初始化仓库）时，面板会登记这个女王会话，并在每次面板访问时重新登记；没有这个登记 supervisor 会一直等待、不派发。

## 安装

装到启动目标 DSH 宿主所用的 profile 里。请使用与 DSH 运行时同版本的 `dsh` CLI（本插件声明兼容 DSH 0.2.2-rc.5）：

1. **完全退出 DSH Desktop。** `desktop` profile 归桌面应用管理，应用运行时是锁住的。
   如果桌面应用从没打开过，先启动一次让它生成 `~/.dsh/profiles/desktop/package.json`，再退出。

2. **把面板和插件装进 profile。** `dsh` 和 `pnpm` 需要在 PATH 上；命令会同时更新
   `dependencies` 和 `dsh.profile.bundles`。面板是必需的：它负责登记女王会话并提供
   supervisor 控制项。

   ```bash
   dsh plugin --profile desktop add dsh-hive-panel dsh-hive-runner
   ```

   CLI profile（例如 `web`）用 `dsh plugin --profile web add dsh-hive-panel dsh-hive-runner`，
   重启方式换成 `dsh web`。

3. 在该 profile 的 `cordis.patch.yml` 的 `hive-runner` 条目里配置仓库，重启 DSH，在 Hive 面板打开一个已初始化的仓库，让该 Session 成为女王。

<details>
<summary>手工改 profile（效果相同，仅在 CLI 不可用时使用）</summary>

在 DSH Desktop 退出时，把 `"dsh-hive-panel": "^1.0.0"` 与 `"dsh-hive-runner": "^1.0.0"`
加进 profile 的 `dependencies`、把两个包名加进 `dsh.profile.bundles`，然后
`cd ~/.dsh/profiles/desktop && pnpm install`。

</details>

## 五分钟上手

1. **安装**面板和插件并重启 DSH（见上）。
2. **加一个仓库**到 `hive-runner` 配置：

   ```yaml
   - id: hive-runner
     name: dsh-hive-runner
     config:
       repos:
         - /absolute/path/to/your/repo
   ```

3. **建一个 ready 任务**（在仓库根目录用 Hive CLI）：

   ```bash
   hive tasks add --title "add token refresh" --role coder \
     --scope src/auth.ts --acceptance "npm test -- auth"
   ```

4. **看它跑起来**：supervisor 每 30 秒 tick 一次，认领任务并为它启动一个 DSH 子智能体。Hive 面板显示 supervisor 状态和运行中的智能体数，**智能体的并发上限**里显示每角色上限和等待名额的任务数；智能体提交后验收命令通过，任务就变成 done。
5. **调整智能体数量**：在面板的**智能体的并发上限**里改每角色上限（0 暂停角色），下一次派发生效；要停掉仓库，让女王暂停（`hive_supervisor_control pause`），或在配置里把该仓库放进 `paused` 后重启。

面板关掉 supervisor 也照常跑。要停掉所有工作，暂停仓库（交给女王或写进 `paused`）或从 `repos` 里移除它。

## 怎么改智能体的数量

每角色上限在 **Hive 面板**里设置：

1. 打开 DSH 的 Hive 面板，进入该仓库的 **设置 → 并发上限**（Settings → Concurrency limit）对话框。
2. 在 **智能体的并发上限**（Agent concurrency）里给每个角色填 **并发上限**（Concurrency limit）：表示该仓库里这个角色同时最多跑多少个运行中的智能体。填 0 表示暂停该角色；对话框同时显示「运行」「等待」两列。
3. 下一次派发即生效，不需要重启或重载插件。
4. 数值会写入 `<repo>/.hive/limits.json`，DSH 重启后仍然保留。这个文件是普通 JSON，**可以提交进仓库**，让同一仓库的每台机器/每个同事共享同一套上限。

Hive 视图顶部的 supervisor 状态条显示仓库状态（空闲 / 运行中 / 退避 / 已暂停）、运行中的智能体数，以及 **恢复** 控件。暂停会阻止后续调度（已经在跑的任务会跑完）；恢复后在下一个 tick 重新参与调度。暂停是女王的动作（`hive_supervisor_control pause` / `hive_intervene pause`），或来自启动配置 `paused`。

并发上限对话框按角色显示：当前上限、正在运行的智能体数、等待名额的任务数。对正在跑的任务，
面板会显示智能体会话（可直接打开该会话）、开始时间，以及长时间无输出时的
heartbeat 告警；卡住的任务会在 `cardTimeoutMs`（默认 30 分钟）到点时被 abort 并判失败。

## 设多少个智能体合适？

并发是用户设置项，不是写死的数字。默认每角色 5 个，token 成本可预期；只有把数值调得很大时，才等价于「有多少 ready 任务就派多少个智能体」——因为真正的天花板是 DSH 的子智能体容量和模型 provider 限流：

- DSH profile 的 `subagent.maxActiveSubagents`（以实际 profile 为准）限制整个应用同时存在的子智能体总数。ready 任务超过容量时只会等待并重试，不会丢任务。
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
| `cardTimeoutMs` | `1800000` | 每个任务的硬超时：到点 abort 智能体并判失败 |
| `lessonPromptLimit` | `3` | 单个 worker prompt 注入的 scope 匹配经验上限（按权重取 top-k） |
| `workerEffort` | `low` | 任务没有显式 `effort` 提示时的推理级别；显式 `none`/`off` 会降低且不回退到 `low`；提示仅在宿主模型选择能力可用时生效，否则 worker 继承父级并在 run record 记缺口 |
| `heartbeatWarnMs` / `heartbeatIntervalMs` | `300000` / `30000` | 运行中的智能体多久无输出标记 heartbeat 告警 / 检查间隔 |
| `roleConcurrency` | `{ coder: 5, tester: 5 }` | 每角色智能体数的初始值/兜底值 |
| `defaultRoleConcurrency` | `5` | 未在 `roleConcurrency` 中列出的角色的兜底值 |
| `paused` | `[]` | 启动即暂停的仓库（绝对路径） |
| `agent` / `ttl` | `dsh` / `20m` | claim 身份 / claim TTL。让 `ttl` 不小于 `cardTimeoutMs`，否则长任务会超出 claim 有效期；TTL 到点不会中止运行中的智能体 |
| `provider` | `spawn` | 任务智能体使用的 DSH 子智能体 provider |
| `parentSession` | `null` | 旧版兜底 parent：仅在登记的女王会话不在线时使用 |
| `tasksBin` / `hiveBin` / `rolesBin` | `null` | 显式指定 `hive-tasks` / `hive` / `hive roles`（umbrella `@d86e/hive`）可执行文件（PATH 名或绝对路径）。默认用 PATH 名，找不到时用 `npx -y -p hive-tasks` / `npx -y -p hive-consensus` / `npx -y -p @d86e/hive` 重试一次；`rolesBin` 未设置时退回 `hiveBin` |
| `gitBin` | `git` | git 可执行文件 |
| `cliTimeoutMs` / `headTimeoutMs` / `acceptanceTimeoutMs` | `120000` / `30000` / `900000` | 命令超时 |
| `debug` | `false` | supervisor 详细日志 |

`roleConcurrency` 只是初始值和兜底；面板写入 `.hive/limits.json` 的每仓库数值优先。也可以在这份配置里用绝对路径 key 写仓库级默认值，例如 `{ "/abs/repo": { "coder": 3 } }`。

`hive-tasks` 和 `hive` 默认从 DSH shell 的 `PATH` 解析。PATH 找不到时，supervisor 会把同一条命令用 `npx -y -p <hive-tasks|hive-consensus>` 重试一次；仍然失败时错误里带安装提示（`npm i -g ...` 和该设置的 `tasksBin`/`hiveBin`）。首次使用需要联网让 npx 填充缓存；离线机器请全局安装或把 `tasksBin`/`hiveBin` 固定成绝对路径。DSH 的 shell 服务不可用时插件会直接报错，不会绕过 sandbox。

分布式节点按仓库配置在 `.hive/sync.json`（例如 `{"role":"worker","remote":"git@host:/srv/repo.git","name":"m2"}`），不走插件 config。状态会为那个仓库暴露 `node { name, role, remote, online, lastSyncAt, lastSyncError, peers }`，`hive nodes list` 在 CLI 看到同一份视图。worker 没有可用的 `hive sync` 钩子时报 `hive sync once is not configured` 并拦住派发。

## 架构

```
DSH 宿主进程（应用开着就一直在）
  dsh-hive-runner
   |
   +-- HiveSupervisor：每 30 秒 tick、每仓库退避、暂停/恢复
   |     |
   |     +-- 仓库注册表：config.repos、自动发现、<repo>/.hive/limits.json
   |     +-- ready 任务：经 DSH shell 执行层调用 hive-tasks（受 sandbox 约束）
   |     +-- 每角色队列：只有运行中的智能体算并发名额，默认 5，0 暂停角色
   |     |
   |     +-- 一个任务的一轮
   |           claim -> DSH 子智能体 -> commit + 验收
   |                 -> 校验 -> 在 Hive 看板上 done | fail
   |
   +-- Hive 面板：supervisor 状态条（状态、运行数、恢复）
   |     和智能体的并发上限（每角色上限）
```

节奏归 supervisor 自己（tick、退避、持久化、暂停状态）。任务智能体是普通的 DSH 子智能体，它的命令和 shell 都经 harness 在适用的 sandbox 策略下执行。

## 与 Hive 其他仓库的关系

| 仓库 | 作用 | 与本插件的关系 |
| --- | --- | --- |
| [hive](https://github.com/d86e/hive) | 统一入口：init、roles、tasks、plan、run、board、commit、stats、doctor | supervisor 通过 Hive CLI 读状态和任务 |
| [hive-tasks](https://github.com/d86e/hive-tasks) | 带依赖、优先级、验收命令的任务 | ready 任务的读取、认领、完成、失败都经它 |
| [hive-consensus](https://github.com/d86e/hive-consensus) | 路径公告、在场看板、冻结模式、共享经验 | `hive guard` 公告每个智能体的路径；重叠只是提示，由 merge-on-commit 合并并发写入 |
| [hive-runner](https://github.com/d86e/hive-runner) | 每次调用跑一轮（`hive-run --once`） | 本插件复用同样的轮次原语，但常驻在 DSH 里 |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | 提交时三方合并 | 智能体的提交和普通提交一样经过仓库钩子 |
| [hive-panel](https://github.com/d86e/hive-panel) | DSH 之外的独立只读看板 | 不需要；DSH 原生看板是 [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) |
| [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) | DSH Web 里的 Hive 视图 | 女王登记所必需；显示 supervisor 状态、修改每角色上限、恢复暂停的仓库 |

## 与 `hive-run --watch` 的关系

`hive-run --watch` 是在单个 CLI 进程里对单个仓库循环跑。本插件**不调用** `--watch`，也不改 `hive-runner` CLI：节奏归 supervisor（30s tick、没活退避、每仓库持久化上限、面板恢复）。`hive-run --once` 仍可手工使用；supervisor 在同一仓库上运行时不要重复跑。

## 常见问题与已知限制

**同时能跑多少个智能体？** 每仓库每角色的上限（默认 5）个运行中智能体。跨仓库最多 `maxConcurrentRepos` 个仓库同时处理；再往下的硬天花板是 DSH 的 `subagent.maxActiveSubagents`。放不下的任务只会等待重试，所以把上限调得很大并不会自动提高真实吞吐，token 成本随并发增长。

**任务被 claim 了却迟迟不跑。** claim 在智能体启动前才取得；智能体没给出结论就结束时会留下 claim。超过 claim TTL（`ttl`，默认 20m）后 claim 过期、任务可被重新认领。让 `ttl` 不小于 `cardTimeoutMs`，长任务才不会超出 claim 有效期。

**仓库显示在等待。** 智能体以登记的女王会话为 parent。面板登记之前（`waiting: no-queen-session`）什么都不会派发：supervisor 会等待，而不是直接失败。重启后在 Hive 面板重新打开该仓库即可恢复登记。

**仓库暂停后不会自己恢复。** 这是故意的：连续 3 次失败后的自动暂停、女王/配置暂停，都需要显式恢复（面板的恢复控件、`hive_supervisor_control resume`，或从 `paused` 里移除该路径）。

**它会不问就写吗？** 它通过仓库正常的 Hive 和 git 流程认领任务、提交。验收命令来自任务，也就是来自仓库——把仓库当作可信输入。只读部署无法 claim/写任务。

**DSH 重启后什么还在？** 每角色上限（`.hive/limits.json`）和 Hive 状态（git refs）都在；内存队列和女王登记不在，面板下次访问会重新登记女王会话。上一个 supervisor 进程自己留下的 claim 会在重启后的第一个 tick 被回收：释放路径公告并把任务 reopen（`orphaned by supervisor restart`），不会让面板白等整个 claim TTL；其他 agent 的 claim 不会被碰。

**必须要装 Hive 面板吗？** 必须。supervisor 本身只靠 `cordis.patch.yml` 就能启动，但在有在线 Session 登记为女王之前什么都不会派发；登记由面板完成（初始化/女王模式），上限和恢复控件也在面板里。

## 开发

```bash
npm test          # node --test test/*.test.js（197 项）
npm run check     # node --check index.js 和 lib/
npm pack --dry-run
```

测试是纯 shim（不启动 DSH、不真定时器、不跑真实 CLI），覆盖：默认每角色 5 个、只在运行中算并发名额且完成立刻补位、排队不算名额、0 暂停角色、写入后立即生效且重启后从文件恢复、非法值 400、状态机、任务 done/fail 路径、仓库发现、门禁流水线、女王会话派发与 parent 规则、异常摘要/巡检/投递管线、架构复审与处置事件、命令白名单，以及「不直接 spawn 子进程」的架构守卫。

协议见 [SPEC.md](SPEC.md)，实现说明见 [docs/DESIGN.md](docs/DESIGN.md)。

## License

MIT © Tommy，见 [LICENSE](LICENSE)。
