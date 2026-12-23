import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPaths, loadConfig, sleep, StateStore } from "./storage.js";
import { BridgeError, DaemonInfo } from "./types.js";

async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...(init ?? {}), signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export class DaemonClient {
  private readonly rootDir?: string;
  private startingPromise: Promise<DaemonInfo> | null = null;
  private readonly inProcessHost?: () => Promise<void>;

  /**
   * @param inProcessHost Optional long-lived host (MCP server) that starts the daemon inside its own
   * process. Avoids spawning detached children, which die with run_command Job Objects and whose
   * script-host / task-scheduler launchers get flagged by antivirus.
   */
  constructor(rootDir?: string, inProcessHost?: () => Promise<void>) {
    this.rootDir = rootDir;
    this.inProcessHost = inProcessHost;
  }

  private getStore(): StateStore {
    const paths = buildPaths(this.rootDir);
    const config = loadConfig(paths);
    return new StateStore(paths, config.defaultAccount);
  }

  private async probeHealth(info: DaemonInfo): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const resp = await fetch(`http://${info.host}:${info.port}/api/health`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) return false;
      const json = (await resp.json()) as Record<string, unknown>;
      return json?.ok === true && json?.app === "gemini-web-bridge";
    } catch {
      return false;
    }
  }

  async getRunningDaemon(): Promise<DaemonInfo | null> {
    const store = this.getStore();
    const info = store.readDaemonInfo();
    if (!info) return null;
    if (await this.probeHealth(info)) {
      return info;
    }
    return null;
  }

  async ensureDaemonRunning(): Promise<DaemonInfo> {
    if (this.startingPromise) {
      return this.startingPromise;
    }
    const existing = await this.getRunningDaemon();
    if (existing) return existing;

    this.startingPromise = (async () => {
      const recheck = await this.getRunningDaemon();
      if (recheck) return recheck;

      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const daemonScript = path.join(currentDir, "daemon.js");
      if (!fs.existsSync(daemonScript)) {
        throw new BridgeError(
          "INTERNAL_ERROR",
          `守护服务入口不存在: ${daemonScript}，请先运行 npm run build。`,
        );
      }

      if (this.inProcessHost) {
        await this.inProcessHost();
      } else {
        this.spawnDaemonDetached(daemonScript);
      }

      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        await sleep(250);
        const ready = await this.getRunningDaemon();
        if (ready) return ready;
      }

      throw new BridgeError(
        "TIMEOUT",
        "gemini-web-bridge 守护服务未就绪。启用 gemini-web MCP 后会由 MCP 进程自动托管；否则请在独立终端运行 node dist/src/daemon.js --daemon-main，并查看 logs/ 目录。",
      );
    })();

    try {
      return await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  /**
   * Plain detached spawn only (no script-host, task-scheduler or WMI tricks: those are antivirus
   * persistence heuristics). Note: under an Antigravity run_command Job Object this child may die when
   * the command exits; the MCP in-process host is the durable path.
   */
  private spawnDaemonDetached(daemonScript: string): void {
    try {
      const child = spawn(process.execPath, [daemonScript, "--daemon-main"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", () => {
        // Prevent unhandled async error crash if child exits immediately after spawn
      });
      child.unref();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("EPERM") || msg.includes("EACCES")) {
        throw new BridgeError(
          "INTERNAL_ERROR",
          `当前环境不允许后台派生守护进程 (${msg})。请启用 gemini-web MCP 自动托管，或在独立终端运行 "node \"${daemonScript}\" --daemon-main"。`,
        );
      }
      throw err;
    }
  }

  async request<T = Record<string, unknown>>(
    method: "GET" | "POST",
    apiPath: string,
    body?: Record<string, unknown>,
    timeoutMs = 240000,
  ): Promise<T> {
    const info = await this.ensureDaemonRunning();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`http://${info.host}:${info.port}${apiPath}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "x-bridge-token": info.token,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const data = (await resp.json().catch(() => ({}))) as T;
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<Record<string, unknown>> {
    const info = await this.ensureDaemonRunning();
    const resp = await fetchWithTimeout(`http://${info.host}:${info.port}/api/health`, undefined, 5000);
    return (await resp.json()) as Record<string, unknown>;
  }

  async getDiagnostics(): Promise<Record<string, unknown> | null> {
    const info = await this.getRunningDaemon();
    if (!info) return null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const resp = await fetch(`http://${info.host}:${info.port}/api/diagnostics`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) return null;
      return (await resp.json()) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  async resetGuard(): Promise<Record<string, unknown>> {
    return (await this.request("POST", "/api/guard/reset", {})) as Record<string, unknown>;
  }

  async shutdownIfRunning(options?: {
    force?: boolean;
    drain?: boolean;
    drainTimeoutMs?: number;
  }): Promise<{
    stopped: boolean;
    refused?: boolean;
    drained?: boolean;
    pid?: number;
    port?: number;
    error?: Record<string, unknown>;
  }> {
    const info = await this.getRunningDaemon();
    if (!info) return { stopped: false };
    try {
      const timeoutMs =
        options?.drain === true
          ? Math.max(15_000, (options.drainTimeoutMs ?? 30_000) + 5_000)
          : 10_000;
      const resp = await fetchWithTimeout(
        `http://${info.host}:${info.port}/api/shutdown`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-bridge-token": info.token,
          },
          body: JSON.stringify({
            force: options?.force === true,
            drain: options?.drain === true,
            ...(options?.drainTimeoutMs ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
          }),
        },
        timeoutMs,
      );
      const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      if (resp.status === 409 || data.ok === false) {
        return {
          stopped: false,
          refused: true,
          pid: info.pid,
          port: info.port,
          error: (data.error as Record<string, unknown> | undefined) ?? {
            code: "ACTIVE_TASKS_RUNNING",
            message: "守护进程存在活跃任务，拒绝直接停机",
          },
        };
      }
      return {
        stopped: true,
        ...(data.drained === true ? { drained: true } : {}),
        pid: info.pid,
        port: info.port,
      };
    } catch {
      // daemon may close socket immediately after sending 200
      return { stopped: true, pid: info.pid, port: info.port };
    }
  }
}
