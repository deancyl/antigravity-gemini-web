import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Locator, Page } from "playwright-core";
import {
  findStaleFallbackAccounts,
  inferAccountTier,
  isTierStale,
  recordAccountQuotaCooldown,
  resolveAccountCandidates,
} from "./account-router.js";
import { ChromeManager, ManagedChromeSession } from "./chrome-manager.js";
import { ExecutionGuard, isHeavyMediaMode } from "./execution-guard.js";
import {
  appendLog,
  BridgePaths,
  loadSelectors,
  resolveOutputDir,
  StateStore,
} from "./storage.js";
import { isShortModelRefusal } from "./tokensave.js";
import {
  AccountRefreshSummary,
  AccountTier,
  AccountTierProbeResult,
  AskOptions,
  AskResult,
  BridgeConfig,
  BridgeError,
  CapabilitySnapshot,
  InteractionMode,
  MediaAsset,
  SelectorsConfig,
  TaskProgress,
  ThinkingLevel,
} from "./types.js";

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function findFirstVisible(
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

async function isAnyVisible(page: Page, selectors: string[], timeoutMs = 400): Promise<boolean> {
  return (await findFirstVisible(page, selectors, timeoutMs)) !== null;
}

function guessExtensionFromMime(mime?: string, fallbackUrl?: string): string {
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

export class GeminiEngine {
  private readonly paths: BridgePaths;
  private readonly config: BridgeConfig;
  private readonly store: StateStore;
  private readonly chromeManager: ChromeManager;
  private readonly guard: ExecutionGuard;
  private readonly sessionWarmState = new Map<string, { warmTurns: number; lastRunFailed: boolean }>();

  constructor(
    paths: BridgePaths,
    config: BridgeConfig,
    store: StateStore,
    chromeManager: ChromeManager,
    guard?: ExecutionGuard,
  ) {
    this.paths = paths;
    this.config = config;
    this.store = store;
    this.chromeManager = chromeManager;
    this.guard = guard ?? new ExecutionGuard(config);
  }

  private getSelectors(): SelectorsConfig {
    return loadSelectors(this.paths);
  }

  private async captureDiagnostics(page: Page, taskId: string, label: string): Promise<{
    screenshotPath?: string;
    url: string;
    title: string;
  }> {
    const outDir = resolveOutputDir(this.paths, taskId || `diag-${Date.now()}`);
    const safeLabel = label.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40);
    const screenshotPath = path.join(outDir, `diag-${safeLabel}-${Date.now()}.png`);
    let savedScreenshot: string | undefined;
    try {
      await page.screenshot({ path: screenshotPath, fullPage: false });
      savedScreenshot = screenshotPath;
    } catch {
      // ignore screenshot failure
    }
    const url = page.url();
    const title = await page.title().catch(() => "");
    return { screenshotPath: savedScreenshot, url, title };
  }

  private async checkAuthAndChallenges(
    page: Page,
    accountId: string,
    selectors: SelectorsConfig,
  ): Promise<void> {
    const url = page.url();
    if (
      url.includes("accounts.google.com") ||
      (await isAnyVisible(page, selectors.loginIndicators, 800))
    ) {
      await this.store.mutate((draft) => {
        if (draft.accounts[accountId]) {
          draft.accounts[accountId].lastAuthStatus = "need_auth";
          draft.accounts[accountId].lastAuthCheckedAt = new Date().toISOString();
        }
      });
      throw new BridgeError(
        "NEED_AUTH",
        `账号 '${accountId}' 当前未登录或登录态已过期。请调用 gemini_web_login_account(account="${accountId}") 打开独立 Chrome 窗口完成登录后，关闭该登录窗口再重试。`,
        { accountId, currentUrl: url },
      );
    }

    if (await isAnyVisible(page, selectors.captchaIndicators, 600)) {
      const untilIso = this.guard.tripCircuitBreaker(
        `账号 '${accountId}' 触发 Google 安全验证/异常流量检查`,
      );
      throw new BridgeError(
        "NEED_USER_ACTION",
        `账号 '${accountId}' 触发了 Google 安全验证/人机校验，已开启全局保护熔断（至 ${untilIso}）以防同 IP 连坐。请调用 gemini_web_login_account(account="${accountId}") 在可见 Chrome 窗口中手动完成验证后再继续。`,
        { accountId, currentUrl: url, circuitBreakerOpenUntil: untilIso },
      );
    }

    // Zero-cost passive pro <-> free tier & email check (< 5ms DOM scan)
    const passiveSignal = await page
      .evaluate(() => {
        let hasUpgradeBtn = false;
        const buttons = Array.from(document.querySelectorAll("button, a"));
        for (const el of buttons) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const txt = (el.textContent || "").trim();
          if (/^(Upgrade|升级)$/i.test(txt)) {
            hasUpgradeBtn = true;
            break;
          }
        }
        let hasMembership = false;
        let email: string | null = null;
        const accEls = Array.from(
          document.querySelectorAll("a[href*='SignOutOptions'], a[aria-label*='@'], button[aria-label*='@']"),
        );
        for (const el of accEls) {
          const aria = el.getAttribute("aria-label") || "";
          const txt = (el.textContent || "").trim();
          if (/Google membership|\bPro\b|\bUltra\b/i.test(`${aria} ${txt}`)) {
            hasMembership = true;
          }
          if (!email) {
            const m = aria.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
            if (m) email = m[0].toLowerCase();
          }
        }
        return { hasUpgradeBtn, hasMembership, email };
      })
      .catch(() => null);

    await this.store.mutate((draft) => {
      const acc = draft.accounts[accountId];
      if (!acc) return;
      const nowIso = new Date().toISOString();
      acc.lastAuthStatus = "authenticated";
      acc.lastAuthCheckedAt = nowIso;
      acc.lastUsedAt = nowIso;
      if (passiveSignal) {
        if (passiveSignal.email && (!acc.label || !acc.label.includes("@"))) {
          acc.label = passiveSignal.email;
        }
        if (passiveSignal.hasUpgradeBtn && !passiveSignal.hasMembership) {
          if (acc.tier !== "free") {
            appendLog(this.paths, "WARN", `Dynamic tier downgrade detected: account=${accountId} pro -> free`);
          }
          acc.tier = "free";
          acc.tierCheckedAt = nowIso;
        } else if (passiveSignal.hasMembership && !passiveSignal.hasUpgradeBtn) {
          if (acc.tier !== "pro") {
            appendLog(this.paths, "INFO", `Dynamic tier upgrade detected: account=${accountId} free -> pro`);
          }
          acc.tier = "pro";
          acc.tierCheckedAt = nowIso;
        }
      }
    });
  }

  private async detectQuotaWarning(page: Page, selectors: SelectorsConfig): Promise<string | undefined> {
    for (const sel of selectors.quotaToastIndicators) {
      try {
        const matches = page.locator(sel);
        const count = Math.min(await matches.count().catch(() => 0), 8);
        for (let i = 0; i < count; i++) {
          const loc = matches.nth(i);
          if (!(await loc.isVisible({ timeout: 200 }).catch(() => false))) continue;
          const insideSidebar = await loc
            .evaluate((el) =>
              Boolean(
                el.closest(
                  "bard-sidenav, side-navigation-v2, nav, [role='navigation'], conversations-list, .conversations-container, a[href*='/app/']",
                ),
              ),
            )
            .catch(() => false);
          if (insideSidebar) continue;
          const text = (await loc.innerText().catch(() => "")).trim();
          if (isRealQuotaWarningText(text)) {
            return text;
          }
        }
      } catch {
        // ignore
      }
    }
    return undefined;
  }

  private async ensurePageLoaded(
    session: ManagedChromeSession,
    selectors: SelectorsConfig,
    targetUrl: string,
    forceFresh = false,
  ): Promise<void> {
    const page = session.page;
    const currentUrl = page.url();
    const targetIsNewChat = !targetUrl.includes("/app/") && !targetUrl.includes("/gem/");
    const warmState = this.sessionWarmState.get(session.accountId) ?? {
      warmTurns: 0,
      lastRunFailed: false,
    };
    const navStrategy = decideNewChatNavigationStrategy({
      currentUrl,
      targetUrl,
      targetIsNewChat,
      warmTurns: warmState.warmTurns,
      lastRunFailed: warmState.lastRunFailed,
      forceFresh,
    });

    let shouldColdGoto = navStrategy === "cold_goto";
    if (navStrategy === "warm_new_chat") {
      const newChatBtn = await findFirstVisible(
        page,
        [
          "button[data-test-id='new-chat-button']",
          "a[data-test-id='new-chat-button']",
          "button[aria-label*='New chat' i]",
          "a[aria-label*='New chat' i]",
          "button[aria-label*='新对话']",
          "a[aria-label*='新对话']",
          "bard-sidenav a[href='/app']",
          "side-navigation-v2 a[href='/app']",
        ],
        1200,
      );
      if (newChatBtn) {
        await this.dismissOnboardingModal(page);
        await this.dismissOverlays(page);
        await this.humanMoveAndClick(page, newChatBtn.locator, { timeout: 5000 }).catch(() => undefined);
        await this.humanJitterSleep(650, 950);
        await this.dismissOnboardingModal(page);
        await this.dismissOverlays(page);
        const promptLoc = await findFirstVisible(page, selectors.promptInput, 2500);
        const boxTextLen = promptLoc
          ? await promptLoc.locator
              .evaluate((el) => ((el as HTMLElement).innerText || el.textContent || "").trim().length)
              .catch(() => 1)
          : 1;
        if (!hasRealConversationIdInUrl(page.url()) && promptLoc && boxTextLen === 0) {
          appendLog(
            this.paths,
            "INFO",
            `Account '${session.accountId}': reused warm SPA tab via New chat (warmTurns=${warmState.warmTurns})`,
          );
          shouldColdGoto = false;
        } else {
          shouldColdGoto = true;
        }
      } else {
        shouldColdGoto = true;
      }
    }

    if (shouldColdGoto) {
      let lastGotoErr: unknown;
      for (let navAttempt = 0; navAttempt < 2; navAttempt++) {
        try {
          await page.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: this.config.navigationTimeoutMs,
          });
          lastGotoErr = undefined;
          break;
        } catch (err) {
          lastGotoErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (navAttempt === 0 && /ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET/i.test(msg)) {
            appendLog(this.paths, "WARN", `page.goto transient error (${msg.slice(0, 100)}), retrying once...`);
            await sleep(1200);
            continue;
          }
          throw err;
        }
      }
      if (lastGotoErr) throw lastGotoErr;
      this.sessionWarmState.set(session.accountId, { warmTurns: 0, lastRunFailed: false });
      await sleep(1200);
    }

    await this.checkAuthAndChallenges(page, session.accountId, selectors);

    const promptReady = await findFirstVisible(page, selectors.promptInput, 12000);
    if (!promptReady) {
      // Re-check auth in case SPA redirected late
      await this.checkAuthAndChallenges(page, session.accountId, selectors);
      const diag = await this.captureDiagnostics(page, `load-${Date.now()}`, "prompt_not_found");
      throw new BridgeError(
        "SELECTOR_FAILED",
        `已打开 Gemini 页面但未定位到输入框，可能页面加载缓慢或前端结构已变更。`,
        diag,
      );
    }
  }

  async inspectCapabilities(rawAccountId?: string): Promise<CapabilitySnapshot> {
    const accountId = rawAccountId || this.store.getSnapshot().defaultAccount || this.config.defaultAccount;
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      const targetUrl = buildConversationUrl(selectors.appUrl, this.config.language);
      await this.ensurePageLoaded(session, selectors, targetUrl);
      const page = session.page;

      let currentModel: string | undefined;
      const models: Array<{ name: string; description?: string; disabled?: boolean }> = [];

      const picker = await findFirstVisible(page, selectors.modelPickerButton, 4000);
      if (picker) {
        // Wait briefly for picker label hydration on cold start
        for (let w = 0; w < 10; w++) {
          currentModel = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
          if (currentModel) break;
          await sleep(250);
        }
        await picker.locator.click().catch(() => undefined);
        let menuReady = await isAnyVisible(page, selectors.modelMenuItems, 1800);
        if (!menuReady) {
          await picker.locator.click().catch(() => undefined);
          await isAnyVisible(page, selectors.modelMenuItems, 1200);
        }

        for (const itemSel of selectors.modelMenuItems) {
          const items = page.locator(itemSel);
          const count = await items.count().catch(() => 0);
          if (count > 0) {
            for (let i = 0; i < count; i++) {
              const item = items.nth(i);
              if (!(await item.isVisible().catch(() => false))) continue;
              const rawText = (await item.innerText().catch(() => "")).trim();
              if (!rawText) continue;
              const lines = rawText
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean);
              const name = lines[0] ?? rawText;
              const testId = (await item.getAttribute("data-test-id").catch(() => "")) ?? "";
              const isUpsell = /upsell/i.test(testId);
              const descParts = lines.length > 1 ? [lines.slice(1).join(" - ")] : [];
              if (isUpsell) descParts.push("(需升级订阅)");
              const description = descParts.length > 0 ? descParts.join(" ") : undefined;
              const disabled =
                (await item.getAttribute("aria-disabled").catch(() => null)) === "true" ||
                (await item.isDisabled().catch(() => false));
              if (!models.some((m) => m.name === name)) {
                models.push({ name, description, disabled });
              }
            }
            if (models.length > 0) break;
          }
        }
        await page.keyboard.press("Escape").catch(() => undefined);
        await sleep(250);
      }

      // Inspect available tools / mode chips
      const availableModes = new Set<string>(["chat"]);
      for (const [modeName, chipSelectors] of Object.entries(selectors.modeChips)) {
        if (await isAnyVisible(page, chipSelectors, 350)) {
          availableModes.add(modeName);
        }
      }
      const toolsBtn = await findFirstVisible(page, selectors.toolsMenuButton, 1500);
      if (toolsBtn) {
        await toolsBtn.locator.click().catch(() => undefined);
        await sleep(550);
        for (const [modeName, chipSelectors] of Object.entries(selectors.modeChips)) {
          if (await isAnyVisible(page, chipSelectors, 350)) {
            availableModes.add(modeName);
          }
        }
        // Also expand "More tools" submenu via hover (clicking after hover toggles it closed)
        if (selectors.moreToolsTrigger && selectors.moreToolsTrigger.length > 0) {
          const moreTools = await findFirstVisible(page, selectors.moreToolsTrigger, 800);
          if (moreTools) {
            await moreTools.locator.hover().catch(() => undefined);
            await sleep(700);
            for (const [modeName, chipSelectors] of Object.entries(selectors.modeChips)) {
              if (await isAnyVisible(page, chipSelectors, 350)) {
                availableModes.add(modeName);
              }
            }
          }
        }
        await page.keyboard.press("Escape").catch(() => undefined);
        await sleep(150);
        await page.keyboard.press("Escape").catch(() => undefined);
        await sleep(150);
      }

      // Inspect visible Gems links
      const gems: Array<{ name: string; url: string }> = [];
      for (const gemSel of selectors.gemLinks) {
        const loc = page.locator(gemSel);
        const count = await loc.count().catch(() => 0);
        for (let i = 0; i < Math.min(count, 30); i++) {
          const el = loc.nth(i);
          const href = await el.getAttribute("href").catch(() => null);
          const name = (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
          if (href && name) {
            const absUrl = href.startsWith("http")
              ? href
              : `https://gemini.google.com${href.startsWith("/") ? "" : "/"}${href}`;
            if (!gems.some((g) => g.url === absUrl)) {
              gems.push({ name, url: absUrl });
            }
          }
        }
      }

      // Auto-detect logged-in Google email for account label
      const detectedEmail = await page
        .evaluate(() => {
          const els = Array.from(
            document.querySelectorAll("a[href*='SignOutOptions'], a[aria-label*='@'], button[aria-label*='@']"),
          );
          for (const el of els) {
            const aria = el.getAttribute("aria-label") || "";
            const m = aria.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
            if (m) return m[0].toLowerCase();
          }
          return null;
        })
        .catch(() => null);

      let modelsFromCache = false;
      if (models.length === 0) {
        const cachedModels = this.store.getSnapshot().accounts[session.accountId]?.lastModelList ?? [];
        if (cachedModels.length > 0) {
          for (const cachedName of cachedModels) {
            if (cachedName && !models.some((m) => m.name === cachedName)) {
              models.push({ name: cachedName, description: "(cached)" });
            }
          }
          modelsFromCache = models.length > 0;
        }
      }

      const checkedAt = new Date().toISOString();
      const modesArray = Array.from(availableModes);
      const inferredTier = inferAccountTier(modesArray, models);
      await this.store.mutate((draft) => {
        if (draft.accounts[session.accountId]) {
          if (detectedEmail && (!draft.accounts[session.accountId].label || !draft.accounts[session.accountId].label?.includes("@"))) {
            draft.accounts[session.accountId].label = detectedEmail;
          }
          if (models.length > 0) {
            draft.accounts[session.accountId].lastModelList = models.map((m) => m.name);
          }
          draft.accounts[session.accountId].lastAvailableModes = modesArray;
          draft.accounts[session.accountId].tier = inferredTier;
          draft.accounts[session.accountId].tierCheckedAt = checkedAt;
          draft.accounts[session.accountId].lastAuthStatus = "authenticated";
          draft.accounts[session.accountId].lastAuthCheckedAt = checkedAt;
        }
      });

      return {
        accountId: session.accountId,
        authenticated: true,
        currentModel,
        models,
        ...(modelsFromCache ? { modelsFromCache: true } : {}),
        availableModes: modesArray,
        gems,
        checkedAt,
      };
    });
  }

  private async humanJitterSleep(minMs: number, maxMs: number): Promise<void> {
    const low = Math.max(0, minMs);
    const high = Math.max(low, maxMs);
    const ms = Math.round(low + Math.random() * (high - low));
    if (ms > 0) await sleep(ms);
  }

  private async humanMoveAndClick(
    page: Page,
    locator: Locator,
    options?: { timeout?: number; force?: boolean; steps?: number },
  ): Promise<void> {
    await locator.scrollIntoViewIfNeeded().catch(() => undefined);
    const box = await locator.boundingBox().catch(() => null);
    if (box && box.width > 4 && box.height > 4) {
      const target = buildNaturalClickPoint(box);
      const steps = options?.steps ?? 6 + Math.floor(Math.random() * 6);
      await page.mouse.move(target.x, target.y, { steps }).catch(() => undefined);
      await this.humanJitterSleep(60, 140);
      await locator.click({
        timeout: options?.timeout,
        force: options?.force,
        position: {
          x: Math.max(2, Math.min(box.width - 2, target.x - box.x)),
          y: Math.max(2, Math.min(box.height - 2, target.y - box.y)),
        },
      });
      return;
    }
    await locator.click(options);
  }

  private async selectModelOnPage(
    page: Page,
    selectors: SelectorsConfig,
    requestedModel: string,
    taskId: string,
    allowDefaultModelFallback = false,
  ): Promise<string> {
    const picker = await findFirstVisible(page, selectors.modelPickerButton, 8000);
    if (!picker) {
      if (allowDefaultModelFallback && /^auto$/i.test(requestedModel.trim())) {
        appendLog(
          this.paths,
          "WARN",
          `Task ${taskId}: model picker missing on fallback; keeping page default Auto model`,
        );
        return "Auto";
      }
      const diag = await this.captureDiagnostics(page, taskId, "model_picker_missing");
      throw new BridgeError("SELECTOR_FAILED", "未找到模型切换按钮（页面可能仍在水合加载或布局已更新）。", diag);
    }

    const currentText = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const targetLower = requestedModel.trim().toLowerCase();

    await this.humanMoveAndClick(page, picker.locator);
    await this.humanJitterSleep(320, 480);
    await isAnyVisible(page, selectors.modelMenuItems, 1500);

    const seenNames: string[] = [];
    const seenSet = new Set<string>();
    let exactMatch: { locator: Locator; name: string } | null = null;
    let partialMatch: { locator: Locator; name: string } | null = null;

    for (const itemSel of selectors.modelMenuItems) {
      const items = page.locator(itemSel);
      const count = await items.count().catch(() => 0);
      if (count === 0) continue;

      for (let i = 0; i < count; i++) {
        const item = items.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        const fullText = (await item.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
        if (!fullText) continue;
        const firstLine = fullText.split(/\s{2,}/)[0] || fullText;
        if (!seenSet.has(firstLine)) {
          seenSet.add(firstLine);
          seenNames.push(firstLine);
        }

        const disabled =
          (await item.getAttribute("aria-disabled").catch(() => null)) === "true" ||
          (await item.isDisabled().catch(() => false));
        if (disabled) continue;

        const lowerFull = fullText.toLowerCase();
        const lowerFirst = firstLine.toLowerCase();
        if (lowerFirst === targetLower || lowerFull === targetLower) {
          exactMatch = { locator: item, name: firstLine };
          break;
        }
        if (!partialMatch && (lowerFirst.includes(targetLower) || lowerFull.includes(targetLower))) {
          partialMatch = { locator: item, name: firstLine };
        }
      }
      if (exactMatch || partialMatch) break;
    }

    const chosen = exactMatch ?? partialMatch;
    if (!chosen) {
      await page.keyboard.press("Escape").catch(() => undefined);
      // If current picker already matches requested model, allow proceeding
      if (currentText.toLowerCase().includes(targetLower)) {
        return currentText;
      }
      throw new BridgeError(
        "MODEL_NOT_FOUND",
        `未在当前账号可用模型列表中找到 "${requestedModel}"。当前可见模型: ${seenNames.join(" | ") || "(空)"}`,
        { requestedModel, availableModels: seenNames, currentModel: currentText },
      );
    }

    await this.humanMoveAndClick(page, chosen.locator);
    await this.humanJitterSleep(380, 580);
    return chosen.name;
  }

  private async selectThinkingLevelOnPage(
    page: Page,
    selectors: SelectorsConfig,
    level: ThinkingLevel,
    taskId: string,
  ): Promise<ThinkingLevel | undefined> {
    const picker = await findFirstVisible(page, selectors.modelPickerButton, 2500);
    if (!picker) return undefined;

    await this.humanMoveAndClick(page, picker.locator).catch(() => undefined);
    await this.humanJitterSleep(400, 580);

    const triggerSelectors = selectors.thinkingLevelTrigger ?? [
      "gem-menu-item[role='menuitem']:has-text('Thinking level')",
      "gem-menu-item:has-text('Thinking level')",
      "gem-menu-item:has-text('思考等级')",
    ];
    const matchPatterns: Record<ThinkingLevel, RegExp> = {
      low: /\b(low|fast and efficient)\b|低/i,
      medium: /\b(medium|balanced depth)\b|中/i,
      high: /\b(high|extra thorough)\b|高/i,
    };
    const pattern = matchPatterns[level];
    const itemSelectors = selectors.thinkingLevelItems ?? [
      "gem-menu-item[role='menuitemradio']",
      "[role='menuitemradio']",
    ];

    const tryPick = async (): Promise<boolean> => {
      for (const sel of itemSelectors) {
        const locs = page.locator(sel);
        const count = await locs.count().catch(() => 0);
        for (let i = 0; i < count; i += 1) {
          const item = locs.nth(i);
          const text = ((await item.innerText().catch(() => "")) || (await item.textContent().catch(() => "")) || "")
            .replace(/\s+/g, " ")
            .trim();
          if (!pattern.test(text)) continue;
          const alreadyChecked = (await item.getAttribute("aria-checked").catch(() => null)) === "true";
          if (!alreadyChecked) {
            await this.humanMoveAndClick(page, item, { force: true }).catch(() => undefined);
            await this.humanJitterSleep(300, 450);
          }
          await page.keyboard.press("Escape").catch(() => undefined);
          return true;
        }
      }
      return false;
    };

    // First try direct radio items (already rendered inside overlay pane on 4 Neon)
    if (await tryPick()) {
      appendLog(this.paths, "INFO", `Task ${taskId}: selected thinking level '${level}'`);
      return level;
    }

    const trigger = await findFirstVisible(page, triggerSelectors, 1200);
    if (trigger) {
      await trigger.locator.hover().catch(() => undefined);
      await sleep(250);
      if (await tryPick()) {
        appendLog(this.paths, "INFO", `Task ${taskId}: selected thinking level '${level}'`);
        return level;
      }
      await this.humanMoveAndClick(page, trigger.locator).catch(() => undefined);
      await this.humanJitterSleep(260, 420);
      if (await tryPick()) {
        appendLog(this.paths, "INFO", `Task ${taskId}: selected thinking level '${level}'`);
        return level;
      }
    }

    await page.keyboard.press("Escape").catch(() => undefined);
    return undefined;
  }

  private async dismissOnboardingModal(page: Page): Promise<boolean> {
    const modalSelectors = [
      ".cdk-overlay-pane button:has-text('Try it')",
      ".cdk-overlay-pane button:has-text('Got it')",
      ".cdk-overlay-pane button:has-text('Continue')",
      ".cdk-overlay-pane button:has-text('Dismiss')",
      ".cdk-overlay-pane button:has-text('Skip')",
      ".cdk-overlay-pane button:has-text('No thanks')",
      ".cdk-overlay-pane button:has-text('Not now')",
      ".cdk-overlay-pane button:has-text('Close')",
      ".cdk-overlay-pane button:has-text('OK')",
      ".cdk-overlay-pane button:has-text('试试看')",
      ".cdk-overlay-pane button:has-text('立即体验')",
      ".cdk-overlay-pane button:has-text('知道了')",
      ".cdk-overlay-pane button:has-text('关闭')",
      ".cdk-overlay-pane button:has-text('跳过')",
      ".cdk-overlay-pane button[aria-label*='Close' i]",
      ".cdk-overlay-pane button[aria-label*='Dismiss' i]",
      ".cdk-overlay-pane button[aria-label*='关闭']",
      ".cdk-overlay-pane button[mat-dialog-close]",
      "mat-dialog-container button:has-text('Try it')",
      "mat-dialog-container button:has-text('Got it')",
      "mat-dialog-container button[aria-label*='Close' i]",
      "mat-dialog-container button[mat-dialog-close]",
    ];
    let dismissedAny = false;
    for (let round = 0; round < 3; round++) {
      const btn = await findFirstVisible(page, modalSelectors, round === 0 ? 1200 : 400);
      if (!btn) break;
      await this.humanMoveAndClick(page, btn.locator, { timeout: 3000 }).catch(() => undefined);
      dismissedAny = true;
      await this.humanJitterSleep(420, 620);
    }
    return dismissedAny;
  }

  private async dismissOverlays(page: Page): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const overlayCount = await page.locator(".cdk-overlay-pane").count().catch(() => 0);
      if (overlayCount === 0) return;
      await page.keyboard.press("Escape").catch(() => undefined);
      await sleep(250);
    }
    if ((await page.locator(".cdk-overlay-pane").count().catch(() => 0)) > 0) {
      await this.dismissOnboardingModal(page);
    }
    const backdrop = page.locator(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing").first();
    if (await backdrop.isVisible().catch(() => false)) {
      await backdrop.click({ position: { x: 8, y: 8 }, force: true, timeout: 2000 }).catch(() => undefined);
      await sleep(300);
    }
  }

  private async selectModeOnPage(
    page: Page,
    selectors: SelectorsConfig,
    mode: InteractionMode,
    taskId: string,
    options: { isContinuedConversation?: boolean } = {},
  ): Promise<void> {
    if (mode === "chat") {
      await this.dismissOnboardingModal(page);
      await this.dismissOverlays(page);
      if (!options.isContinuedConversation) {
        const taskActiveIndicators =
          selectors.taskActiveIndicators && selectors.taskActiveIndicators.length > 0
            ? selectors.taskActiveIndicators
            : [
                "button.gem-segmented-button-action[aria-pressed='true']:has-text('Task')",
                "button.gem-segmented-button-action[aria-pressed='true']:has-text('任务')",
              ];
        const taskActive = await findFirstVisible(page, taskActiveIndicators, 400);
        if (taskActive) {
          const chatChipSelectors = selectors.chatModeChips ?? [
            "button.gem-segmented-button-action:has-text('Chat')",
            "button[role='tab']:has-text('Chat')",
            "button.gem-segmented-button-action:has-text('对话')",
          ];
          const chatBtn = await findFirstVisible(page, chatChipSelectors, 1500);
          if (chatBtn) {
            await this.humanMoveAndClick(page, chatBtn.locator).catch(() => undefined);
            await this.humanJitterSleep(420, 620);
            await this.dismissOnboardingModal(page);
            await this.dismissOverlays(page);
          }
        }
      }
      return;
    }
    if (mode === "task") {
      const activeIndicators =
        selectors.taskActiveIndicators && selectors.taskActiveIndicators.length > 0
          ? selectors.taskActiveIndicators
          : [
              "button.gem-segmented-button-action[aria-pressed='true']:has-text('Task')",
              "button.gem-segmented-button-action[aria-pressed='true']:has-text('任务')",
              "remy-plan-pill",
              "spark-thinking-steps",
            ];
      const alreadyTask = await findFirstVisible(page, activeIndicators, 500);
      if (alreadyTask) {
        await this.dismissOnboardingModal(page);
        await this.dismissOverlays(page);
        return;
      }
      const taskChipSelectors = selectors.modeChips.task ?? [
        "button.gem-segmented-button-action:has-text('Task')",
        "button[role='tab']:has-text('Task')",
        "button.gem-segmented-button-action:has-text('任务')",
      ];
      const taskBtn = await findFirstVisible(page, taskChipSelectors, 2500);
      if (!taskBtn) {
        // In continued Task conversations (/app/<id>), Gemini hides the Chat|Task segmented toggle once locked.
        if (options.isContinuedConversation) {
          return;
        }
        const diag = await this.captureDiagnostics(page, taskId, "mode_task_missing");
        throw new BridgeError(
          "MODE_NOT_FOUND",
          `当前账号页面未找到 "task" 模式切换入口（可能是账号权限不支持、当前页面结构变更或未处于新建对话页）。`,
          { mode, ...diag },
        );
      }
      const isDisabled =
        (await taskBtn.locator.getAttribute("aria-disabled").catch(() => null)) === "true" ||
        (await taskBtn.locator.isDisabled().catch(() => false));
      if (isDisabled) {
        throw new BridgeError(
          "QUOTA_EXCEEDED",
          `当前账号的 "task" 模式按钮处于禁用/灰显状态，可能已达额度上限。`,
          { mode },
        );
      }
      await this.humanMoveAndClick(page, taskBtn.locator);
      await this.humanJitterSleep(600, 850);
      await this.dismissOnboardingModal(page);
      await this.dismissOverlays(page);
      return;
    }
    // In continued conversations, Gemini keeps the active mode chip mounted inside the composer
    if (mode === "image" || mode === "video") {
      const alreadyActive = await findFirstVisible(
        page,
        buildComposerModeActiveSelectors(mode),
        400,
      );
      if (alreadyActive) {
        await this.dismissOnboardingModal(page);
        return;
      }
    }
    const chipSelectors = selectors.modeChips[mode];
    if (!chipSelectors || chipSelectors.length === 0) {
      throw new BridgeError("MODE_NOT_FOUND", `未配置模式 "${mode}" 的选择器。`);
    }

    let chip = await findFirstVisible(page, chipSelectors, 1000);
    if (!chip) {
      const toolsBtn = await findFirstVisible(page, selectors.toolsMenuButton, 2000);
      if (toolsBtn) {
        try {
          await this.humanMoveAndClick(page, toolsBtn.locator, { timeout: 6000 });
        } catch {
          await this.dismissOnboardingModal(page);
          await this.dismissOverlays(page);
          await this.humanMoveAndClick(page, toolsBtn.locator, { timeout: 6000 }).catch(() => undefined);
        }
        await this.humanJitterSleep(450, 720);
        chip = await findFirstVisible(page, chipSelectors, 1500);
        if (!chip && selectors.moreToolsTrigger && selectors.moreToolsTrigger.length > 0) {
          const moreTools = await findFirstVisible(page, selectors.moreToolsTrigger, 1000);
          if (moreTools) {
            const mBox = await moreTools.locator.boundingBox().catch(() => null);
            if (mBox) {
              const pt = buildNaturalClickPoint(mBox);
              await page.mouse.move(pt.x, pt.y, { steps: 7 }).catch(() => undefined);
            }
            await moreTools.locator.hover().catch(() => undefined);
            await this.humanJitterSleep(550, 850);
            chip = await findFirstVisible(page, chipSelectors, 1500);
            if (!chip) {
              await this.humanMoveAndClick(page, moreTools.locator, { timeout: 5000 }).catch(() => undefined);
              await this.humanJitterSleep(450, 720);
              chip = await findFirstVisible(page, chipSelectors, 1500);
            }
          }
        }
      }
    }

    if (!chip) {
      await page.keyboard.press("Escape").catch(() => undefined);
      const diag = await this.captureDiagnostics(page, taskId, `mode_${mode}_missing`);
      throw new BridgeError(
        "MODE_NOT_FOUND",
        `当前账号页面未找到 "${mode}" 模式入口（可能是账号权限不支持、当前对话已锁定模式或前端文案变更）。`,
        { mode, ...diag },
      );
    }

    const isDisabled =
      (await chip.locator.getAttribute("aria-disabled").catch(() => null)) === "true" ||
      (await chip.locator.isDisabled().catch(() => false));
    if (isDisabled) {
      await page.keyboard.press("Escape").catch(() => undefined);
      throw new BridgeError(
        "QUOTA_EXCEEDED",
        `当前账号的 "${mode}" 工具按钮处于禁用/灰显状态，可能已达额度上限。`,
        { mode },
      );
    }

    try {
      await this.humanMoveAndClick(page, chip.locator, { timeout: 6000 });
    } catch {
      await this.dismissOnboardingModal(page);
      await this.dismissOverlays(page);
      await this.humanMoveAndClick(page, chip.locator, { timeout: 6000 });
    }
    await this.humanJitterSleep(550, 820);
    // Dismiss one-time feature onboarding dialog (e.g. "Create videos With Gemini Omni -> Try it")
    await this.dismissOnboardingModal(page);
    // Ensure any lingering Upload & tools / More tools cdk-overlay-pane is closed before uploading files
    await this.dismissOverlays(page);
  }

  private async hasAttachmentRendered(
    page: Page,
    expectedFileNames: string[],
    selectors: SelectorsConfig,
  ): Promise<boolean> {
    const indicators =
      selectors.attachmentIndicators && selectors.attachmentIndicators.length > 0
        ? selectors.attachmentIndicators
        : [
            "uploader-file-preview",
            "file-preview",
            "xap-file-preview",
            "[data-test-id*='file-preview' i]",
            "[data-test-id*='attachment' i]",
            "button[aria-label*='Remove file' i]",
            "button[aria-label*='移除']",
          ];
    if (await isAnyVisible(page, indicators, 250)) {
      const hasImageUpload = expectedFileNames.some((n) => /\.(png|jpe?g|webp|gif)$/i.test(n));
      if (hasImageUpload) {
        const imageState = await page
          .evaluate(() => {
            const imgs = Array.from(
              document.querySelectorAll(
                "input-area-v2 img, uploader-file-preview img, file-preview img, xap-file-preview img",
              ),
            ) as HTMLImageElement[];
            if (imgs.length === 0) return { hasImg: false, ready: true };
            const ready = imgs.some((img) => img.complete && img.naturalWidth > 0);
            return { hasImg: true, ready };
          })
          .catch(() => ({ hasImg: false, ready: true }));
        if (imageState.hasImg && !imageState.ready) {
          return false;
        }
      }
      return true;
    }
    if (expectedFileNames.length > 0) {
      const matched = await page
        .evaluate((names: string[]) => {
          const text = (document.body?.innerText || "").toLowerCase();
          return names.some((n) => n && text.includes(n.toLowerCase()));
        }, expectedFileNames)
        .catch(() => false);
      if (matched) return true;
    }
    return false;
  }

  private async waitForUploadSettled(
    page: Page,
    expectedFileNames: string[],
    selectors: SelectorsConfig,
    timeoutMs = 20_000,
  ): Promise<boolean> {
    await sleep(500);
    const deadline = Date.now() + timeoutMs;
    const attachDeadline = Date.now() + Math.min(10_000, timeoutMs);
    const progressSel =
      "[role='progressbar'], mat-progress-spinner, mat-progress-bar, .upload-progress, .loading-spinner";
    let sawAttachment = false;

    while (Date.now() < deadline) {
      if (!sawAttachment) {
        sawAttachment = await this.hasAttachmentRendered(page, expectedFileNames, selectors);
      }
      const uploading = await page
        .locator(progressSel)
        .first()
        .isVisible({ timeout: 250 })
        .catch(() => false);

      if (sawAttachment && !uploading) {
        await sleep(700);
        return true;
      }
      if (!sawAttachment && !uploading && Date.now() > attachDeadline) {
        return false;
      }
      await sleep(400);
    }
    return sawAttachment;
  }

  private async findBestFileInput(page: Page, selectors: SelectorsConfig, resolvedFiles: string[]): Promise<Locator | null> {
    const exts = resolvedFiles.map((f) => path.extname(f).toLowerCase()).filter(Boolean);
    const needDocSupport = exts.some(
      (e) => ![".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".mp4", ".mov", ".webm"].includes(e),
    );
    let fallbackLoc: Locator | null = null;

    for (const inputSel of selectors.fileInput) {
      const all = page.locator(inputSel);
      const count = await all.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const candidate = all.nth(i);
        const accept = ((await candidate.getAttribute("accept").catch(() => "")) || "").toLowerCase();
        if (!fallbackLoc) fallbackLoc = candidate;
        const isMediaOnly =
          accept.includes("image/*") && !accept.includes(".md") && !accept.includes(".txt") && !accept.includes(".pdf");
        if (needDocSupport && isMediaOnly) {
          continue;
        }
        if (exts.length === 0 || exts.every((e) => !accept || accept.includes(e) || accept.includes("*/*"))) {
          return candidate;
        }
      }
    }
    return fallbackLoc;
  }

  private async uploadFilesOnPage(
    page: Page,
    selectors: SelectorsConfig,
    files: string[],
    taskId: string,
  ): Promise<void> {
    if (!files || files.length === 0) return;

    await this.dismissOnboardingModal(page);
    await this.dismissOverlays(page);

    const resolvedFiles = files.map((f) => {
      const resolved = path.resolve(f);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new BridgeError("INVALID_INPUT", `待上传文件不存在: ${resolved}`);
      }
      return resolved;
    });
    if (resolvedFiles.length > 10) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Gemini 网页端单次消息最多上传 10 个文件（当前传入 ${resolvedFiles.length} 个），请分批上传或将文本/代码打包为单个压缩包。`,
      );
    }
    const expectedNames = resolvedFiles.map((f) => path.basename(f));
    const settleTimeoutMs = Math.min(60_000, 18_000 + resolvedFiles.length * 3_000);

    // Path 1 (Preferred): Real UI Upload & tools -> Upload files fileChooser path (matches human click flow)
    const uploadBtn = await findFirstVisible(page, selectors.uploadMenuButton, 2500);
    if (uploadBtn) {
      let menuOpened = false;
      try {
        await this.humanMoveAndClick(page, uploadBtn.locator, { timeout: 6000 });
        menuOpened = true;
      } catch (clickErr) {
        appendLog(
          this.paths,
          "WARN",
          `Task ${taskId}: Upload & tools click intercepted (${clickErr instanceof Error ? clickErr.message.slice(0, 100) : String(clickErr)}); clearing overlays and retrying`,
        );
        await this.dismissOnboardingModal(page);
        await this.dismissOverlays(page);
        try {
          await this.humanMoveAndClick(page, uploadBtn.locator, { timeout: 6000 });
          menuOpened = true;
        } catch {
          menuOpened = false;
        }
      }

      if (menuOpened) {
        await sleep(400);
        const uploadOption = await findFirstVisible(page, selectors.uploadFileOption, 2000);
        if (uploadOption) {
          const optDisabled =
            (await uploadOption.locator.getAttribute("aria-disabled").catch(() => null)) === "true" ||
            (await uploadOption.locator.isDisabled().catch(() => false)) ||
            (await uploadOption.locator
              .evaluate((el) => el.classList.contains("mat-mdc-menu-item-disabled") || el.classList.contains("disabled") || el.hasAttribute("disabled"))
              .catch(() => false));
          if (optDisabled) {
            await page.keyboard.press("Escape").catch(() => undefined);
            const bannerText = (
              await page
                .locator("text=/until|Upgrade|Learn more|limit|上限|升级/i")
                .first()
                .innerText()
                .catch(() => "")
            ).trim();
            throw new BridgeError(
              "QUOTA_EXCEEDED",
              `当前账号的上传入口已灰显禁用，可能已触达视频/媒体滚动限额${bannerText ? `（页面提示: ${bannerText.slice(0, 120)}）` : ""}。`,
              { bannerText },
            );
          }
          try {
            const [fileChooser] = await Promise.all([
              page.waitForEvent("filechooser", { timeout: 8000 }),
              this.humanMoveAndClick(page, uploadOption.locator, { timeout: 6000 }),
            ]);
            await fileChooser.setFiles(resolvedFiles);
            const attached = await this.waitForUploadSettled(page, expectedNames, selectors, settleTimeoutMs);
            await this.dismissOverlays(page);
            if (attached) {
              return;
            }
          } catch {
            // Fall through to matched hidden file input only when fileChooser or preview verification failed
          }
        }
        await this.dismissOverlays(page);
      }
    }

    // Path 2 (Fallback): Select accept-compatible hidden input[type='file']
    const bestInput = await this.findBestFileInput(page, selectors, resolvedFiles);
    if (bestInput) {
      await bestInput.setInputFiles(resolvedFiles).catch(() => undefined);
      const attached = await this.waitForUploadSettled(page, expectedNames, selectors, settleTimeoutMs);
      if (attached) {
        return;
      }
    }

    const quotaHint = await this.detectQuotaWarning(page, selectors);
    const diag = await this.captureDiagnostics(page, taskId, "upload_not_attached");
    if (quotaHint) {
      throw new BridgeError(
        "QUOTA_EXCEEDED",
        `当前账号上传文件被拒（可能已触达媒体/视频配额上限）：${quotaHint.slice(0, 160)}`,
        { quotaHint, ...diag },
      );
    }
    throw new BridgeError(
      "SELECTOR_FAILED",
      `尝试上传文件（${expectedNames.join(", ")}）但页面输入区未出现附件预览，请检查上传入口或文件类型限制。`,
      diag,
    );
  }

  private async inputAndSendPrompt(
    page: Page,
    selectors: SelectorsConfig,
    prompt: string,
    taskId: string,
    previousResponseCount = 0,
  ): Promise<void> {
    const inputFound = await findFirstVisible(page, selectors.promptInput, 5000);
    if (!inputFound) {
      const diag = await this.captureDiagnostics(page, taskId, "input_missing");
      throw new BridgeError("SELECTOR_FAILED", "未找到 Gemini 文本输入框。", diag);
    }

    const input = inputFound.locator;
    const hadRealConvId = hasRealConversationIdInUrl(page.url());
    await this.humanMoveAndClick(page, input);
    await this.humanJitterSleep(180, 340);

    await page.keyboard.press("Control+A").catch(() => undefined);
    await page.keyboard.press("Backspace").catch(() => undefined);
    await this.humanJitterSleep(70, 140);

    const plan = computePromptInputPlan(prompt);
    if (plan.strategy === "keystrokes") {
      for (let i = 0; i < plan.lines.length; i++) {
        if (i > 0) {
          await page.keyboard.press("Shift+Enter").catch(() => undefined);
          await this.humanJitterSleep(35, 85);
        }
        const line = plan.lines[i];
        if (line.length > 0) {
          const delay = 14 + Math.floor(Math.random() * 14);
          await page.keyboard.type(line, { delay }).catch(() => undefined);
        }
      }
    } else {
      for (let i = 0; i < plan.chunks.length; i++) {
        if (i > 0) {
          await page.keyboard.press("Shift+Enter").catch(() => undefined);
          await this.humanJitterSleep(45, 95);
        }
        const chunk = plan.chunks[i];
        if (chunk.length > 0) {
          await page.keyboard.insertText(chunk).catch(() => undefined);
          await this.humanJitterSleep(45, 95);
        }
      }
    }

    // Verify text landed cleanly; fallback safely only if keyboard injection left box empty
    const landedTextLen = await input
      .evaluate((el) => {
        if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
          return el.value.trim().length;
        }
        return ((el as HTMLElement).innerText || el.textContent || "").trim().length;
      })
      .catch(() => 0);

    if (landedTextLen === 0 && prompt.trim().length > 0) {
      const tagName = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => "div");
      if (tagName === "textarea" || tagName === "input") {
        await input.fill(prompt);
      } else {
        await input.evaluate((el, text) => {
          el.focus();
          const ok = document.execCommand && document.execCommand("insertText", false, text);
          if (!ok) {
            el.textContent = text;
            el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
          }
        }, prompt);
      }
    }

    await this.humanJitterSleep(360, 680);

    const isSubmitted = async (): Promise<boolean> => {
      const stillHasPrompt = await input
        .evaluate((el) => ((el as HTMLElement).innerText || el.textContent || "").trim().length > 0)
        .catch(() => false);
      if (!stillHasPrompt) return true;
      if (await isAnyVisible(page, selectors.stopButton, 400)) return true;
      const latest = await this.getLatestResponseLocator(page, selectors);
      if (latest && latest.count > previousResponseCount) return true;
      if (!hadRealConvId && hasRealConversationIdInUrl(page.url())) return true;
      return false;
    };

    const sendBtn = await findFirstVisible(page, selectors.sendButton, 3000);
    if (sendBtn) {
      // Wait for Send button to finish attachment upload / become enabled (up to 20s)
      const enableDeadline = Date.now() + 20_000;
      while (Date.now() < enableDeadline) {
        const isDisabled = await sendBtn.locator
          .evaluate((el) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true")
          .catch(() => false);
        if (!isDisabled) break;
        await sleep(300);
      }
    }

    let sent = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (sendBtn) {
        await this.humanMoveAndClick(page, sendBtn.locator).catch(() => undefined);
        await this.humanJitterSleep(850, 1150);
        if (await isSubmitted()) {
          sent = true;
          break;
        }
      }
      await input.focus().catch(() => undefined);
      await page.keyboard.press("Enter").catch(() => undefined);
      await this.humanJitterSleep(850, 1150);
      if (await isSubmitted()) {
        sent = true;
        break;
      }
    }

    if (!sent) {
      const diag = await this.captureDiagnostics(page, taskId, "send_not_submitted");
      throw new BridgeError(
        "SELECTOR_FAILED",
        "已填入提示词并尝试发送，但输入框未清空且未进入生成状态（可能附件仍在上传、Send 按钮禁用或页面存在拦截弹窗）。",
        diag,
      );
    }
  }

  private async getLatestResponseLocator(
    page: Page,
    selectors: SelectorsConfig,
  ): Promise<{ locator: Locator; count: number } | null> {
    for (const sel of selectors.responseContainers) {
      const loc = page.locator(sel);
      const count = await loc.count().catch(() => 0);
      if (count > 0) {
        return { locator: loc.nth(count - 1), count };
      }
    }
    return null;
  }

  private async collectSidebarConversationIds(page: Page): Promise<string[]> {
    return page
      .evaluate(() => {
        const links = Array.from(document.querySelectorAll("a[href*='/app/']"));
        const seen = new Set<string>();
        const out: string[] = [];
        for (const el of links) {
          const href = el.getAttribute("href") || "";
          const m = href.match(/\/app\/([a-zA-Z0-9_-]+)/);
          if (m && m[1] && !seen.has(m[1])) {
            seen.add(m[1]);
            out.push(m[1]);
          }
        }
        return out;
      })
      .catch(() => []);
  }

  private async probeStalledMediaInShadowTab(params: {
    page: Page;
    selectors: SelectorsConfig;
    mode: InteractionMode;
    previousCount: number;
    isNewConversation: boolean;
    knownConversationUrl?: string;
    beforeSidebarIds?: ReadonlySet<string>;
    prompt?: string;
    taskId: string;
  }): Promise<
    | {
        recovered: true;
        probePage: Page;
        latestResponse: Locator;
        conversationId: string;
        conversationUrl: string;
      }
    | {
        recovered: false;
        discoveredConversationId?: string;
        discoveredConversationUrl?: string;
      }
  > {
    const {
      page,
      selectors,
      mode,
      previousCount,
      isNewConversation,
      knownConversationUrl,
      beforeSidebarIds,
      prompt,
      taskId,
    } = params;

    let candidateUrl = knownConversationUrl || "";
    if (!candidateUrl && isNewConversation && beforeSidebarIds) {
      const mainIds = await this.collectSidebarConversationIds(page);
      const newId = findNewConversationIdFromSidebar(mainIds, beforeSidebarIds);
      if (newId) {
        candidateUrl = buildConversationUrl(selectors.appUrl, this.config.language, newId);
      }
    }

    let probePage: Page | null = null;
    try {
      probePage = await page.context().newPage();
      const candidateUrls: string[] = [];
      if (candidateUrl) {
        candidateUrls.push(candidateUrl);
      } else if (isNewConversation) {
        const homeUrl = buildConversationUrl(selectors.appUrl, this.config.language);
        await probePage.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await sleep(2000);
        let freshIds = await this.collectSidebarConversationIds(probePage);
        if (freshIds.length === 0) {
          const menuBtn = await findFirstVisible(
            probePage,
            [
              "button[aria-label*='Main menu' i]",
              "button[aria-label*='Expand menu' i]",
              "button[data-test-id='side-nav-menu-button']",
            ],
            1500,
          );
          if (menuBtn) {
            await menuBtn.locator.click({ timeout: 2000 }).catch(() => undefined);
            await sleep(1500);
            freshIds = await this.collectSidebarConversationIds(probePage);
          }
        }
        const beforeSet = beforeSidebarIds ?? new Set<string>();
        for (const id of freshIds) {
          if (id && !beforeSet.has(id)) {
            candidateUrls.push(buildConversationUrl(selectors.appUrl, this.config.language, id));
            if (candidateUrls.length >= 2) break;
          }
        }
      }

      if (candidateUrls.length === 0) {
        await probePage.close().catch(() => undefined);
        return { recovered: false };
      }

      for (const url of candidateUrls) {
        await probePage.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
        await sleep(2500);

        if (isNewConversation && !knownConversationUrl && prompt) {
          const bodyText = await probePage
            .evaluate(() => (document.body ? document.body.innerText || "" : ""))
            .catch(() => "");
          if (!doesPageTextMatchPromptFingerprint(bodyText, prompt)) {
            continue;
          }
        }

        const resolvedUrl = hasRealConversationIdInUrl(probePage.url()) ? probePage.url() : url;
        const resolvedId = extractConversationIdFromUrl(resolvedUrl);

        const probeStop = await isAnyVisible(probePage, selectors.stopButton, 400);
        const probeLatest = await this.getLatestResponseLocator(probePage, selectors);
        const minCount = isNewConversation ? 0 : previousCount;
        if (probeLatest && probeLatest.count > minCount) {
          const ready = await this.checkMediaReadiness(probePage, probeLatest.locator, selectors, mode);
          const probeText = (await probeLatest.locator.innerText().catch(() => "")).trim();
          const explicitErr = isExplicitMediaErrorOrRefusalText(probeText);
          if (ready && (!probeStop || explicitErr)) {
            appendLog(
              this.paths,
              "INFO",
              `Task ${taskId}: recovered stalled ${mode} response via shadow tab probe (conv=${resolvedId})`,
            );
            return {
              recovered: true,
              probePage,
              latestResponse: probeLatest.locator,
              conversationId: resolvedId,
              conversationUrl: resolvedUrl,
            };
          }
        }

        await probePage.close().catch(() => undefined);
        return {
          recovered: false,
          discoveredConversationId: resolvedId || undefined,
          discoveredConversationUrl: resolvedUrl || undefined,
        };
      }

      await probePage.close().catch(() => undefined);
      return { recovered: false };
    } catch {
      if (probePage && !probePage.isClosed()) {
        await probePage.close().catch(() => undefined);
      }
      return { recovered: false };
    }
  }

  private async waitForResponseComplete(
    page: Page,
    selectors: SelectorsConfig,
    previousCount: number,
    mode: InteractionMode,
    timeoutMs: number,
    accountId: string,
    taskId = `wait-${Date.now()}`,
    isNewConversation = false,
    idleTimeoutMs?: number,
    onProgress?: (progress: TaskProgress) => void,
    probeContext?: { beforeSidebarIds?: ReadonlySet<string>; prompt?: string },
  ): Promise<{
    latestResponse: Locator | null;
    quotaWarning?: string;
    activePage?: Page;
    closeActivePageOnDone?: boolean;
    recoveredConversationId?: string;
    recoveredConversationUrl?: string;
  }> {
    const startTs = Date.now();
    const effectiveIdleTimeoutMs = computeDefaultIdleTimeoutMs(mode, timeoutMs, idleTimeoutMs);
    let sawGenerating = false;
    let stableTicks = 0;
    let lastTextLen = -1;
    let lastObservedLen = -1;
    let lastActivitySig = "";
    let lastProgressAt = startTs;
    let lastProgressEmitAt = 0;
    let lastShadowProbeAt = 0;
    let lastReportedPhase: TaskProgress["phase"] | "" = "";
    let reportedConversationId = hasRealConversationIdInUrl(page.url())
      ? extractConversationIdFromUrl(page.url())
      : "";
    let reportedConversationUrl = reportedConversationId ? page.url() : "";
    let quotaWarning: string | undefined;

    const emitProgress = (
      phase: TaskProgress["phase"],
      chars: number,
      thinkingSteps: number | undefined,
      force = false,
    ): void => {
      if (!onProgress) return;
      const now = Date.now();
      if (!force && phase === lastReportedPhase && now - lastProgressEmitAt < 4000) return;
      lastReportedPhase = phase;
      lastProgressEmitAt = now;
      try {
        onProgress({
          phase,
          chars: Math.max(0, chars),
          ...(thinkingSteps && thinkingSteps > 0 ? { thinkingSteps } : {}),
          ...(reportedConversationId ? { conversationId: reportedConversationId } : {}),
          ...(reportedConversationUrl ? { conversationUrl: reportedConversationUrl } : {}),
          updatedAt: new Date(now).toISOString(),
        });
      } catch {
        // never abort response wait on progress observer error
      }
    };

    emitProgress("submitting", 0, undefined, true);
    await sleep(1200);

    while (true) {
      const now = Date.now();
      // Check mid-flight auth / quota warning
      const currentUrl = page.url();
      if (currentUrl.includes("accounts.google.com")) {
        await this.checkAuthAndChallenges(page, accountId, selectors);
      }

      const toast = await this.detectQuotaWarning(page, selectors);
      if (toast) {
        quotaWarning = toast;
      }

      const stopVisible = await isAnyVisible(page, selectors.stopButton, 300);
      const latest = await this.getLatestResponseLocator(page, selectors);
      const hasNewResponse = latest !== null && latest.count > previousCount;

      if (hasRealConversationIdInUrl(currentUrl)) {
        const cid = extractConversationIdFromUrl(currentUrl);
        if (cid && cid !== reportedConversationId) {
          reportedConversationId = cid;
          reportedConversationUrl = currentUrl;
          lastProgressAt = now;
          emitProgress(sawGenerating ? "thinking" : "submitting", Math.max(0, lastObservedLen), undefined, true);
        } else if (reportedConversationId && currentUrl !== reportedConversationUrl) {
          reportedConversationUrl = currentUrl;
        }
      } else if (!reportedConversationId && isNewConversation && (hasNewResponse || stopVisible)) {
        const sidebarHref = await page
          .evaluate(() => {
            const active = document.querySelector(
              "a[aria-current='page'][href*='/app/'], a.selected[href*='/app/'], .selected a[href*='/app/'], a[href*='/app/'][aria-selected='true']",
            );
            return active ? active.getAttribute("href") || "" : "";
          })
          .catch(() => "");
        if (sidebarHref && /\/app\/([a-zA-Z0-9_-]+)/.test(sidebarHref)) {
          const absUrl = sidebarHref.startsWith("http")
            ? sidebarHref
            : `https://gemini.google.com${sidebarHref.startsWith("/") ? "" : "/"}${sidebarHref}`;
          reportedConversationId = extractConversationIdFromUrl(absUrl);
          reportedConversationUrl = absUrl;
          emitProgress(sawGenerating ? "thinking" : "submitting", Math.max(0, lastObservedLen), undefined, true);
        }
      }

      // Guard for Gemini Web 4 Neon Chat+Attachment backend hang:
      // If Chat mode with a brand-new conversation stays in <pending-response> with 0 response containers
      // and no /app/<id> navigation for 90s, abort early so caller can cleanly fallback without wasting 300s.
      if (
        mode === "chat" &&
        isNewConversation &&
        !hasNewResponse &&
        now - startTs >= 90_000 &&
        !hasRealConversationIdInUrl(currentUrl)
      ) {
        if (stopVisible) {
          const stopLoc = await findFirstVisible(page, selectors.stopButton, 1000);
          if (stopLoc) {
            await stopLoc.locator.click().catch(() => undefined);
            await sleep(500);
          }
        }
        const diag = await this.captureDiagnostics(page, taskId, "chat_pending_stall");
        throw new BridgeError(
          "TIMEOUT",
          `Chat 模式等待首字超过 90s 仍停留在 ${currentUrl}（疑似 4 Neon Chat+附件服务端挂起），已提前中止以触发自动回退。`,
          { currentUrl, mode, quotaWarning, pendingStall: true, ...diag },
        );
      }

      let liveTextLen = 0;
      let rawText = "";
      if (hasNewResponse && latest) {
        rawText = (await latest.locator.innerText().catch(() => "")).trim();
        liveTextLen = rawText.length;
      }

      let thinkingSteps = 0;
      let activitySig = `${liveTextLen}`;
      if (mode === "task" || mode === "deep_research") {
        const taskPulse = await page
          .evaluate(() => {
            const nodes = Array.from(
              document.querySelectorAll("spark-thinking-steps, remy-plan-pill, [data-test-id*='thinking']"),
            );
            let totalLen = 0;
            let stepCount = 0;
            for (const n of nodes) {
              const txt = (n.textContent || "").trim();
              totalLen += txt.length;
              stepCount += Math.max(1, n.querySelectorAll("li, [role='listitem'], .step, p").length);
            }
            return { totalLen, stepCount };
          })
          .catch(() => ({ totalLen: 0, stepCount: 0 }));
        thinkingSteps = taskPulse.stepCount;
        activitySig = `${liveTextLen}:${taskPulse.totalLen}:${taskPulse.stepCount}`;
      }

      if (liveTextLen !== lastObservedLen || activitySig !== lastActivitySig) {
        lastObservedLen = liveTextLen;
        lastActivitySig = activitySig;
        lastProgressAt = now;
      }

      if (stopVisible) {
        sawGenerating = true;
        const looksTransitional =
          liveTextLen < 160 &&
          /^(thinking it through|working on it|planning|creating plan|正在思考|正在规划)/i.test(rawText);
        if ((mode === "video" || mode === "image") && hasNewResponse && latest && liveTextLen > 20) {
          const hasCopyBtn =
            (await this.findResponseCopyButton(latest.locator, selectors, 250)) !== null;
          if (hasCopyBtn && isExplicitMediaErrorOrRefusalText(rawText)) {
            if (liveTextLen === lastTextLen) {
              stableTicks += 1;
            } else {
              stableTicks = 0;
              lastTextLen = liveTextLen;
            }
            if (stableTicks >= 3) {
              emitProgress("downloading", liveTextLen, thinkingSteps || undefined, true);
              return { latestResponse: latest.locator, quotaWarning };
            }
          } else {
            stableTicks = 0;
          }
        } else {
          stableTicks = 0;
        }
        emitProgress(
          liveTextLen > 0 && !looksTransitional ? "streaming" : "thinking",
          liveTextLen,
          thinkingSteps || undefined,
        );

        if (
          shouldRunShadowProbe({
            mode,
            elapsedMs: now - startTs,
            lastProbeAt: lastShadowProbeAt,
            nowMs: now,
            liveTextLen,
            isWaitingPlaceholder: isVideoWaitingForMediaText(rawText),
          })
        ) {
          lastShadowProbeAt = now;
          const probe = await this.probeStalledMediaInShadowTab({
            page,
            selectors,
            mode,
            previousCount,
            isNewConversation,
            knownConversationUrl: reportedConversationUrl || undefined,
            beforeSidebarIds: probeContext?.beforeSidebarIds,
            prompt: probeContext?.prompt,
            taskId,
          });
          if (probe.recovered) {
            reportedConversationId = probe.conversationId || reportedConversationId;
            reportedConversationUrl = probe.conversationUrl || reportedConversationUrl;
            emitProgress("downloading", liveTextLen, thinkingSteps || undefined, true);
            return {
              latestResponse: probe.latestResponse,
              quotaWarning,
              activePage: probe.probePage,
              closeActivePageOnDone: true,
              recoveredConversationId: probe.conversationId,
              recoveredConversationUrl: probe.conversationUrl,
            };
          }
          if (probe.discoveredConversationId && !reportedConversationId) {
            reportedConversationId = probe.discoveredConversationId;
            reportedConversationUrl = probe.discoveredConversationUrl || reportedConversationUrl;
            emitProgress("thinking", Math.max(0, lastObservedLen), thinkingSteps || undefined, true);
          }
        }

        const liveness = evaluateLivenessTimeout({
          elapsedMs: now - startTs,
          idleMs: now - lastProgressAt,
          timeoutMs,
          idleTimeoutMs: effectiveIdleTimeoutMs,
          hasObservedStart: true,
        });
        if (liveness === "idle_stalled" || liveness === "hard_timeout") {
          break;
        }
        await sleep(1000);
        continue;
      }

      // Fail-fast guard: if a brand-new conversation has not entered generation, produced any response,
      // or navigated to /app/<id> within 30s, capture diagnostics instead of burning timeout waiting.
      if (
        isNewConversation &&
        !sawGenerating &&
        !hasNewResponse &&
        now - startTs >= 30_000 &&
        !hasRealConversationIdInUrl(currentUrl)
      ) {
        const diag = await this.captureDiagnostics(page, taskId, "submission_stalled");
        throw new BridgeError(
          "TIMEOUT",
          `新对话提交后 30s 内未进入生成状态且页面仍停留在 ${currentUrl}（可能上传附件未完成或发送被拦截），已快速中止并保存诊断截图。`,
          { currentUrl, mode, quotaWarning, ...diag },
        );
      }

      if (hasNewResponse && latest) {
        const hasCopyBtn =
          (await this.findResponseCopyButton(latest.locator, selectors, 300)) !== null;
        const hasMediaAction =
          (mode === "image" || mode === "video") &&
          (await findFirstVisible(
            latest.locator,
            [
              "button[aria-label*='Download full size' i]",
              "button[aria-label*='Download' i]",
              "button[aria-label*='下载']",
            ],
            300,
          )) !== null;
        const textLen = liveTextLen;
        const isTaskTransitional =
          mode === "task" &&
          !hasCopyBtn &&
          textLen < 160 &&
          /^(thinking it through|working on it|planning|creating plan|正在思考|正在规划)/i.test(
            rawText,
          );

        emitProgress(
          isTaskTransitional ? "thinking" : "streaming",
          textLen,
          thinkingSteps || undefined,
        );

        const mediaReady = await this.checkMediaReadiness(page, latest.locator, selectors, mode);

        if (
          !isTaskTransitional &&
          (hasCopyBtn || hasMediaAction) &&
          mediaReady &&
          (textLen > 0 || mode === "image" || mode === "video")
        ) {
          if (textLen === lastTextLen) {
            stableTicks += 1;
          } else {
            stableTicks = 0;
            lastTextLen = textLen;
          }
          if (stableTicks >= 2 || (sawGenerating && stableTicks >= 1)) {
            emitProgress("downloading", textLen, thinkingSteps || undefined, true);
            return { latestResponse: latest.locator, quotaWarning };
          }
        } else if (!isTaskTransitional && sawGenerating && textLen > 0 && mediaReady) {
          if (textLen === lastTextLen) {
            stableTicks += 1;
          } else {
            stableTicks = 0;
            lastTextLen = textLen;
          }
          if (stableTicks >= 4) {
            emitProgress("downloading", textLen, thinkingSteps || undefined, true);
            return { latestResponse: latest.locator, quotaWarning };
          }
        }
      }

      const liveness = evaluateLivenessTimeout({
        elapsedMs: now - startTs,
        idleMs: now - lastProgressAt,
        timeoutMs,
        idleTimeoutMs: effectiveIdleTimeoutMs,
        hasObservedStart: sawGenerating || hasNewResponse || Boolean(reportedConversationId),
      });
      if (liveness === "idle_stalled" || liveness === "hard_timeout") {
        break;
      }

      if (
        shouldRunShadowProbe({
          mode,
          elapsedMs: now - startTs,
          lastProbeAt: lastShadowProbeAt,
          nowMs: now,
          liveTextLen,
          isWaitingPlaceholder: isVideoWaitingForMediaText(rawText),
        })
      ) {
        lastShadowProbeAt = now;
        const probe = await this.probeStalledMediaInShadowTab({
          page,
          selectors,
          mode,
          previousCount,
          isNewConversation,
          knownConversationUrl: reportedConversationUrl || undefined,
          beforeSidebarIds: probeContext?.beforeSidebarIds,
          prompt: probeContext?.prompt,
          taskId,
        });
        if (probe.recovered) {
          reportedConversationId = probe.conversationId || reportedConversationId;
          reportedConversationUrl = probe.conversationUrl || reportedConversationUrl;
          emitProgress("downloading", liveTextLen, thinkingSteps || undefined, true);
          return {
            latestResponse: probe.latestResponse,
            quotaWarning,
            activePage: probe.probePage,
            closeActivePageOnDone: true,
            recoveredConversationId: probe.conversationId,
            recoveredConversationUrl: probe.conversationUrl,
          };
        }
        if (probe.discoveredConversationId && !reportedConversationId) {
          reportedConversationId = probe.discoveredConversationId;
          reportedConversationUrl = probe.discoveredConversationUrl || reportedConversationUrl;
          emitProgress("thinking", Math.max(0, lastObservedLen), thinkingSteps || undefined, true);
        }
      }

      await sleep(1000);
    }

    if ((mode === "video" || mode === "image") && Date.now() - lastShadowProbeAt > 5000) {
      const finalProbe = await this.probeStalledMediaInShadowTab({
        page,
        selectors,
        mode,
        previousCount,
        isNewConversation,
        knownConversationUrl: reportedConversationUrl || undefined,
        beforeSidebarIds: probeContext?.beforeSidebarIds,
        prompt: probeContext?.prompt,
        taskId,
      });
      if (finalProbe.recovered) {
        reportedConversationId = finalProbe.conversationId || reportedConversationId;
        reportedConversationUrl = finalProbe.conversationUrl || reportedConversationUrl;
        emitProgress("downloading", Math.max(0, lastObservedLen), undefined, true);
        return {
          latestResponse: finalProbe.latestResponse,
          quotaWarning,
          activePage: finalProbe.probePage,
          closeActivePageOnDone: true,
          recoveredConversationId: finalProbe.conversationId,
          recoveredConversationUrl: finalProbe.conversationUrl,
        };
      }
      if (finalProbe.discoveredConversationId && !reportedConversationId) {
        reportedConversationId = finalProbe.discoveredConversationId;
        reportedConversationUrl = finalProbe.discoveredConversationUrl || reportedConversationUrl;
      }
    }

    const latest = await this.getLatestResponseLocator(page, selectors);
    if (latest && latest.count > previousCount) {
      const stopStillVisible = await isAnyVisible(page, selectors.stopButton, 300);
      const hasCopyBtn =
        (await this.findResponseCopyButton(latest.locator, selectors, 300)) !== null;
      const tailText = (await latest.locator.innerText().catch(() => "")).trim();
      if (!stopStillVisible && (hasCopyBtn || tailText.length >= 120)) {
        emitProgress("downloading", tailText.length, undefined, true);
        return { latestResponse: latest.locator, quotaWarning };
      }
    }

    const finalUrl = page.url();
    if (!reportedConversationId && hasRealConversationIdInUrl(finalUrl)) {
      reportedConversationId = extractConversationIdFromUrl(finalUrl);
      reportedConversationUrl = finalUrl;
    }
    const elapsedSec = Math.round((Date.now() - startTs) / 1000);
    const idleSec = Math.round((Date.now() - lastProgressAt) / 1000);
    const stalledByIdle = Date.now() - startTs < timeoutMs && idleSec >= Math.round(effectiveIdleTimeoutMs / 1000);
    const diag = await this.captureDiagnostics(
      page,
      taskId,
      stalledByIdle ? "response_stalled" : "response_timeout",
    );
    const harvestHint = reportedConversationId
      ? ` 网页端对话 ${reportedConversationUrl} 可能仍在收尾，可执行 tokensave-harvest --task-id ${taskId}（或 --conversation-id ${reportedConversationId}）零额度拾取结果。`
      : "";
    throw new BridgeError(
      "TIMEOUT",
      stalledByIdle
        ? `等待 Gemini 回复无进展超时（已运行 ${elapsedSec}s，连续 ${idleSec}s 无文本/步骤变化）。${harvestHint}`
        : `等待 Gemini 回复超过硬上限（${Math.round(timeoutMs / 1000)}s）。${harvestHint}`,
      {
        currentUrl: finalUrl,
        ...(reportedConversationId
          ? {
              conversationId: reportedConversationId,
              recoverableConversationUrl: reportedConversationUrl || finalUrl,
            }
          : {}),
        mode,
        quotaWarning,
        elapsedSec,
        idleSec,
        stalledByIdle,
        ...diag,
      },
    );
  }

  private async checkMediaReadiness(
    page: Page,
    latestResponse: Locator,
    selectors: SelectorsConfig,
    mode: InteractionMode,
  ): Promise<boolean> {
    if (mode !== "image" && mode !== "video") return true;

    if (mode === "image") {
      const imgs = latestResponse.locator("img");
      const count = await imgs.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const loaded = await imgs
          .nth(i)
          .evaluate((el) => {
            const img = el as HTMLImageElement;
            return img.complete && img.naturalWidth >= 128 && img.naturalHeight >= 128;
          })
          .catch(() => false);
        if (loaded) return true;
      }
      // If Gemini replied with a text explanation/refusal instead of an image, allow copy-btn completion
      const hasCopy = (await findFirstVisible(latestResponse, selectors.copyResponseButton, 250)) !== null;
      const textLen = (await latestResponse.innerText().catch(() => "")).trim().length;
      return hasCopy && textLen > 30;
    }

    if (mode === "video") {
      const vids = latestResponse.locator("video");
      const vCount = await vids.count().catch(() => 0);
      for (let i = 0; i < vCount; i++) {
        const ready = await vids
          .nth(i)
          .evaluate((el) => {
            const v = el as HTMLVideoElement;
            const src = v.currentSrc || v.src || v.querySelector("source")?.getAttribute("src") || "";
            return src.length > 0 || v.readyState >= 1;
          })
          .catch(() => false);
        if (ready) return true;
      }
      const dlBtn = await findFirstVisible(
        latestResponse,
        ["button[aria-label*='Download' i]", "button[aria-label*='下载']", "a[download]"],
        250,
      );
      if (dlBtn) return true;

      const text = (await latestResponse.innerText().catch(() => "")).trim();
      const hasCopy = (await findFirstVisible(latestResponse, selectors.copyResponseButton, 250)) !== null;
      if (isExplicitMediaErrorOrRefusalText(text) && (hasCopy || text.length > 20)) return true;

      const inProgress =
        /generating your video|creating your video|rendering your video|processing your video|just a moment|may take a few|takes a few|working on your video|正在生成视频|视频生成中|请稍候/i.test(
          text,
        );
      if (inProgress) return false;
      return hasCopy && text.length > 80 && !isVideoWaitingForMediaText(text);
    }

    return true;
  }

  /**
   * Click Gemini's built-in Redo / refresh button on the latest model-response.
   * If clicking Redo opens a dropdown menu (e.g. "Try again" + "Personalize"),
   * strictly select "Try again" / "重试" and NEVER click "Personalize".
   */
  private async triggerInPageRedo(
    page: Page,
    selectors: SelectorsConfig,
    previousErrorText: string,
    taskId: string,
  ): Promise<{ triggered: boolean; previousCountForRedo: number; reason?: string }> {
    const modelResponses = page.locator("model-response");
    const modelCount = await modelResponses.count().catch(() => 0);
    const latestRes = await this.getLatestResponseLocator(page, selectors);
    const currentCount = modelCount > 0 ? modelCount : latestRes?.count ?? 1;
    const scope = modelCount > 0 ? modelResponses.nth(modelCount - 1) : latestRes?.locator ?? page.locator("body");

    const redoSelectors =
      selectors.redoResponseButton && selectors.redoResponseButton.length > 0
        ? selectors.redoResponseButton
        : [
            "button[aria-label='Redo']",
            "button[aria-label='Try again']",
            "button[aria-label='Regenerate']",
            "button[aria-label*='Redo' i]",
            "button[aria-label*='Try again' i]",
            "button[aria-label*='重新生成']",
            "button[aria-label*='重试']",
            "button:has(mat-icon[fonticon='refresh'])",
            "button:has([data-mat-icon-name='refresh'])",
          ];

    let targetBtn: Locator | null = null;
    for (const sel of redoSelectors) {
      const candidates = scope.locator(sel);
      const count = await candidates.count().catch(() => 0);
      for (let i = count - 1; i >= 0; i--) {
        const loc = candidates.nth(i);
        const visible = await loc.isVisible().catch(() => false);
        if (!visible) continue;
        const desc = await loc
          .evaluate((el) => {
            const icon = el.querySelector("mat-icon, .google-symbols, .material-icons");
            return {
              ariaLabel: el.getAttribute("aria-label") || el.getAttribute("mattooltip") || "",
              iconName:
                icon?.getAttribute("fonticon") ||
                icon?.getAttribute("data-mat-icon-name") ||
                (icon?.textContent || "").trim(),
            };
          })
          .catch(() => ({ ariaLabel: "", iconName: "" }));
        if (isSafeRedoButtonDescriptor(desc)) {
          targetBtn = loc;
          break;
        }
      }
      if (targetBtn) break;
    }

    if (!targetBtn) {
      return { triggered: false, previousCountForRedo: Math.max(0, currentCount - 1), reason: "redo_button_not_found" };
    }

    await targetBtn.scrollIntoViewIfNeeded().catch(() => undefined);
    await sleep(200);
    try {
      await this.humanMoveAndClick(page, targetBtn, { timeout: 5000 });
    } catch {
      await this.dismissOverlays(page);
      await this.humanMoveAndClick(page, targetBtn, { timeout: 5000 }).catch(() => undefined);
    }

    await this.humanJitterSleep(650, 900);

    // Check if clicking Redo opened a dropdown menu (e.g. Try again + Personalize)
    const menuItems = page.locator(
      ".cdk-overlay-pane [role='menuitem'], .cdk-overlay-pane button.mat-mdc-menu-item",
    );
    const menuCount = await menuItems.count().catch(() => 0);
    if (menuCount > 0) {
      const visibleItems: Array<{ locator: Locator; label: string }> = [];
      for (let i = 0; i < menuCount; i++) {
        const item = menuItems.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        const label = ((await item.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
        visibleItems.push({ locator: item, label });
      }
      if (visibleItems.length > 0) {
        const pickIdx = pickRedoMenuItemIndex(visibleItems.map((x) => x.label));
        if (pickIdx < 0) {
          appendLog(
            this.paths,
            "WARN",
            `Task ${taskId}: Redo menu opened without safe Try again item (items=${JSON.stringify(
              visibleItems.map((x) => x.label),
            )}); pressing Escape to avoid clicking Personalize`,
          );
          await page.keyboard.press("Escape").catch(() => undefined);
          return {
            triggered: false,
            previousCountForRedo: Math.max(0, currentCount - 1),
            reason: "no_safe_try_again_menuitem",
          };
        }
        await this.humanMoveAndClick(page, visibleItems[pickIdx].locator, { timeout: 5000 }).catch(() => undefined);
      }
    }

    // Wait up to 10s to confirm regeneration actually started (Stop visible or old error text cleared/changed)
    const normPrev = previousErrorText.replace(/\s+/g, " ").trim();
    const confirmDeadline = Date.now() + 10_000;
    while (Date.now() < confirmDeadline) {
      if (await isAnyVisible(page, selectors.stopButton, 300)) {
        return { triggered: true, previousCountForRedo: Math.max(0, currentCount - 1) };
      }
      const curLatest = await this.getLatestResponseLocator(page, selectors);
      const curText = curLatest
        ? ((await curLatest.locator.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim()
        : "";
      if (!curText || (normPrev && curText !== normPrev)) {
        return { triggered: true, previousCountForRedo: Math.max(0, currentCount - 1) };
      }
      await sleep(500);
    }

    return {
      triggered: false,
      previousCountForRedo: Math.max(0, currentCount - 1),
      reason: "redo_did_not_start_generation",
    };
  }

  /**
   * Locate the response-level Copy button at the bottom of latestResponse,
   * strictly excluding per-code-block "Copy code" buttons and thinking-step UI buttons.
   */
  private async findResponseCopyButton(
    latestResponse: Locator,
    selectors: SelectorsConfig,
    timeoutMs = 1500,
  ): Promise<{ locator: Locator; selector: string } | null> {
    const responseSpecificSelectors = selectors.copyResponseButton.filter((s) => /response|回答/i.test(s));
    const fallbackCopySelectors = selectors.copyResponseButton.filter((s) => !/response|回答/i.test(s));
    const orderedSelectors = [...responseSpecificSelectors, ...fallbackCopySelectors];

    const deadline = Date.now() + Math.max(150, timeoutMs);
    while (true) {
      for (const selector of orderedSelectors) {
        try {
          const all = latestResponse.locator(selector);
          const count = await all.count().catch(() => 0);
          // Scan backwards so the response footer toolbar Copy button wins over any earlier button
          for (let i = count - 1; i >= 0; i -= 1) {
            const cand = all.nth(i);
            if (!(await cand.isVisible().catch(() => false))) continue;
            const isNonResponseCopy = await cand
              .evaluate((el) => {
                if (
                  el.closest(
                    "code-block, .code-block, [data-test-id*='code-block'], pre, spark-thinking-steps, remy-plan-pill, [data-test-id*='thinking']",
                  )
                ) {
                  return true;
                }
                const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
                if (/^copy code\b|^复制代码/.test(aria)) return true;
                return false;
              })
              .catch(() => false);
            if (!isNonResponseCopy) {
              return { locator: cand, selector };
            }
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

  private async extractMarkdownText(
    page: Page,
    latestResponse: Locator | null,
    selectors: SelectorsConfig,
    options?: { skipClipboardHook?: boolean },
  ): Promise<{ text: string; source: "clipboard_hook" | "dom_fallback" }> {
    if (latestResponse) {
      if (!options?.skipClipboardHook) {
        const copyFound = await this.findResponseCopyButton(latestResponse, selectors, 2500);
        if (copyFound) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              await copyFound.locator.scrollIntoViewIfNeeded().catch(() => undefined);
              await page.evaluate(() => {
                const w = window as unknown as Record<string, unknown>;
                w.__GEMINI_BRIDGE_CLIPBOARD__ = null;
                w.__GEMINI_BRIDGE_INTERCEPT_ACTIVE__ = true;
              });
              await this.humanMoveAndClick(page, copyFound.locator);
              let captured: string | null = null;
              const pollDeadline = Date.now() + 1500;
              while (Date.now() < pollDeadline) {
                await sleep(120);
                captured = await page.evaluate(() => {
                  const w = window as unknown as Record<string, unknown>;
                  return typeof w.__GEMINI_BRIDGE_CLIPBOARD__ === "string" ? w.__GEMINI_BRIDGE_CLIPBOARD__ : null;
                });
                if (captured && captured.trim()) break;
              }
              await page
                .evaluate(() => {
                  (window as unknown as Record<string, unknown>).__GEMINI_BRIDGE_INTERCEPT_ACTIVE__ = false;
                })
                .catch(() => undefined);
              if (captured && captured.trim()) {
                return { text: captured.trim(), source: "clipboard_hook" };
              }
            } catch {
              await page
                .evaluate(() => {
                  (window as unknown as Record<string, unknown>).__GEMINI_BRIDGE_INTERCEPT_ACTIVE__ = false;
                })
                .catch(() => undefined);
            }
            await sleep(250);
          }
        }
      }

      // Clean DOM fallback: clone container and strip thinking steps / plan pills / download & action chrome
      const strippedDomText = await latestResponse
        .evaluate((el) => {
          const clone = el.cloneNode(true) as HTMLElement;
          const noiseNodes = clone.querySelectorAll(
            "spark-thinking-steps, remy-plan-pill, [data-test-id*='thinking'], .thoughts-container, .thinking-container, message-actions, .response-footer, [data-test-id*='download'], button",
          );
          for (const node of Array.from(noiseNodes)) {
            node.remove();
          }
          return (clone.innerText || clone.textContent || "").trim();
        })
        .catch(() => "");
      const rawFallback =
        strippedDomText || (await latestResponse.innerText().catch(() => "")).trim();
      return { text: sanitizeDomFallbackText(rawFallback), source: "dom_fallback" };
    }
    return { text: "", source: "dom_fallback" };
  }

  private async extractCanvasContent(
    page: Page,
    selectors: SelectorsConfig,
  ): Promise<string | undefined> {
    const panel = await findFirstVisible(page, selectors.canvasPanel, 1000);
    if (!panel) return undefined;
    const text = (await panel.locator.innerText().catch(() => "")).trim();
    return text || undefined;
  }

  private async downloadMediaAssets(
    page: Page,
    latestResponse: Locator | null,
    selectors: SelectorsConfig,
    taskId: string,
  ): Promise<MediaAsset[]> {
    if (!latestResponse) return [];
    const assets: MediaAsset[] = [];
    const seenUrls = new Set<string>();
    const outDir = resolveOutputDir(this.paths, taskId);

    const saveBuffer = (
      kind: "image" | "video",
      buf: Buffer,
      mimeType: string | undefined,
      sourceUrl: string,
      index: number,
    ): MediaAsset | null => {
      if (buf.length < 1024) return null; // skip tiny icons/avatars
      const ext = guessExtensionFromMime(mimeType, sourceUrl);
      const fileName = `${kind}-${String(index).padStart(2, "0")}${ext}`;
      const targetPath = path.join(outDir, fileName);
      const tmpPath = `${targetPath}.tmp`;
      fs.writeFileSync(tmpPath, buf);
      fs.renameSync(tmpPath, targetPath);
      return {
        kind,
        localPath: targetPath,
        mimeType,
        sizeBytes: buf.length,
        sourceUrl: sourceUrl.startsWith("data:") ? "data:<inline>" : sourceUrl,
      };
    };

    // Scroll video/card into view and hover with backoff so lazy hover-only Download buttons become visible
    const firstVid = latestResponse.locator("video").first();
    const vidCard = latestResponse.locator("generated-video, .generated-video, [data-test-id*='video' i]").first();
    for (let hoverAttempt = 0; hoverAttempt < 3; hoverAttempt++) {
      const hasVid = (await firstVid.count().catch(() => 0)) > 0;
      const hasCard = (await vidCard.count().catch(() => 0)) > 0;
      if (!hasVid && !hasCard) break;
      if (hasCard) {
        await vidCard.scrollIntoViewIfNeeded().catch(() => undefined);
        await vidCard.hover().catch(() => undefined);
      }
      if (hasVid) {
        await firstVid.scrollIntoViewIfNeeded().catch(() => undefined);
        await firstVid.hover().catch(() => undefined);
      }
      await sleep(hoverAttempt === 0 ? 550 : 900);
      const visibleDl = await latestResponse
        .locator("button[aria-label*='Download' i], button[aria-label*='下载'], a[download]")
        .first()
        .isVisible()
        .catch(() => false);
      if (visibleDl) break;
    }

    // Priority 1: Use Gemini's official Download button (captures full-size uncompressed image/video/Task artifacts)
    const sanitizeDownloadName = (raw: string, fallback: string): string => {
      const base = path.basename(raw.replace(/\\/g, "/")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
      return base && base !== "." && base !== ".." ? base : fallback;
    };
    const seenDownloadNames = new Set<string>();
    const dlButtonSelector =
      "button[aria-label*='Download full size' i], button[aria-label*='Download' i], button[aria-label*='下载'], a[download]";
    const scanScopes: Locator[] = [latestResponse];
    for (const panelSel of selectors.canvasPanel) {
      const panelLoc = page.locator(panelSel).first();
      if (await panelLoc.isVisible().catch(() => false)) {
        scanScopes.push(panelLoc);
        break;
      }
    }

    let dlIdx = 1;
    for (const scope of scanScopes) {
      const dlBtns = scope.locator(dlButtonSelector);
      const dlCount = await dlBtns.count().catch(() => 0);
      for (let i = 0; i < dlCount; i++) {
        const btn = dlBtns.nth(i);
        if (!(await btn.isVisible().catch(() => false))) continue;
        // Root-cause exclusion: never click Gemini's per-code-block "Download code" icon buttons
        // (avoids triggering redundant gemini-code-<ts>.txt downloads & Chrome multi-download prompts)
        const isCodeBlockDownloadBtn = await btn
          .evaluate((el) => {
            if (el.closest("code-block, .code-block, pre")) return true;
            const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
            if (/^download code\b|^下载代码/.test(aria)) return true;
            return false;
          })
          .catch(() => false);
        if (isCodeBlockDownloadBtn) continue;
        try {
          const [download] = await Promise.all([
            page.waitForEvent("download", { timeout: 30000 }),
            this.humanMoveAndClick(page, btn),
          ]);
          const fallbackName = `media-${String(dlIdx).padStart(2, "0")}.png`;
          const rawSuggested = download.suggestedFilename() || fallbackName;
          const originalName = sanitizeDownloadName(rawSuggested, fallbackName);
          if (isTransientCodeSnippetDownloadName(originalName)) {
            await download.cancel().catch(() => undefined);
            continue;
          }
          const dedupeKey = originalName.toLowerCase();
          if (seenDownloadNames.has(dedupeKey)) {
            await download.cancel().catch(() => undefined);
            continue;
          }
          seenDownloadNames.add(dedupeKey);

          const ext = path.extname(originalName).toLowerCase() || ".png";
          const kind: "image" | "video" | "file" = [".mp4", ".webm", ".mov"].includes(ext)
            ? "video"
            : [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)
              ? "image"
              : "file";
          const safeName =
            kind === "file"
              ? `dl-${String(dlIdx++).padStart(2, "0")}-${originalName}`
              : `${kind}-${String(dlIdx++).padStart(2, "0")}${ext}`;
          const targetPath = path.join(outDir, safeName);
          await download.saveAs(targetPath);
          if (fs.existsSync(targetPath)) {
            const stat = fs.statSync(targetPath);
            const minSize = kind === "file" ? 1 : 1024;
            if (stat.size >= minSize) {
              assets.push({
                kind,
                localPath: targetPath,
                originalName,
                mimeType:
                  kind === "video"
                    ? "video/mp4"
                    : kind === "file"
                      ? "application/octet-stream"
                      : `image/${ext.replace(".", "")}`,
                sizeBytes: stat.size,
                sourceUrl: download.url() || "gemini-download-button",
              });
            }
          }
        } catch {
          // Fall through to canvas/fetch extraction below
        }
      }
    }

    if (assets.length > 0) {
      return assets;
    }

    const fetchFromBrowser = async (url: string): Promise<{ buf: Buffer; mimeType?: string } | null> => {
      if (url.startsWith("blob:") || url.startsWith("data:")) {
        const res = await page
          .evaluate(async (u) => {
            const resp = await fetch(u);
            const mime = resp.headers.get("content-type") || undefined;
            const ab = await resp.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = "";
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
              binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            return { b64: btoa(binary), mime };
          }, url)
          .catch(() => null);
        if (!res) return null;
        return { buf: Buffer.from(res.b64, "base64"), mimeType: res.mime };
      }

      if (/^https?:\/\//i.test(url)) {
        // Prefer in-browser fetch first so downloads use Chrome's system proxy & cookies (avoids Node ETIMEDOUT)
        const inPage = await page
          .evaluate(async (u) => {
            const resp = await fetch(u, { credentials: "include" });
            if (!resp.ok) return null;
            const mime = resp.headers.get("content-type") || undefined;
            const ab = await resp.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = "";
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
              binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            return { b64: btoa(binary), mime };
          }, url)
          .catch(() => null);
        if (inPage && inPage.b64) {
          return { buf: Buffer.from(inPage.b64, "base64"), mimeType: inPage.mime };
        }
        const resp = await page.request.get(url, { timeout: 60000 }).catch(() => null);
        if (!resp || !resp.ok()) return null;
        const mimeType = resp.headers()["content-type"];
        const buf = await resp.body();
        return { buf, mimeType };
      }
      return null;
    };

    // Priority 2: Collect generated images via fetch or offscreen canvas fallback (CSP-safe)
    const imgLoc = latestResponse.locator("img");
    const imgCount = await imgLoc.count().catch(() => 0);
    let imgIdx = 1;
    for (let i = 0; i < imgCount; i++) {
      const img = imgLoc.nth(i);
      const info = await img
        .evaluate((el) => {
          const im = el as HTMLImageElement;
          return {
            src: im.currentSrc || im.src || "",
            width: im.naturalWidth || 0,
            height: im.naturalHeight || 0,
          };
        })
        .catch(() => null);
      if (!info || !info.src || info.width < 128 || info.height < 128) continue;
      if (seenUrls.has(info.src)) continue;
      seenUrls.add(info.src);

      let downloaded = await fetchFromBrowser(info.src);
      if (!downloaded) {
        const dataUrl = await img
          .evaluate((el) => {
            const im = el as HTMLImageElement;
            const canvas = document.createElement("canvas");
            canvas.width = im.naturalWidth;
            canvas.height = im.naturalHeight;
            const ctx = canvas.getContext("2d");
            if (!ctx) return null;
            ctx.drawImage(im, 0, 0);
            return canvas.toDataURL("image/png");
          })
          .catch(() => null);
        if (dataUrl && dataUrl.startsWith("data:image/png;base64,")) {
          downloaded = {
            buf: Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64"),
            mimeType: "image/png",
          };
        }
      }

      if (downloaded) {
        const asset = saveBuffer("image", downloaded.buf, downloaded.mimeType, info.src, imgIdx++);
        if (asset) assets.push(asset);
      }
    }

    // Priority 3: Collect generated videos scoped inside latestResponse
    const vidLoc = latestResponse.locator("video, video source");
    const vidCount = await vidLoc.count().catch(() => 0);
    let vidIdx = 1;
    for (let i = 0; i < vidCount; i++) {
      const src = await vidLoc
        .nth(i)
        .evaluate((el) => {
          const v = el as HTMLVideoElement;
          return v.currentSrc || el.getAttribute("src") || "";
        })
        .catch(() => "");
      if (!src || seenUrls.has(src)) continue;
      seenUrls.add(src);
      const downloaded = await fetchFromBrowser(src);
      if (downloaded) {
        const asset = saveBuffer("video", downloaded.buf, downloaded.mimeType, src, vidIdx++);
        if (asset) assets.push(asset);
      }
    }

    return assets;
  }

  /**
   * Layer 1/2/3 lightweight probe: loads Gemini home only (5ms passive Upgrade/Pro check)
   * without clicking any menus. Only runs full capability inspection if the account tier
   * actually changed (e.g. free -> pro or pro -> free), and optionally closes Chrome right after
   * so background checks consume zero persistent RAM.
   */
  async probeAccountTierLightweight(
    rawAccountId: string,
    options: { closeAfter?: boolean } = {},
  ): Promise<AccountTierProbeResult> {
    this.guard.assertCircuitClosed();
    const selectors = this.getSelectors();
    const beforeSnap = this.store.getSnapshot();
    const previousTier: AccountTier = beforeSnap.accounts[rawAccountId]?.tier ?? "unknown";
    let authenticated = false;
    let currentTier: AccountTier = previousTier;
    let fullCapabilityRefreshed = false;
    let errorMsg: string | undefined;

    try {
      await this.chromeManager.withAccountLock(rawAccountId, async (session) => {
        const targetUrl = buildConversationUrl(selectors.appUrl, this.config.language);
        await this.ensurePageLoaded(session, selectors, targetUrl);
        authenticated = true;
        // Ensure tierCheckedAt is always updated on a successful lightweight home check
        const nowIso = new Date().toISOString();
        await this.store.mutate((draft) => {
          const acc = draft.accounts[session.accountId];
          if (acc) {
            acc.tierCheckedAt = nowIso;
          }
        });
      });

      const afterSnap = this.store.getSnapshot();
      currentTier = afterSnap.accounts[rawAccountId]?.tier ?? previousTier;

      if (authenticated && currentTier !== previousTier) {
        await this.inspectCapabilities(rawAccountId);
        fullCapabilityRefreshed = true;
        currentTier = this.store.getSnapshot().accounts[rawAccountId]?.tier ?? currentTier;
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
      if (err instanceof BridgeError && err.code === "NEED_USER_ACTION") {
        throw err;
      }
    } finally {
      if (options.closeAfter) {
        await this.chromeManager.closeSession(rawAccountId).catch(() => undefined);
      }
    }

    return {
      accountId: rawAccountId,
      previousTier,
      currentTier,
      changed: currentTier !== previousTier,
      authenticated,
      fullCapabilityRefreshed,
      checkedAt: new Date().toISOString(),
      ...(errorMsg ? { error: errorMsg } : {}),
    };
  }

  /**
   * Strictly single-threaded sequential refresh for stale or all accounts.
   */
  async refreshAccounts(options: {
    scope: "stale" | "all" | "single";
    account?: string;
    closeAfter?: boolean;
    maxAccounts?: number;
    spacingMs?: number;
  }): Promise<AccountRefreshSummary> {
    this.guard.assertCircuitClosed();
    const snap = this.store.getSnapshot();
    let targets: string[] = [];

    if (options.scope === "single" && options.account) {
      targets = [options.account];
    } else {
      const refreshHours = this.config.tierRefreshHours ?? 24;
      targets = Object.values(snap.accounts)
        .filter((acc) => {
          if (acc.lastAuthStatus === "need_auth") return false;
          if (options.scope === "stale") return isTierStale(acc, refreshHours);
          return true;
        })
        .sort((a, b) =>
          (a.tierCheckedAt || a.lastAuthCheckedAt || "").localeCompare(
            b.tierCheckedAt || b.lastAuthCheckedAt || "",
          ),
        )
        .map((acc) => acc.id);
    }

    if (typeof options.maxAccounts === "number" && options.maxAccounts > 0) {
      targets = targets.slice(0, options.maxAccounts);
    }

    const results: AccountTierProbeResult[] = [];
    const spacingMs = Math.max(0, options.spacingMs ?? this.config.minGlobalStaggerMs ?? 2500);

    for (let i = 0; i < targets.length; i++) {
      this.guard.assertCircuitClosed();
      if (i > 0 && spacingMs > 0) {
        await sleep(spacingMs);
      }
      const res = await this.probeAccountTierLightweight(targets[i], {
        closeAfter: options.closeAfter ?? true,
      });
      results.push(res);
    }

    return {
      scope: options.scope,
      checkedCount: results.length,
      changedCount: results.filter((r) => r.changed).length,
      results,
    };
  }

  /**
   * Layer 2 fallback: when all known Pro accounts are exhausted/cooled, probe stale non-Pro
   * accounts sequentially to see if any was recently upgraded to Pro.
   */
  private async probeStaleAccountsForPromotion(
    mode: InteractionMode,
    excludeAccounts: ReadonlySet<string>,
  ): Promise<string | null> {
    const staleFallbacks = findStaleFallbackAccounts(this.store.getSnapshot(), this.config, {
      mode,
      excludeAccounts,
    });
    for (const acc of staleFallbacks) {
      appendLog(
        this.paths,
        "INFO",
        `Pro pool exhausted for mode=${mode}; probing stale account=${acc.id} for possible Pro upgrade`,
      );
      const probe = await this.probeAccountTierLightweight(acc.id, { closeAfter: false });
      if (probe.authenticated && probe.currentTier === "pro") {
        appendLog(
          this.paths,
          "INFO",
          `Stale account=${acc.id} promoted to Pro during exhaustion fallback!`,
        );
        return acc.id;
      }
      await this.chromeManager.closeSession(acc.id).catch(() => undefined);
    }
    return null;
  }

  async ask(options: AskOptions): Promise<AskResult> {
    this.guard.assertCircuitClosed();
    const mode: InteractionMode = options.mode ?? "chat";
    const allowParallel = isHeavyMediaMode(mode)
      ? false
      : Boolean(options.allowParallel) && !options.conversationId;
    const triedAccounts = new Set<string>();
    const failoverHistory: Array<{ fromAccount: string; toAccount: string; reason: string }> = [];

    let route;
    try {
      route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
        explicitAccount: options.account,
        mode,
        model: options.model,
        conversationId: options.conversationId,
        allowParallel,
        busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
      });
    } catch (err) {
      // Layer 2: Before throwing ALL_ACCOUNTS_QUOTA_EXCEEDED, probe stale cold accounts for a newly upgraded Pro
      if (
        err instanceof BridgeError &&
        err.code === "ALL_ACCOUNTS_QUOTA_EXCEEDED" &&
        !options.account &&
        !options.conversationId
      ) {
        const promotedId = await this.probeStaleAccountsForPromotion(mode, triedAccounts);
        if (promotedId) {
          failoverHistory.push({
            fromAccount: "pro_pool_cooled",
            toAccount: promotedId,
            reason: "stale_account_promoted_to_pro",
          });
          route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
            mode,
            model: options.model,
            allowParallel,
            busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
          });
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    const candidates = [...route.candidates];

    let transientFailovers = 0;
    for (let idx = 0; idx < candidates.length; idx++) {
      const accountId = candidates[idx];
      triedAccounts.add(accountId);
      try {
        const res = await this.guard.acquireExecution({ allowParallel, accountId, mode }, () =>
          this.askOnSingleAccount(accountId, options),
        );
        this.guard.recordGenerationSuccess();
        if (failoverHistory.length > 0) {
          res.failoverHistory = failoverHistory;
        }
        return res;
      } catch (err) {
        if (err instanceof BridgeError && err.code === "QUOTA_EXCEEDED") {
          const cd = await recordAccountQuotaCooldown(
            this.store,
            this.config,
            accountId,
            mode,
            err.message,
          );
          let nextAccount = candidates[idx + 1];
          // Layer 2: if no more known candidates left, probe stale cold accounts before giving up
          if (!nextAccount && !route.lockedReason) {
            const promotedId = await this.probeStaleAccountsForPromotion(mode, triedAccounts);
            if (promotedId) {
              candidates.push(promotedId);
              nextAccount = promotedId;
            }
          }
          if (nextAccount && !route.lockedReason) {
            failoverHistory.push({
              fromAccount: accountId,
              toAccount: nextAccount,
              reason: err.message,
            });
            appendLog(
              this.paths,
              "WARN",
              `Quota exceeded on account=${accountId} mode=${mode} (cooldown until ${cd.until}); failing over to ${nextAccount}`,
            );
            continue;
          }
          if (failoverHistory.length > 0) {
            throw new BridgeError(
              "ALL_ACCOUNTS_QUOTA_EXCEEDED",
              `所有可用账号在 '${mode}' 模式下均已触发限额（最后尝试: ${accountId}，冷却至 ${cd.until}）。`,
              { mode, failoverHistory, lastCooldownUntil: cd.until },
            );
          }
          throw new BridgeError("QUOTA_EXCEEDED", err.message, {
            ...(err.details ?? {}),
            accountId,
            mode,
            cooldownUntil: cd.until,
          });
        }
        if (
          err instanceof BridgeError &&
          err.code === "GENERATION_FAILED" &&
          err.details?.retryable === true
        ) {
          const softFail = this.guard.recordGenerationFailure(err.message);
          if (softFail.tripped) {
            const convHint = err.details?.conversationUrl
              ? `；可在桌面浏览器窗口中打开 ${String(err.details.conversationUrl)} 人工确认或点击重试后再收割结果`
              : "";
            throw new BridgeError(
              "CIRCUIT_BREAKER_OPEN",
              `连续 ${softFail.count} 次出现可重试生成失败，已自动暂停调度至 ${softFail.untilIso ?? "稍后"} 以避免触发同 IP 软限流${convHint}。最后错误：${err.message}`,
              {
                ...(err.details ?? {}),
                accountId,
                mode,
                until: softFail.untilIso,
                consecutiveGenerationFailures: softFail.count,
                failoverHistory,
              },
            );
          }
          if (!route.lockedReason && shouldFailoverOnGenerationError(err, mode) && transientFailovers < 1 && candidates[idx + 1]) {
            const nextAccount = candidates[idx + 1];
            const backoffMs = Math.max(0, this.config.generationFailureBackoffMs ?? 15000);
            transientFailovers += 1;
            failoverHistory.push({
              fromAccount: accountId,
              toAccount: nextAccount,
              reason: err.message,
            });
            appendLog(
              this.paths,
              "WARN",
              `Generation failed on account=${accountId} mode=${mode} (${String(err.details?.failureKind ?? "transient")}); backing off ${backoffMs}ms before failing over once to ${nextAccount}`,
            );
            if (backoffMs > 0) {
              await sleep(backoffMs);
            }
            continue;
          }
        }
        throw err;
      }
    }

    throw new BridgeError("ALL_ACCOUNTS_QUOTA_EXCEEDED", `没有可用于 '${mode}' 模式的账号。`);
  }

  private async askOnSingleAccount(accountId: string, options: AskOptions): Promise<AskResult> {
    const startTs = Date.now();
    const mode: InteractionMode = options.mode ?? "chat";
    const taskId = options.taskId || `ask-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      let targetUrl = buildConversationUrl(
        selectors.appUrl,
        this.config.language,
        options.forceNewChat ? undefined : options.conversationId,
      );

      // Resolve Gem by URL or name if specified
      if (options.gem && !options.conversationId) {
        if (/^https?:\/\//i.test(options.gem)) {
          targetUrl = options.gem;
        } else {
          await this.ensurePageLoaded(session, selectors, targetUrl);
          const gemTargetLower = options.gem.trim().toLowerCase();
          let matchedGemUrl: string | null = null;
          for (const gemSel of selectors.gemLinks) {
            const loc = session.page.locator(gemSel);
            const count = await loc.count().catch(() => 0);
            for (let i = 0; i < count; i++) {
              const name = (await loc.nth(i).innerText().catch(() => "")).trim().toLowerCase();
              const href = await loc.nth(i).getAttribute("href").catch(() => null);
              if (href && name.includes(gemTargetLower)) {
                matchedGemUrl = href.startsWith("http")
                  ? href
                  : `https://gemini.google.com${href.startsWith("/") ? "" : "/"}${href}`;
                break;
              }
            }
            if (matchedGemUrl) break;
          }
          if (!matchedGemUrl) {
            throw new BridgeError(
              "GEM_NOT_FOUND",
              `未在侧边栏找到名为 "${options.gem}" 的 Gem，可先调用 gemini_web_list_capabilities 查看可见 Gems 或直接传入完整 /gem/... 链接。`,
              { gem: options.gem },
            );
          }
          targetUrl = matchedGemUrl;
        }
      }

      try {
        await this.ensurePageLoaded(session, selectors, targetUrl, Boolean(options.forceNewChat));
        const page = session.page;
        await this.humanJitterSleep(450, 900);

      let activeModel: string | undefined;
      let activeThinkingLevel: ThinkingLevel | undefined;
      let shouldSelectModel = Boolean(options.model && options.model.trim());
      if (shouldSelectModel && Boolean(options.conversationId) && mode === "task") {
        const hasVisibleModelPicker =
          (await findFirstVisible(page, selectors.modelPickerButton, 800)) !== null;
        if (
          shouldSkipModelSelectionOnContinuedTask({
            hasModelRequest: shouldSelectModel,
            isContinuedConversation: Boolean(options.conversationId),
            mode,
            hasVisibleModelPicker,
          })
        ) {
          shouldSelectModel = false;
          appendLog(
            this.paths,
            "INFO",
            `Task ${taskId}: continued Task conversation (${options.conversationId}) hides model picker; keeping session-locked model instead of switching to '${options.model}'.`,
          );
        }
      }
      if (shouldSelectModel && options.model && options.model.trim()) {
        try {
          activeModel = await this.selectModelOnPage(
            page,
            selectors,
            options.model,
            taskId,
            Boolean(options.allowDefaultModelFallback),
          );
        } catch (err) {
          // Graceful fallback for Free accounts that lack Deeper analysis / 4 Neon
          if (
            err instanceof BridgeError &&
            err.code === "MODEL_NOT_FOUND" &&
            /deeper analysis|neon|carbon|helium|hydrogen/i.test(options.model)
          ) {
            appendLog(
              this.paths,
              "WARN",
              `Account '${accountId}' does not expose '${options.model}'; keeping account default model`,
            );
            const picker = await findFirstVisible(page, selectors.modelPickerButton, 1000);
            if (picker) {
              activeModel = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
            }
          } else {
            throw err;
          }
        }
      } else {
        const picker = await findFirstVisible(page, selectors.modelPickerButton, 8000);
        if (picker) {
          activeModel = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
        }
        const autoSwitch = resolveEffectiveModelForMode({
          mode,
          requestedModel: options.model,
          currentVisibleModel: activeModel,
          isContinuedConversation: Boolean(options.conversationId),
        });
        if (autoSwitch.modelToSelect) {
          const candidatesToTry =
            autoSwitch.modelCandidates && autoSwitch.modelCandidates.length > 0
              ? autoSwitch.modelCandidates
              : [autoSwitch.modelToSelect, "Auto"];
          for (const candidateModel of candidatesToTry) {
            try {
              activeModel = await this.selectModelOnPage(page, selectors, candidateModel, taskId);
              appendLog(
                this.paths,
                "INFO",
                `Task ${taskId}: account='${accountId}' sticky model='${autoSwitch.autoSwitchedFrom}' auto-switched to '${activeModel}' for mode=${mode}`,
              );
              break;
            } catch {
              // Try next compatible fallback model candidate
            }
          }
        }
      }

      if (options.thinkingLevel && mode === "chat") {
        activeThinkingLevel = await this.selectThinkingLevelOnPage(page, selectors, options.thinkingLevel, taskId);
      }

      await this.selectModeOnPage(page, selectors, mode, taskId, {
        isContinuedConversation: Boolean(options.conversationId),
      });

      if (options.files && options.files.length > 0) {
        await this.uploadFilesOnPage(page, selectors, options.files, taskId);
      }

      const before = await this.getLatestResponseLocator(page, selectors);
      const previousCount = before?.count ?? 0;
      const beforeSidebarIds =
        !options.conversationId && (mode === "video" || mode === "image")
          ? new Set(await this.collectSidebarConversationIds(page))
          : undefined;

      await this.inputAndSendPrompt(page, selectors, options.prompt, taskId, previousCount);

      const effectiveTimeout =
        options.timeoutMs ??
        (mode === "video" || mode === "deep_research" || mode === "task"
          ? this.config.longTaskTimeoutMs
          : mode === "image"
            ? this.config.mediaWaitTimeoutMs
            : this.config.responseTimeoutMs);

      let text = "";
      let source: "clipboard_hook" | "dom_fallback" = "dom_fallback";
      let canvasText: string | undefined;
      let media: MediaAsset[] = [];
      let finalUrl = "";
      let conversationId = "";
      let quotaWarning: string | undefined;
      let mediaOutcome: ReturnType<typeof classifyMediaOutcome> = {
        kind: "ok",
        retryable: false,
        shouldCooldown: false,
      };

      let waitPreviousCount = previousCount;
      let waitIsNewConversation = !options.conversationId;
      let waitBeforeSidebarIds: ReadonlySet<string> | undefined = beforeSidebarIds;

      for (let inPageRedoAttempt = 0; ; inPageRedoAttempt++) {
        const waitResult = await this.waitForResponseComplete(
          page,
          selectors,
          waitPreviousCount,
          mode,
          effectiveTimeout,
          session.accountId,
          taskId,
          waitIsNewConversation,
          options.idleTimeoutMs,
          options.onProgress,
          { beforeSidebarIds: waitBeforeSidebarIds, prompt: options.prompt },
        );
        const { latestResponse } = waitResult;
        quotaWarning = waitResult.quotaWarning;
        const extractPage = waitResult.activePage ?? page;

        try {
          const extracted = await this.extractMarkdownText(extractPage, latestResponse, selectors, {
            skipClipboardHook: shouldSkipClipboardExtractForMode(mode),
          });
          text = extracted.text;
          source = extracted.source;
          canvasText =
            mode === "canvas" || mode === "task"
              ? await this.extractCanvasContent(extractPage, selectors)
              : undefined;
          media = await this.downloadMediaAssets(extractPage, latestResponse, selectors, taskId);
          if (mode === "video" && media.length === 0 && isVideoWaitingForMediaText(text)) {
            await sleep(2000);
            media = await this.downloadMediaAssets(extractPage, latestResponse, selectors, taskId);
          }
          finalUrl = waitResult.recoveredConversationUrl || extractPage.url();
        } finally {
          if (waitResult.closeActivePageOnDone && waitResult.activePage && !waitResult.activePage.isClosed()) {
            await waitResult.activePage.close().catch(() => undefined);
            if (finalUrl && hasRealConversationIdInUrl(finalUrl)) {
              await page.goto(finalUrl, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => undefined);
            }
          }
        }

        conversationId =
          waitResult.recoveredConversationId || extractConversationIdFromUrl(finalUrl);

        mediaOutcome = classifyMediaOutcome({
          mode,
          text,
          mediaCount: media.length,
          quotaWarning,
        });

        if (
          shouldAttemptInPageRedo({
            mode,
            failureKind: mediaOutcome.kind,
            text,
            attemptIndex: inPageRedoAttempt,
          })
        ) {
          const waitBeforeRedoMs = mode === "chat" ? 3000 : 5000;
          appendLog(
            this.paths,
            "WARN",
            `Task ${taskId}: ${mode} hit soft failure (${mediaOutcome.kind}) on account=${session.accountId} (${finalUrl}); waiting ${waitBeforeRedoMs}ms then clicking in-page Redo once`,
          );
          await sleep(waitBeforeRedoMs);
          if (finalUrl && hasRealConversationIdInUrl(finalUrl) && page.url() !== finalUrl) {
            await page.goto(finalUrl, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => undefined);
            await sleep(2000);
          }
          const redo = await this.triggerInPageRedo(page, selectors, text, taskId);
          if (redo.triggered) {
            appendLog(
              this.paths,
              "INFO",
              `Task ${taskId}: in-page Redo started regeneration on account=${session.accountId} (${finalUrl})`,
            );
            waitPreviousCount = redo.previousCountForRedo;
            waitIsNewConversation = false;
            waitBeforeSidebarIds = undefined;
            continue;
          }
          appendLog(
            this.paths,
            "WARN",
            `Task ${taskId}: in-page Redo did not trigger (${redo.reason || "unknown"}); proceeding to normal error handling`,
          );
        }
        break;
      }

      if (mediaOutcome.kind === "quota_exceeded") {
        throw new BridgeError(
          "QUOTA_EXCEEDED",
          `账号 '${session.accountId}' 的 '${mode}' 能力已触发限额或高峰满载: ${mediaOutcome.reason || text.slice(0, 200)}`,
          { accountId: session.accountId, mode, quotaWarning, responseSnippet: text.slice(0, 200), conversationUrl: finalUrl },
        );
      }
      if (mediaOutcome.kind !== "ok") {
        const generationCommitted = Boolean(
          hasRealConversationIdInUrl(finalUrl) || mediaOutcome.kind === "missing_media_after_ready",
        );
        const harvestHint =
          generationCommitted && conversationId
            ? `（会话已提交，已阻止跨号重发防重扣；可先执行 tokensave-harvest --conversation-id ${conversationId} 或在浏览器核查）`
            : "";
        throw new BridgeError(
          "GENERATION_FAILED",
          `账号 '${session.accountId}' 在 ${mode} 模式未产出有效媒体文件（${mediaOutcome.kind}）：${mediaOutcome.reason || text.slice(0, 200)}${harvestHint}`,
          {
            accountId: session.accountId,
            mode,
            modelActive: activeModel,
            failureKind: mediaOutcome.kind,
            retryable: generationCommitted ? false : mediaOutcome.retryable,
            generationCommitted,
            conversationId,
            conversationUrl: finalUrl,
            responseSnippet: text.slice(0, 240),
          },
        );
      }

      await this.store.mutate((draft) => {
        const now = new Date().toISOString();
        draft.conversations[conversationId] = {
          id: conversationId,
          accountId: session.accountId,
          url: finalUrl,
          title: options.prompt.slice(0, 80),
          model: activeModel,
          mode,
          createdAt: draft.conversations[conversationId]?.createdAt ?? now,
          updatedAt: now,
        };
        const acc = draft.accounts[session.accountId];
        if (acc && Array.isArray(acc.lastAvailableModes) && !acc.lastAvailableModes.includes(mode)) {
          acc.lastAvailableModes.push(mode);
        }
      });

      appendLog(
        this.paths,
        "INFO",
        `ask done account=${session.accountId} mode=${mode} conv=${conversationId} chars=${text.length} media=${media.length}`,
      );

      const prevWarm = this.sessionWarmState.get(session.accountId)?.warmTurns ?? 0;
      this.sessionWarmState.set(session.accountId, {
        warmTurns: prevWarm + 1,
        lastRunFailed: false,
      });

      return {
        accountId: session.accountId,
        conversationId,
        conversationUrl: finalUrl,
        modelRequested: options.model,
        modelActive: activeModel,
        ...(activeThinkingLevel ? { thinkingLevelActive: activeThinkingLevel } : {}),
        mode,
        text,
        markdownSource: source,
        ...(canvasText ? { canvasText } : {}),
        media,
        ...(quotaWarning ? { quotaWarning } : {}),
        durationMs: Date.now() - startTs,
      };
      } catch (err) {
        this.sessionWarmState.set(session.accountId, { warmTurns: 0, lastRunFailed: true });
        throw err;
      }
    });
  }

  /**
   * Zero-quota post-timeout recovery: open an existing Gemini Web conversation (/app/<id>),
   * wait if it is still finishing generation, and harvest the final response + real artifacts.
   */
  async harvestConversation(options: {
    account?: string;
    conversationId: string;
    mode?: InteractionMode;
    taskId?: string;
    timeoutMs?: number;
    idleTimeoutMs?: number;
    onProgress?: (progress: TaskProgress) => void;
  }): Promise<AskResult> {
    const startTs = Date.now();
    const rawConv = options.conversationId.trim();
    if (!rawConv) {
      throw new BridgeError("INVALID_INPUT", "harvestConversation 缺少 conversationId");
    }
    const normalizedConvId = rawConv.startsWith("http") ? extractConversationIdFromUrl(rawConv) : rawConv;
    const snap = this.store.getSnapshot();
    const savedConv =
      snap.conversations[normalizedConvId] ??
      Object.values(snap.conversations).find((c) => c.url === rawConv);
    const accountId =
      options.account?.trim() ||
      savedConv?.accountId ||
      snap.defaultAccount ||
      this.config.defaultAccount;
    const mode: InteractionMode = options.mode ?? savedConv?.mode ?? "task";
    const taskId = options.taskId || `harvest-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      const targetUrl = rawConv.startsWith("http")
        ? rawConv
        : buildConversationUrl(selectors.appUrl, this.config.language, normalizedConvId);
      await this.ensurePageLoaded(session, selectors, targetUrl, false);
      const page = session.page;

      // Wait up to 20s for conversation DOM to hydrate (either an existing response or active stop button)
      const hydrateDeadline = Date.now() + 20_000;
      let latest = await this.getLatestResponseLocator(page, selectors);
      let stopVisible = await isAnyVisible(page, selectors.stopButton, 400);
      while (!latest && !stopVisible && Date.now() < hydrateDeadline) {
        await sleep(800);
        latest = await this.getLatestResponseLocator(page, selectors);
        stopVisible = await isAnyVisible(page, selectors.stopButton, 300);
      }

      if (!latest && !stopVisible) {
        const diag = await this.captureDiagnostics(page, taskId, "harvest_no_response");
        throw new BridgeError(
          "SELECTOR_FAILED",
          `打开对话 ${targetUrl} 后 20s 内未检测到任何模型回复或生成状态（可能对话不存在或账号不匹配）。`,
          { accountId, targetUrl, ...diag },
        );
      }

      let latestResponse: Locator | null = latest?.locator ?? null;
      let quotaWarning: string | undefined;

      const rawNow = latestResponse ? (await latestResponse.innerText().catch(() => "")).trim() : "";
      const hasCopyNow = latestResponse
        ? (await this.findResponseCopyButton(latestResponse, selectors, 300)) !== null
        : false;
      const looksStillWorking =
        stopVisible ||
        !latestResponse ||
        (mode === "task" && !hasCopyNow) ||
        (mode !== "task" &&
          !hasCopyNow &&
          rawNow.length < 160 &&
          /^(thinking it through|working on it|planning|creating plan|正在思考|正在规划)/i.test(rawNow));

      if (looksStillWorking) {
        const effectiveTimeout = options.timeoutMs ?? 480_000;
        const previousCount = latest && latest.count > 0 ? latest.count - 1 : 0;
        const waited = await this.waitForResponseComplete(
          page,
          selectors,
          previousCount,
          mode,
          effectiveTimeout,
          session.accountId,
          taskId,
          false,
          options.idleTimeoutMs ?? 180_000,
          options.onProgress,
        );
        latestResponse = waited.latestResponse;
        quotaWarning = waited.quotaWarning;
      }

      const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors, {
        skipClipboardHook: shouldSkipClipboardExtractForMode(mode),
      });
      const canvasText =
        mode === "canvas" || mode === "task"
          ? await this.extractCanvasContent(page, selectors)
          : undefined;
      const media = await this.downloadMediaAssets(page, latestResponse, selectors, taskId);
      const finalUrl = page.url();
      const finalConvId = hasRealConversationIdInUrl(finalUrl)
        ? extractConversationIdFromUrl(finalUrl)
        : normalizedConvId;

      let activeModel: string | undefined = savedConv?.model;
      const picker = await findFirstVisible(page, selectors.modelPickerButton, 600);
      if (picker) {
        const detected = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
        if (detected) activeModel = detected;
      }

      await this.store.mutate((draft) => {
        const now = new Date().toISOString();
        draft.conversations[finalConvId] = {
          id: finalConvId,
          accountId: session.accountId,
          url: finalUrl,
          title: draft.conversations[finalConvId]?.title ?? `harvested:${finalConvId}`,
          model: activeModel,
          mode,
          createdAt: draft.conversations[finalConvId]?.createdAt ?? now,
          updatedAt: now,
        };
      });

      appendLog(
        this.paths,
        "INFO",
        `harvest done account=${session.accountId} mode=${mode} conv=${finalConvId} chars=${text.length} media=${media.length}`,
      );

      return {
        accountId: session.accountId,
        conversationId: finalConvId,
        conversationUrl: finalUrl,
        modelActive: activeModel,
        mode,
        text,
        markdownSource: source,
        ...(canvasText ? { canvasText } : {}),
        media,
        ...(quotaWarning ? { quotaWarning } : {}),
        durationMs: Date.now() - startTs,
      };
    });
  }

  /**
   * Deep Research step 1: submit topic -> wait for research plan -> optionally auto-click "Start research".
   */
  async startDeepResearchPlan(options: {
    account?: string;
    topic: string;
    model?: string;
    autoStart: boolean;
    allowParallel?: boolean;
    taskId: string;
  }): Promise<{
    accountId: string;
    conversationId: string;
    conversationUrl: string;
    planText: string;
    needsConfirmation: boolean;
    completedResult?: AskResult;
  }> {
    this.guard.assertCircuitClosed();
    const allowParallel = Boolean(options.allowParallel);
    const triedAccounts = new Set<string>();
    let route;
    try {
      route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
        explicitAccount: options.account,
        mode: "deep_research",
        model: options.model,
        allowParallel,
        busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
      });
    } catch (err) {
      if (
        err instanceof BridgeError &&
        err.code === "ALL_ACCOUNTS_QUOTA_EXCEEDED" &&
        !options.account
      ) {
        const promotedId = await this.probeStaleAccountsForPromotion("deep_research", triedAccounts);
        if (promotedId) {
          route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
            mode: "deep_research",
            model: options.model,
            allowParallel,
            busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
          });
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
    const selectors = this.getSelectors();
    const candidates = [...route.candidates];

    for (let idx = 0; idx < candidates.length; idx++) {
      const accountId = candidates[idx];
      triedAccounts.add(accountId);
      try {
        return await this.guard.acquireExecution({ allowParallel, accountId }, () =>
          this.chromeManager.withAccountLock(accountId, async (session) => {
          const targetUrl = buildConversationUrl(selectors.appUrl, this.config.language);
          await this.ensurePageLoaded(session, selectors, targetUrl);
          const page = session.page;

          if (options.model) {
            await this.selectModelOnPage(page, selectors, options.model, options.taskId);
          }
          await this.selectModeOnPage(page, selectors, "deep_research", options.taskId);

      const before = await this.getLatestResponseLocator(page, selectors);
      const previousCount = before?.count ?? 0;

      await this.inputAndSendPrompt(page, selectors, options.topic, options.taskId);

      // Wait for either the Confirm / Start research button OR normal response completion
      const planDeadline = Date.now() + 90000;
      let confirmBtn: { locator: Locator; selector: string } | null = null;
      while (Date.now() < planDeadline) {
        confirmBtn = await findFirstVisible(page, selectors.deepResearchConfirmButton, 800);
        if (confirmBtn) break;
        const stopVisible = await isAnyVisible(page, selectors.stopButton, 300);
        const latest = await this.getLatestResponseLocator(page, selectors);
        if (!stopVisible && latest && latest.count > previousCount) {
          const textLen = (await latest.locator.innerText().catch(() => "")).trim().length;
          if (textLen > 60) {
            confirmBtn = await findFirstVisible(page, selectors.deepResearchConfirmButton, 1000);
            break;
          }
        }
        await sleep(1000);
      }

      const latest = await this.getLatestResponseLocator(page, selectors);
      const planText = latest ? (await latest.locator.innerText().catch(() => "")).trim() : "";
      const conversationUrl = page.url();
      const conversationId = extractConversationIdFromUrl(conversationUrl);

      if (confirmBtn && !options.autoStart) {
        return {
          accountId: session.accountId,
          conversationId,
          conversationUrl,
          planText,
          needsConfirmation: true,
        };
      }

      if (confirmBtn && options.autoStart) {
        const startTs = Date.now();
        await confirmBtn.locator.click();
        const { latestResponse, quotaWarning } = await this.waitForResponseComplete(
          page,
          selectors,
          previousCount,
          "deep_research",
          this.config.longTaskTimeoutMs,
          session.accountId,
        );
        const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors);
        const canvasText = await this.extractCanvasContent(page, selectors);
        return {
          accountId: session.accountId,
          conversationId,
          conversationUrl: page.url(),
          planText,
          needsConfirmation: false,
          completedResult: {
            accountId: session.accountId,
            conversationId,
            conversationUrl: page.url(),
            modelRequested: options.model,
            mode: "deep_research",
            text: canvasText && canvasText.length > text.length ? canvasText : text,
            markdownSource: source,
            ...(canvasText ? { canvasText } : {}),
            media: [],
            ...(quotaWarning ? { quotaWarning } : {}),
            durationMs: Date.now() - startTs,
          },
        };
      }

      // If no confirm button appeared, wait for full completion directly
      const startTs = Date.now();
      const { latestResponse, quotaWarning } = await this.waitForResponseComplete(
        page,
        selectors,
        previousCount,
        "deep_research",
        this.config.longTaskTimeoutMs,
        session.accountId,
      );
      const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors);
      return {
        accountId: session.accountId,
        conversationId,
        conversationUrl: page.url(),
        planText,
        needsConfirmation: false,
        completedResult: {
          accountId: session.accountId,
          conversationId,
          conversationUrl: page.url(),
          modelRequested: options.model,
          mode: "deep_research",
          text,
          markdownSource: source,
          media: [],
          ...(quotaWarning ? { quotaWarning } : {}),
          durationMs: Date.now() - startTs,
        },
      };
          }),
        );
      } catch (err) {
        if (err instanceof BridgeError && err.code === "QUOTA_EXCEEDED") {
          const cd = await recordAccountQuotaCooldown(
            this.store,
            this.config,
            accountId,
            "deep_research",
            err.message,
          );
          let nextAccount = candidates[idx + 1];
          if (!nextAccount && !route.lockedReason) {
            const promotedId = await this.probeStaleAccountsForPromotion(
              "deep_research",
              triedAccounts,
            );
            if (promotedId) {
              candidates.push(promotedId);
              nextAccount = promotedId;
            }
          }
          if (nextAccount && !route.lockedReason) {
            appendLog(
              this.paths,
              "WARN",
              `Deep Research quota exceeded on account=${accountId} (cooldown until ${cd.until}); failing over to ${nextAccount}`,
            );
            continue;
          }
          throw new BridgeError("ALL_ACCOUNTS_QUOTA_EXCEEDED", err.message, {
            ...(err.details ?? {}),
            accountId,
            mode: "deep_research",
            cooldownUntil: cd.until,
          });
        }
        throw err;
      }
    }

    throw new BridgeError("ALL_ACCOUNTS_QUOTA_EXCEEDED", "没有可用于 Deep Research 的账号。");
  }

  async confirmDeepResearch(
    accountId: string,
    conversationUrl: string,
    taskId: string,
  ): Promise<AskResult> {
    const startTs = Date.now();
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      await this.ensurePageLoaded(session, selectors, conversationUrl);
      const page = session.page;

      const confirmBtn = await findFirstVisible(page, selectors.deepResearchConfirmButton, 5000);
      if (confirmBtn) {
        await confirmBtn.locator.click();
      }

      const { latestResponse, quotaWarning } = await this.waitForResponseComplete(
        page,
        selectors,
        0,
        "deep_research",
        this.config.longTaskTimeoutMs,
        session.accountId,
      );
      const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors);
      const canvasText = await this.extractCanvasContent(page, selectors);
      const finalUrl = page.url();
      const conversationId = extractConversationIdFromUrl(finalUrl);

      return {
        accountId: session.accountId,
        conversationId,
        conversationUrl: finalUrl,
        mode: "deep_research",
        text: canvasText && canvasText.length > text.length ? canvasText : text,
        markdownSource: source,
        ...(canvasText ? { canvasText } : {}),
        media: [],
        ...(quotaWarning ? { quotaWarning } : {}),
        durationMs: Date.now() - startTs,
      };
    });
  }
}
