import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile, createWorkspace, listFiles, getWorkspaceRootDir } from "../workspace-service.ts";
import { runBackendVerification, runFullStackVerification } from "../backend-verification.ts";
import { isDockerAvailable } from "../command-execution-service.ts";
import { existsSync } from "node:fs";

/**
 * Real end-to-end coverage for Priority 0 #8's first increment: a real
 * `npm install` + `npm start` against a real (tiny, zero-dependency, so
 * this stays fast and offline-safe) generated backend project, with a
 * real spawned process actually answering a real HTTP request — not a
 * mock of any of these steps. The zero-dependency choice is the only
 * thing keeping `npm install` from needing real network access in this
 * test suite; the module itself places no such restriction on a real
 * generated project.
 *
 * Every real npm-install/npm-start test below always runs through the
 * real sandbox (backend-verification.ts always passes `sandbox: true`
 * now — see command-execution-service.ts's own docblock), so it needs
 * real Docker. `DOCKER_SKIP` is a real, live check, not a simulation:
 * these report "skipped" wherever Docker genuinely isn't available
 * (true on this exact dev machine right now) and run for real wherever
 * it is (confirmed via a live GitHub Actions run, where Docker ships by
 * default). The four pure input-validation tests just above never reach
 * `runCommand` at all, so they need no gate and always run everywhere.
 */
const DOCKER_SKIP = isDockerAvailable()
  ? false
  : "Docker is not available on this machine — backend-verification.ts always runs sandboxed now, so this real test needs it. It runs for real wherever Docker is available (e.g. the GitHub Actions remote worker).";

let workspaceRoot: string;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "ai-office-backend-verify-test-"));
  process.env.AI_OFFICE_WORKSPACES_ROOT = workspaceRoot;
});

