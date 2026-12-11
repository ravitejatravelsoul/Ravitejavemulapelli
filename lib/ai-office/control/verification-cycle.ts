import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { createTask, listTasksForProject, type TaskRow } from "../domain/tasks.ts";
import { getProject, updateProjectStatus } from "../domain/projects.ts";
import { listAcceptanceCriteriaForProject } from "../domain/acceptance-criteria.ts";
import { recordEvent, recordAuditEntry } from "../domain/events.ts";
import { setDeliveryState } from "../domain/workspace.ts";

/** An explicit owner request to reverify existing deliverables. It adds real,
 * bounded review tasks; it never rewrites old attempts, fabricates QA results,
 * resets model health, or marks implementation complete. Idempotent per request. */
export function requestVerificationCycle(db: DatabaseSync, input: { projectId: string; actorId: string; requestId: string; reason: string; reconcileMissingCriteria?: boolean }) {
  const project = getProject(db, input.projectId);
  if (!project || project.ownerId !== input.actorId) return { ok: false as const, error: "Only this project's owner can request re-verification." };
  const existing = db.prepare("SELECT payload FROM messages_events WHERE projectId=? AND type='project.verification_requested' AND json_extract(payload,'$.requestId')=? LIMIT 1").get(project.id, input.requestId) as { payload: string } | undefined;
  if (existing) return { ok: true as const, taskIds: JSON.parse(existing.payload).taskIds as string[], duplicate: true };
  const tasks = listTasksForProject(db, project.id);
  if (tasks.some(t => t.status === "IN_PROGRESS" || t.status === "BLOCKED")) return { ok: false as const, error: "Resolve active or blocked tasks through their existing recovery transition first." };
  if (!["IN_PROGRESS", "READY_FOR_REVIEW"].includes(project.status)) return { ok: false as const, error: "Project is not eligible for a new verification cycle." };
  const missingCriteria = !listAcceptanceCriteriaForProject(db, project.id).length;
  if (!input.reason.trim() || !input.requestId.trim() || (missingCriteria && !input.reconcileMissingCriteria)) return { ok: false as const, error: "A reason, request id and persisted acceptance criteria are required. Missing historical criteria need explicit owner reconciliation through Product Owner." };
  const implementations = tasks.filter(t => ["frontend-developer", "backend-developer"].includes(t.roleId) && !t.decomposedIntoTaskIds);
  const roles = [...(missingCriteria ? ["product-owner"] : []), "qa-agent", ...(tasks.some(t => t.roleId === "backend-developer") ? ["security-reviewer"] : []), "code-reviewer", "release-agent"];
  const titles: Record<string, string> = { "product-owner": "Reconcile original product requirements", "qa-agent": "Test mandatory criteria", "security-reviewer": "Security review current implementation", "code-reviewer": "Review current implementation", "release-agent": "Release verified implementation" };
  const created: TaskRow[] = [];
  db.exec("BEGIN");
  try {
    for (const roleId of roles) {
      const task = createTask(db, { projectId: project.id, roleId, title: `${titles[roleId]} — ${project.title}` });
      const dependencies = created.length ? [created[created.length - 1]] : implementations;
      for (const parent of dependencies) db.prepare("INSERT INTO task_dependencies(id,taskId,dependsOnTaskId,createdAt) VALUES(?,?,?,?)").run(randomUUID(), task.id, parent.id, Date.now());
      created.push(task);
    }
    updateProjectStatus(db, project.id, "IN_PROGRESS"); setDeliveryState(db, project.id, "VERIFYING");
    recordEvent(db, { projectId: project.id, type: "project.verification_requested", actor: input.actorId, payload: { requestId: input.requestId, reason: input.reason, reconcileMissingCriteria: missingCriteria, taskIds: created.map(t => t.id) } });
    recordAuditEntry(db, { actor: input.actorId, action: "project.verification_requested", targetType: "project", targetId: project.id });
    db.exec("COMMIT");
    return { ok: true as const, taskIds: created.map(t => t.id), duplicate: false };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
