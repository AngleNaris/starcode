---
name: starcode
description: 接入和运行 Starcode 工程工作流，管理需求、模块计划、执行证据、独立复审与交付；已有任务沿原 TaskRef 接续，所有代码变更走正式工作流。
---

# Starcode

此技能公开分发，安装根为宿主 skills 目录下的 `starcode`。所有命令必须从包内运行时启动：

```powershell
& '<SKILL_ROOT>\runtime\node.exe' '<SKILL_ROOT>\dist\cli.js' --version --json
& '<SKILL_ROOT>\runtime\node.exe' '<SKILL_ROOT>\dist\cli.js' --self-test --json
```

工作目录设为目标项目根。`bin/starcode.exe` 是 Windows GUI 子系统的无控制台入口，透传参数和退出码；`bin/starcode.cmd` 供已有终端使用。宿主启动命令时启用 `windowsHide`。双击 `.cmd` 会由 Windows 创建终端，桌面入口使用 `.exe`。包内启动不查询系统 Node/npm，不要用全局同名命令替代。

先自检，失败则保留错误并修复包，不创建项目权威。下文把固定的包内 Node 和 CLI 路径简写为 `starcode`。

## 接入项目

读取项目入口、Git 状态、需求和已有会话。尚未初始化时先执行 `starcode init --dry-run --json`，检查入口安装、原文档映射、治理三层报告。文档保持原位置；映射不等于内容已获批准。确认目标项目后执行 `starcode init --platform <宿主>`，空项目显式加 `--empty`。API 和 CLI 默认 V3；只有明确兼容需求才使用 `--legacy`。模式文件被修改时保留原件，按升级候选显式合并，不能删除校验标记绕过保护。

可复查的预览工具遵循 [spec.json](spec.json)：输入 JSON 包含 `goal`、`projectRoot`，可选 `expectedDocument` 原相对路径。包外新建 RUN，依次执行包内 Node + `scripts/run.mjs start RUN INPUT.json`、`step RUN inspect`、`step RUN validate`、`finish RUN`。读取 `preview.json`、`report.json`，按 [callback.md](callback.md) 回传 `reply RUN RECEIPT.json`。每次收尾都要自省；`complete` 只证明本次预览，不表示项目已安装。返修按 `repairStep` 重跑，实物变化使旧证据失效。

## 工程执行与接续

所有代码变更都必须先建立或恢复正式工作流，小修也适用。新任务默认使用 `star` 的 `--delivery`，只读查询无需创建任务。实施前运行 `workflow show <TaskRef> --require-execution --session <id> --client <client> --json`，失败则停止改码。仅显式受管交接使用 `starsolo`，继承全部门禁。已安装入口和本包 CLI help 提供具体操作。

已有 `.starcode/schema.json` 时只读取一次 `starcode status --brief --json`；复用 TaskRef、session、policy、确认过的需求和计划。通过 `starcode context index --purpose <plan|implement|review|verify|handoff>` 按引用与版本读取约束。仅预览或分析时不创建 actor、会话或任务。

新建正式模块用 `workflow create star "<目标>" --delivery`。保留范围与验收 → 已确认模块计划及文件边界 → 实施 → 验证 → 独立复审 → 修复与复验 → 完工。`plan_only` 不授予实施权；已有 scope 与重对齐协议继续有效。模块计划和验收保留原 `docs/<module>.md`、原账本，不另建平行权威。

## UI 与完整视觉 Spec

UI 工作运行 `starcode design context --json`，读取 `optionalSkills` 返回的真实 `skillFile`；只调用已安装技能，不假定相邻目录存在。安装 `develop-with-visual-spec` 时完整执行其 G1 交互、G2 视觉依据和变更确认、实现、G3 视觉/旅程/数据/工程分别验收。从零项目按该技能完整开发阶段推进。

