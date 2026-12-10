<!-- starcode:context-document
{
  "schemaVersion": 1,
  "id": "portable-skill-runtime",
  "title": "便携类技能包与 Node 24.18.0 运行时契约",
  "applicability": {
    "modules": ["portable-skill-runtime", "packaging"],
    "paths": [
      "skills/starcode/**",
      "scripts/pack-skill.mjs",
      "scripts/pack-skill.ps1",
      "scripts/starcode-launcher.cs",
      "scripts/test-portable.mjs",
      "src/commands/self-test.ts",
      "src/system/installed-skills.ts",
      "assets/node-licenses/**"
    ]
  },
  "dependsOn": ["starcode-project"],
  "sections": [
    { "id": "runtime-invariants", "title": "运行时与分发硬约束", "global": true },
    { "id": "bundle-layout-and-launcher", "title": "技能包结构、启动器与 KSL 入口", "global": false },
    { "id": "integrity-and-offline-verification", "title": "清单完整性、离线自检与外部技能协同", "global": false }
  ]
}
-->
<!-- starcode:section runtime-invariants -->
# 便携类技能包与 Node 24.18.0 运行时契约

本模块规定 Starcode 作为公开类技能包的打包结构、自带 Windows x64 便携 Node `24.18.0` 运行时、无控制台桌面启动器、逐文件完整性自检以及与外部视觉技能的动态衔接边界。

## 全局硬约束

- **包内运行时唯一入口**：安装到宿主技能根 `<SKILL_ROOT>`（例如经 Shadow Manager 安装到各 Agent 技能目录的 `starcode/`）后，一切 CLI 与脚本调用必须从包内 `runtime/node.exe` 启动 `dist/cli.js`，禁止查询或回退到系统 PATH 中的全局 Node/npm；一旦 `<SKILL_ROOT>/skill-bundle.json` 存在，`skills/starcode/scripts/hooks.mjs` 强制忽略 `STARCODE_SKILL_DEV_ROOT` 并锁死包内运行时（仅无 `skill-bundle.json` 的纯源码开发态允许开发覆盖）。
- **零符号链接与纯生产依赖**：`scripts/pack-skill.mjs` 拒绝打包源中的任何符号链接或非普通文件；`payload/package.json` 剥离 `scripts` 与 `devDependencies`；仅递归复制生产依赖与匹配 `win32`/`x64`（或 `any`）平台的可选依赖。
- **每次构建独立输出目录**：打包器禁止递归删除调用方传入的 `--out` 目录，也不覆盖已存在的同名归档；每次构建先在 `stage-*` 临时目录完整组装，失败时只清理本轮自建 stage。
- **外部视觉技能零内嵌**：技能包仅打包 Starcode 本体与 `skills/starcode/`，不内嵌 `KasidiaSkills` 目录；`src/system/installed-skills.ts` 仅做只读探测，缺失时优雅降级。
- **信任边界声明**：`package-manifest.json`、`sourceDigest` 与外部 `build-summary.json` 哈希仅提供完整性校验，不等同于代码签名或发行者身份签名。
<!-- starcode:section bundle-layout-and-launcher -->
## 技能包目录与打包契约

打包入口为 `npm run pack:skill`（底层 `scripts/pack-skill.mjs`，需在真实 Windows x64 构建机执行且先运行 `npm run build`，默认内置当前构建机 Node `>=22.5.0`，当前交付绑定 Windows x64 Node `24.18.0`）。展开后的技能根 `payload/` 包含：

| 路径 | 职责与契约 |
|---|---|
| `SKILL.md`、`spec.json`、`callback.md`、`references/delivery-proof.md`、`scripts/{run,hooks,lib}.mjs` | 正式技能入口、KSL 预览工作流定义、回调自省协议与交付证据契约（源自 `skills/starcode/`） |
| `dist/` | `tsup` 编译产物，含 `cli.js`、`index.js` 以及 `execution/{worker,vitest-reporter,vitest-runner,vitest-launcher,ci-observer}.js` |
| `runtime/node.exe` 与 `runtime/LICENSE.txt` | 便携 Windows x64 Node `24.18.0` 可执行文件及对应许可证；许可证优先读取 `assets/node-licenses/v<version>/LICENSE.txt` 并以同目录 `provenance.json` 校验 SHA-256，支持 `--node-license` 覆盖 |
| `node_modules/` | 完整生产依赖闭环（`commander`、`js-tiktoken`、`jsonc-parser`、`pngjs`、`semver` 及其传递依赖） |
| `bin/starcode.exe` | 由 `scripts/starcode-launcher.cs` 经 `.NET Framework 4.0 csc.exe /target:winexe /optimize+` 编译的 Win32 GUI 子系统启动器（PE subsystem = `2`），不创建控制台黑框；按 Windows CRT 引号规则转义参数后直接调用 `CreateProcessW`（带 `CREATE_NO_WINDOW = 0x08000000`），透传标准输入/输出/错误句柄与子进程退出码，不经过 shell |
| `bin/starcode.cmd` | 供已有终端会话使用的批处理包装器，直接调用相对路径 `..\runtime\node.exe` 与 `..\dist\cli.js` 并透传 `%errorlevel%` |
| `skill-bundle.json` | 声明 `schemaVersion: 1`、`platform: "windows-x64"`、`runtimes` 与 `entrypoints.starcode` |
| `package-manifest.json` | 技能内完整性清单，记录产品/包版本、`buildCommit`、`buildDirty`、`files[]`（路径、字节数、SHA-256）及 `sourceDigest`（排除自身避免自哈希循环） |

