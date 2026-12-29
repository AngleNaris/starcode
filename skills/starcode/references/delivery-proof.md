# 交付证据契约

正式模块的 `delivery inspect` 返回 `head`、`subject.contentDigest`。测试报告、截图、复审 JSON 和 proof 输入放在 `.starcode/local/evidence/`，避免证据自身进入代码摘要。

`proof.json`：

```json
{
  "version": 1,
  "head": "完整 Git HEAD",
  "changeDigest": "sha256:来自 inspect 的内容摘要",
  "executorActorId": "任务实施者 actorId",
  "reviewerActorId": "不同的复审 actorId",
  "reviewerSessionId": "独立复审的实际 sessionId",
  "review": {"path":".starcode/local/evidence/review.json","sha256":"64位十六进制"},
  "components": [{"id":"editor","paths":["src/editor.tsx"],"kind":"ui","states":["empty","loaded"]}],
  "tests": [{"component":"editor","state":"empty","report":{"path":".starcode/local/evidence/empty.json","sha256":"64位十六进制"}}],
  "screenshots": [{"component":"editor","state":"empty","image":{"path":".starcode/local/evidence/empty.png","sha256":"64位十六进制"}}],
  "kfl": null,
  "quality": {"path":".starcode/local/quality-probes/<uuid>/report.json","sha256":"64位十六进制"}
}
```

`quality` 可选（`null` 或省略时，门禁仍自动对本次变更文件运行内置代码质量棘轮校验，存在新增或恶化的 P0/P1 质量违规直接触发 `code_quality_incomplete` / `STARCODE_CODE_QUALITY_GATE_FAILED` 阻断完工）。运行 `starcode probe-quality --file quality.json --json`（输入 `{head, changeDigest, base?, files?, runTools?: true, tools?}`）可在 `.starcode/local/quality-probes/<uuid>/report.json` 生成绑定当前 `head` 与 `changeDigest` 的质量与外部工具链执行回执，将返回的 `report` 对象填入 `proof.quality`。当变更触及 `mandatoryReviewTargets`（如 `>=800` 行巨型文件、超 60 行函数或高密度 Hook 组件）时，独立复审必须核对实测指标与修改意图。详见 [code-quality.md](code-quality.md)。

每个状态都需要对应的 tests 行，UI 还需要截图行；示例须补齐 loaded 状态才能通过。路径必须在项目内、无链接、文件 SHA-256 必须一致。PNG 会完整解码并检查空白，去重使用解码后像素摘要，重新编码同一张图也不能蒙混过关。

改动涉及 UI 时，每个受影响组件须填写 `uiCoverage`。例如 `{"interactions":[{"state":"menu-open","surfaces":["dropdown"]}]}`，状态名须出现在同组件的 `states`、测试和截图中。源码线索使用 `dialog`、`drawer`、`dropdown`、`popover`、`context-menu`、`hover-reveal`、`tabs`、`disclosure`、`tooltip`。自定义触发器可在源码标记 `data-starcode-interaction="bulk-actions"`，并声明同名交互面。纯静态范围用 `{"staticReason":"本次只是无交互的发布说明"}`，不能覆盖已识别的线索。缺口会列出组件、路径和交互面。静态扫描只能识别明确线索，复审仍需逐一核对实际触发器、交互结果及截图。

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

不要手填测试统计。运行 `starcode probe-tests --file <input.json> --json`，Vitest 输入为 `{argv:["<项目 vitest.mjs 绝对路径>","run","--config","<config>"],head,changeDigest,component,state}`，argv 是包内 Node 后面的参数。项目需安装 Vitest 3，Starcode 不为业务项目捆绑测试框架。将命令返回的 `{component,state,report}` 放入 proof.tests。

Vitest 生成报告为 `{version:1,head,changeDigest,component,state,tests:[{name,status:"passed|skipped",assertions:实际断言数}],execution:{directory,rawReport:{path,sha256}}}`。门禁核验实际 supervisor 请求/结果、测试报告 runId/executorId、受管 runner/reporter 和逐项断言数一致。至少一项 passed 且实际断言总数 > 0；失败、全 skip、零断言及只有手填统计的报告都阻断。内置适配器使用 `vitest-runner.js` 在测试 worker 捕获 `expect` 调用数，不能将进程退出 0 当成断言证据。

