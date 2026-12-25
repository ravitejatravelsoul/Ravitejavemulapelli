import "server-only";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Page, APIRequestContext } from "playwright";

class ProbeAuthoringError extends Error {}

const selector = z.string().min(1).max(300), text = z.string().max(4000);
const stepSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("navigate"), path: z.string().max(500) }),
  z.object({ op: z.literal("fill"), selector, value: text }),
  z.object({ op: z.literal("click"), selector, confirm: z.boolean().optional() }),
  z.object({ op: z.literal("select"), selector, value: text }),
  z.object({ op: z.literal("expectText"), selector, text, exact: z.boolean().optional() }),
  z.object({ op: z.literal("expectCount"), selector, count: z.number().int().nonnegative().max(10000) }),
  z.object({ op: z.literal("request"), path: z.string().max(500), method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]), body: z.unknown().optional(), headers: z.record(z.string(), z.string()).optional(), status: z.number().int().min(100).max(599), save: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,40}$/), z.string().max(150)).optional() }),
  z.object({ op: z.literal("expectJson"), path: z.string().max(150), equals: z.unknown() }),
  z.object({ op: z.literal("reload") }),
  z.object({ op: z.literal("restartBackend") }),
]);
const probeSchema = z.object({ steps: z.array(stepSchema).min(1).max(40) }).strict();
export interface CriterionProbeClaim { status: string; details?: Record<string, unknown> }
export interface CriterionProbeResult {
  criterionKey: string; status: "PASS" | "FAIL"; summary: string; assertions: number; stepsExecuted: number; durationMs: number;
  failureLayer?: "frontend" | "backend" | "qa-evidence";
  failedStep?: { index: number; op: string; selector?: string; path?: string; method?: string };
  observedControls?: Array<{ tag: string; id: string; type: string }>;
  observedPagePath?: string;

}
export interface CriterionVerification {
  criteria: Array<{ criterionKey: string }>; claims: CriterionProbeClaim[];
  restartBackend?: () => Promise<void>;
}

