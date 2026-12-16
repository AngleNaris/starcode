<!-- starcode:context-document
{
  "schemaVersion": 1,
  "id": "v3-init-and-doc-protection",
  "title": "默认 V3 初始化、无写入预览、老文档映射与受管模式保护契约",
  "applicability": {
    "modules": ["v3-init-and-doc-protection", "onboarding", "adapters"],
    "paths": [
      "src/commands/init.ts",
      "src/commands/v3-init.ts",
      "src/commands/documents.ts",
      "src/system/document-onboarding.ts",
      "src/installers/mode-integrity.ts",
      "src/installers/mode-skills.ts",
      "src/installers/v3-adapter.ts",
      "src/installers/adapter-upgrade.ts"
    ]
  },
  "dependsOn": ["starcode-project"],
  "sections": [
    { "id": "onboarding-invariants", "title": "安全接入与零静默覆盖硬约束", "global": true },
    { "id": "default-v3-and-dry-run", "title": "默认 V3 锁定与 --dry-run 三层预览", "global": false },
    { "id": "doc-mapping-and-mode-digest", "title": "跨目录老文档无损映射与受管文件摘要保护", "global": false }
  ]
}
-->
<!-- starcode:section onboarding-invariants -->
# 默认 V3 初始化、无写入预览、老文档映射与受管模式保护契约

本模块规定将存量或新建项目安全接入 Starcode 的初始化权威策略、无写入预览报告、老文档跨目录无损映射以及受管模式文件/脚本的 SHA-256 防静默覆盖机制。

## 全局硬约束

- **API 与 CLI 默认锁定 V3**：无参调用 `init()` 或 `starcode init` 一律使用 journaled V3（Continuity）权威布局；仅当调用方显式传入 `--legacy` 时才进入旧 `state.json` 兼容路径。同时传入 `--v3` 与 `--legacy` 直接拒绝（`STARCODE_INIT_CONFLICTING_AUTHORITY`）。
- **预览绝对零写入**：`starcode init --dry-run --json` 禁止创建 `.starcode/`、修改任何宿主文件或改变既有治理状态，且报告必须明确区分「入口安装」、「文档访问映射」与「治理状态」三层。
- **老文档原位零改写**：项目原有文档保持原路径与原字节不变（`policy: "reference_originals_without_rewriting"`）；严禁自动向用户文档插入元信息注释、严禁静默搬迁目录、严禁把本地文档正文隐式写入 `.starcode/shared/`，且映射存在不等于文档内容已获任务批准。
- **受管模式与脚本禁止静默覆盖**：一旦检测到用户手工编辑过受管模式文件或脚本，必须拒绝静默覆盖并保留用户原件（抛出 `STARCODE_MODE_USER_MODIFIED` / `STARCODE_HOOK_USER_MODIFIED`），严禁通过删除校验标记绕过保护。
- **物理文件身份 64 位精确去重**：适配器规划与升级通过 `lstat(..., { bigint: true })` 计算 `inode:<dev>:<ino>` 物理键，防止 Windows 64 位相邻文件 ID 被 `Number` 舍入碰撞而误判共享目标。
<!-- starcode:section default-v3-and-dry-run -->
## 默认 V3 初始化与边界保护

核心实现位于 `src/commands/init.ts` 与 `src/commands/v3-init.ts`：

1. **权威解析（`resolveInitAuthority`）**：除显式 `options.legacy === true` 外均返回 `'v3'`。若目标目录已存在 `.starcode/schema.json`，`--legacy` 请求立即拒绝；若目标目录已存在 legacy 权威，V3 初始化直接返回 `STARCODE_LEGACY_AUTHORITY_PRESENT`，要求通过 `starcode migrate context` 分阶段迁移。
2. **V3 初始化事务（`initializeV3Project`）**：
   - 先调用 `discoverProjectDocuments(projectRoot)` 扫描原文档映射。
   - 检测 `ProjectProfile` 并通过 `initializeGreenfield` 原子化写入 `schema.json`（最终切换为 `v3_active`）、`shared/config.json`、`shared/context/project.json`、`teamPolicy` 与 runtime workspace binding。
   - 将文档映射表落盘至本地 `.starcode/local/document-map.json`（不污染 `.starcode/shared/`）。
3. **非 Continuity 草稿保护与空目录边界**：
   - `.starcode/` 仅含外部草稿且不含 Continuity 权威子目录时，交互式 `init` 询问是否移开并在成功后尽力将原草稿恢复至 `.starcode/local/`（未知顶层条目进入 `.starcode/local/preinit-scratch/`，与新生成内容冲突的项保留在备份目录而不静默覆盖），非交互返回 `STARCODE_V3_SCRATCH_TARGET_REQUIRES_CHOICE`。
   - 无 Git 且无项目证据的空目录在非交互脚本中须显式传入 `--empty`（或 `--yes`）方可初始化为通用项目。
   - 已有 V3 项目的交互式无参 `init` 自动引导至 `starcode upgrade` 菜单；非交互调用返回 `EXIT_ALREADY_INITIALIZED` 并保留既有隐私选择。

## `--dry-run` 三层只读预览报告

```bash
starcode init --dry-run --json
```

直接返回结构化三层报告且零写入退出（`EXIT_OK`）：

- `dryRun: true` 与 `authority: "v3"`（或显式 `--legacy` 时为 `"legacy"`）。
- `entryInstallation`：`{ status: "preview", platforms: <所选平台或 "none"> }`，明确入口安装尚未落盘。
- `documentAccess`：完整的 `ProjectDocumentMap`（原路径、SHA-256、字节数、推断角色与跳过项）。
- `governance`：`{ status: "not_modified" }`，明确未创建 actor、session、TaskRef 或 `.starcode/` 权威。
<!-- starcode:section doc-mapping-and-mode-digest -->
## 跨目录老文档无损映射与显式读取

