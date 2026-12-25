# Autonomous worker stabilization â€” ongoing acceptance

This is an evidence log, not release approval. Production portfolio deployment
and master merge are outside this recovery. Existing project state and attempt
history are retained; no model health or qualification has been reset manually.

## Routing and continuation

The frozen Scenario D reproduction estimated 9,438 input tokens after excluding
every relevant file: `workPackageContext.currentFiles` still carried the whole
workspace outside the shrinker's file budget, and the prompt duplicated those
bodies. All file-bearing sections now share the same selection and budget.
Package manifests retain their actual Node entry point; direct dependency tasks
contribute relevance. Requirements are not removed to force a request to fit.

Actual remote worker run `48820211145` completed work package
`c5d36cc7-4ba8-40da-ade5-09a34a72370e` using Groq `openai/gpt-oss-20b`.
The decision estimated 5,454 input tokens; the real completion reported 5,192
input and 7,347 output tokens, HTTP 200, finish reason `stop`, request
`req_01m9jxebxve7dssyv1xtyvsg2j`. All 17 persisted criteria survived the cycle.
The worker self-dispatched its successor. This proves recovery of this packet,
not successful project acceptance or an exact reconstruction of every older
decision for which no decision-time snapshot was stored.

QA's output allowance caused its 17-criterion task to decompose into four real
dependency-aware packets before an attempt/provider call. Input and output
limits are checked separately, including the reasoning reserve and envelope.
Routing decisions now capture configuration booleans, catalog revision,
qualification, health/cooldown, capability checks, avoidance, context size and
the actual selected route, without credentials.

## Live defects discovered and corrected

The next real QA packet received invalid structured generations (HTTP 200 from
20B; HTTP 400 `json_validate_failed` from 120B). The previous execution path
ran browser QA despite that protocol failure. Missing executable probes then
became a developer failure because a full-stack wrapper hid the `Operational:`
prefix. This wrongly reopened developer work; a subsequent real 429 exhausted
the frontend task's existing retry window. The project is not accepted.

The corrected path never substitutes browser results for a failed generation,
preserves operational classification through verification wrappers, recognizes
the exact persisted legacy wrapper, and records bounded validation issue paths
and codes without response contents. QA receives a complete result-envelope
example. API-focused verification retains server source instead of unrelated
HTML/CSS. A frozen replay now retains `server.js` within 4,322 input tokens.
Real confirm dialogs have explicit bounded accept/cancel probes with assertions;
a cancelled deletion is not treated as evidence that deletion is broken.

The recovery sweep now recognizes expired IN_PROGRESS leases in addition to
eligible PENDING work. The normal runner alone performs bounded interruption
recovery. Project bundles include missing scoped state, filter by project, and
fail a schema-coverage check if a future scoped table would be silently lost.

Owner-requested verification adds genuine review tasks and preserves previous
history. Missing historical criteria require explicit owner reconciliation
through a real Product Owner task; recovery never fabricates criteria or PASS.

## Sandbox and regressions

The original Docker baseline executed 40 tests: 27 passed, 13 failed, none
skipped. GitHub runner UID 1001 could not write a sandbox forced to UID 1000.
Containers now use the real non-root host identity, drop all capabilities, set
no-new-privileges and run generated code/lifecycle scripts with network `none`.
Only a separate source-free, script-free registry resolver has network access.
Browser ingress uses a trusted HTTP bridge; no Docker socket or host secrets
are mounted. Backend restart uses the same isolated database, with a unique
path for each independent verification.

Docker run `48819169863`: 49/49 passed, zero skipped. Expanded Docker run
`48857385254` at engine `e423a72`: 138/138 passed, zero skipped. These include
actual backend/browser integration and the missing-probe classification guard.
Local suite at that stage: 1,245 passed, zero failed, 26 Docker-dependent skips;
those local skips are disclosed separately from actual Docker execution.

The dependency audit exposed a vulnerable transitive cross-spawn 7.0.6. The
compatible lockfile update to 7.1.2 yields zero production dependency findings.
Configured-secret scanning found no values in 653 tracked files or 416 client
chunks, and no committed local environment/database/log files.

Real-click browser verification exposed the sidebar intercepting Voice. The
scene viewport now respects the existing desktop sidebar width, preserving
navigation and HUD input. Direct DOM click dispatch is no longer accepted as
the Voice persistence test. Repeated mouse-look assertions exercise subsequent
real pointer movement and wait for rendered yaw instead of a fixed delay.
Fresh full browser acceptance is still being completed.

## Existing projects

- D: backend packet genuinely recovered; later QA protocol/classification defect
  diagnosed. Pending supported recovery after the corrected worker is validated.
- B and C: owner verification cycles prepared against existing projects; genuine
  execution and feature acceptance remain pending.
- A: independent real-browser timer start/pause/reset assertions passed.
- F Notes: independent create/edit/search/delete-confirmation/reload persistence
  assertions passed. This is acceptance evidence, not a fabricated backend event.
