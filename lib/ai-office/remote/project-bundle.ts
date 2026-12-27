import "server-only";
import type { DatabaseSync } from "node:sqlite";

/**
 * The exact set of tables that belong to one project's durable Remote
 * Mode bundle — see lib/ai-office/db/migrations/*.sql for the ground
 * truth schema this list is kept in sync with. Deliberately explicit,
 * not auto-detected from a "has a projectId column" heuristic: several
 * tables reach a project only transitively (task_attempts/agent_runs via
 * taskId/taskAttemptId, never a direct projectId column), and a wrong
 * guess there would silently drop real state. Hand-verified once against
 * the real CREATE TABLE statements; add a new project-scoped table here
 * explicitly when a new migration introduces one.
 *
 * Deliberately EXCLUDED, with a specific reason each:
 *   - users, office_status, agent_roles: office-wide/global, not
 *     per-project — see remote-state-store.ts (users gets one fixed
 *     synthetic owner row seeded fresh per hydration; office_status and
 *     the office-scope budget_records row live in state/office.json, not
 *     a project bundle; agent_roles is a deterministic seeded catalog).
 *   - budget_records (scope='office' rows): office-wide, see above —
 *     only scope='project' rows belong in a project bundle.
 *   - runner_heartbeats: a LOCAL always-on-supervisor concept with no
 *     Remote Mode equivalent (each GitHub Actions job IS its own
 *     bounded, ephemeral "runner" — there is nothing to heartbeat
 *     between jobs).
 *   - recommended_model_routing, benchmark_results: Ollama/local-model
 *     routing only — Remote Mode never has local models available (see
 *     execution-mode.ts's docblock and the "Ollama remains LOCAL ONLY"
 *     requirement), so these are structurally never populated remotely.
 *   - escalation_response_attempts, owner_notification_policy: global
 *     phone escalation state without a project foreign key. Project-scoped
 *     escalations themselves are persisted in the bundle.
 *   - audit_log: a global (non-project-scoped) log with no projectId
 *     column at all; not required for task resumability, so not
 *     round-tripped through a project bundle for V1.
 *   - authorized_repositories, office_email_mailbox_state,
 *     office_email_messages: mailbox-wide state with no project foreign
 *     key — a message/assignment exists before any project does, and the
 *     repository registry/mailbox config outlive any one project's
 *     lifecycle. These live in the runtime repo's own mailbox-wide state
 *     file (lib/ai-office/remote/mailbox-state-store.ts), never a project
 *     bundle. `office_email_assignments` and `office_email_notifications`
 *     ARE included below — see their own inline comments.
 */
export const PROJECT_SCOPED_TABLES = [
  "projects",
  "project_ideas",
  "tasks",
  "task_dependencies",
  "task_attempts",
  "agent_runs",
  "messages_events",
  "project_decisions",
  "artifacts",
  "approvals",
  "ai_usage",
  "test_results",
  "failures",
  "project_memory_cache",
  "workspaces",
  "workspace_files",
  "office_incidents",
  "semantic_repair_plans",
  "model_routing_decisions",
  "acceptance_criteria",
  "budget_reservations",
  "escalations",
  "office_conversations",
  // Email-Driven Autonomous Development phase — an assignment only has a
  // real `projectId` once it's been resolved into one (NULL until then,
  // exactly like `escalations.projectId`); a still-unresolved row lives
  // in mailbox-wide state instead (see the exclusion note above) and is
  // never included in any project's dump (the generic `projectId = ?`
  // filter below naturally excludes NULL rows).
  "office_email_assignments",
  // Reached only transitively, via its `assignmentId` foreign key into
  // the now project-scoped `office_email_assignments` — never its own
  // `projectId` column (it has none), the same pattern
  // `task_attempts`/`agent_runs` already use via `taskId`/`taskAttemptId`.
  "office_email_notifications",
] as const;

export type ProjectScopedTable = (typeof PROJECT_SCOPED_TABLES)[number];

/** One row, as returned by `node:sqlite`'s `.all()` — column name -> value. */
export type SqliteRow = Record<string, string | number | bigint | Buffer | null>;

export interface ProjectBundle {
  projectId: string;
  schemaVersion: number;
  updatedAt: string;
  tables: Partial<Record<ProjectScopedTable, SqliteRow[]>>;
  /** Project-scope budget_records rows only (see the exclusion note above) — kept alongside `tables` rather than inside it since it's a filtered subset of a table that ALSO has office-scope rows elsewhere. */
  projectBudgetRecords: SqliteRow[];
}

/**
 * NOTE on task leasing: there is deliberately no separate lease
 * structure here. `tasks.leaseOwnerId`/`leaseExpiresAt` — the SAME
 * columns `claimTask()`/`releaseLease()`/`findStaleLeasedTasks()`
 * (lib/ai-office/domain/tasks.ts) already use for the local runner's
 * atomic `UPDATE ... WHERE status='PENDING' AND (leaseExpiresAt IS NULL
 * OR leaseExpiresAt < now)` compare-and-swap — are already part of the
 * `tasks` table, already round-tripped by `dumpProjectBundle`/
 * `restoreProjectBundle` below. A worker's `leaseOwnerId` is set to its
 * GitHub Actions run id (see remote-worker.ts), so the exact same
 * stale-lease recovery the local runner already does works unmodified
 * for Remote Mode. This git-level optimistic-concurrency write (the blob
 * `sha` check in remote-state-store.ts) and that SQL-level lease are two
 * complementary layers, not duplicates of each other: the SHA check
 * protects the whole bundle write; the lease protects one task claim
 * within it.
 */

