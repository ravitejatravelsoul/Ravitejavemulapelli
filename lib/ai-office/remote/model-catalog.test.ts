import { test } from "node:test";
import assert from "node:assert/strict";
import { hydrateEphemeralDb, DEFAULT_OFFICE_REMOTE_STATE } from "./remote-state-store.ts";
import { exportModelCatalog, hydrateModelCatalog, acquireModelCatalog, acquireModelCatalogWithWait, commitModelCatalog, releaseModelCatalogLease, catalogSchema, findMissingFreeTierEligibility, ModelCatalogLeasedError } from "./model-catalog.ts";
import { upsertModelRegistryEntry, recordModelOutcome } from "../domain/model-registry.ts";
import { selectFreeModel } from "../agents/free-model-router.ts";
import { GitHubContentConflictError } from "./github-client.ts";

test("an unrelated branch-write conflict re-reads an unleased catalog and acquires without changing model health", async()=>{
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null), original=globalThis.fetch;
  upsertModelRegistryEntry(db,{provider:"groq",modelId:"unchanged-health",displayName:"Existing model",capabilities:["CODING"]});
  for(let i=0;i<3;i++)recordModelOutcome(db,"groq","unchanged-health",{succeeded:false});
  const base=exportModelCatalog(db);let content=JSON.stringify(base),reads=0,writes=0;
  globalThis.fetch=async(_url,init)=>{
    if(!init?.method||init.method==="GET"){reads++;return Response.json({content:Buffer.from(content).toString("base64"),encoding:"base64",sha:"same-catalog-sha"});}
    writes++;if(writes===1)return new Response("unrelated project advanced branch",{status:409});
    const body=JSON.parse(String(init.body));assert.equal(body.sha,"same-catalog-sha");content=Buffer.from(body.content,"base64").toString();
    return Response.json({content:{sha:"held-sha"}});
  };
  try{
    const held=await acquireModelCatalog({token:"test",owner:"test",repo:"test",branch:"test"});
    assert.equal(reads,2);assert.equal(writes,2);assert.equal(held.sha,"held-sha");
    assert.deepEqual(held.catalog.models,base.models);assert.ok(held.catalog.lease);
  }finally{globalThis.fetch=original;db.close();}
});

test("persistent catalog conflicts are bounded and are never called proof of another live worker",async()=>{
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null),original=globalThis.fetch,content=JSON.stringify(exportModelCatalog(db));let writes=0;
  globalThis.fetch=async(_url,init)=>{
    if(!init?.method||init.method==="GET")return Response.json({content:Buffer.from(content).toString("base64"),encoding:"base64",sha:"unchanged-sha"});
    writes++;return new Response("conflict",{status:409});
  };
  try{
    await assert.rejects(acquireModelCatalog({token:"test",owner:"test",repo:"test",branch:"test"}),GitHubContentConflictError);
    assert.equal(writes,3);
  }finally{globalThis.fetch=original;db.close();}
});

test("remote catalog roundtrip preserves existing gates, cooldown, failures and real recovery",()=>{
  const saved={...process.env};Object.assign(process.env,{GROQ_API_KEY:"test-key",AI_OFFICE_GROQ_FREE_TIER_CONFIRMED:"true",AI_OFFICE_GROQ_FREE_MODELS:"test-model"});
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null),remote=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  try{
    upsertModelRegistryEntry(db,{provider:"groq",modelId:"test-model",displayName:"Test",capabilities:["CODING","STRUCTURED_OUTPUT"],structuredOutput:true,contextWindow:10000});
    db.prepare("UPDATE model_registry SET qualified=1,health='HEALTHY',benchmarkScore=95").run();
    const c=exportModelCatalog(db);hydrateModelCatalog(remote,c);
    const query={capability:"CODING" as const,requiredCapabilities:["CODING","STRUCTURED_OUTPUT"] as const};
    assert.ok(selectFreeModel(remote,query));assert.equal(selectFreeModel(remote,{capability:"REASONING"}),null);
    assert.equal(selectFreeModel(remote,{...query,estimatedInputTokens:11000}),null);
    recordModelOutcome(remote,"groq","test-model",{succeeded:false,rateLimitedForMs:60000});
    hydrateModelCatalog(db,exportModelCatalog(remote));assert.equal(selectFreeModel(db,query),null);
    assert.ok((exportModelCatalog(db).models[0]!.rateLimitedUntil??0)>Date.now());
    recordModelOutcome(remote,"groq","test-model",{succeeded:false});recordModelOutcome(remote,"groq","test-model",{succeeded:false});
    hydrateModelCatalog(db,exportModelCatalog(remote));assert.equal(exportModelCatalog(db).models[0]!.recentFailureCount,3);assert.equal(selectFreeModel(db,query),null);
    recordModelOutcome(remote,"groq","test-model",{succeeded:true});hydrateModelCatalog(db,exportModelCatalog(remote));assert.ok(selectFreeModel(db,query));
    const unqualified=exportModelCatalog(db);unqualified.models[0]!.qualified=0;hydrateModelCatalog(db,unqualified);assert.equal(selectFreeModel(db,query),null);
    process.env.AI_OFFICE_GROQ_FREE_TIER_CONFIRMED="false";hydrateModelCatalog(remote,c);assert.equal(selectFreeModel(remote,query),null);
    assert.equal(JSON.stringify(c).includes("test-key"),false);
    assert.equal(catalogSchema.safeParse({...c,models:[{...c.models[0],provider:"anthropic"}]}).success,false);
  }finally{db.close();remote.close();process.env=saved;}
});

