import { execFile } from "node:child_process";
import { randomUUID, type UUID } from "node:crypto";
import path from "node:path";
import {
  query as sdkQuery,
  type CanUseTool,
  type ModelInfo,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

export type QueryFn = typeof sdkQuery;

export type SessionStatus =
  | "running"
  | "awaiting_response"
  | "completed"
  | "failed"
  | "interrupted";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type MessagePriority = "now" | "next" | "later";

export interface CommandRecord {
  toolUseId: string;
  command: string;
  status: "running" | "completed" | "failed";
}

export interface PendingRequestSummary {
  requestId: string;
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  decisionReason?: string;
  blockedPath?: string;
}

export interface SessionSnapshot {
  sessionId: string;
  model: string | null;
  cwd: string;
  permissionMode: PermissionMode;
  status: SessionStatus;
  /** False once the Claude Code process for this session has exited (idle timeout, close, crash). */
  active: boolean;
  /** True for sessions started by claude_review. */
  readOnly: boolean;
  /** User messages sent to the session whose turn has not finished yet. */
  queuedMessages: number;
  reply: string;
  structuredOutput: unknown;
  /** Files successfully edited by Edit/Write/NotebookEdit during the current turn. */
  filesChanged: string[];
  /** Bash commands run during the current turn. */
  commands: CommandRecord[];
  pendingRequests: PendingRequestSummary[];
  totalCostUsd: number | null;
  error: unknown;
}

export interface ModelSummary {
  id: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  supportsAdaptiveThinking?: boolean;
}

export interface RunParams {
  prompt: string;
  cwd?: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  sessionId?: string;
  ephemeral?: boolean;
  outputSchema?: Record<string, unknown>;
  maxTurns?: number;
  maxBudgetUsd?: number;
  additionalDirectories?: string[];
  appendSystemPrompt?: string;
  waitSeconds?: number;
}

export interface ReviewParams {
  cwd?: string;
  target?: "uncommittedChanges" | "baseBranch" | "commit" | "custom";
  targetValue?: string;
  instructions?: string;
  model?: string;
  effort?: EffortLevel;
  sessionId?: string;
  waitSeconds?: number;
}

export interface ControlParams {
  action: "steer" | "interrupt" | "respond" | "close";
  sessionId?: string;
  prompt?: string;
  priority?: MessagePriority;
  requestId?: string;
  response?: Record<string, unknown>;
}

export interface ClaudeCodeClientOptions {
  /** Replaces the Agent SDK's query() (used by tests). */
  queryFn?: QueryFn;
  /** Close a session's Claude Code process after it has been idle this long. 0 disables. Default 30 min. */
  idleTimeoutMs?: number;
  /** Forget a closed session this long after its process exits. Default 1 h. */
  closedRetentionMs?: number;
  /** How long claude_models caches its answer. Default 10 min. */
  modelsCacheTtlMs?: number;
  /** Checks a review's working directory before the review starts. Default: assertSafeGitConfig. */
  reviewPreflight?: (cwd: string) => Promise<void>;
}

/** Options fixed when a Claude Code process starts. Changing one means restarting the process. */
interface SessionConfig {
  cwd: string;
  readOnly: boolean;
  ephemeral: boolean;
  /** Whether the process was launched with allowDangerouslySkipPermissions. */
  allowBypass: boolean;
  effort?: EffortLevel;
  allowedTools?: string[];
  disallowedTools?: string[];
  outputSchema?: Record<string, unknown>;
  maxTurns?: number;
  maxBudgetUsd?: number;
  additionalDirectories?: string[];
  appendSystemPrompt?: string;
}

const RESTART_KEYS = [
  "effort",
  "allowedTools",
  "disallowedTools",
  "outputSchema",
  "maxTurns",
  "maxBudgetUsd",
  "additionalDirectories",
  "appendSystemPrompt",
  "ephemeral",
] as const satisfies ReadonlyArray<keyof RunParams & keyof SessionConfig>;

interface PendingApproval {
  summary: PendingRequestSummary;
  resolve: (result: PermissionResult) => void;
}

interface QueuedMessage {
  uuid: string;
  priority?: MessagePriority;
}

interface SessionState {
  sessionId: string;
  aliases: Set<string>;
  config: SessionConfig;
  model: string | null;
  permissionMode: PermissionMode;
  status: SessionStatus;
  reply: string;
  structuredOutput: unknown;
  filesChanged: Set<string>;
  /** tool_use id -> path, for file edits whose tool_result has not arrived yet. */
  pendingFileEdits: Map<string, string>;
  commands: Map<string, CommandRecord>;
  pendingRequests: Map<string, PendingApproval>;
  /** Messages sent whose turn has not produced a result yet. */
  queued: QueuedMessage[];
  interruptRequested: boolean;
  totalCostUsd: number | null;
  error: unknown;
  channel: MessageChannel;
  query: Query;
  waiters: Set<() => void>;
  closed: boolean;
  closeReason: string | null;
  idleTimer: NodeJS.Timeout | null;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_CLOSED_RETENTION_MS = 60 * 60 * 1000;
const DEFAULT_MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
const MODELS_PROBE_TIMEOUT_MS = 60 * 1000;

/**
 * Push-based AsyncIterable<SDKUserMessage> so a single Claude Code subprocess
 * stays alive in streaming-input mode, enabling multi-turn follow-ups,
 * mid-turn steering (priority: "now" | "next" | "later"), and query.interrupt().
 */
class MessageChannel implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private readonly resolvers: Array<(res: IteratorResult<SDKUserMessage>) => void> = [];
  private ended = false;

  push(message: SDKUserMessage): void {
    if (this.ended) {
      throw new Error("Session input channel is already closed.");
    }
    const resolver = this.resolvers.shift();
    if (resolver) {
      resolver({ value: message, done: false });
    } else {
      this.queue.push(message);
    }
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.resolvers.length > 0) {
      const resolver = this.resolvers.shift()!;
      resolver({ value: undefined as unknown as SDKUserMessage, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift()!, done: false });
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as unknown as SDKUserMessage, done: true });
        }
        return new Promise((resolve) => {
          this.resolvers.push(resolve);
        });
      },
      return: (): Promise<IteratorResult<SDKUserMessage>> => {
        this.close();
        return Promise.resolve({ value: undefined as unknown as SDKUserMessage, done: true });
      },
    };
  }
}

