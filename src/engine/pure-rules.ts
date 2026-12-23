import crypto from "node:crypto";
import path from "node:path";
import { Locator, Page } from "playwright-core";
import { sleep } from "../storage.js";
import { isShortModelRefusal } from "../tokensave.js";
import {
  BridgeError,
  InteractionMode,
  ThinkingLevel,
} from "../types.js";

const TRANSIENT_GEMINI_CODE_DOWNLOAD_RE = /^gemini-code-\d+\.[a-z0-9]+$/i;

export function isTransientCodeSnippetDownloadName(filename: string): boolean {
  return TRANSIENT_GEMINI_CODE_DOWNLOAD_RE.test(path.basename(filename.trim()));
}

const MEDIA_QUOTA_OR_CAPACITY_RE =
  /reached your.*limit|usage limit|daily limit|image generation limit|video generation limit|unusually high traffic|full capacity|try again (?:later|tomorrow)|resets? tomorrow|已达上限|额度已用完|达到.*上限|今日.*上限|(?:视频|图片)生成.*上限|繁忙|稍后再试|明天再试/i;

const MEDIA_TRANSIENT_SERVICE_ERROR_RE =
  /sorry,\s*something went wrong|seem to be encountering an error|encountered an error doing what you asked|having a hard time fulfilling your request|please try your request again|could you try again|can i try something else/i;

const MEDIA_MODE_SLIP_RE =
  /我(?:只是)?一个(?:语言模型|文本\s*ai|人工智能|ai)|身为一个语言模型|这超出了我的设计用途|无法提供这方面的帮助|在这方面没法帮到你|i'm just a text\s*ai|as a (?:text\s*ai|language model)|can't create (?:images|videos)|cannot generate (?:images|videos)|无法生成(?:图片|视频)/i;

const MEDIA_POLICY_REFUSAL_RE =
  /i'm sorry|sorry,|can't generate|cannot generate|unable to (?:generate|create|fulfill)|violates|policy|抱歉|无法生成/i;

const VIDEO_PLAYER_PLACEHOLDER_RE = /your video is ready|0:\d{2}\s*\/\s*0:\d{2}/i;

export type MediaFailureKind =
  | "ok"
  | "quota_exceeded"
  | "transient_service_error"
  | "mode_not_activated"
  | "safety_or_refusal"
  | "missing_media_after_ready";

export function isVideoWaitingForMediaText(text: string): boolean {
  return VIDEO_PLAYER_PLACEHOLDER_RE.test((text || "").trim());
}

export function isExplicitMediaErrorOrRefusalText(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  return (
    MEDIA_QUOTA_OR_CAPACITY_RE.test(t) ||
    MEDIA_TRANSIENT_SERVICE_ERROR_RE.test(t) ||
    MEDIA_MODE_SLIP_RE.test(t) ||
    (t.length < 400 && (MEDIA_POLICY_REFUSAL_RE.test(t) || isShortModelRefusal(t)))
  );
}

export function classifyMediaOutcome(params: {
  mode: InteractionMode;
  text: string;
  mediaCount: number;
  quotaWarning?: string;
}): { kind: MediaFailureKind; retryable: boolean; shouldCooldown: boolean; reason?: string } {
  if ((params.mode !== "image" && params.mode !== "video") || params.mediaCount > 0) {
    return { kind: "ok", retryable: false, shouldCooldown: false };
  }
  const text = (params.text || "").trim();
  const combined = `${params.quotaWarning ?? ""} ${text}`.trim();
  if (MEDIA_QUOTA_OR_CAPACITY_RE.test(combined)) {
    return {
      kind: "quota_exceeded",
      retryable: true,
      shouldCooldown: true,
      reason: combined.slice(0, 200),
    };
  }
  if (isVideoWaitingForMediaText(text)) {
    return {
      kind: "missing_media_after_ready",
      retryable: false,
      shouldCooldown: false,
      reason: "页面已显示视频就绪占位，但未捕获或下载到视频文件（请优先使用 tokensave-harvest 零额度回收或人工确认）。",
    };
  }
  if (MEDIA_TRANSIENT_SERVICE_ERROR_RE.test(text)) {
    return {
      kind: "transient_service_error",
      retryable: true,
      shouldCooldown: false,
      reason: text.slice(0, 200),
    };
  }
  if (MEDIA_MODE_SLIP_RE.test(text) || isShortModelRefusal(text)) {
    return {
      kind: "mode_not_activated",
      retryable: true,
      shouldCooldown: false,
      reason: text.slice(0, 200),
    };
  }
  if (MEDIA_POLICY_REFUSAL_RE.test(text)) {
    return {
      kind: "safety_or_refusal",
      retryable: false,
      shouldCooldown: false,
      reason: text.slice(0, 200),
    };
  }
  return {
    kind: "transient_service_error",
    retryable: true,
    shouldCooldown: false,
    reason: text ? text.slice(0, 200) : `未生成或下载到任何 ${params.mode} 媒体文件`,
  };
}

