import "server-only";
import type { DatabaseSync } from "node:sqlite";

/**
 * The single, office-wide mailbox config/status row — same `id =
 * 'singleton'` pattern as `owner_notification_policy`
 * (notification-policy.ts). Defaults to `enabled = 1` at the schema
 * level (DEFAULT 1), but the mailbox is never actually polled until an
 * owner configures real Gmail OAuth credentials — `enabled` here only
 * governs whether an already-configured mailbox is paused, not whether
 * credentials exist (see lib/ai-office/email/provider-factory.ts).
 */
export interface MailboxStateRow {
  id: string;
  enabled: 0 | 1;
  pausedAt: number | null;
  pausedBy: string | null;
  lastSyncAt: number | null;
  lastSyncStatus: "OK" | "FAILED" | null;
  lastSyncError: string | null;
  lastSyncMessagesSeen: number;
  syncCheckpoint: string | null;
  createdAt: number;
  updatedAt: number;
}

const SINGLETON_ID = "singleton";

export function getMailboxState(db: DatabaseSync): MailboxStateRow | undefined {
  const row = db.prepare("SELECT * FROM office_email_mailbox_state WHERE id = ?").get(SINGLETON_ID) as MailboxStateRow | undefined;
  return row ? { ...row } : undefined;
}

/** The safe default used until the mailbox config row has ever been created — mirrors `getEffectiveNotificationPolicy`'s conservative-default shape. */
export function getOrCreateMailboxState(db: DatabaseSync): MailboxStateRow {
  const existing = getMailboxState(db);
  if (existing) return existing;
  const now = Date.now();
  db.prepare(
    `INSERT INTO office_email_mailbox_state (id, enabled, pausedAt, pausedBy, lastSyncAt, lastSyncStatus, lastSyncError, lastSyncMessagesSeen, syncCheckpoint, createdAt, updatedAt)
     VALUES (?, 1, NULL, NULL, NULL, NULL, NULL, 0, NULL, ?, ?)`,
  ).run(SINGLETON_ID, now, now);
  return getMailboxState(db) as MailboxStateRow;
}

/** Owner-only pause (spec §10's "Pause/resume intake") — must never corrupt an in-flight sync; callers only flip this between sync runs, never mid-sync. */
export function setMailboxEnabled(db: DatabaseSync, enabled: boolean, by: string | null): MailboxStateRow {
  getOrCreateMailboxState(db);
  const now = Date.now();
  db.prepare("UPDATE office_email_mailbox_state SET enabled = ?, pausedAt = ?, pausedBy = ?, updatedAt = ? WHERE id = ?").run(
    enabled ? 1 : 0,
    enabled ? null : now,
    enabled ? null : by,
    now,
    SINGLETON_ID,
  );
  return getMailboxState(db) as MailboxStateRow;
}

export function recordMailboxSyncResult(
  db: DatabaseSync,
  result: { status: "OK" | "FAILED"; error?: string | null; messagesSeen: number; nextCheckpoint?: string },
): MailboxStateRow {
  const current = getOrCreateMailboxState(db);
  const now = Date.now();
  db.prepare(
    "UPDATE office_email_mailbox_state SET lastSyncAt = ?, lastSyncStatus = ?, lastSyncError = ?, lastSyncMessagesSeen = ?, syncCheckpoint = ?, updatedAt = ? WHERE id = ?",
  ).run(now, result.status, result.error ?? null, result.messagesSeen, result.nextCheckpoint ?? current.syncCheckpoint, now, SINGLETON_ID);
  return getMailboxState(db) as MailboxStateRow;
}
