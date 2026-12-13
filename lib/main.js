/** Command dispatch, install, doctor, help. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { constants, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseOptions, requireKeyEnv } from "./args.js";
import { chatCommand } from "./chat.js";
import { quietEnv, resolveDsh, versionOf, warnIfOutOfRange } from "./dsh.js";
import { UsageError } from "./errors.js";
import { agyStatus } from "../agy/cli.js";
import { legacyNotice, REMOVED_LINE } from "../agy/legacy.js";
import { doctorLine, tuningLine, withLocalRoute } from "./local.js";
import { modelsCommand } from "./models.js";
import { runCommand } from "./run.js";
import { tuiCommand } from "./tui/index.js";
import { finishSession, startBackgroundUpdate, updateCommand } from "./update.js";
import { satisfies } from "./semver.js";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const HELP = `steak-dsh ${pkg.version}: DeepSeek Harness (dsh) with the Steak DSH bundle.
One profile, no modes: the delegation tools arrive when the model calls more_tools; --long only preloads them.

usage:
  steak-dsh run [options] <task... | ->   one headless task, then exit
  steak-dsh chat [options]                line-based terminal chat (/exit, /new, /model <p>/<m>, Ctrl-C cancels a turn)
  steak-dsh tui [options]                 full-screen terminal UI (needs --model; /model <p>/<m>, /exit, Esc interrupts, Ctrl-C clears or quits)
  steak-dsh models [--json] [--provider <name>]
                                          list what the claude-code, openai-codex and agy routes offer right now, one
                                          provider/model-id per line (read-only; exit 1 when a route does not answer)
  steak-dsh install [--profile <name>]    add this bundle to a dsh profile (default: headless)
  steak-dsh doctor                        check dsh, the bundle and the plugins
  steak-dsh update [--check | --skip | --auto on|off|status | --rollback]
                                          install the newest release, or report (--check exits 0 current, 10 newer,
                                          1 failed), skip it, switch automatic installs, restore the previous release
  steak-dsh --version | --help

run/chat/tui options:
  --model <provider>/<model-id>           model for this run (the id may contain slashes); claude-code/<model> runs on your
                                          logged-in Claude Code CLI and openai-codex/<model> on your Codex CLI's ChatGPT
                                          login (no --base-url or key; see README). agy/<model-id> runs Google's official Antigravity CLI (agy)
                                          on your agy sign-in (ACP with DSH tools when available, else headless; see README;
                                          list ids with steak-dsh models --provider agy)
  --base-url <url>                        declare a gateway route named <provider> (needs --model, --api, --key-env)
  --api <name>                            openai-completions | openai-responses | anthropic-messages
  --key-env <ENV_NAME>                    name of the env var holding the key (never the key itself)
  --context-window <n>                    context window for the declared model
  --model local/<id>                      a local model added with Steak Pi's local manager (steak-pi local add): the launcher
                                          runs "steak-pi local ensure <id>" first and "steak-pi local release <id>" after (see README)
  --effort <level>[=<wire>]               reasoning effort for this run; =<wire> when the gateway spells it differently
  --compat <json object>                  route compatibility switches, e.g. '{"supportsDeveloperRole":false}'
  --permission <preset>                   read-only | workspace-write | danger-full-access (default, no sandbox)
  --approval-policy <never|ask>           never (default): no approval prompt; a call that asks to leave the sandbox is
                                          refused with the preset that would allow it. ask: each such call is put to you
                                          (only tui can answer; run and chat have no one to ask, so it is refused)
  --add-dir <abs path>                    extra writable root, repeatable
  --owned-path <abs path>                 refuse file edits outside these paths, repeatable
  --no-shell                              disable the shell tools (bash, pwsh, jobs) and, unless --verify is given,
                                          verify-after-edit
  --no-subagents                          disable subagent delegation tools (and more_tools)
  --no-finish-guard                       disable the finish guard for this run
  --session-id <id>                       continue a session
  --json                                  dsh NDJSON events on stdout, unchanged (run only)
  --idle-timeout <sec>                    abort run --json after <sec> seconds with no NDJSON output (paused while a tool_call
                                          awaits its tool_result); also via STEAK_DSH_IDLE_TIMEOUT_SEC. Exits 124 with stalled-stream
  --patch <file>                          extra overlay, repeatable, applied last
  --stock                                 skip the Steak DSH bundle (A/B comparisons)
  --verify <command>                      verify-after-edit command for this run
  --long                                  optional preload: subagent, fork and working-directory tools on from the first request
                                          (not needed: the model's more_tools call switches them on when the work needs them)

dsh is found via STEAK_DSH_DSH_BIN, else on PATH. User dsh profiles are never modified by run/chat/tui.
tui drives one "dsh --profile sdk" child over JSON-RPC; --add-dir is not available there. --permission and
--approval-policy are applied before the first prompt of every session and after every restart; the status band shows both.`;

function dshHome(env = process.env) {
  const configured = (env.DSH_HOME ?? "").trim();
  return configured || join(homedir(), ".dsh");
}

function profileManifest(name, env = process.env) {
  try {
    return JSON.parse(readFileSync(join(dshHome(env), "profiles", name, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
}

function spawnInherit(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: "inherit", env: quietEnv(process.env) });
    child.on("error", (error) => reject(new Error(`could not start dsh (${bin}): ${error.message}`)));
    child.on("close", (code, signal) => resolve(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1)));
  });
}

async function installCommand(argv) {
  let profile = "headless";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--profile") {
      profile = argv[++i];
      if (!profile) throw new UsageError("--profile needs a name");
    } else {
      throw new UsageError(`unknown install option ${argv[i]}`);
    }
  }
  const bin = resolveDsh();
  warnIfOutOfRange(bin, pkg.engines.dsh);
  const before = profileManifest(profile)?.dsh?.profile?.bundles ?? [];
  const code = await spawnInherit(bin, ["plugin", "--profile", profile, "add", root]);
  if (code === 0) {
    const after = profileManifest(profile)?.dsh?.profile?.bundles ?? [];
    const added = after.filter((bundle) => !before.includes(bundle));
    process.stdout.write(added.length > 0
      ? `steak-dsh: profile "${profile}" now enables: ${added.join(", ")}\n`
      : `steak-dsh: profile "${profile}" bundles unchanged (${after.join(", ") || "none listed"})\n`);
  }
  return code;
}

async function agyDoctorLine() {
  const status = await agyStatus(process.env);
  if (!status.available) return `agy: not found (only needed for --model agy/<id>); ${status.detail}`;
  if (status.signedIn) return `agy: ${status.path} (installed; signed in; ${status.models} models)`;
  if (status.signedIn === false) return `agy: ${status.path} (installed; NOT signed in): ${status.detail}`;
  return `agy: ${status.path} (installed; sign-in not confirmed): ${status.detail}`;
}

/** The old direct-OAuth route is gone: --model antigravity/... is refused with one line, wherever it is parsed. */
function refuseRemovedRoute(options) {
  if (options.provider === "antigravity") throw new UsageError(REMOVED_LINE.replace(/^steak-dsh: /, ""));
}

