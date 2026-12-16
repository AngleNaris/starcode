<!-- starcode:context-document
{
  "schemaVersion": 1,
  "id": "delivery-hard-gates",
  "title": "程序化反偷懒交付硬门禁与独立复审契约",
  "applicability": {
    "modules": ["delivery-hard-gates", "verification", "review"],
    "paths": [
      "src/context/delivery-proof.ts",
      "src/context/star-delivery-runtime.ts",
      "src/context/verification-record.ts",
      "src/commands/star-delivery.ts",
      "src/commands/test-probe.ts",
      "src/commands/kfl-probe.ts",
      "src/commands/context.ts",
      "src/system/tdd-evidence.ts",
      "src/system/xunit.ts",
      "src/runtime/trx.ts",
      "src/system/wpf.ts",
      "src/system/managed-probe.ts",
      "src/system/probe-image.ts",
      "src/probe-assets/execution/wpf.ps1",
      "src/system/vitest-launcher.ts",
      "src/system/vitest-assertion-runner.ts",
      "src/system/vitest-evidence-reporter.ts",
      "skills/starcode/references/delivery-proof.md"
    ]
  },
  "dependsOn": ["starcode-project", "windows-process-supervision"],
  "sections": [
    { "id": "gate-invariants", "title": "交付硬门禁全局约束与信任边界", "global": true },
    { "id": "proof-and-probes", "title": "交付证据结构、真实断言探针与 UI/KFL 校验", "global": false },
    { "id": "independent-reviewer-session", "title": "独立复审会话与提交协议", "global": false }
  ]
}
-->
<!-- starcode:section gate-invariants -->
# 程序化反偷懒交付硬门禁与独立复审契约

本模块规定新建文档绑定模块交付任务（`starcode workflow create star "<目标>" --delivery`，planning policy 3）的程序化交付硬门禁，防止手填假测试、零断言假绿、复用空白截图以及实施者自审冒充独立复审。

## 全局约束与兼容边界

- **适用范围**：通过 `workflow create star "<目标>" --delivery` 创建的新正式模块交付任务强制适用 `deliveryProof` 门禁；受管 `solo_handoff` 继承同一门禁。历史 planning policy 1/2 保留原有兼容语义，不追溯升级。所有代码变更都必须先进入正式工作流。
- **每次检查重读实物**：`verifyDeliveryProof` 在提交 `delivery ... proof`、`delivery ... inspect`、`delivery ... check` 与完工阶段均从磁盘重读并校验 SHA-256、执行回执、PNG 解码数据与宿主实时已安装技能摘要；任何代码 `HEAD`、受影响文件、证据文件或已安装 KFL 工具变化都会立即触发 stale 阻断。
- **证据隔离路径**：测试报告、截图、复审 JSON 与 proof 输入存放在 `.starcode/local/evidence/`，避免证据自身污染代码内容摘要（`changeDigest`）。所有证据路径必须为项目内安全相对路径且禁止符号链接。
- **普通写入者隔离**：`src/context/verification-record.ts` 禁止非 `proof` 通道的全表 verification writer 新增或改写 `deliveryProof`（违规抛出 `STARCODE_INDEPENDENT_REVIEW_SESSION_REQUIRED`）。
- **诚实信任边界**：
  - 同机同写权限通过 `--reviewer-name` 自建的本地复审会话仅证明 `sessionId` 与 `actorId` 分离，显式标示 `independenceLevel: "local_session_only"`、`independenceVerified: false`、`isolationBoundary: "same_host_same_write_permission"` 与 `boundaryNotice`（未接入外部隔离写权限审查端，独立性未做密码学/进程隔离验证）；真正需要外部独立认证时通过 `externalAttestation` 与可插拔 `ExternalReviewAttestationVerifier` 扩展点核验，绝不把本地自签会话冒充为已证明外部独立审查。
  - PNG 非空白/像素去重与 KFL 探针通过不能替代人工逐像素视觉审美与交互目检。
  - 门禁在 CLI 权威层校验交付资格，不拦截宿主环境的任意文件编辑。
<!-- starcode:section proof-and-probes -->
## `deliveryProof` 覆盖与校验链

`src/context/star-delivery-runtime.ts` 在 `inspectStarDelivery` 中合并当前已提交改动（相对于 `baseHead`）与工作区未提交文件（排除 `.starcode/`、绑定计划文档与 `项目进度.html`），并基于 requirements 的 `verificationSurfaces`（含 `browser` 或 `device`）推导 `uiRequired`，再交由 `src/context/delivery-proof.ts` 的 `verifyDeliveryProof` 逐项核验：

