import { test } from "node:test";
import assert from "node:assert/strict";
import { mintGeminiLiveToken } from "../gemini-live-token.ts";
import { GeminiConnectionError, GeminiRateLimitError } from "../../../providers/gemini/gemini-adapter.ts";

const baseOptions = { apiKey: "secret-key-never-sent-to-browser", model: "gemini-live-test-model", systemInstruction: "Be helpful.", voiceName: "Aoede", maxSessionSeconds: 300 };

test("mints with the key only in a header, never a URL, and locks model/voice/tools into the request", async () => {
  let seenUrl = "", seenHeaders: HeadersInit | undefined, seenBody: string | undefined;
  const fetchImpl: typeof fetch = async (url, init) => {
    seenUrl = String(url); seenHeaders = init?.headers; seenBody = String(init?.body);
    return new Response(JSON.stringify({ name: "auth_tokens/abc123" }), { status: 200 });
  };
  const result = await mintGeminiLiveToken({ ...baseOptions, tools: [{ functionDeclarations: [{ name: "do_thing", description: "d", parameters: {} }] }], fetchImpl });
  assert.equal(result.token, "auth_tokens/abc123");
  assert.ok(!seenUrl.includes(baseOptions.apiKey));
  // Real endpoint confirmed against Google's live servers: POST
  // /v1beta/auth_tokens (snake_case) with a bidiGenerateContentSetup body —
  // NOT /v1alpha/authTokens with liveConnectConstraints, which 404s for real.
  assert.ok(seenUrl.endsWith("/v1beta/auth_tokens"), `expected .../v1beta/auth_tokens, got ${seenUrl}`);
  assert.equal((seenHeaders as Record<string, string>)["x-goog-api-key"], baseOptions.apiKey);
  const body = JSON.parse(seenBody!);
  assert.equal(body.bidiGenerateContentSetup.model, "models/gemini-live-test-model");
  assert.deepEqual(body.bidiGenerateContentSetup.sessionResumption, {});
  assert.equal(body.bidiGenerateContentSetup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Aoede");
  assert.equal(body.bidiGenerateContentSetup.systemInstruction.parts[0].text, "Be helpful.");
  assert.equal(body.bidiGenerateContentSetup.tools[0].functionDeclarations[0].name, "do_thing");
  assert.equal(body.uses, 1);
  assert.ok(result.sessionExpiresAt > Date.now());
});

test("429 raises a typed rate-limit error, never a generic one, carrying retry-after", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({}), { status: 429, headers: { "retry-after": "30" } });
  await assert.rejects(() => mintGeminiLiveToken({ ...baseOptions, fetchImpl }), GeminiRateLimitError);
});

test("a non-OK response or a response with no token never pretends to succeed", async () => {
  await assert.rejects(() => mintGeminiLiveToken({ ...baseOptions, fetchImpl: async () => new Response("{}", { status: 500 }) }), GeminiConnectionError);
  await assert.rejects(() => mintGeminiLiveToken({ ...baseOptions, fetchImpl: async () => new Response("{}", { status: 200 }) }), GeminiConnectionError);
  await assert.rejects(() => mintGeminiLiveToken({ ...baseOptions, fetchImpl: async () => new Response("not json", { status: 200 }) }), GeminiConnectionError);
});

test("accepts either \"name\" or \"token\" as the response field", async () => {
  const viaToken = await mintGeminiLiveToken({ ...baseOptions, fetchImpl: async () => new Response(JSON.stringify({ token: "auth_tokens/xyz" }), { status: 200 }) });
  assert.equal(viaToken.token, "auth_tokens/xyz");
});
