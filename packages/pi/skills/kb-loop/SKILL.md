---
name: kb-loop
description: "KanbanPlus 持续并发自主开发循环（/kb-loop）。严格限定单个 project（禁止全局处理），启动时提供交互选项供用户确认各环节模型（orchestrator/dev/fix/review）与整体 subagent 并发数量（--yes 可跳过），按空槽位即时补位（不等整批全部完成再开下一轮）：就绪即认领隔离 worktree 开发并自测（含真实 e2e）→ 轻量合并 → 移入 review 并做独立只读 code review → 修复循环至 PASS → kb done → 立即补位；/kb-loop status 查看进度与槽位；/kb-loop stop 安全暂停。"
whenToUse: "用户输入 `/kb-loop`（或旧别名 `/ukb-loop`），或要求在指定 project 内按 KanbanPlus 看板依赖图持续并发推进开发、启动时交互选择各环节模型与 subagent 并发数量、按空位即时补位并循环开发/审查/修复直到验收完成。"
---

# kb-loop — KanbanPlus 持续并发自主开发循环（`/kb-loop`）

把 **KanbanPlus** 中**单个指定 `project`**（或该 `project` 下的 `subproject` / `#<umbrella>`）内的看板卡片，按依赖图以**持续滑动窗口并发流水线**推进到全部验收 `done`。每张卡必须经过**独立 git worktree 开发并自测（`dev` 模型：单测/lint/typecheck + 该卡所需的真实 e2e；需要浏览器自动化的 e2e 必须由允许浏览器的非 step 模型执行）→ `orchestrator` 轻量集成（rebase + `ff-only` 合并 + 清理 worktree + 状态流转，不逐卡跑 e2e/重启服务）→ 移入 `review` 后由独立只读 code review 给出 `PASS`（`review` 模型：只审代码、测试证据与全仓上下文；step 系列模型只做静态审查、不跑 e2e，只有允许浏览器自动化的非 step 模型才可按需复跑关键 e2e 核对）→ 未通过时独立 worktree 修复并自测再复审（`fix` 模型）**才能标记 `done`。**e2e 不再串在 review 之后**：dev/fix 在自测阶段自己跑完；若模型组合无法自跑 e2e（如 dev 为 step 系列），合并后立即另派允许浏览器自动化的非 step 子代理跑 e2e，与静态 review 并行启动；存在补跑 e2e 时，`kb done` 必须同时满足当前代码轮次静态 review PASS 与该轮补跑 e2e PASS，补跑在跑期间不得 done，fix 合并后必须重派受影响 e2e（旧轮次 PASS 不得沿用）。另设**批量全局验证**：每累计 N 张卡合入 main（默认 `5`，可按项目 spec / 用户指示覆盖）或阶段收尾时，由独立 `verify` 子代理在最新 `main` 的集成 worktree 跑一次全局 e2e 回归并留存证据，`orchestrator` 在检查点重启本地服务做只读冒烟；失败则拆 follow-up 或回 `fix` 队列。纯 umbrella（阶段伞/总伞）卡不单独开 worktree/子代理：其验收由子卡 review 与 orchestrator 按阶段 5 的整伞核验规则确认，满足即由 orchestrator 直接 `kb done`，不默认留给人工验收。

> **三条硬约束**：
>
> 1. **严格限定单个 `project`，绝不做全局处理**：每次循环必须锁定唯一的 `<project>`；所有查询、筛选、认领、review、done 均限定在该 `<project>` 内，绝不无 `--project` 扫描或触碰其他 `project` 的卡片。
> 2. **槽位驱动即时补位，绝不等整批结束**：在设定的 subagent 并发范围内，只要有任意子代理完成释放出空槽位，就立刻按优先级补位认领下一张无写冲突的就绪卡片，消除长尾卡片拖慢全局吞吐的批处理屏障。
> 3. **分环节显式路由模型，绝不静默降级**：四个环节独立配置并在启动前经用户确认与 `list_subagent_models` 逐项校验，不可用或不匹配时立刻停下提示，绝不偷偷换模型或跳过 review。同时遵守模型能力边界：**step 系列模型禁止浏览器自动化/e2e**，只可做静态审查或非浏览器工作；需要真实 e2e 的 dev/fix 必须选允许浏览器自动化的非 step 模型（经用户确认授权）。

---

## 命令用法

| 输入                                                                                                | 行为                                                                                                                                                                |
| :-------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/kb-loop <project>` 或 `/kb-loop <project>/<subproject>`                                           | **推荐**：显式锁定单个目标项目或子方向，弹出各环节模型与 subagent 并发数量选项确认后启动循环                                                                        |
| `/kb-loop #<umbrella_id>`                                                                           | 仅推进该 umbrella 及其下属子卡（范围仍严格锁定在该 umbrella 所属的单一 `project` 内）                                                                               |
| `/kb-loop`                                                                                          | 仅在能从当前 git 仓库**唯一推断**出对应 `project` 时生效；若无法唯一确定，立刻停下请用户明确指定 `<project>`，**绝不退化为全局看板循环**                            |
| `/kb-loop ... --yes`（或 `-y`）                                                                     | 跳过启动交互选择，直接按「命令参数 > 项目配置 > 本机默认」生效配置校验后开工                                                                                        |
| `/kb-loop ... --concurrency <max>`（别名 `--max-subagents <max>`；兼容旧 `<min>-<max>` 取 `<max>`） | 覆盖 subagent 贪婪并发上限（如 `--concurrency 6`；硬上限不超过运行时上限 `8`；调度器始终贪婪填槽直至上限，不再设无意义下限）                                        |
| `/kb-loop ... --reserve-review <n>`                                                                 | 覆盖为 `review`/`fix` 预留的保护槽位数（默认 `1`，防止全部槽位被新 `dev` 占满导致待审卡饿死）                                                                       |
| `/kb-loop ... --orchestrator-model <spec>`（别名 `--lead-model`）                                   | 覆盖中枢统筹模型（支持 `current` 表示显式沿用当前会话模型）                                                                                                         |
| `/kb-loop ... --dev-model <spec>`                                                                   | 覆盖并行开发子代理模型                                                                                                                                              |
| `/kb-loop ... --review-model <spec>`                                                                | 覆盖独立只读 code review 子代理模型                                                                                                                                 |
| `/kb-loop ... --fix-model <spec>`                                                                   | 覆盖 review 后修复子代理模型（未设置时回落 `dev`）                                                                                                                  |
| `/kb-loop status`                                                                                   | 只读汇报：锁定 `project`、生效四环节模型与来源、并发范围与当前槽位占用（`running / max`，按 `dev`/`review`/`fix` 列出）、待补位就绪队列、剩余卡片数（不改任何状态） |
| `/kb-loop stop`                                                                                     | 安全暂停：立即停止补位认领新卡，不强杀已在跑的子代理，等待当前在跑子代理自然收敛汇报并做好收尾，随后暂停/结束本次循环 Goal                                          |

---

## 分环节模型与并发配置

### 1. 四个模型环节

