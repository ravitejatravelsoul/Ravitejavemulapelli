import { sourceInterfaceExcerpts } from "../context/source-interfaces.ts";
import { listWorkspaceFileRecords } from "../domain/workspace.ts";
import { compactFailureEvidence } from "./failure-evidence.ts";
import { isOperationalFailureReason } from "./failure-classification.ts";
import "server-only";
import type { DatabaseSync } from "node:sqlite";
// Relative + extension-explicit — see lib/ai-office/db/client.ts's comment.
import type { AgentRoleRow } from "../domain/agent-roles.ts";
import type { TaskRow } from "../domain/tasks.ts";
import { listArtifactsForProject, listDecisionsForProject, listUnresolvedFailures } from "../domain/project-outputs.ts";
import { listAcceptanceCriteriaForProject } from "../domain/acceptance-criteria.ts";
import { getProjectMemory } from "../domain/project-memory.ts";
import { getProject, getProjectIdea, isFreeRouting } from "../domain/projects.ts";
import type { TaskContext, RemediationContext } from "../providers/types.ts";
import { workspaceExists, listFiles, readFile } from "../workspace/workspace-service.ts";
import { isDevelopmentRole } from "./remediation.ts";

/** Fixed, idea-independent — never redescribes what this specific project builds. Exported so the local-model benchmark's frontend-bug-fix scenario (lib/ai-office/benchmark/scenarios.ts) can seed the identical corrective-attempt guidance real remediation uses, rather than a duplicated copy that could drift out of sync. */
export const PRESERVE_REQUIREMENTS_GUIDANCE =
  "This is a corrective attempt, not a redesign. The authoritative user request has not changed. Preserve all existing content and behavior that the failure reason does not mention — do not rename, retheme, or reinterpret the product, and do not replace working UI/content unless the failure genuinely requires it. Prefer changing only the file(s) most directly related to the reported failure (e.g. if the failure describes broken interactive behavior, prefer editing the script over rewriting the markup/styles) — but you may rewrite whichever file(s) are actually necessary to fix it.";

/** All current real workspace files, unabridged by role — a corrective attempt needs to see exactly what already exists to preserve it, not just the subset its own allowedInputs would normally scope it to. */
async function buildCurrentFiles(projectId: string): Promise<Array<{ path: string; content: string }>> {
  if (!workspaceExists(projectId)) return [];
  const paths = await listFiles(projectId);
  const files: Array<{ path: string; content: string }> = [];
  for (const path of paths) {
    files.push({ path, content: await readFile(projectId, path) });
  }
  return files;
}

/**
 * Built only when this execution is a genuine corrective attempt for a
 * development role — reuses exactly the Failure/workspace data every
 * other remediation path already persists (`listUnresolvedFailures`,
 * `workspace-service.ts`'s real file reads), never a new tracking
 * mechanism. See `RemediationContext`'s docblock in providers/types.ts
 * for why this exists.
 */
/** Drops empty collections (`{"consoleErrors":[],"pageErrors":[]}` carries no information) while keeping every populated detail exactly. */
function compactEvidenceDetails(json: string): string {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const kept = Object.fromEntries(Object.entries(parsed).filter(([, v]) => !(Array.isArray(v) && v.length === 0) && v !== null && v !== ""));
    return Object.keys(kept).length === 0 ? "" : JSON.stringify(kept);
  } catch {
    return compactFailureEvidence(json);
  }
}

