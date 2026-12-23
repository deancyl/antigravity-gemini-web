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
  TEXT_CODE_EXTS,
  findSubdirBasenameMatches,
  isSensitiveFile,
  validateRelativeStagePath,
} from "./shared.js";
import {
  auditStagedFiles,
  runVerifyCommand,
  runVerifyCommandAsync,
} from "./verify-audit.js";

export interface PatchHunk {
  search: string;
  replace: string;
}

export function parseSearchReplaceHunks(body: string): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  const regex = /<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    hunks.push({ search: match[1], replace: match[2] });
  }
  return hunks;
}

/**
 * Parse standard unified diff hunks (@@ -l,c +l,c @@) into content-based SEARCH/REPLACE hunks.
 * Deliberately ignores LLM-estimated line numbers so downstream applyPatchHunksToContent
 * enforces strict globally-unique content matching.
 */
export function parseUnifiedDiffHunks(body: string): PatchHunk[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const hunks: PatchHunk[] = [];
  let inHunk = false;
  let searchLines: string[] = [];
  let replaceLines: string[] = [];

  const flush = (): void => {
    if (!inHunk) return;
    const search = searchLines.join("\n");
    const replace = replaceLines.join("\n");
    if (search.trim().length > 0 && search !== replace) {
      hunks.push({ search, replace });
    }
    searchLines = [];
    replaceLines = [];
  };

  for (const line of lines) {
    if (/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/.test(line)) {
      flush();
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      flush();
      inHunk = false;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }
    if (line.startsWith(" ")) {
      const content = line.slice(1);
      searchLines.push(content);
      replaceLines.push(content);
    } else if (line.startsWith("-")) {
      searchLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      replaceLines.push(line.slice(1));
    } else if (line === "") {
      // Tolerate blank context lines where trailing space was stripped by markdown/clipboard
      searchLines.push("");
      replaceLines.push("");
    }
  }
  flush();
  return hunks;
}

const STANDALONE_LANG_LABEL_RE =
  /^(?:python|py|typescript|ts|tsx|javascript|js|jsx|mjs|cjs|json|yaml|yml|toml|bash|sh|shell|powershell|ps1|sql|html|css|scss|go|rust|rs|java|kotlin|kt|cpp|c\+\+|c|csharp|cs|ruby|rb|php|lua|gdscript|gd|diff|patch|text|plaintext|markdown|md)$/i;

