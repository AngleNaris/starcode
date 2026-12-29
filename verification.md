# Starcode 0.6.15 源码验证

- `npm run check` 运行 lint、类型检查、构建、适配器验证、依赖审计及完整覆盖率测试。
- `node dist/cli.js quality check` 与 `node dist/cli.js starps` 验证内置多语言代码质量门禁、存量棘轮基线与非零阻断退出码。
- `node dist/cli.js --version` 和 `node dist/cli.js --self-test --json` 检查构建版 CLI。
- Windows x64 可用 `npm run pack:skill` 生成便携包，再用 `npm run test:portable` 验证归档、空 PATH 自检和篡改拒绝。打包器要求原生 Windows x64，不支持 macOS。

验证源码、验证某一个归档及发布渠道签发是独立步骤。
