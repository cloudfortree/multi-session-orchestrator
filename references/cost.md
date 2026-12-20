# 本地计量

从技能根目录运行，Node.js 24+，只用内置模块。脚本离线读取本机原件。清单和结果放在技能之外的私有目录。`--output` 仅新建文件。

## 项目候选

没有清单时先列索引。按名称匹配的是完整项目名，也可指定某一端的完整项目 ID。按工作区匹配规范化后的绝对路径或 file URI。同名项目分列，工作区别名、子目录和搬迁前的路径另查。

```powershell
node scripts/audit-cost.mjs --list-projects
node scripts/audit-cost.mjs --project "$project" --output candidates.json
node scripts/audit-cost.mjs --workspace "$workspace" --output workspace.json
```

1. 按 `kind / projectId / via` 核 `counts` 和 `candidates`。AG 从摘要和搜索索引关联项目名，Codex 从项目和线程索引关联名称与根路径。区分项目成员、工作区命中、同路径旁支和递归后代。检查 `parents`、归档、仅关系索引、跨项目和多根提示。索引可能过时或缺项。标题只显示首行前 100 字符，可能来自首条输入，按私有数据处理。
2. 人工或总控按标题、任务原件、派单与回执核归属。AG 的 `first / last` 是日志开头记录时间和索引修改时间，Codex 是线程创建和更新时间，缺项留空。这些时间只供定位。尤其要剔除误挂对话及其无关子树，另查未登记的对等方。
3. 将确认的完整 ID 按端写入独立 `scope.json`，逐项确认后代时省略 `children`。预览没有金额，不能直接作清单或门禁报告。预览与核算参数互斥。

## 一键出数

