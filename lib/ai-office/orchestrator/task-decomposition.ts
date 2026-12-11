import "server-only";
import type { DatabaseSync } from "node:sqlite";
import type { AgentRoleRow } from "../domain/agent-roles.ts";
import type { TaskRow } from "../domain/tasks.ts";
import type { TaskContext } from "../providers/types.ts";
import { listAcceptanceCriteriaForProject, type AcceptanceCriterionRow } from "../domain/acceptance-criteria.ts";
import { createWorkPackageTask, rewireTaskDependents, markTaskDecomposed, listTaskDependencies } from "../domain/tasks.ts";
import { recordEvent } from "../domain/events.ts";
import { estimateTokens } from "../context/token-estimate.ts";
import { buildPrompt } from "../providers/shared/structured-output-contract.ts";

/**
 * Generic token-aware execution (2026-12-01) — Scenario D exposed a
 * real architectural limitation: a development task's own, already-
 * shrunk context (optimizeContextForPaidCall's shrink order, which
 * deliberately never truncates the requirements/architecture content
 * that actually defines the work) can still exceed a real free-tier
 * route's per-request token budget for a sufficiently rich spec. The
 * existing shrink pipeline has no further lever to pull at that point
 * — there's nothing left to trim without silently dropping real
 * requirements, which is explicitly disallowed. This module is the
 * next, and last, resort: split the task's REQUIRED/INFERRED/OPTIONAL
 * acceptance criteria (never "deferred" — those were already excluded
 * from this delivery by product-owner's own explicit choice) into
 * smaller, sequential, dependency-ordered work-package tasks, each
 * sized to genuinely fit, verified by the SAME real token estimate
 * used everywhere else in this codebase, not a guess.
 *
 * Deliberately generic across every role, never hardcoded to one
 * project or idea: the only role-specific behavior is which capability
 * drives the model-selection ceiling, already handled upstream by the
 * caller. Any role whose task graph includes acceptance criteria and
 * whose context genuinely cannot fit is eligible.
 */

/** Below this, splitting buys nothing real (a 1-criterion task is already as small as this mechanism can make it) — the caller's own call site falls through to the existing, honest "too large, not sent" failure instead. */
export const MIN_CRITERIA_TO_DECOMPOSE = 2;

function instructionsFor(role: AgentRoleRow): string {
  return `Perform your assigned "${role.name}" responsibilities for this task.`;
}

/**
 * Real incident (2026-12-02, Scenario D, found via the real decision-time
 * telemetry trace this exact assignment asked for): `baseContext`'s own
 * `relevantFiles`/`remediationContext.currentFiles` are whatever got
 * selected BEFORE decomposition ever runs — unshrunk, since that's
 * normally `optimizeContextForPaidCall`'s own job, done separately at
 * every real dispatch (including each work package's own, later,
 * independent dispatch). A real attempt whose workspace had already
 * accumulated 5 real files (package.json, app.js, server.js,
 * index.html, styles.css — a prior partial implementation) pushed
 * `estimateForCriteria` well over budget on EVERY group, even a
 * single-criterion one, since the exact same unshrunk file set got
 * echoed into every group's estimate unchanged — `planDecomposition`
 * correctly concluded nothing fits, even though a real dispatch of any
 * resulting work package would have shrunk those same files down via
 * the SAME mechanism every other real attempt already relies on.
 * Files are therefore excluded from THIS feasibility estimate
 * entirely — each work package's own later, real dispatch still goes
 * through the full `executeTask` → `optimizeContextForPaidCall` path
 * like any other task, and decides independently, elastically, how
 * much (if any) file content actually fits. This estimate only needs
 * to know whether the FIXED content that can never be shrunk (the
 * criteria themselves, the authoritative request, architecture)
 * fits — exactly the content this module's own docblock says never
 * gets dropped.
 */
function estimateForCriteria(role: AgentRoleRow, baseContext: TaskContext, criteria: AcceptanceCriterionRow[]): number {
  const context: TaskContext = {
    ...baseContext,
    acceptanceCriteria: criteria.map((c) => ({ key: c.criterionKey, description: c.description, category: c.category })),
    relevantFiles: [],
    workPackageContext: baseContext.workPackageContext ? { ...baseContext.workPackageContext, currentFiles: [] } : undefined,
    remediationContext: baseContext.remediationContext ? { ...baseContext.remediationContext, currentFiles: [] } : undefined,
  };
  return estimateTokens(buildPrompt({ role: role.id, instructions: instructionsFor(role), task: context }));
}

