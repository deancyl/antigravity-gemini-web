import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  assertInsideBaseDir,
  BridgePaths,
  ensureDir,
  readTextUtf8Sig,
  resolveOutputDir,
  sanitizeSegment,
  writeBufferAtomic,
  writeJsonAtomic,
  writeTextAtomic,
} from "../storage.js";
import {
  AskResult,
  BridgeConfig,
  BridgeError,
  InteractionMode,
  TaskRecord,
  ThinkingLevel,
  TokenSaveApplyResult,
  TokenSaveAuditIssue,
  TokenSaveAuditResult,
  TokenSaveBundleReport,
  TokenSaveCitationAudit,
  TokenSaveCitationCheck,
  TokenSaveDiffEntry,
  TokenSaveDigest,
  TokenSaveGitDiffMeta,
  TokenSaveGitDiffMode,
  TokenSaveHandoffMeta,
  TokenSaveHeading,
  TokenSaveLedger,
  TokenSaveModePreference,
  TokenSaveOutputFormat,
  TokenSavePackZipOption,
  TokenSavePriority,
  TokenSaveStagedFile,
  TokenSaveTaskType,
} from "../types.js";
import {
  LAZY_TRUNCATION_PATTERNS,
  SECRET_CONTENT_PATTERNS,
  TEXT_CODE_EXTS,
  decodeBufferSafe,
} from "./shared.js";

/**
 * Zero-AGY-Token mechanical verification of `file:line` / `file:start-end` citations against bundled/workspace line counts.
 */