export function shouldFailoverOnGenerationError(err: unknown, mode: InteractionMode): boolean {
  if (!(err instanceof BridgeError) || err.code !== "GENERATION_FAILED") {
    return false;
  }
  if (err.details?.retryable !== true) {
    return false;
  }
  if (err.details?.generationCommitted === true) {
    return false;
  }
  const failureKind = typeof err.details?.failureKind === "string" ? err.details.failureKind : "";
  if (failureKind === "missing_media_after_ready") {
    return false;
  }
  if (mode === "image" || mode === "video") {
    const isExplicitUncommittedFailure =
      failureKind === "explicit_error" ||
      failureKind === "transient_service_error" ||
      failureKind === "mode_not_activated";
    const convUrl = typeof err.details?.conversationUrl === "string" ? err.details.conversationUrl : "";
    const convId = typeof err.details?.conversationId === "string" ? err.details.conversationId : "";
    if (!isExplicitUncommittedFailure && (convId.trim() || (convUrl && hasRealConversationIdInUrl(convUrl)))) {
      return false;
    }
  }
  return true;
}

export function resolveEffectiveModelForMode(params: {
  mode: InteractionMode;
  requestedModel?: string;
  currentVisibleModel?: string;
  isContinuedConversation?: boolean;
}): { modelToSelect?: string; modelCandidates?: string[]; autoSwitchedFrom?: string } {
  if (params.requestedModel && params.requestedModel.trim()) {
    return { modelToSelect: params.requestedModel.trim() };
  }
  if (params.isContinuedConversation) {
    return {};
  }
  if (
    params.mode === "video" &&
    params.currentVisibleModel &&
    /neon|deeper\s*analysis|carbon|code/i.test(params.currentVisibleModel)
  ) {
    return {
      modelToSelect: "Everyday help",
      modelCandidates: ["Everyday help", "Helium", "Hydrogen", "Auto"],
      autoSwitchedFrom: params.currentVisibleModel,
    };
  }
  return {};
}

export function computeDefaultIdleTimeoutMs(
  mode: InteractionMode,
  timeoutMs: number,
  overrideMs?: number,
): number {
  const byMode =
    mode === "video" ? 300_000 : mode === "task" || mode === "deep_research" ? 180_000 : 150_000;
  return Math.min(timeoutMs, Math.max(45_000, overrideMs ?? byMode));
}

export function buildComposerModeActiveSelectors(mode: "image" | "video"): string[] {
  if (mode === "image") {
    return [
      "input-area-v2 button[aria-label*='Remove Images' i]",
      "input-area-v2 button[aria-label*='Deselect Images' i]",
      "input-area-v2 button[aria-label*='Deselect Image' i]",
      ".input-area-container button[aria-label*='Remove Images' i]",
      ".input-area-container button[aria-label*='Deselect Images' i]",
      "button[aria-label*='Remove Images' i]",
      "button[aria-label*='Deselect Images' i]",
      "input-area-v2 button:has-text('Images')",
      ".input-area-container button:has-text('Images')",
      "input-area-v2 button:has-text('图片')",
    ];
  }
  return [
    "input-area-v2 button[aria-label*='Deselect Videos' i]",
    "input-area-v2 button[aria-label*='Remove Videos' i]",
    "input-area-v2 button[aria-label*='Deselect Video' i]",
    ".input-area-container button[aria-label*='Deselect Videos' i]",
    ".input-area-container button[aria-label*='Remove Videos' i]",
    "button[aria-label*='Deselect Videos' i]",
    "button[aria-label*='Remove Videos' i]",
    "button[aria-label*='Deselect Video' i]",
  ];
}