async function buildRemediationContext(
  db: DatabaseSync,
  task: TaskRow,
  role: AgentRoleRow,
  attemptNumber: number,
): Promise<RemediationContext | undefined> {
  if (attemptNumber <= 1 || !isDevelopmentRole(role)) return undefined;

  // Provider/routing infrastructure failures (an HTTP 413/429, a model that
  // was unavailable) say nothing about what is wrong with the deliverable;
  // presenting them as "unresolved issues" would only distract the model
  // and spend tokens. Only real task/deliverable failures are remediation
  // input — infrastructure failures stay in the failures table and events.
  //
  // Real incident, Scenario D work packages (2026-12-02): without the
  // "context did not fit" exclusion, this failure reason — unlike every
  // other one here — grows monotonically on its own: each attempt's own
  // failure text gets fed back into the NEXT attempt's remediation
  // context, which can only make that attempt's context bigger still,
  // a real, observed feedback loop (9271 -> 9440 -> 9505 -> 9570
  // estimated tokens across four real, consecutive attempts). Never a
  // product defect, exactly like a model-availability failure.
  const failures = listUnresolvedFailures(db, task.projectId).filter(
    (f) =>
      f.taskId === task.id &&
      !isOperationalFailureReason(f.reason) &&
      !/^No eligible free model/i.test(f.reason) &&
      !/^This task's own required context did not fit/.test(f.reason),
  );
  // Raw review/log output (e.g. a Playwright call log with terminal colour
  // codes and a retry loop) is compacted deterministically — the primary
  // error, every distinct diagnostic line and the repeat counts all
  // survive; only escape codes and repeated retry noise are dropped.
  const failingChecks = failures.map((f) => compactFailureEvidence(f.reason));
  const evidence = failures.flatMap((failure) => {
    if (!failure.agentRunId) return [];
    // Join through the originating review run, not every historical project failure.
    return db.prepare(`
      SELECT tr.summary, tr.details FROM agent_runs ar
      JOIN task_attempts ta ON ta.id = ar.taskAttemptId
      JOIN test_results tr ON tr.taskId = ta.taskId
      WHERE ar.id = ? AND tr.status = 'FAIL'
        AND tr.createdAt >= ar.startedAt AND tr.createdAt <= ?
      ORDER BY tr.createdAt
    `).all(failure.agentRunId, failure.createdAt)
      .map((row) => ({ summary: compactFailureEvidence(String(row.summary)), details: compactEvidenceDetails(String(row.details ?? "{}")) }))
      // The same observation is already listed verbatim in failingChecks;
      // never send the identical text twice.
      .filter((row) => !(failingChecks.includes(row.summary) && row.details === ""));
  });

  return {
    attemptNumber,
    failureReason: failingChecks[failingChecks.length - 1] ?? null,
    failingChecks,
    evidence,
    currentFiles: await buildCurrentFiles(task.projectId),
    preserveRequirements: PRESERVE_REQUIREMENTS_GUIDANCE,
  };
}

/** A scoped sample, not the whole workspace — Phase 8 Part J's "file list, relevant changed files, selected content... never the whole workspace blindly." */
const MAX_RELEVANT_FILES = 8;
const MAX_RELEVANT_FILE_CONTENT_CHARS = 4000;

async function buildRelevantFiles(projectId: string): Promise<Array<{ path: string; content: string }>> {
  if (!workspaceExists(projectId)) return [];
  const paths = (await listFiles(projectId)).slice(0, MAX_RELEVANT_FILES);
  const files: Array<{ path: string; content: string }> = [];
  for (const path of paths) {
    const content = await readFile(projectId, path);
    files.push({ path, content: content.slice(0, MAX_RELEVANT_FILE_CONTENT_CHARS) });
  }
  return files;
}

async function buildSourceInterfaces(db: DatabaseSync, projectId: string) {
  if(!workspaceExists(projectId))return [];
  const records=listWorkspaceFileRecords(db,projectId);
  const paths=(records.length?records.map(row=>row.path):await listFiles(projectId))
    .filter(path=>/\.(?:html|[cm]?js|tsx?)$/i.test(path)&&!/(?:^|\/)(?:node_modules|\.git|\.next|dist|build)(?:\/|$)/.test(path))
    .sort((a,b)=>Number(/server|route|api/i.test(b))-Number(/server|route|api/i.test(a))||a.localeCompare(b)).slice(0,8);
  const files=[];
  for(const path of paths)files.push({path,content:(await readFile(projectId,path)).slice(0,64000)});
  return sourceInterfaceExcerpts(files);
}

/**
 * `SimulatedAdapter`'s fixture scenario ("success"/"failure"/
 * "retry-success") when nothing explicitly overrides it. Real runner
 * operation never passes `options.scenario` at all (only tests do) —
 * without this default, every real run would always resolve to
 * "success", so a role with a distinct retry-success fixture (today,
 * `frontend-developer`) could never naturally exercise its fix-attempt
 * content outside a test harness. Deterministic, not random: purely a
 * function of which attempt this is. `OllamaAdapter`/future real
 * providers ignore `scenario` entirely, so this default is inert for
 * them either way.
 */
function defaultScenarioForAttempt(attemptNumber: number | undefined): string | undefined {
  if (attemptNumber === undefined || attemptNumber <= 1) return undefined; // undefined resolves to "success" in fixtures.ts
  return "retry-success";
}

