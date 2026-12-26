/**
 * Role → Gemini Live prebuilt voice + language hint. Purely static
 * labeling (zero cost, no network), kept in its own file so the
 * personality choice is easy to audit and change without touching the
 * token-minting or client logic. Mirrors the cadence/pitch personality
 * already assigned per role in headquarters/speech.ts — same intent
 * ("calm executive", "energetic concise", …), applied to Gemini's
 * prebuilt voice catalog instead of the browser SpeechSynthesis API.
 */

export interface LiveVoiceProfile {
  voiceName: string;
  style: string;
}

const PROFILES: Record<string, LiveVoiceProfile> = {
  orchestrator: { voiceName: "Charon", style: "calm, executive, decisive" },
  "product-owner": { voiceName: "Aoede", style: "friendly, conversational, curious" },
  "research-agent": { voiceName: "Callirrhoe", style: "inquisitive, measured" },
  "solution-architect": { voiceName: "Orus", style: "measured, thoughtful, precise" },
  "ui-ux-agent": { voiceName: "Leda", style: "warm, creative, encouraging" },
  "frontend-developer": { voiceName: "Puck", style: "energetic, concise, upbeat" },
  "backend-developer": { voiceName: "Fenrir", style: "energetic, concise, grounded" },
  "qa-agent": { voiceName: "Kore", style: "clear, analytical, exacting" },
  "security-reviewer": { voiceName: "Zephyr", style: "serious, deliberate, careful" },
  "code-reviewer": { voiceName: "Autonoe", style: "calm, precise, constructive" },
  "release-agent": { voiceName: "Iapetus", style: "crisp, operational, confident" },
  "office-engineer": { voiceName: "Schedar", style: "system-like, natural, matter-of-fact" },
};

const DEFAULT_PROFILE: LiveVoiceProfile = { voiceName: "Aoede", style: "neutral, clear, helpful" };

export function getLiveVoiceProfile(roleId: string): LiveVoiceProfile {
  return PROFILES[roleId] ?? DEFAULT_PROFILE;
}