function extractCandidatePathFromHeaderLine(line: string): { relativePath: string; language?: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;

  // Bare patch:<relpath>, File: <relpath>, or stripped-fence "<lang> patch:<relpath>"
  const explicitMatch = trimmed.match(
    /^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)?(?:\*\*)?(?:([a-zA-Z0-9+#-]+)\s+)?(?:patch|file|path)\s*[:=]\s*`?["']?([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,10})`?["']?(?:\*\*)?(?:\s*\([^)]*\))?$/i,
  );
  let rawPath: string | undefined;
  let detectedLang: string | undefined;
  if (explicitMatch) {
    const langPrefix = explicitMatch[1];
    if (!langPrefix || STANDALONE_LANG_LABEL_RE.test(langPrefix)) {
      rawPath = explicitMatch[2];
      if (langPrefix) detectedLang = langPrefix.toLowerCase();
    }
  }
  if (!rawPath) {
    // Heading / numbered / bold / backticked file path line (e.g. "1. src/remote_worker.py", "### `src/app.ts`")
    const headerMatch = trimmed.match(
      /^(?:[-*•]\s+|\d+[.)]\s+|#{1,6}\s+)?(?:\*\*)?`?([a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,10})`?(?:\*\*)?(?:\s*[:：]|\s*\([^)]*\))?$/,
    );
    rawPath = headerMatch?.[1];
  }
  if (!rawPath) return null;
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const ext = path.posix.extname(cleaned).toLowerCase();
  if (!TEXT_CODE_EXTS.has(ext) && !cleaned.includes("/")) return null;
  try {
    return {
      relativePath: validateRelativeStagePath(cleaned),
      ...(detectedLang ? { language: detectedLang } : {}),
    };
  } catch {
    return null;
  }
}

export function extractFencedPatchBlocks(
  markdown: string,
): Array<{ relativePath: string; language?: string; hunks: PatchHunk[]; rawBody: string; error?: string }> {
  const results: Array<{
    relativePath: string;
    language?: string;
    hunks: PatchHunk[];
    rawBody: string;
    error?: string;
  }> = [];
  const lines = markdown.split(/\r?\n/);
  const fencedLineMask = new Uint8Array(lines.length);
  const fencedPathsLower = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].match(/^(`{3,}|~{3,})\s*([^\r\n]*)$/);
    if (!openMatch) {
      i += 1;
      continue;
    }
    const openIdx = i;
    const fence = openMatch[1];
    const info = openMatch[2].trim();
    const patchMatch = info.match(/(?:^|\s)patch\s*[:=]\s*["']?([^\s"']+)["']?/i);
    const langMatch = info.match(/^([a-zA-Z0-9_+-]+)/);
    const language = langMatch && !/^patch$/i.test(langMatch[1]) ? langMatch[1] : undefined;

    const bodyLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < lines.length) {
      if (new RegExp(`^${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) {
        closed = true;
        i += 1;
        break;
      }
      bodyLines.push(lines[i]);
      i += 1;
    }
    for (let k = openIdx; k < i && k < lines.length; k += 1) {
      fencedLineMask[k] = 1;
    }

    if (patchMatch && patchMatch[1]) {
      const rawRel = patchMatch[1];
      const rawBody = bodyLines.join("\n");
      if (!closed) {
        results.push({
          relativePath: rawRel,
          language,
          hunks: [],
          rawBody,
          error: `补丁代码块未闭合，可能发生截断: ${rawRel}`,
        });
        continue;
      }
      let hunks = parseSearchReplaceHunks(rawBody);
      if (hunks.length === 0) {
        hunks = parseUnifiedDiffHunks(rawBody);
      }
      if (hunks.length === 0) {
        results.push({
          relativePath: rawRel,
          language,
          hunks: [],
          rawBody,
          error: `补丁块缺少合法的 <<<<<<< SEARCH / ======= / >>>>>>> REPLACE 或 Unified Diff (@@) 结构: ${rawRel}`,
        });
        continue;
      }
      fencedPathsLower.add(rawRel.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase());
      results.push({ relativePath: rawRel, language, hunks, rawBody });
    }
  }

  // Fallback recovery for dom_fallback outputs where triple-backtick fences were stripped,
  // e.g. "1. src/remote_worker.py\nPython\n<<<<<<< SEARCH\n...\n=======\n...\n>>>>>>> REPLACE"
  const unfencedByPath = new Map<
    string,
    { relativePath: string; language?: string; hunks: PatchHunk[]; rawChunks: string[] }
  >();
  let activeUnfencedPath: string | null = null;
  let activeUnfencedLang: string | undefined;
  let lineIdx = 0;
  while (lineIdx < lines.length) {
    if (fencedLineMask[lineIdx]) {
      activeUnfencedPath = null;
      activeUnfencedLang = undefined;
      lineIdx += 1;
      continue;
    }
    if (!/^<<<<<<<\s*SEARCH\s*$/.test(lines[lineIdx].trim())) {
      const trimmedLine = lines[lineIdx].trim();
      if (trimmedLine) {
        const maybeHeader = extractCandidatePathFromHeaderLine(trimmedLine);
        if (maybeHeader) {
          activeUnfencedPath = maybeHeader.relativePath;
          activeUnfencedLang = maybeHeader.language;
        } else if (STANDALONE_LANG_LABEL_RE.test(trimmedLine)) {
          if (activeUnfencedPath) activeUnfencedLang = trimmedLine.toLowerCase();
        } else {
          // Clear active unfenced target on any ordinary prose or heading line to prevent crosstalk
          activeUnfencedPath = null;
          activeUnfencedLang = undefined;
        }
      }
      lineIdx += 1;
      continue;
    }

    const searchStart = lineIdx;
    let sepIdx = -1;
    let endIdx = -1;
    for (let j = searchStart + 1; j < lines.length; j += 1) {
      if (fencedLineMask[j]) break;
      const t = lines[j].trim();
      if (sepIdx === -1 && /^=======\s*$/.test(t)) {
        sepIdx = j;
        continue;
      }
      if (sepIdx !== -1 && /^>>>>>>>\s*REPLACE\s*$/.test(t)) {
        endIdx = j;
        break;
      }
      if (/^<<<<<<<\s*SEARCH\s*$/.test(t)) break;
    }

    if (sepIdx === -1 || endIdx === -1) {
      lineIdx += 1;
      continue;
    }

    // Resolve file header strictly within 6 lines above SEARCH (allowing optional language label & <=2 blank lines)
    let resolvedPath = activeUnfencedPath;
    let resolvedLang = activeUnfencedLang;
    let blankSeen = 0;
    for (let back = searchStart - 1; back >= Math.max(0, searchStart - 6); back -= 1) {
      if (fencedLineMask[back]) break;
      const t = lines[back].trim();
      if (!t) {
        blankSeen += 1;
        if (blankSeen > 2) break;
        continue;
      }
      if (/^>>>>>>>\s*REPLACE\s*$/.test(t)) break;
      if (STANDALONE_LANG_LABEL_RE.test(t)) {
        if (!resolvedLang) resolvedLang = t.toLowerCase();
        continue;
      }
      const hdr = extractCandidatePathFromHeaderLine(t);
      if (hdr) {
        resolvedPath = hdr.relativePath;
        if (!resolvedLang && hdr.language) resolvedLang = hdr.language;
        break;
      }
      break;
    }

    const searchBody = lines.slice(searchStart + 1, sepIdx).join("\n");
    const replaceBody = lines.slice(sepIdx + 1, endIdx).join("\n");
    if (resolvedPath && searchBody.trim().length > 0 && !fencedPathsLower.has(resolvedPath.toLowerCase())) {
      const key = resolvedPath.toLowerCase();
      const rawChunk = lines.slice(searchStart, endIdx + 1).join("\n");
      const existing = unfencedByPath.get(key);
      if (existing) {
        existing.hunks.push({ search: searchBody, replace: replaceBody });
        existing.rawChunks.push(rawChunk);
      } else {
        unfencedByPath.set(key, {
          relativePath: resolvedPath,
          language: resolvedLang,
          hunks: [{ search: searchBody, replace: replaceBody }],
          rawChunks: [rawChunk],
        });
      }
      activeUnfencedPath = resolvedPath;
      activeUnfencedLang = resolvedLang;
    }
    lineIdx = endIdx + 1;
  }

  for (const item of unfencedByPath.values()) {
    results.push({
      relativePath: item.relativePath,
      ...(item.language ? { language: item.language } : {}),
      hunks: item.hunks,
      rawBody: item.rawChunks.join("\n\n"),
    });
  }

  return results;
}

const BOILERPLATE_LINE_RE = /^[\s{}\[\]();,:/*#'"`-]+$|^(?:try|catch|finally|else|do|return|break|continue|pass)\s*[{(:;]?$/i;

export function findClosestPatchHint(
  currentContent: string,
  searchBlock: string,
  maxFileChars = 1_048_576,
): string {
  if (!currentContent || !searchBlock || currentContent.length > maxFileChars || searchBlock.length > 16_384) {
    return "";
  }
  const fileLines = currentContent.split("\n");
  const targetLines = searchBlock.split("\n");
  const win = targetLines.length;
  if (fileLines.length === 0 || win === 0) return "";

  const normTarget = targetLines.map((l) => l.trim()).filter(Boolean);
  if (normTarget.length === 0) return "";

  // Pick up to 3 high-entropy anchor lines (longest non-boilerplate lines)
  const anchors = [...normTarget]
    .filter((l) => l.length >= 8 && !BOILERPLATE_LINE_RE.test(l))
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);

  const maxStart = Math.max(0, fileLines.length - win);
  const candidateSet = new Set<number>();
  if (anchors.length > 0) {
    for (let i = 0; i < fileLines.length; i += 1) {
      const trimmed = fileLines[i].trim();
      if (!trimmed) continue;
      for (const anchor of anchors) {
        const probe = anchor.slice(0, Math.min(32, anchor.length));
        if (trimmed.includes(probe) || (trimmed.length >= 12 && anchor.includes(trimmed.slice(0, 24)))) {
          const start = Math.max(0, Math.min(maxStart, i - Math.floor(win / 2)));
          for (let offset = -2; offset <= 2; offset += 1) {
            const s = start + offset;
            if (s >= 0 && s <= maxStart) candidateSet.add(s);
          }
          break;
        }
      }
      if (candidateSet.size >= 400) break;
    }
  }
  if (candidateSet.size === 0) {
    const step = maxStart <= 400 ? 1 : Math.max(1, Math.floor(maxStart / 400));
    for (let s = 0; s <= maxStart; s += step) {
      candidateSet.add(s);
    }
  }

  const targetCounts = new Map<string, number>();
  for (const t of normTarget) {
    targetCounts.set(t, (targetCounts.get(t) ?? 0) + 1);
  }

  let bestScore = 0;
  let bestStart = 0;
  for (const start of candidateSet) {
    const slice = fileLines.slice(start, start + win);
    const seen = new Map<string, number>();
    let matched = 0;
    for (const raw of slice) {
      const t = raw.trim();
      if (!t) continue;
      const limit = targetCounts.get(t) ?? 0;
      const cur = seen.get(t) ?? 0;
      if (cur < limit) {
        matched += 1;
        seen.set(t, cur + 1);
      } else if (t.length >= 12) {
        // Partial prefix/substring credit for slightly drifted lines
        for (const key of targetCounts.keys()) {
          if (key.length >= 12 && (t.includes(key.slice(0, 18)) || key.includes(t.slice(0, 18)))) {
            matched += 0.5;
            break;
          }
        }
      }
    }
    const score = matched / normTarget.length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }

  if (bestScore < 0.4) return "";
  const endLine = Math.min(fileLines.length, bestStart + win);
  const previewLines = fileLines
    .slice(bestStart, Math.min(endLine, bestStart + 6))
    .map((l, idx) => `L${bestStart + 1 + idx}: ${l.slice(0, 110)}`);
  let preview = previewLines.join("\n");
  if (preview.length > 420) preview = `${preview.slice(0, 417)}...`;
  const pct = Math.min(99, Math.round(bestScore * 100));
  return `\n最接近候选区段 L${bestStart + 1}-L${endLine} (~${pct}% 相似):\n${preview}`;
}

export function applyPatchHunksToContent(
  originalContent: string,
  hunks: PatchHunk[],
  relPath: string,
): string {
  const eol = originalContent.includes("\r\n") ? "\r\n" : "\n";
  let current = originalContent.replace(/\r\n/g, "\n");
  for (let idx = 0; idx < hunks.length; idx += 1) {
    const search = hunks[idx].search.replace(/\r\n/g, "\n");
    const replace = hunks[idx].replace.replace(/\r\n/g, "\n");
    if (!search) {
      throw new BridgeError("INVALID_INPUT", `补丁 ${relPath} 第 ${idx + 1} 块 SEARCH 为空`);
    }
    const firstIdx = current.indexOf(search);
    if (firstIdx !== -1) {
      const secondIdx = current.indexOf(search, firstIdx + 1);
      if (secondIdx !== -1) {
        throw new BridgeError(
          "INVALID_INPUT",
          `补丁 ${relPath} 第 ${idx + 1} 块在目标文件中匹配到多处（存在歧义），已拒绝静默替换`,
        );
      }
      current = current.slice(0, firstIdx) + replace + current.slice(firstIdx + search.length);
      continue;
    }

    // Level 2 fallback: trailing-whitespace-tolerant line sequence matching (must still be globally unique)
    const curLines = current.split("\n");
    const searchLines = search.split("\n");
    const normSearch = searchLines.map((l) => l.trimEnd());
    const matchedStarts: number[] = [];
    for (let s = 0; s <= curLines.length - normSearch.length; s += 1) {
      let ok = true;
      for (let k = 0; k < normSearch.length; k += 1) {
        if (curLines[s + k].trimEnd() !== normSearch[k]) {
          ok = false;
          break;
        }
      }
      if (ok) matchedStarts.push(s);
    }

    if (matchedStarts.length === 0) {
      const hint = findClosestPatchHint(current, search);
      throw new BridgeError(
        "INVALID_INPUT",
        `补丁 ${relPath} 第 ${idx + 1} 块未在目标文件中找到精确匹配（SEARCH 首行: "${search.split("\n")[0].slice(0, 60)}"）${hint}`,
      );
    }
    if (matchedStarts.length > 1) {
      throw new BridgeError(
        "INVALID_INPUT",
        `补丁 ${relPath} 第 ${idx + 1} 块在容错匹配下命中 ${matchedStarts.length} 处（存在歧义），已拒绝静默替换`,
      );
    }
    const startLine = matchedStarts[0];
    const replaceLines = replace.split("\n");
    curLines.splice(startLine, normSearch.length, ...replaceLines);
    current = curLines.join("\n");
  }
  return eol === "\r\n" ? current.replace(/\n/g, "\r\n") : current;
}

export function extractFencedFileBlocks(
  markdown: string,
): Array<{ relativePath: string; language?: string; content: string; error?: string }> {
  const results: Array<{ relativePath: string; language?: string; content: string; error?: string }> = [];
  const lines = markdown.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].match(/^(`{3,}|~{3,})\s*([^\r\n]*)$/);
    if (!openMatch) {
      i += 1;
      continue;
    }
    const fence = openMatch[1];
    const info = openMatch[2].trim();
    const fileMatch = info.match(/(?:^|\s)(?:file|path)\s*[:=]\s*["']?([^\s"']+)["']?/i);
    const langMatch = info.match(/^([a-zA-Z0-9_+-]+)/);
    const language = langMatch && !/^(file|path)$/i.test(langMatch[1]) ? langMatch[1] : undefined;

    const bodyLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < lines.length) {
      if (new RegExp(`^${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) {
        closed = true;
        i += 1;
        break;
      }
      bodyLines.push(lines[i]);
      i += 1;
    }

    if (fileMatch && fileMatch[1]) {
      const rawRel = fileMatch[1];
      if (!closed) {
        results.push({
          relativePath: rawRel,
          language,
          content: bodyLines.join("\n"),
          error: `代码块未闭合，可能发生截断: ${rawRel}`,
        });
        continue;
      }
      results.push({
        relativePath: rawRel,
        language,
        content: bodyLines.join("\n") + "\n",
      });
    }
  }
  return results;
}

type LineDiffOp = { type: "equal" | "delete" | "insert"; line: string };

function computeMyersDiffOps(
  oldLines: string[],
  newLines: string[],
  maxEditDist = 1200,
): LineDiffOp[] | null {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return newLines.map((line) => ({ type: "insert", line }));
  if (m === 0) return oldLines.map((line) => ({ type: "delete", line }));
  if (n + m > 12_000) return null;
  const maxD = Math.min(n + m, maxEditDist);
  const offset = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      const kIdx = offset + k;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1])) {
        x = v[kIdx + 1];
      } else {
        x = v[kIdx - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldLines[x] === newLines[y]) {
        x += 1;
        y += 1;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        const revOps: LineDiffOp[] = [];
        let curX = n;
        let curY = m;
        for (let step = d; step > 0; step -= 1) {
          const prevV = trace[step];
          const curK = curX - curY;
          const curKIdx = step + curK;
          let prevK: number;
          if (curK === -step || (curK !== step && prevV[curKIdx - 1] < prevV[curKIdx + 1])) {
            prevK = curK + 1;
          } else {
            prevK = curK - 1;
          }
          const prevX = prevV[step + prevK];
          const prevY = prevX - prevK;
          while (curX > prevX && curY > prevY) {
            curX -= 1;
            curY -= 1;
            revOps.push({ type: "equal", line: oldLines[curX] });
          }
          if (curX === prevX) {
            curY -= 1;
            revOps.push({ type: "insert", line: newLines[curY] });
          } else {
            curX -= 1;
            revOps.push({ type: "delete", line: oldLines[curX] });
          }
        }
        while (curX > 0 && curY > 0) {
          curX -= 1;
          curY -= 1;
          revOps.push({ type: "equal", line: oldLines[curX] });
        }
        revOps.reverse();
        return revOps;
      }
    }
  }
  return null;
}

export function computeSimpleLineDelta(
  oldText: string | null,
  newText: string,
  relPath: string,
): { action: "create" | "modify" | "unchanged"; addedLines: number; removedLines: number; patch: string } {
  const newLines = newText.split(/\r?\n/);
  if (oldText === null) {
    const patchLines = [
      `--- /dev/null`,
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${newLines.length} @@`,
      ...newLines.slice(0, 120).map((l) => `+${l}`),
      ...(newLines.length > 120 ? [`+... (${newLines.length - 120} more lines)`] : []),
    ];
    return {
      action: "create",
      addedLines: newLines.length,
      removedLines: 0,
      patch: patchLines.join("\n"),
    };
  }

  if (oldText === newText) {
    return { action: "unchanged", addedLines: 0, removedLines: 0, patch: "" };
  }

  const oldLines = oldText.split(/\r?\n/);
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldMid = oldLines.slice(start, oldEnd + 1);
  const newMid = newLines.slice(start, newEnd + 1);
  const myersOps = computeMyersDiffOps(oldMid, newMid);

  if (!myersOps) {
    // Safe O(N) fallback for very large / heavily rewritten files
    const ctxBefore = oldLines.slice(Math.max(0, start - 2), start).map((l) => ` ${l}`);
    const ctxAfter = oldLines.slice(oldEnd + 1, Math.min(oldLines.length, oldEnd + 3)).map((l) => ` ${l}`);
    const patchLines = [
      `--- a/${relPath}`,
      `+++ b/${relPath}`,
      `@@ -${start + 1},${oldMid.length} +${start + 1},${newMid.length} @@`,
      ...ctxBefore,
      ...oldMid.slice(0, 80).map((l) => `-${l}`),
      ...(oldMid.length > 80 ? [`-... (${oldMid.length - 80} more removed lines)`] : []),
      ...newMid.slice(0, 80).map((l) => `+${l}`),
      ...(newMid.length > 80 ? [`+... (${newMid.length - 80} more added lines)`] : []),
      ...ctxAfter,
    ];
    return {
      action: "modify",
      addedLines: newMid.length,
      removedLines: oldMid.length,
      patch: patchLines.join("\n"),
    };
  }

  const contextLines = 3;
  const leadStart = Math.max(0, start - contextLines);
  const tailEnd = Math.min(oldLines.length, oldEnd + 1 + contextLines);
  const combinedOps: LineDiffOp[] = [
    ...oldLines.slice(leadStart, start).map((line): LineDiffOp => ({ type: "equal", line })),
    ...myersOps,
    ...oldLines.slice(oldEnd + 1, tailEnd).map((line): LineDiffOp => ({ type: "equal", line })),
  ];

  let addedLines = 0;
  let removedLines = 0;
  const changeIndices: number[] = [];
  for (let idx = 0; idx < combinedOps.length; idx += 1) {
    const op = combinedOps[idx];
    if (op.type === "insert") {
      addedLines += 1;
      changeIndices.push(idx);
    } else if (op.type === "delete") {
      removedLines += 1;
      changeIndices.push(idx);
    }
  }

  // Precompute 1-based (oldLine, newLine) cursor before each op
  const oldPosBefore = new Int32Array(combinedOps.length + 1);
  const newPosBefore = new Int32Array(combinedOps.length + 1);
  let curOld = leadStart + 1;
  let curNew = leadStart + 1;
  for (let idx = 0; idx < combinedOps.length; idx += 1) {
    oldPosBefore[idx] = curOld;
    newPosBefore[idx] = curNew;
    const t = combinedOps[idx].type;
    if (t === "equal" || t === "delete") curOld += 1;
    if (t === "equal" || t === "insert") curNew += 1;
  }
  oldPosBefore[combinedOps.length] = curOld;
  newPosBefore[combinedOps.length] = curNew;

  // Merge nearby change spans into standard multi-hunk unified diff ranges
  const hunkRanges: Array<{ start: number; end: number }> = [];
  for (const chIdx of changeIndices) {
    const hStart = Math.max(0, chIdx - contextLines);
    const hEnd = Math.min(combinedOps.length - 1, chIdx + contextLines);
    const prev = hunkRanges[hunkRanges.length - 1];
    if (prev && hStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, hEnd);
    } else {
      hunkRanges.push({ start: hStart, end: hEnd });
    }
  }

  if (hunkRanges.length === 0) {
    return {
      action: "modify",
      addedLines: 0,
      removedLines: 0,
      patch: "",
    };
  }

  const patchLines: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  const maxBodyLines = 240;
  let emittedBodyLines = 0;
  let truncated = false;

  for (const hr of hunkRanges) {
    if (emittedBodyLines >= maxBodyLines) {
      truncated = true;
      break;
    }
    const oldStart = oldPosBefore[hr.start];
    const newStart = newPosBefore[hr.start];
    const oldCount = oldPosBefore[hr.end + 1] - oldStart;
    const newCount = newPosBefore[hr.end + 1] - newStart;
    patchLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let idx = hr.start; idx <= hr.end; idx += 1) {
      if (emittedBodyLines >= maxBodyLines) {
        truncated = true;
        break;
      }
      const op = combinedOps[idx];
      const prefix = op.type === "insert" ? "+" : op.type === "delete" ? "-" : " ";
      patchLines.push(`${prefix}${op.line}`);
      emittedBodyLines += 1;
    }
  }
  if (truncated) {
    patchLines.push(`... (diff output truncated at ${maxBodyLines} lines; exact delta: +${addedLines} / -${removedLines})`);
  }

  return {
    action: "modify",
    addedLines,
    removedLines,
    patch: patchLines.join("\n"),
  };
}

interface BackupManifest {
  taskId: string;
  workspaceRoot: string;
  createdAt: string;
  entries: Array<{
    relativePath: string;
    targetPath: string;
    existedBefore: boolean;
    backupPath?: string;
    postApplySha256?: string;
  }>;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256FileIfExists(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  return sha256Buffer(fs.readFileSync(filePath));
}

function restoreFromBackup(
  backupDir: string,
  options?: { force?: boolean },
): {
  restored: number;
  skippedConflicts: Array<{ relativePath: string; reason: string; backupPath?: string }>;
} {
  const manifestPath = path.join(backupDir, "backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new BridgeError("INVALID_INPUT", `未找到备份清单，无法回滚: ${manifestPath}`);
  }
  const manifest = JSON.parse(readTextUtf8Sig(manifestPath)) as BackupManifest;
  const force = options?.force === true;
  let restored = 0;
  const skippedConflicts: Array<{ relativePath: string; reason: string; backupPath?: string }> = [];

  for (const entry of manifest.entries) {
    if (!force && entry.postApplySha256) {
      const currentSha = sha256FileIfExists(entry.targetPath);
      if (currentSha !== entry.postApplySha256) {
        skippedConflicts.push({
          relativePath: entry.relativePath,
          reason:
            currentSha === undefined
              ? "目标文件在回滚前已被外部删除，已跳过回滚以保护现场"
              : "目标文件在写入后被并发修改（SHA-256 漂移），已跳过回滚以保护人工改动",
          ...(entry.backupPath ? { backupPath: entry.backupPath } : {}),
        });
        continue;
      }
    }

    if (entry.existedBefore && entry.backupPath && fs.existsSync(entry.backupPath)) {
      const rawBuf = fs.readFileSync(entry.backupPath);
      writeBufferAtomic(entry.targetPath, rawBuf);
      restored += 1;
    } else if (!entry.existedBefore && fs.existsSync(entry.targetPath)) {
      fs.unlinkSync(entry.targetPath);
      restored += 1;
    }
  }
  return { restored, skippedConflicts };
}

function countTestCasesAndAssertions(content: string): number {
  const matches = content.match(/\b(?:test|it)\s*\(|\bdef\s+test_|\bassert(?:\.[a-zA-Z_]+|\s*\()|\bexpect\s*\(/g);
  return matches ? matches.length : 0;
}

function isTestFilePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  return /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[a-z0-9]+$/i.test(norm);
}

function isInsideAllowedPaths(relPath: string, allowedPaths: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  for (const raw of allowedPaths) {
    const clean = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
    if (!clean) continue;
    if (norm === clean || norm.startsWith(`${clean}/`)) {
      return true;
    }
  }
  return false;
}

export async function applyStagedFilesAsync(options: ApplyStagedOptions): Promise<TokenSaveApplyResult> {
  const verifyCmd = options.verifyCmd?.trim();
  const baseRes = applyStagedFiles({
    ...options,
    verifyCmd: undefined,
  });
  if (baseRes.dryRun || options.rollback || !verifyCmd) {
    return baseRes;
  }
  const safeTaskId = sanitizeSegment(options.taskId, "taskId");
  const outDir = resolveOutputDir(options.paths, safeTaskId);
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const backupDir = path.join(outDir, "backup");

  const verifyResult = await runVerifyCommandAsync(workspaceRoot, verifyCmd, outDir);
  let rolledBack = false;
  let rollbackConflicts: TokenSaveApplyResult["rollbackConflicts"];
  if (!verifyResult.passed && options.rollbackOnVerifyFail !== false) {
    const rb = restoreFromBackup(backupDir, { force: false });
    rolledBack = rb.restored > 0 || rb.skippedConflicts.length === 0;
    if (rb.skippedConflicts.length > 0) {
      rollbackConflicts = rb.skippedConflicts;
    }
  }
  return {
    ...baseRes,
    ...(rolledBack ? { rolledBack: true } : {}),
    ...(rollbackConflicts ? { rollbackConflicts } : {}),
    verify: verifyResult,
  };
}

export interface ApplyStagedOptions {
  paths: BridgePaths;
  taskId: string;
  workspaceRoot: string;
  files?: string[];
  allowedPaths?: string[];
  dryRun?: boolean;
  force?: boolean;
  verifyCmd?: string;
  rollbackOnVerifyFail?: boolean;
  rollback?: boolean;
}

export function applyStagedFiles(options: ApplyStagedOptions): TokenSaveApplyResult {
  const safeTaskId = sanitizeSegment(options.taskId, "taskId");
  const outDir = resolveOutputDir(options.paths, safeTaskId);
  const workspaceRoot = path.resolve(options.workspaceRoot);
  if (!fs.existsSync(workspaceRoot) || !fs.statSync(workspaceRoot).isDirectory()) {
    throw new BridgeError("INVALID_INPUT", `workspace_root 不存在或不是目录: ${workspaceRoot}`);
  }

  const backupDir = path.join(outDir, "backup");
  if (options.rollback) {
    const rb = restoreFromBackup(backupDir, { force: options.force === true });
    return {
      taskId: safeTaskId,
      dryRun: false,
      rolledBack: rb.restored > 0 || rb.skippedConflicts.length === 0,
      ...(rb.skippedConflicts.length > 0 ? { rollbackConflicts: rb.skippedConflicts } : {}),
      workspaceRoot,
      backupDir,
      files: [],
      appliedCount: rb.restored,
      audit: { passed: true, issues: [], checkedFiles: 0 },
    };
  }

  const manifestPath = path.join(outDir, "staged-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new BridgeError(
      "INVALID_INPUT",
      `任务 '${safeTaskId}' 没有可应用的暂存文件（需在 gemini_web_tokensave_run 时开启 extract_files=true）。`,
    );
  }

  const manifest = JSON.parse(readTextUtf8Sig(manifestPath)) as {
    taskId: string;
    stagedDir: string;
    files: TokenSaveStagedFile[];
  };

  let selected = manifest.files;
  if (options.files && options.files.length > 0) {
    const allow = new Set(options.files.map((f) => f.trim().replace(/\\/g, "/").replace(/^\.\//, "")));
    selected = manifest.files.filter((f) => allow.has(f.relativePath));
    if (selected.length === 0) {
      throw new BridgeError(
        "INVALID_INPUT",
        `指定的 files 白名单未匹配到任何暂存文件。可用暂存文件: ${manifest.files.map((f) => f.relativePath).join(", ")}`,
      );
    }
  }

  const entries: TokenSaveDiffEntry[] = [];
  const patchChunks: string[] = [];
  const resolvedContents = new Map<string, string>();
  const auditTargets: TokenSaveStagedFile[] = [];
  const patchedAuditDir = path.join(outDir, "staged-patched");

  const cleanAllowedPaths = (options.allowedPaths ?? [])
    .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);

  for (const sf of selected) {
    const safeRel = validateRelativeStagePath(sf.relativePath);
    if (safeRel === ".git" || safeRel.startsWith(".git/") || isSensitiveFile(safeRel, true)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `安全铁闸已拒绝修改敏感或版本控制内部路径: ${safeRel}`,
      );
    }
    if (cleanAllowedPaths.length > 0 && !isInsideAllowedPaths(safeRel, cleanAllowedPaths)) {
      throw new BridgeError(
        "INVALID_INPUT",
        `安全铁闸已拦截越界写入 '${safeRel}'（仅允许在白名单路径内修改: ${cleanAllowedPaths.join(", ")}）`,
      );
    }
    const targetPath = assertInsideBaseDir(workspaceRoot, path.join(workspaceRoot, safeRel));
    const oldContent = fs.existsSync(targetPath) ? readTextUtf8Sig(targetPath) : null;
    let newContent: string;
    if (sf.kind === "patch") {
      if (oldContent === null) {
        throw new BridgeError("INVALID_INPUT", `局部补丁目标文件不存在: ${safeRel}`);
      }
      const patchObj = JSON.parse(readTextUtf8Sig(sf.stagedPath)) as { hunks: PatchHunk[] };
      newContent = applyPatchHunksToContent(oldContent, patchObj.hunks, safeRel);
      const patchedStagePath = assertInsideBaseDir(patchedAuditDir, path.join(patchedAuditDir, safeRel));
      writeTextAtomic(patchedStagePath, newContent);
      auditTargets.push({
        ...sf,
        stagedPath: patchedStagePath,
      });
    } else {
      newContent = readTextUtf8Sig(sf.stagedPath);
      // Preserve existing file's CRLF line endings when applying full-file replacements
      if (oldContent !== null && oldContent.includes("\r\n")) {
        newContent = newContent.replace(/\r?\n/g, "\r\n");
      }
      auditTargets.push(sf);
    }
    resolvedContents.set(safeRel, newContent);
  }

  const audit = auditStagedFiles(auditTargets);

  for (const sf of selected) {
    const safeRel = validateRelativeStagePath(sf.relativePath);
    const targetPath = assertInsideBaseDir(workspaceRoot, path.join(workspaceRoot, safeRel));
    const oldContent = fs.existsSync(targetPath) ? readTextUtf8Sig(targetPath) : null;
    const newContent = resolvedContents.get(safeRel) ?? "";
    const delta = computeSimpleLineDelta(oldContent, newContent, safeRel);
    const fileWarnings = audit.issues
      .filter((i) => i.file === safeRel)
      .map((i) => `[${i.severity}:${i.code}] ${i.message}`);

    if (sf.source === "download_zip" && !safeRel.includes("/") && oldContent === null) {
      const subdirMatches = findSubdirBasenameMatches(workspaceRoot, safeRel, 3);
      if (subdirMatches.length > 0) {
        const msg = `ZIP 条目 '${safeRel}' 疑似扁平化路径错位：工作区根目录不存在该文件，但子目录存在匹配 (${subdirMatches.join(", ")})，已阻断静默在根目录新建`;
        audit.issues.push({ severity: "error", code: "ZIP_FLAT_PATH_MISALIGNED", file: safeRel, message: msg });
        audit.passed = false;
        fileWarnings.push(`[error:ZIP_FLAT_PATH_MISALIGNED] ${msg}`);
      }
    }

    if (delta.action === "modify" && oldContent) {
      const oldLineCount = oldContent.split(/\r?\n/).length;
      const newLineCount = newContent.split(/\r?\n/).length;
      if (oldLineCount >= 40 && newLineCount < oldLineCount * 0.5) {
        const msg = `检测到异常大幅删减（原 ${oldLineCount} 行 → 现 ${newLineCount} 行，删减超过 50%），疑似截断覆写已阻断`;
        audit.issues.push({ severity: "error", code: "SUSPICIOUS_DELETION", file: safeRel, message: msg });
        audit.passed = false;
        fileWarnings.push(`[error:SUSPICIOUS_DELETION] ${msg}`);
      } else if (delta.removedLines > 30 && delta.addedLines < delta.removedLines * 0.4) {
        fileWarnings.push(
          `[warn:LARGE_DELETION] 检测到大幅删减（-${delta.removedLines} / +${delta.addedLines}），请确认非截断覆写`,
        );
      }

      if (isTestFilePath(safeRel)) {
        if (sf.source === "download_zip") {
          const msg = `来源为 download_zip 的整文件产物将覆盖已有测试文件 '${safeRel}'，请先核查 diff 避免冲掉本地 TDD 用例`;
          audit.issues.push({ severity: "warn", code: "ZIP_OVERWRITES_TEST_FILE", file: safeRel, message: msg });
          fileWarnings.push(`[warn:ZIP_OVERWRITES_TEST_FILE] ${msg}`);
        }
        const oldTests = countTestCasesAndAssertions(oldContent);
        const newTests = countTestCasesAndAssertions(newContent);
        if (oldTests > 0 && newTests < oldTests) {
          const msg = `检测到测试文件断言/用例数净减少（${oldTests} → ${newTests}），疑似删测试规避失败已阻断`;
          audit.issues.push({ severity: "error", code: "TEST_TAMPERING", file: safeRel, message: msg });
          audit.passed = false;
          fileWarnings.push(`[error:TEST_TAMPERING] ${msg}`);
        }
      }
    }

    entries.push({
      relativePath: safeRel,
      targetPath,
      action: delta.action,
      addedLines: delta.addedLines,
      removedLines: delta.removedLines,
      ...(sf.kind ? { kind: sf.kind } : {}),
      ...(sf.source ? { source: sf.source } : {}),
      warnings: fileWarnings,
    });
    if (delta.patch) {
      patchChunks.push(delta.patch);
    }
  }

  const diffPatchPath = path.join(outDir, "diff.patch");
  writeTextAtomic(diffPatchPath, patchChunks.join("\n\n") + "\n");

  const dryRun = options.dryRun !== false;
  if (dryRun) {
    return {
      taskId: safeTaskId,
      dryRun: true,
      workspaceRoot,
      diffPatchPath,
      files: entries,
      appliedCount: 0,
      audit,
    };
  }

  if (!audit.passed && !options.force) {
    throw new BridgeError(
      "INVALID_INPUT",
      `暂存文件未通过机械质检（${audit.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; ")}），已阻止直接写入。请先修复或显式传入 force=true。`,
      { audit, diffPatchPath },
    );
  }

  // Phase 1: Backup all originals and persist backup-manifest.json BEFORE mutating workspace
  ensureDir(backupDir);
  const backupManifest: BackupManifest = {
    taskId: safeTaskId,
    workspaceRoot,
    createdAt: new Date().toISOString(),
    entries: [],
  };

  const toApply: Array<{ sf: (typeof selected)[number]; entry: (typeof entries)[number] }> = [];
  for (let i = 0; i < selected.length; i++) {
    const sf = selected[i];
    const entry = entries[i];
    if (entry.action === "unchanged") continue;

    const existedBefore = fs.existsSync(entry.targetPath);
    let backupFilePath: string | undefined;
    if (existedBefore) {
      backupFilePath = assertInsideBaseDir(backupDir, path.join(backupDir, entry.relativePath));
      writeBufferAtomic(backupFilePath, fs.readFileSync(entry.targetPath));
    }
    backupManifest.entries.push({
      relativePath: entry.relativePath,
      targetPath: entry.targetPath,
      existedBefore,
      ...(backupFilePath ? { backupPath: backupFilePath } : {}),
    });
    toApply.push({ sf, entry });
  }

  writeJsonAtomic(path.join(backupDir, "backup-manifest.json"), backupManifest);

  // Phase 2: Atomic write staged files (auto-rollback on any mid-flight write error)
  let appliedCount = 0;
  try {
    for (let idx = 0; idx < toApply.length; idx += 1) {
      const { sf, entry } = toApply[idx];
      const newContent = resolvedContents.get(entry.relativePath) ?? readTextUtf8Sig(sf.stagedPath);
      writeTextAtomic(entry.targetPath, newContent);
      backupManifest.entries[idx].postApplySha256 = sha256FileIfExists(entry.targetPath);
      appliedCount += 1;
    }
    writeJsonAtomic(path.join(backupDir, "backup-manifest.json"), backupManifest);
  } catch (err) {
    try {
      restoreFromBackup(backupDir, { force: true });
    } catch {
      // preserve original error
    }
    throw err;
  }

  let verifyResult: TokenSaveApplyResult["verify"];
  let rolledBack = false;
  let rollbackConflicts: TokenSaveApplyResult["rollbackConflicts"];
  if (options.verifyCmd && options.verifyCmd.trim()) {
    verifyResult = runVerifyCommand(workspaceRoot, options.verifyCmd.trim(), outDir);
    if (!verifyResult.passed && options.rollbackOnVerifyFail !== false) {
      const rb = restoreFromBackup(backupDir, { force: false });
      rolledBack = rb.restored > 0 || rb.skippedConflicts.length === 0;
      if (rb.skippedConflicts.length > 0) {
        rollbackConflicts = rb.skippedConflicts;
      }
    }
  }

  return {
    taskId: safeTaskId,
    dryRun: false,
    ...(rolledBack ? { rolledBack: true } : {}),
    ...(rollbackConflicts ? { rollbackConflicts } : {}),
    workspaceRoot,
    diffPatchPath,
    backupDir,
    files: entries,
    appliedCount,
    audit,
    ...(verifyResult ? { verify: verifyResult } : {}),
  };
}