| 环节键         | 职责                                                                                                                                                    | 缺省回落                                                                                               |
| :------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------- |
| `orchestrator` | 中枢统筹（Lead）：依赖分析、持续槽位调度、worktree 管理、集成合并、检查点只读冒烟、状态流转                                                             | 当前主会话模型                                                                                         |
| `dev`          | 独立 worktree 内 TDD 开发、单测、lint、类型检查、该卡真实 e2e 自测与分支提交（需浏览器 e2e 时须为非 step 模型）                                         | 当前主会话模型                                                                                         |
| `review`       | 独立只读深度 code review，产出 `PASS` 或 `CHANGES_REQUESTED`（默认只做静态审查；step 系列不跑 e2e，仅允许浏览器自动化的非 step 模型可按需复跑关键 e2e） | 默认跟随 `dev` 模型（由独立只读子代理执行，允许与 `dev` 相同；也可选任意已授权模型）；未授权则停下报错 |
| `fix`          | `CHANGES_REQUESTED` 后的独立 fix worktree 修复与补齐回归测试/真实 e2e（同 `dev`，需浏览器 e2e 时须为非 step 模型）                                      | 自动回落到 `dev` 环节解析结果                                                                          |

**模型规格 `<spec>` 格式**：

- 字符串写法：`"<provider>/<model>"` 或 `"<provider>/<model>:<reasoning_effort>"`（例如 `"<provider>/<model>:high"`）。
- JSON 对象写法：`{ "provider": "<provider>", "model": "<model>", "reasoning_effort": "<effort>" }`（`reasoning_effort` 可选）。
- 命令行简写：允许按家族关键词（如 `gemini` / `deepseek` / `gpt`）传入，调用 `list_subagent_models` 匹配——唯一命中则展开；命中多个时优先采用本机配置中同家族入口，否则停下请用户指定精确 `<provider>/<model>`。

### 2. Subagent 贪婪并发上限配置（`concurrency`）

| 字段            | 含义                                                                                                                                                         | 默认值与约束                                              |
| :-------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| `max`           | 同时在跑子代理总槽位硬上限（`dev + fix + review` 合计）；调度器**贪婪填槽**，只要有空槽就持续派发或前瞻拆卡，不设下限 `min`（旧配置中的 `min` 字段安全忽略） | 默认 `6`；约束 `1 <= max <= 8`（受运行时上限 `8` 硬封顶） |
| `reserveReview` | 为 `review` / `fix` 预留的保护槽位数：当已有在跑 `dev` 或待审/待修卡时，新派发 `dev` 不得挤占这批槽位                                                        | 默认 `1`；约束 `0 <= reserveReview < max`                 |

### 3. 解析优先级（逐字段独立合并，从高到低）

1. **单次命令参数**：`--concurrency` / `--reserve-review` / `--orchestrator-model` / `--dev-model` / `--review-model` / `--fix-model`
2. **项目级配置（仅作用于当前锁定的 `<project>`）**：
   - 目标仓库根目录 `.kb-loop.json`（兼容旧名 `.ukb-loop.json`）中的 `models` / `concurrency`（若存在）
   - 本机 `~/.config/ukb/config.json`（或 `$XDG_CONFIG_HOME/ukb/config.json`）中的 `loop.projects.<project>.models` 与 `loop.projects.<project>.concurrency`
3. **本机默认配置**：本机 `~/.config/ukb/config.json` 中的 `loop.models` 与 `loop.concurrency`
4. **通用兜底**：模型按上表缺省回落；并发默认 `{ "max": 6, "reserveReview": 1 }`

### 4. 本机配置示例（`~/.config/ukb/config.json`）

KanbanPlus 统一配置文件安全忽略未声明扩展字段，可将本机默认模型与并发范围（以及可选的单项目覆写）写入 `loop` 块：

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
    "concurrency": {
      "max": 6,
      "reserveReview": 1
    },
    "projects": {
      "some-project": {
        "models": {
          "review": "<gpt-provider>/<gpt-model>:xhigh"
        },
        "concurrency": {
          "max": 4,
          "reserveReview": 1
        }
      }
    }
  }
}
```

---

## 执行前置检查（全部通过才允许开工）

1. **锁定唯一目标 `project`（防全局处理门禁）**：
   - 显式传入 `<project>` / `<project>/<subproject>`：直接锁定该 `project`（及可选 `subproject`）。
   - 显式传入 `#<umbrella_id>`：先执行 `kb show <umbrella_id>`（或工具等价调用）读取其 `project` 并锁定。
   - 省略参数：对照当前 git 仓库名与看板已有 project，**仅在唯一命中时自动锁定**；若命中 0 个或多个、或当前不在明确项目仓库内，**立即停下请用户指定 `/kb-loop <project>`**，严禁省略 `--project` 扫描或操作整个看板。
2. **加载默认配置并探明已授权模型**：
   - 读取 `~/.config/ukb/config.json`（遵循 `XDG_CONFIG_HOME`）以及目标仓库 `.kb-loop.json`（兼容 `.ukb-loop.json`），按优先级合并命令行已传入的参数，得出初始默认值 `{ orchestrator, dev, review, fix }` 与 `{ max, reserveReview }`（旧配置若含 `min` 安全忽略）。
   - 调用 `list_subagent_models` 获取本机当前已授权的全部 `provider` 与 `model` 列表（用于构造启动选项与后续校验）。
3. **启动交互选择：由用户确认各环节模型与整体 Subagent 数量**（传入 `--yes` / `-y` 时跳过此步）：
   - 优先调用 `ask_user_question` **一次性合并提出 5 个配置问题**（避免多轮打断），每题将第 2 步解析出的默认值放在第 1 项并标记 `(Recommended)`，其余选项动态取自 `list_subagent_models` 的已授权候选，同时允许用户自定义填写 `<provider>/<model>[:<effort>]` 或上限数字 `<max>`：
     1. **`orchestrator`（中枢统筹模型）**：首项为当前默认中枢模型（标 `(Recommended)`，若与当前主会话一致则注明「当前会话」）；次项提供「沿用当前主会话（`current`）」及其他已授权候选。
     2. **`dev`（并行开发模型）**：首项为当前默认开发模型（标 `(Recommended)`），其余列出其他已授权模型。
     3. **`fix`（审后修复模型）**：首项为「跟随 `dev` 模型（推荐）」或当前默认 `fix` 模型（标 `(Recommended)`），其余列出其他已授权模型。
     4. **`review`（独立只读审查模型）**：首项为当前默认审查模型（标 `(Recommended)`），其余列出其他已授权模型（允许与 `dev` 相同）。
     5. **`concurrency`（整体 Subagent 贪婪并发上限）**：首项为当前默认并发上限（如 `max=6, reserveReview=1 (Recommended)`，贪婪填槽），其余给出实用档位如 `max=3`（轻量保守）、`max=4`（中速稳健）、`max=8`（拉满上限 8），用户也可自定义输入单个上限数字。
   - **模型浏览器能力约束**：项目验收需要真实 e2e 时，`dev`/`fix` 必须选允许浏览器自动化的非 step 模型；`review` 若选 step 系列（如 `step-sys-anthropic/step-5-working`）只做只读静态审查、不跑 e2e/浏览器，需要复跑关键 e2e 时另派允许浏览器的非 step 子代理。civil-forest 当前已由用户确认 `dev`/`fix` = `deepseek-official/deepseek-flash`、`review` = `step-sys-anthropic/step-5-working`（仅静态审查）；更换模型须经用户确认。
   - **运行前置（`--yes` 启动）**：启动前须确认/同步项目级默认模型配置（`loop.projects.<project>.models`），避免项目未覆写时回落到全局 `loop.models`（本机全局默认 `dev`/`fix`/`review` 仍为 `step-sys-anthropic/step-5-working`）；civil-forest 依赖项目级覆盖使 `dev`/`fix` = `deepseek-official/deepseek-flash`、`review` = `step-sys-anthropic/step-5-working`（仅静态审查），已回读核验；启动摘要须列出实际生效的项目级覆盖与来源，不能只凭全局默认开工。
   - **跳过处理**：若用户在某个问题中未选择也未自定义输入（跳过），该项直接保留第 2 步的默认值，**绝不重复追问**。
   - **无交互工具宿主兜底**（如无 `ask_user_question` 的 CLI 环境）：改为在回复中列出默认四环节模型、已授权候选与默认并发上限，请用户回复「确认」或给出覆写项后再开工。
