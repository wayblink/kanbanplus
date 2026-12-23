# Insights — 看板的时间维度

> 状态：**已实现**（`#/insights`，`GET /api/insights`）。
>
> 一句话：**Events 回答"谁做了什么"（逐条流水），Insights 回答"事情在往前走吗"（聚合趋势）。**

## 1. 为什么不叫 Analysis / Dashboard

调研过的工作管理产品，分析页的命名有一条清晰的谱系：

| 名字         | 谁在用                  | 含义                                      |
| ------------ | ----------------------- | ----------------------------------------- |
| **Insights** | Linear、GitHub Projects | 对当前数据做分析、给结论                  |
| Reports      | Jira                    | 固定报表（burndown / velocity），偏产出物 |
| Dashboards   | Linear、Plane、monday   | 可自由拼装的 widget 画布                  |
| Analytics    | Plane                   | 全量数据面，范围更大                      |
| Pulse        | GitHub                  | 一段时间内的活动摘要，适合窄条            |

本页是固定面板、按时间段切、点击钻取——和 Linear / GitHub 的 Insights 同构。叫 Dashboard 会承诺一个我们没做的 widget 编辑器；叫 Analytics 比页面本身大。

`Board` 不改名：在 Jira / Linear / Plane / GitHub 里，board 是**视图**，不是容器；容器是 project，而这里的 project 只是卡片上的一个字段。把看板页叫 `Cards` 会把"东西是什么"和"怎么看它"混在一起。

## 2. 面板

1. **状态总数** — 五个状态的当前卡片数与占比。
2. **吞吐** — 每日完成 / 新建，叠加 7 日滑动平均；7 / 30 / 90 天切换。
3. **分项目 × 状态** — 横向堆叠条形，按活跃卡片数排序；点击跳到 `#/board?project=<slug>`。按 project 聚合，subproject（仓库里的方向）暂不单独拆行。
4. **累积流图（CFD）** — 每日结束时各状态的卡片数，堆叠面积。WIP 膨胀、review 堆积一眼可见。
5. **流动健康度 + 卡住排行** — 本窗口完成卡片的周期时间（中位数 / P85）、真正被阻塞的卡片数；doing ≥3 天 / review ≥2 天的卡片按停留天数倒序排 top 10，可点开卡片、可按项目筛选。排行是当前快照，不随 7/30/90 变化。
6. **实时指挥台 + 过去 24 小时战果（深色两行全宽置顶）** — 统一支持右上角项目筛选（筛选后两行统计与星图一起切换，数据由服务端按 `project` 重算），不随 7/30/90 天切换：第 1 行实时状态（活跃 Agent 按模型 Logo 分布置顶第一位、在执行 Doing、等待审查 Review、待办队列 Todo）；第 2 行过去 24 小时统计（已完成与前 24h 增幅、净清库、推进流转、24h 活跃执行者）；下方为单一时间轴蜂群「24h 状态转移星图」（左上角可点击图例开关认领/提审/完成/其他流转，悬停毛玻璃卡片显示标题与状态转移，点击直达卡片详情）。星图上还叠加一条粉色折线：所选时间段内**运行中 Agent 数量**的采样波动（右侧对应独立刻度，图例可开关；没有采样的时间留白、不连线）。不再渲染底部「分项目 24h 战果」与「刚交付的卡片」两块。DSH 侧边栏同步渲染几乎同款的深色指挥台（含模型 Logo 与状态转移星图、运行中 Agent 折线）。

## 3. 数据从哪来

`GET /api/insights?days=30&tz=Asia%2FShanghai` 由 `packages/core/src/insights.ts` 的 `buildInsights()` 计算：

