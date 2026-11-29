import "server-only";

/**
 * Thin wrapper around GitHub's REST API — deliberately plain `fetch`
 * (Node's built-in, already used elsewhere in this codebase — see
 * lib/ai-office/e2e/*.e2e.ts's `waitForServerReady`), not a new
 * `octokit`-family dependency. The surface needed here (get/put a file's
 * content, dispatch a workflow, list recent runs) is small enough that a
 * real SDK would add weight without adding safety.
 *
 * Every write is optimistic-concurrency-safe by construction: `putFile`
 * requires the caller to pass the `sha` it last read (or `undefined` only
 * for a file that has never existed), and GitHub's Contents API itself
 * rejects the write with 409/422 if that `sha` is stale — surfaced here
 * as `GitHubContentConflictError`, never silently overwritten.
 */

const GITHUB_API_BASE = "https://api.github.com";

export class GitHubContentConflictError extends Error {
  constructor(path: string) {
    super(`GitHub content write conflict at "${path}" — the file changed since it was last read.`);
    this.name = "GitHubContentConflictError";
  }
}

export class GitHubClientError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubClientError";
    this.status = status;
  }
}

/**
 * Real incident, Scenario B acceptance run (2026-11-29): the runtime
 * repo's own GitHub App installation token exhausted its API rate
 * limit mid-cycle, and the worker treated it exactly like any other
 * fatal error — generic, uninformative, and indistinguishable from a
 * real application defect. GitHub signals two genuinely different
 * kinds of throttling, distinguished only by which headers are present
 * on a 403/429 response (see
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api):
 *   - "primary": the hourly quota itself is exhausted —
 *     `X-RateLimit-Remaining: 0` plus `X-RateLimit-Reset` (a Unix
 *     timestamp for when the window rolls over).
 *   - "secondary": GitHub's abuse-detection mechanism (too many
 *     requests too fast, regardless of remaining quota) — a
 *     `Retry-After` header (seconds) is the authoritative signal here,
 *     never `X-RateLimit-Reset`.
 * Callers (the worker, the recovery sweep) catch this specifically to
 * defer cleanly instead of recording a task/model failure for an
 * infrastructure condition that has nothing to do with the office's
 * own correctness — see this module's own `checkRateLimit` for the
 * free, pre-flight way to avoid ever triggering this in the first
 * place.
 */
export class GitHubRateLimitError extends GitHubClientError {
  readonly kind: "primary" | "secondary";
  /** Only ever set for a "secondary" (abuse-detection) throttle. */
  readonly retryAfterMs: number | null;
  /** Only ever set for a "primary" (quota-exhausted) throttle — the real Unix-ms timestamp the hourly window resets at. */
  readonly resetAt: number | null;

  constructor(message: string, status: number, kind: "primary" | "secondary", retryAfterMs: number | null, resetAt: number | null) {
    super(message, status);
    this.name = "GitHubRateLimitError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
    this.resetAt = resetAt;
  }
}

function classifyRateLimit(res: Response): { kind: "primary" | "secondary"; retryAfterMs: number | null; resetAt: number | null } | null {
  if (res.status !== 403 && res.status !== 429) return null;
  const retryAfterHeader = res.headers.get("retry-after");
  if (retryAfterHeader !== null) {
    const seconds = Number(retryAfterHeader);
    return { kind: "secondary", retryAfterMs: Number.isFinite(seconds) ? seconds * 1000 : null, resetAt: null };
  }
  const remainingHeader = res.headers.get("x-ratelimit-remaining");
  const resetHeader = res.headers.get("x-ratelimit-reset");
  if (remainingHeader === "0" && resetHeader !== null) {
    const resetSeconds = Number(resetHeader);
    return { kind: "primary", retryAfterMs: null, resetAt: Number.isFinite(resetSeconds) ? resetSeconds * 1000 : null };
  }
  return null;
}

async function throwForFailedResponse(res: Response, label: string): Promise<never> {
  const rateLimit = classifyRateLimit(res);
  const body = await safeBody(res);
  if (rateLimit) {
    const when = rateLimit.kind === "primary" ? `resets at ${new Date(rateLimit.resetAt!).toISOString()}` : `retry after ${rateLimit.retryAfterMs}ms`;
    throw new GitHubRateLimitError(`${label} failed: ${rateLimit.kind} GitHub rate limit (${when}): ${res.status} ${body}`, res.status, rateLimit.kind, rateLimit.retryAfterMs, rateLimit.resetAt);
  }
  throw new GitHubClientError(`${label} failed: ${res.status} ${body}`, res.status);
}

