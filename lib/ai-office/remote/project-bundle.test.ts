import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createProjectWithIdea } from "../domain/projects.ts";
import { createTask } from "../domain/tasks.ts";
import { recordAcceptanceCriterion, listAcceptanceCriteriaForProject } from "../domain/acceptance-criteria.ts";
import { recordEvent } from "../domain/events.ts";
import { hydrateEphemeralDb, REMOTE_SYNTHETIC_OWNER_ID } from "./remote-state-store.ts";
import { dumpProjectBundle, PROJECT_SCOPED_TABLES } from "./project-bundle.ts";

const EMPTY_OFFICE_STATE = {
  state: "OPEN" as const,
  changedAt: null,
  changedBy: null,
  reason: null,
  officeBudget: { capUsd: 100, warnAtPercent: 80 },
  updatedAt: new Date().toISOString(),
};

/**
 * Real incident (2026-12-01): migration 018 added the acceptance_criteria
 * table, but PROJECT_SCOPED_TABLES (the explicit list this module's own
 * docblock says to update "when a new migration introduces one") was
 * never updated. The table worked perfectly in-process (every local unit
 * test, which hydrates and reads from the SAME db instance, passed) but
 * every row written during a real remote worker cycle was silently
 * discarded the moment that cycle's own dumpProjectBundle ran, before
 * ever reaching GitHub storage — confirmed live: a real Scenario D
 * product-owner run recorded a real, passing acceptance-criteria gate
 * result in-process, then showed zero criteria on the very next read of
 * the persisted bundle. No existing test exercised a real dump+restore
 * round-trip at all, so this had no chance to be caught before a live
 * run surfaced it. These tests close that gap generically, for every
 * table this module declares, not just the one that actually broke.
 */

describe("project bundle dump/restore round-trip", () => {
  test("a future project-scoped table cannot silently disappear from remote persistence", () => {
    const db = hydrateEphemeralDb(EMPTY_OFFICE_STATE, null);
    try {
      db.exec("CREATE TABLE future_project_data(id TEXT PRIMARY KEY, projectId TEXT REFERENCES projects(id))");
      assert.throws(() => dumpProjectBundle(db, "test"), /future_project_data/);
    } finally { db.close(); }
  });

  test("dumping a project from a multi-project database never exports another project's rows", () => {
    const db = hydrateEphemeralDb(EMPTY_OFFICE_STATE, null);
    try {
      const first = createProjectWithIdea(db, { title: "First", rawIdeaText: "First", ownerId: REMOTE_SYNTHETIC_OWNER_ID }).project;
      const second = createProjectWithIdea(db, { title: "Other", rawIdeaText: "Other", ownerId: REMOTE_SYNTHETIC_OWNER_ID }).project;
      createTask(db, { projectId: first.id, roleId: "product-owner", title: "first task" });
      createTask(db, { projectId: second.id, roleId: "product-owner", title: "other task" });
      const bundle = dumpProjectBundle(db, first.id);
      assert.deepEqual(bundle.tables.projects?.map(p => p.id), [first.id]);
      assert.ok(bundle.tables.tasks?.every(task => task.projectId === first.id));
    } finally { db.close(); }
  });

  test("acceptance_criteria rows survive a real dump + restore round-trip (the exact real incident)", () => {
    // Mirrors a real remote worker cycle exactly: a brand-new project's
    // first cycle hydrates with bundle=null (see hydrateEphemeralDb's own
    // docblock), so the source db here must too — not a local-mode
    // createTestDb(), whose owner row has a different id than the one
    // real Remote Mode cycles always use (REMOTE_SYNTHETIC_OWNER_ID).
    const source = hydrateEphemeralDb(EMPTY_OFFICE_STATE, null);
    const { project } = createProjectWithIdea(source, { title: "Bundle round-trip test", rawIdeaText: "Build something.", ownerId: REMOTE_SYNTHETIC_OWNER_ID });
    const task = createTask(source, { projectId: project.id, roleId: "product-owner", title: "Define requirements" });
    recordAcceptanceCriterion(source, { projectId: project.id, taskId: task.id, criterionKey: "add-note", description: "A person can add a note.", category: "required" });
    recordAcceptanceCriterion(source, { projectId: project.id, taskId: task.id, criterionKey: "theme-toggle", description: "A dark-mode toggle.", category: "optional" });

    const bundle = dumpProjectBundle(source, project.id);
    assert.ok((bundle.tables.acceptance_criteria?.length ?? 0) >= 2, "the dumped bundle must actually contain the acceptance_criteria rows");

    const fresh = hydrateEphemeralDb(EMPTY_OFFICE_STATE, bundle);

    const restored = listAcceptanceCriteriaForProject(fresh, project.id);
    assert.equal(restored.length, 2);
    assert.ok(restored.some((c) => c.criterionKey === "add-note" && c.category === "required"));
    assert.ok(restored.some((c) => c.criterionKey === "theme-toggle" && c.category === "optional"));
    source.close();
    fresh.close();
  });

  test("every table PROJECT_SCOPED_TABLES declares round-trips its row COUNT exactly, for whichever tables a real project lifecycle actually populates", () => {
    const source = hydrateEphemeralDb(EMPTY_OFFICE_STATE, null);
    const { project } = createProjectWithIdea(source, { title: "Bundle round-trip test", rawIdeaText: "Build something.", ownerId: REMOTE_SYNTHETIC_OWNER_ID });
    const task = createTask(source, { projectId: project.id, roleId: "product-owner", title: "Define requirements" });
    recordAcceptanceCriterion(source, { projectId: project.id, taskId: task.id, criterionKey: "k", description: "d", category: "required" });
    recordEvent(source, { projectId: project.id, type: "test.event", payload: {}, actor: "test" });

    const bundle = dumpProjectBundle(source, project.id);

    const fresh = hydrateEphemeralDb(EMPTY_OFFICE_STATE, bundle);

    for (const table of PROJECT_SCOPED_TABLES) {
      const dumped = bundle.tables[table]?.length ?? 0;
      const restoredCount = (fresh.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
      assert.equal(restoredCount, dumped, `table "${table}": dumped ${dumped} row(s) but restored ${restoredCount} — a table present in PROJECT_SCOPED_TABLES must round-trip exactly`);
    }
    // Real, generic proof this test isn't vacuous for the one table the
    // real incident was about — if this ever drops to 0, this test
    // would stop actually exercising the round-trip it claims to.
    assert.ok((bundle.tables.acceptance_criteria?.length ?? 0) > 0);
    assert.ok((bundle.tables.tasks?.length ?? 0) > 0);
    assert.ok((bundle.tables.messages_events?.length ?? 0) > 0);
    source.close();
    fresh.close();
  });
});
