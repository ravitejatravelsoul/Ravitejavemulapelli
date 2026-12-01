import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

/**
 * Explicit, machine-checkable acceptance criteria (2026-12-01's
 * "fix incomplete acceptance and release gates") — distinct from the
 * free-text "requirements" artifact's prose. A development idea's
 * deliverables are recorded here as discrete, individually-verifiable
 * items so QA can check each one explicitly and release readiness can
 * require real passing evidence for every REQUIRED item, instead of
 * only the structural "did the page load and not crash" checks QA
 * already ran. See acceptance-criteria.test.ts and
 * release-readiness.ts's `allRequiredCriteriaSatisfied`.
 */

export type AcceptanceCriterionCategory = "required" | "inferred" | "optional" | "deferred";

export interface AcceptanceCriterionRow {
  id: string;
  projectId: string;
  taskId: string | null;
  criterionKey: string;
  description: string;
  category: AcceptanceCriterionCategory;
  createdAt: number;
}

/**
 * Upserts by `(projectId, criterionKey)` — product-owner is the only
 * role expected to emit these (see structured-output-contract.ts), but
 * a later remediation attempt that re-emits the same criterion set
 * (e.g. after a correction) must update the existing rows rather than
 * accumulate duplicates every retry.
 */
export function recordAcceptanceCriterion(
  db: DatabaseSync,
  input: { projectId: string; taskId: string | null; criterionKey: string; description: string; category: AcceptanceCriterionCategory },
): AcceptanceCriterionRow {
  const existing = db
    .prepare("SELECT id FROM acceptance_criteria WHERE projectId = ? AND criterionKey = ?")
    .get(input.projectId, input.criterionKey) as unknown as { id: string } | undefined;
  const now = Date.now();
  if (existing) {
    db.prepare("UPDATE acceptance_criteria SET taskId = ?, description = ?, category = ? WHERE id = ?").run(
      input.taskId,
      input.description,
      input.category,
      existing.id,
    );
    return getAcceptanceCriterion(db, existing.id)!;
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO acceptance_criteria (id, projectId, taskId, criterionKey, description, category, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.projectId, input.taskId, input.criterionKey, input.description, input.category, now);
  return getAcceptanceCriterion(db, id)!;
}

export function getAcceptanceCriterion(db: DatabaseSync, id: string): AcceptanceCriterionRow | undefined {
  return db.prepare("SELECT * FROM acceptance_criteria WHERE id = ?").get(id) as unknown as AcceptanceCriterionRow | undefined;
}

export function listAcceptanceCriteriaForProject(db: DatabaseSync, projectId: string): AcceptanceCriterionRow[] {
  return db.prepare("SELECT * FROM acceptance_criteria WHERE projectId = ? ORDER BY createdAt ASC").all(projectId) as unknown as AcceptanceCriterionRow[];
}

export function listRequiredAcceptanceCriteria(db: DatabaseSync, projectId: string): AcceptanceCriterionRow[] {
  return listAcceptanceCriteriaForProject(db, projectId).filter((c) => c.category === "required");
}