- G Inventory: independent edit reproduced duplicate stale visible rows. A real
  Product Owner reconciliation and verification cycle is prepared; no generated
  application was patched manually.
- E: its project/acceptance mapping has not been found in the supplied handoff;
  clarification is pending while independent recovery work continues.

No new real AI project was created. No release approval is claimed here.


## December 14 continuation — admission and capacity waits

The real Inventory QA request was rejected at 9,326 admission tokens against
8,000 despite a prompt estimate of 3,788. The compact retry now learns a
conservative input ceiling from numeric HTTP 413 feedback, scoped to the exact
output reservation. It persists through the shared catalog and fresh-worker
hydration. Known oversized requests are not resent; immutable requirements are
not discarded, and inability to fit remains an honest operational failure.

The corrective Inventory PO task then exhausted attempts without making a model
call because known cooldowns longer than five minutes fell through to failure.
Known future recovery deadlines now defer before creating an attempt. The remote
worker durably publishes pending work and ends the active dispatch chain for
long waits, leaving the existing scheduled recovery responsible for continuation.
Qualification, health, paid-route refusal and actual execution retry bounds are
unchanged. Unknown/unrecoverable availability failures retain normal handling.

Earlier complete browser acceptance passed 17/17. Actual Ubuntu 24.04 Docker
validation passed 139/139 without skips. B genuinely entered QA and normal
agent remediation updated its frontend/backend; it has not passed all mandatory
criteria. D remains blocked after real malformed generations. C is paused for
owner clarification of required external integrations. E remains unidentified.
G requires its real corrective PO and subsequent real QA; no generated app or
backend completion state was patched by this engineering pass. No overall
production readiness is claimed by these fixes.


The December 14 scheduled sweep did dispatch B (worker 49225350452), but that
worker returned immediately behind another project's live catalog lease. The
worker now retries live contention three times at 15-second intervals (45-second
maximum wait), re-reading the actual catalog each time. It never steals a live
lease, never retries stale outcome writes, and propagates non-contention errors
immediately. Persistently busy capacity still defers to scheduled recovery.
Deterministic real-client tests cover release during the wait, unchanged model
state, persistent live ownership, and immediate authentication failure.

Admission/cooldown suite: 1,260 passed, zero failed, 27 local Docker skips.
TypeScript, ESLint (zero errors, one preserved untracked-script warning), build,
production dependency audit and configured-secret scanning passed. A fresh
browser run and Docker-enabled validation are in progress; this section is not
a release approval.


Exact-candidate Docker validation 49349509185 found a genuine cleanup gate
failure (138 pass, one fail, zero skips): cancellation returned while Docker
inspect still found the container. The previous candidate passed 139/139, so
this is an intermittent lifecycle defect rather than grounds to waive the
assertion. Teardown had ignored docker rm failures and never confirmed absence.
Cancellation and command completion now require daemon-confirmed absence with a
bounded wait; unknown daemon errors fail closed. Deterministic tests exercise
removal-in-progress and daemon-unavailable responses. Worker pin advancement is
held until the corrected candidate passes actual Docker validation.


After the verified e10dfa1 worker pin advanced, G's corrective PO genuinely
succeeded on 120B and deferred adminAuth. Actual QA then blocked on an ambiguous
edit selector; the independently reproduced stale-row edit defect remains.
D's frontend agent genuinely succeeded and persisted app changes. B received a
real 429 and durably persisted its pending retry, but worker 49352159157 then
failed writing office.json: hydration rewrote timestamps, making every worker
appear to have changed shared owner controls. This redundant global write is
removed. Workers read the current owner controls after catalog acquisition and
persist only their project bundle/model outcomes. Owner open/close/budget
mutations retain their existing CAS-protected action. No project completion or
model health is fabricated by this correction.


## Continued B/D/G closure - QA authoring distinction

The owner explicitly requested continued recovery of the same B, D and G
projects. B's non-text-control fill and G's selector matching two controls are
invalid QA actions, not observed application assertions. The trusted verifier
now refuses these actions before interaction and reports qa-evidence failure
with actionable control/selector guidance. It never chooses an arbitrary match
or converts an invalid probe to PASS. Actual assertion failures and HTTP 404
remain application failures. The QA contract requires unique source-grounded
selectors, correct fill/select operations, actual implemented API routes, and
self-contained authentication/test data with captured IDs rather than assumed
records. Existing bounded retries, qualification and verified-only gates remain.

Targeted real-browser/HTTP tests prove invalid actions fail without side effects,
valid select still executes, wrong assertions remain frontend failures and HTTP
404 remains backend failure. Full local tests: 1264 pass, zero fail, 27 local
Docker skips. Fresh E2E and Docker validation are being completed before pinning
and supported audited retries of the same blocked QA tasks.


