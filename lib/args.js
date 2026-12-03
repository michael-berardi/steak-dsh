/** Flag parsing for `steak-dsh run`, `steak-dsh chat` and `steak-dsh tui`. Bad flags are named UsageErrors (exit 2). */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { REMOVED_LINE } from "../agy/legacy.js";
import { UsageError } from "./errors.js";
import { parseModelSpec } from "./model-spec.js";

const VALUE_FLAGS = new Set([
  "--model", "--base-url", "--api", "--key-env", "--context-window", "--effort", "--compat",
  "--permission", "--approval-policy", "--add-dir", "--owned-path", "--session-id", "--patch", "--verify",
  "--idle-timeout",
]);
const BOOL_FLAGS = new Set(["--no-shell", "--no-subagents", "--no-finish-guard", "--json", "--stock", "--long"]);
const APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);
const PERMISSIONS = new Set(["read-only", "workspace-write", "danger-full-access"]);
/** Environment variable for the headless --json idle-stream watchdog (seconds). */
export const IDLE_TIMEOUT_ENV = "STEAK_DSH_IDLE_TIMEOUT_SEC";
const MAX_IDLE_TIMEOUT_SEC = 2_147_483; // fits in Node's 32-bit setTimeout limit (2147483647 ms)
const POSITIVE_DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

/** Parse a positive finite number of seconds for the idle-stream watchdog. */
export function parseIdleTimeoutSec(raw, source = "--idle-timeout") {
  const text = typeof raw === "string" ? raw.trim() : "";
  const value = POSITIVE_DECIMAL.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(value) || value <= 0 || value > MAX_IDLE_TIMEOUT_SEC) {
    throw new UsageError(`${source} must be a positive number of seconds (at most ${MAX_IDLE_TIMEOUT_SEC}), got "${raw}"`);
  }
  return value;
}
/**
 * The harness's own approval policies (dsh `--approval-policy`). `never`: nothing is ever asked, and a call that
 * needs approval (a sandbox escalation) is refused. `ask`: such a call waits for a human answer.
 */
export const APPROVAL_POLICIES = new Set(["never", "ask"]);
export const DEFAULT_APPROVAL_POLICY = "never";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The model routes the bundle adds: each runs on a login or CLI already on this machine, so it needs no --base-url, --api or --key-env. */
export const CLI_ROUTE_PROVIDER = "claude-code";
export const LOGIN_ROUTE_PROVIDER = "openai-codex";
export const AGY_ROUTE_PROVIDER = "agy";
/** The route that runs on a local model managed by Steak Pi (`steak-pi local`): the launcher declares its endpoint itself. */
export const LOCAL_ROUTE_PROVIDER = "local";
export const BUNDLE_ROUTE_PROVIDERS = new Set([CLI_ROUTE_PROVIDER, LOGIN_ROUTE_PROVIDER, AGY_ROUTE_PROVIDER]);

/**
 * Parse options up to the first positional word; everything after it (or after `--`) is the task.
 * Returns { options, task }. `allowTask: false` (chat, tui) rejects positional words; `command` names the command in that error.
 */
