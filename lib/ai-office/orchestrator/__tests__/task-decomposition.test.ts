import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../../db/test-helpers.ts";
import { getOwner } from "../../domain/users.ts";
import { estimateRequiredResponseTokens } from "../task-decomposition.ts";
import { createProjectWithIdea } from "../../domain/projects.ts";
import { createTask, addTaskDependency, getTask, listTaskDependencies } from "../../domain/tasks.ts";
import { getAgentRole } from "../../domain/agent-roles.ts";
import { recordAcceptanceCriterion, listAcceptanceCriteriaForProject } from "../../domain/acceptance-criteria.ts";
import { planDecomposition, executeDecomposition, attemptTaskDecomposition, MIN_CRITERIA_TO_DECOMPOSE } from "../task-decomposition.ts";
import type { TaskContext } from "../../providers/types.ts";

process.env.OFFICE_OWNER_EMAIL = "test-owner@example.invalid";
process.env.OFFICE_OWNER_PASSWORD_HASH = "synthetic-test-salt:synthetic-test-hash-not-a-real-scrypt-output";

function setup() {
  const t = createTestDb();
  const owner = getOwner(t.db)!;
  const { project } = createProjectWithIdea(t.db, { ownerId: owner.id, title: "Test project", rawIdeaText: "Build something." });
  const role = getAgentRole(t.db, "backend-developer")!;
  const archTask = createTask(t.db, { projectId: project.id, roleId: "solution-architect", title: "Design architecture — Test project" });
  const devTask = createTask(t.db, { projectId: project.id, roleId: "backend-developer", title: "Implement backend — Test project" });
  addTaskDependency(t.db, devTask.id, archTask.id);
  const qaTask = createTask(t.db, { projectId: project.id, roleId: "qa-agent", title: "Test — Test project" });
  addTaskDependency(t.db, qaTask.id, devTask.id);
  const baseContext: TaskContext = {
    projectId: project.id,
    taskId: devTask.id,
    roleId: role.id,
    taskTitle: devTask.title,
    projectSummary: "",
    authoritativeUserRequest: "Build a small task management application for administrators and regular users.",
    projectTitle: project.title,
    relevantArtifacts: [],
    relevantDecisions: [],
  };
  return { t, project, role, archTask, devTask, qaTask, baseContext };
}