Live contention evidence showed D worker 49397372543 and G worker 49397411932
exiting after their bounded catalog wait while B held the lease for real browser
QA (49397333832). B then dispatched only itself. Continuation now reads current
owner controls and authoritative indexed bundles, chooses exactly one eligible
project by least recent task activity, and dispatches that existing project.
This reuses recovery eligibility and the existing worker workflow; there is no
new queue, state reset, scheduler, paid execution or project creation. Closed,
paused, blocked, active-leased and unsupported paid-mode work stays gated. A
completed project can hand off execution capacity to another waiting project.


B frontend remediation succeeded, but a later missing-element QA failure was
stored only as a timeout, with no failed selector or observed controls. Failed
criterion evidence now includes the operation, redacted selector/path shape and
bounded observed control IDs/types/page path. It excludes input values, request
bodies, headers and query strings. Real-browser/HTTP tests verify these exclusions.
This gives later QA/development attempts the actual failing target rather than
forcing them to infer a lost probe from a generic timeout.

B then escalated frontend attempt 14 on a real one-second 429 because its retry
baseline still referred to an older work window, despite successful intervening
work. Reopening a DONE task for changed work now records a baseline at its current
lifetime attempt count, without resetting/deleting any attempt. Reopening pending
or failed work cannot renew this budget. Completed downstream reviews invalidated
by a real source change similarly start a new work window; the current failing
QA/review retains its own existing bound. A deterministic regression preserves
all prior attempts, permits the new work's bounded retries, and still escalates
when those retries are exhausted. No maxRetries value is increased.


A new bounded remediation budget can start only once per target/causal-review
retry window. Repeated failures from the same review cannot renew it again,
even after an intervening developer success. This prevents retry laundering;
QA and subsequent review ceilings continue to bound automatic correction.

B request req_01m9v7v21cegmr6g4xqqhz03dd estimated 6042 prompt tokens, while the
provider reported 6709 requested against 6667 remaining. The transmitted JSON
schema was not included in prompt-only sizing. The compatible adapter and
budgeting now share one response-format definition, and selected free-route
schema/framing overhead participates in every shrink pass, fallback pacing and
routing estimate. Decomposition reserves that same overhead before planning
prompt increments. Standard/non-schema/verdict calls retain prior estimates.
Tests verify actual captured request estimates include the transmitted schema
and that unshrinkable schema overhead is refused rather than silently dropped.


Fair continuation also respects durable long-capacity deferrals. It can serve
another ready project when one task awaits capacity; once all pending work has
known long waits it ends the active chain, rather than bouncing idle jobs between
projects. The existing five-minute active retry window and scheduled recovery
semantics remain. Explicit later retry/real execution supersedes a stale wait.
Regression tests cover the capacity-only case, alternate waiting work, closed
Office controls and zero attempts while dispatch decisions are read-only.


### QA source grounding and operational budget recovery

D's real context trace recorded a 2,074-token learned input ceiling with a
5,632-token output allowance. Shrinking removed every source file, yet the
remaining required context plus wire schema still needed 2,917 tokens. This
was an operational refusal, but its unprefixed message incorrectly reopened
completed developer tasks. Both current and persisted controlled budget/model
availability messages now classify as operational; genuine HTTP failures remain
application evidence. No health, qualification, admission history or task state
is reset.

For known Groq GPT-OSS REVIEW calls configured with low reasoning effort, the
reasoning reserve is 2,048 tokens while retaining the 1,536-token answer allowance.
Other roles, models and settings keep their previous allowance. Truncation
continues to fail closed. Bounded exact source route/control fragments remain
in free QA context when full files shrink away; they are explicitly incomplete
source data, not inferred behavior. A read-only reconstruction of D's current
packet fits at 3,283 estimated input tokens plus the 3,584 output ceiling, with
actual login/task routes retained and zero provider calls.

G's actual jQuery :contains selector error is now QA-authoring evidence rather
than a frontend defect. The contract explains supported Playwright selectors.
Raw browser exception text is not persisted because it can contain selector
values; safe failed-step/control diagnostics remain available.

Validation before runtime advancement: full local AI Office suite 1,274 passed,
zero failed, 27 Docker-dependent local skips; TypeScript and changed-file ESLint
passed. Exact Linux/Docker validation and real project acceptance are recorded
separately; local skips are not claimed as Docker passes.


Exact engine afd6878 validation completed: Linux/Docker 201 passed, zero failed
and zero skipped (run 51797155301). Worker and recovery were pinned through
runtime commit 5092f3c. B/G received one audited owner QA retry, preserving
lifetime attempt counts (8) and starting the supported bounded retry baseline
at 8. D resumed normally with guidance to preserve working code and validate
authentication through real supported setup. No state was forced DONE.

A fresh production dependency audit identified GHSA-wp8c-jm64-5g84 in parse5.
The targeted lockfile update advances hast-util-from-html 2.0.3 to 2.1.0,
parse5 7.3.0 to patched 8.1.1, and its entities dependency to 9.0.0. No other
packages or app code are changed; unrelated optional lockfile churn is excluded.
The patched lock audit reports zero production vulnerabilities. This dependency
change requires its own exact validation before a subsequent runtime pin.
Advisory: https://github.com/advisories/GHSA-wp8c-jm64-5g84 .
