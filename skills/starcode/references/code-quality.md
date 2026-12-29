# 代码质量门禁与存量棘轮（Baseline / Ratchet）

Starcode 内置零外部重依赖的多语言代码质量分析器（覆盖 TypeScript、JavaScript、TSX、JSX、Vue SFC、Rust、Python 等），并与项目原生工具链探测、`starps` 体检退出码及 `star --delivery` 完工门禁统一衔接。

## 1. 默认质量规则与分级阈值

默认阻断级别为 `P1`（`P0` 与 `P1` 阻断交付，`P2` 提示清理或可通过 `--fail-on P2` 升级为硬阻断）：

| 规则 ID | 度量维度 | P2（预警） | P1（默认阻断） | P0（严重阻断） |
|---|---|---|---|---|
| `file-size` | 单文件代码行数 | `>= 800` | `>= 1200` | `>= 2500` |
| `function-length` | 函数/方法/箭头函数行数 | — | `> 60` | `> 200` |
| `max-nesting` | 控制流最大嵌套深度 | — | `> 3` | `> 6` |
| `max-params` | 函数有效参数个数（忽略 `self`/`cls`/`this`） | — | `> 4` | `> 7` |
| `cyclomatic-complexity` | 函数圈复杂度 | — | `> 15` | `> 30` |
| `component-size` | UI 组件 / Vue SFC 行数 | — | `> 300` | `> 800` |
| `hook-sprawl` | 单组件 Hook 密度（总 Hook / `useState` / `useEffect`） | — | `> 15` / `> 10` / `> 6` | `>= 30` / `>= 25` / `>= 15` |
| `hook-deps-length` | `useEffect`/`useMemo`/`useCallback` 依赖项数 | `> 8` | `>= 14` | — |
| `duplicate-code` | 归一化重复代码块行数 / 重复率 | `>= 18` 行 | `>= 30` 行或 `> 10%` | — |
| `unused-import` | 未使用导入（含 Vue `<template>` 引用识别） | 命中即报 | — | — |
| `empty-catch` | 无注释说明的空 `catch` / 裸 `except: pass` | — | 命中即报 | — |
| `unreachable-code` | 无条件跳转后的同块死代码 | — | 命中即报 | — |
| `dependency-security` | 高危/废弃包版本与未锁定通配依赖（`*`/`latest`） | 低风险提示 | 高危/废弃命中 | 严重已知失陷包 |
| `waiver-expired` | 豁免条目超过 `expiresAt` | — | 命中即恢复阻断 | — |
| `toolchain-check` | 项目外部工具链执行失败或必选工具缺失 | — | 必选工具缺失 | 工具执行失败 |
| `coverage-threshold` | 行覆盖率低于策略 `minCoveragePercent` | — | 低于阈值即阻断 | — |

## 2. 多语言工具链自动探测与诚实降级

`starcode quality check` 自动探测 Node/TS/Vue（Biome、ESLint、Prettier、`tsc`、`vue-tsc`、Vitest、`npm/pnpm/yarn audit`）、Rust（`cargo clippy`、`cargo fmt --check`、`cargo check`、`cargo test`、`cargo llvm-cov`、`cargo audit`）与 Python（`ruff`、`flake8`、`black`、`pyright`、`mypy`、`pytest`、`pip-audit`）：

- 传入 `--run-tools`（或 `--run-tools --tools lint,typecheck`）时真实执行非写入检查。
- 缺少配置或未安装二进制时，报告分别标记 `unconfigured` 或 `tool_unavailable`（未开启 `--run-tools` 时标记 `configured_not_run`），写入 `coverageGaps`，**绝不伪装为 `passed`**。
- 需要接入 Verification Policy 2 执行门禁时，运行 `starcode quality check --emit-execution-checks --json` 导出 `executionChecks` 数组。

## 3. 配置与受审计豁免（禁止内联忽略绕过）

通过 `starcode quality init` 生成 `.starcode/shared/context/quality-policy.json`（亦支持仓库根 `starcode.quality.json`）：

```json
{
  "schemaVersion": 1,
  "thresholds": { "maxFunctionLines": 60, "maxNestingDepth": 3, "maxParameters": 4 },
  "gate": {
    "failOn": "P1",
    "requiredTools": ["lint", "typecheck"],
    "failOnMissingRequiredTools": true,
    "minCoveragePercent": 80
  },
  "include": [],
  "exclude": ["**/*.d.ts", "**/*.min.*", "**/fixtures/**"],
  "waivers": [
    {
      "id": "W-LEGACY-PARSER-01",
      "ruleId": "function-length",
      "path": "src/parser.ts",
      "symbol": "parseStream",
      "maxMetric": 85,
      "reason": "状态机表驱动分支集中维护，计划在 v0.7 拆分协议层后移除",
      "approvedBy": "tech-lead",
      "expiresAt": "2027-03-31T00:00:00.000Z"
    }
  ],
  "tools": {}
}
```

- 不支持源码内联忽略注释，防止编码代理悄悄塞注释绕过门禁。
- 豁免禁止 `ruleId: "*"`，必须写明具体原因（不少于 8 字符）、审批人与有效 `expiresAt`；过期或实际指标突破 `maxMetric` 时自动失效并触发阻断。

## 4. 老项目迁移：Baseline / Ratchet 开启步骤

对已有巨型文件或历史技术债的老项目，无需一刀切停工重构：

1. **记录初始债务快照**：在项目根执行 `starcode quality baseline --write --reason "接入代码质量棘轮基线" --json`，生成 `.starcode/shared/context/quality-baseline.json`。
2. **日常增量与全仓防退化**：
   - 未触及或未恶化的历史违规标记为 `baselined`，`starcode quality check`、`starcode starps` 与 `workflow delivery check` 正常放行合规改动。
   - 一旦新增违规（`new`）或令存量文件/函数/Hook 指标进一步膨胀（`regressed`，例如 13,047 行文件涨到 13,048 行，或 222 个 `useState` 涨到 223 个），门禁立即阻断。
   - 凡改动触及高复杂度文件（`>=800` 行、函数 `>60` 行或高密度 Hook），`mandatoryReviewTargets` 会强制列出实测指标，独立复审必须核验修改意图与减负方向。
3. **单向收紧基线**：拆分或修复部分历史债务后，运行 `starcode quality baseline --ratchet --json` 自动降低或移除已改善条目（存在新增或恶化债务时 `--ratchet` 会拒绝写入）。
