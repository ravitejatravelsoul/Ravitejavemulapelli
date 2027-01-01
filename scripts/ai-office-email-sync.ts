import "server-only";
import { getAppDatabase } from "../lib/ai-office/db/client.ts";
import { getOwner } from "../lib/ai-office/domain/users.ts";
import { getProject } from "../lib/ai-office/domain/projects.ts";
import { EmailAssignmentService } from "../lib/ai-office/email/email-assignment-service.ts";
import { isRemoteExecutionMode } from "../lib/ai-office/remote/execution-mode.ts";
import {
  hydrateEphemeralDb,
  flushProjectBundle,
  readOfficeState,
  writeProjectBundle,
  remoteClientFromEnv,
  REMOTE_SYNTHETIC_OWNER_ID,
  GitHubContentConflictError,
  type RemoteRuntimeConfig,
} from "../lib/ai-office/remote/remote-state-store.ts";
import { readMailboxState, writeMailboxState, restoreMailboxState, dumpMailboxState } from "../lib/ai-office/remote/mailbox-state-store.ts";
import { GitHubClient, checkRateLimit } from "../lib/ai-office/remote/github-client.ts";
import { readModelCatalog } from "../lib/ai-office/remote/model-catalog.ts";

/**
 * The email mailbox's own sync pass — spec §2's "background inbox sync
 * via existing remote scheduling infrastructure." Run it:
 *  - locally, on a cron/Task Scheduler entry the owner sets up on their
 *    own machine (optional — Local Mode's mailbox otherwise only syncs
 *    when the Email Assignments page's "Sync now" button is clicked); or
 *  - in Remote Mode, from a new `schedule:`-triggered GitHub Actions
 *    workflow in the runtime repo, mirroring
 *    ai-office-remote-recovery.yml's exact cron/concurrency/pinned-SHA
 *    pattern — see this phase's final report for the workflow file
 *    this script expects and why it isn't pushed to that repo
 *    automatically.
 *
 * Mirrors ai-office-remote-recovery-sweep.ts's shape: cheap pre-flight
 * checks (rate limit, office open/closed, mailbox paused) before any
 * real work, bounded retries on the shared, racy `projects-index.json`,
 * and never a silent partial failure.
 */

function log(message: string): void {
  console.log(`[email-sync] ${message}`);
}

const MIN_SAFE_REMAINING = Number(process.env.AI_OFFICE_REMOTE_MIN_SAFE_RATE_LIMIT ?? 50);
/** Bounded — `state/projects-index.json` and `state/mailbox.json` are shared, racy files; see remote-projects.ts's identical constant/reasoning. */
const MAX_WRITE_ATTEMPTS = 3;

async function appendToProjectsIndex(gh: GitHubClient, entry: { id: string; title: string; status: string }): Promise<void> {
  for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
    const indexFile = await gh.getFile("state/projects-index.json");
    const existingIndex = indexFile ? (JSON.parse(indexFile.content) as { projects: unknown[] }).projects : [];
    existingIndex.push({ ...entry, updatedAt: new Date().toISOString() });
    try {
      await gh.putFile("state/projects-index.json", JSON.stringify({ projects: existingIndex, updatedAt: new Date().toISOString() }, null, 2) + "\n", {
        message: `chore(state): add ${entry.id} to projects index (email assignment)`,
        expectedSha: indexFile?.sha,
      });
      return;
    } catch (error) {
      if (error instanceof GitHubContentConflictError && attempt < MAX_WRITE_ATTEMPTS) continue;
      log(`project ${entry.id} created, but could not be added to the projects index (it will still appear once the list is refreshed): ${error instanceof Error ? error.message : error}`);
      return;
    }
  }
}

async function writeMailboxStateWithRetry(remoteConfig: RemoteRuntimeConfig, build: () => ReturnType<typeof dumpMailboxState>): Promise<void> {
  for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
    const { sha } = await readMailboxState(remoteConfig);
    try {
      await writeMailboxState(remoteConfig, build(), sha);
      return;
    } catch (error) {
      if (error instanceof GitHubContentConflictError && attempt < MAX_WRITE_ATTEMPTS) continue;
      throw error;
    }
  }
}

