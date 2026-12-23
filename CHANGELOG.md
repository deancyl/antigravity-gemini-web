# 更新日志 (Changelog)

记录 `gemini-web-bridge`（Antigravity Gemini Web Bridge 插件）的每一次版本演进。每个版本均采用 **「大白话说明 + 技术细节」** 格式，既方便快速看懂“这次改完对我有什么用”，也保留完整的文件与实现证据供排查。

---

## [1.7.0] - 2026-12-24

> **一句话总结**：完成全面只读自查后的 **P0 / P1 / P2** 体系化加固与模块化重构——补齐 Windows 原子写盘锁重试与孤儿 `.tmp` 扫尾、跨进程文件锁、全量 `fetch` 超时、安全铁闸与 `git diff` 内容脱敏、Daemon 异步非阻塞验证、版本与描述对齐、日志轮转与状态瘦身，并将 4 个超长巨型单文件按职责无损拆分为清晰子模块（**91/91 测试全绿**）。

### 1. 原子写盘锁重试、孤儿临时文件扫尾与跨进程防撞（P0）
- **大白话**：以前 Windows 偶尔占用文件（比如杀毒扫描或同时读写）时，落盘直接报错且留下 `.tmp` 垃圾文件（历史排查就发现过 739 KB 的 `state.json.*.tmp` 残留）；多终端同时更新项目会话映射还可能互相覆盖。现在写入失败会自动退避重试、真失败也会把临时文件清掉，Daemon 启动时自动扫尾 `data/` 顶层过期 `.tmp`（绝不进 `profiles/`），并发更新会话映射加了文件锁，媒体下载也不再用固定 `.tmp` 文件名抢写。
- **技术细节**：
  - `src/storage.ts`：统一导出 `sleep`、`writeBufferAtomic`、`writeTextAtomic`、`writeJsonAtomic`、`sweepOrphanTmpFiles`、`withFileLock`；`renameWithRetrySync` 针对 `EPERM`/`EBUSY`/`EACCES` 退避重试（`20/50/100/200ms`，零 CPU 自旋）并在最终失败时 `unlinkSync(tmpPath)`；`withFileLock` 支持检测僵死 PID 并自动摘除陈旧锁。
  - `src/tokensave.ts` 复用并重导出 `storage.ts` 原子写原语；`src/engine/media-extract.ts` 的 `saveBuffer` 改用 `writeBufferAtomic`；`src/daemon.ts` 启动时调用 `sweepOrphanTmpFiles(paths.dataDir)`（非递归）；`src/cli.ts` 更新 `project-sessions.json` 全程持有 `withFileLock`；`src/execution-guard.ts` 与 `src/daemon-client.ts` 统一复用 `sleep`。

### 2. 全量 `fetch()` 超时 + 安全边界补强（P0）
- **大白话**：以前部分内部网络请求和浏览器内图片下载没设超时，遇到 CDN 卡住或服务端挂起会死等占用账号锁；同时 `verify_cmd` 黑名单漏掉了 `rm -rf .` 这类相对路径，`git diff` 也只跳过敏感文件名而没查普通代码里意外写死的密钥。现在全补上了硬超时、高危命令拦截和普通源码行内凭据自动打码。
- **技术细节**：
  - `AbortController` 超时补齐：`recoverInterruptedTasks`（`180s`）、`DaemonClient.health()`（`5s`）、`DaemonClient.shutdownIfRunning()`（`10s` / `drain` 动态超时）、浏览器内 `fetchFromBrowser`（`blob:/data:` `15s`、`https://` `45s`）。
  - `src/tokensave/verify-audit.ts`：`assertSafeVerifyCommand` 扩展拦截相对路径 `rm -rf .`/`./`/`..`/`*`、`Set-Content`/`Out-File`/`Add-Content` 及含破坏性文件/进程载荷的 `node -e` / `python -c`（保留合法 `npm test` / `pytest` / `tsc` / `py -3 -c`）。
  - `src/tokensave/shared.ts` 与 `src/tokensave/handoff-diff.ts`：新增 `redactSecretLines()` 并接入 `buildGitDiffBundle`，对保留的 diff 与 untracked 文件内容自动替换私钥块为 `[REDACTED_PRIVATE_KEY]`、替换 `sk-`/`AIza`/`ghp_`/`gho_`/`AKIA`/`xox*` 与常见密钥赋值为 `[REDACTED_SECRET]`，并在 Bundle 头部标明脱敏处数（与 `REDACTED_PLACEHOLDER_WRITEBACK` 形成闭环）。

