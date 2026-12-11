import "server-only";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile, workspaceExists, getWorkspaceRootDir, createWorkspace, listFiles, writeFile } from "./workspace-service.ts";
import { startManagedProcess, type ManagedProcess } from "./command-execution-service.ts";
import { installBackendDependencies } from "./backend-dependencies.ts";
import { executeCriterionProbes, type CriterionVerification } from "./criterion-probes.ts";

/**
 * Real gap closure (2026-11-30): the generated backend's own `node`
 * process had no outbound network restriction at all — see
 * network-guard-preload.cjs's own docblock for exactly what this
 * closes and why it must be a separate, standalone file rather than
 * an import of network-isolation.ts. Resolved once, relative to this
 * module's own real file location, so it works identically regardless
 * of which directory `npm start` is actually invoked from.
 *
 * Forward slashes always, even on Windows: a real test on this real
 * Windows machine found that `NODE_OPTIONS`'s own whitespace-aware
 * parsing (independent of any shell) treats a backslash as an escape
 * character, silently eating every one of them from a native
 * Windows path before `--require` ever sees it. Node resolves forward
 * slashes identically to backslashes on Windows, so this never loses
 * anything — it just avoids a character NODE_OPTIONS can't carry.
 */
const NETWORK_GUARD_PRELOAD_PATH = fileURLToPath(new URL("./network-guard-preload.cjs", import.meta.url)).replace(/\\/g, "/");
/** Where the preload file above is bind-mounted inside the sandbox container — the host path has no meaning in there, so NODE_OPTIONS must reference this fixed container path instead when sandboxed. */
const SANDBOX_NETWORK_GUARD_PRELOAD_CONTAINER_PATH = "/opt/network-guard-preload.cjs";

/**
 * Real full-stack execution, step 1 (Priority 0 #8) — until now, a
 * `backend-developer` task's deliverable was written to the workspace
 * and then NEVER ACTUALLY RUN: `qa-browser-verification.ts` only ever
 * starts a static file server and drives a browser against it, which
 * says nothing about whether generated server code even starts, let
 * alone whether it answers a real request. This closes that specific
 * gap — proving the backend is a real, runnable process that binds a
 * real port and responds to a real HTTP request — using the same
 * sandboxed, no-shell process execution `command-execution-service.ts`
 * already provides for everything else in this codebase.
 *
 * Deliberately NOT yet a full API/DB/integration test battery (that
 * needs its own documented request/response contract, which is a
 * separate, later increment) — this only proves the one thing nothing
 * in this codebase could prove at all before: the backend is really
 * alive. Bounded, isolated, and self-cleaning: a fresh ephemeral port,
 * a fresh scratch directory for this run's own SQLite file (never a
 * real persisted DB), and the process is always stopped before this
 * function returns, success or failure.
 *
 * The health path defaults to GET /__office_health — a real, required
 * contract (see structured-output-contract.ts's backend-developer
 * instructions) rather than the deliverable's own root route, which may
 * not exist at all for a pure API backend. A plain 200 from a
 * deliverable's own real route would only prove the HTTP server is
 * alive, not that it's wired to its own data store; this convention
 * additionally gets a real {"dbConnected": true|false} signal when the
 * product reports one.
 *
 * Real OS-level boundary (2026-12-02): both `npm install` and the
 * started backend itself now always run with `sandbox: true` (see
 * command-execution-service.ts's own docblock) — a real, disposable
 * Docker container with ONLY this verification's own scratch workspace
 * bind-mounted, nothing else of the host filesystem reachable, and
 * bounded memory/cpu/pid limits. This closes the filesystem side of
 * what used to be a disclosed, unresolved gap (see
 * runtime-security.test.ts's real boundary test for the live canary-
 * file proof). Outbound NETWORK access is a separate concern, covered
 * by network-guard-preload.cjs (bind-mounted into the container at a
 * fixed path — see SANDBOX_NETWORK_GUARD_PRELOAD_CONTAINER_PATH above)
 * as defense-in-depth alongside Docker's own network namespace. If no
 * real sandbox is available on whatever host this runs on (Docker
 * absent or unreachable), `startVerifiedBackend` refuses to run
 * unsandboxed and fails with a precise, reported reason instead —
 * never a silent fallback to the old unconfined behavior.
 */

