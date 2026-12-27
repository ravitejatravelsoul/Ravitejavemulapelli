import "server-only";
import { getRoleSpecialization } from "../agents/role-specializations.ts";
import type { TaskContext } from "../providers/types.ts";

/**
 * Task-specific, per-role prompt instructions (Email-Driven Autonomous
 * Development & Orchestrator Prompt Engineering phase, spec §5/§6:
 * "Generate task-specific prompts... not generic repeated instructions").
 * This replaces every call site that used to hardcode the single,
 * identical sentence `Perform your assigned "${role.name}" responsibilities
 * for this task.` for every role, on every task, project after project.
 *
 * Deliberately never echoes anything project/idea-specific — no
 * task.title, no project title, no idea text, no criterion descriptions.
 * A real prior incident (see the comment this replaces at its agent-runner.ts
 * call sites) showed a model treat an echoed project title as part of the
 * product spec once it appeared inside "instructions". Everything below is
 * either fixed role-level metadata (role-specializations.ts, which never
 * varies per project) or a structural count (how many acceptance criteria
 * or unresolved issues exist) — never their content. The actual
 * authoritative request, the full acceptance-criteria list, remediation
 * detail, work-package framing, and every role-specific security/budget
 * guardrail are already rendered in full, separately, by structured-
 * output-contract.ts's other prompt sections — this function exists only
 * to replace the one generic sentence with something that actually
 * varies by role (the mission) and by this task's own state (a
 * remediation vs. a fresh attempt, how many required criteria exist),
 * never to re-render content those other sections already own.
 *
 * Kept deliberately short: this codebase has repeated real incidents
 * (see context-budget-manager.ts's shrink-order comments) where a free
 * provider's per-request token ceiling is tight enough that a few
 * hundred extra fixed-overhead characters — present on every single
 * call and never reducible by the shrink pipeline, unlike artifacts or
 * files — can tip a request that used to fit into one that no longer
 * does. A short, two-sentence instruction satisfies "task-specific, not
 * generic" without taxing every call's budget to do it.
 */
export function buildTaskInstructions(role: { id: string; name: string }, task: TaskContext): string {
  const spec = getRoleSpecialization(role.id);

  if (task.remediationContext) {
    const n = task.remediationContext.failingChecks.length;
    return `${spec.mission} This is a correction: resolve the ${n} unresolved issue${n === 1 ? "" : "s"} detailed below without reopening work that already passes.`;
  }

  const requiredCount = (task.acceptanceCriteria ?? []).filter((c) => c.category === "required").length;
  if (requiredCount > 0) {
    return `${spec.mission} ${requiredCount} required acceptance criterion${requiredCount === 1 ? "" : "s"} below must be real and working, not merely described.`;
  }

  return spec.mission;
}