/** Contiguous, equal-count chunks — simple and deterministic. Real fit is verified separately (`planDecomposition` increases `groupCount` until every chunk's own real estimate fits), so imperfect size balance here costs at most a couple of extra iterations, never correctness. */
function chunk<T>(items: T[], groupCount: number): T[][] {
  const size = Math.ceil(items.length / groupCount);
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

export interface DecompositionPlan {
  groups: AcceptanceCriterionRow[][];
}

/** A test-report needs executable assertions, not one-word PASS labels.
 * Reserve response-envelope space plus a bounded probe allowance per required
 * criterion, independently of whether the input prompt happens to fit. */
export function estimateRequiredResponseTokens(role: AgentRoleRow, criteria: Array<{ category: string }>): number {
  if (!(JSON.parse(role.allowedOutputs) as string[]).includes("test-report")) return 0;
  return 128 + criteria.filter(c => c.category === "required").length * 256;
}

/**
 * Pure planning logic (no DB writes) — tries increasing group counts
 * until every prospective work package's own real, re-estimated
 * context fits under `ceilingTokens`. Returns null when there are too
 * few criteria to split, or when even one criterion per package still
 * doesn't fit (a genuinely unsplittable single requirement — reported
 * honestly as "too large," never forced through).
 */
export function planDecomposition(
  role: AgentRoleRow,
  baseContext: TaskContext,
  criteria: AcceptanceCriterionRow[],
  ceilingTokens: number,
  outputCeilingTokens = Number.POSITIVE_INFINITY,
): DecompositionPlan | null {
  if (criteria.length < MIN_CRITERIA_TO_DECOMPOSE) return null;
  for (let groupCount = 2; groupCount <= criteria.length; groupCount++) {
    const groups = chunk(criteria, groupCount);
    if (groups.every((g) => estimateForCriteria(role, baseContext, g) <= ceilingTokens && estimateRequiredResponseTokens(role, g) <= outputCeilingTokens)) {
      return { groups };
    }
  }
  return null;
}

export interface DecomposeResult {
  workPackages: TaskRow[];
}

/**
 * Executes a plan: creates the work-package tasks (same role as the
 * original, sequential dependencies so no two packages can write
 * conflicting/duplicated files concurrently), rewires every task that
 * depended on the original to depend on the LAST package instead
 * (e.g. qa-agent must wait for the real final increment, never the
 * now-superseded original), and marks the original as decomposed —
 * all in one transaction, so a crash can never leave a work package
 * with no record of what created it, or an "decomposed" original
 * whose children don't exist.
 */
export function executeDecomposition(
  db: DatabaseSync,
  ctx: { task: TaskRow; role: AgentRoleRow; plan: DecompositionPlan },
): DecomposeResult {
  const upstreamDeps = listTaskDependencies(db, ctx.task.id).map((d) => d.dependsOnTaskId);
  const workPackages: TaskRow[] = [];

  db.exec("BEGIN");
  try {
    let previousId: string | null = null;
    for (let i = 0; i < ctx.plan.groups.length; i++) {
      const group = ctx.plan.groups[i]!;
      const label = group[0]?.description.slice(0, 50) ?? `criteria group ${i + 1}`;
      const title = `${ctx.task.title} — part ${i + 1} of ${ctx.plan.groups.length}: ${label}`;
      const wp = createWorkPackageTask(db, {
        projectId: ctx.task.projectId,
        roleId: ctx.role.id,
        title,
        dependsOnTaskIds: previousId ? [previousId] : upstreamDeps,
        originalTaskId: ctx.task.id,
        index: i + 1,
        count: ctx.plan.groups.length,
        criterionKeys: group.map((c) => c.criterionKey),
      });
      workPackages.push(wp);
      previousId = wp.id;
    }
    rewireTaskDependents(db, ctx.task.id, workPackages[workPackages.length - 1]!.id);
    markTaskDecomposed(db, ctx.task.id, workPackages.map((w) => w.id));
    recordEvent(db, {
      projectId: ctx.task.projectId,
      type: "task.decomposed",
      actor: "system",
      payload: {
        taskId: ctx.task.id,
        roleId: ctx.role.id,
        workPackageTaskIds: workPackages.map((w) => w.id),
        groupSizes: ctx.plan.groups.map((g) => g.length),
      },
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return { workPackages };
}

/**
 * The single entry point `executeTask` (agent-runner.ts) calls when a
 * task's context is blocked purely on size. Returns null (never
 * throws) when decomposition genuinely cannot apply — no recorded
 * criteria, already decomposed, or even a 1-criterion package still
 * doesn't fit — so the caller can fall through to the existing,
 * honest "too large" failure instead of a forced, broken split.
 *
 * Real incident, Scenario D work packages (2026-12-02, found via the
 * real decision-time telemetry trace this exact assignment asked for):
 * a work package can itself still be too large — its own fixed,
 * never-shrunk content (architecture, UX spec, its own accumulated
 * remediation history after a prior real failure) can exceed the
 * ceiling even at zero files and even after step (d) correctly drops
 * every droppable file. The original "never decompose a decomposition"
 * guard treated this as a dead end — exactly the generic, recurring
 * oversized-task problem this module exists to solve, now hit one
 * level deeper. Decomposition is therefore allowed to recurse: a work
 * package with >= MIN_CRITERIA_TO_DECOMPOSE of its OWN remaining
 * criteria can itself be split further. This cannot loop forever —
 * each split strictly reduces the criteria-per-package count, and
 * `planDecomposition` already refuses below MIN_CRITERIA_TO_DECOMPOSE,
 * so recursion bottoms out at an honest "too large" failure exactly
 * like the non-recursive case always has, never a forced send.
 */
export function attemptTaskDecomposition(
  db: DatabaseSync,
  ctx: { task: TaskRow; role: AgentRoleRow; baseContext: TaskContext; ceilingTokens: number; outputCeilingTokens?: number },
): DecomposeResult | null {
  if (ctx.task.decomposedIntoTaskIds) return null; // already decomposed once — never do it twice
  const scope = ctx.task.workPackage ? (JSON.parse(ctx.task.workPackage) as { criterionKeys: string[] }) : null;
  const allCriteria = listAcceptanceCriteriaForProject(db, ctx.task.projectId).filter((c) => c.category !== "deferred");
  // A work package decomposing further must only ever re-split its OWN
  // already-narrowed criterion subset — re-reading every project
  // criterion here would silently widen its scope back out, ignoring
  // the split that already happened one level up.
  const criteria = scope ? allCriteria.filter((c) => scope.criterionKeys.includes(c.criterionKey)) : allCriteria;
  const plan = planDecomposition(ctx.role, ctx.baseContext, criteria, ctx.ceilingTokens, ctx.outputCeilingTokens);
  if (!plan) return null;
  return executeDecomposition(db, { task: ctx.task, role: ctx.role, plan });
}
