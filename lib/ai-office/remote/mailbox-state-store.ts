import "server-only";
import type { DatabaseSync } from "node:sqlite";
import type { AuthorizedRepositoryRow } from "../domain/authorized-repositories.ts";
import type { MailboxStateRow } from "../domain/mailbox-config.ts";
import type { OfficeEmailAssignmentRow, OfficeEmailMessageRow, OfficeEmailNotificationRow } from "../domain/office-emails.ts";
import { GitHubClient, GitHubContentConflictError } from "./github-client.ts";
import type { RemoteRuntimeConfig } from "./remote-state-store.ts";

/**
 * The mailbox-wide counterpart to `OfficeRemoteState` (remote-state-
 * store.ts) and `ProjectBundle` (project-bundle.ts): everything the
 * email pipeline needs that belongs to NEITHER a single project's
 * bundle NOR the office open/closed+budget singleton. Lives at
 * `state/mailbox.json` in the runtime repo, same optimistic-concurrency
 * pattern as `state/office.json`.
 *
 * `office_email_messages` is always included in full here and NEVER
 * moves into a project bundle — it's a permanent, mailbox-wide record
 * that an email arrived, independent of whatever it was later resolved
 * into (see migration 019's docblock). `office_email_assignments` and
 * `office_email_notifications`, by contrast, are included here ONLY
 * while still unresolved (`projectId IS NULL`); the moment an
 * assignment is promoted to a real project, its row — and its
 * notifications, reached transitively via `assignmentId` — belong to
 * that project's OWN bundle instead (see project-bundle.ts's
 * PROJECT_SCOPED_TABLES) and must stop being written here. This
 * module's `dumpMailboxState` enforces that split on every flush; it
 * never has to be remembered by a caller.
 */
export interface MailboxRemoteState {
  mailbox: MailboxStateRow;
  authorizedRepositories: AuthorizedRepositoryRow[];
  messages: OfficeEmailMessageRow[];
  /** Unresolved only (`projectId IS NULL`) — see module docblock. */
  assignments: OfficeEmailAssignmentRow[];
  /** Notifications for the unresolved assignments above only. */
  notifications: OfficeEmailNotificationRow[];
  updatedAt: string;
}

const DEFAULT_MAILBOX_ROW: MailboxStateRow = {
  id: "singleton",
  enabled: 1,
  pausedAt: null,
  pausedBy: null,
  lastSyncAt: null,
  lastSyncStatus: null,
  lastSyncError: null,
  lastSyncMessagesSeen: 0,
  syncCheckpoint: null,
  createdAt: 0,
  updatedAt: 0,
};

export const DEFAULT_MAILBOX_REMOTE_STATE: MailboxRemoteState = {
  mailbox: DEFAULT_MAILBOX_ROW,
  authorizedRepositories: [],
  messages: [],
  assignments: [],
  notifications: [],
  updatedAt: new Date(0).toISOString(),
};

/**
 * Seeds mailbox-wide rows into an already-migrated ephemeral DB — called
 * alongside `hydrateEphemeralDb` (remote-state-store.ts), into the SAME
 * `DatabaseSync` handle, never a separate one, so that a job resolving
 * an assignment into a project can see both the mailbox row it's
 * promoting and that project's own bundle together. Order matters:
 * messages first (assignments reference them, even though that
 * reference is a plain column, not an enforced FK — see migration
 * 019), then assignments, then notifications.
 */
