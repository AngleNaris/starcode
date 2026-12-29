# starcode 开发文档

这里记录当前实现的稳定契约。历史 MVP 计划、一次性审核报告和已完成的网站计划不再保留在仓库中。

## 信息来源

发生冲突时，按以下优先级判断：

1. `src/` 中的 schema、CLI 注册和运行时代码。
2. 对应的自动化测试。
3. `README.md` 与 `README.en.md` 的公开使用说明。
4. 本目录中的开发说明。

文档不能把计划中的功能写成已支持，也不能用旧测试数量或版本号证明当前状态。

## 文档索引

### 核心入口与四大升级声明式契约（`loadContextDocuments` 可自动发现）

| 文档 | 声明式 ID | 内容 |
|---|---|---|
| [PROJECT.md](./PROJECT.md) | `starcode-project` | 项目定位、整体架构、构建/打包命令、零退役名称与安全红线（唯一事实入口） |
| [modules/portable-skill-runtime.md](./modules/portable-skill-runtime.md) | `portable-skill-runtime` | 公开类技能包、便携 Windows x64 Node 24.18.0、GUI 启动器、离线自检与外部视觉技能协同 |
| [modules/delivery-hard-gates.md](./modules/delivery-hard-gates.md) | `delivery-hard-gates` | 程序化反偷懒交付硬门禁、Vitest 3 真实断言与 cargo、pytest、node、xunit 测试探针、PNG 去重、KFL 探针与独立复审会话 |
| [modules/windows-process-supervision.md](./modules/windows-process-supervision.md) | `windows-process-supervision` | 独立 supervisor、Windows Job Object 进程树强清理、无黑框启动器与原子文件/锁恢复 |
| [modules/v3-init-and-doc-protection.md](./modules/v3-init-and-doc-protection.md) | `v3-init-and-doc-protection` | 默认 V3 初始化、`--dry-run` 三层预览、老文档跨目录无损映射与受管模式 SHA-256 保护 |
| [modules/code-quality-gates.md](./modules/code-quality-gates.md) | `code-quality-gates` | 多语言代码质量度量引擎、工具链自动探测、受审计豁免、baseline/ratchet 棘轮、`starps` 默认阻断与交付自动质量门禁 |

### 既有专题契约与进度基线

| 文档 | 内容 |
|---|---|
| [PROGRESS.md](../PROGRESS.md) | 当前四大升级进度、诚实验证基线与发布/推广 P0/P1 待办 |
| [verification.md](../verification.md) | 本轮升级验证原始摘要与证据文件索引 |
| [architecture.md](./architecture.md) | Continuity 权威模型、目录、Task Aggregate 和一致性 |
| [workflows.md](./workflows.md) | 模式、工作流状态、治理门禁与团队协作 |
| [project-intelligence.md](./project-intelligence.md) | 项目检测、设计资产扫描、有界上下文索引与 preseason |
| [platform-adapters.md](./platform-adapters.md) | 八个平台的 bootstrap、能力差异与边界 |
| [12-lifecycle.md](./12-lifecycle.md) | 初始化、会话、任务、恢复和迁移生命周期 |
| [engineering.md](./engineering.md) | 开发原则、验证要求和代码地图 |

许可证文本保存在仓库根目录的 [`LICENSE`](../LICENSE)。

## 维护规则

- 新文档优先更新现有专题，不创建新的阶段计划副本。
- 已完成计划应删除；仍有长期价值的决策应写成当前约束。
- 仅在真实宿主验证完成后更新平台能力声明。
- 命令示例必须能在当前 `src/cli.ts` 中找到对应入口。