1. **变更与组件全覆盖**：`proof.head`、`proof.changeDigest` 与 `proof.executorActorId` 必须与当前任务快照严格一致；每一个实际变更路径都必须落在 `proof.components[].paths` 中，否则拒绝（`STARCODE_AFFECTED_COMPONENT_MISSING`）。路径扩展名为 `.vue`/`.svelte`/`.tsx`/`.jsx`/`.html`/`.css`/`.scss` 或 `kind: "ui"` 的组件均视为 UI 组件；若 `uiRequired` 为真且无 UI 组件则阻断（`STARCODE_UI_COMPONENT_REQUIRED`）。
2. **状态级真实测试探针（`starcode probe-tests`）**：
   - Vitest 入口：`starcode probe-tests --file <input.json> --json`（`src/commands/test-probe.ts`），输入 `{ argv, head, changeDigest, component, state }`（其中 `argv` 为包内 Node 后的参数，指向业务项目自身安装的 Vitest 3；Starcode 不为业务项目捆绑测试框架）。
   - 受管执行：`buildVitestArgv` 强制由包内 `process.execPath` 启动打包内置的 `dist/execution/vitest-launcher.js`，在测试 worker 中加载 `vitest-runner.js` 捕获每个用例真实的 `expect` 断言调用次数，并由 `vitest-reporter.js` 写出绑有 `runId`、`executorId` 的 `raw.json`，全程运行在 `runBoundedCommand` 有界 supervisor 之下（详见 `windows-process-supervision` 契约）。
   - 强校验链：`verifyDeliveryProof` 同时核验 `report.json`、`raw.json` 以及 supervisor 目录下的 `request.json` 与 `result.json`——必须确认可执行路径与受管 launcher/reporter/runner 完全一致、`result.status === "succeeded"`、`exitCode === 0`、`started === true`、`cleanupConfirmed === true`、`collectionErrors === 0`、`unhandledErrors === 0`、`commandDigest` 与 `runId`/`executorId` 全链一致，且每行用例的 `name`/`status`/`assertions` 与 `raw.json` 精确匹配。
   - Vitest 反假绿红线：每个 `(component, state)` 至少有一条 `status === "passed"` 且累计真实断言数 `> 0`；失败、全 `skipped`、0 断言空测或手填统计一律阻断（`STARCODE_REAL_ASSERTIONS_REQUIRED` / `STARCODE_TEST_PRODUCER_REQUIRED`）。
   - Rust 或 Python 项目在同一输入中用 `"adapter":"cargo"` 或 `"adapter":"pytest"` 替代 `argv`。执行机需要可用的 Cargo 或安装了 pytest 的 Python。固定命令运行整个项目测试，汇总通过、失败和跳过的用例数。门禁重读受管执行器原始结果并核对 SHA-256、命令、运行身份、HEAD、changeDigest 和组件状态。失败、零通过、输出截断或未确认清理都会阻断。

同一个 `probe-tests --file test.json --json` 支持五种入口。每次从 `workflow delivery <TaskRef> inspect --json` 取 `head` 和 `subject.contentDigest`，分别填入 head 和 changeDigest。每个 component/state 单独运行，整份返回值追加到 `proof.tests`。仅在可信仓库运行。

| 输入（共同字段之外） | 实际执行和判定 |
| --- | --- |
| `argv`，不填 adapter | 项目 Vitest 3，受管 worker 采集真实 expect 次数 |
| `"adapter":"cargo"` | `cargo test --color never`，解析 Rust 测试汇总 |
| `"adapter":"pytest"` | `python -I -m pytest --color=no -o addopts= -q`，解析 pytest 汇总。将装有 pytest 的虚拟环境置于 PATH 首位，隔离模式不使用用户包或 PYTHONPATH |
| `"adapter":"xunit"` 和 `project` | 单目标 .csproj，dotnet test 与 TRX |
| `"adapter":"node"` | 当前 Node 的内置测试运行器，读取受管 reporter 的测试事件 |

Node 的 TypeScript 示例

```json
{"adapter":"node","files":["tests/codec.test.ts"],"stripTypes":true,"head":"<HEAD>","changeDigest":"sha256:<摘要>","component":"codec","state":"roundtrip"}
```

