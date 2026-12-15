English | [简体中文](README.zh-CN.md)

# multi-session-orchestrator

**Turn your primary agent into an accountable lead—not a glorified message relay—across parallel AI sessions, with offline clarity on token usage and waste.**

`multi-session-orchestrator` is a compact Agent Skill ([`SKILL.md`](SKILL.md), 44 lines) paired with a zero-dependency Node.js 24+ CLI toolkit for supervising **Antigravity conversations**, **subagents**, and **Codex threads**. It equips one lead session to own end-to-end delivery—dispatching conflict-free work orders, catching drift and stalls early, gating release on frozen evidence, and reconstructing per-task token usage and equivalent USD offline from local native logs.

[Why It Exists](#why-parallel-agent-runs-break-and-what-changes) · [How It Works](#how-it-works) · [CLI Toolkit](#local-cli-toolkit) · [Ecosystem Fit](#ecosystem-fit-and-companion-trackers) · [Quick Start](#quick-start-and-verification) · [Common Workflows](#common-cli-workflows) · [Repository Layout](#repository-layout) · [Boundaries](#scope-and-operational-boundaries)

---

## Why Parallel Agent Runs Break and What Changes

Coordinating three to eight agent sessions at once rarely fails for lack of model capability. It fails at handoffs, shared state, unverified assumptions, and invisible retry burn:

| Common Multi-Agent Failure Mode | How `multi-session-orchestrator` Solves It |
| --- | --- |
| **The Glorified Message Relay**<br>Every sub-ticket reports "tests passed" in isolation, while the lead session merely forwards status—leaving the user's real end-to-end path broken. | **End-to-End Lead Ownership ([`开工`](SKILL.md#开工) · [`结果签收`](references/review.md#结果签收))**<br>Starts from the user's actual failure surface, assigns explicit integration ownership, routes blockers back to the lead by default, and verifies combined deliverables on the real user path. |
| **Write Collisions & Out-of-Order Callbacks**<br>Two workers silently touch the same files, or a timed-out earlier run finishes late and overwrites verified output. | **Scoped 5W2H Work Packages ([`任务派工单`](references/dispatch.md#任务派工单（5w2h）) · [`回调与巡检`](references/supervision.md#回调与巡检))**<br>Enforces mutually exclusive write sets, explicit callback channels, escalation rules, and turn/revision attribution—revoking affected sign-offs if a stale run mutates deliverables. |
| **Compaction Amnesia & Context Drift**<br>Auto-compaction or session handoffs drop hard constraints, causing workers to violate read-only rules or drift off target. | **Private Ledger & Source Re-Read ([`私有台账`](references/dispatch.md#私有台账) · [`干预与恢复`](references/supervision.md#干预与恢复))**<br>Persists rule pointers, active contracts, write locks, and cursors in a private ledger, requiring source re-verification after compaction, handoff, restart, or spec updates. |
| **Blind Retry Loops & Silent Stalls**<br>A worker burns five rounds retrying the same failure or hangs silently behind a dead callback channel. | **Deterministic Admission & Watch Gates ([`检查卡`](references/supervision.md#检查卡) · [`无进展监督`](references/supervision.md#无进展监督))**<br>`scripts/gate.mjs` checks opt-in caps (`minimalReproAt`, `maxSameFailure`, `maxStaleRounds`, review/rework quotas, budget thresholds) and watches single-run progress snapshots. |
| **Opaque Token Burn & Lagging Dashboards**<br>Global quota bars show aggregate drain—often lagging behind active logs—without telling you what rework, cold starts, or independent reviews consumed. | **Offline Native-Log Usage & Waste Audits ([`成本复盘`](SKILL.md#成本复盘) · [`本地计量`](references/cost.md))**<br>`scripts/audit-cost.mjs` reads native Antigravity and Codex records directly on disk, isolating work vs. review vs. coordination, flagging cold starts, and computing Standard and API-tier equivalent USD. |

---

## How It Works

The skill keeps resident prompt cost minimal: [`SKILL.md`](SKILL.md) is **44 lines** (~5 KB) and loads detailed playbooks under [`references/`](references/) only when a phase requires them. Judgment stays with the lead orchestrator; deterministic math, hashing, and log projection stay with local scripts.

```mermaid
flowchart LR
    U["User Goal & Constraints"] --> L["Lead Orchestrator (SKILL.md + Private Ledger)"]
    L -->|"5W2H Work Packages"| W["Workers: Antigravity / Subagents / Codex Threads"]
    W -->|"Callbacks, Receipts & Artifacts"| L
    L <-->|"check / seal / watch"| G["scripts/gate.mjs"]
    L <-->|"list / inspect (read-only)"| I["scripts/inspect-sessions.mjs"]
    N[("Local Native Logs & SQLite")] -->|"Offline Read-Only"| A["scripts/audit-cost.mjs"]
    N -->|"Transcript Projection"| I
    A -->|"Usage, Cold Starts & Scope Digests"| L
```

1. **Kickoff ([`SKILL.md#开工`](SKILL.md#开工) · [`references/dispatch.md`](references/dispatch.md))**: Extract acceptance criteria and veto conditions from the user's words, initialize the [private ledger](references/dispatch.md#私有台账), validate shared premises early on real samples, and route tasks across [lightweight lead lookups vs. delegated workers](references/dispatch.md#角色与任务路由) using structured [5W2H work orders](references/dispatch.md#任务派工单（5w2h）).
2. **Execution ([`SKILL.md#运行`](SKILL.md#运行) · [`references/supervision.md`](references/supervision.md))**: Triage incoming callbacks by evidence, unblock critical-path dependencies, use [minimal discriminative diagnosis](references/dispatch.md#最小诊断) when sessions stall, freeze invalidated downstream conclusions when requirements shift, and project session state via `inspect-sessions.mjs`.
3. **Sign-Off ([`SKILL.md#放行`](SKILL.md#放行) · [`references/review.md`](references/review.md))**: [Freeze deliverable batches](references/review.md#证据冻结) with `gate.mjs seal`, classify findings by [severity and stage scope](references/review.md#缺陷分级与范围判定), bound [regression and review rounds](references/review.md#回归与评审限额), and verify the integrated user path before [final sign-off](references/review.md#结果签收).
4. **Standalone Usage & Waste Audit ([`SKILL.md#成本复盘`](SKILL.md#成本复盘) · [`references/cost.md`](references/cost.md))**: Jump straight to `scripts/audit-cost.mjs` whenever you only need to audit historical token consumption, equivalent USD, review overhead, or cold-start waste for a project, workspace, or task manifest—without waking any sleeping sessions.

---

## Local CLI Toolkit

All CLI tools run on **Node.js 24+** using built-in `node:*` modules only (`node:sqlite`, `node:zlib`, `node:crypto`, `node:util`, `node:http`). Copying or running the toolkit requires no `npm install` and registers no daemon, global hook, or scheduled task.

### 1. `scripts/gate.mjs` — Orchestration Contract Gate (`check` · `seal` · `watch`)

Offline admission, evidence consistency hashing, and single-job progress supervision. **`gate.mjs` validates orchestration-side contracts only**: it makes no network or model calls, writes no files, and never starts, interrupts, or terminates external processes.

- **`check`** (`--card CARD.json` or `--card -` via stdin): Evaluates a proposed `dispatch`, `retry`, `suite`, `review`, `recheck`, `accept`, or `monitor` card against authorization flags, role boundaries, callback/deadline presence, opt-in `policy` limits (`lookup`, `minimalReproAt`, `maxSameFailure`, `maxStaleRounds`, `maxReworkRounds`, `maxReviews`, `maxRechecks`, `stageMultiplier`, `budgetLevels`), and optional `step` / `stage` budgets or bound `audit-cost.mjs` reports. A budget freeze (`freezeDispatch`) blocks *new* dispatches without interrupting running turns.
- **`seal`** (`--card accept.json`): Computes a SHA-256 `digest` binding job/stage/batch identity, `revision`, `owner`, terminal `receipt`, acceptance semantics (`criterion`, `scope`, `userVisible`), and sorted deliverable file names, byte lengths, and raw file bytes.
  - *Boundary*: `seal` verifies snapshot consistency between pre-review and pre-release checks so deliverables or criteria cannot silently drift; it does not verify writer quiescence, provenance authenticity, or post-review pointers, and does not replace inspecting the actual deliverables and original criteria.
- **`watch`** (`--card live.json --interval 1..60`, default `60`): Polls an atomically updated `action: "monitor"` snapshot for one running job until terminal receipt, progress timeout (`health.timeoutSeconds`), `deadline` expiry, snapshot invalidation, or budget alarm.
  - *Boundary*: `watch` enforces monotonic caps and cumulative high-water marks only across snapshots sampled during **that single `watch` process run**. Cross-process state, limit relaxations, and re-approvals remain governed by the orchestrator's [private ledger](references/dispatch.md#私有台账).

### 2. `scripts/inspect-sessions.mjs` — Read-Only Session & Input Projection (`list` · `inspect`)

Context-budgeted status and transcript projection for Antigravity conversations:

- **`list`** (`--running-only`, `--include-archived`, `--limit`, `--max-pages`): Queries the local loopback `ConversationService` (`127.0.0.1` / `localhost` / `::1` only, bypassing proxies) to surface active or idle conversations without loading full transcripts.
- **`inspect`** (`--id <uuid>`, `--since-line`, `--since-byte`, `--since-fingerprint`, `--offline`): Combines loopback live `runState` (or pure disk mode via `--offline`) with incremental `transcript.jsonl` reading. Delivers paginated `USER_INPUT` items with byte-boundary fingerprint checks (`cursorReset` detection), structured reference markers (`hasReferences`), recent activity milestones, `errorSignals`, secret redaction, and strict stdout UTF-8 byte caps (default `16000` bytes).

### 3. `scripts/audit-cost.mjs` & `scripts/prices.json` — Offline Usage & Waste Auditor

Rebuilds per-request token usage and equivalent USD strictly from local native records (`usageSource = "nativeRecords"`), opening local SQLite databases in read-only mode (`?mode=ro`, `PRAGMA query_only=ON`) and decompressing archived `.jsonl.zst` rollouts in memory:

- **Native Dual-Stack Coverage ([`关联与查漏`](references/cost.md#关联与查漏))**: Reconciles Antigravity `transcript.jsonl` + `transcript_full.jsonl` unions with `conversations/<id>.db` and `conversation_summaries.db` parent/subagent lineage; reconciles Codex `rollout-*.jsonl[.zst]` segments, `archived_sessions`, `state_*.sqlite` spawn edges, and optional `--mcp DIR` bridge turn logs—deduplicating retries/mirrors while preserving compaction requests and pre-abort consumption.
- **Candidate Preview Before Accounting ([`项目候选`](references/cost.md#项目候选))**: `--list-projects`, `--project NAME_OR_ID`, and `--workspace PATH` preview indexed conversations and threads so you can verify task ownership and prune unrelated branches before locking an accounting manifest.
- **Role-Split Attribution & Waste Diagnosis ([`审查独立核算`](references/cost.md#审查独立核算) · [`效率与范围`](references/cost.md#效率与范围))**: Supports exclusive `groups` manifests (`work` / `review` / `coordination`), Codex `--turn` filtering, and opt-in `--cold-threshold N` to isolate engineering vs. review overhead and pinpoint large uncached inputs (`largeUncached`) and zero-cache-read `coldStarts`.
- **Transparent Reference Pricing ([`统一换算`](references/cost.md#统一换算) · [`指定倍率`](references/cost.md#指定倍率))**: `scripts/prices.json` currently covers **109** directly priced models and **88** alias and numeric enum mappings across uncached input (`U`), cache read (`R`), cache write (`W`), and output including reasoning (`O`), computing both Standard list-price equivalent (`baseUsd`) and per-request long-context API-tier equivalent (`apiUsd`). Optional `--model-factor` and `--tier-factor` run side-by-side sensitivity assumptions without altering list-price totals or budget bindings. Unpriced models flag warnings (exit `1`) and withhold full-ledger USD totals rather than guessing rates.

> **Usage & Waste, Never a Vendor Invoice**: `baseUsd` and `apiUsd` measure standardized token volume and equivalent purchasing power so you can compare tasks and spot avoidable waste. They are **not** subscription bills or actual cash charges—`paymentUsd`, `creditsCharged`, and `quotaPercent` remain `null` by design (see [`登录与实付`](references/cost.md#登录与实付)).

---

## Ecosystem Fit and Companion Trackers

`multi-session-orchestrator` works great alongside everyday quota dashboards, provider switchers, and local usage trackers such as **Cockpit-Tools**, **ccswitch**, **ccusage**, and built-in IDE/CLI quota panels—use those tools for live account management and quick quota glances, and pair them with `audit-cost.mjs` when you need task-scoped cross-session attribution, role-split review accounting, or cold-start waste diagnosis.

- **Strict Accounting Separation ([`Cockpit 同步滞后`](references/cost.md#cockpit-同步滞后))**: `audit-cost.mjs` **does not read Cockpit-Tools by default**. Passing `--check-cockpit` (or `--cockpit-dir DIR`, default `~/.cockpit_tools`) reads **only** auxiliary cache and sync timestamps to detect whether dashboard figures are lagging behind active native logs (`behind`, `missing`, `noTailGap`). `cockpit.usedForTotals` is **always `false`**—external caches never enter, backfill, or override native totals.
- **Optional Companion Skills ([`SKILL.md#工具入口`](SKILL.md#工具入口))**: Within a full agent host setup, the orchestration workflow can optionally delegate external Codex thread control to `antigravity-codex-bridge` and quota-triggered rotation to `cockpit-account-switcher`. Neither companion skill is required to use the core supervision playbooks or run the local CLI scripts.

---

## Quick Start and Verification

### Requirements

- **Node.js 24+** (uses built-in `node:sqlite` and `node:zlib` Zstandard support; zero third-party packages).
- Any Agent Skill–compatible host (such as Antigravity or Codex) for prompt-driven orchestration, or a standalone terminal for offline CLI audits and gate checks.

### Installation

1. Copy [`SKILL.md`](SKILL.md), [`references/`](references/), and [`scripts/`](scripts/) together (preserving relative paths) into your host's skills directory—for example:
   ```text
   <your-skills-dir>/multi-session-orchestrator/
   ├── SKILL.md
   ├── references/
   └── scripts/
   ```
   Copying these files registers **no background service, global hook, or cron job**.
2. *(Optional)* Customize [`references/local-defaults.md`](references/local-defaults.md#覆盖范围) to record your preferred default models, high-cost concurrency prompts, and scratch directory conventions. It ships with neutral placeholders and yields to any explicit user, project, or host instructions.

> **Language Note**: [`SKILL.md`](SKILL.md) (which includes bilingual English/Chinese discovery metadata), [`references/*.md`](references/), and [`tests/supervision-scenarios.md`](tests/supervision-scenarios.md) are currently authored in **Simplified Chinese**, while all CLI `--help` screens and JSON schemas in [`scripts/`](scripts/) are in **English**. Modern multilingual frontier models follow the Chinese playbooks accurately across both English and Chinese user sessions.

### Local Self-Test

Run from the `multi-session-orchestrator` directory. The automated tests create and clean up isolated fixtures inside `TEMP` / `TMP` and bind `inspect-sessions` tests exclusively to an ephemeral local loopback server:

```powershell
# Optional: redirect temporary test fixtures to a preferred writable directory in the current shell
# $env:TEMP = '<writable-temp-dir>'; $env:TMP = $env:TEMP

node scripts/inspect-sessions.mjs --help
node scripts/audit-cost.mjs --help
node scripts/gate.mjs --help

node tests/inspect-sessions.test.mjs
node --test tests/audit-cost.test.mjs tests/gate.test.mjs
```

To benchmark or drill orchestrator decision-making without touching live projects, run tabletop evaluations with the 7 multi-agent scenarios in [`tests/supervision-scenarios.md`](tests/supervision-scenarios.md).

---

## Common CLI Workflows

All session IDs, filenames, and timestamps below are schematic placeholders. Store real manifests, check cards, and output reports in a private directory outside the skill folder.

### 1. Inspect Running Conversations & Incremental User Inputs

```powershell
# List currently active (non-idle) Antigravity conversations via local loopback
node scripts/inspect-sessions.mjs list --running-only --pretty

# Read incremental USER_INPUTs and recent milestones from disk only (no loopback RPC)
node scripts/inspect-sessions.mjs inspect `
  --id aaaaaaaa-1111-4111-8111-111111111111 `
  --since-line 0 --since-byte 0 --tail 6 --offline --pretty
```

### 2. Preview Project Candidates & Audit Usage, Review Overhead, and Cold Starts

```powershell
# Step 1: Preview indexed projects or candidates for a specific project name (no billing yet)
node scripts/audit-cost.mjs --list-projects
node scripts/audit-cost.mjs --project "my-service" --output ../private/candidates.json

# Step 2: Audit confirmed sessions/threads, flag >150k uncached inputs, and check Cockpit lag
node scripts/audit-cost.mjs `
  --manifest ../private/scope.json `
  --cold-threshold 150000 `
  --check-cockpit `
  --output ../private/usage-report.json `
  --pretty
```

Example role-split `groups` manifest (`../private/review-scope.json`) separating implementation, independent review turns, and review coordination without double-counting:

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

### 3. Gate Dispatch Admission, Watch Job Progress, and Seal Deliverables

```powershell
# Validate a proposed dispatch card before sending work
node scripts/gate.mjs check --card ../private/job-card.json

# Watch an atomically updated monitor card (1..60s interval) for a single job run
node scripts/gate.mjs watch --card ../private/live-card.json --interval 30

# Compute a SHA-256 consistency digest over frozen deliverables + acceptance fields
node scripts/gate.mjs seal --card ../private/accept-card.json
```

---

## Repository Layout

```text
multi-session-orchestrator/
├── SKILL.md                          # 44-line entry playbook: Kickoff, Execution, Sign-Off, Tools & Cost Audit
├── README.md                         # English overview & CLI guide (default)
├── README.zh-CN.md                   # Simplified Chinese overview & CLI guide
├── references/
│   ├── dispatch.md                   # 5W2H work orders, role routing, minimal diagnosis, handoffs & private ledger
│   ├── supervision.md                # Unblocking & rulings, gate check cards, budget responses, watch & recovery
│   ├── review.md                     # Defect severity/scope matrix, regression quotas, evidence sealing & sign-off
│   ├── cost.md                       # Candidate discovery, native-log accounting, Cockpit lag & waste analysis
│   └── local-defaults.md             # Optional template for local model tiers, concurrency & scratch directories
├── scripts/
│   ├── gate.mjs                      # Offline contract validator: check / seal / watch
│   ├── inspect-sessions.mjs          # Read-only Antigravity session & incremental transcript projection
│   ├── audit-cost.mjs                # Offline native-log token & equivalent-USD auditor
│   ├── prices.json                   # Versioned Standard reference price map (109 models, 88 aliases/enums)
│   ├── project-candidates.mjs        # Internal index-preview helper for audit-cost.mjs
│   └── read-usage.mjs                # Internal read-only SQLite / JSONL / Zstandard reader & Cockpit lag checker
└── tests/
    ├── gate.test.mjs                 # Automated unit tests for gate.mjs (check / seal / watch / reconciliation)
    ├── audit-cost.test.mjs           # Automated unit tests for audit-cost.mjs (dedup, pricing, groups, Cockpit lag)
    ├── inspect-sessions.test.mjs     # Automated loopback & incremental cursor tests for inspect-sessions.mjs
    └── supervision-scenarios.md      # 7 tabletop multi-agent judgment scenarios & evaluation rubric
```

---

## Scope and Operational Boundaries

- **When to Use vs. Skip**: Designed for multi-session coordination, callback supervision, stall/drift recovery, evidence-gated acceptance, and offline project/workspace token & waste audits. Skip it for ordinary single-session tasks, standalone one-off code reviews, isolated bridge calls, account switching alone, or simple conversation CRUD.
- **Orchestration Gate vs. Process Control**: `gate.mjs` evaluates JSON declarations and bound reports offline; actual process timeouts, turn interrupts, or host-level hard stops must be enforced by the host runtime or execution wrapper.
- **Consistency Digest vs. Primary Review**: `gate.mjs seal` detects byte or criteria drift across review and release steps; reviewers and orchestrators must still verify writer quiescence, true artifact provenance, and real user-path behavior.
- **Single-Run Watch vs. Persistent Ledger**: `gate.mjs watch` guards monotonic constraints only across snapshots sampled during a single process invocation; cross-process continuity and re-authorization live in the orchestrator's [private ledger](references/dispatch.md#私有台账).
- **Equivalent USD vs. Actual Billing**: `audit-cost.mjs` outputs Standard and API-tier equivalent USD from local native records for attribution and waste analysis—never vendor invoices, subscription deductions, or Credit balances.

---

## License

No `LICENSE` file is currently included in this repository.
