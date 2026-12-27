import "server-only";
import { randomUUID } from "node:crypto";
import type { InboundEmail, MailProvider, OutboundEmail, SendEmailResult } from "./mail-provider.ts";

export interface MockSentEmail {
  mailbox: string;
  to: string;
  subject: string;
  bodyText: string;
  providerMessageId: string;
}

/**
 * A fully in-memory provider that proves the whole email pipeline
 * end-to-end (acceptance scenarios A/B/C/D/E/F/G) without any real
 * Gmail account, OAuth token, network call, or cost — the default
 * provider (`EMAIL_PROVIDER` unset or not `"gmail"`), and the only one
 * this phase's own automated tests exercise, per spec §13's explicit
 * requirement to use deterministic synthetic fixtures. Mirrors
 * `MockCommunicationProvider`'s role in the Human Escalation phase.
 */
export class MockMailProvider implements MailProvider {
  readonly name = "mock";
  readonly sentEmails: MockSentEmail[] = [];
  private queued: InboundEmail[] = [];
  private checkpointCounter = 0;

  /** Test-only: enqueue a synthetic inbound message the next `listNewInboundMessages` call will return. */
  enqueueInbound(email: InboundEmail): void {
    this.queued.push(email);
  }

  async listNewInboundMessages(input: { mailbox: string; sinceCheckpoint: string | null; maxResults?: number }): Promise<{
    messages: InboundEmail[];
    nextCheckpoint: string;
  }> {
    const max = input.maxResults ?? this.queued.length;
    const messages = this.queued.splice(0, max);
    this.checkpointCounter += 1;
    return { messages, nextCheckpoint: `mock-checkpoint-${this.checkpointCounter}` };
  }

  async sendEmail(mailbox: string, email: OutboundEmail): Promise<SendEmailResult> {
    const providerMessageId = `mock-email-${randomUUID()}`;
    this.sentEmails.push({ mailbox, to: email.to, subject: email.subject, bodyText: email.bodyText, providerMessageId });
    return { providerMessageId };
  }

  reset(): void {
    this.sentEmails.length = 0;
    this.queued.length = 0;
    this.checkpointCounter = 0;
  }
}
