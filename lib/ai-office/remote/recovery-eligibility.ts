import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { findEligibleTasks } from "../runner/eligibility.ts";
import { findStaleLeasedTasks } from "../domain/tasks.ts";

/** Read-only dispatch decision. Only the normal runner may recover an expired
 * execution lease and apply its bounded interruption/retry policy. */
export function hasRecoverableRemoteWork(db: DatabaseSync, projectId: string, asOf = Date.now()): boolean {
  const project = db.prepare("SELECT status FROM projects WHERE id=?").get(projectId);
  if (project?.status !== "IN_PROGRESS") return false;
  return findEligibleTasks(db, asOf).some(task => task.projectId === projectId) ||
    findStaleLeasedTasks(db, asOf).some(task => task.projectId === projectId && task.status === "IN_PROGRESS");
}
