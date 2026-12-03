/**
 * Owned paths for DeepSeek Harness: file edits are refused outside the paths this task owns.
 *
 * config.paths is a list of absolute paths (files or directories). Empty or missing means the plugin does nothing.
 * Only the file-editing tools are gated; reads and shell commands are left to the harness permission preset.
 * Symlinks are resolved through the nearest existing ancestor, so a link cannot point an edit out of the owned set.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export const name = "steak-owned-paths";
export const inject = ["tools"];

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch", "str_replace_editor"]);
const PATCH_ADD = "*** Add File:";
const PATCH_DELETE = "*** Delete File:";
const PATCH_UPDATE = "*** Update File:";
const PATCH_MOVE = "*** Move to:";
const PATCH_END = "*** End Patch";

/** True when a tool call mutates files; `str_replace_editor` `view` is read-only and passes through. */
export function isEditCall(toolName, args) {
  if (!EDIT_TOOLS.has(toolName)) return false;
  if (toolName === "str_replace_editor" && args && typeof args === "object" && args.command === "view") return false;
  return true;
}

/** Resolve symlinks of the nearest existing ancestor, keeping the not-yet-existing tail. Returns undefined on a loop. */
export function realPath(path) {
  let current = resolve(path);
  const tail = [];
  for (let hops = 0; hops < 64; hops++) {
    try {
      const real = realpathSync(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      // A dangling symlink still resolves: follow its target even when the target does not exist yet.
      let link;
      try {
        link = lstatSync(current).isSymbolicLink() ? readlinkSync(current) : undefined;
      } catch { link = undefined; }
      if (link !== undefined) {
        current = resolve(dirname(current), link);
        continue;
      }
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      tail.push(basename(current));
      current = parent;
    }
  }
  return undefined; // symlink loop: cannot verify containment, so callers fail closed
}

/** macOS and Windows file systems are case-insensitive by default: compare as Steak Pi's USAP policy does. */
function comparable(path) {
  if (process.platform !== "darwin" && process.platform !== "win32") return path;
  return path.normalize("NFC").toLowerCase();
}

/**
 * Pure decision: true when `target` (absolute, or relative to `cwd`) lands outside every owned path.
 * An empty owned list allows everything; an unusable target or symlink loop is outside (fail closed).
 */
export function outside(target, cwd, ownedPaths) {
  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) return false;
  if (typeof target !== "string" || !target.trim()) return true;
  const real = realPath(isAbsolute(target) ? target : resolve(cwd ?? process.cwd(), target));
  if (real === undefined) return true;
  return !ownedPaths.some((owned) => {
    if (typeof owned !== "string" || !owned.trim()) return false;
    const boundary = realPath(resolve(cwd ?? process.cwd(), owned));
    if (boundary === undefined) return false;
    // The filesystem root already ends with the separator; boundary + sep would become "//" and match nothing.
    const prefix = boundary.endsWith(sep) ? boundary : boundary + sep;
    const r = comparable(real);
    return r === comparable(boundary) || r.startsWith(comparable(prefix));
  });
}

/** Extract target path after a patch header prefix, preserving leading spaces after the single delimiter space. */
function patchHeaderPath(line, prefix) {
  const rest = line.slice(prefix.length);
  return rest.startsWith(" ") ? rest.slice(1) : "";
}

/**
 * Extract every file path an `apply_patch` body would touch, mirroring the harness patch parser:
 * leading whitespace is trimmed outside an update hunk (`Add`/`Delete`/initial headers), trailing whitespace is
 * trimmed everywhere, and leading spaces inside the target path after the single header space are preserved so
 * a header like `*** Add File:  owned/a.txt` is checked as `" owned/a.txt"`, not `"owned/a.txt"`.
 */
function patchTargets(text) {
  const targets = [];
  let inUpdate = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = inUpdate ? rawLine.trimEnd() : rawLine.trim();
    if (line === PATCH_END) {
      inUpdate = false;
    } else if (line.startsWith(PATCH_ADD)) {
      inUpdate = false;
      targets.push(patchHeaderPath(line, PATCH_ADD));
    } else if (line.startsWith(PATCH_DELETE)) {
      inUpdate = false;
      targets.push(patchHeaderPath(line, PATCH_DELETE));
    } else if (line.startsWith(PATCH_UPDATE)) {
      inUpdate = true;
      targets.push(patchHeaderPath(line, PATCH_UPDATE));
    } else if (line.startsWith(PATCH_MOVE)) {
      targets.push(patchHeaderPath(line, PATCH_MOVE));
    }
  }
  return targets;
}

/** The file paths one edit call would touch. */
export function targetsOf(toolName, args) {
  const input = args && typeof args === "object" ? args : {};
  if (toolName === "apply_patch") {
    const text = typeof input.input === "string" ? input.input : typeof input.patch === "string" ? input.patch : "";
    return patchTargets(text);
  }
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : undefined;
  return path === undefined ? [] : [path];
}

export function apply(ctx, config = {}) {
  const paths = Array.isArray(config.paths) ? config.paths.filter((p) => typeof p === "string" && p.trim()) : [];
  if (paths.length === 0) return;
  const list = paths.join(", ");
  ctx.on("tools/pre-execute", async (exec, next) => {
    if (!isEditCall(exec.name, exec.arguments)) return next();
    let cwd = process.cwd();
    try {
      const wd = exec.agent?.ctx?.get?.("workingDirectory") ?? ctx.get?.("workingDirectory");
      const dir = wd?.get(exec.agent?.session);
      if (typeof dir === "string" && isAbsolute(dir)) cwd = dir;
    } catch { /* fall through to the launch directory */ }
    const targets = targetsOf(exec.name, exec.arguments);
    if (targets.length === 0) {
      return { kind: "deny", reason: `steak-dsh: ${exec.name} call names no file path, so it cannot be checked against this task's owned paths (${list})` };
    }
    for (const target of targets) {
      if (outside(target, cwd, paths)) {
        return { kind: "deny", reason: `steak-dsh: ${target} is outside this task's owned paths (${list})` };
      }
    }
    return next();
  });
}
