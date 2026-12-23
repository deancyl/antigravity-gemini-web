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
  EXCLUDED_DIRS,
  TEXT_CODE_EXTS,
  decodeBufferSafe,
  estimateTokens,
  isLikelyBinaryFile,
  isSensitiveFile,
  redactSecretLines,
  runGitSafe,
} from "./shared.js";

export interface HandoffBuildResult {
  handoffPath: string;
  conversationId: string;
  turnsIncluded: number;
  artifactsCount: number;
  bytes: number;
  truncated: boolean;
  artifactInlined?: string;
  estimatedTokens: number;
}

export interface GitDiffBuildResult {
  gitDiffPath: string;
  diffMode: TokenSaveGitDiffMode;
  changedFiles: string[];
  changedLines: number;
  skippedFiles: Array<{ path: string; reason: string }>;
  bytes: number;
  truncated: boolean;
  paths?: string[];
  estimatedTokens: number;
}

/**
 * mk1: 0-AGY-Token local handoff builder.
 * Reads ONLY compact `transcript.jsonl` (never `transcript_full.jsonl`), strips bulky tool outputs,
 * collects workspace artifacts & optional `git status/diff --stat`, and writes `HANDOFF.md`.
 */
export function buildTranscriptHandoff(options: {
  conversationId: string;
  maxTurns?: number;
  brainRoot?: string;
  repoRoot?: string;
  goalAnchor?: string;
  ruledOut?: string[];
  outDir: string;
}): HandoffBuildResult {
  const rawConvId = options.conversationId.trim();
  if (!rawConvId || rawConvId.includes("..") || /[\\/:*?"<>|]/.test(rawConvId)) {
    throw new BridgeError("INVALID_INPUT", `非法的 conversationId: ${options.conversationId}`);
  }
  const safeConvId = sanitizeSegment(rawConvId);
  const brainRoot = path.resolve(
    options.brainRoot || path.join(os.homedir(), ".gemini", "antigravity", "brain"),
  );
  const convDir = assertInsideBaseDir(brainRoot, path.join(brainRoot, safeConvId));
  const transcriptPath = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(transcriptPath) || !fs.statSync(transcriptPath).isFile()) {
    throw new BridgeError(
      "INVALID_INPUT",
      `未找到会话精简日志 transcript.jsonl: ${transcriptPath}`,
    );
  }

  // Bounded tail read (max 2MB) to avoid OOM on huge sessions
  const stat = fs.statSync(transcriptPath);
  const maxReadBytes = 2 * 1024 * 1024;
  let rawText = "";
  if (stat.size <= maxReadBytes) {
    rawText = readTextUtf8Sig(transcriptPath);
  } else {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(maxReadBytes);
      const readLen = fs.readSync(fd, buf, 0, maxReadBytes, stat.size - maxReadBytes);
      rawText = decodeBufferSafe(buf.subarray(0, readLen));
      const firstNl = rawText.indexOf("\n");
      if (firstNl >= 0) rawText = rawText.slice(firstNl + 1);
    } finally {
      fs.closeSync(fd);
    }
  }

  const maxTurns = Math.min(30, Math.max(2, options.maxTurns ?? 12));
  const exchanges: Array<{ role: "USER" | "ASSISTANT"; text: string; tools?: string[] }> = [];
  const touchedWorkspaceFiles: string[] = [];
  const seenWorkspaceFiles = new Set<string>();

  const recordWorkspacePath = (rawCandidate: string): void => {
    const cleaned = rawCandidate.trim().replace(/^["']+|["']+$/g, "").replace(/\\\\/g, "\\");
    if (!cleaned || cleaned.length > 320) return;
    if (isSensitiveFile(cleaned, true)) return;
    const key = cleaned.toLowerCase();
    if (seenWorkspaceFiles.has(key)) return;
    seenWorkspaceFiles.add(key);
    touchedWorkspaceFiles.push(cleaned);
  };

  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec.type === "USER_INPUT" && typeof rec.content === "string") {
      const reqMatch = rec.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      const clean = (reqMatch ? reqMatch[1] : rec.content).trim();
      if (clean) {
        exchanges.push({
          role: "USER",
          text: clean,
        });
      }
    } else if (rec.type === "PLANNER_RESPONSE") {
      const text = typeof rec.content === "string" ? rec.content.trim() : "";
      const rawCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      const toolCalls = rawCalls
        .map((t) => (t && typeof t === "object" && "name" in t ? String((t as { name: unknown }).name) : ""))
        .filter(Boolean);
      for (const tc of rawCalls) {
        if (!tc || typeof tc !== "object") continue;
        const name = String((tc as { name?: unknown }).name || "");
        const args = (tc as { args?: Record<string, unknown> }).args;
        if (!args || typeof args !== "object") continue;
        if (name === "write_file" || name === "edit_file") {
          const p = args.Path ?? args.path;
          if (typeof p === "string") recordWorkspacePath(p);
        } else if (name === "mcp_agy-fast_fast_apply_edits") {
          const cwdStr = typeof args.cwd === "string" ? args.cwd.replace(/^["']+|["']+$/g, "").replace(/\\\\/g, "\\") : "";
          const editsRaw = typeof args.edits === "string" ? args.edits : "";
          if (editsRaw) {
            try {
              const parsedEdits = JSON.parse(editsRaw) as Array<{ path?: string }>;
              if (Array.isArray(parsedEdits)) {
                for (const ed of parsedEdits) {
                  if (typeof ed?.path === "string") {
                    recordWorkspacePath(cwdStr ? path.join(cwdStr, ed.path) : ed.path);
                  }
                }
              }
            } catch {
              // ignore malformed edits json
            }
          }
        }
      }
      if (text) {
        exchanges.push({
          role: "ASSISTANT",
          text,
          ...(toolCalls.length > 0 ? { tools: toolCalls } : {}),
        });
      } else if (toolCalls.length > 0) {
        exchanges.push({
          role: "ASSISTANT",
          text: `[Tools invoked: ${toolCalls.join(", ")}]`,
          tools: toolCalls,
        });
      }
    }
  }

  let anyTruncated = false;
  const recentRaw = exchanges.slice(-maxTurns * 2);
  const recent = recentRaw.map((item, idx) => {
    const isLatestWindow = idx >= Math.max(0, recentRaw.length - 4);
    const limit =
      item.role === "USER"
        ? isLatestWindow
          ? 2000
          : 1000
        : isLatestWindow
          ? 2800
          : 1200;
    if (item.text.length > limit) {
      anyTruncated = true;
      return { ...item, text: `${item.text.slice(0, limit)}...(truncated)` };
    }
    return item;
  });

  // Collect markdown artifacts in conversation root
  const artifacts: Array<{ name: string; bytes: number; heading: string; mtimeMs: number; absPath: string }> = [];
  if (fs.existsSync(convDir)) {
    for (const entry of fs.readdirSync(convDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      if (entry.name.toLowerCase() === "handoff.md") continue;
      const fp = path.join(convDir, entry.name);
      try {
        const st = fs.statSync(fp);
        const head = readTextUtf8Sig(fp).split(/\r?\n/).find((l) => l.trim().startsWith("#")) || "";
        artifacts.push({
          name: entry.name,
          bytes: st.size,
          heading: head.trim().slice(0, 120),
          mtimeMs: st.mtimeMs,
          absPath: fp,
        });
      } catch {
        // ignore unreadable artifact
      }
    }
  }

  // Pick 1 primary artifact to inline summary (prefer walkthrough.md, else latest modified .md)
  let artifactInlined: string | undefined;
  let inlinedArtifactExcerpt = "";
  if (artifacts.length > 0) {
    const preferred =
      artifacts.find((a) => a.name.toLowerCase() === "walkthrough.md") ??
      [...artifacts].sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (preferred) {
      try {
        const rawArt = readTextUtf8Sig(preferred.absPath).trim();
        if (rawArt) {
          const maxArtChars = 3200;
          if (rawArt.length > maxArtChars) {
            inlinedArtifactExcerpt = `${rawArt.slice(0, maxArtChars)}\n\n... [artifact summary truncated at ${maxArtChars} chars] ...`;
          } else {
            inlinedArtifactExcerpt = rawArt;
          }
          artifactInlined = preferred.name;
        }
      } catch {
        // ignore
      }
    }
  }

  const md: string[] = [
    "# Antigravity Session Handoff Package (mk1)",
    "",
    `- Source Conversation ID: \`${safeConvId}\``,
    `- Generated At: ${new Date().toISOString()}`,
    `- Recent Events Included: ${recent.length} (from compact \`transcript.jsonl\`, excluding raw tool dumps)`,
    "",
  ];

  if (options.goalAnchor && options.goalAnchor.trim()) {
    md.push("## Immutable Goal Anchor (Do Not Drift)");
    md.push(options.goalAnchor.trim());
    md.push("");
  }

  if (options.ruledOut && options.ruledOut.length > 0) {
    md.push("## Ruled-Out Hypotheses (Do Not Repeat)");
    for (const item of options.ruledOut.map((s) => s.trim()).filter(Boolean)) {
      md.push(`- ${item}`);
    }
    md.push("");
  }

  if (artifacts.length > 0) {
    md.push("## Conversation Artifacts");
    for (const a of artifacts) {
      md.push(`- \`${a.name}\` (${a.bytes} bytes)${a.heading ? ` — ${a.heading}` : ""}`);
    }
    md.push("");
  }

  if (artifactInlined && inlinedArtifactExcerpt) {
    md.push(`## Latest Core Artifact Summary (\`${artifactInlined}\`)`);
    md.push(inlinedArtifactExcerpt);
    md.push("");
  }

  if (touchedWorkspaceFiles.length > 0) {
    const recentFiles = touchedWorkspaceFiles.slice(-20);
    md.push("## Recent Workspace Files");
    for (const fp of recentFiles) {
      md.push(`- \`${fp}\``);
    }
    md.push("");
  }

  if (options.repoRoot && fs.existsSync(options.repoRoot)) {
    const repoAbs = path.resolve(options.repoRoot);
    const st = runGitSafe(repoAbs, ["status", "--short"]);
    const df = runGitSafe(repoAbs, ["diff", "--stat"]);
    if (st.ok || df.ok) {
      md.push("## Workspace Git Snapshot");
      if (st.ok && st.stdout.trim()) {
        md.push("### git status --short");
        md.push("```text");
        md.push(st.stdout.trim().slice(0, 4000));
        md.push("```");
      }
      if (df.ok && df.stdout.trim()) {
        md.push("### git diff --stat");
        md.push("```text");
        md.push(df.stdout.trim().slice(0, 4000));
        md.push("```");
      }
      md.push("");
    }
  }

  md.push("## Recent Conversation Timeline");
  for (let i = 0; i < recent.length; i++) {
    const item = recent[i];
    md.push(`### ${i + 1}. ${item.role}`);
    md.push(item.text);
    md.push("");
  }

  const content = md.join("\n");
  ensureDir(options.outDir);
  const handoffPath = path.join(options.outDir, "HANDOFF.md");
  writeTextAtomic(handoffPath, content);

  return {
    handoffPath,
    conversationId: safeConvId,
    turnsIncluded: recent.length,
    artifactsCount: artifacts.length,
    bytes: Buffer.byteLength(content, "utf8"),
    truncated: anyTruncated,
    ...(artifactInlined ? { artifactInlined } : {}),
    estimatedTokens: estimateTokens(content),
  };
}

/**
 * mk2: 0-AGY-Token local git diff extractor with automatic secret-file scrubbing.
 * Enables cross-quota Code Review (Antigravity writes -> Gemini Web 4 Neon reviews).
 */
export function buildGitDiffBundle(options: {
  repoRoot: string;
  diffMode?: TokenSaveGitDiffMode;
  outDir: string;
  maxKb?: number;
  pathspecs?: string[];
}): GitDiffBuildResult {
  const repoAbs = path.resolve(options.repoRoot);
  if (!fs.existsSync(repoAbs) || !fs.statSync(repoAbs).isDirectory()) {
    throw new BridgeError("INVALID_INPUT", `git_diff_repo 目录不存在: ${repoAbs}`);
  }
  const cleanPaths = (options.pathspecs ?? [])
    .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter((p) => p.length > 0 && !p.startsWith("-") && !p.split("/").includes(".."));
  const pathspecArgs = cleanPaths.length > 0 ? ["--", ...cleanPaths] : [];

  const diffMode: TokenSaveGitDiffMode = options.diffMode ?? "all";
  let diffRes: { ok: boolean; stdout: string; stderr: string };
  if (diffMode === "staged") {
    diffRes = runGitSafe(repoAbs, ["diff", "--cached", ...pathspecArgs]);
  } else if (diffMode === "unstaged") {
    diffRes = runGitSafe(repoAbs, ["diff", ...pathspecArgs]);
  } else if (diffMode === "head") {
    diffRes = runGitSafe(repoAbs, ["diff", "HEAD~1..HEAD", ...pathspecArgs]);
  } else {
    diffRes = runGitSafe(repoAbs, ["diff", "HEAD", ...pathspecArgs]);
    if (!diffRes.ok) {
      diffRes = runGitSafe(repoAbs, ["diff", ...pathspecArgs]);
    }
  }

  if (!diffRes.ok) {
    throw new BridgeError(
      "INVALID_INPUT",
      `提取 git diff 失败（请确认 ${repoAbs} 为有效 Git 仓库）: ${diffRes.stderr.slice(0, 240)}`,
    );
  }

  const statusRes = runGitSafe(repoAbs, ["status", "--short", ...pathspecArgs]);
  const rawDiff = diffRes.stdout;
  const sections = rawDiff.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0);
  const keptSections: string[] = [];
  const changedFiles: string[] = [];
  const skippedFiles: Array<{ path: string; reason: string }> = [];

  let changedLines = 0;
  let redactedSecretCount = 0;
  for (const sec of sections) {
    const headerMatch = sec.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    const relPath = headerMatch ? headerMatch[2].trim() : "unknown";
    const sensitiveReason = isSensitiveFile(relPath, true);
    if (sensitiveReason) {
      skippedFiles.push({ path: relPath, reason: sensitiveReason });
      continue;
    }
    changedFiles.push(relPath);
    for (const line of sec.split(/\r?\n/)) {
      if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
        changedLines += 1;
      }
    }
    const scrubbed = redactSecretLines(sec);
    redactedSecretCount += scrubbed.redactedCount;
    keptSections.push(scrubbed.text);
  }

  // Include untracked text source files in "all" / "unstaged" modes so newly created files are not missed in review
  if (diffMode === "all" || diffMode === "unstaged") {
    const untrackedRes = runGitSafe(repoAbs, ["ls-files", "--others", "--exclude-standard", ...pathspecArgs]);
    if (untrackedRes.ok && untrackedRes.stdout.trim()) {
      const untrackedList = untrackedRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/\\/g, "/"))
        .filter(Boolean);
      for (const relPath of untrackedList) {
        if (changedFiles.includes(relPath)) continue;
        const segments = relPath.split("/");
        if (segments.some((seg) => EXCLUDED_DIRS.has(seg))) continue;
        const sensitiveReason = isSensitiveFile(relPath, true);
        if (sensitiveReason) {
          skippedFiles.push({ path: relPath, reason: sensitiveReason });
          continue;
        }
        const absPath = path.resolve(repoAbs, relPath);
        if (!fs.existsSync(absPath)) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(absPath);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size === 0 || st.size > 128 * 1024) continue;
        const ext = path.extname(relPath).toLowerCase();
        if (!TEXT_CODE_EXTS.has(ext) || isLikelyBinaryFile(absPath)) continue;
        let text = "";
        try {
          text = readTextUtf8Sig(absPath);
        } catch {
          continue;
        }
        const scrubbed = redactSecretLines(text);
        redactedSecretCount += scrubbed.redactedCount;
        const fileLines = scrubbed.text.split(/\r?\n/);
        changedFiles.push(relPath);
        changedLines += fileLines.length;
        const syntheticDiff = [
          `diff --git a/${relPath} b/${relPath}`,
          `new file mode 100644`,
          `--- /dev/null`,
          `+++ b/${relPath}`,
          `@@ -0,0 +1,${fileLines.length} @@`,
          ...fileLines.map((l) => `+${l}`),
        ].join("\n");
        keptSections.push(syntheticDiff);
      }
    }
  }

  const maxBytes = Math.min(1024, Math.max(16, options.maxKb ?? 256)) * 1024;
  const headerLines = [
    `# Git Diff Cross-Review Bundle (mk2)`,
    `# Repo: ${repoAbs}`,
    `# Mode: ${diffMode}`,
    ...(cleanPaths.length > 0 ? [`# Scoped Paths: ${cleanPaths.join(", ")}`] : []),
    `# Changed Files (${changedFiles.length}): ${changedFiles.join(", ") || "(none)"}`,
    ...(skippedFiles.length > 0
      ? [`# Auto-Redacted Sensitive Files (${skippedFiles.length}): ${skippedFiles.map((s) => s.path).join(", ")}`]
      : []),
    ...(redactedSecretCount > 0
      ? [`# Auto-Redacted Inline Secrets (${redactedSecretCount}): replaced with [REDACTED_SECRET] / [REDACTED_PRIVATE_KEY]`]
      : []),
    "",
    "## git status --short",
    statusRes.ok ? statusRes.stdout.trim() || "(clean)" : "(unavailable)",
    "",
    "## Unified Diff",
    "",
  ];
  let combined = headerLines.join("\n") + keptSections.join("\n");
  let truncated = false;
  if (Buffer.byteLength(combined, "utf8") > maxBytes) {
    combined =
      combined.slice(0, Math.floor(maxBytes * 0.9)) +
      `\n\n... [git-diff.patch truncated at ${Math.round(maxBytes / 1024)}KB limit] ...\n`;
    truncated = true;
  }

  ensureDir(options.outDir);
  const gitDiffPath = path.join(options.outDir, "git-diff.patch");
  writeTextAtomic(gitDiffPath, combined);

  return {
    gitDiffPath,
    diffMode,
    changedFiles,
    changedLines,
    skippedFiles,
    bytes: Buffer.byteLength(combined, "utf8"),
    truncated,
    ...(cleanPaths.length > 0 ? { paths: cleanPaths } : {}),
    estimatedTokens: estimateTokens(combined),
  };
}