范围核准后直跑 `scripts/audit-cost.mjs`，勿另写 Python/Shell 日志解析或算价脚本；已有清单直接执行第一条。定性阶段边界、归属核对及 `unpriced / modelConflict` 告警仅定向回查原件，取得时间或 Turn 后用 `--from / --to`（带时区左闭右开）、`--turn` 或[分组清单](cost.md#审查独立核算)（`groups`，与外层过滤互斥）核算，冷启动用 `--cold-threshold`，补价用 `--prices`。以下文件名、时间和 ID 均为示意。

```powershell
node scripts/audit-cost.mjs --manifest scope.json --pretty
node scripts/audit-cost.mjs --ag "$parent" --children --discover --output coverage.json
node scripts/audit-cost.mjs --codex "$thread" --turn "$turn1,$turn2" --pretty
node scripts/audit-cost.mjs --ag "$parent,$peer" --codex "$thread" --from 2026-01-01T00:00:00Z --to 2026-01-02T00:00:00Z --reference 0.25 --output day.json
```

```json
{
  "ag":["aaaaaaaa-1111-4111-8111-111111111111"],
  "codex":["bbbbbbbb-2222-4222-8222-222222222222"],
  "children":true,
  "from":"2026-01-01T00:00:00+08:00",
  "to":"2026-01-02T00:00:00+08:00"
}
```

`ag / codex` 接受完整 UUID 或至少 8 位唯一前缀，歧义改全 ID。`exclude` 是需从后代扩展中排除的完整 ID 数组。`turn` 可选全 ID 数组，匹配 Codex 的 `turn_id / root_turn_id`，仅影响 Codex。先区分任务、研发、规划和复盘，续跑可横跨多个 Turn 或账号。时间按各请求记录时间取带时区的左闭右开区间，命令行时间覆盖清单，ID 合并去重。

先读 `totals`，再看 `byModel`。长结果或指定输出文件时，stdout 摘要按标准金额列前 12 个模型、前 5 个会话（缺价按已定价小计排序），`details` 指向全量结果或重跑方法。完整文件中 `sessions[].source` 核对分段与候选，`byTurn` 查指定轮次。`compactions` 是总账子集。

需要冷启动诊断时，按实际窗口和任务选 `--cold-threshold N`（非负安全整数，例如 `150000`）。单笔未缓存输入严格大于 N 计入 `largeUncached`，其中缓存读为零的另计 `cold`，在 `coldStarts` 列时间、步骤或文件行号及双价。报告和摘要回显 `coldThreshold`。省略参数时阈值和两项计数为 `null`，明细为空数组，表示未做诊断。阈值不影响金额、长上下文计价、范围摘要或派发。

退出 0 只证明选定范围计算完成。1 表示存在缺项或冲突，查看 `warnings`、`unpriced`、`unknownSplit`、来源与时间边界。2 表示参数、清单、价表或文件操作错误。缺价时总额为空，`pricedBaseUsd / pricedApiUsd` 仅为已定价小计。门禁只接受完整、成功且已绑定的标价报告。

输出 `$` 金额时，反引号与代码块内写裸 `$`（如 `$100`），不加反斜杠；若直接写在正文（含表格、引用与加粗）且当前宿主启用单 `$` 行内数学公式，再按宿主规则处理（如转义为 `\$`），二者不混用。

## 审查独立核算

分清用户是在问“做过的审查花了多少”“请再做一次审查”还是“订阅实际扣了多少”。第一种只读已经发生的计量。第二种先给新增工作立单，第三种需要能归属本次任务的扣账证据。不得为查数重发原工单、唤醒线程、触发切号或补跑测试。

1. 固定父任务、阶段、证据版本和截止时刻。按原始派单、`task_started`、`task_complete / turn_aborted`、原始用户输入和回执核对边界。把直接工程、同期方法评审、事故后复盘、补充审查、专属协调分别列行。审核过程中另做的实现与返修回工程账。已在直接成本中的例行调度不再计为审查协调。
2. 从全部分段找出真实 Turn 列表。提交、限额等待、换号恢复、分叉和补充可能产生新 ID。核桥接 `mcp.quota_wait_entered`、`mcp.quota_resumed_via_prompt` 和完成事件，回原生请求去重。保留失败及中断前已发生用量。共享历史、阶段间复用和同笔压缩只计一次。按任务关联跨会话继承预算。
3. 独立核算发单、补料、恢复、收件与归档的总控请求。总控同时管多件事时按真实输入和工具事件分出可归属窗口，不能把审查存活期间的全部活动都算进去。若一笔混合任务无法拆开，单列未归属并说明，不按字数或时间硬分摊。
4. 报告内的历史截止值保持原样。报告自身最后一次输出、后续补算和协调需等原始记录落盘后由程序补结。显示该批新增和同一截止下的累计。用本地程序复算不会消耗新的模型额度，已经发生的模型审查仍记入父任务。

仅查一个审查线程时用 `--codex` 配合 `--turn` 列真实轮次。跨角色用下面的 `groups` 清单搭配 `node scripts/audit-cost.mjs --manifest review.json --check-cockpit --pretty` 一次出数。示例的名称、时段与完整 ID 均为示意。

```json
{
  "groups": [
    {"name":"开发","role":"work","ag":["aaaaaaaa-1111-4111-8111-111111111111"],"from":"2026-01-01T00:00:00Z","to":"2026-01-01T02:00:00Z"},
    {"name":"独立审查与续跑","role":"review","codex":["bbbbbbbb-2222-4222-8222-222222222222"],"turn":["cccccccc-3333-4333-8333-333333333333","dddddddd-4444-4444-8444-444444444444"]},
    {"name":"审查协调","role":"coordination","ag":["aaaaaaaa-1111-4111-8111-111111111111"],"from":"2026-01-01T02:00:00Z","to":"2026-01-01T02:30:00Z"}
  ]
}
```

- 先另跑发现命令并核对台账，显式列入适用的子代理、对等方、侧问和未登记线程。分组清单使用完整 UUID，独占选择范围，不与外层过滤、发现、自动扩展或无日志库历史合并。分组名唯一。`review / coordination` 用明确起止，纯 Codex 也可只列 Turn。同一请求匹配多组会拒绝出总数。空组或指定 Turn 缺失返回部分结果，查明缺口再结算。
- `ledger.byGroup` 看每项普通请求、压缩、输入构成、合并输出、峰值输入和双价，`byRole.review` 是审查本身，`reviewWithCoordination` 是审查加专属协调。`totals` 已包含所选各项。按实际请求加总后再舍入，禁止把小计、对照列或整线程再次加回。按 Turn 筛选时完整报告的 `byTurn` 列真实分段与限额信号。`sessions.source` 中镜像、快照和文件计数用来核源，可能包含筛选窗口外的记录。
- 计量由 `usageSource=nativeRecords` 标识。按模型逐笔算标准等效和 API 阶梯等效。登账号、套餐周期、窗口重置、并行任务和速度档另核。`rateSignals` 只报原始快照数、套餐标签、限额事件和重置时间戳跨度，秒级抖动不证明切号。桥接标记说明等待或恢复。快照既非逐笔扣额也非请求计数，首个快照可能已经晚于首次请求。脚本不推定现金、Credits 或百分比，`paymentUsd / creditsCharged / quotaPercent` 均留空。

## Cockpit 同步滞后

**用量索引、配额采样和价表分别更新。** Cockpit-Tools 用增量扫描、文件指纹和断点生成看板。最近一次同步可被复用，日志仍在追加、父分支或元数据未就绪时文件也可能延后处理。另一种差额来自计量定义，例如部分版本基于 `token_count`，会漏掉仅有独立请求记录的压缩。两类差额可同时存在。更新价表、刷新配额或看到同步无报错，都不能证明目标会话已收齐。

默认不读 Cockpit。`--check-cockpit` 仅从 `~/.cockpit_tools` 取辅助时间戳。`--cockpit-dir DIR` 改根目录并启用检查。所有费用和 Token 都从本机原始记录重建，价表单独注明来源、版本和适用日。面板截图、缓存聚合、旧报告、桥接镜像、套餐余量均无权替代、补齐、截断或覆盖原始用量。

| 检查 | 看哪个时间或进度 | 怎么判断 |
| --- | --- | --- |
| Codex 用量库 | `codex_session_usage.sqlite` 的 `session_usage_meta.last_synced_at / last_deferred_files / last_error_count`，`session_usage_events` 全局及目标 `session_id` 的 `MAX(timestamp)`，均按 Unix 秒解释时间 | 分别对比最后同步、全局最新事件、目标会话最后事件与最后一笔原生请求。全局新也可能单线程旧。必要时按 `session_log_sync.file_path` 对照 `last_size / last_line_offset` 和实际分段。延后数只说明队列状态，无法单独认定某条缺失原因 |
| Antigravity 扫描缓存 | `antigravity_token_usage/scan-cache-v*.json` 的文件修改时间、`entries[id].fp` 和 v4 的 `t[][0]` 毫秒时间 | 文件时间只表示写盘。核目标是否有条目、是否只有早期记录，分别比对实际步骤、独立压缩及分支新增。多份缓存脚本只探最新一份，保留提示 |
| 配额库 | `codex-quota-history-v1.sqlite` 的 `quota_samples.observed_at` 为毫秒。脚本只看全局末次采样时间 | 证明曾采样，不能定位本次审查。套餐读数间有其他任务、切换或重置时，报告实际扣量未知。当前限额决策另依授权的实时核验 |
| 价表与模型 | `codex-model-prices.cache.json` 的 `revision,models[].id/standard`，扫描缓存的 `dynamicEnumMap` | 核费率历史和别名。价格存在不表示请求入账，缺少可靠单价保留未定价 |

`cockpit.usedForTotals=false` 始终成立。`checked=false` 表示未查，核对时 `global` 显示各自时点，`counts` 汇总，完整报告看 `checks`。`behind` 表示目标末笔落后，`missing` 表示没有可用目标条目，`unavailable` 表示辅助源不可用，`noTailGap` 只表示按秒看末尾未落后，仍可能中间有洞。`noNativeUsage` 表示所选范围无独立原始记录，需区分纯继承和缺源。滞后提示独立于 `ok`，不改变原账，也不要求等待同步。原始缺失、截断、冲突或未定价时认定未闭合，不得把缺失当零。

## 关联与查漏

| 入口 | 查什么 | 处理 |
| --- | --- | --- |
| `--brain` 默认 `ANTIGRAVITY_BRAIN_DIR` 或 `~/.gemini/antigravity/brain` | `<id>/.system_generated/logs/transcript.jsonl` 和 `transcript_full.jsonl` | 两份镜像取并集，同会话按步骤与时间匹配，对照 Token 组成。逐行看计量字段而非只筛 `PLANNER_RESPONSE`，含 `CHECKPOINT`。同一步号跨时间重用保留，同行冲突告警 |
| brain 上一级的 `conversations/<id>.db` | `steps.idx, step_type, metadata`，包括非活跃历史状态 | SQLite 只读，元数据 Protobuf 字段 1 为时间、9 为用量、11 为备用枚举。用量 1 模型、2 未缓存、3 合并输出、4 写、5 读、7 消息 ID、9 思考、10 可见输出。优先消息 ID 去重，以步骤、秒和用量向量找回撤销后仅存于其他副本的拆分。日志有而 DB 没有仍计入 |
| 同级 `conversation_summaries.db` | `conversation_summaries.parent_conversation_id` 与 `conversation_parents.parent_id` | `--children` 联合递归找子代理和关联分支。侧问 DB 常继承主历史，只计新增。无独立日志的分支可与母会话同选，副本用来对账。单选无日志库时未归属记录告警，只有明确要合计库内历史才用 `--db-only` |
| 对等派单和外部协作 | `send_message.Recipient`、创建会话与桥接派单回执、私有台账、会话内直接用户输入 | `--discover` 仅投影可识别的工具目标与相邻回执到 `source.candidates`。比对真实任务、阶段、回调和写集后把漏登 ID 加到清单。历史引用、抄送、共享项目或 cwd 相同都不足以自动归账 |
| `--home` 默认 `CODEX_HOME` 或 `~/.codex` | `sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]`、`archived_sessions`、`state_*.sqlite` 的 `threads.id/rollout_path` 和 `thread_spawn_edges` | 跨日期枚举文件，首个 UUID 是线程，附加 UUID 可能是续写分段。与索引并集，缺登记也计。`--children` 沿 spawn 边找子线程，fork 只标祖先，继承历史不叠加。`threads.tokens_used`、末次累计值与最新模型都不能回填整段 |
| `--mcp DIR` 指向桥接日志根，按选定线程查 | `<threadId>/<turnId>.jsonl` 的 `data.method=thread/tokenUsage/updated`、`data.params.threadId/turnId/tokenUsage.last/total` | 仅交叉查 Turn，`source.mcpFiles / mcpEvents` 区分没有镜像与重复快照，`unlinkedTurns` 追缺失 rollout。`state.json`、事件回放与归档答复不累加 |

需要查漏或对账时再加 `--discover / --check-cockpit / --mcp`。冷盘上 AG 分支数据库和目标线程的桥接日志可能最慢。两份 transcript 都参与校验，不能因文件长度或行数相同而跳过其一。

Codex 优先 `token_usage_record.payload.usage` 与该笔 `model`，旧记录回退本轮 `turn_context.model`。轮首压缩可能先于上下文落盘，仅当同线程、同 Turn 后续或其他分段中的上下文只有一个归一化型号时补齐，记录 `turnModelRecovered`。用 `response_id` 跨文件去重，核对 `thread_id`。同响应的原始时间冲突先告警再按窗口选取，避免跨截止点重复收费。同请求的 `turn_token_usage / thread_token_usage` 不再计。`compacted.compaction_response_id` 关联压缩，缺原件才取匹配的 `latest_token_usage_record`。压缩后的上下文大小、保留历史、工具数和用户 Turn 数均非新请求。中断、撤销、回滚、失败不抹除已经发生的计量。

旧日志用 `event_msg.payload.type=token_count` 下 `info.last_token_usage`，按累计各项与本次用量向量排除跨 Turn 重放，跳过空快照。缺 last 时仅在同文件存在相邻单调基线才取差额。纯旧格式列为降级估计。混合日志或 fork 的孤立快照列入告警，优先回查原始请求，避免把继承量作为新增。无可核用量时不按文本字数估算。数据库缺 WAL 配套文件、未知 schema、坏行、快照冲突或活动文件不稳定时保留缺口，静止后重跑。`gen_metadata.data` 和 RPC 记录可用于补查稀有缺失，脚本未将其当作独立计量源。

## 统一换算

令 U、R、W、O 分别为未缓存普通输入、缓存读取、缓存写入和含推理的输出。四项互斥。T 是 O 内的思考或推理，V 是其余输出。对齐后逐笔算，再汇总。

- Antigravity 的 `input_tokens` 单独给 U，另外加 `cache_read_tokens` 和 `cache_write_tokens`。本地日志 `output_tokens` 是合计。数据库有分项用 V+T，否则用合计拆分。没有分项时保留 O，`unknownSplit` 计笔数，`knownThinking` 只给已知小计，T 与 V 总计为 null。
- Codex 的 `input_tokens` 是总输入 I，含 `cached_input_tokens`，按当前记录结构将非重叠 `cache_write_input_tokens` 也从普通输入中分出，U=I−R−W。`output_tokens` 已含 `reasoning_output_tokens`。用 `total_tokens=I+O` 核对。遇不同字段语义先核 schema。本机样本写入量为零时，无法据此验证服务端非零写入的实际计费。
- `raw=U+R+W+O`，`V=O−T`。缓存读命中率用 `R/(U+R+W)`。已知缓存仍有读取成本，观察长会话要同时看每轮负担、调用次数、冷启动和延迟。
- `scripts/prices.json` 按模型、别名与 `since` 的 UTC 生效点取价，四列顺序为 U/R/W/O，单位 USD/百万。`baseUsd=Σ(U·pU+R·pR+W·pW+O·pO)/10⁶`。`apiUsd` 按每笔 I 与该模型 `above` 比较，严格大于才整笔换成 `long` 四价，含缓存。无阶梯沿用标准价。`longMultiplier=apiUsd/baseUsd`，混合会话不能整段乘倍数。
- 价表按 Standard 文本 Token 参考价，不含工具、税、地区、批处理、加速、额外服务等。写入按短期参考价模拟（OpenAI 30 分钟、Claude 5 分钟、Gemini 4 按生效日），实际 TTL 不同用 `--prices` 载入完整替代表。版本和历史日期须匹配，未知模型仅列已定价小计，整账美元及等效量置空。枚举映射需由同版带名请求复核，工具档位名不能当作计价型号。
- 等效 Token 用混合单价 B 表示同额购买力。比较不同任务时可用相同的 `--reference B` 固定口径。省略时，报告按 Hydrogen 参考单价（U/R/W/O 为 1.5/0.075/0/7.5）折算可识别的 Gemini 样本，排除旧面板需回退的枚举。样本至少 500,000 Raw 且有正参考价值时按观测占比加权，否则用参考配比（9% 普通输入、90% 读、1% 输出）得 B=0.2775。实际值与来源见 `reference.usdPerMillion / basis`。该折算仅供比较，独立于标价、预算、实付和范围摘要。
- `baseEquivalent` 和 `apiEquivalent` 各为对应美元 ×10⁶/B，四舍五入到 Token。`effectiveMultiplier=apiUsd×10⁶/(B×raw)`，分母为零时留空。等效量不代表模型计算量、套餐比例或账单。
- `panelComparison` 用原始记录模拟旧版会话面板公式，不读取面板显示金额。按会话、分钟和模型汇总 Antigravity，套 `legacyEnumRates` 并逐组保留四位，Codex 取非压缩请求标准平价。它模拟历史差异，不复刻客户端同步延迟或所有版本。完整账以 `totals` 为准。压缩和冷启动可能重叠，不把诊断子集加回。

## 指定倍率

默认只算标准标价和 API 阶梯。价表中的 `referencePromotions` 只作历史查证，不自动启用。只有用户明确给了模型折扣、速度倍率或同等假设才并列试算，示例数字不代表厂商政策。

```powershell
node scripts/audit-cost.mjs --manifest scope.json --model-factor gpt-6.3-astra=1/3 --tier-factor fast=1.5
```

也可在普通或分组清单顶层加入 `"modelFactors":{"gpt-6.3-astra":"1/3"}` 或 `"tierFactors":{"priority":1.5}`。参数可重复，同一归一化键只指定一次。按请求将模型倍率和档位倍率相乘，未命中的已知标签取 1。`adjustment` 回显假设、各项命中数、去重命中数 `matched`，以及分别对应两列标价的 `adjustedUsd / adjustedApiUsd`。零命中要说明。该试算不改变标价、预算或实付字段。

`serviceTiers` 仅统计请求级 `service_tier`、`serviceTier`、`speed_mode`、`speed` 或 `usage.service_tier`。只按记录标签匹配，`fast` 与 `priority` 分别指定。线程配置 `thread_settings_applied` 只计入来源提示 `tierSettings`，推理档、耗时或套餐不能证明实际速度。指定档位倍率且有请求缺档时，`missingServiceTier` 报缺失笔数，调整额为空并返回 1。可单独复算标价或仅套已明确的模型倍率。

## 查证费率

`scripts/audit-cost.mjs` 始终离线运行，不联网拉价；当前主流原厂模型目录接口（如 OpenAI `/v1/models`、Anthropic `/v1/models`、Gemini `/v1beta/models`）也不返回美元单价。遇到缺价时采用“免费公开 JSON API 速查 + 官方 `.md` 文档定稿”双轨流程，避免通读整份 `scripts/prices.json`、多轮泛搜索或抓取整页 HTML。一次正常补价只需请求目标厂商相关文档和一个结构化目录，备用目录仅在缺口或交叉核对时启用。

1. **先看 `totals.unpriced` 与 `warnings`**：**不要通读整份 `scripts/prices.json`**。长报告或指定 `--output` 时，stdout 摘要最多列 8 条告警（超长缩至 4 条）与 6 条 `notes`，可能掩盖缺价项；摘要未列全时按 `details` 打开完整报告（无完整报告时沿用原参数追加 `--output` 新文件），仅筛选 `unpriced:`、`modelConflict:` 与 `notes` 中的 `unmappedEnum:`。从 `unpriced` 原始标识和首个位置回到同笔请求。`unmappedEnum` 表示未登记数字与明确名称并存，按名称查价，提示留在 `notes`，不据此全局推断映射。只有数字且无法核名时保留未定价。两个不同的已解型号触发 `modelConflict`，先查同一步、时间、用量和共享消息，再处理价格。内部路由名不能套用相似型号的单价。
2. **双轨直拉查价**（查询中不带私有 ID、路径或提示词）：
   - **轨 1 · 官方 `.md` 文档**（定稿权威源，必核）：优先拉取厂商 Markdown 文档（请求头带 `Accept: text/markdown, text/html;q=0.8`），按实际表格结构精确定位截取，不盲目用子串首次命中或整页 HTML。新发模型、长上下文门槛（`above / long`）、短期缓存写费（`W`）、调价生效日（`since`）、退役与平台别名均以官方为准。
   - **轨 2 · 免费免鉴权公开 JSON API**（快速结构化初查 / 交叉校对）：适合按精确型号一次性查询多厂商标准价或交叉校对。第三方汇总可能缺少新发布模型、部分长上下文档位、短期缓存写 TTL、专享/速度档或平台别名，**不直接替代官方定稿**。若官网临时不可达而暂用第三方参考价，只能单列作估算并注明来源与待官方复核状态，**不得写入 `verified.json` 冒充正式报告或预算门禁的 `ok: true` 结果**。

| 轨道与来源 | 直拉端点（优先） | 适用范围与字段说明 |
| --- | --- | --- |
| 官方 · OpenAI | [pricing.md](https://developers.openai.com/api/docs/pricing.md) / [deprecations.md](https://developers.openai.com/api/docs/deprecations.md) / [changelog.md](https://developers.openai.com/api/docs/changelog.md) / `https://developers.openai.com/api/docs/models/<id>.md` | `Standard pricing data` 表、272k 长上下文 `Long` 档、30m/12h 缓存写、历史单型号页与生效日 |
| 官方 · Google Gemini | [pricing.md](https://aistudio.google.com/docs/pricing.md) / [caching.md](https://aistudio.google.com/docs/caching.md) / [deprecations.md](https://aistudio.google.com/docs/deprecations.md) / [changelog.md](https://aistudio.google.com/docs/changelog.md) / `https://aistudio.google.com/docs/models/<id>.md`；旧 SKU 查 [Google Cloud Model Garden](https://cloud.google.com/model-garden/pricing) | 按 `{#模型ID}` 或章节开头模型 ID 链接查 Standard Paid Tier（内含 HTML 表格）、隐式/显式缓存及写费生效规则、发布与退役日 |
| 官方 · Anthropic Claude | [pricing.md](https://platform.claude.com/docs/en/about-claude/pricing.md) / [model-deprecations.md](https://platform.claude.com/docs/en/about-claude/model-deprecations.md) / [历史官方 PDF](https://www-cdn.anthropic.com/files/4zrzovbb/website/3684c2faafb97418665782cea0001f439f74b1d2.pdf) | `Model pricing` 表（按官方展示名匹配）及脚注、5m/1h 缓存写、缓存读倍率、长上下文门槛与退役日 |
| 官方 · Antigravity 平台 | [models.md](https://antigravity.google/docs/models.md) / [business/models.md](https://antigravity.google/docs/business/models.md) | 客户端/CLI 型号名与各模型实际支持的思考档集合（如 Gemini Neon/Helium/Hydrogen 含 `low/medium/high/xhigh`，Claude 5.5 含 `low/medium/high/max`），不含美元标价 |
| 免费 API · OpenRouter（首选） | [openrouter.ai/api/v1/models](https://openrouter.ai/api/v1/models) | 免鉴权 JSON（约 1 MB），`pricing` 与 `overrides` 中的 **Token 单价字段**均为 **USD/单 Token**（仅默认四项 Token 价乘 `1e6` 得 USD/百万，条件价仅输出该四项与显式条件字段，避免额外单价字段混用单位）；`overrides` 中 `min_prompt_tokens` 为严格大于、未重写字段继承基础价、可能含时段条件；`-1` 为动态价，缺字段不代表免费（`0`）；`expiration_date` 仅作渠道到期线索，勿直填 `since` |
| 免费 API · 备选目录 | [models.dev/api.json](https://models.dev/api.json) / [LiteLLM model_prices_and_context_window.json](https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json) | 跨厂商结构化兜底与交叉核对（约 6–7 MB，均须回官方定稿）；**注意单位差异**：`models.dev` 为 **USD/百万 Token**，LiteLLM 为 **USD/单 Token** |

以下零依赖 Node 24+ 命令将目标型号作为末尾参数传入，均检查 HTTP 状态与响应类型（官方 `.md` 要求 `text/markdown` 或 `text/plain`，OpenRouter 要求 JSON）、设置 15 秒超时，且不含壳敏感字符（`$`、`!`、反引号），可直接用于 PowerShell、CMD 与 Git Bash。未命中时均返回非零退出码。Google 另检查 Standard 付费表是否完整，OpenAI 与 OpenRouter 拒绝重复精确命中，Anthropic 保留同一型号的合法分档多行。按表头、列数与适用条件复核提取结果。

```powershell
# 1) Google 官方 pricing.md（按 {#模型ID} 或模型 ID 链接精确定位完整 Standard Paid Tier 表，缓存写另核 caching.md）
node -e "fetch('https://aistudio.google.com/docs/pricing.md',{headers:{Accept:'text/markdown'},signal:AbortSignal.timeout(15000)}).then(r=>r.ok&&/(text\/markdown|text\/plain)/i.test(r.headers.get('content-type')||'')?r.text():Promise.reject('HTTP '+r.status+' '+r.headers.get('content-type'))).then(t=>{const q=(process.argv[1]||'').trim().toLowerCase(),bt=String.fromCharCode(96),tag='{#'+q+'}',link='['+bt+q+bt+'](/docs/models/',hits=q.length?t.split('\n## ').slice(1).filter(s=>{const ls=s.split('\n'),h=ls[0].toLowerCase(),intro=ls.slice(0,8).join('\n').toLowerCase();return h.includes(tag)||intro.includes(link)}):[];if(hits.length===0||hits.length>1){process.exitCode=1;return console.log(hits.length===0?'NOT_FOUND':'AMBIGUOUS')}const s=hits[0],k=s.indexOf('\nStandard\n');if(k<0){process.exitCode=1;return console.log('NO_STANDARD_TABLE')}const tail=s.slice(k+9),stops=['\nBatch\n','\nFlex\n','\nPriority\n'].map(x=>tail.indexOf(x)).filter(x=>x>=0),std=stops.length?tail.slice(0,Math.min(...stops)):tail,p=std.indexOf('<table'),e=p>=0?std.indexOf('</table>',p):-1;if(p<0||e<0||std.slice(p,e).includes('Paid Tier')===false){process.exitCode=1;return console.log('NO_STANDARD_TABLE')}console.log('## '+s.split('\n')[0]+'\n'+std.slice(p,e+8).replace(/\n{2,}/g,'\n'))})" gemini-helium

# 2) OpenAI 官方 pricing.md（限定 Standard pricing data，保留长上下文规则、各自表头与唯一精确行）
node -e "fetch('https://developers.openai.com/api/docs/pricing.md',{headers:{Accept:'text/markdown'},signal:AbortSignal.timeout(15000)}).then(r=>r.ok&&/(text\/markdown|text\/plain)/i.test(r.headers.get('content-type')||'')?r.text():Promise.reject('HTTP '+r.status+' '+r.headers.get('content-type'))).then(t=>{const q=(process.argv[1]||'').trim().toLowerCase(),a=t.indexOf('### Standard pricing data'),b=t.indexOf('\n### ',a+5),rule=a<0?[]:t.slice(Math.max(0,a-500),a).split('\n').filter(l=>l.includes('Long')),out=[];let h='';if(a>=0&&q.length)for(const l of t.slice(a,b<0?t.length:b).split('\n')){if(l.startsWith('| Model'))h=l;else if(l.startsWith('| ')&&l.split('|')[1].split('(')[0].trim().toLowerCase()===q)out.push(h+'\n'+l)}if(out.length===0||out.length>1){process.exitCode=1;return console.log(out.length===0?'NOT_FOUND':'AMBIGUOUS')}console.log([...rule,...out].join('\n'))})" gpt-6.3-astra

# 3) Anthropic 官方 pricing.md（限定 Model pricing，支持展示名或短横线 ID，连同表头与脚注输出）
node -e "fetch('https://platform.claude.com/docs/en/about-claude/pricing.md',{headers:{Accept:'text/markdown'},signal:AbortSignal.timeout(15000)}).then(r=>r.ok&&/(text\/markdown|text\/plain)/i.test(r.headers.get('content-type')||'')?r.text():Promise.reject('HTTP '+r.status+' '+r.headers.get('content-type'))).then(t=>{const n=x=>x.toLowerCase().replace(/\[[^\]]*\]\([^)]*\)/g,'').replace(/\([^)]*\)/g,'').replace(/[^a-z0-9]+/g,' ').trim(),q=n(process.argv[1]||''),a=t.indexOf('## Model pricing'),b=t.indexOf('\n## ',a+5),ls=a<0?[]:t.slice(a,b<0?t.length:b).split('\n'),h=ls.find(l=>l.startsWith('| Model')),hits=q.length?ls.filter(l=>l.startsWith('| ')&&l.startsWith('| Model')===false&&l.startsWith('| :')===false&&n(l.split('|')[1]||'')===q):[];if(hits.length===0){process.exitCode=1;return console.log('NOT_FOUND')}console.log([h,...hits,...ls.filter(l=>l.startsWith('*<sup>'))].join('\n'))})" claude-sonnet-5-5

# 4) OpenRouter 精确速查（pricing 与 overrides 仅输出已换算 USD/百万的四列及显式条件字段，未命中仅列候选 ID）
node -e "fetch('https://openrouter.ai/api/v1/models',{headers:{Accept:'application/json'},signal:AbortSignal.timeout(15000)}).then(r=>r.ok&&(r.headers.get('content-type')||'').includes('json')?r.json():Promise.reject('HTTP '+r.status+' '+r.headers.get('content-type'))).then(({data})=>{const q=(process.argv[1]||'').trim().toLowerCase(),ks=['prompt','input_cache_read','input_cache_write','completion'],cs=['min_prompt_tokens','utc_start','utc_end','utc_days'],ok=v=>String(v??'').trim().length>0&&Number.isFinite(Number(v)),c=v=>Number(v)<0?Number(v):+(Number(v)*1e6).toFixed(6),ms=q.length?data.filter(x=>x.id.toLowerCase()===q):[];if(ms.length===0){const n=s=>s.toLowerCase().replace(/[^a-z0-9]+/g,'');process.exitCode=1;return console.log(JSON.stringify({exact:false,candidates:q.length?data.filter(x=>x.id.toLowerCase().includes(q)||n(x.id).includes(n(q))).map(x=>x.id).slice(0,12):[]},null,2))}if(ms.length>1){process.exitCode=1;return console.log('AMBIGUOUS')}const m=ms[0],usdPer1M=Object.fromEntries(ks.filter(k=>m.pricing&&ok(m.pricing[k])).map(k=>[k,c(m.pricing[k])]));if(Object.keys(usdPer1M).length===0){process.exitCode=1;return console.log('NO_PRICING')}const ov=m.pricing&&m.pricing.overrides?m.pricing.overrides.map(o=>Object.fromEntries(Object.entries(o).filter(([k,v])=>cs.includes(k)||(ks.includes(k)&&ok(v))).map(([k,v])=>[k,ks.includes(k)?c(v):v]))):undefined;console.log(JSON.stringify({id:m.id,usdPer1M,overridesUsdPer1M:ov,expirationDate:m.expiration_date??null},null,2))})" google/gemini-helium
```

3. **旧型号与计价口径复核**：已下架的型号按快照 ID、发布日期与停服日查同期厂商公告、官方 PDF 或原厂页面存档。确认厂商渠道、币种、每百万文本 Token、短期缓存写入时长、读写折扣、常规调价日、门槛是否含缓存及越界后整笔还是分段计费。官方未列时区的按日变更用 UTC，临界请求另核。临时优惠、地区价和套餐另列。搜索摘要、转述、面板缓存和继任型号仅作线索。证据不足，或计价方式无法用现有列表示，保持未定价。
4. **更新替代表并沿用原参数重跑**（禁止查价后手算美元）：单次查账复制完整 `scripts/prices.json` 到私有目录作 `verified.json`，更新 `revision / sources`，只加已核别名和已核单价（维护技能本身且获授权时再直接更新 `scripts/prices.json` 并跑测）。按 `since` 升序排，首条省略生效日会向前覆盖。按需填 `above / long`。无可靠读写价填 `null`，仅实际使用该列时阻断。已知门槛但缺高档费率填 `long: null`。**复制原核算命令并保留全部范围、时间、`--turn`、`--cold-threshold`、`--reference` 与倍率参数**，仅追加或替换 `--prices verified.json`、将 `--output` 改为新的私有文件路径重跑，禁止查到单价后改用 Python 或口算另算总价；对比请求数、Raw、缺价数及跨档边界，换表后重新核准预算绑定。

## 登录与实付

| 路径 | 如何报告 |
| --- | --- |
| ChatGPT 登录 Codex | [Enterprise 费率卡](https://help.openai.com/en/articles/20001415-chatgpt-rate-card-for-enterprise-usd-pricing) 明示经 ChatGPT 登录的 Codex 全模型免长上下文倍率，含超过 272k 的请求，该卡也说明 Codex 不收缓存写费。Enterprise 此路径按所选模型标准费率。`baseUsd` 用于平价比较，避免把 API 阶梯写成登录实扣 |
| 套餐内额度 | [订阅说明](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex) 明列 GPT-6.1 Sol 套餐内免加价，购买的 Credits 和 API 等按各自价目。Plus、Business 等实际扣额只用对应套餐证据，Enterprise 说明与本地面板均不足以推出逐笔扣额公式。免倍率仍消耗额度，压缩产生 Token，是否计入套餐需单独凭证 |
| 自带 API Key 或假设按 API 购买 | 按 [API 价格](https://developers.openai.com/api/docs/pricing) 和 [Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)、[Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)、[上一版 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol) 对应价表逐请求计算。按价表中各型号实际 `above / long` 取值。旧型号的阶梯等效也按请求比较，不能还原整段会话的计费策略 |

仅调大窗口上限不会改变相同请求的计算。实际携带更多历史、缓存失效和更多轮次会增加消耗。窗口、压缩阈值、上下文占用、内部预算估计和单次计费输入是不同量。假设单笔 300,000 输入含 280,000 缓存读，另有 1,000 输出，无缓存写。按 8/0.40/40 平价为 `$0.312`，跨档 API 为 `$0.604`。

配额证据优先查原生 `event_msg` 的 `payload.type=token_count` 和 `payload.rate_limits` 下的 `plan_type,primary,secondary,credits,rate_limit_reached_type`。本地采样的 `short_remaining,weekly_remaining` 仅辅助定位。同账号、工作空间、模型、速度、推理档、周期且没有并发干扰才比较前后读数。换号、重置、其他任务和四舍五入会影响百分比。按[公开 Credits 费率](https://learn.chatgpt.com/docs/pricing)折算需注明版本和适用条件，不能从美元反推。不要导出身份、凭据或完整输入。

## 效率与范围

同项目分别保留执行、监督、已登记子代理、侧问、外部评审和事后复盘，按事实归属形成互斥主账。并行资源消耗可加，墙钟、同步工具和同时活跃时间各取时间区间并集。扣除同步工具后的时间还含排队、网络、调度和异步等待。看每个已证验收项的总成本、首次有效证据时间、重复失败和等待尾部。累计费用可复算，可避免成本须给出替代流程、仍需支付的验证和不确定区间。不要把整轮支出、等待时长或高命中率直接标成浪费。