async function runLocal(): Promise<void> {
  const db = getAppDatabase();
  const owner = getOwner(db);
  if (!owner) {
    log("no owner account exists yet — nothing to sync against.");
    return;
  }
  const service = new EmailAssignmentService();
  const result = await service.syncOnce(db, { ownerId: owner.id });
  if (result.skippedReason) {
    log(`skipped: ${result.skippedReason}`);
    return;
  }
  log(`processed ${result.processed.length} message(s): ${result.processed.map((p) => p.kind).join(", ") || "(none)"}`);
}

async function runRemote(): Promise<void> {
  const remoteConfig = remoteClientFromEnv();

  const quota = await checkRateLimit(remoteConfig);
  if (quota.remaining < MIN_SAFE_REMAINING) {
    log(`GitHub API rate limit too low to safely sync (remaining=${quota.remaining}/${quota.limit}, resets at ${new Date(quota.resetAt).toISOString()}) — skipping this run. The next scheduled run will retry.`);
    return;
  }

  const { state: office } = await readOfficeState(remoteConfig);
  if (office.state !== "OPEN") {
    log("office is CLOSED — skipping.");
    return;
  }

  const { state: mailboxState } = await readMailboxState(remoteConfig);
  if (!mailboxState.mailbox.enabled) {
    log("mailbox intake is paused — skipping.");
    return;
  }

  // Real autonomous execution (this phase's whole point — work that
  // happens without the owner's machine staying on) requires real
  // free-model routing, exactly like the Headquarters "Start New
  // Project" remote action (app/office/actions/remote-projects.ts).
  // If no catalog has been synchronized yet, or a worker currently
  // holds its lease, skip this cycle entirely rather than consume
  // inbound mail into projects nothing can really execute — the next
  // scheduled run retries, same as the rate-limit pre-flight above.
  const { catalog } = await readModelCatalog(remoteConfig);
  if (!catalog) {
    log("no model catalog has been synchronized yet — real free-model execution isn't available; skipping this run so inbound mail isn't consumed.");
    return;
  }
  if (catalog.lease) {
    log("model catalog is currently leased by another worker — skipping this run.");
    return;
  }

  // No existing project bundle is ever hydrated here: every assignment
  // this pipeline resolves — new idea or existing-repository
  // enhancement alike — creates a brand-new office project (see
  // email-assignment-service.ts's module docblock for why "existing
  // project enhancement" doesn't yet reuse an already-hydrated bundle).
  const db = hydrateEphemeralDb(office, null, catalog);
  restoreMailboxState(db, mailboxState);

  const service = new EmailAssignmentService(undefined, "FREE_MULTI_MODEL");
  const result = await service.syncOnce(db, { ownerId: REMOTE_SYNTHETIC_OWNER_ID });
  if (result.skippedReason) {
    log(`skipped: ${result.skippedReason}`);
    return;
  }

  const gh = new GitHubClient(remoteConfig);
  const createdProjectIds = result.processed
    .map((p) => ("projectId" in p ? p.projectId : null))
    .filter((id): id is string => Boolean(id));

  for (const projectId of createdProjectIds) {
    const project = getProject(db, projectId);
    if (!project) continue;
    const bundle = flushProjectBundle(db, projectId);
    await writeProjectBundle(remoteConfig, bundle, null);
    await appendToProjectsIndex(gh, { id: project.id, title: project.title, status: project.status });
    await gh.dispatchWorkflow("ai-office-remote-worker.yml", { projectId: project.id, taskId: "", runId: crypto.randomUUID(), action: "start" });
    log(`dispatched new project ${project.id} ("${project.title}") from an email assignment.`);
  }

  // Mailbox-wide state (config, authorized repos, messages, any still-
  // unresolved assignment+notifications) is flushed last, after every
  // newly-resolved project's own bundle is already durable — a crash
  // between these two writes leaves at worst a project that exists but
  // isn't yet reflected as "resolved" in mailbox.json, which the next
  // run's dedupe (providerMessageId is already recorded) safely no-ops
  // on rather than recreating.
  await writeMailboxStateWithRetry(remoteConfig, () => dumpMailboxState(db));

  log(`sync complete — processed ${result.processed.length} message(s), ${createdProjectIds.length} new project(s) dispatched.`);
}

async function main(): Promise<void> {
  if (isRemoteExecutionMode()) {
    await runRemote();
  } else {
    await runLocal();
  }
}

main().catch((error) => {
  console.error("[email-sync] fatal error:", error);
  process.exitCode = 1;
});
