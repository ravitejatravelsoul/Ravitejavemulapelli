import "server-only";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { openSandboxHttpProxy } from "./sandbox-http-proxy.ts";
import { getWorkspaceRootDir, workspaceExists } from "./workspace-service.ts";

/**
 * A controlled, server-side-only command runner — the single place
 * anything in this codebase is allowed to launch a child process for a
 * project. No model, adapter, or UI code calls `child_process` directly.
 *
 * Security posture (Phase 8's Part F/V):
 * - `spawn(executable, args, { shell: false })` — executable and
 *   arguments are always separate; nothing is ever concatenated into a
 *   shell command string, so there is no command-injection surface at
 *   all, independent of what `args` contains.
 * - There is no built-in default allowlist. A caller must pass its own
 *   `allowedExecutables` on every call; an executable not in that list
 *   is refused before `spawn` is ever invoked. "Nothing is permitted
 *   unless a caller explicitly names it" is the point, not a
 *   convenience default that could quietly grow over time.
 * - `cwd` is always the project's own workspace root
 *   (`getWorkspaceRootDir`) — never caller-suppliable — and the
 *   workspace must already exist; nothing runs against a directory
 *   that isn't a real, already-created project workspace.
 * - Output is capped (stdout+stderr combined) and the process is
 *   force-killed on timeout — a hung or runaway command can never
 *   block the runner indefinitely or exhaust memory.
 * - The child's environment is a fresh, minimal allowlist (PATH plus a
 *   couple of platform essentials) — never a copy of `process.env`, so
 *   no application secret (session keys, owner credentials, Ollama
 *   config) is ever reachable from generated code.
 *
 * Real gap closure (2026-12-02): everything above is a HOST-process
 * guardrail — it narrows what the child is TOLD (args, env, cwd) but
 * never what it can actually DO once running, since Node's `fs` module
 * has no concept of "confined to a directory." `cwd` alone is exactly
 * the "scratch directory... alone is not a sufficient security
 * boundary" case: a generated script can still open an absolute path
 * (`C:\Users\...\portfolio\.env.local`, `/etc/passwd`, a sibling
 * project's workspace) or `..`-escape, and nothing here would stop it.
 * `sandbox: true` (see `isDockerAvailable`/`buildDockerRunArgs` below)
 * closes this for real, with a real OS boundary (Linux namespaces/
 * cgroups via Docker — a bind mount of ONLY this one project's
 * workspace directory, nothing else reachable), not another layer of
 * the same kind of guardrail. `sandbox: false` keeps the exact
 * pre-existing unsandboxed behavior this module always had — every
 * real call site that executes a generated project's own code
 * (currently just backend-verification.ts) MUST pass `sandbox: true`;
 * `false` exists only for this module's own tests, which use a trusted
 * local command (this process's own `node`) to verify the allowlist/
 * env/timeout/output-cap mechanics in isolation from Docker's
 * availability on whatever machine runs the suite.
 */

export class CommandNotAllowedError extends Error {}
export class WorkspaceNotFoundError extends Error {}
/** Thrown by a `sandbox: true` call when no real OS-level execution boundary is available — never silently downgraded to unsandboxed execution. See this module's own docblock. */
export class NoSafeExecutionBoundaryError extends Error {}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB combined stdout+stderr
const DOCKER_AVAILABILITY_CHECK_TIMEOUT_MS = 5_000;

export interface SandboxConfig {
  image: string;
  memory: string;
  cpus: string;
  pidsLimit: string;
}

/** Env-overridable so a deployment can pin a different base image or tighter/looser resource limits without a code change — mirrors `getFreeTierConservativeInputCeiling()`'s pattern. */
export function getSandboxConfig(): SandboxConfig {
  return {
    image: process.env.AI_OFFICE_SANDBOX_IMAGE || "node:24-bookworm",
    memory: process.env.AI_OFFICE_SANDBOX_MEMORY || "768m",
    cpus: process.env.AI_OFFICE_SANDBOX_CPUS || "1",
    pidsLimit: process.env.AI_OFFICE_SANDBOX_PIDS_LIMIT || "256",
  };
}

/** A real, live check every time — never cached — since Docker's actual availability (daemon up, reachable) can change between calls and a stale "available" verdict would be exactly the silent-fallback failure mode this module must never have. */
export function isDockerAvailable(): boolean {
  try {
    const result = spawnSync("docker", ["info"], { stdio: "ignore", timeout: DOCKER_AVAILABILITY_CHECK_TIMEOUT_MS, windowsHide: true });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** Best-effort, idempotent teardown of a sandbox container by its assigned name — safe to call whether or not it still exists (e.g. a `--rm` container that already exited on its own). Never throws. */
function removeSandboxContainer(name: string): void {
  try {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 10_000, windowsHide: true });
  } catch {
    // best-effort only
  }
}

