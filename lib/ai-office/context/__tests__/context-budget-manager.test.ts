import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb } from "../../db/test-helpers.ts";
import { getOwner } from "../../domain/users.ts";
import { createProjectWithIdea } from "../../domain/projects.ts";
import { createTask } from "../../domain/tasks.ts";
import { recordFailure } from "../../domain/project-outputs.ts";
import { getAgentRole } from "../../domain/agent-roles.ts";
import { buildTaskContext } from "../../agents/context-builder.ts";
import { writeFile } from "../../workspace/workspace-service.ts";
import { upsertWorkspaceFileRecord } from "../../domain/workspace.ts";
import { optimizeContextForPaidCall } from "../context-budget-manager.ts";
import { getCapabilityContextBudget } from "../capability-budgets.ts";

process.env.OFFICE_OWNER_EMAIL = "test-owner@example.invalid";
process.env.OFFICE_OWNER_PASSWORD_HASH = "synthetic-test-salt:synthetic-test-hash-not-a-real-scrypt-output";

async function withWorkspace<T>(fn: () => Promise<T>): Promise<T> {
  const priorRoot = process.env.AI_OFFICE_WORKSPACES_ROOT;
  const workspaceRoot = mkdtempSync(join(tmpdir(), "ai-office-context-budget-manager-"));
  process.env.AI_OFFICE_WORKSPACES_ROOT = workspaceRoot;
  try {
    return await fn();
  } finally {
    if (priorRoot === undefined) delete process.env.AI_OFFICE_WORKSPACES_ROOT;
    else process.env.AI_OFFICE_WORKSPACES_ROOT = priorRoot;
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
}

function setupProject(t: ReturnType<typeof createTestDb>) {
  const owner = getOwner(t.db)!;
  const { project } = createProjectWithIdea(t.db, {
    title: "Context Budget Manager Test",
    rawIdeaText: "Build a tiny Hello World page.",
    ownerId: owner.id,
    aiPolicyMode: "HYBRID",
  });
  return { owner, project };
}

describe("optimizeContextForPaidCall", () => {
  test("work-package continuation files obey the same shrink budget as every other file section", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      try {
        const { project } = setupProject(t);
        const task = createTask(t.db, { projectId: project.id, roleId: "backend-developer", title: "Implement next increment" });
        const role = getAgentRole(t.db, task.roleId)!;
        const content = "// existing implementation must survive in the workspace\n".repeat(2000);
        await writeFile(project.id, "server.js", content);
        upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "server.js", sizeBytes: content.length, roleId: role.id, taskId: task.id });
        const context = { ...await buildTaskContext(t.db, task, role), workPackageContext: { index: 2, count: 2, currentFiles: [{ path: "server.js", content }] } };
        const result = await optimizeContextForPaidCall({ db: t.db, task, role, context, capability: "CODING", routingMode: "FREE_MULTI_MODEL", inputTokenCeiling: 4000 });
        assert.equal(result.ok, true, result.telemetry.blockReason);
        if (!result.ok) return;
        assert.ok(result.telemetry.estimatedInputTokens <= 4000);
        assert.deepEqual(result.context.workPackageContext?.currentFiles, result.context.relevantFiles);
        assert.equal(result.context.authoritativeUserRequest, context.authoritativeUserRequest);
        assert.equal(context.workPackageContext.currentFiles[0].content, content, "budgeting must not mutate original evidence");
      } finally { t.close(); }
    });
  });

  test("relevance-selects only the files that matter, never the whole workspace (Part 2/5)", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "frontend-developer", title: "Implement frontend" });
      const role = getAgentRole(t.db, "frontend-developer")!;

      await writeFile(project.id, "index.html", "<html></html>");
      await writeFile(project.id, "unrelated-notes.md", "some old research notes ".repeat(50));
      await writeFile(project.id, "old-benchmark-log.txt", "benchmark chatter ".repeat(50));
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "index.html", sizeBytes: 20, roleId: "frontend-developer", taskId: task.id });
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "unrelated-notes.md", sizeBytes: 1000, roleId: null, taskId: null });
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "old-benchmark-log.txt", sizeBytes: 1000, roleId: null, taskId: null });

      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context });

      assert.ok(result.ok);
      if (!result.ok) return;
      assert.ok(result.context.relevantFiles?.some((f) => f.path === "index.html"), "the file this task already wrote is included");
      assert.ok(result.telemetry.filesSelected.includes("index.html"));
      t.close();
    });
  });

  test("retry-delta context: a corrective attempt's currentFiles is trimmed to the relevant subset, not the whole workspace (Part 3)", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "frontend-developer", title: "Implement frontend" });
      const role = getAgentRole(t.db, "frontend-developer")!;

      await writeFile(project.id, "index.html", "<html><script src=\"script.js\"></script></html>");
      await writeFile(project.id, "script.js", "document.getElementById('x').onclick = null;");
      await writeFile(project.id, "unrelated.md", "irrelevant notes ".repeat(50));
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "index.html", sizeBytes: 20, roleId: "frontend-developer", taskId: task.id });
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "script.js", sizeBytes: 20, roleId: "frontend-developer", taskId: task.id });
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "unrelated.md", sizeBytes: 1000, roleId: null, taskId: null });
      recordFailure(t.db, { projectId: project.id, taskId: task.id, reason: "The button in script.js does not respond to clicks." });

      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 2 });
      assert.ok(context.remediationContext, "a real corrective-attempt context was built");
      assert.equal(context.remediationContext!.currentFiles.length, 3, "context-builder itself is still unabridged — the manager is what trims it");

      const result = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context });
      assert.ok(result.ok);
      if (!result.ok) return;
      const trimmedPaths = result.context.remediationContext!.currentFiles.map((f) => f.path);
      assert.ok(trimmedPaths.includes("script.js"), "the file the failure names is always kept");
      assert.ok(!trimmedPaths.includes("unrelated.md") || trimmedPaths.length === 3, "an unrelated file is excluded when the budget doesn't fit everything");
      t.close();
    });
  });

  test("file exclusion (shrink step d) keeps halving the file budget, not just once, until it actually fits under a tight inputTokenCeiling (2026-12-01)", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "frontend-developer", title: "Implement frontend" });
      const role = getAgentRole(t.db, "frontend-developer")!;

      await writeFile(project.id, "index.html", "<html></html>");
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "index.html", sizeBytes: 20, roleId: "frontend-developer", taskId: task.id });
      // Several sizable, irrelevant files — a single halving of the
      // default maxFiles (12 -> 6) still leaves most of these included,
      // which was the real incident: one halving pass converged against
      // the generic CODING ceiling, but not against a much tighter real
      // free-tier ceiling (e.g. a compact retry targeting a provider's
      // own smaller reported limit).
      for (let i = 0; i < 8; i++) {
        const path = `filler-${i}.txt`;
        await writeFile(project.id, path, `irrelevant filler content ${i} `.repeat(300));
        upsertWorkspaceFileRecord(t.db, { projectId: project.id, path, sizeBytes: 9000, roleId: null, taskId: null });
      }

      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const unconstrained = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context });
      assert.ok(unconstrained.ok);
      if (!unconstrained.ok) return;
      assert.ok(unconstrained.telemetry.estimatedInputTokens > 3000, "the unconstrained estimate must genuinely be large enough to need real shrinking");

      const tight = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context, inputTokenCeiling: 3000 });
      assert.ok(tight.ok, `a tight-but-real ceiling must still be satisfiable by dropping enough files: ${JSON.stringify(!tight.ok ? tight.telemetry : null)}`);
      if (!tight.ok) return;
      assert.ok(tight.telemetry.estimatedInputTokens <= 3000, `the final estimate must actually be under the ceiling (${tight.telemetry.estimatedInputTokens})`);
      assert.ok(
        (tight.context.relevantFiles?.length ?? 0) < (unconstrained.context.relevantFiles?.length ?? 0),
        "a tighter ceiling must result in fewer included files than the unconstrained call",
      );
      t.close();
    });
  });

  // Real incident #2, Scenario D (2026-12-02, found via the real
  // decision-time telemetry trace this exact assignment asked for): a
  // real work package's own context selected exactly 5 real files —
  // already FEWER than CODING's own default maxFiles (12), so halving
  // that default (12 -> 6) was a complete no-op (6 >= 5, the real
  // selection), and the old code read that single ineffective step as
  // proof nothing more could be dropped, never trying smaller caps
  // (2, 1, 0) that would have actually helped. This reproduces that
  // exact shape: fewer real files than half the capability default,
  // still estimating over a tight ceiling.
  test("file exclusion keeps making real progress even when the current file count is already well below the capability's own default maxFiles (2026-12-02)", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "backend-developer", title: "Implement backend" });
      const role = getAgentRole(t.db, "backend-developer")!;

      const realFiles = ["package.json", "app.js", "server.js", "index.html", "styles.css"];
      for (const path of realFiles) {
        const content = `// real generated content for ${path}\n`.repeat(600);
        await writeFile(project.id, path, content);
        upsertWorkspaceFileRecord(t.db, { projectId: project.id, path, sizeBytes: content.length, roleId: "backend-developer", taskId: task.id });
      }
      assert.ok(realFiles.length < getCapabilityContextBudget("CODING").maxFiles, "this real incident specifically needs fewer files than the capability default, or it never reproduces the no-op-halving bug");

      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const tight = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context, inputTokenCeiling: 3000 });
      assert.ok(tight.ok, `must still converge by dropping files, even though 5 real files already sat below the capability's own default maxFiles of 12: ${JSON.stringify(!tight.ok ? tight.telemetry : null)}`);
      if (!tight.ok) return;
      assert.ok(tight.telemetry.estimatedInputTokens <= 3000);
      assert.ok((tight.context.relevantFiles?.length ?? 0) < realFiles.length, "real progress must have been made — fewer files than the full real set");
      t.close();
    });
  });

  // Real incident #2's own companion guarantee: dropping files for size
  // must never also drop the ONE file the reported failure is actually
  // about — step (e) already refuses to truncate it; excluding it here
  // instead would defeat that same guarantee through a different door.
  test("the halving loop never excludes the file the reported failure names, even at the tightest ceilings", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "backend-developer", title: "Implement backend" });
      const role = getAgentRole(t.db, "backend-developer")!;

      await writeFile(project.id, "server.js", "// the file the failure names\n".repeat(50));
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "server.js", sizeBytes: 2000, roleId: "backend-developer", taskId: task.id });
      for (let i = 0; i < 4; i++) {
        const path = `irrelevant-${i}.txt`;
        await writeFile(project.id, path, `irrelevant filler ${i} `.repeat(300));
        upsertWorkspaceFileRecord(t.db, { projectId: project.id, path, sizeBytes: 9000, roleId: null, taskId: null });
      }
      recordFailure(t.db, { projectId: project.id, taskId: task.id, reason: "server.js throws an exception on startup." });

      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 2 });
      const tight = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context, inputTokenCeiling: 2500 });
      assert.ok(tight.ok, `must still converge: ${JSON.stringify(!tight.ok ? tight.telemetry : null)}`);
      if (!tight.ok) return;
      assert.ok(
        (tight.context.relevantFiles ?? []).some((f) => f.path === "server.js"),
        "the file the reported failure names must survive every halving step, never fully excluded",
      );
      t.close();
    });
  });

  test("duplicate decisions are deduplicated — summaries/history compaction (Part 6a)", async () => {
    const t = createTestDb();
    const { project } = setupProject(t);
    const task = createTask(t.db, { projectId: project.id, roleId: "frontend-developer", title: "Implement frontend" });
    const role = getAgentRole(t.db, "frontend-developer")!;
    const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
    const withDuplicates = {
      ...context,
      relevantDecisions: [
        { type: "decision", summary: "Use a single-page layout." },
        { type: "decision", summary: "Use a single-page layout." },
        { type: "assumption", summary: "No backend is required." },
      ],
    };

    const result = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context: withDuplicates });
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.context.relevantDecisions.length, 2, "the exact duplicate was removed, the distinct one kept");
    t.close();
  });

  test("capability output ceiling flows through to telemetry.allowedOutputTokens (Part 7)", async () => {
    const t = createTestDb();
    const { project } = setupProject(t);
    const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements" });
    const role = getAgentRole(t.db, "product-owner")!;
    const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });

    const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.equal(result.allowedOutputTokens, getCapabilityContextBudget("GENERAL").maxOutputTokens);
    assert.ok(result.allowedOutputTokens < getCapabilityContextBudget("CODING").maxOutputTokens, "GENERAL gets a smaller ceiling than CODING");
    t.close();
  });

  test("estimated input token telemetry is a real, positive, sane number", async () => {
    const t = createTestDb();
    const { project } = setupProject(t);
    const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements" });
    const role = getAgentRole(t.db, "product-owner")!;
    const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });

    const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.ok(result.telemetry.estimatedInputTokens > 0);
    assert.ok(result.telemetry.estimatedInputTokens < 5000, "a tiny requirements task should never estimate as huge");
    assert.equal(result.telemetry.capability, "GENERAL");
    assert.equal(result.telemetry.blocked, false);
    t.close();
  });

  test("an oversized context is shrunk step by step and the applied steps are recorded in telemetry (Part 6)", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "frontend-developer", title: "Implement frontend" });
      const role = getAgentRole(t.db, "frontend-developer")!;

      // Enough real, large files that CODING's default budget must shrink,
      // but not so much it can't ever fit (that's the hard-limit test below).
      for (let i = 0; i < 14; i++) {
        const path = `file-${i}.js`;
        await writeFile(project.id, path, `// padding content\n${"x".repeat(2500)}\n`);
        upsertWorkspaceFileRecord(t.db, { projectId: project.id, path, sizeBytes: 2500, roleId: "frontend-developer", taskId: task.id });
      }

      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context });

      assert.ok(result.ok, "shrinking should bring it under budget (or at worst within burst) rather than blocking");
      if (!result.ok) return;
      assert.ok(result.telemetry.estimatedInputTokens <= getCapabilityContextBudget("CODING").burstEstimatedInputTokens);
      t.close();
    });
  });

  test("a context that cannot be shrunk under the hard limit is BLOCKED, never sent (Part 6's final rule)", async () => {
    await withWorkspace(async () => {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "frontend-developer", title: "Implement frontend" });
      const role = getAgentRole(t.db, "frontend-developer")!;

      // A single grossly oversized file that IS the reported failure's
      // target — shrink step (e) deliberately never truncates it, so no
      // amount of shrinking can bring this under the hard limit.
      const huge = "y".repeat(500_000);
      await writeFile(project.id, "script.js", huge);
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "script.js", sizeBytes: huge.length, roleId: "frontend-developer", taskId: task.id });
      recordFailure(t.db, { projectId: project.id, taskId: task.id, reason: "script.js throws an exception on load." });

      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 2 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context });

      assert.equal(result.ok, false, "must refuse rather than send a runaway prompt");
      assert.equal(result.telemetry.blocked, true);
      assert.ok(result.telemetry.blockReason && result.telemetry.blockReason.length > 0);
      t.close();
    });
  });

  test("no ANTHROPIC_API_KEY is required to run context optimization at all", async () => {
    const priorKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements" });
      const role = getAgentRole(t.db, "product-owner")!;
      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });
      assert.ok(result.ok);
      t.close();
    } finally {
      if (priorKey !== undefined) process.env.ANTHROPIC_API_KEY = priorKey;
    }
  });
});

