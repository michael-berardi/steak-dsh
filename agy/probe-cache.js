// The one shared answer to `agy models` for Steak DSH.
//  - one probe in flight per agy binary, shared by concurrent callers in this process;
//  - failures are cached too, with exponential backoff (60 s .. 30 min) and a 15 min floor after throttling;
//  - one small owner-only JSON file shared across processes (0600 in a 0700 dir, atomic temp + rename);
//  - an O_EXCL claim file so two processes never probe together (a dead or expired claim is taken over);
//  - a hard floor: no code path runs `agy models` more than once per 30 s per binary across processes.
// The file holds model ids/names and cleaned error text only: no credentials, no URLs, no prompts.
import { randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { AgyError, CODES, cleanAgyText, INSTALL_COMMAND } from "./errors.js";

/** Relocates the shared cache file (tests, or a machine whose cache dir is read-only). Never transmitted. */
export const MODELS_CACHE_ENV = "STEAK_DSH_AGY_MODELS_CACHE";
/** No code path runs `agy models` more often than this per binary, across every process sharing the cache file. */
export const PROBE_FLOOR_MS = 30_000;
/** How long a successful model list is reused before a background caller probes again. */
export const SUCCESS_TTL_MS = 10 * 60_000;
/** Backoff after a failed probe: starts here and doubles per consecutive failure, up to the cap. */
export const FAILURE_BACKOFF_START_MS = 60_000;
export const FAILURE_BACKOFF_CAP_MS = 30 * 60_000;
/** Minimum wait after agy's output shows throttling or quota exhaustion. */
export const THROTTLE_FLOOR_MS = 15 * 60_000;
/** A claim older than this is expired (a probe times out after 30 s, plus up to ~5 s to stop agy). */
export const CLAIM_STALE_MS = 60_000;
const CLAIM_POLL_MS = 100;
const MAX_ENTRIES = 8;
const MAX_MODELS = 200;
const MAX_FILE_BYTES = 256 * 1024;
const TEMP_STALE_MS = 60 * 60_000;

export const THROTTLED = /HARD_THROTTLE|RESOURCE_EXHAUSTED|\b429\b|rate[ _-]?limit|too many requests|quota/i;

const VALID_CODES = new Set(Object.values(CODES));
const num = (v) => typeof v === "number" && Number.isFinite(v);

export function modelsCachePath(env = process.env) {
  const explicit = env[MODELS_CACHE_ENV]?.trim();
  if (explicit) return explicit;
  const xdg = env.XDG_CACHE_HOME?.trim();
  const base = xdg || join(env.HOME?.trim() || homedir(), ".cache");
  return join(base, "steak-dsh", "agy-models-cache.json");
}

export function canonicalBinaryKey(binary) {
  if (!binary) return "agy";
  if (binary.includes("/")) {
    const abs = resolve(binary);
    try { return realpathSync(abs); } catch { return abs; }
  }
  return binary;
}

const backoffFor = (failures) =>
  Math.min(FAILURE_BACKOFF_START_MS * 2 ** Math.max(0, Math.min(failures - 1, 20)), FAILURE_BACKOFF_CAP_MS);

/** The entry a finished probe leaves behind. */
export function nextEntry(previous, outcome, now) {
  if (outcome.ok) {
    const models = outcome.models.slice(0, MAX_MODELS).map((m) => ({
      id: String(m.id).slice(0, 128),
      name: cleanAgyText(m.name).slice(0, 200),
    }));
    return { at: now, ok: true, models, failures: 0, nextProbeAt: now + SUCCESS_TTL_MS };
  }
  const failures = (previous && !previous.ok ? previous.failures : 0) + 1;
  const wait = outcome.throttled ? Math.max(backoffFor(failures), THROTTLE_FLOOR_MS) : backoffFor(failures);
  const code = VALID_CODES.has(outcome.error?.code) ? outcome.error.code : CODES.FAILED;
  return {
    at: now,
    ok: false,
    failures,
    throttled: outcome.throttled || undefined,
    nextProbeAt: now + wait,
    error: { code, message: cleanAgyText(outcome.error?.message ?? "agy models failed").slice(0, 600) },
  };
}

/** Whether `entry` answers this call. `force` skips positive TTL and ordinary backoff, never the floor or a throttle. */
export function decide(entry, now, force = false) {
  if (!entry) return { probe: true };
  if (entry.ok && !force && now < entry.nextProbeAt) return { use: entry, reason: "fresh" };
  if (!entry.ok && entry.throttled && now < entry.nextProbeAt) return { use: entry, reason: "throttle" };
  if (!entry.ok && !force && now < entry.nextProbeAt) return { use: entry, reason: "backoff" };
  if (now - entry.at < PROBE_FLOOR_MS) return { use: entry, reason: "floor" };
  return { probe: true };
}

const secs = (ms) => Math.max(0, Math.ceil(ms / 1000));

function noteFor(entry, reason, now) {
  const age = secs(now - entry.at);
  const next = secs(Math.max(entry.nextProbeAt, entry.at + PROBE_FLOOR_MS) - now);
  switch (reason) {
    case "probe":
    case "fresh":
      return undefined;
    case "floor":
      return `\`agy models\` ran ${age} s ago; Steak DSH runs it at most once per ${PROBE_FLOOR_MS / 1000} s per agy binary (next probe allowed in ${secs(entry.at + PROBE_FLOOR_MS - now)} s)`;
    case "throttle":
      return `agy reported throttling ${age} s ago; Steak DSH will not run \`agy models\` again for ${next} s`;
    case "backoff":
      return `cached from a failed \`agy models\` ${age} s ago (${entry.failures} in a row); next probe in ${next} s`;
    case "busy":
      return `another process is running \`agy models\` now; returning the previous answer from ${age} s ago`;
    default:
      return undefined;
  }
}

function answer(entry, reason, now, warning) {
  const note = [noteFor(entry, reason, now), warning].filter(Boolean).join("; ") || undefined;
  if (entry.ok) return { models: entry.models ?? [], cached: reason !== "probe", at: entry.at, note };
  const error = entry.error ?? { code: CODES.FAILED, message: "`agy models` failed" };
  const message = error.message.replace("curl -fsSL [link removed] | bash", INSTALL_COMMAND);
  throw new AgyError(note ? `${message} [${note}]` : message, error.code);
}

function validEntry(raw, now) {
  if (!raw || typeof raw !== "object") return undefined;
  if (!num(raw.at) || !num(raw.nextProbeAt) || typeof raw.ok !== "boolean" || raw.at > now + PROBE_FLOOR_MS) return undefined;
  const failures = num(raw.failures) ? Math.max(0, Math.min(Math.floor(raw.failures), 1000)) : 0;
  const nextProbeAt = Math.min(raw.nextProbeAt, raw.at + FAILURE_BACKOFF_CAP_MS);
  if (raw.ok) {
    if (!Array.isArray(raw.models)) return undefined;
    const models = raw.models
      .slice(0, MAX_MODELS)
      .filter((m) => m && typeof m.id === "string" && typeof m.name === "string")
      .map((m) => ({ id: m.id.slice(0, 128), name: cleanAgyText(m.name).slice(0, 200) }));
    return models.length ? { at: raw.at, ok: true, models, failures: 0, nextProbeAt } : undefined;
  }
  const err = raw.error;
  if (!err || typeof err.message !== "string" || !VALID_CODES.has(err.code)) return undefined;
  return {
    at: raw.at,
    ok: false,
    failures,
    throttled: raw.throttled === true || undefined,
    nextProbeAt,
    error: { code: err.code, message: cleanAgyText(err.message).slice(0, 600) },
  };
}

function readCacheFile(file) {
  try {
    const stat = lstatSync(file);
    const uid = process.getuid?.();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (uid !== undefined && stat.uid !== uid)) return { version: 1, entries: {} };
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const entries = parsed && typeof parsed.entries === "object" && parsed.entries && !Array.isArray(parsed.entries) ? parsed.entries : {};
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

const readEntry = (file, key, now) => validEntry(readCacheFile(file).entries[key], now);

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Object.assign(new Error(`${dir} is not a directory`), { code: "ENOTDIR" });
}

function sweepTemps(file, now) {
  const prefix = `${basename(file)}.`;
  try {
    for (const name of readdirSync(dirname(file))) {
      if (!name.startsWith(prefix) || !/^\d+\.[0-9a-f]+\.tmp$/.test(name.slice(prefix.length))) continue;
      const path = join(dirname(file), name);
      try { if (now - lstatSync(path).mtimeMs > TEMP_STALE_MS) unlinkSync(path); } catch { /* raced */ }
    }
  } catch { /* hygiene only */ }
}

const OPEN_NEW = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

function writeEntry(file, key, entry, now) {
  ensureDir(dirname(file));
  sweepTemps(file, now);
  const data = readCacheFile(file);
  const entries = {};
  for (const [k, v] of Object.entries(data.entries)) {
    const valid = validEntry(v, now);
    if (valid && k !== key) entries[k] = valid;
  }
  entries[key] = entry;
  const kept = Object.entries(entries).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES);
  const text = `${JSON.stringify({ version: 1, entries: Object.fromEntries(kept) })}\n`;
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(temp, OPEN_NEW, 0o600);
    try { writeSync(fd, text); } finally { closeSync(fd); }
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* never created */ }
    throw error;
  }
}

