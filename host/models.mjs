// Run by the native launcher with node: the model lists and prices live in the host-loaded plugin code.
//   models.mjs list <provider>          prints {"ids":[...]} or {"error":{code,message}}
//   models.mjs price <dsh> <provider> <model>   prints the price row, or null
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

async function list(provider) {
  if (provider === "claude-code") {
    const { discoverClaudeModels, getClaudeStatus } = await import("../claude-code/claude-cli.js");
    const { rowsFromDiscovery } = await import("../claude-code/models.js");
    const status = await getClaudeStatus(process.env, undefined);
    if (!status.available || !status.loggedIn) {
      throw Object.assign(new Error(status.detail ?? "the CLI is not installed or not logged in"), { code: "CLAUDE_CODE_NOT_READY" });
    }
    const rows = rowsFromDiscovery(await discoverClaudeModels(process.env, undefined));
    return rows.map((row) => row.id);
  }
  if (provider === "openai-codex") {
    const { codexAccess } = await import("../codex/auth.js");
    const { clientVersion, fetchCodexModels } = await import("../codex/models.js");
    const rows = await fetchCodexModels({ access: await codexAccess({ env: process.env }), version: clientVersion(process.env) });
    return rows.map((row) => row.id);
  }
  const { listAgyModels } = await import("../agy/cli.js");
  return (await listAgyModels(process.env)).map((row) => row.id);
}

async function price(bin, provider, model) {
  const { importTarget } = await import("../codex/harness.js");
  const routes = createRequire(realpathSync(bin)).resolve("@deepseek-ai/dsh-llm-pi-ai");
  const library = await import(pathToFileURL(importTarget(createRequire(routes), "@earendil-works/pi-ai", "providers", "all")).href);
  return library.getBuiltinModel(provider, model)?.cost ?? null;
}

const [mode, ...args] = process.argv.slice(2);
let out;
try {
  out = mode === "price" ? await price(...args) : { ids: await list(...args) };
} catch (error) {
  out = mode === "price" ? null : { error: { code: typeof error?.code === "string" && error.code ? error.code : "FAILED", message: String(error?.message ?? error) } };
}
process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
