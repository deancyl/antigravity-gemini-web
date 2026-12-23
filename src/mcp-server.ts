import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DaemonClient } from "./daemon-client.js";
import { readTextUtf8Sig, resolveDefaultRootDir } from "./storage.js";

function readServerVersion(rootDir?: string): string {
  try {
    const pluginPath = path.join(rootDir ?? resolveDefaultRootDir(), "plugin.json");
    const parsed = JSON.parse(readTextUtf8Sig(pluginPath)) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // fall back to hardcoded release version
  }
  return "1.7.0";
}

function formatResult(payload: unknown): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  const isError =
    typeof payload === "object" &&
    payload !== null &&
    "ok" in payload &&
    (payload as { ok?: unknown }).ok === false;
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createGeminiWebMcpServer(rootDir?: string): McpServer {
  const client = new DaemonClient(rootDir, makeInProcessDaemonHost(rootDir));
  const server = new McpServer({
    name: "gemini-web-bridge",
    version: readServerVersion(rootDir),
  });

  server.tool(
    "gemini_web_daemon_status",
    "检查 Gemini 网页版后台守护服务运行状态、端口与当前活动的 Chrome 会话。",
    {},
    async () => {
      try {
        const res = await client.health();
        return formatResult(res);
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_list_accounts",
    "列出所有已配置的 Gemini 网页版独立账号 Profile、默认账号、最近认证状态、等级与冷却状态；可选传入 refresh_stale=true 串行静默刷新所有超期未检账号，或 refresh_all=true 刷新全部账号等级。",
    {
      refresh_stale: z
        .boolean()
        .optional()
        .describe("设为 true 时先单线程静默刷新所有 tierStale 过期账号的会员等级（默认 false 不刷新）"),
      refresh_all: z
        .boolean()
        .optional()
        .describe("设为 true 时先单线程静默刷新全部已登录账号的会员等级（刚充值想立刻全量生效时使用，默认 false）"),
    },
    async ({ refresh_stale, refresh_all }) => {
      try {
        if (refresh_all === true || refresh_stale === true) {
          const scope = refresh_all === true ? "all" : "stale";
          return formatResult(
            await client.request("POST", "/api/accounts/refresh", { scope }, 180000),
          );
        }
        return formatResult(await client.request("GET", "/api/accounts"));
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_login_account",
    "以纯净无自动化标志的正式版 Chrome 打开指定账号的独立 Profile 窗口，供用户手动登录 Google 账号或完成安全验证。登录完成后请提醒用户关闭该登录窗口。",
    {
      account: z
        .string()
        .optional()
        .describe("账号标识（如 personal、work、ultra），留空则使用默认账号"),
      label: z.string().optional().describe("可选的账号备注名（如 个人Pro号 / 公司账号）"),
    },
    async ({ account, label }) => {
      try {
        return formatResult(
          await client.request("POST", "/api/accounts/login", {
            ...(account ? { account } : {}),
            ...(label ? { label } : {}),
          }),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_switch_account",
    "切换后续调用默认使用的 Gemini 网页版账号标识。",
    {
      account: z.string().min(1).describe("要设为默认的账号标识"),
    },
    async ({ account }) => {
      try {
        return formatResult(await client.request("POST", "/api/accounts/default", { account }));
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_close_session",
    "安全关闭指定账号或全部账号的受控 Chrome 自动化会话并释放 Profile 锁。",
    {
      account: z.string().optional().describe("指定账号标识；留空则关闭所有受控 Chrome 会话"),
    },
    async ({ account }) => {
      try {
        return formatResult(
          await client.request("POST", "/api/accounts/close-session", {
            ...(account ? { account } : {}),
          }),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_list_capabilities",
    "实时探测指定账号在 Gemini 网页版当前可见的模型列表、可用任务模式（Deep Research/Canvas/生图/视频）与 Gems 列表。",
    {
      account: z.string().optional().describe("账号标识，留空使用默认账号"),
    },
    async ({ account }) => {
      try {
        return formatResult(
          await client.request("POST", "/api/capabilities", {
            ...(account ? { account } : {}),
          }, 90000),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_ask",
    "向 Gemini 网页版发送提示词并同步等待回复。支持切换账号、指定模型、开启模式（chat/canvas/image/video）、使用 Gem、上传本地文件、传入 conversation_id 多轮续聊，并自动无损提取 Markdown 与下载生成的图片/视频到本地。",
    {
      prompt: z.string().min(1).describe("发送给 Gemini 网页版的提示词"),
      account: z.string().optional().describe("账号标识，留空使用默认账号"),
      model: z.string().optional().describe("目标模型名称或关键词（如 Flash、Pro、Thinking）"),
      mode: z
        .enum(["chat", "task", "canvas", "image", "video"])
        .optional()
        .describe("任务模式，默认 chat；复杂多步任务可用 task；视频或长时间生成建议改用 gemini_web_start_task 异步执行"),
      gem: z.string().optional().describe("Gem 名称或完整 https://gemini.google.com/gem/... URL"),
      files: z.array(z.string()).optional().describe("待上传的本地文件绝对路径列表"),
      conversation_id: z
        .string()
        .optional()
        .describe("历史对话 ID 或完整对话 URL，用于多轮续聊；留空则开启新对话"),
      allow_parallel: z
        .boolean()
        .optional()
        .describe("默认 false（严格单线程）；仅在确实有必要且任务完全独立时设为 true 以启用空闲优先跨号并行"),
      timeout_ms: z.number().int().positive().optional().describe("可选等待超时（毫秒）"),
    },
    async ({ prompt, account, model, mode, gem, files, conversation_id, allow_parallel, timeout_ms }) => {
      const effectiveWaitMs = timeout_ms ?? 155000;
      try {
        return formatResult(
          await client.request(
            "POST",
            "/api/ask",
            {
              prompt,
              ...(account ? { account } : {}),
              ...(model ? { model } : {}),
              ...(mode ? { mode } : {}),
              ...(gem ? { gem } : {}),
              ...(files ? { files } : {}),
              ...(conversation_id ? { conversationId: conversation_id } : {}),
              ...(allow_parallel === true ? { allowParallel: true } : {}),
              ...(timeout_ms ? { timeoutMs: timeout_ms } : {}),
            },
            effectiveWaitMs + 10000,
          ),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_start_task",
    "异步提交一个 Gemini 网页版后台长任务（推荐用于视频生成、批量生图或耗时推理），立即返回 task_id；任务在独立守护进程持久化运行，通过 gemini_web_get_task_status 轮询结果。",
    {
      prompt: z.string().min(1).describe("任务提示词"),
      account: z.string().optional().describe("账号标识"),
      model: z.string().optional().describe("目标模型名称或关键词"),
      mode: z
        .enum(["chat", "task", "canvas", "image", "video"])
        .optional()
        .describe("任务模式（如 task / image / video / canvas / chat）"),
      gem: z.string().optional().describe("Gem 名称或 URL"),
      files: z.array(z.string()).optional().describe("本地上传文件路径列表"),
      conversation_id: z.string().optional().describe("可选历史对话 ID/URL"),
      allow_parallel: z
        .boolean()
        .optional()
        .describe("默认 false（严格单线程）；仅在确实有必要且任务完全独立时设为 true"),
    },
    async ({ prompt, account, model, mode, gem, files, conversation_id, allow_parallel }) => {
      try {
        return formatResult(
          await client.request("POST", "/api/tasks/ask", {
            prompt,
            ...(account ? { account } : {}),
            ...(model ? { model } : {}),
            ...(mode ? { mode } : {}),
            ...(gem ? { gem } : {}),
            ...(files ? { files } : {}),
            ...(conversation_id ? { conversationId: conversation_id } : {}),
            ...(allow_parallel === true ? { allowParallel: true } : {}),
          }),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_start_deep_research",
    "启动 Gemini 网页版 Deep Research 深度研究异步任务，立即返回 task_id。支持 auto_start=true 自动确认研究计划并跑完，或 auto_start=false 先停在 awaiting_confirmation 返回研究计划供审核。",
    {
      topic: z.string().min(1).describe("深度研究主题与具体要求"),
      account: z.string().optional().describe("账号标识"),
      model: z.string().optional().describe("可选模型关键词"),
      auto_start: z
        .boolean()
        .optional()
        .describe("是否自动点击“开始研究”按钮（默认 true）；设为 false 则先返回研究计划待确认"),
      allow_parallel: z
        .boolean()
        .optional()
        .describe("默认 false（严格单线程）；仅在确实需要与另一独立任务并行时设为 true"),
    },
    async ({ topic, account, model, auto_start, allow_parallel }) => {
      try {
        return formatResult(
          await client.request("POST", "/api/tasks/deep-research", {
            topic,
            ...(account ? { account } : {}),
            ...(model ? { model } : {}),
            ...(auto_start !== undefined ? { autoStart: auto_start } : {}),
            ...(allow_parallel === true ? { allowParallel: true } : {}),
          }),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_confirm_deep_research",
    "确认并开始执行处于 awaiting_confirmation 状态的 Deep Research 研究计划。",
    {
      task_id: z.string().min(1).describe("待确认的 Deep Research task_id"),
    },
    async ({ task_id }) => {
      try {
        return formatResult(
          await client.request("POST", `/api/tasks/${encodeURIComponent(task_id)}/confirm`),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_tokensave_run",
    "省 Token 外包执行器（/gemini-web-tokensave 核心工具）：由本地守护进程零 AGY Token 打包脱敏 context_paths 上传至 Gemini 网页端（按任务类型自动路由至 Task / Chat / Deep Research 模式），将完整长文/代码原子落盘并执行机械质检，仅向 AGY 回传精简摘要、目录行号、落盘路径与真实净省 Token 账本。默认混合等待 140s（中短任务 1 次直出，超长任务自动转后台不超时）。",
    {
      goal: z.string().min(1).describe("简洁明确的任务目标与要求"),
      task_type: z
        .enum(["code", "analyze", "draft", "summarize", "transform", "research", "handoff", "review", "visual_qa", "general"])
        .optional()
        .describe("任务类型（默认 general）：code/analyze/draft/handoff 默认走 Task；review 按 diff 规模自适应（<500 行纯 diff 走快通道 Chat 保缓存，>=500 行或带额外 context 走 Task）；visual_qa/summarize/transform 走极速 Chat；research 走 Deep Research/Task"),
      context_paths: z
        .array(z.string())
        .optional()
        .describe("需上传给 Gemini 网页端的本地文件或目录路径列表（由 Daemon 零 AGY Token 脱敏打包/直传，AGY 无需预读）"),
      handoff_conversation_id: z
        .string()
        .optional()
        .describe("【mk1 零 Token 交接棒】传入 Antigravity conversationId，由 Daemon 直接读取本地精简 transcript.jsonl（绝不碰 transcript_full.jsonl）生成 HANDOFF.md 并自动打包交给 Gemini 网页端接力"),
      handoff_max_turns: z
        .number()
        .int()
        .min(2)
        .max(30)
        .optional()
        .describe("【mk1】从 transcript.jsonl 提取的最近轮数上限（默认 12）"),
      git_diff_repo: z
        .string()
        .optional()
        .describe("【mk2 交叉 Code Review / mk1 现场快照】传入本地 Git 仓库路径，Daemon 零 AGY Token 自动提取脱敏 git diff 打包供 Gemini 网页端交叉审稿"),
      git_diff_mode: z
        .enum(["all", "unstaged", "staged", "head"])
        .optional()
        .describe("【mk2】git diff 提取范围：all(默认，相对 HEAD 全部改动) / unstaged / staged / head(最近一次提交 HEAD~1..HEAD)"),
      git_diff_paths: z
        .array(z.string())
        .optional()
        .describe("【mk2 多工具仓库强推荐】限定 git diff 提取的子目录/文件相对路径列表（如 [\"tools/gemini-web-bridge\"]），防止 Monorepo 跨目录改动触发 256KB 截断丢掉目标代码"),
      exclude_globs: z
        .array(z.string())
        .optional()
        .describe("可选排除路径通配符（如 *.test.ts、docs/archive/**）"),
      max_bundle_kb: z
        .number()
        .int()
        .min(16)
        .max(2048)
        .optional()
        .describe("文本/代码打包上限（KB，默认 512，上限 2048）"),
      output_path: z
        .string()
        .optional()
        .describe("可选完整报告落盘路径；留空默认保存至 data/outputs/<task_id>/report.md"),
      extract_files: z
        .boolean()
        .optional()
        .describe("代码任务设为 true 时，自动将回复中的 `file:<relpath>`/`patch:<relpath>` 代码块以及 Task 原生下载的 .zip/源码文件提取到隔离暂存区 staged/ 并跑机械质检，供 gemini_web_tokensave_apply 零输出 Token 审校合入（默认 false）"),
      pack_zip: z
        .union([z.boolean(), z.literal("auto")])
        .optional()
        .describe("上下文打包格式：默认 auto（code/analyze 遇 >=8 个源码文件或 >180KB 自动打 context-codebase.zip 保留目录树不截断，小任务用 context-bundle.md）；可显式传 true/false 强制切换"),
      force_reupload: z
        .boolean()
        .optional()
        .describe("带 conversation_id 续聊时默认按 SHA-256 跳过未修改文件；设为 true 强制全量重传"),
      output_format: z
        .enum(["markdown", "json"])
        .optional()
        .describe("输出格式：默认 markdown；设为 json 时自动提取校验合法 JSON 并落盘 report.json"),
      mode: z
        .enum(["auto", "task", "chat", "deep_research", "canvas"])
        .optional()
        .describe("执行模式，默认 auto（按 task_type 智能分层路由并在 task 全冷却时透明降级至 chat）；显式指定 task 则严格锁定"),
      allow_fallback_to_chat: z
        .boolean()
        .optional()
        .describe("当显式指定 mode=task 且所有账号无 task 能力或全冷却时，是否允许降级到 chat 模式（默认 false）"),
      response_mode: z
        .enum(["compact", "full"])
        .optional()
        .describe("返回给 AGY 的详细度：默认 compact（极简摘要+目录+落盘路径，强省 Token）；仅确有需要时设 full"),
      max_summary_chars: z
        .number()
        .int()
        .min(200)
        .max(3000)
        .optional()
        .describe("精简摘要最大字符数（默认 1000）"),
      model: z.string().optional().describe("可选模型关键词（默认 Chat/Task 均自动选用 Deeper analysis / 4 Neon；可显式传 Auto、Everyday help 等覆盖）"),
      thinking_level: z
        .enum(["low", "medium", "high"])
        .optional()
        .describe("可选思考等级（仅 Chat + 4 Neon 生效，默认 high / Extra thorough；priority=speed 时默认 low）"),
      priority: z
        .enum(["balanced", "speed", "quality"])
        .optional()
        .describe("自动路由优化偏好：balanced（默认，平衡 4 Neon 质量/Task 配额/AGY 120s Prompt Cache）、speed（保 Cache 优先 Chat，无附件思考降为 low）、quality（凡带附件优先锁 Task + 4 Neon）"),
      account: z.string().optional().describe("可选指定账号标识"),
      conversation_id: z
        .string()
        .optional()
        .describe("历史对话 ID/URL，用于多轮省 Token 续聊（保留云端上下文与文件，无需重传）"),
      allow_parallel: z
        .boolean()
        .optional()
        .describe("默认 false（严格单线程）；仅任务完全独立时设 true"),
      min_diff_lines: z
        .number()
        .int()
        .min(0)
        .max(5000)
        .optional()
        .describe("【mk2 盈亏门禁】当仅传 git_diff_repo 且变更总行数低于该阈值时，Daemon 0 AGY Token 直接返回 skipped(BELOW_BREAKEVEN)；auto/chat 建议 100，显式 task 建议 200"),
      async: z
        .boolean()
        .optional()
        .describe("设为 true 立即返回 taskId 在后台运行；默认 false（混合等待 wait_ms 后未完自动转后台）"),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(240000)
        .optional()
        .describe("混合同步等待上限毫秒数（默认 140000ms，留足裕度防撞 MCP 180s 断连；上限 240000ms，超时平滑返回 running 状态）"),
    },
    async (args) => {
      try {
        const waitMs = args.async ? 0 : (args.wait_ms ?? 140000);
        return formatResult(
          await client.request(
            "POST",
            "/api/tokensave/run",
            {
              goal: args.goal,
              ...(args.task_type ? { taskType: args.task_type } : {}),
              ...(args.context_paths ? { contextPaths: args.context_paths } : {}),
              ...(args.handoff_conversation_id ? { handoffConversationId: args.handoff_conversation_id } : {}),
              ...(args.handoff_max_turns !== undefined ? { handoffMaxTurns: args.handoff_max_turns } : {}),
              ...(args.git_diff_repo ? { gitDiffRepo: args.git_diff_repo } : {}),
              ...(args.git_diff_mode ? { gitDiffMode: args.git_diff_mode } : {}),
              ...(args.git_diff_paths ? { gitDiffPaths: args.git_diff_paths } : {}),
              ...(args.min_diff_lines !== undefined ? { minDiffLines: args.min_diff_lines } : {}),
              ...(args.exclude_globs ? { excludeGlobs: args.exclude_globs } : {}),
              ...(args.max_bundle_kb !== undefined ? { maxBundleKb: args.max_bundle_kb } : {}),
              ...(args.output_path ? { outputPath: args.output_path } : {}),
              ...(args.extract_files === true ? { extractFiles: true } : {}),
              ...(args.pack_zip !== undefined ? { packZip: args.pack_zip } : {}),
              ...(args.force_reupload === true ? { forceReupload: true } : {}),
              ...(args.output_format ? { outputFormat: args.output_format } : {}),
              ...(args.mode ? { mode: args.mode } : {}),
              ...(args.allow_fallback_to_chat === true ? { allowFallbackToChat: true } : {}),
              ...(args.response_mode ? { responseMode: args.response_mode } : {}),
              ...(args.max_summary_chars !== undefined ? { maxSummaryChars: args.max_summary_chars } : {}),
              ...(args.model ? { model: args.model } : {}),
              ...(args.thinking_level ? { thinkingLevel: args.thinking_level } : {}),
              ...(args.priority ? { priority: args.priority } : {}),
              ...(args.account ? { account: args.account } : {}),
              ...(args.conversation_id ? { conversationId: args.conversation_id } : {}),
              ...(args.allow_parallel === true ? { allowParallel: true } : {}),
              ...(args.async === true ? { async: true } : {}),
              waitMs,
            },
            waitMs + 25000,
          ),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_tokensave_apply",
    "零 AGY 输出 Token 审核与合入工具：针对 gemini_web_tokensave_run(extract_files=true) 生成的暂存区文件，默认 dry_run=true 返回精简差异清单（+行/-行、机械质检告警、diff.patch 路径）；审核通过后设 dry_run=false 由 Daemon 自动备份、原子写入工作区并运行 verify_cmd 验证（失败默认自动回滚），也支持 rollback=true 一键还原。",
    {
      task_id: z.string().min(1).describe("gemini_web_tokensave_run 返回的 taskId"),
      workspace_root: z.string().min(1).describe("目标工作区根目录绝对路径"),
      dry_run: z
        .boolean()
        .optional()
        .describe("默认 true（仅输出极简差异清单、机械质检告警与 diff.patch，不改写工作区）；审核通过后设 false 执行原子合入"),
      files: z
        .array(z.string())
        .optional()
        .describe("可选白名单相对路径列表（仅审核/合入指定文件）"),
      allowed_paths: z
        .array(z.string())
        .optional()
        .describe("【安全铁闸】允许写入的相对目录/路径白名单（如 [\"tools/gemini-web-bridge\"]），任何越界文件修改将被直接拦截"),
      verify_cmd: z
        .string()
        .optional()
        .describe("dry_run=false 时可选合入后立即执行的本地验证命令（如 npm run build && npm test）"),
      rollback_on_verify_fail: z
        .boolean()
        .optional()
        .describe("verify_cmd 失败时是否自动回滚工作区至备份快照（默认 true）"),
      force: z
        .boolean()
        .optional()
        .describe("即使存在 error 级质检告警也强制写入（默认 false，强烈不建议开启）"),
      rollback: z
        .boolean()
        .optional()
        .describe("设为 true 时直接从该任务的 backup/ 快照一键回滚工作区（默认 false）"),
      auto_fix_retries: z
        .number()
        .int()
        .min(0)
        .max(2)
        .optional()
        .describe("verify_cmd 失败回滚后自动发回原 Gemini Web 对话修正补丁的最大重试次数（默认 0 保守关闭，建议按需设 1）"),
    },
    async (args) => {
      try {
        const timeoutMs = args.auto_fix_retries && args.auto_fix_retries > 0 ? 360000 : 120000;
        return formatResult(
          await client.request(
            "POST",
            "/api/tokensave/apply",
            {
              taskId: args.task_id,
              workspaceRoot: args.workspace_root,
              dryRun: args.dry_run !== false,
              ...(args.files ? { files: args.files } : {}),
              ...(args.allowed_paths ? { allowedPaths: args.allowed_paths } : {}),
              ...(args.verify_cmd ? { verifyCmd: args.verify_cmd } : {}),
              rollbackOnVerifyFail: args.rollback_on_verify_fail !== false,
              ...(args.force === true ? { force: true } : {}),
              ...(args.rollback === true ? { rollback: true } : {}),
              ...(args.auto_fix_retries !== undefined ? { autoFixRetries: args.auto_fix_retries } : {}),
            },
            timeoutMs,
          ),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_tokensave_read_section",
    "零浪费按章节读取工具：从已落盘的长 Markdown 报告中按标题关键词精准提取单个章节内容，避免将整份大报告读入 AGY 上下文。",
    {
      task_id: z.string().min(1).describe("gemini_web_tokensave_run 返回的 taskId"),
      heading: z.string().min(1).describe("目标章节标题关键词（大小写不敏感子串匹配）"),
      max_chars: z.number().int().min(200).max(20000).optional().describe("最大返回字符数（默认 6000）"),
    },
    async ({ task_id, heading, max_chars }) => {
      try {
        const qs = new URLSearchParams({
          taskId: task_id,
          heading,
          ...(max_chars !== undefined ? { maxChars: String(max_chars) } : {}),
        });
        return formatResult(await client.request("GET", `/api/tokensave/section?${qs.toString()}`));
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_tokensave_auto_plan",
    "零 AGY Token 智能路由预检器（/gemini-web-tokensave-auto）：检测当前会话上下文水位（绿/黄/红三段缓存保护）、Git 仓库与 diff 规模、多模态文件特征及任务原型，确定性返回应使用 native_agy / main / mk1 / mk2 / goal 哪一子模式与最优参数。",
    {
      goal: z.string().min(1).describe("用户的任务描述"),
      workspace_root: z.string().optional().describe("当前工作区根目录绝对路径"),
      conversation_id: z.string().optional().describe("当前 AGY 会话 ID（用于零 Token 测量当前上下文水位与缓存风险区）"),
      context_paths: z.array(z.string()).optional().describe("可选目标文件/目录路径列表"),
      git_diff_paths: z.array(z.string()).optional().describe("可选多工具仓库中需检查 diff 的相对子目录列表"),
    },
    async (args) => {
      try {
        return formatResult(
          await client.request("POST", "/api/tokensave/classify", {
            goal: args.goal,
            ...(args.workspace_root ? { workspaceRoot: args.workspace_root } : {}),
            ...(args.conversation_id ? { conversationId: args.conversation_id } : {}),
            ...(args.context_paths ? { contextPaths: args.context_paths } : {}),
            ...(args.git_diff_paths ? { gitDiffPaths: args.git_diff_paths } : {}),
          }),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_tokensave_goal_step",
    "双脑证据闭环状态机工具（/gemini-web-tokensave-goal）：管理 init（初始化目标与客观 Exit Gate）、snapshot（Round 0 基线快照）、record（记录本轮实证验证结果并执行双因子防误杀停滞熔断）、status、rollback（一键无损还原基线）与 stop。",
    {
      action: z.enum(["init", "snapshot", "record", "status", "rollback", "stop"]).describe("状态机操作类型"),
      goal_id: z.string().optional().describe("已存在的 goalId（除 init 外必填）"),
      goal: z.string().optional().describe("init 必填：不可变目标描述"),
      workspace_root: z.string().optional().describe("init 必填：工作区根目录绝对路径"),
      exit_criteria: z.array(z.string()).optional().describe("init 必填：至少 1 条客观可执行的验收标准"),
      allowed_paths: z.array(z.string()).optional().describe("init 可选：允许修改的相对路径白名单"),
      max_rounds: z.number().int().min(1).max(6).optional().describe("init 可选：最大修改轮次（默认 4，上限 6）"),
      files: z.array(z.string()).optional().describe("snapshot 必填：首次修改前需快照的相对路径列表"),
      kind: z.enum(["edit", "evidence"]).optional().describe("record 可选：edit(修改轮) 或 evidence(纯补证轮，不占停滞计数)"),
      task_id: z.string().optional().describe("record 可选：关联的 tokensave taskId"),
      conversation_id: z.string().optional().describe("绑定的 Gemini Web conversationId"),
      changed_files: z.array(z.string()).optional().describe("record 可选：本轮修改的相对路径列表"),
      verify_command: z.string().optional().describe("record 可选：本地执行的验证命令"),
      verify_exit_code: z.number().int().optional().describe("record：真实命令退出码（passed=true 需为 0）"),
      visual_qa_p0_count: z.number().int().min(0).optional().describe("record：视觉 QA 报告的 P0 阻断数（passed=true 需为 0）"),
      passed: z.boolean().optional().describe("record：本轮客观验收是否通过"),
      failed_checks: z.number().int().min(0).optional().describe("record 可选：失败测试项数（用于双因子进展判定）"),
      passed_checks: z.number().int().min(0).optional().describe("record 可选：通过测试项数"),
      error_tail: z.string().optional().describe("record 可选：失败日志尾部（<=4KB）"),
      need_files: z.array(z.string()).optional().describe("record 可选：云端请求的补证文件列表"),
      notes: z.string().optional().describe("record 可选：本地审校或探针实测补充说明"),
    },
    async (args) => {
      try {
        if (args.action === "status") {
          if (!args.goal_id) throw new Error("status 操作缺少 goal_id");
          return formatResult(await client.request("GET", `/api/tokensave/goal/${encodeURIComponent(args.goal_id)}`));
        }
        return formatResult(
          await client.request("POST", `/api/tokensave/goal/${args.action}`, args),
        );
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_get_task_status",
    "查询后台异步任务的执行状态、研究计划、最终 Markdown 文本或精简摘要（tokensave 任务默认返回极简摘要以防污染 AGY 上下文）；省略 task_id 时列出最近任务。",
    {
      task_id: z.string().optional().describe("任务 ID；留空返回最近 50 条任务列表"),
      compact: z
        .boolean()
        .optional()
        .describe("是否裁剪长正文仅返回精简摘要（tokensave 任务默认 true；普通任务默认 false）"),
    },
    async ({ task_id, compact }) => {
      try {
        const query = compact === undefined ? "" : `?compact=${compact ? "true" : "false"}`;
        const apiPath = task_id
          ? `/api/tasks/${encodeURIComponent(task_id)}${query}`
          : `/api/tasks${query}`;
        return formatResult(await client.request("GET", apiPath));
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  server.tool(
    "gemini_web_list_conversations",
    "列出最近记录的 Gemini 网页版对话 ID、URL 与所属账号，方便接续历史上下文。",
    {},
    async () => {
      try {
        return formatResult(await client.request("GET", "/api/conversations"));
      } catch (err) {
        return formatResult({
          ok: false,
          error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  );

  return server;
}

/**
 * The MCP server is spawned by the Antigravity host over stdio and lives for the whole IDE session,
 * outside any run_command Job Object. Hosting the HTTP daemon inside this process (no child spawn)
 * keeps it alive across CLI invocations and avoids spawn EPERM / antivirus launcher heuristics.
 */
let inProcessHosting: Promise<void> | null = null;

export function makeInProcessDaemonHost(rootDir?: string): () => Promise<void> {
  // Process-wide single-flight: concurrent callers share one startDaemon(); once settled the slot is
  // released so a later call can re-host after `stop --drain` or a crash.
  return () => {
    if (!inProcessHosting) {
      inProcessHosting = (async () => {
        const { startDaemon } = await import("./daemon.js");
        await startDaemon(rootDir);
      })().finally(() => {
        inProcessHosting = null;
      });
    }
    return inProcessHosting;
  };
}

export async function hostDaemonIfAbsent(rootDir?: string): Promise<void> {
  const client = new DaemonClient(rootDir, makeInProcessDaemonHost(rootDir));
  try {
    await client.ensureDaemonRunning();
  } catch (err) {
    process.stderr.write(`[gemini-web-mcp] in-process daemon host failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

const isDirectMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").slice(-2).join("/"));

if (isDirectMain) {
  const server = createGeminiWebMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (process.env.GWB_MCP_NO_DAEMON_HOST !== "1") {
    void hostDaemonIfAbsent();
  }
}
