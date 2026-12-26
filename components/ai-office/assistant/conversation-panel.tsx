"use client";
import type { useOfficeSpeech } from "../headquarters/use-office-speech";
import { useConversationCore, ASSIGN_PROJECT_DRAFT, ASSIGN_PROJECT_PLACEHOLDER } from "./conversation-core";
import styles from "./conversation.module.css";

export function ConversationPanel({roleId,projectId,speech,onProject,onNavigate}:{roleId:string;projectId:string|null;speech:ReturnType<typeof useOfficeSpeech>;onProject?:(id:string)=>void;onNavigate?:(role:string)=>void}) {
  const {text,setText,turns,reply,error,setError,created,setCreated,busy,textareaRef,handsFree,setHandsFree,liveAvailable,showTextFallback,setShowTextFallback,live,mic,send,reset,confirmPending,isOrchestrator,pendingAction}=useConversationCore({roleId,projectId,speech,onProject,onNavigate});
  return <section className={styles.conversation} aria-label="Agent conversation" data-testid="conversation-panel" onKeyDown={e=>{if(e.key.toLowerCase()==="t" && !e.repeat && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement)){e.preventDefault();if(!busy)mic.start();}}} onKeyUp={e=>{if(e.key.toLowerCase()==="t")mic.stop();}}>
    <header><strong>Talk with {roleId.replaceAll("-"," ")}</strong>{liveAvailable!==true && <button data-testid="hands-free-toggle" aria-pressed={handsFree} disabled={busy&&!handsFree} onClick={()=>{if(handsFree){setHandsFree(false);mic.cancel();}else{setError("");setHandsFree(true);if(!busy&&mic.status==="idle"&&speech.view.status!=="speaking")mic.start();}}}>{handsFree?"Stop Conversation":"Start Conversation"}</button>}<button disabled={busy} onClick={reset}>New / Clear Conversation</button><button data-testid="assign-new-project-button" disabled={busy} onClick={()=>{setCreated(null);setText(ASSIGN_PROJECT_DRAFT);textareaRef.current?.focus();}}>Assign New Project</button></header>
    {liveAvailable===true && (
      <div className={styles.live} data-testid="live-voice-panel">
        {live.status==="idle"||live.status==="ended" ? (
          <button data-testid="live-voice-toggle" onClick={()=>{setError("");void live.connect();}}>Start Live Voice</button>
        ) : (
          <>
            <button data-testid="live-voice-toggle" onClick={live.disconnect}>End Live Voice</button>
            <button data-testid="live-voice-mute" aria-pressed={live.muted} onClick={live.toggleMute}>{live.muted?"Unmute":"Mute"}</button>
          </>
        )}
        <p role="status" data-testid="live-voice-status">{live.status==="connecting"?"CONNECTING…":live.status==="reconnecting"?"RECONNECTING…":live.status==="active"?(live.speaking?"SPEAKING":"LISTENING"):live.status==="error"?"LIVE VOICE UNAVAILABLE":"Ready for live voice"}</p>
        {live.status==="active" && <div className={styles.levelTrack} aria-hidden="true"><div className={styles.levelBar} style={{width:`${Math.round(live.level*100)}%`}}/></div>}
        {live.transcript.length>0 && (
          <div className={styles.turns} data-testid="live-voice-transcript">
            {live.transcript.map((t,i)=><p key={i} style={{opacity:t.final?1:.65}}><b>{t.role==="user"?"You":roleId.replaceAll("-"," ")}</b><br/>{t.text}</p>)}
          </div>
        )}
        {live.error && <p role="alert">{live.error}</p>}
        <p className={styles.hint}>Native real-time voice — just talk, no buttons mid-conversation. The agent will listen, answer, and let you interrupt it naturally. <button type="button" data-testid="live-voice-text-fallback-toggle" onClick={()=>setShowTextFallback(s=>!s)}>{showTextFallback?"Hide text chat":"Use text chat instead"}</button></p>
      </div>
    )}
    {liveAvailable===false && <p className={styles.hint} data-testid="live-voice-unavailable-note">Live voice isn&apos;t configured yet — using qualified free text models for conversation instead.</p>}
    {(liveAvailable!==true || showTextFallback) && handsFree && <p className={styles.hint}>Hands-free conversation is on — just talk naturally. {roleId.replaceAll("-"," ")} will listen, answer, and listen again on its own.</p>}
    {(liveAvailable!==true || showTextFallback) && <>
      {isOrchestrator && !reply && !turns.length && (
        <p className={styles.hint}>This is where you assign new work to your AI Office. Type or speak your idea below — for example: “Create a new project to build a Task Tracker with add, complete, delete and localStorage persistence.”</p>
      )}
      <div role="log" aria-live="polite" className={styles.turns}>{turns.map((t,i)=><p key={i}><b>{t.role === "Boss"?"You":t.role.replaceAll("-"," ")}</b><br/>{t.text}</p>)}</div>
      <p role="status">{mic.status!=="idle"?mic.status.toUpperCase():busy?"UNDERSTANDING · Agent thinking…":speech.view.status==="speaking"?"SPEAKING":handsFree?"Listening will resume automatically…":"Ready to talk"}</p>
      {mic.heard && <p data-testid="recognized-transcript">Transcript: {mic.heard}</p>}
      {(error||mic.error) && <p role="alert">{error||mic.error}</p>}
    </>}
    {reply && <small>{reply.source==="model"?`${reply.provider} / ${reply.model}`:reply.source==="state"?"Persisted Office state · no model":"No qualified response"} · context {reply.revision.slice(0,10)}</small>}
    {reply?.pending && (
      <div className={styles.confirm} data-testid="confirm-summary">
        <p>{pendingAction?.kind==="CREATE_PROJECT"?"Review before starting this project:":"Confirm this action:"}</p>
        <ul>{reply.pending.label.split(" · ").map((line,i)=><li key={i}>{line}</li>)}</ul>
        <button data-testid="confirm-action-button" disabled={busy} onClick={confirmPending}>Confirm action</button>
        <button data-testid="cancel-action-button" onClick={reset}>Cancel</button>
      </div>
    )}
    {created && (
      <div className={styles.created} data-testid="project-created-card">
        <p><b>{created.title}</b></p>
        <p>Project accepted. {created.mode==="remote"?"Dispatching the remote workforce…":"Starting."} · Execution mode: {created.mode==="remote"?"Remote (GitHub Actions)":"Local (background runner)"}{created.routingMode?` · Routing: ${created.routingMode}`:""}</p>
        <a data-testid="view-project-link" href={`/office/projects/${created.projectId}`}>View Project</a>
      </div>
    )}
    {reply?.navigation?.href && <a href={reply.navigation.href}>Open requested view</a>}
    {reply?.navigation?.roleId && <button onClick={()=>onNavigate?.(reply.navigation!.roleId!)}>Open agent station</button>}
    {(liveAvailable!==true || showTextFallback) && <>
      <form onSubmit={e=>{e.preventDefault();send(text);}}><label>Your question<textarea ref={textareaRef} value={text} maxLength={4000} onChange={e=>setText(e.target.value)} placeholder={isOrchestrator?ASSIGN_PROJECT_PLACEHOLDER:"Ask about this project, or create a new one…"}/></label><button disabled={busy||!text.trim()}>Send</button><button type="button" disabled={busy} onClick={()=>mic.status==="listening"?mic.stop():mic.start()}>{mic.status==="listening"?"Finish speaking":"Microphone"}</button></form>
      <small>Click <b>Start Conversation</b> once for a hands-free back-and-forth — no further button presses needed. Prefer one-off turns? Click Microphone, or hold T while this panel is focused. Your browser may send audio to its speech service. Typed input is always available.</small>
    </>}
  </section>;
}
