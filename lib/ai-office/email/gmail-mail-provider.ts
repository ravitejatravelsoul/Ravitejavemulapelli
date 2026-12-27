import "server-only";
import type { InboundEmail, MailProvider, OutboundEmail, SendEmailResult } from "./mail-provider.ts";

/**
 * A real Gmail REST implementation — plain `fetch` against Google's
 * documented HTTP APIs (OAuth2 token endpoint + Gmail API v1), never
 * the `googleapis` SDK, matching this codebase's existing convention of
 * not adding a vendor SDK dependency for a provider most environments
 * never actually invoke (see TwilioCommunicationProvider's identical
 * reasoning). Selecting this provider requires an explicit
 * `EMAIL_PROVIDER=gmail` — see `provider-factory.ts`, which defaults to
 * the mock provider otherwise even if Gmail credentials happen to be
 * present in the environment.
 *
 * Credentials are a standard Google OAuth2 "installed app" / "web app"
 * refresh token obtained once, out of band, by the owner (see the
 * setup steps this phase's final report documents) — never a service
 * account, since this mailbox is a personal Gmail account, not a
 * Workspace domain the owner administers.
 */
export interface GmailConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  mailboxAddress: string;
}

interface GmailAccessToken {
  value: string;
  expiresAtMs: number;
}

export class GmailMailProvider implements MailProvider {
  readonly name = "gmail";
  private readonly config: GmailConfig;
  private cachedToken: GmailAccessToken | null = null;

  constructor(config: GmailConfig) {
    this.config = config;
  }

  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAtMs > Date.now() + 30_000) {
      return this.cachedToken.value;
    }
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        refresh_token: this.config.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) {
      // Never include the refresh token or response body (which may
      // echo request params) in a thrown error message — this can
      // surface in logs/UI, and spec §3 requires credentials never be
      // exposed there.
      throw new Error(`Gmail OAuth token refresh failed: HTTP ${res.status}. Check that the refresh token has not been revoked or expired.`);
    }
    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.cachedToken = { value: data.access_token, expiresAtMs: Date.now() + data.expires_in * 1000 };
    return this.cachedToken.value;
  }

  private async authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getAccessToken();
    return fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  }

  async listNewInboundMessages(input: { mailbox: string; sinceCheckpoint: string | null; maxResults?: number }): Promise<{
    messages: InboundEmail[];
    nextCheckpoint: string;
  }> {
    // `sinceCheckpoint === null` (first-ever sync): establish a fresh
    // Gmail `historyId` baseline and return NO messages — spec §11
    // explicitly forbids replaying historical email on initial
    // connection.
    if (input.sinceCheckpoint === null) {
      const profileRes = await this.authedFetch("https://gmail.googleapis.com/gmail/v1/users/me/profile");
      if (!profileRes.ok) throw new Error(`Gmail profile fetch failed: HTTP ${profileRes.status}`);
      const profile = (await profileRes.json()) as { historyId: string };
      return { messages: [], nextCheckpoint: profile.historyId };
    }

    const historyUrl = new URL("https://gmail.googleapis.com/gmail/v1/users/me/history");
    historyUrl.searchParams.set("startHistoryId", input.sinceCheckpoint);
    historyUrl.searchParams.set("historyTypes", "messageAdded");
    if (input.maxResults) historyUrl.searchParams.set("maxResults", String(input.maxResults));

    const historyRes = await this.authedFetch(historyUrl.toString());
    if (!historyRes.ok) {
      // A 404 here means the startHistoryId is too old (Gmail only
      // retains ~1 week of history) — the caller should treat this as
      // "resync from now," never as a reason to replay full history.
      throw new Error(`Gmail history fetch failed: HTTP ${historyRes.status}`);
    }
    const history = (await historyRes.json()) as {
      history?: Array<{ messagesAdded?: Array<{ message: { id: string } }> }>;
      historyId: string;
    };

    const messageIds = new Set<string>();
    for (const entry of history.history ?? []) {
      for (const added of entry.messagesAdded ?? []) messageIds.add(added.message.id);
    }

    const messages: InboundEmail[] = [];
    for (const id of messageIds) {
      const parsed = await this.fetchAndParseMessage(id);
      if (parsed) messages.push(parsed);
    }

    return { messages, nextCheckpoint: history.historyId ?? input.sinceCheckpoint };
  }

  private async fetchAndParseMessage(messageId: string): Promise<InboundEmail | null> {
    const res = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=full`,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      id: string;
      threadId: string;
      internalDate: string;
      payload: { headers: Array<{ name: string; value: string }>; parts?: Array<{ mimeType: string; body?: { data?: string } }>; body?: { data?: string } };
      labelIds?: string[];
    };

    const headers = new Map(data.payload.headers.map((h) => [h.name.toLowerCase(), h.value]));
    const fromHeader = headers.get("from") ?? "";
    const subject = headers.get("subject") ?? "";
    const authResults = headers.get("authentication-results") ?? "";

    return {
      providerMessageId: data.id,
      threadId: data.threadId,
      fromHeader,
      subject,
      bodyText: extractPlainTextBody(data.payload),
      receivedAt: Number(data.internalDate),
      isAutomatedMessage: (data.labelIds ?? []).includes("CATEGORY_FORUMS") || /auto-?submitted\s*:\s*auto-/i.test(authResults),
      dkim: parseAuthResult(authResults, "dkim"),
      dmarc: parseAuthResult(authResults, "dmarc"),
      spf: parseAuthResult(authResults, "spf"),
    };
  }

  async sendEmail(mailbox: string, email: OutboundEmail): Promise<SendEmailResult> {
    const raw = buildRawMessage({ from: mailbox, to: email.to, subject: email.subject, bodyText: email.bodyText, inReplyToMessageId: email.inReplyToMessageId });
    const res = await this.authedFetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ raw, threadId: email.threadId }),
    });
    if (!res.ok) throw new Error(`Gmail send failed: HTTP ${res.status}`);
    const data = (await res.json()) as { id: string };
    return { providerMessageId: data.id };
  }
}

/** Gmail's `Authentication-Results` header format: `dkim=pass ...; dmarc=pass ...; spf=pass ...`. */
function parseAuthResult(authResultsHeader: string, mechanism: "dkim" | "dmarc" | "spf"): "pass" | "fail" | "none" | "unknown" {
  const match = authResultsHeader.match(new RegExp(`${mechanism}=([a-z]+)`, "i"));
  if (!match) return "unknown";
  const value = match[1].toLowerCase();
  if (value === "pass" || value === "fail" || value === "none") return value;
  return "unknown";
}

function extractPlainTextBody(payload: { mimeType?: string; parts?: Array<{ mimeType: string; body?: { data?: string } }>; body?: { data?: string } }): string {
  if (payload.body?.data) return decodeBase64Url(payload.body.data);
  const plainPart = payload.parts?.find((p) => p.mimeType === "text/plain");
  if (plainPart?.body?.data) return decodeBase64Url(plainPart.body.data);
  return "";
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data, "base64url").toString("utf8");
}

function buildRawMessage(input: { from: string; to: string; subject: string; bodyText: string; inReplyToMessageId?: string }): string {
  const lines = [
    `From: ${input.from}`,
    `To: ${input.to}`,
    `Subject: ${input.subject}`,
    "Content-Type: text/plain; charset=UTF-8",
  ];
  if (input.inReplyToMessageId) {
    lines.push(`In-Reply-To: <${input.inReplyToMessageId}>`, `References: <${input.inReplyToMessageId}>`);
  }
  lines.push("", input.bodyText);
  return Buffer.from(lines.join("\r\n")).toString("base64url");
}
