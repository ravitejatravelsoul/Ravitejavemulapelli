import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { createProjectWithIdea, routingModeHonored, type RoutingMode } from "../domain/projects.ts";
import { planProject } from "../orchestrator/orchestrator.ts";
import { requiredCapabilitiesForTask } from "../agents/free-model-capabilities.ts";
import { selectFreeModel } from "../agents/free-model-router.ts";
import { findActiveAuthorizedRepositoryByFullName } from "../domain/authorized-repositories.ts";
import { getOrCreateMailboxState, recordMailboxSyncResult } from "../domain/mailbox-config.ts";
import {
  attachProjectToEmailAssignment,
  createEmailAssignment,
  getEmailMessageByDedupeKey,
  listPendingEmailNotifications,
  markEmailNotificationSent,
  recordInboundEmailMessage,
  reserveEmailNotification,
  updateEmailAssignmentStatus,
  updateEmailMessageProcessingStatus,
  type EmailAssignmentKind,
  type EmailNotificationKind,
  type OfficeEmailAssignmentRow,
  type OfficeEmailMessageRow,
} from "../domain/office-emails.ts";
import { authenticateSender, AUTHORIZED_SENDER_ADDRESS } from "./sender-authentication.ts";
import { getMailProvider, getConfiguredMailboxAddress } from "./provider-factory.ts";
import type { InboundEmail, MailProvider } from "./mail-provider.ts";

/**
 * The single email-to-assignment pipeline (spec §4): fetch -> dedupe ->
 * authenticate -> classify -> (create project + plan, or block for
 * clarification, or reject) -> notify. Operates purely against a
 * `DatabaseSync` handle, exactly like `planProject` itself, so the
 * SAME code runs whether called directly against the real local
 * database or against a remote-mode ephemeral database hydrated from
 * mailbox-state-store.ts + (if resolving to an existing project)
 * project-bundle.ts — this module never knows which.
 *
 * Scope note: resolving to an EXISTING authorized repository (spec
 * §4.5/§7's "existing project enhancement") is classified and
 * authorized here — an email naming a repository not in
 * `authorized_repositories` is blocked for clarification, never
 * silently guessed — but this phase does not add a second, generic
 * "clone and branch an arbitrary external repository" execution
 * engine. The existing Remote Mode worker already runs the full
 * agent/build/test pipeline against exactly one fixed repository (this
 * portfolio); an enhancement assignment runs through that same
 * pipeline and records its target repository on the assignment row for
 * visibility, rather than inventing multi-repository git automation
 * that doesn't exist anywhere else in this codebase.
 */

const MIN_ACTIONABLE_BODY_LENGTH = 10;
const MAX_PROJECT_TITLE_LENGTH = 120;

const NOTIFICATION_SUBJECTS: Record<EmailNotificationKind, string> = {
  ASSIGNMENT_RECEIVED: "Received your request",
  PROJECT_STARTED: "Your project has started",
  CLARIFICATION_REQUIRED: "Clarification needed",
  EXECUTION_BLOCKED: "Work is blocked",
  PROJECT_COMPLETED: "Your project is ready for review",
  TEST_SUMMARY: "Test summary",
};

export type ProcessedMessageOutcome =
  | { kind: "DUPLICATE_SKIPPED"; messageId: string }
  | { kind: "REJECTED_SENDER"; messageId: string }
  | { kind: "NOT_ACTIONABLE"; messageId: string }
  | { kind: "CLARIFICATION_NEEDED"; messageId: string; assignmentId: string }
  | { kind: "NEW_PROJECT_STARTED"; messageId: string; assignmentId: string; projectId: string }
  | { kind: "EXISTING_PROJECT_ENHANCEMENT_STARTED"; messageId: string; assignmentId: string; projectId: string; targetRepositoryFullName: string }
  | { kind: "PLANNING_FAILED"; messageId: string; assignmentId: string }
  | { kind: "FREE_MODEL_UNAVAILABLE"; messageId: string; assignmentId: string };