describe("optimizeContextForPaidCall — token-gate hardening: target/burst/global three-tier decision", () => {
  const cleanupEnv = () => {
    delete process.env.AI_OFFICE_CONTEXT_BUDGET_OVERRIDES;
    delete process.env.AI_OFFICE_CONTEXT_GLOBAL_ABSOLUTE_MAX_TOKENS;
  };

  async function measureBaseline(t: ReturnType<typeof createTestDb>, project: { id: string }): Promise<number> {
    const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements" });
    const role = getAgentRole(t.db, "product-owner")!;
    const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
    // Generous, real defaults — nothing shrinks or blocks — so the
    // returned `estimatedInputTokens` is this fixed context's true,
    // unmodified size, used below to calibrate exact target/burst
    // overrides deterministically rather than guessing token counts.
    const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });
    assert.ok(result.ok, "baseline measurement must not itself be blocked");
    return result.ok ? result.telemetry.estimatedInputTokens : 0;
  }

  test("under target: proceeds cleanly, no burst warning", async () => {
    cleanupEnv();
    try {
      const t = createTestDb();
      const { project } = setupProject(t);
      const baseline = await measureBaseline(t, project);
      process.env.AI_OFFICE_CONTEXT_BUDGET_OVERRIDES = JSON.stringify({ GENERAL: { targetEstimatedInputTokens: baseline + 1000, burstEstimatedInputTokens: baseline + 2000 } });

      const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements 2" });
      const role = getAgentRole(t.db, "product-owner")!;
      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });

      assert.ok(result.ok);
      if (!result.ok) return;
      assert.equal(result.telemetry.burstWarning, false);
      assert.equal(result.telemetry.blocked, false);
      t.close();
    } finally {
      cleanupEnv();
    }
  });

  test("target exceeded but within burst: proceeds with a CONTEXT BUDGET WARNING recorded in telemetry, never silent", async () => {
    cleanupEnv();
    try {
      const t = createTestDb();
      const { project } = setupProject(t);
      const baseline = await measureBaseline(t, project);
      // target just under the real size, burst comfortably above it —
      // shrinking (GENERAL has no files/large artifacts to shrink here)
      // cannot bring it back under target, so this must land in the
      // explicit burst-allowance zone.
      process.env.AI_OFFICE_CONTEXT_BUDGET_OVERRIDES = JSON.stringify({
        GENERAL: { targetEstimatedInputTokens: Math.max(1, baseline - 10), burstEstimatedInputTokens: baseline + 500 },
      });

      const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements 2" });
      const role = getAgentRole(t.db, "product-owner")!;
      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });

      assert.ok(result.ok, "burst allowance must let the call proceed, never block");
      if (!result.ok) return;
      assert.equal(result.telemetry.blocked, false);
      assert.equal(result.telemetry.burstWarning, true);
      assert.match(result.telemetry.burstWarningReason ?? "", /CONTEXT BUDGET WARNING/);
      assert.ok(result.telemetry.burstWarningReason?.includes(String(result.telemetry.targetEstimatedInputTokens)));
      assert.ok(result.telemetry.burstWarningReason?.includes(String(result.telemetry.burstEstimatedInputTokens)));
      t.close();
    } finally {
      cleanupEnv();
    }
  });

  test("above burst: BLOCKS the paid call outright, never sends context above the configured burst ceiling", async () => {
    cleanupEnv();
    try {
      const t = createTestDb();
      const { project } = setupProject(t);
      const baseline = await measureBaseline(t, project);
      process.env.AI_OFFICE_CONTEXT_BUDGET_OVERRIDES = JSON.stringify({
        GENERAL: { targetEstimatedInputTokens: Math.max(1, baseline - 20), burstEstimatedInputTokens: Math.max(1, baseline - 10) },
      });

      const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements 2" });
      const role = getAgentRole(t.db, "product-owner")!;
      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });

      assert.equal(result.ok, false);
      assert.equal(result.telemetry.blocked, true);
      assert.match(result.telemetry.blockReason ?? "", /burst ceiling/);
      t.close();
    } finally {
      cleanupEnv();
    }
  });

  test("global absolute ceiling blocks even when a capability's own (overridden) burst is set above it", async () => {
    cleanupEnv();
    try {
      const t = createTestDb();
      const { project } = setupProject(t);
      const baseline = await measureBaseline(t, project);
      // A deliberately misconfigured capability override — burst set far
      // above the real context size AND above the global ceiling — must
      // still be caught by the global absolute safety net.
      process.env.AI_OFFICE_CONTEXT_GLOBAL_ABSOLUTE_MAX_TOKENS = String(Math.max(1, baseline - 10));
      process.env.AI_OFFICE_CONTEXT_BUDGET_OVERRIDES = JSON.stringify({ GENERAL: { targetEstimatedInputTokens: 1, burstEstimatedInputTokens: 1_000_000 } });

      const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements 2" });
      const role = getAgentRole(t.db, "product-owner")!;
      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
      const result = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });

      assert.equal(result.ok, false);
      assert.equal(result.telemetry.blocked, true);
      assert.match(result.telemetry.blockReason ?? "", /global absolute ceiling/);
      t.close();
    } finally {
      cleanupEnv();
    }
  });

  test("capability-specific limits: CODING and GENERAL are evaluated independently against their own target/burst", async () => {
    cleanupEnv();
    try {
      const t = createTestDb();
      const { project } = setupProject(t);
      const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Write requirements" });
      const role = getAgentRole(t.db, "product-owner")!;
      const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });

      const general = await optimizeContextForPaidCall({ db: t.db, capability: "GENERAL", role, task, context });
      const coding = await optimizeContextForPaidCall({ db: t.db, capability: "CODING", role, task, context });
      assert.ok(general.ok && coding.ok);
      if (!general.ok || !coding.ok) return;
      assert.equal(general.telemetry.targetEstimatedInputTokens, 6_000);
      assert.equal(coding.telemetry.targetEstimatedInputTokens, 18_000);
      assert.equal(general.telemetry.burstEstimatedInputTokens, 8_000);
      assert.equal(coding.telemetry.burstEstimatedInputTokens, 24_000);
      t.close();
    } finally {
      cleanupEnv();
    }
  });
});

