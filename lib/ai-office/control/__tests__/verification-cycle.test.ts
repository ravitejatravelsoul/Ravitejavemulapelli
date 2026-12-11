import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../../db/test-helpers.ts";
import { createOwner } from "../../domain/users.ts";
import { createProjectWithIdea } from "../../domain/projects.ts";
import { createTask, listTasksForProject, updateTaskStatus } from "../../domain/tasks.ts";
import { recordAcceptanceCriterion } from "../../domain/acceptance-criteria.ts";
import { findEligibleTasks } from "../../runner/eligibility.ts";
import { requestVerificationCycle } from "../verification-cycle.ts";

test("owner re-verification is idempotent, waits for real implementation, and preserves old history", () => {
  const t = createTestDb();
  try {
    const owner = createOwner(t.db, { email: "verification@example.test", passwordHash: "test-only" });
    const project = createProjectWithIdea(t.db, { ownerId: owner.id, title: "Existing app", rawIdeaText: "Build an app" }).project;
    t.db.prepare("UPDATE projects SET status='IN_PROGRESS' WHERE id=?").run(project.id);
    const dev = createTask(t.db, { projectId: project.id, roleId: "backend-developer", title: "Existing implementation" });
    recordAcceptanceCriterion(t.db, { projectId: project.id, taskId: dev.id, criterionKey: "edit", description: "Edit records", category: "required" });
    const input = { projectId: project.id, actorId: owner.id, requestId: "owner-request-1", reason: "Verify the previously missing edit flow" };
    const result = requestVerificationCycle(t.db, input); assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(findEligibleTasks(t.db).map(t => t.id), [dev.id]);
    const count = listTasksForProject(t.db, project.id).length;
    const duplicate = requestVerificationCycle(t.db, input);
    assert.equal(duplicate.ok, true); assert.equal(listTasksForProject(t.db, project.id).length, count);
    updateTaskStatus(t.db, dev.id, "DONE");
    assert.deepEqual(findEligibleTasks(t.db).map(t => t.roleId), ["qa-agent"]);
    assert.equal(requestVerificationCycle(t.db, { ...input, requestId: "intruder", actorId: "another-owner" }).ok, false);
    assert.equal(t.db.prepare("SELECT attemptCount FROM tasks WHERE id=?").get(dev.id)!.attemptCount, 0);
  } finally { t.close(); }
});

test("missing historical criteria require explicit owner reconciliation; only a real Product Owner task may create them", () => {
  const t = createTestDb();
  try {
    const owner = createOwner(t.db, { email: "reconcile@example.test", passwordHash: "test-only" });
    const { project } = createProjectWithIdea(t.db, { ownerId: owner.id, title: "Historical app", rawIdeaText: "Manage inventory" });
    t.db.prepare("UPDATE projects SET status='READY_FOR_REVIEW' WHERE id=?").run(project.id);
    const input = { projectId: project.id, actorId: owner.id, requestId: "reconcile-1", reason: "Verify original requirements after a real edit defect was observed" };
    assert.equal(requestVerificationCycle(t.db, input).ok, false);
    assert.equal(requestVerificationCycle(t.db, { ...input, reconcileMissingCriteria: true }).ok, true);
    assert.deepEqual(findEligibleTasks(t.db).map(t => t.roleId), ["product-owner"]);
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM acceptance_criteria WHERE projectId=?").get(project.id)!.n, 0, "no criteria or evidence is fabricated by the recovery request");
  } finally { t.close(); }
});
