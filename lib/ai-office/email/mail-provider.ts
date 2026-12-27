import "server-only";

/**
 * The only interface the email pipeline's business logic knows about —
 * Gmail, a mock, or any future provider is an interchangeable
 * implementation of this shape, never referenced by name outside its
 * own file. Mirrors `CommunicationProvider`'s role in the Human
 * Escalation phase (lib/ai-office/escalation/communication-provider.ts).
 */
export interface InboundEmail {
  providerMessageId: string;
  threadId: string;
  fromHeader: string;
  subject: string;
  bodyText: string;
  receivedAt: number;
  /** True when the provider itself marks this as automated (auto-reply, bounce, mailing-list, etc.) — see sender-authentication.ts. */
  isAutomatedMessage: boolean;
  dkim: "pass" | "fail" | "none" | "unknown";
  dmarc: "pass" | "fail" | "none" | "unknown";
  spf: "pass" | "fail" | "none" | "unknown";
}

export interface OutboundEmail {
  to: string;
  subject: string;
  bodyText: string;
  /** Reply within this thread rather than starting a new one, when set. */
  threadId?: string;
  inReplyToMessageId?: string;
}

export interface SendEmailResult {
  providerMessageId: string;
}

export interface MailProvider {
  readonly name: string;
  /**
   * Lists inbound messages newer than `sinceCheckpoint` (an
   * opaque, provider-defined cursor — e.g. a Gmail `historyId`), never
   * the full mailbox history. `sinceCheckpoint: null` means "the very
   * first sync ever" — spec §11 explicitly forbids replaying historical
   * email on initial connection, so a `null` checkpoint must return
   * only messages from this call forward, establishing a fresh
   * checkpoint, never backfilling.
   */
  listNewInboundMessages(input: { mailbox: string; sinceCheckpoint: string | null; maxResults?: number }): Promise<{
    messages: InboundEmail[];
    nextCheckpoint: string;
  }>;
  sendEmail(mailbox: string, email: OutboundEmail): Promise<SendEmailResult>;
}