export interface BackendVerificationResult {
  status: "PASS" | "FAIL";
  summary: string;
  details: Record<string, unknown>;
  durationMs: number;
}

const INSTALL_TIMEOUT_MS = 120_000;

/**
 * Both `npm install` and `npm start` now always run inside the real
 * sandbox container (see this module's own docblock), whose image is
 * always Linux regardless of the host OS — so the old Windows `.cmd`-
 * shim workaround (resolving npm's own JS CLI entry point through this
 * HOST process's `node.exe`, since `spawn(..., {shell:false})` can't
 * exec a `.cmd` shim directly) no longer applies: a plain `"npm"` on
 * `PATH` always works inside the container, exactly as it already did
 * on the Linux/macOS hosts this ran on unsandboxed before.
 */
const NPM_EXECUTABLE = "npm";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(
  port: number,
  path: string,
  timeoutMs: number,
  proc: ManagedProcess,
): Promise<{ reachable: boolean; status?: number; body?: string; exitedEarly?: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: number | undefined;
  let lastBody: string | undefined;
  while (Date.now() < deadline) {
    if (proc.hasExited()) return { reachable: false, exitedEarly: true };
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(2000) });
      lastStatus = res.status;
      lastBody = await res.text().catch(() => "");
      // A non-2xx counts as "not ready yet," not a final answer — a
      // backend whose HTTP listener accepts connections before all its
      // routes (or an async DB connection its health check depends on)
      // are ready gets the same fair chance to become healthy within
      // the bound as one that's merely slow to start listening at all.
      if (res.ok) return { reachable: true, status: lastStatus, body: lastBody };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { reachable: false, status: lastStatus, body: lastBody };
}

export interface RunBackendVerificationOptions {
  criterionVerification?: CriterionVerification;
  /** Checked once the process is believed to be up — defaults to "/__office_health", the required contract (see this module's docblock). */
  healthPath?: string;
  /** Bounds the install step — real npm installs over a real network can be slow; a hung/never-resolving install must not block the runner forever. */
  installTimeoutMs?: number;
  /** Bounds how long this waits for the process to respond before giving up. */
  startTimeoutMs?: number;
}

interface BackendStartFailure {
  ok: false;
  result: BackendVerificationResult;
}
interface BackendStartSuccess {
  ok: true;
  proc: ManagedProcess;
  port: number;
  dbDir: string;
  dbPath: string;
  scratchProjectId: string;
  dbConnected: boolean | undefined;
  healthStatus: number | undefined;
  healthBody: string | undefined;
}

/** Removes the isolated scratch copy of the workspace a verification run installed/started in — see `startVerifiedBackend`'s own docblock for why this must never be the real, GitHub-synced workspace. Safe to call even if the scratch workspace was never created. */
function cleanupScratchWorkspace(scratchProjectId: string): void {
  rmSync(getWorkspaceRootDir(scratchProjectId), { recursive: true, force: true });
}

/**
 * The shared "get a real backend process from this workspace into a
 * verified-healthy state" sequence — every real step `runBackendVerification`
 * always did (package.json/"start" script validation, a real `npm
 * install`, a real `npm start` bound to a fresh port and DB file, polling
 * `/__office_health`), extracted so `runFullStackVerification` below can
 * reuse the exact same real startup instead of a second, divergent copy
 * of it. The caller owns the returned `proc`/`dbDir`/`scratchProjectId`
 * and is responsible for stopping/cleaning them up — this never tears
 * down on success, only on its own internal failure paths.
 *
 * Real incident, Scenario B acceptance run (2026-11-27): `npm install`/
 * `npm start` run with `projectId` directly execute inside
 * `getWorkspaceRootDir(projectId)` (command-execution-service.ts's own,
 * unchanged "cwd is always the project's own workspace root" invariant)
 * — the SAME directory Remote Mode's `uploadWorkspace` scans and syncs
 * back to GitHub, one Contents API call per file. A real `npm install`
 * writes hundreds to thousands of `node_modules` files into that exact
 * directory; the very next `uploadWorkspace` call then tried to upload
 * every one of them individually, hanging for the entire remainder of
 * the job and getting killed by GitHub Actions' own 15-minute job
 * timeout — confirmed from the real cancelled run's own logs (a 14-
 * minute gap between "uploading changed workspace files" and the
 * external cancellation, with the task's own execution having already
 * finished in under 15 seconds). Installing and starting the backend in
 * an isolated SCRATCH workspace (a different, synthetic project id
 * under the same local workspace root, copied from — never shared with
 * — the real one) keeps every install artifact completely outside what
 * `uploadWorkspace`/`downloadWorkspace` ever look at, since both key
 * strictly off the real `projectId`.
 */
