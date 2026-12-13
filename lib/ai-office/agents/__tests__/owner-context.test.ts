import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../../db/test-helpers.ts";
import { createOwner } from "../../domain/users.ts";
import { createProjectWithIdea } from "../../domain/projects.ts";
import { createTask } from "../../domain/tasks.ts";
import { getAgentRole } from "../../domain/agent-roles.ts";
import { recordDecision } from "../../domain/project-outputs.ts";
import { buildTaskContext } from "../context-builder.ts";

test("owner scope decisions reach every role without promoting model assumptions or exposing credentials", async () => {
  const t = createTestDb();
  try {
    const owner = createOwner(t.db, { email: "context@example.test", passwordHash: "private-owner-hash-must-stay-out" });
    const { project } = createProjectWithIdea(t.db, { ownerId: owner.id, title: "Personal inventory", rawIdeaText: "Manage my inventory" });
    recordDecision(t.db, { projectId: project.id, madeBy: owner.id, type: "decision", summary: "Preserve the accepted browser-only architecture; no login gate." });
    recordDecision(t.db, { projectId: project.id, madeBy: "product-owner", type: "decision", summary: "UNTRUSTED MODEL SCOPE EXPANSION" });
    for (const roleId of ["product-owner", "frontend-developer", "qa-agent"]) {
      const task = createTask(t.db, { projectId: project.id, roleId, title: "Honor clarified scope" });
      const context = await buildTaskContext(t.db, task, getAgentRole(t.db, roleId)!);
      assert.match(context.authoritativeUserRequest, /^Manage my inventory/);
      assert.match(context.authoritativeUserRequest, /Owner clarification: Preserve the accepted browser-only architecture/);
      assert.doesNotMatch(context.authoritativeUserRequest, /UNTRUSTED MODEL/);
      assert.doesNotMatch(JSON.stringify(context), /private-owner-hash/);
    }
  } finally { t.close(); }
});
