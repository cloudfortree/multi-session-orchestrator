# 通用与本地计量

从技能根目录运行，Node.js 24+，只用内置模块。`scripts/audit-cost.mjs` 默认离线运行；仅在显式传 `--fetch-missing` 或主动运行 `scripts/lookup-price.mjs` 时按脱敏模型名联网查价。清单和结果放在技能之外的私有目录。`--output` 仅新建文件。

## 项目候选

没有清单且待查本机 Antigravity / Codex 项目时先列索引。按名称匹配完整项目名，也可指定某一端的完整项目 ID。按工作区匹配规范化后的绝对路径或 file URI。同名项目分列，工作区别名、子目录和搬迁前的路径另查。

```powershell
node scripts/audit-cost.mjs --list-projects
node scripts/audit-cost.mjs --project "$project" --output candidates.json
node scripts/audit-cost.mjs --workspace "$workspace" --output workspace.json
```

1. 按 `source / kind / projectId / via` 核 `counts` 和 `candidates`。AG 从摘要和搜索索引关联项目名，Codex 从项目和线程索引关联名称与根路径。区分项目成员、工作区命中、同路径旁支和递归后代。检查 `parents`、归档、仅关系索引、跨项目和多根提示。索引可能过时或缺项。标题只显示首行前 100 字符，可能来自首条输入，按私有数据处理。
2. 人工或总控按标题、任务原件、派单与回执核归属。AG 的 `first / last` 是日志开头记录时间和索引修改时间，Codex 是线程创建和更新时间，缺项留空。这些时间只供定位。尤其要剔除误挂对话及其无关子树，另查未登记的对等方。
3. 将确认的 `source`（`<kind>:<id>` 形式）写入独立 `scope.json`，逐项确认后代时省略 `children`。预览没有金额，不能直接作清单或门禁报告。预览与核算参数互斥。

## 一键出数

