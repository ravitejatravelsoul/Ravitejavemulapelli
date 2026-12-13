import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { listModelRegistryEntries, isProviderEnabled, type ModelRegistryRow } from "../domain/model-registry.ts";
import { isFreeModelAllowed, getFreeEligibility, getFreeProviderConfig } from "../providers/free/free-provider-config.ts";
import type { TaskCapability } from "./free-model-capabilities.ts";

/** Deterministic extension of ProviderRouter/LocalModelRouter used by opted-in
 * free projects in the existing AgentRunner. No model call is made for routing.
 * Eligibility requires explicit free status, health, benchmark qualification,
 * all task capabilities, sufficient context and an available rate-limit window.
 */

export interface CandidateScore {
  provider: string;
  modelId: string;
  score: number;
  /** Human-readable factors that produced this score — surfaced in the routing-history UI and `selectionReason`. */
  reasons: string[];
}

export interface SelectFreeModelInput {
  capability: TaskCapability;
  requiredCapabilities?: readonly TaskCapability[];
  estimatedOutputTokens?: number;
  /** "provider:modelId" entries to skip — already tried and failed earlier in this same task's fallback chain. */
  avoid?: ReadonlySet<string>;
  /** A rough estimate of this call's prompt size, for context-fit filtering — optional; omitted entirely skips the context-window check. */
  estimatedInputTokens?: number;
}

export interface SelectFreeModelResult {
  provider: string;
  modelId: string;
  reason: string;
  /** Every eligible candidate, ranked best-first — agent-runner.ts walks this list for cross-provider fallback. */
  candidates: CandidateScore[];
}

