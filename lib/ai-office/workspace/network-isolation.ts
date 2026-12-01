/**
 * The single, shared definition of "a network target the UNTRUSTED
 * generated-code execution paths in this office may never reach" —
 * every loopback address, every RFC1918 private range, and every
 * link-local address (169.254.0.0/16 also covers the cloud-metadata
 * endpoint IP several cloud providers use, a classic SSRF credential-
 * exfiltration target). Originally lived only inside
 * qa-browser-verification.ts (the headless browser's own network
 * check); extracted here so backend-verification.ts's server-side
 * guard (see network-guard-preload.cjs) enforces the EXACT same rule
 * against the real backend PROCESS a generated project starts, not
 * just the browser driving its frontend. Deliberately does NOT
 * restrict public internet hosts — a deliverable legitimately
 * referencing a real CDN script/stylesheet (or, for a backend, a real
 * third-party API) must keep working.
 *
 * `network-guard-preload.cjs` is a plain, dependency-free CommonJS
 * file loaded via `NODE_OPTIONS=--require` directly into a generated
 * backend's own `node` process — it cannot `require()` this (or any
 * other) TypeScript module, since that process never runs through
 * this codebase's own TS loader. Its copy of this exact logic is
 * necessarily duplicated, not imported; `network-isolation.test.ts`
 * runs the SAME table of hostnames through both implementations and
 * asserts they agree, so the two can never silently drift apart.
 */
export function isBlockedNetworkTarget(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0.0.0.0") return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^fe80:|^fc[0-9a-f]{2}:|^fd[0-9a-f]{2}:/.test(h)) return true;
  return false;
}
