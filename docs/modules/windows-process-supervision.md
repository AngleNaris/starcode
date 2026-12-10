<!-- starcode:context-document
{
  "schemaVersion": 1,
  "id": "windows-process-supervision",
  "title": "Windows Job Object 进程树托管与无黑框执行器契约",
  "applicability": {
    "modules": ["windows-process-supervision", "runtime-execution"],
    "paths": [
      "src/runtime/windows-job.ts",
      "src/runtime/execution-runner.ts",
      "src/runtime/execution-worker.ts",
      "src/runtime/execution-protocol.ts",
      "src/runtime/atomic-file.ts",
      "src/runtime/local-lock.ts",
      "scripts/starcode-launcher.cs"
    ]
  },
  "dependsOn": ["starcode-project"],
  "sections": [
    { "id": "supervision-invariants", "title": "进程树托管与零残留硬约束", "global": true },
    { "id": "supervisor-and-job-object", "title": "有界执行协议与 Windows Job Object 实现", "global": false },
    { "id": "windowless-and-fs-resilience", "title": "无黑框启动器与 Windows 文件系统韧性", "global": false }
  ]
}
-->
<!-- starcode:section supervision-invariants -->
# Windows Job Object 进程树托管与无黑框执行器契约

本模块规定 Starcode 有界命令执行器、Windows Job Object 全进程树清理机制、无控制台桌面启动器以及 Windows 原子文件替换与锁恢复的稳定性边界。

## 全局硬约束

- **分平台与分阶段的清理保证**：任何经 `runBoundedCommand` 启动的受管执行在正常退出、超时、显式取消、输出超限或调用方意外断开时均执行有界清理，并按实际分支区分保证边界：① **Windows 已启动 Job**：终止整个 Job Object 并核验活动进程归零，未确认归零时 `cleanupConfirmed` 为 `false` 且结果强制降级为 `interrupted` / `cleanup_unconfirmed`，绝不冒充 `succeeded`；② **Windows 启动前与异常回执**：在目标进程尚未启动（缺少 `job-started.json`）即中止或异常时，回执可将 `cleanupConfirmed` 记为 `true`（同时 `started: false`）；③ **POSIX 原进程组**：仅向原进程组发送信号并探测其存活，不涵盖已另建会话的后代进程。
- **禁止无认证 PID 强杀与自动重放**：控制通道仅接受携带 64-hex 随机凭据的 loopback HTTP 认证请求；取消由持有句柄的活跃 supervisor 执行，不退回纯 PID 猜测强杀。`request.json` 以独占标志（`flag: "wx"`）写入，`spawn-intent.json` 落盘后故障恢复只读检查，绝不自动重放可能有副作用的命令。
- **全链路无黑框**：Windows 侧所有受管进程启动（supervisor worker、PowerShell Job helper、`CreateProcessW` 业务目标进程、打包与便携测试子进程以及 GUI 启动器）均隐藏控制台窗口，不向用户桌面弹出闪退黑框。
- **不经 shell 拼接参数**：目标进程与 GUI 启动器均以数组参数按 Windows CRT 引号规则转义后直接传给 `CreateProcess`，杜绝 shell 注入与空白/中文路径截断。
<!-- starcode:section supervisor-and-job-object -->
## 独立 Supervisor 有界执行协议

核心实现位于 `src/runtime/execution-runner.ts`、`src/runtime/execution-worker.ts` 与 `src/runtime/execution-protocol.ts`：

1. **输入与目录防逃逸**：校验 `runId` 格式、`timeoutMs`（`1..2_147_480_000`）与 `maxOutputBytes`（`1..8 MiB`），解析项目真实根目录并拒绝运行回执目录中混入符号链接（`STARCODE_RUN_DIRECTORY_SYMLINK`）。
2. **命令摘要与独占请求**：计算 `commandDigest = sha256(JSON.stringify({ cwd, argv, timeoutMs }))`，生成唯一 `executorId`（ULID）与 32 字节随机访问令牌，独占写入 `request.json`。
3. **分离式监督进程**：以 `detached: true`、`windowsHide: true` 与 IPC 通道拉起独立 `dist/execution/worker.js`。即使外层 CLI 被强杀，supervisor 仍保持超时看门狗与清理职责；当 IPC `disconnect` 触发时，supervisor 立即进入 `invoker_disconnected` 清理分支。
4. **认证控制面**：supervisor 监听随机 loopback 端口（`127.0.0.1:0`），写出 `control.json` 并上报 `ready`；外层仅在 `onReady` 持久化前置账本后调用 `POST /start` 启动真实命令。后续可通过 `inspectBoundedRun`（`GET /inspect`）与 `cancelBoundedRun`（`POST /cancel`）安全查询或取消，所有响应均以常量时间比对校验令牌并核对 `runId`/`executorId`/`commandDigest`。
5. **输出与时间双预算**：`stdout` + `stderr` 总字节超过 `maxOutputBytes` 时置 `outputTruncated: true` 并触发 `output_limit` 停机；超时触发 `deadline` 停机；终态结果经原子替换写入 `result.json`。