async function startVerifiedBackend(
  projectId: string,
  startedAt: number,
  options: RunBackendVerificationOptions,
): Promise<BackendStartSuccess | BackendStartFailure> {
  const finish = (status: "FAIL", summary: string, details: Record<string, unknown> = {}): BackendStartFailure => ({
    ok: false,
    result: { status, summary, details, durationMs: Date.now() - startedAt },
  });

  if (!workspaceExists(projectId)) {
    return finish("FAIL", "No workspace exists for this project — nothing to verify.");
  }

  let packageJsonRaw: string;
  try {
    packageJsonRaw = await readFile(projectId, "package.json");
  } catch {
    return finish(
      "FAIL",
      'No package.json found in this workspace — a backend deliverable must be a Node.js project with a package.json declaring a "start" script; this environment never guesses which file to run.',
    );
  }

  let packageJson: { scripts?: Record<string, string> };
  try {
    packageJson = JSON.parse(packageJsonRaw) as { scripts?: Record<string, string> };
  } catch {
    return finish("FAIL", "package.json exists but is not valid JSON.");
  }

  if (!packageJson.scripts?.start) {
    return finish(
      "FAIL",
      'package.json has no "start" script. A backend deliverable must declare `"scripts": {"start": "node <entry file>"}` (or equivalent) as its single, deterministic entry point — this is the only contract this environment ever runs, never a guessed filename.',
    );
  }

  // Copy the real workspace's files into an isolated scratch workspace
  // BEFORE installing anything — see this function's own docblock for
  // why `npm install`/`npm start` must never run directly against the
  // real, GitHub-synced workspace directory.
  const scratchProjectId = `${projectId}-verify-${randomUUID().slice(0, 8)}`;
  await createWorkspace(scratchProjectId);
  for (const relativePath of await listFiles(projectId)) {
    await writeFile(scratchProjectId, relativePath, await readFile(projectId, relativePath));
  }

  // Real incident, Scenario B acceptance run (2026-11-29): a real `npm
  // install` run here intermittently failed with "ENOENT ... ,
  // open '.../node_modules/wide-align/index.js'" — reproducible in
  // production (a real GitHub Actions runner) but NOT locally against
  // the identical workspace content, consistent with a corrupted or
  // partially-written entry in the SHARED, PERSISTENT npm cache that
  // runner restores via `actions/cache@v4` (the exact same cache
  // directory `npm install` uses by default, host-wide, for every
  // process — including this office engine's OWN `npm ci`). An
  // untrusted generated project's dependency tree has no business ever
  // reading from or writing to that same persistent, cross-run cache at
  // all. A fixed path *inside* the sandbox container (never a host
  // path — passing the host's own `tmpdir()` string here would be a
  // native Windows path on a Windows dev machine, meaningless to the
  // Linux container actually running this) is already fully isolated
  // and disposable: each verification gets its own fresh container with
  // its own ephemeral `/tmp`, destroyed with it on `--rm`, so no two
  // verifications — and never this engine's own tooling — can ever
  // share or corrupt one another's cache.

  // Deliberately NOT --ignore-scripts: a legitimate generated backend
  // following this module's own DB_PATH/SQLite contract commonly depends
  // on a package like better-sqlite3, whose native binding is built by
  // its own install-time script — ignoring scripts would break exactly
  // the pattern this office's own backend-developer prompt asks for.
  // The accepted residual risk (a malicious/compromised dependency's
  // install script running real code) is bounded the same way the rest
  // of this module already is: no host secret ever reaches this process
  // (sanitizedEnv()), the workspace stays confined to this one (scratch)
  // project's own directory, and in production this always runs inside
  // a single ephemeral GitHub Actions VM destroyed at the end of the
  // job — never a long-lived or shared host. Outbound network access
  // from this install step (and from the started backend itself) is NOT
  // currently restricted; see this module's own docblock.
  const install = await installBackendDependencies(scratchProjectId, packageJson, options.installTimeoutMs ?? INSTALL_TIMEOUT_MS);
  if (install.exitCode !== 0) {
    cleanupScratchWorkspace(scratchProjectId);
    return finish("FAIL", `"npm install" failed (exit code ${install.exitCode ?? "unknown"}, timed out: ${install.timedOut}).`, {
      stdout: install.stdout.slice(-4000),
      stderr: install.stderr.slice(-4000),
    });
  }

  const port = await getFreePort();
  // A per-run-unique path *inside* the sandbox container, not a host
  // tmpdir — see the identical npmCacheDir rationale above. Each run's
  // own fresh, disposable container already makes this collision-proof
  // on its own, but a real per-run-unique path is still kept (never a
  // single fixed name) so this stays true at the string level too, not
  // just "true because nothing else happens to be running right now."
  // Deliberately a plain template string, never `path.join`: this
  // names a path the LINUX container will interpret, so it must always
  // use forward slashes regardless of which OS this code runs on.
  const dbDir = join(getWorkspaceRootDir(scratchProjectId), ".office-verification-data");
  mkdirSync(dbDir, { recursive: true });
  const dbPath = `/workspace/.office-verification-data/verification-${randomUUID().slice(0, 8)}.sqlite`;

  const proc = startManagedProcess({
    projectId: scratchProjectId,
    executable: NPM_EXECUTABLE,
    args: ["start"],
    allowedExecutables: [NPM_EXECUTABLE],
    purpose: "start backend for verification",
    sandbox: true,
    publishPorts: [port],
    extraMounts: [{ hostPath: NETWORK_GUARD_PRELOAD_PATH, containerPath: SANDBOX_NETWORK_GUARD_PRELOAD_CONTAINER_PATH }],
    // A real, deterministic contract a generated backend can rely on:
    // bind to $PORT (never a hardcoded port, which would collide
    // across concurrent verifications), and use $DB_PATH for any
    // file-based database rather than a path it invents itself — see
    // this function's own docblock for why this DB is always
    // isolated and ephemeral. NODE_OPTIONS loads the real network
    // isolation guard (network-guard-preload.cjs, bind-mounted above)
    // into this process (and the grandchild `node server.js` npm
    // spawns, which inherits it) BEFORE any of the generated backend's
    // own code runs — now referencing its fixed in-container path, not
    // this module's own host path, which has no meaning inside the
    // sandbox.
    env: { PORT: String(port), DB_PATH: dbPath, NODE_ENV: "test", NODE_OPTIONS: `--require "${SANDBOX_NETWORK_GUARD_PRELOAD_CONTAINER_PATH}"` },
  });

  try { await proc.ready; } catch {
    await proc.stop(); cleanupScratchWorkspace(scratchProjectId);
    return finish("FAIL", "The isolated backend ingress could not bind its verification port.");
  }

  const healthPath = options.healthPath ?? "/__office_health";
  const health = await waitForHealth(port, healthPath, options.startTimeoutMs ?? 20_000, proc);

  if (health.exitedEarly) {
    const exit = proc.exitInfo();
    const out = proc.getOutput();
    await proc.stop();
    rmSync(dbDir, { recursive: true, force: true });
    cleanupScratchWorkspace(scratchProjectId);
    return finish("FAIL", `The backend process exited on its own before becoming ready (exit code ${exit?.exitCode ?? "unknown"}, signal ${exit?.signal ?? "none"}).`, {
      stdout: out.stdout.slice(-4000),
      stderr: out.stderr.slice(-4000),
    });
  }
  if (!health.reachable) {
    const out = proc.getOutput();
    await proc.stop();
    rmSync(dbDir, { recursive: true, force: true });
    cleanupScratchWorkspace(scratchProjectId);
    const sawSomething = health.status !== undefined ? ` (last saw HTTP ${health.status} from ${healthPath}, never 2xx)` : "";
    return finish("FAIL", `The backend never responded successfully on ${healthPath} (port ${port}) within the startup timeout${sawSomething}.`, {
      stdout: out.stdout.slice(-4000),
      stderr: out.stderr.slice(-4000),
    });
  }

  // Real, explicit evidence the deliverable's own health check reports
  // its data store as disconnected — never inferred from absence, only
  // from an actual `"dbConnected": false` the deliverable chose to
  // report (see structured-output-contract.ts's backend-developer
  // instructions: the field is only ever included when the product
  // genuinely has a database to check).
  let dbConnected: boolean | undefined;
  try {
    const parsed = JSON.parse(health.body ?? "{}") as { dbConnected?: unknown };
    if (typeof parsed.dbConnected === "boolean") dbConnected = parsed.dbConnected;
  } catch {
    // Not JSON, or not an object — no dbConnected signal either way.
  }
  if (dbConnected === false) {
    await proc.stop();
    rmSync(dbDir, { recursive: true, force: true });
    cleanupScratchWorkspace(scratchProjectId);
    return finish("FAIL", `The backend responded on ${healthPath}, but its own health check reports it is not connected to its database ("dbConnected": false).`, {
      port,
      healthStatus: health.status,
      healthBody: health.body,
    });
  }

  return { ok: true, proc, port, dbDir, dbPath, scratchProjectId, dbConnected, healthStatus: health.status, healthBody: health.body };
}

