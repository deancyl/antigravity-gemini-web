export type WindowMode = "minimized" | "normal" | "headless";
export type BrowserPreference = "chrome" | "edge";
export type InteractionMode = "chat" | "task" | "deep_research" | "canvas" | "image" | "video";
export type ThinkingLevel = "low" | "medium" | "high";
export type TokenSaveTaskType =
  | "code"
  | "analyze"
  | "draft"
  | "summarize"
  | "transform"
  | "research"
  | "handoff"
  | "review"
  | "visual_qa"
  | "general";
export type TokenSaveGitDiffMode = "all" | "unstaged" | "staged" | "head";
export type TokenSaveModePreference = "auto" | "task" | "chat" | "deep_research" | "canvas";
export type TokenSavePriority = "balanced" | "speed" | "quality";
export type TokenSavePackZipOption = boolean | "auto";
export type TokenSaveOutputFormat = "markdown" | "json";
export type TokenSaveStage = "bundling" | "uploading" | "generating" | "downloading" | "auditing";
export type TokenSaveSuiteChoice = "native_agy" | "main" | "mk1" | "mk2" | "goal";
export type TokenSaveCacheZone = "green" | "yellow" | "red";
export type TokenSaveArchetype =
  | "quick_qa"
  | "audit_readonly"
  | "code_tool"
  | "game_visual"
  | "sys_kernel_debug"
  | "colab_cloud_ai"
  | "office_doc_dd";

export interface TokenSaveAutoPlan {
  recommendedSuite: TokenSaveSuiteChoice;
  archetype: TokenSaveArchetype;
  reason: string;
  currentContextTokens?: number;
  cacheZone: TokenSaveCacheZone;
  cacheAction:
    | "direct"
    | "prefer_speed_and_compact_after"
    | "compact_or_mk1_before_heavy"
    | "spawn_fresh_subagent_with_mk1"
    | "compact_first_or_native";
  /** Prompt-cache TTL risk: Web wait > ~5 min re-ingests the whole AGY context cold on wake-up. */
  ttlRisk?: { expectedWebWaitSec: number; coldReingestTokensEst: number };
  isGitRepo: boolean;
  gitChangedLines?: number;
  mediaFileCount?: number;
  suggestedTaskType?: TokenSaveTaskType;
  suggestedParams?: Record<string, unknown>;
  constraints?: string[];
  commandTemplate?: string;
  warnings: string[];
}

export type TokenSaveGoalStatus =
  | "active"
  | "converged"
  | "halted_stagnant"
  | "halted_max_rounds"
  | "stopped";

export type TokenSaveGoalVerdict =
  | "converged"
  | "continue"
  | "need_evidence"
  | "halted_stagnant"
  | "halted_max_rounds";

export interface TokenSaveGoalRoundRecord {
  round: number;
  kind: "edit" | "evidence";
  timestamp: string;
  taskId?: string;
  conversationId?: string;
  changedFiles: string[];
  changedFilesHash: string;
  verifyCommand?: string;
  verifyExitCode?: number;
  visualQaP0Count?: number;
  passed: boolean;
  failedChecks?: number;
  passedChecks?: number;
  errorSignature?: string;
  errorTail?: string;
  needFiles?: string[];
  notes?: string;
}

export interface TokenSaveGoalState {
  goalId: string;
  goal: string;
  workspaceRoot: string;
  allowedPaths?: string[];
  exitCriteria: string[];
  maxRounds: number;
  maxEvidenceRounds: number;
  conversationId?: string;
  status: TokenSaveGoalStatus;
  baselineDir: string;
  baselineFiles: Record<
    string,
    { existedBefore: boolean; backupPath?: string; lastAppliedSha256?: string }
  >;
  rounds: TokenSaveGoalRoundRecord[];
  createdAt: string;
  updatedAt: string;
}
export type RoutingPolicy = "pro_first" | "free_first" | "lowest_first";
export type AccountTier = "ultra" | "pro" | "plus" | "free" | "unknown";

