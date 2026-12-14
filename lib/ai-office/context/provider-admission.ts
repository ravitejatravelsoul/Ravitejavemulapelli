/** Numeric provider evidence only: request admission can include output/schema
 * reservation that a prompt estimate alone cannot account for. Scope feedback
 * to the exact output cap; never confuse it with a model context window. */
export interface LearnedAdmission { outputTokens: number; tokenLimit: number; inputCeiling: number }
export function inferInputAdmission(inputEstimate: number, outputTokens: number, diagnostics: unknown): LearnedAdmission | null {
  const d = diagnostics as { httpStatus?: number; tokenLimit?: number; tokensRequested?: number } | null;
  if (d?.httpStatus !== 413 || !d.tokenLimit || !d.tokensRequested || ![d.tokenLimit,d.tokensRequested,inputEstimate,outputTokens].every(Number.isFinite) || d.tokensRequested <= d.tokenLimit || inputEstimate <= 0 || outputTokens <= 0) return null;
  const admissibleEstimate = inputEstimate - (d.tokensRequested - d.tokenLimit);
  return { outputTokens, tokenLimit: d.tokenLimit, inputCeiling: Math.max(1, Math.floor(admissibleEstimate * 0.85)) };
}
export function learnedInputCeiling(admissions: LearnedAdmission[] | undefined, outputTokens: number, currentLimit?: number): number | undefined {
  const admission = admissions?.find(a => a.outputTokens === outputTokens && (!currentLimit || currentLimit <= a.tokenLimit));
  return admission ? Math.max(1, admission.inputCeiling - Math.max(0, admission.tokenLimit - (currentLimit ?? admission.tokenLimit))) : undefined;
}
