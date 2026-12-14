/** Long provider cooldowns use scheduled recovery rather than a chain of idle jobs. */
export function awaitsScheduledRecovery(detail: Record<string, unknown> | undefined, now = Date.now()): boolean {
  return detail?.outcome === "deferred" && typeof detail.deferredUntil === "number"
    && Number.isFinite(detail.deferredUntil) && detail.deferredUntil - now > 5 * 60_000;
}