/**
 * Builds the scoped `TaskContext` a role is allowed to see, strictly
 * from that role's own `allowedInputs` tags (seeded in
 * lib/ai-office/domain/agent-role-catalog.ts) — never the whole
 * project. This is the concrete mechanism behind
 * docs/ai-office/04-agent-architecture.md §2's "Scoped context"
 * requirement and docs/ai-office/06-data-model.md §7's "don't reread
 * everything" cost control.
 *
 * Deliberately reads only `artifacts`/`project_decisions`/
 * `project_memory_cache` — never `budget_records`, `ai_usage`, or
 * `users` — so there is no code path by which budget internals or
 * credentials could ever end up in a role's context, regardless of
 * what's in `allowedInputs`.
 */
export async function buildTaskContext(
  db: DatabaseSync,
  task: TaskRow,
  role: AgentRoleRow,
  options: { scenario?: string; attemptNumber?: number } = {},
): Promise<TaskContext> {
  const allowedInputs: string[] = JSON.parse(role.allowedInputs);
  // Existing persisted role catalogs also need the authoritative acceptance criteria.
  if (isDevelopmentRole(role) && !allowedInputs.includes("requirements")) allowedInputs.unshift("requirements");
  const allArtifacts = listArtifactsForProject(db, task.projectId);

  // Latest artifact per allowed type only — a role never sees artifact
  // types outside its own allowedInputs.
  const relevantArtifacts = allowedInputs
    .map((tag) => {
      const matches = allArtifacts.filter((a) => a.type === tag);
      return matches.length > 0 ? matches[matches.length - 1] : undefined;
    })
    .filter((a): a is NonNullable<typeof a> => a !== undefined)
    .map((a) => ({ type: a.type, content: a.content }));

  const relevantDecisions = allowedInputs.includes("project-memory")
    ? listDecisionsForProject(db, task.projectId).map((d) => ({ type: d.type, summary: d.summary }))
    : [];

  const memory = allowedInputs.includes("project-memory") ? getProjectMemory(db, task.projectId) : undefined;
  const relevantFiles = allowedInputs.includes("code") ? await buildRelevantFiles(task.projectId) : [];

  // Unconditional, unlike everything else above — every role serves the
  // original request, so unlike artifacts/decisions/files (which are
  // legitimately scoped by allowedInputs), the request itself is never
  // scoped away. See TaskContext.authoritativeUserRequest's docblock.
  const idea = getProjectIdea(db, task.projectId);
  const project = getProject(db, task.projectId);
  // Explicit owner decisions are authoritative clarifications for every role,
  // not model-authored assumptions hidden behind the project-memory input tag.
  const ownerClarifications = listDecisionsForProject(db, task.projectId)
    .filter(decision => decision.type === "decision" && decision.madeBy === project?.ownerId)
    .map(decision => `Owner clarification: ${decision.summary}`);
  const remediationContext = await buildRemediationContext(db, task, role, options.attemptNumber ?? 1);

  // Token-aware decomposition (task-decomposition.ts): a work-package
  // task only ever sees ITS OWN criterion subset, never the whole
  // project's list — that's the entire point of splitting the task.
  const workPackage = task.workPackage ? (JSON.parse(task.workPackage) as { index: number; count: number; criterionKeys: string[] }) : null;
  const allCriteria = listAcceptanceCriteriaForProject(db, task.projectId);
  const acceptanceCriteria = (workPackage ? allCriteria.filter((c) => workPackage.criterionKeys.includes(c.criterionKey)) : allCriteria).map((c) => ({
    key: c.criterionKey,
    description: c.description,
    category: c.category,
  }));
  // Real prior work exists once we're past the first package in the
  // sequence — give THIS package visibility into it regardless of the
  // role's normal allowedInputs ("code") gate, or it would have no way
  // to know what already exists and would risk overwriting it.
  const workPackageContext =
    workPackage && workPackage.index > 1 ? { index: workPackage.index, count: workPackage.count, currentFiles: await buildCurrentFiles(task.projectId) } : undefined;

  return {
    projectId: task.projectId,
    taskId: task.id,
    roleId: role.id,
    taskTitle: task.title,
    projectSummary: memory?.summary ?? "",
    authoritativeUserRequest: [idea?.rawText ?? "", ...ownerClarifications].filter(Boolean).join("\n\n"),
    projectTitle: project?.title ?? "",
    remediationContext,
    relevantArtifacts,
    relevantDecisions,
    relevantFiles,
    ...(role.id === "qa-agent" && project && isFreeRouting(project) ? {sourceInterfaces:await buildSourceInterfaces(db,task.projectId)} : {}),
    acceptanceCriteria,
    workPackageContext,
    scenario: options.scenario ?? defaultScenarioForAttempt(options.attemptNumber),
  };
}
