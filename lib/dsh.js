/** Locating and launching DeepSeek Harness (dsh). */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { MissingDshError } from "./errors.js";
import { parseVersion, satisfies } from "./semver.js";

const INSTALL_HINT = "install it with: npm i -g @deepseek-ai/dsh";

function isExecutableFile(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** STEAK_DSH_DSH_BIN wins; otherwise `dsh` on PATH. Missing: a named error with exit code 78. */
export function resolveDsh(env = process.env) {
  const explicit = env.STEAK_DSH_DSH_BIN;
  if (explicit) {
    if (isExecutableFile(explicit)) return explicit;
    throw new MissingDshError(`STEAK_DSH_DSH_BIN points at "${explicit}", which is not an executable file; ${INSTALL_HINT}`);
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "dsh");
    if (isExecutableFile(candidate)) return candidate;
  }
  throw new MissingDshError(`dsh was not found on PATH; ${INSTALL_HINT} (or point STEAK_DSH_DSH_BIN at it)`);
}

/** The package name the harness is published under; its package.json states the version the binary reports. */
const DSH_PACKAGE = "@deepseek-ai/dsh";

/**
 * The version from the package.json of the installed package `bin` belongs to, or undefined when `bin` is not inside one
 * (a wrapper script, a test double). Reading one small file replaces starting the harness just to ask its version, which
 * cost about 65 ms on every run.
 */
export function packagedVersionOf(bin) {
  try {
    let dir = dirname(realpathSync(bin));
    for (let depth = 0; depth < 4; depth += 1) {
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      } catch {
        manifest = undefined;
      }
      if (manifest) return manifest.name === DSH_PACKAGE && parseVersion(String(manifest.version)) ? String(manifest.version) : undefined;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // not readable: ask the binary
  }
  return undefined;
}

/** The reported dsh version string, or undefined when it cannot be read. */
export function versionOf(bin) {
  const packaged = packagedVersionOf(bin);
  if (packaged !== undefined) return packaged;
  try {
    const result = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 20_000, env: quietEnv(process.env) });
    if (result.status !== 0) return undefined;
    const text = String(result.stdout ?? "").trim();
    return parseVersion(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** One stderr warning line when the version is unreadable or outside engines.dsh; never fatal. Returns the version. */
export function warnIfOutOfRange(bin, range, warn = (line) => process.stderr.write(line + "\n")) {
  const version = versionOf(bin);
  if (version === undefined) {
    warn(`steak-dsh: warning: could not read the dsh version from ${bin}; continuing`);
  } else if (!satisfies(version, range)) {
    warn(`steak-dsh: warning: dsh ${version} is outside the supported range "${range}"; continuing`);
  }
  return version;
}

/** Host-app variables that belong to this process only; no child (and no tool the agent runs) may inherit them. */
export const HOST_ONLY_ENV = ["ULTRATERM_UI_TRANSCRIPT_FILE", "ULTRATERM_UI_SESSION_ID", "ULTRATERM_MAIN_SCREEN"];

/** The environment without the host-app variables (a copy). */
export function withoutHostEnv(env) {
  const out = { ...env };
  for (const name of HOST_ONLY_ENV) delete out[name];
  return out;
}

/** Cache entries are disposable: a deleted entry only costs one recompile on the next run. */
export const COMPILE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const COMPILE_CACHE_MAX_FILES = 4096;
/** Do not rmdir a freshly created empty subdir while a sibling terminal may be writing into it. */
export const COMPILE_CACHE_EMPTY_DIR_GRACE_MS = 60_000;
const COMPILE_CACHE_LOCK_STALE_MS = 60_000;
const OPEN_LOCK = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readLock(lock) {
  try {
    const stat = lstatSync(lock);
    if (!stat.isFile() || stat.size > 512) return { mtimeMs: stat.mtimeMs, ino: stat.ino };
    const raw = JSON.parse(readFileSync(lock, "utf8"));
    const claim = Number.isInteger(raw?.pid) && Number.isFinite(raw?.at) && typeof raw?.token === "string" ? raw : undefined;
    return { claim, mtimeMs: stat.mtimeMs, ino: stat.ino };
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    try { const stat = lstatSync(lock); return { mtimeMs: stat.mtimeMs, ino: stat.ino }; } catch { return undefined; }
  }
}

/**
 * Best-effort transient lock so parallel launches do not run redundant compile-cache walks or race on unlink/rmdir.
 * Returns a release callback when acquired, `null` when another live process holds the lock, or a no-op callback if
 * the parent folder cannot hold a lock file.
 */
function acquirePruneLock(dir, nowMs) {
  const lock = join(dirname(dir), ".compile-cache.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = randomBytes(8).toString("hex");
    try {
      const fd = openSync(lock, OPEN_LOCK, 0o600);
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: nowMs, token })); } finally { closeSync(fd); }
      return () => {
        try {
          if (readLock(lock)?.claim?.token === token) unlinkSync(lock);
        } catch { /* already removed */ }
      };
    } catch (error) {
      if (error?.code !== "EEXIST") return () => {};
    }
    const seen = readLock(lock);
    if (!seen) continue;
    const { claim } = seen;
    const expired = claim
      ? (!pidAlive(claim.pid) || nowMs - claim.at > COMPILE_CACHE_LOCK_STALE_MS || claim.at > nowMs + COMPILE_CACHE_LOCK_STALE_MS)
      : nowMs - seen.mtimeMs > 5_000;
    if (!expired) return null;
    try { if (lstatSync(lock).ino === seen.ino) unlinkSync(lock); } catch { /* taken over */ }
  }
  return null;
}

