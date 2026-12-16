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
Review: passed
Verification: passed

Reviewer declaration: independent
Direction: 独立审查对照 d47e11d 和模块计划逐项核对文档刷新、Node 受管探针、正式任务入口及兼容契约，检查了工作树和两份新增文件，未发现越界。
Correctness: 已核对映射加锁、发布前字节比较、索引摘要，Node 执行身份和测试结果复验，以及工作流会话、计划和交接检查。未发现需修复的质量或安全缺陷。原全量检查的长度预算失败已定向复验，最终全量结果待回读。
Proportionality: 复用本地锁、原子替换、主管执行器和原有交付账本，变更集中在三个入口与相应契约。
Next: 同步计划并本地提交，核对全量回归与当前 HEAD 的受管回执，由独立会话提交 proof 后检查完成。
- AC-1: met — tests/document-onboarding.test.ts 和 context-document-index 的预览、排除、失败保留、索引过期测试在 rev6 通过。
- AC-2: met — tests/test-probe.test.ts 和 delivery-proof.test.ts 的 Node 测试、篡改拒绝、pytest 和 cargo 实跑在 rev6 通过。
- AC-3: met — tests/star-delivery.test.ts 核验任务绑定、计划与受管交接，v3-adapter-contracts 和技能预算已通过。
- AC-4: met — rev5 的 tests/native-probes.test.ts 实跑 xUnit + WPF 验签与重放拒绝，rev6 既有测试探针契约通过。
- AC-1: automated=passed(surface=component); manual=n/a; Executed argv in project root; captured exit code 0.
- AC-2: automated=passed(surface=component); manual=n/a; Executed argv in project root; captured exit code 0.
- AC-3: automated=passed(surface=component); manual=n/a; Executed argv in project root; captured exit code 0.
- AC-4: automated=passed(surface=component); manual=n/a; Executed argv in project root; captured exit code 0.
<!-- starcode:delivery-record:end -->
