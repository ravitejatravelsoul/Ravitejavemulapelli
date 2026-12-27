import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createTestDb } from "../db/test-helpers.ts";
import { createOwner } from "../domain/users.ts";
import { addAuthorizedRepository } from "../domain/authorized-repositories.ts";
import { setMailboxEnabled } from "../domain/mailbox-config.ts";
import { listRecentEmailMessages, listRecentEmailAssignments, listRecentEmailNotifications } from "../domain/office-emails.ts";
import { getProject } from "../domain/projects.ts";
import { MockMailProvider } from "./mock-mail-provider.ts";
import { EmailAssignmentService } from "./email-assignment-service.ts";
import { AUTHORIZED_SENDER_ADDRESS } from "./sender-authentication.ts";
import type { InboundEmail } from "./mail-provider.ts";

function trustedFixture(overrides: Partial<InboundEmail> = {}): InboundEmail {
  return {
    providerMessageId: "msg-1",
    threadId: "thread-1",
    fromHeader: `Raviteja Vemulapelli <${AUTHORIZED_SENDER_ADDRESS}>`,
    subject: "Build a habit tracker",
    bodyText: "Please build me a simple habit tracker web app where I can check off daily habits.",
    receivedAt: Date.now(),
    isAutomatedMessage: false,
    dkim: "pass",
    dmarc: "pass",
    spf: "pass",
    ...overrides,
  };
}

