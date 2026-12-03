#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const selfDir = path.dirname(fileURLToPath(import.meta.url));

function resolveTargetCli() {
  const localCli = path.join(selfDir, "dist", "src", "cli.js");
  if (fs.existsSync(localCli)) {
    return localCli;
  }
  const mcpCfgPath = path.join(selfDir, "mcp_config.json");
  if (fs.existsSync(mcpCfgPath)) {
    try {
      const raw = fs.readFileSync(mcpCfgPath, "utf8").replace(/^\uFEFF/, "");
      const cfg = JSON.parse(raw);
      const args = cfg?.mcpServers?.["gemini-web-bridge"]?.args;
      if (Array.isArray(args) && typeof args[0] === "string") {
        const candidate = args[0].replace(/mcp-server\.js$/i, "cli.js");
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    } catch {
      // fall through to explicit error below
    }
  }
  return null;
}

const targetCli = resolveTargetCli();
if (!targetCli) {
  console.error(
    `[gemini-web-bridge] 无法定位 dist/src/cli.js（请确认已在插件目录执行 npm run build 或正确配置 mcp_config.json）`,
  );
  process.exit(1);
}

const res = spawnSync(process.execPath, [targetCli, ...process.argv.slice(2)], {
  stdio: "inherit",
  windowsHide: true,
});

if (res.error) {
  console.error(`[gemini-web-bridge] 启动 CLI 失败: ${res.error.message}`);
  process.exit(1);
}
process.exit(typeof res.status === "number" ? res.status : 1);