4. **最终合法性与授权校验**：
   - 校验最终并发参数满足 `1 <= max <= 8` 且 `0 <= reserveReview < max`；若越界或格式非法，立刻报错停下。
   - 对最终选定的 `dev`、`review`、`fix` 的 `provider`、`model`（及若指定的 `reasoning_effort`）做已授权校验；若任一环节无效或未授权，**立刻如实告知用户并停下**，绝不偷偷替换模型或跳过 review。
   - **中枢统筹（`orchestrator`）核对**：核对当前主会话实际模型与最终 `orchestrator` 配置——一致或用户选了 `current` 则直接由当前主会话统筹；若不一致，**先停下提醒当前会话模型与目标 `orchestrator` 不一致**，建议切到目标模型会话再启动 `/kb-loop`（或经用户明确确认后按 `current` 继续）。
   - 向用户输出简明的「启动摘要」：**锁定范围（`project` / `subproject` / `#umbrella`）+ 四环节生效模型表（含来源）+ 贪婪并发上限（`max`，`reserveReview`）**。
5. **挂载持久化 Goal**（若当前会话尚无活动 goal）：调用 `create_goal`，明确写明**锁定的单一 `project` 范围**、生效的四环节模型、并发范围与终止条件，使长周期持续调度可跨轮自动续跑。
6. **规划时的合并扫描（自动执行，无需用户同意）**：先读取锁定范围内全部 `todo` 卡的完整 body（`kb show <id>`），按 project + subproject 分组，再按目标文件/组件/页面与验收项聚类，找出一组「已确定、同源、足够小」的卡。**全部满足才自动合并**：
   - 同一 project、同一 subproject（civil-forest 的 forest 与 explore 绝不跨子项目合并）、同一 umbrella parent，都是 `todo` 叶子卡（无 children），彼此无依赖；
   - 改动落在同一文件/组件/页面（或紧邻的同源修改），单卡改动小（≤2 个文件）且合并后总写范围仍然小（≤3 个文件/单屏），验收项可以叠加并逐条验证；
   - 合在一起只开一个 worktree、一次 dev、一次 review 就能覆盖全部验收。

   合并用 `kb merge <into> <from> [<from> …]`（一次调用完成原子合并）：`<into>` 选验收描述最完整、标题最能概括、编号最小的那张卡；从卡变为 `done` + `mergedInto`，是别名而不是独立完成，历史保留。合并后在主卡加一条 `kb note` 或 `umem write-log` 记下「原卡号 → into」；dev 子代理 prompt 必须列出每个原卡的验收项，review 报告必须按原卡号逐条核对覆盖。**不合并**：跨 project/subproject、不同 umbrella、非 `todo`（doing/review/someday/done）、有依赖关系、伞卡、大卡与小卡混装、拿不准是否同源——这些保持分卡或按正常依赖派发。合并只改变工作打包方式，不放宽 review 与验收标准。

7. **扫描目标 `project` 看板并灌入初始槽位**：执行 `kb board --project <p> [--subproject <s>] --brief`（必须带 `--project`），将已有待审 `review` 卡片与就绪 `todo` 卡片按下方调度器优先级立刻填满可用槽位，**无需等待任何人为批界**。

---

## 测试分工与轻量中枢（默认；用户 2026-12-31 指示）

- **测试在 subagent 的独立 worktree 里做**：`dev` / `fix` 子代理提交前必须自己跑完该卡验收所需的验证——单测、lint、typecheck 及该卡改动涉及的**真实 e2e**（desktop+mobile 按项目默认）；e2e 用独立端口/测试库（如 `CIVIL_FOREST_E2E_API_PORT` / `CIVIL_FOREST_E2E_WEB_PORT`），同一时间只允许一套 e2e 套件跑（或按项目约定排队），跑完清理自己创建的测试会话/测试栈/临时数据；把命令、passed/failed/skipped、耗时、日志路径写进回报。**e2e 前移、与静态 review 解耦；补跑场景与静态 review 并行**：dev/fix 能在自测阶段跑完 e2e 的，e2e 在合并前完成，合并即进入 review；若 dev/fix 因模型限制（step 禁止浏览器自动化）不能跑 e2e，合并并移入 review 后由 `orchestrator` 立即另派允许浏览器自动化的非 step 子代理跑该卡 e2e，与静态 review 同时启动（补跑场景与静态 review 并行），不得把补跑 e2e 排在 review PASS 之后。**只要存在补跑 e2e，`kb done` 必须同时满足当前代码轮次静态 review PASS 与该轮补跑 e2e PASS；补跑运行期间不得 done。** 补跑 e2e 子代理必须回报命令、passed/failed/flaky/skipped、耗时、日志路径与证据目录，`orchestrator` 写入 `kb note` / `umem` 并作为 `kb done` 前置核验。**`review` 子代理只做真正的只读 code review**：阅读提交、源码与全仓上下文（跨模块/契约/隔离/安全/既有行为/回归风险），核对验收与测试证据并提出修改意见；默认不重复跑 dev/fix 已跑过的测试/e2e，但**可按需复跑关键 e2e/断言核对**（只读、独立端口/测试库、跑完自清理；仅限允许浏览器自动化的非 step 模型；step 系列只做静态审查、不得跑浏览器/e2e，需要复跑时另派允许浏览器的非 step 子代理）；不得改文件、commit 或操作 `kb`。**`orchestrator` 不替子代理逐卡跑 e2e。**
- **lead（orchestrator）保持轻量**：只做 `git rebase main`、冲突解决、`git merge --ff-only`、清理 worktree、写 `kb note`、`kb review` / `kb done` 与 `umem write-log`；**不逐卡重启本地服务、不逐卡跑 e2e、不亲自写业务代码**（代码冲突或小修复交回 `fix`/`dev` 子代理）。
- **有意义的测试，不重复跑**：每次测试前先识别是否同一代码状态、同一覆盖范围、已有等价证据；只为有价值的目标测试——受新合入改动影响且尚未被覆盖的关键回归、修复后的变化点、需要区分 flake 的失败用例、或项目要求的必要全量。dev/fix 在提交前完整跑完自己那轮验收测试；lead 不逐卡复跑；review 默认不重复跑，只在有疑点/证据缺失/需要区分 flake 时复跑关键断言；批量全局验证不为凑次数机械重跑相同套件，失败时只重跑失败用例/相关 spec 区分 flake 与真实回归。报告中说明每项测试「为什么值得跑 / 为什么已有等价证据不复跑」。
- **批量全局验证（默认每 5 张卡）**：每累计 N 张卡合入 main（默认 `N=5`，项目 spec 可配；以 ff-only 合入 main 计数，**每张卡只计首次 ff-only 合入，后续 fix 合入不重复计数**）或阶段收尾时，由独立 `verify` 子代理在最新 `main` 的集成 worktree 跑项目定义的全局 e2e（desktop+mobile 关键回归）；回报并留存命令、passed/failed/flaky/skipped、日志路径与证据目录，由 `orchestrator` 写入 `kb note` / `umem`。`orchestrator` 在检查点重启本地服务并做只读冒烟；失败则拆 `[follow-up #<卡id>]` 卡或把相关卡拉回 `fix` 队列。全局验证期间暂停新的 e2e 派发（含 dev/fix 自测 e2e；已在跑的 dev/fix e2e 先排空或排队后再启动 verify），避免端口/负载冲突。
- **槽位补位与优先级不变**：上述分工不改变 P1 review → P2 fix → P3 dev 就绪 → P4 前瞻拆卡的顺序；项目 spec 里的调度优先级、合并口径、并发上限（如 Playwright 默认 2 分片、pytest 默认 `-n 4`）优先于通用默认。