test("office lease serializes workers and CAS refuses concurrent catalog edits",async()=>{
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);let content=JSON.stringify(exportModelCatalog(db)),sha="one";
  const original=globalThis.fetch;
  globalThis.fetch=async(_url,init)=>{
    if(!init?.method||init.method==="GET")return Response.json({content:Buffer.from(content).toString("base64"),encoding:"base64",sha});
    const body=JSON.parse(String(init.body));if(body.sha!==sha)return new Response("conflict",{status:409});
    content=Buffer.from(body.content,"base64").toString();sha+="x";return Response.json({content:{sha}});
  };
  const config={token:"test",owner:"test",repo:"test",branch:"test"};
  try{
    const held=await acquireModelCatalog(config);
    await assert.rejects(acquireModelCatalog(config), (error:unknown)=>{
      assert.ok(error instanceof ModelCatalogLeasedError,"a caller must be able to reliably recognize this as 'busy, try later', not a generic failure");
      assert.match((error as Error).message,/leased/);
      return true;
    });
    sha+="concurrent";await assert.rejects(commitModelCatalog(config,held,db),/conflict/i);
    assert.ok(JSON.parse(content).lease);
  }finally{globalThis.fetch=original;db.close();}
});

// Real incident (2026-11-29): a lease abandoned by a killed/crashed
// worker used to require a SEPARATE, manual recovery script before any
// project could make progress again. The lease already self-records
// its own bounded expiresAt — this proves acquireModelCatalog reclaims
// one automatically once that moment has passed, while still refusing
// a lease that has not yet expired (never stealing a genuinely live
// worker's lease).
test("acquireModelCatalog automatically reclaims a lease past its own recorded expiry, but refuses one that has not yet expired",async()=>{
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  const base=exportModelCatalog(db);
  const original=globalThis.fetch;
  const config={token:"test",owner:"test",repo:"test",branch:"test"};

  // Case 1: a lease that expired 1ms ago is automatically reclaimed.
  let content=JSON.stringify({...base,lease:{id:"dead-worker-lease",expiresAt:Date.now()-1}});
  let sha="stale-sha";
  globalThis.fetch=async(_url,init)=>{
    if(!init?.method||init.method==="GET")return Response.json({content:Buffer.from(content).toString("base64"),encoding:"base64",sha});
    const body=JSON.parse(String(init.body));
    if(body.sha!==sha)return new Response("conflict",{status:409});
    content=Buffer.from(body.content,"base64").toString();sha+="x";
    return Response.json({content:{sha}});
  };
  try{
    const held=await acquireModelCatalog(config);
    assert.notEqual(held.catalog.lease!.id,"dead-worker-lease","a genuinely new lease must be issued, not the dead one reused");
    assert.ok(held.catalog.lease!.expiresAt>Date.now(),"the newly-issued lease has a fresh, real expiry");
  }finally{/* fetch restored below */}

  // Case 2: a lease that still has 10 real minutes left must NOT be reclaimed.
  content=JSON.stringify({...base,lease:{id:"live-worker-lease",expiresAt:Date.now()+10*60_000}});
  sha="live-sha";
  try{
    await assert.rejects(acquireModelCatalog(config),(error:unknown)=>{
      assert.ok(error instanceof ModelCatalogLeasedError);
      assert.match((error as Error).message,/still-live/i);
      return true;
    });
  }finally{globalThis.fetch=original;db.close();}
});