/** Docker --rm can still be removing a container when docker stop/rm returns.
 * Cancellation is complete only after the daemon confirms absence. Unknown
 * daemon errors fail closed rather than being mistaken for successful cleanup. */
export async function confirmSandboxContainerRemoved(name: string, run: (args: string[]) => { status: number | null; stderr?: string | Buffer | null } = args => spawnSync("docker", args, { encoding: "utf8", timeout: 1000, windowsHide: true }), pause: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 100)), now: () => number = Date.now): Promise<void> {
  const deadline = now() + 10_000;
  for (let attempt = 0; attempt < 40 && now() < deadline; attempt++) {
    run(["rm", "-f", name]);
    const inspected = run(["inspect", name]);
    if (inspected.status === 1 && /No such (?:object|container)/i.test(String(inspected.stderr))) return;
    if (inspected.status !== 0) throw new Error("Sandbox cleanup could not confirm container absence");
    await pause();
  }
  throw new Error("Sandbox cleanup timed out while container still exists");
}

/**
 * The real OS-level boundary: a fresh, disposable container with ONLY
 * this one project's workspace directory bind-mounted (as `/workspace`,
 * also its cwd) — no other host path, env var, or secret is reachable
 * from inside. `--user node` (the official node images' own built-in
 * non-root account) avoids running as root-in-container; `--memory`/
 * `--cpus`/`--pids-limit` bound a single generated process (or its own
 * fork bomb) from exhausting the host. `publishPorts` is the one
 * deliberate hole — a generated backend's own health check needs the
 * HOST to reach a specific container port, so `-p 127.0.0.1:N:N` maps
 * that exact port straight through on loopback only, keeping every
 * existing host-side caller (`waitForHealth`'s `fetch`) unchanged.
 */
function buildDockerRunArgs(opts: {
  containerName: string;
  workspaceDir: string;
  executable: string;
  args: string[];
  env: Record<string, string>;
  dependencyResolution?: boolean;
  publishPorts?: number[];
  /** Additional single-file read-only mounts beyond the workspace itself — e.g. network-guard-preload.cjs, which must be reachable from inside the container at a fixed, known path since the host path NODE_OPTIONS would otherwise name doesn't exist in there. */
  extraMounts?: Array<{ hostPath: string; containerPath: string }>;
}): string[] {
  const cfg = getSandboxConfig();
  const dockerArgs = [
    "run",
    "--rm",
    "--name",
    opts.containerName,
    "--memory",
    cfg.memory,
    "--cpus",
    cfg.cpus,
    "--pids-limit",
    cfg.pidsLimit,
    "--user",
    process.getuid?.() ? `${process.getuid()}:${process.getgid?.() ?? process.getuid()}` : "1000:1000",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--network",
    opts.dependencyResolution ? "bridge" : "none",
    "-v",
    `${opts.workspaceDir}:/workspace:rw`,
    "-w",
    "/workspace",
  ];
  for (const mount of opts.extraMounts ?? []) dockerArgs.push("-v", `${mount.hostPath}:${mount.containerPath}:ro`);
  for (const [key, value] of Object.entries(opts.env)) dockerArgs.push("-e", `${key}=${value}`);
  if (opts.publishPorts?.length) dockerArgs.push("-v", `${fileURLToPath(new URL("./sandbox-http-bridge.cjs", import.meta.url))}:/opt/ai-office-http-bridge.cjs:ro`);
  dockerArgs.push(cfg.image, opts.executable, ...opts.args);
  return dockerArgs;
}

/** Only the environment variables a well-behaved CLI tool genuinely needs to run at all — never a copy of process.env. */
function sanitizedEnv(): Record<string, string> {
  const allowed = ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"] as const;
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export interface RunCommandInput {
  projectId: string;
  executable: string;
  args: string[];
  /** Every executable this specific call permits — no implicit default. */
  allowedExecutables: string[];
  timeoutMs?: number;
  /** A short human-readable reason, recorded for audit/debugging — not interpreted. */
  purpose: string;
  /**
   * Required, no default — forces every call site to make this choice
   * visibly. `true` runs inside a real, disposable Docker container
   * with only this project's workspace bind-mounted (see this module's
   * own docblock); `false` keeps the original unsandboxed behavior and
   * must only ever be used for this module's own tests, never for a
   * real generated project's own code.
   */
  sandbox: boolean;
  /** Trusted registry resolution only: npm scripts are forcibly disabled and no generated code is mounted. */
  dependencyResolution?: boolean;
}

export interface RunCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  startedAt: number;
  finishedAt: number;
}