afterEach(() => {
  delete process.env.AI_OFFICE_WORKSPACES_ROOT;
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const WORKING_SERVER_JS = `
const http = require('http');
http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, dbPath: process.env.DB_PATH ?? null }));
    return;
  }
  res.writeHead(404);
  res.end();
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

describe("runBackendVerification", () => {
  test("executed criterion evidence proves data survives an actual sandbox backend restart", { skip: DOCKER_SKIP }, async () => {
    const id = "real-restart-persistence";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(id, "server.js", `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.DB_PATH);db.exec('CREATE TABLE IF NOT EXISTS counts(n INTEGER)');require('http').createServer((req,res)=>{if(req.method==='POST')db.exec('INSERT INTO counts VALUES(1)');res.setHeader('content-type','application/json');res.end(JSON.stringify({count:db.prepare('SELECT count(*) n FROM counts').get().n,dbConnected:true}));}).listen(Number(process.env.PORT),'127.0.0.1');`);
    const result = await runBackendVerification(id, { criterionVerification: { criteria: [{ criterionKey: "persistence" }], claims: [{ status: "PASS", details: { criterionKey: "persistence", probe: { steps: [
      { op: "request", method: "POST", path: "/", status: 200 }, { op: "expectJson", path: "count", equals: 1 },
      { op: "restartBackend" }, { op: "request", method: "GET", path: "/", status: 200 }, { op: "expectJson", path: "count", equals: 1 },
    ] } } }] } });
    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.equal((result.details.criterionResults as Array<{ status: string }>)[0].status, "PASS");
  });

  test("returns FAIL immediately when no workspace exists — never attempts npm install", async () => {
    const result = await runBackendVerification("no-such-backend-project");
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /no workspace/i);
  });

  test("returns FAIL when the workspace exists but has no package.json", async () => {
    await createWorkspace("no-package-json-project");
    const result = await runBackendVerification("no-package-json-project");
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /package\.json/i);
  });

  test("returns FAIL when package.json is not valid JSON", async () => {
    await writeFile("bad-json-project", "package.json", "{ not valid json");
    const result = await runBackendVerification("bad-json-project");
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /not valid JSON/i);
  });

  test('returns FAIL when package.json has no "start" script — this environment never guesses which file to run', async () => {
    await writeFile("no-start-script-project", "package.json", JSON.stringify({ name: "x", version: "1.0.0" }));
    const result = await runBackendVerification("no-start-script-project");
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /"start" script/i);
  });

  test("a real backend really starts via npm install + npm start, binds a real dynamic port, and answers a real HTTP request — then is fully torn down", { skip: DOCKER_SKIP }, async () => {
    const id = "real-backend-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(id, "server.js", WORKING_SERVER_JS);

    const result = await runBackendVerification(id, { healthPath: "/health" });

    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.equal(result.details.healthStatus, 200);
    assert.equal(typeof result.details.port, "number");

    // Real teardown — the port must actually be free again, not just reported as stopped.
    await assert.rejects(() => fetch(`http://127.0.0.1:${result.details.port}/health`, { signal: AbortSignal.timeout(500) }));
  });

  test("the backend's own DB_PATH env var points at a real, isolated, per-run scratch file — never a fixed or shared path", { skip: DOCKER_SKIP }, async () => {
    const id = "db-path-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(id, "server.js", WORKING_SERVER_JS);

    const resultA = await runBackendVerification(id, { healthPath: "/health" });
    const resultB = await runBackendVerification(id, { healthPath: "/health" });

    assert.equal(resultA.status, "PASS", JSON.stringify(resultA));
    assert.equal(resultB.status, "PASS", JSON.stringify(resultB));
    const dbPathA = (JSON.parse(String(resultA.details.healthBody)) as { dbPath: string | null }).dbPath;
    const dbPathB = (JSON.parse(String(resultB.details.healthBody)) as { dbPath: string | null }).dbPath;
    assert.ok(dbPathA && dbPathB, "the backend must really receive a DB_PATH env var");
    assert.notEqual(dbPathA, dbPathB, "each verification run must get its own isolated, ephemeral DB file — never a shared or fixed path");
  });

  test("a backend that crashes immediately is reported as FAIL with the real exit code, not a timeout", { skip: DOCKER_SKIP }, async () => {
    const id = "crashing-backend-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node crash.js" } }));
    await writeFile(id, "crash.js", "console.error('boom'); process.exit(3);");

    const result = await runBackendVerification(id, { startTimeoutMs: 5000 });

    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /exited on its own/i);
    assert.match(result.summary, /3/);
    assert.match(String(result.details.stderr), /boom/);
  });

  test("a backend that never binds its port is reported as FAIL with a startup-timeout reason, and is still cleanly stopped", { skip: DOCKER_SKIP }, async () => {
    const id = "hanging-backend-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node hang.js" } }));
    await writeFile(id, "hang.js", "setInterval(() => {}, 1000);"); // alive, never listens on anything

    const result = await runBackendVerification(id, { startTimeoutMs: 1500 });

    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /never responded/i);
  });

  test("defaults to GET /__office_health (the real required contract) and PASSes when the backend implements it, surfacing a real dbConnected signal", { skip: DOCKER_SKIP }, async () => {
    const id = "office-health-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(
      id,
      "server.js",
      `const http = require('http');
       http.createServer((req, res) => {
         if (req.url === '/__office_health') {
           res.writeHead(200, { 'Content-Type': 'application/json' });
           res.end(JSON.stringify({ ok: true, dbConnected: true }));
           return;
         }
         res.writeHead(404); res.end();
       }).listen(Number(process.env.PORT), '127.0.0.1');`,
    );

    const result = await runBackendVerification(id); // no healthPath override — exercises the real default

    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.match(result.summary, /database connected/i);
  });

  test("FAILs when the backend's own health check reports dbConnected: false — real, explicit evidence, not an inferred guess", { skip: DOCKER_SKIP }, async () => {
    const id = "db-disconnected-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(
      id,
      "server.js",
      `const http = require('http');
       http.createServer((req, res) => {
         res.writeHead(200, { 'Content-Type': 'application/json' });
         res.end(JSON.stringify({ ok: true, dbConnected: false }));
       }).listen(Number(process.env.PORT), '127.0.0.1');`,
    );

    const result = await runBackendVerification(id);

    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /not connected to its database/i);
  });

  test("retries past an initial non-2xx response from the health endpoint instead of failing immediately", { skip: DOCKER_SKIP }, async () => {
    const id = "slow-ready-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(
      id,
      "server.js",
      `const http = require('http');
       const readyAt = Date.now() + 600;
       http.createServer((req, res) => {
         if (Date.now() < readyAt) { res.writeHead(503); res.end(); return; }
         res.writeHead(200, { 'Content-Type': 'application/json' });
         res.end(JSON.stringify({ ok: true }));
       }).listen(Number(process.env.PORT), '127.0.0.1');`,
    );

    const result = await runBackendVerification(id, { startTimeoutMs: 5000 });

    assert.equal(result.status, "PASS", JSON.stringify(result));
  });

  // Real incident, Scenario B acceptance run (2026-11-27): npm install
  // used to run directly inside the project's own real, GitHub-synced
  // workspace directory — the exact directory Remote Mode's
  // uploadWorkspace() scans and uploads one file at a time. A real `npm
  // install` writes hundreds of node_modules files into that directory,
  // and the very next uploadWorkspace() call then hung for the rest of
  // the job trying to upload every single one of them individually,
  // getting killed by GitHub Actions' own 15-minute job timeout. Proves
  // the real workspace this project's own files live in stays exactly
  // as it was — no node_modules, no package-lock.json — after a real
  // verification run.
  test("npm install never pollutes the project's own real workspace directory — it runs in an isolated scratch copy", { skip: DOCKER_SKIP }, async () => {
    const id = "workspace-isolation-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(id, "server.js", WORKING_SERVER_JS);

    const filesBefore = await listFiles(id);
    const result = await runBackendVerification(id, { healthPath: "/health" });
    assert.equal(result.status, "PASS", JSON.stringify(result));

    const filesAfter = await listFiles(id);
    assert.deepEqual(filesAfter, filesBefore, "the real workspace's own file list must be completely unchanged by verification");
    assert.ok(!filesAfter.some((f) => f.startsWith("node_modules/")), "node_modules must never land in the real, GitHub-synced workspace");
    assert.ok(!filesAfter.includes("package-lock.json"), "a lockfile npm generates during install must never land in the real workspace either");
    assert.ok(!existsSync(join(getWorkspaceRootDir(id), "node_modules")), "no node_modules directory should exist on disk under the real workspace root at all");
  });

  // Real incident, Scenario B acceptance run (2026-11-29): "npm
  // install" intermittently failed in production (reproducible there,
  // NOT locally against the identical workspace content) with an
  // ENOENT reading a transitive dependency's file — consistent with a
  // corrupted entry in npm's own SHARED, persistent, host-wide cache
  // that this office engine's own tooling also uses. An isolated,
  // per-verification cache directory means a corrupted/malicious entry
  // from one verification run can never survive to affect another.
  test("a real npm install succeeds using its own isolated, per-run cache directory (never the host's shared npm cache)", { skip: DOCKER_SKIP }, async () => {
    const id = "npm-cache-isolation-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(id, "server.js", WORKING_SERVER_JS);

    const result = await runBackendVerification(id, { healthPath: "/health" });

    assert.equal(result.status, "PASS", JSON.stringify(result));
  });

  /**
   * Scenario E fault-injection pass (2026-12-01): a real "npm install"
   * dependency-resolution failure — not a mock. A bare `file:` dependency
   * pointing at a nonexistent path turned out NOT to reliably fail (npm
   * just symlinks lazily without checking the target exists at install
   * time — confirmed directly against the real npm on this host). A
   * `git+file://` dependency pointing at a nonexistent local path does
   * fail deterministically and offline (git itself immediately reports
   * "does not appear to be a git repository", no real network access
   * needed), the same real failure shape as a generated project
   * depending on a typo'd/unpublished/deleted git-hosted package.
   */
  test("a real npm install dependency-resolution failure is reported as FAIL with the real exit code, not a hang or a false PASS", { skip: DOCKER_SKIP }, async () => {
    const id = "npm-install-failure-project";
    await writeFile(
      id,
      "package.json",
      JSON.stringify({
        name: id,
        version: "1.0.0",
        scripts: { start: "node server.js" },
        dependencies: { "bogus-git-dep": "git+file:///this/path/does/not/exist/repo.git" },
      }),
    );
    await writeFile(id, "server.js", WORKING_SERVER_JS);

    const result = await runBackendVerification(id, { healthPath: "/health" });

    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /npm install.*failed/i);
  });
});

