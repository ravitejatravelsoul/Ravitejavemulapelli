import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../../db/test-helpers.ts";
import { createOwner } from "../../domain/users.ts";
import { createProjectWithIdea, getProject } from "../../domain/projects.ts";
import { createTask, createTaskWithDependencies, updateTaskStatus } from "../../domain/tasks.ts";
import { recordTestResult } from "../../domain/project-outputs.ts";
import { findStaleDownstreamReviews } from "../remediation.ts";
import { executeTask } from "../agent-runner.ts";

for (const childComplete of [false, true]) test(`superseded QA parent cannot starve release, while its ${childComplete ? "completed" : "pending"} real packet still governs completion`, async () => {
  const t = createTestDb();
  try {
    const owner = createOwner(t.db, { email: "decomposition@example.test", passwordHash: "test-only" });
    const { project } = createProjectWithIdea(t.db, { ownerId: owner.id, title: "Lifecycle fixture", rawIdeaText: "Verify a small app" });
    const dev = createTask(t.db, { projectId: project.id, roleId: "frontend-developer", title: "Build" });
    updateTaskStatus(t.db, dev.id, "DONE");
    const { task: parent } = createTaskWithDependencies(t.db, { projectId: project.id, roleId: "qa-agent", title: "Superseded QA", dependsOnTaskIds: [dev.id] });
    const { task: packet } = createTaskWithDependencies(t.db, { projectId: project.id, roleId: "qa-agent", title: "Real QA packet", dependsOnTaskIds: [dev.id] });
    t.db.prepare("UPDATE tasks SET decomposedIntoTaskIds=? WHERE id=?").run(JSON.stringify([packet.id]), parent.id);
    if (childComplete) updateTaskStatus(t.db, packet.id, "DONE");
    recordTestResult(t.db, { projectId: project.id, taskId: packet.id, status: "PASS", summary: "Fixture result" });
    updateTaskStatus(t.db, parent.id, "DONE");
    assert.equal(findStaleDownstreamReviews(t.db, project.id, [dev.id]).some(task => task.id === parent.id), false);
    // Reproduce the persisted old bug without normalizing its history away.
    updateTaskStatus(t.db, parent.id, "PENDING");
    const release = createTask(t.db, { projectId: project.id, roleId: "release-agent", title: "Release fixture" });
    assert.equal((await executeTask(t.db, release.id, { scenario: "success" })).outcome, "succeeded");
    assert.equal(getProject(t.db, project.id)!.status, childComplete ? "READY_FOR_REVIEW" : "IN_PROGRESS");
  } finally { t.close(); }
});
