import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------
// office_email_messages — the real dedupe/checkpoint ledger (spec §2/§11).
// ---------------------------------------------------------------------

export type SenderAuthStatus = "TRUSTED" | "UNTRUSTED" | "AMBIGUOUS";
export type EmailProcessingStatus = "RECEIVED" | "REJECTED_SENDER" | "IGNORED_NOT_ACTIONABLE" | "ASSIGNED" | "FAILED";

export interface OfficeEmailMessageRow {
  id: string;
  mailbox: string;
  providerMessageId: string;
  threadId: string;
  fromHeader: string;
  subject: string;
  receivedAt: number;
  senderAuthStatus: SenderAuthStatus;
  senderAuthEvidence: string; // JSON
  processingStatus: EmailProcessingStatus;
  rejectionReason: string | null;
  checkpoint: string; // JSON
  createdAt: number;
  updatedAt: number;
}

export function getEmailMessageByDedupeKey(db: DatabaseSync, mailbox: string, providerMessageId: string): OfficeEmailMessageRow | undefined {
  return db.prepare("SELECT * FROM office_email_messages WHERE mailbox = ? AND providerMessageId = ?").get(mailbox, providerMessageId) as
    | OfficeEmailMessageRow
    | undefined;
}

/**
 * The atomic half of dedupe (spec §11): the UNIQUE index on
 * (mailbox, providerMessageId) makes a concurrent or repeated insert of
 * the same message fail here rather than silently create a second row
 * — callers should treat a thrown error from this as "already recorded,
 * fetch the existing row instead" (see `getEmailMessageByDedupeKey`),
 * never as a fatal sync failure.
 */
export function recordInboundEmailMessage(
  db: DatabaseSync,
  input: {
    mailbox: string;
    providerMessageId: string;
    threadId: string;
    fromHeader: string;
    subject?: string;
    receivedAt: number;
    senderAuthStatus: SenderAuthStatus;
    senderAuthEvidence: unknown;
  },
): OfficeEmailMessageRow {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO office_email_messages
       (id, mailbox, providerMessageId, threadId, fromHeader, subject, receivedAt, senderAuthStatus, senderAuthEvidence, processingStatus, rejectionReason, checkpoint, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECEIVED', NULL, '{}', ?, ?)`,
  ).run(
    id,
    input.mailbox,
    input.providerMessageId,
    input.threadId,
    input.fromHeader,
    input.subject ?? "",
    input.receivedAt,
    input.senderAuthStatus,
    JSON.stringify(input.senderAuthEvidence ?? {}),
    now,
    now,
  );
  return getEmailMessageById(db, id) as OfficeEmailMessageRow;
}

export function getEmailMessageById(db: DatabaseSync, id: string): OfficeEmailMessageRow | undefined {
  return db.prepare("SELECT * FROM office_email_messages WHERE id = ?").get(id) as OfficeEmailMessageRow | undefined;
}

export function updateEmailMessageProcessingStatus(
  db: DatabaseSync,
  id: string,
  processingStatus: EmailProcessingStatus,
  fields: { rejectionReason?: string | null; checkpoint?: unknown } = {},
): OfficeEmailMessageRow {
  const current = getEmailMessageById(db, id);
  if (!current) throw new Error(`updateEmailMessageProcessingStatus: no message with id ${id}`);
  db.prepare("UPDATE office_email_messages SET processingStatus = ?, rejectionReason = ?, checkpoint = ?, updatedAt = ? WHERE id = ?").run(
    processingStatus,
    fields.rejectionReason !== undefined ? fields.rejectionReason : current.rejectionReason,
    fields.checkpoint !== undefined ? JSON.stringify(fields.checkpoint) : current.checkpoint,
    Date.now(),
    id,
  );
  return getEmailMessageById(db, id) as OfficeEmailMessageRow;
}

export function listRecentEmailMessages(db: DatabaseSync, limit = 50): OfficeEmailMessageRow[] {
  return db.prepare("SELECT * FROM office_email_messages ORDER BY receivedAt DESC LIMIT ?").all(limit) as unknown as OfficeEmailMessageRow[];
}

// ---------------------------------------------------------------------
// office_email_assignments
// ---------------------------------------------------------------------

export type EmailAssignmentKind = "NEW_PROJECT" | "EXISTING_PROJECT_ENHANCEMENT" | "CLARIFICATION_NEEDED" | "NOT_ACTIONABLE";
export type EmailAssignmentStatus = "PENDING" | "ACCEPTED" | "BLOCKED" | "IN_PROGRESS" | "COMPLETED" | "REJECTED" | "CANCELLED";

