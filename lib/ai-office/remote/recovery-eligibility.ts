import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { findEligibleTasks } from "../runner/eligibility.ts";
import { findStaleLeasedTasks } from "../domain/tasks.ts";
import { hydrateEphemeralDb, type OfficeRemoteState } from "./remote-state-store.ts";
import type { ProjectBundle } from "./project-bundle.ts";

/** The index enumerates IDs; its status is a cache and may predate owner
 * transitions/worker writes. Recovery must decide from each durable bundle. */
export async function findRecoverableRemoteProjects(office: OfficeRemoteState, index: Array<{ id: string }>, readBundle: (id: string) => Promise<ProjectBundle | null>): Promise<Array<{ id: string; title: string }>> {
  const recoverable: Array<{ id: string; title: string }> = [];
  for (const entry of index) {
    const bundle = await readBundle(entry.id);
    if (!bundle) continue;
    const db = hydrateEphemeralDb(office, bundle);
    try {
      if (hasRecoverableRemoteWork(db, entry.id)) {
        const project = db.prepare("SELECT title FROM projects WHERE id=?").get(entry.id)!;
        recoverable.push({ id: entry.id, title: String(project.title) });
      }
    } finally { db.close(); }
  }
  return recoverable;
}

/** Read-only dispatch decision. Only the normal runner may recover an expired
 * execution lease and apply its bounded interruption/retry policy. */
export function hasRecoverableRemoteWork(db: DatabaseSync, projectId: string, asOf = Date.now()): boolean {
  const project = db.prepare("SELECT status FROM projects WHERE id=?").get(projectId);
  if (project?.status !== "IN_PROGRESS") return false;
  return findEligibleTasks(db, asOf).some(task => task.projectId === projectId) ||
    findStaleLeasedTasks(db, asOf).some(task => task.projectId === projectId && task.status === "IN_PROGRESS");
}
