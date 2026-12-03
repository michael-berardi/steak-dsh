// A test fixture that loops forever and ignores SIGTERM outlives a failed or interrupted test run (two such fixtures
// ran for days on the maintainer's machine, found 2026-12-02). Every forever-loop in test code must also exit on its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const files = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : /\.(m?js|cjs)$/.test(name) ? [path] : [];
});
const FOREVER = /setInterval\(\s*\(\)\s*=>\s*\{\s*\}\s*,\s*\d+\s*\)/g;
const SELF_EXIT = /setTimeout\(\s*\(\)\s*=>\s*process\.exit\(/;

test("every forever-loop in a test fixture also exits on its own", () => {
  const offenders = [];
  for (const path of files(here)) {
    if (path === fileURLToPath(import.meta.url)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line.match(FOREVER) && !SELF_EXIT.test(line)) offenders.push(`${path.slice(here.length + 1)}: ${line.trim().slice(0, 120)}`);
    }
  }
  assert.deepEqual(offenders, [], "add `setTimeout(() => process.exit(0), 120000)` next to each forever-loop");
});