范围核准后直跑 `scripts/audit-cost.mjs`，勿另写 Python/Shell 日志解析或算价脚本；已有清单直接执行第一条。定性阶段边界、归属核对及 `unpriced / modelConflict` 告警仅定向回查原件，取得时间或 Turn 后用 `--from / --to`（带时区左闭右开）、`--turns` 或[分组清单](cost.md#审查独立核算)（`groups`，与外层过滤互斥）核算，冷启动用 `--cold-threshold`，局部补价用 `--extra-prices` 或 `--rate`，替换全表用 `--prices`。以下文件名、时间和 ID 均为示意。

```powershell
node scripts/audit-cost.mjs --manifest scope.json --pretty
node scripts/audit-cost.mjs --source "ag:$parent" --children --discover --output coverage.json
node scripts/audit-cost.mjs --source "codex:$thread" --turns "$turn1,$turn2" --pretty
node scripts/audit-cost.mjs --records usage.jsonl --format openai --pretty
node scripts/audit-cost.mjs --records claude-session.jsonl --format anthropic --access-mode api --pretty
node scripts/audit-cost.mjs --records - --format gemini --rate my-model=2,0.2,null,10 --pretty
node scripts/audit-cost.mjs --source "ag:$parent,ag:$peer,codex:$thread" --from 2026-01-01T00:00:00Z --to 2026-01-02T00:00:00Z --reference 0.25 --output day.json
```

```json
{
  "sources": [
    "ag:aaaaaaaa-1111-4111-8111-111111111111",
    "codex:bbbbbbbb-2222-4222-8222-222222222222"
  ],
  "records": [
    {"path":"openai-calls.jsonl","format":"openai","kind":"openai","id":"batch-1"}
  ],
  "children": true,
  "from": "2026-01-01T00:00:00+08:00",
  "to": "2026-01-02T00:00:00+08:00"
}
```

- **统一来源选择器**：`--source` 与清单 `sources` 统一采用 `<kind>:<id>` 形式，既可选择内建本机读取器（`ag:<uuid>` 与 `codex:<uuid>`；平铺清单与命令行接受完整 UUID 或至少 8 位唯一前缀，歧义改全 ID；分组清单须完整 UUID），也可引用 `records` 中已声明的通用记录来源。`exclude` 接受 `<kind>:<id>` 完整标识数组。同一物理记录文件不可重复传入。
- **通用记录输入（`--records` / 清单 `records`）**：不限于 Antigravity 与 Codex，只要具备价表或显式开启查价，任何客户端或 API 日志都可计量。`--records` 可重复传入 `.json`、`.jsonl`、`.jsonl.zst` 或 `-`（标准输入，支持单对象、JSON 数组与 JSONL）；正式文件来源会在 `scope.recordSources` 中固化 `format` 与规范化路径 SHA-256（不含本机路径原文，仍支持滚动追加）。通过 `--format` 或清单项的 `format` 显式声明字段语义（避免混用含缓存与不含缓存的输入计数）：
  - `standard`（默认）使用互斥四元组 `uncached`、`read`（默认 0）、`write`（默认 0）、`output` 与可选 `thinking`。若同一对象显式写全四项，允许单独附带整数 `input_tokens`，其值须等于 `uncached` 或 `uncached + read + write`。该附注只用于核对。混入其他厂商计数字段、附注与四元组不符、计量字段残缺或 `model` 与 `usage.model` 冲突时告警。
  - `openai` 适配 OpenAI Responses API（含 `response` 包装及 `id / created_at / usage`）与 Chat Completions API（`prompt_tokens` / `completion_tokens` / `created` 秒级时间戳及其 `*_details`）。`input_tokens_details` 内的 `cache_write_tokens` 可由同一份 `cache_write_tokens_details` 中的 `ttl_30m_tokens` 和 `ttl_12h_tokens` 求和恢复，缺一项按零计。每份明细独立校验，写入总数与各档计数须一致。正数 12 小时写入计入用量并触发 `openai12hCacheWrite` 告警，避免按 30 分钟写价正式结算。
  - `anthropic` 适配 Anthropic Messages API 与含 `message.usage` 的客户端日志。`input_tokens` 为未缓存输入，另加 `cache_read_input_tokens` 与 `cache_creation_input_tokens`。省略写入总数时，可用 `cache_creation` 中的 `ephemeral_5m_input_tokens` 和 `ephemeral_1h_input_tokens` 求和，缺一项按 0 计。未知明细不能用于推算，提供总数时须与明细和一致。正数的 1 小时写入仍计入用量，并触发 `anthropic1hCacheWrite` 告警，避免按默认短期价正式结算。
  - `gemini` 适配 Google Gemini `generateContent`（`usageMetadata` / `usage_metadata`）与 Interactions API（`interaction.usage` / `usage`，含 `total_input_tokens`、`total_cached_tokens`、`total_cache_write_tokens`、`total_output_tokens`、`total_thought_tokens`、`total_tool_use_tokens`、`total_tokens`）。每个用量对象只用一套字段，多个副本须独立解析且计数一致。先校验 `cached + write <= prompt` 再加工具输入，合并输出与思考并校验总数。Interactions 省略输出量时须有总数可核对。
- **计数精度**　用量字段、单笔合计与累计 Token 数均须为非负安全整数。累计溢出触发 `tokenCountOverflow` 并跳过该笔，报告为部分结果。
- **响应时间与写盘时间**　若内层响应同时包含可校验的用量和生成时间，以该时间去重、筛选时间窗、选择 `since` 版本并确定 `meteredThrough`。支持 OpenAI 的 `response.created_at` 或 `response.created`、Anthropic 的 `message.created_at`、Gemini 的 `response.createTime` / `response.create_time` 与 Interactions API 的 `interaction.created` / `created_at`。外层 `timestamp / time` 可记录写盘时刻。两组分别校验，非法时间或同组冲突仍告警并拒收该行。仅有内层时间而用量全在外层时，所有时间仍须一致。`standard` 以及同 ID 副本之间仍严格核对计量时刻。
- **无时间戳快算**：快速试算单笔或多笔通用记录时，可省略记录中的 `timestamp`（价格生效日按 `--at` 或当前 UTC 时间选取）；若同时指定 `--from / --to` 或分组时间窗，缺时间戳的记录不会静默入账而触发 `missingTimestamp` 告警。只要实际入账记录中包含任意无时间戳请求，报告即置 `scope.timeless: true` 与 `meteredThrough: null`，允许快算出数但不可用于正式门禁绑定。
- **`--turns` 与时间窗**：`--turns` / 清单 `turns` 匹配任意支持 `turn / rootTurn` 字段的来源（如 `codex` 与带轮次标识的通用记录；`ag` 来源无 Turn 字段，不可单独配合 `--turns`，混合来源分组中 `ag` 仅受来源与时间窗约束）。时间统一向下截断至毫秒并按带时区的左闭右开区间筛选，命令行时间覆盖清单，来源合并去重。

**标准化返回结构（`schemaVersion: "2"`）**：

- 顶层固定提供 `schemaVersion`、`ok`、`priceRevision`、`pricing`（含 `source / provisional` 及覆写/联网明细）、`scope`、`scopeDigest`、`meteredThrough`、`usageSource`（`nativeRecords / suppliedRecords / mixedRecords`）、`billing`（含 `basis / accessMode`，有已知接入方式时附 `accessModeCounts`，混用或部分已知时附 `byAccessMode` 分列小计，以及 `paymentUsd / creditsCharged / quotaPercent`）、`reference`、`serviceTiers`、`totals`、`compactions`、`duplicates`、`byModel`、`sessions`、`coldThreshold`、`coldStarts`、`notes`、`warningCount`、`warnings`。
- 仅在实际使用时输出可选字段：`scope.stageId / scope.jobId`（绑定检查卡时）、`scope.recordSources`（含通用记录时）、`scope.options`（如开启 `--db-only` 时）、`scope.turns`、`scope.groups[]`（仅含 `name / role / sources` 及实际指定的 `from / to / turns`，不输出未使用的客户端空数组）、`ledger`、`byTurn`、`adjustment`、`diagnostics`（仅在显式开启 `--check-cockpit` 时输出 `diagnostics.cockpit`，显式开启 `--panel-comparison` 且含原生 `ag / codex` 来源时输出 `diagnostics.panelComparison`，未启用则省略整个 `diagnostics`）。
- 先读 `totals`，再看 `byModel`。长结果或指定 `--output` 时，stdout 摘要保留 `ledger.byGroup`（最多 20 组）、前 12 个模型与前 5 个会话，`details` 指向全量文件或重跑方法。完整文件中通过 `sessions[].source`（`<kind>:<id>`）核身份、`sessions[].meta` 核分段与候选，`byTurn` 查指定轮次。`compactions` 是总账子集。

需要冷启动诊断时，按实际窗口和任务选 `--cold-threshold N`（非负安全整数，例如 `150000`）。单笔未缓存输入严格大于 N 计入 `largeUncached`，其中缓存读为零的另计 `cold`，在 `coldStarts` 列 `source`、时间、步骤或文件行号及 `baseUsd / apiUsd`。报告和摘要回显 `coldThreshold`。省略参数时阈值和两项计数为 `null`，明细为空数组，表示未做诊断。阈值不影响金额、长上下文计价、范围摘要或派发。

退出 0 只证明选定范围计算完成。1 表示存在缺项或冲突，查看 `warnings`、`unpriced`、`unknownSplit`、来源与时间边界。2 表示参数、清单、价表或文件操作错误。缺价时总额为空，`pricedBaseUsd / pricedApiUsd` 仅为已定价小计。门禁只接受 `schemaVersion: "2"`、完整成功、带有效时间戳、非临时价（`provisional !== true`）且已绑定的标价报告。

输出 `$` 金额时，反引号与代码块内写裸 `$`（如 `$100`），不加反斜杠；若直接写在正文（含表格、引用与加粗）且当前宿主启用单 `$` 行内数学公式，再按宿主规则处理（如转义为 `\$`），二者不混用。

## 汇报口径

汇报算账结论时兼顾准确、去重与阅读效率，按用户当前提问深度和对话阶段动态调整，不机械照搬长段模板：

1. **按用户问题裁剪详略**（以下均为一般性示例，按同类诉求举一反三）：
   - 只问总结果或金额（例如“花了多少钱”“这步用了多少”）：直接给出核心金额与简短性质修饰（如“标价等效 / 等效”或“实扣”），省略数据来源路径、价表版本号、长串中间拆项等无关细节；
   - 要求快速计算或粗估（例如“快速算一下”“大概多少钱”）：可适当省略非关键核查步骤（如无需先跑全套候选发现、面板对照或完整复核链），直接用 `--records`、`--extra-prices`、`--rate` 或显式 `--fetch-missing` 速出结果；若使用了临时 API 参考价或显著假设，仅用一句简短点明；
   - 要求过程、对账或深入复盘（例如“详细计算过程”“逐项核对”“为什么这么贵”）：完整列出数据来源、价表版本、请求数与 Token 构成、分组/模型明细、冷启动/返工归属及换算依据。
2. **按接入方式单列选价**（脚本算两列，汇报默认只选适用的一列）：
   - 脚本底层同时计算并保留 `baseUsd`（短上下文平价）与 `apiUsd`（API 阶梯标价）两列原始字段，供核对与门禁使用；对外汇报默认只展示适用的一列，避免平价与阶梯各算一遍：
     - **已知订阅登录态 Codex**（经 ChatGPT 登录全模型免长上下文倍率），或所选模型本身无长上下文阶梯差额（`apiUsd === baseUsd`）：开销复盘、预算预估与日常汇报只报平价 `baseUsd`（需要等效 Token 时配 `baseEquivalent`），默认省略 `apiUsd` 与阶梯对照，勿将 `apiUsd` 或 `apiUsd − baseUsd` 报成登录态加价；
     - **已知 API Key 按量付费**且触发长上下文阶梯：只报阶梯 `apiUsd`（仅在分析为何偏贵或阶梯加价占比时，再补充与 `baseUsd` 的差额）；
     - **仅在以下情况并列两列**：接入方式未知或同一统计范围混用 API 与订阅且确实存在 `apiUsd > baseUsd` 差额，或用户明确要求“对比 API 阶梯 / 模拟自带 API Key / 详细计算过程”。
3. **首次与后续去重**：
   - 同一对话或项目首次报账且当前问题需要交代口径时，说清当前接入/登录方式（仅指 **API 按量** 与 **订阅登录**）以及标价等效与实扣的区别；
   - 后续在同一接入方式下再次报账时，不再每次重复整段免责套话（例如反复粘贴“均为 Standard API 参考标价等效，非订阅实扣”），只需在数字、表头或括号中用“等效”“标价等效”或“实扣”等简短修饰标明性质。
4. **跟踪接入/登录方式变化**：
   - 仅关注 **API 接入** 与 **订阅登录** 之间是否发生切换或混用，不因订阅内的账号切换或套餐档位变化反复展开解释；
   - 非 API 模式下，若同一 `codex` 来源有长上下文请求且 API 阶梯总价高于平价，`notes` 首项会提示 `codexLoginNoLongMultiplier`（提醒使用 `baseUsd / baseEquivalent` 并在非对比 API 计费时省略 `apiUsd`）。提示不推断登录方式，也不参与 `scopeDigest`，整份报告的 `reportDigest` 仍覆盖提示；
   - 一旦发生 API 与订阅之间的切换，或同一统计范围内同时包含 API 实付与订阅登录，须显式说明该变化并分列口径，不得把等效标价与 API 实付混成单一实扣。可在命令行或清单显式传入 `--access-mode api | subscription | mixed`（或记录级 `accessMode`）让报告的 `billing.accessMode` 如实反映，未提供时保持 `unknown`，绝不凭套餐名反猜。

## 审查独立核算

分清用户是在问“做过的审查花了多少”“请再做一次审查”还是“订阅实际扣了多少”。第一种只读已经发生的计量。第二种先给新增工作立单，第三种需要能归属本次任务的扣账证据。不得为查数重发原工单、唤醒线程、触发切号或补跑测试。

1. 固定父任务、阶段、证据版本和截止时刻。按原始派单、`task_started`、`task_complete / turn_aborted`、原始用户输入和回执核对边界。把直接工程、同期方法评审、事故后复盘、补充审查、专属协调分别列行。审核过程中另做的实现与返修回工程账。已在直接成本中的例行调度不再计为审查协调。
2. 从全部分段找出真实 Turn 列表。提交、限额等待、换号恢复、分叉和补充可能产生新 ID。核桥接 `mcp.quota_wait_entered`、`mcp.quota_resumed_via_prompt` 和完成事件，回原生请求去重。保留失败及中断前已发生用量。共享历史、阶段间复用和同笔压缩只计一次。按任务关联跨会话继承预算。
3. 独立核算发单、补料、恢复、收件与归档的总控请求。总控同时管多件事时按真实输入和工具事件分出可归属窗口，不能把审查存活期间的全部活动都算进去。若一笔混合任务无法拆开，单列未归属并说明，不按字数或时间硬分摊。
4. 报告内的历史截止值保持原样。报告自身最后一次输出、后续补算和协调需等原始记录落盘后由程序补结。显示该批新增和同一截止下的累计。用本地程序复算不会消耗新的模型额度，已经发生的模型审查仍记入父任务。

仅查一个审查线程时用 `--source "codex:$thread"` 配合 `--turns` 列真实轮次。跨角色或跨客户端用下面的 `groups` 清单搭配 `node scripts/audit-cost.mjs --manifest review.json --pretty`（需要查 Cockpit 同步滞后时再加 `--check-cockpit`）一次出数。示例的名称、时段与完整 ID 均为示意。

```json
{
  "records": [
    {"path":"claude-review.jsonl","format":"anthropic","kind":"anthropic","id":"rev-1"}
  ],
  "groups": [
    {"name":"开发","role":"work","sources":["ag:aaaaaaaa-1111-4111-8111-111111111111"],"from":"2026-01-01T00:00:00Z","to":"2026-01-01T02:00:00Z"},
    {"name":"独立审查与续跑","role":"review","sources":["codex:bbbbbbbb-2222-4222-8222-222222222222"],"turns":["cccccccc-3333-4333-8333-333333333333","dddddddd-4444-4444-8444-444444444444"]},
    {"name":"外部复核","role":"review","sources":["anthropic:rev-1"],"from":"2026-01-01T02:00:00Z","to":"2026-01-01T02:20:00Z"},
    {"name":"审查协调","role":"coordination","sources":["ag:aaaaaaaa-1111-4111-8111-111111111111"],"from":"2026-01-01T02:00:00Z","to":"2026-01-01T02:30:00Z"}
  ]
}
```

- 先另跑发现命令并核对台账，显式列入适用的子代理、对等方、侧问、未登记线程或外部记录文件。分组清单中的 `ag / codex` 来源须使用完整 UUID，分组独占选择范围，不与外层过滤、发现、自动扩展或无日志库历史合并。分组名唯一。`review / coordination` 用明确起止，支持 Turn 的来源也可只列 `turns`。同一请求匹配多组会拒绝出总数。空组或指定 Turn 缺失返回部分结果，查明缺口再结算。
- `ledger.byGroup` 看每项普通请求、压缩、输入构成、合并输出、峰值输入以及 `baseUsd / apiUsd` 两列原始标价（对外汇报仍按[汇报口径](cost.md#汇报口径)单列选用），`byRole.review` 是审查本身，`reviewWithCoordination` 是审查加专属协调。`totals` 已包含所选各项。按实际请求加总后再舍入，禁止把小计、对照列或整线程再次加回。按 Turn 筛选时完整报告的 `byTurn` 列真实分段与限额信号。`sessions[].meta` 中镜像、快照和文件计数用来核源，可能包含筛选窗口外的记录。
- 计量来源由 `usageSource`（`nativeRecords / suppliedRecords / mixedRecords`）标识。脚本按模型逐笔计算 `baseUsd` 与 `apiUsd` 两列标价字段，对外汇报按接入方式择一呈现。登账号、套餐周期、窗口重置、并行任务和速度档另核。`rateSignals` 只报原始快照数、套餐标签、限额事件和重置时间戳跨度，秒级抖动不证明切号。桥接标记说明等待或恢复。快照既非逐笔扣额也非请求计数，首个快照可能已经晚于首次请求。脚本不推定现金、Credits 或百分比，`billing.paymentUsd / billing.creditsCharged / billing.quotaPercent` 均留空。

## Cockpit 同步滞后

**用量索引、配额采样和价表分别更新。** Cockpit-Tools 用增量扫描、文件指纹和断点生成看板。最近一次同步可被复用，日志仍在追加、父分支或元数据未就绪时文件也可能延后处理。另一种差额来自计量定义，例如部分版本基于 `token_count`，会漏掉仅有独立请求记录的压缩。两类差额可同时存在。更新价表、刷新配额或看到同步无报错，都不能证明目标会话已收齐。

默认不读 Cockpit（报告中也不输出 `diagnostics.cockpit`）。仅在传 `--check-cockpit` 或 `--cockpit-dir DIR` 时从 `~/.cockpit_tools`（或指定目录）取辅助时间戳并写入 `diagnostics.cockpit`。所有费用和 Token 都从原始记录重建，价表单独注明来源、版本和适用日。面板截图、缓存聚合、旧报告、桥接镜像、套餐余量均无权替代、补齐、截断或覆盖原始用量。

| 检查 | 看哪个时间或进度 | 怎么判断 |
| --- | --- | --- |
| Codex 用量库 | `codex_session_usage.sqlite` 的 `session_usage_meta.last_synced_at / last_deferred_files / last_error_count`，`session_usage_events` 全局及目标 `session_id` 的 `MAX(timestamp)`，均按 Unix 秒解释时间 | 分别对比最后同步、全局最新事件、目标会话最后事件与最后一笔原生请求。全局新也可能单线程旧。必要时按 `session_log_sync.file_path` 对照 `last_size / last_line_offset` 和实际分段。延后数只说明队列状态，无法单独认定某条缺失原因 |
| Antigravity 扫描缓存 | `antigravity_token_usage/scan-cache-v*.json` 的文件修改时间、`entries[id].fp` 和 v4 的 `t[][0]` 毫秒时间 | 文件时间只表示写盘。核目标是否有条目、是否只有早期记录，分别比对实际步骤、独立压缩及分支新增。多份缓存脚本只探最新一份，保留提示 |
| 配额库 | `codex-quota-history-v1.sqlite` 的 `quota_samples.observed_at` 为毫秒。脚本只看全局末次采样时间 | 证明曾采样，不能定位本次审查。套餐读数间有其他任务、切换或重置时，报告实际扣量未知。当前限额决策另依授权的实时核验 |
| 价表与模型 | `codex-model-prices.cache.json` 的 `revision,models[].id/standard`，扫描缓存的 `dynamicEnumMap` | 核费率历史和别名。价格存在不表示请求入账，缺少可靠单价保留未定价 |

启用检查时 `diagnostics.cockpit.usedForTotals=false` 始终成立。`global` 显示各自时点，`counts` 汇总，完整报告看 `checks`。`behind` 表示目标末笔落后，`missing` 表示没有可用目标条目，`unavailable` 表示辅助源不可用，`noTailGap` 只表示按秒看末尾未落后，仍可能中间有洞。`noNativeUsage` 表示所选范围无独立原始记录，需区分纯继承和缺源。滞后提示独立于 `ok`，不改变原账，也不要求等待同步。原始缺失、截断、冲突或未定价时认定未闭合，不得把缺失当零。

## 关联与查漏

| 入口 | 查什么 | 处理 |
| --- | --- | --- |
| `--brain` 默认 `ANTIGRAVITY_BRAIN_DIR` 或 `~/.gemini/antigravity/brain` | `<id>/.system_generated/logs/transcript.jsonl` 和 `transcript_full.jsonl` | 两份镜像取并集，同会话按步骤与时间匹配，对照 Token 组成。逐行看计量字段而非只筛 `PLANNER_RESPONSE`，含 `CHECKPOINT`。同一步号跨时间重用保留，同行冲突告警 |
| brain 上一级的 `conversations/<id>.db` | `steps.idx, step_type, metadata`，包括非活跃历史状态 | SQLite 只读，元数据 Protobuf 字段 1 为时间、9 为用量、11 为备用枚举。用量 1 模型、2 未缓存、3 合并输出、4 写、5 读、7 消息 ID、9 思考、10 可见输出。优先消息 ID 去重，以步骤、秒和用量向量找回撤销后仅存于其他副本的拆分。日志有而 DB 没有仍计入 |
| 同级 `conversation_summaries.db` | `conversation_summaries.parent_conversation_id` 与 `conversation_parents.parent_id` | `--children` 联合递归找子代理和关联分支。侧问 DB 常继承主历史，只计新增。无独立日志的分支可与母会话同选，副本用来对账。单选无日志库时未归属记录告警，只有明确要合计库内历史才用 `--db-only` |
| 对等派单和外部协作 | `send_message.Recipient`、创建会话与桥接派单回执、私有台账、会话内直接用户输入 | `--discover` 仅投影可识别的工具目标与相邻回执到 `sessions[].meta.candidates`。比对真实任务、阶段、回调和写集后把漏登来源加到清单。历史引用、抄送、共享项目或 cwd 相同都不足以自动归账 |
| `--home` 默认 `CODEX_HOME` 或 `~/.codex` | `sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]`、`archived_sessions`、`state_*.sqlite` 的 `threads.id/rollout_path` 和 `thread_spawn_edges` | 跨日期枚举文件，首个 UUID 是线程，附加 UUID 可能是续写分段。与索引并集，缺登记也计。`--children` 沿 spawn 边找子线程，fork 只标祖先，继承历史不叠加。`threads.tokens_used`、末次累计值与最新模型都不能回填整段 |
| `--mcp DIR` 指向桥接日志根，按选定线程查 | `<threadId>/<turnId>.jsonl` 的 `data.method=thread/tokenUsage/updated`、`data.params.threadId/turnId/tokenUsage.last/total` | 仅交叉查 Turn，`sessions[].meta.mcpFiles / mcpEvents` 区分没有镜像与重复快照，`unlinkedTurns` 追缺失 rollout。`state.json`、事件回放与归档答复不累加 |
| `--records FILE` 或清单 `records` | 通用 JSON / JSONL / `.jsonl.zst` / stdin | 按显式 `--format`（`standard / openai / anthropic / gemini`）解析，优先 `requestId / response_id / message.id / id` 去重，同行或同 ID 冲突告警 |

需要查漏或对账时再加 `--discover / --check-cockpit / --mcp`。冷盘上 AG 分支数据库和目标线程的桥接日志可能最慢。两份 transcript 都参与校验，不能因文件长度或行数相同而跳过其一。

Codex 优先 `token_usage_record.payload.usage` 与该笔 `model`，旧记录回退本轮 `turn_context.model`。轮首压缩可能先于上下文落盘，仅当同线程、同 Turn 后续或其他分段中的上下文只有一个归一化型号时补齐，记录 `turnModelRecovered`。用 `response_id` 跨文件去重，核对 `thread_id`。同响应的原始时间冲突先告警再按窗口选取，避免跨截止点重复收费。同请求的 `turn_token_usage / thread_token_usage` 不再计。`compacted.compaction_response_id` 关联压缩，缺原件才取匹配的 `latest_token_usage_record`。压缩后的上下文大小、保留历史、工具数和用户 Turn 数均非新请求。中断、撤销、回滚、失败不抹除已经发生的计量。

旧日志用 `event_msg.payload.type=token_count` 下 `info.last_token_usage`，按累计各项与本次用量向量排除跨 Turn 重放，跳过空快照。缺 last 时仅在同文件存在相邻单调基线才取差额。纯旧格式列为降级估计。混合日志或 fork 的孤立快照列入告警，优先回查原始请求，避免把继承量作为新增。无可核用量时不按文本字数估算。数据库缺 WAL 配套文件、未知 schema、坏行、快照冲突或活动文件不稳定时保留缺口，静止后重跑。`gen_metadata.data` 和 RPC 记录可用于补查稀有缺失，脚本未将其当作独立计量源。

## 统一换算

令 U、R、W、O 分别为未缓存普通输入、缓存读取、缓存写入和含推理的输出。四项互斥。T 是 O 内的思考或推理，V 是其余输出。对齐后逐笔算，再汇总。

- **Antigravity 与 Anthropic** 的 `input_tokens` 单独给 U，另外加缓存读和缓存写。AG 本地日志 `output_tokens` 是合计，DB 有分项用 V+T，缺分项时保留 O，`unknownSplit` 计笔数，`knownThinking` 给已知小计，T 与 V 总计为 `null`。Anthropic Messages API 的 `output_tokens` 不拆思考量，T 与 V 保持 `null`。
- **Codex 与 OpenAI API** 的 `input_tokens` / `prompt_tokens` 是总输入 I，含缓存读（`cached_input_tokens` / `*_details.cached_tokens`），按当前记录结构将非重叠 `cache_write_input_tokens` 也从普通输入中分出，`U = I − R − W`。`output_tokens` / `completion_tokens` 已含推理输出。用 `total_tokens = I + O` 核对。
- **Google Gemini API** 的 `generateContent`（`promptTokenCount`）与 Interactions API（`total_input_tokens`）输入均含缓存读（`cachedContentTokenCount` / `total_cached_tokens`），另含可选工具输入（`toolUsePromptTokenCount` / `total_tool_use_tokens`），故 `U = prompt + toolUse − R − W`；输出与思考分开给出（`candidatesTokenCount / total_output_tokens` 与 `thoughtsTokenCount / total_thought_tokens`），合并输出 `O = candidates + thoughts`，并以 `totalTokenCount / total_tokens` 校核。
- `raw = U + R + W + O`，`V = O − T`。缓存读命中率用 `R / (U + R + W)`。已知缓存仍有读取成本，观察长会话要同时看每轮负担、调用次数、冷启动和延迟。
- `scripts/prices.json`（及可选 `--extra-prices` / `--rate`）按模型、别名与 `since` 的 UTC 生效点取价，四列顺序为 U/R/W/O，单位 USD/百万，支持至多 24 位无损十进制单价（超精度或数值下溢直接拒绝）。`baseUsd = Σ(U·pU + R·pR + W·pW + O·pO) / 10⁶`。`apiUsd` 按每笔 I 与该模型 `above` 比较，严格大于才整笔换成 `long` 四价，含缓存。无阶梯沿用标准价。报告 JSON 同时保留 10 位展示金额 `baseUsd / apiUsd` 与无损精确十进制字符串 `baseUsdExact / apiUsdExact`（门禁按精确值比较；对外汇报仍按[汇报口径](cost.md#汇报口径)默认单列展示）。`longMultiplier = apiUsd / baseUsd`，混合会话不能整段乘倍数。
- 价表按 Standard 文本 Token 参考价，不含工具、税、地区、批处理、加速、额外服务等。写入按短期参考价模拟（OpenAI 30 分钟、Claude 5 分钟、Gemini 4 按生效日），实际 TTL 不同用 `--prices` 或 `--extra-prices` 载入对应价表。版本和历史日期须匹配，未知模型仅列已定价小计，整账美元及等效量置空。枚举映射需由同版带名请求复核，工具档位名不能当作计价型号。
- 等效 Token 用混合单价 B 表示同额购买力。比较不同任务时可用相同的 `--reference B` 固定口径。省略时，报告按 Hydrogen 参考单价（U/R/W/O 为 1.5/0.075/0/7.5）折算可识别的 Gemini 样本，排除旧面板需回退的枚举。样本至少 500,000 Raw 且有正参考价值时按观测占比加权，否则用参考配比（9% 普通输入、90% 读、1% 输出）得 B=0.2775。实际值与来源见 `reference.usdPerMillion / basis`。该折算仅供比较，独立于标价、预算、实付和范围摘要。
- `baseEquivalent` 和 `apiEquivalent` 各为对应美元 ×10⁶/B，四舍五入到 Token。`effectiveMultiplier = apiUsd × 10⁶ / (B × raw)`，分母为零时留空。等效量不代表模型计算量、套餐比例或账单。
- 仅在显式传 `--panel-comparison` 且包含原生 `ag / codex` 来源时，报告在 `diagnostics.panelComparison` 用原始记录模拟旧版会话面板公式，不读取面板显示金额（按会话、分钟和模型汇总 AG 套 `legacyEnumRates` 并在精确 BigInt 上逐组保留四位，Codex 取非压缩请求标准平价，另附独立的 `legacyEnumDigest`，不改变正式 `scope.priceDigest`）；默认关闭不输出。完整账以 `totals` 为准。压缩和冷启动可能重叠，不把诊断子集加回。

## 指定倍率

脚本默认只按标准平价与 API 阶梯标价字段计算（汇报按接入方式单列选用）。价表中的 `referencePromotions` 只作历史查证，不自动启用。只有用户明确给了模型折扣、速度倍率或同等假设才并列试算，示例数字不代表厂商政策。

```powershell
node scripts/audit-cost.mjs --manifest scope.json --model-factor gpt-6.3-astra=1/3 --tier-factor fast=1.5
```

也可在普通或分组清单顶层加入 `"modelFactors":{"gpt-6.3-astra":"1/3"}` 或 `"tierFactors":{"priority":1.5}`。参数可重复，同一归一化键只指定一次。按请求将模型倍率和档位倍率相乘，未命中的已知标签取 1。`adjustment` 回显假设、各项命中数、去重命中数 `matched`，以及分别对应两列标价的 `adjustedUsd / adjustedApiUsd`。零命中要说明。该试算不改变标价、预算或实付字段。

`serviceTiers` 仅统计请求级 `service_tier`、`serviceTier`、`speed_mode`、`speed` 或 `usage.service_tier`。只按记录标签匹配，`fast` 与 `priority` 分别指定。线程配置 `thread_settings_applied` 只计入来源提示 `tierSettings`，推理档、耗时或套餐不能证明实际速度。指定档位倍率且有请求缺档时，`missingServiceTier` 报缺失笔数，调整额为空并返回 1。可单独复算标价或仅套已明确的模型倍率。

## 查证费率

**先查内置价表，缺价再按需联网。** 当前内置 `scripts/prices.json`（版本 `2026-12-28-standard-r1`，共 113 个定价模型与 133 个别名）已优先覆盖 **OpenAI、Anthropic、Google Gemini** 三家主流与历史型号：

| 厂商 | 内置覆盖范围（`2026-12-28-standard-r1`） | 本机速查命令 |
| --- | --- | --- |
| OpenAI（64 项） | `gpt-6.3 / 6.2 / 6.1 / 6`（含 `astra / sol / terra / luna / cyber`）、`gpt-5.6`–`5`（含 `-codex / -mini / -nano / -pro / -chat-latest / -cyber`）、`gpt-4.5 / 4.1 / 4o / 4 / 3.5`、`o1 / o3 / o4-mini`（含 `-pro / -deep-research`）、`codex-mini-latest`、`computer-use-preview`、`chat-latest` | `node scripts/audit-cost.mjs --list-prices --vendor openai` |
| Anthropic（29 项） | `claude-opus / sonnet / haiku` 5.6、5.5、5、4.8–4、3.7、3.5、3 及 `claude-fable / mythos` 5–5.2（含快照、点号与思考档别名） | `node scripts/audit-cost.mjs --list-prices --vendor anthropic` |
| Google Gemini（20 项） | `gemini-4`（`neon / hydrogen / carbon / argon`）、`gemini-helium`、`gemini-3.8 / 3.7 / 3.6 / 3.5 / 3.1 / 3`、`gemini-2.5`、`gemini-2.0`（含思考档与枚举别名） | `node scripts/audit-cost.mjs --list-prices --vendor gemini` |

**不要通读整份 `scripts/prices.json`。** 用 `--list-prices` 可离线查看当前加载的完整模型列表。当前主流原厂模型目录接口（如 OpenAI `/v1/models`、Anthropic `/v1/models`、Gemini `/v1beta/models`）不返回美元单价。只有目标型号不在内置表或指定价表中时，才按需下载免费公开 JSON 目录与官方 `.md` 文档。脚本在本地匹配型号，查询不附带会话 ID、路径、提示词或内部路由标签。

1. **快速计算（允许临时参考价）**：若用户只需快速估算，可在 `audit-cost.mjs` 显式追加 `--fetch-missing`（默认关闭）。脚本仅对未登记的新模型调用免费公开 JSON API（OpenRouter，兜底 `models.dev`）取参考价并直接算出金额，同时将报告标记为 `pricing.provisional: true` 与 `billing.basis: "provisionalApiReference"`。临时参考价可满足快算，但**不可用于正式对账或 `gate.mjs` 预算门禁**（门禁会拒绝 `provisional: true`）。
2. **正式补价（双轨直拉 + 官方 `.md` 定稿）**：运行 `scripts/lookup-price.mjs` 一步拉取目标型号的官方 `.md` 定价表与免费公开 API 结构化数据，核对表头、长上下文门槛（`above / long`）、短期缓存写费（`W`）和生效日（`since`）：

```powershell
# 1) 双轨直查（官方 .md + OpenRouter 免费 JSON API）
node scripts/lookup-price.mjs gemini-helium --pretty
node scripts/lookup-price.mjs gpt-6.3-astra --vendor openai --pretty
node scripts/lookup-price.mjs claude-sonnet-5-5 --vendor anthropic --api both --pretty

# 2) 生成局部覆写价表草稿（自带 provisional:true，对照官方 .md 核准后删去 provisional 字段）
node scripts/lookup-price.mjs my-new-model --api both --emit-overlay overlay.json --pretty
```

| 轨道与来源 | `scripts/lookup-price.mjs` 内置自动直拉端点 | 适用范围与字段说明 |
| --- | --- | --- |
| 官方 · OpenAI | [pricing.md](https://developers.openai.com/api/docs/pricing.md) | `Standard pricing data` 表的文本输入、输出列与 272k 长上下文 `Long` 规则 |
| 官方 · Google Gemini | [pricing.md](https://aistudio.google.com/docs/pricing.md) | Standard 下各张表分别校验 Paid Tier 列，保留分类小标题及各子表原文 |
| 官方 · Anthropic Claude | [pricing.md](https://platform.claude.com/docs/en/about-claude/pricing.md) | `Model pricing` 表的文本输入、输出列及脚注 |
| 免费 API · OpenRouter（首选） | [openrouter.ai/api/v1/models](https://openrouter.ai/api/v1/models) | 免鉴权 JSON，单价为 **USD/单 Token**。脚本换算为 USD/百万，拒绝非法或动态基础价，缺缓存列保持 `null` |
| 免费 API · `models.dev`（备选） | [models.dev/api.json](https://models.dev/api.json) | 跨厂商结构化兜底（**USD/百万 Token**，须回官方定稿） |

官方表格只提供核价摘录。OpenAI 和 Anthropic 表中即使有音频、图像等专用列，也须能唯一定位普通或文本输入、输出价格。OpenAI 的 Standard 分组价须在同表同类别内配对短、长上下文行，长档双横线保留为缺价。Anthropic 的多档区间须来自同表且互不重叠。Google 每个付费区段都需有自己的价格证据，整行跨列的分类文字可保留，跨越付费列的合并价格仍拒收。

`models.dev` 优先读取 `cost.tiers` 的上下文门槛，仅在缺少该字段或数组为空时回退到 `context_over_200k`。单档长上下文使用该档明示的费率，缺失的缓存列保留为 `null`。多档或带未知条件时，仅保留可核对的最低门槛，超过该门槛的请求保持未定价。未知阶梯类型、非法门槛或基础输出与推理单价不同的阶梯规则拒收。

OpenRouter 覆写含无法计算的条件时，若有明确门槛，超过最低门槛的请求保持未定价（`long: null`）。若新条件缺少门槛、值为非空标量或标量列表，且至少一项覆写单价有效，`--fetch-missing` 优先尝试其他目录，仍无可用规则时才采用基础价估算。此时 `pricing.fetched[型号]` 同时标记 `baseOnly: true` 和 `unsupportedOverride: true`，并在 `notes` 提醒。此类基础估价不能通过 `--emit-overlay` 导出。无门槛时段价、畸形门槛或非法单价不能触发该估算。所有联网补价仍为临时价。

人工补查历史调价、缓存写生效日、退役型号或交叉核对时，另可查阅：
- OpenAI：[deprecations.md](https://developers.openai.com/api/docs/deprecations.md) / [changelog.md](https://developers.openai.com/api/docs/changelog.md) / `https://developers.openai.com/api/docs/models/<id>.md`
- Google Gemini：[caching.md](https://aistudio.google.com/docs/caching.md) / [deprecations.md](https://aistudio.google.com/docs/deprecations.md) / [changelog.md](https://aistudio.google.com/docs/changelog.md) / `https://aistudio.google.com/docs/models/<id>.md` / [Google Cloud Model Garden](https://cloud.google.com/model-garden/pricing)
- Anthropic：[model-deprecations.md](https://platform.claude.com/docs/en/about-claude/model-deprecations.md) / [历史官方 PDF](https://www-cdn.anthropic.com/files/4zrzovbb/website/3684c2faafb97418665782cea0001f439f74b1d2.pdf)
- Antigravity 平台档位目录：[models.md](https://antigravity.google/docs/models.md) / [business/models.md](https://antigravity.google/docs/business/models.md)（不含美元标价）
- 第三方参考目录：[LiteLLM](https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json)（USD/单 Token，仅作线索）

3. **旧型号与异常告警复核**：先看 `totals.unpriced`、`warnings`（`unpriced:`、`modelConflict:`）与 `notes`（`unmappedEnum:`）。长报告摘要未列全时按 `details` 打开完整报告。已下架型号按快照 ID、发布日与停服日查同期官方公告、PDF 或存档；`unmappedEnum` 仅在同笔含明确名称时按名称查价，内部路由名不套用相邻型号单价。证据不足或无法用四列表示时保持未定价。
4. **局部补价或整表重跑**（禁止查价后手算美元）：已核准官方单价后，无需复制整份 `prices.json`——优先写一份仅含新增型号/别名的轻量覆写文件通过 `--extra-prices verified-overlay.json` 加载（注意：对同名型号，`--extra-prices` 会整体替换其版本数组，给已有历史调价的模型新增 `since` 时须保留旧版本项；`--rate MODEL=U,R,W,O[@ABOVE:LU,LR,LW,LO]` 适合单次快算且对该模型全部时间生效）。仅在需要替换整表或维护技能内置 `scripts/prices.json` 时编辑全表。按 `since` 升序排，无可靠读写价填 `null`，已知门槛缺高档费率填 `long: null`。**沿用原核算命令并保留全部范围、时间、`--turns`、`--cold-threshold`、`--reference` 与倍率参数**，仅追加 `--extra-prices` / `--prices` 并换用新的 `--output` 路径重跑；换表后重新核准预算绑定。

**整表与别名的查价边界**

- `--prices` 默认继承随包 `unpriced`，自定义列表和各层 `--extra-prices` 都只追加排除项。若独立价表与随包内部路由重名，可在确认自己的排除名单完整后，在完整 `--prices` 文件同时写入 `"inheritBundledUnpriced": false` 和 `"unpriced": ["private-route"]`（允许显式空数组）。报告在 `pricing` 中标出此选择。局部覆写不能关闭继承。排除名单只限制自动查价，显式本地费率仍有效。
- 各层覆盖完成后，`aliases` 最多解引用 16 跳。例如 `{"gateway":"openai/relay","openai/relay":"gpt-probe"}` 最终按 `gpt-probe` 的生效版本计费。每跳优先查完整规范型号，再查别名，保留厂商约束。只有原始输入能用精确拼写消解歧义。发现环或超深链按配置错误退出 2，厂商冲突或目标歧义保持未定价。
- 默认离线。显式 `--fetch-missing` 也只为最终未登记型号查价。路径上任一节点命中排除名单、数字枚举或 `unknown` 都会阻止自动查价。脚本下载所选目录并在本地匹配，目录请求不附带日志内容、文件路径、会话标识或别名链。

## 登录与实付

区分**接入/登录方式**（**API 按量付费** vs **订阅登录**），不要把订阅内的账号或套餐档位差异混为登录方式变化：

| 路径 | 如何计量与报告 |
| --- | --- |
| 订阅登录（如 ChatGPT 登录 Codex、客户端订阅额度等） | `baseUsd` / `apiUsd` 均为参考标价等效，而非订阅实扣。其中 [Enterprise 费率卡](https://help.openai.com/en/articles/20001415-chatgpt-rate-card-for-enterprise-usd-pricing) 明示经 ChatGPT 登录的 Codex 全模型免长上下文倍率（含超过 272k 请求）且不收缓存写费，汇报与比较只用 `baseUsd`（默认省略 `apiUsd`）；[订阅说明](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex) 明列套餐内额度与额外 Credits / API 分开计费。各套餐实际扣额须依对应账单或扣额凭证，不能由标价或本地面板反推 |
| API 接入（自带 API Key 或按量购买 API） | 按对应厂商官方文档的 Standard / Long 阶梯逐请求计算（`apiUsd` 为阶梯标价，仍不含批处理、地区、税费或额外工具费）。按价表中各型号实际 `above / long` 取值核对，如 OpenAI [API 价格](https://developers.openai.com/api/docs/pricing) 与各型号文档页、Anthropic / Gemini 官方 `pricing.md` |

仅调大窗口上限不会改变相同请求的计算。实际携带更多历史、缓存失效和更多轮次会增加消耗。窗口、压缩阈值、上下文占用、内部预算估计和单次计费输入是不同量。假设单笔 300,000 输入含 280,000 缓存读，另有 1,000 输出，无缓存写。按 8/0.40/40 平价为 `$0.312`，跨档 API 为 `$0.604`。

配额证据优先查原生 `event_msg` 的 `payload.type=token_count` 和 `payload.rate_limits` 下的 `plan_type,primary,secondary,credits,rate_limit_reached_type`。本地采样的 `short_remaining,weekly_remaining` 仅辅助定位。同账号、工作空间、模型、速度、推理档、周期且没有并发干扰才比较前后读数。换号、重置、其他任务和四舍五入会影响百分比。按[公开 Credits 费率](https://learn.chatgpt.com/docs/pricing)折算需注明版本和适用条件，不能从美元反推。不要导出身份、凭据或完整输入。

## 效率与范围

同项目分别保留执行、监督、已登记子代理、侧问、外部评审和事后复盘，按事实归属形成互斥主账。并行资源消耗可加，墙钟、同步工具和同时活跃时间各取时间区间并集。扣除同步工具后的时间还含排队、网络、调度和异步等待。看每个已证验收项的总成本、首次有效证据时间、重复失败和等待尾部。累计费用可复算，可避免成本须给出替代流程、仍需支付的验证和不确定区间。不要把整轮支出、等待时长或高命中率直接标成浪费。