## Windows Job Object 强清理机制（`src/runtime/windows-job.ts`）

针对 Windows 上常规 `child.kill()` 无法可靠清理孙进程和后台服务的问题，Windows 分支使用系统绝对路径下的 `WindowsPowerShell/v1.0/powershell.exe`（基于 `SystemRoot`，`-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass` + `windowsHide: true`）加载内联 Win32 P/Invoke `StarcodeJob`：

1. **不可继承 Job 与随关闭自毁**：调用 `CreateJobObject` 并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000)`；即便 helper 自身被外部意外终止，内核也会自动清空整个 Job 内所有后代进程。
2. **挂起创建消除竞态**：调用 `CreateProcess` 时同时启用 `CREATE_NO_WINDOW | CREATE_SUSPENDED (0x08000004)`，确保子进程在尚未执行任何用户代码前就被 `AssignProcessToJobObject` 纳入托管。
3. **先入组后恢复**：入组成功后写入 `job-started.json`（含根子进程 PID），随后调用 `ResumeThread` 放行；若入组前任一步失败，则在 `finally` 中直接 `TerminateProcess` 防止悬挂。
4. **清理分支与确认边界**：
   - **Windows 已启动 Job**：以 25ms 步进轮询目标退出、同目录 `cancel` 信号文件、父 supervisor 进程退出（`parent.HasExited`）以及绝对过期时间 `expires`。任一条件触发退出循环后，先读取根进程退出码，再调用 `TerminateJobObject(job, 125)`，并在最多 3 秒内循环查询 `QueryInformationJobObject` 确认 `accounting.active === 0`；只有活动进程数确认为 `0` 才写入 `cleanupConfirmed: true` 至 `job-result.json`。本轮 Windows 实机 `timeout` / `cancel` / `root_exit` 三种探针均已验证受管后代进程退出与监听端口拒绝连接。
   - **Windows 启动前与异常回执**：若在写入 `job-started.json`（目标进程实际启动）之前即遇到取消或异常分支，helper 写出 `job-result.json` 时可根据缺少 `job-started.json` 标记 `cleanupConfirmed: true`，并由外层读取为 `started: false`，避免将未启动的失败误判为残留活动进程。
   - **POSIX 原进程组**：非 Windows 平台以 `detached: true` 建立独立进程组，终止时对 `-child.pid` 依次发送 `SIGTERM` 与 `SIGKILL` 并轮询探测原进程组存活；该保证仅覆盖原进程组，不涵盖已自行脱离并另建会话的后代进程。
<!-- starcode:section windowless-and-fs-resilience -->
## 无黑框桌面启动器（`scripts/starcode-launcher.cs`）

- 便携包内 `bin/starcode.exe` 编译为 Win32 GUI 子系统可执行文件（`/target:winexe`，PE Optional Header Subsystem 字段为 `2`）。
- 启动时根据自身目录定位 `..\runtime\node.exe` 与 `..\dist\cli.js`，使用 Windows CRT 引号规则逐项转义全部 CLI 参数，以 `CREATE_NO_WINDOW (0x08000000)` 直接 `CreateProcessW` 拉起包内 Node，继承标准输入/输出/错误句柄并原样等待返回退出码。
- 与 `bin/starcode.cmd` 分工明确：桌面/无头宿主及自动化调用固定使用 `bin/starcode.exe`（或包内 `runtime/node.exe` + `windowsHide: true`），避免闪现终端窗口；已有交互终端可直接使用 `bin/starcode.cmd`。

## Windows 文件系统与锁韧性加固

- **原子替换重试（`src/runtime/atomic-file.ts`）**：Windows 在并发读句柄或安全软件短暂占用目标文件时可能对 `rename` 返回 `EACCES`/`EBUSY`/`EPERM`。`replaceFileAtomically` 在 Windows 上执行线性退避重试（默认 `maxAttempts = 12`、`retryDelayMs = 25`），保障 `result.json`、受管状态及 `src/runtime/local-lock.ts` 锁 owner 文件替换在崩溃恢复边界（write-after）不因瞬时句柄冲突误败。
- **64 位文件物理身份精度**：Windows NTFS 64 位文件 ID 超出 IEEE-754 安全整数范围后若以普通 `Number` 比较会产生相邻文件碰撞；适配器物理去重已改用 `lstat(..., { bigint: true })`（详见 `v3-init-and-doc-protection` 契约与 `tests/adapter-inode-precision.test.ts`）。