### 3. Daemon 非阻塞异步执行 + 契约对齐 + 日志/状态瘦身（P1）
- **大白话**：以前合入代码跑 `verify_cmd`（最长 60 秒）或清理无窗口 Chrome 时，会同步卡死整个 Daemon，期间健康探活超时会被误判“挂了”。现在全改异步不卡主循环（超时还会连子进程树一起收掉）。顺便统一了版本号（之前 `package.json` 和 MCP 还停在 `1.0.0`），把“默认等待 90s”的过期说明改回实际的 `140s`，加上日志 14 天/50MB 自动清理、终态任务冗余字段瘦身、CLI 轮询渐进退避，并补齐了工具独立 `.gitignore`。
- **技术细节**：
  - `src/tokensave/verify-audit.ts` / `patch-apply.ts`：新增 `runVerifyCommandAsync`（Windows 超时 `taskkill /PID /T /F`）与 `applyStagedFilesAsync`，`src/routes/tokensave.ts` 切换异步调用；`src/chrome-manager.ts` 的 `cleanupWindowlessProfileProcesses` 改为异步 `execFile`（stdin 传参），并给 `CLIPBOARD_HOOK_SCRIPT` 增加 `__GEMINI_BRIDGE_CLIPBOARD_ERRORS__` 诊断记录。
  - 版本与描述 SSOT：`package.json`（已剥离 UTF-8 BOM）与 `plugin.json` 统一升至 `1.7.0`；`src/mcp-server.ts` 新增 `readServerVersion()` 读取 `plugin.json`，修正 `gemini_web_tokensave_run` 顶层描述 `90s → 140s`。
  - 运维卫生：`src/storage.ts` 新增 `pruneLogs(14, 50)` 并在 `pruneHistory` 清理终态任务冗余 `savedTokenSaveMeta`；`src/daemon.ts` 补 `pruneHistory` 异常 `WARN` 日志与 `403` 早退 `req.resume()`；`src/cli.ts` 轮询改为 `[3s, 5s, 8s, 8s, 12s]` 退避；新增工具级 `.gitignore`，父工作区 `.gitignore` 补齐 `*.tmp` 与 `*.corrupted.*`。

### 4. 四大巨型单文件 AST 无损拆分（P2，零破坏兼容）
- **大白话**：原来 4 个核心文件都涨到了 2,300～5,000 行，改一个小地方牵一发动全身、AI 读起来也费额度。现在按职责用 AST 脚本精准拆成清晰的小模块，原来的入口文件保留重导出门面，所有外部调用完全兼容。
- **技术细节**：
  - `tests/core.test.ts`（5,042 行）→ `tests/storage-and-router.test.ts`（650 行）、`tests/engine.test.ts`（1,063 行）、`tests/daemon-and-cli.test.ts`（909 行）、`tests/tokensave.test.ts`（2,926 行）。
  - `src/tokensave.ts`（4,484 行）→ 门面（1,624 行）+ `src/tokensave/{shared,zip-utils,handoff-diff,verify-audit,patch-apply}.ts`（397 / 361 / 537 / 829 / 1,222 行）。
  - `src/daemon.ts`（2,314 行）→ 核心（948 行）+ `src/routes/{types,accounts,tasks,tokensave}.ts`（58 / 214 / 378 / 1,116 行）。
  - `src/gemini-engine.ts`（4,212 行）→ 主干（2,560 行）+ `src/engine/{pure-rules,media-extract,page-interactions}.ts`（617 / 416 / 770 行）。
  - 顺带根治拆分后暴露的测试端口竞态：`v16-diagnostics-guard-reset-and-ui` 改为独立随机 `daemonPort` 并消费 `403`/`404` 响应体，消除 undici keep-alive 死 socket `ECONNRESET`。

