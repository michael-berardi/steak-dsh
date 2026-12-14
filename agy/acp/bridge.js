/**
 * A per-session loopback MCP server. The agent never gets a tool executor here: every tools/call is handed to the
 * owner (the ACP session), which parks it until Steak DSH's own harness has run the tool through its approval and
 * owned-path pipeline and sent the result back. The listener is 127.0.0.1 only, on an ephemeral port, with a random
 * per-session bearer token compared in constant time. Closing the session closes the listener.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const MAX_BODY = 1_048_576;
export const MCP_SERVER_NAME = "steak-dsh-tools";
/** agy spills non-error MCP tools/call text above 10 KiB (10,240 B) to disk, wiping the inline output. */
export const AGY_MCP_MAX_TEXT_BYTES = 9_800;
/** Cap single shell/bash calls safely below agy's ~180 s HTTP MCP client timeout. */
export const AGY_MCP_BASH_MAX_TIMEOUT_S = 165;

const SHELL_TOOL_RE = /^(?:bash|shell|run_shell|execute_shell|exec)$/i;

function parsePositiveLimit(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n > 0 ? Math.floor(n) : 0;
}

function headUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0 || !text) return "";
  if (text.length <= maxBytes && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return text.slice(0, end);
}

function tailUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0 || !text) return "";
  if (text.length <= maxBytes && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    let step = 1;
    if (i >= 2) {
      const lo = text.charCodeAt(i - 1);
      const hi = text.charCodeAt(i - 2);
      if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) step = 2;
    }
    const ch = text.slice(i - step, i);
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > maxBytes) break;
    bytes += n;
    i -= step;
  }
  return text.slice(i);
}

