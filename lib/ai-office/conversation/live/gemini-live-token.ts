import "server-only";
import { GeminiConnectionError, GeminiRateLimitError, GeminiTimeoutError } from "../../providers/gemini/gemini-adapter.ts";

/**
 * Mints a short-lived Gemini Live ephemeral token server-side, exactly so
 * the permanent GEMINI_API_KEY never reaches the browser (brief §1:
 * "Never expose the permanent API key to the browser"). The token's
 * `liveConnectConstraints` locks the model, voice, system instruction and
 * tool declarations into the token itself — the browser only ever learns
 * the token string, never the key, and cannot renegotiate a different
 * model/config than what this server minted. One use, short connect
 * window; the *session* itself (newSessionExpireTime) is allowed to run
 * for the caller-supplied bounded duration — see getGeminiLiveConfig()'s
 * maxSessionSeconds.
 */

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
const CONNECT_WINDOW_MS = 3 * 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface MintLiveTokenOptions {
  apiKey: string;
  model: string;
  systemInstruction: string;
  voiceName: string;
  languageCode?: string;
  maxSessionSeconds: number;
  tools?: Array<{ functionDeclarations: Array<{ name: string; description: string; parameters: Record<string, unknown> }> }>;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface MintedLiveToken {
  token: string;
  expiresAt: number;
  sessionExpiresAt: number;
}

interface AuthTokenResponse {
  name?: string;
  token?: string;
}

export async function mintGeminiLiveToken(options: MintLiveTokenOptions): Promise<MintedLiveToken> {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = Date.now();
  const expireTime = new Date(now + CONNECT_WINDOW_MS).toISOString();
  const newSessionExpireTime = new Date(now + options.maxSessionSeconds * 1000).toISOString();

  const body = {
    uses: 1,
    expireTime,
    newSessionExpireTime,
    bidiGenerateContentSetup: {
      model: `models/${options.model}`,
      sessionResumption: {},
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voiceName } },
          ...(options.languageCode ? { languageCode: options.languageCode } : {}),
        },
      },
      systemInstruction: { parts: [{ text: options.systemInstruction }] },
      outputAudioTranscription: {},
      inputAudioTranscription: {},
      ...(options.tools ? { tools: options.tools } : {}),
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    try {
      response = await fetchImpl(`${baseUrl}/v1beta/auth_tokens`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": options.apiKey },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) throw new GeminiTimeoutError(`Operational: Gemini Live token request timed out after ${timeoutMs}ms.`);
      throw new GeminiConnectionError("Operational: Could not reach Gemini to mint a Live session token: connection failed");
    }
    if (response.status === 429) throw new GeminiRateLimitError("Operational: Gemini Live token minting was rate-limited (HTTP 429).", response.headers?.get("retry-after"));
    if (!response.ok) throw new GeminiConnectionError(`Operational: Gemini Live token minting responded with HTTP ${response.status}.`);
    let parsed: AuthTokenResponse;
    try {
      parsed = (await response.json()) as AuthTokenResponse;
    } catch {
      throw new GeminiConnectionError("Operational: Gemini Live token response body was not valid JSON.");
    }
    const token = parsed.name ?? parsed.token;
    if (!token) throw new GeminiConnectionError("Operational: Gemini Live token response included no token.");
    return { token, expiresAt: now + CONNECT_WINDOW_MS, sessionExpiresAt: now + options.maxSessionSeconds * 1000 };
  } finally {
    clearTimeout(timer);
  }
}