/**
 * Node writes one file per compiled module and never removes one: edits and harness upgrades would otherwise leave
 * stale entries forever. Keep only files written in the last 30 days, at most 4096 of them (oldest first), and remove
 * empty version folders older than the grace window. A transient cross-process lock avoids redundant walks when several
 * terminals launch together. Best effort: symlinks are never followed or unlinked, so nothing outside this private
 * folder is touched.
 */
export function pruneCompileCache(dir, {
  now = Date.now,
  ttlMs = COMPILE_CACHE_TTL_MS,
  maxFiles = COMPILE_CACHE_MAX_FILES,
  emptyDirGraceMs = COMPILE_CACHE_EMPTY_DIR_GRACE_MS,
} = {}) {
  try {
    const root = lstatSync(dir);
    if (!root.isDirectory() || root.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const currentNow = now();
  const release = acquirePruneLock(dir, currentNow);
  if (release === null) return false;
  try {
    const files = [];
    const dirs = [];
    const walk = (path) => {
      let entries;
      try { entries = readdirSync(path, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = join(path, entry.name);
        if (entry.isDirectory()) {
          dirs.push(full);
          walk(full);
        } else if (entry.isFile()) {
          try { files.push({ path: full, time: statSync(full).mtimeMs }); } catch { /* gone meanwhile */ }
        }
        // A symlink is never followed or removed: it may point outside the cache.
      }
    };
    walk(dir);
    const cutoff = currentNow - ttlMs;
    const doomed = new Set(files.filter((file) => file.time < cutoff).map((file) => file.path));
    const fresh = files.filter((file) => file.time >= cutoff)
      .sort((a, b) => a.time - b.time || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const file of fresh.slice(0, Math.max(0, fresh.length - Math.max(0, maxFiles)))) doomed.add(file.path);
    for (const path of doomed) {
      try { unlinkSync(path); } catch { /* in use or already removed */ }
    }
    for (const path of dirs.reverse()) {
      try {
        if (readdirSync(path).length === 0 && currentNow - statSync(path).mtimeMs >= emptyDirGraceMs) {
          rmdirSync(path);
        }
      } catch { /* not empty or already removed */ }
    }
    return true;
  } finally {
    release();
  }
}

/**
 * Where the harness keeps Node's compiled-code cache, or undefined when it is switched off (STEAK_DSH_COMPILE_CACHE=0) or
 * the folder cannot be made. The harness loads several hundred modules at every start; with the cache Node reuses their
 * compiled form instead of compiling each again (about 100 ms a run, measured). The cache is keyed by file content, so an
 * upgraded harness never runs stale code. A NODE_COMPILE_CACHE the caller already set is left alone. Entries we created are
 * pruned on every launch so this folder cannot grow without bound (pruneCompileCache).
 */
export function compileCacheDir(env = process.env) {
  if (env.STEAK_DSH_COMPILE_CACHE === "0") return undefined;
  if (env.NODE_COMPILE_CACHE) return env.NODE_COMPILE_CACHE;
  const dir = join(env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache"), "steak-dsh", "compile-cache");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    pruneCompileCache(dir);
    return dir;
  } catch {
    return undefined;
  }
}

/** Telemetry switches applied to every child this launcher spawns; an inherited value cannot turn them on. */
export function quietEnv(env = process.env) {
  return { ...withoutHostEnv(env), DSH_TELEMETRY_MODE: "DISABLED", DO_NOT_TRACK: "1" };
}

/**
 * The launch environment: telemetry is always off, the host-app variables are removed, and Node's compile cache is
 * switched on for the harness (compileCacheDir).
 */
export function launchEnv(env = process.env) {
  const cache = compileCacheDir(env);
  return { ...quietEnv(env), ...(cache ? { NODE_COMPILE_CACHE: cache } : {}) };
}
