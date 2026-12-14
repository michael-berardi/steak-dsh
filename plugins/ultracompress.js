/**
 * UltraCompress deterministic compaction and automatic topic-shift auto-compress for Steak DSH.
 *
 * - Replaces LLM-based compaction summarization with zero-LLM UltraCompress VCC briefs when the
 *   `ultracompress` binary is available (gracefully falling back to the host summarizer otherwise).
 * - Automatically compresses unrelated prior context on `agent/pre-step` whenever a new user task
 *   is unrelated to the prior conversation and prior history is large enough to save tokens.
 * - Zero schema cost, zero token overhead, best-effort (never breaks a turn if binary is absent).
 */
import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, sep } from "node:path";

export const name = "steak-ultracompress";
export const inject = ["compaction", "tokenMeter"];

export const DEFAULT_AUTO_COMPRESS = Object.freeze({
  enabled: true,
  minPriorTokens: 1500,
  minPriorTurns: 1,
  threshold: 0.65,
  minNewPromptTokens: 3,
  maxWeightedContainment: 0.20,
  minSavingsPct: 25,
  summaryMaxBytes: 8192,
});

function isEnvDisabled(env = process.env) {
  for (const key of ["STEAK_DSH_AUTO_COMPRESS", "ULTRACOMPRESS_AUTO_COMPRESS"]) {
    const raw = env[key]?.trim().toLowerCase();
    if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return true;
  }
  return false;
}

function isExecutableFile(candidate) {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Resolve the UltraCompress CLI binary: env -> config -> managed -> local -> cargo -> PATH. */
export function resolveUltraCompressBin(config = {}, env = process.env) {
  const home = homedir();
  const candidates = [];
  if (env.ULTRACOMPRESS_BIN) candidates.push(env.ULTRACOMPRESS_BIN);
  if (typeof config.ultracompressBin === "string" && config.ultracompressBin.trim()) {
    candidates.push(config.ultracompressBin.trim().replace(/^~(?=\/|$)/, home));
  }
  candidates.push(join(home, ".ultraterm", "bin", "ultracompress"));
  candidates.push(join(home, ".ultracompress", "ultracompress"));
  candidates.push(join(home, ".local", "bin", "ultracompress"));
  candidates.push(join(home, ".cargo", "bin", "ultracompress"));
  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = join(dir, `ultracompress${ext}`);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

/** Invoke the `ultracompress` binary asynchronously with JSON on stdin. */
export function runUltraCompress(bin, args, payload, timeoutMs = 15_000, env = process.env) {
  return new Promise((resolve) => {
    if (!bin) {
      resolve({ ok: false, error: "binary unavailable" });
      return;
    }
    const child = execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...env, ULTRACOMPRESS_NO_UPDATE_CHECK: "1" },
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: stderr?.trim() || error.message });
          return;
        }
        try {
          resolve({ ok: true, data: JSON.parse(stdout) });
        } catch (parseErr) {
          resolve({ ok: false, error: `bad JSON from ultracompress: ${parseErr.message}` });
        }
      },
    );
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch (writeErr) {
      resolve({ ok: false, error: writeErr.message });
    }
  });
}

function blockText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const b of content) {
    if (typeof b === "string") parts.push(b);
    else if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

/** Convert DSH derived messages to UltraCompress session-entry JSON shapes. */
export function dshMessagesToEntries(messages) {
  const entries = [];
  let idx = 0;
  for (const msg of messages ?? []) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role;
    if (role === "system") continue;
    idx += 1;
    const id = `m${idx}`;
    if (role === "tool" || role === "tool_result" || role === "toolResult") {
      entries.push({
        type: "message",
        id,
        message: {
          role: "toolResult",
          toolCallId: String(msg.toolCallId ?? msg.callId ?? ""),
          toolName: String(msg.name ?? msg.toolName ?? ""),
          isError: Boolean(msg.isError),
          content: [{ type: "text", text: blockText(msg.content) }],
        },
      });
      continue;
    }
    if (role === "assistant") {
      const blocks = [];
      if (typeof msg.content === "string") {
        if (msg.content) blocks.push({ type: "text", text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (!b || typeof b !== "object") continue;
          if (b.type === "text" && typeof b.text === "string") {
            blocks.push({ type: "text", text: b.text });
          } else if (b.type === "tool-call" || b.type === "toolCall" || b.type === "tool_use") {
            let parsedArgs = b.arguments ?? b.input ?? {};
            if (typeof parsedArgs === "string") {
              try { parsedArgs = JSON.parse(parsedArgs); } catch { parsedArgs = { raw: parsedArgs }; }
            }
            blocks.push({
              type: "toolCall",
              id: String(b.id ?? ""),
              name: String(b.name ?? ""),
              arguments: parsedArgs,
            });
          }
        }
      }
      entries.push({
        type: "message",
        id,
        message: { role: "assistant", content: blocks },
      });
      continue;
    }
    if (role === "user") {
      const text = blockText(msg.content);
      if (msg.source?.kind === "compact-checkpoint") {
        entries.push({
          type: "compaction",
          id,
          firstKeptEntryId: "",
          summary: text,
        });
      } else {
        entries.push({
          type: "message",
          id,
          message: { role: "user", content: [{ type: "text", text }] },
        });
      }
    }
  }
  return entries;
}

/** Extract user-authored prompt text from incoming pre-step `claimed` messages. */
export function extractIncomingUserPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const parts = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const isUserSource = m.source?.kind === "user";
    if (!isUserSource) continue;
    const text = blockText(m.content ?? m.message?.content).trim();
    if (text) parts.push(text);
  }
  return parts.join("\n\n").trim();
}

