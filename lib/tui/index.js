/** `steak-dsh tui`: wire the overlay, the controller and the terminal app together. */
import { validateModelSwitch } from "../args.js";
import { launchEnv } from "../dsh.js";
import { UsageError } from "../errors.js";
import { overlayFiles } from "../overlay.js";
import { resolvePrice } from "../price.js";
import { runPlain, TerminalApp } from "./app.js";
import { Controller } from "./session.js";
import { ENV_MAIN_SCREEN, transcriptFromEnv } from "./transcript-publisher.js";
import { createTheme, detectColorMode, resolvePalette, THEME_ENV, THEME_NAMES } from "./theme.js";

/** The dsh argument list for the SDK profile: `--profile sdk` plus the same overlay patch files chat uses. */
export function sdkArgs(files) {
  const args = ["--profile", "sdk"];
  for (const file of files) args.push("--patch", file);
  return args;
}

export async function tuiCommand(o, { root, bin, stdin = process.stdin, stdout = process.stdout, env = process.env, updates = undefined }) {
  if (o.model === undefined) {
    throw new UsageError("tui needs --model <provider>/<model-id>: the SDK wire has to be told which model to run (chat and run use the profile default)");
  }
  if (o.json) throw new UsageError("--json applies to run only");
  // sdk: the permission rows make the chosen preset (with its approval policy) the default of every new session.
  const overlay = overlayFiles(o, root, { sdk: true });
  const { cleanup } = overlay;
  process.once("exit", cleanup);
  const rawTheme = env[THEME_ENV];
  const themeOff = typeof rawTheme === "string" && /^(?:off|0|false|none)$/i.test(rawTheme.trim());
  const palette = themeOff ? undefined : resolvePalette(rawTheme);
  if (!themeOff && !palette) {
    throw new UsageError(`${THEME_ENV} must be one of ${THEME_NAMES.join(", ")} (or dark, oled, light, off), got "${rawTheme}"`);
  }
  const theme = createTheme({ mode: themeOff ? "none" : detectColorMode(env, stdout), palette });
  const price = await resolvePrice({ provider: o.provider, model: o.model, bin, declared: o.baseUrl !== undefined });
  const publisher = transcriptFromEnv(env, { cwd: process.cwd() });
  // prepare() runs before every spawn: a restart after hours or a /model switch always gets a current overlay file.
  const controller = new Controller({
    bin,
    prepare: (opts) => sdkArgs(opts ? overlay.update(opts) : overlay.ensure()),
    resolveModelPrice: ({ provider, model, declared }) => resolvePrice({ provider, model, bin, declared }),
    validateModel: validateModelSwitch,
    options: { ...o, price },
    cwd: process.cwd(),
    env: launchEnv(env),
    publisher,
  });
  const onSignal = (signal, code) => () => {
    controller.quit().finally(() => { cleanup(); process.exit(128 + code); });
    void signal;
  };
  const handlers = [["SIGTERM", 15], ["SIGHUP", 1], ["SIGINT", 2]].map(([signal, code]) => {
    const handler = onSignal(signal, code);
    process.on(signal, handler);
    return [signal, handler];
  });
  try {
    if (stdout.isTTY && stdin.isTTY) return await new TerminalApp({ controller, stdin, stdout, theme, mainScreen: env[ENV_MAIN_SCREEN] === "1", updates, env, rootDir: root }).run();
    return await runPlain({ controller, stdin, stdout, theme, width: stdout.columns || 80 });
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    process.removeListener("exit", cleanup);
    cleanup();
  }
}
