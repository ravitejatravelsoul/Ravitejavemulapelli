import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../db/test-helpers.ts";
import { addAuthorizedRepository } from "../domain/authorized-repositories.ts";
import { getOrCreateMailboxState, recordMailboxSyncResult, setMailboxEnabled } from "../domain/mailbox-config.ts";
import {
  attachProjectToEmailAssignment,
  createEmailAssignment,
  recordInboundEmailMessage,
  reserveEmailNotification,
} from "../domain/office-emails.ts";
import { dumpMailboxState, restoreMailboxState } from "./mailbox-state-store.ts";

describe("mailbox state dump/restore round-trip", () => {
  test("mailbox-wide rows (config, repos, messages, unresolved assignment+notification) survive a dump + restore round trip", () => {
    const t = createTestDb();

    getOrCreateMailboxState(t.db);
    setMailboxEnabled(t.db, false, "owner");
    recordMailboxSyncResult(t.db, { status: "OK", messagesSeen: 3 });
    addAuthorizedRepository(t.db, { fullName: "ravitejatravelsoul/some-test-repo", purpose: "acceptance test target" });

    const msg = recordInboundEmailMessage(t.db, {
      mailbox: "teja.ai.office@gmail.com",
      providerMessageId: "msg-1",
      threadId: "thread-1",
      fromHeader: "Raviteja <ravitejavemulapelli@gmail.com>",
      subject: "Build a habit tracker",
      receivedAt: Date.now(),
      senderAuthStatus: "TRUSTED",
      senderAuthEvidence: { dkim: "pass", dmarc: "pass" },
    });
    const assignment = createEmailAssignment(t.db, {
      emailMessageId: msg.id,
      threadId: msg.threadId,
      kind: "NEW_PROJECT",
      extractedRequirements: "A simple habit tracker web app.",
    });
    const reserved = reserveEmailNotification(t.db, { assignmentId: assignment.id, kind: "ASSIGNMENT_RECEIVED", body: "Got it." });
    assert.equal(reserved.ok, true);

    const dumped = dumpMailboxState(t.db);
    assert.equal(dumped.mailbox.enabled, 0);
    assert.equal(dumped.mailbox.lastSyncStatus, "OK");
    assert.equal(dumped.authorizedRepositories.length, 1);
    assert.equal(dumped.messages.length, 1);
    assert.equal(dumped.assignments.length, 1);
    assert.equal(dumped.notifications.length, 1);

    const t2 = createTestDb();
    restoreMailboxState(t2.db, dumped);
    const redumped = dumpMailboxState(t2.db);
    assert.deepEqual(redumped.mailbox.enabled, dumped.mailbox.enabled);
    assert.deepEqual(redumped.authorizedRepositories, dumped.authorizedRepositories);
    assert.deepEqual(redumped.messages, dumped.messages);
    assert.deepEqual(redumped.assignments, dumped.assignments);
    assert.deepEqual(redumped.notifications, dumped.notifications);

    t.close();
    t2.close();
  });

  test("a promoted assignment (projectId set) and its notifications drop out of the mailbox-wide dump", () => {
    const t = createTestDb();
    const now = Date.now();
    t.db.prepare("INSERT INTO users (id, email, passwordHash, role, createdAt, updatedAt) VALUES ('u1','a@b.c','h','owner',?,?)").run(now, now);
    t.db.prepare("INSERT INTO projects (id, title, status, aiMode, monthlyBudgetCapUsd, ownerId, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)").run(
      "p1",
      "Habit tracker",
      "DRAFT",
      "SIMULATED",
      null,
      "u1",
      now,
      now,
    );

    const msg = recordInboundEmailMessage(t.db, {
      mailbox: "teja.ai.office@gmail.com",
      providerMessageId: "msg-2",
      threadId: "thread-2",
      fromHeader: "Raviteja <ravitejavemulapelli@gmail.com>",
      receivedAt: now,
      senderAuthStatus: "TRUSTED",
      senderAuthEvidence: {},
    });
    const assignment = createEmailAssignment(t.db, {
      emailMessageId: msg.id,
      threadId: msg.threadId,
      kind: "NEW_PROJECT",
      extractedRequirements: "req",
    });
    reserveEmailNotification(t.db, { assignmentId: assignment.id, kind: "ASSIGNMENT_RECEIVED", body: "Got it." });

    // Still unresolved — both rows present in the mailbox dump.
    assert.equal(dumpMailboxState(t.db).assignments.length, 1);
    assert.equal(dumpMailboxState(t.db).notifications.length, 1);

    attachProjectToEmailAssignment(t.db, assignment.id, "p1");

    // Promoted — the message stays, but the assignment and its
    // notification must disappear from mailbox-wide state, since they
    // now belong to project p1's own bundle instead.
    const dumped = dumpMailboxState(t.db);
    assert.equal(dumped.messages.length, 1);
    assert.equal(dumped.assignments.length, 0);
    assert.equal(dumped.notifications.length, 0);

    t.close();
  });
});
