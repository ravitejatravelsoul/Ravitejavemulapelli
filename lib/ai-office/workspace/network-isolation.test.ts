import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlockedNetworkTarget } from "./network-isolation.ts";

/**
 * network-guard-preload.cjs (loaded into a generated backend's own
 * `node` process, where no TypeScript module can be imported) keeps a
 * separate, standalone copy of this exact rule rather than importing
 * this file. This table is run through BOTH implementations and
 * asserts they agree on every case, so the two can never silently
 * drift apart.
 */
const CASES: Array<{ hostname: string; blocked: boolean }> = [
  { hostname: "localhost", blocked: true },
  { hostname: "LOCALHOST", blocked: true },
  { hostname: "127.0.0.1", blocked: true },
  { hostname: "127.5.5.5", blocked: true },
  { hostname: "0.0.0.0", blocked: true },
  { hostname: "::1", blocked: true },
  { hostname: "[::1]", blocked: true },
  { hostname: "10.0.0.1", blocked: true },
  { hostname: "10.255.255.255", blocked: true },
  { hostname: "192.168.1.1", blocked: true },
  { hostname: "172.16.0.1", blocked: true },
  { hostname: "172.31.255.255", blocked: true },
  { hostname: "172.15.0.1", blocked: false },
  { hostname: "172.32.0.1", blocked: false },
  { hostname: "169.254.169.254", blocked: true }, // cloud metadata endpoint
  { hostname: "fe80::1", blocked: true },
  { hostname: "fc00::1", blocked: true },
  { hostname: "fd12::1", blocked: true },
  { hostname: "example.com", blocked: false },
  { hostname: "api.github.com", blocked: false },
  { hostname: "cdn.jsdelivr.net", blocked: false },
  { hostname: "8.8.8.8", blocked: false },
];

test("isBlockedNetworkTarget correctly classifies every real case this office relies on", () => {
  for (const { hostname, blocked } of CASES) {
    assert.equal(isBlockedNetworkTarget(hostname), blocked, `hostname "${hostname}" should be blocked=${blocked}`);
  }
});

test("network-guard-preload.cjs's own standalone copy agrees with network-isolation.ts on every case — the two must never drift apart", async () => {
  // Deliberately run in an isolated child process, never required
  // directly into this test process: loading it patches the real
  // global http/https/fetch as a side effect (that's its whole job),
  // which would break every OTHER test in this same process that
  // makes a real loopback call (several do, elsewhere in this suite).
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const preloadPath = fileURLToPath(new URL("./network-guard-preload.cjs", import.meta.url));
  const script = `const mod = require(${JSON.stringify(preloadPath)}); console.log(JSON.stringify(${JSON.stringify(CASES.map((c) => c.hostname))}.map(mod.isBlockedNetworkTarget)));`;
  const output = execFileSync(process.execPath, ["-e", script], { encoding: "utf8" });
  const results = JSON.parse(output) as boolean[];
  CASES.forEach((c, i) => {
    assert.equal(results[i], c.blocked, `preload.cjs disagrees with network-isolation.ts for "${c.hostname}"`);
    assert.equal(results[i], isBlockedNetworkTarget(c.hostname), `preload.cjs and network-isolation.ts disagree with each other for "${c.hostname}"`);
  });
});