export function findNewConversationIdFromSidebar(
  currentIds: string[],
  beforeIds: ReadonlySet<string>,
): string | null {
  for (const id of currentIds) {
    if (id && !beforeIds.has(id)) {
      return id;
    }
  }
  return null;
}

export function doesPageTextMatchPromptFingerprint(pageText: string, prompt: string): boolean {
  const normPrompt = prompt.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normPrompt) return true;
  const normPage = pageText.replace(/\s+/g, " ").trim().toLowerCase();
  const anchorLong = normPrompt.slice(0, Math.min(48, normPrompt.length));
  if (normPage.includes(anchorLong)) return true;
  if (normPrompt.length >= 24) {
    return normPage.includes(normPrompt.slice(0, 24));
  }
  return false;
}

export function shouldRunShadowProbe(params: {
  mode: InteractionMode;
  elapsedMs: number;
  lastProbeAt: number;
  nowMs: number;
  liveTextLen: number;
  isWaitingPlaceholder?: boolean;
}): boolean {
  if (params.mode !== "video" && params.mode !== "image") return false;
  if (params.liveTextLen > 0 && !params.isWaitingPlaceholder) return false;
  const firstThresholdMs = params.mode === "video" ? 60_000 : 45_000;
  if (params.elapsedMs < firstThresholdMs) return false;
  const intervalMs = params.mode === "video" ? 25_000 : 20_000;
  return params.lastProbeAt === 0 || params.nowMs - params.lastProbeAt >= intervalMs;
}

const REDO_MENU_EXCLUDE_RE =
  /personalize|personalized|个性化|custom|switch|model|模型|shorter|longer|simpler|casual|professional|neon|carbon|hydrogen|\bpro\b|flash|thinking|modify|修改|copy|复制|share|分享/i;

const REDO_MENU_EXACT_RE = /^(?:try again|redo|regenerate|retry|重试|重新生成|再试一次)$/i;

const REDO_MENU_SAFE_MATCH_RE = /\b(?:try again|redo|regenerate|retry)\b|重试|重新生成|再试一次/i;

export function pickRedoMenuItemIndex(labels: string[]): number {
  const cleaned = labels.map((l) => l.replace(/\s+/g, " ").trim());
  for (let i = 0; i < cleaned.length; i++) {
    const label = cleaned[i];
    if (!label || REDO_MENU_EXCLUDE_RE.test(label)) continue;
    if (REDO_MENU_EXACT_RE.test(label)) return i;
  }
  for (let i = 0; i < cleaned.length; i++) {
    const label = cleaned[i];
    if (!label || REDO_MENU_EXCLUDE_RE.test(label)) continue;
    if (REDO_MENU_SAFE_MATCH_RE.test(label)) return i;
  }
  return -1;
}

export function isSafeRedoButtonDescriptor(desc: { ariaLabel?: string | null; iconName?: string | null }): boolean {
  const label = (desc.ariaLabel || "").replace(/\s+/g, " ").trim();
  const icon = (desc.iconName || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (
    label &&
    /copy|复制|share|分享|more|更多|download|下载|thumb|good|bad|personalize|个性化|caption|mute|play/i.test(label)
  ) {
    return false;
  }
  if (icon && /content_copy|share|more_horiz|more_vert|download|thumb|auto_awesome|subtitles|volume|play/.test(icon)) {
    return false;
  }
  if (icon === "refresh" || icon === "autorenew" || icon === "replay") return true;
  if (label && /\b(?:redo|try again|regenerate|retry)\b|重试|重新生成|再试一次/i.test(label)) return true;
  return false;
}

export function shouldAttemptInPageMediaRedo(params: {
  mode: InteractionMode;
  failureKind: MediaFailureKind;
  attemptIndex: number;
  maxRetries?: number;
}): boolean {
  if (params.mode !== "video" && params.mode !== "image") return false;
  if (params.failureKind !== "transient_service_error") return false;
  const max = Math.max(0, params.maxRetries ?? 1);
  return params.attemptIndex < max;
}

export function buildNaturalClickPoint(
  box: { x: number; y: number; width: number; height: number },
  rx = Math.random(),
  ry = Math.random(),
): { x: number; y: number } {
  const clamp01 = (v: number): number => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.5));
  const fx = 0.35 + clamp01(rx) * 0.3;
  const fy = 0.35 + clamp01(ry) * 0.3;
  return {
    x: Math.round(box.x + box.width * fx),
    y: Math.round(box.y + box.height * fy),
  };
}

