import "server-only";
import { GitHubClient } from "../lib/ai-office/remote/github-client.ts";
import { readModelCatalog, CATALOG_PATH } from "../lib/ai-office/remote/model-catalog.ts";
import { remoteClientFromEnv } from "../lib/ai-office/remote/remote-state-store.ts";

/**
 * Owner-operated, one-time-per-incident healing tool — explicit and
 * auditable, never run automatically. See model-catalog.ts's own
 * `acquireModelCatalog` docblock: "No automatic lease stealing: an
 * interrupted worker requires explicit recovery review. This fails
 * closed rather than discarding possibly unpersisted provider
 * failures." A worker that gets externally killed (GitHub Actions'
 * own job timeout, a cancelled run) never reaches its own `finally`
 * block (`commitModelCatalog`, which is the ONLY thing that ever
 * clears `lease`), so the catalog — a single, GLOBAL resource shared
 * by every project's cycle, not a per-project one — stays locked
 * forever until an owner confirms the holder is genuinely dead and
 * clears it by hand.
 *
 * Real incident, Scenario B acceptance run (2026-11-27): GitHub
 * Actions run 46036702828 was cancelled by its own 15-minute job
 * timeout (root-caused and fixed separately — see backend-
 * verification.ts's workspace-isolation fix) partway through
 * `uploadWorkspace`, well after it had already acquired the model
 * catalog lease. The process was killed outright, never ran its own
 * `finally`, and the lease (acquired at 2026-11-27T16:49Z, self-
 * recorded `expiresAt` 2026-11-27T17:09Z) was still present almost two
 * days later, blocking every project's FREE_MULTI_MODEL cycle in this
 * entire office, not just the one that happened to trigger it.
 *
 * Safety: this NEVER clears a lease whose own `expiresAt` has not yet
 * passed — only a lease the catalog's own writer already declared
 * expired is a candidate, and even then only after the caller has
 * independently confirmed (e.g. via `gh run view` on the real holder,
 * named in the lease id convention `gh-<runId>-<n>`) that the holding
 * process is actually gone, not merely slow.
 *
 * Usage (from this repo's root, with Remote Mode env vars set):
 *   node --conditions=react-server scripts/ai-office-remote-release-stuck-catalog-lease.ts
 */

function log(message: string): void {
  console.log(`[release-stuck-catalog-lease] ${message}`);
}

async function main(): Promise<void> {
  const config = remoteClientFromEnv();
  const { catalog, sha } = await readModelCatalog(config);
  if (!catalog || !sha) {
    log("no catalog found — nothing to release.");
    return;
  }
  if (!catalog.lease) {
    log("catalog is not currently leased — nothing to do.");
    return;
  }
  if (catalog.lease.expiresAt >= Date.now()) {
    log(`REFUSING — this lease (id=${catalog.lease.id}) has not yet reached its own recorded expiry (${new Date(catalog.lease.expiresAt).toISOString()}); it may still be held by a genuinely live worker. Re-run after it expires, or confirm independently that its holder is dead before forcing this.`);
    process.exitCode = 1;
    return;
  }

  log(`lease id=${catalog.lease.id} expired at ${new Date(catalog.lease.expiresAt).toISOString()} — clearing it now. Every other field (models, providers, benchmarks, eligibility, tokenWindows) is left completely unchanged.`);
  const released = { ...catalog, lease: null };
  await new GitHubClient(config).putFile(CATALOG_PATH, JSON.stringify(released), {
    message: "chore(routing): release a confirmed-dead worker's expired model catalog lease",
    expectedSha: sha,
  });
  log("lease released. The catalog is free for the next worker cycle to acquire.");
}

main().catch((error) => {
  console.error("[release-stuck-catalog-lease] fatal error:", error);
  process.exitCode = 1;
});
