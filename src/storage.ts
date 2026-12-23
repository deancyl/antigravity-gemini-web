import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountRecord,
  AskResult,
  BridgeConfig,
  BridgeError,
  DaemonInfo,
  PersistedState,
  SelectorsConfig,
} from "./types.js";

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

export interface BridgePaths {
  rootDir: string;
  configDir: string;
  configFile: string;
  selectorsFile: string;
  dataDir: string;
  profilesDir: string;
  outputsDir: string;
  logsDir: string;
  stateFile: string;
  daemonFile: string;
}

export function resolveDefaultRootDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  // dist/src/storage.js -> rootDir is ../.. ; src/storage.ts -> rootDir is ..
  const parentName = path.basename(currentDir);
  if (parentName === "src") {
    const grandParent = path.dirname(currentDir);
    if (path.basename(grandParent) === "dist") {
      return path.dirname(grandParent);
    }
    return grandParent;
  }
  return path.dirname(currentDir);
}

export function buildPaths(rootDir: string = resolveDefaultRootDir()): BridgePaths {
  const resolvedRoot = path.resolve(rootDir);
  const configDir = path.join(resolvedRoot, "config");
  const dataDir = path.join(resolvedRoot, "data");
  return {
    rootDir: resolvedRoot,
    configDir,
    configFile: path.join(configDir, "config.json"),
    selectorsFile: path.join(configDir, "selectors.json"),
    dataDir,
    profilesDir: path.join(dataDir, "profiles"),
    outputsDir: path.join(dataDir, "outputs"),
    logsDir: path.join(resolvedRoot, "logs"),
    stateFile: path.join(dataDir, "state.json"),
    daemonFile: path.join(dataDir, "daemon.json"),
  };
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Strip UTF-8 BOM if present (Windows utf-8-sig compatibility).
 */
export function readTextUtf8Sig(filePath: string): string {
  const raw = fs.readFileSync(filePath, "utf8");
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function renameWithRetrySync(tmpPath: string, targetPath: string): void {
  const delays = [20, 50, 100, 200];
  try {
    for (let i = 0; i <= delays.length; i += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || i === delays.length) {
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[i]);
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore if tmp already removed
    }
    throw err;
  }
}

/**
 * Atomic buffer write: write temp file -> flush -> retry rename (Win32 lock-safe) -> cleanup tmp on fail.
 */
export function writeBufferAtomic(filePath: string, data: Buffer): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore secondary close error
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore if already removed
    }
    throw err;
  }
  fs.closeSync(fd);
  renameWithRetrySync(tmpPath, filePath);
}

/**
 * Atomic UTF-8 text write: write temp file -> flush -> retry rename -> cleanup tmp on fail.
 */
export function writeTextAtomic(filePath: string, content: string): void {
  writeBufferAtomic(filePath, Buffer.from(content, "utf8"));
}

/**
 * Atomic JSON write: write temp file -> flush -> retry rename -> cleanup tmp on fail.
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + "\n");
}

/**
 * Sweep orphaned *.tmp files directly inside dirPath (non-recursive: never enters profiles/ or subdirs).
 */