export function auditReportCitations(
  markdown: string,
  fileLineMap: Record<string, number>,
  workspaceRoot?: string,
): TokenSaveCitationAudit {
  // Strip fenced code blocks so code examples / URLs / ports are never parsed as prose citations
  const lines = markdown.split(/\r?\n/);
  const proseLines: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) proseLines.push(line);
  }
  const prose = proseLines.join("\n");

  const normalizedEntries = Object.entries(fileLineMap).map(([p, count]) => ({
    norm: p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase(),
    base: path.posix.basename(p.replace(/\\/g, "/")).toLowerCase(),
    lines: count,
  }));
  const exactMap = new Map<string, number>();
  const baseMaxMap = new Map<string, number>();
  for (const entry of normalizedEntries) {
    exactMap.set(entry.norm, entry.lines);
    const prev = baseMaxMap.get(entry.base) ?? 0;
    if (entry.lines > prev) baseMaxMap.set(entry.base, entry.lines);
  }

  const resolvedWs = workspaceRoot?.trim() ? path.resolve(workspaceRoot.trim()) : undefined;
  const wsBaseLower = resolvedWs ? path.basename(resolvedWs).toLowerCase() : "";
  const wsLineCache = new Map<string, number | null>();
  const lookupFileLines = (rawFile: string): { found: boolean; lines?: number; checkedViaWorkspace?: boolean } => {
    const cleanRaw = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
    const strippedGitPrefix = cleanRaw.replace(/^[ab]\//, "");
    const candidateRawPaths = [cleanRaw];
    if (strippedGitPrefix !== cleanRaw) candidateRawPaths.push(strippedGitPrefix);
    if (wsBaseLower && cleanRaw.toLowerCase().startsWith(`${wsBaseLower}/`)) {
      candidateRawPaths.push(cleanRaw.slice(wsBaseLower.length + 1));
    }

    for (const cand of candidateRawPaths) {
      const norm = cand.toLowerCase();
      if (exactMap.has(norm)) return { found: true, lines: exactMap.get(norm) };
      // Suffix match (e.g. `scripts/main.gd` matching `fc5/scripts/main.gd`)
      let bestSuffixLines: number | undefined;
      for (const entry of normalizedEntries) {
        if (entry.norm.endsWith(`/${norm}`) || norm.endsWith(`/${entry.norm}`)) {
          bestSuffixLines = Math.max(bestSuffixLines ?? 0, entry.lines);
        }
      }
      if (bestSuffixLines !== undefined) return { found: true, lines: bestSuffixLines };
      if (!norm.includes("/") && baseMaxMap.has(norm)) {
        return { found: true, lines: baseMaxMap.get(norm) };
      }
    }

    const norm = cleanRaw.toLowerCase();
    if (resolvedWs && norm.includes("/")) {
      if (wsLineCache.has(norm)) {
        const cached = wsLineCache.get(norm);
        return cached !== null && cached !== undefined
          ? { found: true, lines: cached, checkedViaWorkspace: true }
          : { found: false, checkedViaWorkspace: true };
      }
      for (const cand of candidateRawPaths) {
        try {
          const candidate = assertInsideBaseDir(resolvedWs, path.resolve(resolvedWs, cand));
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const text = readTextUtf8Sig(candidate);
            const count = text.split(/\r?\n/).length;
            wsLineCache.set(norm, count);
            return { found: true, lines: count, checkedViaWorkspace: true };
          }
        } catch {
          // outside workspace or unreadable
        }
      }
      wsLineCache.set(norm, null);
      return { found: false, checkedViaWorkspace: true };
    }
    return { found: false };
  };

  // Match backticked or standalone file:line(-endLine) citations with known source extensions
  const citationRe = /(?<![a-zA-Z0-9_/:])([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,8}):(\d{1,6})(?:\s*[-–~]\s*(\d{1,6}))?(?![a-zA-Z0-9_])/g;
  const seen = new Set<string>();
  const suspects: TokenSaveCitationCheck[] = [];
  let checkedCount = 0;
  let validCount = 0;

  let m: RegExpExecArray | null;
  while ((m = citationRe.exec(prose)) !== null) {
    const rawFile = m[1].replace(/\\/g, "/");
    const ext = path.posix.extname(rawFile).toLowerCase();
    if (!TEXT_CODE_EXTS.has(ext)) continue;
    const startLine = Number.parseInt(m[2], 10);
    const endLine = m[3] ? Number.parseInt(m[3], 10) : undefined;
    const key = `${rawFile.toLowerCase()}:${startLine}${endLine ? `-${endLine}` : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const lookup = lookupFileLines(rawFile);
    if (!lookup.found) {
      if (lookup.checkedViaWorkspace) {
        checkedCount += 1;
        if (suspects.length < 15) {
          suspects.push({
            citation: m[0],
            file: rawFile,
            line: startLine,
            ...(endLine !== undefined ? { endLine } : {}),
            issue: "file_not_found",
          });
        }
      }
      continue;
    }

    checkedCount += 1;
    const actualLines = lookup.lines ?? 0;
    const outOfRange =
      startLine < 1 ||
      startLine > actualLines ||
      (endLine !== undefined && (endLine < startLine || endLine > actualLines));
    if (outOfRange) {
      if (suspects.length < 15) {
        suspects.push({
          citation: m[0],
          file: rawFile,
          line: startLine,
          ...(endLine !== undefined ? { endLine } : {}),
          issue: "line_out_of_range",
          actualLines,
        });
      }
    } else {
      validCount += 1;
    }
  }

  return {
    checkedCount,
    validCount,
    suspectCount: checkedCount - validCount,
    suspects,
  };
}

function runSyntaxCheckOnFile(filePath: string): TokenSaveAuditIssue | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(readTextUtf8Sig(filePath));
    } catch (err) {
      return {
        severity: "error",
        code: "SYNTAX_ERROR",
        file: path.basename(filePath),
        message: `JSON 语法校验失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return null;
  }

  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const proc = spawnSync(process.execPath, ["--check", filePath], {
      windowsHide: true,
      timeout: 5000,
    });
    if (proc.status !== 0) {
      const detail = decodeBufferSafe(proc.stderr || proc.stdout).trim().slice(0, 300);
      return {
        severity: "error",
        code: "SYNTAX_ERROR",
        file: path.basename(filePath),
        message: `JS 语法校验失败: ${detail || `exit ${proc.status}`}`,
      };
    }
    return null;
  }

  if (ext === ".py") {
    // Use compile() via -B -c instead of `-m py_compile` because py_compile explicitly writes
    // __pycache__/*.pyc even when -B / PYTHONDONTWRITEBYTECODE=1 are set.
    const pyCheckScript =
      "import sys\np = sys.argv[1]\nwith open(p, 'rb') as f:\n    compile(f.read(), p, 'exec')";
    const pyEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
    const pyCmds: Array<[string, string[]]> =
      process.platform === "win32"
        ? [
            ["py", ["-3", "-B", "-c", pyCheckScript, filePath]],
            ["python", ["-B", "-c", pyCheckScript, filePath]],
          ]
        : [
            ["python3", ["-B", "-c", pyCheckScript, filePath]],
            ["python", ["-B", "-c", pyCheckScript, filePath]],
          ];
    for (const [cmd, args] of pyCmds) {
      const proc = spawnSync(cmd, args, { windowsHide: true, timeout: 5000, env: pyEnv });
      if (proc.error) continue;
      if (proc.status !== 0) {
        const detail = decodeBufferSafe(proc.stderr || proc.stdout).trim().slice(0, 300);
        return {
          severity: "error",
          code: "SYNTAX_ERROR",
          file: path.basename(filePath),
          message: `Python 语法校验失败: ${detail || `exit ${proc.status}`}`,
        };
      }
      return null;
    }
  }

  if (ext === ".ts" || ext === ".tsx") {
    try {
      const req = createRequire(import.meta.url);
      const ts = req("typescript") as typeof import("typescript");
      const src = readTextUtf8Sig(filePath);
      const res = ts.transpileModule(src, {
        fileName: path.basename(filePath),
        reportDiagnostics: true,
        compilerOptions: {
          ...(ext === ".tsx" ? { jsx: ts.JsxEmit.Preserve } : {}),
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
      });
      const syntaxErr = (res.diagnostics ?? []).find((d) => d.category === ts.DiagnosticCategory.Error);
      if (syntaxErr) {
        const msg = ts.flattenDiagnosticMessageText(syntaxErr.messageText, " ").slice(0, 300);
        return {
          severity: "error",
          code: "SYNTAX_ERROR",
          file: path.basename(filePath),
          message: `TypeScript 语法校验失败: ${msg}`,
        };
      }
    } catch {
      // typescript not installed in runtime-only env; skip gracefully
    }
    return null;
  }

  if (ext === ".ps1" && process.platform === "win32") {
    const escapedPath = filePath.replace(/'/g, "''");
    const psScript = `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${escapedPath}',[ref]$null,[ref]$e);if($e -and $e.Count -gt 0){$e[0].Message;exit 1}`;
    const proc = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      windowsHide: true,
      timeout: 5000,
    });
    if (!proc.error && proc.status !== 0) {
      const detail = decodeBufferSafe(proc.stdout || proc.stderr).trim().slice(0, 300);
      return {
        severity: "error",
        code: "SYNTAX_ERROR",
        file: path.basename(filePath),
        message: `PowerShell 语法校验失败: ${detail || `exit ${proc.status}`}`,
      };
    }
    return null;
  }

  if (ext === ".yaml" || ext === ".yml") {
    const lines = readTextUtf8Sig(filePath).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (/^\t+/.test(lines[i])) {
        return {
          severity: "error",
          code: "SYNTAX_ERROR",
          file: path.basename(filePath),
          message: `YAML 语法校验失败: 第 ${i + 1} 行使用了 Tab 缩进`,
        };
      }
    }
    return null;
  }

  return null;
}

