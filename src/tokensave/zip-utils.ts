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
  ZIP_JUNK_FILE_RE,
  decodeBufferSafe,
  isSensitiveFile,
  validateRelativeStagePath,
} from "./shared.js";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Zero-dependency standard ZIP builder (DEFLATE method 8) with UTF-8 filenames.
 */
export function buildZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, "/").replace(/^\/+/, "");
    const nameBuf = Buffer.from(cleanName, "utf8");
    const raw = entry.data;
    const deflated = zlib.deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? deflated : raw;
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/**
 * Zero-dependency ZIP reader parsing Central Directory (supports STORE=0 and DEFLATE=8)
 * with ZIP-bomb guards (entry count, single-file and total uncompressed byte caps).
 */
export function readZipEntries(
  zipBuf: Buffer,
  limits?: { maxEntries?: number; maxSingleBytes?: number; maxTotalBytes?: number },
): Array<{ name: string; data: Buffer }> {
  const maxEntries = limits?.maxEntries ?? 500;
  const maxSingleBytes = limits?.maxSingleBytes ?? 2 * 1024 * 1024;
  const maxTotalBytes = limits?.maxTotalBytes ?? 10 * 1024 * 1024;

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end
  const minOffset = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new BridgeError("INVALID_INPUT", "无效的 ZIP 文件（未找到中央目录结束标记 EOCD）");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  if (totalEntries > maxEntries) {
    throw new BridgeError("INVALID_INPUT", `ZIP 文件条目数超限 (${totalEntries} > ${maxEntries})，已拒绝解压`);
  }
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const results: Array<{ name: string; data: Buffer }> = [];

  let ptr = cdOffset;
  let totalUncomp = 0;
  for (let i = 0; i < totalEntries && ptr + 46 <= zipBuf.length; i++) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue; // directory entry
    if (uncompSize > maxSingleBytes) {
      throw new BridgeError(
        "INVALID_INPUT",
        `ZIP 条目 ${name} 解压体积超限 (${uncompSize} > ${maxSingleBytes} bytes)，疑似 ZIP 炸弹已拦截`,
      );
    }
    if (totalUncomp + uncompSize > maxTotalBytes) {
      throw new BridgeError(
        "INVALID_INPUT",
        `ZIP 累计解压体积超限 (> ${maxTotalBytes} bytes)，已拦截`,
      );
    }
    if (localHeaderOffset + 30 > zipBuf.length) continue;
    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + compSize > zipBuf.length) continue;
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      if (compSlice.length > maxSingleBytes) {
        throw new BridgeError("INVALID_INPUT", `ZIP 条目 ${name} 实际体积超限，已拦截`);
      }
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compSlice, { maxOutputLength: maxSingleBytes });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new BridgeError("INVALID_INPUT", `ZIP 条目 ${name} 解压失败或超限: ${msg}`);
      }
    } else {
      continue; // unsupported compression method
    }
    totalUncomp += data.length;
    if (totalUncomp > maxTotalBytes) {
      throw new BridgeError("INVALID_INPUT", `ZIP 实际累计解压体积超限 (> ${maxTotalBytes} bytes)，已拦截`);
    }
    results.push({ name, data });
  }
  return results;
}

/**
 * Safely extract text/code files from a Task-generated ZIP archive into stagedDir.
 * Enforces Zip-Slip guard, Windows reserved names, excluded dirs, sensitive file blocking,
 * single-top-folder unwrapping, and size/count caps.
 */