export function computePromptInputPlan(
  prompt: string,
):
  | { strategy: "keystrokes"; lines: string[] }
  | { strategy: "chunked_keyboard"; chunks: string[] } {
  const normalized = prompt.replace(/\r\n/g, "\n");
  if (normalized.length <= 600) {
    return { strategy: "keystrokes", lines: normalized.split("\n") };
  }
  const paragraphs = normalized.split("\n");
  const chunks: string[] = [];
  let buf = "";
  for (let i = 0; i < paragraphs.length; i++) {
    const piece = paragraphs[i];
    if (buf.length > 0 && buf.length + piece.length + 1 > 480) {
      chunks.push(buf);
      buf = piece;
    } else {
      buf = buf.length > 0 ? `${buf}\n${piece}` : piece;
    }
    if (buf.length > 480) {
      chunks.push(buf);
      buf = "";
    }
  }
  if (buf.length > 0 || chunks.length === 0) {
    chunks.push(buf);
  }
  return { strategy: "chunked_keyboard", chunks };
}

export function isRetryableChatSoftFailure(text: string): boolean {
  const t = (text || "").replace(/\s+/g, " ").trim();
  if (!t || t.length >= 320) return false;
  return (
    MEDIA_TRANSIENT_SERVICE_ERROR_RE.test(t) ||
    MEDIA_MODE_SLIP_RE.test(t) ||
    isShortModelRefusal(t)
  );
}

export function shouldAttemptInPageRedo(params: {
  mode: InteractionMode;
  failureKind?: MediaFailureKind;
  text?: string;
  attemptIndex: number;
  maxRetries?: number;
}): boolean {
  const max = Math.max(0, params.maxRetries ?? 1);
  if (params.attemptIndex >= max) return false;
  if (params.mode === "video" || params.mode === "image") {
    return (
      params.failureKind === "transient_service_error" ||
      params.failureKind === "mode_not_activated"
    );
  }
  if (params.mode === "chat") {
    return isRetryableChatSoftFailure(params.text ?? "");
  }
  return false;
}

export function isRealQuotaWarningText(text: string): boolean {
  const norm = text.replace(/\s+/g, " ").trim();
  if (!norm) return false;
  if (/didn'?t count toward your limit|does not count toward your limit|不会计入.*限额/i.test(norm)) {
    return false;
  }
  return /limit|quota|上限|额度|降级|switched to|try again later|unavailable/i.test(norm);
}

export function shouldSkipClipboardExtractForMode(mode: InteractionMode): boolean {
  return mode === "image" || mode === "video";
}

export function decideNewChatNavigationStrategy(params: {
  currentUrl: string;
  targetUrl: string;
  targetIsNewChat: boolean;
  warmTurns: number;
  lastRunFailed: boolean;
  forceFresh: boolean;
  maxWarmTurns?: number;
}): "cold_goto" | "warm_new_chat" | "stay" {
  const maxWarm = Math.max(1, params.maxWarmTurns ?? 5);
  if (params.forceFresh || !params.targetIsNewChat || params.lastRunFailed || params.warmTurns >= maxWarm) {
    return "cold_goto";
  }
  const cur = (params.currentUrl || "").trim();
  if (!cur || cur === "about:blank" || !cur.startsWith("https://gemini.google.com/app")) {
    return "cold_goto";
  }
  const targetBase = params.targetUrl.split("?")[0];
  if (
    params.warmTurns === 0 &&
    !hasRealConversationIdInUrl(cur) &&
    cur.startsWith(targetBase)
  ) {
    return "stay";
  }
  return "warm_new_chat";
}