// Real incident, Scenario B acceptance run (2026-11-29): the GitHub
// Actions `concurrency` group only serializes runs for the SAME
// project — two DIFFERENT projects' workers can legitimately acquire
// this single, global catalog lease at the same moment. Before this,
// the LOSER of that real CAS race surfaced as a bare GitHubContent
// ConflictError the worker had no way to distinguish from a genuine
// bug, so it crashed instead of deferring gracefully.
test("acquireModelCatalog reports a real concurrent-acquire race as ModelCatalogLeasedError, not a bare conflict error",async()=>{
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  let content=JSON.stringify(exportModelCatalog(db));
  const original=globalThis.fetch;
  // The competing acquirer actually publishes its live lease before our CAS
  // loses. A fresh read must respect it rather than overwrite its reservation.
  globalThis.fetch=async(_url,init)=>{
    if(!init?.method||init.method==="GET")return Response.json({content:Buffer.from(content).toString("base64"),encoding:"base64",sha:"real-sha"});
    content=JSON.stringify({...exportModelCatalog(db),lease:{id:"other-live-worker",expiresAt:Date.now()+60000}});
    return new Response("conflict",{status:409});
  };
  const config={token:"test",owner:"test",repo:"test",branch:"test"};
  try{
    await assert.rejects(acquireModelCatalog(config),(error:unknown)=>{
      assert.ok(error instanceof ModelCatalogLeasedError,"a lost CAS race must be reported the same recoverable way as an already-visible lease");
      assert.match((error as Error).message,/leased/i);
      return true;
    });
  }finally{globalThis.fetch=original;db.close();}
});

// Real incident (2026-11-29): the remote worker's own finally block
// only ever released a held lease via commitModelCatalog, which needs
// a real hydrated db — a failure before db ever gets assigned
// (downloadWorkspace, hydration) left the lease abandoned forever even
// though the worker process itself exited cleanly. releaseModelCatalogLease
// is the release path for exactly that case: no model-outcome data
// exists to persist, so the catalog goes back completely unchanged
// except for clearing `lease`.
test("releaseModelCatalogLease clears the lease without needing a hydrated db, leaving every other field untouched",async()=>{
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  upsertModelRegistryEntry(db,{provider:"groq",modelId:"test-model",displayName:"Test",capabilities:["CODING"],structuredOutput:true,contextWindow:10000});
  let content=JSON.stringify(exportModelCatalog(db)),sha="one";
  const original=globalThis.fetch;
  globalThis.fetch=async(_url,init)=>{
    if(!init?.method||init.method==="GET")return Response.json({content:Buffer.from(content).toString("base64"),encoding:"base64",sha});
    const body=JSON.parse(String(init.body));if(body.sha!==sha)return new Response("conflict",{status:409});
    content=Buffer.from(body.content,"base64").toString();sha+="x";return Response.json({content:{sha}});
  };
  const config={token:"test",owner:"test",repo:"test",branch:"test"};
  try{
    const held=await acquireModelCatalog(config);
    assert.ok(JSON.parse(content).lease,"the lease is held before release");
    await releaseModelCatalogLease(config,held);
    const released=JSON.parse(content);
    assert.equal(released.lease,null,"the lease must be cleared");
    assert.equal(released.models.length,held.catalog.models.length,"no model data is lost or altered — only lease changes");
    assert.deepEqual(released.models[0],held.catalog.models[0],"the exact model row acquired with is the exact one released, byte for byte");
  }finally{globalThis.fetch=original;db.close();}
});

// Real incident: scripts/ai-office-remote-sync-models.ts was once run
// without AI_OFFICE_GROQ_FREE_TIER_CONFIRMED/AI_OFFICE_GROQ_FREE_MODELS
// set in its own invoking shell, silently producing a catalog where every
// qualified Groq model came back disabled for every consumer — see
// findMissingFreeTierEligibility's docblock for the full mechanism.
test("findMissingFreeTierEligibility catches a qualified model the exporting shell's own env vars don't cover",()=>{
  const saved={...process.env};
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  try{
    delete process.env.AI_OFFICE_GROQ_FREE_TIER_CONFIRMED;delete process.env.AI_OFFICE_GROQ_FREE_MODELS;
    upsertModelRegistryEntry(db,{provider:"groq",modelId:"test-model",displayName:"Test",capabilities:["CODING"],structuredOutput:true,contextWindow:10000});
    db.prepare("UPDATE model_registry SET qualified=1,enabled=1,health='HEALTHY'").run();
    const unconfirmed=exportModelCatalog(db);
    assert.deepEqual(unconfirmed.eligibility,[],"no eligibility entry can exist for a provider this shell never confirmed as free-tier");
    const missing=findMissingFreeTierEligibility(unconfirmed);
    assert.equal(missing.length,1);assert.equal(missing[0]!.modelId,"test-model");

    Object.assign(process.env,{AI_OFFICE_GROQ_FREE_TIER_CONFIRMED:"true",AI_OFFICE_GROQ_FREE_MODELS:"test-model"});
    const confirmed=exportModelCatalog(db);
    assert.equal(findMissingFreeTierEligibility(confirmed).length,0,"the same model is no longer flagged once the exporting shell's own env vars cover it");

    db.prepare("UPDATE model_registry SET qualified=0").run();
    assert.equal(findMissingFreeTierEligibility(exportModelCatalog(db)).length,0,"an unqualified model is never flagged — there is nothing to silently disable");
  }finally{db.close();process.env=saved;}
});

