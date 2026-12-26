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
single-use ephemeral token server-side (`POST /v1beta/auth_tokens` — real
endpoint, confirmed against Google's live servers; the API's own docs mostly
describe this through the `liveConnectConstraints`-shaped SDK wrapper, but
the real REST body is `bidiGenerateContentSetup`), with the model, locked
system instruction, voice, `sessionResumption` and tool declarations baked
into the token. The browser receives only that token
(`mintLiveSessionAction` in `app/office/actions/live-conversation.ts`) and
connects directly to Google's `BidiGenerateContentConstrained` WebSocket
(the ephemeral-token-authenticated sibling of `BidiGenerateContent` — using
plain `BidiGenerateContent` with an ephemeral token closes immediately with
code 1008 "Permission denied on the service") with it — the permanent key is
never sent to, or held by, the client.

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

Every reconnect (a dropped connection, or a server-initiated `goAway`) mints
a brand-new ephemeral token, which would otherwise start a brand-new Live
session with no memory of the conversation so far. `sessionResumptionUpdate.
newHandle` is captured from every server message and replayed as
`sessionResumption.handle` in the next connection's own `setup` message —
confirmed for real (see below) to genuinely restore the live model's actual
conversational memory, not just this app's own transcript, across a fresh
token and a fresh socket.

## What is, and is not, verified

The owner has configured a real `GEMINI_API_KEY` and
`AI_OFFICE_GEMINI_LIVE_MODEL` in this environment, so this feature has been
exercised against Google's real servers, not just mocked:

- **Verified for real, directly against Google's production endpoints**
  (ephemeral token minting, a real `BidiGenerateContentConstrained`
  WebSocket session, real audio in both directions): the full setup →
  `realtimeInput.audio` → `serverContent.modelTurn`/`outputTranscription`
  round trip; a real `propose_project_from_discussion` tool call from the
  live model with real, sensible `{title, idea}` args, and a real
  `toolResponse` sent back without the connection erroring; all 12
  configured voice names actually accepted by the real token-minting
  endpoint; and session resumption — a second session, on a fresh ephemeral
  token and a fresh WebSocket, correctly recalled a fact told to the first
  session before it closed.
- **Verified for real, through the actual AI Office browser UI** (not a raw
  script): `lib/ai-office/e2e/gemini-live.e2e.ts` logs in, opens a
  conversation panel, confirms the real **Start Live Voice** control appears
  (not the "not configured" fallback), clicks it, drives a real mic (via
  Chromium's fake-device flags) through the real `AudioWorklet` pipeline,
  waits for a real `LISTENING`/`SPEAKING` status from the real connection,
  exercises mute/unmute, ends the session cleanly, and confirms the mic is
  released afterward and zero console errors occurred throughout. This test
  skips itself (rather than failing) in any environment without a real key
  configured — it is not a substitute for the owner's own human-quality
  listening/speaking test, only for the plumbing between the browser and
  Google's real API.
- **Not verified, and inherently cannot be in an automated/headless
  environment**: whether the agent's spoken voice and conversational quality
  actually sound good, genuine human barge-in (a synthetic non-speech audio
  burst sent mid-turn was accepted by the server with no protocol error, but
  did not trigger real VAD-detected `serverContent.interrupted` — that
  needs an actual human voice to confirm), and real bilingual English/Telugu
  behavior (needs an actual bilingual speaker). The owner should do at least
  one real spoken conversation, including talking over the agent
  mid-response, before fully trusting this in daily use.
- Everything at the lib level — eligibility gating, the token request
  shape/error handling against a mocked `fetch`, the system-instruction/tool
  contract, per-role voice assignment, the propose/confirm bridge and
  non-alternating transcript persistence — is also covered by ordinary unit
  tests (`gemini-live-config.test.ts`, `gemini-live-token.test.ts`,
  `system-instruction.test.ts`, `live-bridge.test.ts`), all passing.

Corrections made while verifying this for real (the implementation
originally guessed at the documented API from training knowledge, and three
of those guesses were wrong): the token-minting endpoint is `/v1beta/
auth_tokens` (snake_case), not `/v1alpha/authTokens`; the request body's
locked-config field is `bidiGenerateContentSetup` with `speechConfig` nested
under `generationConfig`, not a `liveConnectConstraints.config` wrapper; and
an ephemeral token connects via `BidiGenerateContentConstrained`, not plain
`BidiGenerateContent`. The `serverContent`/`realtimeInput`/`toolCall`
message field names used elsewhere in `use-gemini-live.ts` were correct on
the first real connection attempt.

## Owner setup (do this locally, never paste the key into chat)

Already done in this environment — `GEMINI_API_KEY` and
`AI_OFFICE_GEMINI_LIVE_MODEL` are set in `.env.local` and have been verified
against Google's real servers as described above. For reference, or to
reconfigure with a different model later:

1. Get a Gemini API key (free tier) at <https://aistudio.google.com/apikey>
   if `GEMINI_API_KEY` isn't already set.
2. In Google AI Studio, confirm the account's Live usage is on the free
   tier, then pick a current free-tier-eligible Live audio model id from
   <https://ai.google.dev/gemini-api/docs/models> (at the time this was
   verified, `gemini-live-1` and `gemini-4-live` were both current,
   free-tier-eligible, `BidiGenerateContent`-compatible options — check the
   docs again before switching, since availability changes over time).
3. Add to `.env.local`:
   ```
   AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED=true
   AI_OFFICE_GEMINI_LIVE_MODEL=<the model id from step 2>
   ```
4. Restart the dev server, open any agent's conversation panel, and confirm
   **Start Live Voice** appears in place of the "not configured" note.
5. Have at least one real spoken conversation yourself, including talking
   over the agent mid-response, to confirm voice quality and real barge-in —
   the automated tests cover the plumbing, not how it sounds or feels.