function parseCapabilities(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

/**
 * Every hard eligibility gate `scoreModel` enforces, factored out so a
 * real-time diagnostic trace (`explainFreeModelCandidates` below) can
 * report WHY a specific candidate was excluded using the EXACT same
 * logic `selectFreeModel` itself runs — never a second, independently
 * maintained copy that could silently drift from the real decision.
 * Returns the first reason this candidate is ineligible, or `null` once
 * every hard gate has passed (scoring may proceed). Order matches the
 * original inline checks exactly — unchanged behavior, just explained.
 */
function rejectionReason(row: ModelRegistryRow, input: SelectFreeModelInput, now: number): string | null {
  const key = `${row.provider}:${row.modelId}`;
  if (!row.enabled) return "disabled in the model registry";
  if (!isFreeModelAllowed(row.provider, row.modelId)) return "not on the owner-confirmed free-tier allowlist (AI_OFFICE_*_FREE_TIER_CONFIRMED / *_FREE_MODELS env vars, or not an OpenRouter \":free\" route)";
  if ((row.provider === "groq" || row.provider === "gemini" || row.provider === "openrouter") && !getFreeProviderConfig(row.provider).configured) {
    return `provider "${row.provider}" has no API key configured in this environment`;
  }
  if (!row.freeTier) return "not marked freeTier in the registry";
  if (!row.qualified) return "not benchmark-qualified";
  if (row.health === "UNKNOWN") return "health UNKNOWN (never successfully health-checked)";
  if (!["groq", "gemini", "openrouter", "ollama"].includes(row.provider)) return `provider "${row.provider}" is not in the supported free-routing list`;
  if (input.avoid?.has(key)) return "excluded by this task's own repeated-failure avoid-set";
  if (!parseCapabilities(row.capabilities).includes(input.capability)) return `missing required capability "${input.capability}"`;
  if (input.requiredCapabilities?.some((c) => !parseCapabilities(row.capabilities).includes(c))) {
    const missing = input.requiredCapabilities.filter((c) => !parseCapabilities(row.capabilities).includes(c));
    return `missing required capabilit${missing.length === 1 ? "y" : "ies"}: ${missing.join(", ")}`;
  }
  if (input.requiredCapabilities?.includes("STRUCTURED_OUTPUT") && !row.structuredOutput) return "no native structured-output support";
  // Three consecutive genuine operational failures trip the circuit
  // breaker — but, unlike before, recordModelOutcome now sets a real,
  // bounded, exponentially-backing-off `rateLimitedUntil` for this exact
  // case (never for an auth/config failure, which keeps no cooldown at
  // all and so stays excluded here forever, same as always). Once that
  // cooldown passes, a single recovery probe is allowed through — not an
  // unconditional reopen, since a genuine real success is still required
  // to actually reset `recentFailureCount`/health back to normal.
  if (row.recentFailureCount >= 3 && (!row.rateLimitedUntil || row.rateLimitedUntil > now)) {
    return `circuit breaker tripped (recentFailureCount=${row.recentFailureCount}, ${row.rateLimitedUntil ? `recovery cooldown until ${new Date(row.rateLimitedUntil).toISOString()}` : "no recovery cooldown recorded"})`;
  }
  if (row.health === "UNAVAILABLE" && row.rateLimitedUntil && row.rateLimitedUntil > now) return `health UNAVAILABLE, rate-limited until ${new Date(row.rateLimitedUntil).toISOString()}`;
  if (row.health === "UNAVAILABLE" && !row.rateLimitedUntil) return "health UNAVAILABLE with no active cooldown to recover from";
  if (row.rateLimitedUntil && row.rateLimitedUntil > now) return `rate-limited until ${new Date(row.rateLimitedUntil).toISOString()}`;
  if (row.contextWindow && input.estimatedInputTokens && input.estimatedInputTokens + (input.estimatedOutputTokens ?? 0) > row.contextWindow) {
    return `context window (${row.contextWindow}) too small for estimated input+output tokens (${input.estimatedInputTokens}+${input.estimatedOutputTokens ?? 0})`;
  }
  return null;
}

/**
 * Deterministic scoring — every factor the brief asks for
 * (capabilityMatch, benchmarkScore, health, structuredOutputReliability,
 * recentSuccessRate, latency, remainingQuota/rate-limit status,
 * contextFit, failureHistory) except cost (always 0 for a free
 * candidate, so never scored). Returns `null` for a model that fails a
 * hard eligibility gate (disabled, wrong capability, currently
 * rate-limited/unavailable, avoided, or too small a context window) —
 * those never appear in the ranked candidate list at all, rather than
 * being scored low.
 */
function scoreModel(row: ModelRegistryRow, input: SelectFreeModelInput, now: number, recent: Array<{ status: string; structured: number }> = []): CandidateScore | null {
  if (rejectionReason(row, input, now) !== null) return null;

  const reasons: string[] = [`covers ${input.capability}`, `eligibility: ${getFreeEligibility(row.provider, row.modelId)}`];
  let score = 40; // capability-match baseline — every remaining candidate already cleared this gate

  if (row.qualified) {
    score += 20;
    reasons.push("benchmark-qualified");
  }

  if (row.benchmarkScore != null) {
    score += (row.benchmarkScore / 100) * 25;
    reasons.push(`benchmark score ${row.benchmarkScore.toFixed(0)}/100`);
  }

  if (row.health === "HEALTHY") {
    score += 10;
    reasons.push("healthy");
  } else if (row.health === "DEGRADED") {
    score += 2;
    reasons.push("degraded health");
  }

  const totalRuns = recent.length || row.tasksCompleted + row.tasksFailed;
  if (totalRuns > 0) {
    const successRate = recent.length ? recent.filter(r => r.status === "SUCCEEDED").length / recent.length : row.tasksCompleted / totalRuns;
    score += successRate * 15;
    reasons.push(`${Math.round(successRate * 100)}% recent success rate (${totalRuns} run(s))`);
  } else {
    score += 5; // small credit for untested — never penalized for lack of history
  }

  score -= Math.min(row.recentFailureCount, 5) * 4;
  if (row.recentFailureCount > 0) reasons.push(`${row.recentFailureCount} recent consecutive failure(s)`);

  if (row.avgLatencyMs != null) {
    score += Math.max(0, 10 - row.avgLatencyMs / 1000);
    reasons.push(`avg latency ${Math.round(row.avgLatencyMs)}ms`);
  }

  if (row.structuredOutput) {
    score += 3;
    if (recent.length) {
      const reliability = recent.filter(r => r.structured).length / recent.length;
      score += reliability * 10;
      reasons.push(`${Math.round(reliability * 100)}% structured-output reliability`);
    }
    reasons.push("native structured-output support");
  }

  return { provider: row.provider, modelId: row.modelId, score, reasons };
}

/** The single entry point agent-runner.ts calls for a `freeModelOrchestration` project — never throws; returns `null` when no eligible free model exists for the capability right now (agent-runner.ts turns that into a normal, honest task failure that flows through the existing retry/escalation path, exactly like `ModelUnavailableError` does for LocalModelRouter). */
export function selectFreeModel(db: DatabaseSync, input: SelectFreeModelInput): SelectFreeModelResult | null {
  const now = Date.now();
  const rows = listModelRegistryEntries(db, { enabledOnly: true }).filter((r) => isProviderEnabled(db, r.provider));

  const scored = rows
    .map((row) => scoreModel(row, input, now, db.prepare(
      `SELECT json_extract(payload, '$.status') AS status, json_extract(payload, '$.structuredOutputValid') AS structured
       FROM messages_events WHERE type = 'model.request' AND json_extract(payload, '$.provider') = ?
       AND json_extract(payload, '$.model') = ? ORDER BY createdAt DESC LIMIT 20`,
    ).all(row.provider, row.modelId) as Array<{ status: string; structured: number }>))
    .filter((c): c is CandidateScore => c !== null)
    .sort((a, b) => b.score - a.score || `${a.provider}:${a.modelId}`.localeCompare(`${b.provider}:${b.modelId}`));

  if (scored.length === 0) return null;

  const best = scored[0]!;
  return {
    provider: best.provider,
    modelId: best.modelId,
    reason: `Highest deterministic score (${best.score.toFixed(1)}) among ${scored.length} eligible free model(s) for ${input.capability}: ${best.reasons.join(", ")}.`,
    candidates: scored,
  };
}

export interface CandidateEvaluation {
  state: {
    registryEnabled: boolean; providerEnabled: boolean; providerConfigured: boolean;
    freeEligibility: ReturnType<typeof getFreeEligibility>; freeAllowlisted: boolean; qualified: boolean;
    capabilities: string[]; structuredOutput: boolean; health: string; recentFailureCount: number;
    rateLimitedUntil: number | null; contextWindow: number | null; avoided: boolean;
  };
  provider: string;
  modelId: string;
  eligible: boolean;
  /** The specific rejection reason, or "eligible" when every gate passed. Never a prompt, token value, or secret — only provider/model identifiers and short, fixed diagnostic phrases built from fields already in the registry. */
  reason: string;
}

/**
 * Real-time diagnostic trace of EVERY model this office knows about and
 * exactly why `selectFreeModel` would accept or reject each one for this
 * exact input — reuses the identical `rejectionReason` gate logic
 * `scoreModel` itself runs, so it can never report something different
 * from what the real decision actually did. Unlike `selectFreeModel`,
 * this queries every registry row (not just `enabledOnly`), so a fully
 * disabled model still gets a real, visible reason instead of silently
 * vanishing from the trace. Intended to be captured in the SAME
 * transaction as a real "no eligible model" failure (see agent-runner.ts's
 * call site) — true decision-time state, not a snapshot collected
 * afterward from a separate read.
 */
export function explainFreeModelCandidates(db: DatabaseSync, input: SelectFreeModelInput): CandidateEvaluation[] {
  const now = Date.now();
  return listModelRegistryEntries(db).map((row) => {
    const reason = !isProviderEnabled(db, row.provider) ? `provider "${row.provider}" is disabled office-wide` : rejectionReason(row, input, now);
    return { provider: row.provider, modelId: row.modelId, eligible: reason === null, reason: reason ?? "eligible", state: {
      registryEnabled: !!row.enabled, providerEnabled: isProviderEnabled(db, row.provider),
      providerConfigured: row.provider === "ollama" || getFreeProviderConfig(row.provider as "groq" | "gemini" | "openrouter").configured,
      freeEligibility: getFreeEligibility(row.provider, row.modelId), freeAllowlisted: isFreeModelAllowed(row.provider, row.modelId),
      qualified: !!row.qualified, capabilities: parseCapabilities(row.capabilities), structuredOutput: !!row.structuredOutput,
      health: row.health, recentFailureCount: row.recentFailureCount, rateLimitedUntil: row.rateLimitedUntil,
      contextWindow: row.contextWindow, avoided: !!input.avoid?.has(`${row.provider}:${row.modelId}`),
    } };
  });
}

/**
 * When `selectFreeModel` finds nobody, is that ONLY because otherwise-eligible
 * models are cooling down after a provider rate limit? Returns the earliest
 * epoch-ms at which one of them leaves its cooldown, or null when a cooldown is
 * not the (only) reason. Everything else that makes a model ineligible — not
 * qualified, missing capability, disabled, unconfigured, three consecutive
 * failures — is still evaluated at that future time, so this can never be used
 * to wait for, or route to, a model that fails those gates.
 */
export function earliestFreeModelAvailability(db: DatabaseSync, input: SelectFreeModelInput): number | null {
  const now = Date.now();
  let earliest: number | null = null;
  for (const row of listModelRegistryEntries(db, { enabledOnly: true })) {
    if (!isProviderEnabled(db, row.provider) || !row.rateLimitedUntil || row.rateLimitedUntil <= now) continue;
    if (scoreModel(row, input, row.rateLimitedUntil + 1) === null) continue;
    earliest = earliest === null ? row.rateLimitedUntil : Math.min(earliest, row.rateLimitedUntil);
  }
  return earliest;
}
