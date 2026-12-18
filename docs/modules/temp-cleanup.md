# 工作区临时产物清理

<!-- starcode:plan-baseline:start -->
从 Git 工作区根目录运行 `starcode temp create <path>`，为本任务独占新目录。测试、截图、构建及发布过程只把可丢弃的临时文件写入该目录。结束后用创建时返回的标识运行 `starcode temp clean <path> --id <id>`。校验通过即可清理，无需额外确认。

AC-1 要求先验证命令契约，再实现 CLI 和 Agent 指引，最后用真实 Git 目录验证创建、清理与拒绝路径。范围限于 CLI、模板、适配器、测试、文档和受管入口。沿用 [架构](../architecture.md) 中的平台边界及 [工程约定](../engineering.md)，依赖 Node、Git 与 Commander。既有目录、身份不匹配、受保护文件、跟踪文件、链接、路径越界和不明内容均拒绝。尊重宿主策略，禁止在拒绝后换工具重试。无待定决策。
<!-- starcode:plan-baseline:end -->

<!-- starcode:delivery-record:start -->
Task: local:01MA3GQ0N862PDKFH92HHPHGTV
Plan version: 2
Review: passed
Verification: passed

Reviewer declaration: self
Direction: 从 cda5c87 到当前工作区逐文件检查计划、CLI 注册和 temp、共享指引及两类模板、适配器和两个托管文件、双语 README、工程约定与测试。只为新建专属目录免额外确认，宿主拒绝与历史目录保持原边界。
Correctness: 核对 Git 索引和暂存删除、标识绑定、全树预检、逐项重检和非递归删除。限可信工作区且写入已停止，不能判别普通日志中的秘密或抵御同权限恶意并发。两平台预览各一处，升级后 ready。未跑跨平台 CI。
Proportionality: 独立命令不解析任意 shell，不引入新依赖或权限配置。路径、文件类型、链接与身份检查直接对应误删风险。
Next: 提交并做独立复审和测试证据绑定。
- AC-1: met — tests/temp.test.ts 的 26 项实际 Git 目录与模板测试通过。正式验收含 CLI 和代理共 51 项通过。平台适配器 25 项通过，Windows 跳过 9 项。构建 CLI 创建并清理 .codex/test-cleanup-01ma3gq0，复查目标不存在。
- AC-1: automated=passed(surface=component); manual=n/a; Executed argv in project root; captured exit code 0.
<!-- starcode:delivery-record:end -->