export interface SyncResult {
  ok: boolean;
  skippedReason?: "PAUSED" | "FETCH_FAILED";
  processed: ProcessedMessageOutcome[];
}

/** Matches an explicit "repo: owner/name" or "repository: owner/name" line — the one supported way an email names an existing-project target; anything else resolves to NEW_PROJECT. */
function extractTargetRepository(bodyText: string): string | null {
  const match = bodyText.match(/\b(?:repo|repository)\s*:\s*([\w.-]+\/[\w.-]+)/i);
  return match ? match[1] : null;
}

function deriveProjectTitle(subject: string, bodyText: string): string {
  const base = subject.trim() || bodyText.trim().split(/\r?\n/)[0] || "Email-assigned project";
  return base.length > MAX_PROJECT_TITLE_LENGTH ? `${base.slice(0, MAX_PROJECT_TITLE_LENGTH - 1)}…` : base;
}

export class EmailAssignmentService {
  private readonly mailProvider: MailProvider;
  private readonly preferredRoutingMode: RoutingMode;

  /**
   * `preferredRoutingMode` defaults to `"STANDARD"` — every existing
   * local caller keeps creating exactly the same simulated/local
   * projects it always has. The remote email-sync entrypoint
   * (scripts/ai-office-email-sync.ts) is the one caller that passes
   * `"FREE_MULTI_MODEL"`, since real autonomous execution without the
   * owner's machine staying on requires the same real free-model
   * routing the Headquarters "Start New Project" remote action already
   * proves safe — never a silent fallback to simulated execution (see
   * the fail-closed checks in `classifyAndAssign`).
   */
  constructor(mailProvider: MailProvider = getMailProvider(), preferredRoutingMode: RoutingMode = "STANDARD") {
    this.mailProvider = mailProvider;
    this.preferredRoutingMode = preferredRoutingMode;
  }

  /**
   * The one sync entrypoint. `ownerId` is the real owner locally, or
   * `REMOTE_SYNTHETIC_OWNER_ID` when called against a remote-mode
   * ephemeral database (same pattern every other remote mutation uses
   * — see remote-state-store.ts).
   */
  async syncOnce(db: DatabaseSync, input: { ownerId: string; mailboxAddress?: string }): Promise<SyncResult> {
    const mailboxState = getOrCreateMailboxState(db);
    if (!mailboxState.enabled) return { ok: true, skippedReason: "PAUSED", processed: [] };

    const mailbox = input.mailboxAddress ?? getConfiguredMailboxAddress();

    let fetched: { messages: InboundEmail[]; nextCheckpoint: string };
    try {
      fetched = await this.mailProvider.listNewInboundMessages({ mailbox, sinceCheckpoint: mailboxState.syncCheckpoint });
    } catch (error) {
      recordMailboxSyncResult(db, { status: "FAILED", error: error instanceof Error ? error.message : "Unknown sync error.", messagesSeen: 0 });
      return { ok: false, skippedReason: "FETCH_FAILED", processed: [] };
    }

    const processed: ProcessedMessageOutcome[] = [];
    for (const raw of fetched.messages) {
      processed.push(this.processInboundMessage(db, mailbox, raw, input.ownerId));
    }

    await this.deliverPendingNotifications(db, mailbox);

    recordMailboxSyncResult(db, { status: "OK", messagesSeen: fetched.messages.length, nextCheckpoint: fetched.nextCheckpoint });
    return { ok: true, processed };
  }

  /**
   * Sends every notification still PENDING (spec §9) — always to the
   * one authorized owner address, never anywhere derived from message
   * content. A transient send failure leaves the row PENDING (never
   * FAILED) so the next sync pass retries it automatically; `
   * reserveEmailNotification`'s UNIQUE dedupeKey means a retried send
   * reuses the same row, so two sync passes racing on the same
   * notification can still produce at most one real email. `
   * markEmailNotificationFailed` exists for a caller that has decided a
   * notification will never be retried (e.g. the provider itself is
   * permanently misconfigured) — this loop doesn't make that call on a
   * single failure.
   */
  private async deliverPendingNotifications(db: DatabaseSync, mailbox: string): Promise<void> {
    for (const notification of listPendingEmailNotifications(db)) {
      try {
        const result = await this.mailProvider.sendEmail(mailbox, {
          to: AUTHORIZED_SENDER_ADDRESS,
          subject: `Teja's AI Office: ${NOTIFICATION_SUBJECTS[notification.kind]}`,
          bodyText: notification.body,
        });
        markEmailNotificationSent(db, notification.id, result.providerMessageId);
      } catch {
        // Left PENDING — retried on the next sync pass.
      }
    }
  }

