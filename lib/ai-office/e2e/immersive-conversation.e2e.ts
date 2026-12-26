import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { openDatabase } from '../db/client.ts';
import { runMigrations } from '../db/migrate.ts';
import { seedAll } from '../db/seed.ts';
import { getOwner } from '../domain/users.ts';
import { createProjectWithIdea } from '../domain/projects.ts';
import { withTsConfigGuard } from './tsconfig-guard.ts';

/**
 * Real browser verification of the immersive face-to-face conversation
 * (brief "IMMERSIVE DIRECT CONVERSATION"): walking up to a real agent
 * character and pressing E must start the conversation directly — no popup,
 * no extra Start button — with a minimal HUD, an optional transcript (T),
 * mute (M) and end controls, durable memory across reopening/refresh/
 * logout-login, and a real spoken request raising a real persisted project
 * proposal. Uses the real app, real server actions and a real isolated
 * SQLite DB throughout; only the browser's SpeechRecognition is synthetic
 * (same established pattern as the other e2e fixtures), since there is no
 * way to feed genuine human speech into an automated run.
 */

const key = async (page: import('playwright').Page, k: string, ms: number) => {
  await page.keyboard.down(k); await page.waitForTimeout(ms); await page.keyboard.up(k); await page.waitForTimeout(90);
};
const go = async (page: import('playwright').Page, world: import('playwright').Locator, x: number, z: number) => {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    const d = await world.evaluate((e) => ({ ...(e as HTMLElement).dataset }));
    const dx = x - Number(d.playerX), dz = z - Number(d.playerZ);
    if (Math.hypot(dx, dz) < 0.16) return;
    const k2 = Math.abs(dx) > 0.08 ? (dx > 0 ? 'KeyD' : 'KeyA') : (dz > 0 ? 'KeyS' : 'KeyW');
    await key(page, k2, Math.min(350, Math.max(35, (Math.abs(dx) > 0.08 ? Math.abs(dx) : Math.abs(dz)) * 250)));
  }
  throw new Error(`walk blocked at ${x},${z}`);
};
// Proven collision-free corridor from spawn to the qa-agent station
// (home [-12, 1.3, -12.5]) — reused verbatim from headquarters.e2e.ts
// rather than guessing a new path through this hand-built campus.
const walkToQA = (page: import('playwright').Page, world: import('playwright').Locator) => (async () => {
  for (const [x, z] of [[0, 8], [-5, 8], [-5, -3], [-15.2, -3], [-15.2, -10], [-12, -10], [-12, -11]] as const) await go(page, world, x, z);
})();

