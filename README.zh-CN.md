[English](README.md) | 简体中文

# multi-session-orchestrator

**让主会话真正扛起多 Agent 交付——不当传话筒，省心控全局，离线算清每一笔用量与浪费。**

面向 **Antigravity 对话**、**子代理**与 **Codex 线程**的多会话总控技能（[`SKILL.md`](SKILL.md)，仅 44 行）与零依赖 Node.js 24+ 本地 CLI 工具包。它让一个主会话对端到端交付负责：派发无写集冲突的工作包、及早识别跑偏与空转、以冻结证据把关放行，并直接从本机原生记录离线重建任务级 Token 用量与等效美元开销。

[解决什么痛点](#多会话协作常见失控点与应对方案) · [工作机制](#工作机制) · [本地 CLI 工具包](#本地-cli-工具包) · [生态配合](#生态配合与外部统计软件) · [快速上手与核验](#快速上手与本地核验) · [常用命令工作流](#常用命令工作流) · [目录结构](#目录结构) · [适用范围与边界](#适用范围与能力边界)

---

## 多会话协作常见失控点与应对方案

并行驱动三到八个 Agent 会话时，真正拖垮交付的往往不是单模型能力，而是交接失真、共享写冲突、压缩失忆和看不见的重试消耗：

| 多会话协作常见失控点 | `multi-session-orchestrator` 的解决方式 |
| --- | --- |
| **主会话沦为传话筒，单票全绿整体却挂**<br>各子单独立回报“测试通过”，主会话只做原话转发，结果用户真实操作路径依然跑不通。 | **总控扛端到端结果（[`开工`](SKILL.md#开工) · [`结果签收`](references/review.md#结果签收)）**<br>从用户原话与真实失败面出发拆单，明确端到端验证责任人；遇阻默认回总控裁决，最终回到组合后的用户路径验收。 |
| **并发写冲突与迟到回执覆盖**<br>两个执行方暗中改同一批文件，或上一轮超时任务迟到完成并改写了已验产物。 | **5W2H 边界派单与轮次归属（[`任务派工单`](references/dispatch.md#任务派工单（5w2h）) · [`回调与巡检`](references/supervision.md#回调与巡检)）**<br>派发前锁定互斥写集、回调通道与阻断升级权；按单号、Turn 与版本核对回执归属，旧执行改写交付物时立即撤销放行重验。 |
| **上下文压缩失忆与中途跑偏**<br>自动压缩或跨会话交接冲掉硬约束，导致执行方误破只读限制或顺着错误假设越走越远。 | **私有台账与恢复首轮回读（[`私有台账`](references/dispatch.md#私有台账) · [`干预与恢复`](references/supervision.md#干预与恢复)）**<br>在私有台账留存生效规则指针、授权边界、写锁与读取游标；压缩、交接、重启或规范变更后首轮回读原文对账。 |
| **同一报错盲目重试与静默假死**<br>执行方对同一失败连刷五轮无进展，或回调断联后在后台空转无人知晓。 | **确定性准入与单次作业监视（[`检查卡`](references/supervision.md#检查卡) · [`无进展监督`](references/supervision.md#无进展监督)）**<br>`scripts/gate.mjs` 按需校验最小复现收窄（`minimalReproAt`）、同败/无进展停派（`maxSameFailure` / `maxStaleRounds`）、评审返工限额与单次作业快照进展。 |
| **消耗成糊涂账，全局面板滞后看不到浪费**<br>订阅额度条只看得到总体扣减（且常滞后于活跃日志），算不清返工、冷启动或独立审查各耗了多少。 | **本机原件离线算清用量与浪费（[`成本复盘`](SKILL.md#成本复盘) · [`本地计量`](references/cost.md)）**<br>`scripts/audit-cost.mjs` 离线直读 Antigravity 与 Codex 本地原生记录，拆分研发/审查/协调角色，定位冷启动大输入，并给出标准标价与 API 阶梯双列等效美元。 |

---

## 工作机制

主规范保持极低常驻开销：[`SKILL.md`](SKILL.md) 全文仅 **44 行**（约 5 KB），随阶段按需展开 [`references/`](references/) 下的专题手册。**授权判断、证据审阅与技术裁决归总控模型；计数核对、一致性哈希与日志投影归本地确定性脚本。**

```mermaid
flowchart LR
    U["用户目标与硬约束"] --> L["多会话总控 (SKILL.md + 私有台账)"]
    L -->|"5W2H 工作包派发"| W["执行方：Antigravity / 子代理 / Codex 线程"]
    W -->|"回调、终态回执与交付物"| L
    L <-->|"check / seal / watch"| G["scripts/gate.mjs"]
    L <-->|"list / inspect (只读)"| I["scripts/inspect-sessions.mjs"]
    N[("本机原生日志与 SQLite")] -->|"离线只读"| A["scripts/audit-cost.mjs"]
    N -->|"增量日志投影"| I
    A -->|"Token 用量、冷启动与范围摘要"| L
```

1. **开工（[`SKILL.md#开工`](SKILL.md#开工) · [`references/dispatch.md`](references/dispatch.md)）**：从用户原话提炼验收依据与否决条件，建立[私有台账](references/dispatch.md#私有台账)，用真实样本尽早核验共同前提，按[角色与任务路由](references/dispatch.md#角色与任务路由)区分轻量亲查与受派执行，并以 [5W2H 派工单](references/dispatch.md#任务派工单（5w2h）)讲清交付接口与停点。
2. **运行（[`SKILL.md#运行`](SKILL.md#运行) · [`references/supervision.md`](references/supervision.md)）**：围绕新证据处理回调、疏通关键路径阻塞；遇空转用[最小诊断](references/dispatch.md#最小诊断)区分假设；目标或契约变更时定向冻结失效结论；配合 `inspect-sessions.mjs` 低开销巡检会话状态与未读用户输入。
3. **放行（[`SKILL.md#放行`](SKILL.md#放行) · [`references/review.md`](references/review.md)）**：用 `gate.mjs seal` [冻结交付批次证据](references/review.md#证据冻结)，按[缺陷分级与范围](references/review.md#缺陷分级与范围判定)裁定异议，按[证据失效范围](references/review.md#回归与评审限额)控制回归与复核轮次，回到真实用户路径完成[结果签收](references/review.md#结果签收)。
4. **独立成本复盘（[`SKILL.md#成本复盘`](SKILL.md#成本复盘) · [`references/cost.md`](references/cost.md)）**：只查项目、工作区或历史任务的用量与花费时，无需唤醒任何历史会话，直接走 `scripts/audit-cost.mjs` 离线核算。

---

## 本地 CLI 工具包

全部脚本基于 **Node.js 24+** 内置 `node:*` 模块（`node:sqlite`、`node:zlib`、`node:crypto`、`node:util`、`node:http`）编写，**零第三方依赖**，无需 `npm install`；复制或运行本工具包**不会注册常驻服务、全局 Hook 或定时任务**。

### 1. `scripts/gate.mjs` —— 编排契约门禁（`check` · `seal` · `watch`）

离线动作准入核验、交付批次一致性封存与单作业进展监视。**`gate.mjs` 仅核验编排侧声明契约**：不发网络请求、不调模型、不写磁盘文件，也**绝不启动、中断或终止任何外部进程**。

- **`check`**（`--card CARD.json` 或 `--card -` 从标准输入读取）：对拟执行的 `dispatch`、`retry`、`suite`、`review`、`recheck`、`accept`、`monitor` 检查卡核验授权标记、角色职责、回调与截止时间、按需启用的 `policy` 阈值（`lookup`、`minimalReproAt`、`maxSameFailure`、`maxStaleRounds`、`maxReworkRounds`、`maxReviews`、`maxRechecks`、`stageMultiplier`、`budgetLevels`）以及可选的 `step` / `stage` 预算限额或绑定的 `audit-cost.mjs` 报告。触及预算上限（`freezeDispatch`）时仅封锁新增派发，不会打断在途 Turn。
- **`seal`**（`--card accept.json`）：对阶段与作业身份、批次、`revision`、`owner`、终态 `receipt`、验收语义（`criterion`、`scope`、`userVisible`）以及排序后的交付文件名、字节长度与文件内容计算 SHA-256 `digest`。
  - *能力边界*：`seal` 用于校验评审前与放行前快照的一致性，防止交付文件或验收文字静默漂移；它不验证执行方是否已停写、材料来源真伪或审后补填的证据指针，**不能替代对原始验收依据与实际交付物的核验**。
- **`watch`**（`--card live.json --interval 1..60`，默认 `60`）：按周期读取单个运行中作业原子替换的 `action: "monitor"` 快照，直至收到终态回执、无进展超时（`health.timeoutSeconds`）、`deadline` 到期、快照异常或预算告警。
  - *能力边界*：`watch` 不生成心跳，也不控制外部进程，仅对**单次 `watch` 进程运行期间**采样到的快照校验限额不放宽与累计高水位不倒退；跨进程状态衔接与限额重核准仍由总控[私有台账](references/dispatch.md#私有台账)负责。

### 2. `scripts/inspect-sessions.mjs` —— 只读会话与增量输入投影（`list` · `inspect`）

在受控输出字节预算内投影 Antigravity 会话运行态与增量日志：

- **`list`**（`--running-only`、`--include-archived`、`--limit`、`--max-pages`）：只读访问本机回环 `ConversationService`（严格限制 `127.0.0.1` / `localhost` / `::1`，绕过代理），快速列出活跃或空闲会话。
- **`inspect`**（`--id <uuid>`、`--since-line`、`--since-byte`、`--since-fingerprint`、`--offline`）：结合本机回环实时 `runState`（加 `--offline` 则纯读本地磁盘，不发起回环 RPC）与 `transcript.jsonl` 行/字节增量游标，分页返回新增 `USER_INPUT`、字节边界指纹校验（识别重写并提示 `cursorReset`）、结构化引用标记（`hasReferences`）、近期关键活动、`errorSignals` 与敏感字段脱敏，默认将标准输出控制在 `16000` UTF-8 字节以内。

### 3. `scripts/audit-cost.mjs` 与 `scripts/prices.json` —— 离线用量与浪费审计

严格从本机原生记录（`usageSource = "nativeRecords"`）离线重建逐笔 Token 构成与等效美元：SQLite 数据库均以只读模式打开（`?mode=ro`、`PRAGMA query_only=ON`），归档 `.jsonl.zst` 日志在内存中直接解压。

- **双端原生源交叉去重（[`关联与查漏`](references/cost.md#关联与查漏)）**：Antigravity 侧联合校验 `transcript.jsonl`、`transcript_full.jsonl`、只读 `conversations/<id>.db` 及 `conversation_summaries.db` 父子/分支关系；Codex 侧跨日期扫描 `rollout-*.jsonl[.zst]`、`archived_sessions`、`state_*.sqlite` 派生边及可选 `--mcp DIR` 桥接轮次记录——跨文件去重的同时完整保留上下文压缩（`compactions`）及中断/失败前已发生的真实消耗。
- **先列候选再锁清单（[`项目候选`](references/cost.md#项目候选)）**：`--list-projects`、`--project NAME_OR_ID`、`--workspace PATH` 预览候选会话与线程，便于人工或总控剔除同名项目误挂分支后再生成核算清单。
- **角色独立核算与浪费定位（[`审查独立核算`](references/cost.md#审查独立核算) · [`效率与范围`](references/cost.md#效率与范围)）**：支持互斥 `groups` 分组清单（拆分 `work` 研发、`review` 独立审查、`coordination` 审查协调）、Codex `--turn` 精确筛轮次，以及按需开启 `--cold-threshold N` 逐笔定位大额未缓存输入（`largeUncached`）与零缓存命中的冷启动（`coldStarts`）。
- **版本化参考价表（[`统一换算`](references/cost.md#统一换算) · [`指定倍率`](references/cost.md#指定倍率)）**：`scripts/prices.json` 当前内置 **109** 个直接定价型号与 **88** 个别名及数字枚举映射，按未缓存输入（`U`）、缓存读（`R`）、缓存写（`W`）、含推理输出（`O`）逐笔计算标准标价等效美元（`baseUsd`）与跨档长上下文 API 等效美元（`apiUsd`）。支持 `--model-factor` 与 `--tier-factor` 并列试算自定义折扣/档位假设（不改动标价与预算绑定字段）；遇到未定价型号如实告警（退出码 `1`）并置空整账总额，绝不套用相似型号猜测单价。

> **算清用量与浪费，而非厂商实付账单**：`baseUsd` 与 `apiUsd` 用于在统一标尺下衡量各任务真实 Token 消耗结构与可避免的浪费，**不代表订阅扣费或实际现金账单**——报告中的 `paymentUsd`、`creditsCharged` 与 `quotaPercent` 始终留空为 `null`（详见[`登录与实付`](references/cost.md#登录与实付)）。

---

## 生态配合与外部统计软件

本技能与 **Cockpit-Tools**、**ccswitch**、**ccusage** 或宿主自带额度看板等软件的日常统计配合更佳：日常用这类工具查看实时配额、管理服务商配置与账号切换；需要深挖某次多会话交付的跨端归属、独立审查开销占比、面板同步差额或冷启动浪费时，再用 `audit-cost.mjs` 从本机原件拉出精确明细。

- **核算数据源严格隔离（[`Cockpit 同步滞后`](references/cost.md#cockpit-同步滞后)）**：`audit-cost.mjs` **默认不读取 Cockpit-Tools**。仅当显式传入 `--check-cockpit`（或 `--cockpit-dir DIR`，默认 `~/.cockpit_tools`）时，脚本才只读抽取同步与扫描缓存时间戳，用于判断外部看板是否滞后于本机最新原生请求（`behind`、`missing`、`noTailGap` 等）。`cockpit.usedForTotals` **始终为 `false`**，面板缓存绝不进入、补齐或覆盖原生总计。
- **可选协同技能（[`SKILL.md#工具入口`](SKILL.md#工具入口)）**：在完整宿主环境中，工作流可按需配合 `antigravity-codex-bridge`（管理外部 Codex 线程通知、写锁与控制）与 `cockpit-account-switcher`（配额耗尽时的在途排空与账号轮换）。未安装这两个外部技能时，核心监督规范与全部本地 CLI 脚本仍可独立运行。

---

## 快速上手与本地核验

### 环境要求

- **Node.js 24+**（依赖内置 `node:sqlite` 与 `node:zlib` Zstandard 解压能力，无需安装任何 npm 包）。
- 支持加载 Agent Skill 的宿主（如 Antigravity、Codex 等），或直接在终端单独调用 CLI 脚本做离线成本审计与门禁校验。

### 安装方式

1. 将 [`SKILL.md`](SKILL.md)、[`references/`](references/) 与 [`scripts/`](scripts/) 保持原有目录结构一并复制到宿主的技能目录，例如：
   ```text
   <你的技能目录>/multi-session-orchestrator/
   ├── SKILL.md
   ├── references/
   └── scripts/
   ```
   复制技能目录**不会注册常驻后台服务、全局 Hook 或定时任务**。
2. *（可选）* 按需填写 [`references/local-defaults.md`](references/local-defaults.md#覆盖范围)，记录本机日常默认模型、高成本模型并发询问偏好及临时目录约定。该文件默认仅含中立占位符，当前对话、项目或宿主中的明确指令均优先于该模板。

### 本地自检

进入 `multi-session-orchestrator` 目录运行。自动化测试会在 `TEMP` / `TMP` 指向的目录创建并自动回收独占临时夹具，巡检测试仅连接本机临时回环测试服务：

```powershell
# 可选：若本机要求临时文件避开特定分区，先在当前终端将 TEMP / TMP 指向可写临时目录
# $env:TEMP = '<writable-temp-dir>'; $env:TMP = $env:TEMP

node scripts/inspect-sessions.mjs --help
node scripts/audit-cost.mjs --help
node scripts/gate.mjs --help

node tests/inspect-sessions.test.mjs
node --test tests/audit-cost.test.mjs tests/gate.test.mjs
```

如需在不触碰真实项目的前提下演练或评测总控决策质量，可使用 [`tests/supervision-scenarios.md`](tests/supervision-scenarios.md) 中的 7 个多会话典型情境进行桌面推演。

---

## 常用命令工作流

以下会话 ID、文件名与时间均为示意占位符。实际使用时，请将核算清单、检查卡与输出报告存放在技能目录之外的私有目录。

### 1. 只读巡检运行中会话与增量用户输入

```powershell
# 通过本机回环列出当前非空闲的 Antigravity 对话
node scripts/inspect-sessions.mjs list --running-only --pretty

# 纯离线从磁盘增量读取指定对话的新增 USER_INPUT 与近期进展（不访问回环 RPC）
node scripts/inspect-sessions.mjs inspect `
  --id aaaaaaaa-1111-4111-8111-111111111111 `
  --since-line 0 --since-byte 0 --tail 6 --offline --pretty
```

### 2. 预览项目候选并审计任务用量、审查开销与冷启动

```powershell
# 第一步：列出本机索引项目，或导出指定项目名的候选会话供人工/总控核对归属
node scripts/audit-cost.mjs --list-projects
node scripts/audit-cost.mjs --project "my-service" --output ../private/candidates.json

# 第二步：按确认后的清单出数，标记 >150k 的未缓存大输入/冷启动，并核对 Cockpit 同步滞后
node scripts/audit-cost.mjs `
  --manifest ../private/scope.json `
  --cold-threshold 150000 `
  --check-cockpit `
  --output ../private/usage-report.json `
  --pretty
```

按角色互斥拆账的 `groups` 清单示例（`../private/review-scope.json`，将研发执行、独立审查轮次与审查协调分列且不重复计费）：

```json
{
  "groups": [
    {
      "name": "implementation",
      "role": "work",
      "ag": ["aaaaaaaa-1111-4111-8111-111111111111"],
      "from": "2026-01-01T00:00:00Z",
      "to": "2026-01-01T02:00:00Z"
    },
    {
      "name": "independent-review",
      "role": "review",
      "codex": ["bbbbbbbb-2222-4222-8222-222222222222"],
      "turn": ["cccccccc-3333-4333-8333-333333333333"]
    },
    {
      "name": "review-coordination",
      "role": "coordination",
      "ag": ["aaaaaaaa-1111-4111-8111-111111111111"],
      "from": "2026-01-01T02:00:00Z",
      "to": "2026-01-01T02:30:00Z"
    }
  ]
}
```

### 3. 派单准入核验、单次作业监视与交付物证据封存

```powershell
# 派发前核验检查卡的授权、职责边界、重试计数与可选预算绑定
node scripts/gate.mjs check --card ../private/job-card.json

# 按 1..60 秒间隔监视单个运行中作业的原子快照进展
node scripts/gate.mjs watch --card ../private/live-card.json --interval 30

# 对已停写交付批次的文件字节与验收语义计算 SHA-256 一致性摘要
node scripts/gate.mjs seal --card ../private/accept-card.json
```

---

## 目录结构

```text
multi-session-orchestrator/
├── SKILL.md                          # 44 行总控主入口：开工、运行、放行、工具入口与成本复盘
├── README.md                         # 英文默认首页与 CLI 指南
├── README.zh-CN.md                   # 简体中文说明与 CLI 指南
├── references/
│   ├── dispatch.md                   # 5W2H 派工单、角色路由、最小诊断、工作包、上下文交接与私有台账
│   ├── supervision.md                # 协调与裁决、检查卡规范、预算响应、无进展监督、回调巡检与恢复
│   ├── review.md                     # 缺陷分级与范围判定、回归与评审限额、证据冻结与结果签收
│   ├── cost.md                       # 项目候选、原生记录关联查漏、统一换算、Cockpit 滞后核查与效率分析
│   └── local-defaults.md             # 可选本机模型分层、高成本并发偏好与临时目录分流模板
├── scripts/
│   ├── gate.mjs                      # 离线编排契约门禁：check / seal / watch
│   ├── inspect-sessions.mjs          # Antigravity 会话运行态与增量 transcript 只读投影
│   ├── audit-cost.mjs                # 本机原生记录 Token 用量、等效美元与冷启动离线审计入口
│   ├── prices.json                   # 版本化标准参考价表（109 个直接定价型号，88 个别名与枚举映射）
│   ├── project-candidates.mjs        # audit-cost.mjs 内部使用的项目与工作区候选索引预览模块
│   └── read-usage.mjs                # audit-cost.mjs 内部使用的只读 SQLite / JSONL / Zstandard 解析与滞后核查模块
└── tests/
    ├── gate.test.mjs                 # gate.mjs 自动化测试（准入、封存、监视与报告对账）
    ├── audit-cost.test.mjs           # audit-cost.mjs 自动化测试（去重、计价、分组拆账与 Cockpit 滞后核查）
    ├── inspect-sessions.test.mjs     # inspect-sessions.mjs 回环巡检与增量游标自动化测试
    └── supervision-scenarios.md      # 7 个多会话总控判断桌面演练情境与评估依据
```

---

## 适用范围与能力边界

- **何时启用 vs. 何时跳过**：适用于跨会话派单、回调监督、异常止损、无人/半无人值守、证据门禁验收，以及项目或工作区离线查用量、查花费与浪费复盘。普通单会话任务、孤立单次代码审查、单独桥接调用、单纯账号切换或基础会话增删改查无需启用本技能。
- **编排契约门禁 vs. 进程实际控制**：`gate.mjs` 离线评估 JSON 声明与绑定报告；实际的命令超时、Turn 中断与宿主级硬停须由具备真实执行控制权的宿主或外部包装器落实。
- **一致性摘要 vs. 原件实质审查**：`gate.mjs seal` 校验送审与放行之间交付文件字节及验收语义的一致性，识别静默漂移；执行方是否已停写、产物真实来源及用户路径实际效果仍须查验原件与实跑证据。
- **单进程快照监视 vs. 跨进程台账**：`gate.mjs watch` 仅保证单次进程运行期间各采样帧限额不放宽、高水位不倒退；跨进程恢复与限额重核准由总控[私有台账](references/dispatch.md#私有台账)承接。
- **等效美元口径 vs. 真实扣费账单**：`audit-cost.mjs` 基于本机原生记录输出标准标价与 API 阶梯等效美元，专用于跨任务归因与浪费诊断，不代表订阅实付账单、现金扣款或套餐剩余百分比。

---

## 许可说明

本仓库当前未附带 `LICENSE` 文件。