---

## 持续槽位调度循环（Sliding Window Scheduler）

用**事件唤醒 + 即时补位**取代“等一整批全做完再开下一轮”的屏障模式。每次启动或收到任意子代理完成通知时，`orchestrator` 按以下流程驱动流水线；**每个唤醒事件处理完收割、每个长耗时操作（>30s 的命令/e2e/构建等）启动前、以及结束本轮/进入空闲前，都必须执行一次第 0 步的强制轻量 tick**：

### 0. 强制轻量调度 Tick（每个唤醒事件 / 长操作前 / 结束本轮前必跑）

Tick 是调度提醒与硬门禁，不是额外一轮对话：≤1 分钟、只读看板+算槽位+必要时派发，**不跑 e2e、不合并、不重启服务、不等待**。

1. 一条命令刷新看板：`kb board --project <p> [--subproject <s>] --brief`（必要时 `kb show <id>` 少量）。禁止只凭记忆。
2. 按下方 B·P3 的槽位公式计算 `running_total / free / running_dev_fix / running_review_fix / protected / devFree`（在跑子代理数以本轮实际活跃的 dev/fix/review 为准）。
3. 按 P1 review → P2 fix → P3 dev → P4 前瞻拆卡立即补齐：`devFree > 0` 且清单中有就绪且无硬阻塞/无写范围冲突的 todo → **同一轮内立刻开 worktree、认领并派发**，直到 `devFree == 0` 或每张剩余卡都有具体不可派原因（blockedBy 未 done / 人工边界 / 写范围冲突文件 / 资源池满）。
4. 记录一行 tick 结果：`tick @时间：running=x/max free=y protected=z 派发=[卡号...] / 未派原因=[卡号:原因...]`。
5. **硬约束**：不得只收割不补位；不得用「等 review 结论」「怕资源紧张」「test 保底已满足/不满足」「先做别的事」当理由跳过 tick 或空转槽位——资源冲突只能阻塞对应卡/让该卡排队，不得让其它可派卡空转。

### A. 唤醒即收割（处理刚返回的单个或多个子代理）

- **若返回的是 `dev` 或 `fix` 子代理**：立刻按单卡生命周期「阶段 3」完成该卡的 rebase、`ff-only` 合并、清理 worktree，随后立即把卡片移入 `review`（`kb review`，单独执行并看板确认），**再派/启动 `review` 子代理**；若该轮 `dev`/`fix` 因模型限制（step 禁止浏览器自动化）未能自跑 e2e，还须在移入 `review` 后**同时**另派允许浏览器自动化的非 step e2e 补跑子代理（与静态 `review` 并行），并在 `kb note` 记录本轮代码 commit；**review 运行、补跑 e2e 在跑及 `CHANGES_REQUESTED`→`fix` 修复/复审期间卡片保持 `review` 状态，只有当前代码轮次静态 `review` 明确 `PASS` 且（存在补跑时）该轮补跑 e2e 也 `PASS` 后才执行 `kb done`（禁止 `kb review` 与 `kb done` 同命令或同一时刻，避免 review 停留 0 秒；补跑 e2e 在跑期间不得 done）**；**随即执行第 0 步强制轻量 tick 补位**（不得只收割不补位）。单卡验证由 `dev`/`fix` 在 worktree 内完成并附证据，lead 不逐卡跑 e2e/重启服务；累计满阈值时触发「批量全局验证」。
- **若返回的是补跑 e2e 子代理**：
  - 结论为 **`PASS`**：核对回报的命令、passed/failed/flaky/skipped、耗时、日志路径与证据目录对应当前代码轮次 commit；把结果与证据路径写入 `kb note` / `umem`，作为该轮 `done` 前置核验。若同一代码轮次的静态 `review` 也已 `PASS`，才可进入阶段 5 的单独 `kb done`；若静态 `review` 尚未返回或仍在 `fix` 中，卡片继续保持 `review` 等待另一项门禁。
  - 结论为 **失败/需修复**（failed，或 flaky 未定论、证据缺失、命令错误）：卡片保持 `review`（**不得回退 `doing`，不得提前 `done`**），记录失败命令、passed/failed/flaky/skipped、耗时、日志与证据路径，整理成 Must Fix 清单加入 `fix` 队列；按阶段 5 形成 `Must Fix → fix → 合并 → 复审 + 重跑 e2e` 闭环，fix 合并后必须重新派发受影响 e2e（旧轮次 PASS 不得沿用）；若属已知基线或 flake，须按项目口径复跑区分并留存证据。
- **若返回的是 `review` 子代理**：
  - 结论为 **`PASS`**（仅是当前代码轮次的静态审查结论）：卡片此前已处于 `review` 状态；**若该卡存在补跑 e2e，必须等同一代码轮次的补跑 e2e 也 `PASS` 并完成证据核验后，才可单独执行 `kb done <id>`；补跑 e2e 未完成/未通过/证据缺失时不得 done**；无补跑 e2e 时才可直接单独执行 `kb done <id>`（不得与 `kb review` 同刻）、检查所属 umbrella 收口（按阶段 5 规则：子卡全部 done 且整伞验收可核实 → orchestrator 直接 `kb done` 伞卡，不默认移入 review 或留给人工验收）、记录 `umem write-log`；**此卡片 `done` 可能立即解锁若干下游 `blocked-by` 卡片**，随即纳入下一刻的就绪候选池。
  - 结论为 **`CHANGES_REQUESTED`**：立即记录 Must Fix 清单与修复轮次，并将该卡加入 `fix` 队列；**卡片保持 `review` 状态直至复审 PASS**（不得回退 `doing`，也不得提前 `done`）。

### B. 贪婪填槽补位（绝不等待其他在跑子代理结束，有空槽就持续探索）

计算当前活跃子代理数 `running` 与空闲槽位 `free = max - running`。只要 `free > 0` 且未收到 `/kb-loop stop`，**在同一轮内贪婪并行补派**。每次补位前先对锁定范围内未派发的 `todo` 卡重跑一次「规划时的合并扫描」（新出现的同源小卡同样自动合并，规则见前置检查第 6 步，无需用户同意）；合并完成后按以下 4 级优先级持续填槽直到 `free == 0` 或确无可派发/可拆分工作：