/**
 * The ONE GitHub REST endpoint explicitly documented to never consume
 * any of the rate limit it reports on — see
 * https://docs.github.com/en/rest/rate-limit/rate-limit. Every
 * GitHub-calling script in this codebase calls this FIRST, before any
 * real (quota-consuming) work, so a genuinely exhausted installation
 * token is detected and deferred for free instead of discovered by a
 * failed real request partway through a cycle.
 */
export interface RateLimitSnapshot {
  remaining: number;
  limit: number;
  used: number;
  /** Real Unix-ms timestamp the hourly "core" window resets at. */
  resetAt: number;
}
export async function checkRateLimit(config: GitHubClientConfig): Promise<RateLimitSnapshot> {
  const res = await fetch(`${GITHUB_API_BASE}/rate_limit`, { headers: authHeaders(config.token), cache: "no-store" });
  if (!res.ok) throw new GitHubClientError(`GET /rate_limit failed: ${res.status} ${await safeBody(res)}`, res.status);
  const data = (await res.json()) as { resources: { core: { remaining: number; limit: number; used: number; reset: number } } };
  const core = data.resources.core;
  return { remaining: core.remaining, limit: core.limit, used: core.used, resetAt: core.reset * 1000 };
}

export interface GitHubFile {
  content: string;
  sha: string;
}

export interface GitHubClientConfig {
  /** Never logged, never included in any thrown error message. */
  token: string;
  owner: string;
  repo: string;
  branch: string;
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

/**
 * Real, measured, whole-process API consumption (Priority 0 #4,
 * "reduce runtime resource consumption") — every `GitHubClient`
 * instance created anywhere in this process increments the SAME
 * counter, so a single `node scripts/ai-office-remote-worker.ts`
 * invocation (one real worker cycle) can report its true total request
 * count at the end, across every module (remote-state-store.ts,
 * remote-workspace-sync.ts, model-catalog.ts) that constructs its own
 * client instance rather than sharing one — avoids a much larger,
 * riskier refactor to thread a single shared instance through every
 * one of those call sites just to measure this.
 */
let globalRequestCount = 0;
export function getGlobalGitHubRequestCount(): number {
  return globalRequestCount;
}
export function resetGlobalGitHubRequestCount(): void {
  globalRequestCount = 0;
}

export class GitHubClient {
  private readonly config: GitHubClientConfig;
  /**
   * Real, measured API consumption (Priority 0 #4, "reduce runtime
   * resource consumption") — every real request this client instance
   * made, regardless of outcome. Deliberately counts failures too
   * (including rate-limited ones): the whole point is to see where
   * calls actually went, not just the successful ones. One instance
   * per script invocation in practice, so this is "calls this one
   * worker/sweep cycle made," exactly what needs measuring.
   */
  private requestCount = 0;

  constructor(config: GitHubClientConfig) {
    this.config = config;
  }

  getRequestCount(): number {
    return this.requestCount;
  }

  private async request(url: string, init?: RequestInit): Promise<Response> {
    this.requestCount += 1;
    globalRequestCount += 1;
    return fetch(url, init);
  }

  private repoUrl(path: string): string {
    return `${GITHUB_API_BASE}/repos/${this.config.owner}/${this.config.repo}${path}`;
  }

