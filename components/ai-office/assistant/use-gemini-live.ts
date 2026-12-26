"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { mintLiveSessionAction, proposeFromLiveConversationAction, saveLiveTranscriptAction, endLiveSessionAction } from "@/app/office/actions/live-conversation";
import type { ConversationReply } from "@/lib/ai-office/conversation/types";

const LIVE_WS_HOST = "generativelanguage.googleapis.com";
const LIVE_WS_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const PROPOSE_TOOL_NAME = "propose_project_from_discussion";
const MAX_RECONNECT_ATTEMPTS = 3;

export type LiveStatus = "idle" | "connecting" | "active" | "reconnecting" | "ended" | "error";
export interface LiveTranscriptLine { role: "user" | "assistant"; text: string; final: boolean }

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function bytesToBase64(bytes: ArrayBuffer): string {
  let bin = "";
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i++) bin += String.fromCharCode(view[i]);
  return btoa(bin);
}

/**
 * Native Gemini Live audio — real-time bidirectional voice, replacing the
 * browser STT→text→TTS relay (use-push-to-talk.ts + speech.ts) as the
 * *primary* conversational experience per docs/ai-office/… brief. That
 * existing pipeline is kept entirely intact in conversation-panel.tsx as
 * the clearly-labeled fallback when this is unavailable (no key configured,
 * connection fails, or the browser lacks AudioWorklet/WebSocket support).
 *
 * The ephemeral token minted by mintLiveSessionAction() already has the
 * model, system instruction, voice and tool declarations locked in
 * server-side (liveConnectConstraints) — this hook never sees the
 * permanent GEMINI_API_KEY and never needs to resend that configuration.
 */
