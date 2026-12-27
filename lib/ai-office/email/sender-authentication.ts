import "server-only";

/**
 * The one hardcoded, owner-authorized sender address (spec §3: "Accept
 * ONLY ravitejavemulapelli@gmail.com"). Deliberately a single constant,
 * not a configurable list or env var — the spec is explicit that this
 * mailbox trusts exactly one human sender, and a list invites an
 * accidental second entry to widen it silently. Override only by
 * editing this file, never at runtime.
 */
export const AUTHORIZED_SENDER_ADDRESS = "ravitejavemulapelli@gmail.com";

export type SenderAuthVerdict = "TRUSTED" | "UNTRUSTED" | "AMBIGUOUS";

export interface SenderAuthEvidence {
  verdict: SenderAuthVerdict;
  reasons: string[];
  canonicalFromAddress: string | null;
  dkim: "pass" | "fail" | "none" | "unknown";
  dmarc: "pass" | "fail" | "none" | "unknown";
  spf: "pass" | "fail" | "none" | "unknown";
}

/**
 * Raw per-provider authentication signal this function evaluates —
 * deliberately provider-agnostic (no Gmail-specific types leak in here)
 * so this stays a pure, independently unit-testable function against
 * synthetic fixtures (spec §13's explicit requirement), never needing a
 * real Gmail connection to verify.
 */
export interface SenderAuthInput {
  /** The visible `From:` header, e.g. `"Raviteja Vemulapelli <ravitejavemulapelli@gmail.com>"`. Never trusted alone — see module docblock. */
  fromHeader: string;
  /**
   * The provider's own parsed verdicts for this exact message (e.g.
   * Gmail API's `Authentication-Results` header, already split into
   * fields by the caller) — this is what makes the check "not just the
   * visible From header" per spec §3.
   */
  dkim: "pass" | "fail" | "none" | "unknown";
  dmarc: "pass" | "fail" | "none" | "unknown";
  spf: "pass" | "fail" | "none" | "unknown";
  /** True when the provider itself flags this message as auto-generated (an auto-reply, a bounce, a mailing-list digest, etc.) — rejected outright regardless of sender match (spec §3: "auto-reply... messages"). */
  isAutomatedMessage?: boolean;
}

function extractEmailAddress(fromHeader: string): string | null {
  // RFC 5322 "Display Name <addr>" form, or a bare address.
  const angleMatch = fromHeader.match(/<([^<>]+)>/);
  const raw = (angleMatch ? angleMatch[1] : fromHeader).trim();
  // A minimal, intentionally strict shape check — this only needs to
  // reject obvious junk, never to fully validate RFC 5322 (the real
  // authorization decision below never relies on address *syntax*
  // being correct, only on it canonically matching the one authorized
  // address).
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return null;
  return raw;
}

/**
 * The single authorization gate for every inbound email (spec §3).
 * Fails closed: any input that doesn't positively establish "this is
 * ravitejavemulapelli@gmail.com, with DKIM and DMARC alignment both
 * passing, and not an automated/auto-reply message" is UNTRUSTED or
 * AMBIGUOUS, never TRUSTED. Callers must treat both UNTRUSTED and
 * AMBIGUOUS identically (reject/quarantine) — the distinction exists
 * only for operator-facing diagnostics in the Email Assignment Center,
 * never as a second, weaker acceptance tier.
 */
export function authenticateSender(input: SenderAuthInput): SenderAuthEvidence {
  const reasons: string[] = [];
  const canonicalFromAddress = extractEmailAddress(input.fromHeader);

  if (!canonicalFromAddress) {
    return {
      verdict: "AMBIGUOUS",
      reasons: ["Could not extract a canonical email address from the From header."],
      canonicalFromAddress: null,
      dkim: input.dkim,
      dmarc: input.dmarc,
      spf: input.spf,
    };
  }

  if (input.isAutomatedMessage) {
    reasons.push("Provider flagged this message as automated (auto-reply, bounce, or similar) — rejected regardless of sender match.");
  }

  const addressMatches = canonicalFromAddress.toLowerCase() === AUTHORIZED_SENDER_ADDRESS.toLowerCase();
  if (!addressMatches) {
    reasons.push(`From address "${canonicalFromAddress}" does not match the authorized sender "${AUTHORIZED_SENDER_ADDRESS}".`);
  }

  if (input.dkim !== "pass") reasons.push(`DKIM did not pass (status: ${input.dkim}).`);
  if (input.dmarc !== "pass") reasons.push(`DMARC did not pass (status: ${input.dmarc}).`);

  const trusted = addressMatches && input.dkim === "pass" && input.dmarc === "pass" && !input.isAutomatedMessage;

  return {
    verdict: trusted ? "TRUSTED" : "UNTRUSTED",
    reasons,
    canonicalFromAddress,
    dkim: input.dkim,
    dmarc: input.dmarc,
    spf: input.spf,
  };
}