export const claimPath = (file) => `${file}.lock`;

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
};

function readClaim(lock) {
  try {
    const stat = lstatSync(lock);
    if (!stat.isFile() || stat.size > 512) return { mtimeMs: 0, ino: stat.ino };
    const raw = JSON.parse(readFileSync(lock, "utf8"));
    const claim = num(raw?.pid) && num(raw?.at) && typeof raw?.token === "string" ? raw : undefined;
    return { claim, mtimeMs: stat.mtimeMs, ino: stat.ino };
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    try { const stat = lstatSync(lock); return { mtimeMs: stat.mtimeMs, ino: stat.ino }; } catch { return undefined; }
  }
}

function tryClaim(file, now) {
  ensureDir(dirname(file));
  const lock = claimPath(file);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = randomBytes(8).toString("hex");
    try {
      const fd = openSync(lock, OPEN_NEW, 0o600);
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: now, token })); } finally { closeSync(fd); }
      return { token };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const seen = readClaim(lock);
    if (!seen) continue;
    const { claim } = seen;
    const madeAt = claim ? claim.at : seen.mtimeMs;
    const expired = claim
      ? (!alive(claim.pid) || now - claim.at > CLAIM_STALE_MS || claim.at > now + CLAIM_STALE_MS)
      : now - seen.mtimeMs > 5_000;
    if (!expired || (now - madeAt < PROBE_FLOOR_MS && madeAt <= now)) return { held: claim };
    try { if (lstatSync(lock).ino === seen.ino) unlinkSync(lock); } catch { /* taken over */ }
  }
  return { held: readClaim(lock)?.claim };
}

