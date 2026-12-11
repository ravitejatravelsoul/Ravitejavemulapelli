import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../../db/test-helpers.ts";
import { getOwner } from "../../domain/users.ts";
import { createProjectWithIdea } from "../../domain/projects.ts";
import { createTask } from "../../domain/tasks.ts";
import { recordAcceptanceCriterion } from "../../domain/acceptance-criteria.ts";
import { recordTestResult } from "../../domain/project-outputs.ts";
import { checkAcceptanceCriteriaReadiness, workspaceEvidenceRevision } from "../release-readiness.ts";
import { upsertWorkspaceFileRecord } from "../../domain/workspace.ts";

process.env.OFFICE_OWNER_EMAIL = "test-owner@example.invalid";
process.env.OFFICE_OWNER_PASSWORD_HASH = "synthetic-test-salt:synthetic-test-hash-not-a-real-scrypt-output";

/**
 * Real incident this closes (2026-12-01): Scenario B's expense tracker
 * and Scenario C's travel planner both reached READY_FOR_REVIEW with
 * real, named-missing functionality because nothing checked whether
 * every REQUIRED deliverable actually had real, current passing
 * evidence — QA's own structural checks (page loads, no console
 * errors) are satisfied by a product that's missing an entire feature.
 */

function setup() {
  const t = createTestDb();
  const owner = getOwner(t.db)!;
  const { project } = createProjectWithIdea(t.db, { ownerId: owner.id, title: "Test project", rawIdeaText: "Build something." });
  const task = createTask(t.db, { projectId: project.id, roleId: "qa-agent", title: "Test — Test project" });
  return { t, project, task };
}

describe("checkAcceptanceCriteriaReadiness", () => {
  test("a free project cannot release with missing criteria, model-only claims, or stale revision evidence", () => {
    const { t, project, task } = setup();
    try {
      t.db.prepare("UPDATE projects SET routingMode='FREE_MULTI_MODEL' WHERE id=?").run(project.id);
      assert.equal(checkAcceptanceCriteriaReadiness(t.db, project.id).satisfied, false);
      recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: task.id, criterionKey: "edit", description: "Editing works", category: "required" });
      recordTestResult(t.db, { projectId: project.id, taskId: task.id, status: "PASS", summary: "model claims pass", details: { criterionKey: "edit" } });
      assert.equal(checkAcceptanceCriteriaReadiness(t.db, project.id).satisfied, false);
      recordTestResult(t.db, { projectId: project.id, taskId: task.id, status: "PASS", summary: "actual executed probe", details: { criterionKey: "edit", evidenceSource: "EXECUTED_CRITERION_PROBE", workspaceRevision: workspaceEvidenceRevision(t.db, project.id) } });
      assert.equal(checkAcceptanceCriteriaReadiness(t.db, project.id).satisfied, true);
      upsertWorkspaceFileRecord(t.db, { projectId: project.id, path: "server.js", sizeBytes: 50, roleId: "backend-developer", taskId: task.id });
      assert.equal(checkAcceptanceCriteriaReadiness(t.db, project.id).satisfied, false, "changing the deliverable invalidates old evidence");
    } finally { t.close(); }
  });

  test("a project with no recorded criteria is vacuously satisfied — never a new blocker for an older/legacy project", () => {
    const { t, project } = setup();
    const result = checkAcceptanceCriteriaReadiness(t.db, project.id);
    assert.equal(result.satisfied, true);
    assert.deepEqual(result.unmetCriteria, []);
    t.close();
  });

  test("an unmet REQUIRED criterion with no passing evidence at all blocks readiness", () => {
    const { t, project, task } = setup();
    recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: task.id, criterionKey: "transaction-edit", description: "Edit an existing transaction", category: "required" });
    const result = checkAcceptanceCriteriaReadiness(t.db, project.id);
    assert.equal(result.satisfied, false);
    assert.equal(result.unmetCriteria.length, 1);
    assert.equal(result.unmetCriteria[0]!.criterionKey, "transaction-edit");
    t.close();
  });

  test("a REQUIRED criterion with real PASS evidence (joined by criterionKey) satisfies readiness", () => {
    const { t, project, task } = setup();
    recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: task.id, criterionKey: "transaction-edit", description: "Edit an existing transaction", category: "required" });
    recordTestResult(t.db, { projectId: project.id, taskId: task.id, status: "PASS", summary: "Edited a real transaction via the UI.", details: { criterionKey: "transaction-edit" } });
    const result = checkAcceptanceCriteriaReadiness(t.db, project.id);
    assert.equal(result.satisfied, true);
    t.close();
  });

  test("an OPTIONAL/INFERRED/DEFERRED criterion never blocks readiness, even with no evidence", () => {
    const { t, project, task } = setup();
    recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: task.id, criterionKey: "dark-mode", description: "Dark mode toggle", category: "optional" });
    recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: task.id, criterionKey: "export-csv", description: "Export to CSV", category: "deferred" });
    const result = checkAcceptanceCriteriaReadiness(t.db, project.id);
    assert.equal(result.satisfied, true);
    t.close();
  });

  test("a LATER FAIL for the same criterionKey overrides an earlier PASS — readiness reflects the most recent evidence, not just 'ever passed once'", () => {
    const { t, project, task } = setup();
    recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: task.id, criterionKey: "budget-calc", description: "Accurate budget totals", category: "required" });
    recordTestResult(t.db, { projectId: project.id, taskId: task.id, status: "PASS", summary: "Totals looked right.", details: { criterionKey: "budget-calc" } });
    recordTestResult(t.db, { projectId: project.id, taskId: task.id, status: "FAIL", summary: "A later, more careful re-check found the total is wrong after deleting an item.", details: { criterionKey: "budget-calc" } });
    const result = checkAcceptanceCriteriaReadiness(t.db, project.id);
    assert.equal(result.satisfied, false);
    t.close();
  });

  test("a testResult with no criterionKey in details (an unrelated structural check) never counts as evidence for any criterion", () => {
    const { t, project, task } = setup();
    recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: task.id, criterionKey: "transaction-edit", description: "Edit an existing transaction", category: "required" });
    recordTestResult(t.db, { projectId: project.id, taskId: task.id, status: "PASS", summary: "Page loaded with no console errors." });
    const result = checkAcceptanceCriteriaReadiness(t.db, project.id);
    assert.equal(result.satisfied, false);
    t.close();
  });
});
