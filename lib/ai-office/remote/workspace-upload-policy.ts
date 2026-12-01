import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { listFiles, getFileSize, readFile } from "../workspace/workspace-service.ts";
import { listWorkspaceFileRecords, deleteWorkspaceFileRecord } from "../domain/workspace.ts";

/**
 * Real incident, Scenario B acceptance run (2026-11-27): a real `npm
 * install` running directly in a project's real, GitHub-synced
 * workspace wrote ~750 `node_modules` files into it, and
 * `uploadWorkspace` (remote-workspace-sync.ts) — which has no concept
 * of "this doesn't belong in a deliverable" — tried to upload every
 * single one of them individually, hanging for the rest of the job and
 * getting killed by GitHub Actions' own 15-minute timeout. That root
 * cause is fixed separately (backend-verification.ts's scratch-
 * workspace isolation), but relying on a single isolation mechanism to
 * be the ONLY thing standing between a workspace and a disastrous
 * upload is fragile — this is the independent, second layer: an
 * explicit allowlist-by-exclusion policy `uploadWorkspace` enforces on
 * every call, regardless of how a denied file got into the workspace.
 * Deliberately NOT based on `.gitignore` (a project's own `.gitignore`,
 * if a generated deliverable ever wrote one, is untrusted content from
 * this environment's own threat model — see command-execution-
 * service.ts's "generated code is untrusted" principle elsewhere in
 * this codebase — and must never be the thing deciding what reaches
 * the owner's real GitHub repo).
 */

/** Directory names that must never be uploaded, wherever they appear in a path — build/dependency/cache artifacts this office's own "no build step" contract (structured-output-contract.ts) never legitimately produces. */
const DENIED_PATH_SEGMENTS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".next",
  ".turbo",
  ".cache",
  ".nyc_output",
  "dist",
  "build",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".vercel",
]);

/** Filenames/extensions that are either credentials or never meaningfully a reviewable deliverable file. */
const DENIED_FILENAME_PATTERN = /(^|\.)env(\.[A-Za-z0-9_-]+)?$|\.(pem|key|p12|pfx|crt|der)$|^\.npmrc$|^\.netrc$|^\.aws$/i;

export interface WorkspaceUploadViolation {
  path: string;
  reason: string;
}

/** Null (not a violation) when `relativePath` is safe to upload; otherwise the specific, human-readable reason it was denied. Deliberately does not touch the filesystem — pure string policy, trivially unit-testable and reusable by anything that needs to pre-check a path before ever reading its content. */
export function describeUploadViolation(relativePath: string): string | null {
  if (relativePath.length === 0) return "empty path";
  if (relativePath.includes("\0")) return "contains a null byte";
  if (relativePath.startsWith("/") || relativePath.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(relativePath)) return "absolute path";
  const segments = relativePath.split(/[\\/]/);
  if (segments.some((seg) => seg === "..")) return "path traversal segment (..)";
  for (const seg of segments) {
    if (DENIED_PATH_SEGMENTS.has(seg.toLowerCase())) return `denied directory segment "${seg}"`;
  }
  const basename = segments[segments.length - 1] ?? "";
  if (DENIED_FILENAME_PATTERN.test(basename)) return `denied filename pattern "${basename}" (credential or dependency-manager file)`;
  return null;
}

export function filterUploadableFiles(paths: string[]): { allowed: string[]; denied: WorkspaceUploadViolation[] } {
  const allowed: string[] = [];
  const denied: WorkspaceUploadViolation[] = [];
  for (const path of paths) {
    const violation = describeUploadViolation(path);
    if (violation) denied.push({ path, reason: violation });
    else allowed.push(path);
  }
  return { allowed, denied };
}

export interface WorkspaceUploadLimits {
  /** A real deliverable this office produces (static HTML/CSS/JS, or a small Node backend with no node_modules ever committed) is never more than a few dozen files — generous headroom, not a guess at "the biggest possible legitimate project." */
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
}
export const DEFAULT_WORKSPACE_UPLOAD_LIMITS: WorkspaceUploadLimits = {
  maxFiles: 300,
  maxTotalBytes: 20 * 1024 * 1024,
  maxFileBytes: 5 * 1024 * 1024,
};