- **历史**（每日完成/新建、CFD、周期时间）来自事件日志的一次回放。`/api/log` 最多 500 条、按条数分页，90 天的板子不够用，所以聚合在服务端做。
- **当前**（状态总数、分项目、卡住排行）来自当前卡片，和 `/api/board` 的 `projects` 同源。卡住排行在 core 里排序并封顶 10 张，阈值（doing 3 天 / review 2 天）也由 core 导出，客户端不重复声明规则。
- **分日**按调用方传入的 IANA 时区，不是 UTC。事件 `ts` 是 UTC，晚上干的活算到前一天是错的。
- **完成口径**：按"到达 done 的卡片"计数，同一张卡同一天 done→reopen→done 只算一次；这和"当前 done 卡片数"是两个数。
- **24 小时口径**：`[now-24h, now]` 的滚动窗口，对比 `[now-48h, now-24h)`；小时桶从窗口起点按整小时切分，标签用调用方时区。同一张卡重复完成只计一次，并归入最后一次完成的小时；reopen 后仍保留历史完成数，但不进「刚交付」清单。删除卡片保留历史动作，不进交付清单。
- **实时 Agent 口径**：`buildInsights()` 接收 `readRuntimeAgentsSnapshot()` 合并后的 `liveAgents`；有效快照中，主数字与模型分布统计「自身 running」以及「自身 idle 但有 running 后代的主会话（统筹中）」，小字另列主会话/子 Agent、统筹中与 idle 总数。项目归属先用快照里的 `project`，否则用 `cwd` 的路径片段匹配看板上已有的 project slug（含 `-wt` 工作树后缀回退）。模型分布按 Harness 上报的 `model` 字符串与 Agent ID 一起归类（Gemini / DeepSeek / Step / GPT / Claude / Other），不是进程探测。有效快照时 `live` 还会带 `sources`（所有新鲜有效 writer 的 `source`，排序去重，包括刚写入空快照的 writer）、`updatedAt`（最新快照的 `updatedAt`）、`expiresAt`（各新鲜快照中最早的到期时间，即各自 `updatedAt + ttlMs`）和 `ttlMs`（60000）。界面用 `expiresAt` 判断快照是否仍新鲜、用 `updatedAt` 显示「Updated HH:mm:ss」；服务端没有提供 `updatedAt`（旧版本）时才退回用收到响应的时刻显示「Fetched HH:mm:ss」。DSH Host 还会在写操作（`claim`/`review`/`done` 等）中自动透传调用方 Agent 的真实模型为 `--model <provider>/<model>`，让 transition 与后续 Doing 卡片的模型归属可见；这与 runtime 遥测是两条独立的数据路径。
- **无快照时**：`readRuntimeAgentsSnapshot()` 返回 `missing`，服务端与 CLI 的 pulse 传 `undefined` 给 `buildInsights()`，实时区回退到「Doing 卡片的负责人去重」：负责人缺失时用最近事件里的 actor，仍没有事件时按卡片 ID（`card-<id>`）估算；估算按「模型族 + 身份」去重，模型归类同时参考模型字符串与身份（负责人 / actor / Agent ID）。界面标注「Doing owners (estimated) / 执行中卡片负责人（估算）」。此时 `live.source` 是 `board`，不返回 `sources`/`updatedAt`/`expiresAt`/`ttlMs`，时间标签显示浏览器收到响应的「Fetched HH:mm:ss」。这是看板推断，不是实时进程监控。
- **运行中 Agent 曲线口径**：即时快照会被覆盖、没有新刷新时 60s 后过期，留不下历史。服务端启动一个独立于浏览器的采样器，每 30s 读一次合并后的运行时快照，把 `status === "running"` 的 Agent 按 project 分桶只追加写入按 UTC 日期分片的 `<board>/.ukb/runtime-history/YYYY-MM-DD.jsonl`（不归属已知 project 的进入 `__none__`，idle 的统筹主会话不计入，与 `live.runningAgents` 同口径；旧 `<board>/.ukb/runtime-history.jsonl` 仅作只读兼容不再重写）。合并后有效但 0 个 Agent（`empty`）的快照会记下真实的 0；没有有效快照（`missing`）时**显式追加一条 `{ schemaVersion: 1, ts, missing: true }` 缺样标记**，所以曲线上是**断档**而不是 0。服务端按 1.5 个采样周期（45s）作为抖动容差，遇到缺样标记必然断段——漏采一次（中间 60s 没有样本）就不会被连成实线。样本保留 30 天：裁剪器只删除整天都已超过 30 天的过期日分片，从不重写当天活跃分片，且独立于当前是否有遥测；读取时也按同一 30 天窗口过滤。查看长区间时服务端用 LTTB 降采样到最多 720 点，并保留原始断档。`GET /api/insights` 在 `runtimeSeries: { segments: [[{ ts, running }, ...], ...], intervalMs }` 返回已按 time range/project 过滤的结果（`segments` 是二维数组，每个子数组是一段连续的 `{ ts, running }` 点；断档处拆段，缺样标记本身不出现在点里）；`kb board --json --brief --pulse`（DSH 侧栏的 `/api/ukb/cockpit` 数据源）同样携带该字段，远程看板则带 5s 超时向服务端 `/api/insights` 取同一份 `{ live, last24h, runtimeSeries }`，遥测失败或超时时静默降级、不拖垮卡片列表。它**不**使用「Doing 卡片推断」的看板回退值。
- **采样器在哪运行**：历史采样器长在看板服务端（`kb web` / `startServer` 创建的 HTTP 服务），不是 DSH 插件进程。只安装并运行 DSH 插件、没有起看板服务时，实时快照仍会上报，但不会落盘历史曲线。
- 被删除的卡片仍然参与历史回放（删除前的事件算数），但不进当前状态。