沿用既有体系走 Inherit；新方向走 Explore，在需要决定时提供方案并等待选择；单项素材走 Asset。读取已安装 KFL 的入口与工作流集成，保留操作频次分层、组件状态契约、全组件真实交互和逐像素检查。保留原 TaskRef、requirements、policy 和模块计划。技能缺失时明确报告并继续 Starcode 通用验收，不擅自安装或复制外部技能。

## 代码质量门禁与存量棘轮

`starcode quality check` 与 `starcode starps` 内置多语言（TS/JS/TSX/JSX/Vue/Rust/Python）结构质量度量与工具链探测：覆盖文件规模（`>=800/1200/2500` 行）、函数规模（`>60/200` 行）、嵌套深度（`>3` 层）、参数个数（`>4` 个）、圈复杂度（`>15`）、UI 组件规模（`>300` 行）与 Hook 密度（总 Hook `>15`、`useState >10`、`useEffect >6`、依赖项 `>8`）、重复代码块、未使用导入/空 `catch`/死代码及高危依赖。`starps` 非交互整改扫描默认按 `--fail-on P1` 在命中未纳管问题时返回退出码 `4`；缺少外部工具时如实报告 `tool_unavailable` / `unconfigured`，绝不假装通过。

老项目先执行 `starcode quality baseline --write` 建立棘轮基线（历史项未恶化放行，新增或恶化即阻断；减债后用 `--ratchet` 单向收紧）。豁免仅限策略文件声明且必带理由、审批人与有效 `expiresAt`，不支持源码内联忽略注释。详见 [代码质量与棘轮基线](references/code-quality.md)。

## 完工证据

正式模块交付必须登记受影响组件、代码路径、状态及对应测试，并通过变更文件的自动 `codeQuality` 棘轮门禁（可选运行 `probe-quality --file <input.json> --json` 将结构质量与工具链执行回执绑入 `proof.quality`）。通过 `probe-tests --file <input.json> --json` 生成测试报告：支持 Vitest 3（argv，捕获真实断言）、cargo、pytest、node（可选 stripTypes）和 xunit。原生框架核验受管运行结果，不推断断言数。见 [测试与证明](references/delivery-proof.md)。UI 每个受影响状态提供实际操作后的 PNG；门禁重新读取、解码，拒绝空白和跨状态复用像素。图片有效不等于审美通过，仍须亲自查看。

已安装宿主级 KFL 的 UI 任务通过 `starcode probe-kfl --manifest affected.json --json` 执行每个申报状态（默认仅信任宿主级安装，拒绝项目内遮蔽副本与符号链接，自动使用本次运行独占 `--output-root`）。每状态需有通过的交互断言、与账本一致的 PNG，以及 focus、action-hierarchy、overflow-occlusion、surface 四项基础探针通过记录（KFL 2.2 新增的 `micro-geometry` 等补充探针同样逐项校验失败与覆盖，旧四类回执继续兼容）。缺项、违规、工具实现被篡改或未测均阻断。将回执放入 `proof.kfl`，适用的既有 grid 回执放入 `proof.kfl.grid`。

证据结构和提交方法见 [references/delivery-proof.md](references/delivery-proof.md)。独立审查者在其独立上下文运行 `context session new --client <client> --reviewer-name <审查者标签> --json`，取得专属审查 actor/session，实施者身份不变。实际阅读需求、完整变更和证据后，以该会话提交 `workflow delivery <TaskRef> proof --file <proof.json> --expected-revision <n> --session <reviewer-session>`。审查身份必须不同于实施者，绑定当前 HEAD 和内容摘要；实施者自述 `reviewer: independent` 不能代替会话绑定。同机自建 `--reviewer-name` 仅证明会话与 actor 分离（`independenceLevel: "local_session_only"`，未做外部写隔离或密码学验证），仍须真实委派审查或接入外部验证回执。

运行 `delivery ... inspect` 查看缺口，`delivery ... check` 检查资格，再调用正式 complete；不得改账本绕过门禁。旧 policy 保留历史兼容语义，新模块使用正式入口。交付报告实际检查、失败和未覆盖项，并核实本任务子进程与端口已经退出。
