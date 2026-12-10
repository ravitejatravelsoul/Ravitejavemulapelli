import "server-only";
import { cpSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createWorkspace, getWorkspaceRootDir, writeFile } from "./workspace-service.ts";
import { runCommand, type RunCommandResult } from "./command-execution-service.ts";

/** A network-enabled resolver never mounts source code, scripts or .npmrc.
 * Only registry package names/versions reach trusted npm, with scripts and Git
 * disabled. Actual dependency/root lifecycle code runs later with network=none. */
export async function installBackendDependencies(projectId: string, manifest: unknown, timeoutMs: number): Promise<RunCommandResult> {
  const startedAt = Date.now();
  const pkg = manifest as Record<string, unknown>;
  const clean: Record<string, unknown> = { name: "office-isolated-install", version: "1.0.0", private: true };
  for (const key of ["dependencies", "optionalDependencies"]) {
    const deps = pkg[key];
    if (deps === undefined) continue;
    if (!deps || typeof deps !== "object" || Array.isArray(deps) || Object.entries(deps).some(([name, version]) =>
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || typeof version !== "string" || !/^[a-zA-Z0-9.*^~<>=|+\- ]+$/.test(version))) {
      return { exitCode: 1, signal: null, stdout: "", stderr: "Dependency resolution refused: only registry package names and version ranges are permitted; Git, local paths, URLs and executable manifest options are not.", timedOut: false, truncated: false, startedAt, finishedAt: Date.now() };
    }
    clean[key] = deps;
  }
  const resolverId = `${projectId}-deps-${randomUUID().slice(0, 8)}`;
  await createWorkspace(resolverId);
  const resolverRoot = getWorkspaceRootDir(resolverId), targetRoot = getWorkspaceRootDir(projectId);
  try {
    await writeFile(resolverId, "package.json", JSON.stringify(clean));
    const resolved = await runCommand({ projectId: resolverId, executable: "npm", allowedExecutables: ["npm"],
      args: ["install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--cache", "/tmp/office-registry-cache"],
      purpose: "resolve registry dependencies without executing generated code", sandbox: true, dependencyResolution: true, timeoutMs });
    if (resolved.exitCode !== 0) return resolved;
    const modules = join(resolverRoot, "node_modules");
    if (existsSync(modules)) cpSync(modules, join(targetRoot, "node_modules"), { recursive: true, verbatimSymlinks: true });
    return await runCommand({ projectId, executable: "npm", allowedExecutables: ["npm"],
      args: ["rebuild", "--offline", "--no-audit", "--no-fund", "--cache", "/tmp/office-lifecycle-cache", "--nodedir=/usr/local"],
      purpose: "run isolated dependency lifecycle scripts without network", sandbox: true, timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)) });
  } finally { rmSync(resolverRoot, { recursive: true, force: true }); }
}
