import { test } from "node:test";
import assert from "node:assert/strict";
import { getGeminiLiveConfig } from "../gemini-live-config.ts";

function clearEnv() {
  for (const k of ["GEMINI_API_KEY", "AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED", "AI_OFFICE_GEMINI_LIVE_MODEL", "AI_OFFICE_GEMINI_LIVE_MAX_SESSION_SECONDS", "AI_OFFICE_GEMINI_LIVE_IDLE_DISCONNECT_SECONDS"]) delete process.env[k];
}

test("missing key, missing confirmation and missing model each fail closed with a distinct reason", () => {
  clearEnv();
  try {
    assert.equal(getGeminiLiveConfig().configured, false);
    assert.match(getGeminiLiveConfig().reason ?? "", /GEMINI_API_KEY/);
    process.env.GEMINI_API_KEY = "test-key";
    assert.match(getGeminiLiveConfig().reason ?? "", /FREE_TIER_CONFIRMED/);
    process.env.AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED = "true";
    assert.match(getGeminiLiveConfig().reason ?? "", /AI_OFFICE_GEMINI_LIVE_MODEL/);
    process.env.AI_OFFICE_GEMINI_LIVE_MODEL = "gemini-live-test-model";
    const config = getGeminiLiveConfig();
    assert.equal(config.configured, true);
    assert.equal(config.model, "gemini-live-test-model");
    assert.equal(config.apiKey, "test-key");
  } finally { clearEnv(); }
});

test("a confirmation value other than the literal string \"true\" never enables Live", () => {
  clearEnv();
  try {
    process.env.GEMINI_API_KEY = "test-key";
    process.env.AI_OFFICE_GEMINI_LIVE_MODEL = "gemini-live-test-model";
    for (const value of ["TRUE", "1", "yes", " true", "true "]) {
      process.env.AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED = value;
      assert.equal(getGeminiLiveConfig().configured, false, value);
    }
  } finally { clearEnv(); }
});

test("session duration bounds are clamped, not silently ignored, and default when unset or invalid", () => {
  clearEnv();
  try {
    assert.equal(getGeminiLiveConfig().maxSessionSeconds, 600);
    assert.equal(getGeminiLiveConfig().idleDisconnectSeconds, 45);
    process.env.AI_OFFICE_GEMINI_LIVE_MAX_SESSION_SECONDS = "99999";
    assert.equal(getGeminiLiveConfig().maxSessionSeconds, 1800);
    process.env.AI_OFFICE_GEMINI_LIVE_MAX_SESSION_SECONDS = "not-a-number";
    assert.equal(getGeminiLiveConfig().maxSessionSeconds, 600);
    process.env.AI_OFFICE_GEMINI_LIVE_IDLE_DISCONNECT_SECONDS = "0";
    assert.equal(getGeminiLiveConfig().idleDisconnectSeconds, 10);
  } finally { clearEnv(); }
});