### 验证与清理结果
- `npm run build`：**0 错误**；`npm test`：**91/91 PASS**（`fail: 0`, `13.79s`）。
- 独立暂存树 `scripts/sanitize-check.mjs`：**0 violations**（测试内私钥样串改为拼接形式避免误报）。
- 本机清理孤儿 `data/state.json.42236.c2c293f3.tmp`（739.18 KB）与 17 个已过期历史 `data/goals/` 快照（释放 4.87 MB），`data/profiles/` 登录态零触碰。

---

## [1.6.3] - 2026-12-22

> **一句话总结**：重点修好生图/生视频“卡住切号扣双倍额度”的隐患，补齐 Google 最新 `Helium`/`Carbon` 模型识别，新增可选的“先花免费号再花付费号”省额路由，并加上纯本地只读合规提示（**零逆向、零私调接口、零自动改账号设置、零自动删对话**）。

### 1. 生图/生视频防“扣双倍额度” + 每日限额文案识别加固
- **大白话**：以前生图或生视频时，只要没抓到文件就可能切到另一个账号再发一遍——如果网页端其实已经提交成功甚至显示 `Your video is ready`，这一切换就会白白浪费双份媒体额度。现在一旦确认请求已经提交到具体对话（或视频已经就绪），就**不再跨号重发**，而是提示你用 `tokensave-harvest` 零额度回收或去浏览器核查。同时也补齐了中英文“明天再试/今日上限”等官方限额提示的识别。
- **技术细节**（`src/gemini-engine.ts`）：
  - 导出纯函数 `shouldFailoverOnGenerationError(err, mode)` 并接入 `ask()` 的 `transientFailovers` 切号守卫；
  - `askOnSingleAccount` 构造 `GENERATION_FAILED` 时写入 `generationCommitted: Boolean(hasRealConversationIdInUrl(finalUrl) || mediaOutcome.kind === "missing_media_after_ready")`，并附带 `tokensave-harvest --conversation-id <id>` 回收提示；
  - `missing_media_after_ready` 改为 `retryable: false`；显式未提交软报错（`explicit_error` / `transient_service_error` / `mode_not_activated`）仍保留退避切号重试 1 次；
  - 扩展 `MEDIA_QUOTA_OR_CAPACITY_RE` 覆盖 `try again tomorrow`、`resets tomorrow`、`明天再试`、`今日.*上限`、`(视频|图片)生成.*上限`。

### 2. 对齐 Google 最新 `Helium` / `Carbon` / `Hydrogen` 模型命名
- **大白话**：Google 网页端模型名称更新后（出现 `Helium`、`Carbon` 等），之前有些地方只认老名字，容易找不到切换按钮或遇到账号没权限时直接报错中断。现在补全识别，跑视频时遇到不兼容的高阶模型还会按顺序自动切回兼容模型。
- **技术细节**（`config/selectors.json`、`src/gemini-engine.ts`、`src/account-router.ts`）：
  - `modelPickerButton` 选择器正则与 `inferAccountTier` 同步补入 `Helium`；
  - `resolveEffectiveModelForMode` 在 `video` 模式下新增有序候选 `modelCandidates: ["Everyday help", "Helium", "Hydrogen", "Auto"]`，`askOnSingleAccount` 按候选顺序依次尝试；
  - `MODEL_NOT_FOUND` 优雅回退条件由 `/deeper analysis|neon/i` 扩展至 `/deeper analysis|neon|carbon|helium|hydrogen/i`。