export interface OfficeEmailAssignmentRow {
  id: string;
  emailMessageId: string;
  threadId: string;
  kind: EmailAssignmentKind;
  extractedRequirements: string;
  targetRepositoryFullName: string | null;
  projectId: string | null;
  status: EmailAssignmentStatus;
  blockedReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export function createEmailAssignment(
  db: DatabaseSync,
  input: {
    emailMessageId: string;
    threadId: string;
    kind: EmailAssignmentKind;
    extractedRequirements: string;
    targetRepositoryFullName?: string | null;
  },
): OfficeEmailAssignmentRow {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO office_email_assignments
       (id, emailMessageId, threadId, kind, extractedRequirements, targetRepositoryFullName, projectId, status, blockedReason, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 'PENDING', NULL, ?, ?)`,
  ).run(id, input.emailMessageId, input.threadId, input.kind, input.extractedRequirements, input.targetRepositoryFullName ?? null, now, now);
  return getEmailAssignmentById(db, id) as OfficeEmailAssignmentRow;
}

export function getEmailAssignmentById(db: DatabaseSync, id: string): OfficeEmailAssignmentRow | undefined {
  return db.prepare("SELECT * FROM office_email_assignments WHERE id = ?").get(id) as OfficeEmailAssignmentRow | undefined;
}

/** The dedupe/idempotency check for re-processing the same thread (spec §11's "idempotent processing") — an assignment already exists for this email message, so a repeated sync pass must not create a second one. */
export function findEmailAssignmentByMessageId(db: DatabaseSync, emailMessageId: string): OfficeEmailAssignmentRow | undefined {
  return db.prepare("SELECT * FROM office_email_assignments WHERE emailMessageId = ?").get(emailMessageId) as
    | OfficeEmailAssignmentRow
    | undefined;
}

export function listEmailAssignmentsForThread(db: DatabaseSync, threadId: string): OfficeEmailAssignmentRow[] {
  return db.prepare("SELECT * FROM office_email_assignments WHERE threadId = ? ORDER BY createdAt ASC").all(threadId) as unknown as
    OfficeEmailAssignmentRow[];
}

/** Resolves this assignment to a real, persisted project — the one place `projectId` ever transitions from NULL, after which this row travels inside that project's own remote bundle (see project-bundle.ts). */
export function attachProjectToEmailAssignment(db: DatabaseSync, id: string, projectId: string): OfficeEmailAssignmentRow {
  db.prepare("UPDATE office_email_assignments SET projectId = ?, status = 'ACCEPTED', updatedAt = ? WHERE id = ?").run(projectId, Date.now(), id);
  return getEmailAssignmentById(db, id) as OfficeEmailAssignmentRow;
}

export function updateEmailAssignmentStatus(
  db: DatabaseSync,
  id: string,
  status: EmailAssignmentStatus,
  fields: { blockedReason?: string | null } = {},
): OfficeEmailAssignmentRow {
  const current = getEmailAssignmentById(db, id);
  if (!current) throw new Error(`updateEmailAssignmentStatus: no assignment with id ${id}`);
  db.prepare("UPDATE office_email_assignments SET status = ?, blockedReason = ?, updatedAt = ? WHERE id = ?").run(
    status,
    fields.blockedReason !== undefined ? fields.blockedReason : current.blockedReason,
    Date.now(),
    id,
  );
  return getEmailAssignmentById(db, id) as OfficeEmailAssignmentRow;
}

/** Office-wide history, newest first — the Email Assignment Center's assignment list. */
export function listRecentEmailAssignments(db: DatabaseSync, limit = 50): OfficeEmailAssignmentRow[] {
  return db.prepare("SELECT * FROM office_email_assignments ORDER BY createdAt DESC LIMIT ?").all(limit) as unknown as
    OfficeEmailAssignmentRow[];
}

/** Still-unresolved assignments (`projectId IS NULL`) — exactly the rows mailbox-state-store.ts must keep in mailbox-wide state rather than any project bundle. */
export function listUnresolvedEmailAssignments(db: DatabaseSync): OfficeEmailAssignmentRow[] {
  return db.prepare("SELECT * FROM office_email_assignments WHERE projectId IS NULL ORDER BY createdAt ASC").all() as unknown as
    OfficeEmailAssignmentRow[];
}

// ---------------------------------------------------------------------
// office_email_notifications
// ---------------------------------------------------------------------

export type EmailNotificationKind =
  | "ASSIGNMENT_RECEIVED"
  | "PROJECT_STARTED"
  | "CLARIFICATION_REQUIRED"
  | "EXECUTION_BLOCKED"
  | "PROJECT_COMPLETED"
  | "TEST_SUMMARY";
export type EmailNotificationStatus = "PENDING" | "SENT" | "FAILED" | "SKIPPED_DUPLICATE";

export interface OfficeEmailNotificationRow {
  id: string;
  assignmentId: string;
  kind: EmailNotificationKind;
  dedupeKey: string;
  status: EmailNotificationStatus;
  providerMessageId: string | null;
  body: string;
  sentAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** `dedupeKey` is always `${assignmentId}:${kind}` — a repeat attempt to send the same notification kind for the same assignment is a clean, visible no-op (`SKIPPED_DUPLICATE`), never a second email (spec §9's "prevent duplicate notifications"). */
export function buildNotificationDedupeKey(assignmentId: string, kind: EmailNotificationKind): string {
  return `${assignmentId}:${kind}`;
}

export function findNotificationByDedupeKey(db: DatabaseSync, dedupeKey: string): OfficeEmailNotificationRow | undefined {
  return db.prepare("SELECT * FROM office_email_notifications WHERE dedupeKey = ?").get(dedupeKey) as OfficeEmailNotificationRow | undefined;
}

/**
 * Reserves a PENDING notification row via the UNIQUE `dedupeKey`
 * constraint before any outbound send is attempted — if a row for this
 * (assignment, kind) already exists, returns it unchanged (`ok: false`)
 * instead of inserting a duplicate, so the caller can skip sending
 * entirely rather than racing the unique constraint.
 */
export function reserveEmailNotification(
  db: DatabaseSync,
  input: { assignmentId: string; kind: EmailNotificationKind; body: string },
): { ok: true; row: OfficeEmailNotificationRow } | { ok: false; existing: OfficeEmailNotificationRow } {
  const dedupeKey = buildNotificationDedupeKey(input.assignmentId, input.kind);
  const existing = findNotificationByDedupeKey(db, dedupeKey);
  if (existing) return { ok: false, existing };

  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO office_email_notifications (id, assignmentId, kind, dedupeKey, status, providerMessageId, body, sentAt, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'PENDING', NULL, ?, NULL, ?, ?)`,
  ).run(id, input.assignmentId, input.kind, dedupeKey, input.body, now, now);
  return { ok: true, row: getEmailNotificationById(db, id) as OfficeEmailNotificationRow };
}