归档外层（ZIP 根目录）额外写入一份覆盖内层 `package-manifest.json` 的外部清单，并在输出目录生成 `build-summary.json`，记录归档路径、文件数、字节数、归档 SHA-256、外部 `manifestSha256`、Node 版本与构建提交状态。

## KSL 可复查接入预览工作流

`skills/starcode/spec.json` 与 `skills/starcode/scripts/run.mjs` 提供接入前的只读预览闭环：

1. 在技能包外新建独立 `RUN` 目录，准备包含 `goal`、`projectRoot` 及可选 `expectedDocument` 的 `INPUT.json`。
2. 依次运行包内 Node 执行 `scripts/run.mjs start RUN INPUT.json`、`step RUN inspect`（通过包内 Node 调用 `init --dry-run --json` 导出 `preview.json`）、`step RUN validate`（程序校验 `V3` authority 与 `expectedDocument` 命中并生成 `report.json`）。
3. 收尾必须调用 `finish RUN`，再由当前 Agent 读取实物并按 `callback.md` 提交 `reply RUN RECEIPT.json` 完成 `INTENT` 意图自省。`complete` 仅证明本轮接入预览成立，绝不等同于项目已完成安装。
<!-- starcode:section integrity-and-offline-verification -->
## 运行时自检与便携离线验收

### `--self-test --json`（`src/commands/self-test.ts`）

便携包每次启用前执行自检，逐项断言：

- 当前 Node 版本满足 `>=22.5.0`，且 5 个核心生产依赖（`commander`、`js-tiktoken`、`jsonc-parser`、`semver`、`pngjs`）可由包内解析。
- 存在 `skill-bundle.json` 时必须同时存在合法的 `package-manifest.json`，校验 `sourceDigest === sha256(JSON.stringify(manifest.files))`。
- 递归扫描技能根全文件（仅允许额外出现 `package-manifest.json` 与 Shadow Manager 元数据 `.shadow-skill.json`），拒绝任何符号链接、大小写重复路径、路径穿越、未登记文件、字节数漂移或 SHA-256 篡改。
- 核对运行环境为 Windows x64 且 `process.execPath` 精确等于 `<SKILL_ROOT>/runtime/node.exe`。

### 空 PATH 离线便携测试（`scripts/test-portable.mjs`）

`npm run test:portable -- <build-summary.json>` 执行端到端隔离验收：

1. 校验 ZIP 归档的 SHA-256 与外部构建摘要的 `summary.sha256` 一致，解压至含中文和空格的临时目录，再校验解压后 ZIP 根目录 `package-manifest.json` 的 SHA-256 与 `summary.manifestSha256` 一致。
2. 清空 `PATH` 并移除 `NODE_PATH`、`NODE_OPTIONS`、`STARCODE_SKILL_DEV_ROOT` 环境变量。
3. 验证 0 符号链接、清单文件全集匹配、逐文件长度与 SHA-256 精确一致。
4. 验证 `--version --json`、`--self-test --json`、`bin/starcode.exe` PE 头 GUI 子系统字段（`= 2`）及 GUI 启动器实跑输出。
5. 在含中文和空格的临时项目内实测 `init --dry-run --json`（零写入、跨目录映射 `notes/design.md`）、`bin/starcode.exe init --platform codex --yes`（落盘 `v3_active` 且原文档一字未改），并断言 `status --brief --json` 返回可解析的真值状态。
6. 故意向 `dist/cli.js` 追加字节并验证 `--self-test --json` 立即返回 `status: "failed"`，随后还原并清理临时目录。

> 独立环境边界说明（不计入上述便携脚本 490 项断言）：未安装 Git 的离线环境仍支持初始化与状态查询；若使用进度页，依赖 Git 的字段会明确报告需要关注，不冒充就绪。

## 外部视觉技能动态协同（`src/system/installed-skills.ts`）

`starcode design context --json` 返回 `optionalSkills`（契约 `host-installed-optional-skills-v1`，降级策略 `graceful_builtin_contract`），全程使用 `lstat` 拒绝符号链接/目录联接，按宿主优先顺序只读扫描并明确区分 `missing`、`unreadable`、`symlink_rejected`、`incomplete` 与来源（`host` vs `project`）：

1. 环境变量显式路径：`STARCODE_SKILL_DIRS`（按平台分隔符拆分，`source: "host"`）。
2. 宿主级目录：用户主目录下的 `.gemini/config/skills`、`.agents/skills`、`.codex/skills`、`.claude/skills`、`.dsh/skills`（`source: "host"`）。
3. 项目级目录：`.agents/skills`、`.claude/skills`、`.codex/skills`、`.dsh/skills`（`source: "project"`；可执行探针与交付门禁默认仅信任 `host`，发现项目内同名副本时输出遮蔽诊断/拦截）。

依次探测 `develop-with-visual-spec`、`kasidia-frontend-law`、`kasidia-concept-law`、`kasidia-animation-law` 下的 `SKILL.md` 可读性并返回真实 `skillFile` 或明确的 `fallbackNotice`，保证有装即联动、未装即平滑降级。

归档逐文件写入，ZIP 条目统一使用正斜杠。打包器重开候选 ZIP，按工作区 dist 文件全集核对大小写和 SHA-256，并检查浏览器可执行文件名。全部通过后才替换发行候选。重建已有候选使用 `node scripts/pack-skill.mjs --out output/release --replace`。运行 `node scripts/test-portable.mjs output/release/build-summary.json --host-kfl` 可在中文空格目录和空 PATH 下追加真实宿主探针正反例。
