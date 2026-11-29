import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile, createWorkspace } from "../workspace/workspace-service.ts";
import { describeUploadViolation, filterUploadableFiles, validateWorkspaceForUpload, DEFAULT_WORKSPACE_UPLOAD_LIMITS } from "./workspace-upload-policy.ts";

/**
 * Real incident, Scenario B acceptance run (2026-11-27): 747
 * `node_modules` files, accidentally written into a project's real
 * workspace by a now-fixed bug, got uploaded one at a time to the
 * runtime repo before the job hung and died. This is the independent
 * second layer that must refuse that upload even if the scratch-
 * workspace isolation that normally prevents it were to regress.
 */

let workspaceRoot: string;
beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "ai-office-upload-policy-test-"));
  process.env.AI_OFFICE_WORKSPACES_ROOT = workspaceRoot;
});
afterEach(() => {
  delete process.env.AI_OFFICE_WORKSPACES_ROOT;
  rmSync(workspaceRoot, { recursive: true, force: true });
});

test("describeUploadViolation denies node_modules wherever it appears in a path", () => {
  assert.ok(describeUploadViolation("node_modules/express/index.js"));
  assert.ok(describeUploadViolation("server/node_modules/foo.js"));
  assert.equal(describeUploadViolation("my-node_modules-helper.js"), null, "a filename that merely CONTAINS the substring, not a real path segment, must not be denied");
});

test("describeUploadViolation denies credential-shaped filenames", () => {
  assert.ok(describeUploadViolation(".env"));
  assert.ok(describeUploadViolation(".env.production"));
  assert.ok(describeUploadViolation("secrets/private.pem"));
  assert.ok(describeUploadViolation("id.key"));
  assert.ok(describeUploadViolation(".npmrc"));
});

test("describeUploadViolation denies path traversal and absolute paths", () => {
  assert.ok(describeUploadViolation("../outside.txt"));
  assert.ok(describeUploadViolation("a/../../b.txt"));
  assert.ok(describeUploadViolation("/etc/passwd"));
  assert.ok(describeUploadViolation("C:\\Windows\\system32"));
});

test("describeUploadViolation allows every ordinary deliverable file this office actually produces", () => {
  for (const p of ["index.html", "script.js", "style.css", "package.json", "server.js", "src/components/App.jsx", "README.md"]) {
    assert.equal(describeUploadViolation(p), null, `"${p}" must be a real, uploadable deliverable file`);
  }
});

test("filterUploadableFiles splits a real mixed file list into allowed/denied correctly", () => {
  const { allowed, denied } = filterUploadableFiles(["index.html", "node_modules/express/index.js", "node_modules/.package-lock.json", "server.js", ".env"]);
  assert.deepEqual(allowed, ["index.html", "server.js"]);
  assert.equal(denied.length, 3);
  assert.ok(denied.every((d) => d.reason.length > 0));
});

test("validateWorkspaceForUpload denies node_modules entries while keeping real source files uploadable — the exact Scenario B shape", async () => {
  const id = "polluted-project";
  await writeFile(id, "index.html", "<html></html>");
  await writeFile(id, "package.json", "{}");
  await writeFile(id, "server.js", "console.log('hi')");
  // Simulate the real incident: node_modules landed in the real workspace.
  await writeFile(id, "node_modules/express/index.js", "module.exports = {};");
  await writeFile(id, "node_modules/express/package.json", '{"name":"express"}');

  const result = await validateWorkspaceForUpload(id);

  assert.equal(result.ok, true, "the overall upload must not be refused just because SOME files are denied");
  assert.deepEqual(result.allowed.sort(), ["index.html", "package.json", "server.js"]);
  assert.equal(result.denied.length, 2);
  assert.ok(result.denied.every((d) => d.path.startsWith("node_modules/")));
});

test("validateWorkspaceForUpload refuses the WHOLE upload (all-or-nothing) when the allowed file count exceeds the limit", async () => {
  const id = "too-many-files-project";
  for (let i = 0; i < 5; i++) {
    await writeFile(id, `file-${i}.txt`, "x");
  }
  const result = await validateWorkspaceForUpload(id, { ...DEFAULT_WORKSPACE_UPLOAD_LIMITS, maxFiles: 3 });
  assert.equal(result.ok, false);
  assert.match(result.reason!, /exceeds the per-upload limit/);
});

test("validateWorkspaceForUpload refuses the whole upload when a single file exceeds the per-file byte limit", async () => {
  const id = "huge-file-project";
  await writeFile(id, "huge.txt", "x".repeat(1000));
  const result = await validateWorkspaceForUpload(id, { ...DEFAULT_WORKSPACE_UPLOAD_LIMITS, maxFileBytes: 100 });
  assert.equal(result.ok, false);
  assert.match(result.reason!, /over the per-file limit/);
});

test("validateWorkspaceForUpload refuses the whole upload when total content exceeds the aggregate byte limit", async () => {
  const id = "total-too-big-project";
  await writeFile(id, "a.txt", "x".repeat(600));
  await writeFile(id, "b.txt", "x".repeat(600));
  const result = await validateWorkspaceForUpload(id, { ...DEFAULT_WORKSPACE_UPLOAD_LIMITS, maxFileBytes: 10_000, maxTotalBytes: 1000 });
  assert.equal(result.ok, false);
  assert.match(result.reason!, /total upload limit/);
});

test("validateWorkspaceForUpload PASSes for an empty/nonexistent workspace — nothing to refuse", async () => {
  const id = "never-created-project";
  const result = await validateWorkspaceForUpload(id);
  assert.equal(result.ok, true);
  assert.deepEqual(result.allowed, []);
});

test("createWorkspace + an ordinary small real app stays well within every default limit", async () => {
  const id = "ordinary-real-app";
  await createWorkspace(id);
  await writeFile(id, "index.html", "<html><body><h1>Hi</h1></body></html>");
  await writeFile(id, "script.js", "console.log('ok');");
  await writeFile(id, "style.css", "body { margin: 0; }");
  const result = await validateWorkspaceForUpload(id);
  assert.equal(result.ok, true);
  assert.equal(result.denied.length, 0);
});
