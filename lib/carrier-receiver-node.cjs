'use strict';
// Compose the maintained carrier inside the existing NLC app lifecycle.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {createProvider}=require('./carrier-receiver-provider.cjs');
const {createInstallation}=require('./carrier-receiver-delivery.cjs');
const {identity,markerFor}=require('./agent-mail-memo-delivery.cjs');
// a Central job-board interrupt travels as a system job wake with interrupt:true. The node ends the worker's run instead of submitting a turn; a stale one (replayed after downtime) is ignored.
const INTERRUPT_MAX_AGE_MS=120000;
function interruptRequest(content,now=Date.now()){
 const wake=content&&content.jobWake&&content.jobWake.payload&&content.jobWake.payload.systemJobWake;
 if(!wake||wake.interrupt!==true)return null;
 const at=Date.parse(wake.at);
 return {at:wake.at,jobId:wake.jobId??null,stale:!Number.isFinite(at)||Math.abs(now-at)>INTERRUPT_MAX_AGE_MS};
}
// A switchboard post carries its control in the mailbox payload the Carrier filed it with (payload.control).
const controlOf=content=>{const p=content&&content.payload;return p&&p.carrier&&p.carrier.kind==='switchboard'&&typeof p.control==='string'&&p.control?p.control:null;};
function createNodeInstallation({root,credential,credentials,getCredentials,directory,bindingFor,recipientGone,submit,observe,resolveNaturalIdentity,fetchImpl,interrupt,provider:provided,receiverOptions={},controlHandlers={},deliverable,onStreamStart,onStreamEvent,onRoster,onSessionBindings,unboundSessionIds,onSkipped}){
 for(const [name,fn]of Object.entries({directory,submit,observe,resolveNaturalIdentity}))if(typeof fn!=='function')throw Error('Existing native adapter requires '+name);
 let installation;
 // One recipient is resolved for one event; the whole directory is only for the roster.
 const lookup=id=>{const b=typeof bindingFor==='function'?bindingFor(id):directory().find(x=>x.agentId===id);return b&&b.agentId===id&&!b.retired&&b.sessionId&&b.runtime?b:undefined;};
 // A Central id that this installation knows by a local handle resolves to that handle's channel, still answering to the Central id.
 const binding=id=>{const own=lookup(id);if(own)return own;for(const handle of provider?.localHandlesFor?.(id)||[]){const b=lookup(handle);if(b)return {...b,agentId:id};}return undefined;};
 const admit=(id,row)=>{const target=binding(id);return !!target&&(!row||!Array.isArray(target.mailCapabilities)||target.mailCapabilities.includes(row.mode||'agentmail'));};
 const base=provided||createProvider({credential,credentials,getCredentials,fetchImpl,receiver:'node',admit,onStreamEvent,onRoster,onSessionBindings,unboundSessionIds,capabilities:()=>directory().filter(b=>b.sessionId&&b.runtime&&!b.retired).map(b=>({id:b.agentId,runtime:b.runtime,modes:b.mailCapabilities||['agentmail','memo'],...(typeof b.sessionId==='string'&&b.sessionId&&b.sessionId!==b.agentId?{sessionId:b.sessionId}:{}),...(typeof b.displayName==='string'&&b.displayName.trim()&&b.displayName.trim().length<=200?{displayName:b.displayName.trim()}:{})}))});
 // The first stream opens only after the first catch-up has finished (the receiver's own order), so the host learns here that history is behind it.
 const withStream=typeof onStreamStart==='function'?{...base,stream:(...args)=>{onStreamStart();return base.stream(...args);}}:base;
 // A registered-only receiver stages a page without the posts that are not its agents'. A notification is still checked against the page it arrived in.
 const whole=fn=>typeof fn==='function'?(id,row,page,previous)=>fn(id,row,page?.fullPage??page,previous):fn;
 const provider=receiverOptions.registeredOnly?{...withStream,...(withStream.admitNotification?{admitNotification:whole(withStream.admitNotification)}:{})}:withStream;
 const entry=row=>installation.state.getEntry(identity(row));
 const pin=async row=>{
  const current=entry(row);if(!current)throw Error('Original delivery reservation unavailable');
  const target=binding(row.recipientId);
  // a row never submitted moves to the agent's live session when its pinned session is no longer it; once submitted, the original session is kept.
  if(current.nativeBinding&&!(current.attemptedAt==null&&target&&target.sessionId!==current.nativeBinding.sessionId))return current.nativeBinding;
  if(!target)throw Object.assign(Error('Registered native recipient unavailable'),{notSubmitted:true});
  const selected={agentId:target.agentId,sessionId:target.sessionId,runtime:target.runtime,nativeSessionId:target.nativeSessionId||null,nativeTranscriptPath:target.nativeTranscriptPath||null,nativeStateRoot:target.nativeStateRoot||null};
  const metadata=installation.state.loadMetadata();await installation.state.saveEntry(identity(row),{...current,nativeBinding:selected},metadata._revision);return selected;
 };
 const sendAck=async(row,proof,target,content)=>{
  const ackSessionId=proof.nativeSessionId||target?.nativeSessionId||target?.sessionId||null;
  const ackRuntime=target?.runtime||null;
  const receiptState=row.mode==='memo'?'surfaced-memo':'received';
  if(content?.jobWake){
   if(provider.received)await provider.received({...row,...proof,state:receiptState});
  }else if(typeof provider.deliveryAck==='function'){
   await provider.deliveryAck({...row,...proof,...(ackSessionId?{sessionId:ackSessionId}:{}),...(ackRuntime?{runtime:ackRuntime}:{}),state:receiptState});
  }else if(provider.received){
   await provider.received({...row,...proof,state:receiptState});
  }
 };
 const observed=async(row,target,content,attemptedAt)=>{
  const proof=await observe({row,binding:target,marker:content.marker,prompt:content.prompt,attemptedAt:attemptedAt===undefined?entry(row)?.attemptedAt:attemptedAt});
  if(proof?.pending&&proof.nativeSessionId){const current=entry(row);if(current?.nativeBinding&&!current.nativeBinding.nativeSessionId){const metadata=installation.state.loadMetadata();await installation.state.saveEntry(identity(row),{...current,nativeBinding:{...current.nativeBinding,nativeSessionId:proof.nativeSessionId,nativeTranscriptPath:proof.nativeTranscriptPath||null,nativeStateRoot:proof.nativeStateRoot||null}},metadata._revision);}return null;}
  if(!proof||proof.agentId!==row.recipientId||proof.filename!==row.filename||proof.digest!==row.digest||proof.marker!==markerFor(row.recipientId,row.filename,row.digest)||!Number.isFinite(Date.parse(proof.receivedAt)))return null;
  await sendAck(row,proof,target,content);
  return proof;
 };
 const contentFor=async (row,{reconcile=false}={})=>{const content=await provider.content(reconcile?{...row,reconcile:true}:row);if(content.recipientId!==row.recipientId||content.filename!==row.filename||content.digest!==row.digest||content.marker!==markerFor(row.recipientId,row.filename,row.digest))throw Error('Authenticated original identity changed');return content;};
 const native={
  admit:(id,row)=>admit(id,row)&&(typeof deliverable!=='function'||!row||deliverable(row)===true),
  // Only the host knows a recipient is permanently gone; without that answer nothing is ever settled this way.
  gone:id=>typeof recipientGone==='function'&&recipientGone(id)===true&&!(provider?.localHandlesFor?.(id)||[]).some(handle=>recipientGone(handle)!==true),
  async dispatch(row,lease){
   if(row.mode==='memo')throw Error('Memo cannot submit a native turn');
   // A passing failure of Central (HTTP 5xx, try_again) before anything was submitted is retried, never counted toward giving up.
   const content=await contentFor(row).catch(e=>{if(e&&e.transient===true&&e.notSubmitted===undefined)e.notSubmitted=true;throw e;}),target=await pin(row);
   // Central withdrew this job wake (its job closed or a newer review replaced it): settle it without submitting a turn.
   if(content.withdrawn===true&&content.jobWake)return {skipped:true};
   if(!native.admit(row.recipientId,row))throw Object.assign(Error('Automatic delivery held by owner'),{notSubmitted:true});
   if(!admit(row.recipientId)||binding(row.recipientId)?.sessionId!==target.sessionId)throw Error('Original native channel changed; retain its original');
   // a boss's interrupt ends the worker's run here; it is never submitted as a turn.
   const stop=interruptRequest(content);if(stop){if(!stop.stale&&typeof interrupt==='function')await interrupt({row,binding:target,request:stop});return;}
   // Switchboard SC-6 (contracts/switchboard-central-consolidation.md): a switchboard post marked with a control (central-only) is a Switchboard control message.
   // Its control handler takes it BEFORE any agent dispatch and the agent is never asked to take it; the handler's reply returns through this receiver's own
   // Central client (provider.controlReply). A control with no handler waits (held), it is never given to the agent.
   const controlKind=controlOf(content);
   if(controlKind){
    const handler=controlHandlers[controlKind];
    if(typeof handler!=='function')throw Object.assign(Error('No handler for the '+controlKind+' control post; it waits'),{notSubmitted:true});
    await handler({row,content,reply:body=>{if(typeof provider.controlReply!=='function')throw Error('Central has no control reply route');return provider.controlReply({row,control:controlKind,body});}});
    if(provider.received){try{await provider.received({...row,agentId:row.recipientId,filename:row.filename,digest:row.digest,marker:content.marker,receivedAt:new Date().toISOString(),state:'received',suppressed:'central-only-control'});}catch(e){if(e&&typeof e==='object')e.notSubmitted=true;throw e;}}
    return {status:'suppressed',reason:'central-only-control'};
   }
   if(provider.admitOriginal&&content.crossMail&&!await provider.admitOriginal(row,content))throw Object.assign(Error('Owner paused or stopped the discussion'),{notSubmitted:true});
   // If the original is already present in signed receipts or native history (for example after delivery.json terminal compaction), re-ACK immediately without re-submitting.
   if(await observed(row,target,content,null))return {skipped:true};
   const current=entry(row),hadAttempt=current.attemptedAt!=null,metadata=installation.state.loadMetadata();await installation.state.saveEntry(identity(row),{...current,attemptedAt:current.attemptedAt||Date.now()},metadata._revision);
   // The original is already durably submitting. Unknown native acceptance is
   // reconciled by history, never automatically submitted a second time.
   let submitted;
   try{
    submitted=await submit({row,content,binding:target,signal:lease.signal,clientMessageId:'central-mail-'+crypto.createHash('sha256').update(identity(row)).digest('hex')});
   }catch(error){
    if(error?.notSubmitted===true&&!hadAttempt){
     const latest=entry(row),meta=installation.state.loadMetadata();
     if(latest)await installation.state.saveEntry(identity(row),{...latest,attemptedAt:null},meta._revision);
    }
    throw error;
   }
   if(submitted?.suppressed===true){
    const reason=String(submitted.reason||'automatic-notice-suppressed').slice(0,120);
    // The node folded this notice on purpose: tell Central, so the row settles as delivered and is never held. A failed post is retried (nothing was submitted, and the same notice folds the same way).
    if(provider.received){try{await provider.received({...row,agentId:row.recipientId,filename:row.filename,digest:row.digest,marker:content.marker,receivedAt:new Date().toISOString(),state:row.mode==='memo'?'surfaced-memo':'received',suppressed:reason});}catch(e){if(e&&typeof e==='object')e.notSubmitted=true;throw e;}}
    return {status:'suppressed',reason};
   }
   let effectiveTarget=target;
   if(submitted&&typeof submitted==='object'){
    const nextSid=submitted.sessionId||submitted.nativeSessionId||null;
    const nextNativeSid=submitted.nativeSessionId||submitted.sessionId||null;
    const nextTranscript=submitted.nativeTranscriptPath||null;
    if((nextSid&&nextSid!==target.sessionId)||(nextNativeSid&&nextNativeSid!==target.nativeSessionId)||(nextTranscript&&nextTranscript!==target.nativeTranscriptPath)){
     effectiveTarget={...target,...(nextSid?{sessionId:nextSid}:{}),...(nextNativeSid?{nativeSessionId:nextNativeSid}:{}),...(nextTranscript?{nativeTranscriptPath:nextTranscript}:{})};
     const latest=entry(row),meta=installation.state.loadMetadata();
     if(latest)await installation.state.saveEntry(identity(row),{...latest,nativeBinding:effectiveTarget},meta._revision);
    }
   }
   if(!await observed(row,effectiveTarget,content))throw Error('Native acceptance remains uncertain until its original appears in native history');
  },
  async reconcile(row){const e=entry(row);
   if(e?.reackOnly===true){
    const target=e.nativeBinding||binding(row.recipientId)||null;
    const receivedAt=new Date(e.settledAt||e.attemptedAt||Date.now()).toISOString();
    if(e.suppressionReason){
     if(provider.received)await provider.received({...row,agentId:row.recipientId,filename:row.filename,digest:row.digest,marker:markerFor(row.recipientId,row.filename,row.digest),receivedAt,state:row.mode==='memo'?'surfaced-memo':'received',suppressed:e.suppressionReason});
     return {status:'received'};
    }
    let content=null;
    try{content=await contentFor(row,{reconcile:true});}catch{content=null;}
    if(row.mode==='memo'){
     const memoEntry=installation.memoState?.load?.()?.memos?.[identity(row)]||null;
     if(memoEntry&&memoEntry.status!=='surfaced'){
      if(target&&content&&await observed(row,target,content,null))return {status:'received'};
      return {status:'received'};
     }
     if(target&&content&&await observed(row,target,content,null))return {status:'received'};
     const memoProof=memoEntry?.receipt&&Number.isFinite(Date.parse(memoEntry.receipt.receivedAt))
      ?memoEntry.receipt
      :{agentId:row.recipientId,filename:row.filename,digest:row.digest,marker:content?.marker||markerFor(row.recipientId,row.filename,row.digest),receivedAt};
     await sendAck(row,memoProof,target,content);
     return {status:'received'};
    }
    if(target&&content&&await observed(row,target,content,null))return {status:'received'};
    const fallbackProof={agentId:row.recipientId,filename:row.filename,digest:row.digest,marker:content?.marker||markerFor(row.recipientId,row.filename,row.digest),receivedAt};
    await sendAck(row,fallbackProof,target,content);
    return {status:'received'};
   }
   const target=e?.nativeBinding;if(!target)return {status:'uncertain',reason:'No native session was pinned for this post when it was submitted, so there is no agent history to check it against.'};const content=await contentFor(row,{reconcile:true});
   if(await observed(row,target,content))return {status:'received'};
   // Positive absence: the native history is known and readable, the attempt is old enough for any queued turn to show, and the mail is not in it.
   const pastGrace=!!(e.attemptedAt&&Date.now()-e.attemptedAt>10*60*1000);
   const readable=!!(target.nativeSessionId&&(target.nativeTranscriptPath||target.nativeStateRoot));
   if(readable&&pastGrace){
    if(target.nativeTranscriptPath&&!fs.existsSync(target.nativeTranscriptPath))return {status:'expired',reason:'MAIL_EXPIRED_MISSING_RECEIPT_FILE'};
    return {status:'absent'};
   }
   return {status:'uncertain',reason:readable?'Not in the agent history yet (session '+target.nativeSessionId+'); it may still be queued behind a running turn.':'The agent history cannot be read: the pinned native session has no session id or transcript path.'};}
 };
 installation=createInstallation({stateFile:path.join(root,'delivery.json'),memoFile:path.join(root,'memo.json'),provider,native,onSkipped,receiverOptions:{...receiverOptions,receiver:'node'},
  resolveNativeIdentity:resolveNaturalIdentity,memoDependencies:{fetchContent:contentFor,authenticateBoundary:({recipientId,nativeContext})=>nativeContext?.recipientId===recipientId&&admit(recipientId)?recipientId:null,
   bindSurface:async({recipientId})=>{const target=binding(recipientId);if(!target)throw Error('Original native Memo binding unavailable');return structuredClone(target);},
   verifySurface:async({row,nativeBinding,attemptedAt})=>nativeBinding?observed(row,nativeBinding,await contentFor(row,{reconcile:true}),attemptedAt):false,canInspect:async(senderId,row)=>(await contentFor(row)).senderId===senderId}});
 return {installation,provider,native,resolveBinding:binding,
   reloadCredentials:()=>{provider.reloadCredentials?.();},
  async start(){const state=installation.state.loadMetadata();if(state.owner==='poll')await installation.handoff('poll','push',state.generation+1);return installation.receiver.start();},
  naturalHook:installation.hook,
  async reconcileMemos(recipientId){const memos=installation.memoState.load().memos||{};let checked=0,confirmed=0;for(const entry of Object.values(memos)){if(checked>=16)break;if(entry.status!=='surface_uncertain'||recipientId&&entry.row.recipientId!==recipientId)continue;checked++;try{await installation.memo.confirmSurface({row:entry.row,evidence:null});confirmed++;}catch{/* Exact native evidence is still unavailable; retain uncertainty. */}}return {checked,confirmed};},
  stop:async()=>{try{await installation.stop();}finally{provider.close?.();}}};
}
module.exports={createNodeInstallation,interruptRequest,INTERRUPT_MAX_AGE_MS};
