import { test } from "node:test";
import assert from "node:assert/strict";
import { inferInputAdmission, learnedInputCeiling } from "../provider-admission.ts";
import { hydrateEphemeralDb, DEFAULT_OFFICE_REMOTE_STATE } from "../../remote/remote-state-store.ts";
import { exportModelCatalog, hydrateModelCatalog, catalogSchema } from "../../remote/model-catalog.ts";
import { exportProviderTokenWindows, restoreProviderTokenWindows, resetProviderTokenBudgetsForTests } from "../../agents/agent-runner.ts";

test("the actual 9326-token rejection learns a safe ceiling despite its 3788-token prompt estimate", () => {
  const learned = inferInputAdmission(3788, 5632, { httpStatus: 413, tokenLimit: 8000, tokensRequested: 9326 })!;
  assert.ok(learned.inputCeiling < 3788);
  assert.ok(learned.inputCeiling + (9326 - 3788) < 8000, "observed non-prompt admission cost plus new prompt ceiling fits");
  assert.equal(learnedInputCeiling([learned], 5120, 8000), undefined, "a different output reservation has a different admission contract");
  assert.equal(learnedInputCeiling([learned], 5632, 16000), undefined, "an increased provider limit invalidates the old bound");
  assert.ok(learnedInputCeiling([learned], 5632, 7000)! < learned.inputCeiling, "a smaller limit tightens, never loosens admission");
  assert.equal(inferInputAdmission(3788, 5632, { httpStatus: 429, tokenLimit: 8000, tokensRequested: 9326 }), null, "temporary remaining capacity is not a permanent request-size limit");
  assert.equal(inferInputAdmission(3788, 5632, { httpStatus: 413, tokenLimit: Infinity, tokensRequested: Infinity }), null);
});

test("learned request admission survives the real catalog export, JSON schema and fresh-worker hydration", () => {
  const db = hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE, null);
  try {
    const learned = inferInputAdmission(3788, 5632, { httpStatus: 413, tokenLimit: 8000, tokensRequested: 9326 })!;
    restoreProviderTokenWindows([{ key: "groq:existing-model", limit: 8000, admissions: [learned] }]);
    const wire = catalogSchema.parse(JSON.parse(JSON.stringify(exportModelCatalog(db))));
    resetProviderTokenBudgetsForTests(); hydrateModelCatalog(db, wire, true);
    assert.deepEqual(exportProviderTokenWindows()[0].admissions, [learned]);
  } finally { resetProviderTokenBudgetsForTests(); db.close(); }
});