/**
 * Find the largest balanced compaction span `[firstIdx..endIdx]` on `session.surface.nodes`
 * (skipping a leading `system/message` head).
 */
export function findBalancedPriorSpan(session) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const firstEvent = session.eventAt(nodes[0]);
  const firstIdx = firstEvent?.type === "system/message" ? 1 : 0;
  if (firstIdx >= nodes.length) return null;

  let openCalls = 0;
  let lastBalancedIdx = -1;
  for (let i = firstIdx; i < nodes.length; i++) {
    const ev = session.eventAt(nodes[i]);
    if (!ev) return null;
    if (ev.type === "assistant/message") {
      const blocks = ev.data?.message?.content;
      if (Array.isArray(blocks)) {
        openCalls += blocks.filter((b) => b?.type === "tool-call").length;
      }
    } else if (ev.type === "tool/result") {
      openCalls -= 1;
    }
    if (openCalls < 0) return null;
    if (openCalls === 0) lastBalancedIdx = i;
  }
  if (lastBalancedIdx < firstIdx) return null;
  return {
    start: nodes[firstIdx],
    end: nodes[lastBalancedIdx],
    seqs: nodes.slice(firstIdx, lastBalancedIdx + 1),
  };
}

function normalizeConfig(raw = {}) {
  const out = { ...DEFAULT_AUTO_COMPRESS };
  if (!raw || typeof raw !== "object") return out;
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  if (typeof raw.minPriorTokens === "number" && Number.isFinite(raw.minPriorTokens)) {
    out.minPriorTokens = Math.max(200, Math.floor(raw.minPriorTokens));
  }
  if (typeof raw.minPriorTurns === "number" && Number.isFinite(raw.minPriorTurns)) {
    out.minPriorTurns = Math.max(1, Math.floor(raw.minPriorTurns));
  }
  if (typeof raw.threshold === "number" && Number.isFinite(raw.threshold)) {
    out.threshold = Math.max(0.1, Math.min(0.99, raw.threshold));
  }
  if (typeof raw.minNewPromptTokens === "number" && Number.isFinite(raw.minNewPromptTokens)) {
    out.minNewPromptTokens = Math.max(1, Math.floor(raw.minNewPromptTokens));
  }
  if (typeof raw.maxWeightedContainment === "number" && Number.isFinite(raw.maxWeightedContainment)) {
    out.maxWeightedContainment = Math.max(0.05, Math.min(0.8, raw.maxWeightedContainment));
  }
  if (typeof raw.minSavingsPct === "number" && Number.isFinite(raw.minSavingsPct)) {
    out.minSavingsPct = Math.max(0, Math.min(95, raw.minSavingsPct));
  }
  if (typeof raw.summaryMaxBytes === "number" && Number.isFinite(raw.summaryMaxBytes)) {
    out.summaryMaxBytes = Math.max(1024, Math.min(65536, Math.floor(raw.summaryMaxBytes)));
  }
  return out;
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const bin = resolveUltraCompressBin(rawConfig);
  if (!bin) return;

  const compaction = typeof ctx.get === "function" ? ctx.get("compaction") : ctx.compaction;
  if (!compaction || typeof compaction.summarize !== "function") return;

  // Precomputed VCC briefs from `agent/pre-step` topic-shift auto-compress so
  // `compactRegion()` reuses the exact brief without spawning the CLI twice.
  const precomputed = new WeakMap();

  // 1. Wrap `compaction.summarize` so manual /compact, pressure compaction,
  //    overflow recovery, and auto-compress all produce deterministic zero-LLM VCC briefs.
  const origSummarize = compaction.summarize.bind(compaction);
  compaction.summarize = async function ultraCompressSummarize(input, agent, signal) {
    const cached = agent?.session ? precomputed.get(agent.session) : undefined;
    if (cached) {
      precomputed.delete(agent.session);
      return {
        summary: [{ type: "text", text: cached }],
        provider: "ultracompress",
        model: "vcc-deterministic",
      };
    }
    if (signal?.aborted) return origSummarize(input, agent, signal);
    const entries = dshMessagesToEntries(input?.messages ?? []);
    if (entries.length === 0) return origSummarize(input, agent, signal);
    const res = await runUltraCompress(
      bin,
      ["compact", "--policy", "vcc", "--vision", "off", "--keep", "0"],
      {
        entries,
        policy: "vcc",
        vision: "off",
        keepUserTurns: 0,
        smartKeepTail: false,
        summaryMaxBytes: config.summaryMaxBytes,
      },
      20_000,
    );
    if (res.ok && typeof res.data?.summary === "string" && res.data.summary.trim().length > 0) {
      return {
        summary: [{ type: "text", text: res.data.summary }],
        provider: "ultracompress",
        model: "vcc-deterministic",
      };
    }
    return origSummarize(input, agent, signal);
  };

  // 2. Automatic topic-shift auto-compress on `agent/pre-step`.
  if (!config.enabled || isEnvDisabled()) return;

  ctx.on(
    "agent/pre-step",
    async ({ agent, messages, signal }, next) => {
      if (signal?.aborted || !agent?.session || typeof compaction.compactRegion !== "function") {
        return next();
      }
      const newPrompt = extractIncomingUserPrompt(messages);
      if (!newPrompt || newPrompt.startsWith("/")) return next();

      const span = findBalancedPriorSpan(agent.session);
      if (!span || span.seqs.length < 2) return next();

      const derived = span.seqs
        .map((seq) => {
          const ev = agent.session.eventAt(seq);
          return ev ? agent.session.deriveEventMessage(ev) : null;
        })
        .filter((m) => m !== null);

      const entries = dshMessagesToEntries(derived);
      if (entries.length < 2) return next();

      let tokensBefore;
      try {
        const meter = typeof ctx.get === "function" ? ctx.get("tokenMeter") : ctx.tokenMeter;
        const measured = meter?.measure?.(agent.session);
        if (typeof measured?.totalTokens === "number" && measured.totalTokens > 0) {
          tokensBefore = measured.totalTokens;
        }
      } catch {}

      const res = await runUltraCompress(
        bin,
        ["auto-compress"],
        {
          entries,
          newPrompt,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          policy: "vcc",
          vision: "off",
          summaryMaxBytes: config.summaryMaxBytes,
          autoCompress: {
            enabled: config.enabled,
            minPriorTokens: config.minPriorTokens,
            minPriorTurns: config.minPriorTurns,
            threshold: config.threshold,
            minNewPromptTokens: config.minNewPromptTokens,
            maxWeightedContainment: config.maxWeightedContainment,
            minSavingsPct: config.minSavingsPct,
          },
        },
        15_000,
      );

      if (res.ok && res.data?.should_compress && typeof res.data?.compacted?.summary === "string") {
        precomputed.set(agent.session, res.data.compacted.summary);
        try {
          const committed = await compaction.compactRegion(span.start, span.end, agent, signal);
          const stats = res.data.compacted.stats;
          ctx.logger?.info?.(
            `ultracompress auto-compress (${res.data.decision?.reason ?? "unrelated_task"}): ` +
              `shadowed ${committed?.shadowedSeqs?.length ?? span.seqs.length} nodes ` +
              `(${stats?.tokens_before_est ?? "?"} -> ${stats?.tokens_after_est ?? "?"} tok, -${Math.round(stats?.savings_pct ?? 0)}%)`,
          );
        } catch (err) {
          precomputed.delete(agent.session);
          ctx.logger?.warn?.(`ultracompress auto-compress skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return next();
    },
    { prepend: true },
  );
}
