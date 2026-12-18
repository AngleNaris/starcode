# Starcode 0.6.14 发布

<!-- starcode:plan-baseline:start -->
AC-1 覆盖自 v0.6.13 至 fc26a30 的五项提交。依照 [工程约定](../engineering.md) 和 [便携包契约](portable-skill-runtime.md)，在既有依赖范围更新审计所需的补丁锁定值，通过类型检查、构建与测试后同步包版本、双语说明与项目进度。网站沿用首页进度、页脚与文档标题的静态版本标识，补齐双语临时目录命令索引并核对四页原有样式与显示结果，无新增交互。

升级测试的安装后故障注入应识别打包器添加的数字后缀，仍要求两处引用相同，保留原断言和超时。精简共享临时目录指引并刷新 Codex 与 Claude Code 入口，保留现有安全规则与八个平台的指引预算。复核候选差异和便携包，推送 main，验证远端检查、干净克隆和安装，再推送同一提交的标签。核对 GitHub Release 清单、归档及稳定目录签发，备份并更新本机既有安装。范围为包元数据、锁文件、版本文档、网站版本和命令文档、升级测试、临时目录共享指引、两份项目入口及本计划。保留现有平台和审批边界，不发布 npm、不改下游业务代码。无待定决策。
<!-- starcode:plan-baseline:end -->

<!-- starcode:delivery-record:start -->
Task: local:01MA3JSEF1E17HXHJSQ8Z2PX82
Plan version: 3
Review: stale
Verification: stale

Next: finish relevant verification, then review the complete module.
- AC-1: automated=passed(surface=component); manual=n/a; Executed argv in project root; captured exit code 0.
<!-- starcode:delivery-record:end -->
