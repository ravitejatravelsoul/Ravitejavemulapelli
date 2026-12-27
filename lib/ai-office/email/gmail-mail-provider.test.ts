import { describe, test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { GmailMailProvider } from "./gmail-mail-provider.ts";

/**
 * Exercises GmailMailProvider's real HTTP call shape and response
 * parsing against a scripted fake `fetch` — no real Gmail account or
 * network call, consistent with spec §13's synthetic-fixture
 * requirement. This is the one piece of this phase that can't be
 * proven against a genuine mailbox without real OAuth credentials (see
 * the final report's configuration steps); this test instead proves
 * the REST request shapes and response parsing are correct so that,
 * once real credentials exist, only the account/credentials
 * themselves — not this code — remain unverified.
 */

type FetchCall = { url: string; init?: RequestInit };

function installFakeFetch(responses: Array<{ status: number; body: unknown }>): { calls: FetchCall[]; restore: () => void } {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  let i = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

describe("GmailMailProvider", () => {
  let restore: () => void;
  afterEach(() => restore?.());

  test("the very first sync (sinceCheckpoint null) fetches the profile and returns zero messages, establishing a baseline historyId", async () => {
    const fake = installFakeFetch([
      { status: 200, body: { access_token: "tok", expires_in: 3600 } },
      { status: 200, body: { historyId: "1000" } },
    ]);
    restore = fake.restore;

    const provider = new GmailMailProvider({ clientId: "c", clientSecret: "s", refreshToken: "r", mailboxAddress: "teja.ai.office@gmail.com" });
    const result = await provider.listNewInboundMessages({ mailbox: "teja.ai.office@gmail.com", sinceCheckpoint: null });

    assert.deepEqual(result.messages, []);
    assert.equal(result.nextCheckpoint, "1000");
    assert.ok(fake.calls[0].url.includes("oauth2.googleapis.com/token"));
    assert.ok(fake.calls[1].url.includes("/profile"));
  });

  test("a subsequent sync fetches history then each added message, and parses DKIM/DMARC/SPF out of Authentication-Results", async () => {
    const authResults = "mx.google.com; dkim=pass header.i=@gmail.com; spf=pass smtp.mailfrom=gmail.com; dmarc=pass header.from=gmail.com";
    const fake = installFakeFetch([
      { status: 200, body: { access_token: "tok", expires_in: 3600 } },
      {
        status: 200,
        body: { history: [{ messagesAdded: [{ message: { id: "m1" } }] }], historyId: "1001" },
      },
      {
        status: 200,
        body: {
          id: "m1",
          threadId: "t1",
          internalDate: "1700000000000",
          labelIds: ["INBOX"],
          payload: {
            headers: [
              { name: "From", value: "Raviteja Vemulapelli <ravitejavemulapelli@gmail.com>" },
              { name: "Subject", value: "Build a habit tracker" },
              { name: "Authentication-Results", value: authResults },
            ],
            body: { data: Buffer.from("Please build a habit tracker.").toString("base64url") },
          },
        },
      },
    ]);
    restore = fake.restore;

    const provider = new GmailMailProvider({ clientId: "c", clientSecret: "s", refreshToken: "r", mailboxAddress: "teja.ai.office@gmail.com" });
    const result = await provider.listNewInboundMessages({ mailbox: "teja.ai.office@gmail.com", sinceCheckpoint: "1000" });

    assert.equal(result.messages.length, 1);
    const msg = result.messages[0];
    assert.equal(msg.providerMessageId, "m1");
    assert.equal(msg.threadId, "t1");
    assert.equal(msg.fromHeader, "Raviteja Vemulapelli <ravitejavemulapelli@gmail.com>");
    assert.equal(msg.subject, "Build a habit tracker");
    assert.equal(msg.bodyText, "Please build a habit tracker.");
    assert.equal(msg.dkim, "pass");
    assert.equal(msg.dmarc, "pass");
    assert.equal(msg.spf, "pass");
    assert.equal(msg.isAutomatedMessage, false);
    assert.equal(result.nextCheckpoint, "1001");
  });

  test("a failing DKIM/DMARC header parses to fail, not a false pass", async () => {
    const fake = installFakeFetch([
      { status: 200, body: { access_token: "tok", expires_in: 3600 } },
      { status: 200, body: { history: [{ messagesAdded: [{ message: { id: "m2" } }] }], historyId: "1002" } },
      {
        status: 200,
        body: {
          id: "m2",
          threadId: "t2",
          internalDate: "1700000001000",
          payload: {
            headers: [
              { name: "From", value: "attacker@evil.example" },
              { name: "Subject", value: "spoof" },
              { name: "Authentication-Results", value: "mx.google.com; dkim=fail; spf=fail; dmarc=fail" },
            ],
            body: { data: Buffer.from("body").toString("base64url") },
          },
        },
      },
    ]);
    restore = fake.restore;

    const provider = new GmailMailProvider({ clientId: "c", clientSecret: "s", refreshToken: "r", mailboxAddress: "teja.ai.office@gmail.com" });
    const result = await provider.listNewInboundMessages({ mailbox: "teja.ai.office@gmail.com", sinceCheckpoint: "1001" });
    assert.equal(result.messages[0].dkim, "fail");
    assert.equal(result.messages[0].dmarc, "fail");
    assert.equal(result.messages[0].spf, "fail");
  });

  test("sendEmail posts a base64url-encoded RFC-2822 message to the send endpoint", async () => {
    const fake = installFakeFetch([
      { status: 200, body: { access_token: "tok", expires_in: 3600 } },
      { status: 200, body: { id: "sent-1" } },
    ]);
    restore = fake.restore;

    const provider = new GmailMailProvider({ clientId: "c", clientSecret: "s", refreshToken: "r", mailboxAddress: "teja.ai.office@gmail.com" });
    const result = await provider.sendEmail("teja.ai.office@gmail.com", { to: "ravitejavemulapelli@gmail.com", subject: "Started", bodyText: "We started your project." });

    assert.equal(result.providerMessageId, "sent-1");
    assert.ok(fake.calls[1].url.includes("/messages/send"));
    const body = JSON.parse(String(fake.calls[1].init?.body)) as { raw: string };
    const decoded = Buffer.from(body.raw, "base64url").toString("utf8");
    assert.ok(decoded.includes("To: ravitejavemulapelli@gmail.com"));
    assert.ok(decoded.includes("We started your project."));
  });

  test("an OAuth token refresh failure throws without leaking the refresh token", async () => {
    const fake = installFakeFetch([{ status: 401, body: { error: "invalid_grant" } }]);
    restore = fake.restore;
    const provider = new GmailMailProvider({ clientId: "c", clientSecret: "s", refreshToken: "super-secret-token", mailboxAddress: "x@gmail.com" });
    await assert.rejects(
      () => provider.listNewInboundMessages({ mailbox: "x@gmail.com", sinceCheckpoint: null }),
      (error: Error) => {
        assert.ok(!error.message.includes("super-secret-token"));
        return true;
      },
    );
  });
});
