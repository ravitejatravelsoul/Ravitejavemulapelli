import { openDatabase } from "../db/client.ts";
import { runMigrations } from "../db/migrate.ts";
import { seedAll } from "../db/seed.ts";
import { getOwner } from "../domain/users.ts";
import {
  createProjectWithIdea,
  updateProjectStatus,
  getProject,
} from "../domain/projects.ts";
import {
  createTask,
  updateTaskStatus,
  createTaskAttempt,
  createAgentRunForAttempt,
  updateAgentRunStatus,
  addTaskDependency,
} from "../domain/tasks.ts";
import { createIncident, updateIncident } from "../domain/office-incidents.ts";
import { setDeliveryState } from "../domain/workspace.ts";
import { recordEvent } from "../domain/events.ts";
import { createApproval, getApproval } from "../domain/project-outputs.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { randomBytes, scryptSync } from "node:crypto";
import { chromium } from "playwright";
import { withTsConfigGuard } from "./tsconfig-guard.ts";
/** Isolated deterministic data; no runner or model credentials. Existing authorized actions only. */
test(
  "3D headquarters: safe projection, owner actions, live reconciliation and fallback",
  { timeout: 600000 },
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "office-world-test-")),
      evidence = resolve(".data/headquarters-e2e");
    mkdirSync(evidence, { recursive: true });
    const password = randomBytes(18).toString("hex"),
      salt = randomBytes(16).toString("hex"),
      port = 3917,
      base = `http://127.0.0.1:${port}`;
    const env = {
      ...process.env,
      AI_OFFICE_E2E_DIST_DIR: ".next-e2e-hq",
      AI_OFFICE_DB_PATH: join(folder, "office.db"),
      AI_OFFICE_EXECUTION_MODE: "local",
      AI_OFFICE_OPERATIONAL_MODE: "enabled",
      AI_OFFICE_CLAUDE_ENABLED: "false",
      ANTHROPIC_API_KEY: "",
      GROQ_API_KEY: "",
      OPENROUTER_API_KEY: "",
      GEMINI_API_KEY: "",
      OFFICE_OWNER_EMAIL: "world-test@example.test",
      OFFICE_OWNER_PASSWORD_HASH:
        salt + ":" + scryptSync(password, salt, 64).toString("hex"),
      OFFICE_SESSION_SECRET: randomBytes(32).toString("hex"),
    };
    const next = resolve("node_modules/next/dist/bin/next");
    if (process.env.AI_OFFICE_HQ_SKIP_BUILD !== "true") {
      const guarded = await withTsConfigGuard(() =>
        spawnSync(process.execPath, [next, "build"], { env, stdio: "ignore" }),
      );
      assert.equal(guarded.value.status, 0, "production build");
      assert.equal(guarded.restored, false, "tsconfig.json was corrupted by this build despite the guard lock");
    }
    const server = spawn(
      process.execPath,
      [next, "start", "--hostname", "127.0.0.1", "--port", String(port)],
      { env, stdio: "ignore" },
    );
    Object.assign(process.env, {
      OFFICE_OWNER_EMAIL: env.OFFICE_OWNER_EMAIL,
      OFFICE_OWNER_PASSWORD_HASH: env.OFFICE_OWNER_PASSWORD_HASH,
    });
    const db = openDatabase(env.AI_OFFICE_DB_PATH);
    runMigrations(db);
    seedAll(db);
    const { project } = createProjectWithIdea(db, {
      title: "Headquarters fixture",
      rawIdeaText: "Private fixture prompt",
      ownerId: getOwner(db)!.id,
    });
    const task = createTask(db, {
      projectId: project.id,
      roleId: "frontend-developer",
      title: "Actual frontend task",
    });
    updateProjectStatus(db, project.id, "IN_PROGRESS");
    const browser = await chromium.launch({
      args: process.platform === "win32" ? ["--use-angle=d3d11"] : [],
    });
    try {
      for (let i = 0; i < 100; i++) {
        try {
          if ((await fetch(base + "/office/login")).ok) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 300));
      }
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
      });
      // Deterministic browser lifecycle checks; real native voice is a separate release gate.
      await page.addInitScript(() => {
        Object.defineProperty(window, "SpeechSynthesisUtterance", {
          value: class {
            text: string;
            constructor(text: string) {
              this.text = text;
            }
          },
        });
        const audit = {
          calls: [] as string[],
          cancels: 0,
          events: [] as string[],
        };
        Object.defineProperty(window, "__officeSpeechAudit", { value: audit });
        Object.defineProperty(window, "speechSynthesis", {
          value: {
            getVoices: () => [
              {
                name: "Test local",
                voiceURI: "test-local",
                lang: "en-US",
                localService: true,
                default: true,
              },
            ],
            speak: (u: SpeechSynthesisUtterance) => {
              audit.calls.push(u.text);
              audit.events.push("speak " + Date.now() + " " + u.text);
              u.onstart?.call(u, new Event("start") as SpeechSynthesisEvent);
            },
            cancel: () => {
              audit.cancels++;
              audit.events.push(
                "cancel " +
                  Date.now() +
                  " near=" +
                  document
                    .querySelector("[data-testid=world-prototype]")
                    ?.getAttribute("data-near"),
              );
            },
            addEventListener: () => {},
            removeEventListener: () => {},
          },
        });
      });
      const errors: string[] = [],
        external: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (route) => {
        const u = new URL(route.request().url());
        if (u.protocol.startsWith("http") && u.hostname !== "127.0.0.1") {
          external.push(u.hostname);
          return route.abort();
        }
        return route.continue();
      });
      await page.goto(base + "/office");
      assert.match(page.url(), /office\/login/);
      await page.fill("[name=email]", env.OFFICE_OWNER_EMAIL);
      await page.fill("[name=password]", password);
      await page.click("button[type=submit]");
      await page.waitForURL(base + "/office");
      // Cutover: Classic Office stays reachable at /office/classic and the
      // legacy /office/headquarters URL lands on the primary Office.
      await page.goto(base + "/office/classic");
      await page
        .getByRole("navigation", { name: "AI Office" })
        .getByRole("link", { name: "Classic Office" })
        .first()
        .waitFor();
      assert.equal(await page.locator("canvas").count(), 0);
      await page.goto(base + "/office/headquarters?project=legacy-check");
      await page.waitForURL(base + "/office?project=legacy-check");

      page.on("dialog", (d) => d.accept());
      await page.goto(base + "/office?project=" + project.id);
      const root = page.getByTestId("world-prototype");
      await page.locator("[data-ready=true]").waitFor({ timeout: 45000 });
      await page.getByRole("button", { name: "ENTER OFFICE" }).click();
      await page.waitForTimeout(300);
      await page.keyboard.press("Escape");
      const menu = async (name: string) => {
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name, exact: true }).click();
      };
      await menu("Command Core");
      assert.match(
        await page.getByRole("dialog").innerText(),
        /Headquarters fixture/,
      );
      await page
        .getByRole("button", { name: "Pause project", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Resume project", exact: true })
        .waitFor();
      assert.equal(getProject(db, project.id)!.status, "PAUSED");
      await page
        .getByRole("button", { name: "Resume project", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Pause project", exact: true })
        .waitFor();
      const approvals = ["approve", "reject"].map(() =>
        createApproval(db, {
          projectId: project.id,
          kind: "budget_increase",
          requestedBy: "orchestrator",
          context: { reason: "Recorded owner request", estimatedCostUsd: 0.25 },
        }),
      );
      await menu("Owner Command");
      await page
        .getByText("Recorded owner request", { exact: true })
        .first()
        .waitFor();
      assert.match(await page.getByRole("dialog").innerText(), /0.2500/);
      await page
        .getByRole("button", { name: "Approve", exact: true })
        .first()
        .click();
      await page.waitForTimeout(1800);
      await page
        .getByRole("button", { name: "Reject", exact: true })
        .first()
        .click();
      await page.waitForTimeout(1800);
      assert.deepEqual(
        approvals.map((a) => getApproval(db, a.id)!.status).sort(),
        ["APPROVED", "REJECTED"],
      );
      const open = page.getByRole("button", {
        name: "Open Office",
        exact: true,
      });
      if (await open.count()) await open.click();
      await page
        .getByRole("button", { name: "Close Office", exact: true })
        .waitFor();
      // Newly persisted source completion + successor start: no execution initiated by UI.
      const nextTask = createTask(db, {
        projectId: project.id,
        roleId: "qa-agent",
        title: "Test actual frontend",
      });
      addTaskDependency(db, nextTask.id, task.id);
      const a = createTaskAttempt(db, task.id),
        r = createAgentRunForAttempt(db, {
          taskAttemptId: a.id,
          roleId: task.roleId,
          provider: "groq",
          model: "fixture-model",
        });
      updateAgentRunStatus(db, r.id, "SUCCEEDED", Date.now() - 10);
      updateTaskStatus(db, task.id, "DONE");
      const b = createTaskAttempt(db, nextTask.id),
        rr = createAgentRunForAttempt(db, {
          taskAttemptId: b.id,
          roleId: nextTask.roleId,
          provider: "groq",
          model: "fixture-model",
        });
      updateAgentRunStatus(db, rr.id, "RUNNING");
      updateTaskStatus(db, nextTask.id, "IN_PROGRESS");
      await root
        .locator("xpath=self::*[string-length(@data-transition)>0]")
        .waitFor({ timeout: 12000 });
      await page.screenshot({ path: join(evidence, "owner-command.png") });
      await page.getByRole("button", { name: "Close & resume" }).click();
      await page.locator("[data-locked=true]").waitFor();
      const beforeWatch = await root.evaluate((e) => ({
        x: e.dataset.playerX,
        z: e.dataset.playerZ,
        yaw: e.dataset.yaw,
      }));
      await page.keyboard.press("KeyV");
      await page.locator("[data-cinematic=true]").waitFor();
      await page
        .getByTestId("handoff-cue")
        .locator('xpath=self::*[@data-phase="TRANSFER"]')
        .waitFor({ timeout: 45000 });
      await page.screenshot({ path: join(evidence, "handoff-transfer.png") });
      await page.keyboard.press("Escape");
      await page.locator("[data-cinematic=false]").waitFor();
      await page.waitForTimeout(500);
      assert.deepEqual(
        await root.evaluate((e) => ({
          x: e.dataset.playerX,
          z: e.dataset.playerZ,
          yaw: e.dataset.yaw,
        })),
        beforeWatch,
        "Watch restores exact Boss pose",
      );
      await page
        .getByTestId("handoff-cue")
        .waitFor({ state: "detached", timeout: 45000 });
      await page
        .getByRole("button", { name: "Resume exploration →", exact: true })
        .click();
      const key = async (k: string, ms: number) => {
        await page.keyboard.down(k);
        await page.waitForTimeout(ms);
        await page.keyboard.up(k);
        await page.waitForTimeout(120);
      };
      const go = async (x: number, z: number) => {
        const until = Date.now() + 20000;
        while (Date.now() < until) {
          const d = await root.evaluate((e) => e.dataset),
            dx = x - Number(d.playerX),
            dz = z - Number(d.playerZ);
          if (Math.hypot(dx, dz) < 0.12) return;
          await key(
            Math.abs(dx) > 0.08
              ? dx > 0
                ? "KeyD"
                : "KeyA"
              : dz > 0
                ? "KeyS"
                : "KeyW",
            Math.min(
              350,
              Math.max(
                35,
                (Math.abs(dx) > 0.08 ? Math.abs(dx) : Math.abs(dz)) * 250,
              ),
            ),
          );
        }
        await page.screenshot({ path: join(evidence, "walk-blocked.png") });
        throw Error(
          "Walk blocked " +
            x +
            "," +
            z +
            " " +
            JSON.stringify(await root.evaluate((e) => e.dataset)),
        );
      };
      await go(0, 8);
      await go(-5, 8);
      await go(-5, -3);
      await go(-15.2, -3);
      await go(-15.2, -10);
      await go(-12, -10);
      await go(-12, -11);
      const caption = page.getByTestId("speech-subtitle");
      await caption.waitFor().catch(async (e) => {
        console.log(
          "Speech browser failure",
          await page.evaluate(() => ({
            audit: (window as unknown as { __officeSpeechAudit: unknown })
              .__officeSpeechAudit,
            voice: document.querySelector("[data-testid=office-voice]")
              ?.outerHTML,
            world: document
              .querySelector("[data-testid=world-prototype]")
              ?.getAttribute("data-near"),
            text: document.querySelector("[data-testid=proximity-briefing]")
              ?.textContent,
          })),
        );
        await page.screenshot({ path: join(evidence, "voice-failure.png") });
        throw e;
      });
      assert.match(await caption.innerText(), /testing: Test actual frontend/);
      assert.equal(
        await page.getByTestId("office-voice").getAttribute("data-status"),
        "speaking",
      );
      const spoken = await page.evaluate(() =>
        (
          window as unknown as { __officeSpeechAudit: { calls: string[] } }
        ).__officeSpeechAudit.calls.at(-1),
      );
      assert.equal(
        await caption.innerText(),
        spoken,
        "subtitle and utterance are identical",
      );
      await page.screenshot({ path: join(evidence, "qa-proximity.png") });
      await go(-12, -9.5);
      assert.equal(
        await page.getByTestId("office-voice").getAttribute("data-status"),
        "idle",
        "walk-away cancels speech",
      );
      await go(-12, -11);
      assert.equal(
        await caption.count(),
        0,
        "crossing back does not repeat the same greeting",
      );
      await page.keyboard.press("KeyE");
      assert.match(
        await page.getByTestId("agent-briefing").innerText(),
        /testing/i,
      );
      await page
        .getByRole("button", { name: "Speak Briefing", exact: true })
        .click();
      assert.equal(
        await page.getByTestId("agent-briefing").innerText(),
        await page.evaluate(() =>
          (
            window as unknown as { __officeSpeechAudit: { calls: string[] } }
          ).__officeSpeechAudit.calls.at(-1),
        ),
      );
      await page.getByRole("button", { name: "Close & resume" }).click();
      assert.equal(
        await page.getByTestId("office-voice").getAttribute("data-status"),
        "idle",
      );
      await go(-12, -10);
      await page.waitForTimeout(500);
      await go(-12, -11);
      assert.equal(
        await caption.count(),
        0,
        "same state does not greet again after a brief departure",
      );
      await go(-12, -10);
      await go(-15.2, -10);
      await go(-15.2, -3);
      await go(-5, -3);
      await go(-5, 5);
      await go(0, 5);
      await go(0, 8);
      await page.keyboard.press("Escape");
      const retryAttempt = createTaskAttempt(db, task.id);
      const retryRun = createAgentRunForAttempt(db, {
        taskAttemptId: retryAttempt.id,
        roleId: task.roleId,
        provider: "groq",
        model: "fixture-model",
      });
      updateAgentRunStatus(db, retryRun.id, "RUNNING");
      updateTaskStatus(db, task.id, "IN_PROGRESS");
      for (const role of ["qa-agent", "security-reviewer", "code-reviewer"]) {
        const source =
          role === "qa-agent"
            ? nextTask
            : createTask(db, {
                projectId: project.id,
                roleId: role,
                title: "Review fixture",
              });
        updateTaskStatus(db, source.id, "FAILED");
        recordEvent(db, {
          projectId: project.id,
          type: "agent_run.failed",
          actor: role,
          payload: {
            taskId: source.id,
            remediationTargetTaskIds: [task.id],
            attemptNumber: 1,
          },
        });
        const cue = page.getByTestId("handoff-cue");
        await cue
          .locator(
            'xpath=self::*[starts-with(@data-transition,"remediation:")]',
          )
          .waitFor({ timeout: 60000 });
        await page.getByRole("button", { name: "Watch", exact: true }).click();
        await cue
          .locator('xpath=self::*[@data-phase="TRANSFER"]')
          .waitFor({ timeout: 45000 });
        await page.screenshot({
          path: join(evidence, "remediation-" + role + ".png"),
        });
        await cue.waitFor({ state: "detached", timeout: 45000 });
      }

      const incident = createIncident(db, {
        projectId: project.id,
        symptom: "runner-offline",
        status: "REPAIRING",
        diagnosis: "PRIVATE_REPAIR_DETAIL",
      });
      await page
        .getByRole("button", { name: "Resume exploration →", exact: true })
        .click();
      await go(0, 8);
      await go(5, 8);
      await go(5, -3);
      await go(11.5, -3);
      await page.waitForTimeout(1800);
      await page.screenshot({ path: join(evidence, "engineer-repairing.png") });
      updateIncident(db, incident.id, { status: "ESCALATED" });
      await page.waitForTimeout(1800);
      await page.screenshot({
        path: join(evidence, "engineer-owner-required.png"),
      });
      updateIncident(db, incident.id, {
        status: "RESOLVED",
        resolvedAt: Date.now(),
      });
      await page.waitForTimeout(1800);
      await menu("Owner Command");

      await page
        .getByRole("button", { name: "Close Office", exact: true })
        .click();
      await page.locator("[data-office-closed=true]").waitFor();
      await menu("Infrastructure");
      assert.match(await page.getByRole("dialog").innerText(), /HEALTHY/);
      await menu("Model Lab");
      assert.match(
        await page.getByRole("dialog").innerText(),
        /never probes a model/,
      );
      await menu("Delivery Vault");
      assert.match(
        await page.getByRole("dialog").innerText(),
        /No verified delivery/,
      );
      const check = await page.evaluate(async (id) => {
        const url = "/office/headquarters-state?project=" + id;
        const r = await fetch(url);
        const dto = await r.json();
        const next = await fetch(url, {
          headers: { "If-None-Match": r.headers.get("etag")! },
        });
        return { status: r.status, dto, next: next.status };
      }, project.id);
      assert.equal(check.status, 200);
      assert.ok(!JSON.stringify(check.dto).includes("Private fixture prompt"));
      assert.equal(check.next, 304);
      const unauth = await browser.newContext();
      const denied = await unauth.request.get(
        base + "/office/headquarters-state",
        { maxRedirects: 0 },
      );
      assert.ok([307, 401].includes(denied.status()));
      await unauth.close();
      let polls = 0;
      page.on("request", (r) => {
        if (r.url().includes("/office/headquarters-state")) polls++;
      });
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", {
          configurable: true,
          value: true,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(600);
      const hiddenPolls = polls;
      await page.waitForTimeout(3500);
      assert.equal(polls, hiddenPolls, "hidden tabs stop polling");
      await page.evaluate(() => {
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(1800);
      assert.ok(polls > hiddenPolls, "return synchronizes current truth");
      // Representative remote state: browser consumes snapshots at 10s, without a runner.
      const remotePollTimes: number[] = [];
      await page.route("**/office/headquarters-state*", (r) => {
        remotePollTimes.push(Date.now());
        return r.fulfill({
          json: {
            ...check.dto,
            mode: "remote",
            revision: "remote-fixture",
            observedAt: Date.now(),
          },
        });
      });
      await page.reload();
      await page.locator("[data-ready=true]").waitFor({ timeout: 45000 });
      // Measure request spacing, not time since WebGL finished loading.
      // Initialization itself can consume part of the first 10-second interval.
      const remoteDeadline = Date.now() + 16000;
      while (remotePollTimes.length < 2 && Date.now() < remoteDeadline)
        await page.waitForTimeout(100);
      assert.ok(remotePollTimes.length >= 2, "remote polling continues");
      assert.ok(
        remotePollTimes[1] - remotePollTimes[0] >= 9500,
        "remote snapshots use 10-second cadence, not the local 1.5-second cadence",
      );
      await page.unroute("**/office/headquarters-state*");
      await page.reload();
      await page.locator("[data-ready=true]").waitFor({ timeout: 45000 });
      await page.getByRole("button", { name: "ENTER OFFICE" }).click();
      await page.keyboard.press("Escape");
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("HeapProfiler.collectGarbage");
      const memoryBefore = await cdp.send("Runtime.getHeapUsage");
      await page.waitForTimeout(20000);
      await cdp.send("HeapProfiler.collectGarbage");
      const memoryAfter = await cdp.send("Runtime.getHeapUsage");
      await cdp.detach();
      writeFileSync(
        join(evidence, "memory.json"),
        JSON.stringify(
          {
            before: memoryBefore.usedSize,
            after: memoryAfter.usedSize,
            visiblePolls: polls - hiddenPolls,
          },
          null,
          2,
        ),
      );
      // A broken projection must expose stale state and disable consequential actions.
      await page.route("**/office/headquarters-state*", (r) =>
        r.fulfill({ status: 503, body: "unavailable" }),
      );
      await menu("Owner Command");
      await page
        .getByText("STALE — LAST OBSERVED STATE", { exact: true })
        .waitFor({ timeout: 12000 });
      assert.equal(
        await page
          .getByRole("button", { name: "Open Office", exact: true })
          .isDisabled(),
        true,
      );
      await page.unroute("**/office/headquarters-state*");
      const mobile = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        storageState: await page.context().storageState(),
      });
      const mp = await mobile.newPage();
      await mp.goto(base + "/office");
      await mp
        .getByRole("heading", { name: "A world best explored on desktop." })
        .waitFor();
      assert.ok(
        await mp
          .getByRole("link", { name: "Return to Office", exact: true })
          .isVisible(),
      );
      await mobile.close();
      // Delivery fixture validates the animation only; it is not live-project evidence.
      await page
        .getByRole("button", { name: "Open Office", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Close Office", exact: true })
        .waitFor();
      await page.getByRole("button", { name: "Close & resume" }).click();
      const release = createTask(db, {
        projectId: project.id,
        roleId: "release-agent",
        title: "Release fixture",
      });
      const releaseAttempt = createTaskAttempt(db, release.id),
        releaseRun = createAgentRunForAttempt(db, {
          taskAttemptId: releaseAttempt.id,
          roleId: release.roleId,
          provider: "groq",
          model: "fixture-model",
        });
      updateAgentRunStatus(db, releaseRun.id, "SUCCEEDED", Date.now());
      db.prepare("UPDATE tasks SET status='DONE' WHERE projectId=?").run(
        project.id,
      );
      updateProjectStatus(db, project.id, "READY_FOR_REVIEW");
      setDeliveryState(db, project.id, "VERIFIED");
      const deliveryCue = page.getByTestId("handoff-cue");
      await deliveryCue
        .locator('xpath=self::*[starts-with(@data-transition,"delivery:")]')
        .waitFor({ timeout: 15000 });
      await page.keyboard.press("KeyV");
      await deliveryCue
        .locator('xpath=self::*[@data-phase="TRANSFER"]')
        .waitFor({ timeout: 20000 });
      await page.screenshot({
        path: join(evidence, "verified-delivery-transfer.png"),
      });
      await deliveryCue.waitFor({ state: "detached", timeout: 20000 });
      await page.screenshot({
        path: join(evidence, "verified-delivery-complete.png"),
      });
      await page.keyboard.press("Escape");
      // world-experience.tsx's own document-level Escape handler calls
      // `document.exitPointerLock()` when pointer lock is active (the
      // 3D view engages it on "Enter Office" for mouselook). Exiting
      // pointer lock is an async browser operation; clicking immediately
      // afterward, with no wait for it to actually finish, raced a real
      // click against that in-flight exit on this suite's own machine
      // and the click's effect (the voice toggle) was lost. Waiting for
      // `document.pointerLockElement` to settle to null is not an
      // arbitrary sleep — it's the exact, real condition this handler's
      // own exit call is changing; the `catch` makes it a no-op on any
      // run where pointer lock was never engaged in the first place.
      await page
        .waitForFunction(() => document.pointerLockElement === null, { timeout: 5000 })
        .catch(() => {});
      console.error(
        "DIAG before click:",
        JSON.stringify(
          await page.evaluate(() => ({
            url: location.pathname,
            pointerLocked: !!document.pointerLockElement,
            voiceButtons: Array.from(document.querySelectorAll("button"))
              .filter((b) => b.textContent?.includes("VOICE"))
              .map((b) => ({
                text: b.textContent,
                visible: b.offsetParent !== null,
                rect: b.getBoundingClientRect().toJSON(),
                disabled: b.disabled,
              })),
            localStorageVoice: localStorage.getItem("ai-office-local-voice"),
          })),
        ),
      );
      await page
        .getByRole("button", { name: "VOICE: ON", exact: true })
        .click({ force: true });
      console.error(
        "DIAG after click:",
        JSON.stringify(
          await page.evaluate(() => ({
            url: location.pathname,
            pointerLocked: !!document.pointerLockElement,
            voiceButtons: Array.from(document.querySelectorAll("button"))
              .filter((b) => b.textContent?.includes("VOICE"))
              .map((b) => ({
                text: b.textContent,
                visible: b.offsetParent !== null,
                rect: b.getBoundingClientRect().toJSON(),
                disabled: b.disabled,
              })),
            localStorageVoice: localStorage.getItem("ai-office-local-voice"),
          })),
        ),
      );
      assert.equal(
        await page.evaluate(() =>
          localStorage.getItem("ai-office-local-voice"),
        ),
        "off",
      );
      await page.reload();
      await page.locator("[data-ready=true]").waitFor({ timeout: 45000 });
      await page
        .getByRole("button", { name: "ENTER OFFICE →", exact: true })
        .click();
      await page
        .getByRole("button", { name: "VOICE: OFF", exact: true })
        .waitFor();
      assert.equal(
        await page.getByTestId("office-voice").getAttribute("data-status"),
        "idle",
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      writeFileSync(
        join(evidence, "checks.json"),
        JSON.stringify(
          {
            approvals: true,
            pauseResume: true,
            handoff: true,
            closed: true,
            stale: true,
            security: true,
            conditional304: true,
            mobile: true,
            errors,
            external,
          },
          null,
          2,
        ),
      );
    } finally {
      await browser.close();
      db.close();
      if (server.pid)
        spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"]);
      // Test folder is the verified temporary directory created by this suite.
      if (
        dirname(folder) === tmpdir() &&
        basename(folder).startsWith("office-world-test-")
      )
        rmSync(folder, { recursive: true, force: true });
    }
  },
);
