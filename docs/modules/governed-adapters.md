# 文档映射、Node 证明与正式工作流

<!-- starcode:plan-baseline:start -->
目标是让已有项目可以安全刷新文档，让 Node 内置测试产生可复验的证明，并让每次代码修改进入正式交付流程。范围限 Starcode，不改下游、重写历史策略或推送。

依据 docs/architecture.md，命令层负责路由，system 负责本地发现与受管执行，context 校验证据和快照，安装器和技能统一入口。沿用现有仓库锁、原子写、受管签发和版本化策略。没有独立的架构目录或待决架构问题。

1. AC-1 用现有项目验证映射增删改预览、排除、原子发布、失败保留原映射及旧索引失效。
2. AC-2 在测试探针和 proof 端接入 Node 原生测试与 TypeScript 去类型选项。实跑验证结果、空集、篡改与身份，核实 pytest 并列明支持范围。
3. AC-3 让所有代码变更默认走 star --delivery，校验执行前提，保留只读入口与有计划的正式交接。更新引导、技能、帮助和契约。
4. AC-4 复验 xUnit、WPF 和已有框架，运行项目门禁，完成独立审查、签发与本地提交。真实桌面与工具链受主机限制，缺失时明示未验证。

风险包括扫描不完整、旧报告重放和旧任务兼容。发布不完整结果、接受无执行身份的报告或默许无任务改码均不符合验收。历史任务继续执行原有策略。无需 OS 写入拦截。

implementationScope 的 include 为 `docs/modules/governed-adapters.md`、`项目进度.html`、`AGENTS.md`、`CLAUDE.md`、`README*.md`、`docs/**/*.md`、`skills/starcode/**/*.md`、`src/cli.ts`、`src/commands/*.ts`、`src/context/*.ts`、`src/runtime/*.ts`、`src/system/*.ts`、`src/installers/*.ts`、`src/templates/**/*.ts`、`src/probe-assets/execution/*`、`tests/**/*.ts`、`tests/fixtures/**/*.json`、`tests/fixtures/**/*.mjs`、`tsup.config.ts`。exclude 与 modules 均为空。
<!-- starcode:plan-baseline:end -->

<!-- starcode:delivery-record:start -->
Task: local:01M9ZY9G5NQ40G4G7JM4C8HK22
Plan version: 2
Review: stale
Verification: stale

Next: finish relevant verification, then review the complete module.
<!-- starcode:delivery-record:end -->