function releaseClaim(file, token) {
  const lock = claimPath(file);
  try { if (readClaim(lock)?.claim?.token === token) unlinkSync(lock); } catch { /* already gone */ }
}

const memory = new Map();
const inflight = new Map();

export function forgetInProcessProbes() {
  memory.clear();
  inflight.clear();
}

export function clearProbeCache(env = process.env) {
  forgetInProcessProbes();
  const file = modelsCachePath(env);
  for (const path of [file, claimPath(file)]) {
    try { unlinkSync(path); } catch { /* absent */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newest = (a, b) => (!a ? b : !b ? a : b.at > a.at ? b : a);

async function resolveProbe(memKey, entryKey, file, run, force) {
  const local = memory.get(memKey);
  const quick = decide(local, Date.now(), force);
  if ("use" in quick) return answer(quick.use, quick.reason, Date.now());
  const giveUpAt = Date.now() + CLAIM_STALE_MS + 5_000;
  for (;;) {
    const now = Date.now();
    const entry = newest(local, readEntry(file, entryKey, now));
    const decision = decide(entry, now, force);
    if ("use" in decision) {
      memory.set(memKey, decision.use);
      return answer(decision.use, decision.reason, now);
    }
    let claim;
    try {
      claim = tryClaim(file, now);
    } catch (error) {
      const code = error?.code ?? error?.message ?? String(error);
      throw new AgyError(
        `Steak DSH did not run \`agy models\`: it could not claim the shared probe lock ${claimPath(file)} (${cleanAgyText(String(code)).slice(0, 80)}). Fix that directory's permissions or set ${MODELS_CACHE_ENV} to a writable file.`,
        CODES.FAILED,
        { cause: error },
      );
    }
    if ("held" in claim) {
      if (entry) return answer(entry, "busy", now);
      if (Date.now() > giveUpAt) {
        throw new AgyError(
          `another process${claim.held ? ` (pid ${claim.held.pid})` : ""} has held the \`agy models\` probe claim ${claimPath(file)} for over ${secs(CLAIM_STALE_MS)} s without an answer`,
          CODES.TIMEOUT,
        );
      }
      await sleep(CLAIM_POLL_MS);
      continue;
    }
    try {
      const again = newest(memory.get(memKey), readEntry(file, entryKey, Date.now()));
      const recheck = decide(again, Date.now(), force);
      if ("use" in recheck) {
        memory.set(memKey, recheck.use);
        return answer(recheck.use, recheck.reason, Date.now());
      }
      let outcome;
      try {
        outcome = await run();
      } catch (error) {
        outcome = {
          ok: false,
          throttled: THROTTLED.test(String(error?.message ?? error)),
          error: error instanceof AgyError
            ? error
            : new AgyError(`\`agy models\` could not be run: ${cleanAgyText(String(error?.message ?? error))}`, CODES.FAILED, { cause: error }),
        };
      }
      const finished = Date.now();
      const next = nextEntry(again, outcome, finished);
      memory.set(memKey, next);
      let warning;
      try {
        writeEntry(file, entryKey, next, finished);
      } catch (error) {
        warning = `could not write the shared agy probe cache ${file} (${cleanAgyText(String(error?.code ?? error?.message ?? error)).slice(0, 80)})`;
      }
      if (!outcome.ok) {
        throw warning ? new AgyError(`${outcome.error.message} [${warning}]`, outcome.error.code, { cause: outcome.error }) : outcome.error;
      }
      return answer(next, "probe", finished, warning);
    } finally {
      releaseClaim(file, claim.token);
    }
  }
}

export function sharedModelsProbe(binary, run, options = {}) {
  const force = options.force === true;
  const env = options.env ?? process.env;
  const file = modelsCachePath(env);
  const entryKey = canonicalBinaryKey(binary);
  const memKey = `${file}\0${entryKey}`;
  let flight = inflight.get(memKey);
  if (!flight || (force && !flight.force)) {
    const before = flight?.promise;
    const promise = (async () => {
      if (before) await before.catch(() => undefined);
      return resolveProbe(memKey, entryKey, file, run, force);
    })();
    const current = { force, promise };
    flight = current;
    inflight.set(memKey, current);
    promise.catch(() => undefined).finally(() => {
      if (inflight.get(memKey) === current) inflight.delete(memKey);
    });
  }
  const signal = options.signal;
  if (!signal) return flight.promise;
  const cancelled = () => new AgyError("the `agy models` check was cancelled (the shared probe, if one is running, continues for other callers)", CODES.CANCELLED);
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolvePromise, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(resolvePromise, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