  /**
   * Returns `null` (not an error) when the file does not exist yet.
   * `cache: "no-store"` is required, not optional — caught by real
   * testing, not inferred: Next.js caches `fetch()` calls made from
   * Server Components by default, so without this, an owner could see
   * stale project/approval state on a legitimate reload after a
   * background worker (or their own just-submitted decision) changed it
   * — actively dangerous for state a background system is constantly
   * mutating out from under the page.
   */
  async getFile(path: string): Promise<GitHubFile | null> {
    const res = await this.request(this.repoUrl(`/contents/${path}?ref=${encodeURIComponent(this.config.branch)}`), {
      headers: authHeaders(this.config.token),
      cache: "no-store",
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      await throwForFailedResponse(res, `GET ${path}`);
    }
    const data = (await res.json()) as { content: string; encoding: string; sha: string };
    if (data.encoding !== "base64") {
      throw new GitHubClientError(`GET ${path} returned unexpected encoding "${data.encoding}"`, res.status);
    }
    return { content: Buffer.from(data.content, "base64").toString("utf-8"), sha: data.sha };
  }

  /**
   * `expectedSha`: pass the `sha` from a prior `getFile`, or `undefined`
   * only when creating a file that has never existed. Throws
   * `GitHubContentConflictError` (never silently overwrites) if the file
   * has changed since.
   */
  async putFile(path: string, content: string, opts: { message: string; expectedSha?: string }): Promise<{ sha: string }> {
    const res = await this.request(this.repoUrl(`/contents/${path}`), {
      method: "PUT",
      headers: { ...authHeaders(this.config.token), "Content-Type": "application/json" },
      body: JSON.stringify({
        message: opts.message,
        content: Buffer.from(content, "utf-8").toString("base64"),
        branch: this.config.branch,
        ...(opts.expectedSha ? { sha: opts.expectedSha } : {}),
      }),
    });
    if (res.status === 409 || res.status === 422) {
      throw new GitHubContentConflictError(path);
    }
    if (!res.ok) {
      await throwForFailedResponse(res, `PUT ${path}`);
    }
    const data = (await res.json()) as { content: { sha: string } };
    return { sha: data.content.sha };
  }

  /** Deletes a file. Requires its current `sha` (same optimistic-concurrency contract as `putFile`). */
  async deleteFile(path: string, opts: { message: string; expectedSha: string }): Promise<void> {
    const res = await this.request(this.repoUrl(`/contents/${path}`), {
      method: "DELETE",
      headers: { ...authHeaders(this.config.token), "Content-Type": "application/json" },
      body: JSON.stringify({ message: opts.message, sha: opts.expectedSha, branch: this.config.branch }),
    });
    if (res.status === 409 || res.status === 422) {
      throw new GitHubContentConflictError(path);
    }
    if (!res.ok) {
      await throwForFailedResponse(res, `DELETE ${path}`);
    }
  }

  /** Triggers `workflow_dispatch` for a workflow file already present on `this.config.branch` (a hard GitHub requirement — see docs). */
  async dispatchWorkflow(workflowFileName: string, inputs: Record<string, string>): Promise<void> {
    const res = await this.request(this.repoUrl(`/actions/workflows/${workflowFileName}/dispatches`), {
      method: "POST",
      headers: { ...authHeaders(this.config.token), "Content-Type": "application/json" },
      body: JSON.stringify({ ref: this.config.branch, inputs }),
    });
    if (!res.ok) {
      await throwForFailedResponse(res, `workflow_dispatch for ${workflowFileName}`);
    }
  }

  /**
   * Lists the immediate (non-recursive) entries of a directory in this
   * repo. Returns `null` (not an error) for a directory that doesn't
   * exist yet. Routed through `this.request`/`throwForFailedResponse`
   * like every other call here — real incident, Scenario B acceptance
   * run (2026-11-29): `remote-workspace-sync.ts`'s own recursive tree
   * walk used to call `fetch` directly for exactly this, so a real
   * rate limit surfaced as an uncounted, unclassified generic `Error`
   * instead of a `GitHubRateLimitError` the worker could recognize and
   * defer on.
   */
  async listDirectory(path: string): Promise<Array<{ path: string; type: "file" | "dir" }> | null> {
    const res = await this.request(this.repoUrl(`/contents/${path}?ref=${encodeURIComponent(this.config.branch)}`), {
      headers: authHeaders(this.config.token),
      cache: "no-store",
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      await throwForFailedResponse(res, `GET ${path} (directory listing)`);
    }
    return (await res.json()) as Array<{ path: string; type: "file" | "dir" }>;
  }

  async listWorkflowRuns(workflowFileName: string, opts: { perPage?: number } = {}): Promise<
    Array<{ id: number; status: string; conclusion: string | null; created_at: string; html_url: string }>
  > {
    const res = await this.request(this.repoUrl(`/actions/workflows/${workflowFileName}/runs?per_page=${opts.perPage ?? 10}&branch=${encodeURIComponent(this.config.branch)}`), {
      headers: authHeaders(this.config.token),
      cache: "no-store",
    });
    if (!res.ok) {
      await throwForFailedResponse(res, "list workflow runs");
    }
    const data = (await res.json()) as { workflow_runs: Array<{ id: number; status: string; conclusion: string | null; created_at: string; html_url: string }> };
    return data.workflow_runs;
  }
}

async function safeBody(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<unreadable body>";
  }
}
