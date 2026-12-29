# Starcode 当前进度

## 0.6.15

- 新增多语言代码质量度量与棘轮门禁：`starcode quality`（`check` / `baseline` / `init`）与 `starcode probe-quality` 自动检测文件规模（`>=800/1200/2500` 行）、函数规模（`>60/200` 行）、嵌套深度（`>3` 层）、参数个数（`>4` 个）、圈复杂度（`>15`）、UI 组件规模与 Hook 膨胀（`useState`/`useEffect`/依赖项）、重复代码块、未使用导入/空 `catch`/死代码、多生态风险依赖与项目原生工具链（诚实区分 `passed`/`failed`/`unconfigured`/`tool_unavailable`）。
- 修复 `starcode starps` 发现严重问题仍返回 0 的漏拦：新增 `quality` 扫描域与默认 `--fail-on P1` 阻断退出码（`4`），并与 `quality-baseline.json` 存量棘轮及带 `expiresAt` 的受审计豁免联动；`star --delivery` 在 `inspect`/`check`/`complete` 中自动执行变更集质量门禁并将高压力文件列入独立复审必检清单。

## 0.6.14

- 新增 `starcode temp create` 与 `starcode temp clean`。Codex 和 Claude Code 可凭创建标识清理本任务专用目录，通过校验后无需再次确认。宿主拒绝、已有目录和受保护文件仍受原有约束。
- 所有代码修改沿正式工作流执行。支持预览和刷新项目文档映射，新增 Node.js 测试、xUnit TRX 与 Windows WPF UI 自动化证据校验。
- 更新 Vite 和 semver 补丁版本。

## 0.6.13

- 支持 KFL 2.2 五类探针（含 `micro-geometry`）及补充探针回执校验，保持四类基础探针底线与旧回执兼容。
- 串行化本地运行时锁续租与释放，收紧技能预览与 CLI 参数边界。

## 0.6.12

- Starcode CLI 与技能命名统一，V3 初始化默认启用。
- 新增 Windows x64 便携技能包和离线自检。
- 加强 Windows 执行进程树回收、并发锁恢复及交付证据验证。
- Codex 等宿主按已安装技能动态衔接外部设计工作流。

检查入口见 [源码验证](verification.md)。本文件不记录渠道发布或目录签发状态。