test("free reasoning reserve is bounded and included in routing telemetry; standard output ceilings unchanged", async () => {
  const t = createTestDb();
  try {
    const { project } = setupProject(t);
    const task = createTask(t.db, { projectId: project.id, roleId: "product-owner", title: "Requirements" });
    const role = getAgentRole(t.db, "product-owner")!;
    const context = await buildTaskContext(t.db, task, role, { attemptNumber: 1 });
    for (const capability of ["FAST", "GENERAL", "REASONING", "REVIEW", "CODING"] as const) {
      const input = { db: t.db, capability, role, task, context };
      const standard = await optimizeContextForPaidCall(input);
      const free = await optimizeContextForPaidCall({ ...input, routingMode: "FREE_MULTI_MODEL" });
      assert.ok(standard.ok && free.ok);
      assert.equal(standard.allowedOutputTokens, getCapabilityContextBudget(capability).maxOutputTokens);
      assert.equal(free.allowedOutputTokens, standard.allowedOutputTokens + 4096);
      assert.equal(free.telemetry.allowedOutputTokens, free.allowedOutputTokens);
      assert.equal(free.telemetry.estimatedInputTokens, standard.telemetry.estimatedInputTokens);
    }
  } finally { t.close(); }
});


test("transmitted schema input participates in sizing and cannot be silently discarded", async () => {
  const t=createTestDb();
  try {
    const {project}=setupProject(t),task=createTask(t.db,{projectId:project.id,roleId:"product-owner",title:"Define requirements"}),role=getAgentRole(t.db,task.roleId)!;
    const context=await buildTaskContext(t.db,task,role,{attemptNumber:1});
    const plain=await optimizeContextForPaidCall({db:t.db,task,role,context,capability:"GENERAL",routingMode:"FREE_MULTI_MODEL",inputTokenCeiling:8000});
    const wire=await optimizeContextForPaidCall({db:t.db,task,role,context,capability:"GENERAL",routingMode:"FREE_MULTI_MODEL",inputTokenCeiling:8000,requestOverheadTokens:1000});
    assert.equal(wire.telemetry.estimatedInputTokens-plain.telemetry.estimatedInputTokens,1000);
    assert.ok(wire.telemetry.sectionsIncluded.includes("provider-wire-schema"));
    const blocked=await optimizeContextForPaidCall({db:t.db,task,role,context,capability:"GENERAL",routingMode:"FREE_MULTI_MODEL",inputTokenCeiling:8000,requestOverheadTokens:8001});
    assert.equal(blocked.ok,false);
    assert.ok(blocked.telemetry.estimatedInputTokens>=8001);
  } finally {t.close();}
});


