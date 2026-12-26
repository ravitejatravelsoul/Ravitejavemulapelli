"use client";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { sendConversationAction, clearConversationAction, confirmConversationAction, conversationHistoryAction } from "@/app/office/actions/conversation";
import { liveAvailabilityAction } from "@/app/office/actions/live-conversation";
import type { ConversationReply } from "@/lib/ai-office/conversation/types";
import type { useOfficeSpeech } from "../headquarters/use-office-speech";
import { usePushToTalk } from "./use-push-to-talk";
import { useGeminiLive } from "./use-gemini-live";

export const ASSIGN_PROJECT_DRAFT = "Create a new project to build ";
export const ASSIGN_PROJECT_PLACEHOLDER =
  'Describe what to build, e.g. "Create a new project to build a Task Tracker with add, complete, delete and localStorage persistence."';

/**
 * All the conversation state/logic shared by the dashboard ConversationPanel
 * (conversation-panel.tsx — unchanged behavior, terminals/office-engineer/
 * agent-in-dashboard) and the immersive face-to-face HUD
 * (immersive-conversation-hud.tsx — press E, no popup). Extracted verbatim
 * from what was previously inline in ConversationPanel so both surfaces
 * share exactly one useGeminiLive() instance per mount — never two
 * WebSockets/mic streams for the same conversation.
 */
export function useConversationCore({ roleId, projectId, speech, onProject, onNavigate }: {
  roleId: string;
  projectId: string | null;
  speech: ReturnType<typeof useOfficeSpeech>;
  onProject?: (id: string) => void;
  onNavigate?: (role: string) => void;
}) {
  const [text, setText] = useState("");
  const [turns, setTurns] = useState<Array<{ role: string; text: string }>>([]);
  const [reply, setReply] = useState<ConversationReply | null>(null);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ projectId: string; title: string; mode: "local" | "remote"; routingMode?: "STANDARD" | "FREE_MULTI_MODEL" } | null>(null);
  const [busy, startTransition] = useTransition();
  const id = useRef<string | undefined>(undefined);
  const memory = useRef<string | undefined>(undefined);
  const epoch = useRef(0);
  const inFlight = useRef(false);
  const everActed = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [handsFree, setHandsFree] = useState(false);
  const [liveAvailable, setLiveAvailable] = useState<boolean | null>(null);
  const [showTextFallback, setShowTextFallback] = useState(false);

  useEffect(() => {
    let cancelled = false;
    liveAvailabilityAction().then(r => { if (!cancelled) setLiveAvailable(r.available); }).catch(() => { if (!cancelled) setLiveAvailable(false); });
    return () => { cancelled = true; };
  }, []);

  // Hydrate whatever durable history already exists (memory.ts's
  // conversation() now resumes the owner's most recent conversation with
  // this agent/project instead of starting blank) — otherwise the fix is
  // invisible: the backend would remember, but a freshly reopened panel/HUD
  // would still render an empty transcript. Guarded by everActed so a slow
  // response can never clobber turns the owner already produced this mount.
  useEffect(() => {
    let cancelled = false;
    conversationHistoryAction({ roleId, projectId }).then(result => {
      if (cancelled || everActed.current || !result || "error" in result || !result.conversationId) return;
      id.current = result.conversationId;
      if (result.turns.length) setTurns(result.turns.map(t => ({ role: t.role === "user" ? "Boss" : roleId, text: t.text })));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [roleId, projectId]);

  const live = useGeminiLive({
    roleId, projectId,
    onProposal: useCallback((proposalReply: ConversationReply) => {
      setReply(proposalReply); setCreated(null);
      setTurns(t => [...t.slice(-11), { role: roleId, text: proposalReply.message }]);
    }, [roleId]),
  });

  const { speak, stop } = speech;
  useEffect(() => () => { epoch.current++; stop(); }, [stop]);

  const send = useCallback((message: string) => {
    if (inFlight.current || !message.trim()) return;
    everActed.current = true;
    inFlight.current = true; stop(); setError(""); setText(message);
    const generation = epoch.current;
    setTurns(t => [...t.slice(-11), { role: "Boss", text: message }]);
    startTransition(async () => {
      try {
        const result = await sendConversationAction({ text: message, roleId, projectId, conversationId: id.current, memoryToken: memory.current });
        if (generation !== epoch.current) return;
        if (result.error || !result.reply) { setError(result.error ?? "Conversation unavailable."); return; }
        const answer = result.reply;
        id.current = answer.conversationId; memory.current = answer.memoryToken;
        setReply(answer); setCreated(null); setText("");
        setTurns(t => [...t.slice(-11), { role: roleId, text: answer.message }]);
        speak({ role: roleId, text: answer.message, revision: answer.revision, priority: 2 });
      } catch { setError("Network error. Your Office state is safe; try again."); }
      finally { inFlight.current = false; }
    });
  }, [roleId, projectId, speak, stop]);

  const mic = usePushToTalk(send, stop, useCallback(() => setHandsFree(false), []));

  const reset = () => {
    everActed.current = true;
    live.disconnect(); setHandsFree(false); mic.cancel(); stop(); epoch.current++;
    const old = id.current; id.current = undefined;
    setTurns([]); setReply(null); setCreated(null); setError("");
    if (old) startTransition(async () => { await clearConversationAction({ roleId, projectId, conversationId: old }); });
  };

  useEffect(() => {
    if (!handsFree || mic.error) return;
    if (busy || mic.status !== "idle" || speech.view.status === "speaking") return;
    const timer = setTimeout(() => { mic.start(); }, 700);
    return () => clearTimeout(timer);
  }, [handsFree, busy, mic.status, mic.error, speech.view.status, mic.start]);

  const pendingAction = reply?.pending?.action;

  const confirmPending = () => {
    if (!reply?.pending) return;
    stop();
    const action = pendingAction;
    const token = reply.pending.token;
    startTransition(async () => {
      const result = await confirmConversationAction({ roleId, projectId, conversationId: id.current, token, memoryToken: memory.current });
      setReply(r => r ? { ...r, pending: undefined } : r);
      if (result.error) setError(result.error);
      else if (action?.kind === "CREATE_PROJECT" && "projectId" in result && result.projectId) {
        setCreated({ projectId: result.projectId, title: action.title, mode: action.mode, routingMode: result.routingMode });
        setTurns(t => [...t, { role: roleId, text: `"${action.title}" is starting. Refreshing authoritative Office state.` }]);
        onProject?.(result.projectId);
      } else {
        setTurns(t => [...t, { role: roleId, text: "Action completed. Refreshing authoritative Office state." }]);
        if ("projectId" in result && result.projectId) onProject?.(result.projectId);
      }
    });
  };

  const isOrchestrator = roleId === "orchestrator";

  return {
    text, setText, turns, reply, error, setError, created, setCreated, busy,
    textareaRef, handsFree, setHandsFree, liveAvailable, showTextFallback, setShowTextFallback,
    live, mic, send, reset, confirmPending, isOrchestrator, pendingAction, onNavigate,
  };
}