/** Restart the same isolated verification application with its existing DB.
 * Nothing touches a real project database or replays orchestration. */
export async function restartVerifiedBackend(started: BackendStartSuccess, options: RunBackendVerificationOptions = {}): Promise<void> {
  await started.proc.stop();
  started.proc = startManagedProcess({ projectId: started.scratchProjectId, executable: NPM_EXECUTABLE, args: ["start"], allowedExecutables: [NPM_EXECUTABLE],
    purpose: "restart isolated backend to verify persistence", sandbox: true, publishPorts: [started.port],
    extraMounts: [{ hostPath: NETWORK_GUARD_PRELOAD_PATH, containerPath: SANDBOX_NETWORK_GUARD_PRELOAD_CONTAINER_PATH }],
    env: { PORT: String(started.port), DB_PATH: started.dbPath, NODE_ENV: "test", NODE_OPTIONS: `--require "${SANDBOX_NETWORK_GUARD_PRELOAD_CONTAINER_PATH}"` } });
  await started.proc.ready;
  const health = await waitForHealth(started.port, options.healthPath ?? "/__office_health", options.startTimeoutMs ?? 20000, started.proc);
  if (!health.reachable) throw Error("The backend did not become healthy after its real restart");
}

export async function runBackendVerification(
  projectId: string,
  options: RunBackendVerificationOptions = {},
): Promise<BackendVerificationResult> {
  const startedAt = Date.now();
  const started = await startVerifiedBackend(projectId, startedAt, options);
  if (!started.ok) return started.result;

  try {
    let criterionResults = [] as import("./criterion-probes.ts").CriterionProbeResult[];
    if (options.criterionVerification) {
      const { request } = await import("playwright");
      const api = await request.newContext();
      try { criterionResults = await executeCriterionProbes({ ...options.criterionVerification, api, baseUrl: `http://127.0.0.1:${started.port}`, restartBackend: () => restartVerifiedBackend(started, options) }); }
      finally { await api.dispose(); }
    }
    const failedCriterion = criterionResults.find(result => result.status === "FAIL");
    if (failedCriterion) return { status: "FAIL", summary: `${failedCriterion.failureLayer === "qa-evidence" ? "Operational: " : ""}Mandatory criterion ${failedCriterion.criterionKey}: ${failedCriterion.summary}`, details: { criterionResults, failureLayer: failedCriterion.failureLayer }, durationMs: Date.now() - startedAt };
    return {
      status: "PASS",
      summary: `The backend started as a real process (npm start), bound to a real port, and responded to a real HTTP request on ${options.healthPath ?? "/__office_health"} (status ${started.healthStatus}${started.dbConnected ? ", database connected" : ""}).`,
      details: { port: started.port, healthStatus: started.healthStatus, healthBody: started.healthBody, criterionResults },
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await started.proc.stop();
    rmSync(started.dbDir, { recursive: true, force: true });
    cleanupScratchWorkspace(started.scratchProjectId);
  }
}

export interface FullStackVerificationResult {
  status: "PASS" | "FAIL";
  summary: string;
  details: Record<string, unknown>;
  durationMs: number;
  targetUrl: string;
}

/**
 * Real incident, Scenario B acceptance run (2026-11-27): a real
 * full-stack expense tracker's frontend correctly called its own real
 * backend API on click — but `runBackendVerification` and
 * `runQABrowserVerification` ran as two completely disconnected checks
 * (a browser against an isolated static-only server with no backend
 * attached, and a bare `/__office_health` ping with no browser at all),
 * so neither ever actually exercised the frontend-to-backend-to-database
 * round trip a real user depends on. The browser check's own click-and-
 * verify-visible-change probe then failed identically to a genuinely
 * broken button, because its `fetch()` call had no live backend to
 * reach. This runs the real backend (via `startVerifiedBackend`, the
 * exact same real `npm install`/`npm start`/health-poll sequence
 * `runBackendVerification` uses) and then points the SAME real browser
 * check at that live backend's own origin (`baseUrl`) instead of the
 * isolated static server — proving the actual integrated application a
 * real user would experience, not two separately-plausible halves.
 *
 * Only used when a project's plan includes BOTH a frontend-developer and
 * a backend-developer task (agent-runner.ts) — a backend-only or
 * frontend-only plan keeps using the simpler, independent check it
 * already had, since there is nothing to "integrate" for either.
 */
export async function runFullStackVerification(
  projectId: string,
  options: RunBackendVerificationOptions & { entryFile?: string } = {},
): Promise<FullStackVerificationResult> {
  const startedAt = Date.now();
  const started = await startVerifiedBackend(projectId, startedAt, options);
  if (!started.ok) {
    // The backend itself never reached a verified-healthy state — a
    // real backend-side problem (missing start script, a crash, a
    // startup timeout, a reported dbConnected:false), never the
    // frontend's fault. See the browser-FAIL branch below for the
    // symmetric case.
    return { ...started.result, details: { ...started.result.details, failureLayer: "backend" as const }, targetUrl: "" };
  }

  try {
    const { runQABrowserVerification } = await import("./qa-browser-verification.ts");
    const browserResult = await runQABrowserVerification(projectId, {
      entryFile: options.entryFile,
      baseUrl: `http://127.0.0.1:${started.port}`,
      criterionVerification: options.criterionVerification ? { ...options.criterionVerification, restartBackend: () => restartVerifiedBackend(started, options) } : undefined,
    });
    return {
      status: browserResult.status,
        summary: browserResult.summary.startsWith("Operational:") ? browserResult.summary : browserResult.status === "FAIL"
        ? `Full-stack integration check failed: ${browserResult.summary}`
        : `Full-stack integration check passed: the real backend started, and the real frontend's browser interaction round-tripped successfully against it (${browserResult.summary})`,
      // Real incident, Scenario B acceptance run (2026-11-27): a review-
      // role failure walks back to EVERY development task it depends on
      // (remediation.ts's findRemediationTargets) — for a full-stack
      // plan that's both frontend-developer and backend-developer,
      // reopened identically regardless of which one the failure is
      // actually about. The backend already started and answered health
      // checks successfully by this point (`started.ok` — see below for
      // the opposite case), so a failure here is in the real browser/DOM
      // check itself, not the backend's own startup — tagging it lets
      // agent-runner.ts's finishFailure narrow remediation to only the
      // frontend-developer task instead of also looping the backend-
      // developer task on a complaint ("tab switching," "button," a
      // visible-text check) it has no file type that could ever fix.
      details: browserResult.status === "FAIL"
        ? { ...browserResult.details, failureLayer: browserResult.details.failureLayer ?? "frontend", backend: { port: started.port, healthStatus: started.healthStatus, healthBody: started.healthBody } }
        : { ...browserResult.details, backend: { port: started.port, healthStatus: started.healthStatus, healthBody: started.healthBody } },
      durationMs: Date.now() - startedAt,
      targetUrl: browserResult.targetUrl,
    };
  } finally {
    await started.proc.stop();
    rmSync(started.dbDir, { recursive: true, force: true });
    cleanupScratchWorkspace(started.scratchProjectId);
  }
}