// Real incident, production (2026-11-27), found recovering the real
// blocked Pomodoro project: hydrateModelCatalog used to force
// `enabled=0` into the PERSISTED row whenever the catalog's own
// eligibility didn't match this process's env — a one-way gate with no
// path back. Once any single hydration ran without the right env vars,
// that forced 0 stuck FOREVER, re-exported by every later, correctly-
// configured process too (confirmed live: two Groq models stayed
// enabled:0 for over a day despite every real exporting process,
// including the production worker, having correct env the whole time).
test("a model hydrated without the right env vars once is NOT permanently stuck disabled — later, correctly-configured hydrate/export cycles restore it",()=>{
  const saved={...process.env};
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  const remote=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  try{
    Object.assign(process.env,{GROQ_API_KEY:"test-key",AI_OFFICE_GROQ_FREE_TIER_CONFIRMED:"true",AI_OFFICE_GROQ_FREE_MODELS:"test-model"});
    upsertModelRegistryEntry(db,{provider:"groq",modelId:"test-model",displayName:"Test",capabilities:["CODING"],structuredOutput:true,contextWindow:10000});
    db.prepare("UPDATE model_registry SET qualified=1,health='HEALTHY',benchmarkScore=95").run();
    const goodExport=exportModelCatalog(db);
    assert.equal(goodExport.models[0]!.enabled,1);

    // A bad exporting shell (this test's own mistake, not a real
    // deployment problem) hydrates with no env vars set at all.
    delete process.env.AI_OFFICE_GROQ_FREE_TIER_CONFIRMED;delete process.env.AI_OFFICE_GROQ_FREE_MODELS;
    hydrateModelCatalog(remote,goodExport);
    assert.equal(selectFreeModel(remote,{capability:"CODING"}),null,"correctly excluded while this process's own env doesn't confirm eligibility");

    // The SAME real deployment, with its OWN correct env vars restored,
    // exports a later revision from that same remote row.
    Object.assign(process.env,{AI_OFFICE_GROQ_FREE_TIER_CONFIRMED:"true",AI_OFFICE_GROQ_FREE_MODELS:"test-model"});
    const recovered=exportModelCatalog(remote);
    assert.equal(recovered.models[0]!.enabled,1,"enabled must never get permanently stuck at 0 just because one earlier hydration ran with the wrong env — it reflects the owner's own toggle, not a scar from a bad export");
    hydrateModelCatalog(db,recovered);
    assert.ok(selectFreeModel(db,{capability:"CODING"}),"a real, eligible candidate again once the correct env is restored — no owner action needed to undo someone else's env mistake");
  }finally{db.close();remote.close();process.env=saved;}
});


test("overlapping project waits for a real lease release, with unchanged health and a bounded busy exit", async () => {
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null), original=globalThis.fetch;
  const base=exportModelCatalog(db), config={token:"test",owner:"test",repo:"test",branch:"test"};
  let waits=0,reads=0,writes=0,release=true;
  globalThis.fetch=async (_url,init)=>{
    if(!init?.method||init.method==="GET"){
      reads++;
      const catalog={...base,lease: release && waits>0 ? null : {id:"other-live-worker",expiresAt:Date.now()+60_000}};
      return Response.json({content:Buffer.from(JSON.stringify(catalog)).toString("base64"),encoding:"base64",sha:"current-sha"});
    }
    writes++;return Response.json({content:{sha:"new-held-sha"}});
  };
  const pause=async(ms:number)=>{assert.equal(ms,15_000);waits++;};
  try {
    const held=await acquireModelCatalogWithWait(config,pause);
    assert.equal(waits,1);assert.equal(reads,2);assert.equal(writes,1);
    assert.notEqual(held.catalog.lease?.id,"other-live-worker");
    assert.deepEqual(held.catalog.models,base.models);
    release=false;waits=0;reads=0;writes=0;
    await assert.rejects(acquireModelCatalogWithWait(config,pause),ModelCatalogLeasedError);
    assert.equal(waits,3);assert.equal(reads,4);assert.equal(writes,0,"never overwrite a live holder");
    globalThis.fetch=async()=>new Response("unauthorized",{status:401});waits=0;
    await assert.rejects(acquireModelCatalogWithWait(config,pause));
    assert.equal(waits,0,"configuration failures do not enter contention retries");
  } finally { globalThis.fetch=original;db.close(); }
});
