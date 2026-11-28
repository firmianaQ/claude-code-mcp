---
name: claude-dispatch
description: >-
  Use this skill when the user asks to dispatch coding execution, refactoring, or code review tasks
  to Claude Code via the `claude-code-mcp` MCP server (including shorthand such as "派发 claude",
  "派发 cc", "让 cc 执行/review", "cc opus", or "cc sonnet").
---

# Claude Code Dispatch Workflow (`claude-code-mcp`)

Coordinate planning/verification in Antigravity with execution/review in Claude Code via `claude-code-mcp` tools (`claude_models`, `claude_run`, `claude_review`, `claude_wait`, `claude_control`).

## 1. Model & Effort Confirmation (Required)

- If the user did **not** specify a Claude model, **ask which model (and effort) to use before dispatching**. Do not silently pick a model on their behalf.
- Offer concise choices via `ask_question` when available (call `claude_models` first if the live list is unknown; common options: `opus`, `sonnet`, `haiku`, `fable` with effort `low` / `medium` / `high` / `xhigh` / `max`).
- Normalize shorthand to a model ID or alias that `claude_models` lists (e.g. `cc opus` -> `opus`, `cc haiku` -> `haiku`). If a versioned alias is ambiguous, check `claude_models` first.

## 2. Sync vs. Async Execution Mode

- **Default: Sync direct call** — For single tasks, routine code reviews, or edits that need immediate verification next, call `claude_run` or `claude_review` directly in the main session (`waitSeconds: 30`–`120`, up to `180` for heavier turns) and follow up with `claude_wait` while `status === "running"`.
- **Switch to Async Subagent** — When the user asks for background/async execution, requests parallel Claude Code tasks, or dispatches a long-running high-effort task (`xhigh` / `max`) while continuing other work in the main session:
  1. Use `define_subagent` (with `EnableMCPTools: true`) and `invoke_subagent` (`Model: "flash"`) to delegate calling `claude_run` / `claude_review` and polling `claude_wait`.
  2. After `invoke_subagent`, end the main turn and wait passively for the subagent's wakeup message instead of polling with `schedule`. Require the subagent to return `sessionId`, `status`, `filesChanged`, `commands`, `reply`, `pendingRequests`, `error`, and `totalCostUsd` when done or blocked.
  3. Never run two writing sessions (`permissionMode` other than `plan`) concurrently on the same `cwd`; isolate concurrent writers with separate directories or `git worktree`.
- **One turn per session**: `claude_run` on a session that is still `running` or `awaiting_response` returns a "busy" error. Wait with `claude_wait`, add to the turn with `claude_control` (`action: "steer"`), or stop it with `"interrupt"`. Do not open a second session on the same `cwd` to get around this.

## 3. Prompt & Rule Forwarding

- Always pass an explicit `cwd` matching the target repository. A session's `cwd` cannot change later.
- `claude_run` loads `CLAUDE.md`, `.claude/settings*.json` and `.claude/skills/` (user, project and local scopes), but **does not** load `AGENTS.md` (unless a `CLAUDE.md` imports it), `GEMINI.md`, `.agents/rules/`, or `~/.gemini/config/`. Whenever those rules impose relevant constraints (architecture invariants, branching rules, coding standards, scope limits, verification SOPs/commands), summarize them directly in the dispatched `prompt` along with clear acceptance criteria.
- `claude_review` loads **no** settings or memory files at all, not even `CLAUDE.md`. Put any review criteria that come from repository rules into `instructions`.

## 4. Safety, Review & Iteration

- **Review**: Always use `claude_review` (separate read-only process: no settings files, `Edit`/`Write` disabled, only plain read-only `git` commands; supports `uncommittedChanges`, `baseBranch`, `commit`, `custom`). If it refuses to start because the repository's git config would run programs (`diff.external`, `textconv`, `filter.*`), report that to the user; do not fall back to `claude_run` for the review.
- **Execution**: Use `claude_run`. Choose `permissionMode` deliberately:
  - `acceptEdits` (default): file edits are auto-approved; other tool calls such as `Bash` surface as pending requests.
  - `plan`: analysis and planning only, no changes.
  - `dontAsk` with an explicit `allowedTools` list (e.g. `["Bash(npm test)"]`): unattended runs; anything not listed is denied.
  - `bypassPermissions`: only when the user explicitly asks for it.
  - Bound long or unattended runs with `maxTurns` and/or `maxBudgetUsd`.
- **Pending Requests**: If `status === "awaiting_response"`, stop and report `pendingRequests` (tool name and input) to the user for a decision; only call `claude_control` (`action: "respond"`, `requestId`, `response: { decision: "accept" | "decline" }`) after user approval. For an `AskUserQuestion` request, pass the user's choices as `response: { decision: "accept", answers: { ... } }`.
- **Verification & Rework**: Never treat Claude Code's self-reported completion as final proof. Inspect reported `filesChanged` / diffs and run the repository's local verification SOP or test commands after Claude Code edits; `filesChanged` only lists `Edit`/`Write`/`NotebookEdit` results, so check `git status` / `git diff` for files changed through `Bash`. In your summary, distinguish Claude Code review/run output from locally executed verification. For follow-up fixes, continue the same `sessionId` via `claude_run`; to redirect or stop an in-flight turn, use `claude_control` (`action: "steer"` or `"interrupt"`).
- **Cleanup**: When a task is finished, end its session with `claude_control` (`action: "close"`) so its Claude Code process exits. Idle sessions also close on their own after 30 minutes. A closed session resumes from its transcript the next time `claude_run` gets its `sessionId`, unless it was `ephemeral`.