### 3. 新增可选 `lowest_first` 等级分层省额路由（默认仍保持 `pro_first`）
- **大白话**：如果你账号池里同时有免费号、Plus 号和 Pro/Ultra 号，在 `config/config.json` 中显式把 `routingPolicy` 改成 `"lowest_first"` 后，普通 `chat+Auto` 和未指定高阶模型的生图会**先消耗低等级账号**，把宝贵的 Pro/Ultra 额度留给 `Task`、视频、Deep Research、Canvas 和 `4 Neon` / `4 Carbon` 等重任务。**默认仍保持 `"pro_first"` 不变，不会改动你现有配置。**
- **技术细节**（`src/types.ts`、`src/account-router.ts`）：
  - `RoutingPolicy` 新增 `"lowest_first"`，`AccountTier` 新增 `"ultra"` 与 `"plus"`；
  - `lowest_first`（及 `free_first`）在非 `needsPro` 请求下按 `free → plus → unknown → pro → ultra` 排序；高阶请求（`PRO_ONLY_MODES` 或显式非 `auto` 模型）仍按 `ultra → pro → plus → unknown → free` 排序。

### 4. 纯本地只读合规与防降智提醒
- **大白话**：为了稳妥合规，本版**不做**逆向私有 gRPC 接口、**不自动修改**你的 Google 账号 History/Memory 设置、也**不自动删除**网页历史对话（以免误删数据或破坏 `tokensave-goal` 多轮复用和 `tokensave-harvest` 零额度回收）。改为在体检命令和本地 `/ui` 面板底部给出清晰提醒和官方页面外链。
- **技术细节**（`src/cli.ts`、`src/daemon.ts`）：
  - `cli.mjs doctor` 输出只读 `complianceAndPrivacyTips`（`historyTip` / `memoryTip` / `accountTip`）；
  - `GET /ui` 页面底部新增指向 `https://myactivity.google.com/product/gemini` 的只读外链；
  - 单测显式断言 `src/*.ts` 不包含 `robinfrontend-pa` 与 `DeleteConversation`。

### 验证结果
- 新增 4 项 `v163-*` 专项 TDD 测试，`npm run build && npm test`：**85/85 PASS**（`fail: 0`）。
- 脱敏检查 `scripts/sanitize-check.mjs`：**0 violations**。

---

## [1.6.2] - 2026-12-11

> **一句话总结**：修掉 `16a23c9c` 会话实战暴露的 6 个坑——降级卡死、模型列表返回空数组/重复 3 遍、失败原因被进度心跳淹没，同时吸纳 GemLatch 实证有效的 3 项安全守卫。

### 修复与增强
- **卡死降级先开干净新对话 + 兜底免崩**
  - *大白话*：之前 `Chat+Neon` 卡在 pending 状态时，降级还会赖在原异常页面里找模型按钮，结果连环报错全军覆没。现在升级 `Task+Neon` 和兜底 `Chat+Auto` 前会强制切回干净新对话，最后一层 `Chat+Auto` 就算找不到切换按钮也会沿用默认模型继续跑。
  - *技术细节*（`src/types.ts`、`src/gemini-engine.ts`、`src/daemon.ts`）：`AskOptions` 新增 `forceNewChat?: boolean` 与 `allowDefaultModelFallback?: boolean`；`isChatPendingStall` 分支传入 `forceNewChat: true`（兜底另加 `allowDefaultModelFallback: true`）；`selectModelOnPage` 对 `seenNames` 用 `Set<string>` 去重并增加 `1500ms` 菜单轮询，彻底解决 `MODEL_NOT_FOUND` 重复拼接 3 遍的问题。
- **`capabilities` 冷启动不返回空数组**
  - *大白话*：冷启动菜单还没展开就判空，导致代理只能盲猜 `"thinking"` 报错。现在会等待并重试点击一次，真读不到就用账号缓存顶上并标明来源。
  - *技术细节*（`src/gemini-engine.ts`、`src/types.ts`）：`inspectCapabilities` 增加 `1800ms` 轮询 + 重试点击，空结果时回退 `lastModelList` 并标记 `modelsFromCache: true`。
- **失败原因一眼可见 + Skill 速查**
  - *大白话*：后台任务退出码 `1` 时不再被心跳进度刷屏盖住报错，并且三个核心 Skill 文档直接写明了常用 `cli.mjs` 子命令，避免再浪费轮数跑 `--help` 或瞎猜 `daemon-status`。
  - *技术细节*（`src/cli.ts`、`skills/gemini-web-tokensave*/SKILL.md`）：失败时向 `stderr` 额外打印 `[tokensave] failed [<code>]: <message>`；补齐 `status` / `capabilities` / `tokensave-section --heading` 速查并强调尊重 `native_agy` 预检。