核心实现位于 `src/system/document-onboarding.ts` 与 `src/commands/documents.ts`：

- **跨目录发现范围**：从项目根递归扫描全部目录（不限于 `docs/`，不对普通老文档施加 2 MiB 上限），仅排除依赖、构建产物与工具内部目录：`node_modules`、`vendor`、`dist`、`build`、`target`、`coverage`、`output`、`bin`、`obj`、`artifacts`、`publish`、`pack-staging`、`package-staging`、`.git`、`.starcode`、`.codex`、`.agents`、`.claude`、`.workbuddy`、`.cache`、`.venv`。
- **有界安全防护**：递归深度上限 `16`（超限记 `depth_limit`），文档映射默认访问 `20,000` 个目录项。预算耗尽时保留已发现文档并返回 `truncated: true`。每条 `scan_budget_remaining_siblings` 指出该目录中首个未扫描项，续扫范围包含它及排序在后的同级项，遇到符号链接不跟随并记录 `link_preserved`。
- **识别类型与角色**：纳入 `.md`、`.mdx`、`.rst`、`.adoc`、`.txt` 普通文件，逐文件流式计算 `sha256` 与 `bytes`，按路径语义分类为 `design`（匹配 `architect|design|spec|设计|架构`）、`entry`（匹配 `readme|guide|入门`）或 `reference`。
- **显式本地读取入口**：
  ```bash
  starcode documents --json
  starcode documents --read <original-relative-path> --json
  ```
  - 无 `--read` 时优先读取 `.starcode/local/document-map.json`（不存在则实时只读扫描）。
  - 指定 `--read <path>` 时先核对路径存在于原映射（否则抛 `STARCODE_DOCUMENT_NOT_MAPPED`），再实时重扫确认文件仍可用（否则抛 `STARCODE_DOCUMENT_UNAVAILABLE`），经 `proofFileBytes` 安全读取正文（上限 `2 MiB`、拒绝路径穿越与符号链接），并返回 `{ path, changed, content }`，通过对比原映射 `sha256` 明确告知文件是否已发生变化。

### 已有项目刷新

```bash
starcode documents refresh --dry-run --exclude "out/packages" --exclude "**/release-stage" --json
starcode documents refresh --apply --exclude "out/packages" --exclude "**/release-stage" --json
```

默认预览 added、changed、removed、skipped 和排除规则，不改映射。路径或 glob 相对项目根，匹配目录时剪枝。传入一组 --exclude 替换原自定义规则，省略则复用，--clear-excludes 清空自定义规则。预览不会保存这些参数。--apply 重新扫描，取得本地锁并在同目录原子替换，内容一致时 applied 为 false。原文和共享上下文保持原样。扫描截断或超深拒绝发布（STARCODE_DOCUMENT_SCAN_INCOMPLETE），此时先收窄扫描范围。映射缺失或损坏不会被静默重建。映射摘要参与上下文快照和缓存键，变化后旧游标返回 stale，需重新获取索引。排除只影响原文清单，不撤销 docs 中已声明的治理约束。

## 受管模式文件与脚本 SHA-256 摘要保护

核心实现位于 `src/installers/mode-integrity.ts`，应用于 `src/installers/mode-skills.ts` 与 `src/installers/v3-adapter.ts`：

1. **封签格式**：
   - 受管模式文件（`.agents/skills/*/SKILL.md`、`.dsh/skills/*/SKILL.md`、`.cursor/commands/*.md`、`.qoder/commands/*.md`、`.github/prompts/*.prompt.md` 及 V3 模式入口）由 `sealModeContent` 在文末附加 `<!-- starcode:generated-sha256 <64位十六进制> -->`。
   - 受管脚本/hook 文件由 `sealScriptContent` 在文末附加 `// starcode:generated-sha256 <64位十六进制>`。
2. **覆写前强校验（`assertModeUnmodified` / `assertScriptUnmodified`）**：
   - 仅在目标文件不存在、内容与目标完全一致、当前正文与文末封签 SHA-256 严格匹配，或内容恰好等于当前无签生成模板时允许自动更新。
   - 仅凭旧管理注释标记不足以证明用户未手工修改；只要内容与封签不符或为未知改动版本，立即拒绝写入并抛出 `STARCODE_MODE_USER_MODIFIED` 或 `STARCODE_HOOK_USER_MODIFIED`，完整保留用户原件。
3. **显式升级与物理去重**：
   - 需要更新受管适配器或模式文件时，必须成对执行预览与确认命令（必须在 `--platform <platform>` 与 `--all` 之间二选一）：先运行 `starcode adapter upgrade --platform codex --dry-run --json` 生成 staging 候选并人工对照合并，再传入同一平台目标加 `--confirm --operation-id <预览返回的 operationId> --session <有效会话 ID> --client <client>` 正式提交。
   - `planV3AdapterUpgradeFiles` 使用 `lstat(..., { bigint: true })` 生成精确 64 位 `inode:<dev>:<ino>` 键（见 `tests/adapter-inode-precision.test.ts`），彻底消除 Windows `project-only` 升级中相邻文件 ID 舍入误判导致的中断风险。

预览、正式初始化和直接 V3 入口都会先检查旧治理根。检测到治理标记或根链接即报告来源与目标，要求先迁移既有账本。
