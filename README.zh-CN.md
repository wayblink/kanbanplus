# KanbanPlus

[English](README.md) · 简体中文

[![CI](https://github.com/wayblink/using-kanban/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wayblink/using-kanban/actions/workflows/ci.yml) [![Release](https://github.com/wayblink/using-kanban/actions/workflows/release.yml/badge.svg)](https://github.com/wayblink/using-kanban/actions/workflows/release.yml) [![dsh](https://img.shields.io/badge/dsh-%E2%89%A5%200.2.2--rc.1-4d6bfe)](packages/dsh/package.json) [![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

> **KanbanPlus（`/kb`）** — 一块人和编程 Agent 共用的事件溯源看板与多模型持续交付流水线。*（前身 `using-kanban` / `ukb`，`ukb` 与 `/ukb` 完整向后兼容。）*

KanbanPlus 是一块人和编程 Agent 共享的看板：人在浏览器或侧边栏里创建、拆解、排期和验收工作，Agent 从自己的 harness 里认领同一批卡片，不需要在本地维护第二份待办。配合内置的 **`/kb-loop`** 技能，一块项目看板就能直接变成多模型并发流水线——一个中枢模型统筹依赖与 git worktree、多个开发/修复子代理并行写代码与单测、独立只读审查模型把关每一张卡的 `done` 门禁。既可以只在本机跑，也可以放到 HTTPS 后面给整个团队共享。

![看板：五个状态，一张伞卡和它的子卡](docs/web-ui.png)

## 功能

- **四个入口，一块看板。** `kb` 命令行（别名 `kanbanplus`、`ukb`）、DeepSeek Harness 里的 `/kb` 命令与原生工具、KanbanPlus 侧边栏面板，以及 Web UI 背后的 HTTP API，读写同一个引擎（`packages/core`），不会出现两个界面各解释一套流转规则。
- **多模型持续并发流水线（`/kb-loop`）。** 严格限定单个 `project`（绝不做全局扫板），启动时交互式选择各环节模型（`orchestrator` 中枢统筹、`dev` 并行开发、`fix` 审后修复、`review` 独立只读审查）与整体 subagent 并发窗口（如 `2–6`）；任意子代理一完成空出槽位立刻补位认领下一张无写冲突的就绪卡（不等整批结束），每张卡必须隔离在独立 git worktree 开发并通过独立模型只读 review `PASS` 才能 `kb done`。
- **看板由事件日志推导。** 每次改动都是一条追加事件，卡片状态、历史和统计都是这份日志的投影；卡片 ID 和事件 ID 是两套独立序列。本地默认用 SQLite，换一个参数就能切到 JSONL、内存或 Postgres。
- **先认领再动手。** 卡片正文里写着目标文件和验收标准。认领会把卡移到 `doing` 并把你设为负责人；对已有负责人的卡片再次认领会返回 `claim_conflict`，不会悄悄换人。
- **五个状态，交接有明确动作。** `todo → doing → review → done`，外加 `someday` 用来搁置而不是完成。优先级 `high` / `normal` / `low` 决定同一列内的顺序。
- **扛得住大工程的结构。** 卡片可以挂在伞卡下面，层级任意深；可以等待别的卡片；可以加带链接的备注。伞卡是组成关系而不是阻塞关系：伞卡不挡住子卡，但两端的状态一起走。
- **给人用的 Web UI。** 看板、卡片详情、统计、审计事件和双语产品手册，通过 SSE 实时更新，拖拽即可流转。
- **一周干了什么，有数可看。** Insights 按你的时区比较 7 / 30 / 90 天的新建与完成量：项目总量、累计流、周期时间中位数和 P85，以及卡在 Doing / Review 的卡片。
- **为共享而设计。** 服务器默认只绑 loopback。账号存放在 `<dir>/.ukb/accounts.json`，密码用 scrypt 并按账号单独加盐；浏览器用 HTTP Basic 登录，自动化脚本用可吊销的机器令牌。仓库自带 Docker Compose 栈，用 Caddy 终止 TLS、Postgres 存事件日志，并带备份脚本。
- **对 agent 友好，但不只给 agent 用。** stdio MCP server、Pi 扩展、DeepSeek Harness bundle 和 Codex Desktop 插件预览，教给 agent 的是同一套规则：先读卡，再认领，然后干活。

## 截图

![Insights：吞吐、累计流，以及卡在 Doing / Review 的工作](docs/web-ui-insights.png)

*Insights 回答「这周进展如何」：吞吐、流动、周期时间和滞留卡片。*

![卡片弹窗：正文、关联、子卡和历史](docs/web-ui-card-dialog.png)

*卡片视图集中放正文、关联、子卡、备注和完整事件历史。*

![DeepSeek Harness 里的 Kanban 侧栏，按状态分列](docs/dsh-kanban.png)

*DSH 侧栏把看板限定在当前项目，长列可以翻页。*

## 安装

需要 Node.js 20+ 和 pnpm 10。看板从源码构建，`npm link` 会把 `kb`（以及别名 `kanbanplus`、`ukb`）链接到 `PATH` 上。

```bash
git clone https://github.com/wayblink/using-kanban.git
cd using-kanban
pnpm install --frozen-lockfile
pnpm build
(cd packages/cli && npm link)
```

装完用 `kb doctor` 检查：它会打印存储路径、配置文件位置，以及当前以谁的身份操作。

### DeepSeek Harness

先往项目里写入工作流片段，再安装 bundle：

```bash
kb init --for dsh
```

在 DSH 里打开 **Plugins → Add plugin**，选择本 checkout 的 `packages/dsh`。DSH 会把目录 link 进 profile，所以 `git pull` 之后重载即可生效。bundle 包名是 `@wayblink/using-kanban-dsh`，要求 DSH `>= 0.2.2-rc.1`，直接注册 `/kb` 命令（兼容 `/ukb`）、原生看板工具和 **KanbanPlus** 侧边栏面板。如需在 DSH 全局启用 `/kb-loop`，把 `packages/pi/skills/kb-loop` 软链到 `~/.agents/skills/kb-loop` 即可。

## 使用

### 建第一块看板

```bash
kb add "修复登录校验" --project web --subproject auth --assignee codex
kb board --project web
kb web
```

第一次写操作会创建本地看板。默认存储在 `~/.ukb/`；要换位置就传 `--dir <dir>` 或设置 `UKB_DIR`，此时存储在 `<dir>/.ukb/` 下。`kb web` 启动 API 和 Web UI，并打印要打开的地址。

项目名用仓库名，子项目名用 `auth` 这样的工作流名，于是一个仓库可以容纳多条线而不必拆成多个项目。子项目必须依附于项目。

### 多模型持续并发流水线（`/kb-loop`）

在把某个项目的卡片和依赖放上看板后，可以直接在 DeepSeek Harness 里运行 `/kb-loop <project>`（或 `/kb-loop #<umbrella>`）：

- **严格单项目边界**：绝不无 `--project` 扫描或修改其他项目的卡片。
- **启动交互选择**：开工前弹出一次性选项，让你确认各环节模型（`orchestrator` 中枢统筹、`dev` 并行开发、`fix` 审后修复、`review` 只读审查）以及整体 subagent 并发数量范围（如 `2–6`、预留审查槽位）；加 `--yes` 可跳过确认直通。
- **槽位驱动即时补位**：任意子代理一完成空出槽位，立刻按 `review → fix → dev` 优先级补位认领下一张无写冲突的就绪卡片到独立 git worktree，不等整批长尾卡结束。
- **本机默认与项目覆写**：在 `~/.config/ukb/config.json` 的 `loop` 块配置本机默认模型与并发窗口，并支持在 `loop.projects.<project>` 或仓库 `.kb-loop.json` 中按项目覆盖。

完整协议见 [packages/pi/skills/kb-loop/SKILL.md](packages/pi/skills/kb-loop/SKILL.md)。

### 工作流

| 状态      | 含义                                                              |
| --------- | ----------------------------------------------------------------- |
| `todo`    | 新工作从这里开始。`kb reopen <id>` 把卡片打回重做。               |
| `doing`   | 负责人用 `kb claim <id>` 开始处理。                               |
| `review`  | 负责人用 `kb review <id>` 移交评审。                              |
| `done`    | 评审人用 `kb done <id>` 验收完成。                                |
| `someday` | `kb move <id> someday` 搁置，同时清空负责人和评审人。             |

`kb mine`（或直接 `kb`）列出你名下未完成的工作；`kb show <id>` 显示正文、关联、备注和历史。

### 常用命令

| 想做什么                | 命令                                                       |
| ----------------------- | ---------------------------------------------------------- |
| 看自己名下的卡          | `kb mine`                                                  |
| 看某个项目的看板        | `kb board --project web`                                   |
| 新建卡片                | `kb add "标题" --project web --assignee codex`             |
| 读一张卡                | `kb show 12`                                               |
| 开始干活                | `kb claim 12`                                              |
| 移交评审                | `kb review 12`                                             |
| 验收完成                | `kb done 12`                                               |
| 先搁置                  | `kb move 12 someday`                                       |
| 让 #12 等待 #11         | `kb block 12 --by 11`                                      |
| 把 #12 挂到伞卡 #10 下  | `kb parent 12 --of 10`                                     |
| 挂一份设计文档          | `kb note 12 "设计文档" --url docs/design.md`               |

完整命令列表见 `kb help`（`ukb`、`kanbanplus` 与 `kb` 完全等价）。依赖和伞卡是两套独立配置，一张卡可以既是子卡、又被第三张卡阻塞。

### Web 界面

| 页面         | 能做什么                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Board**    | 按项目、子项目、负责人或评审人搜索筛选。拖到 Doing 即认领，Review 移交，Done 完成，Todo 打回，Someday 搁置。看板只拉卡片摘要，并通过 SSE 实时更新。          |
| **Card**     | 编辑字段、关联、子卡和备注，查看事件历史。`#/card/<id>` 直接打开某张卡；**Copy link** 把地址发给能访问同一块看板的人。                                       |
| **Insights** | 按你的时区比较 7 / 30 / 90 天的新建与完成量，查看项目总量、累计流、周期时间中位数和 P85，以及滞留工作。                                                      |
| **Events**   | 按操作者、动作和来源浏览审计日志；项目筛选作用于整个分页日志。                                                                                               |
| **Docs**     | 在 `#/docs` 阅读英文或中文产品手册。                                                                                                                         |

### Agent 集成

先构建并 link 好 checkout，然后在**希望 agent 工作的项目目录里**运行安装命令，配置完重启 harness。MCP 安装器支持 `--local` 指向这份构建，`--dry-run` 预览会改哪些文件。

| Harness          | 安装方式                                                                  | 增加什么                                                                                            |
| ---------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Codex            | `ukb init --for codex --local`                                            | 在 `~/.codex/config.toml` 增加 stdio 的 `using-kanban` MCP 条目，并在 `AGENTS.md` 写入工作流说明。  |
| Pi               | `ukb init --for pi`                                                       | 在 `~/.pi/agent/settings.json` 安装本地 `packages/pi` 扩展和 skill，并在 `AGENTS.md` 写入项目说明。 |
| DeepSeek Harness | `ukb init --for dsh`，然后在 **Plugins → Add plugin** 里添加 `packages/dsh` | 在 `AGENTS.md` 写入项目说明，并从安装好的 bundle 获得原生工具和 UI。                               |
| Claude Code      | `ukb init --for claude-code --local`                                      | `.mcp.json` 和 `CLAUDE.md`。                                                                        |
| opencode         | `ukb init --for opencode --local`                                         | `opencode.json` 和 `AGENTS.md`。                                                                    |

**Codex。** MCP 安装会以 `codex` 这个 agent 身份暴露 `kanban_*` 工具。用 `codex mcp list` 检查条目，然后让 Codex 列出它未完成的看板卡片。参考 [Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)。

<details>
<summary>Codex Desktop 插件预览</summary>

如果已经从本地 `using-kanban` marketplace 安装了 **Using Kanban**，可以从对话的应用菜单打开 **Show board**，或让 Codex 显示当前项目的看板。MCP App 会按状态分组、嵌套子卡、按项目 / 负责人 / 文本筛选，并打开卡片详情和历史。

**Codex Desktop 插件预览。** 如果你已经从本地 `using-kanban` marketplace 安装了 **Using Kanban**，可以从右侧栏的「更多工具」打开 **Kanban**，或让 Codex 显示当前项目的看板。MCP App 按状态分组，同状态的父子卡片嵌套显示，支持项目、本人、Agent、待审查和文本筛选。面板可折叠状态、切换紧凑布局、查看详情与历史，并在可见时每 20 秒自动刷新。**Full board** 打开本地或已配置的远程 Web 看板。

当前源码包含 `packages/codex` 和 `.agents/plugins/marketplace.json` 本地插件市场。构建和运行插件要用同一个 Node 版本，因为 SQLite 是原生 addon；桌面应用还必须能在 `PATH` 里找到 `node`。先执行 `pnpm install --frozen-lockfile` 和 `pnpm build`，再在仓库根目录运行以下命令。

```bash
pnpm --filter @wayblink/using-kanban-mcp deploy --legacy --prod packages/codex/dist/server
codex plugin marketplace add "$PWD"
codex plugin add using-kanban@using-kanban
```

</details>

**Pi。** 原生 `ukb` 工具和 skill 会教会 agent 这套工作流，默认 agent 身份是 `pi`。`/ukb` 列出你的卡片，`/ukb gui show` 打开一个默认按当前 Git 项目过滤的终端面板；`/ukb gui split` 加第二栏，`/ukb gui help` 查看显示选项，`/ukb web` 打开 Web UI——配置了远端看板就打开远端，否则在后台启动本地服务，用 `/ukb web stop` 停止。

**DeepSeek Harness。** bundle 提供原生 `ukb` 工具、`/ukb` 命令和系统提示词说明，并以 `dsh` 身份运行 CLI。它的 Web 客户端会增加 **Kanban** 侧栏、带状态计数的 composer chip，以及工具调用的卡片 / 看板视图；侧栏和 chip 默认按会话工作区路径匹配项目，匹配不到时显示全板。**Full board** 会启动 `ukb web` 并在新标签页打开，配置了远端看板则直接打开远端。bundle 找不到 CLI 时，设置它的 `ukb_path` 或环境变量 `UKB_BIN`；`UKB_NODE` 可指定 Node。为什么不用 Electron 自带的 Node，见[集成说明](docs/dsh-integration.md)。

**其他 MCP 客户端。** `ukb-mcp` 是 stdio server。从已构建的 checkout 启动时，命令设为 `node`，参数为 `/path/to/using-kanban/packages/mcp/dist/bin.js --agent <name>`。它提供列出我的任务与评审队列、读卡、状态流转、依赖、伞卡、备注等工具，以及 `kanban://board` 资源。

## 配置

### 存储与身份

- 本地默认用 SQLite。用 `--storage` 或 `UKB_STORAGE` 选择 JSONL、内存或 Postgres；Postgres 的连接串来自 `--pg-url`、`UKB_PG_URL` 或 `DATABASE_URL`。看板和它的历史都是 append-only 事件日志的投影，卡片 ID 与事件 ID 是两套序列。
- CLI 和浏览器默认以看板 owner 身份操作。在 `~/.config/ukb/config.json`（或 `$XDG_CONFIG_HOME/ukb/config.json`）里设置 `owner`，或用 `UKB_OWNER` 覆盖。
- CLI 支持 `--agent <name> --agent-type agent` 以 agent 身份操作，`UKB_AGENT` 和 `UKB_AGENT_TYPE` 效果相同。Pi 也从同一份配置读取 `guidance` 和 `overlay`。

### 环境变量

| 变量               | 使用方            | 含义                                                                       |
| ------------------ | ----------------- | -------------------------------------------------------------------------- |
| `UKB_DIR`          | CLI、Web UI       | 看板目录，存储在 `<dir>/.ukb/`；默认是用户主目录。                          |
| `UKB_STORAGE`      | CLI、server       | `sqlite`（默认）、`jsonl`、`memory` 或 `postgres`。                         |
| `UKB_PG_URL`       | CLI、server       | Postgres 连接串（回退到 `DATABASE_URL`）。                                  |
| `UKB_OWNER`        | CLI、Web UI       | 看板 owner 的名字。                                                        |
| `UKB_AGENT`        | CLI               | agent 操作时的操作者名（配合 `UKB_AGENT_TYPE=agent`）。                     |
| `UKB_SERVER`       | CLI、MCP、Pi、DSH | 共享看板的地址。                                                           |
| `UKB_TOKEN`        | CLI、MCP、Pi、DSH | 访问该看板的机器令牌。                                                     |
| `UKB_AUTH`         | CLI、server       | 设为 `off` 会关闭登录和每张卡的 creator / assignee 权限。                   |
| `UKB_OPEN_ACCESS`  | server            | 设为 `1` 允许无账号绑定到 loopback 之外：读开放，写仍需令牌。               |
| `UKB_ALLOW_IMPORT` | server            | 设为 `1` 允许用 `ukb migrate` 导入到空看板。                                |
| `UKB_BIN`、`UKB_NODE` | DSH bundle     | 显式的 CLI 路径，以及运行它所用的 Node。                                    |

### 访问控制

卡片的编辑权限给 creator、assignee 和看板 owner；删除权限给 creator 和 owner。`auth` 一个开关同时控制登录和这层权限：个人看板可在配置里写 `auth: false`（或 `--auth off` / `UKB_AUTH=off`），共享看板请保持开启。服务器上 `auth: off` 还会接受匿名写入，因此只能在可信主机上使用。

这些规则是协作约定，不是密码学隔离。对其他人开放看板时，请同时启用账号和 HTTPS。

### 共享服务器、账号与 HTTPS

服务器默认只绑 loopback。没有账号时，loopback 读是开放的，写需要服务器 token。要绑定到 loopback 之外必须先有账号；除非显式关闭 `auth`——那会把读写都对能连上端口的人开放，只适合个人或可信看板。

配置账号后，浏览器用 HTTP Basic 登录，自动化使用机器令牌。用户和令牌都在运行 store 的主机上创建；`/healthz` 始终可供探针访问。

```bash
ukb user add alice
ukb user token add alice --label laptop
```

共享看板请通过 HTTPS 提供服务。仓库里的 Docker Compose 栈在 Caddy 后面运行 Web UI 和 API，用 Postgres 存数据并带备份脚本。启动前先配置 `.env` 并创建第一个账号——第一个账号是管理员，机器令牌只显示一次。详见[部署手册](docs/deployment.md)和[账号与鉴权](docs/shared-board-accounts.md)。

### 连接客户端

用 `--server`、`UKB_SERVER` 或共享配置里的 `"server"` 设置看板地址；用 `--token`、`UKB_TOKEN` 或 `ukb login` 提供机器令牌。登录会把对应服务器的令牌保存到配置文件旁的 `credentials.json`。

```bash
ukb login --server https://board.example.com --token 'ukb_…'
ukb --server https://board.example.com board --project web
```

MCP server、Pi 和 DeepSeek Harness 使用同一份设置。要设成远端默认，先运行 `ukb init`，再让 harness 进程能访问同一份配置和凭据。`ukb web`、`ukb init`、`ukb doctor`、`ukb user`、`ukb migrate` 这些命令需要本地模式。

### 迁移已有看板

`ukb migrate --to postgres` 把本地 SQLite 事件日志复制到 Postgres。要上传到正在运行的看板，在目标端开启 `UKB_ALLOW_IMPORT=1`，然后在源机器上用 admin 机器令牌运行 `ukb migrate --to https://board.example.com --token 'ukb_…'`。两条路径都会保留卡片和事件 ID，默认要求目标为空。具体步骤见[迁移说明](docs/deployment.md#9-migrating-an-existing-sqlite-board)。

### 排障

- **`board_not_found`。** 检查 `UKB_DIR` 和当前看板地址；本地看板还没初始化的话，先用 `ukb add` 建第一张卡。
- **`unauthorized`。** 共享看板先在浏览器登录，或检查 CLI 的机器令牌和服务器地址；本地 `ukb web` 则用启动时打印的地址。
- **`forbidden`。** 检查当前操作者和卡片的 creator / assignee；看板 owner 可以编辑和删除任意卡片。个人看板可以设 `auth: false`（或 `--auth off`）取消这层限制。
- **`revision_conflict`。** 重新加载卡片后再提交修改。

## 开发

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @wayblink/using-kanban-web browser-check
pnpm --filter @wayblink/using-kanban-web drag-check
```

工作区包含看板引擎与存储（`packages/core`）、共享配置（`packages/config`）、CLI、MCP 与 HTTP server、Web UI，以及 Pi 和 DeepSeek Harness 适配层。Web UI 的构建产物是单个内联了资源的 `index.html`。

## License

[MIT](LICENSE)
