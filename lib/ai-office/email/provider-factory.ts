import "server-only";
import type { MailProvider } from "./mail-provider.ts";
import { MockMailProvider } from "./mock-mail-provider.ts";
import { GmailMailProvider } from "./gmail-mail-provider.ts";

// A single shared mock instance per process so tests/routes that both
// send and later inspect/simulate against it see the same in-memory
// state — same reasoning as `getSharedMockProvider` in the escalation
// module.
const sharedMock = new MockMailProvider();

/**
 * `EMAIL_PROVIDER` must be the literal string `"gmail"` to ever select
 * the real provider — its mere presence, or Gmail credentials simply
 * existing in the environment, is never enough. Unset, empty, or any
 * other value is the mock. Mirrors `getCommunicationProvider`'s exact
 * gating pattern (lib/ai-office/escalation/provider-factory.ts).
 */
export function getMailProvider(): MailProvider {
  if (process.env.EMAIL_PROVIDER !== "gmail") return sharedMock;

  const clientId = process.env.GMAIL_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GMAIL_OAUTH_CLIENT_SECRET;
  const refreshToken = process.env.GMAIL_OAUTH_REFRESH_TOKEN;
  const mailboxAddress = process.env.GMAIL_MAILBOX_ADDRESS;
  if (!clientId || !clientSecret || !refreshToken || !mailboxAddress) {
    throw new Error(
      "EMAIL_PROVIDER=gmail requires GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET, GMAIL_OAUTH_REFRESH_TOKEN, and GMAIL_MAILBOX_ADDRESS to all be set.",
    );
  }
  return new GmailMailProvider({ clientId, clientSecret, refreshToken, mailboxAddress });
}

/** The configured mailbox address this office receives assignment emails at — defaults to the documented preferred address when unset, since it's used for display (Email Assignment Center) even before real credentials exist. */
export function getConfiguredMailboxAddress(): string {
  return process.env.GMAIL_MAILBOX_ADDRESS || "teja.ai.office@gmail.com";
}

/** True only when real Gmail credentials are actually configured — distinct from `EMAIL_PROVIDER === "gmail"` alone, so the UI can show an honest "not configured" state (spec §2's fallback requirement) rather than claiming readiness it doesn't have. */
export function isGmailConfigured(): boolean {
  return (
    process.env.EMAIL_PROVIDER === "gmail" &&
    Boolean(process.env.GMAIL_OAUTH_CLIENT_ID) &&
    Boolean(process.env.GMAIL_OAUTH_CLIENT_SECRET) &&
    Boolean(process.env.GMAIL_OAUTH_REFRESH_TOKEN) &&
    Boolean(process.env.GMAIL_MAILBOX_ADDRESS)
  );
}

/** Test-only escape hatch to inspect/reset/enqueue against the shared mock. */
export function getSharedMockMailProvider(): MockMailProvider {
  return sharedMock;
}