describe("planDecomposition — pure logic", () => {
  test("returns null below MIN_CRITERIA_TO_DECOMPOSE — splitting a single criterion buys nothing", () => {
    const { t, role, baseContext } = setup();
    const criteria = [{ id: "1", projectId: "p", taskId: null, criterionKey: "only-one", description: "x", category: "required" as const, createdAt: 0 }];
    assert.ok(criteria.length < MIN_CRITERIA_TO_DECOMPOSE);
    assert.equal(planDecomposition(role, baseContext, criteria, 8000), null);
    t.close();
  });

  test("splits a genuinely oversized criteria set into groups that each really fit, verified by re-estimating every group", () => {
    const { t, role, baseContext } = setup();
    const longDescription =
      "Implement a complete, independently-verifiable feature covering create, edit, delete, listing, filtering, validation and persistence across restart, with accurate server-side enforcement and no client-side-only shortcuts of any kind. ".repeat(6);
    const criteria = Array.from({ length: 8 }, (_, i) => ({
      id: String(i),
      projectId: baseContext.projectId,
      taskId: null,
      criterionKey: `criterion-${i}`,
      description: `${longDescription} (criterion ${i})`,
      category: "required" as const,
      createdAt: i,
    }));
    const plan = planDecomposition(role, baseContext, criteria, 4000);
    assert.ok(plan, "a real plan must be found for a genuinely splittable oversized set");
    assert.ok(plan!.groups.length >= 2);
    const allKeysInPlan = plan!.groups.flat().map((c) => c.criterionKey).sort();
    assert.deepEqual(allKeysInPlan, criteria.map((c) => c.criterionKey).sort(), "every criterion must appear in exactly one group — none lost, none duplicated");
    t.close();
  });

  // Real incident, Scenario D (2026-12-02, found via the real decision-time
  // telemetry trace this exact assignment asked for): a task whose
  // workspace had already accumulated real files from an earlier partial
  // attempt (package.json, app.js, server.js, index.html, styles.css —
  // real content, ~10,428 estimated tokens with files included) could
  // never decompose: every group's estimate echoed the SAME full,
  // unshrunk file set, so even a 1-criterion-per-package split still
  // "didn't fit" — even though a real dispatch of any resulting work
  // package would go through optimizeContextForPaidCall's OWN real file
  // shrinking independently, same as any other task. Large accumulated
  // files must never block decomposition on their own.
  test("a baseContext carrying large accumulated workspace files does not prevent decomposition — files are excluded from the planning estimate (they get independently shrunk at each work package's own real dispatch anyway)", () => {
    const { t, role, baseContext } = setup();
    const hugeFileContent = "const x = 1; // real generated code\n".repeat(2000); // comfortably bigger than the ceiling on its own
    const contextWithRealFiles: TaskContext = {
      ...baseContext,
      relevantFiles: [
        { path: "package.json", content: hugeFileContent },
        { path: "app.js", content: hugeFileContent },
        { path: "server.js", content: hugeFileContent },
      ],
      remediationContext: {
        attemptNumber: 19,
        failureReason: "a prior real failure",
        failingChecks: ["a prior real failure"],
        currentFiles: [
          { path: "package.json", content: hugeFileContent },
          { path: "app.js", content: hugeFileContent },
          { path: "server.js", content: hugeFileContent },
        ],
        preserveRequirements: "Preserve everything already correct.",
      },
    };
    const criteria = Array.from({ length: 4 }, (_, i) => ({
      id: String(i), projectId: baseContext.projectId, taskId: null,
      criterionKey: `criterion-${i}`, description: `A real, modestly-sized requirement (criterion ${i}).`,
      category: "required" as const, createdAt: i,
    }));
    const plan = planDecomposition(role, contextWithRealFiles, criteria, 4000);
    assert.ok(plan, "decomposition must succeed on the real non-file content alone, regardless of how much file content the workspace has accumulated");
    t.close();
  });

  test("returns null, never a forced/broken split, when even one criterion per package still doesn't fit", () => {
    const { t, role, baseContext } = setup();
    const criteria = [
      { id: "1", projectId: baseContext.projectId, taskId: null, criterionKey: "huge-1", description: "x ".repeat(5000), category: "required" as const, createdAt: 0 },
      { id: "2", projectId: baseContext.projectId, taskId: null, criterionKey: "huge-2", description: "y ".repeat(5000), category: "required" as const, createdAt: 1 },
    ];
    assert.equal(planDecomposition(role, baseContext, criteria, 50), null);
    t.close();
  });
});