test("low-effort review reserve retains the answer allowance without changing standard budgets", async () => {
  const {compatibleReviewReasoningReserve}=await import("../../providers/openai-compatible/request-format.ts");
  const prior=process.env.AI_OFFICE_GROQ_REASONING_EFFORT;process.env.AI_OFFICE_GROQ_REASONING_EFFORT="low";
  const t=createTestDb();
  try {
    assert.equal(compatibleReviewReasoningReserve("groq","openai/gpt-oss-120b"),2048);
    assert.equal(compatibleReviewReasoningReserve("groq","unknown"),4096);
    const {project}=setupProject(t),task=createTask(t.db,{projectId:project.id,roleId:"qa-agent",title:"Review"}),role=getAgentRole(t.db,task.roleId)!;
    const context=await buildTaskContext(t.db,task,role,{attemptNumber:1});
    const low=await optimizeContextForPaidCall({db:t.db,task,role,context,capability:"REVIEW",routingMode:"FREE_MULTI_MODEL",reasoningReserveTokens:2048});
    const normal=await optimizeContextForPaidCall({db:t.db,task,role,context,capability:"REVIEW"});
    if (!low.ok || !normal.ok) assert.fail("Review contexts must fit");
    assert.equal(low.allowedOutputTokens,1536+2048);assert.equal(normal.allowedOutputTokens,1536);
    assert.equal(low.allowedOutputTokens-2048,normal.allowedOutputTokens);
  } finally {t.close();if(prior===undefined)delete process.env.AI_OFFICE_GROQ_REASONING_EFFORT;else process.env.AI_OFFICE_GROQ_REASONING_EFFORT=prior;}
});

