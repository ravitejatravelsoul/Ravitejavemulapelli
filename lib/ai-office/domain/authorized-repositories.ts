import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

/**
 * Owner-maintained allowlist of repositories an email assignment may
 * target for an "existing project enhancement" (spec §4.5). Empty by
 * default — an email naming a repository not in this table can never be
 * resolved to a real target; see email-assignment-service.ts's
 * resolution logic, which treats "not found here" as a clarification
 * case, never a silent guess.
 */
export interface AuthorizedRepositoryRow {
  id: string;
  fullName: string;
  defaultBranch: string;
  purpose: string | null;
  active: 0 | 1;
  addedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

export function addAuthorizedRepository(
  db: DatabaseSync,
  input: { fullName: string; defaultBranch?: string; purpose?: string | null; addedBy?: string | null },
): AuthorizedRepositoryRow {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    `INSERT INTO authorized_repositories (id, fullName, defaultBranch, purpose, active, addedBy, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(id, input.fullName, input.defaultBranch ?? "main", input.purpose ?? null, input.addedBy ?? null, now, now);
  return getAuthorizedRepository(db, id) as AuthorizedRepositoryRow;
}

export function getAuthorizedRepository(db: DatabaseSync, id: string): AuthorizedRepositoryRow | undefined {
  return db.prepare("SELECT * FROM authorized_repositories WHERE id = ?").get(id) as AuthorizedRepositoryRow | undefined;
}

/** The exact lookup an email's target-repository text resolves through — case-sensitive, exact-match only, and only among `active` rows, never a fuzzy/partial match that could resolve to the wrong repository. */
export function findActiveAuthorizedRepositoryByFullName(db: DatabaseSync, fullName: string): AuthorizedRepositoryRow | undefined {
  return db.prepare("SELECT * FROM authorized_repositories WHERE fullName = ? AND active = 1").get(fullName) as
    | AuthorizedRepositoryRow
    | undefined;
}

export function listAuthorizedRepositories(db: DatabaseSync): AuthorizedRepositoryRow[] {
  return db.prepare("SELECT * FROM authorized_repositories ORDER BY createdAt DESC").all() as unknown as AuthorizedRepositoryRow[];
}

export function setAuthorizedRepositoryActive(db: DatabaseSync, id: string, active: boolean): AuthorizedRepositoryRow {
  db.prepare("UPDATE authorized_repositories SET active = ?, updatedAt = ? WHERE id = ?").run(active ? 1 : 0, Date.now(), id);
  return getAuthorizedRepository(db, id) as AuthorizedRepositoryRow;
}
