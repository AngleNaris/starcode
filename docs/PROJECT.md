<!-- starcode:context-document
{
  "schemaVersion": 1,
  "id": "starcode-project",
  "title": "Starcode 项目总览与唯一事实入口",
  "applicability": {
    "modules": ["starcode-core", "project"],
    "paths": [
      "package.json",
      "src/cli.ts",
      "AGENTS.md",
      "README.md",
      "docs/README.md",
      "skills/starcode/SKILL.md",
      "PROGRESS.md",
      "verification.md"
    ]
  },
  "dependsOn": [],
  "sections": [
    { "id": "global-invariants", "title": "全局不变量与安全红线", "global": true },
    { "id": "positioning-and-architecture", "title": "项目定位与整体架构", "global": false },
    { "id": "build-and-packaging", "title": "构建、验证与便携技能包命令", "global": false }
  ]
}
-->
<!-- starcode:section global-invariants -->
# Starcode 项目总览与唯一事实入口

本文是 Starcode 本体仓库（`<WORKSPACE>`）的顶层事实入口与声明式契约根文档（`document:starcode-project`）。既有专题契约保留原位并按需引用，不建立平行状态账本；当前实施进度与验证基线见 [PROGRESS.md](../PROGRESS.md)，本轮升级验证归档见 [verification.md](../verification.md)。

## 权威信息来源优先级

发生描述冲突时，按以下顺序裁决：

1. `src/`、`scripts/` 与 `skills/starcode/` 中的实际 schema、CLI 注册、运行器与打包实现。
2. `tests/` 中的自动化契约、回归与便携验证测试。
3. 本入口文档（`docs/PROJECT.md`）及 `docs/modules/` 下的声明式模块契约。
4. `docs/` 既有专题文档与 `README.md` / `README.en.md` 公开说明。

## 零退役名称与隐私/安全红线

- **零退役品牌名**：仓库内所有源码、模板、CLI 命令、状态目录（`.starcode/`）、环境变量（`STARCODE_*`）、文档、测试及文件路径统一使用 `Starcode` / `starcode`。`tests/brand-contract.test.ts` 对全仓（仅排除 `.git`、`node_modules` 并跳过符号链接）执行零命中拦截，严禁在任何正文、示例或变更说明中重新引入已退役品牌标识。
- **共享文本零隐私泄露**：所有 `docs/` 下的声明式契约与可共享文档必须通过 `src/context/privacy.ts` 的 `scanSharedText` 扫描。严禁写入本机绝对路径（Windows 盘符路径或类 Unix 用户/临时目录路径）、真实邮箱、私钥块、Cookie/认证头或具名密钥赋值；统一使用仓库相对路径或 `<WORKSPACE>/...`、`<SKILL_ROOT>/...` 语义占位符。
- **外部视觉技能只读动态衔接**：Starcode 本体保持纯净独立，绝不内嵌任何外部 `SKILL` 目录，也不写死仓外相对路径。涉及 UI 工作时通过 `starcode design context --json` 的 `optionalSkills` 字段只读检测项目级与宿主级已安装技能（`develop-with-visual-spec`、`kasidia-frontend-law`、`kasidia-concept-law`、`kasidia-animation-law`）；已安装则动态衔接完整视觉规格与审核流程，缺失时清晰提示并优雅降级至 Starcode 本体通用验收契约，绝不擅自安装或复制外部技能。
- **治理与发布边界**：受管任务以 `.starcode/` 权威和公共 CLI 变更协议为准，不手改运行时治理状态、不绕过 revision/operation/delivery 门禁；任何 `git push`、npm 发布或对外分发必须获得明确授权。
- **本体通用 UI 验收底线**：UI 改动必须实际查看运行界面像素截图并执行受影响交互，截图失败或未实测不得宣称完成；非移动 GUI 仅按支持的桌面窗口范围验收；保留语义与既有焦点反馈，不因通用阈值机械追加外框或装饰元素。
<!-- starcode:section positioning-and-architecture -->
## 项目定位

Starcode（版本 `0.6.15`，许可 `AGPL-3.0-only`）是公开类技能包形态的 AI 编码代理工程治理与规格驱动 CLI 框架：

- **公开技能分发形态**：以 `skills/starcode/` 为正式技能入口，通过 `scripts/pack-skill.mjs` 打包为自带 Windows x64 便携 Node `24.18.0` 运行时的独立归档，经 Shadow Manager `skills` 体系安装到各 Agent 宿主技能目录（`<HOST_SKILLS_DIR>/starcode`），目标机器无需预先安装系统 Node 或 npm。
- **本地优先 Continuity 运行时**：改码默认走正式交付，提供 `star`、`starba`、`starteam`、`starps`、`starsolo` 五种模式入口，统一管理跨会话 `TaskRef`、结构化需求/计划/范围、有界上下文索引（`context-index-v1`）、交付硬门禁、独立复审会话、进程树托管执行与本地只读进度页（`项目进度.html`）。
- **多宿主静态适配**：支持 Claude Code、Cursor、Codex（桌面端/CLI/IDE）、GitHub Copilot、ZCode、Kimi Code、Qoder 与 DeepSeek Harness 八个平台的受管 bootstrap 与模式入口，并确保任务权威仅存于 `.starcode/`。
- **外部视觉技能协同**：独立对接 `KasidiaSkills` 外部视觉技能工作区（优先 `develop-with-visual-spec` 与 `kasidia-frontend-law`），在保留原 `TaskRef`、绑定模块计划（`docs/<module>.md`）、policy 与交付账本的前提下叠加 G1/G2（Inherit/Explore）/实现/G3 视觉与交互规范。

