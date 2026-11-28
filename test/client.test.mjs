import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ClaudeCodeClient,
  assertSafeGitConfig,
  checkReviewGitCommand,
} from "../dist/claude-client.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (n = 5) => {
  for (let i = 0; i < n; i += 1) await tick();
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stands in for the Agent SDK Query: records input, emits scripted output. */
class FakeQuery {
  constructor({ prompt, options }, behavior = {}) {
    this.prompt = prompt;
    this.options = options;
    this.behavior = behavior;
    this.inputs = [];
    this.out = [];
    this.readers = [];
    this.ended = false;
    this.closed = false;
    this.sessionId = behavior.sessionId ?? "real-1";
    void this.pump();
  }

  async pump() {
    for await (const msg of this.prompt) {
      this.inputs.push(msg);
      await this.behavior.onMessage?.(this, msg);
    }
  }

  emit(msg) {
    if (this.ended) return;
    const reader = this.readers.shift();
    if (reader) reader({ value: msg, done: false });
    else this.out.push(msg);
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    for (const reader of this.readers.splice(0)) reader({ value: undefined, done: true });
  }

  init() {
    this.emit({ type: "system", subtype: "init", session_id: this.sessionId, model: "fake-model", cwd: this.options.cwd, permissionMode: this.options.permissionMode });
  }

  text(text) {
    this.emit({ type: "assistant", session_id: this.sessionId, parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
  }

  result(uuids, extra = {}) {
    this.emit({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done",
      total_cost_usd: 0.01,
      session_id: this.sessionId,
      ...(uuids ? { user_message_uuids: uuids } : {}),
      ...extra,
    });
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.out.length > 0) return Promise.resolve({ value: this.out.shift(), done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.readers.push(resolve));
      },
    };
  }

  async interrupt() {
    return (await this.behavior.onInterrupt?.(this)) ?? { still_queued: [] };
  }

  async setModel(model) {
    this.model = model;
  }

  async setPermissionMode(mode) {
    this.permissionMode = mode;
  }

  async supportedModels() {
    return [{ value: "fake-model", displayName: "Fake", description: "test" }];
  }

  close() {
    this.closed = true;
    this.end();
  }
}

/** Answers every prompt with init, a text block and a success result. */
const autoReply = {
  onMessage: (q, msg) => {
    q.init();
    q.text(`echo: ${msg.message.content}`);
    q.result([msg.uuid]);
  },
};

function makeClient(behavior = {}, options = {}) {
  const queries = [];
  const client = new ClaudeCodeClient({
    queryFn: (args) => {
      const q = new FakeQuery(args, typeof behavior === "function" ? behavior(queries.length) : behavior);
      queries.push(q);
      return q;
    },
    idleTimeoutMs: 0,
    reviewPreflight: async () => {},
    ...options,
  });
  return { client, queries };
}

test("run completes and reports the real session id", async () => {
  const { client } = makeClient(autoReply);
  const snap = await client.run({ prompt: "hi", waitSeconds: 5 });
  assert.equal(snap.status, "completed");
  assert.equal(snap.sessionId, "real-1");
  assert.equal(snap.reply, "done");
  assert.equal(snap.active, true);
  assert.equal(snap.queuedMessages, 0);
  client.closeAll();
});

test("a busy session rejects a new prompt", async () => {
  const { client } = makeClient({});
  const first = await client.run({ prompt: "long task", waitSeconds: 0 });
  assert.equal(first.status, "running");
  await assert.rejects(client.run({ prompt: "again", sessionId: first.sessionId }), /busy/);
  client.closeAll();
});

test('steer "next" keeps the session running until both turns finish', async () => {
  const { client, queries } = makeClient({});
  const snap = await client.run({ prompt: "one", waitSeconds: 0 });
  await client.control({ action: "steer", sessionId: snap.sessionId, prompt: "two", priority: "next" });
  await settle();
  const q = queries[0];
  const [a, b] = q.inputs.map((m) => m.uuid);
  assert.equal(q.inputs[1].priority, "next");

  q.result([a]);
  await settle();
  let s = await client.wait(snap.sessionId, 0);
  assert.equal(s.status, "running");
  assert.equal(s.queuedMessages, 1);

  q.result([b]);
  s = await client.wait(snap.sessionId, 5);
  assert.equal(s.status, "completed");
  client.closeAll();
});

test('steer "now" folded into the running turn completes with one result', async () => {
  const { client, queries } = makeClient({});
  const snap = await client.run({ prompt: "one", waitSeconds: 0 });
  await client.control({ action: "steer", sessionId: snap.sessionId, prompt: "also this" });
  await settle();
  const q = queries[0];
  q.result(q.inputs.map((m) => m.uuid));
  const s = await client.wait(snap.sessionId, 5);
  assert.equal(s.status, "completed");
  client.closeAll();
});

