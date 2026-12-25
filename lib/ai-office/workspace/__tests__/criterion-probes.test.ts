import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request, chromium } from "playwright";
import { executeCriterionProbes } from "../criterion-probes.ts";

test("real HTTP criterion probes reject false claims, execute assertions, capture values and refuse external requests", async () => {
  let calls = 0;
  const server = createServer((req, res) => { calls++; if(req.url?.startsWith("/missing-route")) res.statusCode = 404; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id: "actual-id", value: 7, path: req.url })); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`, api = await request.newContext();
  try {
    const results = await executeCriterionProbes({ api, baseUrl, criteria: [{ criterionKey: "works" }, { criterionKey: "false-claim" }, { criterionKey: "external" }, { criterionKey: "missing" }, { criterionKey: "missing-route" }], claims: [
      { status: "PASS", details: { criterionKey: "works", probe: { steps: [{ op: "request", method: "GET", path: "/", status: 200, save: { id: "id" } }, { op: "request", method: "GET", path: "/{{id}}", status: 200 }, { op: "expectJson", path: "path", equals: "/actual-id" }] } } },
      { status: "PASS", details: { criterionKey: "false-claim", probe: { steps: [{ op: "request", method: "GET", path: "/", status: 200 }, { op: "expectJson", path: "value", equals: 99 }] } } },
      { status: "PASS", details: { criterionKey: "external", probe: { steps: [{ op: "request", method: "GET", path: "http://example.invalid/private", status: 200 }] } } },
      { status: "PASS", details: { criterionKey: "missing" } },
      { status: "PASS", details: { criterionKey: "missing-route", probe: { steps: [{ op: "request", method: "POST", path: "/missing-route?token=SYNTHETIC_PRIVATE_VALUE", body: {password:"SYNTHETIC_PRIVATE_VALUE"}, headers:{authorization:"SYNTHETIC_PRIVATE_VALUE"}, status: 200 }] } } },
    ] });
    assert.deepEqual(results.map(r => r.status), ["PASS", "FAIL", "FAIL", "FAIL", "FAIL"]);
    assert.equal(calls, 4); assert.equal(results[4].failureLayer, "backend"); assert.match(results[4].summary, /observed 404/); assert.deepEqual(results[4].failedStep, {index:1,op:"request",path:"/:segment",method:"POST"}); assert.equal(results[3].failureLayer, "qa-evidence"); assert.ok(results[0].assertions > 0); assert.equal(JSON.stringify(results).includes("SYNTHETIC_PRIVATE_VALUE"),false);
  } finally { await api.dispose(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("real browser criterion probes interact with the rendered UI and reject a wrong assertion", async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    await page.setContent('<input id="name"><button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">Save</button><output></output>');
    const results = await executeCriterionProbes({ page, api: page.context().request, baseUrl: "http://127.0.0.1:1", criteria: [{ criterionKey: "edit" }], claims: [{ status: "PASS", details: { criterionKey: "edit", probe: { steps: [{ op: "fill", selector: "#name", value: "edited" }, { op: "click", selector: "button" }, { op: "expectText", selector: "output", text: "edited", exact: true }] } } }] });
    assert.equal(results[0].status, "PASS"); assert.equal(await page.locator("output").innerText(), "edited");
  } finally { await browser.close(); }
});

test("confirmation probes exercise real cancel and accept, and require a dialog to exist", async () => {
  const browser = await chromium.launch(), page = await browser.newPage();
  try {
    await page.setContent('<button onclick="if(confirm(\'Delete?\'))document.querySelector(\'output\').textContent=\'deleted\'">Delete</button><output>kept</output>');
    const results = await executeCriterionProbes({ page, api: page.context().request, baseUrl: "http://127.0.0.1:1", criteria: [{ criterionKey: "delete" }], claims: [{ status: "PASS", details: { criterionKey: "delete", probe: { steps: [
      { op: "click", selector: "button", confirm: false }, { op: "expectText", selector: "output", text: "kept", exact: true },
      { op: "click", selector: "button", confirm: true }, { op: "expectText", selector: "output", text: "deleted", exact: true },
    ] } } }] });
    assert.equal(results[0].status, "PASS", results[0].summary);
    assert.equal(results[0].assertions, 4);
    await page.setContent('<button>Does not ask for confirmation</button>');
    const missing = await executeCriterionProbes({ page, api: page.context().request, baseUrl: "http://127.0.0.1:1", criteria: [{ criterionKey: "missing" }], claims: [{ status: "PASS", details: { criterionKey: "missing", probe: { steps: [{ op: "click", selector: "button", confirm: true }] } } }] });
    assert.equal(missing[0].status, "FAIL");
  } finally { await browser.close(); }
});


test("invalid QA actions remain failed evidence and never interact with arbitrary controls", async () => {
  const browser=await chromium.launch(),page=await browser.newPage();
  try {
    await page.setContent(`<select id="type"><option value="expense">Expense</option><option value="income">Income</option></select><button class="secondary" onclick="document.querySelector('output').textContent='clicked'">Edit</button><button class="secondary">Delete</button><output>untouched</output><input id="secret" type="hidden" value="PRIVATE]VALUE">`);
    const claims=[
      {status:"PASS",details:{criterionKey:"bad-fill",probe:{steps:[{op:"fill",selector:"#type",value:"income"}]}}},
      {status:"PASS",details:{criterionKey:"ambiguous",probe:{steps:[{op:"click",selector:".secondary"}]}}},
      {status:"PASS",details:{criterionKey:"valid-select",probe:{steps:[{op:"select",selector:"#type",value:"income"},{op:"expectText",selector:"output",text:"untouched",exact:true}]}}},
      {status:"PASS",details:{criterionKey:"real-defect",probe:{steps:[{op:"expectText",selector:"output",text:"wrong",exact:true}]}}},
      {status:"PASS",details:{criterionKey:"secret-selector",probe:{steps:[{op:"fill",selector:'input[value="PRIVATE]VALUE"]',value:"unused"}]}}},
      {status:"PASS",details:{criterionKey:"secret-text-selector",probe:{steps:[{op:"click",selector:"text=PRIVATE_VALUE"}]}}},
      {status:"PASS",details:{criterionKey:"invalid-syntax",probe:{steps:[{op:"click",selector:'button:contains("PRIVATE_VALUE")'}]}}},
    ];
    const results=await executeCriterionProbes({page,api:page.context().request,baseUrl:"http://127.0.0.1:1",criteria:claims.map(c=>({criterionKey:c.details.criterionKey})),claims});
    assert.deepEqual(results.map(r=>r.status),["FAIL","FAIL","PASS","FAIL","FAIL","FAIL","FAIL"]);
    assert.deepEqual(results[0].failedStep,{index:1,op:"fill",selector:"#type"});
    assert.ok(results[0].observedControls?.some(c=>c.tag==="select"&&c.id==="type"));
    assert.equal(JSON.stringify(results).includes("PRIVATE"),false); assert.equal(JSON.stringify(results).includes("VALUE"),false);
    assert.equal(results[0].failureLayer,"qa-evidence");assert.match(results[0].summary,/Use select/);
    assert.equal(results[1].failureLayer,"qa-evidence");assert.match(results[1].summary,/matched 2/);
    assert.equal(results[3].failureLayer,"frontend"); assert.equal(results[4].failedStep?.selector,"input[<redacted>]"); assert.equal(results[5].failedStep?.selector,"text=<redacted>"); assert.equal(results[6].failureLayer,"qa-evidence"); assert.match(results[6].summary,/:has-text/);
    assert.equal(await page.locator("output").innerText(),"untouched");
    assert.equal(await page.locator("#type").inputValue(),"income");
  } finally {await browser.close();}
});
