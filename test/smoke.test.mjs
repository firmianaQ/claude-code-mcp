import test from "node:test";
import assert from "node:assert/strict";
import {
  buildReviewPrompt,
  normalizePermissionResponse,
} from "../dist/claude-client.js";

test("buildReviewPrompt handles uncommittedChanges default", () => {
  const prompt = buildReviewPrompt({});
  assert.match(prompt, /uncommitted changes/i);
  assert.match(prompt, /git diff/i);
});

test("buildReviewPrompt requires targetValue for commit mode", () => {
  assert.throws(() => buildReviewPrompt({ target: "commit" }), /targetValue/);
});

test("normalizePermissionResponse accepts codex-mcp decision shorthand", () => {
  const res = normalizePermissionResponse(
    { decision: "accept" },
    { command: "npm test" },
  );
  assert.equal(res.behavior, "allow");
  assert.deepEqual(res.updatedInput, { command: "npm test" });
});

test("normalizePermissionResponse forwards AskUserQuestion answers", () => {
  const res = normalizePermissionResponse(
    { decision: "accept", answers: { framework: "vitest" } },
    { questions: [] },
  );
  assert.equal(res.behavior, "allow");
  assert.deepEqual(res.updatedInput, {
    questions: [],
    answers: { framework: "vitest" },
  });
});

test("normalizePermissionResponse handles deny", () => {
  const res = normalizePermissionResponse(
    { decision: "decline", message: "No writes allowed" },
    {},
  );
  assert.equal(res.behavior, "deny");
  assert.equal(res.message, "No writes allowed");
});