/** Shared by runCommand and startManagedProcess — appends a chunk, marking `state.truncated` once the cap is hit, never growing the buffer past it. */
function appendCapped(state: { value: string; truncated: boolean }, chunk: Buffer): void {
  if (state.value.length >= MAX_OUTPUT_BYTES) {
    state.truncated = true;
    return;
  }
  const next = state.value + chunk.toString("utf8");
  state.value = next.length > MAX_OUTPUT_BYTES ? next.slice(0, MAX_OUTPUT_BYTES) : next;
  if (next.length > MAX_OUTPUT_BYTES) state.truncated = true;
}

/**
 * Real incident found verifying Priority 0 #8: a tool like npm starts
 * the generated project's own real script (e.g. "npm start" running
 * `node server.js`) as a CHILD of the npm process itself. `child.kill()`
 * only ever signals the exact PID it was given — it does not, and
 * cannot, propagate to that grandchild. Killing (or timing out) the
 * npm wrapper therefore left the REAL backend server running
 * indefinitely afterward, still bound to its port — observed directly
 * as orphaned `node server.js` processes outliving a verification run
 * by well over an hour. Windows has no POSIX process-group signaling at
 * all, so the fix is platform-specific: `taskkill /T` walks the real
 * OS-tracked parent/child tree (the same pattern this codebase's own
 * e2e harness already uses — see lib/ai-office/e2e/conversation.e2e.ts
 * — proven to need no `detached` cooperation from the child); on POSIX,
 * spawning with `detached: true` makes the child its own process-group
 * leader, so signaling the negated PID reaches the whole group.
 */
function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH (already exited) or similar — nothing left to signal.
  }
}

function assertAllowedAndWorkspaceExists(input: { projectId: string; executable: string; allowedExecutables: string[]; purpose: string }): void {
  if (!input.allowedExecutables.includes(input.executable)) {
    throw new CommandNotAllowedError(
      `"${input.executable}" is not in the allowed executable list for this call (purpose: ${input.purpose}).`,
    );
  }
  if (!workspaceExists(input.projectId)) {
    throw new WorkspaceNotFoundError(`Project ${input.projectId} has no workspace to run a command in yet.`);
  }
}