export function restoreMailboxState(db: DatabaseSync, mailbox: MailboxRemoteState): void {
  const m = mailbox.mailbox;
  db.prepare(
    `INSERT INTO office_email_mailbox_state (id, enabled, pausedAt, pausedBy, lastSyncAt, lastSyncStatus, lastSyncError, lastSyncMessagesSeen, syncCheckpoint, createdAt, updatedAt)
     VALUES ('singleton', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       enabled = excluded.enabled, pausedAt = excluded.pausedAt, pausedBy = excluded.pausedBy,
       lastSyncAt = excluded.lastSyncAt, lastSyncStatus = excluded.lastSyncStatus, lastSyncError = excluded.lastSyncError,
       lastSyncMessagesSeen = excluded.lastSyncMessagesSeen, syncCheckpoint = excluded.syncCheckpoint, updatedAt = excluded.updatedAt`,
  ).run(
    m.enabled,
    m.pausedAt,
    m.pausedBy,
    m.lastSyncAt,
    m.lastSyncStatus,
    m.lastSyncError,
    m.lastSyncMessagesSeen,
    m.syncCheckpoint,
    m.createdAt,
    m.updatedAt,
  );

  for (const r of mailbox.authorizedRepositories) {
    db.prepare(
      `INSERT INTO authorized_repositories (id, fullName, defaultBranch, purpose, active, addedBy, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.id, r.fullName, r.defaultBranch, r.purpose, r.active, r.addedBy, r.createdAt, r.updatedAt);
  }

  for (const msg of mailbox.messages) {
    db.prepare(
      `INSERT INTO office_email_messages
         (id, mailbox, providerMessageId, threadId, fromHeader, subject, receivedAt, senderAuthStatus, senderAuthEvidence, processingStatus, rejectionReason, checkpoint, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      msg.id,
      msg.mailbox,
      msg.providerMessageId,
      msg.threadId,
      msg.fromHeader,
      msg.subject,
      msg.receivedAt,
      msg.senderAuthStatus,
      msg.senderAuthEvidence,
      msg.processingStatus,
      msg.rejectionReason,
      msg.checkpoint,
      msg.createdAt,
      msg.updatedAt,
    );
  }

  for (const a of mailbox.assignments) {
    db.prepare(
      `INSERT INTO office_email_assignments
         (id, emailMessageId, threadId, kind, extractedRequirements, targetRepositoryFullName, projectId, status, blockedReason, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      a.id,
      a.emailMessageId,
      a.threadId,
      a.kind,
      a.extractedRequirements,
      a.targetRepositoryFullName,
      a.projectId,
      a.status,
      a.blockedReason,
      a.createdAt,
      a.updatedAt,
    );
  }

  for (const n of mailbox.notifications) {
    db.prepare(
      `INSERT INTO office_email_notifications (id, assignmentId, kind, dedupeKey, status, providerMessageId, body, sentAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(n.id, n.assignmentId, n.kind, n.dedupeKey, n.status, n.providerMessageId, n.body, n.sentAt, n.createdAt, n.updatedAt);
  }
}

/**
 * The inverse of `restoreMailboxState`. Deliberately filters assignments
 * (and, transitively, their notifications) down to unresolved rows only
 * — a promoted assignment is dumped by `dumpProjectBundle` instead, into
 * that project's own bundle, never duplicated into both places.
 */
export function dumpMailboxState(db: DatabaseSync): MailboxRemoteState {
  const mailboxRow = db.prepare("SELECT * FROM office_email_mailbox_state WHERE id = 'singleton'").get() as MailboxStateRow | undefined;
  const mailbox: MailboxStateRow = mailboxRow ? { ...mailboxRow } : DEFAULT_MAILBOX_ROW;

  const authorizedRepositories = db.prepare("SELECT * FROM authorized_repositories ORDER BY createdAt ASC").all() as unknown as
    AuthorizedRepositoryRow[];
  const messages = db.prepare("SELECT * FROM office_email_messages ORDER BY receivedAt ASC").all() as unknown as OfficeEmailMessageRow[];
  const assignments = db.prepare("SELECT * FROM office_email_assignments WHERE projectId IS NULL ORDER BY createdAt ASC").all() as unknown as
    OfficeEmailAssignmentRow[];
  const unresolvedAssignmentIds = new Set(assignments.map((a) => a.id));
  const notifications = (db.prepare("SELECT * FROM office_email_notifications ORDER BY createdAt ASC").all() as unknown as
    OfficeEmailNotificationRow[]).filter((n) => unresolvedAssignmentIds.has(n.assignmentId));

  return {
    mailbox,
    authorizedRepositories: authorizedRepositories.map((r) => ({ ...r })),
    messages: messages.map((m) => ({ ...m })),
    assignments: assignments.map((a) => ({ ...a })),
    notifications: notifications.map((n) => ({ ...n })),
    updatedAt: new Date().toISOString(),
  };
}

function client(config: RemoteRuntimeConfig): GitHubClient {
  return new GitHubClient(config);
}

export async function readMailboxState(config: RemoteRuntimeConfig): Promise<{ state: MailboxRemoteState; sha: string | null }> {
  const file = await client(config).getFile("state/mailbox.json");
  if (!file) return { state: DEFAULT_MAILBOX_REMOTE_STATE, sha: null };
  return { state: JSON.parse(file.content) as MailboxRemoteState, sha: file.sha };
}

export async function writeMailboxState(config: RemoteRuntimeConfig, state: MailboxRemoteState, expectedSha: string | null): Promise<string> {
  const result = await client(config).putFile("state/mailbox.json", JSON.stringify(state, null, 2) + "\n", {
    message: `chore(state): update mailbox.json (${state.messages.length} messages, ${state.assignments.length} unresolved)`,
    expectedSha: expectedSha ?? undefined,
  });
  return result.sha;
}

export { GitHubContentConflictError };
