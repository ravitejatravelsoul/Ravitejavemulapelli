import "server-only";
import { readFile, writeFile, createWorkspace, workspaceExists } from "../workspace/workspace-service.ts";
import { GitHubClient } from "./github-client.ts";
import { validateWorkspaceForUpload, describeUploadViolation, type WorkspaceUploadLimits } from "./workspace-upload-policy.ts";
import type { RemoteRuntimeConfig } from "./remote-state-store.ts";

/**
 * Bridges the durable `workspaces/<projectId>/` tree in the private
 * runtime repo to the LOCAL filesystem `workspace-service.ts` already
 * knows how to read/write (`resolveSafePath`, size caps, atomic writes —
 * all reused, unmodified) — the caller is expected to have already set
 * `AI_OFFICE_WORKSPACES_ROOT` to a job-local temp directory (see
 * remote-worker.ts) before calling either function here.
 *
 * V1 scope: UTF-8 text files only, matching `workspace-service.ts`'s own
 * `readFile`/`writeFile` (fs.readFile(..., "utf8")) — every deliverable
 * this system currently produces (HTML/CSS/JS/README) is text. Binary
 * asset support (images, etc.) is a real, disclosed future extension,
 * not silently unsupported.
 *
 * One GitHub Contents API call per file — fine at this system's real
 * scale (a handful of files per project); a Git Trees API bulk
 * read/write would be the next step if that ever stops being true.
 */

function client(config: RemoteRuntimeConfig): GitHubClient {
  return new GitHubClient(config);
}

interface RemoteTreeEntry {
  path: string;
  type: "file" | "dir";
}

async function listRemoteTree(gh: GitHubClient, remoteDir: string): Promise<RemoteTreeEntry[]> {
  const out: RemoteTreeEntry[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await gh.listDirectory(dir);
    if (!entries) return; // directory doesn't exist yet — a brand-new project's workspace
    for (const entry of entries) {
      if (entry.type === "dir") {
        // Real incident, Scenario B acceptance run (2026-11-29): this
        // walk used to recurse into EVERY directory unconditionally,
        // including a stray `node_modules` left by a now-fixed bug —
        // 747 files deep, burning a huge amount of API quota on a
        // single download. Never descend into a directory the upload
        // policy would deny anyway; nothing legitimate is ever lost,
        // since `uploadWorkspace` could never have put a denied
        // directory there in the first place once this same policy
        // guards it (see `validateWorkspaceForUpload` below).
        if (describeUploadViolation(entry.path) !== null) continue;
        await walk(entry.path);
      } else {
        out.push({ path: entry.path, type: "file" });
      }
    }
  }
  await walk(remoteDir);
  return out;
}

/** Downloads every file under `workspaces/<projectId>/` into the local (job-scoped) workspace directory. Safe to call for a project with no remote workspace yet — becomes a no-op. */
export async function downloadWorkspace(config: RemoteRuntimeConfig, projectId: string): Promise<void> {
  const gh = client(config);
  const remoteRoot = `workspaces/${projectId}`;
  const entries = await listRemoteTree(gh, remoteRoot);
  if (entries.length === 0) return;

  if (!workspaceExists(projectId)) await createWorkspace(projectId);

  for (const entry of entries) {
    const relativePath = entry.path.slice(remoteRoot.length + 1);
    const file = await gh.getFile(entry.path);
    if (!file) continue; // raced with a delete — skip, not fatal
    await writeFile(projectId, relativePath, file.content);
  }
}

export interface UploadWorkspaceResult {
  filesUploaded: number;
  /** Real files present locally but excluded from upload by workspace-upload-policy.ts — never silently uploaded, never a reason to fail the whole upload by themselves. */
  filesDenied: number;
}

/**
 * Uploads every local (job-scoped) workspace file for `projectId` back
 * to `workspaces/<projectId>/`, creating or updating each as needed.
 *
 * Always validates the ENTIRE workspace against workspace-upload-
 * policy.ts FIRST — see that module's own docblock for the real
 * incident this independent second layer exists for. A policy
 * violation (too many files, a file/total over its size cap) refuses
 * the WHOLE upload (never a partial one); an individually denied file
 * (node_modules, a credential-shaped filename) is simply excluded from
 * what gets uploaded, never a reason to fail an otherwise-healthy
 * upload.
 */
export async function uploadWorkspace(config: RemoteRuntimeConfig, projectId: string, limits?: WorkspaceUploadLimits): Promise<UploadWorkspaceResult> {
  if (!workspaceExists(projectId)) return { filesUploaded: 0, filesDenied: 0 };

  const validation = await validateWorkspaceForUpload(projectId, limits);
  if (!validation.ok) {
    throw new WorkspaceUploadPolicyError(validation.reason!, validation.denied);
  }

  const gh = client(config);
  let filesUploaded = 0;

  for (const relativePath of validation.allowed) {
    const content = await readFile(projectId, relativePath);
    const remotePath = `workspaces/${projectId}/${relativePath}`;
    const existing = await gh.getFile(remotePath);
    if (existing && existing.content === content) continue; // unchanged — skip the write, saves an API call and a no-op commit
    await gh.putFile(remotePath, content, {
      message: `chore(workspace): ${existing ? "update" : "add"} ${projectId}/${relativePath}`,
      expectedSha: existing?.sha,
    });
    filesUploaded += 1;
  }

  return { filesUploaded, filesDenied: validation.denied.length };
}

export class WorkspaceUploadPolicyError extends Error {
  readonly denied: Array<{ path: string; reason: string }>;
  constructor(reason: string, denied: Array<{ path: string; reason: string }>) {
    super(`Workspace upload refused: ${reason}`);
    this.name = "WorkspaceUploadPolicyError";
    this.denied = denied;
  }
}
