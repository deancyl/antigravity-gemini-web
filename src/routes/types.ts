import http from "node:http";
import { ChromeManager } from "../chrome-manager.js";
import { ExecutionGuard } from "../execution-guard.js";
import { GeminiEngine } from "../gemini-engine.js";
import { BridgePaths, StateStore } from "../storage.js";
import { BridgeConfig, BridgeError } from "../types.js";

export interface RouteContext {
  paths: BridgePaths;
  config: BridgeConfig;
  store: StateStore;
  guard: ExecutionGuard;
  chromeManager: ChromeManager;
  engine: GeminiEngine;
  runBackgroundTask: (taskId: string, runner: () => Promise<void>) => void;
  normalizeTokenSaveRunBody: (raw: Record<string, unknown>) => Record<string, unknown>;
  normalizeTokenSaveApplyBody: (raw: Record<string, unknown>) => Record<string, unknown>;
}

export async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new BridgeError("INVALID_INPUT", "请求体过大（超过 2MB 限制）");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new BridgeError(
      "INVALID_INPUT",
      `JSON 请求体解析失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(body);
}

export function pickAlias(raw: Record<string, unknown>, camel: string, snake: string): unknown {
  return raw[camel] !== undefined ? raw[camel] : raw[snake];
}