export function sweepOrphanTmpFiles(dirPath: string, maxAgeMs = 3_600_000): number {
  if (!fs.existsSync(dirPath)) return 0;
  const now = Date.now();
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.tmp$/i.test(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);
    try {
      const st = fs.statSync(fullPath);
      if (now - st.mtimeMs >= maxAgeMs) {
        fs.unlinkSync(fullPath);
        removed += 1;
      }
    } catch {
      // ignore transient or locked file
    }
  }
  return removed;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Cross-process advisory lock file helper for small JSON read-modify-write files.
 */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  options?: { timeoutMs?: number; staleMs?: number },
): T {
  const timeoutMs = Math.max(200, options?.timeoutMs ?? 5000);
  const staleMs = Math.max(1000, options?.staleMs ?? 30_000);
  ensureDir(path.dirname(lockPath));
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        let holderDead = false;
        try {
          const meta = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
          if (typeof meta.pid === "number" && meta.pid !== process.pid && !isPidAlive(meta.pid)) {
            holderDead = true;
          }
        } catch {
          // ignore unreadable lock metadata; fall back to staleMs age check
        }
        if (holderDead || Date.now() - st.mtimeMs >= staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // lock vanished between open and stat; retry immediately
        continue;
      }
      if (Date.now() >= deadline) {
        throw new BridgeError("TIMEOUT", `获取文件锁超时: ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore if already removed
    }
  }
}

/**
 * Safe JSON loader that NEVER silently overwrites corrupted persistence files.
 * On corruption, preserves a timestamped .corrupted backup and throws or returns backup info.
 */
export function readJsonSafe<T>(
  filePath: string,
  fallbackFactory: () => T,
  options: { preserveOnCorrupt?: boolean } = {},
): { data: T; recoveredFromCorruption: boolean; backupPath?: string } {
  if (!fs.existsSync(filePath)) {
    return { data: fallbackFactory(), recoveredFromCorruption: false };
  }
  try {
    const text = readTextUtf8Sig(filePath);
    const parsed = JSON.parse(text) as T;
    if (parsed === null || typeof parsed !== "object") {
      throw new Error("Root JSON value is not an object");
    }
    return { data: parsed, recoveredFromCorruption: false };
  } catch (err) {
    if (options.preserveOnCorrupt !== false) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupPath = `${filePath}.corrupted.${stamp}`;
      try {
        fs.copyFileSync(filePath, backupPath);
      } catch {
        // Ignore secondary copy error; original file remains untouched until explicit write.
      }
      throw new BridgeError(
        "INTERNAL_ERROR",
        `持久化文件损坏，已备份至 ${backupPath}，拒绝静默覆盖原数据: ${err instanceof Error ? err.message : String(err)}`,
        { filePath, backupPath },
      );
    }
    return { data: fallbackFactory(), recoveredFromCorruption: true };
  }
}

/**
 * Sanitize user-provided account/task identifiers to prevent path traversal
 * and Windows reserved device name locks (CON, PRN, NUL, COM1, etc.).
 */
export function sanitizeSegment(raw: string, fieldName = "id"): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new BridgeError("INVALID_INPUT", `${fieldName} 不能为空`);
  }
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new BridgeError("INVALID_INPUT", `${fieldName} 包含非法路径字符: ${raw}`);
  }
  const cleaned = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");

  if (!cleaned) {
    throw new BridgeError("INVALID_INPUT", `${fieldName} 清洗后为空: ${raw}`);
  }
  const upperBase = cleaned.split(".")[0].toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(upperBase)) {
    return `_${cleaned}`;
  }
  return cleaned.slice(0, 64);
}

/**
 * Verify resolved targetPath strictly remains inside baseDir (anti zip-slip, sibling & symlink escape).
 */
export function assertInsideBaseDir(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BridgeError(
      "INVALID_INPUT",
      `目标路径越界：${resolvedTarget} 不在允许目录 ${resolvedBase} 内`,
    );
  }

  // Symlink / junction escape defense: resolve nearest existing ancestor to realpath
  if (fs.existsSync(resolvedBase)) {
    const realBase = fs.realpathSync(resolvedBase);
    let probe = resolvedTarget;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      const realRel = path.relative(realBase, realProbe);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        throw new BridgeError(
          "INVALID_INPUT",
          `目标路径存在符号链接越界：${resolvedTarget} (-> ${realProbe}) 不在允许目录 ${realBase} 内`,
        );
      }
    }
  }
  return resolvedTarget;
}

export function resolveAccountProfileDir(paths: BridgePaths, rawAccountId: string): {
  accountId: string;
  profileDir: string;
} {
  const accountId = sanitizeSegment(rawAccountId, "account");
  const profileDir = assertInsideBaseDir(paths.profilesDir, path.join(paths.profilesDir, accountId));
  return { accountId, profileDir };
}

export function resolveOutputDir(paths: BridgePaths, taskId: string): string {
  const safeTaskId = sanitizeSegment(taskId, "taskId");
  const outDir = assertInsideBaseDir(paths.outputsDir, path.join(paths.outputsDir, safeTaskId));
  ensureDir(outDir);
  return outDir;
}

function writeTextAtomicSafe(filePath: string, content: string): void {
  writeTextAtomic(filePath, content);
}

/**
 * Cold/hot storage separation: keep state.json lightweight by archiving large task texts (>2KB)
 * atomically into data/outputs/<taskId>/response-full.txt and keeping a short preview inline.
 */
export function externalizeTaskResultText(
  paths: BridgePaths,
  taskId: string,
  result: AskResult,
  maxInlineChars = 2000,
): { changed: boolean; result: AskResult } {
  if (!result || result.fullTextPath || typeof result.text !== "string") {
    return { changed: false, result };
  }
  const threshold = Math.max(500, maxInlineChars);
  if (result.text.length <= threshold) {
    return { changed: false, result };
  }
  const outDir = resolveOutputDir(paths, taskId);
  const fullTextPath = assertInsideBaseDir(paths.outputsDir, path.join(outDir, "response-full.txt"));
  writeTextAtomicSafe(fullTextPath, result.text);
  const fullTextChars = result.text.length;
  const preview = `${result.text.slice(0, 600)}\n\n[...完整正文（${fullTextChars} 字符）已归档至 ${fullTextPath}...]`;
  return {
    changed: true,
    result: {
      ...result,
      text: preview,
      fullTextPath,
      fullTextChars,
    },
  };
}

export function hydrateTaskResultText(paths: BridgePaths, result: AskResult): AskResult {
  if (!result?.fullTextPath) return result;
  try {
    const safePath = assertInsideBaseDir(paths.outputsDir, result.fullTextPath);
    if (!fs.existsSync(safePath)) return result;
    const fullText = fs.readFileSync(safePath, "utf8");
    return {
      ...result,
      text: fullText,
    };
  } catch {
    return result;
  }
}

export const DEFAULT_CONFIG: BridgeConfig = {
  daemonHost: "127.0.0.1",
  daemonPort: 18790,
  cdpPortBase: 19222,
  preferredBrowser: "chrome",
  chromeExecutablePath: "",
  windowMode: "minimized",
  language: "en",
  proxyServer: "",
  defaultAccount: "default",
  routingPolicy: "pro_first",
  quotaCooldownMinutes: {
    chat: 30,
    task: 60,
    image: 60,
    canvas: 60,
    deep_research: 120,
    video: 360,
  },
  maxGlobalConcurrency: 2,
  minGlobalStaggerMs: 2500,
  minAccountIntervalMs: 5000,
  mediaMinGlobalStaggerMs: 12000,
  mediaMinAccountIntervalMs: 25000,
  generationFailureBackoffMs: 15000,
  consecutiveGenerationFailureLimit: 2,
  softFailureBreakerMinutes: 5,
  maxRequestsPerMinute: 6,
  maxRequestsPerHourPerAccount: 30,
  circuitBreakerMinutes: 10,
  idleSessionMinutes: 10,
  tierRefreshHours: 24,
  tierReconcileIntervalMinutes: 60,
  navigationTimeoutMs: 45000,
  responseTimeoutMs: 180000,
  longTaskTimeoutMs: 900000,
  mediaWaitTimeoutMs: 180000,
};

export function loadConfig(paths: BridgePaths): BridgeConfig {
  if (!fs.existsSync(paths.configFile)) {
    return {
      ...DEFAULT_CONFIG,
      quotaCooldownMinutes: { ...DEFAULT_CONFIG.quotaCooldownMinutes },
    };
  }
  const parsed = JSON.parse(readTextUtf8Sig(paths.configFile)) as Partial<BridgeConfig>;
  const safeParsed = parsed && typeof parsed === "object" ? parsed : {};
  return {
    ...DEFAULT_CONFIG,
    ...safeParsed,
    quotaCooldownMinutes: {
      ...DEFAULT_CONFIG.quotaCooldownMinutes,
      ...(safeParsed.quotaCooldownMinutes && typeof safeParsed.quotaCooldownMinutes === "object"
        ? safeParsed.quotaCooldownMinutes
        : {}),
    },
  };
}

export function loadSelectors(paths: BridgePaths): SelectorsConfig {
  if (!fs.existsSync(paths.selectorsFile)) {
    throw new BridgeError("INTERNAL_ERROR", `缺少选择器配置文件: ${paths.selectorsFile}`);
  }
  return JSON.parse(readTextUtf8Sig(paths.selectorsFile)) as SelectorsConfig;
}

export function createEmptyState(defaultAccount = "default"): PersistedState {
  return {
    version: 1,
    defaultAccount,
    accounts: {},
    conversations: {},
    tasks: {},
  };
}

export function pruneLogs(logsDir: string, retentionDays = 14, maxTotalMb = 50): number {
  if (!fs.existsSync(logsDir)) return 0;
  const now = Date.now();
  const maxAgeMs = Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
  const maxBytes = Math.max(1, maxTotalMb) * 1024 * 1024;
  let removed = 0;
  const files: Array<{ fullPath: string; mtimeMs: number; size: number }> = [];
  try {
    for (const entry of fs.readdirSync(logsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^bridge-.*\.log$/i.test(entry.name)) continue;
      const fullPath = path.join(logsDir, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (now - st.mtimeMs > maxAgeMs) {
          fs.unlinkSync(fullPath);
          removed += 1;
        } else {
          files.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // ignore transient or locked log file
      }
    }
  } catch {
    return removed;
  }
  let totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > maxBytes) {
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of files) {
      if (totalBytes <= maxBytes) break;
      try {
        fs.unlinkSync(f.fullPath);
        totalBytes -= f.size;
        removed += 1;
      } catch {
        // ignore locked file
      }
    }
  }
  return removed;
}

export class StateStore {
  private readonly paths: BridgePaths;
  private state: PersistedState;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(paths: BridgePaths, defaultAccount = "default") {
    this.paths = paths;
    ensureDir(paths.dataDir);
    ensureDir(paths.profilesDir);
    ensureDir(paths.outputsDir);
    ensureDir(paths.logsDir);

    const { data } = readJsonSafe<PersistedState>(
      paths.stateFile,
      () => createEmptyState(defaultAccount),
      { preserveOnCorrupt: true },
    );

    this.state = {
      version: typeof data.version === "number" ? data.version : 1,
      defaultAccount:
        typeof data.defaultAccount === "string" && data.defaultAccount.trim()
          ? data.defaultAccount
          : defaultAccount,
      accounts: data.accounts && typeof data.accounts === "object" ? data.accounts : {},
      conversations:
        data.conversations && typeof data.conversations === "object" ? data.conversations : {},
      tasks: data.tasks && typeof data.tasks === "object" ? data.tasks : {},
    };
  }

  getSnapshot(): PersistedState {
    return structuredClone(this.state);
  }

  async mutate<T>(fn: (draft: PersistedState) => T): Promise<T> {
    let result!: T;
    const next = this.writeQueue.then(() => {
      result = fn(this.state);
      writeJsonAtomic(this.paths.stateFile, this.state);
    });
    // Isolate per-call failures so a single transient IO error never permanently poisons writeQueue
    this.writeQueue = next.catch(() => {});
    await next;
    return result;
  }

  async pruneHistory(options?: {
    maxFinishedTasks?: number;
    outputRetentionDays?: number;
    maxInlineTextChars?: number;
    logRetentionDays?: number;
    maxLogTotalMb?: number;
  }): Promise<{
    prunedTasks: number;
    prunedOutputDirs: number;
    externalizedTasks: number;
    prunedLogs: number;
  }> {
    const maxFinished = Math.max(20, options?.maxFinishedTasks ?? 200);
    const retentionMs = Math.max(1, options?.outputRetentionDays ?? 7) * 24 * 60 * 60 * 1000;
    const maxInline = Math.max(500, options?.maxInlineTextChars ?? 2000);
    const now = Date.now();
    let prunedTasks = 0;
    let externalizedTasks = 0;

    await this.mutate((draft) => {
      const finished = Object.values(draft.tasks)
        .filter((t) => t.status === "completed" || t.status === "failed" || t.status === "need_auth")
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (finished.length > maxFinished) {
        for (const old of finished.slice(maxFinished)) {
          delete draft.tasks[old.id];
          prunedTasks += 1;
        }
      }
      for (const t of Object.values(draft.tasks)) {
        if (t.status !== "completed" && t.status !== "failed" && t.status !== "need_auth") continue;
        // Release redundant savedTokenSaveMeta on terminal tasks to keep state.json compact
        if ("savedTokenSaveMeta" in t && t.savedTokenSaveMeta !== undefined) {
          delete t.savedTokenSaveMeta;
        }
        if (!t.result || t.result.fullTextPath || typeof t.result.text !== "string") continue;
        if (t.result.text.length > maxInline) {
          try {
            const ext = externalizeTaskResultText(this.paths, t.id, t.result, maxInline);
            if (ext.changed) {
              t.result = ext.result;
              externalizedTasks += 1;
            }
          } catch {
            // Non-fatal: keep inline text if output directory is unwriteable
          }
        }
      }
    });

    let prunedOutputDirs = 0;
    const activeIds = new Set(
      Object.values(this.state.tasks)
        .filter((t) => t.status === "queued" || t.status === "running" || t.status === "awaiting_confirmation")
        .map((t) => t.id),
    );
    if (fs.existsSync(this.paths.outputsDir)) {
      for (const entry of fs.readdirSync(this.paths.outputsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || activeIds.has(entry.name)) continue;
        const dirPath = path.join(this.paths.outputsDir, entry.name);
        try {
          const st = fs.statSync(dirPath);
          if (now - st.mtimeMs > retentionMs) {
            fs.rmSync(dirPath, { recursive: true, force: true });
            prunedOutputDirs += 1;
          }
        } catch {
          // ignore locked or transient dir
        }
      }
    }
    const prunedLogs = pruneLogs(
      this.paths.logsDir,
      options?.logRetentionDays ?? 14,
      options?.maxLogTotalMb ?? 50,
    );
    return { prunedTasks, prunedOutputDirs, externalizedTasks, prunedLogs };
  }

  async ensureAccount(rawAccountId: string, label?: string): Promise<AccountRecord> {
    const { accountId, profileDir } = resolveAccountProfileDir(this.paths, rawAccountId);
    ensureDir(profileDir);
    return this.mutate((draft) => {
      const existing = draft.accounts[accountId];
      if (existing) {
        existing.profileDir = profileDir;
        if (label !== undefined) existing.label = label;
        return existing;
      }
      const created: AccountRecord = {
        id: accountId,
        label,
        profileDir,
        createdAt: new Date().toISOString(),
        lastAuthStatus: "unknown",
      };
      draft.accounts[accountId] = created;
      return created;
    });
  }

  readDaemonInfo(): DaemonInfo | null {
    if (!fs.existsSync(this.paths.daemonFile)) return null;
    try {
      const parsed = JSON.parse(readTextUtf8Sig(this.paths.daemonFile)) as Partial<DaemonInfo>;
      if (
        parsed &&
        parsed.app === "gemini-web-bridge" &&
        typeof parsed.port === "number" &&
        typeof parsed.host === "string" &&
        typeof parsed.pid === "number" &&
        typeof parsed.token === "string"
      ) {
        return parsed as DaemonInfo;
      }
      return null;
    } catch {
      return null;
    }
  }

  writeDaemonInfo(info: DaemonInfo): void {
    writeJsonAtomic(this.paths.daemonFile, info);
  }

  clearDaemonInfoIfOwner(pid: number): void {
    const current = this.readDaemonInfo();
    if (current && current.pid === pid) {
      try {
        fs.unlinkSync(this.paths.daemonFile);
      } catch {
        // ignore if already removed
      }
    }
  }
}

export function appendLog(paths: BridgePaths, level: "INFO" | "WARN" | "ERROR", message: string): void {
  try {
    ensureDir(paths.logsDir);
    const day = new Date().toISOString().slice(0, 10);
    const logPath = path.join(paths.logsDir, `bridge-${day}.log`);
    const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    fs.appendFileSync(logPath, line, "utf8");
  } catch {
    // Logging must never crash core operations
  }
}