export function auditStagedFiles(
  stagedFiles: TokenSaveStagedFile[],
  extraIssues: TokenSaveAuditIssue[] = [],
): TokenSaveAuditResult {
  const issues: TokenSaveAuditIssue[] = [...extraIssues];

  for (const sf of stagedFiles) {
    let content = "";
    try {
      content = readTextUtf8Sig(sf.stagedPath);
    } catch {
      issues.push({
        severity: "error",
        code: "STAGED_UNREADABLE",
        file: sf.relativePath,
        message: `暂存文件无法读取: ${sf.stagedPath}`,
      });
      continue;
    }

    if (!content.trim()) {
      issues.push({
        severity: "error",
        code: "EMPTY_STAGED_FILE",
        file: sf.relativePath,
        message: `暂存文件内容为空: ${sf.relativePath}`,
      });
      continue;
    }

    for (const pat of LAZY_TRUNCATION_PATTERNS) {
      if (pat.test(content)) {
        issues.push({
          severity: "error",
          code: "LAZY_TRUNCATION_PLACEHOLDER",
          file: sf.relativePath,
          message: `检测到疑似懒惰省略占位符（如 // ... existing code ...），禁止直接覆盖原文件: ${sf.relativePath}`,
        });
        break;
      }
    }

    if (/\[REDACTED(?:_[A-Z0-9_]+)?\]/.test(content)) {
      issues.push({
        severity: "error",
        code: "REDACTED_PLACEHOLDER_WRITEBACK",
        file: sf.relativePath,
        message: `检测到脱敏占位符 [REDACTED...]，禁止将脱敏占位符回写进源码: ${sf.relativePath}`,
      });
    }

    for (const pat of SECRET_CONTENT_PATTERNS) {
      if (pat.test(content)) {
        issues.push({
          severity: "warn",
          code: "POSSIBLE_SECRET_IN_OUTPUT",
          file: sf.relativePath,
          message: `输出文件中包含疑似密钥/私钥特征，请人工复核: ${sf.relativePath}`,
        });
        break;
      }
    }

    const syntaxIssue = runSyntaxCheckOnFile(sf.stagedPath);
    if (syntaxIssue) {
      syntaxIssue.file = sf.relativePath;
      issues.push(syntaxIssue);
    }
  }

  return {
    passed: !issues.some((i) => i.severity === "error"),
    issues,
    checkedFiles: stagedFiles.length,
  };
}

