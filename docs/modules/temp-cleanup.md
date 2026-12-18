# 工作区临时产物清理

<!-- starcode:plan-baseline:start -->
从 Git 工作区根目录运行 `starcode temp create <path>`，为本任务独占新目录。测试、截图、构建及发布过程只把可丢弃的临时文件写入该目录。结束后用创建时返回的标识运行 `starcode temp clean <path> --id <id>`。校验通过即可清理，无需额外确认。

AC-1 要求先验证命令契约，再实现 CLI 和 Agent 指引，最后用真实 Git 目录验证创建、清理与拒绝路径。范围限于 CLI、模板、适配器、测试、文档和受管入口。沿用 [架构](../architecture.md) 中的平台边界及 [工程约定](../engineering.md)，依赖 Node、Git 与 Commander。既有目录、身份不匹配、受保护文件、跟踪文件、链接、路径越界和不明内容均拒绝。尊重宿主策略，禁止在拒绝后换工具重试。无待定决策。
<!-- starcode:plan-baseline:end -->

<!-- starcode:delivery-record:start -->
<!-- starcode:delivery-record:end -->
