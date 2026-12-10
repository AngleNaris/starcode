# Starcode 轻量行为回归与原测试防作弊护栏（Opt-In）

本目录沉淀纯 Node、零额外依赖的轻量行为回归骨架与原测试防作弊工具，仅用于测试与版本对照评估，不侵入 `src/` 核心运行时，也不会拖慢日常 `npm test`。

## 组件说明

- `immutable-test-guard.mjs`
  - `validateImmutableArgPaths` / `verifyWithImmutableTests`：逐段 `lstat` 拦截符号链接与目录 junction、用 `realpath` 校验真实路径严格落在冻结根目录内并做跨平台大小写折叠去重；复制工作区代码到隔离临时快照后以只读覆盖原测试并无 shell 执行，清理失败时显式抛错而不静默吞没。
  - `analyzeTestFileMetrics` / `inspectTestAssertionIntegrity`：基于纯 Node JS/TS 词法与结构分析（忽略字符串字面量、注释与正则内的伪造文本），按**单用例粒度**追踪断言数与套件/用例修饰符，拦截删除测试文件或基线用例、`describe.skip`/`it.skip`/`.only`、A 用例增断言掩盖 B 用例删断言、把唯一断言包成字符串以及恒真占位断言，同时放行合法新增测试与 `it.each`/`test.each` 参数化用例。
- `cases.json`：8 个冻结的 Arm-Neutral（中性评分）代表性行为场景。
  - 其中 `shared-owner-root-cause-fix` 标注为 `fixtureSource: "in_repo"`，自带仓内可复跑的 `samples/shared-owner-root-cause-fix/{seed,expected}` + `commandArgv` + `expectedOutcome`，在单测中实跑验证。
  - 其余 7 个场景明确标注 `fixtureSource: "external_harness"` 与外部夹具来源说明，作为离线中性评分契约。
- `validate-cases.mjs`：离线校验 `cases.json` 的结构完整性、夹具来源声明、路径安全性与中性评分约束。

## 防过拟合使用顺序

修改指引或模式模板前：先冻结 `cases.json` 与初始夹具 → 在非基准压测样例中复现行为缺陷 → 做最小规范修复 → 跑单测与离线护栏 → 按需 opt-in 跑真实宿主对比。本目录工具产出的是辅助评测证据，不替代 Starcode 权威交付门禁。