export function useGeminiLive(input: { roleId: string; projectId: string | null; onProposal?: (reply: ConversationReply) => void }) {
  const { roleId, projectId, onProposal } = input;
  const onProposalRef = useRef(onProposal); useEffect(() => { onProposalRef.current = onProposal; }, [onProposal]);
  const [status, setStatus] = useState<LiveStatus>("idle");
  const [error, setError] = useState("");
  const [speaking, setSpeaking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [transcript, setTranscript] = useState<LiveTranscriptLine[]>([]);

  const ws = useRef<WebSocket | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const micStream = useRef<MediaStream | null>(null);
  const workletNode = useRef<AudioWorkletNode | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);
  const playheadTime = useRef(0);
  const activeSources = useRef<AudioBufferSourceNode[]>([]);
  const mutedRef = useRef(false); useEffect(() => { mutedRef.current = muted; }, [muted]);
  const conversationId = useRef<string | undefined>(undefined);
  const memoryToken = useRef<string | undefined>(undefined);
  const sessionStartedAt = useRef(0);
  const sessionBudgetMs = useRef(0);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxSessionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttempts = useRef(0);
  const pendingTranscriptFlush = useRef<LiveTranscriptLine[]>([]);
  const turnBuffer = useRef<{ user: string; assistant: string }>({ user: "", assistant: "" });
  const deliberateClose = useRef(false);
  const levelAnimation = useRef<number | null>(null);
  const connectRef = useRef<((resuming: boolean) => Promise<void>) | null>(null);
  const resumptionHandle = useRef<string | null>(null);
  const reconnectSoon = useCallback(() => { setStatus("reconnecting"); void connectRef.current?.(true); }, []);

  const flushTranscript = useCallback(() => {
    const turns = pendingTranscriptFlush.current.filter(t => t.final).map(t => ({ role: t.role, text: t.text }));
    pendingTranscriptFlush.current = [];
    if (!turns.length || !conversationId.current) return;
    void saveLiveTranscriptAction({ roleId, projectId, conversationId: conversationId.current, memoryToken: memoryToken.current, turns }).then(result => {
      if (result && "memoryToken" in result && result.memoryToken) memoryToken.current = result.memoryToken;
    });
  }, [roleId, projectId]);

  const resetIdleTimer = useCallback((idleDisconnectSeconds: number, onIdle: () => void) => {
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(onIdle, idleDisconnectSeconds * 1000);
  }, []);

  const stopPlayback = useCallback(() => {
    for (const src of activeSources.current) { try { src.stop(); } catch { /* already stopped */ } }
    activeSources.current = [];
    if (audioCtx.current) playheadTime.current = audioCtx.current.currentTime;
    setSpeaking(false);
  }, []);

  const playAudioChunk = useCallback((base64: string) => {
    const ctx = audioCtx.current;
    if (!ctx) return;
    const bytes = base64ToBytes(base64);
    const sampleCount = bytes.length / 2;
    const pcm16 = new Int16Array(bytes.buffer, bytes.byteOffset, sampleCount);
    const buffer = ctx.createBuffer(1, sampleCount, 24000);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) channel[i] = pcm16[i] / (pcm16[i] < 0 ? 0x8000 : 0x7fff);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime, playheadTime.current);
    source.start(startAt);
    playheadTime.current = startAt + buffer.duration;
    activeSources.current.push(source);
    source.onended = () => { activeSources.current = activeSources.current.filter(s => s !== source); if (!activeSources.current.length) setSpeaking(false); };
    setSpeaking(true);
  }, []);

  const teardownAudio = useCallback(() => {
    if (levelAnimation.current !== null) { cancelAnimationFrame(levelAnimation.current); levelAnimation.current = null; }
    workletNode.current?.disconnect(); workletNode.current = null;
    analyser.current = null;
    micStream.current?.getTracks().forEach(t => t.stop()); micStream.current = null;
    void audioCtx.current?.close().catch(() => undefined);
    audioCtx.current = null;
    playheadTime.current = 0;
    activeSources.current = [];
  }, []);

  const disconnect = useCallback((finalStatus: LiveStatus = "ended") => {
    deliberateClose.current = true;
    if (idleTimer.current) clearTimeout(idleTimer.current);
    if (maxSessionTimer.current) clearTimeout(maxSessionTimer.current);
    // A conversation can end mid-utterance (owner walks away, Esc, tab
    // close) before a turnComplete ever arrives — without this, whatever
    // was said in that last unfinished turn is silently dropped from
    // durable memory instead of just from the live transcript view.
    const { user, assistant } = turnBuffer.current;
    const finalized: LiveTranscriptLine[] = [];
    if (user.trim()) finalized.push({ role: "user", text: user, final: true });
    if (assistant.trim()) finalized.push({ role: "assistant", text: assistant, final: true });
    if (finalized.length) { pendingTranscriptFlush.current.push(...finalized); turnBuffer.current = { user: "", assistant: "" }; }
    flushTranscript();
    if (sessionStartedAt.current) {
      void endLiveSessionAction({ roleId, projectId, conversationId: conversationId.current, durationMs: Date.now() - sessionStartedAt.current });
      sessionStartedAt.current = 0;
    }
    try { ws.current?.close(); } catch { /* already closed */ }
    ws.current = null;
    teardownAudio();
    setSpeaking(false);
    setStatus(finalStatus);
  }, [flushTranscript, projectId, roleId, teardownAudio]);

  const handleServerMessage = useCallback((raw: unknown, session: { roleId: string; projectId: string | null }) => {
    const msg = raw as {
      setupComplete?: unknown;
      serverContent?: { modelTurn?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string }; text?: string }> }; interrupted?: boolean; turnComplete?: boolean; inputTranscription?: { text?: string }; outputTranscription?: { text?: string } };
      toolCall?: { functionCalls?: Array<{ id: string; name: string; args?: Record<string, unknown> }> };
      goAway?: { timeLeft?: string };
      sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
    };
    // Each reconnect mints a brand-new ephemeral token/session; without
    // replaying this handle in the next setup message the live model would
    // lose all memory of the conversation so far, even though our own
    // transcript/memory persistence survives independently (verified for
    // real: a second session on a fresh token resumed and correctly recalled
    // a fact from the first — see docs/ai-office/gemini-live-conversation.md).
    if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
      resumptionHandle.current = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.serverContent?.interrupted) stopPlayback();
    const parts = msg.serverContent?.modelTurn?.parts ?? [];
    for (const part of parts) if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/")) playAudioChunk(part.inlineData.data);
    // Transcription deltas arrive as small incremental fragments per turn;
    // buffered per role and only finalized as one line on turnComplete, so
    // display + persistence never depend on whether a given delta happens
    // to be cumulative or incremental (unverified against a live
    // connection — see docs/ai-office/gemini-live-conversation.md).
    if (msg.serverContent?.inputTranscription?.text) {
      turnBuffer.current.user += msg.serverContent.inputTranscription.text;
      setTranscript(t => [...t.slice(-39).filter(l => l.final || l.role !== "user"), { role: "user", text: turnBuffer.current.user, final: false }]);
    }
    if (msg.serverContent?.outputTranscription?.text) {
      turnBuffer.current.assistant += msg.serverContent.outputTranscription.text;
      setTranscript(t => [...t.slice(-39).filter(l => l.final || l.role !== "assistant"), { role: "assistant", text: turnBuffer.current.assistant, final: false }]);
    }
    if (msg.serverContent?.turnComplete) {
      const finalized: LiveTranscriptLine[] = [];
      if (turnBuffer.current.user.trim()) finalized.push({ role: "user", text: turnBuffer.current.user, final: true });
      if (turnBuffer.current.assistant.trim()) finalized.push({ role: "assistant", text: turnBuffer.current.assistant, final: true });
      turnBuffer.current = { user: "", assistant: "" };
      if (finalized.length) {
        setTranscript(t => [...t.filter(l => l.final), ...finalized].slice(-40));
        pendingTranscriptFlush.current.push(...finalized);
        flushTranscript();
      }
    }
    if (msg.toolCall?.functionCalls?.length) {
      for (const call of msg.toolCall.functionCalls) {
        if (call.name !== PROPOSE_TOOL_NAME) continue;
        const args = call.args ?? {};
        void proposeFromLiveConversationAction({
          roleId: session.roleId,
          projectId: session.projectId,
          conversationId: conversationId.current,
          memoryToken: memoryToken.current,
          title: typeof args.title === "string" ? args.title : "Untitled project",
          idea: typeof args.idea === "string" ? args.idea : "",
        }).then(result => {
          if ("memoryToken" in result && result.memoryToken) memoryToken.current = result.memoryToken;
          if ("error" in result) { setError(result.error); return; }
          onProposalRef.current?.({
            message: result.label, intent: "CREATE_PROJECT", conversationId: result.conversationId, revision: "live",
            source: "state", pending: { token: result.token, label: result.label, action: result.action },
          });
          try { ws.current?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { result: "proposal_raised_pending_owner_confirmation" } }] } })); } catch { /* socket closed */ }
        });
      }
    }
    if (msg.goAway) reconnectSoon();
  }, [flushTranscript, playAudioChunk, stopPlayback, reconnectSoon]);

  const connect = useCallback(async () => {
    deliberateClose.current = false;
    reconnectAttempts.current = 0;
    resumptionHandle.current = null;
    setError(""); setTranscript([]); setStatus("connecting");
    await connectRef.current?.(false);
  }, []);

  useEffect(() => {
    connectRef.current = async (resuming: boolean) => {
      const minted = await mintLiveSessionAction({ roleId, projectId, conversationId: conversationId.current, memoryToken: memoryToken.current });
      if (!("available" in minted) || !minted.available) {
        setStatus("error");
        setError("error" in minted ? minted.error : "Live Voice is unavailable right now.");
        return;
      }
      conversationId.current = minted.conversationId;
      if (minted.memoryToken) memoryToken.current = minted.memoryToken;
      if (!sessionStartedAt.current) { sessionStartedAt.current = Date.now(); sessionBudgetMs.current = minted.maxSessionSeconds * 1000; }

      let socket: WebSocket;
      try {
        socket = new WebSocket(`wss://${LIVE_WS_HOST}${LIVE_WS_PATH}?access_token=${encodeURIComponent(minted.token)}`);
      } catch {
        setStatus("error"); setError("Could not open a Live Voice connection in this browser.");
        return;
      }
      ws.current = socket;

      socket.onopen = () => {
        try {
          socket.send(JSON.stringify({
            setup: {
              model: `models/${minted.model}`,
              ...(resumptionHandle.current ? { sessionResumption: { handle: resumptionHandle.current } } : {}),
            },
          }));
        } catch { /* ignore */ }
      };
      socket.onmessage = async (event) => {
        try {
          const text = typeof event.data === "string" ? event.data : await (event.data as Blob).text();
          handleServerMessage(JSON.parse(text), { roleId, projectId });
        } catch { /* malformed/unknown frame — ignore, never crash the session */ }
      };
      socket.onerror = () => { /* onclose follows; reconnect decided there */ };
      socket.onclose = () => {
        if (deliberateClose.current) return;
        if (reconnectAttempts.current < MAX_RECONNECT_ATTEMPTS) {
          reconnectAttempts.current += 1;
          setStatus("reconnecting");
          setTimeout(() => { void connectRef.current?.(true); }, Math.min(1000 * 2 ** reconnectAttempts.current, 8000));
        } else {
          setStatus("error"); setError("Live Voice lost connection repeatedly. Falling back to text.");
        }
      };

      if (!resuming || !audioCtx.current) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
          micStream.current = stream;
          const ctx = new AudioContext();
          audioCtx.current = ctx;
          // connect() awaits a server round-trip before reaching here, so the
          // original click's user-activation window may already have closed —
          // resume() is a no-op if the context started running on its own.
          if (ctx.state === "suspended") await ctx.resume();
          await ctx.audioWorklet.addModule("/ai-office/pcm-worklet.js");
          const source = ctx.createMediaStreamSource(stream);
          const an = ctx.createAnalyser(); an.fftSize = 256; analyser.current = an;
          const node = new AudioWorkletNode(ctx, "pcm-downsampler");
          workletNode.current = node;
          node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
            resetIdleTimer(minted.idleDisconnectSeconds, () => disconnect("ended"));
            if (mutedRef.current) return;
            try { socket.send(JSON.stringify({ realtimeInput: { audio: { data: bytesToBase64(e.data), mimeType: "audio/pcm;rate=16000" } } })); } catch { /* socket closing */ }
          };
          source.connect(an); an.connect(node);
          const pollLevel = () => {
            if (!analyser.current) return;
            const data = new Uint8Array(analyser.current.frequencyBinCount);
            analyser.current.getByteTimeDomainData(data);
            let sum = 0; for (const v of data) sum += Math.abs(v - 128);
            setLevel(Math.min(1, sum / data.length / 40));
            levelAnimation.current = requestAnimationFrame(pollLevel);
          };
          pollLevel();
        } catch {
          setStatus("error"); setError("Microphone permission denied or unavailable. You can still type.");
          return;
        }
      }

      resetIdleTimer(minted.idleDisconnectSeconds, () => disconnect("ended"));
      if (maxSessionTimer.current) clearTimeout(maxSessionTimer.current);
      // Enforced against the ORIGINAL session start, not this (possibly
      // reconnected) mint's fresh newSessionExpireTime — a dropped
      // connection that keeps reconnecting must not extend the owner's
      // bounded session duration past what was first granted.
      const remainingMs = Math.max(0, sessionBudgetMs.current - (Date.now() - sessionStartedAt.current));
      maxSessionTimer.current = setTimeout(() => disconnect("ended"), remainingMs);
      setStatus("active");
    };
  }, [disconnect, handleServerMessage, projectId, resetIdleTimer, roleId]);

  const toggleMute = useCallback(() => setMuted(m => !m), []);

  useEffect(() => () => { deliberateClose.current = true; if (status !== "idle") disconnect("ended"); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return { status, error, speaking, muted, level, transcript, connect, disconnect: () => disconnect("ended"), toggleMute };
}