test('Immersive conversation: E starts it directly (no popup), T/M/End lifecycle, and a spoken request raises a real persisted proposal with durable memory', { timeout: 300000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'office-immersive-e2e-'));
  const password = randomBytes(16).toString('hex'), salt = randomBytes(16).toString('hex');
  const env = { ...process.env, AI_OFFICE_E2E_DIST_DIR: '.next-e2e-immersive', AI_OFFICE_DB_PATH: join(dir, 'office.db'), AI_OFFICE_EXECUTION_MODE: 'local', AI_OFFICE_OPERATIONAL_MODE: 'enabled', AI_OFFICE_CLAUDE_ENABLED: 'false', ANTHROPIC_API_KEY: '', GROQ_API_KEY: '', OPENROUTER_API_KEY: '', GEMINI_API_KEY: '', OFFICE_OWNER_EMAIL: 'immersive-test@example.test', OFFICE_OWNER_PASSWORD_HASH: salt + ':' + scryptSync(password, salt, 64).toString('hex'), OFFICE_SESSION_SECRET: randomBytes(32).toString('hex') };
  const before = { ...process.env }; Object.assign(process.env, env);
  const db = openDatabase(env.AI_OFFICE_DB_PATH); runMigrations(db); seedAll(db);
  const p = createProjectWithIdea(db, { ownerId: getOwner(db)!.id, title: 'Immersive fixture', rawIdeaText: 'Deterministic test fixture. No model or runner.' }).project;
  Object.assign(process.env, before);
  const next = resolve('node_modules/next/dist/bin/next');
  if (process.env.AI_OFFICE_IMMERSIVE_SKIP_BUILD !== 'true') {
    const guarded = await withTsConfigGuard(() => spawnSync(process.execPath, [next, 'build'], { env, stdio: 'ignore' }));
    assert.equal(guarded.value.status, 0); assert.equal(guarded.restored, false, 'tsconfig.json was corrupted by this build despite the guard lock');
  }
  const server = spawn(process.execPath, [next, 'start', '--hostname', '127.0.0.1', '--port', '3928'], { env, stdio: 'ignore' });
  const base = 'http://127.0.0.1:3928'; let browser;
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/office/login')).ok) break; } catch {} await new Promise(r => setTimeout(r, 300)); }
    browser = await chromium.launch({ headless: true, args: process.platform === 'win32' ? ['--use-angle=d3d11'] : [] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    // A real SpeechRecognition surface (not a bypass of the push-to-talk
    // component) that answers exactly once — the hands-free loop would
    // otherwise re-fire this same canned phrase forever in a synthetic
    // fixture, which no real microphone ever does.
    await page.addInitScript(() => {
      let used = false;
      class FakeRecognition extends EventTarget {
        continuous = false; interimResults = true; lang = 'en-US';
        onresult: ((e: unknown) => void) | null = null;
        onerror: ((e: unknown) => void) | null = null;
        onend: (() => void) | null = null;
        start() {
          if (used) return; used = true;
          setTimeout(() => {
            this.onresult?.({ results: [[{ transcript: 'Create a new project to build a Simple Inventory Tracker with add, remove and list items, and prepare a project proposal.' }]] });
            this.onend?.();
          }, 50);
        }
        stop() {} abort() {}
      }
      (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = FakeRecognition;
    });
    const login = async () => {
      await page.goto(base + '/office'); assert.match(page.url(), /login/);
      await page.fill('[name=email]', env.OFFICE_OWNER_EMAIL); await page.fill('[name=password]', password);
      await page.click('button[type=submit]'); await page.waitForURL(base + '/office');
    };
    const enterAndWalkToQA = async () => {
      await page.goto(base + '/office?project=' + p.id);
      await page.locator('[data-ready=true]').waitFor({ timeout: 60000 });
      await page.getByRole('button', { name: 'ENTER OFFICE' }).click();
      await page.locator('[data-locked=true]').waitFor({ timeout: 10000 });
      const world = page.getByTestId('world-prototype');
      await walkToQA(page, world);
    };
    await login();
    await enterAndWalkToQA();

    // --- E starts the conversation directly: no popup, no extra Start button ---
    await page.keyboard.press('KeyE');
    const hud = page.getByTestId('immersive-conversation-hud');
    await hud.waitFor({ timeout: 5000 });
    assert.equal(await hud.getAttribute('data-role'), 'qa-agent');
    assert.equal(await page.getByRole('dialog').count(), 0, 'a talkable agent never opens the dashboard popup');
    assert.equal(await page.getByTestId('conversation-panel').count(), 0, 'the immersive HUD is not the dashboard ConversationPanel');

    // --- the spoken request (synthetic mic) raises a real, persisted proposal ---
    const beforeCount = (db.prepare('SELECT COUNT(*) n FROM projects').get() as { n: number }).n;
    const notice = page.getByTestId('immersive-proposal-notice');
    await notice.waitFor({ timeout: 8000 });
    assert.match(await notice.innerText(), /proposal ready/i);
    // Stop the hands-free loop now that the one canned phrase has been heard — a real owner mutes when done talking.
    await page.keyboard.press('KeyM');
    await notice.getByRole('button', { name: 'Review' }).click();
    const transcript = page.getByTestId('immersive-transcript');
    await transcript.waitFor({ timeout: 5000 });
    const confirmSummary = page.getByTestId('confirm-summary');
    await confirmSummary.waitFor({ timeout: 5000 });
    assert.match(await confirmSummary.innerText(), /Inventory Tracker/);
    assert.equal((db.prepare('SELECT COUNT(*) n FROM projects').get() as { n: number }).n, beforeCount, 'nothing is created before the owner explicitly confirms');
    await page.getByTestId('confirm-action-button').click();
    await page.getByTestId('project-created-card').waitFor({ timeout: 8000 });
    assert.equal((db.prepare('SELECT COUNT(*) n FROM projects').get() as { n: number }).n, beforeCount + 1, 'confirming raises exactly one real project');

    // --- T toggles the transcript without disrupting the conversation ---
    await page.keyboard.press('KeyT');
    await transcript.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await hud.count(), 1, 'closing the transcript drawer does not end the conversation');
    await page.keyboard.press('KeyT');
    await transcript.waitFor({ timeout: 5000 });

    // --- End releases the conversation and restores normal controls ---
    await page.getByTestId('immersive-end').click();
    await hud.waitFor({ state: 'detached', timeout: 5000 });
    await page.locator('[data-locked=true]').waitFor({ timeout: 10000 });

    // --- returning to the SAME agent recalls the prior discussion (brief §6) ---
    // Confirming the proposal switched the active project to the newly
    // created one (onProject -> selectProject — the same pre-existing
    // behavior the dashboard panel already had; see the key={id} comment
    // on conversationOverlay in headquarters-world.tsx). "Returning to the
    // same agent" therefore means navigating back to the ORIGINAL project's
    // office view, where the discussion actually happened — proper
    // conversation/project isolation (brief §6) means the new project's
    // own qa-agent conversation starts blank, which is correct, not a bug.
    await enterAndWalkToQA();
    await page.keyboard.press('KeyE');
    await hud.waitFor({ timeout: 5000 });
    await page.keyboard.press('KeyT');
    await transcript.waitFor({ timeout: 5000 });
    await transcript.getByText(/Inventory Tracker/).first().waitFor({ timeout: 5000 });
    await page.getByTestId('immersive-end').click();
    await hud.waitFor({ state: 'detached', timeout: 5000 });

    // --- an actual browser refresh (F5) on the same project still recalls it (brief §6) ---
    await page.reload();
    await page.locator('[data-ready=true]').waitFor({ timeout: 60000 });
    await page.getByRole('button', { name: 'ENTER OFFICE' }).click();
    await page.locator('[data-locked=true]').waitFor({ timeout: 10000 });
    await walkToQA(page, page.getByTestId('world-prototype'));
    await page.keyboard.press('KeyE');
    await hud.waitFor({ timeout: 5000 });
    await page.keyboard.press('KeyT');
    await transcript.waitFor({ timeout: 5000 });
    await transcript.getByText(/Inventory Tracker/).first().waitFor({ timeout: 5000 });
    await page.getByTestId('immersive-end').click();
    await hud.waitFor({ state: 'detached', timeout: 5000 });

    // --- a fresh login session still recalls it — memory must not be keyed to the login session (brief §6) ---
    // A new session cookie (cleared here, same as a real logout/login) means
    // a brand-new sessionId hash; the conversation must still resume by
    // ownerId/role/project, not be lost because sessionId changed.
    await context.clearCookies();
    await login();
    await enterAndWalkToQA();
    await page.keyboard.press('KeyE');
    await hud.waitFor({ timeout: 5000 });
    await page.keyboard.press('KeyT');
    await transcript.waitFor({ timeout: 5000 });
    await transcript.getByText(/Inventory Tracker/).first().waitFor({ timeout: 5000 });
    await page.getByTestId('immersive-end').click();
    await hud.waitFor({ state: 'detached', timeout: 5000 });

    assert.deepEqual(errors, []);
    console.log('Immersive conversation checks complete');
  } catch (error) {
    console.error('Immersive conversation browser failure', error);
    const pg = browser?.contexts()[0]?.pages()[0];
    if (pg) console.error((await pg.locator('body').innerText()).slice(-8000));
    throw error;
  } finally {
    await browser?.close();
    if (server.pid) spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
    db.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { console.warn('Temporary test files remain locked; retained at', dir); }
  }
});
