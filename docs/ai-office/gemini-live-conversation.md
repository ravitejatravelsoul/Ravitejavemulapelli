# Gemini Live conversational agents

Native, real-time voice conversation with every Office agent, using Google's
Gemini Live API, added as the *primary* conversational experience alongside
the existing browser STT→text→TTS relay (kept entirely intact as the
clearly-labeled fallback). Built on top of the existing conversation system
(`lib/ai-office/conversation/`) — intent classification, memory, the
propose/confirm action gate and Local/Remote mode parity are all reused
unchanged; Live is a new transport into that same system, not a parallel one.

## Why a new, separate eligibility gate

`GEMINI_API_KEY` already exists for Gemini's text `generateContent` API
(`lib/ai-office/providers/gemini/gemini-adapter.ts`). Live audio is a
different product with its own free-tier limits and model family, so
confirming free-tier billing for text generation must never be read as
confirming it for Live too. `lib/ai-office/conversation/live/gemini-live-config.ts`
requires its own explicit owner confirmation:

```
AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED=true
AI_OFFICE_GEMINI_LIVE_MODEL=<one free-tier-eligible Live audio model id>
AI_OFFICE_GEMINI_LIVE_MAX_SESSION_SECONDS=   # optional, default 600, capped at 1800
AI_OFFICE_GEMINI_LIVE_IDLE_DISCONNECT_SECONDS=  # optional, default 45
```

Without all three (key + confirmation + model), `getGeminiLiveConfig().configured`
is `false` and the conversation panel never offers Live Voice at all — it
shows the existing text/voice flow with a one-line note, exactly like every
other "not configured" free-provider path in this codebase.

## How the key never reaches the browser

`lib/ai-office/conversation/live/gemini-live-token.ts` mints a short-lived,
single-use ephemeral token server-side (`POST /v1alpha/authTokens`), with the
model, locked system instruction, voice and tool declarations baked into the
token's `liveConnectConstraints`. The browser receives only that token
(`mintLiveSessionAction` in `app/office/actions/live-conversation.ts`) and
connects directly to Google's `BidiGenerateContent` WebSocket with it — the
permanent key is never sent to, or held by, the client.

The system instruction (`lib/ai-office/conversation/live/system-instruction.ts`)
carries the identical grounding/no-fabrication rules as the text path's
`conversationInput()` in `../model.ts`: untrusted evidence, no claiming
completed work, bounded project context from the existing
`contextualEvidence()`.

## Voice never bypasses owner authorization

Live sessions get one tool, `propose_project_from_discussion`. The model may
call it only when the owner has clearly instructed real work to begin — it
raises a proposal, it never starts anything. The bridge
(`proposeFromLiveConversationAction`) reuses the *exact* `propose()`/`consume()`
pending-action mechanism and `buildCreateProjectSummary()` text the typed
CREATE_PROJECT flow already uses (extracted from
`lib/ai-office/conversation/orchestrator.ts` so both paths can never drift),
so the owner sees the identical written confirmation card and must click
**Confirm action** themselves — voice can never dispatch work on its own.

## Transcript, memory and usage accounting

Transcripts are saved via `saveLiveTranscriptAction` → `saveMessages()` (a
new sibling to `saveTurn()` in `memory.ts` for a sequence that isn't strict
user/assistant pairs — a barge-in can produce two assistant fragments in a
row) into the same `office_conversations` row text turns use, so returning
to an agent restores Live history exactly like text history. Remote Mode's
existing `sealMemory`/`restoreMemory` envelope carries it across requests the
same way it already does for text.

Live session start/end are recorded as their own event types
(`conversation.live_session_start` / `_end`, `conversation.live_tool_call`)
via the existing `recordEvent()` — deliberately distinct from
`conversation.model_request`/`model_error` (task-execution and text-
conversation model calls), so Live usage is accounted for separately per the
brief's free-tier-protection requirement.

## Client audio pipeline

`components/ai-office/assistant/use-gemini-live.ts` captures the mic,
downsamples 44.1/48kHz → 16kHz mono PCM16 in an AudioWorklet
(`public/ai-office/pcm-worklet.js`), streams ~100ms chunks over the
WebSocket, and schedules returned 24kHz PCM audio through the Web Audio API
with a running playhead for gapless playback. `serverContent.interrupted`
immediately stops all queued/playing sources (barge-in). Voice activity
detection is Gemini's own server-side VAD — no client-side VAD was written.
Idle disconnect and a hard max-session timer are both enforced client-side
and mirrored server-side by the ephemeral token's own `newSessionExpireTime`.

## What is, and is not, verified

`GEMINI_API_KEY` / the three `AI_OFFICE_GEMINI_LIVE_*` variables are **not
set** in this environment, so:

- Verified for real: eligibility gating (`gemini-live-config.test.ts`), the
  ephemeral-token request shape and error handling against a mocked `fetch`
  (`gemini-live-token.test.ts`), the locked system instruction and tool
  contract (`system-instruction.test.ts`), per-role voice assignment, the
  propose/confirm bridge and non-alternating transcript persistence at the
  lib level (`live-bridge.test.ts`), and — in the browser, via Playwright —
  that the panel fails closed to the existing, fully-working text/hands-free
  flow with a clearly labeled note, with zero console errors and zero
  regressions to any existing conversation behavior.
- **Not verified**: an actual Gemini Live WebSocket connection, real audio
  in/out, interruption against a real model turn, bilingual English/Telugu
  behavior, or a real `propose_project_from_discussion` tool call from a
  live model. The wire-message shapes in `use-gemini-live.ts`
  (`realtimeInput.audio`, `serverContent.{modelTurn,interrupted,turnComplete,
  inputTranscription,outputTranscription}`, `toolCall`/`toolResponse`,
  `goAway`) follow the documented Gemini Live protocol but have not been
  exercised against Google's real servers. The most likely source of a real
  bug once a key is configured is a mismatch in these message field names —
  check that first.

## Owner setup (do this locally, never paste the key into chat)

1. Get a Gemini API key (free tier) at <https://aistudio.google.com/apikey>
   if `GEMINI_API_KEY` isn't already set.
2. In Google AI Studio, confirm the account's Live usage is on the free
   tier, then pick a current free-tier-eligible Live audio model id from
   <https://ai.google.dev/gemini-api/docs/models>.
3. Add to `.env.local`:
   ```
   AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED=true
   AI_OFFICE_GEMINI_LIVE_MODEL=<the model id from step 2>
   ```
4. Restart the dev server, open any agent's conversation panel, and confirm
   **Start Live Voice** appears in place of the "not configured" note.
5. Have a real conversation, then re-run `lib/ai-office/e2e/conversation.e2e.ts`
   locally with these variables set to extend coverage to the real connection
   before this is ever deployed — it is not covered by that test today.