- **正文提取更干净 + 图片上传防抢跑 + 防脱敏占位符回写**
  - *大白话*：优先抓回答正文而不是外层按钮文字；上传图片等它真正解码完再发消息；如果 AI 输出了 `[REDACTED...]` 占位符，直接拦住不准写进你的源码。
  - *技术细节*（`config/selectors.json`、`src/gemini-engine.ts`、`src/tokensave.ts`）：`responseContainers` 将 `message-content` / `.model-response-text` 排在 `model-response` 之前；`hasAttachmentRendered` 校验 `img.complete && img.naturalWidth > 0`；`auditStagedFiles` 新增 `REDACTED_PLACEHOLDER_WRITEBACK` 错误拦截。

### 验证结果
- 新增 3 项 `v162-*` 专项 TDD 测试，`npm run build && npm test`：**81/81 PASS**（`fail: 0`）。

---

## [1.6.1] - 2026-12-10

> **一句话总结**：把一次 `4 Neon` 独立评审的执行开销直接压掉一半——实测从 13 轮/262s 降到最少 6 轮/141s。

### 改进点
- **短报告提示一次读全**
  - *大白话*：以前 100 行的小报告有时只被切读中间几段，漏了开头结论。现在小于等于 180 行会明确提示一次读完。
  - *技术细节*（`src/tokensave.ts`）：`compactTokenSaveDigestForOutput` 新增 `reportReadHint`（`reportLines <= 180` 时为 `"short_report_read_full"`，否则 `"use_tokensave_section"`）。
- **CLI 优先 + 4 分钟内任务一次等完（免反复 `schedule` 轮询）**
  - *大白话*：以前动不动就先读一堆 `.json` 工具 Schema，还要开好几轮定时器查进度。现在有终端就直接跑 `cli.mjs` 并单次等 240 秒，少走很多冤枉路。
  - *技术细节*（`skills/gemini-web-tokensave-auto/SKILL.md`、`skills/gemini-web-tokensave/SKILL.md`、`src/cli.ts`）：明确 CLI-first、用户显式点名 Web/模型时跳过 `tokensave-classify`、`<4 min` 任务用 `--max-wait-sec 240`；同时保留 MCP 默认 `wait_ms` 上限 `140000ms` 防止触发 180s 传输断连。

### 验证结果
- 新增 `v161-digest-hint-and-skill-sync`，`npm run build && npm test`：**78/78 PASS**（`fail: 0`）。

---

## [1.6.0] - 2026-12-10

> **一句话总结**：吸收 GemBridge 实证好点子，补上“测试报错日志瘦身、自动找虚拟环境、回滚防误覆盖人工改动、补丁定位提示、以及本机只读 `/ui` 诊断看板”。

### 新增能力
- **验证日志瘦身 + 完整落盘**：`compactVerifyOutput` 压缩冗长堆栈同时保留关键断言错误，原始日志完整保存至 `verify-full.log`（`verify.fullLogPath`），超时单独标记 `verify.timedOut`。
- **自动识别项目虚拟环境**：`resolveWorkspaceVenvEnv` 在跑 `verify_cmd` 时自动把 `.venv`/`venv` 注入 `PATH`/`Path` 与 `VIRTUAL_ENV` 并清理 `PYTHONHOME`。
- **SHA-256 回滚漂移保护**：`restoreFromBackup` 对比 `lastAppliedSha256`，若文件在应用后又被你手动改过，手动/验证失败回滚（`force: false`）会跳过并报告 `rollbackConflicts` / `skippedConflicts`，崩溃恢复则保持 `force: true`。
- **补丁未命中就近提示**：`findClosestPatchHint` 在 `SEARCH/REPLACE` 匹配失败时基于高熵锚点给出最接近的代码行号提示。
- **本机只读诊断看板与熔断复位**：新增 `GET /api/diagnostics`、零构建 `GET /ui`（遇代理头 `x-forwarded-for`/`forwarded`/`cf-connecting-ip`/`x-real-ip`/`via` 直接返 `404`）、带 `x-bridge-token` 校验的 `POST /api/guard/reset`，并扩展 `cli.mjs doctor` 与 `cli.mjs guard-reset`。

