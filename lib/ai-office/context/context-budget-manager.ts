import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { listTaskDependencies } from "../domain/tasks.ts";
// Relative + extension-explicit — see lib/ai-office/db/client.ts's comment.
import type { AgentRoleRow } from "../domain/agent-roles.ts";
import type { TaskRow } from "../domain/tasks.ts";
import type { AgentTaskInput, TaskContext } from "../providers/types.ts";
import type { ModelCapability } from "../agents/model-router.ts";
import { listWorkspaceFileRecords } from "../domain/workspace.ts";
import { workspaceExists, readFile } from "../workspace/workspace-service.ts";
import { buildPrompt } from "../providers/shared/structured-output-contract.ts";
import { estimateTokens } from "./token-estimate.ts";
import { getCapabilityContextBudget, getGlobalAbsoluteMaxEstimatedInputTokens, FREE_REASONING_OUTPUT_RESERVE, type CapabilityContextBudget } from "./capability-budgets.ts";
import { selectRelevantFiles, extractLocalReferences, type FileCandidate } from "./relevant-files.ts";

/**
 * Token economics phase — the single centralized component every paid
 * provider call's context must pass through before it is ever sent
 * (Part 1's "one server-side component," never scattered per-agent rules).
 * Reuses `context-builder.ts`'s already-role-scoped `TaskContext` as its
 * *input* (never rebuilds scoping from scratch) and returns either a
 * trimmed `TaskContext` ready to hand to `buildPrompt()`, or a clear
 * BLOCKED verdict — never a runaway prompt sent silently.
 *
 * This module is intentionally provider-agnostic (works from `TaskContext`,
 * not `ClaudeAdapter`). The free orchestration path also uses these input
 * bounds, with a separate bounded output reserve for reasoning models.
 * Standard LOCAL/Ollama calls and paid-provider output limits are unchanged.
 */

export interface ContextOptimizationTelemetry {
  capability: ModelCapability;
  estimatedInputTokens: number;
  requestOverheadTokens?: number;
  /** The capability's normal ceiling — always present, so an owner-facing view can show "estimated / target" even when no warning fired. */
  targetEstimatedInputTokens: number;
  /** The capability's explicit burst tolerance above target. */
  burstEstimatedInputTokens: number;
  allowedOutputTokens: number;
  filesSelected: string[];
  filesExcluded: string[];
  sectionsIncluded: string[];
  shrinkStepsApplied: string[];
  /** True exactly when the call proceeded above target but at or under burst — Part 2's "CONTEXT BUDGET WARNING," always recorded, never silent. */
  burstWarning: boolean;
  /** Present only when `burstWarning` is true — the reason the call was allowed to proceed despite exceeding target. */
  burstWarningReason?: string;
  blocked: boolean;
  blockReason?: string;
}

export type OptimizeContextResult =
  | { ok: true; context: TaskContext; allowedOutputTokens: number; telemetry: ContextOptimizationTelemetry }
  | { ok: false; telemetry: ContextOptimizationTelemetry };

export interface OptimizeContextInput {
  db: DatabaseSync;
  capability: ModelCapability;
  role: AgentRoleRow;
  task: TaskRow;
  context: TaskContext;
  /** Free reasoning models share their output ceiling with hidden reasoning. */
  routingMode?: "STANDARD" | "FREE_MULTI_MODEL";
  /**
   * A hard per-request input ceiling (estimated tokens) learned from a
   * specific provider route — e.g. a free tier's tokens-per-minute limit.
   * Tightens both the target and burst ceilings so the existing shrink
   * order runs until the request fits; if it still cannot fit, the result
   * is `ok: false` (never a silently-oversized send). Unset = unchanged.
   */
  inputTokenCeiling?: number;
  /** Input tokens outside messages, such as a transmitted provider JSON schema. */
  requestOverheadTokens?: number;
  /** Selected qualified low-effort review routes can reserve less hidden reasoning. */
  reasoningReserveTokens?: number;
}

function estimateForContext(role: string, instructions: string, context: TaskContext, requestOverheadTokens = 0): number {
  const input: AgentTaskInput = { role, instructions, task: context };
  return estimateTokens(buildPrompt(input)) + requestOverheadTokens;
}

