import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ClaudeCodeClient } from "./claude-client.js";

const PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
] as const;

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

async function wrapTool<T>(fn: () => Promise<T>) {
  try {
    const data = await fn();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: "text" as const, text: message }],
      isError: true,
    };
  }
}

export function createClaudeMcpServer(claudeClient: ClaudeCodeClient): McpServer {
  const server = new McpServer({
    name: "claude-code-mcp",
    version: "0.2.1",
  });

  server.registerTool(
    "claude_models",
    {
      description:
        "List available Claude Code models and their supported effort/thinking capabilities.",
      inputSchema: z.object({}),
    },
    async () => wrapTool(() => claudeClient.listModels()),
  );

  server.registerTool(
    "claude_run",
    {
      description:
        "Start a new Claude Code subagent session or continue an existing session (by sessionId) to execute an autonomous coding task. " +
        "Waits up to waitSeconds and returns a SessionSnapshot; if still running or awaiting approval, follow up with claude_wait or claude_control. " +
        "A session must be idle to take a new prompt (use claude_control steer while it is busy). " +
        "Options omitted when continuing a session keep their previous values; changing effort, tools, outputSchema, limits or appendSystemPrompt restarts the session's process from its saved transcript. cwd cannot change.",
      inputSchema: z.object({
        prompt: z.string().min(1),
        cwd: z.string().optional(),
        model: z.string().optional(),
        effort: z.enum(EFFORT_LEVELS).optional(),
        permissionMode: z.enum(PERMISSION_MODES).optional(),
        allowedTools: z.array(z.string()).optional(),
        disallowedTools: z.array(z.string()).optional(),
        sessionId: z.string().optional(),
        ephemeral: z.boolean().optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional(),
        maxTurns: z.number().int().positive().optional(),
        maxBudgetUsd: z.number().positive().optional(),
        additionalDirectories: z.array(z.string()).optional(),
        appendSystemPrompt: z.string().optional(),
        waitSeconds: z.number().min(0).max(180).optional(),
      }),
    },
    async (args) => wrapTool(() => claudeClient.run(args)),
  );

  server.registerTool(
    "claude_review",
    {
      description:
        "Run a read-only Claude Code review against uncommitted changes, a base branch, a specific commit, or custom review instructions. " +
        "The review runs in its own process that loads no settings files and may only read files and run read-only git commands. " +
        "Passing the sessionId of a claude_run session reviews in that conversation, restarted read-only.",
      inputSchema: z.object({
        cwd: z.string().optional(),
        target: z.enum(["uncommittedChanges", "baseBranch", "commit", "custom"]).optional(),
        targetValue: z.string().optional(),
        instructions: z.string().optional(),
        model: z.string().optional(),
        effort: z.enum(EFFORT_LEVELS).optional(),
        sessionId: z.string().optional(),
        waitSeconds: z.number().min(0).max(180).optional(),
      }),
    },
    async (args) => wrapTool(() => claudeClient.review(args)),
  );

  server.registerTool(
    "claude_wait",
    {
      description:
        "Wait/poll on a Claude Code session until the turn completes, a permission/input request arrives, or waitSeconds elapses.",
      inputSchema: z.object({
        sessionId: z.string().min(1),
        waitSeconds: z.number().min(0).max(180).optional(),
      }),
    },
    async ({ sessionId, waitSeconds }) =>
      wrapTool(() => claudeClient.wait(sessionId, waitSeconds)),
  );

  server.registerTool(
    "claude_control",
    {
      description:
        'Control a Claude Code session: "steer" sends a message (priority "now" joins the running turn; "next"/"later" queue a new turn), ' +
        '"interrupt" stops the current turn, "respond" answers a pending permission or AskUserQuestion request, ' +
        'and "close" ends the session\'s process (it can be resumed later with claude_run and its sessionId unless it was ephemeral).',
      inputSchema: z.object({
        action: z.enum(["steer", "interrupt", "respond", "close"]),
        sessionId: z.string().optional(),
        prompt: z.string().optional(),
        priority: z.enum(["now", "next", "later"]).optional(),
        requestId: z.string().optional(),
        response: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async (args) => wrapTool(() => claudeClient.control(args)),
  );

  return server;
}