### 验证结果
- 新增 5 项 `v16-*` 专项 TDD 测试，`npm run build && npm test`：**77/77 PASS**（`fail: 0`）。

---

## [1.5.1] - 2026-12-08

> **一句话总结**：让浏览器操作更像真人、媒体重试更克制稳妥、卡顿页面能跨标签收割，同时避免状态文件无限膨胀。

- **拟人节奏与反风控节流**（`src/gemini-engine.ts`、`src/chrome-manager.ts`、`src/execution-guard.ts`、`config/config.example.json`）：默认 `windowMode: "minimized"` 避免纯 headless 异常特征；常规输入按键化+随机停顿+轨迹偏移点击；重媒体任务强制串行退避与连续软失败熔断。
- **菜单白名单与剪贴板 MIME 隔离**（`src/gemini-engine.ts`、`config/selectors.json`）：额度提示检测排除侧边栏历史标题；`Redo → Try again` 白名单精准匹配并硬排除切模型/个性化等副作用项；剪贴板提取限定 `text/*` MIME。
- **影子标签收割与有限热复用**（`src/gemini-engine.ts`）：支持后台停滞时基于请求前侧边栏快照开独立 Shadow Tab 跨页收割产物；`New chat` 热复用上限 `<5` 轮，超限或异常后冷 `goto` 重置。
- **长文本外置与历史裁剪**（`src/storage.ts`、`src/daemon.ts`、`src/types.ts`）：超过 `2000` 字符的响应自动外置为 `response-full.txt`，详情按需水合，启动时自动裁剪过期输出。

---

## [1.5.0] - 2026-12-04

> **一句话总结**：守护进程内嵌到 MCP 进程彻底告别杀软误报与断连，重启后自动零额度收割未完任务，并把“防越省越费”ROI 门禁落到代码层。

- **MCP 进程内托管守护服务 & 干净启动器**（`src/mcp-server.ts`、`src/daemon-client.ts`）：移除 `wscript`/`schtasks`/`Win32_Process.Create`/`-ExecutionPolicy Bypass` 等易触发误报的启动套路。
- **重启中断任务自动回收 (`recovering`)**（`src/daemon.ts`、`src/cli.ts`）：带有效 `conversationId` 的中断 `tokensave` 任务在重启后自动零额度收割。
- **代码级 ROI 门禁与核算**（`src/tokensave-orchestrator.ts`、`src/tokensave.ts`、`src/cli.ts`）：本地交互小迭代自动路由 `native_agy`；新增 Prompt Cache TTL 风险门禁、`tokensave-roi` 真实账单与 `tokensave-brief` 子代理卡片。
- **验证**：`63/63 PASS`。

---

## [1.4.3] - 2026-12-03
- **修复**：移除 PowerShell `-EncodedCommand` 导致的 `spawn EPERM` 拦截，改用纯 ASCII 跳板/文件脚本，并补齐 `daemon --help` 与单实例复用保护（`59/59 PASS`）。

## [1.4.2] - 2026-12-03
- **新增**：红区（`>=140k`）自动委派子代理接棒、CLI `apply`/路径解析修复、harvest 账本恢复、流式输出宽限与锁状态可见性。

## [1.4.1] - 2026-12-03
- **新增**：JIT 约束注入、大幅瘦身 `SKILL.md`、Chat 默认开启 High 思考等级与短拒自动升级。

## [1.4.0] - 2026-12-03
- **新增**：双时钟活性超时、零配额 `tokensave-harvest` 回收、临时 `gemini-code-*` 下载噪声过滤、活跃任务关机保护与零 Token 引用审计。

## [1.3.0] - 2026-12-03
- **新增**：完整 **TokenSave 五模式套件**（`auto` / `goal` / `main` / `mk1` / `mk2`）、五大代码强制安全铁闸、智能 ZIP 打包与 `docs/wiki/` 文档体系。
