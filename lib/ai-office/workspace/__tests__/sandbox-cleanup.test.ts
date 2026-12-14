import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmSandboxContainerRemoved } from "../command-execution-service.ts";

test("daemon removal-in-progress is awaited rather than reported as completed cancellation", async () => {
  let probes=0, pauses=0;
  await confirmSandboxContainerRemoved("owned-test-container", args => {
    if(args[0]==="rm")return {status:1,stderr:"removal of container is already in progress"};
    return ++probes<3 ? {status:0} : {status:1,stderr:"Error: No such object: owned-test-container"};
  }, async()=>{pauses++;});
  assert.equal(probes,3);assert.equal(pauses,2);
});

test("cleanup never interprets an unavailable daemon or timeout as confirmed absence", async () => {
  await assert.rejects(confirmSandboxContainerRemoved("owned-test-container", ()=>({status:1,stderr:"Cannot connect to the Docker daemon"}),async()=>{}), /could not confirm/);
  let now=0;
  await assert.rejects(confirmSandboxContainerRemoved("owned-test-container", ()=>({status:0}),async()=>{now+=1000;},()=>now), /timed out/);
});
