import { test } from "node:test";
import assert from "node:assert/strict";
import { hydrateEphemeralDb, DEFAULT_OFFICE_REMOTE_STATE } from "./remote-state-store.ts";
import { createProjectWithIdea } from "../domain/projects.ts";
import { createTask } from "../domain/tasks.ts";
import { hasRecoverableRemoteWork, findRecoverableRemoteProjects, chooseNextRemoteProject } from "./recovery-eligibility.ts";
import { dumpProjectBundle } from "./project-bundle.ts";

test("a stale READY index cannot hide pending durable work; paused bundles stay paused", async () => {
  const db = hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE, null);
  try {
    const { project } = createProjectWithIdea(db, { ownerId: "remote-owner", title: "Durable work", rawIdeaText: "App" });
    createTask(db, { projectId: project.id, roleId: "frontend-developer", title: "Build" });
    db.prepare("UPDATE projects SET status='IN_PROGRESS' WHERE id=?").run(project.id);
    const index = [{ id: project.id, status: "READY_FOR_REVIEW" }];
    assert.deepEqual(await findRecoverableRemoteProjects(DEFAULT_OFFICE_REMOTE_STATE, index, async () => dumpProjectBundle(db, project.id)), [{ id: project.id, title: "Durable work" }]);
    db.prepare("UPDATE projects SET status='PAUSED' WHERE id=?").run(project.id);
    assert.deepEqual(await findRecoverableRemoteProjects(DEFAULT_OFFICE_REMOTE_STATE, index, async () => dumpProjectBundle(db, project.id)), []);
  } finally { db.close(); }
});

test("sweep detects expired execution leases without changing history or recovering live/blocked projects", () => {
  const db = hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE, null);
  try {
    const { project } = createProjectWithIdea(db, { ownerId: "remote-owner", title: "Interrupted", rawIdeaText: "App" });
    const task = createTask(db, { projectId: project.id, roleId: "frontend-developer", title: "Build" });
    db.prepare("UPDATE projects SET status='IN_PROGRESS' WHERE id=?").run(project.id);
    db.prepare("UPDATE tasks SET status='IN_PROGRESS',attemptCount=2,leaseOwnerId='old-worker',leaseExpiresAt=100 WHERE id=?").run(task.id);
    assert.equal(hasRecoverableRemoteWork(db, project.id, 99), false);
    assert.equal(hasRecoverableRemoteWork(db, project.id, 101), true);
    assert.equal(db.prepare("SELECT status FROM tasks WHERE id=?").get(task.id)!.status, "IN_PROGRESS");
    assert.equal(db.prepare("SELECT attemptCount FROM tasks WHERE id=?").get(task.id)!.attemptCount, 2);
    db.prepare("UPDATE projects SET status='BLOCKED' WHERE id=?").run(project.id);
    assert.equal(hasRecoverableRemoteWork(db, project.id, 101), false);
  } finally { db.close(); }
});


test("continuation serves the oldest authoritative pending project and never mutates history", async () => {
  const db=hydrateEphemeralDb(DEFAULT_OFFICE_REMOTE_STATE,null);
  try {
    const projects=["Busy winner","Waiting project"].map(title=>createProjectWithIdea(db,{ownerId:"remote-owner",title,rawIdeaText:"App"}).project);
    for(const [i,p] of projects.entries()) {
      const task=createTask(db,{projectId:p.id,roleId:"frontend-developer",title:"Build"});
      db.prepare("UPDATE projects SET status='IN_PROGRESS' WHERE id=?").run(p.id);
      db.prepare("UPDATE tasks SET updatedAt=? WHERE id=?").run(i===0?2000:1000,task.id);
    }
    const bundles=new Map(projects.map(p=>[p.id,dumpProjectBundle(db,p.id)])),before=JSON.stringify([...bundles]);
    const index=projects.map(p=>({id:p.id,status:"READY_FOR_REVIEW"}));
    assert.equal(await chooseNextRemoteProject(DEFAULT_OFFICE_REMOTE_STATE,index,async id=>bundles.get(id)!),projects[1].id);
    assert.equal(JSON.stringify([...bundles]),before);
    db.prepare("UPDATE projects SET status='PAUSED' WHERE id=?").run(projects[1].id);
    bundles.set(projects[1].id,dumpProjectBundle(db,projects[1].id));
    assert.equal(await chooseNextRemoteProject(DEFAULT_OFFICE_REMOTE_STATE,index,async id=>bundles.get(id)!),projects[0].id);
    db.prepare("UPDATE tasks SET status='DONE' WHERE projectId=?").run(projects[0].id);
    bundles.set(projects[0].id,dumpProjectBundle(db,projects[0].id));
    assert.equal(await chooseNextRemoteProject(DEFAULT_OFFICE_REMOTE_STATE,index,async id=>bundles.get(id)!),null);
    db.prepare("UPDATE projects SET status='IN_PROGRESS' WHERE id=?").run(projects[1].id);
    bundles.set(projects[1].id,dumpProjectBundle(db,projects[1].id));
    assert.equal(await chooseNextRemoteProject(DEFAULT_OFFICE_REMOTE_STATE,index,async id=>bundles.get(id)!),projects[1].id,"a finished current project hands off to remaining work");
    db.prepare("UPDATE projects SET provider='ollama',aiMode='LIVE',aiPolicyMode='CLAUDE_ONLY',routingMode='STANDARD' WHERE id=?").run(projects[1].id);
    bundles.set(projects[1].id,dumpProjectBundle(db,projects[1].id));
    assert.equal(await chooseNextRemoteProject(DEFAULT_OFFICE_REMOTE_STATE,index,async id=>bundles.get(id)!),null,"never dispatch a paid-mode project");
    let reads=0;assert.equal(await chooseNextRemoteProject({...DEFAULT_OFFICE_REMOTE_STATE,state:"CLOSED"},index,async()=>{reads++;return null;}),null);assert.equal(reads,0);
  } finally {db.close();}
});
