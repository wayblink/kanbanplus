# KanbanPlus

[English](README.md) · 简体中文

[![npm](https://img.shields.io/npm/v/kanbanplus)](https://www.npmjs.com/package/kanbanplus) [![CI](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wayblink/kanbanplus/actions/workflows/ci.yml) [![Release](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml/badge.svg)](https://github.com/wayblink/kanbanplus/actions/workflows/release.yml) [![dsh](https://img.shields.io/badge/dsh-%5E0.4.0--rc.2-4d6bfe)](packages/dsh/package.json) [![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

> **KanbanPlus（`/kb`）** — 一块人和编程 Agent 共用的事件溯源看板，以及一套多模型持续并发交付流水线。

大多数编程 Agent 习惯在单次对话里维护私有待办——一关会话就丢；而当你同时跑多个 Agent 时，谁认领了哪张卡、哪两张卡会改到同一个文件、交付的代码有没有经过独立模型把关，全都一团乱麻。

**KanbanPlus** 把人和编程 Agent 拉到**同一块共享看板**上（CLI、Web UI、MCP，以及 DeepSeek Harness、Claude Code、Codex、Pi、opencode 的适配）。配合 **`/kb-loop`** 技能，单个项目的看板可以直接变成**槽位驱动的多模型持续交付流水线**：中枢模型统筹依赖与 `git worktree` 隔离，多个开发/修复子代理并行写代码与单测，独立只读审查模型守住每一张卡的 `done` 门禁。

![KanbanPlus 架构与 /kb-loop 多模型持续并发流水线](docs/kb-loop-architecture.png)

---

## 为什么做 KanbanPlus？

| 维度                | `TODO.md` / 对话待办     | 传统 Jira / Linear                | 单一工具附带的 Agent 看板        | **KanbanPlus（`/kb` + `/kb-loop`）**                                                        |
| :------------------ | :----------------------- | :-------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------ |
| **跨端统一真相**    | 随会话消失，或跨分支飘移 | 偏重人类流程，本地 Agent 接入繁琐 | 通常绑定某一个 IDE 或 harness    | **单一事件溯源内核**，CLI、Web UI、MCP 与各 Harness 适配实时互通                            |
| **多 Agent 防撞车** | 无保护，容易互相覆盖     | 靠人工分派                        | 常见串行队列或弱锁               | **`claim_conflict` 抢单保护** + 在跑卡片动态写范围冲突检测                                  |
| **并行吞吐效率**    | 串行                     | 不适用                            | 批次屏障（慢卡拖住整批空闲槽位） | **滑动并发窗口（`min–max`）**：任意子代理一完成空出槽位立刻补位认领下一张卡                 |
| **质量门禁**        | 模型自己给自己打勾       | 仅人工 PR 审查                    | 同一模型既写又审                 | **独立模型只读 Review 硬门禁**（`PASS` / `CHANGES_REQUESTED` → 独立 fix worktree 循环修复） |
| **部署弹性**        | 仅本机                   | 仅云端 SaaS                       | 仅本机                           | **本机零配置 SQLite 开箱即用**，一键 Docker Compose 升级 Postgres + Caddy HTTPS 团队共享    |

---

## 核心特性

- **一块看板，多个入口。** `kb` 命令行（同时提供 `kanbanplus`）、DeepSeek Harness 里的 `/kb` 命令与原生工具、**KanbanPlus** 侧边栏、Claude Code / Codex / Pi / opencode 的 MCP 或原生接入，以及 Web UI 背后的 HTTP/SSE API，全部走同一套事件溯源引擎（`packages/core`），绝不出现两套状态解释。
- **多模型持续并发流水线（`/kb-loop`）。** 严格锁定单个 `project`（绝不做全局扫板）；启动时弹出交互选项确认各环节模型（`orchestrator`、`dev`、`fix`、`review`）与整体 subagent 并发窗口（如 `2–6`，含预留审查槽位）；空出槽位立刻按 `review → fix → dev` 补位，每张卡在独立 `git worktree` 开发并通过独立模型只读审查 `PASS` 才能 `kb done`（存在补跑 e2e 时还须同轮补跑 e2e `PASS`）。详见 **[`/kb-loop` 实战指南](docs/kb-loop.md)**。
- **事件溯源存储。** 每次写操作都是一条追加事件，看板状态、审计日志和周期统计全部由事件日志推导；卡片 ID 与事件 ID 各自独立递增。默认 SQLite，一行参数切换 JSONL、内存或 Postgres。
- **严谨的交接语义。** 五个状态（`someday`、`todo`、`doing`、`review`、`done`）、三级优先级（`high`/`normal`/`low`）、任意深度的伞卡父子层级（两端状态联动）、独立的上游/下游阻塞依赖，以及可在 Web UI 内联渲染的本地文档备注。
- **面向人类的 Web UI 与 Insights。** SSE 实时同步、拖拽流转、完整卡片事件历史、内置双语手册（`#/docs`），以及按本地时区计算的 7/30/90 天吞吐、累计流、周期时间中位数/P85 与滞留卡片定位。
- **为团队共享做好准备。** 默认仅绑定 loopback；支持 scrypt 哈希账号、浏览器 HTTP Basic 登录、可吊销机器令牌，以及仓库自带的 Docker Compose + Caddy + Postgres + 自动备份栈。

---

## 界面截图

点击下面的标题切换截图。

<details name="kanbanplus-screenshots" open>
<summary><b>看板</b> · 五列状态、伞卡进度与筛选</summary>

![看板：五列状态、一张伞卡和它的子卡](docs/web-ui.png)

_看板主视图：TODO / DOING / REVIEW / DONE / SOMEDAY 五列，嵌套伞卡进度（`▸done/total`）、阻塞与评审关系、多维筛选与 SSE 实时同步。_

</details>

<details name="kanbanplus-screenshots">
<summary><b>Insights</b> · 实时指挥台与任务轨迹</summary>

![Insights 实时指挥台：运行中的 Agent、模型分布、当前列计数与任务轨迹](docs/web-ui-insights.png)

_Insights 的 Tasks Panel：实时 Agent 与模型分布、当前列计数，以及可自选时间范围的吞吐、状态流转与运行中 Agent 曲线。_

</details>

<details name="kanbanplus-screenshots">
<summary><b>Insights</b> · 30 天吞吐、周期时间与滞留卡片</summary>

![Insights 历史视图：吞吐、累计流、周期时间、滞留卡片与项目分布](docs/web-ui-insights-history.png)

_Insights 历史视图：30 天吞吐、累计流、周期时间中位数/P85，以及卡在 Doing / Review 的卡片。_

</details>

<details name="kanbanplus-screenshots">
<summary><b>卡片详情</b> · 正文、备注、层级关系与事件历史</summary>

![卡片详情：Markdown 正文、备注、父子/上下游关系和历史](docs/web-ui-card-dialog.png)

_卡片详情页：Markdown 正文、文档备注、父子与上下游关系、子卡进度和完整事件历史。_

</details>

<details name="kanbanplus-screenshots">
<summary><b>事件日志</b> · 每一次流转都有据可查</summary>

![事件日志：创建、认领、评审、完成的操作者、时间和入口](docs/web-ui-events.png)

_事件日志：每次创建、认领、评审、完成都记录操作者、时间和入口，可按项目筛选或搜索。_

</details>

<details name="kanbanplus-screenshots">
<summary><b>内置手册</b> · 不离开看板就能查用法</summary>

![内置双语手册：工作流、指标口径与接入方式](docs/web-ui-docs.png)

_内置双语手册（`#/docs`）：工作流、指标口径、CLI 与 Harness 接入方式。_

</details>

<details name="kanbanplus-screenshots">
<summary><b>DeepSeek Harness 侧栏</b> · 按状态分列的看板面板</summary>

![DeepSeek Harness 里的 KanbanPlus 侧栏面板，按状态分列](docs/dsh-kanban.png)

_DeepSeek Harness 右侧边栏：自动匹配当前工作区项目，Tasks Panel 可折叠，按状态分列并内联展开子卡。_

</details>

---

## 60 秒快速上手

### 1. 一行安装 CLI

需要 Node.js 20+。安装 `kanbanplus` 后会在 `PATH` 中提供 `kb` 与 `kanbanplus`：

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

第一次写操作会自动初始化本地看板；`kb doctor` 会显示数据目录和配置路径，也可以用 `--dir <目录>` 指定看板目录。

### 3. 接入 DeepSeek Harness 并启用 `/kb-loop`

```bash
kb init --for dsh
```

在 DeepSeek Harness 的 **Plugins** 中安装 **`@wayblink/kanbanplus-dsh`**（或在本地开发时选择仓库中的 `packages/dsh`，要求 DSH `^0.4.0-rc.2`，已在最新 DSH 0.4.0-rc.2 上验证）。安装后即可获得：

- `/kb` 斜杠命令与原生看板工具；
- **KanbanPlus** 右侧边栏面板、顶栏快捷入口与输入框实时计数 chip。

想使用 **`/kb-loop <project>`**，再把 `packages/pi/skills/kb-loop` 软链到 `~/.agents/skills/kb-loop`（或安装 `@wayblink/kanbanplus-pi`）。

---

## 多模型持续并发流水线（`/kb-loop`）

把某个项目的任务卡和依赖放上看板后，在 DeepSeek Harness 中运行 `/kb-loop <project>`（或 `/kb-loop #<umbrella_id>`）：

1. **严格锁定单个 `<project>`**：绝不无 `--project` 扫描全局看板，也不触碰其他项目的卡片。
2. **启动交互选配**：自动读取本机配置（`kb doctor` 可查看路径）或仓库 `.kb-loop.json` 中的默认值，在开工前一次性弹出选项让你确认 `orchestrator`、`dev`、`fix`、`review` 各环节模型与整体 subagent 并发窗口（如 `2–6`、预留审查槽位；加 `--yes` 可跳过确认）。
3. **滑动窗口即时补位**：任意子代理一完成空出槽位，立刻按 `P1 Review → P2 Fix → P3 就绪 Dev` 补位认领下一张无写冲突卡片，彻底消除慢卡拖垮整批的屏障。
4. **独立只读 Review 硬门禁**：每张卡在独立 `git worktree` 开发并自测（含真实 e2e），由中枢轻量集成合并后移入 `review`、交给独立模型只读审查；review 运行、补跑 e2e 在跑与 fix 修复期间卡保持 `review`，直到当前代码轮次静态 `PASS` 且（存在补跑时）同轮补跑 e2e `PASS` 才单独执行 `kb done`（step 系列只做静态审查、不跑 e2e，补跑 e2e 由另派的非 step 子代理执行）。

本机配置里可以预置一组默认模型与并发：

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

完整命令见 `kb help`。

---

## Coding Harness 适配能力

KanbanPlus 用同一块看板服务不同的编程 Agent。下表是仓库内置适配的覆盖范围（`●` 完整、`◐` 部分、`○` 基础）：

| Harness              | 安装 / 接入                                                                           | 看板交互                                | 原生界面                                                  | 运行时遥测                                      | 支持程度     |
| :------------------- | :------------------------------------------------------------------------------------ | :-------------------------------------- | :-------------------------------------------------------- | :---------------------------------------------- | :----------- |
| **DeepSeek Harness** | `kb init --for dsh` + 在 Plugins 安装 `@wayblink/kanbanplus-dsh`（或 `packages/dsh`） | 原生看板工具、`/kb`                     | 右侧边栏面板、输入框计数 chip、顶栏快捷入口、工具调用视图 | 随 bundle 加载，每 2 秒轮询，含主会话与子 Agent | `●` 原生适配 |
| **Pi**               | 在源码仓库运行 `kb init --for pi`（注册本地 `packages/pi` 扩展与技能包）              | 原生看板工具、`/kb`                     | `/kb gui` TUI 面板（编辑器上方或分栏）                    | 生命周期事件 + 每 15 秒刷新                     | `●` 原生适配 |
| **Codex**            | `kb init --for codex --local`，或从插件目录安装 Codex 插件                            | `kanban_*` MCP 工具                     | MCP Apps 对话面板 / 全局应用（需客户端支持 MCP Apps）     | 8 个官方 hooks；事件驱动，60 秒无新事件即过期   | `◐` 深度集成 |
| **Claude Code**      | `kb init --for claude-code --local`                                                   | `kanban_*` MCP 工具                     | —                                                         | 8 个官方 hooks；事件驱动，60 秒无新事件即过期   | `◐` 深度集成 |
| **opencode**         | `kb init --for opencode --local`                                                      | `kanban_*` MCP 工具                     | —                                                         | —                                               | `○` 基础 MCP |
| **其他 MCP 客户端**  | `node <仓库>/packages/mcp/dist/bin.js --agent <name>`                                 | `kanban_*` 工具 + `kanban://board` 资源 | 由客户端决定（支持 MCP Apps 的宿主可渲染看板）            | —                                               | `○` 通用 MCP |

- `●` **原生适配**：原生工具与命令 + 内置界面 + 运行时遥测；`◐` **深度集成**：MCP 工具与项目引导，并带界面或遥测；`○` **基础接入**：MCP 工具可用，其余取决于宿主。
- **`/kb-loop` 目前面向 DeepSeek Harness**：自动调度依赖 DSH 的模型清单与子代理能力；其他 Harness 仍可正常使用看板工具、CLI 与 Web UI。
- **运行时遥测是可选增强**：没有遥测时 Insights 会自动退回 Doing 卡片负责人估算；遥测只读取本机看板目录下的快照，远端共享看板不会自动收到。完整的来源、合并、过期与字段规则见 [docs/insights.md](docs/insights.md)。
- `kb init --for codex|claude-code|opencode --local` 指向本地构建；去掉 `--local` 则使用已发布的 npm 包。

> **欢迎贡献！** 你的 Harness 不在表里，或某一行还停在 `◐` / `○`？欢迎 [开 Issue](https://github.com/wayblink/kanbanplus/issues) 或直接提 PR，详见下方[欢迎贡献](#欢迎贡献)。

---

## 配置、团队部署与文档导航

- **统一配置**：`kb doctor` 会打印本机配置文件与数据目录的准确路径；`--dir <目录>` 可单独指定看板目录。
- **访问开关**：`auth: true`（默认）要求账号校验并保留卡片权限守卫；`auth: false` 仅用于个人或受信任看板，同时关闭两者并允许匿名写入。CLI、Web 与 MCP 按 `--auth on|off` → 显式 `config.auth` 的顺序解析；独立服务端不读取个人配置文件，只认显式认证参数，让部署侧的认证保持显式，避免个人配置文件意外放开非回环绑定。合法值包括大小写不敏感的 `on|off`、`true|false`、`1|0`、`yes|no`、`enable|enabled`、`disable|disabled`，其他非空值一律报错，不会静默当成 `off`。`--open-access` 与 `--allow-anonymous` 保留为旧的卡片守卫/绑定策略开关。
- **多存储后端**：默认 SQLite，支持 JSONL、内存或 Postgres（`--storage postgres --pg-url ...`）。
- **团队 HTTPS 托管**：内置账号管理（`kb user add`）、可吊销机器令牌（`kb user token add`）、客户端登录（`kb login`）、数据迁移（`kb migrate --to postgres|<url>`），以及 Caddy + Postgres + 自动备份的 Docker Compose 栈（`ghcr.io/wayblink/kanbanplus:latest`）。

### 文档索引

| 文档                                                           | 内容                                                                             |
| :------------------------------------------------------------- | :------------------------------------------------------------------------------- |
| [docs/kb-loop.md](docs/kb-loop.md)                             | 多模型 `/kb-loop` 配置、滑动并发窗口、启动交互选择与安全底线                     |
| [docs/dsh-integration.md](docs/dsh-integration.md)             | DeepSeek Harness 插件架构、Node 解析、侧边栏与 chip                              |
| [docs/deployment.md](docs/deployment.md)                       | Docker Compose、Caddy HTTPS、Postgres、备份与迁移部署手册                        |
| [docs/shared-board-accounts.md](docs/shared-board-accounts.md) | 账号体系、scrypt 哈希、HTTP Basic、机器令牌与访问控制                            |
| [docs/parent-child.md](docs/parent-child.md)                   | 嵌套伞卡与两端联动流转规则                                                       |
| [docs/insights.md](docs/insights.md)                           | 吞吐量、累计流、周期时间、滞留卡片与运行时遥测说明                               |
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

## 欢迎贡献

Bug 报告、文档与截图改进、新的 coding harness 适配都欢迎。提 PR 前请运行 `pnpm verify`；本机环境与 CI 对应步骤见 [docs/local-ci.md](docs/local-ci.md)。新增 Harness 适配时，请同步更新上方的能力表，并附上实际验证过的能力与限制——不需要修改内核的适配尤其欢迎。

## License

[MIT](LICENSE)