const DOM_FALLBACK_NOISE_LINE_RE =
  /^(?:show thinking|hide thinking|thinking it through|working on it|complete|done|zip|download|copy|copy code|gemini said|显示思考过程|隐藏思考过程|已完成|下载|复制)$/i;

const DOM_FALLBACK_TASK_STEP_RE =
  /^(?:(?:unzipping|unpacking|extracting|inspecting|reading|analyzing|running|executing|creating|writing|editing|updating|checking|verifying|building|packaging|zipping|compressing|installing|testing|searching|listing|scanning|loading)\b.{0,180}(?:\.{3}|…)?|正在(?:解压|查看|读取|分析|检查|验证|运行|执行|创建|写入|更新|修改|修复|应用|整理|打包|压缩|安装|测试|搜索|列出|扫描|加载|构建|编译).{0,180}(?:\.{3}|…)?|(?:解压|查看|读取|分析|检查|验证|运行|执行|修改|更新|修复|编写|编辑|展示|重构|生成|应用|整理|打包|压缩|扫描|列出)(?:你的|我的|任务|代码|文件|项目|目录|补丁|测试|日志|包含|\s+).{0,180}(?:\.{3}|…)?)$/i;

/**
 * Determine whether continued Task UI hides the top-left model switcher and must keep the session-locked model.
 */
export function shouldSkipModelSelectionOnContinuedTask(params: {
  hasModelRequest: boolean;
  isContinuedConversation: boolean;
  mode: InteractionMode;
  hasVisibleModelPicker: boolean;
}): boolean {
  return (
    params.hasModelRequest &&
    params.isContinuedConversation &&
    params.mode === "task" &&
    !params.hasVisibleModelPicker
  );
}

const DOM_FALLBACK_ARTIFACT_CARD_NAME_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,120}(?:\.[a-zA-Z0-9]{1,10}|[_-][a-zA-Z0-9_.-]+)$/;

/**
 * Strip Task sandbox step chrome, download card badges (ZIP), and trailing Complete labels
 * from dom_fallback text without mangling real Markdown prose or code blocks.
 */
export function sanitizeDomFallbackText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const lines = normalized.split("\n");

  let start = 0;
  let skippedNoise = 0;
  while (start < lines.length) {
    const t = lines[start].trim();
    if (!t) {
      start += 1;
      continue;
    }
    // Stop stripping immediately once clear Markdown body or file/patch header begins
    if (/^#{1,6}\s+/.test(t) || /^```/.test(t) || /^<<<<<<<\s*SEARCH\b/.test(t)) {
      break;
    }
    if (DOM_FALLBACK_NOISE_LINE_RE.test(t) || DOM_FALLBACK_TASK_STEP_RE.test(t)) {
      start += 1;
      skippedNoise += 1;
      continue;
    }
    // Strip standalone artifact filename lines sandwiched inside leading Task UI chrome (e.g. "context-codebase.zip")
    if (skippedNoise > 0 && /^[a-zA-Z0-9_.-]+\.(?:zip|md|txt|json|py|ts|js)$/i.test(t)) {
      start += 1;
      continue;
    }
    break;
  }

  let end = lines.length - 1;
  while (end >= start) {
    const t = lines[end].trim();
    if (!t || DOM_FALLBACK_NOISE_LINE_RE.test(t)) {
      end -= 1;
      continue;
    }
    break;
  }

  // Also strip standalone `<artifact_name>\nZIP` download card badges outside fenced code blocks
  const sliced = lines.slice(start, end + 1);
  const filtered: string[] = [];
  let inFence = false;
  for (let i = 0; i < sliced.length; i += 1) {
    const line = sliced[i];
    const t = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(t)) {
      inFence = !inFence;
      filtered.push(line);
      continue;
    }
    if (!inFence && DOM_FALLBACK_ARTIFACT_CARD_NAME_RE.test(t)) {
      let nextIdx = i + 1;
      while (nextIdx < sliced.length && nextIdx <= i + 2 && !sliced[nextIdx].trim()) {
        nextIdx += 1;
      }
      if (nextIdx < sliced.length && /^ZIP$/i.test(sliced[nextIdx].trim())) {
        i = nextIdx;
        continue;
      }
    }
    filtered.push(line);
  }

  const cleaned = filtered.join("\n").trim();
  return cleaned || normalized;
}