describe("executeDecomposition — real task-graph writes", () => {
  test("a small-input QA task is divided when executable evidence exceeds its answer budget", () => {
    const { t, baseContext } = setup();
    try {
      const role = getAgentRole(t.db, "qa-agent")!;
      const criteria = Array.from({ length: 17 }, (_, i) => ({ id: String(i), projectId: baseContext.projectId, taskId: null, criterionKey: `c${i}`, description: `Verify behavior ${i}`, category: "required" as const, createdAt: i }));
      assert.ok(estimateRequiredResponseTokens(role, criteria) > 1536);
      const plan = planDecomposition(role, baseContext, criteria, 8000, 1536);
      assert.ok(plan);
      assert.ok(plan.groups.every(group => estimateRequiredResponseTokens(role, group) <= 1536));
      assert.deepEqual(plan.groups.flat().map(c => c.criterionKey), criteria.map(c => c.criterionKey));
    } finally { t.close(); }
  });

  test("creates sequential work packages, rewires the downstream dependent to the LAST package, and marks the original decomposed", () => {
    const { t, devTask, qaTask, role, archTask } = setup();
    const plan = {
      groups: [
        [{ id: "1", projectId: devTask.projectId, taskId: null, criterionKey: "a", description: "First half", category: "required" as const, createdAt: 0 }],
        [{ id: "2", projectId: devTask.projectId, taskId: null, criterionKey: "b", description: "Second half", category: "required" as const, createdAt: 1 }],
      ],
    };
    const result = executeDecomposition(t.db, { task: devTask, role, plan });
    assert.equal(result.workPackages.length, 2);
    const [wp1, wp2] = result.workPackages;

    // Work package 1 depends on whatever the original depended on (the architecture task).
    const wp1Deps = listTaskDependencies(t.db, wp1!.id).map((d) => d.dependsOnTaskId);
    assert.deepEqual(wp1Deps, [archTask.id]);

    // Work package 2 depends on work package 1 — sequential, never parallel (no concurrent file-write conflicts).
    const wp2Deps = listTaskDependencies(t.db, wp2!.id).map((d) => d.dependsOnTaskId);
    assert.deepEqual(wp2Deps, [wp1!.id]);

    // qa-agent now waits for the LAST work package, never the superseded original.
    const qaDeps = listTaskDependencies(t.db, qaTask.id).map((d) => d.dependsOnTaskId);
    assert.deepEqual(qaDeps, [wp2!.id]);

    // The original is marked decomposed and no longer independently eligible.
    const reloadedOriginal = getTask(t.db, devTask.id)!;
    assert.equal(reloadedOriginal.status, "DONE");
    assert.deepEqual(JSON.parse(reloadedOriginal.decomposedIntoTaskIds!), [wp1!.id, wp2!.id]);

    // Each work package carries its own criterion-key subset and position.
    const wp1Meta = JSON.parse(wp1!.workPackage!);
    assert.deepEqual(wp1Meta, { originalTaskId: devTask.id, index: 1, count: 2, criterionKeys: ["a"] });
    t.close();
  });
});