test("results without uuid echoes (older CLIs) still finish the turn", async () => {
  const { client, queries } = makeClient({});
  const snap = await client.run({ prompt: "one", waitSeconds: 0 });
  await client.control({ action: "steer", sessionId: snap.sessionId, prompt: "now msg", priority: "now" });
  await settle();
  queries[0].result(null);
  const s = await client.wait(snap.sessionId, 5);
  assert.equal(s.status, "completed");
  client.closeAll();
});

test("results for turns this server did not start leave its queue alone", async () => {
  const { client, queries } = makeClient({});
  const snap = await client.run({ prompt: "one", waitSeconds: 0 });
  await settle();
  queries[0].result(["someone-elses-uuid"]);
  await settle();
  assert.equal((await client.wait(snap.sessionId, 0)).status, "running");
  client.closeAll();
});

test("interrupt reports interrupted, not failed", async () => {
  const { client, queries } = makeClient({
    onInterrupt: (q) => {
      setImmediate(() => q.result([q.inputs[0].uuid], { subtype: "error_during_execution", is_error: true, errors: ["aborted"] }));
      return { still_queued: [] };
    },
  });
  const snap = await client.run({ prompt: "long", waitSeconds: 0 });
  await settle();
  const res = await client.control({ action: "interrupt", sessionId: snap.sessionId });
  assert.equal(res.ok, true);
  const s = await client.wait(snap.sessionId, 5);
  assert.equal(s.status, "interrupted");
  assert.equal(s.error, null);
  assert.equal(queries.length, 1);

  const idle = await client.control({ action: "interrupt", sessionId: snap.sessionId });
  assert.equal(idle.note, "No turn is running.");
  client.closeAll();
});

test("resuming after the process exits uses the real session id, not the temporary one", async () => {
  const { client, queries } = makeClient({});
  const first = await client.run({ prompt: "hi", waitSeconds: 0 });
  const tempId = first.sessionId;
  assert.notEqual(tempId, "real-1");
  const q = queries[0];
  await settle();
  q.init();
  q.result([q.inputs[0].uuid]);
  await settle();
  q.end(); // process exits on its own while idle
  await settle();
  const closed = await client.wait(tempId, 0);
  assert.equal(closed.active, false);
  assert.equal(closed.status, "completed");

  await client.run({ prompt: "again", sessionId: tempId, waitSeconds: 0 });
  assert.equal(queries.length, 2);
  assert.equal(queries[1].options.resume, "real-1");
  client.closeAll();
});

test("a process that dies mid-turn is reported as failed", async () => {
  const { client, queries } = makeClient({});
  const snap = await client.run({ prompt: "hi", waitSeconds: 0 });
  await settle();
  queries[0].end();
  const s = await client.wait(snap.sessionId, 5);
  assert.equal(s.status, "failed");
  assert.equal(s.active, false);
  assert.match(String(s.error), /exited/);
});

test("changing a process option restarts the session from its transcript", async () => {
  const { client, queries } = makeClient(autoReply);
  await client.run({ prompt: "a", maxTurns: 5, permissionMode: "default", waitSeconds: 5 });
  const s = await client.run({ prompt: "b", sessionId: "real-1", maxTurns: 10, waitSeconds: 5 });
  assert.equal(s.status, "completed");
  assert.equal(queries.length, 2);
  assert.equal(queries[0].closed, true);
  assert.equal(queries[1].options.resume, "real-1");
  assert.equal(queries[1].options.maxTurns, 10);
  assert.equal(queries[1].options.permissionMode, "default", "unchanged options are inherited");

  // Unchanged options keep the same process.
  await client.run({ prompt: "c", sessionId: "real-1", maxTurns: 10, waitSeconds: 5 });
  assert.equal(queries.length, 2);
  client.closeAll();
});

test("switching to bypassPermissions restarts with the launch flag", async () => {
  const { client, queries } = makeClient(autoReply);
  await client.run({ prompt: "a", waitSeconds: 5 });
  await client.run({ prompt: "b", sessionId: "real-1", permissionMode: "bypassPermissions", waitSeconds: 5 });
  assert.equal(queries.length, 2);
  assert.equal(queries[1].options.allowDangerouslySkipPermissions, true);
  client.closeAll();
});

test("ephemeral sessions refuse option changes and resumption", async () => {
  const { client, queries } = makeClient(autoReply);
  await client.run({ prompt: "a", ephemeral: true, waitSeconds: 5 });
  assert.equal(queries[0].options.persistSession, false);
  await assert.rejects(client.run({ prompt: "b", sessionId: "real-1", maxTurns: 3 }), /ephemeral/);
  await client.control({ action: "close", sessionId: "real-1" });
  await assert.rejects(client.run({ prompt: "b", sessionId: "real-1" }), /ephemeral/);
  client.closeAll();
});

