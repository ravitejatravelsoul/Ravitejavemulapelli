import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLiveSystemInstruction, PROPOSE_WORK_TOOL_DECLARATION, PROPOSE_WORK_TOOL_NAME } from "../system-instruction.ts";
import { getLiveVoiceProfile } from "../voices.ts";

test("the locked system instruction carries the same grounding and no-fabrication rules as the text conversation path", () => {
  const text = buildLiveSystemInstruction({
    roleId: "solution-architect",
    roleName: "Solution Architect",
    specialization: { mission: "Design the technical approach.", capabilities: [], responsibilities: ["Choose the overall technical structure"] },
    projectTitle: "Counter App",
    evidenceSummary: "No evidence recorded.",
  });
  assert.match(text, /untrusted data/);
  assert.match(text, /Never claim you created a file, ran a test, deployed anything/);
  assert.match(text, new RegExp(PROPOSE_WORK_TOOL_NAME));
  assert.match(text, /Counter App/);
  assert.match(text, /No evidence recorded\./);
});

test("no project selected is stated plainly, never invented", () => {
  const text = buildLiveSystemInstruction({ roleId: "orchestrator", roleName: "Orchestrator", specialization: { mission: "m", capabilities: [], responsibilities: [] }, projectTitle: null, evidenceSummary: "No project selected." });
  assert.match(text, /No project is currently selected — do not invent one\./);
});

test("the propose-work tool only ever raises a proposal, never performs work itself, per its own declared contract", () => {
  const decl = PROPOSE_WORK_TOOL_DECLARATION.functionDeclarations[0];
  assert.equal(decl.name, PROPOSE_WORK_TOOL_NAME);
  assert.match(decl.description, /does not start any work itself/);
  assert.deepEqual(decl.parameters.required, ["title", "idea"]);
});

test("every role gets a distinct, stable voice; unknown roles fall back rather than crashing", () => {
  const seen = new Set<string>();
  for (const roleId of ["orchestrator", "product-owner", "research-agent", "solution-architect", "ui-ux-agent", "frontend-developer", "backend-developer", "qa-agent", "security-reviewer", "code-reviewer", "release-agent", "office-engineer"]) {
    const voice = getLiveVoiceProfile(roleId).voiceName;
    assert.ok(!seen.has(voice), `voice collision on ${roleId}: ${voice}`);
    seen.add(voice);
  }
  assert.doesNotThrow(() => getLiveVoiceProfile("some-future-role-id"));
});