/** Keep non-error MCP text responses under agy's 10 KiB spill threshold while preserving head+tail context. */
export function clampMcpText(text, maxBytes = AGY_MCP_MAX_TEXT_BYTES) {
  const s = String(text ?? "");
  if (!maxBytes || maxBytes <= 0 || Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const totalBytes = Buffer.byteLength(s, "utf8");
  const hint = "to stay below agy's 10 KiB MCP limit; pass smaller limit/offset or slice output";
  const markerMaxBytes = Buffer.byteLength(`\n... [${s.length} chars (${totalBytes}B total) omitted ${hint}] ...\n`, "utf8");
  const avail = Math.max(0, maxBytes - markerMaxBytes);
  if (avail <= 0) return headUtf8Bytes(`... [${s.length} chars (${totalBytes}B total) omitted ${hint}] ...`, maxBytes);
  const headBudget = Math.floor(avail * 0.6);
  const tailBudget = Math.max(0, avail - headBudget);
  const head = headUtf8Bytes(s, headBudget);
  let tail = tailUtf8Bytes(s, tailBudget);
  if (head.length + tail.length >= s.length) tail = tailUtf8Bytes(tail, Math.max(0, tailBudget - 16));
  const omitted = Math.max(0, s.length - head.length - tail.length);
  return `${head}\n... [${omitted} chars (${totalBytes}B total) omitted ${hint}] ...\n${tail}`;
}

/** Clamp shell/bash timeout arguments so commands finish cleanly before agy's ~180 s HTTP MCP deadline. */
export function clampShellArgs(toolName, args, maxTimeoutS = AGY_MCP_BASH_MAX_TIMEOUT_S) {
  if (!SHELL_TOOL_RE.test(String(toolName ?? "")) || !maxTimeoutS || maxTimeoutS <= 0 || !args || typeof args !== "object") {
    return { args, clamped: false };
  }
  const out = { ...args };
  let clamped = false;
  if ("timeout_ms" in out || "timeoutMs" in out) {
    const key = "timeout_ms" in out ? "timeout_ms" : "timeoutMs";
    const n = Number(out[key]);
    if (Number.isFinite(n) && n > maxTimeoutS * 1000) { out[key] = maxTimeoutS * 1000; clamped = true; }
  } else if ("timeout_s" in out || "timeout" in out) {
    const key = "timeout_s" in out ? "timeout_s" : "timeout";
    const n = Number(out[key]);
    if (Number.isFinite(n) && n > maxTimeoutS) { out[key] = maxTimeoutS; clamped = true; }
  }
  return { args: out, clamped };
}

/** DSH tool definitions -> MCP tools/list rows (a fresh array; inputSchema is the harness's parameter schema). */
export function mcpTools(tools, maxBashTimeoutS = AGY_MCP_BASH_MAX_TIMEOUT_S) {
  return (Array.isArray(tools) ? tools : [])
    .filter((tool) => typeof tool?.name === "string" && tool.name)
    .map((tool) => {
      let inputSchema = tool.parameters ?? tool.inputSchema ?? { type: "object", properties: {} };
      if (SHELL_TOOL_RE.test(tool.name) && maxBashTimeoutS > 0 && inputSchema?.properties && typeof inputSchema.properties === "object") {
        const props = { ...inputSchema.properties };
        let touched = false;
        for (const key of ["timeout", "timeout_s"]) {
          if (props[key] && typeof props[key] === "object") {
            props[key] = { ...props[key], maximum: maxBashTimeoutS, description: `Timeout in seconds (max ${maxBashTimeoutS}; run longer jobs detached)` };
            touched = true;
          }
        }
        if (touched) inputSchema = { ...inputSchema, properties: props };
      }
      return {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema,
      };
    });
}

const digest = (value) => createHash("sha256").update(String(value)).digest();
const json = (res, id, result) => {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
};
const bodyOnly = (res, id, result) => {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result });
  res.end(body);
};
const sseEvent = (res, payload) => {
  if (!res.writableEnded && !res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
};
const failure = (res, id, code, message) => {
  const body = JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
};

/**
 * @param {{tools?: Array, onCall?: (call: {name: string, arguments: object}) => Promise<object>, log?: (message: string) => void, maxTextBytes?: number, maxBashTimeoutS?: number, env?: NodeJS.ProcessEnv}} [settings]
 */
export function createMcpBridge({ tools = [], onCall, log, maxTextBytes, maxBashTimeoutS, env = process.env } = {}) {
  const effectiveMaxTextBytes = parsePositiveLimit(maxTextBytes ?? env?.STEAK_DSH_AGY_MCP_MAX_TEXT_BYTES, AGY_MCP_MAX_TEXT_BYTES);
  const effectiveMaxBashTimeoutS = parsePositiveLimit(maxBashTimeoutS ?? env?.STEAK_DSH_AGY_MCP_BASH_MAX_TIMEOUT_S, AGY_MCP_BASH_MAX_TIMEOUT_S);
  let advertised = mcpTools(tools, effectiveMaxBashTimeoutS);
  let lastListedKey = "";
  const listKey = (rows) => rows.map((t) => t.name).sort().join(",");
  let server;
  let token = "";
  let closed = false;
  const sockets = new Set();
  const expected = () => digest(token);

  function authorized(req) {
    const header = req.headers.authorization ?? "";
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    // Hash both sides so timingSafeEqual always compares equal-length buffers, whatever the caller sent.
    return timingSafeEqual(digest(header.slice(7)), expected());
  }

  async function handle(req, res) {
    if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }); res.end(); return; }
    if (!authorized(req)) { res.writeHead(401, { "www-authenticate": "Bearer" }); res.end(); return; }
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) { res.writeHead(413); res.end(); return; }
    }
    let message;
    try { message = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") { res.writeHead(400); res.end(); return; }
    const id = message.id ?? null;
    switch (message.method) {
      case "initialize":
        json(res, id, {
          protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
        });
        return;
      case "notifications/initialized":
      case "notifications/cancelled":
        json(res, id, {});
        return;
      case "ping":
        json(res, id, {});
        return;
      case "tools/list":
        lastListedKey = listKey(advertised);
        json(res, id, { tools: advertised.map((tool) => ({ ...tool })) });
        return;
      case "tools/call": {
        const name = message.params?.name;
        if (!advertised.some((tool) => tool.name === name)) {
          failure(res, id, -32602, `unknown Steak DSH tool "${String(name)}"`);
          return;
        }
        const wantsSse = String(req.headers.accept ?? "").toLowerCase().includes("text/event-stream");
        if (wantsSse) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
          res.flushHeaders?.();
        } else {
          // Flush HTTP headers before the (possibly long) harness round trip. agy's HTTP MCP client drops a
          // request with no headers after ~60 s; periodic whitespace keeps the chunked response alive.
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache", "x-accel-buffering": "no" });
        }
        const keepAlive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(wantsSse ? ": keepalive\n\n" : "\n");
        }, 15_000);
        keepAlive.unref?.();
        const rawArgs = message.params?.arguments ?? {};
        const { args } = clampShellArgs(name, rawArgs, effectiveMaxBashTimeoutS);
        try {
          const answer = await onCall?.({ name, arguments: args });
          clearInterval(keepAlive);
          const isError = Boolean(answer?.isError);
          const rawText = typeof answer?.text === "string" ? answer.text : "tool finished";
          const finalText = !isError && effectiveMaxTextBytes > 0 ? clampMcpText(rawText, effectiveMaxTextBytes) : rawText;
          const content = [{ type: "text", text: finalText }];
          if (Array.isArray(answer?.images)) {
            for (const img of answer.images) {
              if (img && typeof img.data === "string" && img.data) {
                content.push({ type: "image", data: img.data, mimeType: img.mimeType || img.mime || "image/png" });
              }
            }
          }
          const resultPayload = { content, ...(isError ? { isError: true } : {}) };
          if (wantsSse) {
            const nextKey = listKey(advertised);
            if (lastListedKey && nextKey !== lastListedKey) {
              lastListedKey = nextKey;
              sseEvent(res, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
            }
            sseEvent(res, { jsonrpc: "2.0", id, result: resultPayload });
            res.end();
          } else {
            bodyOnly(res, id, resultPayload);
          }
        } catch (error) {
          clearInterval(keepAlive);
          const errPayload = { content: [{ type: "text", text: error?.message ?? String(error) }], isError: true };
          if (wantsSse) {
            sseEvent(res, { jsonrpc: "2.0", id, result: errPayload });
            res.end();
          } else {
            bodyOnly(res, id, errPayload);
          }
        }
        return;
      }
      default:
        failure(res, id, -32601, `method not found: ${message.method}`);
    }
  }

  return {
    /** Start listening. Never published outside loopback; the port is chosen by the OS. */
    start() {
      if (closed) throw new Error("MCP bridge is closed");
      return new Promise((resolve, reject) => {
        token = randomBytes(32).toString("base64url");
        server = createServer((req, res) => { void handle(req, res).catch((error) => { log?.(`mcp bridge: ${error?.message ?? error}`); if (!res.headersSent) res.writeHead(500); res.end(); }); });
        server.on("connection", (socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve({ type: "http", name: MCP_SERVER_NAME, url: `http://127.0.0.1:${server.address().port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${token}` }] });
        });
      });
    },
    /** Tools can arrive after the session starts (the harness knows them at prompt time). */
    setTools(next) { advertised = mcpTools(next, effectiveMaxBashTimeoutS); },
    get token() { return token; },
    get url() { return server?.address()?.port ? `http://127.0.0.1:${server.address().port}/mcp` : undefined; },
    close() {
      closed = true;
      if (!server) return Promise.resolve();
      return new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