## 4. 四 Harness 运行时遥测

Runtime 遥测是**可选增强**：看板、CLI、MCP 与 24 小时 Insights 历史都不依赖任一 Harness。没有可用快照时，界面明确退回看板推断（见上），不会假装在监控进程。

| Harness              | 安装方式                                                 | 触发 / 刷新                                                                                                                                                                                 | running / idle                                                                                                                                                                                                                                      | model 与 cwd                                                                                                | main / subagent                                                                                       | 清场与限制                                                                                                                                                                                                                                                                                                                                                                                                              |
| :------------------- | :------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness** | `kb init --for dsh` + 在 DSH Plugins 添加 `packages/dsh` | 插件加载即上报，之后每 2s 读一次 `ctx.agents.list()`                                                                                                                                        | `agent.status === "running"` 为 running，其余为 idle                                                                                                                                                                                                | model 取 `agent.model.current()` 的 `provider/model`（退回 `options.model`）；cwd 取 session header         | 所有在线 Agent：主会话 + 子 Agent（`origin: subagent`，`parentSession` → `parentId`）                 | 卸载时只向自己的 writer 写空快照（若已发布过）；依赖 Host 提供 `agents.list`，缺 id 的 Agent 跳过；写入失败只记一次警告，不拖垮插件或看板                                                                                                                                                                                                                                                                               |
| **Pi**               | `kb init --for pi`                                       | session / model / agent / turn 生命周期事件 + 每 15s 刷新                                                                                                                                   | `session_start` 为 idle；`agent_start` / `turn_start` / `turn_end` 为 running；`model_select` 保留当前状态；`agent_end` 在有可用 `isIdle()` 时按其结果确认转 idle（仍忙则退避重试），缺失或不可用时采用延迟回退转 idle；`agent_settled` 直接转 idle | model 取 `provider/id`（可空）；cwd 取 `ctx.cwd`                                                            | 每个 Pi 会话只报一条 `main`；**不报 subagent**                                                        | `session_shutdown` 或切换会话时清空自己的 writer；Pi 没有可靠的子 Agent 生命周期，扩展不会猜；共享 telemetry 包加载失败时退回 `kb heartbeat`（自动带 `--server=` 强制走本地 transport）                                                                                                                                                                                                                                 |
| **Claude Code**      | `kb init --for claude-code --local`                      | `.claude/settings.json` 中 8 个生命周期 hooks（同步、单项 2s 超时）：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`、`SubagentStart`、`SubagentStop` | `SessionStart` / `Stop` 为 idle；`UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `SubagentStart` 为 running                                                                                                                                     | model 取 hook 输入，缺失时沿用该 writer 最近一次缓存（24h）；cwd 取输入，缺失时用缓存，再退回 hook 进程 cwd | 主会话 + 子 Agent；`SubagentStart` / `SubagentStop` 带 `agent_id`，子 Agent 的 `parentId` 是主会话 id | `SessionEnd` 清主 writer，`SubagentStop` 清对应子 writer；hooks 尽力而为、失败静默；仅事件驱动、无后台定时心跳：即使 Agent 仍在长耗时运行，连续 60s 没有新的受支持 hook 事件落盘，快照也会超过 TTL 过期（不只是漏掉停止事件）；仅限本地看板目录：`UKB_SERVER` / `config.server` 指向远端时，hook 调用的本地 `kb heartbeat` 会被 CLI 拒绝，hook 静默 fail-open 跳过，不向远端上报；安装后需重启 Claude Code 以加载 hooks |
| **Codex**            | `kb init --for codex --local`                            | `~/.codex/hooks.json`（默认路径，可由 `CODEX_HOME` 覆盖）中同一组 8 个事件；需在 `/hooks` 里信任 KanbanPlus hook                                                                            | 与 Claude Code 相同的事件映射                                                                                                                                                                                                                       | 与 Claude Code 相同：hook 输入，缺失用该 writer 缓存，cwd 再退回进程 cwd                                    | 与 Claude Code 相同；Codex 0.155.1 的子 Agent hook 带父 `session_id` 与子 `agent_id`                  | 清场、仅事件驱动（60s 无新 hook 事件即过期）、仅限本地看板目录与失败规则同 Claude Code；只是配置位置和信任流程不同                                                                                                                                                                                                                                                                                                      |

