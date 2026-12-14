import "server-only";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { GitHubClient, GitHubContentConflictError } from "./github-client.ts";
import type { RemoteRuntimeConfig } from "./remote-state-store.ts";
import { getFreeEligibility } from "../providers/free/free-provider-config.ts";
import { exportProviderTokenWindows, restoreProviderTokenWindows } from "../agents/agent-runner.ts";

// Explicit wire allowlist: never serialize arbitrary DB columns, prompts or credentials.
const bit = z.union([z.literal(0), z.literal(1)]);
const num = z.number().finite().nonnegative();
const model = z.object({
  id:z.string().max(250), provider:z.enum(["groq","gemini","openrouter"]), modelId:z.string().max(200),
  displayName:z.string().max(200), freeTier:bit, enabled:bit, capabilities:z.string().max(1000),
  contextWindow:num.nullable(), structuredOutput:bit, health:z.enum(["HEALTHY","DEGRADED","UNAVAILABLE","UNKNOWN"]),
  rateLimitedUntil:num.nullable(), recentFailureCount:num, benchmarkScore:num.nullable(), avgLatencyMs:num.nullable(),
  lastCheckedAt:num.nullable(), lastUsedAt:num.nullable(), tasksCompleted:num, tasksFailed:num, qualified:bit,
  createdAt:num, updatedAt:num,
});
const qualification = z.object({provider:z.string(),modelId:z.string(),capability:z.string(),passed:bit,latencyMs:num,contextTokens:num,checkedAt:num});
const benchmark = z.object({id:z.string(),model:z.string(),scenarioId:z.string(),roleId:z.string(),status:z.enum(["PASS","PARTIAL","FAIL"]),score:num,latencyMs:num,promptTokens:num.nullable(),outputTokens:num.nullable(),retries:num,timedOut:bit,malformedJson:bit,createdAt:num});
export const catalogSchema = z.object({
  version:z.literal(1), revision:num, updatedAt:num,
  lease:z.object({id:z.string(),expiresAt:num}).nullable(),
  models:z.array(model).max(200),
  providers:z.array(z.object({provider:z.enum(["groq","gemini","openrouter"]),enabled:bit,updatedAt:num})).max(3),
  eligibility:z.array(z.object({provider:z.string(),modelId:z.string(),kind:z.enum(["PROVIDER_FREE_ROUTE","OWNER_CONFIRMED_FREE_TIER"])})).max(200),
  benchmarks:z.array(benchmark).max(5000), conversations:z.array(qualification).max(1000),
  tokenWindows:z.array(z.object({key:z.string().max(250),limit:num.optional(),remaining:num.optional(),resetAt:num.optional(),admissions:z.array(z.object({outputTokens:num.positive(),inputCeiling:num.positive(),tokenLimit:num.positive()})).max(16).optional()})).max(200).default([]),
});
export type RemoteModelCatalog = z.infer<typeof catalogSchema>;
export const CATALOG_PATH = "state/model-catalog.json";
/**
 * Owner-confirmed-free-tier providers (groq/gemini — openrouter's
 * eligibility is `:free`-suffix-driven, never env-driven, so it can't
 * have this failure mode) whose catalog `eligibility` entry depends on
 * THIS process's own `AI_OFFICE_<PROVIDER>_FREE_TIER_CONFIRMED`/
 * `AI_OFFICE_<PROVIDER>_FREE_MODELS` env vars at export time — see
 * findMissingFreeTierEligibility's docblock for the real incident this
 * check exists to catch before a catalog is ever written.
 */
const OWNER_CONFIRMED_PROVIDERS = ["groq", "gemini"] as const;

/**
 * Real incident: `scripts/ai-office-remote-sync-models.ts` was once run
 * without `AI_OFFICE_GROQ_FREE_TIER_CONFIRMED`/`AI_OFFICE_GROQ_FREE_MODELS`
 * set in its own invoking shell. `exportModelCatalog`'s `eligibility`
 * field is computed from `getFreeEligibility()` in the CURRENT process's
 * environment, not from the source database's own `qualified`/`enabled`
 * columns — so a model the source database correctly marks qualified can
 * still end up with no matching eligibility entry in the exported
 * catalog, and `hydrateModelCatalog`'s own invariant then silently forces
 * `enabled:0` for it in every consumer that later hydrates this exact
 * catalog, regardless of what the real deployment's own env vars say.
 * Returns the qualified+enabled owner-confirmed-tier models this
 * catalog would silently disable everywhere — empty when the export was
 * run with the right env vars (or there are no groq/gemini models to
 * qualify in the first place).
 */