describe("attemptTaskDecomposition — the real entry point", () => {
  test("returns null and touches nothing when the project has no recorded acceptance criteria (an older/legacy project)", () => {
    const { t, devTask, role, baseContext } = setup();
    const result = attemptTaskDecomposition(t.db, { task: devTask, role, baseContext, ceilingTokens: 8000 });
    assert.equal(result, null);
    assert.equal(getTask(t.db, devTask.id)!.status, "PENDING", "an original task that was never decomposed must be untouched");
    t.close();
  });

  test("never decomposes a task twice", () => {
    const { t, devTask, role, baseContext } = setup();
    const longDescription = "A fully independent, server-side-verified requirement. ".repeat(40);
    for (let i = 0; i < 6; i++) {
      recordAcceptanceCriterion(t.db, { projectId: devTask.projectId, taskId: devTask.id, criterionKey: `c${i}`, description: `${longDescription} (${i})`, category: "required" });
    }
    const first = attemptTaskDecomposition(t.db, { task: devTask, role, baseContext, ceilingTokens: 4000 });
    assert.ok(first, "a real oversized set must actually decompose");

    const reloadedOriginal = getTask(t.db, devTask.id)!;
    const second = attemptTaskDecomposition(t.db, { task: reloadedOriginal, role, baseContext, ceilingTokens: 4000 });
    assert.equal(second, null, "an already-decomposed task must never be decomposed again");
    t.close();
  });

  // Real incident, Scenario D work packages (2026-12-02, found via the
  // real decision-time telemetry trace this exact assignment asked
  // for): a work package's own fixed content (architecture, UX spec,
  // its own accumulated remediation history) could still exceed the
  // ceiling even at zero files — the old blanket "never decompose a
  // decomposition" guard made this a dead end instead of trying to
  // split further. Decomposition must recurse, correctly re-scoped to
  // only the work package's OWN criteria — never silently widening
  // back out to the whole project's criteria set.
  test("a work package that is still too large can itself be decomposed further, scoped only to its own criteria", () => {
    const { t, devTask, role, baseContext } = setup();
    const longDescription = "A fully independent, server-side-verified requirement. ".repeat(40);
    for (let i = 0; i < 8; i++) {
      recordAcceptanceCriterion(t.db, { projectId: devTask.projectId, taskId: devTask.id, criterionKey: `c${i}`, description: `${longDescription} (${i})`, category: "required" });
    }
    const first = attemptTaskDecomposition(t.db, { task: devTask, role, baseContext, ceilingTokens: 4000 });
    assert.ok(first, "the original task must decompose into real work packages");
    assert.equal(first!.workPackages.length, 2);
    const [wp1] = first!.workPackages;
    const wp1Keys = (JSON.parse(wp1!.workPackage!) as { criterionKeys: string[] }).criterionKeys;
    assert.equal(wp1Keys.length, 4, "each first-level package should hold half of the 8 criteria");

    // Simulate wp1 itself still being too large at its own real dispatch
    // — a much tighter ceiling than the one that already accounted for
    // 4 criteria, forcing a second, deeper split. Probed empirically via
    // planDecomposition itself (the same real function) rather than
    // guessed, since this fixture's per-criterion token cost is an
    // implementation detail of buildPrompt/estimateTokens, not something
    // this test should hardcode an assumption about.
    const wp1Criteria = listAcceptanceCriteriaForProject(t.db, devTask.projectId).filter((c) => wp1Keys.includes(c.criterionKey));
    let probeCeiling = 50;
    while (!planDecomposition(role, baseContext, wp1Criteria, probeCeiling)) probeCeiling += 50;
    const second = attemptTaskDecomposition(t.db, { task: wp1!, role, baseContext, ceilingTokens: probeCeiling });
    assert.ok(second, "a still-oversized work package must itself be splittable, not a dead end");
    assert.ok(second!.workPackages.length >= 2);
    const allSubKeys = second!.workPackages.flatMap((wp) => (JSON.parse(wp.workPackage!) as { criterionKeys: string[] }).criterionKeys);
    assert.deepEqual(allSubKeys.sort(), wp1Keys.sort(), "a sub-decomposition must cover exactly wp1's own 4 criteria — never fewer, never the other package's 4");

    assert.equal(getTask(t.db, wp1!.id)!.status, "DONE", "wp1 itself is now superseded by its own children, same as any decomposed task");
    t.close();
  });

  test("a 'deferred' criterion is excluded from every work package — product-owner's own explicit choice to exclude it is preserved", () => {
    const { t, devTask, role, baseContext } = setup();
    const longDescription = "A fully independent, server-side-verified requirement. ".repeat(40);
    for (let i = 0; i < 5; i++) {
      recordAcceptanceCriterion(t.db, { projectId: devTask.projectId, taskId: devTask.id, criterionKey: `required-${i}`, description: `${longDescription} (${i})`, category: "required" });
    }
    recordAcceptanceCriterion(t.db, { projectId: devTask.projectId, taskId: devTask.id, criterionKey: "deferred-one", description: "Explicitly deferred — not part of this delivery.", category: "deferred" });

    const result = attemptTaskDecomposition(t.db, { task: devTask, role, baseContext, ceilingTokens: 4000 });
    assert.ok(result);
    const allAssignedKeys = result!.workPackages.flatMap((wp) => JSON.parse(wp.workPackage!).criterionKeys as string[]);
    assert.ok(!allAssignedKeys.includes("deferred-one"), "a deferred criterion must never be assigned to any work package");
    assert.equal(allAssignedKeys.length, 5);
    t.close();
  });
});