`files` 可省略，按 Node 默认规则发现。指定时接受 1 至 128 个项目内 JS/TS 文件，使用正斜线相对路径。仅在运行时支持时设置 `stripTypes:true`，等价于在 `--test` 前加 `--experimental-strip-types`。适配器固定命令并清空 NODE_OPTIONS，拒绝透传 argv。超时 60 秒，输出上限 1 MiB。v4 回执绑定运行、执行器、受测版本、显式文件摘要和 reporter。复验从 result.json 重建结果，拒绝空集、全跳过、失败、重复运行和证据不一致。Node 不把套件、空文件或 stdout 中的 TAP 文本计作通过。只有 Vitest 3 统计断言，其他适配器证明测试结果，不能据此推断断言数。
3. **UI 状态截图解码与像素级去重**：
   - 每个 UI 组件的每个状态必须提供至少一张真实操作后的 PNG 截图。
   - `assertNonblankPng` 校验 PNG 魔数、尺寸上限（宽/高 `<= 8192` 且总像素 `<= 16,000,000`），调用 `pngjs` 开启 `checkCRC: true` 完整解码，要求宽/高 `>= 2` 且经 Alpha 合成后存在至少一组 RGB 通道差值 `>= 8` 的像素变化，拒绝损坏图、纯色图与全透明空白图。
   - 以解码后 RGBA 像素缓冲区计算 SHA-256 跨状态去重，即使重新压缩/重编码同一张截图也会因解码像素摘要碰撞而被拒绝（`STARCODE_SCREENSHOT_REUSED`）。
4. **已安装 KFL 实时探针（`starcode probe-kfl`）**：
   - 宿主信任根与防遮蔽：技能探测（`src/system/installed-skills.ts`）全程使用 `lstat` 拒绝符号链接/目录联接并区分 `missing`/`unreadable`/`symlink_rejected`/`incomplete`；`probe-kfl` 与 `verifyDeliveryProof` 默认仅信任 `source === "host"` 的宿主级 KFL，拒绝项目仓内 `.codex/skills`/`.agents/skills`/`.claude/skills`/`.dsh/skills` 遮蔽副本执行任意 JS 或伪造绿灯（`STARCODE_KFL_PROJECT_SHADOW_REJECTED`），仅在调用方通过受控配置显式批准并记录 `skillSource` 时才放行项目副本。
   - 输入越界、超大清单与独占输出根：`--manifest`、`--html`、`--html-root` 规范化及 `realpath` 后必须留在 `projectRoot` 内且无符号链接；manifest 文件有 `1 MiB` 上限；调用 `tools/audit.mjs` 时强制传入本次运行独占的 `--output-root <runDirectory>/output` 与 `--html-root <projectRoot>`（不传 `--allow-overwrite`），防止覆写已有文件或越界读取。
   - 完整实现摘要防篡改：`toolDigest`（`src/system/kfl-digest.ts`）同时绑定入口 `audit.mjs`、全部 `tools/lib/*` 辅助模块、`tools/package.json`/锁文件以及 `grid`/`surface` 入口，任意改动 `tools/lib/interaction-probes.mjs` 等实现文件均触发 `STARCODE_KFL_PROBE_STALE`。
   - 若存在 UI 组件且当前宿主动态探测到已安装 `kasidia-frontend-law`，`proof.kfl` 为必填项（缺失即抛 `STARCODE_KFL_PROBE_REQUIRED`）；宿主 KFL 存在符号链接/不可读/不完整时同样阻断而非静默跳过。
   - Report v2 按组件、状态、视口和主题逐格验收。每格需要专属截图和成功探针，硬违规须为空。保留 advisories 及有理由的豁免。每状态必须包含 `focus`/`action-hierarchy`/`overflow-occlusion`/`surface` 四类基础探针；KFL 2.2 新增的 `micro-geometry` 及可信版本产生的其他补充探针同样逐项校验失败与覆盖，旧四类回执继续兼容。未覆盖区域通过 `reviewBoundary.kflCoverage` 展示。可传 `--geometry rounded|square` 与 `--adopt-rules <csv>`。
   - grid 项目继续用 `--file` 传入项目内 `{ manifest, html, viewports? }` 并将回执附入 `proof.kfl.grid`。门禁重算磁盘上当前 `SKILL.md` 与完整 KFL 工具树摘要，校验与 `skillDigest`/`toolDigest` 一致，核验 supervisor `request.json`/`result.json` 的身份、命令摘要、参数边界与 `cleanupConfirmed === true`，并确认报告 `results[]` 非空且每项均满足 `regions > 0`、`edges > 0`、`violations.length === 0`。缺少浏览器或依赖导致探针失败直接阻断，不可降级替换为工具单测。
### 原生 .NET 测试与 Windows 桌面