export function assertProjectScopeRegistered(db: DatabaseSync): void {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const scoped = new Set<string>(["projects"]);
  for (const { name } of tables) if ((db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string }>).some(c => c.name === "projectId")) scoped.add(name);
  let changed = true;
  while (changed) {
    changed = false;
    for (const { name } of tables) if (!scoped.has(name) && (db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all() as Array<{ table: string }>).some(f => scoped.has(f.table))) { scoped.add(name); changed = true; }
  }
  const missing = [...scoped].filter(table => !(PROJECT_SCOPED_TABLES as readonly string[]).includes(table));
  if (missing.length) throw Error(`Project-scoped tables are not registered for remote persistence: ${missing.join(", ")}`);
}

function getSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null } | undefined;
  return row?.v ?? 0;
}

/**
 * Reads every row of every project-scoped table out of `db` — safe to
 * call unconditionally: since each Remote Mode ephemeral database holds
 * exactly one project's data (plus seeded catalogs/singletons — see
 * remote-state-store.ts), no `WHERE projectId = ?` filter is needed;
 * every row present IS this project's.
 */
export function dumpProjectBundle(db: DatabaseSync, projectId: string): ProjectBundle {
  assertProjectScopeRegistered(db);
  const tables: Partial<Record<ProjectScopedTable, SqliteRow[]>> = {};
  for (const table of PROJECT_SCOPED_TABLES) {
    const scope = table === "projects" ? "id = ?"
      : table === "task_attempts" || table === "task_dependencies" ? "taskId IN (SELECT id FROM tasks WHERE projectId = ?)"
      : table === "agent_runs" ? "taskAttemptId IN (SELECT id FROM task_attempts WHERE taskId IN (SELECT id FROM tasks WHERE projectId = ?))"
      : table === "office_email_notifications" ? "assignmentId IN (SELECT id FROM office_email_assignments WHERE projectId = ?)"
      : "projectId = ?";
    tables[table] = db.prepare(`SELECT * FROM ${table} WHERE ${scope}`).all(projectId) as SqliteRow[];
  }
  const projectBudgetRecords = db.prepare("SELECT * FROM budget_records WHERE scope = 'project' AND scopeId = ?").all(projectId) as SqliteRow[];

  return {
    projectId,
    schemaVersion: getSchemaVersion(db),
    updatedAt: new Date().toISOString(),
    tables,
    projectBudgetRecords,
  };
}

/**
 * Inserts every row from `bundle` into `db` (already migrated + seeded —
 * see remote-state-store.ts).
 *
 * `task_attempts.agentRunId` <-> `agent_runs.taskAttemptId` is a
 * deliberate circular foreign-key reference at the schema level (see
 * migrations/001-init.sql's comment on `task_attempts`): a real attempt
 * is inserted with `agentRunId = NULL` first, then its `agent_runs` row
 * is created, then `agentRunId` is updated to point to it — so once a
 * task has actually executed, restoring `task_attempts` (which now has
 * a real, non-null `agentRunId`) *before* the `agent_runs` row it points
 * to exists yet trips SQLite's immediate FK check. This does not depend
 * on `PROJECT_SCOPED_TABLES`' declared order — no static order can
 * satisfy a genuine cycle. `PRAGMA defer_foreign_keys = ON` (scoped to
 * this one transaction; SQLite resets it automatically at COMMIT) is
 * the correct tool for exactly this case: every row is still fully FK
 * -validated, just at COMMIT time instead of per-INSERT, so bulk-loading
 * an already-internally-consistent snapshot (it was valid when dumped,
 * by construction — see `dumpProjectBundle`) succeeds regardless of
 * insertion order, while a genuinely corrupt bundle still fails loudly
 * at COMMIT. Confirmed as the real cause via an actual GitHub Actions
 * run's stack trace, not inferred — the bug did not reproduce locally
 * because that first hydration had no executed tasks yet (every
 * `task_attempts` row, if any, still had `agentRunId = NULL`, so there
 * was nothing yet to violate).
 */
export function restoreProjectBundle(db: DatabaseSync, bundle: ProjectBundle): void {
  db.exec("PRAGMA defer_foreign_keys = ON");
  db.exec("BEGIN");
  try {
    for (const table of PROJECT_SCOPED_TABLES) {
      const rows = bundle.tables[table];
      if (!rows || rows.length === 0) continue;
      insertRows(db, table, rows);
    }
    if (bundle.projectBudgetRecords.length > 0) {
      insertRows(db, "budget_records", bundle.projectBudgetRecords);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function insertRows(db: DatabaseSync, table: string, rows: SqliteRow[]): void {
  for (const row of rows) {
    const columns = Object.keys(row);
    const placeholders = columns.map(() => "?").join(", ");
    const stmt = db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`);
    stmt.run(...columns.map((c) => row[c]));
  }
}
