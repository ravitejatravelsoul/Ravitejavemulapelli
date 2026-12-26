import "server-only";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ConversationMessage, ConversationAction } from "./types.ts";

export interface ConversationScope { ownerId: string; sessionId: string; projectId: string | null; roleId: string }
export interface ConversationRow extends ConversationScope { id: string; messages: string; pending: string | null; updatedAt: number }
const MAX_AGE = 24 * 60 * 60 * 1000;
export function conversation(db: DatabaseSync, scope: ConversationScope, id?: string): ConversationRow {
  db.prepare("DELETE FROM office_conversations WHERE updatedAt < ?").run(Date.now() - MAX_AGE);
  if (id) {
    const row = db.prepare("SELECT * FROM office_conversations WHERE id=?").get(id) as unknown as ConversationRow | undefined;
    // sessionId is intentionally NOT part of this check (see the lookup
    // below) — requiring it would make every conversation disappear on
    // logout/login, which the owner explicitly needs to survive.
    if (!row || row.ownerId !== scope.ownerId || row.projectId !== scope.projectId || row.roleId !== scope.roleId) throw new Error("Conversation unavailable for this context.");
    return row;
  }
  // Resume the most recently active conversation for this owner/agent/project
  // instead of always starting a blank one. Without this, every fresh popup
  // open, panel remount, voice session, page refresh or re-login started a
  // brand-new row with empty history — the real cause of agents "not
  // reliably remembering previous discussions". sessionId is deliberately
  // excluded from this lookup for the same reason as above; ownerId+roleId+
  // projectId already fully scopes it (single-owner system) and keeps
  // separate projects/agents properly isolated from each other.
  const existing = db.prepare(
    "SELECT * FROM office_conversations WHERE ownerId=? AND roleId=? AND projectId IS ? ORDER BY updatedAt DESC LIMIT 1",
  ).get(scope.ownerId, scope.roleId, scope.projectId) as unknown as ConversationRow | undefined;
  if (existing) return existing;
  const row = { ...scope, id: randomUUID(), messages: "[]", pending: null, updatedAt: Date.now() };
  db.prepare("INSERT INTO office_conversations (id,ownerId,sessionId,projectId,roleId,messages,updatedAt) VALUES (?,?,?,?,?,?,?)").run(row.id,row.ownerId,row.sessionId,row.projectId,row.roleId,row.messages,row.updatedAt);
  // Bound retained conversations as well as per-conversation history.
  db.prepare("DELETE FROM office_conversations WHERE ownerId=? AND id NOT IN (SELECT id FROM office_conversations WHERE ownerId=? ORDER BY updatedAt DESC LIMIT 30)").run(scope.ownerId,scope.ownerId);
  return row;
}
export function boundedHistory(messages: ConversationMessage[]): ConversationMessage[] {
  const result: ConversationMessage[] = []; let chars = 0;
  for (const m of messages.slice(-12).reverse()) {
    const text = m.text.slice(0, 3000);
    if (chars + text.length > 10000) break;
    result.unshift({ role: m.role, text }); chars += text.length;
  }
  return result;
}
/** Compact "Owner: … / You: …" rendering of the bounded recent history, for
 * injection into the Gemini Live system instruction (live/system-instruction.ts).
 * Deliberately short (last few turns only, hard-capped) — never the full
 * conversation — per the brief's "do not send entire conversation histories
 * to Gemini" constraint. */
export function recentHistorySummary(messages: ConversationMessage[], maxChars = 2500): string {
  const recent = boundedHistory(messages).slice(-6);
  if (!recent.length) return "";
  let text = recent.map(m => `${m.role === "user" ? "Owner" : "You"}: ${m.text.slice(0, 400)}`).join("\n");
  if (text.length > maxChars) text = text.slice(text.length - maxChars);
  return text;
}
export function saveTurn(db: DatabaseSync, row: ConversationRow, text: string, answer: string) {
  const messages = boundedHistory([...JSON.parse(row.messages), { role: "user", text }, { role: "assistant", text: answer }]);
  db.prepare("UPDATE office_conversations SET messages=?, updatedAt=? WHERE id=?").run(JSON.stringify(messages),Date.now(),row.id);
}
/** Gemini Live's transcript doesn't arrive as strict user/assistant pairs
 * (a barge-in can produce two assistant fragments in a row), so this
 * appends an arbitrary ordered sequence instead of forcing saveTurn()'s
 * one-pair-at-a-time shape — same bounded-history contract either way. */
export function saveMessages(db: DatabaseSync, row: ConversationRow, turns: ConversationMessage[]) {
  const messages = boundedHistory([...JSON.parse(row.messages), ...turns]);
  db.prepare("UPDATE office_conversations SET messages=?, updatedAt=? WHERE id=?").run(JSON.stringify(messages),Date.now(),row.id);
}
export function propose(db: DatabaseSync, row: ConversationRow, action: ConversationAction) {
  const pending = { token: randomUUID(), action, expires: Date.now()+5*60*1000 };
  db.prepare("UPDATE office_conversations SET pending=? WHERE id=?").run(JSON.stringify(pending),row.id);
  return pending;
}
/** Atomic single-use claim: forged or replayed confirmations cannot create projects. */
export function consume(db: DatabaseSync, row: ConversationRow, token: string): ConversationAction | null {
  const pending = row.pending ? JSON.parse(row.pending) : null;
  if (!pending || pending.token !== token || pending.expires < Date.now()) return null;
  const result = db.prepare("UPDATE office_conversations SET pending=NULL WHERE id=? AND pending=?").run(row.id,row.pending);
  return result.changes === 1 ? pending.action : null;
}
