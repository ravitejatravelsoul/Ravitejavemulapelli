-- Token-aware execution & acceptance-gate closure (2026-12-01).
--
-- acceptance_criteria: a project's REQUIRED/INFERRED/OPTIONAL/DEFERRED
-- deliverable list, explicit and machine-checkable, instead of only
-- living inside a free-text "requirements" artifact's prose. QA checks
-- each one explicitly (recorded as its own test_results row, joined
-- back here by criterionKey) and release readiness requires every
-- REQUIRED criterion to have real passing evidence — closing the gap
-- where a structurally-valid but functionally incomplete app (Scenario
-- B's missing edit endpoint/validation, Scenario C's hardcoded single
-- trip) could reach READY_FOR_REVIEW on QA's structural checks alone.
CREATE TABLE acceptance_criteria (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES projects (id),
  taskId TEXT REFERENCES tasks (id),
  criterionKey TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('required', 'inferred', 'optional', 'deferred')),
  createdAt INTEGER NOT NULL
);
CREATE INDEX idx_acceptance_criteria_projectId ON acceptance_criteria (projectId);
CREATE UNIQUE INDEX idx_acceptance_criteria_project_key ON acceptance_criteria (projectId, criterionKey);

-- Adaptive task decomposition: when a development task's real,
-- already-shrunk context still cannot fit under a free-tier provider's
-- real per-request token quota, it is split into sequential,
-- dependency-ordered work-package tasks (ordinary rows in this same
-- `tasks` table) instead of failing outright. Both columns are
-- additive and NULL for every task that was never decomposed/is not a
-- work package — no existing row, query, or status semantic changes.
ALTER TABLE tasks ADD COLUMN decomposedIntoTaskIds TEXT;
ALTER TABLE tasks ADD COLUMN workPackage TEXT;
