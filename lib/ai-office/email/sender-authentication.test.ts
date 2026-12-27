import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { authenticateSender, AUTHORIZED_SENDER_ADDRESS } from "./sender-authentication.ts";

describe("authenticateSender — synthetic fixtures (spec §13's explicit requirement, no real mailbox needed)", () => {
  test("the real owner address with DKIM+DMARC pass is TRUSTED", () => {
    const result = authenticateSender({
      fromHeader: `Raviteja Vemulapelli <${AUTHORIZED_SENDER_ADDRESS}>`,
      dkim: "pass",
      dmarc: "pass",
      spf: "pass",
    });
    assert.equal(result.verdict, "TRUSTED");
    assert.equal(result.canonicalFromAddress, AUTHORIZED_SENDER_ADDRESS);
  });

  test("owner address matching is case-insensitive", () => {
    const result = authenticateSender({
      fromHeader: `<RaviteJaVemulaPelli@GMAIL.com>`,
      dkim: "pass",
      dmarc: "pass",
      spf: "pass",
    });
    assert.equal(result.verdict, "TRUSTED");
  });

  test("a visually similar but different address is UNTRUSTED even with perfect DKIM/DMARC (a spoofed-but-authenticated different mailbox)", () => {
    const result = authenticateSender({
      fromHeader: "Raviteja Vemulapelli <ravitejavemulapelli@gmai1.com>",
      dkim: "pass",
      dmarc: "pass",
      spf: "pass",
    });
    assert.equal(result.verdict, "UNTRUSTED");
    assert.ok(result.reasons.some((r) => r.includes("does not match")));
  });

  test("a spoofed display name around the real address but failing DKIM alignment is UNTRUSTED, not just checked by visible header", () => {
    const result = authenticateSender({
      fromHeader: `"Raviteja Vemulapelli" <${AUTHORIZED_SENDER_ADDRESS}>`,
      dkim: "fail",
      dmarc: "fail",
      spf: "fail",
    });
    assert.equal(result.verdict, "UNTRUSTED");
    assert.ok(result.reasons.some((r) => r.includes("DKIM")));
    assert.ok(result.reasons.some((r) => r.includes("DMARC")));
  });

  test("DMARC-only failure (DKIM passes but doesn't align) still rejects — both must pass, neither is sufficient alone", () => {
    const result = authenticateSender({
      fromHeader: `<${AUTHORIZED_SENDER_ADDRESS}>`,
      dkim: "pass",
      dmarc: "fail",
      spf: "pass",
    });
    assert.equal(result.verdict, "UNTRUSTED");
  });

  test("an auto-reply/automated message from the real address with perfect auth is still rejected", () => {
    const result = authenticateSender({
      fromHeader: `<${AUTHORIZED_SENDER_ADDRESS}>`,
      dkim: "pass",
      dmarc: "pass",
      spf: "pass",
      isAutomatedMessage: true,
    });
    assert.equal(result.verdict, "UNTRUSTED");
    assert.ok(result.reasons.some((r) => r.includes("automated")));
  });

  test("an unparseable From header fails closed as AMBIGUOUS, never TRUSTED", () => {
    const result = authenticateSender({ fromHeader: "not an email address at all", dkim: "pass", dmarc: "pass", spf: "pass" });
    assert.equal(result.verdict, "AMBIGUOUS");
    assert.equal(result.canonicalFromAddress, null);
  });

  test("unknown/missing DKIM or DMARC status (provider couldn't evaluate) fails closed, never TRUSTED", () => {
    const result = authenticateSender({ fromHeader: `<${AUTHORIZED_SENDER_ADDRESS}>`, dkim: "unknown", dmarc: "unknown", spf: "unknown" });
    assert.equal(result.verdict, "UNTRUSTED");
  });
});
