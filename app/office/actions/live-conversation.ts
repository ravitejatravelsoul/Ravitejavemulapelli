"use server";
import { z } from "zod";
import { context } from "./conversation";
import { getGeminiLiveConfig } from "@/lib/ai-office/conversation/live/gemini-live-config";
import { getLiveVoiceProfile } from "@/lib/ai-office/conversation/live/voices";
import { mintGeminiLiveToken } from "@/lib/ai-office/conversation/live/gemini-live-token";
import { buildLiveSystemInstruction, PROPOSE_WORK_TOOL_DECLARATION, PROPOSE_WORK_TOOL_NAME } from "@/lib/ai-office/conversation/live/system-instruction";
import { getRoleSpecialization } from "@/lib/ai-office/agents/role-specializations";
import { getAgentRole } from "@/lib/ai-office/domain/agent-roles";
import { getProject } from "@/lib/ai-office/domain/projects";
import { contextualEvidence, buildCreateProjectSummary } from "@/lib/ai-office/conversation/orchestrator";
import { conversation, propose, saveMessages, recentHistorySummary } from "@/lib/ai-office/conversation/memory";
import { sealMemory, restoreMemory } from "@/lib/ai-office/conversation/remote-memory";
import { recordEvent } from "@/lib/ai-office/domain/events";
import { safeWorldText } from "@/lib/ai-office/headquarters/world-state";
import type { ConversationAction } from "@/lib/ai-office/conversation/types";

const baseSchema = z.object({ roleId: z.string().max(80), projectId: z.string().uuid().nullable(), conversationId: z.string().uuid().optional(), memoryToken: z.string().max(40000).optional() });

function roleName(roleId: string, dbName?: string): string {
  return dbName ?? (roleId === "office-engineer" ? "Office Engineer" : roleId.replaceAll("-", " "));
}

/** Read-only probe the panel calls once on mount to decide whether to offer
 * Live Voice at all. Never reveals *why* in detail beyond the fixed reason
 * string from getGeminiLiveConfig() (no key values, ever). */
export async function liveAvailabilityAction(): Promise<{ available: boolean; reason?: string }> {
  const config = getGeminiLiveConfig();
  return config.configured ? { available: true } : { available: false, reason: config.reason };
}

export interface MintedLiveSession {
  available: true;
  token: string;
  model: string;
  voiceName: string;
  conversationId: string;
  memoryToken?: string;
  expiresAt: number;
  sessionExpiresAt: number;
  maxSessionSeconds: number;
  idleDisconnectSeconds: number;
}

export async function mintLiveSessionAction(raw: unknown): Promise<MintedLiveSession | { available: false; error: string }> {
  const parsed = baseSchema.safeParse(raw);
  if (!parsed.success) return { available: false, error: "Invalid Live session request." };
  try {
    const ctx = await context(parsed.data.roleId, parsed.data.projectId);
    const config = getGeminiLiveConfig();
    if (!config.configured || !config.apiKey || !config.model) return { available: false, error: config.reason ?? "Live Voice is not configured." };
    if (ctx.mode === "remote" && parsed.data.conversationId) {
      if (!parsed.data.memoryToken) return { available: false, error: "Start a new conversation." };
      await restoreMemory(ctx.db, ctx.scope, parsed.data.conversationId, parsed.data.memoryToken);
    }
    const row = conversation(ctx.db, ctx.scope, parsed.data.conversationId);
    const role = getAgentRole(ctx.db, parsed.data.roleId);
    const project = parsed.data.projectId ? getProject(ctx.db, parsed.data.projectId) : null;
    const evidence = await contextualEvidence(ctx.db, ctx.scope);
    const voice = getLiveVoiceProfile(parsed.data.roleId);
    const systemInstruction = buildLiveSystemInstruction({
      roleId: parsed.data.roleId,
      roleName: roleName(parsed.data.roleId, role?.name),
      specialization: getRoleSpecialization(parsed.data.roleId),
      projectTitle: project?.title ?? null,
      evidenceSummary: safeWorldText(JSON.stringify(evidence), 3500),
      recentHistory: safeWorldText(recentHistorySummary(JSON.parse(row.messages)), 2500),
    });
    const minted = await mintGeminiLiveToken({
      apiKey: config.apiKey,
      model: config.model,
      systemInstruction,
      voiceName: voice.voiceName,
      maxSessionSeconds: config.maxSessionSeconds,
      tools: [PROPOSE_WORK_TOOL_DECLARATION],
    });
    recordEvent(ctx.db, { projectId: parsed.data.projectId, type: "conversation.live_session_start", actor: parsed.data.roleId, payload: { provider: "gemini-live", model: config.model, voice: voice.voiceName } });
    const memoryToken = ctx.mode === "remote" ? await sealMemory(ctx.db, ctx.scope, row.id) : undefined;
    return {
      available: true,
      token: minted.token,
      model: config.model,
      voiceName: voice.voiceName,
      conversationId: row.id,
      memoryToken,
      expiresAt: minted.expiresAt,
      sessionExpiresAt: minted.sessionExpiresAt,
      maxSessionSeconds: config.maxSessionSeconds,
      idleDisconnectSeconds: config.idleDisconnectSeconds,
    };
  } catch (error) {
    return { available: false, error: error instanceof Error ? error.message : "Live Voice is temporarily unavailable." };
  }
}

