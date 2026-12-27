-- Email-Driven Autonomous Development & Orchestrator Prompt Engineering
-- phase — purely additive, same pattern as migration 008's Human
-- Escalation tables. Nothing here changes any existing table, row, or
-- query. See docs on the owner-only mailbox: only one authorized sender
-- address is ever trusted, and that check happens in code
-- (lib/ai-office/email/sender-authentication.ts), never here.

-- Owner-maintained allowlist of repositories an email assignment may
-- target for an "existing project enhancement" (spec §4.5). Deliberately
-- empty by default — an email naming a repository not in this table
-- cannot be resolved to any real target; the owner must explicitly add
-- it first. Office-wide, not project-scoped (a repository can outlive
-- any one project's lifecycle).
CREATE TABLE authorized_repositories (
  id TEXT PRIMARY KEY,
  fullName TEXT NOT NULL UNIQUE, -- e.g. "ravitejatravelsoul/some-test-repo"
  defaultBranch TEXT NOT NULL DEFAULT 'main',
  purpose TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  addedBy TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);

-- Singleton mailbox-wide configuration/status — same `id = 'singleton'`
-- pattern as migration 008's owner_notification_policy. Office-wide, not
-- project-scoped.
CREATE TABLE office_email_mailbox_state (
  id TEXT PRIMARY KEY DEFAULT 'singleton',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  pausedAt INTEGER,
  pausedBy TEXT,
  lastSyncAt INTEGER,
  lastSyncStatus TEXT CHECK (lastSyncStatus IS NULL OR lastSyncStatus IN ('OK', 'FAILED')),
  lastSyncError TEXT,
  lastSyncMessagesSeen INTEGER NOT NULL DEFAULT 0,
  -- Opaque, provider-defined cursor (e.g. Gmail's historyId) marking
  -- how far inbound sync has read. NULL means "never synced" — the
  -- very first sync establishes a fresh cursor and deliberately
  -- returns zero messages (spec §11: never replay historical email on
  -- initial connection) rather than backfilling from account creation.
  syncCheckpoint TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);

-- One row per inbound email, the real dedupe/checkpoint ledger (spec
-- §2/§11: "Message and thread identification", "Duplicate detection",
-- "Recovery checkpoints"). Office-wide (a message exists before any
-- project does) — never project-scoped. No email body/subject secret
-- material is treated as trusted; `senderAuthEvidence` records the raw
-- authentication verdict for audit, never a credential.
CREATE TABLE office_email_messages (
  id TEXT PRIMARY KEY,
  mailbox TEXT NOT NULL,
  providerMessageId TEXT NOT NULL,
  threadId TEXT NOT NULL,
  fromHeader TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  receivedAt INTEGER NOT NULL,
  senderAuthStatus TEXT NOT NULL CHECK (senderAuthStatus IN ('TRUSTED', 'UNTRUSTED', 'AMBIGUOUS')),
  senderAuthEvidence TEXT NOT NULL DEFAULT '{}', -- JSON: raw SPF/DKIM/DMARC verdicts for audit only
  processingStatus TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (
    processingStatus IN ('RECEIVED', 'REJECTED_SENDER', 'IGNORED_NOT_ACTIONABLE', 'ASSIGNED', 'FAILED')
  ),
  rejectionReason TEXT,
  checkpoint TEXT NOT NULL DEFAULT '{}', -- JSON: last-completed processing step, for safe resume after an interruption
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
-- Atomic dedupe (spec §11: "atomic deduplication") — the same provider
-- message, from the same mailbox, is INSERTed at most once; a concurrent
-- or repeated sync attempt fails the UNIQUE constraint rather than
-- racing to create a second row.
CREATE UNIQUE INDEX idx_office_email_messages_dedupe ON office_email_messages (mailbox, providerMessageId);
CREATE INDEX idx_office_email_messages_threadId ON office_email_messages (threadId);
CREATE INDEX idx_office_email_messages_processingStatus ON office_email_messages (processingStatus);

-- One row per actionable (or not-yet-actionable) assignment derived from
-- a message. `projectId` is NULL until/unless this assignment is
-- resolved into a real, persisted project — see
-- lib/ai-office/remote/project-bundle.ts's PROJECT_SCOPED_TABLES (this
-- table is registered there; a row only travels with its project's
-- remote bundle once projectId is set, exactly like `escalations`).
--
-- `emailMessageId`/`targetRepositoryFullName` are deliberately plain
-- columns, not enforced foreign keys: once an assignment resolves to a
-- project, this row round-trips through that project's OWN remote
-- bundle (a self-contained ephemeral database hydrated for exactly one
-- project), which never also contains `office_email_messages`/
-- `authorized_repositories` (mailbox-wide tables — see the exclusion
-- note above). An enforced FK across that boundary would fail SQLite's
-- deferred foreign-key check at COMMIT every time a resolved
-- assignment's bundle is restored on its own.
CREATE TABLE office_email_assignments (
  id TEXT PRIMARY KEY,
  emailMessageId TEXT NOT NULL,
  threadId TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('NEW_PROJECT', 'EXISTING_PROJECT_ENHANCEMENT', 'CLARIFICATION_NEEDED', 'NOT_ACTIONABLE')),
  extractedRequirements TEXT NOT NULL,
  targetRepositoryFullName TEXT,
  projectId TEXT REFERENCES projects (id),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'ACCEPTED', 'BLOCKED', 'IN_PROGRESS', 'COMPLETED', 'REJECTED', 'CANCELLED')
  ),
  blockedReason TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX idx_office_email_assignments_emailMessageId ON office_email_assignments (emailMessageId);
CREATE INDEX idx_office_email_assignments_projectId ON office_email_assignments (projectId);
CREATE INDEX idx_office_email_assignments_status ON office_email_assignments (status);

-- Notification delivery ledger (spec §9/§11: "Notification delivery
-- status", prevent "duplicate emails and automated reply loops").
-- Reached only via `assignmentId` (a foreign key into an already
-- project-scoped table once that assignment has a project) — never a
-- direct `projectId` column — so it is transitively project-scoped the
-- exact same way `task_attempts`/`agent_runs` already are (see
-- project-bundle.ts's `assertProjectScopeRegistered`), not through a
-- second, independent `projectId` column that could drift out of sync
-- with its own assignment's.
CREATE TABLE office_email_notifications (
  id TEXT PRIMARY KEY,
  assignmentId TEXT NOT NULL REFERENCES office_email_assignments (id),
  kind TEXT NOT NULL CHECK (
    kind IN ('ASSIGNMENT_RECEIVED', 'PROJECT_STARTED', 'CLARIFICATION_REQUIRED', 'EXECUTION_BLOCKED', 'PROJECT_COMPLETED', 'TEST_SUMMARY')
  ),
  dedupeKey TEXT NOT NULL UNIQUE, -- e.g. "<assignmentId>:<kind>" — a repeat send attempt for the same (assignment, kind) is a clean no-op, never a second email
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED_DUPLICATE')),
  providerMessageId TEXT,
  body TEXT NOT NULL DEFAULT '',
  sentAt INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX idx_office_email_notifications_assignmentId ON office_email_notifications (assignmentId);