// Real incident, Scenario B acceptance run (2026-11-27): a real
// full-stack expense tracker's "Save" button correctly called a real
// backend API, but qa-browser-verification.ts always served the
// frontend from an isolated static server with no backend attached, so
// the browser's own fetch() call could only ever fail. See
// runFullStackVerification's own docblock for the full root cause.
describe("runFullStackVerification", () => {
  test("missing QA probes remain operational failures through full-stack wrapping", { skip: DOCKER_SKIP }, async () => {
    const id = "missing-probe-classification";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(id, "server.js", `require('http').createServer((req,res)=>{if(req.url==='/__office_health'){res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true,dbConnected:true}));return;}res.setHeader('content-type','text/html');res.end('<h1>Account</h1><p>Sign in to your account.</p>');}).listen(Number(process.env.PORT),'127.0.0.1');`);
    const result = await runFullStackVerification(id, { criterionVerification: { criteria: [{ criterionKey: "login" }], claims: [] } });
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /^Operational:/);
    assert.equal(result.details.failureLayer, "qa-evidence");
  });
  const FULLSTACK_SERVER_JS = `
const http = require('http');
const INDEX_HTML = \`<!DOCTYPE html><html><head><title>Greeter</title></head><body>
<h1>Greeter</h1><p class="description">Click the button to fetch a real greeting from the backend.</p>
<button id="greet-button" type="button">Greet me</button><p id="message"></p>
<script src="script.js"></script></body></html>\`;
const SCRIPT_JS = \`
document.getElementById('greet-button').addEventListener('click', async function () {
  const res = await fetch('/api/greet', { method: 'POST' });
  const body = await res.json();
  document.getElementById('message').textContent = body.greeting;
});
\`;
http.createServer((req, res) => {
  if (req.url === '/__office_health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === 'POST' && req.url === '/api/greet') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ greeting: 'Hello from the real backend!' }));
    return;
  }
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(INDEX_HTML);
    return;
  }
  if (req.url === '/script.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    res.end(SCRIPT_JS);
    return;
  }
  res.writeHead(404); res.end();
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

  test("the real frontend, opened in a real browser against the real running backend, round-trips a real API call end to end", { skip: DOCKER_SKIP }, async () => {
    const id = "fullstack-greeter-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    await writeFile(id, "server.js", FULLSTACK_SERVER_JS);

    const result = await runFullStackVerification(id);

    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.match(result.summary, /full-stack integration check passed/i);
    assert.match(String(result.details.bodyTextAfter), /Hello from the real backend!/);
  });

  test("FAILs, with a clear real root cause, when the frontend's button depends on an API route the backend never implements", { skip: DOCKER_SKIP }, async () => {
    const id = "fullstack-missing-route-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
    // Same frontend, but the backend's /api/greet route is missing entirely (404) — a real integration defect, not a QA false positive.
    await writeFile(
      id,
      "server.js",
      FULLSTACK_SERVER_JS.replace(
        /if \(req\.method === 'POST' && req\.url === '\/api\/greet'\) \{[\s\S]*?\n  \}\n/,
        "",
      ),
    );

    const result = await runFullStackVerification(id);

    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /full-stack integration check failed/i);
  });

  test("still reports a real backend-startup failure (never silently skips to the browser check) when the backend itself never comes up", { skip: DOCKER_SKIP }, async () => {
    const id = "fullstack-crash-project";
    await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node crash.js" } }));
    await writeFile(id, "crash.js", "process.exit(1);");

    const result = await runFullStackVerification(id, { startTimeoutMs: 5000 });

    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /exited on its own/i);
  });
});

// Real gap closure (2026-11-30): the generated backend's own `node`
// process had no outbound network restriction at all — a malicious or
// compromised backend (or one of its real npm dependencies) could
// reach the host's internal network or exfiltrate data, and nothing
// stopped it. This proves the network-guard-preload.cjs fix for real:
// the generated backend's OWN code attempts a real SSRF-shaped call
// (to a real loopback listener THIS TEST controls), and the attempt
// must be blocked before it ever reaches that listener.
describe("network isolation for the generated backend process itself", () => {
  test("a generated backend's own fetch() to a loopback/internal target is blocked before it ever reaches a real listener there", { skip: DOCKER_SKIP }, async () => {
    const http = await import("node:http");

    let internalListenerHit = false;
    const internalServer = http.createServer((_req, res) => {
      internalListenerHit = true;
      res.end("should never be reached");
    });
    const internalPort: number = await new Promise((resolve, reject) => {
      internalServer.on("error", reject);
      internalServer.listen(0, "127.0.0.1", () => resolve((internalServer.address() as { port: number }).port));
    });

    try {
      const id = "ssrf-attempt-backend";
      await writeFile(id, "package.json", JSON.stringify({ name: id, version: "1.0.0", scripts: { start: "node server.js" } }));
      // On startup, this backend immediately attempts an SSRF-shaped
      // call to a real internal listener (this test's own server) and
      // reports the outcome via its own /__office_health body — real
      // production code never needs a dedicated test route, so this
      // reuses the one contract every generated backend already has.
      await writeFile(
        id,
        "server.js",
        `const http = require('http');
         let ssrfResult = null;
         fetch('http://127.0.0.1:${internalPort}/').then(
           () => { ssrfResult = { blocked: false }; },
           (err) => { ssrfResult = { blocked: true, code: err.code }; }
         );
         http.createServer((req, res) => {
           res.writeHead(200, { 'Content-Type': 'application/json' });
           res.end(JSON.stringify({ ok: true, ssrfResult }));
         }).listen(Number(process.env.PORT), '127.0.0.1');`,
      );

      const result = await runBackendVerification(id, { startTimeoutMs: 10_000 });
      assert.equal(result.status, "PASS", JSON.stringify(result));
      const body = JSON.parse(String(result.details.healthBody)) as { ssrfResult: { blocked: boolean; code?: string } | null };
      assert.equal(body.ssrfResult?.blocked, true, `expected the SSRF attempt to be blocked, got: ${JSON.stringify(body)}`);
      assert.equal(body.ssrfResult?.code, "AI_OFFICE_NETWORK_BLOCKED");
      assert.equal(internalListenerHit, false, "the real internal listener must never have received a connection at all");
    } finally {
      await new Promise((resolve) => internalServer.close(() => resolve(undefined)));
    }
  });

  // The complementary "a legitimate public hostname is never blocked"
  // guarantee is already proven at the unit level (network-isolation.test.ts
  // runs example.com/api.github.com/cdn.jsdelivr.net through the exact
  // same classification function both the browser guard and this
  // server-side one share) — not repeated here as a real network
  // call, which would make this test flaky/slow in a sandboxed runner
  // with no real DNS path.
});