两个命令都在受测仓库根目录运行。仅对可信项目执行，构建、测试和启动应用都能以当前用户权限运行代码。使用隔离数据和无敏感信息的桌面，关闭通知。清单和 proof 文件建议放在 `.starcode/local/evidence/`。下例的 `head` 与 `changeDigest` 须分别替换为同次 `delivery inspect` 的完整 `head` 与 `subject.contentDigest`。

#### xUnit / VSTest

先还原单目标 .csproj 的依赖。每个组件状态准备一个 JSON 输入文件，然后执行 `starcode probe-tests --file test.json --json`，把整个输出追加到 `proof.tests`。

```json
{
  "adapter": "xunit",
  "project": "Tests/Tests.csproj",
  "filter": "FullyQualifiedName=States.Save",
  "component": "editor",
  "state": "Save",
  "head": "<HEAD>",
  "changeDigest": "sha256:<摘要>"
}
```

- 需要支持 `--disable-build-servers` 的 dotnet SDK、VSTest TRX logger 与 xUnit VS 适配器。项目路径使用项目内正斜线相对路径。可省略 filter 来运行整个项目，或用 `FullyQualifiedName=类.方法` 精确匹配、`FullyQualifiedName~片段` 子串匹配。每个状态独立执行一次。拒绝自定义 argv、导入报告、外部路径与其他筛选语法。
- supervisor 固定运行 `dotnet test`，禁用自动还原和持久构建服务器，绑定组件、状态、项目文件摘要与受测版本。超时 180 秒，输出上限 1 MiB。清理进程树后记录独占目录内唯一 `starcode*.trx` 的文件名和 SHA-256，原件最大 16 MiB。回执 v3 核对 xUnit 执行器、测试与执行 ID、方法、程序集、时间窗口及汇总计数。至少一个用例通过，失败、全跳过、空结果均阻断。TRX 不提供断言数。多目标项目需提供单目标测试入口，多个报告会被拒绝。
- `STARCODE_XUNIT_INPUT_INVALID` 表示输入不受支持。执行异常见 `STARCODE_TEST_PROBE_FAILED` 及对应目录的 `result.json`。缺失原件、非法 XML 或不一致的测试身份分别检查 `STARCODE_TRX_REQUIRED` 和 `STARCODE_TRX_INVALID`。原件变化触发 `STARCODE_TRX_CHANGED`，同一 proof 重复使用测试运行触发 `STARCODE_TRX_REPLAY`。

#### WPF / UI Automation

在解锁的交互式 Windows 桌面上安装宿主 KFL，构建可信 WPF 应用或专用场景入口。执行 `starcode probe-kfl --adapter wpf --manifest desktop.json --json`。也可用 `--file` 传入 `{"adapter":"wpf","manifest":"desktop.json"}`。把整份回执放入 `proof.kfl`，把回执目录 `<runDirectory>/screenshots.json` 的数组放入 `proof.screenshots`。两个状态仍分别需要测试回执。

```json
{
  "head": "<HEAD>",
  "changeDigest": "sha256:<摘要>",
  "executable": "App/bin/Debug/net10.0-windows/App.exe",
  "states": [
    {
      "component": "editor", "state": "Initial", "kind": "initial", "actions": [],
      "surface": "dialog", "focus": "save", "primary": "save", "name": "Save draft", "dpi": 144
    },
    {
      "component": "editor", "state": "Save", "kind": "interaction",
      "actions": [{"type":"invoke","id":"save"}],
      "surface": "dialog", "focus": "save", "primary": "save", "name": "Saved", "dpi": 144
    }
  ]
}
```

