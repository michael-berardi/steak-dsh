/**
 * Immediate mid-turn steering for DeepSeek Harness: when the operator sends a message while the agent
 * is busy, inject it on the next step (`agent.steer`) instead of waiting until the whole turn ends
 * (`agent.followup`). Zero schema cost, zero token overhead, no change when idle or on non-user events.
 */
export const name = "steak-prompt-steer";
export const inject = ["agents"];

const wrapped = new WeakSet();

function isUserInput(input) {
  return Boolean(input && typeof input === "object" && input.source?.kind === "user");
}

function isActivelyRunning(agent) {
  if (!agent) return false;
  if (agent.status === "running") {
    return !agent.phase?.abort?.signal?.aborted;
  }
  const kind = agent.phase?.kind;
  return Boolean(kind && kind !== "idle" && kind !== "maintenance" && !agent.phase?.abort?.signal?.aborted);
}

/** Wrap one agent's `followup` so user prompts sent while running steer immediately on `next-step`. */
export function installPromptSteer(agent) {
  if (!agent || typeof agent.followup !== "function" || typeof agent.steer !== "function") return false;
  if (wrapped.has(agent)) return false;
  const origFollowup = agent.followup.bind(agent);
  agent.followup = function promptSteerFollowup(input) {
    if (isUserInput(input) && isActivelyRunning(agent)) {
      return agent.steer(input);
    }
    return origFollowup(input);
  };
  wrapped.add(agent);
  return true;
}

export function apply(ctx) {
  const agents = typeof ctx.get === "function" ? ctx.get("agents") : ctx.agents;
  if (agents && typeof agents.list === "function") {
    for (const entry of agents.list() || []) installPromptSteer(entry?.agent ?? entry);
  }
  ctx.on("agent/created", (event) => {
    installPromptSteer(event?.agent ?? event);
  });
}
