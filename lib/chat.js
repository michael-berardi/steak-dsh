/**
 * `steak-dsh chat`: a line-based terminal chat. Each line is one headless dsh turn with --json;
 * events render as they arrive, the session id from the first `session` event continues the conversation.
 * /exit or Ctrl-D quits; Ctrl-C cancels the running turn; /new starts a fresh session;
 * /model <provider>/<model-id> switches models in place while keeping the current session id.
 */
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import { validateModelSwitch } from "./args.js";
import { launchEnv } from "./dsh.js";
import { nextModelOptions, parseModelSpec } from "./model-spec.js";
import { headlessArgs, overlayFiles } from "./overlay.js";
import { countEvent, renderEvent, summaryLine } from "./render.js";
import { availableUpdateInfo, checkNow, installKind, updateCache, updateHint } from "./update.js";

export async function chatCommand(o, { root, bin, updates = undefined }) {
  let opts = { ...o };
  const overlay = overlayFiles(opts, root);
  const { cleanup } = overlay;
  process.once("exit", cleanup);
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const dim = (text) => (color ? `\x1b[2m${text}\x1b[0m` : text);
  const red = (text) => (color ? `\x1b[31m${text}\x1b[0m` : text);
  let sessionId = opts.sessionId;
  let current;

  const turn = (text) => new Promise((resolve) => {
    let args;
    try {
      // Each turn is a new dsh process: a generated overlay a temp cleaner removed since the last turn is written again.
      args = headlessArgs({ ...opts, json: true, sessionId }, overlay.ensure(), [text]);
    } catch (error) {
      process.stdout.write(red(`error: ${error.message}`) + "\n");
      resolve({});
      return;
    }
    const totals = { turns: 0, tokens: 0 };
    let firstSession;
    let buffer = "";
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "inherit"], env: launchEnv(), detached: true });
    } catch (error) {
      process.stdout.write(red(`error: could not start dsh (${bin}): ${error.message}`) + "\n");
      resolve({});
      return;
    }
    current = child;
    const handle = (event) => {
      if (event?.type === "session" && firstSession === undefined) firstSession = event.sessionId;
      countEvent(totals, event);
      for (const line of renderEvent(event, { color })) process.stdout.write(line + "\n");
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try { handle(JSON.parse(line)); } catch { /* not an event line; dsh owns stdout */ }
      }
    });
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      current = undefined;
      if (buffer.trim()) {
        try { handle(JSON.parse(buffer.trim())); } catch { /* ignore a partial trailing line */ }
      }
      if (signal) process.stdout.write(dim(`turn cancelled (${signal})`) + "\n");
      else if (code !== 0) process.stdout.write(red(`turn failed: dsh exit code ${code}`) + "\n");
      process.stdout.write(summaryLine(totals, { color }) + "\n");
      resolve({ sessionId: firstSession });
    };
    child.on("error", (error) => {
      process.stdout.write(red(`error: could not start dsh (${bin}): ${error.message}`) + "\n");
      finish(1);
    });
    child.on("close", finish);
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  // Outside a TTY, readline never sees Ctrl-C; the process itself must reap the child group and the overlay.
  const onSignal = (signal) => {
    if (current) {
      try { process.kill(-current.pid, signal); } catch { /* already gone */ }
    }
    cleanup();
    process.exit(128 + (constants.signals[signal] ?? 0));
  };
  const signalHandlers = (process.stdin.isTTY ? ["SIGTERM", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"]).map((signal) => {
    const handler = () => onSignal(signal);
    process.on(signal, handler);
    return [signal, handler];
  });
  rl.setPrompt("steak> ");
  rl.on("SIGINT", () => {
    if (current) {
      try { process.kill(-current.pid, "SIGTERM"); } catch { /* already gone */ }
    } else {
      rl.close();
    }
  });
  let updateInfo;
  let updatePrinted = false;
  const printUpdateBanner = (info) => {
    if (!info || updatePrinted) return;
    updatePrinted = true;
    const text = `↑ Update available: Steak DSH ${info.latest} (you have ${info.current}) · ${info.action}`;
    process.stdout.write((color ? `\x1b[33m${text}\x1b[0m` : text) + "\n");
  };
  const unsubscribeUpdates = updates?.onUpdate?.((info) => {
    updateInfo = info;
    if (!current) printUpdateBanner(info);
  });
  rl.prompt();
  try {
    for await (const line of rl) {
      const text = line.trim();
      if (text === "/exit") break;
      if (text === "/update" || /^\/update\s/.test(text)) {
        const sub = text.slice(7).trim().toLowerCase();
        let info = updateInfo;
        if (sub === "check" || !info) {
          const cache = await checkNow();
          if (cache.error) {
            process.stdout.write(red(`update check failed: ${cache.error}`) + "\n");
            rl.prompt();
            continue;
          }
          info = availableUpdateInfo(cache, { rootDir: root });
          updateInfo = info;
        }
        if (!info) {
          process.stdout.write(dim("steak-dsh is already up to date") + "\n");
        } else if (sub === "check") {
          process.stdout.write(dim(`steak-dsh ${info.latest} available (you have ${info.current}) · ${info.action}`) + "\n");
        } else if (sub === "skip") {
          updateCache({ skip: info.latest });
          updates?.suppressNotice?.();
          updateInfo = undefined;
          process.stdout.write(dim(`skipped steak-dsh ${info.latest}`) + "\n");
        } else if (sub === "" || sub === "now" || sub === "install") {
          const kind = info.kind || installKind(root);
          if (kind !== "installer" && kind !== "npm") {
            process.stdout.write(dim(`update this copy with: ${info.command || updateHint(kind, info.latest, root)}`) + "\n");
          } else {
            updates?.requestUpdate?.([]);
            break;
          }
        } else {
          process.stdout.write(dim("usage: /update [now|check|skip]") + "\n");
        }
        rl.prompt();
        continue;
      }
      if (text === "/new") {
        sessionId = undefined;
        process.stdout.write(dim("new session") + "\n");
      } else if (text === "/model" || /^\/model\s/.test(text)) {
        const arg = text.slice(6).trim();
        if (!arg) {
          const currentModel = opts.provider && opts.model ? `${opts.provider}/${opts.model}` : "profile default";
          process.stdout.write(dim(`current model: ${currentModel}; use /model <provider>/<model-id> to switch`) + "\n");
        } else {
          const parsed = parseModelSpec(arg);
          if (!parsed) {
            process.stdout.write(red(`error: /model must be <provider>/<model-id>, got "${arg}"`) + "\n");
          } else {
            const problem = validateModelSwitch(opts, parsed);
            if (problem) {
              process.stdout.write(red(`error: ${problem}`) + "\n");
            } else {
              const nextOpts = nextModelOptions(opts, parsed);
              try {
                overlay.update(nextOpts);
                opts = nextOpts;
                const suffix = sessionId ? ` (session ${sessionId})` : "";
                process.stdout.write(dim(`switched model to ${parsed.spec}${suffix}`) + "\n");
              } catch (error) {
                process.stdout.write(red(`error: ${error.message}`) + "\n");
              }
            }
          }
        }
      } else if (text) {
        const result = await turn(text);
        if (sessionId === undefined && result.sessionId !== undefined) sessionId = result.sessionId;
      }
      rl.prompt();
    }
  } finally {
    unsubscribeUpdates?.();
    rl.close();
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    process.removeListener("exit", cleanup);
    cleanup();
  }
  return 0;
}
