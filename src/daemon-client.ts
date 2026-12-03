import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPaths, loadConfig, StateStore } from "./storage.js";
import { BridgeError, DaemonInfo } from "./types.js";

/**
 * Pure-ASCII VBScript launcher that resolves Windows 8.3 short paths (handling Unicode/spaces)
 * and spawns Node daemon detached with ShowWindow=0 outside transient shell Job Objects.
 */
export function buildWindowsDetachedVbsScript(): string {
  return (
    [
      "If WScript.Arguments.Count < 2 Then WScript.Quit 2",
      'Set fso = CreateObject("Scripting.FileSystemObject")',
      'Set sh = CreateObject("WScript.Shell")',
      "nodeExe = WScript.Arguments(0)",
      "scriptPath = WScript.Arguments(1)",
      "If fso.FileExists(nodeExe) Then",
      "  On Error Resume Next",
      "  spNode = fso.GetFile(nodeExe).ShortPath",
      "  If Err.Number = 0 And Len(spNode) > 0 Then nodeExe = spNode",
      "  Err.Clear",
      "  On Error GoTo 0",
      "End If",
      "If fso.FileExists(scriptPath) Then",
      "  On Error Resume Next",
      "  spScript = fso.GetFile(scriptPath).ShortPath",
      "  If Err.Number = 0 And Len(spScript) > 0 Then scriptPath = spScript",
      "  Err.Clear",
      "  On Error GoTo 0",
      "End If",
      'cmd = """" & nodeExe & """ """ & scriptPath & """ --daemon-main"',
      "sh.Run cmd, 0, False",
    ].join("\r\n") + "\r\n"
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DaemonClient {
  private readonly rootDir?: string;
  private startingPromise: Promise<DaemonInfo> | null = null;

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

      // Launch Node background daemon silently, breaking away from transient Windows Job Objects
      // without using PowerShell EncodedCommand (which triggers EPERM/AMSI blocks on Windows).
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
    })();

    try {
      return await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  /**
   * Launch daemon cleanly on Windows via pure-ASCII WScript (.vbs) -> PowerShell -File WMI -> detached spawn,
   * strictly avoiding PowerShell EncodedCommand (which triggers EPERM and poisons same-process spawns).
   */
  private spawnDaemonDetached(daemonScript: string): void {
    const failures: string[] = [];
    if (process.platform === "win32") {
      // Tier 1: Pure-ASCII VBScript via wscript.exe (handles spaces/Unicode via ShortPath + ShowWindow=0)
      const tmpVbs = path.join(
        os.tmpdir(),
        `gwb-daemon-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.vbs`,
      );
      try {
        fs.writeFileSync(tmpVbs, buildWindowsDetachedVbsScript(), "ascii");
        const proc = spawnSync(
          "wscript.exe",
          ["//B", "//Nologo", tmpVbs, process.execPath, daemonScript],
          {
            windowsHide: true,
            timeout: 6000,
            stdio: "ignore",
          },
        );
        if (proc.status === 0) {
          return;
        }
        failures.push(`wscript:${proc.error?.message || `exit=${proc.status}`}`);
      } catch (err) {
        failures.push(`wscript:${err instanceof Error ? err.message : String(err)}`);
      } finally {
        try {
          if (fs.existsSync(tmpVbs)) fs.unlinkSync(tmpVbs);
        } catch {
          // ignore cleanup failure
        }
      }

      // Tier 2: UTF-8 BOM PowerShell script via -File (Win32_Process.Create, zero EncodedCommand)
      const tmpPs1 = path.join(
        os.tmpdir(),
        `gwb-daemon-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.ps1`,
      );
      try {
        const escapePsSingle = (s: string) => s.replace(/'/g, "''");
        const cmdLine = `"${process.execPath}" "${daemonScript}" --daemon-main`;
        const psScript = [
          "$ErrorActionPreference = 'Stop'",
          "$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly",
          `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${escapePsSingle(cmdLine)}'; ProcessStartupInformation = $si }`,
          "if ($res.ReturnValue -ne 0) { exit 2 }",
        ].join("\r\n");
        fs.writeFileSync(tmpPs1, `\uFEFF${psScript}\r\n`, "utf8");
        const proc = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", tmpPs1],
          {
            windowsHide: true,
            timeout: 6000,
            stdio: "ignore",
          },
        );
        if (proc.status === 0) {
          return;
        }
        failures.push(`ps_wmi:${proc.error?.message || `exit=${proc.status}`}`);
      } catch (err) {
        failures.push(`ps_wmi:${err instanceof Error ? err.message : String(err)}`);
      } finally {
        try {
          if (fs.existsSync(tmpPs1)) fs.unlinkSync(tmpPs1);
        } catch {
          // ignore cleanup failure
        }
      }
    }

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
      const detail = failures.length > 0 ? `${failures.join("; ")}; spawn:${msg}` : msg;
      if (msg.includes("EPERM") || msg.includes("EACCES")) {
        throw new BridgeError(
          "INTERNAL_ERROR",
          `当前环境不允许后台派生守护进程 (${detail})。可先在前台终端运行 "node \"${daemonScript}\" --daemon-main" 启动服务后再使用。`,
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
