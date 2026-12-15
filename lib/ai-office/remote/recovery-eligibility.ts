import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { findEligibleTasks } from "../runner/eligibility.ts";
import { findStaleLeasedTasks } from "../domain/tasks.ts";
import { hydrateEphemeralDb, type OfficeRemoteState } from "./remote-state-store.ts";
import { awaitsScheduledRecovery } from "../runner/dispatch-policy.ts";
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
function hasLongCapacityWait(db: DatabaseSync, projectId: string, taskId: string, asOf: number): boolean {
  const event=db.prepare("SELECT type,payload,createdAt FROM messages_events WHERE projectId=? AND json_extract(payload,'$.taskId')=? AND type IN ('task.free_routing_deferred','task.retried','task.remediation_window_started','task.executed') AND (type!='task.executed' OR json_extract(payload,'$.outcome')!='deferred') ORDER BY createdAt DESC,rowid DESC LIMIT 1").get(projectId,taskId);
  if(event?.type!=="task.free_routing_deferred")return false;
  const payload=JSON.parse(String(event.payload));
  const deferredUntil=Number(payload.deferredUntil ?? (Number(event.createdAt)+Number(payload.retryAfterMs)));
  return awaitsScheduledRecovery({outcome:"deferred",deferredUntil},asOf);
}

export function hasRecoverableRemoteWork(db: DatabaseSync, projectId: string, asOf = Date.now(), respectCapacityWaits = false): boolean {
  const project = db.prepare("SELECT status FROM projects WHERE id=?").get(projectId);
  if (project?.status !== "IN_PROGRESS") return false;
  return findEligibleTasks(db, asOf).some(task => task.projectId === projectId && (!respectCapacityWaits || !hasLongCapacityWait(db,projectId,task.id,asOf))) ||
    findStaleLeasedTasks(db, asOf).some(task => task.projectId === projectId && task.status === "IN_PROGRESS");
}


/** Choose one durable pending project by least recent task activity. A busy
 * catalog loser must not depend on the next scheduled sweep while the winner
 * repeatedly dispatches itself. No queue state, task mutation or model call. */
export async function chooseNextRemoteProject(office: OfficeRemoteState, index: Array<{ id: string }>, readBundle: (id: string) => Promise<ProjectBundle | null>): Promise<string | null> {
  if (office.state !== "OPEN") return null;
  const candidates: Array<{ id: string; lastActivity: number }> = [];
  for (const id of new Set(index.map(entry => entry.id))) {
    const bundle = await readBundle(id);
    const project = bundle?.tables.projects?.find(row => row.id === id);
    if (!bundle || !project || !(project.routingMode === "FREE_MULTI_MODEL" || (project.provider === "simulated" && project.aiMode === "SIMULATED"))) continue;
    const db = hydrateEphemeralDb(office, bundle);
    try {
      if (hasRecoverableRemoteWork(db, id, Date.now(), true)) candidates.push({ id, lastActivity: Math.max(0, ...(bundle.tables.tasks ?? []).map(row => Number(row.updatedAt) || 0)) });
    } finally { db.close(); }
  }
  candidates.sort((a,b) => a.lastActivity - b.lastActivity || a.id.localeCompare(b.id));
  return candidates[0]?.id ?? null;
}