const DANGEROUS_VERIFY_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bgit\s+push\b/i, reason: "禁止在自动验证/闭环中执行 git push" },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: "禁止执行破坏性 git reset --hard" },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, reason: "禁止执行破坏性 git clean -f" },
  { re: /\bgit\s+checkout\s+--\s+\./i, reason: "禁止执行全量丢弃 git checkout -- ." },
  { re: /\brm\s+-[a-z]*r[a-z]*f\s+(?:\/|~|\$HOME|[A-Za-z]:[\\/]|(?:\.|\.\.|\*)(?:\s|$|\/))/i, reason: "禁止执行高危递归删除 rm -rf" },
  { re: /\bRemove-Item\b[^\n]*-Recurse\b[^\n]*-Force\b/i, reason: "禁止执行高危 Remove-Item -Recurse -Force" },
  { re: /\b(?:Set-Content|Out-File|Add-Content)\b/i, reason: "禁止在自动验证中通过 Set-Content/Out-File/Add-Content 写盘" },
  { re: /\b(?:del|erase)\s+\/[sq]/i, reason: "禁止执行静默批量删除 del /s /q" },
  { re: /\bformat\s+[A-Za-z]:/i, reason: "禁止执行磁盘格式化命令" },
  { re: /\breg\s+(?:add|delete)\b/i, reason: "禁止修改 Windows 注册表" },
  { re: /\b(?:shutdown|restart-computer|stop-computer)\b/i, reason: "禁止执行关机或重启命令" },
  { re: /\b(?:Invoke-Expression|iex)\b/i, reason: "禁止使用 Invoke-Expression / iex 动态执行" },
  { re: /\bnode\s+(?:-e|--eval)\b[^\n]*(?:rmSync|unlinkSync|rmdirSync|child_process|execSync|spawnSync)/i, reason: "禁止执行含高危文件/进程操作的 node -e" },
  { re: /\b(?:python3?|py\s+-3)\s+-c\b[^\n]*(?:rmtree|os\.remove|os\.unlink|subprocess|os\.system)/i, reason: "禁止执行含高危文件/进程操作的 python -c" },
  { re: /\b(?:curl|wget|irm|Invoke-RestMethod)\b[^\n]*\|\s*(?:sh|bash|powershell|pwsh|iex)\b/i, reason: "禁止远程管道脚本执行" },
];

