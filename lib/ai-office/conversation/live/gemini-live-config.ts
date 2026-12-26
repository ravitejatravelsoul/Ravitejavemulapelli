import "server-only";

/**
 * Gemini Live (native real-time audio) eligibility — deliberately separate
 * from getGeminiConfig()/getFreeEligibility() in free-provider-config.ts.
 * Live audio is a distinct free-tier product from Gemini's text
 * generateContent API (separate quotas, separate model family), so the
 * owner confirming free-tier billing for text generation must never be
 * read as having confirmed it for Live audio too. Missing a key or
 * confirmation means "not configured," never a crash — same contract as
 * every other free-provider config in this codebase.
 */

export interface GeminiLiveConfig {
  configured: boolean;
  apiKey?: string;
  model?: string;
  maxSessionSeconds: number;
  idleDisconnectSeconds: number;
  reason?: string;
}

const DEFAULT_MAX_SESSION_SECONDS = 600;
const DEFAULT_IDLE_DISCONNECT_SECONDS = 45;
const MIN_SESSION_SECONDS = 60;
const MAX_SESSION_SECONDS_CAP = 1800;

function boundedInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return value && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

export function getGeminiLiveConfig(): GeminiLiveConfig {
  const maxSessionSeconds = boundedInt(process.env.AI_OFFICE_GEMINI_LIVE_MAX_SESSION_SECONDS, DEFAULT_MAX_SESSION_SECONDS, MIN_SESSION_SECONDS, MAX_SESSION_SECONDS_CAP);
  const idleDisconnectSeconds = boundedInt(process.env.AI_OFFICE_GEMINI_LIVE_IDLE_DISCONNECT_SECONDS, DEFAULT_IDLE_DISCONNECT_SECONDS, 10, 300);
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { configured: false, maxSessionSeconds, idleDisconnectSeconds, reason: "GEMINI_API_KEY is not set." };
  if (process.env.AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED !== "true") {
    return { configured: false, maxSessionSeconds, idleDisconnectSeconds, reason: "AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED is not \"true\"." };
  }
  const model = (process.env.AI_OFFICE_GEMINI_LIVE_MODEL ?? "").trim();
  if (!model) return { configured: false, maxSessionSeconds, idleDisconnectSeconds, reason: "AI_OFFICE_GEMINI_LIVE_MODEL is not set." };
  return { configured: true, apiKey, model, maxSessionSeconds, idleDisconnectSeconds };
}
