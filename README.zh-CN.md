# KanbanPlus

[English](README.md) · 简体中文

[![npm](https://img.shields.io/npm/v/kanbanplus)](https://www.npmjs.com/package/kanbanplus) [![CI](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml) [![Release](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml/badge.svg)](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml) [![dsh](https://img.shields.io/badge/dsh-%E2%89%A5%200.2.2--rc.1-4d6bfe)](packages/dsh/package.json) [![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

> **KanbanPlus（`/kb`）** — 一块人和编程 Agent 共用的事件溯源看板，以及一套多模型持续并发交付流水线。
> _（前身 `using-kanban` / `ukb`；`ukb` 与 `/ukb` 完整向后兼容。）_

大多数编程 Agent 习惯在单次对话里维护私有待办——一关会话就丢；而当你同时跑多个 Agent 时，谁认领了哪张卡、哪两张卡会改到同一个文件、交付的代码有没有经过独立模型把关，全都一团乱麻。

**KanbanPlus** 把人和编程 Agent 拉到**同一块共享看板**上（CLI、Web UI、MCP、DeepSeek Harness、Pi、Codex 四门同源）。配合 **`/kb-loop`** 技能，单个项目的看板可以直接变成**槽位驱动的多模型持续交付流水线**：中枢模型统筹依赖与 `git worktree` 隔离，多个开发/修复子代理并行写代码与单测，独立只读审查模型守住每一张卡的 `done` 门禁。

![KanbanPlus 架构与 /kb-loop 多模型持续并发流水线](docs/kb-loop-architecture.png)

---

## 为什么做 KanbanPlus？

| 维度                | `TODO.md` / 对话待办     | 传统 Jira / Linear                | 单一工具附带的 Agent 看板        | **KanbanPlus（`/kb` + `/kb-loop`）**                                                        |
| :------------------ | :----------------------- | :-------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------ |
| **跨端统一真相**    | 随会话消失，或跨分支飘移 | 偏重人类流程，本地 Agent 接入繁琐 | 通常绑定某一个 IDE 或 harness    | **单一事件溯源内核**，CLI（`kb`）、Web UI（SSE）、MCP、DSH、Pi、Codex 实时互通              |
| **多 Agent 防撞车** | 无保护，容易互相覆盖     | 靠人工分派                        | 常见串行队列或弱锁               | **`claim_conflict` 抢单保护** + 在跑卡片动态写范围冲突检测                                  |
| **并行吞吐效率**    | 串行                     | 不适用                            | 批次屏障（慢卡拖住整批空闲槽位） | **滑动并发窗口（`min–max`）**：任意子代理一完成空出槽位立刻补位认领下一张卡                 |
| **质量门禁**        | 模型自己给自己打勾       | 仅人工 PR 审查                    | 同一模型既写又审                 | **独立模型只读 Review 硬门禁**（`PASS` / `CHANGES_REQUESTED` → 独立 fix worktree 循环修复） |
| **部署弹性**        | 仅本机                   | 仅云端 SaaS                       | 仅本机                           | **本机零配置 SQLite 开箱即用**，一键 Docker Compose 升级 Postgres + Caddy HTTPS 团队共享    |

---

## 核心特性

- **四个入口，一块看板。** `kb` 命令行（别名 `kanbanplus`、`ukb`）、DeepSeek Harness 里的 `/kb` 命令与原生工具、**KanbanPlus** 侧边栏面板，以及 Web UI 背后的 HTTP/SSE API，全部走同一套引擎（`packages/core`），绝不出现两套状态解释。
- **多模型持续并发流水线（`/kb-loop`）。** 严格锁定单个 `project`（绝不做全局扫板）；启动时弹出交互选项确认各环节模型（`orchestrator`、`dev`、`fix`、`review`）与整体 subagent 并发窗口（如 `2–6`，含预留审查槽位）；空出槽位立刻按 `review → fix → dev` 补位，每张卡在独立 `git worktree` 开发并通过独立模型只读审查 `PASS` 才能 `kb done`。详见 **[`/kb-loop` 实战指南](docs/kb-loop.md)**。
- **事件溯源存储。** 每次写操作都是一条追加事件，看板状态、审计日志和周期统计全部由事件日志推导；卡片 ID 与事件 ID 各自独立递增。默认 SQLite，一行参数切换 JSONL、内存或 Postgres。
- **严谨的交接语义。** 五个状态（`someday`、`todo`、`doing`、`review`、`done`）、三级优先级（`high`/`normal`/`low`）、任意深度的伞卡父子层级（两端状态联动）、独立的上游/下游阻塞依赖，以及可在 Web UI 内联渲染的本地文档备注。
- **面向人类的 Web UI 与 Insights。** SSE 实时同步、拖拽流转、完整卡片事件历史、内置双语手册（`#/docs`），以及按本地时区计算的 7/30/90 天吞吐、累计流、周期时间中位数/P85 与滞留卡片定位。
- **为团队共享做好准备。** 默认仅绑定 loopback；支持 scrypt 哈希账号、浏览器 HTTP Basic 登录、可吊销机器令牌，以及仓库自带的 Docker Compose + Caddy + Postgres + 自动备份栈。

---

## 界面截图

![看板：五个状态，一张伞卡和它的子卡](docs/web-ui.png)

_看板主视图：五列状态、嵌套伞卡进度（`▸done/total`）、多维筛选与 SSE 实时同步。_

<details>
<summary>展开更多截图：Insights 周期统计、卡片详情与 DeepSeek Harness 侧边栏</summary>

![Insights：吞吐、累计流，以及卡在 Doing / Review 的工作](docs/web-ui-insights.png)

_Insights 回答「这周干得怎么样」：吞吐量、累计流、周期时间中位数/P85 与滞留工作。_

![卡片弹窗：正文、关联、子卡和历史](docs/web-ui-card-dialog.png)

_卡片详情页：Markdown 正文、上下游关联、子卡列表、文档备注与完整事件审计历史。_

![DeepSeek Harness 里的 KanbanPlus 侧栏，按状态分列](docs/dsh-kanban.png)

_DeepSeek Harness 侧边栏：自动按当前工作区匹配项目、原位展开卡片详情、长列支持分页展开。_

</details>

---

## 60 秒快速上手

### 1. 一行安装 CLI

需要 Node.js 20+。安装 `kanbanplus` 后会自动把 `kb`、`kanbanplus` 与兼容别名 `ukb` 加入 `PATH`：

```bash
npm install -g kanbanplus
kb doctor
```

<details>
<summary>从源码构建安装（适合本地开发）</summary>

```bash
git clone https://github.com/wayblink/kanbanplus.git
cd kanbanplus
pnpm install --frozen-lockfile
pnpm build
(cd packages/cli && npm link)
```

</details>

### 2. 建第一张卡并打开 Web 界面

```bash
kb add "修复登录校验" --project web --subproject auth --assignee codex \
  --body "目标文件：src/auth/login.ts。验收：空邮箱返回 400 并补单测。"
kb board --project web
kb web
```

第一次写操作自动在 `~/.ukb/` 初始化本地数据库（可用 `--dir <目录>` 或 `UKB_DIR` 自定义位置）。

### 3. 接入 DeepSeek Harness 并启用 `/kb-loop`

```bash
kb init --for dsh
```

在 DeepSeek Harness 的 **Plugins** 中安装 **`@wayblink/kanbanplus-dsh`**（或在本地开发时选择仓库中的 `packages/dsh`，要求 DSH `>= 0.2.2-rc.1`）；如需全局启用 `/kb-loop`，将 `packages/pi/skills/kb-loop` 软链到 `~/.agents/skills/kb-loop`（或安装 `@wayblink/kanbanplus-pi`）。安装后即可获得：

- `/kb` 斜杠命令（兼容 `/ukb`）与原生看板工具；
- **KanbanPlus** 右侧边栏面板、顶栏右上角快捷入口与输入框实时计数 chip；
- **`/kb-loop <project>`** 交互式多模型持续并发流水线。

---

## 多模型持续并发流水线（`/kb-loop`）

把某个项目的任务卡和依赖放上看板后，在 DeepSeek Harness 中运行 `/kb-loop <project>`（或 `/kb-loop #<umbrella_id>`）：

1. **严格锁定单个 `<project>`**：绝不无 `--project` 扫描全局看板，也不触碰其他项目的卡片。
2. **启动交互选配**：自动读取 `~/.config/ukb/config.json`（或仓库 `.kb-loop.json`）中的默认值，在开工前一次性弹出选项让你确认 `orchestrator`、`dev`、`fix`、`review` 各环节模型与整体 subagent 并发窗口（如 `2–6`、预留审查槽位；加 `--yes` 可跳过确认）。
3. **滑动窗口即时补位**：任意子代理一完成空出槽位，立刻按 `P1 Review → P2 Fix → P3 就绪 Dev` 补位认领下一张无写冲突卡片，彻底消除慢卡拖垮整批的屏障。
4. **独立只读 Review 硬门禁**：每张卡在独立 `git worktree` 开发，由中枢集成合并与冒烟后再交给独立模型只读审查，直到 `PASS` 才执行 `kb done`。

本机默认配置示例（`~/.config/ukb/config.json`）：

```json
{
  "owner": "your-name",
  "loop": {
    "models": {
      "orchestrator": "<gemini-provider>/<gemini-model>",
      "dev": "<deepseek-provider>/<deepseek-model>",
      "fix": "<deepseek-provider>/<deepseek-model>",
      "review": "<gpt-provider>/<gpt-model>"
    },
    "concurrency": { "min": 2, "max": 6, "reserveReview": 1 }
  }
}
```

完整配置、调度细节与排障见 **[docs/kb-loop.md](docs/kb-loop.md)** 与技能规范 **[packages/pi/skills/kb-loop/SKILL.md](packages/pi/skills/kb-loop/SKILL.md)**。

---

## 常用命令速查

| 想做什么           | 命令                                                                       |
| :----------------- | :------------------------------------------------------------------------- |
| 查看分配给我的卡片 | `kb mine`（或直接 `kb`）                                                   |
| 查看指定项目的看板 | `kb board --project web`                                                   |
| 新建一张任务卡     | `kb add "标题" --project web --assignee codex --body "目标文件与验收标准"` |
| 查看详情与事件历史 | `kb show 12`                                                               |
| 动手前先认领       | `kb claim 12`（`todo → doing`）                                            |
| 移交评审           | `kb review 12`（`→ review`）                                               |
| 验收通过           | `kb done 12`（`→ done`）                                                   |
| 暂时搁置           | `kb move 12 someday`                                                       |
| 设置阻塞依赖       | `kb block 12 --by 11`                                                      |
| 挂到伞卡下面       | `kb parent 12 --of 10`                                                     |
| 挂一份本地设计文档 | `kb note 12 "设计文档" --url docs/design.md`                               |
| 启动本地 Web UI    | `kb web`                                                                   |

完整命令见 `kb help`（`kanbanplus` 与 `ukb` 和 `kb` 完全等价）。

---

## Agent 与 Harness 集成

在目标代码仓库中运行对应安装命令（`--dry-run` 可预览改动；`--local` 指向本地构建）：

| Harness              | 安装命令                                                           | 效果                                                                                              |
| :------------------- | :----------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| **DeepSeek Harness** | `kb init --for dsh` + **Plugins → Add plugin**（`packages/dsh`）   | 原生看板工具、`/kb`（`/ukb`）、**KanbanPlus** 侧边栏、chip 与 `AGENTS.md`                         |
| **Codex**            | `kb init --for codex --local`                                      | `~/.codex/config.toml` stdio MCP 配置 + `AGENTS.md`（[Codex 侧栏预览](packages/codex/README.md)） |
| **Claude Code**      | `kb init --for claude-code --local`                                | `.mcp.json` + `CLAUDE.md`                                                                         |
| **Pi**               | `kb init --for pi`                                                 | 本地 `packages/pi` 扩展（`/kb`、`/kb gui`、`/kb web`）+ 技能 + `AGENTS.md`                        |
| **opencode**         | `kb init --for opencode --local`                                   | `opencode.json` + `AGENTS.md`                                                                     |
| **其他 MCP 客户端**  | `node /path/to/kanbanplus/packages/mcp/dist/bin.js --agent <name>` | `kanban_*` 工具集 + `kanban://board` 资源                                                         |

### 运行时遥测（可选）

Insights 的实时指挥台可以显示目前真正在干活的 Agent。它是叠在看板之上的可选增强：看板、CLI 与 24 小时历史都不依赖它；它反映的是各 Harness 对自己会话的尽力上报，不是操作系统级的进程监控。

| Harness              | 触发 / 刷新                                                                                                                                                                                  | 上报内容                                                                                                                                                                                                                                                                                              | 限制与清场                                                                                                                                                                                                                                                                                                                                                                                     |
| :------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DeepSeek Harness** | 随 bundle 加载；每 2s 读一次 `ctx.agents.list()`（加载即首次上报）                                                                                                                           | running/idle 取 Agent 状态；model 取 `provider/model`（可退回 `options.model`）；cwd；主会话与子 Agent，并带父会话关联                                                                                                                                                                                | 依赖 Host 提供 `agents.list`；缺 id 的 Agent 跳过；卸载时只清自己的 writer；写失败只警告一次，不阻塞看板                                                                                                                                                                                                                                                                                       |
| **Pi**               | 会话 / 模型 / 轮次生命周期事件 + 每 15s 刷新                                                                                                                                                 | 每个会话一条 `main`；`session_start` 为 idle；`agent_start` / `turn_start` / `turn_end` 为 running；`model_select` 保留当前状态；`agent_end` 在有可用 `isIdle()` 时按其结果确认转 idle（仍忙则退避重试），缺失或不可用时采用延迟回退转 idle；`agent_settled` 直接转 idle；model 为 `provider/id`；cwd | Pi 没有可靠的子 Agent 生命周期，所以不报 subagent；`session_shutdown` 或切换会话时清自己的 writer；共享遥测包加载失败时退回 `kb heartbeat`（自动带 `--server=` 强制本地 transport）                                                                                                                                                                                                            |
| **Claude Code**      | 项目 `.claude/settings.json` 的 8 个 hooks（`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SessionEnd`、`SubagentStart`、`SubagentStop`）；同步执行，单项 2s 超时 | running/idle 由事件映射；model 取 hook 输入，缺失时沿用该 writer 的 24h 缓存；cwd 取输入 / 缓存，最后退回 hook 进程 cwd；主会话 + 子 Agent（父会话关联）                                                                                                                                              | `SessionEnd` 清主 writer，`SubagentStop` 清子 writer；hooks 失败静默；仅事件驱动、无后台定时心跳：即使 Agent 仍在长耗时运行，连续 60s 没有新的受支持 hook 事件落盘，快照也会因超过 TTL 过期（不只是漏掉停止事件）；仅限本地看板目录：`UKB_SERVER` / `config.server` 指向远端时，hook 调用的本地 `kb heartbeat` 会被 CLI 拒绝，hook 静默 fail-open 跳过，不向远端上报；安装后需重新加载 Harness |
| **Codex**            | `~/.codex/hooks.json`（默认路径，可由 `CODEX_HOME` 覆盖）中的同一组 8 个事件；需在 `/hooks` 里信任该 hook                                                                                    | 与 Claude Code 相同的事件映射；子 Agent hook 带父 `session_id` 与子 `agent_id`                                                                                                                                                                                                                        | 清场、仅事件驱动（60s 无新事件即过期）、仅限本地看板目录与失败规则同 Claude Code                                                                                                                                                                                                                                                                                                               |

每个 writer 在 `<board>/.ukb/runtime-agents/` 下独占一个文件并原子替换，一个 Harness 不会覆盖另一个；读取端合并所有未过期文件，坏文件或过期文件各自忽略（TTL 以 `updatedAt` 起算 60s）。旧的单文件 `.ukb/live-agents.json` 仍可只读兼容，按 `source: "dsh"` 与新多 writer 快照合并，并按 `(source, agentId)` 去重（Agent 的 `updatedAt` 更新者胜出）。Insights 把 running 的 Agent 和「自身 idle 但有 running 后代的主会话（统筹中）」计为活跃，idle 另列。`missing` 表示没有任何新鲜有效快照（不存在或全部过期），只有这时才回退到去重后的 Doing 卡片负责人，并标注「Doing owners (estimated) / 执行中卡片负责人（估算）」；`empty` 表示至少有一个新鲜有效快照，但**合并后**总 Agent 数为 0，仍属 runtime 遥测，不回退估算；`ok` 表示合并后至少有 1 个 Agent——例如 Pi 清空自己的 writer 而 DSH 仍有 Agent 时，合并结果仍是 `ok`。完整矩阵与规则见 [docs/insights.md](docs/insights.md)。

新鲜快照还会带上 `sources`、`updatedAt`、`expiresAt` 与 `ttlMs`：`sources` 是所有新鲜有效 writer 的 `source` 排序去重（包括刚写入空快照的 writer）；`updatedAt` 是最新的 writer 时间，`expiresAt` 是各 writer `updatedAt + ttlMs` 中最早的到期时间，客户端用它判断是否仍新鲜——一个刷新慢的 writer 不能借另一个 writer 的新时间延长自己。界面有快照时间时显示「更新于 HH:mm:ss」，旧服务端没带 `updatedAt` 时退回浏览器收到响应的「获取于 HH:mm:ss」；`ttlMs` 为 60000。清场写入的是空快照：该 Harness 的 Agent 会在下一次成功读取时即从计数与模型分布中移除，而它的名称留在 `sources` 中仅限这份快照仍新鲜的期间（最多 60s TTL）；一旦 writer 超过 60s TTL 即从 `sources` 排除，即使过期文件尚未被删除——过期文件由读取端尽力回收，排除不以删除成功为前提。因此 `sources` 列出的是「有新鲜快照的 writer（含空 writer）」，不只是「有活跃 Agent 的 Harness」。服务端每 30s 采样的运行中 Agent 历史写入按 UTC 日期分片的 `<board>/.ukb/runtime-history/YYYY-MM-DD.jsonl`，`/api/insights` 与 `kb board --json --brief --pulse` 都通过 `runtimeSeries` 暴露这份历史；具体结构、断档与降采样规则见 [docs/insights.md](docs/insights.md)。

**仅限本地看板目录。** 四个 Harness 的 writer 都只写本机 `<board>/.ukb/runtime-agents/`，远端共享看板服务不会自动收到本机快照。Pi 的 CLI fallback 会自动带 `--server=` 强制走本地 transport；Claude Code / Codex 的 hook 则调用本地 `kb heartbeat --dir ...`，当 `UKB_SERVER` 或 `config.server` 指向远端看板时，CLI 会拒绝本地 heartbeat 命令，hook 静默 fail-open 跳过，不向远端上报。

**事件驱动刷新限制。** Claude Code 与 Codex 没有后台定时心跳：即使 Agent 仍在长耗时运行，只要连续 60 秒没有新的受支持 hook 事件落盘，其快照就会因超过 TTL 过期，不只是漏掉停止事件才会过期。DSH 每 2s 轮询、Pi 每 15s 刷新并响应生命周期事件，所以在线期间会持续刷新。

---

## 配置、团队部署与文档导航

- **统一配置文件**：`~/.config/ukb/config.json`（或 `$XDG_CONFIG_HOME/ukb/config.json`）存放 `owner`、`agent`、`server`、`auth`、`guidance`、`overlay` 与 `loop` 默认配置。
- **访问开关**：`auth: true`（默认）要求账号校验并保留卡片权限守卫；`auth: false` 仅用于个人或受信任看板，同时关闭两者并允许匿名写入。CLI、`ukb web` 与 MCP 按 `--auth on|off` → `UKB_AUTH` → 显式 `config.auth` 的顺序解析；独立 `ukb-server` 有意只读 `--auth` → `UKB_AUTH`，让部署侧的认证保持显式，避免个人配置文件意外放开非回环绑定。合法值包括大小写不敏感的 `on|off`、`true|false`、`1|0`、`yes|no`、`enable|enabled`、`disable|disabled`，其他非空值一律报错，不会静默当成 `off`。`--open-access` 与 `--allow-anonymous` 保留为旧的卡片守卫/绑定策略开关。
- **多存储后端**：默认 SQLite（`~/.ukb/board.db`），支持 JSONL、内存或 Postgres（`--storage postgres --pg-url ...`）。
- **团队 HTTPS 托管**：内置账号管理（`kb user add`）、可吊销机器令牌（`kb user token add`）、客户端登录（`kb login`）、数据迁移（`kb migrate --to postgres|<url>`），以及 Caddy + Postgres + 自动备份的 Docker Compose 栈（`ghcr.io/wayblink/kanbanplus:latest`）。

### 文档索引

| 文档                                                           | 内容                                                                             |
| :------------------------------------------------------------- | :------------------------------------------------------------------------------- |
| [docs/kb-loop.md](docs/kb-loop.md)                             | 多模型 `/kb-loop` 配置、滑动并发窗口、启动交互选择与安全底线                     |
| [docs/dsh-integration.md](docs/dsh-integration.md)             | DeepSeek Harness 插件架构、Node 解析、侧边栏与 chip                              |
| [docs/deployment.md](docs/deployment.md)                       | Docker Compose、Caddy HTTPS、Postgres、备份与迁移部署手册                        |
| [docs/shared-board-accounts.md](docs/shared-board-accounts.md) | 账号体系、scrypt 哈希、HTTP Basic、机器令牌与访问控制                            |
| [docs/parent-child.md](docs/parent-child.md)                   | 嵌套伞卡与两端联动流转规则                                                       |
| [docs/insights.md](docs/insights.md)                           | 吞吐量、累计流、周期时间与滞留卡片指标说明                                       |
| [docs/local-ci.md](docs/local-ci.md)                           | 本地同款 CI（`pnpm verify`）、Node 26 预检、Playwright Chromium 与 pre-push 钩子 |

---

## 本地开发

```bash
pnpm verify        # 全量本地 CI：按顺序跑完 CI 的全部检查
pnpm verify:fast   # 相同步骤，仅跳过最后两项浏览器检查
```

需要 Node 26（固定在 `.nvmrc`）。新检出的仓库首次跑全量前，先执行
`pnpm install --frozen-lockfile` 与 `pnpm exec playwright install chromium`。
执行 `pnpm hooks:install` 后，每次 `git push` 都会先跑 `pnpm verify`。首次准备、
逐步骤的 CI 对应关系和 `--no-verify` 的例外汇总在
[docs/local-ci.md](docs/local-ci.md)。

## License

[MIT](LICENSE)
