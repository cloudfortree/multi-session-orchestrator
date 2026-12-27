[English](README.md) | 简体中文

# multi-session-orchestrator

让你的主对话具备更强的监督和调度能力，用更省心的方式操控多 Agent 对话，还能帮你查清本机日志或通用记录里的用量和浪费。

这是一个面向 Antigravity 对话、子代理与 Codex 线程的多会话总控技能与本地脚本工具包，同时提供跨客户端的通用 Token / 美元成本计量与按需查价能力（优先适配 OpenAI、Anthropic、Google Gemini 三家记录格式与价表）。主入口 [`SKILL.md`](SKILL.md) 只有 45 行，平时只保留核心调度原则与压缩后首轮恢复门禁，进入具体阶段后再按需翻阅 [`references/`](references/) 下的细则，同时配合 [`scripts/`](scripts/) 下的零依赖 Node.js 24+ 脚本完成会话状态巡检、动作约束检查、交付文件一致性核对、离线用量复盘与按需查价。

## 为什么做这个工具

同时开几个 Agent 会话并行干活时，如果没有明确的调度和验收规矩，主对话或者你自己很容易变成在各个窗口之间来回搬话的传话筒：每个子任务单独看都回报“测试通过”，合到一起跑用户的真实流程却还是出问题；两个会话在不知情时改了同一批文件，或者上一轮超时的任务晚一步跑完，把刚确认过的结果又覆盖掉了；对话变长触发自动压缩后，前面交代过的只读限制和验收前提丢了一半，执行方顺着错的方向连跑好几轮也没人叫停。等到任务结束想复盘花了多少额度时，客户端看板往往还有同步延迟，而且只能看到混在一起的总数，看不出到底是正常开发、反复返工、独立审查还是冷启动吃掉了大头。

这个仓库的做法是把“拿主意”和“算细账”拆开：需要结合上下文判断的事情，比如怎么拆单、谁改哪块文件、遇到阻碍怎么裁决、交付物算不算真正跑通用户路径，由主对话按规范负责；容易算错或者容易撑爆上下文的事情，比如增量读取长日志、核对重试和预算上限、校验送审与放行之间的文件有没有变动、从本地原始日志里汇总各会话的 Token 消耗，全部交给本地脚本确定性地处理。

## 工作流是怎么运转的

整个监督流程按任务生命周期分成三个阶段，另外保留了一个独立的历史用量查询入口：