**共用协议。** 每个 writer 在 `<board>/.ukb/runtime-agents/` 下独占一个 `<writer-slug>-<writerId sha256 前 12 位>.json`，用临时文件 + rename 原子替换自己的文件，不读改写别人的文件。快照是 `{schemaVersion: 1, source, writerId, updatedAt, agents}`；每个 Agent 含 `agentId`、`model`、`cwd`、`kind`（main / subagent）、`status`（running / idle）、`updatedAt`，以及可选的 `project`、`parentId`。读取端逐文件解析，坏文件和过期文件各自忽略，不会互相信任覆盖；TTL 以快照 `updatedAt` 计 60s，并允许 60s 时钟偏移（agent 的 `updatedAt` 过度超前时会被归一到快照时间）。

**合并元数据与新鲜度。** 读取端合并后返回 `updatedAt`（所有新鲜快照里最新的 `updatedAt`，用于「最后更新」显示）、`expiresAt`（各快照 `updatedAt + ttlMs` 中最早的那个，用于新鲜度截止）、`ttlMs`（60000）以及 `sources`（所有新鲜有效快照的 `source` 排序去重；`missing` 时为空数组）。显示时间和到期时间分开，是为了让一个刷新慢的 writer 不能借另一个 writer 的新时间延长自己的有效期。`GET /api/insights` 在存在新鲜快照时把 `sources` 与这三个时间/期限字段放进 `live`，`kb board --json --brief --pulse` 的 `live` 同样携带；没有新鲜快照（`missing`）时 `live.source` 是 `board` 且不带这四个字段。Web 页面会用 `expiresAt` 安排一次定时重绘，到期即把 LIVE 降级为 Stale，不用等下一次轮询；DSH 侧栏在每次渲染/轮询时按同一 `expiresAt` 与 `ttlMs` 判定。旧的或远端服务端若没带 `updatedAt`，界面显示「Fetched HH:mm:ss」而不是「Updated HH:mm:ss」；没带 `expiresAt` 时客户端先按 `updatedAt + ttlMs`、再按接收时间 + `ttlMs` 兜底。