  /** Exposed for synthetic-fixture tests and for a remote-mode worker that already has one parsed message in hand — never bypasses dedupe/auth/classification. */
  processInboundMessage(db: DatabaseSync, mailbox: string, raw: InboundEmail, ownerId: string): ProcessedMessageOutcome {
    const existing = getEmailMessageByDedupeKey(db, mailbox, raw.providerMessageId);
    if (existing) return { kind: "DUPLICATE_SKIPPED", messageId: existing.id };

    const authEvidence = authenticateSender({
      fromHeader: raw.fromHeader,
      dkim: raw.dkim,
      dmarc: raw.dmarc,
      spf: raw.spf,
      isAutomatedMessage: raw.isAutomatedMessage,
    });

    const message = recordInboundEmailMessage(db, {
      mailbox,
      providerMessageId: raw.providerMessageId,
      threadId: raw.threadId,
      fromHeader: raw.fromHeader,
      subject: raw.subject,
      receivedAt: raw.receivedAt,
      senderAuthStatus: authEvidence.verdict,
      senderAuthEvidence: authEvidence,
    });

    if (authEvidence.verdict !== "TRUSTED") {
      updateEmailMessageProcessingStatus(db, message.id, "REJECTED_SENDER", { rejectionReason: authEvidence.reasons.join(" ") });
      return { kind: "REJECTED_SENDER", messageId: message.id };
    }

    return this.classifyAndAssign(db, message, raw, ownerId);
  }