在[开工](SKILL.md#开工)阶段，主对话先从用户的原始表述和使用路径里理清验收依据与否决条件，在[私有台账](references/dispatch.md#私有台账)中记下当前生效的规范位置、读写授权与停点，再结合[执行路径选择](references/context.md#执行路径选择)、[复用与新开的成本权衡](references/context.md#复用与新开的成本权衡)与[角色与任务路由](references/dispatch.md#角色与任务路由)在主对话直接处理、活跃会话追加、空闲会话接续、新开单会话或拆分多会话之间作取舍，并在拆分前核清共享资源与合流总成本。主对话只在内部用 [5W2H](references/dispatch.md#任务派工单（5w2h）) 核对拆单并留档，不原样转发给子对话，发给执行会话的则是写入范围互不重叠、按执行需要整理的[工作包](references/dispatch.md#工作包)。工作包会忠于用户原话并分清补充背景与原始要求，遇相近概念或载体取舍可参考[常见消歧](references/disambiguation.md)。首轮工作包会一并写明回调通道和升级规则，默认要求受派方遇到阻碍先报回主对话统一裁决，只有明确允许或要求人工登录、真机操作或交互评审等场景时才直接向用户提问。

进入[运行](SKILL.md#运行)阶段后，主对话只保留决策依据与原件定位、在数据所在处筛选大结果（见[主对话上下文管理](references/context.md#主对话上下文管理)与[缓存与工具调用损耗](references/context.md#缓存与工具调用损耗)），围绕实际证据推进关键路径上的阻塞项（见[协调与裁决](references/supervision.md#协调与裁决)）。只要原会话方向没偏、仍有价值且在授权范围内持续推进，就尽量让熟悉上下文的原会话跑完，减少不必要的冷启动消耗（见[上下文交接](references/dispatch.md#上下文交接)）；一旦出现无进展空转，则按[最小诊断](references/dispatch.md#最小诊断)收窄变量排查原因。遇到用户补充反例、修改需求，或者发生上下文压缩与重启时，主对话会先冻结受影响的旧结论，并在交接、压缩或长等待前更新检查点（见[压缩准备与恢复](references/context.md#压缩准备与恢复)），恢复首轮先回读 `SKILL.md`、台账、项目规则、有效用户原话、验收依据与本阶段适用参考页并核对在途产物，再继续动作；受派方则按记录回读工作包原文与最新裁决（见[干预与恢复](references/supervision.md#干预与恢复)与[回调与巡检](references/supervision.md#回调与巡检)）。

到了[放行](SKILL.md#放行)阶段，执行方先停写并交出交付清单，主对话按[证据冻结](references/review.md#证据冻结)封存批次摘要，再根据[缺陷分级与范围判定](references/review.md#缺陷分级与范围判定)处理评审异议，按实际失效范围安排必要的修复与[回归限额](references/review.md#回归与评审限额)，最后回到组合后的真实用户路径逐项核对并完成[结果签收](references/review.md#结果签收)。

如果你并不需要发起多会话任务，只是想查某个项目、工作区或任意通用 API/客户端用量记录花掉了多少 Token 和等效或 API 费用，可以直接走[成本复盘](SKILL.md#成本复盘)调用本地计量脚本，不会唤醒任何历史会话。算账结论会按提问深度动态调整详略，首次交代口径后不再反复复读整段免责套话，并在 API 按量与订阅登录发生切换或混用时显式拆分说明（见[汇报口径](references/cost.md#汇报口径)）。

## 本地脚本与能力边界

`scripts/` 目录下的工具全部只依赖 Node.js 24+ 内置模块（如 `node:sqlite`、`node:zlib`、`node:crypto` 等），不需要 `npm install`，复制或运行脚本也不会注册常驻后台服务、全局 Hook 或定时任务。

### `scripts/gate.mjs`（`check` · `seal` · `watch`）

用于离线校验编排侧的[检查卡](references/supervision.md#检查卡)声明、封存交付批次摘要和监视单次作业快照。这个脚本只做编排契约核对，不发网络请求、不调用模型、不写磁盘文件，也绝不启动、中断或终止任何外部进程；实际的命令超时和宿主级中断仍由宿主环境或外部执行包装器负责。

其中 `check` 用来在派单、重试、跑测试、发起评审或签收前校验授权状态、角色分工、供总控到时核态的回调截止时间（`deadline`，执行方实际承担的回报、交付或硬停时限另在[工作包](references/dispatch.md#工作包)中注明），以及按需填写的重试收窄（`minimalReproAt`）、同败/无进展停派（`maxSameFailure` / `maxStaleRounds`）、返工与复核次数上限，或绑定的单步与阶段预算报告（触及[预算响应](references/supervision.md#预算响应)上限时只拦截新增派发，不会打断正在运行的轮次）。`seal` 会把阶段与作业身份、版本号、终态回执、验收文字与范围要求（`criterion`、`scope`、`userVisible`）以及排序后的交付文件名、长度和原始字节一起算出一份 SHA-256 摘要，用来确认评审前和放行前看的是同一批东西；它只校验快照一致性，不能确认执行方是否已经停写或材料来源真伪，也不能替代对原始验收标准和实际交付物的审查。`watch` 则按 `1..60` 秒间隔（默认 `60` 秒）轮询单个运行中作业原子更新的 `action: "monitor"` 快照，直到作业完成、超过无进展时限、到达截止时间或触发预算告警（见[无进展监督](references/supervision.md#无进展监督)）；它只保证单次 `watch` 进程运行期间采样到的各帧没有私自放宽限额或出现累计用量倒退，跨进程恢复与重新核准仍由主对话的[私有台账](references/dispatch.md#私有台账)维护。

### `scripts/inspect-sessions.mjs`（`list` · `inspect`）

用于在不把整份长日志塞进主对话上下文的前提下，只读查看 Antigravity 会话状态和增量输入（见[回调与巡检](references/supervision.md#回调与巡检)）。`list` 通过本机回环接口（仅限 `127.0.0.1`、`localhost`、`::1`，绕过代理）查询当前运行中或空闲的会话列表；`inspect` 则结合本机回环运行态（传入 `--offline` 时只读本地磁盘，不访问回环服务）与 `transcript.jsonl` 的行号、字节偏移和边界指纹游标，分页读取新增用户输入、标记 `@[...]` 等结构化引用、提取近期活动与错误信号并对常见密钥字段脱敏，默认把单次标准输出控制在 `16000` UTF-8 字节以内。

### `scripts/audit-cost.mjs`、`scripts/lookup-price.mjs` 与 `scripts/prices.json`

用于离线读取本机原生 Antigravity / Codex 记录（`--source <kind>:<id>`）或任意通用用量文件与标准输入（`--records <FILE|->`，显式传 `--format standard | openai | anthropic | gemini`），输出标准化 `schemaVersion: "2"` 的 Token 构成与等效/API 美元报告（详见[通用与本地计量](references/cost.md)）。旧版 `--ag`、`--codex`、`--turn` 参数与旧清单键已移除，统一改为 `<kind>:<id>` 形式的 `sources` 与 `turns`。脚本以只读方式打开本地 SQLite 数据库（`?mode=ro` 与 `PRAGMA query_only=ON`），并在内存中解压 `.jsonl.zst` 归档日志：在 Antigravity 侧联合比对 `transcript.jsonl`、`transcript_full.jsonl`、`conversations/<id>.db` 以及 `conversation_summaries.db` 里的父子与分支关系；在 Codex 侧跨日期扫描 `rollout-*.jsonl[.zst]`、`archived_sessions`、`state_*.sqlite` 派生边及可选的 `--mcp` 桥接轮次日志，去重镜像记录的同时保留上下文压缩（`compactions`）和中断、失败前已经发生的真实消耗（见[关联与查漏](references/cost.md#关联与查漏)）。

没有现成本机会话清单时，可以先用 `--list-projects`、`--project` 或 `--workspace` 预览[项目候选](references/cost.md#项目候选)，剔除无关分支后再走[一键出数](references/cost.md#一键出数)。核算复杂任务时，支持通过互斥的 `groups` 清单（`sources` / `turns`）把正常开发、独立审查与审查协调跨本机与通用记录分开统计（见[审查独立核算](references/cost.md#审查独立核算)），加上 `--cold-threshold N` 定位单笔大额未缓存输入和零缓存冷启动，通过 `--access-mode api | subscription | mixed` 显式标记接入方式（绝不凭套餐名反猜），并在需要对照旧版 UI 面板口径时显式开启 `--panel-comparison`。

随附的 `scripts/prices.json`（版本 `2026-12-28-standard-r1`）收录了 **113** 个直接定价型号和 **133** 个别名与数字枚举映射，覆盖 OpenAI（64）、Anthropic（29）与 Google Gemini（20），可用 `--list-prices [--vendor ...]` 离线速查。脚本基于精确 BigInt 逐笔计算标准标价等效（`baseUsd` / `baseUsdExact`）与跨档长上下文 API 等效（`apiUsd` / `apiUsdExact`，见[统一换算](references/cost.md#统一换算)），也支持用 `--model-factor` 和 `--tier-factor` 并列试算用户[指定倍率](references/cost.md#指定倍率)，并支持 `--extra-prices` 局部覆写、`--rate MODEL=U,R,W,O[@ABOVE:LU,LR,LW,LO]` 行内单价或 `--prices` 替换全表。遇到未登记型号时，`audit-cost.mjs` 默认保持离线（告警并返回退出码 `1`，整账美元置空）；快算场景可显式传入 `--fetch-missing`（仅外发脱敏模型 ID，结果标 `pricing.provisional: true` 且会被 `gate.mjs` 拒作正式绑定），正式补价可运行独立 `scripts/lookup-price.mjs` 一步拉取官方 `.md` 定价表与 OpenRouter / `models.dev` 免费公开 API 并输出覆写草稿（`--emit-overlay`，见[查证费率](references/cost.md#查证费率)）。报告中的 `billing.paymentUsd`、`billing.creditsCharged` 和 `billing.quotaPercent` 始终留空（详见[登录与实付](references/cost.md#登录与实付)）。

## 与外部统计及协作工具配合

这套工具和 **Cockpit-Tools**、**ccswitch**、**ccusage** 或宿主自带额度面板等软件的统计配合起来会更顺手：平时看实时配额余量、管理服务商配置和切号用这些日常工具更直观；等需要按具体任务把跨端多会话消耗拆开、单算某次独立审查的开销占比，或者核对哪几轮冷启动和返工最费 Token 时，再用 `audit-cost.mjs` 从本机原始日志拉出明细。

在数据边界上，`audit-cost.mjs` 默认不读取 Cockpit-Tools（未启用时报告也会省略 `diagnostics`）。只有在显式传入 `--check-cockpit`（或用 `--cockpit-dir DIR` 指定目录，默认 `~/.cockpit_tools`）时，脚本才会只读检查它的同步元数据和扫描缓存时间戳，用来判断面板上的数字是不是还落后于最新的本地原生记录（见 [Cockpit 同步滞后](references/cost.md#cockpit-同步滞后)）。报告里的 `diagnostics.cockpit.usedForTotals` 始终为 `false`，外部面板缓存不会参与、补齐或覆盖原生记录算出的总计。此外，如果宿主环境里装有 `antigravity-codex-bridge` 或 `cockpit-account-switcher`，[工具入口](SKILL.md#工具入口)也支持配合它们处理外部 Codex 线程控制与配额耗尽轮换；未安装这两个技能时，本仓库的监督规范与全部本地脚本依然可以独立使用。

## 安装与本地自检

运行脚本需要 **Node.js 24+**。安装时把 [`SKILL.md`](SKILL.md)、[`references/`](references/) 和 [`scripts/`](scripts/) 保持原有目录结构一并复制到宿主的技能目录即可（例如 `<你的技能目录>/multi-session-orchestrator/`），也可以在终端里直接调用脚本。如果你习惯给日常主力模型、高成本模型并发询问策略或本机临时目录设一套个人默认值，可以按需填写 [`references/local-defaults.md`](references/local-defaults.md#覆盖范围)；它默认只带中立占位符，且当前对话、项目或宿主有明确要求时会直接覆盖该模板。

进入仓库根目录即可运行内置自检。测试只会在 `TEMP` / `TMP` 指向的位置生成并自动清理独占的临时夹具，巡检测试也只连接本机临时回环测试端口：

```powershell
# 可选：如果本机希望临时测试夹具避开特定分区，可先在当前终端指定可写临时目录
# $env:TEMP = '<writable-temp-dir>'; $env:TMP = $env:TEMP

node scripts/inspect-sessions.mjs --help
node scripts/audit-cost.mjs --help
node scripts/lookup-price.mjs --help
node scripts/gate.mjs --help

node tests/inspect-sessions.test.mjs
node --test tests/lookup-price.test.mjs tests/audit-cost.test.mjs tests/gate.test.mjs
```

如果你想在不碰真实项目的情况下演练或对比主对话的调度判断，可以用 [`tests/supervision-scenarios.md`](tests/supervision-scenarios.md) 里的 8 个典型多会话情境做桌面推演。

## 常用命令示例

下面的会话 ID、路径与时间均为示意占位符。实际使用时，建议把核算清单、检查卡与输出报告放到技能目录之外的私有目录。

### 1. 查看运行中会话与增量用户输入

```powershell
# 通过本机回环列出当前非空闲的 Antigravity 对话
node scripts/inspect-sessions.mjs list --running-only --pretty

# 纯离线从磁盘增量读取指定对话的新增用户输入与近期活动
node scripts/inspect-sessions.mjs inspect `
  --id aaaaaaaa-1111-4111-8111-111111111111 `
  --since-line 0 --since-byte 0 --tail 6 --offline --pretty
```

### 2. 预览项目候选、核算本机或通用记录与按需查价

```powershell
# 离线查看内置价表覆盖，或按官方 .md + 公开 JSON API 双轨查新型号
node scripts/audit-cost.mjs --list-prices --vendor openai
node scripts/lookup-price.mjs gpt-6.3-astra --vendor openai --pretty

# 预览本机索引中的项目或导出候选会话，确认归属后再写清单
node scripts/audit-cost.mjs --list-projects
node scripts/audit-cost.mjs --project "my-service" --output ../private/candidates.json

# 直接核算通用 OpenAI / Anthropic / Gemini 用量记录（离线，或配合 --extra-prices / --rate）
node scripts/audit-cost.mjs --records ../private/openai-calls.jsonl --format openai --access-mode api --pretty
node scripts/audit-cost.mjs --records ../private/claude-session.jsonl --format anthropic --pretty

# 按确认后的清单核算本机与通用来源，标记超过 150k 的未缓存输入与冷启动，并检查 Cockpit 滞后
node scripts/audit-cost.mjs `
  --manifest ../private/scope.json `
  --cold-threshold 150000 `
  --check-cockpit `
  --output ../private/usage-report.json `
  --pretty
```

如果需要把同一个多会话任务里的开发、独立审查轮次与审查协调跨来源拆开统计且避免重复计入，可以使用统一 `<kind>:<id>` `sources` / `turns` 的 v2 `groups` 清单：

```json
{
  "records": [
    {
      "path": "../private/claude-review.jsonl",
      "format": "anthropic",
      "kind": "anthropic",
      "id": "rev-1"
    }
  ],
  "groups": [
    {
      "name": "implementation",
      "role": "work",
      "sources": ["ag:aaaaaaaa-1111-4111-8111-111111111111"],
      "from": "2026-01-01T00:00:00Z",
      "to": "2026-01-01T02:00:00Z"
    },
    {
      "name": "independent-review",
      "role": "review",
      "sources": ["codex:bbbbbbbb-2222-4222-8222-222222222222"],
      "turns": ["cccccccc-3333-4333-8333-333333333333"]
    },
    {
      "name": "external-check",
      "role": "review",
      "sources": ["anthropic:rev-1"],
      "from": "2026-01-01T02:00:00Z",
      "to": "2026-01-01T02:20:00Z"
    },
    {
      "name": "review-coordination",
      "role": "coordination",
      "sources": ["ag:aaaaaaaa-1111-4111-8111-111111111111"],
      "from": "2026-01-01T02:00:00Z",
      "to": "2026-01-01T02:30:00Z"
    }
  ]
}
```

### 3. 核验检查卡、监视单个作业快照与封存交付批次

```powershell
# 派发前核验检查卡声明的授权、职责边界、重试历史与可选预算绑定
node scripts/gate.mjs check --card ../private/job-card.json

# 按 30 秒间隔监视单个运行中作业的原子快照进展
node scripts/gate.mjs watch --card ../private/live-card.json --interval 30

# 对已停写交付批次的文件内容与验收条件计算 SHA-256 一致性摘要
node scripts/gate.mjs seal --card ../private/accept-card.json
```

## 目录结构

```text
multi-session-orchestrator/
├── SKILL.md                          # 45 行主入口：首轮恢复门禁、开工、运行、放行、工具入口与成本复盘
├── README.md                         # 英文说明（默认首页）
├── README.zh-CN.md                   # 简体中文说明
├── references/
│   ├── context.md                    # 五类执行路径、主对话上下文管理、复用/新开/拆分成本权衡、缓存与工具损耗、压缩准备
│   ├── dispatch.md                   # 内部 5W2H 核对与派单记录、角色路由、最小诊断、执行工作包、交接与私有台账
│   ├── disambiguation.md             # 跨阶段常见消歧参考速查表（载体、状态、验收与计量口径）
│   ├── supervision.md                # 协调裁决、检查卡字段、预算响应、无进展监督、回调巡检与恢复
│   ├── review.md                     # 缺陷分级与范围判定、回归与评审限额、证据冻结与结果签收
│   ├── cost.md                       # 通用与本地计量、汇报口径、按需查价、统一换算、Cockpit 滞后与效率分析
│   └── local-defaults.md             # 可选本机模型分层、高成本并发偏好与临时目录模板
├── scripts/
│   ├── gate.mjs                      # 离线编排契约校验：check / seal / watch（schemaVersion "2"）
│   ├── inspect-sessions.mjs          # Antigravity 会话状态与增量 transcript 只读投影
│   ├── audit-cost.mjs                # 标准化 v2 用量、等效/API 美元与冷启动离线核算入口（本机日志 + 通用记录）
│   ├── lookup-price.mjs              # 按需双轨模型查价工具（官方 .md 定价表 + OpenRouter / models.dev API）
│   ├── prices.json                   # 版本化标准参考价表（113 个直接定价型号，133 个别名与枚举映射）
│   ├── project-candidates.mjs        # audit-cost.mjs 内部调用的项目与工作区候选预览模块
│   └── read-usage.mjs                # audit-cost.mjs 内部调用的只读 SQLite / JSONL / Zstandard / 通用记录解析模块
└── tests/
    ├── gate.test.mjs                 # gate.mjs 自动化测试
    ├── audit-cost.test.mjs           # audit-cost.mjs 自动化测试
    ├── lookup-price.test.mjs         # lookup-price.mjs 离线与本地回环自动化测试
    ├── inspect-sessions.test.mjs     # inspect-sessions.mjs 回环与增量游标自动化测试
    └── supervision-scenarios.md      # 8 个多会话调度判断桌面推演情境与评估依据
```

## 适用范围与许可说明

这套技能主要面向需要跨多个会话派单、跟进回调、处理卡死或跑偏、把关组合交付质量，以及离线复盘项目或工作区 Token 用量与浪费的场景。平时单开一个会话就能顺畅完成的常规开发、单独跑一次代码审查、单次桥接调用、单纯切号或者基础的会话增删改查，直接按常规方式处理即可，不需要套用这套流程。

本仓库当前未附带 `LICENSE` 文件。