export async function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
  assertAllowedAndWorkspaceExists(input);
  if (input.dependencyResolution && (!input.sandbox || input.executable !== "npm" || JSON.stringify(input.args) !== JSON.stringify([
    "install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--cache", "/tmp/office-registry-cache",
  ]))) {
    throw new CommandNotAllowedError("Network-enabled dependency resolution requires sandboxed npm install --ignore-scripts.");
  }

  const cwd = getWorkspaceRootDir(input.projectId);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();

  let sandboxContainerName: string | null = null;
  if (input.sandbox) {
    if (!isDockerAvailable()) {
      throw new NoSafeExecutionBoundaryError(
        `No real OS-level execution sandbox (Docker) is available on this host. Refusing to run "${input.executable}" against project ${input.projectId} unsandboxed (purpose: ${input.purpose}). Start Docker, or run this office from an environment where it's available (e.g. the GitHub Actions remote worker), and retry.`,
      );
    }
    sandboxContainerName = `ai-office-${randomUUID()}`;
  }

  return new Promise<RunCommandResult>((resolve, reject) => {
    const spawnExecutable = sandboxContainerName ? "docker" : input.executable;
    const spawnArgs = sandboxContainerName
      ? buildDockerRunArgs({ containerName: sandboxContainerName, workspaceDir: cwd, executable: input.executable, args: input.args,
          dependencyResolution: input.dependencyResolution,
          env: input.dependencyResolution ? { HOME: "/tmp", npm_config_ignore_scripts: "true", npm_config_git: "/nonexistent-git", npm_config_userconfig: "/dev/null", npm_config_registry: "https://registry.npmjs.org" } : { HOME: "/tmp" } })
      : input.args;
    const child = spawn(spawnExecutable, spawnArgs, {
      cwd,
      shell: false,
      env: sanitizedEnv() as NodeJS.ProcessEnv,
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const stdout = { value: "", truncated: false };
    const stderr = { value: "", truncated: false };
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (sandboxContainerName) removeSandboxContainer(sandboxContainerName);
      killProcessTree(child.pid, "SIGKILL");
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => appendCapped(stdout, chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendCapped(stderr, chunk));

    async function finish(exitCode: number | null, signal: NodeJS.Signals | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Belt-and-suspenders: `--rm` already removes a normally-exited
      // container, but this guarantees no orphan survives a crash or
      // an error-path exit either — a no-op, idempotent call otherwise.
      if (sandboxContainerName) {
        try { await confirmSandboxContainerRemoved(sandboxContainerName); }
        catch (error) { reject(error); return; }
      }
      resolve({
        exitCode,
        signal,
        stdout: stdout.value,
        stderr: stderr.value,
        timedOut,
        truncated: stdout.truncated || stderr.truncated,
        startedAt,
        finishedAt: Date.now(),
      });
    }

    child.on("error", () => {
      // Executable not found, permission denied, etc. — a normal
      // operational failure, never an uncaught exception.
      finish(null, null);
    });
    // 'close' is preferred when it arrives promptly — unlike 'exit', it
    // only fires once every stdio stream has actually finished being
    // read, so the captured stdout/stderr is genuinely complete. But
    // 'close' additionally waits for every process holding this child's
    // stdio handles, which includes any grandchild the child itself
    // spawned (exactly what `npm install`/`npm start` do) — if one of
    // those outlives the immediate child, 'close' can be delayed
    // arbitrarily long after the process we actually care about has
    // already ended (a real incident: an orphaned `node server.js`
    // grandchild left a verification run's `runCommand` call hanging
    // for over an hour). 'exit' plus a short grace window is the
    // bounded fallback — in the overwhelmingly common case 'close'
    // still wins the race within that window, and output is complete.
    child.on("close", (code, signal) => finish(code, signal));
    child.on("exit", (code, signal) => {
      setTimeout(() => finish(code, signal), 2000);
    });
  });
}

export interface StartManagedProcessInput {
  projectId: string;
  executable: string;
  args: string[];
  /** Every executable this specific call permits — no implicit default, same policy as runCommand. */
  allowedExecutables: string[];
  /** A short human-readable reason, recorded for audit/debugging — not interpreted. */
  purpose: string;
  /**
   * Extra variables merged on top of the same fixed sanitizedEnv()
   * allowlist runCommand uses (never a copy of process.env) — e.g. a
   * dynamically-assigned PORT or an isolated DB file path. Caller-chosen
   * keys only; this never widens what's inherited from the real host
   * environment.
   */
  env?: Record<string, string>;
  /** Same required, no-default choice as `RunCommandInput.sandbox` — see this module's own docblock. */
  sandbox: boolean;
  /** Sandboxed only: container ports the host must be able to reach (e.g. the port a generated backend binds to for health polling), published on `127.0.0.1` only. Ignored when `sandbox` is false — an unsandboxed child already shares the host's own network namespace. */
  publishPorts?: number[];
  /** Sandboxed only: additional single-file read-only mounts — see `buildDockerRunArgs`'s own docblock. Ignored when `sandbox` is false. */
  extraMounts?: Array<{ hostPath: string; containerPath: string }>;
}

export interface ManagedProcess {
  ready?: Promise<void>;
  readonly pid: number | undefined;
  /** Combined output captured so far — same cap/truncation policy as runCommand's. */
  getOutput(): { stdout: string; stderr: string; truncated: boolean };
  /** True once the process has exited on its own (crashed or returned) — a caller polling readiness must check this to tell "still starting" apart from "already died," since neither looks different from the outside otherwise. */
  hasExited(): boolean;
  exitInfo(): { exitCode: number | null; signal: NodeJS.Signals | null } | null;
  /** SIGTERM, a short grace period, then SIGKILL if still alive. Safe to call more than once or on an already-exited process. */
  stop(): Promise<void>;
}

/**
 * Real full-stack execution support (Priority 0 #8) — the one place a
 * long-running server (a generated project's own backend, started for
 * verification) is allowed to run. Separate from `runCommand`, which
 * waits for the child to exit on its own: a backend process is not
 * expected to ever exit by itself, so "wait for exit" is the wrong
 * model entirely — the caller instead polls for real readiness (e.g. an
 * HTTP health check) and explicitly `stop()`s the process once
 * verification is done, successful or not. Same security posture as
 * runCommand: no shell, explicit allowlist, sanitized env, capped
 * output, pinned cwd.
 */
export function startManagedProcess(input: StartManagedProcessInput): ManagedProcess {
  assertAllowedAndWorkspaceExists(input);

  const cwd = getWorkspaceRootDir(input.projectId);

  let sandboxContainerName: string | null = null;
  if (input.sandbox) {
    if (!isDockerAvailable()) {
      throw new NoSafeExecutionBoundaryError(
        `No real OS-level execution sandbox (Docker) is available on this host. Refusing to start "${input.executable}" against project ${input.projectId} unsandboxed (purpose: ${input.purpose}). Start Docker, or run this office from an environment where it's available (e.g. the GitHub Actions remote worker), and retry.`,
      );
    }
    sandboxContainerName = `ai-office-${randomUUID()}`;
  }

  const spawnExecutable = sandboxContainerName ? "docker" : input.executable;
  const spawnArgs = sandboxContainerName
    ? buildDockerRunArgs({
        containerName: sandboxContainerName,
        workspaceDir: cwd,
        executable: input.executable,
        args: input.args,
        env: { HOME: "/tmp", ...input.env },
        publishPorts: input.publishPorts,
        extraMounts: input.extraMounts,
      })
    : input.args;
  const child = spawn(spawnExecutable, spawnArgs, {
    cwd,
    shell: false,
    env: sandboxContainerName ? (sanitizedEnv() as NodeJS.ProcessEnv) : ({ ...sanitizedEnv(), ...input.env } as NodeJS.ProcessEnv),
    windowsHide: true,
    detached: process.platform !== "win32",
  });

  const proxies = sandboxContainerName ? (input.publishPorts ?? []).map(port => openSandboxHttpProxy(sandboxContainerName!, port, sanitizedEnv())) : [];
  const ready = Promise.all(proxies.map(proxy => proxy.ready)).then(() => {});
  void ready.catch(() => { if (sandboxContainerName) removeSandboxContainer(sandboxContainerName); });
  let proxiesClosed = false;
  const closeProxies = async () => {
    if (proxiesClosed) return;
    proxiesClosed = true;
    await Promise.all(proxies.map(proxy => proxy.close()));
  };

  const stdout = { value: "", truncated: false };
  const stderr = { value: "", truncated: false };
  let exited = false;
  let exitInfo: { exitCode: number | null; signal: NodeJS.Signals | null } | null = null;

  child.stdout?.on("data", (chunk: Buffer) => appendCapped(stdout, chunk));
  child.stderr?.on("data", (chunk: Buffer) => appendCapped(stderr, chunk));
  child.on("error", () => {
    void closeProxies();
    exited = true;
    exitInfo = { exitCode: null, signal: null };
    if (sandboxContainerName) removeSandboxContainer(sandboxContainerName);
  });
  child.on("exit", (code, signal) => {
    void closeProxies();
    exited = true;
    exitInfo = { exitCode: code, signal };
    // `--rm` already removes a normally-exited container; this is a
    // belt-and-suspenders guarantee for a crash/error-path exit too.
    if (sandboxContainerName) removeSandboxContainer(sandboxContainerName);
  });

  return {
    ready,
    pid: child.pid,
    getOutput: () => ({ stdout: stdout.value, stderr: stderr.value, truncated: stdout.truncated || stderr.truncated }),
    hasExited: () => exited,
    exitInfo: () => exitInfo,
    stop: async () => {
      await closeProxies();
      // Always confirm sandbox removal, including an already-exited docker
      // client: daemon-side --rm may still be in progress at that point.
      if (sandboxContainerName) {
        if (!exited) spawnSync("docker", ["stop", "--time", "5", sandboxContainerName], { stdio: "ignore", timeout: 15_000, windowsHide: true });
        await confirmSandboxContainerRemoved(sandboxContainerName);
        return;
      }
      return new Promise<void>((resolve) => {
        if (exited) { resolve(); return; }
        // Real incident: a plain `child.kill("SIGTERM")` here only ever
        // signaled the immediate process (e.g. npm) — on Windows that
        // terminates it practically instantly with no chance to forward
        // anything to the real script it started as its own child, and
        // on POSIX a tool isn't guaranteed to forward signals to a
        // script it runs either. Either way the immediate child's own
        // 'exit' fired right away, resolving this promise and clearing
        // killTimer below BEFORE it could ever reach the grandchild —
        // orphaning the real backend server, observed running for over
        // an hour past the end of its own verification run. Always
        // targeting the whole tree from the first signal (not just as a
        // SIGKILL-escalation fallback) is the actual fix.
        const killTimer = setTimeout(() => {
          if (!exited) killProcessTree(child.pid, "SIGKILL");
        }, 5000);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        killProcessTree(child.pid, "SIGTERM");
      });
    },
  };
}
