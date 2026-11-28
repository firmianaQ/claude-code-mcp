#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ClaudeCodeClient } from "./claude-client.js";
import { createClaudeMcpServer } from "./server.js";

function readSecondsEnv(name: string, fallbackSeconds: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallbackSeconds;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallbackSeconds;
}

const client = new ClaudeCodeClient({
  idleTimeoutMs: readSecondsEnv("CLAUDE_MCP_IDLE_TIMEOUT_SECONDS", 30 * 60) * 1000,
});

const handle = serveStdio(() => createClaudeMcpServer(client));

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // Kill every Claude Code child process first: they would otherwise keep
  // this process (and themselves) alive after the client goes away.
  client.closeAll();
  await Promise.race([
    handle.close().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 2000).unref()),
  ]);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("SIGHUP", () => void shutdown());
// The MCP client closing our stdin means the connection is over.
process.stdin.on("end", () => void shutdown());
process.stdin.on("close", () => void shutdown());
