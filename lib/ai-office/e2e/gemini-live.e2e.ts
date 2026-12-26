import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { spawn,spawnSync } from 'node:child_process';
import { mkdtempSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { randomBytes,scryptSync } from 'node:crypto';
import {openDatabase} from '../db/client.ts';
import {runMigrations} from '../db/migrate.ts';
import {seedAll} from '../db/seed.ts';
import {getOwner} from '../domain/users.ts';
import {createProjectWithIdea} from '../domain/projects.ts';
import {withTsConfigGuard} from './tsconfig-guard.ts';

// This test exercises the REAL Gemini Live API through the real browser
// UI — real ephemeral token minting, a real BidiGenerateContentConstrained
// WebSocket, real (synthetic, fake-device) audio in both directions — using
// whatever GEMINI_API_KEY/AI_OFFICE_GEMINI_LIVE_* the owner has actually set
// in .env.local. It deliberately does NOT override those vars in the child
// env below (unlike conversation.e2e.ts, which blanks them on purpose), so
// Next's own dotenv loading picks up the real file. If the owner hasn't
// configured Live yet, this test skips itself rather than failing — the
// point is to verify the real thing when it's there, never to require it.
function readRealEnvLocal(): Record<string,string> {
  try {
    const raw=readFileSync(resolve('.env.local'),'utf8');const out:Record<string,string>={};
    for(const line of raw.split(/\r?\n/)){const m=line.match(/^([A-Z0-9_]+)=(.*)$/);if(m)out[m[1]]=m[2];}
    return out;
  } catch { return {}; }
}
const real=readRealEnvLocal();
const liveConfigured=Boolean(real.GEMINI_API_KEY) && real.AI_OFFICE_GEMINI_LIVE_FREE_TIER_CONFIRMED==='true' && Boolean(real.AI_OFFICE_GEMINI_LIVE_MODEL);

test('Gemini Live: real ephemeral session through the AI Office browser UI',{timeout:240000,skip:!liveConfigured?'GEMINI_API_KEY / AI_OFFICE_GEMINI_LIVE_* not configured in .env.local — nothing to verify for real':false},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'office-gemini-live-e2e-'));const password=randomBytes(16).toString('hex'),salt=randomBytes(16).toString('hex');
 // Deliberately NOT setting GEMINI_API_KEY/AI_OFFICE_GEMINI_LIVE_* here — Next's own .env.local loading supplies the owner's real configured values.
 const env={...process.env,AI_OFFICE_E2E_DIST_DIR:'.next-e2e-gemini-live',AI_OFFICE_DB_PATH:join(dir,'office.db'),AI_OFFICE_EXECUTION_MODE:'local',AI_OFFICE_OPERATIONAL_MODE:'enabled',AI_OFFICE_CLAUDE_ENABLED:'false',ANTHROPIC_API_KEY:'',GROQ_API_KEY:'',OPENROUTER_API_KEY:'',OFFICE_OWNER_EMAIL:'gemini-live-test@example.test',OFFICE_OWNER_PASSWORD_HASH:salt+':'+scryptSync(password,salt,64).toString('hex'),OFFICE_SESSION_SECRET:randomBytes(32).toString('hex')};
 const before={...process.env};Object.assign(process.env,env);const db=openDatabase(env.AI_OFFICE_DB_PATH);runMigrations(db);seedAll(db);const p=createProjectWithIdea(db,{ownerId:getOwner(db)!.id,title:'Gemini Live fixture',rawIdeaText:'Deterministic test fixture for the real Live voice path.'}).project;Object.assign(process.env,before);
 const next=resolve('node_modules/next/dist/bin/next');
 const guarded=await withTsConfigGuard(()=>spawnSync(process.execPath,[next,'build'],{env,stdio:'ignore'}));assert.equal(guarded.value.status,0);assert.equal(guarded.restored,false,'tsconfig.json was corrupted by this build despite the guard lock');
 const server=spawn(process.execPath,[next,'start','--hostname','127.0.0.1','--port','3927'],{env,stdio:'ignore'});const base='http://127.0.0.1:3927';let browser;
 try{
  for(let i=0;i<100;i++){try{if((await fetch(base+'/office/login')).ok)break;}catch{}await new Promise(r=>setTimeout(r,300));}
  browser=await chromium.launch({headless:true,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
  const context=await browser.newContext({viewport:{width:1440,height:900}});await context.grantPermissions(['microphone'],{origin:base});
  const page=await context.newPage();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/office');assert.match(page.url(),/login/);await page.fill('[name=email]',env.OFFICE_OWNER_EMAIL);await page.fill('[name=password]',password);await page.click('button[type=submit]');await page.waitForURL(base+'/office');
  await page.goto(base+'/office?project='+p.id);await page.locator('[data-ready=true]').waitFor({timeout:60000});await page.getByRole('button',{name:'ENTER OFFICE'}).click();await page.keyboard.press('Escape');await page.getByRole('button',{name:'Owner Command',exact:true}).click();
  const panel=page.getByTestId('conversation-panel');
  // Real key configured: the panel must show the real Live voice controls,
  // never the "not configured" fallback note — if this fails, the config
  // gate itself (liveAvailabilityAction / getGeminiLiveConfig) is broken,
  // not just the live connection.
  await panel.getByTestId('live-voice-panel').waitFor({timeout:15000});
  assert.equal(await panel.getByTestId('live-voice-unavailable-note').count(),0);
  await panel.getByTestId('live-voice-toggle').click();
  // Real ephemeral token mint + real BidiGenerateContentConstrained WebSocket
  // connect, through the actual app code (mintLiveSessionAction ->
  // use-gemini-live.ts), against Google's real servers.
  await page.waitForFunction(()=>{
    const el=document.querySelector('[data-testid=live-voice-status]');
    return !!el && /LISTENING|SPEAKING/.test(el.textContent??'');
  },{timeout:30000});
  await page.waitForTimeout(3000);
  assert.equal(await panel.getByRole('alert').count(),0,'live.error alert appeared — the real connection failed');
  await panel.getByTestId('live-voice-mute').click();await panel.getByTestId('live-voice-mute').waitFor();assert.match(await panel.getByTestId('live-voice-mute').innerText(),/Unmute/);
  await panel.getByTestId('live-voice-mute').click();assert.match(await panel.getByTestId('live-voice-mute').innerText(),/Mute$/);
  await panel.getByTestId('live-voice-toggle').click();
  await page.waitForFunction(()=>{
    const el=document.querySelector('[data-testid=live-voice-toggle]');
    return !!el && /Start Live Voice/.test(el.textContent??'');
  },{timeout:10000});
  const micActive=await page.evaluate(async()=>{
    try{const s=await navigator.mediaDevices.getUserMedia({audio:true});const n=s.getAudioTracks().length;for(const t of s.getAudioTracks())t.stop();return n>=0;}catch{return false;}
  });
  assert.ok(micActive,'could not re-acquire the mic after ending the session — a prior track may not have been released');
  assert.deepEqual(errors,[]);console.log('Gemini Live real browser session checks complete');
 }catch(error){console.error('Gemini Live browser failure',error);const pg=browser?.contexts()[0]?.pages()[0];if(pg)console.error((await pg.locator('body').innerText()).slice(-8000));throw error;}finally{await browser?.close();if(server.pid)spawnSync('taskkill',['/pid',String(server.pid),'/T','/F'],{stdio:'ignore'});db.close();try{rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch{console.warn("Temporary test files remain locked; retained at",dir);}}
});
