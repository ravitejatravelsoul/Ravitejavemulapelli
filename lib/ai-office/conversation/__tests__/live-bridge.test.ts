import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../../db/test-helpers.ts";
import { getOwner } from "../../domain/users.ts";
import { createProjectWithIdea } from "../../domain/projects.ts";
import { buildCreateProjectSummary } from "../orchestrator.ts";
import { conversation, propose, consume, saveMessages, recentHistorySummary } from "../memory.ts";
import { buildLiveSystemInstruction } from "../live/system-instruction.ts";
import { getRoleSpecialization } from "../../agents/role-specializations.ts";
process.env.OFFICE_OWNER_EMAIL="live-bridge@example.test";
process.env.OFFICE_OWNER_PASSWORD_HASH="synthetic";

/**
 * Exercises the exact composition app/office/actions/live-conversation.ts's
 * proposeFromLiveConversationAction() and saveLiveTranscriptAction() use —
 * buildCreateProjectSummary() + propose()/consume() and saveMessages() —
 * without needing Next's request context, which the action file itself
 * requires and this lib-level suite deliberately does not pull in.
 */

function fixture() {
  const t = createTestDb();
  const ownerId = getOwner(t.db)!.id;
  const { project } = createProjectWithIdea(t.db, { ownerId, title: "Counter", rawIdeaText: "A local counter." });
  return { ...t, project, scope: { ownerId, sessionId: "live-session", projectId: project.id, roleId: "orchestrator" } };
}

test("a proposal raised from a live voice tool call uses the identical summary text the typed flow would show, and creates nothing until confirmed", () => {
  const t = fixture();
  try {
    const row = conversation(t.db, t.scope);
    const idea = "Build a Task Tracker with add, complete and delete.";
    const summary = buildCreateProjectSummary(t.db, idea, "local");
    assert.match(summary, /Goal: Build a Task Tracker/);
    assert.match(summary, /Policy: free models only/);
    const before = t.db.prepare("SELECT COUNT(*) n FROM projects").get()!.n;
    const p = propose(t.db, row, { kind: "CREATE_PROJECT", title: "Task Tracker", idea, mode: "local" });
    assert.equal(t.db.prepare("SELECT COUNT(*) n FROM projects").get()!.n, before);
    // consume() checks the pending column on the row object it's given, so —
    // exactly like the real confirmConversationAction, which re-reads the
    // row in a separate request from the one that called propose() — every
    // consume() call here must re-fetch, never reuse the pre-propose row.
    assert.equal(consume(t.db, conversation(t.db, t.scope, row.id), "forged-token"), null);
    const action = consume(t.db, conversation(t.db, t.scope, row.id), p.token);
    assert.equal(action?.kind, "CREATE_PROJECT");
    assert.equal(consume(t.db, conversation(t.db, t.scope, row.id), p.token), null, "single-use even for a voice-raised proposal");
  } finally { t.close(); }
});

test("a live session's non-alternating transcript (interruption can produce two assistant lines in a row) is still saved and bounded", () => {
  const t = fixture();
  try {
    const row = conversation(t.db, t.scope);
    saveMessages(t.db, row, [
      { role: "user", text: "What's the status?" },
      { role: "assistant", text: "Here's what I found so far—" },
      { role: "assistant", text: "Let me finish: two tasks remain." },
    ]);
    const saved = JSON.parse(conversation(t.db, t.scope, row.id).messages) as Array<{ role: string; text: string }>;
    assert.equal(saved.length, 3);
    assert.equal(saved[2].text, "Let me finish: two tasks remain.");
    saveMessages(t.db, row, Array.from({ length: 50 }, (_, i) => ({ role: i % 2 === 0 ? "user" as const : "assistant" as const, text: `turn ${i}` })));
    assert.ok(JSON.parse(conversation(t.db, t.scope, row.id).messages).length <= 12, "boundedHistory still caps a long live session the same as a long text one");
  } finally { t.close(); }
});

test("a reconnected or reopened live session resumes the SAME conversation row — mintLiveSessionAction's actual call shape (no explicit conversationId) must not start blank", () => {
  const t = fixture();
  try {
    const first = conversation(t.db, t.scope);
    saveMessages(t.db, first, [{ role: "user", text: "Remember the secret word: pineapple." }, { role: "assistant", text: "Got it — pineapple." }]);
    // Mirrors mintLiveSessionAction: the browser hook's conversationId ref is
    // undefined on every fresh mount/reconnect, so this call — with no id —
    // is exactly what a reopened popup or a brand-new browser tab sends.
    const resumed = conversation(t.db, t.scope);
    assert.equal(resumed.id, first.id);
    assert.match(JSON.parse(resumed.messages).map((m: { text: string }) => m.text).join(" "), /pineapple/);
    // A logout/login issues a new session cookie — a different sessionId — which must still resume the same row.
    const afterRelogin = conversation(t.db, { ...t.scope, sessionId: "a-brand-new-login" });
    assert.equal(afterRelogin.id, first.id);
  } finally { t.close(); }
});

test("the Live system instruction actually carries recent conversation history — the real fix for agents not remembering, since session resumption alone is lost on every remount", () => {
  const t = fixture();
  try {
    const row = conversation(t.db, t.scope);
    saveMessages(t.db, row, [{ role: "user", text: "Let's call this project Orbit." }, { role: "assistant", text: "Got it, Orbit it is." }]);
    const history = recentHistorySummary(JSON.parse(conversation(t.db, t.scope, row.id).messages));
    assert.match(history, /Orbit/);
    const instruction = buildLiveSystemInstruction({
      roleId: "orchestrator",
      roleName: "Orchestrator",
      specialization: getRoleSpecialization("orchestrator"),
      projectTitle: t.project.title,
      evidenceSummary: "none",
      recentHistory: history,
    });
    assert.match(instruction, /Orbit/);
    assert.match(instruction, /continue naturally/);
  } finally { t.close(); }
});