function atPath(data: unknown, path: string): unknown {
  if (!path || path === "$") return data;
  let current = data;
  for (const key of path.replace(/^\$\./, "").split(".")) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Diagnostics retain known route structure, not arbitrary user/token segments. */
function probePathShape(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) return "<invalid application path>";
  const known=new Set(["api","auth","login","logout","register","task","tasks","user","users","session","sessions","transaction","transactions","expense","expenses","item","items","categories","category","reports","settings","health","__office_health","backup","export","import","recurring","search","filter"]);
  return path.split(/[?#]/)[0].split("/").map(part=>!part || known.has(part.toLowerCase()) || /^\{\{\w+\}\}$/.test(part) ? part : ":segment").join("/").slice(0,180);
}

/** Model-authored data, interpreted by trusted code. No eval, shell, arbitrary
 * URLs or claimed PASS statuses. Only observed assertions become evidence. */
export async function executeCriterionProbes(options: CriterionVerification & {
  page?: Page; api: APIRequestContext; baseUrl: string;
}): Promise<CriterionProbeResult[]> {
  const results: CriterionProbeResult[] = [], deadline = Date.now() + 90000;
  for (const criterion of options.criteria) {
    const started = Date.now(); let assertions = 0, stepsExecuted = 0;
    let layer: CriterionProbeResult["failureLayer"] = "qa-evidence";
    const claim = options.claims.find(c => c.details?.criterionKey === criterion.criterionKey);
    const parsed = probeSchema.safeParse(claim?.details?.probe);
    if (!parsed.success) {
      results.push({ criterionKey: criterion.criterionKey, status: "FAIL", summary: "QA must supply a bounded executable probe for this mandatory criterion; self-reported PASS is not evidence.", assertions, stepsExecuted, durationMs: Date.now() - started, failureLayer: layer });
      continue;
    }
    const vars: Record<string, unknown> = Object.create(null); vars.runId = randomUUID().replace(/-/g, "");
    let responseJson: unknown;
    const expand = (value: unknown): unknown => {
      if (typeof value === "string") {
        const match = value.match(/^\{\{(\w+)\}\}$/); if (match && Object.hasOwn(vars, match[1])) return vars[match[1]];
        return value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => { if (!Object.hasOwn(vars, key)) throw Error("Unknown probe variable"); return String(vars[key]); });
      }
      if (Array.isArray(value)) return value.map(expand);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
      return value;
    };
    const urlFor = (path: string) => {
      const url = new URL(String(expand(path)), options.baseUrl);
      if (!path.startsWith("/") || url.origin !== new URL(options.baseUrl).origin) throw Error("Probe URL must stay on this isolated application's origin");
      return url.href;
    };
    let activeStep: z.infer<typeof stepSchema> | undefined;
    try {
      for (const step of parsed.data.steps) {
        activeStep = step;
        if (Date.now() > deadline) throw Error("Bounded acceptance verification window exhausted");
        stepsExecuted++;
        layer = ["request", "expectJson", "restartBackend"].includes(step.op) ? "backend" : "frontend";
        if (step.op === "request") {
          const response = await options.api.fetch(urlFor(step.path), { method: step.method, data: expand(step.body), headers: expand(step.headers) as Record<string, string> | undefined, timeout: 4000, maxRedirects: 0 });
          assertions++;
          if (response.status() !== step.status) throw Error(`API expected HTTP ${step.status}, observed ${response.status()}`);
          responseJson = await response.json().catch(() => null);
          for (const [name, path] of Object.entries(step.save ?? {})) { const value = atPath(responseJson, path); if (value === undefined) throw Error("Missing response field requested by probe"); vars[name] = value; }
        } else if (step.op === "expectJson") {
          assertions++;
          if (!isDeepStrictEqual(atPath(responseJson, step.path), expand(step.equals))) throw Error(`API assertion failed at field ${step.path || "$"}`);
        } else if (step.op === "restartBackend") {
          if (!options.restartBackend) throw Error("Backend restart is unavailable for this deliverable");
          await options.restartBackend();
        } else {
          const page = options.page; if (!page) throw Error("This probe requires a planned browser deliverable");
          if (["fill", "click", "select", "expectText"].includes(step.op) && "selector" in step) {
            const target = page.locator(step.selector);
            // Waiting for attachment may use the first match; performing the
            // action may never choose arbitrarily among multiple matches.
            await target.first().waitFor({ state: "attached", timeout: 2000 });
            const count = await target.count();
            if (count !== 1) throw new ProbeAuthoringError(`QA probe ${step.op} requires exactly one element; matched ${count}. Use a unique selector grounded in the actual application.`);
            if (step.op === "fill" || step.op === "select") {
              const control = await target.evaluate(el => ({ tag: el.tagName.toLowerCase(), type: el.getAttribute("type"), editable: (el as HTMLElement).isContentEditable }));
              if (step.op === "fill" && !(control.editable || control.tag === "textarea" || (control.tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color", "hidden"].includes(control.type ?? "text")))) {
                throw new ProbeAuthoringError(`QA probe fill cannot target ${control.tag}. Use select for a select element, click for buttons, and fill only for editable text controls.`);
              }
              if (step.op === "select" && control.tag !== "select") throw new ProbeAuthoringError(`QA probe select requires a select element; observed ${control.tag}. Use the actual control's supported action.`);
            }
          }
          if (step.op === "navigate") await page.goto(urlFor(step.path), { waitUntil: "domcontentloaded", timeout: 5000 });
          else if (step.op === "reload") await page.reload({ waitUntil: "domcontentloaded", timeout: 5000 });
          else if (step.op === "fill") await page.locator(step.selector).fill(String(expand(step.value)), { timeout: 2000 });
          else if (step.op === "click") {
            if (step.confirm === undefined) await page.locator(step.selector).click({ timeout: 2000 });
            else await Promise.all([
              page.waitForEvent("dialog", { timeout: 2000 }).then(async dialog => {
                if (dialog.type() !== "confirm") { await dialog.dismiss(); throw Error("Expected a real confirmation dialog"); }
                assertions++;
                if (step.confirm) await dialog.accept(); else await dialog.dismiss();
              }),
              page.locator(step.selector).click({ timeout: 2000 }),
            ]);
          }
          else if (step.op === "select") await page.locator(step.selector).selectOption(String(expand(step.value)), { timeout: 2000 });
          else {
            assertions++;
            const until = Math.min(Date.now() + 2000, deadline); let matched = false;
            do {
              if (step.op === "expectCount") matched = await page.locator(step.selector).count() === step.count;
              else { const actual = await page.locator(step.selector).innerText({ timeout: 500 }); const expected = String(expand(step.text)); matched = step.exact ? actual === expected : actual.includes(expected); }
              if (!matched) await page.waitForTimeout(50);
            } while (!matched && Date.now() < until);
            if (!matched) throw Error(`Browser assertion failed for ${step.selector}`);
          }
        }
      }
      if (!assertions) { layer = "qa-evidence"; throw Error("Probe did not execute any assertion"); }
      results.push({ criterionKey: criterion.criterionKey, status: "PASS", summary: "Mandatory criterion probe executed and all observed assertions passed.", assertions, stepsExecuted, durationMs: Date.now() - started });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Criterion probe failed";
      const selectorError = activeStep && "selector" in activeStep;
      const invalidSelector = selectorError && /not a valid selector|Unexpected token|Unknown engine|Error while parsing selector|querySelectorAll.*SyntaxError|SyntaxError.*querySelectorAll/i.test(message);
      if (error instanceof ProbeAuthoringError || invalidSelector) layer = "qa-evidence";
      const summary = invalidSelector ? "QA selector syntax is unsupported. Use a unique CSS/Playwright selector; use :has-text instead of jQuery :contains."
        : error instanceof ProbeAuthoringError ? message.slice(0,250)
        : selectorError ? (/Browser assertion failed/.test(message) ? "Browser assertion did not match the observed UI." : `Browser ${activeStep?.op ?? "action"} could not complete on the specified target.`)
        : message.split("\n")[0].slice(0,250);
      // Preserve actionable structure, never body/header/input values. Attribute
      // and text selector values are redacted; variables stay symbolic.
      const selectorShape = (value: string) => value.replace(/\[[\s\S]*$/, "[<redacted>]").replace(/:(?:has-text|contains|text(?:-is|-matches)?)\([\s\S]*$/, ":text(<redacted>)").replace(/[=\"'][\s\S]*$/, "=<redacted>").replace(/[A-Za-z0-9_-]{24,}/g, "<redacted>").slice(0, 180);
      const failedStep = activeStep ? {
        index: stepsExecuted, op: activeStep.op,
        ...("selector" in activeStep ? { selector: selectorShape(activeStep.selector) } : {}),
        ...("path" in activeStep && activeStep.op === "request" ? { path: probePathShape(activeStep.path), method: activeStep.method } : {}),
      } : undefined;
      const observedControls = options.page ? await options.page.locator("input,select,textarea,button").evaluateAll(elements => elements.slice(0,40).map(el => ({ tag: el.tagName.toLowerCase(), id: el.id.replace(/[A-Za-z0-9_-]{24,}/g, "<redacted>").slice(0,80), type: (el.getAttribute("type") ?? "").slice(0,30) }))).catch(() => []) : undefined;
      let observedPagePath: string | undefined;
      try {
        const pageUrl = options.page ? new URL(options.page.url()) : undefined;
        observedPagePath = pageUrl ? (["http:","https:"].includes(pageUrl.protocol) ? probePathShape(pageUrl.pathname) : "<non-application page>") : undefined;
      } catch { /* Diagnostic collection must not replace the actual failure. */ }
      results.push({ criterionKey: criterion.criterionKey, status: "FAIL", summary, assertions, stepsExecuted, durationMs: Date.now() - started, failureLayer: layer, failedStep, ...(observedControls ? { observedControls, observedPagePath } : {}) });
    }
  }
  return results;
}