  private classifyAndAssign(db: DatabaseSync, message: OfficeEmailMessageRow, raw: InboundEmail, ownerId: string): ProcessedMessageOutcome {
    const bodyText = raw.bodyText.trim();
    if (bodyText.length < MIN_ACTIONABLE_BODY_LENGTH) {
      updateEmailMessageProcessingStatus(db, message.id, "IGNORED_NOT_ACTIONABLE", {
        rejectionReason: "Message body too short to contain an actionable development request.",
      });
      return { kind: "NOT_ACTIONABLE", messageId: message.id };
    }

    const targetRepoText = extractTargetRepository(bodyText);
    let kind: EmailAssignmentKind;
    let targetRepositoryFullName: string | null = null;

    if (targetRepoText) {
      const repoRow = findActiveAuthorizedRepositoryByFullName(db, targetRepoText);
      if (repoRow) {
        kind = "EXISTING_PROJECT_ENHANCEMENT";
        targetRepositoryFullName = repoRow.fullName;
      } else {
        kind = "CLARIFICATION_NEEDED";
      }
    } else {
      kind = "NEW_PROJECT";
    }

    const assignment = createEmailAssignment(db, {
      emailMessageId: message.id,
      threadId: message.threadId,
      kind,
      extractedRequirements: bodyText,
      targetRepositoryFullName,
    });
    updateEmailMessageProcessingStatus(db, message.id, "ASSIGNED");
    reserveEmailNotification(db, {
      assignmentId: assignment.id,
      kind: "ASSIGNMENT_RECEIVED",
      body: `Received and authenticated your request. Assignment ${assignment.id} is now ${kind === "CLARIFICATION_NEEDED" ? "awaiting clarification" : "being started"}.`,
    });

    if (kind === "CLARIFICATION_NEEDED") {
      updateEmailAssignmentStatus(db, assignment.id, "BLOCKED", {
        blockedReason: `Repository "${targetRepoText}" is not in the authorized repository registry. Add it via the Email Assignment Center before resending.`,
      });
      reserveEmailNotification(db, {
        assignmentId: assignment.id,
        kind: "CLARIFICATION_REQUIRED",
        body: `The repository "${targetRepoText}" you mentioned is not authorized yet. Add it in the Email Assignment Center, then resend your request.`,
      });
      return { kind: "CLARIFICATION_NEEDED", messageId: message.id, assignmentId: assignment.id };
    }

    const title = deriveProjectTitle(message.subject, bodyText);
    const { project } = createProjectWithIdea(db, { title, rawIdeaText: bodyText, ownerId, routingMode: this.preferredRoutingMode });

    try {
      planProject(db, project.id);
    } catch {
      updateEmailAssignmentStatus(db, assignment.id, "BLOCKED", { blockedReason: "Project was created, but automatic planning failed." });
      return { kind: "PLANNING_FAILED", messageId: message.id, assignmentId: assignment.id };
    }

    // Fail-closed invariant, mirrored from createRemoteProjectAction
    // (app/office/actions/remote-projects.ts): a FREE_MULTI_MODEL
    // request must never quietly become a STANDARD/simulated project,
    // and never be attached/dispatched unless every planned task has a
    // currently qualified, healthy free model. Real autonomous
    // execution is the whole point of an email-triggered assignment —
    // a project nothing can really execute is reported as blocked, not
    // silently handed to simulated/local fallback.
    if (!routingModeHonored(this.preferredRoutingMode, project.routingMode)) {
      updateEmailAssignmentStatus(db, assignment.id, "BLOCKED", {
        blockedReason: "Internal routing error: real free-model execution was required but could not be persisted. No project was dispatched.",
      });
      reserveEmailNotification(db, {
        assignmentId: assignment.id,
        kind: "EXECUTION_BLOCKED",
        body: `Your request ("${title}") could not be started: real free-model execution was required but could not be persisted. No project was dispatched — this will need a look from the owner.`,
      });
      return { kind: "FREE_MODEL_UNAVAILABLE", messageId: message.id, assignmentId: assignment.id };
    }

    if (this.preferredRoutingMode === "FREE_MULTI_MODEL") {
      const tasks = db.prepare("SELECT roleId, title FROM tasks WHERE projectId = ?").all(project.id) as Array<{ roleId: string; title: string }>;
      for (const task of tasks) {
        const required = requiredCapabilitiesForTask(task.roleId, task.title);
        if (!selectFreeModel(db, { capability: required[0]!, requiredCapabilities: required })) {
          updateEmailAssignmentStatus(db, assignment.id, "BLOCKED", {
            blockedReason: `No currently qualified, enabled free model supports the "${task.roleId}" role's required capabilities (${required.join(", ")}). No project was dispatched.`,
          });
          reserveEmailNotification(db, {
            assignmentId: assignment.id,
            kind: "EXECUTION_BLOCKED",
            body: `Your request ("${title}") is ready to start, but no currently qualified free model is available for the "${task.roleId}" role. No project was dispatched — it will be retried automatically once a qualified model is available again.`,
          });
          return { kind: "FREE_MODEL_UNAVAILABLE", messageId: message.id, assignmentId: assignment.id };
        }
      }
    }

    attachProjectToEmailAssignment(db, assignment.id, project.id);
    updateEmailAssignmentStatus(db, assignment.id, "IN_PROGRESS");
    reserveEmailNotification(db, {
      assignmentId: assignment.id,
      kind: "PROJECT_STARTED",
      body: `Project "${title}" has started (id ${project.id}).`,
    });

    if (kind === "EXISTING_PROJECT_ENHANCEMENT" && targetRepositoryFullName) {
      return { kind: "EXISTING_PROJECT_ENHANCEMENT_STARTED", messageId: message.id, assignmentId: assignment.id, projectId: project.id, targetRepositoryFullName };
    }
    return { kind: "NEW_PROJECT_STARTED", messageId: message.id, assignmentId: assignment.id, projectId: project.id };
  }
}

export type { OfficeEmailAssignmentRow };