export function assertSafeVerifyCommand(command: string): void {
  const trimmed = command.trim();
  if (!trimmed) return;
  for (const rule of DANGEROUS_VERIFY_PATTERNS) {
    if (rule.re.test(trimmed)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `安全铁闸已拦截高危验证命令（${rule.reason}）: ${trimmed.slice(0, 120)}`,
      );
    }
  }
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

const THIRD_PARTY_FRAME_RE = /(?:node_modules[\\/]|site-packages[\\/]|dist-packages[\\/]|[\\/]\.venv[\\/]|[\\/]_pytest[\\/])/i;

const FAIL_SIGNAL_RE =
  /(?:error\s+TS\d+:|error\[E\d+\]:|\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|ValueError|RuntimeError|Error:|FAIL|FAILED|not ok \d+|Traceback|Exception|fatal:|timed out|ETIMEDOUT)\b|^\s*[✖×✕]\s|^\s*E\s{2,}|^\s*>\s{2,}|^\s*(?:actual|expected):|---\s*FAIL:)/i;

function joinLinesBounded(lines: string[], maxChars: number): string {
  const out: string[] = [];
  let total = 0;
  for (const ln of lines) {
    const add = ln.length + (out.length > 0 ? 1 : 0);
    if (total + add > maxChars) {
      const rem = maxChars - total - (out.length > 0 ? 1 : 0);
      if (rem > 40) {
        out.push(`${ln.slice(0, rem - 16)}... [compacted]`);
      }
      break;
    }
    out.push(ln);
    total += add;
  }
  return out.join("\n").trim();
}

export function compactVerifyOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  options?: { maxChars?: number; timedOut?: boolean },
): { text: string; compacted: boolean; rawChars: number } {
  const maxChars = Math.max(200, options?.maxChars ?? (exitCode === 0 ? 800 : 2400));
  const rawCombined = `${stdout || ""}\n${stderr || ""}`.trim();
  const rawChars = rawCombined.length;
  const cleaned = rawCombined.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
  const timeoutPrefix = options?.timedOut ? "[VERIFY TIMEOUT: 60s]\n" : "";

  if (!cleaned) {
    return { text: timeoutPrefix.trim(), compacted: false, rawChars };
  }

  // Preserve valid JSON payloads without breaking structure
  if (cleaned[0] === "{" || cleaned[0] === "[") {
    try {
      const parsed = JSON.parse(cleaned);
      const minified = JSON.stringify(parsed);
      if (minified.length <= maxChars) {
        return {
          text: `${timeoutPrefix}${minified}`,
          compacted: minified.length < rawChars,
          rawChars,
        };
      }
    } catch {
      // fall through to text compaction
    }
  }

  const nonEmpty = cleaned
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  if (exitCode === 0) {
    if (cleaned.length <= Math.min(maxChars, 1200)) {
      return { text: cleaned, compacted: cleaned.length < rawChars, rawChars };
    }
    const summaryLines = nonEmpty.filter(
      (ln) =>
        !/^\s*(?:> |npm warn|npm notice|collecting |ok\s+\d+\s+-)/i.test(ln) &&
        /\b(?:passed|pass|tests?|ok|ran \d+|finished|test result:|skipped|warning)\b/i.test(ln),
    );
    const chosen = summaryLines.length > 0 ? summaryLines.slice(-10) : nonEmpty.slice(-10);
    // Keep from the tail backward so final summary lines are never dropped by maxChars
    const tailKept: string[] = [];
    let tailChars = 0;
    for (let i = chosen.length - 1; i >= 0; i -= 1) {
      const ln = chosen[i];
      const add = ln.length + (tailKept.length > 0 ? 1 : 0);
      if (tailChars + add > maxChars && tailKept.length > 0) break;
      tailKept.push(ln);
      tailChars += add;
    }
    const compactedText = joinLinesBounded(tailKept.reverse(), maxChars);
    return { text: compactedText, compacted: true, rawChars };
  }

  // Failure path: drop noisy third-party frames unless they are explicit error headers
  const filtered = nonEmpty.filter((ln) => {
    if (/^\s*(?:npm warn|npm notice|Compiling |Checking |Downloading |Fresh )/i.test(ln)) {
      return false;
    }
    if (THIRD_PARTY_FRAME_RE.test(ln) && !/^(?:FAIL|FAILED|ERROR|AssertionError)/i.test(ln.trim())) {
      return false;
    }
    return true;
  });

  const selected = new Set<number>();
  let inShortSummary = false;
  for (let i = 0; i < filtered.length; i += 1) {
    const ln = filtered[i];
    if (/short test summary info/i.test(ln)) {
      inShortSummary = true;
      selected.add(i);
      continue;
    }
    if (inShortSummary) {
      selected.add(i);
      continue;
    }
    if (FAIL_SIGNAL_RE.test(ln)) {
      for (let k = Math.max(0, i - 2); k <= Math.min(filtered.length - 1, i + 5); k += 1) {
        selected.add(k);
      }
    }
  }

  // Always retain the last 20 lines for final summary context
  for (let i = Math.max(0, filtered.length - 20); i < filtered.length; i += 1) {
    selected.add(i);
  }

  const kept = Array.from(selected)
    .sort((a, b) => a - b)
    .map((idx) => filtered[idx]);
  const body = joinLinesBounded(kept.length > 0 ? kept : nonEmpty.slice(-25), Math.max(120, maxChars - timeoutPrefix.length));
  const finalText = `${timeoutPrefix}${body}`.trim();
  return {
    text: finalText,
    compacted: finalText.length < rawChars || cleaned.length < rawChars,
    rawChars,
  };
}

