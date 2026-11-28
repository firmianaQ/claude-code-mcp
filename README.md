# claude-code-mcp

Expose **Claude Code** as an autonomous coding subagent over **MCP (stdio)** for other agent harnesses (Codex, OpenCode, Cursor, custom orchestrators, etc.), mirroring the minimal-tool, async-polling, and interactive-control design of [`firmianaQ/codex-mcp`](https://github.com/firmianaQ/codex-mcp/).

## Why not `claude mcp serve`?

Claude Code's built-in `claude mcp serve` exposes its **primitive tools** (`Bash`, `Read`, `Edit`, `Write`, `WebSearch`, etc.) so the caller keeps the reasoning loop and borrows Claude Code's toolbox. It does **not** run Claude Code as an autonomous subagent with its own agent loop, session state, or turn control.

This server instead wraps the official [`@anthropic-ai/claude-agent-sdk`](https://code.claude.com/docs/en/agent-sdk/typescript) in **streaming-input mode** (`AsyncIterable<SDKUserMessage>`), giving you 1:1 parity with `codex-mcp`:

| `codex-mcp` | `claude-code-mcp` | Underlying Mechanism |
| --- | --- | --- |
| `codex_models` | `claude_models` | `Query.supportedModels()` |
| `codex_run` | `claude_run` | `query({ prompt: AsyncIterable, options })` + `resume` |
| `codex_review` | `claude_review` | Separate read-only process: `settingSources: []`, `disallowedTools` (`Edit/Write/NotebookEdit`), a `canUseTool` policy that only allows plain read-only `git` commands |
| `codex_wait` | `claude_wait` | In-memory waiter Promise with `waitSeconds` (`0..180`, default `30`) |
| `codex_control` | `claude_control` | `steer` (`priority: "now"\|"next"\|"later"`), `interrupt` (`query.interrupt()`), `respond` (`canUseTool` bridge), `close` (`query.close()`) |

## Quick Start

```bash
npm install
npm test        # builds first; unit tests use a fake Agent SDK query and make no API calls
```

### Reusing Your Existing Local `claude` Binary (Skip 200MB+ Bundled Binary)

Just like `CODEX_BIN` in `codex-mcp`, you can point `claude-code-mcp` at your already-installed local `claude` CLI:

```bash
npm install --omit=optional
npm run build
```

Then set `CLAUDE_BIN` in your MCP server environment (for example `CLAUDE_BIN=/usr/local/bin/claude` or the output of `which claude`).

Authentication follows standard Claude Code rules: either log in locally with `claude` CLI (Pro/Max subscription OAuth) or set `ANTHROPIC_API_KEY` (note: when `ANTHROPIC_API_KEY` is present in the environment, non-interactive runs prefer API key billing).

## Registering in Other Harnesses

The server runs straight from GitHub with `npx`; nothing needs to be cloned or built by hand. The first start installs and builds it (about 20 seconds), and later starts use npm's cache.

```bash
npx -y github:firmianaQ/claude-code-mcp
```

> Note: `npx claude-code-mcp` (without `github:`) runs an unrelated npm package of the same name.

### Generic MCP JSON (`mcpServers`)

```json
{
  "mcpServers": {
    "claude-code": {
      "command": "npx",
      "args": ["-y", "github:firmianaQ/claude-code-mcp"],
      "env": {
        "CLAUDE_BIN": "/path/to/claude"
      }
    }
  }
}
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.claude-code]
command = "npx"
args = ["-y", "github:firmianaQ/claude-code-mcp"]

[mcp_servers.claude-code.env]
CLAUDE_BIN = "/path/to/claude"
```

To pin a version, append a tag or commit: `github:firmianaQ/claude-code-mcp#v0.2.1`. To run a local checkout instead, use `"command": "node"` with `"args": ["/absolute/path/to/claude-code-mcp/dist/index.js"]` after `npm install`.

`CLAUDE_BIN` is optional. Without it, the Agent SDK's bundled Claude Code binary is used.

## Tools Overview

1. **`claude_models`** — Lists available Claude Code models and effort capabilities (cached for 10 minutes).
2. **`claude_run`** — Starts a new session or continues an existing `sessionId` (supports `cwd`, `model`, `effort`, `permissionMode`, `allowedTools`, `disallowedTools`, `outputSchema`, `ephemeral`, `maxTurns`, `maxBudgetUsd`, `waitSeconds`).
3. **`claude_review`** — Runs a read-only code review for `uncommittedChanges`, `baseBranch`, `commit`, or `custom` instructions.
4. **`claude_wait`** — Polls/waits on a `sessionId` up to `waitSeconds` and returns a `SessionSnapshot`.
5. **`claude_control`** — Sends `steer`, `interrupt`, `respond` (accepts both native `{ behavior: "allow" | "deny" }` and `codex-mcp` shorthand `{ decision: "accept" | "decline" }`), or `close`.

## Optional Antigravity Skill

A ready-to-use dispatch skill is included at `skills/claude-dispatch/SKILL.md`. Copy it to `~/.gemini/config/skills/claude-dispatch/SKILL.md` to standardize model confirmation, sync/async subagent dispatch, permission-mode choice, and read-only review guardrails.

## Session Lifecycle

- **One turn at a time.** `claude_run` on a session that is still `running` or `awaiting_response` returns an error. Use `claude_wait`, `claude_control steer` (`"now"` joins the running turn; `"next"`/`"later"` queue another turn), or `claude_control interrupt`.
- **Turn tracking.** Each `result` is matched to the messages it answered by `user_message_uuids`, so a session stays `running` until every queued message has been answered. `queuedMessages` in the snapshot shows how many are outstanding.
- **Per-turn fields.** `reply`, `structuredOutput`, `filesChanged` and `commands` describe the current turn. `filesChanged` lists only successful `Edit`/`Write`/`NotebookEdit` calls; files changed through `Bash` are not tracked.
- **Changing options.** Options left out when continuing a session keep their previous values. `model` and `permissionMode` change in place. `effort`, `allowedTools`, `disallowedTools`, `outputSchema`, `maxTurns`, `maxBudgetUsd`, `additionalDirectories`, `appendSystemPrompt`, and switching to `bypassPermissions` restart the session's process from its saved transcript (not possible for `ephemeral` sessions). `cwd` cannot change.
- **Processes.** Every session keeps one Claude Code process. It is closed after `CLAUDE_MCP_IDLE_TIMEOUT_SECONDS` of idleness (default `1800`, `0` disables), by `claude_control close`, or when the MCP client disconnects (stdin EOF, SIGINT/SIGTERM/SIGHUP). A closed session (`active: false`) resumes from its transcript the next time `claude_run` gets its `sessionId`. Closed sessions are forgotten after an hour; after that, `claude_run` with the same `sessionId` (and the same `cwd`) still resumes from disk.

## Review Safety

`claude_review` always runs in its own read-only process. Given the `sessionId` of a `claude_run` session, it continues that conversation in a restarted read-only process, and a later `claude_run` on that `sessionId` restarts it with write access again.

- No settings files are loaded (`settingSources: []`), so the reviewed repository's `.claude/settings*.json` hooks and permission rules, and your own allow rules, do not apply.
- `Edit`, `Write` and `NotebookEdit` are disabled. Any other permission request is decided by a fixed policy: only a single plain `git diff|log|show|status|blame|ls-files|merge-base|rev-parse` command is allowed, without pipes, redirection, substitution, globs, `--output`, `--ext-diff`, `--textconv` or `--no-index`. Reads outside the working directory are refused.
- Git runs with `core.fsmonitor=false`, `core.pager=cat` and `core.hooksPath=/dev/null` forced from the environment. A review refuses to start if the repository's own git config sets `diff.external`, a diff `textconv`/`command` driver, or a `filter.*` program, because these would run during `git diff`. Reviewing an untrusted directory is still best done in a fresh clone or sandbox.

## References

- [Claude Agent SDK Reference (TypeScript)](https://code.claude.com/docs/en/agent-sdk/typescript)
- [Run Claude Code Programmatically (Headless CLI)](https://code.claude.com/docs/en/headless)
- [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/)