export function getEmailNotificationById(db: DatabaseSync, id: string): OfficeEmailNotificationRow | undefined {
  return db.prepare("SELECT * FROM office_email_notifications WHERE id = ?").get(id) as OfficeEmailNotificationRow | undefined;
}

export function markEmailNotificationSent(db: DatabaseSync, id: string, providerMessageId: string): OfficeEmailNotificationRow {
  const now = Date.now();
  db.prepare("UPDATE office_email_notifications SET status = 'SENT', providerMessageId = ?, sentAt = ?, updatedAt = ? WHERE id = ?").run(
    providerMessageId,
    now,
    now,
    id,
  );
  return getEmailNotificationById(db, id) as OfficeEmailNotificationRow;
}

export function markEmailNotificationFailed(db: DatabaseSync, id: string): OfficeEmailNotificationRow {
  db.prepare("UPDATE office_email_notifications SET status = 'FAILED', updatedAt = ? WHERE id = ?").run(Date.now(), id);
  return getEmailNotificationById(db, id) as OfficeEmailNotificationRow;
}

/** Every notification still awaiting delivery, oldest first — what a sync pass's outbound-send step walks through. */
export function listPendingEmailNotifications(db: DatabaseSync): OfficeEmailNotificationRow[] {
  return db.prepare("SELECT * FROM office_email_notifications WHERE status = 'PENDING' ORDER BY createdAt ASC").all() as unknown as
    OfficeEmailNotificationRow[];
}

export function listNotificationsForAssignment(db: DatabaseSync, assignmentId: string): OfficeEmailNotificationRow[] {
  return db.prepare("SELECT * FROM office_email_notifications WHERE assignmentId = ? ORDER BY createdAt ASC").all(assignmentId) as unknown as
    OfficeEmailNotificationRow[];
}

export function listRecentEmailNotifications(db: DatabaseSync, limit = 50): OfficeEmailNotificationRow[] {
  return db.prepare("SELECT * FROM office_email_notifications ORDER BY createdAt DESC LIMIT ?").all(limit) as unknown as
    OfficeEmailNotificationRow[];
}