export function evaluateLivenessTimeout(params: {
  elapsedMs: number;
  idleMs: number;
  timeoutMs: number;
  idleTimeoutMs: number;
  hasObservedStart: boolean;
  streamingGraceMs?: number;
}): "continue" | "idle_stalled" | "hard_timeout" {
  const graceMs = Math.max(0, params.streamingGraceMs ?? 180_000);
  const activelyStreaming = params.hasObservedStart && params.idleMs < 30_000;
  const effectiveCeilingMs = activelyStreaming ? params.timeoutMs + graceMs : params.timeoutMs;
  if (params.elapsedMs >= effectiveCeilingMs) {
    return "hard_timeout";
  }
  if (params.hasObservedStart && params.idleTimeoutMs > 0 && params.idleMs >= params.idleTimeoutMs) {
    return "idle_stalled";
  }
  return "continue";
}

export function hasRealConversationIdInUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /\/app\/([a-zA-Z0-9_-]+)/.test(u.pathname) || /\/gem\/[^/]+\/([a-zA-Z0-9_-]+)/.test(u.pathname);
  } catch {
    return false;
  }
}

export function extractConversationIdFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const appMatch = u.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/);
    if (appMatch && appMatch[1]) return appMatch[1];
    const gemMatch = u.pathname.match(/\/gem\/[^/]+\/([a-zA-Z0-9_-]+)/);
    if (gemMatch && gemMatch[1]) return gemMatch[1];
  } catch {
    // fallback below
  }
  return `conv-${crypto.randomBytes(6).toString("hex")}`;
}

export function buildConversationUrl(
  appUrl: string,
  language: string,
  conversationId?: string,
  gemUrl?: string,
): string {
  const langSuffix = language ? `?hl=${encodeURIComponent(language)}` : "";
  if (conversationId && conversationId.trim()) {
    const trimmed = conversationId.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }
    return `${appUrl.replace(/\/+$/, "")}/${encodeURIComponent(trimmed)}${langSuffix}`;
  }
  if (gemUrl && /^https?:\/\//i.test(gemUrl.trim())) {
    return gemUrl.trim();
  }
  return `${appUrl.replace(/\/+$/, "")}${langSuffix}`;
}

export async function findFirstVisible(
  root: Page | Locator,
  selectors: string[],
  timeoutMs = 1500,
): Promise<{ locator: Locator; selector: string } | null> {
  const deadline = Date.now() + Math.max(100, timeoutMs);
  while (true) {
    for (const selector of selectors) {
      try {
        const loc = root.locator(selector).first();
        if (await loc.isVisible().catch(() => false)) {
          return { locator: loc, selector };
        }
      } catch {
        // ignore invalid or unmatched selector
      }
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await sleep(150);
  }
}

export async function isAnyVisible(page: Page, selectors: string[], timeoutMs = 400): Promise<boolean> {
  return (await findFirstVisible(page, selectors, timeoutMs)) !== null;
}

export function guessExtensionFromMime(mime?: string, fallbackUrl?: string): string {
  const lower = (mime ?? "").toLowerCase();
  if (lower.includes("png")) return ".png";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("gif")) return ".gif";
  if (lower.includes("mp4")) return ".mp4";
  if (lower.includes("webm")) return ".webm";
  if (fallbackUrl) {
    const clean = fallbackUrl.split("?")[0].toLowerCase();
    for (const ext of [".png", ".webp", ".jpg", ".jpeg", ".mp4", ".webm"]) {
      if (clean.endsWith(ext)) return ext;
    }
  }
  return ".bin";
}