> **槽位空出后的补位检查清单（强制：先列清单，再决定派发或停止）**
>
> 每次任意子代理完成释放槽位（`running < max`）或进入新一轮补位时，先执行 `kb board --project <p> [--subproject <s>] --brief`（及必要时的 `kb show <id>`）重新读取锁定范围内的全部 `todo` 卡及其 blocker 状态，输出以下清单，再按 P1–P4 填槽：
>
> | 卡号 | 标题 | blockedBy（逐项写 `id:状态`；无则写无） | ready？ | 与在跑 dev/fix 的写范围冲突（具体文件/在跑卡号；无则写无） | 本次结论（派发/不派）及可核实原因 |
> | :--- | :--- | :-------------------------------------- | :------ | :--------------------------------------------------------- | :-------------------------------- |
>
> 规则：
>
> - **列出全部未派发 `todo`**：清单必须覆盖锁定范围内的所有未派发 `todo` 卡；没有 `todo` 卡时也要明确写“未派发 todo：0”。禁止只凭记忆、只扫 `ready` 卡或只说一句“没有可派卡”就结束补位。已被 `kb merge` 并入其他卡的从卡已经是 `done` 别名，不在候选内；对它们验收在原卡号下追溯。
> - **`blockedBy` 必须查当前状态**：每个 blocker 写明 `id:状态`（done / todo / doing / review / 人工边界等）；blocker 已 `done` 的卡必须视为已解锁候选并继续评估，不得仍按 blocked 跳过。人工边界/外部依赖照实列出，不得绕过。
> - **写范围重叠是软约束**：与在跑 `dev`/`fix` 卡重叠时，写明冲突文件与在跑卡号；先跳过该卡继续检查下一张就绪卡。若没有无冲突的可派卡，必须按 P4 尝试拆出互斥切片、裁剪验收转 follow-up、或复核可选/软依赖（真正硬依赖与人工边界除外），并记录尝试结果——不得只说“写范围重叠所以没有可派卡”就停。
> - **有可派卡就派**：`devFree > 0` 且清单中仍有可派或可拆卡时，在同一轮按优先级派发，直到 `devFree == 0` 或清单中每张剩余卡都有明确的不可派原因；review/fix 队列优先于新 dev。
> - **连续两次空手必须复核**：若连续两次槽位空出检查都无新派发，但清单仍有 `todo` 卡，必须逐张复核 blocker 是否真为硬依赖（能否后置/裁剪/拆卡）、写范围能否拆出互斥切片、人工边界是否确实需要人工；仍无法派时，在汇报中引用该清单并给出每张卡的阻塞原因，才可交还控制权。

1. **P1 · `review` 队列（最高优先级）**：优先为所有已合入待审的 `review` 卡片启动 `review` 模型子代理，尽快产出结论并释放下游依赖；同时为处于 `review` 且当前代码轮次尚未派发补跑 e2e 的卡（补跑场景）派发允许浏览器的非 step e2e 子代理，与静态 review 并行。
2. **P2 · `fix` 队列（次高优先级）**：为收到 `CHANGES_REQUESTED` 且写范围与当前全部在跑 `dev`/`fix` 卡片**互不重叠**的卡片，立即开 `card/<id>-fix*` worktree 并启动 `fix` 模型子代理。
3. **P3 · `dev` 就绪队列（持续填槽）**：
   - **槽位计算（按条件保护槽，禁止重复扣保护槽）**：`running_total = 在跑 dev + fix + review`，`free = max - running_total`；保护槽只在「没有 review/fix 在跑，且（存在待审/待修队列，或仍有 dev 在跑可能很快需要 review/fix）」时生效：
     `protected = (running_review_fix == 0 && (review_queue > 0 || fix_queue > 0 || running_dev_fix > 0)) ? reserveReview : 0`
     `devFree = max(0, free - protected)`
     即：**已有 review/fix 在跑时保护已兑现，`protected = 0`，剩余空槽应继续派 dev**。例：`max=6, reserveReview=1`，4 dev + 1 review 在跑 → `free=1, protected=0, devFree=1`，必须再派 1 张（共 5 dev + 1 review 占满 6 槽）；只有 0 个 review/fix 在跑时，dev 才最多占 `max - reserveReview` 个槽、留 `reserveReview` 个空槽给即将到来的 review/fix。`max == 1` 且全场无待审/待修且 `running == 0` 时允许派 1 个。
   - 从已锁定 `project` 内所有上游 `blocked-by` 均已 `done`、处于 `todo` 且非 `someday` 的叶子卡中，跳过人工边界卡与跨 `project` 越界卡，挑选**目标文件写范围与当前所有在跑 `dev`/`fix` 卡片互不重叠**的卡片，**立刻开 worktree、认领并并行启动 `dev` 模型子代理**。
   - 若某张就绪卡因与某张在跑卡写范围重叠而暂时无法上车，**只跳过该卡继续检查下一张就绪卡**；待冲突在跑卡合入 `main` 后，该卡在下次补位时自动可派发。
4. **P4 · 贪婪前瞻拆卡（空槽持续探索，彻底消除伪串行阻塞）**：
   - 只要执行完 P1–P3 后**仍有空闲 `dev` 槽位（`devFree > 0`）**且已锁定范围内仍有被 `blocked` 的下游 `todo` 卡片，**不要因为已跑了几个子代理就停下来等**——立即贪婪扫描剩余被阻塞的下游卡片：
   - 一旦发现某张下游卡中存在**仅依赖已 `done` 上游契约、且写范围与当前全部在跑 `dev`/`fix` 卡片互斥的可独立交付部分**（典型模式：①“编写构建/冒烟/测试脚本与静态单测”与“等上游合入后真机实跑”混在一张卡；②基于已完成 API/Bridge 的 DTO、REST 资源、前端组件与最终联调打包混在一张卡），**立即拆出为独立子卡、调整依赖边、开 worktree 认领并启动 `dev` 子代理**，持续贪婪探索直至 `devFree == 0` 或剩余下游确为不可再拆的强串联收尾工作！

### C. 交还控制权等待下一次唤醒

- 只要当前仍有任意子代理在跑（`running > 0`），**完成收割与第 0 步强制轻量 tick 补位后**立即结束本轮等待系统自动唤醒（**严禁 sleep 轮询**，也**严禁等所有在跑子代理齐刷刷结束再开始补位**）。
- **结束本轮前门禁**：必须已执行 tick；若 tick 结果为 `devFree > 0` 且存在可派卡，不允许结束本轮（必须先派发或给出每张卡的不可派原因）。
- 当 `running == 0` 且 tick 确认无可自动派发的卡片时，进入「停止条件」收尾汇报。

---

## 单卡生命周期（5 阶段状态机）

每张卡片独立沿以下 5 阶段推进，彼此异步、互不阻塞：

### 阶段 1（`orchestrator`）· 范围核查、写冲突检测与隔离 Worktree 认领

- **单 `project` 越界防护**：执行 `kb show <id>` 核实其 `project === 目标 project`；若发现任何非目标 `project` 的卡片（包括 umbrella 下属归属错位的子卡），一律跳过并在汇报中列出，绝不跨 project 认领或修改。
- **人工边界识别**：若卡片要求**在当前仓库外新建独立仓库**、涉及**外部账号/付费/合规/生产发布**、或卡面 body 缺失目标文件与验收标准，跳过该卡并记入待请示清单，不要盲猜开工。
- **动态写范围校验**：对比该卡目标文件与**当前全部在跑 `dev`/`fix` 卡片**的写范围，确认无重叠后再认领。
- **Umbrella 规则**：若子卡隶属某个尚未 `doing`（且同属当前目标 `project`）的 umbrella，先对 umbrella 执行 `kb claim <umbrella_id>`。
- **隔离 worktree 与认领**：
  ```bash
  git worktree add -b card/<id> <parent>/<repo>-wt/<id> main
  ```
  随后以对应子代理名义认领：`kb --agent <subagent-name> --agent-type agent claim <id>`。
- **迁移序号动态分配**：若该卡需新增数据库迁移（如 Alembic），由 `orchestrator` 参照 `main` 及**当前所有在跑 `dev`/`fix` 卡片已占用的迁移序号**分配下一个互不冲突的序号，并在阶段 3 集成时串联 `down_revision` 保持单一 head。

### 阶段 2（`dev` 模型子代理）· 独立 Worktree 开发（TDD + 自测，含真实 e2e）

