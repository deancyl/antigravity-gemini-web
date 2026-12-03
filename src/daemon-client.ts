import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPaths, loadConfig, StateStore } from "./storage.js";
import { BridgeError, DaemonInfo } from "./types.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DaemonClient {
  private readonly rootDir?: string;

  constructor(rootDir?: string) {
    this.rootDir = rootDir;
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
    const existing = await this.getRunningDaemon();
    if (existing) return existing;

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const daemonScript = path.join(currentDir, "daemon.js");
    if (!fs.existsSync(daemonScript)) {
      throw new BridgeError(
        "INTERNAL_ERROR",
        `守护服务入口不存在: ${daemonScript}，请先运行 npm run build。`,
      );
    }

    // Spawn Node background daemon silently, breaking away from transient Windows Job Objects
    this.spawnDaemonDetached(daemonScript);

    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await sleep(250);
      const ready = await this.getRunningDaemon();
      if (ready) return ready;
    }

    throw new BridgeError(
      "TIMEOUT",
      "自动拉起 gemini-web-bridge 后台守护服务超时，请查看 logs/ 目录排查原因。",
    );
  }

  /**
   * Launch daemon outside transient shell Job Objects on Windows via WMI/CIM Win32_Process.Create
   * (spawned under WmiPrvSE.exe with ShowWindow=0), falling back to detached spawn if unavailable.
   */
  private spawnDaemonDetached(daemonScript: string): void {
    if (process.platform === "win32") {
      try {
        const escapePsSingle = (s: string) => s.replace(/'/g, "''");
        const cmdLine = `"${process.execPath}" "${daemonScript}" --daemon-main`;
        const psScript = [
          "$ErrorActionPreference = 'Stop'",
          "$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly",
          `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${escapePsSingle(cmdLine)}'; ProcessStartupInformation = $si }`,
          "if ($res.ReturnValue -ne 0) { exit 2 }",
        ].join("; ");
        const encoded = Buffer.from(psScript, "utf16le").toString("base64");
        const proc = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
          {
            windowsHide: true,
            timeout: 6000,
            stdio: "ignore",
          },
        );
        if (proc.status === 0) {
          return;
        }
      } catch {
        // Fallback to standard detached spawn below
      }
    }

    try {
      const child = spawn(process.execPath, [daemonScript, "--daemon-main"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("EPERM") || msg.includes("EACCES")) {
        throw new BridgeError(
          "INTERNAL_ERROR",
          `当前受限终端不允许后台派生守护进程 (${msg})。请先调用 MCP 工具 gemini_web_daemon_status 启动常驻守护服务，或在常规终端启动后再执行 CLI。`,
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
    const resp = await fetch(`http://${info.host}:${info.port}/api/health`);
    return (await resp.json()) as Record<string, unknown>;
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
      const resp = await fetch(`http://${info.host}:${info.port}/api/shutdown`, {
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
      });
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
