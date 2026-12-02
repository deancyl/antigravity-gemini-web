import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DaemonClient } from "./daemon-client.js";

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
  const client = new DaemonClient(rootDir);
  const server = new McpServer({
    name: "gemini-web-bridge",
    version: "1.0.0",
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
            (timeout_ms ?? 240000) + 15000,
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
    "省 Token 外包执行器（/gemini-web-tokensave 核心工具）：由本地守护进程零 AGY Token 打包脱敏 context_paths 上传至 Gemini 网页端（按任务类型自动路由至 Task / Chat / Deep Research 模式），将完整长文/代码原子落盘并执行机械质检，仅向 AGY 回传精简摘要、目录行号、落盘路径与真实净省 Token 账本。默认混合等待 90s（中短任务 1 次直出，超长任务自动转后台不超时）。",
    {
      goal: z.string().min(1).describe("简洁明确的任务目标与要求"),
      task_type: z
        .enum(["code", "analyze", "draft", "summarize", "transform", "research", "general"])
        .optional()
        .describe("任务类型（默认 general）：code/analyze/draft 默认走 Task 模式；summarize/transform 默认走极速 Chat 模式；research 走 Deep Research/Task"),
      context_paths: z
        .array(z.string())
        .optional()
        .describe("需上传给 Gemini 网页端的本地文件或目录路径列表（由 Daemon 零 AGY Token 脱敏打包/直传，AGY 无需预读）"),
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
        .describe("代码任务设为 true 时，自动将回复中的 `file:<relpath>` 代码块提取到隔离暂存区 staged/ 并跑机械质检，供 gemini_web_tokensave_apply 零输出 Token 审校合入（默认 false）"),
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
      model: z.string().optional().describe("可选模型关键词（如 Deeper analysis、Everyday help、Auto）"),
      account: z.string().optional().describe("可选指定账号标识"),
      conversation_id: z
        .string()
        .optional()
        .describe("历史对话 ID/URL，用于多轮省 Token 续聊（保留云端上下文与文件，无需重传）"),
      allow_parallel: z
        .boolean()
        .optional()
        .describe("默认 false（严格单线程）；仅任务完全独立时设 true"),
      async: z
        .boolean()
        .optional()
        .describe("设为 true 立即返回 taskId 在后台运行；默认 false（混合等待 wait_ms 后未完自动转后台）"),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(150000)
        .optional()
        .describe("混合同步等待上限毫秒数（默认 90000ms，超时平滑返回 running 状态不丢失）"),
    },
    async (args) => {
      try {
        const waitMs = args.async ? 0 : (args.wait_ms ?? 90000);
        return formatResult(
          await client.request(
            "POST",
            "/api/tokensave/run",
            {
              goal: args.goal,
              ...(args.task_type ? { taskType: args.task_type } : {}),
              ...(args.context_paths ? { contextPaths: args.context_paths } : {}),
              ...(args.exclude_globs ? { excludeGlobs: args.exclude_globs } : {}),
              ...(args.max_bundle_kb !== undefined ? { maxBundleKb: args.max_bundle_kb } : {}),
              ...(args.output_path ? { outputPath: args.output_path } : {}),
              ...(args.extract_files === true ? { extractFiles: true } : {}),
              ...(args.mode ? { mode: args.mode } : {}),
              ...(args.allow_fallback_to_chat === true ? { allowFallbackToChat: true } : {}),
              ...(args.response_mode ? { responseMode: args.response_mode } : {}),
              ...(args.max_summary_chars !== undefined ? { maxSummaryChars: args.max_summary_chars } : {}),
              ...(args.model ? { model: args.model } : {}),
              ...(args.account ? { account: args.account } : {}),
              ...(args.conversation_id ? { conversationId: args.conversation_id } : {}),
              ...(args.allow_parallel === true ? { allowParallel: true } : {}),
              ...(args.async === true ? { async: true } : {}),
              waitMs,
            },
            waitMs + 30000,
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
    },
    async (args) => {
      try {
        return formatResult(
          await client.request(
            "POST",
            "/api/tokensave/apply",
            {
              taskId: args.task_id,
              workspaceRoot: args.workspace_root,
              dryRun: args.dry_run !== false,
              ...(args.files ? { files: args.files } : {}),
              ...(args.verify_cmd ? { verifyCmd: args.verify_cmd } : {}),
              rollbackOnVerifyFail: args.rollback_on_verify_fail !== false,
              ...(args.force === true ? { force: true } : {}),
              ...(args.rollback === true ? { rollback: true } : {}),
            },
            90000,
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

const isDirectMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").slice(-2).join("/"));

if (isDirectMain) {
  const server = createGeminiWebMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