- 调用 `subagent` 时**必须显式传入 `dev` 环节解析出的 `provider`、`model`（及可选 `reasoning_effort`）**；prompt 必须写死：
  - 专属 worktree 路径与分支名；
  - 禁止触碰主工作树、禁止合并 `main`、禁止删 worktree、禁止操作 `kb`/`ukb`；
  - 明确的写范围避让清单（列出当前其他在跑 `dev`/`fix` 卡片负责的文件）；
  - 严禁 `git add -A` / `git add .`，只 add 具体改动路径；
  - 先写会失败的测试（TDD），跑通单测 + lint + 类型检查（含前端 build/契约生成若涉及）后，**自己跑完该卡验收所需的真实 e2e**（desktop+mobile 按项目默认；独立端口/测试库、自清理测试数据与栈，并在回报中写明命令、passed/failed/skipped 与日志路径；未跑/失败如实列出，不留给 lead 逐卡补跑）后再在专属分支提交。需要浏览器自动化的 e2e 只能由允许浏览器的非 step 模型执行；若 `dev` 环节选到 step 系列模型，不得由其跑浏览器/e2e，须由 `orchestrator` 在合并后另派允许浏览器自动化的非 step 子代理与静态 review 并行补跑该卡 e2e（并在启动配置时向用户确认此分工）。

### 阶段 3（`orchestrator`）· Lead 轻量集成合并

- 子代理完成后按顺序做**轻量**集成：
  1. 在对应 worktree 内 `git rebase main`（如有迁移或少量冲突，由 `orchestrator` 串联并解决）；
  2. 核对子代理回报的测试证据（单测/lint/typecheck/e2e 命令、结果、日志路径）与 diff 是否在卡片写范围内；只做必要的轻量静态检查（如 `git diff --check`、`git status`），**不逐卡复跑 e2e、不逐卡重启本地服务**；
  3. 回主工作树 `git merge --ff-only card/<id>`，随即 `git worktree remove` 并 `git branch -d card/<id>`（该卡写范围随即释放）；
  4. 若改动含设计文档/runbook，同步 `umem upsert-doc` 并做 SHA-256 逐字节比对；
  5. 将卡片移入 `review`：`kb --agent <subagent-name> --agent-type agent review <id>`（单独执行并看板确认；**先移入 `review` 再派子代理**，禁止与 `kb done` 同命令或同一时刻）；移入 `review` 后由 `orchestrator` **同时**派发静态 `review` 子代理；若本轮 `dev`/`fix` 因模型限制（step 禁止浏览器自动化）未能自跑 e2e，还须**同时**另派允许浏览器自动化的非 step e2e 补跑子代理，并在 `kb note` 记录本轮代码 commit；**review 运行、补跑 e2e 在跑及后续 `CHANGES_REQUESTED`→`fix` 修复/复审期间卡片保持 `review`**；只有当前代码轮次静态 `review` 明确 `PASS` 且（存在补跑时）该轮补跑 e2e 也 `PASS` 后才单独执行 `kb done`，补跑 e2e 在跑期间不得 done；
  6. 累计合入 main 的卡数（以 ff-only 合入 main 计数，**每张卡只计首次 ff-only 合入，后续 fix 合入不重复计数**）：每达到阈值（默认 5 张，项目 spec 可覆盖）或阶段收尾时，按阶段 6 触发批量全局验证（由 `verify` 子代理跑全局 e2e 并留存证据，`orchestrator` 在检查点重启服务做只读冒烟）。

### 阶段 4（`review` 模型子代理）· 独立只读 Code Review（静态硬门禁；`PASS` 仅是静态结论）

- 启动显式指定 `review` 环节 `provider`、`model`（及可选 `reasoning_effort`）的 subagent 进行**只读**深度审查：
  - 严禁修改任何文件、严禁 commit、严禁操作 `kb`/`ukb`；
  - **模型浏览器能力约束**：`review` 环节若为 step 系列（如 `step-sys-anthropic/step-5-working`），只做只读静态 code review，**不得运行浏览器自动化/e2e**；需要复跑关键 e2e 时，由 `orchestrator` 另派允许浏览器自动化的非 step 子代理（只读、独立端口/测试库、自清理），不得交给 step 模型；
  - **`PASS` 仅是当前代码轮次的静态 review 结论**：不代表行为验收或补跑 e2e 已通过；存在补跑 e2e 时，`done` 还必须等同一代码轮次的补跑 e2e `PASS` 并核验证据；
  - 必须通过 `git show <commit>` 与读取真实源码核实，逐条对照设计文档与 `kb show <id>` 验收标准；
  - 以 dev/fix 回报的测试证据（命令、结果、日志路径）为输入，核对验收覆盖；默认不重复运行测试/e2e，但**可按需复跑关键 e2e 断言**（仅限允许浏览器自动化的非 step 模型；独立端口/测试库，只读不改代码/操作 kb，跑完自清理）；从全仓上下文重看本次改动的跨模块影响、契约一致性、隔离/安全与回归风险，提出修改意见（Must Fix 精确到文件行号与复现机理）；
  - 输出固定结构：**总体结论（`PASS` 或 `CHANGES_REQUESTED`）**、**阻断/高危项（Must Fix，精确到文件行号与复现机理）**、**中低危建议**、**验收口径核对表**。

### 阶段 5（`fix` 模型子代理修复 + `orchestrator` 集成 + `review` 模型复审）· 修复闭环 → `kb done`

- **若 `CHANGES_REQUESTED`**：
  - **卡片保持 `review` 状态**（不回退 `doing`、不提前 `done`），直到复审给出 `PASS`；
  - 由 `orchestrator` 确认写范围无冲突后开新修复 worktree（`card/<id>-fix`、`card/<id>-fix2`…）；
  - 启动显式指定 `fix` 环节 `provider`、`model`（及可选 `reasoning_effort`）的 subagent，在专属修复 worktree 内逐条修净全部 Must Fix、补齐回归测试并在分支提交（同样遵守禁止碰主工作树、禁止 `git add -A`、禁止操作 `kb`/`ukb`，并同样自己跑完该卡验收所需测试/真实 e2e 并附证据；`fix` 需浏览器 e2e 时同样须为允许浏览器的非 step 模型，step 模型不得跑浏览器/e2e，由 `orchestrator` 另派非 step 子代理并行补跑）；
  - 修复完成后由 `orchestrator` 按阶段 3 **轻量集成合并**（不逐卡跑 e2e/重启），再优先派发 `review` 复审（复用原复审子代理或同 `review` 环节模型）做针对性复验；**在补跑 e2e 场景（`dev`/`fix` 为 step 等不能跑浏览器的模型）下，新一轮 fix 合并后必须重新派发受影响 e2e 子代理（与复审并行），旧代码轮次的静态 PASS 与 e2e PASS 均不得沿用**；非 step `fix` 已在自测阶段自行跑完 e2e 的，正常不重复补跑，若 `orchestrator` 额外要求合并后验证须说明理由；`done` 需同时满足新轮次静态 review PASS 与（存在补跑时）新轮次补跑 e2e PASS；
  - 循环直到 `review` 模型给出明确 **`PASS`** 且（存在补跑时）同轮补跑 e2e `PASS`；若触发下方**「超过 3 轮修复阈值的分级处置机制」**，也只改变后续修复方式（升级模型或缩小验收范围），最终仍须重新送静态 review 取得 `PASS`（及必要的同轮补跑 e2e `PASS`）后才可 `done`；补跑 e2e 失败必须进入上述 `fix` 闭环，不得忽略；