export function resolveWorkspaceVenvEnv(
  workspaceRoot: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; venvPath?: string } {
  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (nextEnv.VIRTUAL_ENV && nextEnv.VIRTUAL_ENV.trim()) {
    return { env: nextEnv };
  }

  const binSubdir = process.platform === "win32" ? "Scripts" : "bin";
  const pyExe = process.platform === "win32" ? "python.exe" : "python";

  for (const name of [".venv", "venv"]) {
    const candidate = path.join(workspaceRoot, name);
    try {
      if (!fs.existsSync(candidate)) continue;
      const stat = fs.lstatSync(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const binDir = path.join(candidate, binSubdir);
      const pyPath = path.join(binDir, pyExe);
      if (!fs.existsSync(pyPath)) continue;

      const pathKey = Object.keys(nextEnv).find((k) => k.toLowerCase() === "path") ?? "PATH";
      const existingPath = nextEnv[pathKey] ?? "";
      const parts = existingPath.split(path.delimiter).filter(Boolean);
      const alreadyFirst =
        parts.length > 0 &&
        (process.platform === "win32"
          ? parts[0].toLowerCase() === binDir.toLowerCase()
          : parts[0] === binDir);
      nextEnv[pathKey] = alreadyFirst ? existingPath : [binDir, ...parts].join(path.delimiter);
      nextEnv.VIRTUAL_ENV = candidate;
      delete nextEnv.PYTHONHOME;
      return { env: nextEnv, venvPath: candidate };
    } catch {
      // fail-open on unreadable candidate
    }
  }
  return { env: nextEnv };
}

export function runVerifyCommand(
  workspaceRoot: string,
  command: string,
  logDir?: string,
): {
  command: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
  timedOut?: boolean;
  fullLogPath?: string;
  venvPath?: string;
  compacted?: boolean;
  rawChars?: number;
} {
  assertSafeVerifyCommand(command);
  const { env, venvPath } = resolveWorkspaceVenvEnv(workspaceRoot, process.env);
  const proc =
    process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
          cwd: workspaceRoot,
          env,
          windowsHide: true,
          timeout: 60_000,
        })
      : spawnSync("sh", ["-c", command], {
          cwd: workspaceRoot,
          env,
          timeout: 60_000,
        });

  const timedOut = (proc.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const stdout = decodeBufferSafe(proc.stdout);
  const stderr = decodeBufferSafe(proc.stderr);
  const exitCode = !timedOut && typeof proc.status === "number" ? proc.status : 1;

  let fullLogPath: string | undefined;
  if (logDir) {
    try {
      ensureDir(logDir);
      fullLogPath = path.join(logDir, "verify-full.log");
      const fullPayload = [
        `# command: ${command}`,
        `# exitCode: ${exitCode}${timedOut ? " (ETIMEDOUT)" : ""}`,
        ...(venvPath ? [`# venv: ${venvPath}`] : []),
        "",
        "--- STDOUT ---",
        stdout,
        "",
        "--- STDERR ---",
        stderr,
      ].join("\n");
      writeTextAtomic(fullLogPath, fullPayload);
    } catch {
      fullLogPath = undefined;
    }
  }

  const compacted = compactVerifyOutput(stdout, stderr, exitCode, { timedOut });
  return {
    command,
    exitCode,
    passed: exitCode === 0 && !timedOut,
    outputTail: compacted.text,
    ...(timedOut ? { timedOut: true } : {}),
    ...(fullLogPath ? { fullLogPath } : {}),
    ...(venvPath ? { venvPath } : {}),
    compacted: compacted.compacted,
    rawChars: compacted.rawChars,
  };
}