- 一份清单在同一受管应用进程中按顺序执行，最多 100 个状态，每状态最多 32 步。宿主打包的 Windows PowerShell STA 脚本通过 UIA 访问前台 WPF 窗口。只接受项目内 .exe，不附加已有进程，不接受脚本、命令行、浏览器参数、grid 或项目技能。Windows Job Object 在退出和超时时回收整棵进程树。原生检查由 Starcode 实现，回执绑定宿主 KFL 技能、工具树和原生脚本摘要。
- 每组件先提供无动作的 initial，再提供 interaction。操作类型为 `invoke`、`toggle`、`select`，id 是唯一 UIA AutomationId。动作前不能已经处于预期状态。focus 是实际持有键盘焦点的控件，primary 必须支持 Invoke，name 是其预期可访问名称。两者必须属于指定 surface。surface 可填唯一 AutomationId，`window` 指当前窗口，`dialog` 可匹配模态窗口。示例在 proof 里声明 `uiCoverage.interactions=[{"state":"Save","surfaces":["dialog"]}]`。原生回执只覆盖有 .xaml、.cs、.vb 或 .fs 路径的桌面组件，不覆盖混合 Web 页面。
- dpi 是窗口实测 DPI（100% 为 96，150% 为 144）。逐态检查前台进程、控件边界和中心命中、客户区每 16 物理像素的遮挡采样，保存独立 PNG。采样无法排除所有细小遮挡，仍需人工目检。清单、入口 EXE、同名 DLL、运行身份、动作与截图变更后必须重新执行。其他依赖仍依靠项目摘要和可信构建环境。检查防止错误复用和局部篡改，同机可重写整套证据的主体不具备外部防伪保证。
- `STARCODE_WPF_WINDOWS_REQUIRED` 或 `STARCODE_WPF_HOST_REQUIRED` 提示平台或宿主依赖缺失。清单错误见 `STARCODE_WPF_MANIFEST_INVALID`。执行失败见 `STARCODE_WPF_PROBE_FAILED` 和该次 `result.json` 的 stderr。原始输出不匹配、回执过期、执行身份不符或清理失败分别触发 `STARCODE_WPF_AUDIT_INVALID`、`STARCODE_WPF_RECEIPT_STALE`、`STARCODE_PROBE_EXECUTION_INVALID` 或 `STARCODE_PROBE_CLEANUP_INVALID`。

在 Starcode 仓库内用 .NET 10 和宿主 KFL 复验。先运行 `npm run build`，然后在 PowerShell 中设置 `$env:STARCODE_WPF_TEST_DPI='144'`（按实际桌面修改），运行 `npx vitest run tests/native-probes.test.ts`。该测试会打开临时窗口，生成真实探针回执，并用隔离测试身份验证 proof 和篡改拒绝路径。

<!-- starcode:section independent-reviewer-session -->
## 独立复审会话与提交协议

### 创建独立复审身份与会话

```bash
starcode context session new \
  --client <client> \
  --reviewer-name "<审查者标签>" \
  --json
```

实现于 `src/commands/context.ts`：

- 前置要求项目已存在实施者本地身份（`.starcode/local/actor.json`），且 `--reviewer-name` 为非空、无 NUL、长度 `<= 160` 的标签。
- 生成新的独立 ULID 作为 `reviewer.actorId`，独占写入 `.starcode/local/reviewers/<actorId>.json`（含 `delegatedByActorId` 指向当前实施者，并明确标示 `independenceLevel: "local_session_only"`、`independenceVerified: false`、`isolationBoundary: "same_host_same_write_permission"` 与 `boundaryNotice`），**绝不修改或覆盖实施者自身的 `.starcode/local/actor.json`**。
- 基于该 `reviewer.actorId` 创建独立的 bootstrap session，返回 `{ session, reviewer }`；`inspect`/`proof`/`check` 均输出 `reviewBoundary` 如实标示边界。若未提供经外部校验器核验的 `externalAttestation`，禁止在 `proof.json` 或 `review.json` 中自称 `external_attested` / `independenceVerified: true`。

### 复审报告与 `delivery proof` 提交

1. 独立审查者在其独立上下文中阅读需求、完整变更 diff、测试报告、PNG 截图与 KFL 报告，输出复审 JSON（存放在 `.starcode/local/evidence/review.json`）：
   - 必填字段：`head`、`changeDigest`、`reviewerActorId`、`status: "passed"`、`findings: []`；若存在未修复问题则须先修复、重跑受影响验证并按新摘要重审。
2. 以复审者专属会话提交证据包：

```bash
starcode workflow delivery <TaskRef> proof \
  --file .starcode/local/evidence/proof.json \
  --expected-revision <n> \
  --session <reviewer-session-id> \
  --client <client> \
  --json
```

3. 程序化身份与新鲜度阻断：
   - `recordV3DeliveryProof` 强校验当前调用会话的 `session.actorId === proof.reviewerActorId`、`session.sessionId === proof.reviewerSessionId` 且 `proof.reviewerActorId !== proof.executorActorId`；实施者用自己会话代填不同 actor 字段会被直接拒绝。
   - 同时调用 `inspectStarDelivery` 全链预检，存在 `delivery_proof_incomplete` 阻塞项即拒绝落盘；落盘后 `deliveryProof` 计入 verification ledger digest，随后依次执行 `workflow delivery <TaskRef> inspect`、`check` 与正式 `workflow complete`。
