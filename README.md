English | [简体中文](README.zh-CN.md)

# multi-session-orchestrator

Give your primary conversation stronger supervision and scheduling capabilities, so you can run multi-agent sessions with less hands-on effort and audit real token usage and waste from local logs or generic usage records.

This repository packages a 45-line Agent Skill ([`SKILL.md`](SKILL.md)), on-demand reference notes, and zero-dependency Node.js 24+ scripts for coordinating Antigravity conversations, subagents, and Codex threads, as well as standardizing token and USD cost audits across local logs and generic OpenAI, Anthropic, and Google Gemini usage records. Rather than loading a long rulebook into every prompt, `SKILL.md` keeps only the core coordination loop and first-turn compaction recovery gate in context, pulls in specific sections from [`references/`](references/) as a task progresses, and leaves session status projection, rule checks, file consistency hashing, offline usage accounting, and opt-in price lookup to local scripts under [`scripts/`](scripts/).

## Why This Exists

When you run several agent sessions in parallel without clear coordination and sign-off rules, either you or your primary conversation easily ends up acting as a message relay between windows. Individual subtasks report that their tests passed while the combined user workflow still fails; two sessions edit overlapping files, or an earlier timed-out run finishes late and overwrites newly verified output; automatic context compaction drops earlier read-only rules or acceptance criteria, leaving a worker running multiple rounds down the wrong path. Once the work finishes and you want to see how much quota it actually took, client dashboards often lag behind active log files and lump everything into one aggregate number, making it hard to tell productive work apart from repeated retries, independent reviews, or cold starts.

The approach here is to separate contextual judgment from mechanical bookkeeping. Decisions that require understanding the task, such as splitting work without write conflicts, resolving blockers, or checking whether combined deliverables actually work on the user's path, stay with the primary conversation. Tasks that are error-prone or expensive for a model to do in context, such as reading new lines from large transcripts, enforcing retry or budget caps, verifying that deliverables did not change between review and sign-off, and summing token records across local files, are handled by local scripts.

## How the Workflow Runs

Supervision follows three stages across a task's lifecycle, plus a standalone entry point when you only want to audit historical usage:

