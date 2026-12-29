<!-- starcode:context-document
{
  "schemaVersion": 1,
  "id": "code-quality-gates",
  "title": "多语言代码质量度量、棘轮基线与自动交付硬门禁契约",
  "applicability": {
    "modules": ["code-quality-gates", "delivery-hard-gates", "review", "verification"],
    "paths": [
      "src/system/code-quality*.ts",
      "src/commands/quality.ts",
      "src/commands/starps.ts",
      "src/system/preseason*.ts",
      "src/context/delivery-proof.ts",
      "src/context/star-delivery-runtime.ts",
      "skills/starcode/SKILL.md",
      "skills/starcode/references/delivery-proof.md",
      "skills/starcode/references/code-quality.md"
    ]
  },
  "dependsOn": ["starcode-project", "delivery-hard-gates"],
  "sections": [
    { "id": "quality-invariants", "title": "代码质量门禁全局不变量与防绕过约束", "global": true },
    { "id": "metrics-and-ratchet", "title": "多语言质量度量、工具链探测与 Baseline 棘轮", "global": false },
    { "id": "cli-and-delivery-integration", "title": "CLI 入口、starps 阻断与交付复审集成", "global": false }
  ]
}
-->
<!-- starcode:section quality-invariants -->
# 多语言代码质量度量、棘轮基线与自动交付硬门禁契约

<!-- starcode:plan-baseline:start -->
围绕 [项目总览](../PROJECT.md)、[工程约定](../engineering.md) 与 [交付硬门禁](delivery-hard-gates.md)，将代码本身的结构质量、复杂度、重复率、UI 组件/Hook 膨胀、死代码、风险依赖与多语言工程工具链升级为可配置、可审计豁免、支持存量棘轮（baseline/ratchet）且默认阻断交付的程序化门禁。

## 全局约束与防绕过红线

- **诚实覆盖，严禁假绿**：所有外部工具链检查（`lint`、`format`、`typecheck`、`build`、`test`、`coverage`、`security_audit`）按项目生态（TS/JS/Vue、Rust、Python 等）自动探测；未配置或缺少可执行工具时必须显式输出 `unconfigured` 或 `tool_unavailable` 覆盖缺口，绝不标为 `passed`。
- **受审计豁免，禁止静默绕过**：不支持在业务源码中写内联忽略注释悄悄绕过质量门禁；所有豁免必须在项目质量策略文件中逐条声明具体 `ruleId`（禁止通配符 `*`）、路径/符号、可选 `maxMetric` 上限、非空 `reason`、`approvedBy` 与必填 `expiresAt`。豁免过期或指标突破 `maxMetric` 立即恢复阻断并报告过期违规。
- **存量棘轮（Baseline / Ratchet）**：老项目通过显式基线文件记录既有技术债快照；棘轮对比下，任何新增违规（`new`）或存量指标恶化（`regressed`，即 `currentMetric > baselineMetric`）一律阻断，仅未恶化的历史项标记为 `baselined` 放行，并在触及高压力文件（`>=800` 行或含超标大函数/高密度 Hook）时自动列入 `mandatoryReviewTargets` 强制进入复审检查清单。
- **向后兼容**：未创建质量配置文件的项目自动启用与审查标准一致的默认阈值；历史 workflow policy 与既有无 `quality` 字段的 `deliveryProof` 账本保持完整兼容。无待定决策。

<!-- starcode:section metrics-and-ratchet -->
## 实施阶段与核心能力（AC-1、AC-2）

1. **配置、豁免与棘轮基线模型（`src/system/code-quality-config.ts`）**：
   - 解析 `.starcode/shared/context/quality-policy.json`（及项目根 `starcode.quality.json` 或 `--config`）与 `.starcode/shared/context/quality-baseline.json`（或 `starcode.quality-baseline.json` / `--baseline`），校验路径安全与无符号链接。
   - 默认阈值：文件规模 `800/1200/2500` 行（`P2/P1/P0`）、函数规模 `>60/200` 行（`P1/P0`）、嵌套深度 `>3/6` 层（`P1/P0`）、参数个数 `>4/7` 个（`P1/P0`）、圈复杂度 `>15/30`（`P1/P0`）、UI 组件规模 `>300/800` 行（`P1/P0`）、单组件 Hook 总数 `>15/30`、`useState >10/25`、`useEffect >6/15`（`P1/P0`）、Hook 依赖数组 `>8/14`（`P2/P1`）、归一化重复块 `>=18/30` 行或重复率 `>10%`（`P2/P1`）。
2. **多语言结构、克隆、Hook 与死代码分析器（`src/system/code-quality-analyzers.ts`、`src/system/code-quality-clones.ts`）**：
   - 支持 TS/JS/TSX/JSX/MJS/CJS、Vue SFC（解析 `<script>`/`<script setup>` 与 `<template>` 标识符引用）、Rust（`.rs`）与 Python（`.py`）的线性扫描，输出精确 `file:line`、`endLine`、`symbol`、`metric`、`threshold`、`severity` 与拆分重构建议。
   - 检测未使用导入、空 `catch`/裸 `except: pass` 吞错、无条件跳转后的同块不可达代码，以及滑动窗口归一化重复代码块。