async function doctorCommand() {
  const bin = resolveDsh();
  const version = versionOf(bin);
  process.stdout.write(`dsh: ${bin} (${version ?? "version unknown"})\n`);
  if (version === undefined) process.stderr.write("steak-dsh: warning: could not read the dsh version; continuing\n");
  else if (!satisfies(version, pkg.engines.dsh)) {
    process.stderr.write(`steak-dsh: warning: dsh ${version} is outside the supported range "${pkg.engines.dsh}"; continuing\n`);
  }
  const bundle = join(root, "cordis.patch.yml");
  const bundleOk = existsSync(bundle);
  process.stdout.write(`bundle: ${bundle} (${bundleOk ? "present" : "MISSING"})\n`);
  let ok = bundleOk;
  const dir = join(root, "plugins");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".js")).sort()) {
    try {
      const mod = await import(pathToFileURL(join(dir, file)).href);
      if (typeof mod.name !== "string" || !Array.isArray(mod.inject) || typeof mod.apply !== "function") {
        throw new Error("missing named exports name/inject/apply");
      }
      process.stdout.write(`plugin ${file}: ok (${mod.name})\n`);
    } catch (error) {
      ok = false;
      process.stdout.write(`plugin ${file}: FAILED: ${error.message}\n`);
    }
  }
  process.stdout.write(doctorLine() + "\n");
  process.stdout.write(tuningLine() + "\n");
  process.stdout.write(await agyDoctorLine() + "\n");
  const removed = legacyNotice();
  if (removed) process.stdout.write(removed + "\n");
  return ok ? 0 : 1;
}

export async function main(argv) {
  const command = argv[0];
  if (command !== "run" && command !== "chat" && command !== "tui") return dispatch(argv);
  // chat and tui start the update check in the background; it never delays the launch, surfaces an in-session
  // banner when a newer release is known, and prints the stderr notice on exit if not updated or skipped.
  const updates = command === "run" ? undefined : startBackgroundUpdate();
  let code;
  let requestedUpdate = null;
  try {
    code = await dispatch(argv, { updates });
    requestedUpdate = updates?.takeRequestedUpdate?.() ?? null;
    if (requestedUpdate) {
      code = await updateCommand(requestedUpdate.args || []);
    }
    return code;
  } finally {
    finishSession(updates, code === 0);
  }
}

async function dispatch(argv, { updates } = {}) {
  const [command, ...rest] = argv;
  switch (command) {
    case "run": {
      const { options, task } = parseOptions(rest);
      refuseRemovedRoute(options);
      const bin = resolveDsh();
      warnIfOutOfRange(bin, pkg.engines.dsh);
      return withLocalRoute(options, (opts) => {
        requireKeyEnv(opts);
        return runCommand(opts, task, { root, bin });
      });
    }
    case "chat": {
      const { options } = parseOptions(rest, { allowTask: false });
      refuseRemovedRoute(options);
      const bin = resolveDsh();
      warnIfOutOfRange(bin, pkg.engines.dsh);
      return withLocalRoute(options, (opts) => {
        requireKeyEnv(opts);
        return chatCommand(opts, { root, bin, updates });
      });
    }
    case "tui": {
      const { options } = parseOptions(rest, { allowTask: false, command: "tui" });
      refuseRemovedRoute(options);
      const bin = resolveDsh();
      warnIfOutOfRange(bin, pkg.engines.dsh);
      return withLocalRoute(options, (opts) => {
        requireKeyEnv(opts);
        return tuiCommand(opts, { root, bin, updates });
      });
    }
    case "models":
      return modelsCommand(rest);
    case "install":
      return installCommand(rest);
    case "update":
      return updateCommand(rest);
    case "doctor":
      if (rest.length > 0) throw new UsageError(`doctor takes no options, got ${rest.join(" ")}`);
      return doctorCommand();
    case "--version":
    case "-v":
      process.stdout.write(pkg.version + "\n");
      return 0;
    case "--help":
    case "-h":
    case undefined:
      process.stdout.write(HELP + "\n");
      return command === undefined ? 2 : 0;
    default:
      throw new UsageError(`unknown command "${command}" (try --help)`);
  }
}
