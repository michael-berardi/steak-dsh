// Tests for Steak DSH's shared cross-process `agy models` probe cache, single-flight, backoff, throttle floor, and cwd.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { listAgyModels } from "../agy/cli.js";
import { CODES } from "../agy/errors.js";
import {
  clearProbeCache,
  decide,
  FAILURE_BACKOFF_START_MS,
  forgetInProcessProbes,
  MODELS_CACHE_ENV,
  nextEntry,
  PROBE_FLOOR_MS,
  THROTTLE_FLOOR_MS,
} from "../agy/probe-cache.js";

const root = join(import.meta.dirname, "..");
const FAKE = join(root, "test", "fixtures", "fake-agy.mjs");

function makeEnv(t, mode = "text") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "steak-dsh-probe-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "fake.log");
  const cacheFile = join(dir, "cache", "agy-models-cache.json");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    STEAK_DSH_AGY_BIN: FAKE,
    [MODELS_CACHE_ENV]: cacheFile,
    FAKE_AGY_MODE: mode,
    FAKE_AGY_LOG: log,
  };
  clearProbeCache(env);
  return { dir, log, cacheFile, env };
}

const launchCount = (log) =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.argv).length : 0;

const launches = (log) =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.argv) : [];

test("concurrent listAgyModels calls merge into a single process (single-flight)", async (t) => {
  const { log, env } = makeEnv(t, "text");
  const results = await Promise.all(Array.from({ length: 12 }, () => listAgyModels(env)));
  assert.equal(launchCount(log), 1);
  for (const rows of results) assert.equal(rows.length, 3);
});

test("1,000 sequential calls within TTL spawn at most one process and run in homedir()", async (t) => {
  const { log, cacheFile, env } = makeEnv(t, "text");
  for (let i = 0; i < 1000; i += 1) {
    const rows = await listAgyModels(env);
    assert.equal(rows.length, 3);
  }
  const seen = launches(log);
  assert.equal(seen.length, 1);
  assert.equal(realpathSync(seen[0].cwd), realpathSync(homedir()));
  assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
});

test("a second simulated process reuses the cross-process file cache without spawning", async (t) => {
  const { log, env } = makeEnv(t, "text");
  await listAgyModels(env);
  assert.equal(launchCount(log), 1);
  forgetInProcessProbes();
  const rows = await listAgyModels(env);
  assert.equal(rows.length, 3);
  assert.equal(launchCount(log), 1);
});

test("failures are cached with backoff and never re-probed inside the window", async (t) => {
  const { log, env } = makeEnv(t, "models-fail");
  await assert.rejects(listAgyModels(env), (e) => e.code === CODES.FAILED);
  await assert.rejects(listAgyModels(env), (e) => e.code === CODES.FAILED && e.message.includes("cached from a failed"));
  forgetInProcessProbes();
  await assert.rejects(listAgyModels(env), (e) => e.code === CODES.FAILED);
  assert.equal(launchCount(log), 1);
});

test("throttled failures receive at least the 15-minute throttle floor (even with force)", async (t) => {
  const { log, cacheFile, env } = makeEnv(t, "throttled");
  await assert.rejects(listAgyModels(env), (e) => e.code === CODES.THROTTLED);
  const raw = JSON.parse(readFileSync(cacheFile, "utf8"));
  const entry = Object.values(raw.entries)[0];
  assert.equal(entry.ok, false);
  assert.equal(entry.throttled, true);
  assert.ok(entry.nextProbeAt - entry.at >= THROTTLE_FLOOR_MS);
  await assert.rejects(listAgyModels(env, { force: true }), (e) => e.code === CODES.THROTTLED && e.message.includes("throttling"));
  assert.equal(launchCount(log), 1);
});

test("corrupt cache file is tolerated and replaced cleanly", async (t) => {
  const { log, cacheFile, env } = makeEnv(t, "text");
  mkdirSync(join(cacheFile, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cacheFile, "{not-valid-json", { mode: 0o600 });
  const rows = await listAgyModels(env);
  assert.equal(rows.length, 3);
  assert.equal(launchCount(log), 1);
  assert.equal(JSON.parse(readFileSync(cacheFile, "utf8")).version, 1);
});

test("decide honors hard 30 s floor and exponential failure backoff", () => {
  const now = 1_700_000_000_000;
  const f1 = nextEntry(undefined, { ok: false, throttled: false, error: { code: CODES.FAILED, message: "boom" } }, now);
  assert.equal(f1.nextProbeAt - f1.at, FAILURE_BACKOFF_START_MS);
  assert.equal(decide(f1, now + 10_000, true).reason, "floor");
  assert.deepEqual(decide(f1, now + PROBE_FLOOR_MS + 1, true), { probe: true });
  assert.equal(decide(f1, now + PROBE_FLOOR_MS + 1, false).reason, "backoff");
  const f2 = nextEntry(f1, { ok: false, throttled: false, error: { code: CODES.FAILED, message: "boom" } }, now + 100_000);
  assert.equal(f2.nextProbeAt - f2.at, FAILURE_BACKOFF_START_MS * 2);
});