/** Deduplicates by rendered content — the cheapest, always-safe first shrink step (Part 6a): two artifacts/decisions that say the same thing cost tokens twice for zero benefit. */
function dedupeByText<T>(items: T[], textOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = textOf(item).trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated for context budget)` : text;
}

/** Real workspace files, filtered down to just the relevant subset (Part 5) — used for BOTH `context.relevantFiles` and, for a corrective attempt, `remediationContext.currentFiles` (Part 3's retry-delta context: the whole point is never resending every file on every retry). */
async function selectAndReadFiles(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  taskTitle: string,
  failingChecks: string[],
  budget: CapabilityContextBudget,
): Promise<{ files: Array<{ path: string; content: string }>; selectedPaths: string[]; excludedPaths: string[] }> {
  if (!workspaceExists(projectId) || budget.maxFiles <= 0) {
    return { files: [], selectedPaths: [], excludedPaths: [] };
  }

  const records = listWorkspaceFileRecords(db, projectId);
  const candidates: FileCandidate[] = records.map((r) => ({ path: r.path, sizeBytes: r.sizeBytes, lastModifiedByTaskId: r.lastModifiedByTaskId }));

  // Leave one slot of headroom for reference-expansion below, so a
  // strongly-scored anchor file's own dependency doesn't get crowded out
  // by the Nth-ranked, otherwise-unrelated file.
  const anchorBudget = Math.max(1, budget.maxFiles - 1);
  const relatedTaskIds = listTaskDependencies(db, taskId).map(dependency => dependency.dependsOnTaskId);
  const anchors = selectRelevantFiles({ files: candidates, taskId, taskTitle, failingChecks, relatedTaskIds, maxFiles: anchorBudget });

  const selectedSet = new Set(anchors.selectedPaths);
  const excludedSet = new Set(anchors.excludedPaths);
  const files: Array<{ path: string; content: string }> = [];

  for (const path of anchors.selectedPaths) {
    const content = await readFile(projectId, path);
    files.push({ path, content });

    // Part 5's "imports/references where safely detectable" — a selected
    // anchor's own direct local dependencies are pulled in too, up to the
    // remaining budget, so e.g. selecting index.html doesn't leave its
    // referenced script.js silently excluded.
    if (selectedSet.size >= budget.maxFiles) continue;
    for (const ref of extractLocalReferences(content).sort((a, b) => Number(/\.css$/i.test(a)) - Number(/\.css$/i.test(b)))) {
      if (selectedSet.size >= budget.maxFiles) break;
      if (selectedSet.has(ref) || !excludedSet.has(ref)) continue; // not a real, currently-excluded candidate
      selectedSet.add(ref);
      excludedSet.delete(ref);
    }
  }

  // Read any reference-expanded files that weren't already read as anchors.
  for (const path of selectedSet) {
    if (files.some((f) => f.path === path)) continue;
    files.push({ path, content: await readFile(projectId, path) });
  }

  return { files, selectedPaths: [...selectedSet], excludedPaths: [...excludedSet] };
}

export async function optimizeContextForPaidCall(input: OptimizeContextInput): Promise<OptimizeContextResult> {
  const { db, capability, role, task, context } = input;
  const baseBudget = getCapabilityContextBudget(capability);
  const requestOverheadTokens = Math.max(0,Math.ceil(input.requestOverheadTokens ?? 0));
  // The real free pilot exhausted a 1024-token ceiling before final content.
  // Reserve bounded reasoning headroom BEFORE routing checks context fit;
  // standard/paid and direct Ollama projects retain their existing ceilings.
  const ceiling = input.inputTokenCeiling !== undefined && input.inputTokenCeiling > 0 ? input.inputTokenCeiling : Number.POSITIVE_INFINITY;
  const budget = { ...baseBudget, maxOutputTokens: baseBudget.maxOutputTokens +
    (input.routingMode === "FREE_MULTI_MODEL" ? Math.max(0,Math.min(FREE_REASONING_OUTPUT_RESERVE,input.reasoningReserveTokens ?? FREE_REASONING_OUTPUT_RESERVE)) : 0),
    targetEstimatedInputTokens: Math.min(baseBudget.targetEstimatedInputTokens, ceiling),
    burstEstimatedInputTokens: Math.min(baseBudget.burstEstimatedInputTokens, ceiling) };
  const sectionsIncluded = new Set<string>(["authoritative-request", "provider-contract"]);
  const shrinkStepsApplied: string[] = [];
  if(requestOverheadTokens) sectionsIncluded.add("provider-wire-schema");

  // ---- Relevance-based selection (Parts 2, 3, 5) --------------------
  const failingChecks = context.remediationContext?.failingChecks ?? [];
  let selection = await selectAndReadFiles(db, task.projectId, task.id, task.title, failingChecks, budget);

  let workingContext: TaskContext = {
    ...context,
    relevantArtifacts: context.relevantArtifacts.slice(0, budget.maxArtifacts),
    relevantDecisions: dedupeByText(context.relevantDecisions, (d) => d.summary).slice(0, budget.maxDecisions),
    // `selection.files` is driven entirely by `budget.maxFiles` — 0 for a
    // capability with no legitimate reason to see file content, matching
    // (and replacing) context-builder.ts's own `allowedInputs.includes
    // ("code")` gate, just capability-scoped instead of role-scoped.
    relevantFiles: selection.files,
    workPackageContext: context.workPackageContext ? { ...context.workPackageContext, currentFiles: selection.files } : undefined,
    remediationContext: context.remediationContext
      ? {
          ...context.remediationContext,
          // Retry-delta context (Part 3): never resend the whole
          // workspace on a retry — only the files relevance-selection
          // actually kept.
          currentFiles: selection.files,
        }
      : undefined,
  };

  if (context.relevantArtifacts.length > 0) sectionsIncluded.add("approved-artifacts");
  if (context.relevantDecisions.length > 0) sectionsIncluded.add("decisions");
  if (context.remediationContext) sectionsIncluded.add("remediation");
  if (selection.files.length > 0) sectionsIncluded.add("relevant-files");
  if (context.projectSummary) sectionsIncluded.add("compact-project-memory");

  let estimatedInputTokens = estimateForContext(role.id, `Perform your assigned "${role.name}" responsibilities for this task.`, workingContext, requestOverheadTokens);

  // ---- Shrink order (Part 6) -----------------------------------------
  // a. Deduplicate history — already applied above (dedupeByText), counted
  //    here only if it actually removed something worth recording.
  if (workingContext.relevantDecisions.length < context.relevantDecisions.length) {
    shrinkStepsApplied.push("deduplicated repeated decisions/history");
  }

  // b. Trim older decisions further once still over budget.
  if (estimatedInputTokens > budget.targetEstimatedInputTokens && workingContext.relevantDecisions.length > 3) {
    workingContext = { ...workingContext, relevantDecisions: workingContext.relevantDecisions.slice(-3) };
    shrinkStepsApplied.push("trimmed to the 3 most recent decisions");
    estimatedInputTokens = estimateForContext(role.id, `Perform your assigned "${role.name}" responsibilities for this task.`, workingContext, requestOverheadTokens);
  }

  // c. Prefer summaries over raw artifact content.
  if (estimatedInputTokens > budget.targetEstimatedInputTokens && workingContext.relevantArtifacts.some((a) => a.content.length > 800)) {
    workingContext = { ...workingContext, relevantArtifacts: workingContext.relevantArtifacts.map((a) => ({ ...a, content: ["requirements", "architecture", "ux-spec"].includes(a.type) ? a.content : truncate(a.content, 800) })) };
    shrinkStepsApplied.push("summarized (truncated) oversized artifacts");
    estimatedInputTokens = estimateForContext(role.id, `Perform your assigned "${role.name}" responsibilities for this task.`, workingContext, requestOverheadTokens);
  }

  // d. Exclude further unrelated files — halve the file budget and
  // re-select, REPEATEDLY until it actually fits or there is nothing
  // left to drop (down to zero files — unlike requirements/architecture,
  // files are explicitly droppable content). Real incident, token-aware
  // execution (2026-12-01): a single halving pass was tuned for the
  // generic CODING ceiling (18k/24k); called again with a much tighter,
  // real free-tier `inputTokenCeiling` (e.g. a compact retry targeting a
  // provider's own reported, smaller limit), one halving often wasn't
  // enough to converge, and this returned a still-oversized context
  // (`blocked: true`) instead of the smaller one that further halving
  // would have found — silently defeating the compact-retry mechanism
  // that depends on this function actually trying harder when asked to.
  // Bounded by the file count itself (each iteration strictly reduces
  // maxFiles or the loop ends), never unbounded.
  //
  // Real incident #2, Scenario D work packages (2026-12-02, found via
  // the real decision-time telemetry trace this exact assignment asked
  // for): halving `budget.maxFiles` (its own capability default — e.g.
  // CODING's 12) rather than the ACTUAL current selection could still
  // give up after exactly one no-op iteration: 5 real files selected
  // (already below the default of 12, so the cap was never what
  // limited them) halves to 6, which is still `>=` the real 5 already
  // selected, so the old code read that single ineffective step as
  // proof nothing more could be dropped and stopped — even though a
  // SMALLER cap (2, then 1, then 0) absolutely would have dropped more.
  // Halving the real current count instead guarantees genuine progress
  // every single iteration, converging to 0 regardless of how that
  // count compares to the capability's own static default. Never below
  // the number of currently-selected files the reported failure itself
  // names, though: step (e) just below deliberately never truncates
  // such a file ("never remove critical context"), and excluding it
  // here via maxFiles would silently defeat that guarantee the same
  // way truncating it would — the model would be blind to the exact
  // file it's meant to fix. `selectAndReadFiles` already ranks a
  // failure-named file highly via its own `failingChecks` scoring, so
  // flooring at that count (relying on that existing ranking to keep
  // it selected) is sufficient, not a second, independent inclusion path.
  const lowerFailures = failingChecks.map((f) => f.toLowerCase());
  const isCriticalPath = (path: string) => lowerFailures.some((f) => f.includes(path.toLowerCase()));
  while (estimatedInputTokens > budget.targetEstimatedInputTokens && (workingContext.relevantFiles?.length ?? 0) > 0) {
    const currentFiles = workingContext.relevantFiles ?? [];
    const criticalCount = currentFiles.filter((f) => isCriticalPath(f.path)).length;
    const nextMaxFiles = Math.max(Math.floor(currentFiles.length / 2), criticalCount);
    if (nextMaxFiles >= currentFiles.length) break; // every remaining file is already critical, or halving made no real progress — nothing left this step may safely drop
    const tighterBudget: CapabilityContextBudget = { ...budget, maxFiles: nextMaxFiles };
    selection = await selectAndReadFiles(db, task.projectId, task.id, task.title, failingChecks, tighterBudget);
    workingContext = {
      ...workingContext,
      relevantFiles: selection.files,
      workPackageContext: workingContext.workPackageContext ? { ...workingContext.workPackageContext, currentFiles: selection.files } : undefined,
      remediationContext: workingContext.remediationContext ? { ...workingContext.remediationContext, currentFiles: selection.files } : undefined,
    };
    shrinkStepsApplied.push(`reduced included files to the ${tighterBudget.maxFiles} most relevant`);
    estimatedInputTokens = estimateForContext(role.id, `Perform your assigned "${role.name}" responsibilities for this task.`, workingContext, requestOverheadTokens);
    budget.maxFiles = tighterBudget.maxFiles;
  }

  // e. Trim oversized file excerpts — last resort, and never for the file a
  //    reported failure names explicitly (that file must stay whole for
  //    correctness — Part 12's "never remove critical context").
  if (estimatedInputTokens > budget.targetEstimatedInputTokens && budget.maxTokensPerFile > 0) {
    const lowerFailures = failingChecks.map((f) => f.toLowerCase());
    const isCritical = (path: string) => lowerFailures.some((f) => f.includes(path.toLowerCase()));
    const trimFiles = (files?: Array<{ path: string; content: string }>) =>
      files?.map((f) => (isCritical(f.path) ? f : { ...f, content: truncate(f.content, budget.maxTokensPerFile * 4) }));
    const trimmedRelevant = trimFiles(workingContext.relevantFiles);
    const trimmedCurrent = workingContext.remediationContext ? trimFiles(workingContext.remediationContext.currentFiles) : undefined;
    if (trimmedRelevant || trimmedCurrent) {
      workingContext = {
        ...workingContext,
        relevantFiles: trimmedRelevant ?? workingContext.relevantFiles,
        workPackageContext: workingContext.workPackageContext ? { ...workingContext.workPackageContext, currentFiles: trimmedRelevant ?? [] } : undefined,
        remediationContext: workingContext.remediationContext && trimmedCurrent ? { ...workingContext.remediationContext, currentFiles: trimmedCurrent } : workingContext.remediationContext,
      };
      shrinkStepsApplied.push("trimmed oversized file excerpts (excluding any file the reported failure names directly)");
      estimatedInputTokens = estimateForContext(role.id, `Perform your assigned "${role.name}" responsibilities for this task.`, workingContext, requestOverheadTokens);
    }
  }

  const telemetryBase = {
    capability,
    estimatedInputTokens,
    ...(requestOverheadTokens ? {requestOverheadTokens} : {}),
    targetEstimatedInputTokens: budget.targetEstimatedInputTokens,
    burstEstimatedInputTokens: budget.burstEstimatedInputTokens,
    allowedOutputTokens: budget.maxOutputTokens,
    filesSelected: selection.selectedPaths,
    filesExcluded: selection.excludedPaths,
    sectionsIncluded: [...sectionsIncluded],
    shrinkStepsApplied,
  };

  // ---- Three-tier final decision (token-gate hardening) ---------------
  // Checked in order of severity: the global absolute ceiling is a single,
  // capability-independent emergency net that overrides everything below
  // it (including a misconfigured override that sets some capability's
  // own burst above it) — never bypassable. Below that, a capability's
  // own burst ceiling is the real, enforced block point: shrinking has
  // already run above; a call still over burst is refused outright,
  // never trimmed further and sent anyway. Between target and burst is an
  // explicit, configured tolerance — the call proceeds, but only with a
  // CONTEXT BUDGET WARNING recorded (Part 2), never silently.
  const globalAbsoluteMax = getGlobalAbsoluteMaxEstimatedInputTokens();
  if (estimatedInputTokens > globalAbsoluteMax) {
    return {
      ok: false,
      telemetry: {
        ...telemetryBase,
        burstWarning: false,
        blocked: true,
        blockReason: `Context still estimated at ${estimatedInputTokens} tokens after shrinking — over the global absolute ceiling of ${globalAbsoluteMax} tokens. Refusing to send a runaway prompt.`,
      },
    };
  }

  if (estimatedInputTokens > budget.burstEstimatedInputTokens) {
    return {
      ok: false,
      telemetry: {
        ...telemetryBase,
        burstWarning: false,
        blocked: true,
        blockReason: `Context still estimated at ${estimatedInputTokens} tokens after shrinking — over ${capability}'s burst ceiling of ${budget.burstEstimatedInputTokens} tokens (target is ${budget.targetEstimatedInputTokens}). Refusing to send context above the configured burst allowance.`,
      },
    };
  }

  if (estimatedInputTokens > budget.targetEstimatedInputTokens) {
    return {
      ok: true,
      context: workingContext,
      allowedOutputTokens: budget.maxOutputTokens,
      telemetry: {
        ...telemetryBase,
        burstWarning: true,
        burstWarningReason: `CONTEXT BUDGET WARNING — estimated ${estimatedInputTokens} tokens exceeds ${capability}'s target of ${budget.targetEstimatedInputTokens} even after shrinking, but is within the configured burst ceiling of ${budget.burstEstimatedInputTokens}. Proceeding under the explicit burst allowance.`,
        blocked: false,
      },
    };
  }

  return {
    ok: true,
    context: workingContext,
    allowedOutputTokens: budget.maxOutputTokens,
    telemetry: { ...telemetryBase, burstWarning: false, blocked: false },
  };
}