export type BridgeErrorCode =
  | "NEED_AUTH"
  | "NEED_USER_ACTION"
  | "QUOTA_EXCEEDED"
  | "ALL_ACCOUNTS_QUOTA_EXCEEDED"
  | "RATE_LIMITED"
  | "CIRCUIT_BREAKER_OPEN"
  | "PROFILE_LOCKED_BY_LOGIN_WINDOW"
  | "ACTIVE_TASKS_RUNNING"
  | "BROWSER_NOT_FOUND"
  | "MODEL_NOT_FOUND"
  | "MODE_NOT_FOUND"
  | "GEM_NOT_FOUND"
  | "SELECTOR_FAILED"
  | "GENERATION_FAILED"
  | "TIMEOUT"
  | "INVALID_INPUT"
  | "INTERNAL_ERROR";

export class BridgeError extends Error {
  public readonly code: BridgeErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: BridgeErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export interface BridgeConfig {
  daemonHost: string;
  daemonPort: number;
  cdpPortBase: number;
  preferredBrowser: BrowserPreference;
  chromeExecutablePath: string;
  windowMode: WindowMode;
  language: string;
  proxyServer: string;
  defaultAccount: string;
  routingPolicy: RoutingPolicy;
  quotaCooldownMinutes: Record<InteractionMode, number>;
  maxGlobalConcurrency: number;
  minGlobalStaggerMs: number;
  minAccountIntervalMs: number;
  mediaMinGlobalStaggerMs?: number;
  mediaMinAccountIntervalMs?: number;
  generationFailureBackoffMs?: number;
  consecutiveGenerationFailureLimit?: number;
  softFailureBreakerMinutes?: number;
  maxRequestsPerMinute: number;
  maxRequestsPerHourPerAccount: number;
  circuitBreakerMinutes: number;
  idleSessionMinutes: number;
  tierRefreshHours: number;
  tierReconcileIntervalMinutes: number;
  navigationTimeoutMs: number;
  responseTimeoutMs: number;
  longTaskTimeoutMs: number;
  mediaWaitTimeoutMs: number;
  tokenSaveDefaultChatModel?: string;
  tokenSaveDefaultChatThinkingLevel?: ThinkingLevel;
  tokenSaveDefaultTaskModel?: string;
}

export interface SelectorsConfig {
  appUrl: string;
  loginIndicators: string[];
  captchaIndicators: string[];
  quotaToastIndicators: string[];
  promptInput: string[];
  sendButton: string[];
  stopButton: string[];
  modelPickerButton: string[];
  modelMenuItems: string[];
  thinkingLevelTrigger?: string[];
  thinkingLevelItems?: string[];
  toolsMenuButton: string[];
  moreToolsTrigger?: string[];
  uploadMenuButton: string[];
  uploadFileOption: string[];
  fileInput: string[];
  modeChips: Record<Exclude<InteractionMode, "chat">, string[]>;
  chatModeChips?: string[];
  attachmentIndicators?: string[];
  taskActiveIndicators?: string[];
  deepResearchConfirmButton: string[];
  responseContainers: string[];
  redoResponseButton?: string[];
  copyResponseButton: string[];
  canvasPanel: string[];
  generatedImages: string[];
  generatedVideos: string[];
  mediaDownloadButtons: string[];
  gemLinks: string[];
}

export interface QuotaCooldownEntry {
  until: string;
  reason?: string;
  recordedAt: string;
}

export interface AccountRecord {
  id: string;
  label?: string;
  profileDir: string;
  createdAt: string;
  lastUsedAt?: string;
  lastAuthStatus?: "authenticated" | "need_auth" | "unknown";
  lastAuthCheckedAt?: string;
  lastModelList?: string[];
  lastAvailableModes?: string[];
  tier?: AccountTier;
  tierCheckedAt?: string;
  quotaCooldowns?: Partial<Record<InteractionMode, QuotaCooldownEntry>>;
}

export interface ConversationRecord {
  id: string;
  accountId: string;
  url: string;
  title?: string;
  model?: string;
  mode?: InteractionMode;
  uploadedFileHashes?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export type TaskStatus =
  | "queued"
  | "running"
  | "awaiting_confirmation"
  | "completed"
  | "failed"
  | "recovering"
  | "need_auth";

export interface MediaAsset {
  kind: "image" | "video" | "file";
  localPath: string;
  originalName?: string;
  mimeType?: string;
  sizeBytes: number;
  sourceUrl?: string;
}

export interface AskResult {
  accountId: string;
  conversationId: string;
  conversationUrl: string;
  modelRequested?: string;
  modelActive?: string;
  thinkingLevelActive?: ThinkingLevel;
  mode: InteractionMode;
  text: string;
  fullTextPath?: string;
  fullTextChars?: number;
  markdownSource: "clipboard_hook" | "dom_fallback";
  canvasText?: string;
  media: MediaAsset[];
  quotaWarning?: string;
  failoverHistory?: Array<{ fromAccount: string; toAccount: string; reason: string }>;
  durationMs: number;
}

export interface TokenSaveBundleReport {
  uploadFiles: string[];
  bundleFilePath?: string;
  format?: "markdown" | "zip";
  bundledFiles: Array<{ path: string; bytes: number; lines: number; truncated?: boolean; resolvedPath?: string }>;
  directFiles: Array<{ path: string; bytes: number }>;
  skippedFiles: Array<{ path: string; reason: string }>;
  dedupSkippedCount?: number;
  lowSignalExcludedCount?: number;
  oversizedWarning?: string;
  fileHashes?: Record<string, string>;
  totalInputBytes: number;
  estimatedInputTokensOffloaded: number;
}

export interface TokenSaveCitationCheck {
  citation: string;
  file: string;
  line: number;
  endLine?: number;
  issue: "file_not_found" | "line_out_of_range";
  actualLines?: number;
}

export interface TokenSaveCitationAudit {
  checkedCount: number;
  validCount: number;
  suspectCount: number;
  suspects: TokenSaveCitationCheck[];
}

export interface TaskProgress {
  phase: "submitting" | "thinking" | "streaming" | "downloading" | "finalizing";
  chars: number;
  thinkingSteps?: number;
  conversationId?: string;
  conversationUrl?: string;
  updatedAt: string;
}

export interface SavedTokenSaveMeta {
  goal: string;
  taskType: TokenSaveTaskType;
  requestedMode: TokenSaveModePreference;
  actualMode: InteractionMode;
  routeReason?: string;
  outputPath?: string;
  outputFormat?: TokenSaveOutputFormat;
  extractFiles?: boolean;
  maxSummaryChars?: number;
  workspaceRoot?: string;
  bundledFileLineCounts?: Record<string, number>;
  offloadedInputTokensEst?: number;
  bundledBytes?: number;
  bundledFileCount?: number;
}

export interface TokenSaveHeading {
  level: number;
  title: string;
  line: number;
}

export interface TokenSaveAuditIssue {
  severity: "error" | "warn";
  code: string;
  file?: string;
  message: string;
}

export interface TokenSaveAuditResult {
  passed: boolean;
  issues: TokenSaveAuditIssue[];
  checkedFiles: number;
}

export interface TokenSaveLedger {
  estimated: true;
  offloadedInputTokensEst: number;
  offloadedOutputTokensEst: number;
  agyControlPlaneTokensEst: number;
  netAgyTokensSavedEst: number;
  roiRatio: number;
  belowBreakEven: boolean;
  /** Web-side paper estimate only: excludes AGY pre-read, cold-cache wake-ups and post-Web rereads. */
  scope?: "web_side_only";
  honestNetRequires?: "tokensave-roi";
}

export interface TokenSaveStagedFile {
  relativePath: string;
  stagedPath: string;
  bytes: number;
  lines: number;
  language?: string;
  kind?: "file" | "patch";
  source?: "markdown" | "download_file" | "download_zip";
}

export interface TokenSaveGitDiffMeta {
  diffMode: TokenSaveGitDiffMode;
  changedFiles: number;
  changedLines: number;
  truncated: boolean;
  paths?: string[];
}

export interface TokenSaveHandoffMeta {
  conversationId: string;
  turnsIncluded: number;
  bytes: number;
  truncated: boolean;
  artifactInlined?: string;
}

export interface TokenSaveDigest {
  taskId: string;
  taskType: TokenSaveTaskType;
  accountId: string;
  conversationId: string;
  conversationUrl: string;
  requestedMode: TokenSaveModePreference;
  actualMode: InteractionMode;
  routeReason?: string;
  modeFallback?: { requested: InteractionMode; actual: InteractionMode; reason: string };
  modelActive?: string;
  thinkingLevelActive?: ThinkingLevel;
  savedReportPath: string;
  summary: string;
  headings: TokenSaveHeading[];
  reportChars: number;
  reportLines: number;
  bundle?: {
    bundledCount: number;
    directCount: number;
    skippedCount: number;
    skippedFiles: Array<{ path: string; reason: string }>;
    bundleFilePath?: string;
    format?: "markdown" | "zip";
    dedupSkippedCount?: number;
    lowSignalExcludedCount?: number;
    oversizedWarning?: string;
  };
  jsonReportPath?: string;
  jsonTopLevelKeys?: string[];
  jsonValid?: boolean;
  stagedDir?: string;
  stagedFiles: TokenSaveStagedFile[];
  stagedSummary?: Array<{ relativePath: string; summary: string }>;
  downloadedDocs?: Array<{ name: string; localPath: string; bytes: number }>;
  gitDiffMeta?: TokenSaveGitDiffMeta;
  handoffMeta?: TokenSaveHandoffMeta;
  media: MediaAsset[];
  audit: TokenSaveAuditResult;
  citationAudit?: TokenSaveCitationAudit;
  tokenLedger: TokenSaveLedger;
  quotaWarning?: string;
  failoverHistory?: Array<{ fromAccount: string; toAccount: string; reason: string }>;
  durationMs: number;
}

export interface TokenSaveDiffEntry {
  relativePath: string;
  targetPath: string;
  action: "create" | "modify" | "unchanged";
  addedLines: number;
  removedLines: number;
  kind?: "file" | "patch";
  source?: "markdown" | "download_file" | "download_zip";
  warnings: string[];
}

export interface TokenSaveRollbackConflict {
  relativePath: string;
  reason: string;
  backupPath?: string;
}

export interface TokenSaveApplyResult {
  taskId: string;
  dryRun: boolean;
  rolledBack?: boolean;
  rollbackConflicts?: TokenSaveRollbackConflict[];
  workspaceRoot: string;
  diffPatchPath?: string;
  backupDir?: string;
  files: TokenSaveDiffEntry[];
  appliedCount: number;
  audit: TokenSaveAuditResult;
  autoFixHistory?: Array<{ attempt: number; fixTaskId: string; verifyPassed: boolean; error?: string }>;
  verify?: {
    command: string;
    exitCode: number;
    passed: boolean;
    outputTail: string;
    timedOut?: boolean;
    fullLogPath?: string;
    venvPath?: string;
    compacted?: boolean;
    rawChars?: number;
  };
}

export interface TaskRecord {
  id: string;
  type: "ask" | "deep_research" | "image" | "video" | "task" | "tokensave";
  accountId: string;
  status: TaskStatus;
  stage?: TokenSaveStage;
  prompt: string;
  model?: string;
  mode: InteractionMode;
  gem?: string;
  files?: string[];
  conversationId?: string;
  conversationUrl?: string;
  progress?: TaskProgress;
  savedTokenSaveMeta?: SavedTokenSaveMeta;
  researchPlan?: string;
  result?: AskResult;
  tokenSave?: TokenSaveDigest;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  createdAt: string;
  updatedAt: string;
}

export interface PersistedState {
  version: number;
  defaultAccount: string;
  accounts: Record<string, AccountRecord>;
  conversations: Record<string, ConversationRecord>;
  tasks: Record<string, TaskRecord>;
}

export interface DaemonInfo {
  app: "gemini-web-bridge";
  pid: number;
  host: string;
  port: number;
  startedAt: string;
  token: string;
}

export interface CapabilitySnapshot {
  accountId: string;
  authenticated: boolean;
  currentModel?: string;
  models: Array<{ name: string; description?: string; disabled?: boolean }>;
  modelsFromCache?: boolean;
  availableModes: string[];
  gems: Array<{ name: string; url: string }>;
  checkedAt: string;
}

export interface AccountTierProbeResult {
  accountId: string;
  previousTier: AccountTier;
  currentTier: AccountTier;
  changed: boolean;
  authenticated: boolean;
  fullCapabilityRefreshed: boolean;
  checkedAt: string;
  error?: string;
}

export interface AccountRefreshSummary {
  scope: "stale" | "all" | "single";
  checkedCount: number;
  changedCount: number;
  results: AccountTierProbeResult[];
}

export interface AskOptions {
  account?: string;
  prompt: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  mode?: InteractionMode;
  gem?: string;
  files?: string[];
  conversationId?: string;
  allowParallel?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  forceNewChat?: boolean;
  allowDefaultModelFallback?: boolean;
  taskId?: string;
  onProgress?: (progress: TaskProgress) => void;
}