- **关键路径卡点（Bottleneck）防阻塞机制**：
  - **贪婪前瞻拆卡**：由「调度循环 B 步 P4」驱动——**只要有空槽（`devFree > 0`）就持续贪婪扫描被阻塞的下游卡片并拆出可独立并行的编码/脚本/单测子卡**，不再设置下限 `min` 作为触发门槛。
  - **主体已完成但陷入 review/fix 拉锯时的提前解耦（只缩小范围，不放宽门禁）**：若一张阻塞了所有/多数下游的关键路径卡片**主体功能、对外契约接口及主路径测试均已完成并合入**，但在 `review`/`fix` 阶段仅因非接口契约的局部缺陷或边缘边界反复修改而卡住全局流水线时，不必机械等满 3 轮——`orchestrator` 可调整原卡验收边界、将剩余非阻断缺陷拆为独立的 `[follow-up #<原卡id>]` 卡片（记录精确文件行号、复现机理与验收标准，不阻塞下游），以缩小原卡验收范围；**原卡仍须在收窄后的验收范围内重新送静态 review 取得当前代码轮次 `PASS`（存在补跑时还须同轮补跑 e2e `PASS`）后才可 `kb done`**；若剩余项仍构成 Must Fix 则不得 `done`，只能继续 `fix`/复审或升级模型。
- **超过 3 轮修复阈值的分级处置机制（防边缘问题无限阻塞主线）**：
  - **前置（统一 done 门禁，无例外）**：任何 `kb done` 都必须满足当前代码轮次静态 review `PASS`，且存在补跑 e2e 时该轮补跑 e2e `PASS` 并已核验证据。补跑 e2e 未完成/未通过**不得** `kb done`，也不得作为简化验收或放行的理由；若补跑 e2e 发现残余失败项，须如实记录失败项并建 `[follow-up #<原卡id>]` 卡片，同时原卡仍需在修复/重跑后取得同轮补跑 e2e `PASS` 才能 `done`。
  - 当同一张卡连续 3 轮 `review`/`fix` 修复仍返回 `CHANGES_REQUESTED` 时，`orchestrator` 评估剩余 Must Fix 的严重程度与影响面，按两档处置（两档都只改变「怎么继续修 / 怎么缩小范围」，不改变 done 门禁）：
    1. **残余问题大（核心架构/安全漏洞/数据损坏/明确阻断下游主路径）**：向用户说明并将 `fix` 显式升级为本机已授权的更强大模型（如 Opus / Gemini / GPT 旗舰，经 `list_subagent_models` 校验）追加 **1 次**强力修复与复审；若升级模型再试 1 次仍无法收敛，且核心验收与主路径测试已通过、不致破坏系统安全，则转入第 2 档处置（若属致命安全/不可运行阻断则停下请示）。
    2. **残余问题小/边缘（如低频边界场景、单机测试特例、不影响主路径交付）或强模型再试 1 次仍未收敛**：不再无限死循环阻塞主线；`orchestrator` 在向用户清晰记录残余问题与取舍依据的前提下，可将残余小项拆为 `[follow-up #<原卡id>]` 卡片（标题注明，`priority: low`，放在同 `project` 下且不阻塞当前主线伞卡收口；body 精确写明遗留文件路径、行号、复现机理与验收标准），并相应收窄原卡验收范围；**原卡仍须按收窄后的验收范围重新送静态 review（及必要的补跑 e2e 重跑），取得当前代码轮次静态 `PASS` 且（存在补跑时）同轮补跑 e2e `PASS` 后才执行 `kb done <id>`**，取得 `PASS` 前卡保持 `review`、不得 `done`；若残余项仍构成 Must Fix 且未拆出，则只能继续 `fix`/复审或升级模型。在 `umem write-log` 中记录残余项取舍与 follow-up 卡号。
- **若 `PASS`（当前代码轮次静态 review `PASS`，且如适用同轮补跑 e2e `PASS`）**：
  - 确认卡片当前处于 `review` 状态、**当前代码轮次**的静态 review 结论为 `PASS`；若存在补跑 e2e，还须确认同一代码轮次补跑 e2e 为 `PASS` 且已核验其证据（命令、passed/failed/flaky/skipped、耗时、日志路径、证据目录已写入 `kb note` / `umem`）；补跑 e2e 在跑、未通过或证据缺失时不得 `kb done`；全部满足后再**单独**执行 `kb done <id>`（禁止把 `kb review` 与 `kb done` 写在同一条命令或同一时刻）；
  - 若所属 umbrella（同属当前目标 `project`）的全部子卡均已 `done`：由 orchestrator 核验 umbrella body 的整伞验收条件（结合子卡 review 结论、notes、测试/证据），**满足则直接 `kb done <umbrella_id>`**；不要仅因 umbrella 的 `assignee` 是人工、`reviewer` 为空或“done 属于 reviewer”就停在 `review`/等待人工验收。只有整伞验收确实需要用户/部署/上游判断（如 staging 实测、外部审批、上线操作）且尚未满足时，才保留在 `review` 并在汇报中逐条列出未满足条件；用户明确要求人工验收的除外。
  - 用 `umem write-log` 记录里程碑日志（锁定 `project`、生效四环节模型、commit SHA、改动文件、验证与复审结论；若因分级处置拆出 follow-up 卡则附卡号）；
  - 立即触发「调度循环 B 步」检查是否有因本卡完成而解锁的下游卡片，有空槽即补位。

### 阶段 6（`verify` 子代理，每 N 张卡）· 批量全局 e2e 回归

- **触发**：每累计 5 张卡合入 main（默认，可由项目 spec 或用户指示覆盖 N；每张卡只计首次 ff-only 合入，后续 fix 合入不重复计数）或阶段收尾前；用最新 `main` 建集成 worktree（`git worktree add`，不改产品代码），指派显式 `provider`/`model` 的 `verify` 子代理（必须是允许浏览器自动化的非 step 模型，可用已授权的 dev 同款模型）。启动前暂停新的 e2e 派发（含 dev/fix 自测 e2e），已在跑的 dev/fix e2e 先排空或排队后再启动 verify，避免端口/负载冲突。
- **职责与证据**：只跑测试/探针与取证，不改产品代码、不合并 main、不操作 kb；按项目定义的全局 e2e 清单运行（desktop+mobile），使用独立端口/测试库，记录命令、passed/failed/flaky/skipped、耗时与日志/证据目录路径（如 `<parent>/cf-kbloop-verify-batchN-evidence/FINAL-REPORT.md`），由 `orchestrator` 把批次结果与证据路径写入 `kb note` / `umem`；跑完清理自己创建的测试会话/测试栈/临时数据。
- **检查点（`orchestrator`）**：`verify` 结束后，`orchestrator` 重启本地服务并做只读冒烟（API readyz / Web 关键页面 / 迁移 head 等按项目约定）；失败则按归因拆 `[follow-up #<相关卡>]` 卡或把相关卡移回 `fix` 队列/开 fix worktree，并在修复后重跑全局验证；通过后继续下一批。
- **例外**：若项目 spec 或用户当次明确要求「每卡必须真机/全局 e2e」，按其要求执行。

---

## 停止条件与安全底线