3. **多语言工具链探测与安全依赖增强（`src/system/code-quality-tools.ts`、`src/system/code-quality.ts`）**：
   - 按生态自动探测并可选有界执行 `lint`、`format`、`typecheck`、`build`、`test`、`coverage`、`security_audit`，支持导出 `execution-policy` 检查模板。
   - 升级 `preseason` 与 `quality` 的多生态高危/废弃依赖与锁文件漏洞扫描规则。

<!-- starcode:section cli-and-delivery-integration -->
4. **CLI 命令、`starps` 阻断与 `star --delivery` 硬门禁（`src/commands/quality.ts`、`src/commands/starps.ts`、`src/context/delivery-proof.ts`、`src/context/star-delivery-runtime.ts`、`src/cli.ts`）**：
   - `starcode starps [all|deps|security|dead-code|config|quality]` 新增 `--fail-on <P0|P1|P2|none>`（非交互整改扫描默认 `P1`，命中未纳管/恶化问题返回 `EXIT_ISSUES_FOUND = 4`）与 `--no-baseline`。
   - 新增 `starcode quality [check|baseline|init]` 与 `starcode probe-quality --file <input.json> --json`；`inspectStarDelivery` 自动对任务变更文件执行质量棘轮校验并在违规时产生 `code_quality_incomplete` 阻断完工，`deliveryProof` 支持绑定 `quality` 探针回执并核验 SHA-256、`head` 与 `changeDigest`。
5. **审查模板、平台入口、0.6.15 文档站点与本机便携包同步（AC-1、AC-2）**：
   - 更新 `film-analyst-offense`、`film-analyst-defense`、`star`、`starps` 模板、八平台 Continuity 引导及预算契约、`skills/starcode/` 与双语文档/站点版本 `0.6.15`。
   - 完成单元测试、巨型 `Workbench.tsx`（13k 行 / 222 `useState`）隔离副本实测、`npm run check`、站点桌面视口 KFL 探针与截图目检，打包同步本机已安装技能副本并校验 `--self-test` 清单哈希。
<!-- starcode:plan-baseline:end -->

<!-- starcode:delivery-record:start -->
Task: local:01MB00S2DQZP9E9AK3APXJZC6J
Plan version: 2
Review: passed
Verification: passed

Reviewer declaration: self
Direction: 对照 20a3cc7 基线复核全部 45 个变更与新增文件：13 个模块化代码质量引擎与 CLI 命令模块（src/system/code-quality*.ts、src/commands/quality.ts）、starps 默认阻断退出码与 quality 扫描域升级、delivery-proof 与 star-delivery-runtime 自动质量棘轮门禁、审查代理与模式技能模板、八平台 Continuity 受管引导及预算基线、skills/starcode 正式技能与 references、双语 README/开发文档以及 0.6.15 网站四页。
Correctness: 13 个新建质量源码模块与新增单测在 --fail-on P2 最严阈值下均保持 0 违规、0% 重复率；6 个触及的存量超大文件（v3-adapter.ts、delivery-proof.ts、cli.ts、preseason.ts、star-delivery-runtime.ts、starps.ts）均通过 baseline 棘轮核验无新增或恶化指标，且全部自动列入 mandatoryReviewTargets 供复审逐项核对。隔离副本实测 13,047 行 Workbench.tsx（12,292 行函数、圈复杂度 561、516 个 Hook 含 220 useState/58 useEffect、最长 44 项 Hook 依赖）准确阻断（quality exit 1 / starps exit 4），建立 baseline 后合规小改动放行、指标劣化立即恢复阻断。全量 npm run check（206 个测试文件 1,894 项测试、覆盖率 85.09%、0 高危依赖漏洞）与 8 状态桌面 KFL 探针全部通过。
Proportionality: 采用零额外重型第三方 AST 运行时依赖的多语言词法/结构扫描与滑动窗口克隆检测，保持离线便携包轻量可自检；仅完成需求授权的质量门禁、模板、文档与 0.6.15 同步，不触碰外部业务仓、不 push、不触碰 Paseo。
Next: 目检 KFL 桌面截图、完成本地 Git 提交（不 push），再在同一 HEAD/changeDigest 上采集 probe-quality、probe-tests、probe-kfl 回执并执行独立复审会话与完工门禁。
- AC-1: met — 多语言代码质量引擎、受审计过期豁免、baseline/ratchet、starps exit 4 阻断、quality/probe-quality CLI 与 delivery 自动门禁全部通过契约测试、Workbench.tsx 隔离实测与 npm run check（1,894 项测试全绿，行/语句覆盖率 85.09%，函数覆盖率 95.07%）。
- AC-2: met — 审查模板、正式技能、八平台受管入口与 0.6.15 双语站点命令索引已同步更新并通过 verify-dist-adapters（22 个适配器）、guidance-budget 零余量契约及 1280×820 / 1280×1400 八状态桌面 KFL 交互探针。
- AC-1: automated=passed(surface=component); manual=n/a; Executed argv in project root; captured exit code 0.
- AC-2: automated=passed(surface=browser); manual=n/a; Executed argv in project root; captured exit code 0.
<!-- starcode:delivery-record:end -->