export function extractSafeZipToStage(
  zipPath: string,
  stagedDir: string,
): { staged: TokenSaveStagedFile[]; issues: TokenSaveAuditIssue[] } {
  const issues: TokenSaveAuditIssue[] = [];
  const staged: TokenSaveStagedFile[] = [];
  const maxFiles = 200;
  const maxTotalBytes = 10 * 1024 * 1024;
  const maxSingleBytes = 1024 * 1024;

  let rawEntries: Array<{ name: string; data: Buffer }>;
  try {
    rawEntries = readZipEntries(fs.readFileSync(zipPath));
  } catch (err) {
    issues.push({
      severity: "warn",
      code: "ZIP_EXTRACT_FAILED",
      file: path.basename(zipPath),
      message: `无法解析下载的 ZIP 归档: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { staged, issues };
  }

  // Detect common single top-level wrapper folder (e.g. "project-fixed/src/a.ts") across valid entries
  const normalizedRaw = rawEntries.map((e) => ({
    rawName: e.name.replace(/\\/g, "/"),
    data: e.data,
  }));
  const firstSegments = new Set<string>();
  let validForWrapperCount = 0;
  let allValidHaveSubdir = true;
  for (const item of normalizedRaw) {
    const cleaned = item.rawName.replace(/^\.\/+/, "");
    if (!cleaned || cleaned.startsWith("/") || cleaned.includes("..") || cleaned.startsWith("__MACOSX/")) {
      continue;
    }
    validForWrapperCount += 1;
    const idx = cleaned.indexOf("/");
    if (idx <= 0) {
      allValidHaveSubdir = false;
      break;
    }
    firstSegments.add(cleaned.slice(0, idx));
  }
  const stripPrefix =
    validForWrapperCount > 0 && allValidHaveSubdir && firstSegments.size === 1
      ? `${[...firstSegments][0]}/`
      : "";

  let totalBytes = 0;
  for (const item of normalizedRaw) {
    if (staged.length >= maxFiles) {
      issues.push({
        severity: "warn",
        code: "ZIP_FILE_COUNT_LIMIT",
        file: path.basename(zipPath),
        message: `ZIP 内文件数超过安全上限 (${maxFiles})，已截断剩余条目。`,
      });
      break;
    }
    let relCandidate = item.rawName.replace(/^\.\/+/, "");
    if (stripPrefix && relCandidate.startsWith(stripPrefix)) {
      relCandidate = relCandidate.slice(stripPrefix.length);
    }
    let safeRel: string;
    try {
      safeRel = validateRelativeStagePath(relCandidate);
    } catch (err) {
      issues.push({
        severity: "error",
        code: "UNSAFE_ZIP_PATH",
        file: item.rawName,
        message: `ZIP 条目路径不安全（已阻断）: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const segs = safeRel.split("/");
    if (segs.some((s) => EXCLUDED_DIRS.has(s) || s === "__MACOSX")) continue;
    if (ZIP_JUNK_FILE_RE.test(safeRel)) continue;
    if (isSensitiveFile(safeRel, true)) {
      issues.push({
        severity: "warn",
        code: "ZIP_SENSITIVE_SKIPPED",
        file: safeRel,
        message: `ZIP 内敏感文件已自动跳过: ${safeRel}`,
      });
      continue;
    }
    if (item.data.length === 0 || item.data.length > maxSingleBytes) continue;
    if (totalBytes + item.data.length > maxTotalBytes) break;

    // Skip binary blobs inside zip
    let hasNullByte = false;
    const probeLen = Math.min(item.data.length, 4096);
    for (let k = 0; k < probeLen; k++) {
      if (item.data[k] === 0) {
        hasNullByte = true;
        break;
      }
    }
    const ext = path.extname(safeRel).toLowerCase();
    if (hasNullByte || (!TEXT_CODE_EXTS.has(ext) && ext !== "")) continue;

    const text = decodeBufferSafe(item.data);
    const stagedPath = assertInsideBaseDir(stagedDir, path.join(stagedDir, safeRel));
    writeTextAtomic(stagedPath, text);
    totalBytes += item.data.length;
    staged.push({
      relativePath: safeRel,
      stagedPath,
      bytes: Buffer.byteLength(text, "utf8"),
      lines: text.split(/\r?\n/).length,
      kind: "file",
      source: "download_zip",
    });
  }

  return { staged, issues };
}