**`missing`、`empty` 与 `ok` 是合并结果。** `missing` 表示没有任何新鲜有效快照（不存在或全部过期），调用方传 `undefined`，Insights 回退到看板推断；`empty` 表示至少有一个新鲜有效快照，但**合并后**总 Agent 数为 0，仍属 runtime 遥测，不回退估算；`ok` 表示合并后至少有 1 个 Agent（例如 Pi 清空自己的 writer 而 DSH 仍有 Agent 时，合并结果仍是 `ok`）。因此 Harness 关闭时应清空自己的 writer，而不是把旧状态留到过期；其他 Harness 的 writer 不受影响。`kb heartbeat --writer-id <id> --source <harness> --clear=true` 可以手工清空一个 writer；`--agent-id` 与 `--agents-json` 是另外两种写入方式（二选一）。

**清场与 `sources` 口径。** 清场（DSH 卸载、Pi `session_shutdown`、Claude Code `SessionEnd` / `SubagentStop`、Codex 对应事件、`kb heartbeat --clear=true`）写的是自己的空快照，不会删除或改写别人的文件。Claude Code 与 Codex 的主会话和子 Agent 各有一个 writer：`SessionEnd` 只清主 writer，`SubagentStop` 只清对应的子 writer，所以一个 Harness 完全退出时两者都要清。清场后，该 Harness 的 Agent 会在下一次成功读取时即被排除（不再计入 `activeAgents`、`mainAgents`/`subagents`、`idleAgents` 和模型分布）；但空快照仍是新鲜有效快照，`sources` 会继续列出这个 Harness。TTL 过期后该 Harness 即从 `sources` 排除，过期文件由读取端尽力回收；同一 Harness 仍有其他新鲜 writer 时保留该 Harness 名称。因此 `sources` 表示「当前有新鲜上报的 writer（含空 writer）」，不等于「有活跃 Agent 的 Harness」；如果所有 writer 都清空，合并结果是 `empty`，`live.source` 仍是 `runtime`，不回退看板估算。

**仅限本地看板目录。** 四个 Harness 的 writer 都只写本机 `<board>/.ukb/runtime-agents/`，远端共享看板服务不会自动收到本机快照。Pi 的 CLI fallback 会自动带 `--server=` 强制走本地 transport；Claude Code / Codex 的 hook 则调用本地 `kb heartbeat --dir ...`，当 `UKB_SERVER` 或 `config.server` 指向远端看板时，CLI 会拒绝本地 heartbeat 命令，hook 静默 fail-open 跳过，不向远端上报。想让远端看板看到运行时 Agent，需要在看板服务所在机器上运行 writer。

**事件驱动刷新限制。** Claude Code 与 Codex 没有后台定时心跳：即使 Agent 仍在长耗时运行，只要连续 60 秒没有新的受支持 hook 事件落盘，其快照就会因超过 TTL 过期，不只是漏掉停止事件才会过期。DSH 每 2s 轮询、Pi 每 15s 刷新并响应生命周期事件，所以在线期间会持续刷新。

**旧文件兼容与迁移。** 旧版本 DSH 写过的单文件 `<board>/.ukb/live-agents.json`（`{updatedAt, agents: [{id, model, cwd, kind, status, parentId?}]}`）仍可只读兼容：读取端把它当作 `source: "dsh"`、`writerId: "legacy"`。新 writer 不再写这个文件；新多 writer 快照与旧文件可以并存，合并时按 `(source, agentId)` 去重，Agent 的 `updatedAt` 更新者胜出（再按快照时间、`source`、`writerId` 确定性打破平局）。旧条目缺 `cwd` 时按空串处理，缺 `id` 的跳过。旧的单文件不会被自动清理；新的受管 writer 文件过期后会被读取端尽力回收，避免无限堆积。