## 整体架构与模块地图

| 目录 / 入口 | 职责 | 权威文档 |
|---|---|---|
| `skills/starcode/`、`scripts/pack-skill.*`、`scripts/starcode-launcher.cs` | 公开类技能入口、KSL 预览工作流、便携 Node 24.18.0 打包器与无控制台 GUI 启动器 | [便携技能包与运行时契约](./modules/portable-skill-runtime.md)、[SKILL.md](../skills/starcode/SKILL.md) |
| `src/context/delivery-proof.ts`、`src/commands/star-delivery.ts`、`src/commands/quality.ts`、`src/system/code-quality*.ts`、`src/commands/test-probe.ts`、`src/commands/kfl-probe.ts`、`src/commands/context.ts` | 反偷懒程序化交付硬门禁、多语言代码质量与棘轮基线门禁、Vitest 3 真实断言与 cargo、pytest、node、xunit 测试探针、PNG 去重与 KFL 探针、独立复审会话 | [代码质量与自动门禁契约](./modules/code-quality-gates.md)、[交付硬门禁与独立复审契约](./modules/delivery-hard-gates.md)、[delivery-proof.md](../skills/starcode/references/delivery-proof.md) |
| `src/runtime/windows-job.ts`、`src/runtime/execution-*.ts`、`src/runtime/atomic-file.ts`、`src/runtime/local-lock.ts` | 独立 supervisor 有界执行、Windows Job Object 进程树托管与原子文件/锁恢复 | [Windows 进程树托管与执行器契约](./modules/windows-process-supervision.md) |
| `src/commands/init.ts`、`src/commands/v3-init.ts`、`src/commands/documents.ts`、`src/system/document-onboarding.ts`、`src/installers/mode-integrity.ts`、`src/installers/v3-adapter.ts` | 默认 V3 初始化、`--dry-run` 三层预览、老文档跨目录无损映射与受管模式/脚本 SHA-256 保护 | [V3 初始化与文档保护契约](./modules/v3-init-and-doc-protection.md) |
| `src/context/`、`src/team/`、`src/runtime/` | Continuity Task Aggregate、有界上下文索引、durable operation、隐私门禁、Secrets 与 transport | [architecture.md](./architecture.md)、[workflows.md](./workflows.md)、[12-lifecycle.md](./12-lifecycle.md) |
| `src/system/`、`src/installers/`、`src/templates/` | 项目画像检测、设计策略、可选技能动态检测、八平台适配器与模式模板 | [project-intelligence.md](./project-intelligence.md)、[platform-adapters.md](./platform-adapters.md)、[engineering.md](./engineering.md) |

## 既有文档复用约定

- 历史已稳定专题文档继续承担原始深度规范职责，见 [docs/README.md](./README.md) 索引表。
- 新增四大升级核心契约统一沉淀在 `docs/modules/` 下并以 Starcode 声明式头标注模块、路径与依赖，供 `loadContextDocuments` 与 `starcode context index` 精确按需发现。
- 项目当前阶段进展、验证数据与发布/推广待办统一维护在 [PROGRESS.md](../PROGRESS.md)，不在多份文档中重复抄录易过期的统计数字。
<!-- starcode:section build-and-packaging -->
## 构建、验证与便携技能包命令

以下脚本与 CLI 入口均与当前 `package.json` 及 `src/cli.ts` 对齐（开发机要求 Node.js `>=22.5.0`）：

```bash
# 开发构建与基础检查
npm run build                         # tsup 编译 CLI、index 与 execution worker/probe 入口
npm run typecheck                     # tsc --noEmit 类型检查
npm run lint                          # biome check src tests
npm run format                        # biome format --write src tests
npm run test:dist                     # 校验 dist 生成的平台适配器

# 定向与完整测试（按需从最窄范围开始）
npx vitest run tests/brand-contract.test.ts     # 全仓零退役名称防回退检查
npx vitest run tests/<affected-file>.test.ts    # 受影响契约测试
npm run check                                   # 顺序执行 lint、typecheck、build、test:dist、audit、coverage
npm run check:windows                           # Windows 构建与锁契约回归
npm run test:windows-smoke                      # Windows 真实 shell smoke

# Windows x64 便携类技能包打包与空 PATH 离线验证
npm run pack:skill -- --out output/release      # 产出便携 ZIP、展开 payload、双清单与 build-summary.json
npm run test:portable -- output/release/build-summary.json  # 空 PATH + 中文空格目录离线实测与篡改拒绝
```

## 便携包安装后的日常只读核验入口

通过 Shadow Manager 安装到 `<SKILL_ROOT>` 后，所有调用固定指向包内运行时，不查询系统 Node/npm：

```powershell
& '<SKILL_ROOT>\runtime\node.exe' '<SKILL_ROOT>\dist\cli.js' --version --json
& '<SKILL_ROOT>\runtime\node.exe' '<SKILL_ROOT>\dist\cli.js' --self-test --json
& '<SKILL_ROOT>\runtime\node.exe' '<SKILL_ROOT>\dist\cli.js' init --dry-run --json
& '<SKILL_ROOT>\runtime\node.exe' '<SKILL_ROOT>\dist\cli.js' documents --json
```

桌面无控制台调用使用 `<SKILL_ROOT>\bin\starcode.exe`；已有终端交互可使用 `<SKILL_ROOT>\bin\starcode.cmd`。
