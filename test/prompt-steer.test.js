import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { apply, installPromptSteer } from "../plugins/prompt-steer.js";

const ROOT = new URL("..", import.meta.url).pathname;

test("prompt-steer routes busy user followups to steer() while preserving idle and non-user followups", () => {
  const calls = [];
  const abort = new AbortController();
  const agent = {
    status: "running",
    phase: { kind: "running", abort },
    followup(msg) { calls.push({ via: "followup", msg }); },
    steer(msg) { calls.push({ via: "steer", msg }); },
  };
  assert.equal(installPromptSteer(agent), true);
  assert.equal(installPromptSteer(agent), false, "wrapping is idempotent");

  // Running + user message -> steered immediately on next-step
  const userMsg = { role: "user", content: [{ type: "text", text: "switch to X" }], source: { kind: "user" } };
  agent.followup(userMsg);
  assert.equal(calls.at(-1).via, "steer");

  // Running + non-user message -> stays followup
  const sysMsg = { role: "user", content: [{ type: "text", text: "note" }], source: { kind: "system" } };
  agent.followup(sysMsg);
  assert.equal(calls.at(-1).via, "followup");

  // Aborting turn -> stays followup so wake-after-abort semantics stay intact
  abort.abort();
  agent.followup(userMsg);
  assert.equal(calls.at(-1).via, "followup");

  // Idle -> stays followup to open a normal turn
  agent.status = "idle";
  agent.phase = { kind: "idle" };
  agent.followup(userMsg);
  assert.equal(calls.at(-1).via, "followup");
});

test("prompt-steer hooks agent/created and is registered in cordis.patch.yml", () => {
  const handlers = new Map();
  const ctx = {
    on(event, fn) { handlers.set(event, fn); },
  };
  apply(ctx);
  assert.equal(handlers.has("agent/created"), true);

  let steered = false;
  const agent = {
    status: "running",
    phase: { kind: "running", abort: new AbortController() },
    followup() {},
    steer() { steered = true; },
  };
  handlers.get("agent/created")({ agent });
  agent.followup({ source: { kind: "user" } });
  assert.equal(steered, true);

  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  assert.match(patch, /id:\s*steak-prompt-steer/);
});

test("prompt-steer declares inject=['agents'] and never accesses undeclared properties on a strict Cordis-like proxy", () => {
  const handlers = new Map();
  const strictCtx = new Proxy(
    {
      get(key) { return key === "agents" ? undefined : undefined; },
      on(event, fn) { handlers.set(event, fn); },
    },
    {
      get(target, prop, receiver) {
        if (prop === "agents") throw new Error('cannot get property "agents" without inject');
        return Reflect.get(target, prop, receiver);
      },
    },
  );
  assert.doesNotThrow(() => apply(strictCtx));
  assert.equal(handlers.has("agent/created"), true);
});
