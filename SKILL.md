---
name: multi-session-orchestrator
description: >-
  Orchestrate Antigravity conversations, subagents and Codex threads. Use for multi-session dispatch, callback supervision, drift recovery, review and acceptance gates, or offline project token and equivalent USD audits. 总控、跨会话派单、异常止损、无人值守、验收纠偏、项目或工作区查用量、查花费与成本复盘。Skip ordinary single-session work, isolated code reviews, standalone bridge calls, account rotation alone and conversation CRUD.
---

# 多会话总控

总控对整体交付负责。即使每单都通过，用户在哪一步仍可能失败？优先验证这一步。只查用量或花费直接走[成本复盘](#成本复盘)，相近概念与载体取舍查[常见消歧](references/disambiguation.md)。

## 开工

1. 忠于用户原话和使用路径，据实整理验收依据与否决条件，不改动语义，不扩展或缩小范围。在[私有台账](references/dispatch.md#私有台账)留存用户原话定位、规则、项目文档锚点、授权和停点。
2. 复用有效证据，用真实样本尽早验证共同前提。跨单交付指定端到端验证负责人。
3. 按[职责](references/dispatch.md#角色与任务路由)选择亲查、接续或派工。独立项可并行，冲突写入互斥。[5W2H](references/dispatch.md#任务派工单（5w2h）) 仅供总控内部核对拆单和记录派单，不原样转发；下发的[工作包](references/dispatch.md#工作包)按执行需要组织，应补清必要的背景、成果和项目持久上下文，但须忠于用户原话、分清来源，区分硬约束、当前策略和技术选择。
4. 对等会话或多轮受派方的首单写明总控接收 ID、[回调通道和升级约定](references/supervision.md#回调与巡检)。遇阻默认报总控，提问权由总控或项目规则决定。落实[长任务唤醒](references/supervision.md#无进展监督)和已有[预算约定](references/supervision.md#预算响应)。总控核原账，执行模型不自算 Token 或费用。

## 运行

- **看证据。** [回调](references/supervision.md#回调与巡检)改变了什么判断？方向正确、仍有价值且实质推进时，优先让原会话完成本单。空转时用[最小诊断](references/dispatch.md#最小诊断)查因。证据足够就裁决，按权限收回多余工作。
- **解阻塞。** 沿关键路径查明谁在等谁。[协调资源](references/supervision.md#协调与裁决)后确认下游接手。待验成果积压时，先验证影响后续决策的部分。
- **管变更。** 用户提出反例或目标、契约变化时，冻结受影响结论和依赖。按原文和直接证据在授权内裁定受影响项，定向同步并核实生效，不借纠偏夹带新要求或反向加码。其余不受影响的授权工作继续。交接、压缩或重启首轮及规则更新时[回读原文](references/supervision.md#干预与恢复)。
- **向用户汇报。** 按约定及重要进展、风险主动更新。交期、质量、费用或范围有实质变化时，尽早说明事实、影响、可选方案、建议及需用户决定的事项。汇报与用户原话对齐，如实说明已验、抽样范围与前提，不用绝对性表述掩盖未覆盖项。

## 放行

1. 阶段样本用于纠偏。正式验收先[冻结证据](references/review.md#证据冻结)，核对原始验收依据、实际交付版本和所审原件。按[缺陷与范围](references/review.md#缺陷分级与范围判定)裁定异议，按[证据失效范围](references/review.md#回归与评审限额)安排修复和回归。
2. 回到用户路径核验组合结果，补查未落到任何工单的承诺。按[结果签收](references/review.md#结果签收)逐项报告证据、未达项和下一步。结案前核清未决任务、资源、共享基线和控制权。

## 工具入口

总控核授权、审证据、作决定。脚本核数据和显式约束。硬限制须有用户、项目或宿主依据，示例仅供参考。正式签收和强制检查按约执行。从技能目录运行，参数见 `--help`。

| 需要核实或操作 | 按需使用 |
| --- | --- |
| 动作约束、封存、作业快照 | `scripts/gate.mjs` 的 `check / seal / watch`，见[检查卡](references/supervision.md#检查卡) |
| 会话状态与未读输入 | `scripts/inspect-sessions.mjs` 的 `list / inspect` |
| 创建和[接续](references/dispatch.md#上下文交接) | `conversations` 指定项目和环境，子代理用宿主委派能力（见[派单与载体](references/disambiguation.md#派单与载体)）。按需查[本机偏好](references/local-defaults.md#覆盖范围) |
| 外部线程、通知、阻塞输入、写锁、控制与恢复 | `antigravity-codex-bridge`，只读核态按当前接口在支持处传 `reconcileQuota:false` |
| 额度、在途排空、轮换与恢复 | `cockpit-account-switcher`，遵循其 Credit 隔离与身份核验 |

## 成本复盘

只用本地 `scripts/audit-cost.mjs` 计量，勿另写日志解析或算价脚本；分段、冷启动与补价重算均沿用脚本参数。仅知项目或工作区时先[列候选](references/cost.md#项目候选)，范围已核准则[直接出数](references/cost.md#一键出数)。按需查[审查独立核算](references/cost.md#审查独立核算)、[关联与查漏](references/cost.md#关联与查漏)、[面板滞后](references/cost.md#cockpit-同步滞后)。区分[标价](references/cost.md#统一换算)、[用户指定倍率](references/cost.md#指定倍率)与[实付](references/cost.md#登录与实付)。缺价时按免费 API 与官方 `.md` 双轨[查证费率](references/cost.md#查证费率)，仅将已核单价经 `--prices` 重跑，评估浪费时核[效率与范围](references/cost.md#效率与范围)。输出 `$` 金额时，反引号与代码块内写裸 `$`（如 `$4`，勿写 `\$4`）；正文若宿主启用单 `$` 行内数学公式，再按宿主规则处理，二者不混用。
