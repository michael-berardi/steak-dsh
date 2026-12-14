import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  apply,
  dshMessagesToEntries,
  extractIncomingUserPrompt,
  findBalancedPriorSpan,
} from "../plugins/ultracompress.js";
import { promptText } from "../agy/acp/adapter.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_BIN = join(process.env.HOME || "", "dev/ultracompress/target/release/ultracompress");

function makeMockSession() {
  const padding =
    "export async function refreshOAuthToken(userId, jwtSecret) { /* src/auth/oauth.ts redis token store */ }\n".repeat(80);
  const events = new Map([
    [0, { seq: 0, type: "system/message", data: { message: { role: "system", content: "You are a coding agent." } } }],
    [1, { seq: 1, type: "user/message", data: { message: { role: "user", content: [{ type: "text", text: "Fix the OAuth2 refresh token expiry bug in src/auth/oauth.ts" }] } } }],
    [2, {
      seq: 2,
      type: "assistant/message",
      data: {
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Reading src/auth/oauth.ts." },
            { type: "tool-call", id: "tc1", name: "read", arguments: JSON.stringify({ path: "src/auth/oauth.ts" }) },
          ],
        },
      },
    }],
    [3, {
      seq: 3,
      type: "tool/result",
      data: {
        message: {
          role: "tool",
          toolCallId: "tc1",
          name: "read",
          content: [{ type: "text", text: padding }],
        },
      },
    }],
    [4, { seq: 4, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "Updated refreshOAuthToken expiry handling." }] } } }],
  ]);

  return {
    id: "sess-1",
    surface: { nodes: [0, 1, 2, 3, 4] },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (ev) => ev?.data?.message ?? null,
  };
}

test("steak-ultracompress is registered in cordis.patch.yml", () => {
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  assert.match(patch, /id:\s*steak-ultracompress/);
  assert.match(patch, /name:\s*\.\/plugins\/ultracompress\.js/);
});

test("findBalancedPriorSpan skips system head and stops at balanced tool boundary", () => {
  const session = makeMockSession();
  const span = findBalancedPriorSpan(session);
  assert.deepEqual(span, { start: 1, end: 4, seqs: [1, 2, 3, 4] });
});

test("dshMessagesToEntries converts user, assistant, tool, and compact-checkpoint messages", () => {
  const entries = dshMessagesToEntries([
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "checkpoint" }], source: { kind: "compact-checkpoint" } },
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", arguments: '{"cmd":"ls"}' }] },
    { role: "tool", toolCallId: "c1", name: "bash", content: "README.md" },
  ]);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].type, "compaction");
  assert.equal(entries[1].message.role, "user");
  assert.equal(entries[2].message.content[0].type, "toolCall");
  assert.equal(entries[3].message.role, "toolResult");
});

test("extractIncomingUserPrompt reads only user-sourced messages", () => {
  assert.equal(
    extractIncomingUserPrompt([
      { role: "user", source: { kind: "runtime-context" }, content: "env info" },
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Write a SQL query" }] },
    ]),
    "Write a SQL query",
  );
});

test("agy ACP promptText includes compact-checkpoint only when starting fresh", () => {
  const msgs = [
    { role: "user", source: { kind: "compact-checkpoint" }, content: [{ type: "text", text: "[Session Goal]\n- auth" }] },
    { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Write a CSV parser" }] },
  ];
  const fresh = promptText(msgs, { includeCheckpoint: true });
  assert.match(fresh, /\[Session Goal\]/);
  assert.match(fresh, /Write a CSV parser/);
  const ongoing = promptText(msgs, { includeCheckpoint: false });
  assert.doesNotMatch(ongoing, /\[Session Goal\]/);
  assert.match(ongoing, /Write a CSV parser/);
});

test("steak-ultracompress auto-compresses unrelated tasks and skips related follow-ups", { skip: !existsSync(RELEASE_BIN) }, async () => {
  const session = makeMockSession();
  const compactCalls = [];
  let llmFallbackCalls = 0;

  const compaction = {
    async summarize() {
      llmFallbackCalls += 1;
      return { summary: [{ type: "text", text: "llm-fallback" }], provider: "mock", model: "mock" };
    },
    async compactRegion(start, end, agent, signal) {
      const sum = await this.summarize({ messages: [] }, agent, signal);
      compactCalls.push({ start, end, summary: sum.summary[0].text, provider: sum.provider });
      return { shadowedSeqs: [1, 2, 3, 4] };
    },
  };

  let preStepHandler = null;
  const ctx = {
    compaction,
    tokenMeter: { measure: () => ({ totalTokens: 2600 }) },
    logger: { info: () => {}, warn: () => {} },
    on(event, handler) {
      if (event === "agent/pre-step") preStepHandler = handler;
    },
  };

  apply(ctx, { ultracompressBin: RELEASE_BIN });
  assert.ok(preStepHandler, "agent/pre-step listener registered");

  const agent = { session };
  const signal = new AbortController().signal;

  // 1. Related follow-up MUST NOT compact
  await preStepHandler(
    {
      agent,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Also add unit tests for refreshOAuthToken expiry" }] }],
      signal,
    },
    async () => ({ kind: "enter" }),
  );
  assert.equal(compactCalls.length, 0);
  assert.equal(llmFallbackCalls, 0);

  // 2. Unrelated new task MUST auto-compress deterministically (zero LLM call)
  await preStepHandler(
    {
      agent,
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Write a Python script to parse monthly sales CSV files and plot a Matplotlib histogram" }] }],
      signal,
    },
    async () => ({ kind: "enter" }),
  );
  assert.equal(compactCalls.length, 1);
  assert.equal(compactCalls[0].start, 1);
  assert.equal(compactCalls[0].end, 4);
  assert.equal(compactCalls[0].provider, "ultracompress");
  assert.match(compactCalls[0].summary, /src\/auth\/oauth\.ts/);
  assert.equal(llmFallbackCalls, 0);
});
