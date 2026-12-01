"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- this file is plain CommonJS by necessity; see its own docblock. */

/**
 * Real incident/gap closure (2026-11-30, GitHub throttling/runtime
 * resilience follow-up): a generated backend's real `node` process had
 * NO restriction at all on its own outbound network access — only the
 * QA BROWSER driving the frontend was ever sandboxed that way (see
 * network-isolation.ts). A malicious or compromised generated backend
 * (or one of its real npm dependencies) could reach the host's
 * internal network (SSRF against another local/cloud-metadata service)
 * or exfiltrate data to an attacker's own server, and nothing stopped
 * it.
 *
 * This is a plain, dependency-free CommonJS file — NOT TypeScript, and
 * NOT part of this codebase's own module graph — loaded directly into
 * the generated backend's `node` process via `NODE_OPTIONS=--require
 * <absolute path to this file>` (see backend-verification.ts). It
 * cannot `require()` network-isolation.ts (or anything else in this
 * codebase): that process never runs through this project's own TS
 * loader at all. Its copy of the host-matching rule is intentionally
 * identical to, but a separate, standalone copy of,
 * network-isolation.ts's `isBlockedNetworkTarget` — kept in sync by
 * network-isolation.test.ts, which runs the same table of hostnames
 * through both and asserts they agree.
 *
 * Patches the two places ALL of Node's own HTTP client paths
 * ultimately go through: the low-level `http`/`https` modules
 * (covers `express`, `axios`, and any other library built on them)
 * and the global `fetch` (Node's own built-in, undici-based
 * implementation, which does NOT route through `http`/`https` at
 * all, and so needs its own, separate patch). Any attempted
 * connection to a blocked target throws synchronously/rejects before
 * any real socket is ever opened.
 */

function isBlockedNetworkTarget(hostname) {
  var h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0.0.0.0") return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^fe80:|^fc[0-9a-f]{2}:|^fd[0-9a-f]{2}:/.test(h)) return true;
  return false;
}

var BLOCKED_MESSAGE = "AI Office network isolation: this generated backend process is not permitted to reach internal/loopback/link-local network targets.";

function guardHostname(hostname) {
  if (isBlockedNetworkTarget(hostname)) {
    var err = new Error(BLOCKED_MESSAGE + " (target: " + hostname + ")");
    err.code = "AI_OFFICE_NETWORK_BLOCKED";
    throw err;
  }
}

function extractHostFromHttpArgs(args) {
  // Node's http(s).request/get accept either (url), (url, options, cb),
  // (options), or (options, cb) — the hostname can live in a string
  // URL, a URL object, or an options object's `hostname`/`host`.
  var first = args[0];
  if (typeof first === "string") {
    try {
      return new URL(first).hostname;
    } catch {
      return null;
    }
  }
  if (first && typeof first === "object") {
    if (first instanceof URL) return first.hostname;
    if (typeof first.hostname === "string") return first.hostname;
    if (typeof first.host === "string") return first.host.split(":")[0];
  }
  return null;
}

function patchHttpModule(moduleName) {
  var mod = require(moduleName);
  var originalRequest = mod.request;
  var originalGet = mod.get;

  function wrap(original) {
    return function () {
      var host = extractHostFromHttpArgs(arguments);
      if (host) guardHostname(host);
      return original.apply(mod, arguments);
    };
  }

  mod.request = wrap(originalRequest);
  mod.get = wrap(originalGet);
}

patchHttpModule("http");
patchHttpModule("https");

if (typeof globalThis.fetch === "function") {
  var originalFetch = globalThis.fetch;
  globalThis.fetch = function (input) {
    var urlString = typeof input === "string" ? input : input && input.url ? input.url : String(input);
    try {
      var hostname = new URL(urlString, "http://localhost/").hostname;
      guardHostname(hostname);
    } catch (e) {
      if (e && e.code === "AI_OFFICE_NETWORK_BLOCKED") return Promise.reject(e);
      // Not a parseable absolute URL — let the real fetch() surface its own real error.
    }
    return originalFetch.apply(globalThis, arguments);
  };
}

module.exports = { isBlockedNetworkTarget: isBlockedNetworkTarget };
