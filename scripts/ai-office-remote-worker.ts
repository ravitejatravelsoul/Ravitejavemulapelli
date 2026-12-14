import "server-only";
import { awaitsScheduledRecovery } from "../lib/ai-office/runner/dispatch-policy.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { runOneCycle } from "../lib/ai-office/runner/runner.ts";
import { chooseNextRemoteProject } from "../lib/ai-office/remote/recovery-eligibility.ts";
import { readProjectsIndex } from "../lib/ai-office/remote/remote-dashboard-store.ts";
import {
  hydrateEphemeralDb,
  flushProjectBundle,
  readOfficeState,
  readProjectBundle,
  writeProjectBundle,
  remoteClientFromEnv,
  GitHubContentConflictError,
} from "../lib/ai-office/remote/remote-state-store.ts";
import { downloadWorkspace, uploadWorkspace } from "../lib/ai-office/remote/remote-workspace-sync.ts";
import { reconcileStaleWorkspaceFileRecords } from "../lib/ai-office/remote/workspace-upload-policy.ts";
import { GitHubClient, GitHubRateLimitError, checkRateLimit, getGlobalGitHubRequestCount } from "../lib/ai-office/remote/github-client.ts";
import { acquireModelCatalog, acquireModelCatalogWithWait, commitModelCatalog, releaseModelCatalogLease, ModelCatalogLeasedError } from "../lib/ai-office/remote/model-catalog.ts";
import { restoreProviderTokenWindows } from "../lib/ai-office/agents/agent-runner.ts";
import type { DatabaseSync } from "node:sqlite";

/**
 * Teja's AI Office — Remote Mode's GitHub Actions worker entry point.
 * Run via:
 *
 *   node --conditions=react-server scripts/ai-office-remote-worker.ts
 *
 * from a checkout of THIS repo (the Office engine code), with cwd set
 * there (matches every other script in this codebase's assumption — see
 * lib/ai-office/db/paths.ts). The workflow that invokes this
 * (teja-ai-office-runtime's .github/workflows/ai-office-remote-worker.yml)
 * checks this repo out into a subdirectory for exactly that reason.
 *
 * One bounded unit of work, exactly like the local Durable Runner's
 * `runOneCycle()` — which this directly calls, unmodified — except:
 *   - state is hydrated from / flushed to the private runtime repo
 *     (GitHub Contents API, optimistic concurrency) instead of a local
 *     `.data/office.db` file
 *   - the workspace filesystem is downloaded from / uploaded to the
 *     runtime repo instead of already being on disk
 *   - "is there more eligible work" after this cycle decides whether to
 *     dispatch a follow-up `workflow_dispatch` run of this same
 *     workflow — this is what makes background execution continue after
 *     the browser (or this process) closes: the CHAIN is driven by the
 *     worker itself, never by anything polling from outside.
 *
 * Required env:
 *   AI_OFFICE_REMOTE_PROJECT_ID   — which project's bundle to operate on
 *   AI_OFFICE_REMOTE_GITHUB_TOKEN — token with contents+actions write on the runtime repo
 *   AI_OFFICE_REMOTE_REPO_OWNER, AI_OFFICE_REMOTE_REPO_NAME
 * Optional env:
 *   AI_OFFICE_REMOTE_REPO_BRANCH  — default "main"
 *   AI_OFFICE_REMOTE_RUN_ID       — identifies this worker for task leasing (leaseOwnerId); defaults to a random id (lower-env/manual runs)
 *   AI_OFFICE_REMOTE_WORKFLOW_FILE — self-dispatch target; default "ai-office-remote-worker.yml"
 *   AI_OFFICE_REMOTE_NO_DISPATCH  — "1" to run exactly one cycle and never self-dispatch (used by lower-env tests that want to observe one step at a time)
 */

function log(message: string): void {
  console.log(`[remote-worker] ${message}`);
}