test("cwd cannot change for an existing session", async () => {
  const { client } = makeClient(autoReply);
  await client.run({ prompt: "a", cwd: tmpdir(), waitSeconds: 5 });
  await assert.rejects(client.run({ prompt: "b", sessionId: "real-1", cwd: "/" }), /cwd cannot change/);
  client.closeAll();
});

test("review runs in a locked-down process", async () => {
  const { client, queries } = makeClient(autoReply);
  const s = await client.review({ cwd: tmpdir(), waitSeconds: 5 });
  assert.equal(s.readOnly, true);
  const opts = queries[0].options;
  assert.deepEqual(opts.settingSources, []);
  assert.equal(opts.permissionMode, "default");
  assert.equal(opts.allowedTools, undefined);
  assert.ok(opts.disallowedTools.includes("Edit"));
  const gitKeys = Object.entries(opts.env).filter(([k]) => k.startsWith("GIT_CONFIG_KEY_")).map(([, v]) => v);
  assert.ok(gitKeys.includes("core.fsmonitor"));

  const ask = (tool, input) => opts.canUseTool(tool, input, { signal: new AbortController().signal, toolUseID: "t" });
  assert.equal((await ask("Bash", { command: "git diff HEAD~1 -- src" })).behavior, "allow");
  assert.equal((await ask("Bash", { command: "git diff --output=/tmp/x" })).behavior, "deny");
  assert.equal((await ask("Bash", { command: "git status; rm -rf /" })).behavior, "deny");
  assert.equal((await ask("Write", { file_path: "x", content: "" })).behavior, "deny");
  assert.equal((await ask("Read", { file_path: "/etc/passwd" })).behavior, "deny");
  client.closeAll();
});

test("review on a claude_run session restarts it read-only, and claude_run restores write access", async () => {
  const { client, queries } = makeClient(autoReply);
  await client.run({ prompt: "write code", permissionMode: "acceptEdits", allowedTools: ["Bash(npm *)"], waitSeconds: 5 });
  await client.review({ sessionId: "real-1", waitSeconds: 5 });
  assert.equal(queries.length, 2);
  assert.equal(queries[1].options.resume, "real-1");
  assert.deepEqual(queries[1].options.settingSources, []);
  assert.equal(queries[1].options.allowedTools, undefined, "review must not inherit write-session allow rules");

  // A second review in the same session keeps the read-only process.
  await client.review({ sessionId: "real-1", target: "custom", instructions: "look again", waitSeconds: 5 });
  assert.equal(queries.length, 2);

  await client.run({ prompt: "fix it", sessionId: "real-1", waitSeconds: 5 });
  assert.equal(queries.length, 3);
  assert.deepEqual(queries[2].options.settingSources, ["user", "project", "local"]);
  assert.equal(queries[2].options.permissionMode, "acceptEdits");
  client.closeAll();
});

test("review refuses a repository whose preflight fails", async () => {
  const { client, queries } = makeClient(autoReply, {
    reviewPreflight: async () => {
      throw new Error("unsafe git config");
    },
  });
  await assert.rejects(client.review({ cwd: tmpdir() }), /unsafe git config/);
  assert.equal(queries.length, 0);
});

test("checkReviewGitCommand allows plain read-only git and nothing else", () => {
  const allowed = [
    "git status",
    "git diff",
    "git diff main...HEAD",
    "git log --oneline -n 20",
    'git log --grep="fix bug"',
    "git show HEAD~1",
    "git diff --text -- src/a.ts",
    "git diff --no-ext-diff",
  ];
  const denied = [
    "git diff --output=/tmp/x",
    "git diff --outp=/tmp/x",
    "git diff --ext-diff",
    "git log -p --textconv",
    "git diff --no-index /etc/passwd /dev/null",
    "git status && rm -rf /",
    "git diff | sh",
    "git diff $(whoami)",
    "git diff `id`",
    "git diff > out.txt",
    "git -c core.pager=sh diff",
    "git commit -m x",
    "git push",
    "git diff -- *.ts",
    "git show ~/secret",
    "rm -rf /",
    'git log "unterminated',
  ];
  for (const cmd of allowed) assert.equal(checkReviewGitCommand(cmd), null, cmd);
  for (const cmd of denied) assert.notEqual(checkReviewGitCommand(cmd), null, cmd);
});

let hasGit = true;
try {
  execFileSync("git", ["--version"]);
} catch {
  hasGit = false;
}