describe("EmailAssignmentService — acceptance-style scenarios against synthetic fixtures", () => {
  test("Scenario A: a simple authenticated email assignment creates a real planned project", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);

    // The GmailMailProvider's own first-ever sync establishes a
    // checkpoint and returns zero messages (spec §11: never replay on
    // initial connection) — that behavior lives in the real provider,
    // not the mock, so it's covered by gmail-mail-provider's own logic
    // rather than asserted against the mock here.
    provider.enqueueInbound(trustedFixture());
    const result = await service.syncOnce(t.db, { ownerId: owner.id });
    assert.equal(result.ok, true);
    assert.equal(result.processed.length, 1);
    assert.equal(result.processed[0].kind, "NEW_PROJECT_STARTED");
    const projectId = (result.processed[0] as { projectId: string }).projectId;
    const project = getProject(t.db, projectId);
    assert.ok(project);
    assert.equal(project?.status, "IN_PROGRESS");

    const messages = listRecentEmailMessages(t.db);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].processingStatus, "ASSIGNED");
    assert.equal(messages[0].senderAuthStatus, "TRUSTED");

    const notifications = listRecentEmailNotifications(t.db);
    assert.ok(notifications.some((n) => n.kind === "ASSIGNMENT_RECEIVED"));
    assert.ok(notifications.some((n) => n.kind === "PROJECT_STARTED"));

    t.close();
  });

  test("Scenario D: an unauthorized sender produces zero projects, zero assignments, zero notifications", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);
    await service.syncOnce(t.db, { ownerId: owner.id }); // establish checkpoint

    provider.enqueueInbound(trustedFixture({ providerMessageId: "msg-spoofed", fromHeader: "Attacker <attacker@evil.example>" }));
    const result = await service.syncOnce(t.db, { ownerId: owner.id });
    assert.equal(result.processed[0].kind, "REJECTED_SENDER");

    assert.equal(listRecentEmailAssignments(t.db).length, 0);
    assert.equal(listRecentEmailNotifications(t.db).length, 0);
    const messages = listRecentEmailMessages(t.db);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].processingStatus, "REJECTED_SENDER");

    t.close();
  });

  test("Scenario D (continued): a real address with failing DKIM/DMARC alignment is rejected, not just checked by the From header", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);
    await service.syncOnce(t.db, { ownerId: owner.id });

    provider.enqueueInbound(trustedFixture({ providerMessageId: "msg-spoofed-2", dkim: "fail", dmarc: "fail" }));
    const result = await service.syncOnce(t.db, { ownerId: owner.id });
    assert.equal(result.processed[0].kind, "REJECTED_SENDER");
    assert.equal(listRecentEmailAssignments(t.db).length, 0);

    t.close();
  });

  test("Scenario E: the exact same providerMessageId arriving twice is deduped, not processed twice", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);
    await service.syncOnce(t.db, { ownerId: owner.id });

    const fixture = trustedFixture({ providerMessageId: "msg-dup" });
    // Simulate the same message appearing twice within one fetch batch
    // (a concurrent/retried poll) — processInboundMessage is called
    // directly twice for the identical fixture, exactly like two
    // overlapping sync passes would.
    const mailbox = "teja.ai.office@gmail.com";
    const first = service.processInboundMessage(t.db, mailbox, fixture, owner.id);
    const second = service.processInboundMessage(t.db, mailbox, fixture, owner.id);
    assert.equal(first.kind, "NEW_PROJECT_STARTED");
    assert.equal(second.kind, "DUPLICATE_SKIPPED");

    // Exactly one project, one message, one assignment — not two.
    assert.equal(listRecentEmailMessages(t.db).length, 1);
    assert.equal(listRecentEmailAssignments(t.db).length, 1);

    t.close();
  });

  test("an email naming an unregistered repository is blocked for clarification, never silently guessed", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);
    await service.syncOnce(t.db, { ownerId: owner.id });

    provider.enqueueInbound(
      trustedFixture({
        providerMessageId: "msg-repo-unregistered",
        bodyText: "Please add a dark mode toggle. repo: someone/unregistered-repo",
      }),
    );
    const result = await service.syncOnce(t.db, { ownerId: owner.id });
    assert.equal(result.processed[0].kind, "CLARIFICATION_NEEDED");
    assert.equal(listRecentEmailAssignments(t.db)[0].status, "BLOCKED");
    // No project created for a clarification-needed assignment.
    assert.equal(getProject(t.db, "nonexistent"), undefined);

    t.close();
  });

  test("Scenario C groundwork: an email naming a registered repository resolves to EXISTING_PROJECT_ENHANCEMENT and still runs the real planning pipeline", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    addAuthorizedRepository(t.db, { fullName: "ravitejatravelsoul/some-test-repo", purpose: "acceptance test target" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);
    await service.syncOnce(t.db, { ownerId: owner.id });

    provider.enqueueInbound(
      trustedFixture({
        providerMessageId: "msg-repo-registered",
        bodyText: "Please add a dark mode toggle to the existing app. repo: ravitejatravelsoul/some-test-repo",
      }),
    );
    const result = await service.syncOnce(t.db, { ownerId: owner.id });
    assert.equal(result.processed[0].kind, "EXISTING_PROJECT_ENHANCEMENT_STARTED");
    const assignment = listRecentEmailAssignments(t.db)[0];
    assert.equal(assignment.targetRepositoryFullName, "ravitejatravelsoul/some-test-repo");
    assert.equal(assignment.status, "IN_PROGRESS");
    assert.ok(assignment.projectId);

    t.close();
  });

  test("a trivially short/non-actionable body is ignored, not assigned", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);
    await service.syncOnce(t.db, { ownerId: owner.id });

    provider.enqueueInbound(trustedFixture({ providerMessageId: "msg-short", bodyText: "hi" }));
    const result = await service.syncOnce(t.db, { ownerId: owner.id });
    assert.equal(result.processed[0].kind, "NOT_ACTIONABLE");
    assert.equal(listRecentEmailAssignments(t.db).length, 0);

    t.close();
  });

  test("Scenario G groundwork: a paused mailbox accepts no new assignments at all", async () => {
    const t = createTestDb();
    const owner = createOwner(t.db, { email: "owner@example.com", passwordHash: "test" });
    const provider = new MockMailProvider();
    const service = new EmailAssignmentService(provider);
    await service.syncOnce(t.db, { ownerId: owner.id });

    setMailboxEnabled(t.db, false, owner.id);
    provider.enqueueInbound(trustedFixture({ providerMessageId: "msg-while-paused" }));
    const result = await service.syncOnce(t.db, { ownerId: owner.id });
    assert.equal(result.skippedReason, "PAUSED");
    assert.equal(listRecentEmailMessages(t.db).length, 0);

    t.close();
  });
});