During kickoff ([`SKILL.md#开工`](SKILL.md#开工)), the primary conversation extracts concrete acceptance criteria and veto conditions from the user's request, records active rule pointers, permissions, and stop conditions in a [private ledger](references/dispatch.md#私有台账), and chooses among five execution paths—direct handling within role boundaries, appending to an active session, resuming an idle session, opening a fresh specialist session, or splitting across specialist sessions after accounting for shared resources and integration overhead (see [execution path selection](references/context.md#执行路径选择), [cost trade-offs](references/context.md#复用与新开的成本权衡), and [role and task routing](references/dispatch.md#角色与任务路由)). The primary conversation uses an [internal 5W2H checklist and dispatch record](references/dispatch.md#任务派工单（5w2h）) only to verify and log splits internally, and sends workers task-specific [work packages](references/dispatch.md#工作包) with non-overlapping write sets instead of forwarding the 5W2H table verbatim. Work packages keep user wording intact and separate supplied context from user requirements, with a compact [disambiguation reference](references/disambiguation.md) covering frequently confused carriers, states, and metrics. Initial work packages also set the callback channel and escalation rule so workers report blockers back to the primary conversation by default instead of interrupting the user directly, except where manual login, device action, or interactive review is explicitly authorized or required.

During execution ([`SKILL.md#运行`](SKILL.md#运行)), the primary conversation keeps only decision-level context and pointers in view while filtering large outputs at source (see [primary context management](references/context.md#主对话上下文管理) and [cache and tool overhead](references/context.md#缓存与工具调用损耗)), acts on incoming evidence, and clears critical-path blockers (see [coordination and rulings](references/supervision.md#协调与裁决)). As long as an active session is moving in the right direction with ongoing value within its scope, letting it finish avoids unnecessary cold-start overhead (see [context handoffs](references/dispatch.md#上下文交接)); when a session stalls without new evidence, [minimal diagnosis](references/dispatch.md#最小诊断) narrows the variables before retrying. If the user changes requirements, provides a counterexample, or a session resumes after context compaction or restart, affected downstream conclusions are frozen, checkpoints are refreshed before handoffs or long waits (see [compaction prep and recovery](references/context.md#压缩准备与恢复)), the primary conversation re-reads `SKILL.md`, its ledger, active rules, user wording, acceptance criteria, and applicable stage references on the first turn back before taking any new action, and workers re-read the original work package and any newer rulings (see [intervention and recovery](references/supervision.md#干预与恢复) and [callbacks and inspection](references/supervision.md#回调与巡检)).

During sign-off ([`SKILL.md#放行`](SKILL.md#放行)), workers stop writing and hand over a file manifest so the batch can be sealed under [evidence freezing](references/review.md#证据冻结). Review findings are triaged by [severity and stage scope](references/review.md#缺陷分级与范围判定), fixes and re-runs are bounded by what actually became invalidated under [regression and review quotas](references/review.md#回归与评审限额), and final release is checked against the integrated user path under [result sign-off](references/review.md#结果签收).

If you are not running a multi-session task and simply want to check how many tokens and how much equivalent or API cost a project, workspace, or generic usage record file consumed, you can jump straight to [cost review](SKILL.md#成本复盘) and run the accounting scripts without waking any past sessions. Cost conclusions adapt detail level to what you asked, avoid repeating boilerplate disclaimers after the first explanation, and explicitly distinguish or split API pay-per-token vs subscription login whenever access modes change or mix (see [reporting guidance](references/cost.md#汇报口径)).

## Local Scripts and Their Boundaries

Every script under `scripts/` runs on **Node.js 24+** using built-in `node:*` modules only (`node:sqlite`, `node:zlib`, `node:crypto`, `node:util`, `node:http`). No `npm install` is needed, and copying or running these files registers no background daemon, global hook, or scheduled job.

### `scripts/gate.mjs` (`check` · `seal` · `watch`)

Validates orchestration [check cards](references/supervision.md#检查卡) offline, hashes frozen deliverable batches, and watches single-job progress snapshots. `gate.mjs` checks orchestration-side JSON declarations only: it makes no network or model calls, writes no files to disk, and never starts, interrupts, or terminates external processes. Actual command timeouts and host-level interrupts remain the responsibility of the host runtime or execution wrapper.

`check` validates proposed dispatch, retry, test suite, review, recheck, or acceptance cards against authorization flags, role boundaries, callback check deadlines (`deadline`, used for supervisor status checks while any deadline the worker must meet is stated separately in its [work package](references/dispatch.md#工作包)), optional retry narrowing (`minimalReproAt`), same-failure or stale-round caps (`maxSameFailure`, `maxStaleRounds`), rework/review quotas, and optional step or stage budget limits or bound cost reports (reaching a [budget response](references/supervision.md#预算响应) cap blocks new dispatches without interrupting an already running turn). `seal` computes a SHA-256 digest binding stage and job identity, revision, terminal receipt, acceptance text and scope (`criterion`, `scope`, `userVisible`), and sorted deliverable file names, byte lengths, and raw bytes so you can confirm nothing drifted between review and release; it checks snapshot consistency only and does not verify whether a worker has stopped writing, prove artifact provenance, or replace reviewing the actual deliverables against original requirements. `watch` polls an atomically updated `action: "monitor"` snapshot at `1..60` second intervals (default `60`) until completion, progress timeout, deadline expiry, or budget alarm (see [no-progress supervision](references/supervision.md#无进展监督)); it verifies that limits are not loosened and cumulative usage does not move backward across snapshots sampled within that single `watch` process run, while cross-process continuity and re-approvals stay in the primary conversation's [private ledger](references/dispatch.md#私有台账).

### `scripts/inspect-sessions.mjs` (`list` · `inspect`)

Projects Antigravity conversation states and incremental user inputs in read-only mode so long logs do not flood the primary conversation's context window (see [callbacks and inspection](references/supervision.md#回调与巡检)). `list` queries the local loopback `ConversationService` (`127.0.0.1`, `localhost`, and `::1` only, bypassing proxies) to inspect active or idle conversations. `inspect` combines live loopback state (or pure disk reading when `--offline` is passed) with line, byte-offset, and boundary-fingerprint cursors over `transcript.jsonl`, returning paginated new user inputs, flagging structured `@[...]` references, surfacing recent milestones and error signals, redacting common secret patterns, and keeping stdout within a `16000` UTF-8 byte budget by default.

### `scripts/audit-cost.mjs`, `scripts/lookup-price.mjs`, and `scripts/prices.json`

Reconstructs standardized (`schemaVersion: "2"`) token breakdowns and equivalent or API USD offline from built-in local Antigravity / Codex records (`--source <kind>:<id>`) or any supplied usage file / stdin (`--records <FILE|->` with explicit `--format standard | openai | anthropic | gemini`; see [universal and local metering](references/cost.md)). Legacy `--ag`, `--codex`, `--turn` flags and legacy `ag / codex / turn` manifest keys have been removed in favor of unified `<kind>:<id>` `sources` and `turns`. Local SQLite databases are opened strictly read-only (`?mode=ro` and `PRAGMA query_only=ON`) and `.jsonl.zst` archives are decompressed in memory. On the Antigravity side, it reconciles `transcript.jsonl`, `transcript_full.jsonl`, `conversations/<id>.db`, and parent/branch relationships in `conversation_summaries.db`; on the Codex side, it scans `rollout-*.jsonl[.zst]`, `archived_sessions`, spawn edges in `state_*.sqlite`, and optional `--mcp` bridge turn logs, deduplicating mirrored records while keeping context compactions (`compactions`) and usage incurred before aborts or failures (see [correlation and gap checks](references/cost.md#关联与查漏)).

When you do not yet have a list of local session IDs, `--list-projects`, `--project`, and `--workspace` preview [project candidates](references/cost.md#项目候选) first so you can rule out unrelated branches before running [direct accounting](references/cost.md#一键出数). For multi-role tasks, exclusive `groups` manifests (`sources` / `turns`) separate implementation work, independent reviews, and review coordination across native and supplied records without double-counting (see [independent review accounting](references/cost.md#审查独立核算)), `--cold-threshold N` pinpoints large uncached inputs alongside zero-cache-read cold starts, `--access-mode api | subscription | mixed` records explicit billing access mode without guessing from plan names, and `--panel-comparison` opts into legacy UI panel comparison under `diagnostics`.

The bundled `scripts/prices.json` (`2026-12-28-standard-r1`) covers **113** directly priced models and **133** alias and numeric enum mappings across OpenAI (64), Anthropic (29), and Google Gemini (20)—inspectable offline via `--list-prices [--vendor ...]`. It computes exact BigInt-backed Standard list-price equivalent (`baseUsd` / `baseUsdExact`) and per-request long-context API-tier equivalent (`apiUsd` / `apiUsdExact`; see [unified conversion](references/cost.md#统一换算)), plus optional side-by-side comparisons under `--model-factor` and `--tier-factor` ([custom multipliers](references/cost.md#指定倍率)). You can layer partial overlays via `--extra-prices`, pass inline rates via `--rate MODEL=U,R,W,O[@ABOVE:LU,LR,LW,LO]`, or replace the base table via `--prices`. When a model is uncataloged, `audit-cost.mjs` stays offline by default (warning with exit code `1` and leaving full-ledger USD totals `null`); for quick estimates you can opt into `--fetch-missing` (sends sanitized model IDs only, marks `pricing.provisional: true`, and is rejected by `gate.mjs` for formal bindings), or run standalone `scripts/lookup-price.mjs` to fetch official `.md` pricing docs alongside OpenRouter / `models.dev` JSON APIs and emit an overlay draft (`--emit-overlay`; see [verifying rates](references/cost.md#查证费率)). `billing.paymentUsd`, `billing.creditsCharged`, and `billing.quotaPercent` are always left `null` (see [login and actual payment](references/cost.md#登录与实付)).

## Working Alongside Quota and Usage Trackers

This toolkit pairs naturally with everyday usage and account tools such as **Cockpit-Tools**, **ccswitch**, **ccusage**, or built-in IDE and CLI quota panels. Those tools are convenient for checking live quota balances, managing provider configs, and switching accounts day to day, while `audit-cost.mjs` fills in task-scoped cross-session attribution, independent review breakdowns, and cold-start or retry waste analysis directly from local native logs.

On data boundaries, `audit-cost.mjs` does not read Cockpit-Tools by default (and omits `diagnostics` when unused). Only when you explicitly pass `--check-cockpit` (or `--cockpit-dir DIR`, defaulting to `~/.cockpit_tools`) does it read sync metadata and scan-cache timestamps in read-only mode to check whether dashboard numbers are lagging behind newer local native records (see [Cockpit sync lag](references/cost.md#cockpit-同步滞后)). `diagnostics.cockpit.usedForTotals` is always `false`, and cached panel figures never enter, backfill, or override totals computed from native records. In hosts where `antigravity-codex-bridge` or `cockpit-account-switcher` are also installed, the [tool entry points](SKILL.md#工具入口) can coordinate external Codex threads and quota-triggered rotation through them, though neither is required to use this skill or run any of the local scripts.

## Setup, Language Note, and Self-Test

Running the scripts requires **Node.js 24+**. To install the skill, copy [`SKILL.md`](SKILL.md), [`references/`](references/), and [`scripts/`](scripts/) together into your host's skills directory while keeping their relative folder structure (for example, `<your-skills-dir>/multi-session-orchestrator/`), or run the scripts directly from a terminal. If you want to record personal defaults for everyday model tiers, concurrency prompts on high-cost models, or scratch directory locations, you can edit [`references/local-defaults.md`](references/local-defaults.md#覆盖范围), which ships with neutral placeholders and yields whenever the current conversation, project, or host specifies otherwise.

Note on language: [`SKILL.md`](SKILL.md) (which includes bilingual English and Chinese discovery keywords in its frontmatter), [`references/*.md`](references/), and [`tests/supervision-scenarios.md`](tests/supervision-scenarios.md) are currently written in Simplified Chinese, whereas all CLI `--help` screens and JSON output fields under [`scripts/`](scripts/) are in English. Current multilingual frontier models follow the Chinese playbooks reliably in both English and Chinese user sessions.

You can run the built-in test suite from the repository root. Tests create and clean up isolated temporary fixtures under `TEMP` / `TMP`, and the session inspection test binds only to a temporary local loopback server:

```powershell
# Optional: point temporary test fixtures to a preferred writable directory in the current shell
# $env:TEMP = '<writable-temp-dir>'; $env:TMP = $env:TEMP

node scripts/inspect-sessions.mjs --help
node scripts/audit-cost.mjs --help
node scripts/lookup-price.mjs --help
node scripts/gate.mjs --help

node tests/inspect-sessions.test.mjs
node --test tests/lookup-price.test.mjs tests/audit-cost.test.mjs tests/gate.test.mjs
```

To test or compare orchestration decisions without touching live projects, use the 8 multi-agent tabletop scenarios in [`tests/supervision-scenarios.md`](tests/supervision-scenarios.md).

## Common Commands

All session IDs, file paths, and timestamps below are placeholders. In real runs, keep manifests, check cards, and output reports in a private folder outside the skill directory.

### 1. Check Running Sessions and Incremental User Inputs

```powershell
# List currently active (non-idle) Antigravity conversations via local loopback
node scripts/inspect-sessions.mjs list --running-only --pretty

# Read new user inputs and recent activity from disk only, without loopback RPC
node scripts/inspect-sessions.mjs inspect `
  --id aaaaaaaa-1111-4111-8111-111111111111 `
  --since-line 0 --since-byte 0 --tail 6 --offline --pretty
```

### 2. Preview Project Candidates, Audit Local or Generic Records, and Look Up New Prices

```powershell
# Inspect bundled priced models offline, or look up an uncataloged model via official .md + public JSON API
node scripts/audit-cost.mjs --list-prices --vendor openai
node scripts/lookup-price.mjs gpt-6.3-astra --vendor openai --pretty

# Preview indexed local projects before building a manifest
node scripts/audit-cost.mjs --list-projects
node scripts/audit-cost.mjs --project "my-service" --output ../private/candidates.json

# Audit generic OpenAI / Anthropic / Gemini usage records directly (offline, or with --extra-prices / --rate)
node scripts/audit-cost.mjs --records ../private/openai-calls.jsonl --format openai --access-mode api --pretty
node scripts/audit-cost.mjs --records ../private/claude-session.jsonl --format anthropic --pretty

# Audit confirmed local + generic sources, flag uncached inputs over 150k, and check Cockpit sync lag
node scripts/audit-cost.mjs `
  --manifest ../private/scope.json `
  --cold-threshold 150000 `
  --check-cockpit `
  --output ../private/usage-report.json `
  --pretty
```

To separate implementation work, independent review turns, and review coordination within the same task without double-counting, use a v2 `groups` manifest with unified `<kind>:<id>` `sources` and `turns`:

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

### 3. Validate Check Cards, Watch Single-Job Snapshots, and Seal Deliverables

```powershell
# Check authorization, role rules, retry counts, and optional budget bindings before dispatch
node scripts/gate.mjs check --card ../private/job-card.json

# Poll an atomically updated monitor snapshot every 30 seconds for a single running job
node scripts/gate.mjs watch --card ../private/live-card.json --interval 30

# Compute a SHA-256 consistency digest over frozen deliverables and acceptance criteria
node scripts/gate.mjs seal --card ../private/accept-card.json
```

## Directory Layout

```text
multi-session-orchestrator/
├── SKILL.md                          # 45-line entry skill: recovery gate, kickoff, execution, sign-off, tools, and cost review
├── README.md                         # English documentation (default landing page)
├── README.zh-CN.md                   # Simplified Chinese documentation
├── references/
│   ├── context.md                    # Five-path routing, primary context management, cost trade-offs, cache/tool overhead, compaction prep
│   ├── dispatch.md                   # Internal 5W2H checklist/records, routing, diagnosis, work packages, handoffs, ledger
│   ├── disambiguation.md             # Cross-stage disambiguation quick reference (carriers, states, review, metering)
│   ├── supervision.md                # Coordination rulings, check cards, budget responses, watch, recovery
│   ├── review.md                     # Defect severity/scope rules, regression quotas, evidence sealing, sign-off
│   ├── cost.md                       # Universal & local metering, adaptive reporting, on-demand pricing, Cockpit lag
│   └── local-defaults.md             # Optional template for local model tiers, concurrency, and temp directories
├── scripts/
│   ├── gate.mjs                      # Offline contract validation: check / seal / watch (schemaVersion "2")
│   ├── inspect-sessions.mjs          # Read-only Antigravity session state and incremental transcript projection
│   ├── audit-cost.mjs                # Standardized v2 token, USD, and cold-start auditor (local logs + generic records)
│   ├── lookup-price.mjs              # Opt-in dual-track model price lookup (official .md docs + OpenRouter / models.dev APIs)
│   ├── prices.json                   # Versioned Standard reference rates (113 priced models, 133 aliases/enums)
│   ├── project-candidates.mjs        # Internal project and workspace candidate preview helper for audit-cost.mjs
│   └── read-usage.mjs                # Internal read-only SQLite / JSONL / Zstandard / generic-record reader for audit-cost.mjs
└── tests/
    ├── gate.test.mjs                 # Automated unit tests for gate.mjs
    ├── audit-cost.test.mjs           # Automated unit tests for audit-cost.mjs
    ├── lookup-price.test.mjs         # Automated offline/loopback tests for lookup-price.mjs
    ├── inspect-sessions.test.mjs     # Automated loopback and incremental cursor tests for inspect-sessions.mjs
    └── supervision-scenarios.md      # 8 tabletop multi-agent decision scenarios and evaluation criteria
```

## Scope and License

This skill is meant for tasks that span multiple sessions, require callback tracking, stall or drift recovery, integrated release checks, or offline project and workspace token usage and waste audits. Ordinary tasks that fit comfortably inside a single session, standalone one-pass code reviews, isolated bridge calls, simple account rotation, or basic conversation CRUD do not need this workflow.

No `LICENSE` file is currently included in this repository.
