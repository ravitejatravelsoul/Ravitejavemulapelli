import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTsConfigGuard } from "../tsconfig-guard.ts";

/**
 * Real incident, 2026-12-01 ("prevent test-induced configuration
 * corruption"): running this e2e suite's several files concurrently
 * raced two real `next build` processes' own tsconfig-sync writes
 * against the SAME shared tsconfig.json, and one landed on Next's
 * `isFirstTimeSetup` path, replacing the whole file with `{}` and
 * silently dropping this project's own `paths`/`strict` settings. These
 * tests run the guard against a real, isolated tsconfig.json (never the
 * repo's own) so they can simulate both the corrupting case and the
 * benign case without touching anything real.
 */

let dir: string;
let originalCwd: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tsconfig-guard-test-"));
  originalCwd = process.cwd();
  process.chdir(dir);
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});

const GOOD_TSCONFIG = JSON.stringify(
  {
    compilerOptions: { strict: true, paths: { "@/*": ["./*"] } },
    include: ["**/*.ts"],
  },
  null,
  2,
);

test("restores paths/strict when a corrupting write drops them (the real incident's exact shape)", async () => {
  writeFileSync(join(dir, "tsconfig.json"), GOOD_TSCONFIG);

  const result = await withTsConfigGuard(() => {
    // Simulates Next's `isFirstTimeSetup` clobber: paths gone, strict flipped.
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: false }, include: ["**/*.ts"] }, null, 2));
    return "build-ran";
  });

  assert.equal(result.value, "build-ran");
  assert.equal(result.restored, true);
  const finalContent = readFileSync(join(dir, "tsconfig.json"), "utf8");
  assert.equal(finalContent, GOOD_TSCONFIG);
});

test("does NOT flag a benign, additive change (e.g. Next's own legitimate 'include' growth) as corruption", async () => {
  writeFileSync(join(dir, "tsconfig.json"), GOOD_TSCONFIG);

  const benignlyGrown = JSON.stringify(
    {
      compilerOptions: { strict: true, paths: { "@/*": ["./*"] } },
      include: ["**/*.ts", ".next-e2e-extra/types/**/*.ts"],
    },
    null,
    2,
  );
  const result = await withTsConfigGuard(() => {
    writeFileSync(join(dir, "tsconfig.json"), benignlyGrown);
    return "build-ran";
  });

  assert.equal(result.restored, false);
  assert.equal(readFileSync(join(dir, "tsconfig.json"), "utf8"), benignlyGrown);
});

test("serializes two concurrent guarded calls — the second never observes the first's build mid-flight", async () => {
  writeFileSync(join(dir, "tsconfig.json"), GOOD_TSCONFIG);

  const order: string[] = [];
  const slow = withTsConfigGuard(async () => {
    order.push("A-start");
    await new Promise((r) => setTimeout(r, 300));
    order.push("A-end");
    return "A";
  });
  // Give the first call a head start so it reliably wins the lock race.
  await new Promise((r) => setTimeout(r, 20));
  const fast = withTsConfigGuard(() => {
    order.push("B-start");
    return "B";
  });

  const [a, b] = await Promise.all([slow, fast]);
  assert.equal(a.value, "A");
  assert.equal(b.value, "B");
  assert.deepEqual(order, ["A-start", "A-end", "B-start"], "B must not start until A's guarded section has fully finished");
});

test("releases its lock directory even when the guarded function throws", async () => {
  writeFileSync(join(dir, "tsconfig.json"), GOOD_TSCONFIG);

  await assert.rejects(
    withTsConfigGuard(() => {
      throw new Error("simulated build failure");
    }),
    /simulated build failure/,
  );
  assert.equal(existsSync(join(dir, ".tsconfig-guard.lock")), false, "the lock must be released even on failure, or every later build would hang");
});
