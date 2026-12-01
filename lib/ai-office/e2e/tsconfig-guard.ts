import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const STALE_LOCK_MS = 3 * 60_000;
// Real incident (2026-12-01): this was originally 90_000 — SHORTER than
// STALE_LOCK_MS — so a lock legitimately held by a slow-but-alive real
// `next build` (which this suite has genuinely seen take well over 90s
// under real concurrent Playwright/browser load) made every OTHER
// waiter give up and fail before staleness-based reclaim could ever
// even apply. A waiter must always be willing to wait at least past the
// point staleness kicks in — otherwise a merely-slow holder looks
// indistinguishable from a truly stuck one. Comfortably longer than
// STALE_LOCK_MS, so a genuinely wedged lock still gets reclaimed well
// within this budget instead of every waiter failing first.
const ACQUIRE_TIMEOUT_MS = 6 * 60_000;

// Computed per call from the live `process.cwd()`, not once at module load
// — every real caller always runs from the repo root so this makes no
// difference in production, but it's what lets this module's own tests
// point it at an isolated temp directory instead of the real tsconfig.json.
function lockDirPath(): string {
  return join(process.cwd(), ".tsconfig-guard.lock");
}
function tsConfigPath(): string {
  return join(process.cwd(), "tsconfig.json");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireLock(lockDir: string): Promise<void> {
  const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "owner.txt"), `${process.pid} ${Date.now()}`);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const info = readFileSync(join(lockDir, "owner.txt"), "utf8");
        const heldSince = Number(info.trim().split(" ")[1]);
        if (!Number.isFinite(heldSince) || Date.now() - heldSince > STALE_LOCK_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // owner.txt missing or mid-write by the current holder — treat the lock as still held and retry.
      }
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for the shared tsconfig.json guard lock — another e2e suite's build held it too long.");
      }
      await sleep(250);
    }
  }
}

function releaseLock(lockDir: string): void {
  try {
    rmSync(lockDir, { recursive: true, force: true });
  } catch {
    /* already gone */
  }
}

export interface TsConfigGuardResult<T> {
  value: T;
  /** True if `fn()` left tsconfig.json's `paths`/`strict` settings corrupted and this guard restored them. Surfacing this (rather than silently healing) is the point: it means the underlying race still happened, just didn't escape this process. */
  restored: boolean;
}

/**
 * Brackets a real `next build` spawn — the only Next.js command this
 * repo's e2e suite runs that touches TypeScript config (`next start`
 * never does; `next dev` would too, but no e2e file here uses it) — with
 * a cross-process lock plus a snapshot/restore safety net.
 *
 * Real incident (2026-12-01): running this e2e suite's several files
 * concurrently — `node --test` runs each matched file as its own OS
 * process — spawns one real `next build` per file, each against its own
 * `distDir` but every one reading/writing the SAME root `tsconfig.json`.
 * Two concurrent builds' own tsconfig-sync writes raced, and one lost,
 * landing on Next's `isFirstTimeSetup` path (`writeConfigurationDefaults.js`),
 * which replaces the WHOLE file with `{}` and rebuilds it from suggested
 * defaults alone — silently dropping this project's own `paths`/`strict`
 * settings and breaking the entire app's production build for every
 * process that read tsconfig.json afterward, not just the two that raced.
 *
 * The lock serializes only the brief build-and-settle window (seconds),
 * not each suite's whole multi-minute test run, so this keeps most of
 * the real cross-file concurrency. The snapshot/restore is a second,
 * independent safety net in case corruption ever happens through a path
 * this lock doesn't cover (e.g. a future Next.js version's `next start`
 * also touching the file, or a process outside this lock's reach).
 */
export async function withTsConfigGuard<T>(fn: () => Promise<T> | T): Promise<TsConfigGuardResult<T>> {
  const lockDir = lockDirPath();
  const configPath = tsConfigPath();
  await acquireLock(lockDir);
  const before = readFileSync(configPath, "utf8");
  try {
    const value = await fn();
    const after = readFileSync(configPath, "utf8");
    let restored = false;
    if (after !== before) {
      const beforeParsed = JSON.parse(before);
      let afterParsed: unknown;
      try {
        afterParsed = JSON.parse(after);
      } catch {
        afterParsed = null;
      }
      const afterOptions = (afterParsed as { compilerOptions?: Record<string, unknown> } | null)?.compilerOptions;
      const lostPaths = JSON.stringify(beforeParsed.compilerOptions?.paths) !== JSON.stringify(afterOptions?.paths);
      const lostStrict = beforeParsed.compilerOptions?.strict !== afterOptions?.strict;
      if (afterParsed === null || lostPaths || lostStrict) {
        writeFileSync(configPath, before);
        restored = true;
      }
    }
    return { value, restored };
  } finally {
    releaseLock(lockDir);
  }
}
