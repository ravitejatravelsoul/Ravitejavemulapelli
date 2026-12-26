"use client";
import { useEffect, useRef, useState } from "react";
import type { useOfficeSpeech } from "../headquarters/use-office-speech";
import { useConversationCore, ASSIGN_PROJECT_PLACEHOLDER } from "./conversation-core";
import styles from "./immersive-conversation.module.css";
import conversationStyles from "./conversation.module.css";

/**
 * Face-to-face conversation HUD (brief §2–§5): pressing E on a nearby agent
 * mounts this directly, in place of the dashboard popup — no extra Start
 * button. It owns the ONE useConversationCore()/useGeminiLive() instance for
 * this agent; toggling the transcript drawer only shows/hides JSX here, it
 * never remounts that hook, so the Live session is never recreated.
 */
export function ImmersiveConversationHud({ roleId, projectId, agentName, speech, onProject, close }: {
  roleId: string;
  projectId: string | null;
  agentName: string;
  speech: ReturnType<typeof useOfficeSpeech>;
  onProject?: (id: string) => void;
  close: () => void;
}) {
  const core = useConversationCore({ roleId, projectId, speech, onProject });
  const { live, mic, liveAvailable, handsFree, setHandsFree, turns, reply, created, error, busy, text, setText, textareaRef, send, reset, confirmPending, pendingAction, isOrchestrator } = core;
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const autoStarted = useRef(false);
  const { focus } = speech;

  useEffect(() => { focus(roleId); return () => focus(null); }, [roleId, focus]);

  // Immediate start — the whole point of pressing E (brief §2: "no popup...
  // no further Start button"). Runs once availability resolves either way.
  useEffect(() => {
    if (autoStarted.current || liveAvailable === null) return;
    autoStarted.current = true;
    if (liveAvailable) void live.connect();
    else setHandsFree(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveAvailable]);

  // Reuse the existing ambient-narrator "speaking" ref so the already-built
  // character animation (headquarters-scene.tsx's LiveActor) reacts to the
  // REAL Gemini Live speaking state, not just the browser TTS narrator.
  useEffect(() => {
    const isSpeaking = live.status === "active" && live.speaking;
    speech.setLiveSpeaker(isSpeaking ? roleId : null);
    return () => speech.setLiveSpeaker(null);
  }, [live.status, live.speaking, roleId, speech]);

  // Small, unobtrusive notification when a proposal is raised (brief §7) —
  // never auto-opens the drawer; the owner reviews it with T or this button.
  // Adjusted during render (React's documented pattern for reacting to a
  // value change without an effect) rather than in a useEffect, since the
  // proposal token already IS the external state being watched.
  const [seenProposalToken, setSeenProposalToken] = useState<string | undefined>(undefined);
  const proposalToken = reply?.pending?.token;
  if (proposalToken && proposalToken !== seenProposalToken) {
    setSeenProposalToken(proposalToken);
    if (!transcriptOpen) setNotice("New project proposal ready — press T to review.");
  }
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(null), 12000); return () => clearTimeout(t); }, [notice]);

  useEffect(() => {
    const typing = (t: EventTarget | null) => t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;
    const down = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      if (e.code === "KeyT" && !e.repeat) { e.preventDefault(); setTranscriptOpen(o => { if (!o) setNotice(null); return !o; }); }
      else if (e.code === "KeyM" && !e.repeat) {
        e.preventDefault();
        if (liveAvailable) live.toggleMute();
        else if (handsFree) { setHandsFree(false); mic.cancel(); } else { setHandsFree(true); if (!busy && mic.status === "idle" && speech.view.status !== "speaking") mic.start(); }
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [liveAvailable, live, handsFree, setHandsFree, mic, busy, speech.view.status]);

  const lastLine = live.transcript.at(-1);
  const thinking = live.status === "active" && !live.speaking && !!lastLine && lastLine.role === "user" && lastLine.final;
  const statusLabel = liveAvailable
    ? live.status === "connecting" ? "Connecting…"
      : live.status === "reconnecting" ? "Reconnecting…"
      : live.status === "error" ? "Live voice unavailable"
      : live.status === "active" ? (live.muted ? "Muted" : live.speaking ? "Speaking" : thinking ? "Thinking…" : "Listening")
      : "Starting…"
    : mic.status === "listening" ? "Listening"
      : mic.status === "transcribing" ? "Thinking…"
      : busy ? "Thinking…"
      : speech.view.status === "speaking" ? "Speaking"
      : handsFree ? "Listening will resume…" : "Ready";

  const endConversation = () => { live.disconnect(); setHandsFree(false); mic.cancel(); close(); };

  return (
    <div className={styles.hud} data-testid="immersive-conversation-hud" data-role={roleId} data-status={statusLabel}>
      <div className={styles.bar}>
        <span className={styles.name}>{agentName}</span>
        <span className={styles.status} role="status" data-testid="immersive-status">{statusLabel}</span>
        {liveAvailable === true && live.status === "active" && (
          <div className={conversationStyles.levelTrack} aria-hidden="true"><div className={conversationStyles.levelBar} style={{ width: `${Math.round(live.level * 100)}%` }} /></div>
        )}
        <button data-testid="immersive-mute" aria-pressed={liveAvailable ? live.muted : !handsFree} onClick={() => {
          if (liveAvailable) live.toggleMute();
          else if (handsFree) { setHandsFree(false); mic.cancel(); } else { setHandsFree(true); if (!busy && mic.status === "idle" && speech.view.status !== "speaking") mic.start(); }
        }}>{(liveAvailable ? live.muted : !handsFree) ? "Unmute" : "Mute"}</button>
        <button data-testid="immersive-transcript-toggle" aria-pressed={transcriptOpen} onClick={() => setTranscriptOpen(o => { if (!o) setNotice(null); return !o; })}>{transcriptOpen ? "Hide Transcript" : "Transcript"}</button>
        <button data-testid="immersive-end" onClick={endConversation}>End</button>
      </div>
      <p className={styles.keys}><kbd>T</kbd> Transcript <kbd>M</kbd> Mute <kbd>Esc</kbd> End</p>
      {live.error && liveAvailable && <p role="alert" className={styles.alert}>{live.error}</p>}
      {notice && (
        <div className={styles.notice} role="status" data-testid="immersive-proposal-notice">
          <span>{notice}</span>
          <button onClick={() => { setNotice(null); setTranscriptOpen(true); }}>Review</button>
        </div>
      )}
      {transcriptOpen && (
        <div className={styles.drawer} data-testid="immersive-transcript">
          {liveAvailable === true ? (
            live.transcript.length > 0 ? (
              <div className={conversationStyles.turns}>
                {live.transcript.map((t, i) => <p key={i} style={{ opacity: t.final ? 1 : .65 }}><b>{t.role === "user" ? "You" : agentName}</b><br />{t.text}</p>)}
              </div>
            ) : <p className={styles.hint}>Just talk — {agentName} is listening.</p>
          ) : (
            <>
              {isOrchestrator && !reply && !turns.length && <p className={styles.hint}>Type or speak your idea — for example: “Create a new project to build a Task Tracker.”</p>}
              <div role="log" aria-live="polite" className={conversationStyles.turns}>{turns.map((t, i) => <p key={i}><b>{t.role === "Boss" ? "You" : agentName}</b><br />{t.text}</p>)}</div>
              {mic.heard && <p data-testid="recognized-transcript">Transcript: {mic.heard}</p>}
              <form onSubmit={e => { e.preventDefault(); send(text); }}>
                <label>Your question<textarea ref={textareaRef} value={text} maxLength={4000} onChange={e => setText(e.target.value)} placeholder={isOrchestrator ? ASSIGN_PROJECT_PLACEHOLDER : "Ask about this project, or create a new one…"} /></label>
                <button disabled={busy || !text.trim()}>Send</button>
              </form>
            </>
          )}
          {(error || mic.error) && <p role="alert">{error || mic.error}</p>}
          {reply && <small>{reply.source === "model" ? `${reply.provider} / ${reply.model}` : reply.source === "state" ? "Persisted Office state · no model" : "No qualified response"}</small>}
          {reply?.pending && (
            <div className={conversationStyles.confirm} data-testid="confirm-summary">
              <p>{pendingAction?.kind === "CREATE_PROJECT" ? "Review before starting this project:" : "Confirm this action:"}</p>
              <ul>{reply.pending.label.split(" · ").map((line, i) => <li key={i}>{line}</li>)}</ul>
              <button data-testid="confirm-action-button" disabled={busy} onClick={confirmPending}>Confirm action</button>
              <button data-testid="cancel-action-button" onClick={reset}>Cancel</button>
            </div>
          )}
          {created && (
            <div className={conversationStyles.created} data-testid="project-created-card">
              <p><b>{created.title}</b></p>
              <p>Project accepted. {created.mode === "remote" ? "Dispatching the remote workforce…" : "Starting."}</p>
              <a data-testid="view-project-link" href={`/office/projects/${created.projectId}`}>View Project</a>
            </div>
          )}
          <button onClick={reset} disabled={busy}>Clear conversation</button>
        </div>
      )}
    </div>
  );
}