/**
 * Real incident, Scenario B acceptance run (2026-11-29): the runtime
 * repo's own GitHub App installation token exhausted its hourly API
 * quota mid-cycle, and the worker treated it exactly like a fatal
 * application error — no task failure recorded, no model penalized
 * (GitHub calls never touch task/model state at all — see below), but
 * also no clean, recognized "deferred" outcome; just a crash.
 *
 * `checkRateLimit` hits the one GitHub endpoint documented to never
 * consume the quota it reports on, so this costs nothing even when the
 * installation IS throttled. `MIN_SAFE_REMAINING` leaves real headroom
 * for one real cycle's worst case (catalog acquire+commit, office/
 * project state read+write, a workspace download/upload, a dispatch —
 * comfortably under 50 real calls even for a project with several
 * changed files) rather than waiting for the quota to hit exactly 0,
 * which would let a worker start real, stateful work it can't finish.
 */
const MIN_SAFE_REMAINING = Number(process.env.AI_OFFICE_REMOTE_MIN_SAFE_RATE_LIMIT ?? 50);

async function main(): Promise<void> {
  process.env.AI_OFFICE_CLAUDE_ENABLED="false";
  const projectId = requireEnv("AI_OFFICE_REMOTE_PROJECT_ID");
  const remoteConfig = remoteClientFromEnv();
  const runnerId = process.env.AI_OFFICE_REMOTE_RUN_ID || `manual-${randomUUID()}`;
  const workflowFile = process.env.AI_OFFICE_REMOTE_WORKFLOW_FILE || "ai-office-remote-worker.yml";
  const noDispatch = process.env.AI_OFFICE_REMOTE_NO_DISPATCH === "1";

  log(`starting cycle — project=${projectId} runnerId=${runnerId}`);

  // Pre-flight, free rate-limit check — before ANY real (quota-
  // consuming) call, including acquiring the model catalog lease. On a
  // real throttle, this exits cleanly with no task/project/lease state
  // ever touched: the EXISTING recovery sweep
  // (ai-office-remote-recovery-sweep.ts, already on a GitHub Actions
  // schedule) will notice this project's work is still eligible and
  // dispatch it again once capacity returns — no new scheduling
  // mechanism needed, and no risk of a repeated dispatch attempt
  // burning more quota while still in cooldown, since this worker
  // itself never dispatches a follow-up on this path.
  const quota = await checkRateLimit(remoteConfig);
  if (quota.remaining < MIN_SAFE_REMAINING) {
    log(`GitHub API rate limit too low to safely proceed (remaining=${quota.remaining}/${quota.limit}, resets at ${new Date(quota.resetAt).toISOString()}) — deferring this entire cycle. No task, lease, or project state was touched; the existing recovery sweep will resume this project once capacity returns.`);
    return;
  }
  log(`GitHub API rate limit healthy (remaining=${quota.remaining}/${quota.limit}) — proceeding.`);

  const { bundle, sha: bundleSha } = await readProjectBundle(remoteConfig, projectId);

  if (!bundle) {
    log(`no bundle exists yet for project ${projectId} — nothing to execute. Exiting.`);
    return;
  }

  const project=bundle.tables.projects?.[0];
  const free=project?.routingMode==="FREE_MULTI_MODEL";
  if(!free&&(project?.provider!=="simulated"||project?.aiMode!=="SIMULATED"))throw new Error("Remote worker permits only simulated or FREE_MULTI_MODEL execution");

  // Real incident, Scenario B acceptance run (2026-11-29): two DIFFERENT
  // projects' workers CAN legitimately run concurrently (the GitHub
  // Actions `concurrency` group only serializes runs for the SAME
  // project), so losing a real race for this single, global catalog
  // lease is an expected, recoverable condition — not a bug, and not
  // this worker's fault. Deferred exactly like a rate limit: nothing
  // was ever acquired, so nothing needs releasing, and the project's
  // own next scheduled cycle (or the recovery sweep) tries again.
  let held: Awaited<ReturnType<typeof acquireModelCatalog>> | null = null;
  if (free) {
    try {
      held = await acquireModelCatalogWithWait(remoteConfig);
    } catch (error) {
      if (error instanceof ModelCatalogLeasedError) {
        log(`model catalog is currently busy (${error.message}) — deferring this cycle; a later cycle will retry.`);
        return;
      }
      throw error;
    }
  }
  let db:DatabaseSync|undefined;

  const localWorkspaceRoot = mkdtempSync(join(tmpdir(), "ai-office-remote-workspace-"));
  process.env.AI_OFFICE_WORKSPACES_ROOT = localWorkspaceRoot;

  try {
    log("downloading workspace files from runtime repo...");
    await downloadWorkspace(remoteConfig, projectId);

    // Owner controls remain authoritative, including changes while this job
    // waited for the shared model lease. Workers never write those controls.
    const { state: office } = await readOfficeState(remoteConfig);
    log("hydrating ephemeral database...");
    db = hydrateEphemeralDb(office, bundle,held?.catalog);
    process.env.AI_OFFICE_RUNTIME_CATALOG_REVISION = held ? String(held.catalog.revision) : "";
    process.env.AI_OFFICE_EXECUTION_MODE = "remote";
    if(held)restoreProviderTokenWindows(held.catalog.tokenWindows);

    // Real incident (2026-11-29): a workspace_files row left over from
    // before applyFileOperations enforced the deliverable denylist (or
    // from any other mismatch between the DB manifest and what's
    // really in the synced workspace) crashed the next real AI call's
    // context-building step with an uncaught ENOENT. Reconciled
    // automatically every cycle, for any project, now that the real
    // files are on local disk — no owner action, no per-project script.
    const reconciled = await reconcileStaleWorkspaceFileRecords(db, projectId);
    if (reconciled.removedProhibited.length > 0 || reconciled.removedMissing.length > 0) {
      log(`reconciled stale workspace_files records — removed ${reconciled.removedProhibited.length} prohibited-path record(s) and ${reconciled.removedMissing.length} missing-file record(s).`);
    }

    log("running one bounded cycle...");
    let currentBundleSha = bundleSha;
    const activeDb = db;
    const outcome = await runOneCycle(db, runnerId, {
      execution: {
        onRunStarted: async () => {
          // Publish real activity before provider work; retain CAS protection
          // against concurrent owner mutations for both this and the final write.
          currentBundleSha = await writeProjectBundle(remoteConfig, flushProjectBundle(activeDb, projectId), currentBundleSha);
        },
      },
    });
    log(`cycle outcome: ${outcome.kind}${outcome.detail ? " " + JSON.stringify(outcome.detail) : ""}`);

    log("uploading changed workspace files to runtime repo...");
    const { filesUploaded } = await uploadWorkspace(remoteConfig, projectId);
    log(`workspace: ${filesUploaded} file(s) uploaded`);

    const newBundle = flushProjectBundle(db, projectId);

    try {
      await writeProjectBundle(remoteConfig, newBundle, currentBundleSha);
    } catch (error) {
      if (error instanceof GitHubContentConflictError) {
        // Real conflict backstop — the primary defense is the GitHub
        // Actions `concurrency` group (ai-office-<projectId>), which
        // should make this unreachable in normal operation. If it's
        // ever hit anyway, fail loudly rather than attempt an automatic
        // merge of two concurrent writers' SQL-level changes — that's a
        // meaningfully harder problem than this system needs to solve
        // for a single-owner tool with proper concurrency control
        // already in place. The next scheduled/dispatched cycle will
        // reload the (other writer's) current state and continue
        // correctly from there.
        log(`CONFLICT writing project bundle for ${projectId} — another writer committed first. Not overwriting. Stopping this job.`);
        return;
      }
      throw error;
    }

    // Only project state and model outcomes belong to this worker. Writing
    // hydration timestamps back to owner-controlled office.json caused real
    // cross-project CAS failures and could overwrite a concurrent Office Close.

    if (awaitsScheduledRecovery(outcome.detail)) {
      log("Known provider cooldown exceeds the active dispatch window � durable pending work awaits scheduled recovery; no task attempt consumed.");
      return;
    }

    if (noDispatch) {
      log("AI_OFFICE_REMOTE_NO_DISPATCH=1 — not checking for follow-up work.");
      return;
    }

    if (outcome.kind === "office-closed" || outcome.kind === "live-mode-refused" || outcome.kind === "error") {
      log(`no follow-up dispatch — cycle outcome "${outcome.kind}" needs no further work right now.`);
      return;
    }

    // Fresh authoritative bundles, not cached index statuses or this worker's
    // earlier snapshot, decide which pending project gets the next cycle.
    const { state: continuationOffice } = await readOfficeState(remoteConfig);
    const index: Array<{ id: string }> = await readProjectsIndex(remoteConfig);
    if (!index.some(entry => entry.id === projectId)) index.push({ id: projectId });
    const nextProjectId = await chooseNextRemoteProject(continuationOffice, index, async id => (await readProjectBundle(remoteConfig, id)).bundle);
    if (!nextProjectId) {
      log("no further eligible durable work - chain ends here.");
      return;
    }
    log(`dispatching the next eligible project: ${nextProjectId}`);
    const gh = new GitHubClient(remoteConfig);
    await gh.dispatchWorkflow(workflowFile, { projectId: nextProjectId, taskId: "", runId: randomUUID(), action: "continue" });
    log("follow-up run dispatched.");
  } catch (error) {
    // Real incident (2026-11-29): a rate limit mid-cycle (after the
    // pre-flight check above already passed, e.g. a burst from another
    // concurrent project sharing this same installation) used to crash
    // exactly like any other bug — no task failure is ever recorded
    // here (nothing in this catch touches task/model state; whatever
    // GitHub call failed is strictly infrastructure bookkeeping, never
    // part of executeTask()'s own AI-provider path), so there is
    // nothing to "undo." Whatever this cycle already durably published
    // via onRunStarted's own early write stays exactly as it is — a
    // real task lease with a real, bounded expiry that the NEXT cycle's
    // recoverStaleLeases() already knows how to reclaim correctly. No
    // follow-up is dispatched from here; the recovery sweep's own
    // pre-flight check (ai-office-remote-recovery-sweep.ts) is what
    // resumes this project once capacity genuinely returns.
    if (error instanceof GitHubRateLimitError) {
      const when = error.kind === "primary" ? `resets at ${error.resetAt ? new Date(error.resetAt).toISOString() : "unknown"}` : `retry after ${error.retryAfterMs ?? "unknown"}ms`;
      log(`GitHub API rate limit hit mid-cycle (${error.kind}, ${when}) — deferring. This is infrastructure throttling, not an application defect: no task failure or model-health penalty was recorded.`);
      return;
    }
    throw error;
  } finally {
    // Persist real outcomes even if workspace/project persistence failed. CAS conflicts
    // deliberately leave the lease for inspection instead of discarding failures.
    //
    // Real incident (2026-11-29): a failure BEFORE `db` is ever assigned
    // (downloadWorkspace, hydration) used to skip releasing the lease
    // entirely via this guard's old `held && db` — there is no model-
    // outcome data to persist in that case, but the lease itself still
    // needs releasing. See releaseModelCatalogLease's own docblock.
    //
    // The release/commit call itself is wrapped in its own try/catch:
    // if IT also fails (e.g. the SAME rate limit that caused the
    // original failure), that must never mask the real error this
    // finally block is cleaning up after, and must never crash a
    // second time on top of it. The lease is deliberately left held in
    // that case — the same "explicit recovery review" policy
    // acquireModelCatalog's own docblock already establishes, and the
    // same one scripts/ai-office-remote-release-stuck-catalog-lease.ts
    // is the authorized, auditable way to resolve.
    if (held) {
      try {
        if (db) await commitModelCatalog(remoteConfig, held, db);
        else await releaseModelCatalogLease(remoteConfig, held);
      } catch (releaseError) {
        log(`WARNING — could not release the model catalog lease (left held for inspection): ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`);
      }
    }
    db?.close();
    rmSync(localWorkspaceRoot, { recursive: true, force: true, maxRetries: 3 });
    log(`GitHub API requests this cycle: ${getGlobalGitHubRequestCount()}`);
  }
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Required environment variable "${name}" is not set.`);
  return value;
}

main().catch((error) => {
  console.error("[remote-worker] fatal error:", error);
  process.exitCode = 1;
});
