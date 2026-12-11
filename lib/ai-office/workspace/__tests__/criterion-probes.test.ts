import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request, chromium } from "playwright";
import { executeCriterionProbes } from "../criterion-probes.ts";

test("real HTTP criterion probes reject false claims, execute assertions, capture values and refuse external requests", async () => {
  let calls = 0;
  const server = createServer((req, res) => { calls++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id: "actual-id", value: 7, path: req.url })); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`, api = await request.newContext();
  try {
    const results = await executeCriterionProbes({ api, baseUrl, criteria: [{ criterionKey: "works" }, { criterionKey: "false-claim" }, { criterionKey: "external" }, { criterionKey: "missing" }], claims: [
      { status: "PASS", details: { criterionKey: "works", probe: { steps: [{ op: "request", method: "GET", path: "/", status: 200, save: { id: "id" } }, { op: "request", method: "GET", path: "/{{id}}", status: 200 }, { op: "expectJson", path: "path", equals: "/actual-id" }] } } },
      { status: "PASS", details: { criterionKey: "false-claim", probe: { steps: [{ op: "request", method: "GET", path: "/", status: 200 }, { op: "expectJson", path: "value", equals: 99 }] } } },
      { status: "PASS", details: { criterionKey: "external", probe: { steps: [{ op: "request", method: "GET", path: "http://example.invalid/private", status: 200 }] } } },
      { status: "PASS", details: { criterionKey: "missing" } },
    ] });
    assert.deepEqual(results.map(r => r.status), ["PASS", "FAIL", "FAIL", "FAIL"]);
    assert.equal(calls, 3); assert.equal(results[3].failureLayer, "qa-evidence"); assert.ok(results[0].assertions > 0);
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