- **正常完成**：已锁定 `project` 范围内所有可自动实施的卡片均已取得当前代码轮次 `review` `PASS`（存在补跑时同轮补跑 e2e 也 `PASS`）并 `kb done`（分级处置拆出的 follow-up 卡只记入清单、不阻塞主线完成，但原卡必须仍已 `PASS`），且在跑子代理清零、收尾前已完成最近一批的批量全局验证（阶段 6，含 `orchestrator` 重启服务与只读冒烟） → 标记 Goal `complete`，向用户输出完整战果、follow-up 清单与剩余需人工决策的卡片清单。
- **必须停下请示**：
  - 无法唯一确定目标 `project`（绝不退化为全局看板处理）；
  - 并发范围非法、任一环节模型未授权/不可用、或当前主会话模型与 `orchestrator` 不匹配且未显式放行；
  - 剩余卡片均需跨仓库新建闭源/外部仓库、跨 `project` 操作或外部人工审批；
  - 同一张卡在超过 3 轮阈值并经更强模型追加 1 次尝试后，仍存在**高危致命阻断（如不可运行、主路径功能损坏、重大安全/数据丢失漏洞）**、无法取得静态 review `PASS`（严禁以任何理由绕过门禁 `done`；暂停该卡并展示分歧点请拍板，不影响其他无依赖卡片继续推进；若全场仅剩该类卡则停下请示）；
  - 遇到不可绕过的环境/权限阻塞。
- **绝不允许**：未锁定单一 `project` 就扫描/操作全局看板、跨 `project` 认领或修改卡片、有空槽和就绪卡却干等整批其他卡结束、超出并发上限 `max`（或运行时上限 `8`）、跳过 `review` 直接 `kb done`、把 `kb review` 与 `kb done` 写在同一条命令或同一时刻（review 必须保持到 review 子代理给出 `PASS` 后再单独 done）、**以「提前解耦 / 分级处置 / 超过 3 轮」为由在未取得当前代码轮次静态 review `PASS`（及如适用同轮补跑 e2e `PASS`）时直接 `kb done`**、**存在补跑 e2e 时在其未完成/未通过就 `kb done`、补跑 e2e 失败后不进入 `fix`、fix 合并后复用旧轮次 e2e 证据**、让 step 系列模型运行浏览器自动化/e2e（或在需要 e2e 自测时为其选 step 模型而不另派非 step 子代理）、在模型不可用时静默降级、在主工作树直接改代码、使用 `git add -A`、在用户库留测试脏数据、或在未获许可时静默删已有目录/数据。

---

## 反馈链路实测对比（2026-12-31，civil-forest）

**新流程落地要点**：`dev`/`fix`（允许浏览器的非 step 模型，如 `deepseek-official/deepseek-flash`）在自己的 worktree 里跑完单测/lint/typecheck 与该卡真实 e2e（desktop+mobile、独立端口/测试库、自清理）；`orchestrator` 只做 rebase、ff-only 合并、清理 worktree、状态流转与 `kb note`，不逐卡跑 e2e/重启；`review`（`step-sys-anthropic/step-5-working`）只做只读静态 code review、不跑 e2e/浏览器；每累计 5 张卡由独立 `verify` 子代理在最新 `main` 跑一次批量全局 e2e；状态机为「dev/fix 返回 → 合并+清理 → 移入 `review` → 同时派 review 子代理（补跑场景另派非 step e2e 子代理并行）→ 当前轮次静态 `PASS` 且（存在补跑时）同轮 e2e `PASS` 后单独 `kb done`」，review 运行、补跑 e2e 在跑与 fix 修复/复审期间卡保持 `review`。

数据来源：civil-forest 看板 `kb show` history 时间戳（UTC，下表换算为时长）、卡片 notes 的 lead 集成验收记录、证据目录 `/Users/jyxc-dz-0101035/yard/cf-kbloop-{4317,4312,4294}-evidence/`、`/Users/jyxc-dz-0101035/yard/cf-kbloop-verify-batch2-evidence/FINAL-REPORT-verify-batch2.md`；旧流程 #4220「纯 e2e 约 1h」取自其卡片 body（非本次重测）。均为同一天（2026-12-31）可核对的数字；卡规模/难度不同，非受控对照，仅作量级参照。

| 指标                      | 旧流程 #4220（step dev，e2e 后置）                                  | 新流程 #4317（test）                                                                                                                                                              | 新流程 #4312（test）                                                                                   | 新流程 #4294（follow-up）                                            |
| :------------------------ | :------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------- |
| created → done            | 4h13m17s                                                            | 16m11s                                                                                                                                                                            | 32m58s                                                                                                 | 7m34s                                                                |
| claim → done              | 3h46m12s                                                            | 14m38s                                                                                                                                                                            | 26m52s                                                                                                 | 7m04s                                                                |
| claim → 入 review（合并） | 1h27m35s                                                            | 13m28s                                                                                                                                                                            | 26m10s                                                                                                 | 7m04s                                                                |
| review → done             | 2h18m37s（3 次 CHANGES_REQUESTED→fix + 第 4 轮测试断言修正）        | 1m09s（1 次静态 PASS）                                                                                                                                                            | 42s（初审 PASS + 集成后 r2 复审 PASS）                                                                 | 0.33s（⚠ review 与 done 同刻，用户已指出并纠正）                     |
| review 轮次               | 4（3 CHANGES_REQUESTED + 1 PASS）                                   | 1（PASS，静态）                                                                                                                                                                   | 2（初审+复审，均 PASS）                                                                                | 1（PASS，静态）                                                      |
| e2e 安排与等待            | step 禁浏览器，须另派非 step 子代理且排在 review 之后；纯 e2e 约 1h | dev 自跑：基线 2 failed（desktop 35.3s / mobile 32.4s）→ 修复后 2 passed（desktop 31.3s / mobile 17.9s）→ 全 spec 87 passed / 1 skipped（4.0m）→ 2 workers 39.5s；review 不跑 e2e | dev 自跑：受影响批量 73 passed / 2 failed（flake 单跑 13.3s）；unit 24 files / 219 passed；review 静态 | dev 自跑：组合框 grep desktop+mobile 10 passed（26.2s）；review 静态 |

- **周期结论**：可核对的 test 卡 claim → done 为 14m38s（#4317）与 26m52s（#4312），旧流程 #4220 为 3h46m12s；可观察差异集中在「e2e 串在 review 之后」的等待与 review/fix 往返的减少，e2e 本身耗时仍在（前移到 dev 自测内）。样本卡规模/难度不同、非受控对照，不能据此归因因果。#4294 7m04s 为同日 follow-up 小卡，卡规模不同，仅列作参照。
- **e2e 等待结论**：新流程 review → done 为 1m09s / 42s，review 轮次由 4 降到 1–2，且含 e2e 的验证在合并前由 dev 完成，不再出现「review PASS 后等非 step e2e」的串行段；补跑场景下补跑 e2e 与静态 review 并行，但 `kb done` 仍须等当前代码轮次的补跑 e2e `PASS`。
- **状态机实测缺口**：同步看板时间戳，#4294（0.33s）、#4297（0.40s）、#4300（0.55s）、#4288（0.62s）、#4299（0.56s）的 `review` 与 `done` 同刻发生，说明「先 review 再派 review 子代理、PASS 后单独 done」此前未严格执行；本文件已把该顺序与「禁止 `kb review` 与 `kb done` 同命令/同一时刻」升为硬约束，后续卡按此执行（#4295 review 停留 11m34s、#4312 42s、#4317 1m09s 可作为停留逐步恢复的参照）。
- **批量 verify 实测**：verify-batch2（2026-12-31 16:14–16:30，main `11e2ae1a`，2 分片独立端口）覆盖 8 个重点 spec、192 选中用例：188 passed / 3 failed / 1 skipped，总耗时 711.0s；3 failed = 2 条已知基线（#4278 修复中）+ 1 条并行负载超时 flake（单跑 18.4s 通过），未发现新回归；报告与日志见证据目录。