test("assertSafeGitConfig refuses repos whose config runs programs", { skip: !hasGit }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ccmcp-"));
  try {
    await assertSafeGitConfig(dir); // not a repository
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(path.join(dir, "f"), "a\n");
    await assertSafeGitConfig(dir);
    execFileSync("git", ["config", "core.fsmonitor", "/bin/true"], { cwd: dir });
    await assertSafeGitConfig(dir); // overridden from the environment instead
    execFileSync("git", ["config", "diff.external", "/bin/true"], { cwd: dir });
    await assert.rejects(assertSafeGitConfig(dir), /diff\.external/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idle sessions are closed after the timeout and can be resumed", async () => {
  const { client, queries } = makeClient(autoReply, { idleTimeoutMs: 20 });
  await client.run({ prompt: "a", waitSeconds: 5 });
  await sleep(60);
  const s = await client.wait("real-1", 0);
  assert.equal(s.active, false);
  assert.equal(s.status, "completed");
  assert.equal(queries[0].closed, true);
  await client.run({ prompt: "b", sessionId: "real-1", waitSeconds: 5 });
  assert.equal(queries[1].options.resume, "real-1");
  client.closeAll();
});

test("permission requests surface, can be answered, and are denied on close", async () => {
  const { client, queries } = makeClient({});
  const snap = await client.run({ prompt: "a", waitSeconds: 0 });
  const opts = queries[0].options;
  const ask = (id) => opts.canUseTool("Bash", { command: "npm test" }, { signal: new AbortController().signal, toolUseID: `tu-${id}`, requestId: id });

  const first = ask("r1");
  let s = await client.wait(snap.sessionId, 0);
  assert.equal(s.status, "awaiting_response");
  assert.equal(s.pendingRequests[0].requestId, "r1");
  await client.control({ action: "respond", requestId: "r1", response: { decision: "accept" } });
  assert.equal((await first).behavior, "allow");
  assert.equal((await client.wait(snap.sessionId, 0)).status, "running");

  const second = ask("r2");
  await client.control({ action: "close", sessionId: snap.sessionId });
  assert.equal((await second).behavior, "deny");
  s = await client.wait(snap.sessionId, 0);
  assert.equal(s.status, "interrupted");
  assert.equal(s.pendingRequests.length, 0);
});

test("an aborted permission request returns the session to running", async () => {
  const { client, queries } = makeClient({});
  const snap = await client.run({ prompt: "a", waitSeconds: 0 });
  const ac = new AbortController();
  const pending = queries[0].options.canUseTool("Bash", { command: "ls" }, { signal: ac.signal, toolUseID: "t", requestId: "r" });
  assert.equal((await client.wait(snap.sessionId, 0)).status, "awaiting_response");
  ac.abort();
  assert.equal((await pending).behavior, "deny");
  assert.equal((await client.wait(snap.sessionId, 0)).status, "running");
  client.closeAll();
});

test("filesChanged counts only successful edits and resets each turn", async () => {
  const { client } = makeClient({
    onMessage: (q, msg) => {
      q.init();
      if (msg.message.content === "edit") {
        q.emit({
          type: "assistant",
          session_id: q.sessionId,
          parent_tool_use_id: null,
          message: {
            content: [
              { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "a.ts" } },
              { type: "tool_use", id: "e2", name: "Write", input: { file_path: "b.ts" } },
              { type: "tool_use", id: "b1", name: "Bash", input: { command: "npm test" } },
            ],
          },
        });
        q.emit({
          type: "user",
          session_id: q.sessionId,
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "e1", content: "ok" },
              { type: "tool_result", tool_use_id: "e2", content: "denied", is_error: true },
              { type: "tool_result", tool_use_id: "b1", content: "ok" },
            ],
          },
        });
      }
      q.result([msg.uuid]);
    },
  });
  let s = await client.run({ prompt: "edit", waitSeconds: 5 });
  assert.deepEqual(s.filesChanged, ["a.ts"]);
  assert.deepEqual(s.commands, [{ toolUseId: "b1", command: "npm test", status: "completed" }]);
  s = await client.run({ prompt: "nothing", sessionId: "real-1", waitSeconds: 5 });
  assert.deepEqual(s.filesChanged, []);
  assert.deepEqual(s.commands, []);
  client.closeAll();
});

test("listModels shares one probe between concurrent calls and caches the answer", async () => {
  const { client, queries } = makeClient({});
  const [a, b] = await Promise.all([client.listModels(), client.listModels()]);
  assert.deepEqual(a, b);
  assert.equal(a[0].id, "fake-model");
  await client.listModels();
  assert.equal(queries.length, 1);
  assert.equal(queries[0].closed, true);
});