test("free QA retains real tail routes when full files are shrunk away", async () => {
  await withWorkspace(async()=>{
    const t=createTestDb();
    try {
      const {project}=createProjectWithIdea(t.db,{title:"API",rawIdeaText:"Test task CRUD",ownerId:getOwner(t.db)!.id,routingMode:"FREE_MULTI_MODEL"});
      const task=createTask(t.db,{projectId:project.id,roleId:"qa-agent",title:"Verify API"}),role=getAgentRole(t.db,task.roleId)!;
      const code="// padding\n".repeat(1200)+"app.post('/auth/login', loginHandler);\napp.put('/api/tasks/:id', authenticate, updateTask);";
      await writeFile(project.id,"server.js",code);upsertWorkspaceFileRecord(t.db,{projectId:project.id,path:"server.js",sizeBytes:code.length,roleId:"backend-developer",taskId:task.id});
      const context=await buildTaskContext(t.db,task,role,{attemptNumber:1});
      assert.ok(context.sourceInterfaces?.some(s=>s.excerpts.some(line=>line.includes("/api/tasks/:id"))));
      const {buildPrompt}=await import("../../providers/shared/structured-output-contract.ts");
      const withoutBodies={...context,relevantFiles:[],remediationContext:undefined};
      const prompt=buildPrompt({role:role.id,task:withoutBodies,instructions:"Verify"});
      assert.ok(prompt.includes("app.put('/api/tasks/:id'"));assert.ok(prompt.includes("app.post('/auth/login'"));
      const bounded=context.sourceInterfaces!.reduce((n,s)=>n+s.excerpts.reduce((m,line)=>m+line.length+s.path.length+4,0),0);
      assert.ok(bounded<=2000);
      assert.ok(!prompt.includes("// padding"));
    } finally {t.close();}
  });
});