export function findMissingFreeTierEligibility(catalog: RemoteModelCatalog): RemoteModelCatalog["models"] {
  return catalog.models.filter(
    (m) =>
      (OWNER_CONFIRMED_PROVIDERS as readonly string[]).includes(m.provider) &&
      m.qualified === 1 &&
      m.enabled === 1 &&
      getFreeEligibility(m.provider, m.modelId) === null,
  );
}
export function exportModelCatalog(db:DatabaseSync, revision=0):RemoteModelCatalog {
  const models=db.prepare("SELECT * FROM model_registry WHERE provider IN ('groq','gemini','openrouter')").all().map(r=>model.parse(r));
  return catalogSchema.parse({version:1,revision,updatedAt:Date.now(),lease:null,models,
    providers:db.prepare("SELECT * FROM provider_configs WHERE provider IN ('groq','gemini','openrouter')").all(),
    eligibility:models.flatMap(m=>{const kind=getFreeEligibility(m.provider,m.modelId);return kind&&kind!=="LOCAL_FREE"?[{provider:m.provider,modelId:m.modelId,kind}]:[];}),
    benchmarks:db.prepare("SELECT * FROM benchmark_results ORDER BY createdAt DESC LIMIT 5000").all().map(r=>benchmark.parse(r)),
    conversations:db.prepare("SELECT * FROM conversation_qualifications").all(),tokenWindows:exportProviderTokenWindows(),
  });
}
export function hydrateModelCatalog(db:DatabaseSync, raw:unknown, restorePacing=false):void {
  const c=catalogSchema.parse(raw);
  db.exec("BEGIN");
  try {
    for(const [table,rows] of [["model_registry",c.models],["provider_configs",c.providers],["benchmark_results",c.benchmarks],["conversation_qualifications",c.conversations]] as const){
      for(const row of rows){
        if(table==="model_registry") {
          const m=row as RemoteModelCatalog["models"][number];
          if(m.id!==`${m.provider}:${m.modelId}`)throw new Error("Invalid catalog model identity");
          // Real incident, production (2026-11-27): this used to force
          // `m.enabled=0` whenever the catalog's own `eligibility` array
          // didn't match what getFreeEligibility() computes in THIS
          // process's env — a one-way gate with no corresponding path
          // back to 1. Once any single hydration ran without the right
          // AI_OFFICE_<PROVIDER>_FREE_TIER_CONFIRMED/_FREE_MODELS env
          // vars (an exporting shell's own mistake, not a real
          // deployment problem), that forced 0 got PERSISTED into the
          // row and then re-exported by every later, correctly-
          // configured process too — a permanent scar nothing ever
          // healed, confirmed live: two models stayed `enabled:0` in
          // the shared catalog for over a day despite every real
          // exporting process (including the production worker itself)
          // having completely correct env vars the whole time.
          //
          // No protection is actually lost by removing this: the exact
          // same "catalog evidence cannot override the deployment's
          // explicit owner confirmation" guarantee this existed for is
          // ALREADY enforced, unconditionally and independently, by
          // scoreModel()'s own isFreeModelAllowed() check on every real
          // selection — using THIS process's live env, not a persisted
          // flag — so a model with `enabled:1` but no real eligibility
          // in the current environment is excluded from selection
          // regardless (see free-model-router.ts). `enabled` now stays
          // exactly what setModelEnabled()/the owner's own Model Control
          // Center toggle last set it to — the only place that should
          // ever change it.
        }
        const keys=Object.keys(row);
        db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(",")}) VALUES (${keys.map(()=>"?").join(",")})`).run(...Object.values(row));
      }
    }
    db.exec("COMMIT");
    if(restorePacing)restoreProviderTokenWindows(c.tokenWindows);
  }catch(e){db.exec("ROLLBACK");throw e;}
}
/**
 * Real incident, Scenario B acceptance run (2026-11-29): two DIFFERENT
 * projects' worker runs can legitimately execute concurrently (the
 * GitHub Actions `concurrency` group only serializes runs for the SAME
 * project — see ai-office-remote-worker.yml), so a real race on this
 * single, GLOBAL catalog lease is not hypothetical. Before this, losing
 * that race surfaced as a bare `Error` the worker had no reliable way
 * to recognize and defer on gracefully — it just crashed. A dedicated
 * class lets a caller distinguish "the catalog is busy right now, try
 * again later" (expected, recoverable, not a bug) from every other
 * unexpected failure.
 */
export class ModelCatalogLeasedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCatalogLeasedError";
  }
}

export async function readModelCatalog(config:RemoteRuntimeConfig){
  const file=await new GitHubClient(config).getFile(CATALOG_PATH);
  return {catalog:file?catalogSchema.parse(JSON.parse(file.content)):null,sha:file?.sha??null};
}
/**
 * Real incident (2026-11-29, Scenario B acceptance run and the
 * following runtime-resilience pass): a lease abandoned by a killed or
 * crashed worker used to require an owner to run a separate, manual
 * recovery script (`ai-office-remote-release-stuck-catalog-lease.ts`)
 * before any project could make progress again — the SAME class of
 * "stale lease" `recoverStaleLeases()` (runner.ts) already heals
 * automatically for TASK leases, just not applied here. The lease
 * already self-records its own bounded `expiresAt` (20 minutes from
 * acquisition) specifically so this is checkable without any new
 * state: once that moment has passed, the previous holder is
 * definitionally gone (no real worker run has ever taken anywhere
 * close to 20 minutes for one bounded cycle), so the next acquirer
 * reclaims it automatically instead of failing. A lease that has NOT
 * yet reached its own expiry still refuses outright — this never
 * steals a genuinely live worker's lease, only a provably timed-out
 * one, exactly the same guarantee `recoverStaleLeases` already gives
 * for task leases.
 */
function isLeaseStale(lease: { expiresAt: number }): boolean {
  return lease.expiresAt < Date.now();
}

export async function acquireModelCatalog(config:RemoteRuntimeConfig){
  for (let attempt=1;attempt<=3;attempt++) {
  const {catalog,sha}=await readModelCatalog(config);
  if(!catalog||!sha)throw new Error("Remote model catalog is not synchronized");
  if(catalog.lease && !isLeaseStale(catalog.lease)){
    throw new ModelCatalogLeasedError("Remote routing catalog is leased by a still-live worker; retry after it completes.");
  }
  const lease={id:randomUUID(),expiresAt:Date.now()+20*60_000};
  const reserved={...catalog,lease};
  let result:{sha:string};
  try {
    result=await new GitHubClient(config).putFile(CATALOG_PATH,JSON.stringify(reserved),{message:"chore(routing): acquire office model lease",expectedSha:sha});
  } catch (error) {
    // An unrelated project-state commit can also race GitHub's branch CAS.
    // Re-read before calling it a live lease: the next iteration still refuses
    // an actual holder, while an unleased catalog gets a bounded fresh CAS.
    // Never retry a stale outcome commit or overwrite another worker's lease.
    if (error instanceof GitHubContentConflictError && attempt<3) continue;
    throw error;
  }
  return {catalog:reserved,sha:result.sha};
  }
  throw new Error("Model catalog acquisition exhausted its bounded conflict retries");
}
/** Give an overlapping project one bounded chance to finish its live cycle.
 * Never steal its lease, retry stale outcome writes, or self-dispatch idle jobs. */
export async function acquireModelCatalogWithWait(config: RemoteRuntimeConfig, pause: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    try { return await acquireModelCatalog(config); }
    catch (error) {
      if (!(error instanceof ModelCatalogLeasedError) || attempt >= 3) throw error;
      await pause(15_000);
    }
  }
}

export async function commitModelCatalog(config:RemoteRuntimeConfig, held:Awaited<ReturnType<typeof acquireModelCatalog>>, db:DatabaseSync){
  const updated=exportModelCatalog(db,held.catalog.revision+1);
  // Single CAS commits outcomes and releases the lease. Never retry stale outcomes.
  await new GitHubClient(config).putFile(CATALOG_PATH,JSON.stringify(updated),{message:"chore(routing): persist model outcomes and release lease",expectedSha:held.sha});
}
/**
 * Real incident, Scenario B acceptance run (2026-11-29): the remote
 * worker's own `main()` only ever called `commitModelCatalog` — the
 * ONLY thing that releases `lease` — inside a `finally` block guarded
 * by `if (held && db)`. `db` is assigned only after `downloadWorkspace`
 * (and then `hydrateEphemeralDb`) both succeed; a real failure in
 * EITHER of those (a GitHub API rate limit while listing a corrupted
 * workspace tree, a malformed bundle, a transient network error — not
 * hypothetical, this happened for real) throws before `db` is ever
 * assigned, so the guard's `&& db` silently skips releasing a lease
 * that was already successfully acquired moments earlier. The lease
 * then sits abandoned exactly like a killed-process case, even though
 * the worker process itself exited cleanly and its own `finally` DID
 * run — it just had nothing valid to call `commitModelCatalog` with.
 * This is the release path for exactly that case: no model-outcome
 * data exists yet to persist (nothing was ever hydrated), so this
 * writes the catalog back completely UNCHANGED except for clearing
 * `lease` — never a guess at what changed, since nothing real did.
 */
export async function releaseModelCatalogLease(config:RemoteRuntimeConfig, held:Awaited<ReturnType<typeof acquireModelCatalog>>){
  const released={...held.catalog,lease:null};
  await new GitHubClient(config).putFile(CATALOG_PATH,JSON.stringify(released),{message:"chore(routing): release model lease after a failure before any outcome data was hydrated",expectedSha:held.sha});
}
