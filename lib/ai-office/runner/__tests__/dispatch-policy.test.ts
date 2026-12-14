import { test } from "node:test";
import assert from "node:assert/strict";
import { awaitsScheduledRecovery } from "../dispatch-policy.ts";
test("only long known cooldowns end the active chain; short waits retain normal dispatch", () => {
  assert.equal(awaitsScheduledRecovery({ outcome: "deferred", deferredUntil: 1_900_000 }, 100_000), true);
  assert.equal(awaitsScheduledRecovery({ outcome: "deferred", deferredUntil: 200_000 }, 100_000), false);
  assert.equal(awaitsScheduledRecovery({ outcome: "succeeded", deferredUntil: 1_900_000 }, 100_000), false);
  assert.equal(awaitsScheduledRecovery({ outcome: "deferred" }, 100_000), false);
});
