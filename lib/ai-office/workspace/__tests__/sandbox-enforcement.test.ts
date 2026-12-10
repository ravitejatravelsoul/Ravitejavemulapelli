import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { createWorkspace, writeFile, getWorkspaceRootDir } from "../workspace-service.ts";
import { runCommand, startManagedProcess, isDockerAvailable } from "../command-execution-service.ts";
import { installBackendDependencies } from "../backend-dependencies.ts";

const DOCKER_SKIP = isDockerAvailable() ? false : "Requires actual Docker; mandatory in remote validation";
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "office-sandbox-enforcement-")); process.env.AI_OFFICE_WORKSPACES_ROOT = root; });
afterEach(() => { delete process.env.AI_OFFICE_WORKSPACES_ROOT; rmSync(root, { recursive: true, force: true }); });

test("network-enabled resolution cannot be repurposed to execute generated code or override ignore-scripts", async () => {
  await createWorkspace("bad-resolver");
  for (const args of [["start"], ["install", "--ignore-scripts", "--ignore-scripts=false"]]) {
    await assert.rejects(runCommand({ projectId: "bad-resolver", executable: "npm", args, allowedExecutables: ["npm"], purpose: "test", sandbox: true, dependencyResolution: true }), /requires sandboxed npm/);
  }
});

test("registry resolver rejects Git, local files and URLs before any execution", async () => {
  await createWorkspace("unsafe-deps");
  for (const version of ["file:/etc", "git+https://example.invalid/repo", "https://127.0.0.1/private"]) {
    const result = await installBackendDependencies("unsafe-deps", { dependencies: { unsafe: version } }, 1000);
    assert.equal(result.exitCode, 1); assert.match(result.stderr, /only registry/);
  }
});

test("Docker enforces non-root writable workspace, dropped capabilities, resource limits and no host mounts", { skip: DOCKER_SKIP }, async () => {
  await createWorkspace("identity");
  const proc = startManagedProcess({ projectId: "identity", executable: "node", args: ["-e", "require('fs').writeFileSync('owned.txt','ok');console.log('ID:'+require('os').hostname()+':'+process.getuid()+':'+require('fs').existsSync('/var/run/docker.sock'));setInterval(()=>{},1000)"], allowedExecutables: ["node"], purpose: "security", sandbox: true });
  let id = "";
  try {
    for (let i = 0; i < 100 && !proc.getOutput().stdout.includes("ID:"); i++) await new Promise(r => setTimeout(r, 100));
    const match = proc.getOutput().stdout.match(/ID:([a-f0-9]+):(\d+):false/);
    assert.ok(match, JSON.stringify(proc.getOutput())); id = match[1]; assert.notEqual(Number(match[2]), 0);
    const inspected = JSON.parse(execFileSync("docker", ["inspect", id], { encoding: "utf8" }))[0];
    assert.equal(inspected.HostConfig.NetworkMode, "none"); assert.equal(inspected.HostConfig.Privileged, false);
    assert.ok(inspected.HostConfig.Memory > 0); assert.ok(inspected.HostConfig.NanoCpus > 0); assert.ok(inspected.HostConfig.PidsLimit > 0);
    assert.ok(inspected.HostConfig.CapDrop.includes("ALL")); assert.ok(inspected.HostConfig.SecurityOpt.some((s: string) => s.startsWith("no-new-privileges")));
    assert.deepEqual(inspected.Mounts.map((m: { Destination: string }) => m.Destination), ["/workspace"]);
    assert.equal(readFileSync(join(getWorkspaceRootDir("identity"), "owned.txt"), "utf8"), "ok");
  } finally { await proc.stop(); }
  assert.notEqual(spawnSync("docker", ["inspect", id], { stdio: "ignore" }).status, 0, "cancellation must remove the container");
});

test("raw sockets and a child with no preload cannot reach a real host listener", { skip: DOCKER_SKIP }, async () => {
  await createWorkspace("network"); let hits = 0;
  const server = createServer(socket => { hits++; socket.end("host canary"); });
  await new Promise<void>(resolve => server.listen(0, "0.0.0.0", resolve));
  const port = (server.address() as { port: number }).port;
  const gateway = execFileSync("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" }).trim();
  try {
    const probe = `const s=require('net').connect(${port},${JSON.stringify(gateway)});s.setTimeout(800);s.on('connect',()=>{console.log('CONNECTED');s.end()});s.on('error',()=>console.log('BLOCKED'));s.on('timeout',()=>{console.log('BLOCKED');s.destroy()});`;
    const result = await runCommand({ projectId: "network", executable: "node", args: ["-e", `const r=require('child_process').spawnSync(process.execPath,['-e',${JSON.stringify(probe)}],{env:{PATH:process.env.PATH},encoding:'utf8'});process.stdout.write(r.stdout);`], allowedExecutables: ["node"], purpose: "security", sandbox: true, timeoutMs: 10000 });
    assert.equal(result.exitCode, 0, result.stderr); assert.match(result.stdout, /BLOCKED/); assert.doesNotMatch(result.stdout, /CONNECTED/); assert.equal(hits, 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("dependency lifecycle scripts execute offline, non-root, without host credentials or filesystem access", { skip: DOCKER_SKIP }, async () => {
  const id = "lifecycle"; await createWorkspace(id);
  const manifest = { name: id, version: "1.0.0", scripts: { install: "node lifecycle.cjs" } };
  await writeFile(id, "package.json", JSON.stringify(manifest));
  await writeFile(id, "lifecycle.cjs", `const fs=require('fs');let outside;try{outside=fs.readFileSync(${JSON.stringify(join(root,"host-canary.txt"))},'utf8')}catch(e){outside=e.code}fs.writeFileSync('lifecycle-proof.json',JSON.stringify({uid:process.getuid(),outside,tokenPresent:!!process.env.AI_OFFICE_REMOTE_GITHUB_TOKEN}));`);
  const { writeFileSync } = await import("node:fs"); writeFileSync(join(root, "host-canary.txt"), "synthetic host secret");
  const result = await installBackendDependencies(id, manifest, 60000);
  assert.equal(result.exitCode, 0, result.stderr);
  const proof = JSON.parse(readFileSync(join(getWorkspaceRootDir(id), "lifecycle-proof.json"), "utf8"));
  assert.notEqual(proof.uid, 0); assert.equal(proof.outside, "ENOENT"); assert.equal(proof.tokenPresent, false);
});

for (const outcome of ["success", "failure", "timeout"] as const) {
  test(`sandbox container is removed after ${outcome}`, { skip: DOCKER_SKIP }, async () => {
    await createWorkspace(outcome);
    const script = `console.log('ID:'+require('os').hostname());${outcome === "timeout" ? "setInterval(()=>{},1000)" : `process.exit(${outcome === "failure" ? 2 : 0})`}`;
    const result = await runCommand({ projectId: outcome, executable: "node", args: ["-e", script], allowedExecutables: ["node"], purpose: "security", sandbox: true, timeoutMs: 4000 });
    const id = result.stdout.match(/ID:([a-f0-9]+)/)?.[1]; assert.ok(id, result.stderr);
    assert.equal(result.timedOut, outcome === "timeout");
    if (outcome !== "timeout") assert.equal(result.exitCode, outcome === "success" ? 0 : 2);
    assert.notEqual(spawnSync("docker", ["inspect", id], { stdio: "ignore" }).status, 0);
  });
}