export interface WorkspaceUploadValidation {
  ok: boolean;
  allowed: string[];
  denied: WorkspaceUploadViolation[];
  totalBytes: number;
  /** Set only when `ok` is false — the one, specific reason the ENTIRE upload is refused (never a partial "upload what you can"). */
  reason?: string;
}

/**
 * The pre-upload validation gate `uploadWorkspace` always runs before
 * writing anything. All-or-nothing by design: if ANY limit is
 * exceeded, `ok` is false and the caller must upload nothing at all
 * this cycle — a partial upload driven by a policy violation would
 * just be a different, quieter version of the same "something's
 * wrong, proceed anyway" failure mode this whole policy exists to
 * prevent. Denied individual files (node_modules, credentials, etc.)
 * are a separate, independent concept: they are silently excluded from
 * `allowed` and never block an otherwise-healthy upload by themselves.
 */
export async function validateWorkspaceForUpload(
  projectId: string,
  limits: WorkspaceUploadLimits = DEFAULT_WORKSPACE_UPLOAD_LIMITS,
): Promise<WorkspaceUploadValidation> {
  const all = await listFiles(projectId);
  const { allowed, denied } = filterUploadableFiles(all);

  if (allowed.length > limits.maxFiles) {
    return { ok: false, allowed, denied, totalBytes: 0, reason: `${allowed.length} allowed file(s) exceeds the per-upload limit of ${limits.maxFiles} — refusing to upload any of them until the workspace is smaller` };
  }

  let totalBytes = 0;
  for (const path of allowed) {
    const size = await getFileSize(projectId, path);
    if (size > limits.maxFileBytes) {
      return { ok: false, allowed, denied, totalBytes, reason: `"${path}" is ${size} bytes, over the per-file limit of ${limits.maxFileBytes}` };
    }
    totalBytes += size;
    if (totalBytes > limits.maxTotalBytes) {
      return { ok: false, allowed, denied, totalBytes, reason: `workspace content exceeds the total upload limit of ${limits.maxTotalBytes} bytes` };
    }
  }

  return { ok: true, allowed, denied, totalBytes };
}

export interface ReconciliationResult {
  /** Rows removed because their path violates the same denylist applyFileOperations now enforces at write time — a leftover from before that enforcement existed. */
  removedProhibited: string[];
  /** Rows removed because the file they reference no longer exists on the real, synced workspace at all — orphaned metadata, not a prohibited path. */
  removedMissing: string[];
}

/**
 * Real incident (2026-11-29): a `workspace_files` row recorded for a
 * path that got written before `applyFileOperations` enforced this
 * same denylist survived an unrelated cleanup of the actual file,
 * and crashed every later cycle that needed it for real AI-call
 * context (context-budget-manager.ts's `selectAndReadFiles` reads
 * this table, not a live filesystem walk). That one row was fixed by
 * hand, once, for one project — this is the generic version: run for
 * ANY project, on every cycle, after its real files are already on
 * local disk (post-`downloadWorkspace`), so a stale or prohibited
 * record is reconciled away automatically, with no owner action and
 * no per-project script. Removing a row here never touches the real
 * file (there either isn't one, or it's one `applyFileOperations`
 * would refuse to let exist going forward anyway) — this only ever
 * makes the DB's own bookkeeping consistent with reality.
 */
export async function reconcileStaleWorkspaceFileRecords(db: DatabaseSync, projectId: string): Promise<ReconciliationResult> {
  const removedProhibited: string[] = [];
  const removedMissing: string[] = [];
  for (const record of listWorkspaceFileRecords(db, projectId)) {
    if (describeUploadViolation(record.path) !== null) {
      deleteWorkspaceFileRecord(db, projectId, record.path);
      removedProhibited.push(record.path);
      continue;
    }
    try {
      await readFile(projectId, record.path);
    } catch {
      deleteWorkspaceFileRecord(db, projectId, record.path);
      removedMissing.push(record.path);
    }
  }
  return { removedProhibited, removedMissing };
}
