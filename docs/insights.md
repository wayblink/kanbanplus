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
6. **实时指挥台 + 过去 24 小时战果（深色两行全宽置顶）** — 统一支持右上角项目筛选（筛选后两行统计与星图一起切换，数据由服务端按 `project` 重算），不随 7/30/90 天切换：第 1 行实时状态（活跃 Agent 按模型 Logo 分布置顶第一位、在执行 Doing、等待审查 Review、待办队列 Todo）；第 2 行过去 24 小时统计（已完成与前 24h 增幅、净清库、推进流转、24h 活跃执行者）；下方为单一时间轴蜂群「24h 状态转移星图」（左上角可点击图例开关认领/提审/完成/其他流转，悬停毛玻璃卡片显示标题与状态转移，点击直达卡片详情）。不再渲染底部「分项目 24h 战果」与「刚交付的卡片」两块。DSH 侧边栏同步渲染几乎同款的深色指挥台（含模型 Logo 与状态转移星图）。

## 3. 数据从哪来

`GET /api/insights?days=30&tz=Asia%2FShanghai` 由 `packages/core/src/insights.ts` 的 `buildInsights()` 计算：

- **历史**（每日完成/新建、CFD、周期时间）来自事件日志的一次回放。`/api/log` 最多 500 条、按条数分页，90 天的板子不够用，所以聚合在服务端做。
- **当前**（状态总数、分项目、卡住排行）来自当前卡片，和 `/api/board` 的 `projects` 同源。卡住排行在 core 里排序并封顶 10 张，阈值（doing 3 天 / review 2 天）也由 core 导出，客户端不重复声明规则。
- **分日**按调用方传入的 IANA 时区，不是 UTC。事件 `ts` 是 UTC，晚上干的活算到前一天是错的。
- **完成口径**：按"到达 done 的卡片"计数，同一张卡同一天 done→reopen→done 只算一次；这和"当前 done 卡片数"是两个数。
- **24 小时口径**：`[now-24h, now]` 的滚动窗口，对比 `[now-48h, now-24h)`；小时桶从窗口起点按整小时切分，标签用调用方时区。同一张卡重复完成只计一次，并归入最后一次完成的小时；reopen 后仍保留历史完成数，但不进「刚交付」清单。删除卡片保留历史动作，不进交付清单。
- **实时 Agent 口径**：DSH Host 每 2s 把 `ctx.agents.list()` 中所有在线 DSH Agent（主会话 + 子 Agent，无论是否由 kb-loop 派出）写入 `<board>/.ukb/live-agents.json`（`{updatedAt, agents:[{id, parentId, model, cwd, kind, status}]}`），`buildInsights()` 以 60s 内的快照为准：主数字与模型分布统计「自身 running」以及「自身 idle 但有 running 后代的主会话（统筹中）」；小字另列主会话/子 Agent、统筹中与 idle 总数（按 cwd 归属到已知 project）。快照缺失或过期时回退到「Doing 卡片的负责人去重」并在界面标注「看板推断」。DSH Host 还会在写操作（`claim`/`review`/`done` 等）中自动透传调用方 Agent 的真实模型为 `--model <provider>/<model>`，让 transition 与后续 Doing 卡片的模型归属可见。
- 被删除的卡片仍然参与历史回放（删除前的事件算数），但不进当前状态。

## 4. 取舍

- **一次全量回放**而不是增量缓存：这个规模的板（千级事件）单次请求是毫秒级，缓存带来的失效问题不值得。事件数到十万级时再考虑按日物化。
- **零依赖图表**：内联 SVG 手写，和整个 Web UI 的零构建一致，不引 chart 库。
- **不在 v1**：按 actor 拆分、90 天热力图、任意时间范围、可拼装的 widget。需要时再加，数据层已经够用。