function finalizeVerifyRun(options: {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  logDir?: string;
  venvPath?: string;
}): {
  command: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
  timedOut?: boolean;
  fullLogPath?: string;
  venvPath?: string;
  compacted?: boolean;
  rawChars?: number;
} {
  let fullLogPath: string | undefined;
  if (options.logDir) {
    try {
      ensureDir(options.logDir);
      fullLogPath = path.join(options.logDir, "verify-full.log");
      const fullPayload = [
        `# command: ${options.command}`,
        `# exitCode: ${options.exitCode}${options.timedOut ? " (ETIMEDOUT)" : ""}`,
        ...(options.venvPath ? [`# venv: ${options.venvPath}`] : []),
        "",
        "--- STDOUT ---",
        options.stdout,
        "",
        "--- STDERR ---",
        options.stderr,
      ].join("\n");
      writeTextAtomic(fullLogPath, fullPayload);
    } catch {
      fullLogPath = undefined;
    }
  }
  const compacted = compactVerifyOutput(options.stdout, options.stderr, options.exitCode, {
    timedOut: options.timedOut,
  });
  return {
    command: options.command,
    exitCode: options.exitCode,
    passed: options.exitCode === 0 && !options.timedOut,
    outputTail: compacted.text,
    ...(options.timedOut ? { timedOut: true } : {}),
    ...(fullLogPath ? { fullLogPath } : {}),
    ...(options.venvPath ? { venvPath: options.venvPath } : {}),
    compacted: compacted.compacted,
    rawChars: compacted.rawChars,
  };
}

function killProcessTreeBestEffort(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {});
      killer.unref();
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

export async function runVerifyCommandAsync(
  workspaceRoot: string,
  command: string,
  logDir?: string,
  timeoutMs = 60_000,
): Promise<{
  command: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
  timedOut?: boolean;
  fullLogPath?: string;
  venvPath?: string;
  compacted?: boolean;
  rawChars?: number;
}> {
  assertSafeVerifyCommand(command);
  const { env, venvPath } = resolveWorkspaceVenvEnv(workspaceRoot, process.env);
  const cmd = process.platform === "win32" ? "powershell.exe" : "sh";
  const args =
    process.platform === "win32" ? ["-NoProfile", "-Command", command] : ["-c", command];

  return await new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const child = spawn(cmd, args, {
      cwd: workspaceRoot,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTreeBestEffort(child.pid);
    }, Math.max(1000, timeoutMs));

    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = decodeBufferSafe(Buffer.concat(stdoutChunks));
      const stderr = decodeBufferSafe(Buffer.concat(stderrChunks));
      const exitCode = !timedOut && typeof status === "number" ? status : 1;
      resolve(finalizeVerifyRun({ command, stdout, stderr, exitCode, timedOut, logDir, venvPath }));
    };

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.once("error", (err) => {
      stderrChunks.push(Buffer.from(err.message, "utf8"));
      finish(1);
    });
    child.once("close", (code) => finish(code));
  });
}
