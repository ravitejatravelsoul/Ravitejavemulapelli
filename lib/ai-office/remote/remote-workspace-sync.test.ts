import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile, listFiles } from "../workspace/workspace-service.ts";
import { uploadWorkspace, downloadWorkspace, WorkspaceUploadPolicyError } from "./remote-workspace-sync.ts";

/**
 * Real incident, Scenario B acceptance run (2026-11-27): 747
 * node_modules files accidentally written into a real, GitHub-synced
 * workspace got uploaded one at a time before the job hung. These
 * tests exercise the REAL uploadWorkspace/downloadWorkspace functions
 * (not just the policy module in isolation) against a mocked GitHub
 * API, proving the policy is actually wired in, end to end — no real
 * network, no real GitHub repo.
 */

let workspaceRoot: string;
let originalFetch: typeof fetch;
const config = { token: "test-token", owner: "owner", repo: "repo", branch: "main" };

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "ai-office-workspace-sync-test-"));
  process.env.AI_OFFICE_WORKSPACES_ROOT = workspaceRoot;
  originalFetch = globalThis.fetch;
});
afterEach(() => {
  delete process.env.AI_OFFICE_WORKSPACES_ROOT;
  rmSync(workspaceRoot, { recursive: true, force: true });
  globalThis.fetch = originalFetch;
});

test("uploadWorkspace refuses to upload node_modules even when it is somehow present in the real workspace — and still uploads the real source files", async () => {
  const id = "polluted-real-workspace";
  await writeFile(id, "index.html", "<html></html>");
  await writeFile(id, "node_modules/express/index.js", "module.exports = {};");

  const putCalls: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = decodeURIComponent(String(url));
    if (init?.method === "PUT") {
      putCalls.push(path);
      return Response.json({ content: { sha: "new-sha" } });
    }
    // GET existing file — report "doesn't exist yet" for everything.
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const result = await uploadWorkspace(config, id);

  assert.equal(result.filesUploaded, 1, "only the real source file is uploaded");
  assert.equal(result.filesDenied, 1, "node_modules is counted as denied, not silently dropped without a trace");
  assert.ok(putCalls.some((p) => p.includes("index.html")));
  assert.ok(!putCalls.some((p) => p.includes("node_modules")), "node_modules must NEVER reach a real PUT call");
});

test("uploadWorkspace throws WorkspaceUploadPolicyError and makes ZERO PUT calls when the workspace exceeds a configured limit", async () => {
  const id = "oversized-real-workspace";
  for (let i = 0; i < 5; i++) await writeFile(id, `file-${i}.txt`, "x");

  let putCalls = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") putCalls += 1;
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await assert.rejects(uploadWorkspace(config, id, { maxFiles: 3, maxTotalBytes: 10_000, maxFileBytes: 10_000 }), WorkspaceUploadPolicyError);
  assert.equal(putCalls, 0, "an all-or-nothing policy refusal must upload nothing at all, not a partial set");
});

test("downloadWorkspace never descends into a remote node_modules directory, even if one somehow exists in the runtime repo", async () => {
  const id = "polluted-remote-workspace";
  let nodeModulesListed = false;

  globalThis.fetch = (async (url: string) => {
    const path = decodeURIComponent(String(url));
    if (path.includes(`/contents/workspaces/${id}?`)) {
      return Response.json([
        { path: `workspaces/${id}/index.html`, type: "file" },
        { path: `workspaces/${id}/node_modules`, type: "dir" },
      ]);
    }
    if (path.includes(`/contents/workspaces/${id}/node_modules`)) {
      nodeModulesListed = true;
      return Response.json([{ path: `workspaces/${id}/node_modules/express`, type: "dir" }]);
    }
    if (path.includes(`/contents/workspaces/${id}/index.html`)) {
      return Response.json({ content: Buffer.from("<html></html>").toString("base64"), encoding: "base64", sha: "s1" });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await downloadWorkspace(config, id);

  assert.equal(nodeModulesListed, false, "the walk must never even request the node_modules directory's own contents");
  const files = await listFiles(id);
  assert.deepEqual(files, ["index.html"]);
});