export function parseOptions(argv, { allowTask = true, command = "chat", env = process.env } = {}) {
  const o = {
    model: undefined, provider: undefined, baseUrl: undefined, api: undefined, keyEnv: undefined,
    contextWindow: undefined, effort: undefined, effortWire: undefined, compat: undefined,
    permission: "danger-full-access", approvalPolicy: DEFAULT_APPROVAL_POLICY, addDirs: [], ownedPaths: [], sessionId: undefined,
    json: false, patches: [], stock: false, noShell: false, noSubagents: false, noFinishGuard: false, verify: undefined, long: false, idleTimeoutSec: undefined,
  };
  const task = [];
  let positional = false;
  let effortWireSpelling; // the raw <level>=<wire> value, when that spelling was used
  let idleTimeoutFromFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (positional || arg === "-" || !arg.startsWith("--")) {
      task.push(arg);
      positional = true;
      continue;
    }
    if (arg === "--") { positional = true; continue; }
    if (BOOL_FLAGS.has(arg)) {
      if (arg === "--no-shell") o.noShell = true;
      if (arg === "--no-subagents") o.noSubagents = true;
      if (arg === "--no-finish-guard") o.noFinishGuard = true;
      if (arg === "--json") o.json = true;
      if (arg === "--stock") o.stock = true;
      if (arg === "--long") o.long = true;
      continue;
    }
    if (!VALUE_FLAGS.has(arg)) throw new UsageError(`unknown option ${arg}`);
    const value = argv[++i];
    if (value === undefined) throw new UsageError(`option ${arg} needs a value`);
    switch (arg) {
      case "--model": {
        const parsed = parseModelSpec(value);
        if (!parsed) {
          throw new UsageError(`--model must be <provider>/<model-id>, got "${value}"`);
        }
        o.provider = parsed.provider;
        o.model = parsed.model; // the model id may itself contain slashes
        break;
      }
      case "--base-url": {
        let parsed;
        try { parsed = new URL(value); } catch { parsed = undefined; }
        if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
          throw new UsageError(`--base-url must be an http(s) URL, got "${value}"`);
        }
        o.baseUrl = value;
        break;
      }
      case "--api":
        if (!APIS.has(value)) throw new UsageError(`--api must be one of ${[...APIS].join(", ")}, got "${value}"`);
        o.api = value;
        break;
      case "--key-env":
        if (!ENV_NAME.test(value)) throw new UsageError(`--key-env must be an environment variable NAME, got "${value}"`);
        o.keyEnv = value;
        break;
      case "--context-window":
        if (!/^\d+$/.test(value) || Number(value) <= 0) throw new UsageError(`--context-window must be a positive integer, got "${value}"`);
        o.contextWindow = Number(value);
        break;
      case "--effort": {
        // <level> or <level>=<wire value>, for gateways that spell a level differently on the wire.
        const eq = value.indexOf("=");
        o.effort = eq < 0 ? value : value.slice(0, eq);
        o.effortWire = eq < 0 ? value : value.slice(eq + 1);
        if (eq >= 0) effortWireSpelling = value;
        if (!/^[a-z]+$/.test(o.effort) || !o.effortWire) throw new UsageError(`--effort must be <level> or <level>=<wire value>, got "${value}"`);
        break;
      }
      case "--compat": {
        let parsed;
        try { parsed = JSON.parse(value); } catch (error) { throw new UsageError(`--compat is not valid JSON: ${error.message}`); }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new UsageError("--compat must be a JSON object");
        }
        o.compat = parsed;
        break;
      }
      case "--permission":
        if (!PERMISSIONS.has(value)) throw new UsageError(`--permission must be one of ${[...PERMISSIONS].join(", ")}, got "${value}"`);
        o.permission = value;
        break;
      case "--approval-policy":
        if (!APPROVAL_POLICIES.has(value)) throw new UsageError(`--approval-policy must be one of ${[...APPROVAL_POLICIES].join(", ")}, got "${value}"`);
        o.approvalPolicy = value;
        break;
      case "--add-dir":
        if (!isAbsolute(value)) throw new UsageError(`--add-dir must be an absolute path, got "${value}"`);
        o.addDirs.push(value);
        break;
      case "--owned-path":
        if (!isAbsolute(value)) throw new UsageError(`--owned-path must be an absolute path, got "${value}"`);
        o.ownedPaths.push(value);
        break;
      case "--session-id":
        if (!value.trim()) throw new UsageError("--session-id must be non-empty");
        o.sessionId = value;
        break;
      case "--patch":
        if (!existsSync(value)) throw new UsageError(`--patch file not found: ${value}`);
        o.patches.push(value);
        break;
      case "--verify": o.verify = value; break;
      case "--idle-timeout":
        o.idleTimeoutSec = parseIdleTimeoutSec(value, "--idle-timeout");
        idleTimeoutFromFlag = true;
        break;
    }
  }
  if (idleTimeoutFromFlag && !allowTask) {
    throw new UsageError(`--idle-timeout applies to run --json only (not ${command})`);
  }
  if (idleTimeoutFromFlag && !o.json) {
    throw new UsageError("--idle-timeout requires --json");
  }
  if (o.idleTimeoutSec === undefined && allowTask && o.json) {
    const rawEnv = env?.[IDLE_TIMEOUT_ENV];
    if (typeof rawEnv === "string" && rawEnv.trim() !== "") {
      o.idleTimeoutSec = parseIdleTimeoutSec(rawEnv, IDLE_TIMEOUT_ENV);
    }
  }
  const local = o.provider === LOCAL_ROUTE_PROVIDER;
  if (local) {
    for (const [flag, present] of [["--base-url", o.baseUrl], ["--api", o.api], ["--key-env", o.keyEnv]]) {
      if (present !== undefined) {
        throw new UsageError(`${flag} cannot be used with --model ${LOCAL_ROUTE_PROVIDER}/...: the local route gets its endpoint from "steak-pi local ensure" and sets a placeholder key itself; to use your own OpenAI-compatible server, name it with another provider, e.g. --model my-server/<id> --base-url ... --api ... --key-env ...`);
      }
    }
  }
  if (o.baseUrl !== undefined) {
    if (o.model === undefined) throw new UsageError("--base-url needs --model <provider>/<model-id> to name the route");
    if (o.api === undefined) throw new UsageError("--base-url needs --api <openai-completions|openai-responses|anthropic-messages>");
    if (o.keyEnv === undefined) throw new UsageError("--base-url needs --key-env <ENV_NAME>");
  }
  for (const [flag, present] of [["--api", o.api], ["--key-env", o.keyEnv], ["--compat", o.compat], ["--context-window", o.contextWindow]]) {
    if (present !== undefined && o.baseUrl === undefined && !(local && flag !== "--api" && flag !== "--key-env")) throw new UsageError(`${flag} only applies to a gateway route; add --base-url (and --model)`);
  }
  if (effortWireSpelling !== undefined && o.baseUrl === undefined && !local) {
    throw new UsageError(`--effort ${effortWireSpelling}: the =<wire> spelling only applies to a declared route; add --base-url (and --model)`);
  }
  if (o.stock && o.verify !== undefined) {
    throw new UsageError("--verify cannot be combined with --stock: verify-after-edit is part of the bundle that --stock leaves out");
  }
  if (o.stock && o.long) {
    throw new UsageError("--long cannot be combined with --stock: the long-work profile switches parts of the bundle that --stock leaves out");
  }
  if (o.long && o.noSubagents) {
    throw new UsageError("--no-subagents cannot be combined with --long: --long preloads the subagent tools");
  }
  if (o.stock && o.noFinishGuard) {
    throw new UsageError("--no-finish-guard cannot be combined with --stock: finish-guard is part of the bundle that --stock leaves out");
  }
  if (o.stock && BUNDLE_ROUTE_PROVIDERS.has(o.provider)) {
    throw new UsageError(`--model ${o.provider}/...: the ${o.provider} route is part of the bundle that --stock leaves out`);
  }
  if (BUNDLE_ROUTE_PROVIDERS.has(o.provider) && o.baseUrl !== undefined) {
    throw new UsageError(`--base-url cannot name the ${o.provider} route: it runs on the local CLI login and takes no endpoint, --api or --key-env`);
  }
  if (!allowTask && task.length > 0) throw new UsageError(`${command} takes no task arguments, got "${task.join(" ")}"`);
  if (allowTask && task.length === 0) throw new UsageError("run needs a task: words, or - to read it from stdin");
  return { options: o, task };
}

