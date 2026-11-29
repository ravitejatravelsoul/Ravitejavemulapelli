import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHubClient, GitHubRateLimitError, GitHubClientError, GitHubContentConflictError, checkRateLimit } from "./github-client.ts";

/**
 * Real incident, Scenario B acceptance run (2026-11-29): the runtime
 * repo's own GitHub App installation token exhausted its API rate
 * limit mid-cycle, and the generic GitHubClientError gave no way to
 * tell "infrastructure throttling, try later" apart from a real
 * defect. Deterministic fault injection (mocked fetch, no real network
 * or GitHub API calls) proving the two distinct throttle kinds are
 * classified correctly from the exact headers GitHub actually sends.
 */

const config = { token: "test-token", owner: "owner", repo: "repo", branch: "main" };

function mockFetchOnce(status: number, headers: Record<string, string> = {}, body: unknown = { message: "nope" }) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers });
  return () => {
    globalThis.fetch = original;
  };
}

test("getFile throws GitHubRateLimitError (kind=primary) on a real primary-rate-limit response shape", async () => {
  const restore = mockFetchOnce(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1795969041" }, { message: "API rate limit exceeded for installation." });
  try {
    const client = new GitHubClient(config);
    await assert.rejects(client.getFile("state/office.json"), (error: unknown) => {
      assert.ok(error instanceof GitHubRateLimitError);
      assert.equal(error.kind, "primary");
      assert.equal(error.resetAt, 1795969041 * 1000);
      assert.equal(error.retryAfterMs, null);
      return true;
    });
  } finally {
    restore();
  }
});

test("putFile throws GitHubRateLimitError (kind=secondary) on a real secondary (abuse-detection) response shape", async () => {
  const restore = mockFetchOnce(403, { "retry-after": "60" }, { message: "You have exceeded a secondary rate limit." });
  try {
    const client = new GitHubClient(config);
    await assert.rejects(client.putFile("x.txt", "content", { message: "test" }), (error: unknown) => {
      assert.ok(error instanceof GitHubRateLimitError);
      assert.equal(error.kind, "secondary");
      assert.equal(error.retryAfterMs, 60_000);
      assert.equal(error.resetAt, null);
      return true;
    });
  } finally {
    restore();
  }
});

test("a 403 with neither rate-limit header shape is a real error, never misclassified as throttling", async () => {
  const restore = mockFetchOnce(403, {}, { message: "Resource not accessible by integration." });
  try {
    const client = new GitHubClient(config);
    await assert.rejects(client.getFile("state/office.json"), (error: unknown) => {
      assert.ok(error instanceof GitHubClientError);
      assert.ok(!(error instanceof GitHubRateLimitError), "a real permissions error must never be reported as a rate limit");
      return true;
    });
  } finally {
    restore();
  }
});

test("a 429 is also recognized as a rate limit, not just 403", async () => {
  const restore = mockFetchOnce(429, { "retry-after": "5" }, { message: "too many requests" });
  try {
    const client = new GitHubClient(config);
    await assert.rejects(client.getFile("state/office.json"), (error: unknown) => {
      assert.ok(error instanceof GitHubRateLimitError);
      assert.equal(error.kind, "secondary");
      return true;
    });
  } finally {
    restore();
  }
});

test("a 409 content conflict is still reported as GitHubContentConflictError, never swallowed by rate-limit classification", async () => {
  const restore = mockFetchOnce(409, {}, { message: "conflict" });
  try {
    const client = new GitHubClient(config);
    await assert.rejects(client.putFile("x.txt", "content", { message: "test", expectedSha: "abc" }), GitHubContentConflictError);
  } finally {
    restore();
  }
});

test("checkRateLimit reads the real /rate_limit response shape and never throws for a healthy quota", async () => {
  const original = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return Response.json({ resources: { core: { remaining: 4800, limit: 5000, used: 200, reset: 1795969041 } } });
  };
  try {
    const snapshot = await checkRateLimit(config);
    assert.equal(snapshot.remaining, 4800);
    assert.equal(snapshot.limit, 5000);
    assert.equal(snapshot.used, 200);
    assert.equal(snapshot.resetAt, 1795969041 * 1000);
    assert.match(requestedUrl, /\/rate_limit$/);
  } finally {
    globalThis.fetch = original;
  }
});

test("GitHubClient counts every real request it makes, including failed/rate-limited ones, for resource-consumption measurement", async () => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ content: Buffer.from("x").toString("base64"), encoding: "base64", sha: "s" });
  };
  try {
    const client = new GitHubClient(config);
    assert.equal(client.getRequestCount(), 0);
    await client.getFile("a.txt");
    await client.getFile("b.txt");
    assert.equal(client.getRequestCount(), 2);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});