const proposeSchema = baseSchema.extend({ conversationId: z.string().uuid(), title: z.string().trim().min(1).max(80), idea: z.string().trim().min(10).max(600) });

/** Bridges the Live session's propose_project_from_discussion tool call into
 * the SAME propose()/confirm pending-action mechanism the typed CREATE_PROJECT
 * flow already uses (lib/ai-office/conversation/orchestrator.ts) — voice can
 * raise a proposal, never dispatch one; only an explicit owner click (the
 * existing confirm-action-button UI) can. */
export async function proposeFromLiveConversationAction(raw: unknown): Promise<{ error: string } | { token: string; label: string; action: ConversationAction; conversationId: string; memoryToken?: string }> {
  const parsed = proposeSchema.safeParse(raw);
  if (!parsed.success) return { error: "Invalid proposal." };
  try {
    const ctx = await context(parsed.data.roleId, parsed.data.projectId);
    if (ctx.mode === "remote") {
      if (!parsed.data.memoryToken) return { error: "Confirmation unavailable." };
      await restoreMemory(ctx.db, ctx.scope, parsed.data.conversationId, parsed.data.memoryToken);
    }
    const row = conversation(ctx.db, ctx.scope, parsed.data.conversationId);
    const title = safeWorldText(parsed.data.title, 80);
    const idea = safeWorldText(parsed.data.idea, 600);
    const action: ConversationAction = { kind: "CREATE_PROJECT", title, idea, mode: ctx.mode };
    const p = propose(ctx.db, row, action);
    const label = `${buildCreateProjectSummary(ctx.db, idea, ctx.mode)} · Raised from a live voice conversation with ${roleName(parsed.data.roleId)} — confirm below to actually start it.`;
    recordEvent(ctx.db, { projectId: parsed.data.projectId, type: "conversation.live_tool_call", actor: parsed.data.roleId, payload: { tool: PROPOSE_WORK_TOOL_NAME, title } });
    const memoryToken = ctx.mode === "remote" ? await sealMemory(ctx.db, ctx.scope, row.id) : undefined;
    return { token: p.token, label, action, conversationId: row.id, memoryToken };
  } catch {
    return { error: "This proposal could not be raised. Ask again in the conversation." };
  }
}

const transcriptSchema = baseSchema.extend({
  conversationId: z.string().uuid(),
  turns: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(4000) })).max(60),
});

export async function saveLiveTranscriptAction(raw: unknown): Promise<{ ok: true; memoryToken?: string } | { error: string }> {
  const parsed = transcriptSchema.safeParse(raw);
  if (!parsed.success) return { error: "Invalid transcript." };
  if (!parsed.data.turns.length) return { ok: true };
  try {
    const ctx = await context(parsed.data.roleId, parsed.data.projectId);
    if (ctx.mode === "remote") {
      if (!parsed.data.memoryToken) return { error: "Start a new conversation." };
      await restoreMemory(ctx.db, ctx.scope, parsed.data.conversationId, parsed.data.memoryToken);
    }
    const row = conversation(ctx.db, ctx.scope, parsed.data.conversationId);
    saveMessages(ctx.db, row, parsed.data.turns.map(t => ({ role: t.role, text: safeWorldText(t.text, 4000) })));
    const memoryToken = ctx.mode === "remote" ? await sealMemory(ctx.db, ctx.scope, row.id) : undefined;
    return { ok: true, memoryToken };
  } catch {
    return { error: "Transcript could not be saved." };
  }
}

const endSchema = baseSchema.extend({ durationMs: z.number().min(0).max(2 * 60 * 60 * 1000) });

/** Live Voice usage is accounted for separately from development/task-execution
 * usage (brief §6) — a distinct event type, never folded into model_request/
 * model_error (those represent task-execution and text-conversation model calls). */
export async function endLiveSessionAction(raw: unknown): Promise<{ ok: true } | { error: string }> {
  const parsed = endSchema.safeParse(raw);
  if (!parsed.success) return { error: "Invalid request." };
  try {
    const ctx = await context(parsed.data.roleId, parsed.data.projectId);
    recordEvent(ctx.db, { projectId: parsed.data.projectId, type: "conversation.live_session_end", actor: parsed.data.roleId, payload: { provider: "gemini-live", durationMs: parsed.data.durationMs } });
    return { ok: true };
  } catch {
    return { error: "Could not record session end." };
  }
}