独立审查者在独立上下文调用 `context session new --client <client> --reviewer-name <label> --json`，创建专属本地身份和会话，不覆盖 `.starcode/local/actor.json` 的实施者身份。保存返回的 `reviewer.actorId` 和 `session.sessionId`。同机同写权限自建的 `--reviewer-name` 仅证明 `sessionId` 与 `actorId` 分离，CLI 与落盘记录均显式标示 `independenceLevel: "local_session_only"`、`independenceVerified: false`（未接入外部隔离写权限审查端，独立性未做密码学或进程隔离验证）；必须真实委派并阅读实物。若接入外部写隔离审查端，通过 `externalAttestation` 字段与受控验证器扩展点核验，本地自签报告不得自称 `external_attested` 或 `independenceVerified: true`。

独立复审 JSON 为 `{head,changeDigest,reviewerActorId,status:"passed",findings:[]}`，另保留可回查的完整审查说明。存在必修问题时先修复和复验，再记录当前摘要的通过结果。提交命令使用复审者会话，程序校验会话 actor，不接受实施者代填不同 actor 标签。`delivery inspect`/`proof`/`check` 会返回 `reviewBoundary` 如实说明当前审查独立性级别。

已安装宿主级 KFL（默认仅信任 `source === "host"`，拒绝项目仓内同名遮蔽副本与符号链接）的 UI 任务运行 `probe-kfl --manifest affected.json`，输入路径须留在项目根内且清单不超过 `1 MiB`，命令会自动向 KFL 传入本次运行独占的 `--output-root <runDirectory>/output` 与 `--html-root <projectRoot>`。将命令返回的整个对象放入 `kfl`，并将 `screenshots` 指向该独占输出目录下的真实 PNG。门禁重验已安装技能及完整工具实现摘要（覆盖 `audit.mjs`、`tools/lib/*`、`tools/package.json`/锁文件及 `grid`/`surface` 入口）、原执行请求与结果、每状态四类基础探针（KFL 2.2 新增的 `micro-geometry` 等补充探针同样逐项校验失败与覆盖，旧四类回执继续兼容）、真实断言和截图。另有 grid 契约时将 grid 回执附入 `kfl.grid`，复核非零测量区域及无违规报告。工具缺失、遮蔽、符号链接、过期、失败或无法清理都阻断。未安装时仍须完成 Starcode 通用 UI 证据。

原生 .NET 项目可用 `probe-tests --file test.json --json`，保留 head、changeDigest、component、state，以 `"adapter":"xunit","project":"Tests/Tests.csproj","filter":"FullyQualifiedName=States.Save"` 替换 argv。先还原单目标项目，filter 可省略。每个状态独立执行，门禁重读 supervisor 捕获的 TRX 和用例身份，不从 TRX 推算断言数。

Windows 桌面可用 `probe-kfl --adapter wpf --manifest desktop.json --json`。清单含 head、changeDigest、项目内 executable 及顺序 states。逐态填 component、state、kind、actions、focus、primary、name、surface、dpi。先 initial 空动作，后 interaction 实际 UIA 操作，例如 `[{"type":"invoke","id":"save"}]`。只运行可信应用，使用隔离数据和解锁的无敏感信息桌面。将返回值放入 kfl，将其 runDirectory 下 screenshots.json 的数组放入 screenshots。保留原始报告、PNG、清单、二进制与宿主 KFL，提交时会重验。

已识别的交互线索只有在与任务 Git 基线相比确认为纯展示改动时才能用 `staticReason`，自动例外仅识别有限的 HTML 叶子文案和十六进制颜色替换。

KFL manifest 必须与 proof UI 状态一一对应。申报的交互状态须显式写 `kind: "interaction"`、实际触发动作及结果断言，另交一份 `kind: "initial"` 对照截图。依赖首屏或等待不算触发。回执绑定 manifest 内容，修改后须重跑。没有安装 KFL 时，使用通用逐状态测试和独立 PNG，独立复审原始触发证据。

提交：`starcode workflow delivery <TaskRef> proof --file <proof.json> --expected-revision <n> --session <reviewer-session> --client <client> --json`。证据保存在原 verification ledger 并参与摘要；后续更改 HEAD、代码、文件或技能时重新执行受影响验证和独立复审。

历史 policy 1/2 保留原兼容语义；新 `star --delivery` 使用这些硬门禁。CLI 不拦截宿主任意文件编辑，也不能程序判断审美或证明外部报告绝对真实；必须保留执行产物、人工目检和独立复审。