/** Refuse before launch when the named key variable is unset. The value itself is never read or printed. */
export function requireKeyEnv(o, env = process.env) {
  if (o.keyEnv !== undefined && !env[o.keyEnv]) {
    throw new UsageError(`--key-env ${o.keyEnv} is unset or empty; export ${o.keyEnv} before running`);
  }
}

/**
 * Shared route-level validation for in-session `/model <provider>/<model-id>` switches (chat and tui).
 * Returns an error message string when the target route cannot be switched to in place, else undefined.
 */
export function validateModelSwitch(currentOptions, parsed) {
  if (currentOptions.provider === LOCAL_ROUTE_PROVIDER || parsed.provider === LOCAL_ROUTE_PROVIDER) {
    return `cannot switch to or from ${LOCAL_ROUTE_PROVIDER}/... inside a session: local models hold a process lease; restart steak-dsh with --model ${parsed.spec}`;
  }
  if (parsed.provider === "antigravity") {
    return REMOVED_LINE.replace(/^steak-dsh: /, "");
  }
  if (currentOptions.stock && BUNDLE_ROUTE_PROVIDERS.has(parsed.provider)) {
    return `--model ${parsed.provider}/...: the ${parsed.provider} route is part of the bundle that --stock leaves out`;
  }
  return undefined;
}
