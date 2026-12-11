import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { getProject } from "../domain/projects.ts";
import { listWorkspaceFileRecords } from "../domain/workspace.ts";
import { listAcceptanceCriteriaForProject } from "../domain/acceptance-criteria.ts";
import { listRequiredAcceptanceCriteria, type AcceptanceCriterionRow } from "../domain/acceptance-criteria.ts";
import { listTestResultsForProject } from "../domain/project-outputs.ts";

/**
 * Fix incomplete acceptance/release gates (2026-12-01) — real incident:
 * Scenario B (expense tracker, missing edit endpoint/validation) and
 * Scenario C (travel planner, hardcoded single trip/day, no budget
 * management) both reached READY_FOR_REVIEW because QA's own checks
 * only ever verified page-load/click/console-error structure, never
 * whether every feature the idea committed to was genuinely built.
 * This is the one additional check `advanceProjectStatus`
 * (agent-runner.ts) now requires before READY_FOR_REVIEW: every
 * REQUIRED acceptance criterion must have its own passing test_results
 * evidence, joined back by `criterionKey` (see qa-agent's prompt
 * instructions in structured-output-contract.ts, which require exactly
 * this evidence shape). A project created before this existed, or
 * whose product-owner never emitted any criteria, has an empty
 * required list and is therefore vacuously satisfied here — this is
 * additive, never a new blocker for a project with no recorded
 * criteria.
 */
export interface ReleaseReadinessResult {
  reason?: string;
  satisfied: boolean;
  /** Every REQUIRED criterion that has no matching PASS evidence — empty when satisfied is true. */
  unmetCriteria: AcceptanceCriterionRow[];
}

export function workspaceEvidenceRevision(db: DatabaseSync, projectId: string): string {
  return createHash("sha256").update(JSON.stringify(listWorkspaceFileRecords(db, projectId))).digest("hex");
}

function latestPassedCriterionKeys(db: DatabaseSync, projectId: string): Set<string> {
  const passed = new Set<string>();
  const failed = new Set<string>();
  // Oldest-first (listTestResultsForProject's own order) — a LATER
  // result for the same key must win over an earlier one, so failed
  // re-adds the key to the "not currently passing" side even after an
  // earlier pass, and a later pass removes it from that side again.
  for (const result of listTestResultsForProject(db, projectId)) {
    let criterionKey: unknown;
    try {
      const details = result.details ? JSON.parse(result.details) : {};
      criterionKey = details.criterionKey;
      if (getProject(db, projectId)?.routingMode === "FREE_MULTI_MODEL" && (details.evidenceSource !== "EXECUTED_CRITERION_PROBE" || details.workspaceRevision !== workspaceEvidenceRevision(db, projectId))) continue;
    } catch {
      continue;
    }
    if (typeof criterionKey !== "string" || criterionKey.length === 0) continue;
    if (result.status === "PASS") {
      passed.add(criterionKey);
      failed.delete(criterionKey);
    } else {
      failed.add(criterionKey);
      passed.delete(criterionKey);
    }
  }
  return passed;
}

export function checkAcceptanceCriteriaReadiness(db: DatabaseSync, projectId: string): ReleaseReadinessResult {
  if (getProject(db, projectId)?.routingMode === "FREE_MULTI_MODEL" && listAcceptanceCriteriaForProject(db, projectId).length === 0) {
    return { satisfied: false, unmetCriteria: [], reason: "Acceptance criteria are missing; reconcile the product requirements before release. Missing records cannot authorize a vacuous PASS." };
  }
  const required = listRequiredAcceptanceCriteria(db, projectId);
  if (required.length === 0) return { satisfied: true, unmetCriteria: [] };

  const passedKeys = latestPassedCriterionKeys(db, projectId);
  const unmetCriteria = required.filter((c) => !passedKeys.has(c.criterionKey));
  return { satisfied: unmetCriteria.length === 0, unmetCriteria };
}