function clampWaitSeconds(value?: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return 30;
  return Math.max(0, Math.min(180, value));
}

function resolveClaudeBin(): string | undefined {
  const value = process.env.CLAUDE_BIN?.trim();
  return value ? value : undefined;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function makeUserMessage(text: string, uuid: UUID, priority?: MessagePriority): SDKUserMessage {
  return {
    type: "user",
    uuid,
    parent_tool_use_id: null,
    message: { role: "user", content: text },
    origin: { kind: "human" },
    ...(priority ? { priority } : {}),
  };
}

function isBusy(state: SessionState): boolean {
  return (
    state.queued.length > 0 ||
    state.pendingRequests.size > 0 ||
    state.status === "running" ||
    state.status === "awaiting_response"
  );
}

export function buildReviewPrompt(params: ReviewParams): string {
  const target = params.target ?? "uncommittedChanges";
  const extra = params.instructions?.trim() ? `\n\nAdditional focus:\n${params.instructions.trim()}` : "";

  switch (target) {
    case "uncommittedChanges":
      return `Perform a thorough read-only code review of all uncommitted changes in this repository (use git status and git diff). Report bugs, regressions, security issues, edge cases, and concrete suggestions with file paths and line numbers.${extra}`;
    case "baseBranch": {
      const base = params.targetValue?.trim() || "main";
      return `Perform a thorough read-only code review of the changes on the current branch compared to base branch "${base}" (use git diff ${base}...HEAD and git log ${base}..HEAD). Report bugs, regressions, security issues, and concrete suggestions with file paths and line numbers.${extra}`;
    }
    case "commit": {
      const sha = params.targetValue?.trim();
      if (!sha) {
        throw new Error('targetValue (commit SHA) is required when target is "commit".');
      }
      return `Perform a thorough read-only code review of commit "${sha}" (use git show ${sha}). Report bugs, regressions, security issues, and concrete suggestions with file paths and line numbers.${extra}`;
    }
    case "custom": {
      const instructions = params.instructions?.trim();
      if (!instructions) {
        throw new Error('instructions is required when target is "custom".');
      }
      return `Perform a thorough read-only code review according to these instructions:\n\n${instructions}`;
    }
  }
}

export function normalizePermissionResponse(
  response: Record<string, unknown>,
  originalInput: Record<string, unknown>,
): PermissionResult {
  // Support native Claude Agent SDK PermissionResult shape
  if (response.behavior === "allow") {
    return {
      behavior: "allow",
      updatedInput:
        (response.updatedInput as Record<string, unknown> | undefined) ?? originalInput,
      ...(Array.isArray(response.updatedPermissions)
        ? { updatedPermissions: response.updatedPermissions as PermissionUpdate[] }
        : {}),
    };
  }
  if (response.behavior === "deny") {
    return {
      behavior: "deny",
      message: typeof response.message === "string" ? response.message : "Denied by caller.",
      ...(typeof response.interrupt === "boolean" ? { interrupt: response.interrupt } : {}),
    };
  }

  // Support codex-mcp style shorthand: { decision: "accept" | "decline" }
  const decision = typeof response.decision === "string" ? response.decision.toLowerCase() : "";
  if (decision === "accept" || decision === "allow" || decision === "approve") {
    // For AskUserQuestion, callers may pass { decision: "accept", answers: { ... } }
    const updatedInput =
      response.answers && typeof response.answers === "object"
        ? { ...originalInput, answers: response.answers }
        : (response.updatedInput as Record<string, unknown> | undefined) ?? originalInput;
    return { behavior: "allow", updatedInput };
  }

  return {
    behavior: "deny",
    message:
      typeof response.message === "string"
        ? response.message
        : "Permission request declined by caller.",
  };
}

// ---------------------------------------------------------------------------
// Read-only review policy
// ---------------------------------------------------------------------------

const REVIEW_DISALLOWED_TOOLS = ["Edit", "Write", "NotebookEdit"];

const REVIEW_GIT_SUBCOMMANDS = new Set([
  "diff",
  "log",
  "show",
  "status",
  "blame",
  "ls-files",
  "merge-base",
  "rev-parse",
]);

/** Flags that write files, run external programs, or read outside the repository. */
const REVIEW_FORBIDDEN_FLAGS = ["--output", "--ext-diff", "--textconv", "--no-index"];

/** Git settings that make read-only git commands run programs; forced off for review sessions. */
const REVIEW_GIT_CONFIG_OVERRIDES: Array<[string, string]> = [
  ["core.fsmonitor", "false"],
  ["core.pager", "cat"],
  ["core.hooksPath", "/dev/null"],
];

/**
 * Repository-local git settings that make `git diff/log/show/status` run a
 * program. They cannot be switched off from the environment without breaking
 * diffs, so a review refuses to start while any is set.
 */
const UNSAFE_REPO_GIT_CONFIG =
  "^(diff\\.external|diff\\..*\\.(textconv|command)|filter\\..*\\.(clean|smudge|process)|core\\.fsmonitor)$";

/** Splits a command into words; null when it uses anything beyond plain words and quotes. */
function splitPlainCommand(command: string): string[] | null {
  // Globs are refused too: a file named "--output=x" would expand into a flag.
  if (/[;&|<>`$(){}\\\n\r!*?[\]]/.test(command)) return null;
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
    } else {
      current += ch;
      inWord = true;
    }
  }
  if (quote) return null;
  if (inWord) words.push(current);
  return words;
}

/**
 * Returns why a Bash command is not allowed in a read-only review, or null
 * when it is a plain read-only git command.
 */
export function checkReviewGitCommand(command: string): string | null {
  const words = splitPlainCommand(command.trim());
  if (!words) {
    return "only a single plain git command is allowed (no pipes, redirection, substitution, globs or chaining).";
  }
  if (words[0] !== "git") {
    return `only read-only git commands are allowed (${Array.from(REVIEW_GIT_SUBCOMMANDS).join(", ")}).`;
  }
  const sub = words[1];
  if (!sub || !REVIEW_GIT_SUBCOMMANDS.has(sub)) {
    return `"git ${sub ?? ""}" is not allowed; use one of: ${Array.from(REVIEW_GIT_SUBCOMMANDS).join(", ")}.`;
  }
  for (const word of words.slice(2)) {
    if (word.startsWith("~")) {
      return "home-directory paths (~) are not allowed in a read-only review.";
    }
    if (!word.startsWith("--") || word === "--") continue;
    const eq = word.indexOf("=");
    const name = eq === -1 ? word : word.slice(0, eq);
    // Also catches abbreviations (e.g. --outp) that some git versions accept.
    if (name === "--text") continue; // a real flag, not an abbreviation of --textconv
    if (REVIEW_FORBIDDEN_FLAGS.some((flag) => name.startsWith(flag) || flag.startsWith(name))) {
      return `the flag ${name} is not allowed in a read-only review.`;
    }
  }
  return null;
}

function reviewCanUseTool(): CanUseTool {
  return async (toolName, input) => {
    if (toolName === "Bash") {
      const command = typeof input.command === "string" ? input.command : "";
      const problem = checkReviewGitCommand(command);
      if (problem === null) {
        return { behavior: "allow", updatedInput: input };
      }
      return { behavior: "deny", message: `Read-only review: ${problem}` };
    }
    if (toolName === "Read" || toolName === "Glob" || toolName === "Grep") {
      return {
        behavior: "deny",
        message: "Read-only review: files outside the working directory cannot be read.",
      };
    }
    return {
      behavior: "deny",
      message: `Read-only review: the ${toolName} tool is not available.`,
    };
  };
}

function reviewEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  let count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  if (!Number.isFinite(count) || count < 0) count = 0;
  for (const [key, value] of REVIEW_GIT_CONFIG_OVERRIDES) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

/**
 * Refuses to review a repository whose own git config would make read-only
 * git commands run programs (diff.external, textconv, filters, fsmonitor).
 * A directory that is not a git repository passes.
 */
export async function assertSafeGitConfig(cwd: string): Promise<void> {
  const output = await new Promise<string>((resolve) => {
    execFile(
      "git",
      ["config", "--local", "--includes", "--get-regexp", UNSAFE_REPO_GIT_CONFIG],
      { cwd, timeout: 10_000 },
      (err, stdout) => resolve(err ? "" : String(stdout)),
    );
  });
  const keys = output
    .split("\n")
    .map((line) => line.split(" ")[0]?.trim())
    .filter((key): key is string => Boolean(key) && key !== "core.fsmonitor");
  if (keys.length > 0) {
    throw new Error(
      `Refusing to review ${cwd}: its git config sets ${keys.join(", ")}, which would run programs during git diff/log/show. Remove these settings or review a fresh clone.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class ClaudeCodeClient {
  private readonly sessions = new Map<string, SessionState>();
  private readonly requestToSession = new Map<string, SessionState>();
  private readonly queryFn: QueryFn;
  private readonly idleTimeoutMs: number;
  private readonly closedRetentionMs: number;
  private readonly modelsCacheTtlMs: number;
  private readonly reviewPreflight: (cwd: string) => Promise<void>;
  private modelsCache: { at: number; bin: string | undefined; models: ModelSummary[] } | null = null;
  private modelsInFlight: Promise<ModelSummary[]> | null = null;

  constructor(options: ClaudeCodeClientOptions = {}) {
    this.queryFn = options.queryFn ?? sdkQuery;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.closedRetentionMs = options.closedRetentionMs ?? DEFAULT_CLOSED_RETENTION_MS;
    this.modelsCacheTtlMs = options.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
    this.reviewPreflight = options.reviewPreflight ?? assertSafeGitConfig;
  }

  async listModels(): Promise<ModelSummary[]> {
    const bin = resolveClaudeBin();
    const cached = this.modelsCache;
    if (cached && cached.bin === bin && Date.now() - cached.at < this.modelsCacheTtlMs) {
      return cached.models;
    }
    if (!this.modelsInFlight) {
      this.modelsInFlight = this.fetchModels(bin)
        .then((models) => {
          this.modelsCache = { at: Date.now(), bin, models };
          return models;
        })
        .finally(() => {
          this.modelsInFlight = null;
        });
    }
    return this.modelsInFlight;
  }

  async run(params: RunParams): Promise<SessionSnapshot> {
    return this.startTurn(params, false);
  }

  async review(params: ReviewParams): Promise<SessionSnapshot> {
    const prompt = buildReviewPrompt(params);
    const known = params.sessionId ? this.sessions.get(params.sessionId) : undefined;
    const cwd = path.resolve(params.cwd ?? known?.config.cwd ?? process.cwd());
    await this.reviewPreflight(cwd);
    return this.startTurn(
      {
        prompt,
        cwd,
        model: params.model,
        effort: params.effort,
        sessionId: params.sessionId,
        waitSeconds: params.waitSeconds,
      },
      true,
    );
  }

  async wait(sessionId: string, waitSeconds?: number): Promise<SessionSnapshot> {
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Unknown sessionId: ${sessionId}`);
    }
    return this.waitForState(state, clampWaitSeconds(waitSeconds));
  }

  async control(params: ControlParams): Promise<Record<string, unknown>> {
    if (params.action === "respond") {
      return this.respond(params);
    }

    const sessionId = params.sessionId?.trim();
    if (!sessionId) {
      throw new Error(`sessionId is required when action is "${params.action}".`);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Unknown sessionId: ${sessionId}`);
    }

    if (params.action === "close") {
      const wasActive = !state.closed;
      this.closeSession(state, "closed by caller");
      return {
        ok: true,
        action: "close",
        sessionId: state.sessionId,
        wasActive,
        resumable: !state.config.ephemeral,
        status: state.status,
      };
    }

    if (state.closed) {
      throw new Error(
        `Session ${sessionId} is not active; continue it with claude_run (or claude_review) and its sessionId.`,
      );
    }

    if (params.action === "interrupt") {
      if (!isBusy(state)) {
        return {
          ok: true,
          action: "interrupt",
          sessionId: state.sessionId,
          status: state.status,
          note: "No turn is running.",
        };
      }
      state.interruptRequested = true;
      const receipt = await state.query.interrupt();
      if (!isBusy(state)) {
        // The turn finished before the interrupt landed.
        state.interruptRequested = false;
      }
      return {
        ok: true,
        action: "interrupt",
        sessionId: state.sessionId,
        status: state.status,
        stillQueued: receipt?.still_queued ?? [],
      };
    }

    if (params.action === "steer") {
      const prompt = params.prompt?.trim();
      if (!prompt) {
        throw new Error('prompt is required when action is "steer".');
      }
      const priority = params.priority ?? "now";
      if (!isBusy(state)) {
        this.resetTurnFields(state);
      }
      this.pushMessage(state, prompt, priority);
      return {
        ok: true,
        action: "steer",
        sessionId: state.sessionId,
        priority,
        status: state.status,
        queuedMessages: state.queued.length,
      };
    }

    throw new Error(`Unsupported control action: ${String(params.action)}`);
  }

  closeAll(): void {
    for (const state of new Set(this.sessions.values())) {
      this.closeSession(state, "server shutting down");
    }
    this.sessions.clear();
    this.requestToSession.clear();
  }

  // -------------------------------------------------------------------------

  private async fetchModels(bin: string | undefined): Promise<ModelSummary[]> {
    // Prefer a live session's process over spawning a probe.
    const live = Array.from(new Set(this.sessions.values())).find(
      (s) => !s.closed && !s.config.readOnly,
    );
    if (live) {
      const models = await withTimeout(
        live.query.supportedModels(),
        MODELS_PROBE_TIMEOUT_MS,
        "Timed out listing models.",
      );
      return models.map((m) => this.mapModelInfo(m));
    }

    const probeChannel = new MessageChannel();
    const probeQuery = this.queryFn({
      prompt: probeChannel,
      options: {
        cwd: process.cwd(),
        settingSources: [],
        persistSession: false,
        ...(bin ? { pathToClaudeCodeExecutable: bin } : {}),
      },
    });
    try {
      const models = await withTimeout(
        probeQuery.supportedModels(),
        MODELS_PROBE_TIMEOUT_MS,
        "Timed out listing models.",
      );
      return models.map((m) => this.mapModelInfo(m));
    } finally {
      probeChannel.close();
      probeQuery.close();
    }
  }

  private async respond(params: ControlParams): Promise<Record<string, unknown>> {
    const requestId = params.requestId?.trim();
    if (!requestId) {
      throw new Error('requestId is required when action is "respond".');
    }
    const state =
      this.requestToSession.get(requestId) ??
      (params.sessionId ? this.sessions.get(params.sessionId) : undefined);
    if (!state) {
      throw new Error(`No pending approval request found for requestId: ${requestId}`);
    }
    const pending = state.pendingRequests.get(requestId);
    if (!pending) {
      throw new Error(`Request ${requestId} is no longer pending.`);
    }
    const result = normalizePermissionResponse(params.response ?? {}, pending.summary.input);
    state.pendingRequests.delete(requestId);
    this.requestToSession.delete(requestId);
    if (state.pendingRequests.size === 0 && state.status === "awaiting_response") {
      state.status = "running";
    }
    pending.resolve(result);
    this.notifyWaiters(state);
    return {
      ok: true,
      action: "respond",
      sessionId: state.sessionId,
      requestId,
      behavior: result.behavior,
      status: state.status,
    };
  }

  private async startTurn(params: RunParams, readOnly: boolean): Promise<SessionSnapshot> {
    const waitSeconds = clampWaitSeconds(params.waitSeconds);
    const existing = params.sessionId ? this.sessions.get(params.sessionId) : undefined;

    let state: SessionState;
    if (!existing) {
      state = this.createSession(params, readOnly);
    } else {
      this.assertSameCwd(existing, params.cwd);
      if (existing.closed) {
        this.assertResumable(existing);
        state = this.createSession(params, readOnly, existing);
      } else {
        if (isBusy(existing)) {
          throw new Error(
            `Session ${existing.sessionId} is busy (status: ${existing.status}, queued messages: ${existing.queued.length}). ` +
              "Use claude_wait to wait for the current turn, claude_control steer to add to it, or claude_control interrupt to stop it.",
          );
        }
        const changed = this.changedRestartKeys(existing, params, readOnly);
        if (changed.length > 0) {
          if (existing.config.ephemeral) {
            throw new Error(
              `Session ${existing.sessionId} is ephemeral, so ${changed.join(", ")} cannot be changed (that needs a restart from the saved transcript). Start a new session instead.`,
            );
          }
          this.closeSession(existing, "restarted with new options");
          state = this.createSession(params, readOnly, existing);
        } else {
          state = existing;
          if (params.model && params.model !== state.model) {
            await state.query.setModel(params.model);
            state.model = params.model;
          }
          if (!readOnly && params.permissionMode && params.permissionMode !== state.permissionMode) {
            await state.query.setPermissionMode(params.permissionMode);
            state.permissionMode = params.permissionMode;
          }
        }
      }
    }

    this.resetTurnFields(state);
    this.pushMessage(state, params.prompt);
    return this.waitForState(state, waitSeconds);
  }

  private assertSameCwd(state: SessionState, cwd: string | undefined): void {
    if (cwd !== undefined && path.resolve(cwd) !== state.config.cwd) {
      throw new Error(
        `Session ${state.sessionId} belongs to ${state.config.cwd}; cwd cannot change for an existing session. Start a new session instead.`,
      );
    }
  }

  private assertResumable(state: SessionState): void {
    if (state.config.ephemeral) {
      throw new Error(
        `Session ${state.sessionId} was ephemeral and its process has exited, so it cannot be resumed. Start a new session instead.`,
      );
    }
  }

  /** Options in params that differ from what the live process was started with. */
  private changedRestartKeys(state: SessionState, params: RunParams, readOnly: boolean): string[] {
    if (state.config.readOnly !== readOnly) {
      return [readOnly ? "read-only review mode" : "write access (leaving read-only review mode)"];
    }
    const changed: string[] = [];
    for (const key of RESTART_KEYS) {
      const value = params[key];
      if (value !== undefined && !sameValue(value, state.config[key])) {
        changed.push(key);
      }
    }
    if (!readOnly && params.permissionMode === "bypassPermissions" && !state.config.allowBypass) {
      changed.push("permissionMode");
    }
    return changed;
  }

  /**
   * Starts a Claude Code process. With `base`, the new process resumes base's
   * conversation, takes over its session ids, and inherits its options unless
   * params override them (tool options are only inherited within the same
   * read-only/writable mode).
   */
  private createSession(params: RunParams, readOnly: boolean, base?: SessionState): SessionState {
    const inherit = base && base.config.readOnly === readOnly ? base.config : undefined;
    const permissionMode: PermissionMode = readOnly
      ? "default"
      : params.permissionMode ?? (inherit ? base!.permissionMode : undefined) ?? "acceptEdits";
    const config: SessionConfig = {
      cwd: path.resolve(params.cwd ?? base?.config.cwd ?? process.cwd()),
      readOnly,
      ephemeral: params.ephemeral ?? base?.config.ephemeral ?? false,
      allowBypass: permissionMode === "bypassPermissions",
      effort: params.effort ?? base?.config.effort,
      allowedTools: readOnly ? undefined : params.allowedTools ?? inherit?.allowedTools,
      disallowedTools: readOnly
        ? [...REVIEW_DISALLOWED_TOOLS]
        : params.disallowedTools ?? inherit?.disallowedTools,
      outputSchema: readOnly ? undefined : params.outputSchema ?? inherit?.outputSchema,
      maxTurns: readOnly ? undefined : params.maxTurns ?? inherit?.maxTurns,
      maxBudgetUsd: readOnly ? undefined : params.maxBudgetUsd ?? inherit?.maxBudgetUsd,
      additionalDirectories: params.additionalDirectories ?? base?.config.additionalDirectories,
      appendSystemPrompt: readOnly
        ? undefined
        : params.appendSystemPrompt ?? inherit?.appendSystemPrompt,
    };
    const model = params.model ?? base?.model ?? null;
    // Resume by the real session id, never by a temporary id handed out before init.
    const resume = base?.sessionId ?? params.sessionId;
    const sessionId = resume ?? randomUUID();
    const claudeBin = resolveClaudeBin();
    const channel = new MessageChannel();

    const state: SessionState = {
      sessionId,
      aliases: new Set([sessionId]),
      config,
      model,
      permissionMode,
      status: "completed",
      reply: "",
      structuredOutput: undefined,
      filesChanged: new Set(),
      pendingFileEdits: new Map(),
      commands: new Map(),
      pendingRequests: new Map(),
      queued: [],
      interruptRequested: false,
      totalCostUsd: base?.totalCostUsd ?? null,
      error: null,
      channel,
      query: null as unknown as Query,
      waiters: new Set(),
      closed: false,
      closeReason: null,
      idleTimer: null,
    };

    const options: Options = {
      cwd: config.cwd,
      permissionMode,
      ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}),
      ...(config.allowBypass ? { allowDangerouslySkipPermissions: true } : {}),
      ...(model ? { model } : {}),
      ...(config.effort ? { effort: config.effort } : {}),
      ...(config.allowedTools ? { allowedTools: config.allowedTools } : {}),
      ...(config.disallowedTools ? { disallowedTools: config.disallowedTools } : {}),
      ...(resume ? { resume } : {}),
      persistSession: !config.ephemeral,
      ...(config.outputSchema
        ? { outputFormat: { type: "json_schema", schema: config.outputSchema } }
        : {}),
      ...(typeof config.maxTurns === "number" ? { maxTurns: config.maxTurns } : {}),
      ...(typeof config.maxBudgetUsd === "number" ? { maxBudgetUsd: config.maxBudgetUsd } : {}),
      ...(config.additionalDirectories
        ? { additionalDirectories: config.additionalDirectories }
        : {}),
      systemPrompt: config.appendSystemPrompt
        ? { type: "preset", preset: "claude_code", append: config.appendSystemPrompt }
        : { type: "preset", preset: "claude_code" },
      // A review never loads settings from the reviewed repository (its hooks
      // and permission rules), nor the user's allow rules.
      settingSources: readOnly ? [] : ["user", "project", "local"],
      ...(readOnly ? { env: reviewEnv() } : {}),
      canUseTool: readOnly ? reviewCanUseTool() : this.interactiveCanUseTool(state),
    };

    state.query = this.queryFn({ prompt: channel, options });
    if (base) {
      for (const alias of base.aliases) {
        state.aliases.add(alias);
        this.sessions.set(alias, state);
      }
    }
    this.sessions.set(sessionId, state);
    void this.consumeStream(state);
    return state;
  }

  private interactiveCanUseTool(state: SessionState): CanUseTool {
    return async (toolName, input, opts) => {
      const requestId = opts.requestId || opts.toolUseID || randomUUID();
      const summary: PendingRequestSummary = {
        requestId,
        toolUseId: opts.toolUseID,
        toolName,
        input,
        ...(opts.decisionReason ? { decisionReason: opts.decisionReason } : {}),
        ...(opts.blockedPath ? { blockedPath: opts.blockedPath } : {}),
      };

      return new Promise<PermissionResult>((resolve) => {
        if (opts.signal.aborted || state.closed) {
          resolve({ behavior: "deny", message: "Operation aborted." });
          return;
        }
        const onAbort = () => {
          if (state.pendingRequests.delete(requestId)) {
            this.requestToSession.delete(requestId);
            if (state.pendingRequests.size === 0 && state.status === "awaiting_response") {
              state.status = "running";
            }
            resolve({ behavior: "deny", message: "Operation aborted." });
            this.notifyWaiters(state);
          }
        };
        opts.signal.addEventListener("abort", onAbort, { once: true });

        state.pendingRequests.set(requestId, {
          summary,
          resolve: (result) => {
            opts.signal.removeEventListener("abort", onAbort);
            resolve(result);
          },
        });
        this.requestToSession.set(requestId, state);
        state.status = "awaiting_response";
        this.notifyWaiters(state);
      });
    };
  }

  private pushMessage(state: SessionState, text: string, priority?: MessagePriority): void {
    const uuid = randomUUID();
    state.channel.push(makeUserMessage(text, uuid, priority));
    state.queued.push({ uuid, ...(priority ? { priority } : {}) });
    this.clearIdleTimer(state);
    if (state.status !== "awaiting_response") {
      state.status = "running";
    }
  }

  /** Ends a session's process. Its conversation can be resumed later unless it was ephemeral. */
  private closeSession(state: SessionState, reason: string): void {
    if (state.closed) return;
    state.closed = true;
    state.closeReason = reason;
    this.clearIdleTimer(state);
    if (isBusy(state)) {
      state.status = "interrupted";
      state.error = `Session closed: ${reason}.`;
    }
    state.queued = [];
    this.denyPendingRequests(state, `Session closed: ${reason}.`);
    state.channel.close();
    try {
      state.query.close();
    } catch {
      // Already closed.
    }
    this.notifyWaiters(state);
  }

  private denyPendingRequests(state: SessionState, message: string): void {
    for (const [requestId, pending] of state.pendingRequests) {
      pending.resolve({ behavior: "deny", message });
      this.requestToSession.delete(requestId);
    }
    state.pendingRequests.clear();
  }

  private async consumeStream(state: SessionState): Promise<void> {
    let streamError: string | null = null;
    try {
      for await (const msg of state.query) {
        this.handleMessage(state, msg);
      }
    } catch (err) {
      streamError = errorMessage(err);
    } finally {
      if (!state.closeReason) {
        // The process ended on its own (crash, exit, or a failed start).
        state.closed = true;
        this.clearIdleTimer(state);
        if (isBusy(state) || streamError) {
          state.status = "failed";
          state.error = streamError ?? "Claude Code process exited unexpectedly.";
        }
        state.queued = [];
        this.denyPendingRequests(state, "Claude Code process exited.");
        state.channel.close();
      }
      this.notifyWaiters(state);
      this.scheduleEviction(state);
    }
  }

  private handleMessage(state: SessionState, msg: SDKMessage): void {
    if (state.closed) return;

    if ("session_id" in msg && typeof msg.session_id === "string" && msg.session_id) {
      if (msg.session_id !== state.sessionId) {
        state.sessionId = msg.session_id;
        state.aliases.add(msg.session_id);
        this.sessions.set(msg.session_id, state);
      }
    }

    if (msg.type === "system" && msg.subtype === "init") {
      state.model = msg.model ?? state.model;
      // Keep config.cwd as requested so cwd comparisons stay stable.
      state.permissionMode = msg.permissionMode ?? state.permissionMode;
      return;
    }

    if (msg.type === "assistant") {
      this.handleAssistantMessage(state, msg);
      return;
    }

    if (msg.type === "user") {
      this.handleToolResults(state, msg);
      return;
    }

    if (msg.type === "result") {
      this.handleResultMessage(state, msg);
    }
  }

  private handleToolResults(state: SessionState, msg: SDKUserMessage): void {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (
        !block ||
        typeof block !== "object" ||
        !("type" in block) ||
        block.type !== "tool_result" ||
        !("tool_use_id" in block) ||
        typeof block.tool_use_id !== "string"
      ) {
        continue;
      }
      const failed = "is_error" in block && block.is_error === true;
      const cmd = state.commands.get(block.tool_use_id);
      if (cmd) {
        cmd.status = failed ? "failed" : "completed";
      }
      const filePath = state.pendingFileEdits.get(block.tool_use_id);
      if (filePath !== undefined) {
        state.pendingFileEdits.delete(block.tool_use_id);
        if (!failed) state.filesChanged.add(filePath);
      }
    }
  }

  private handleAssistantMessage(state: SessionState, msg: SDKAssistantMessage): void {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;

    const textParts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object" || !("type" in block)) continue;

      if (block.type === "text" && "text" in block && typeof block.text === "string") {
        textParts.push(block.text);
        continue;
      }
      if (
        block.type !== "tool_use" ||
        !("name" in block) ||
        !("id" in block) ||
        typeof block.name !== "string" ||
        typeof block.id !== "string"
      ) {
        continue;
      }
      const input = ("input" in block ? block.input ?? {} : {}) as Record<string, unknown>;
      if ((block.name === "Edit" || block.name === "Write") && typeof input.file_path === "string") {
        state.pendingFileEdits.set(block.id, input.file_path);
      } else if (block.name === "NotebookEdit" && typeof input.notebook_path === "string") {
        state.pendingFileEdits.set(block.id, input.notebook_path);
      } else if (block.name === "Bash" && typeof input.command === "string") {
        state.commands.set(block.id, {
          toolUseId: block.id,
          command: input.command,
          status: "running",
        });
      }
    }

    if (textParts.length > 0 && msg.parent_tool_use_id === null) {
      state.reply = textParts.join("\n");
    }
  }

  /** Removes the messages a result answers from the queue. */
  private retireTurn(state: SessionState, msg: SDKResultMessage): void {
    const raw = msg as unknown as { user_message_uuids?: unknown; user_message_uuid?: unknown };
    const consumed = Array.isArray(raw.user_message_uuids)
      ? raw.user_message_uuids.filter((u): u is string => typeof u === "string")
      : typeof raw.user_message_uuid === "string"
        ? [raw.user_message_uuid]
        : [];
    if (consumed.length > 0) {
      // Unknown uuids belong to turns this server did not start (e.g. internal continuations).
      const done = new Set(consumed);
      state.queued = state.queued.filter((q) => !done.has(q.uuid));
      return;
    }
    // Older CLIs do not echo uuids: assume the oldest message's turn ended,
    // with any "now" messages folded into it.
    state.queued = state.queued.slice(1).filter((q) => q.priority !== "now");
  }

  private handleResultMessage(state: SessionState, msg: SDKResultMessage): void {
    this.retireTurn(state, msg);
    state.totalCostUsd =
      typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : state.totalCostUsd;

    const interrupted = state.interruptRequested;
    state.interruptRequested = false;

    let outcome: SessionStatus;
    if (msg.subtype === "success" && !msg.is_error) {
      outcome = "completed";
      state.error = null;
    } else if (interrupted) {
      outcome = "interrupted";
      state.error = null;
    } else if (msg.subtype === "success") {
      outcome = "failed";
      state.error = msg.result || msg.terminal_reason || "Unknown execution error";
    } else {
      outcome = "failed";
      state.error = {
        subtype: msg.subtype,
        errors: msg.errors,
        terminalReason: msg.terminal_reason,
      };
    }

    if (msg.subtype === "success") {
      if (typeof msg.result === "string" && msg.result.length > 0) {
        state.reply = msg.result;
      }
      if ("structured_output" in msg && msg.structured_output !== undefined) {
        state.structuredOutput = msg.structured_output;
      }
    }

    if (state.queued.length === 0 && state.pendingRequests.size === 0) {
      state.status = outcome;
      this.armIdleTimer(state);
    }
    this.notifyWaiters(state);
  }

  private resetTurnFields(state: SessionState): void {
    state.reply = "";
    state.structuredOutput = undefined;
    state.error = null;
    state.filesChanged.clear();
    state.pendingFileEdits.clear();
    state.commands.clear();
  }

  private armIdleTimer(state: SessionState): void {
    this.clearIdleTimer(state);
    if (this.idleTimeoutMs <= 0 || state.closed) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (!isBusy(state)) this.closeSession(state, "idle timeout");
    }, this.idleTimeoutMs);
    state.idleTimer.unref();
  }

  private clearIdleTimer(state: SessionState): void {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  private scheduleEviction(state: SessionState): void {
    const evict = () => {
      for (const alias of state.aliases) {
        if (this.sessions.get(alias) === state) this.sessions.delete(alias);
      }
    };
    if (this.closedRetentionMs <= 0) {
      evict();
      return;
    }
    setTimeout(evict, this.closedRetentionMs).unref();
  }

  private async waitForState(state: SessionState, waitSeconds: number): Promise<SessionSnapshot> {
    if (state.status !== "running" || waitSeconds <= 0) {
      return this.snapshot(state);
    }

    await new Promise<void>((resolve) => {
      const onWake = () => {
        if (state.status !== "running") {
          clearTimeout(timer);
          state.waiters.delete(onWake);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        state.waiters.delete(onWake);
        resolve();
      }, waitSeconds * 1000);

      state.waiters.add(onWake);
    });

    return this.snapshot(state);
  }

  private notifyWaiters(state: SessionState): void {
    for (const wake of Array.from(state.waiters)) {
      wake();
    }
  }

  private snapshot(state: SessionState): SessionSnapshot {
    return {
      sessionId: state.sessionId,
      model: state.model,
      cwd: state.config.cwd,
      permissionMode: state.permissionMode,
      status: state.status,
      active: !state.closed,
      readOnly: state.config.readOnly,
      queuedMessages: state.queued.length,
      reply: state.reply,
      structuredOutput: state.structuredOutput,
      filesChanged: Array.from(state.filesChanged),
      commands: Array.from(state.commands.values()),
      pendingRequests: Array.from(state.pendingRequests.values()).map((p) => p.summary),
      totalCostUsd: state.totalCostUsd,
      error: state.error,
    };
  }

  private mapModelInfo(info: ModelInfo): ModelSummary {
    const raw = info as unknown as Record<string, unknown>;
    return {
      id: String(raw.value ?? raw.id ?? ""),
      displayName: String(raw.displayName ?? raw.value ?? ""),
      description: String(raw.description ?? ""),
      ...(typeof raw.supportsEffort === "boolean" ? { supportsEffort: raw.supportsEffort } : {}),
      ...(Array.isArray(raw.supportedEffortLevels)
        ? { supportedEffortLevels: raw.supportedEffortLevels as string[] }
        : {}),
      ...(typeof raw.supportsAdaptiveThinking === "boolean"
        ? { supportsAdaptiveThinking: raw.supportsAdaptiveThinking }
        : {}),
    };
  }
}