**DSH 的实现细节。** DSH 插件通过 `packages/dsh/src/runtime-snapshot.js`（共享协议的无依赖镜像）写入，避免独立安装 bundle 时找不到 telemetry workspace 包；文件名、schema、校验与原子替换和共享 writer 对齐，60s TTL 与合并逻辑仍由 `packages/telemetry/src/index.ts` 的读取端统一负责。DSH 的 `writerId` 是 `dsh:<pid>:<uuid>`，每个 Host 实例一份文件；Pi 是 `pi:<pid>:<sessionId>`；Claude Code / Codex 是 `<source>:<sessionId>[:<agentId>]`。

**端到端验收。** `scripts/smoke-multi-harness.mjs` 是在**宿主适配器入口**做的联调（直接调用 DSH reporter、Pi heartbeat 模块与安装后的 Claude Code / Codex hook 命令），不是四个交互式客户端的实跑；需要 **Node 26** 与 **Playwright Chromium**，并在构建后运行 `node scripts/smoke-multi-harness.mjs`。脚本在临时目录与隔离 HOME/USERPROFILE 中启动真实的 `kb web`（临时 cwd、临时账户、每次随机的实例 token，`--auth on`），依次验证：无快照时回退为「Board estimated / Doing owners (estimated)」，采样器同时记下 `missing: true` 而非 `running: 0`；DSH reporter、Pi heartbeat 模块、安装后的 Claude Code/Codex hook 四路同时上报时，HTTP `/api/insights`、`kb board --json --brief --pulse` 与 Playwright 无头页面三方一致（页面显示的 `Updated HH:mm:ss` 与 API `updatedAt` 的本地时间逐秒相同，且页面按 `expiresAt` 而不是 `updatedAt + ttlMs` 触发 `Stale`）；真实 `SubagentStop` + `SessionEnd` 清场后 Claude 的 Agent、计数与模型贡献在下一次成功读取即被排除而其余 Harness 保留；超过 TTL 后空 writer 过期即排除出 `sources`（过期文件由读取端尽力回收）。它还会等待服务端 30s 采样器写入按 UTC 日分片（按样本自身 `ts` 对应日期定位）的 `runtime-history`，对比 API 与 CLI pulse 的 `runtimeSeries.segments` 完全一致，并验证显式缺样标记两侧即使相距不足 45s 也不会被连成同一段；阶段 D 只做只读存在性检查，不执行任何宿主二进制。所有阶段与清理（停止 Pi/DSH、关闭浏览器与 `kb web` 并等待退出、删除临时目录并确认消失）全部成功后，脚本才打印 `[PASS]`；清理或中断失败会以非 0 退出。不读写用户 `~/.ukb` 或本机 Harness 配置。

## 5. 取舍

- **一次全量回放**而不是增量缓存：这个规模的板（千级事件）单次请求是毫秒级，缓存带来的失效问题不值得。事件数到十万级时再考虑按日物化。
- **零依赖图表**：内联 SVG 手写，和整个 Web UI 的零构建一致，不引 chart 库。
- **不在 v1**：按 actor 拆分、90 天热力图、可拼装的 widget。需要时再加，数据层已经够用。
- **运行中 Agent 曲线先攒历史**：采样器只在服务端运行期间存样本，首次启动前的时间没有数据（留白）；它也不能从旧事件日志反推历史。采样频率 30s 意味着短于 30s 的尖峰可能被漏掉；超过 1.5 个采样周期（45s）的间隔或显式缺样标记都按断档处理。即时快照在没有新刷新时 60s 后过期，清场的空 writer 同样最多保留 60s。
