'use strict';
// Supporting adapter for the existing installation broker/ingress, not a service.
// Durable rows/cursor/owner belong to the integration store; native attempts
// belong to the existing per-recipient pump state shared with polling.
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fail=(code,message)=>Object.assign(Error(message),{code});
const key=r=>JSON.stringify([r.recipientId,r.filename,r.digest]);
const recipientValid=(id,receiver)=>receiver==="node"?typeof id==="string"&&id.length>0&&id.length<=256&&id!=="."&&id!==".."&&/^[A-Za-z0-9._-]+$/.test(id):UUID.test(id);
function envelope(row,receiver="desktop"){
 if(!row||row.version!==1||!recipientValid(row.recipientId,receiver)||typeof row.eventId!=='string'||!row.eventId||row.eventId.length>512||typeof row.cursor!=='string'||!row.cursor||row.cursor.length>512||typeof row.filename!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(row.filename)||row.filename.length>256||typeof row.digest!=='string'||!/^[a-f0-9]{64}$/.test(row.digest)||!['agentmail','memo'].includes(row.mode??'agentmail')||(row.expiresAt!=null&&!Number.isFinite(Date.parse(row.expiresAt))))throw fail('INVALID_NOTIFICATION','Invalid installation notification');
 return {...row,mode:row.mode??'agentmail'};
}
function createReceiver({receiver="desktop",stream,catchUp,stage,loadCursor,saveCursor,admit,canDispatch=admit,isGone=()=>false,settleGone,dispatch,listStaged,getOwnership,isBusy=()=>false,validatePage=()=>true,
 maxRecipients=256,maxConcurrent=4,maxPage=128,maxPageBytes=256*1024,retryMs=1000,maxAuthRetryMs,stopMs=5000,quietCatchUpMs=300000,maxStreamLifetimeMs,wakeGapMs,catchUpTimeoutMs=30000,wait,separateUnsettled=false,registeredOnly=false,resetTransport=null,onWakeRefresh=null,onObservation=async()=>{},onSkipped=()=>{},now=Date.now}={}){
 if(!['desktop','node'].includes(receiver))throw Error('Choose the maintained desktop or node receiver.');
 for(const [name,fn] of Object.entries({stream,catchUp,stage,loadCursor,saveCursor,admit,dispatch,listStaged,getOwnership}))if(typeof fn!=='function')throw Error('Receiver requires '+name);
 if(!Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>16||!Number.isInteger(maxRecipients)||maxRecipients<1||maxRecipients>4096||!Number.isInteger(maxPage)||maxPage<1||maxPage>1024)throw Error('Invalid receiver resource bound');
 if(!Number.isFinite(retryMs)||retryMs<1||!Number.isFinite(stopMs)||stopMs<1||!Number.isInteger(maxPageBytes)||maxPageBytes<1)throw Error('Invalid receiver timing/body bound');
 const effectiveMaxAuthRetryMs=maxAuthRetryMs===undefined?Math.max(60000,retryMs):maxAuthRetryMs;
 if(!Number.isFinite(effectiveMaxAuthRetryMs)||effectiveMaxAuthRetryMs<retryMs)throw Error('Invalid receiver timing/body bound');
 if(!Number.isSafeInteger(quietCatchUpMs)||quietCatchUpMs<1||!Number.isSafeInteger(catchUpTimeoutMs)||catchUpTimeoutMs<1||catchUpTimeoutMs>2147483647)throw Error('Invalid receiver catch-up timing bound');
 const effectiveMaxStreamLifetimeMs=maxStreamLifetimeMs===undefined?Math.max(quietCatchUpMs*2,600000):maxStreamLifetimeMs;
 if(!Number.isSafeInteger(effectiveMaxStreamLifetimeMs)||effectiveMaxStreamLifetimeMs<1)throw Error('Invalid receiver stream lifetime bound');
 const effectiveWakeGapMs=wakeGapMs===undefined?Math.max(15000,retryMs*5):wakeGapMs;
 if(!Number.isFinite(effectiveWakeGapMs)||effectiveWakeGapMs<1)throw Error('Invalid receiver wake gap bound');
 const controller=new AbortController(),known=new Set(),active=new Map(),errors=new Map(),reconcileAfter=new Map(),priorityReconcile=new Map();let stopped=false,mutations=Promise.resolve(),runPromise,recovered=false,round=0,scheduler,retryTimer,authFailureStreak=0;
 const isAuthFailure=err=>Boolean(err&&(err.status===401||err.status===403));
 const metrics={pages:0,events:0,dispatches:0,reconnects:0,maxActive:0,maxRecipients:0};let lastPageAt=null,lastTickAt=null,streamController=null,sleepWakeController=null,streamSince=null,streamAbortAt=null,catchUpWork=null,catchUpOwned=null,rotationObservation=null,pendingRefresh=false;
 const isRotationCode=code=>code==='QUIET_STREAM_CATCHUP'||code==='CAPABILITY_REFRESH'||code==='MAX_STREAM_LIFETIME'||code==='WAKE_RECOVERY';
 const publish=async()=>{const snapshot=Object.fromEntries(errors);delete snapshot.observation;try{const lease=getOwnership();await onObservation({version:1,owner:lease?.owner,generation:lease?.generation,observedAt:now(),lastPageAt,stopped,errors:snapshot});errors.delete('observation');return true;}catch(e){errors.set('observation',{at:now(),code:'OBSERVATION_PERSISTENCE_FAILURE',message:String(e.message).slice(0,250)});return false;}};
 const notifySkipped=(row,stage)=>{if(typeof onSkipped!=='function')return;try{Promise.resolve(onSkipped(row,{stage})).catch(()=>{});}catch{}};
 const check=()=>{if(stopped)throw fail('RECEIVER_STOPPED','Receiver stopped');};
 // A recipient whose dispatch keeps failing is retried after retryMs, then 2x, 4x ... up to holdMaxMs (default 30 s), not on every tick; a new event for it, or a success, clears the hold. Before this, one stuck row cost the installation one authenticated /content call per second.
 const holdMaxMs=Number(process.env.NLC_AGENTMAIL_RETRY_HOLD_MAX_MS)>=retryMs?Number(process.env.NLC_AGENTMAIL_RETRY_HOLD_MAX_MS):30000,retryHold=new Map();
 const holdBack=id=>{const n=(retryHold.get(id)?.n??-1)+1;retryHold.set(id,{n,until:now()+Math.min(holdMaxMs,retryMs*2**Math.min(n,20))});},held=id=>{const h=retryHold.get(id);return !!h&&h.until>now();};
 const sleep=wait||((ms,signal)=>new Promise((resolve,reject)=>{const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);resolve();};const abort=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(signal.reason);};const timer=setTimeout(done,ms);signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();}));
 // REPA-2026-12-13-32: listRows() wraps circularly around afterIdentity, so reconcileAfter must NEVER be reset on recover() (every 60s QUIET_STREAM_CATCHUP) or ingest(). Resetting it starved tail receipts behind old uncertain rows.
 function add(id,{preserveHolds=false}={}){if(!recipientValid(id,receiver))throw fail('INVALID_RECIPIENT','Invalid staged recipient');const wasKnown=known.has(id);if(!wasKnown&&known.size>=maxRecipients)throw fail('RECIPIENT_CAPACITY','Installation recipient bound exceeded');known.add(id);if(!preserveHolds||!wasKnown){retryHold.delete(id);unsettledHold.delete(id);}metrics.maxRecipients=Math.max(metrics.maxRecipients,known.size);}
 // Prioritize a specific unsettled row whose receipt has been signed locally so it settles immediately ahead of any old uncertain backlog.
 function prioritize(row,{front=false}={}){if(!row||!recipientValid(row.recipientId,receiver))return;const clean=envelope(row,receiver),id=clean.recipientId,idKey=key(clean);let q=priorityReconcile.get(id);if(!q){if(priorityReconcile.size>=maxRecipients)return;priorityReconcile.set(id,q=new Map());}if(!q.has(idKey)&&q.size>=512)return;if(front&&q.size){q.delete(idKey);priorityReconcile.set(id,new Map([[idKey,clean],...q]));}else q.set(idKey,clean);if(!known.has(id)&&known.size<maxRecipients)known.add(id);retryHold.delete(id);unsettledHold.delete(id);metrics.maxRecipients=Math.max(metrics.maxRecipients,known.size);}
 async function recover(){check();const rows=await listStaged({recipientsOnly:true,limit:maxRecipients+1});check();if(!Array.isArray(rows)||rows.length>maxRecipients)throw fail('RECIPIENT_CAPACITY','Durable recipient scan exceeds bound');for(const row of rows)add(typeof row==='string'?row:row.recipientId,{preserveHolds:true});}
 function ingest(page,signal){const checkPage=()=>{check();if(signal?.aborted)throw signal.reason;};const operation=mutations.then(async()=>{
  checkPage();const previous=await loadCursor();checkPage();
  if(!page||!Array.isArray(page.events)||page.events.length>maxPage||typeof page.cursor!=='string'||!page.cursor||page.cursor.length>512||Buffer.byteLength(JSON.stringify(page))>maxPageBytes)throw fail('INVALID_NOTIFICATION_PAGE','Notification page exceeds contract');
  if(validatePage(page,previous)!==true)throw fail('CURSOR_REFUSED','Server cursor/page validation refused');
  const events=page.events.map(row=>envelope(row,receiver));for(const row of events){const allowed=admit(row.recipientId,row,page,previous);if(allowed!==true)throw fail('RECIPIENT_ADMISSION_REFUSED','Authenticated notification admission required');}
  // Check bounded recipient bookkeeping before committing any page.
  const skipped=[];
  const kept=registeredOnly?events.filter(row=>{if(canDispatch(row.recipientId,row)===true)return true;skipped.push(row);return false;}):events;const ids=new Set([...known,...kept.map(r=>r.recipientId)]);if(ids.size>maxRecipients)throw fail('RECIPIENT_CAPACITY','Installation recipient bound exceeded');
  checkPage();await stage(registeredOnly?Object.defineProperty({...page,events:kept},'fullPage',{value:page}):page);checkPage(); // an already-started durable write retains its result on cancellation
  await saveCursor(page.cursor,{expected:previous});checkPage();
  for(const row of kept)add(row.recipientId);for(const row of skipped)notifySkipped(row,'ingest');metrics.pages++;metrics.events+=kept.length;lastPageAt=now();
  const unreadable=page.mailReconcile?.unreadable,hasUnreadable=Array.isArray(unreadable)?unreadable.length>0:Boolean(unreadable);
  const hadMailError=errors.has('mail'),hadStreamError=errors.has('stream');
  if(hasUnreadable)errors.set('mail',{at:now(),code:'MAIL_RECONCILIATION_UNREADABLE',message:'Authenticated mail reconciliation reported unreadable originals'});
  errors.delete('stream');
  // Avoid persisting receiverObservation on empty catch-up pages that advance nothing and change no errors.
  if(kept.length>0||page.cursor!==previous||hadStreamError||(hasUnreadable&&!hadMailError))await publish();
 });mutations=operation.catch(()=>{});return operation;}
 // An original whose reconcile stays 'uncertain' does not throw, so no failure hold ever engaged: each uncertain original cost one authenticated /content call per second. Hold that recipient's reconcile with a doubling gap (retryMs, 2x, 4x ...), capped at unsettledHoldMaxMs (default 30 s).
 const unsettledHoldMaxMs=Number(process.env.NLC_AGENTMAIL_UNCERTAIN_HOLD_MAX_MS)>=retryMs?Number(process.env.NLC_AGENTMAIL_UNCERTAIN_HOLD_MAX_MS):30000,unsettledHold=new Map();
 function drain(){check();const sweep=++round,touched=new Set(),reconciled=new Set();
  function schedule(){
   if(stopped||sweep!==round)return;
   for(const id of [...known]){
    if(active.size>=maxConcurrent)break;if(active.has(id)||touched.has(id)||held(id))continue;const hasPriority=Boolean(priorityReconcile.get(id)?.size);if(!hasPriority){if(errors.has(id))holdBack(id);else retryHold.delete(id);}touched.add(id);known.delete(id);known.add(id);
    // Native delivery admits busy recipients; active transport ownership stays serialized.
    const promise=(async()=>{
     let receiptError;
     if(separateUnsettled&&!reconciled.has(id)){
      const pq=priorityReconcile.get(id);
      const prioritized=pq&&pq.size?pq.values().next().value:null;
      if(prioritized){
       pq.delete(key(prioritized));if(!pq.size)priorityReconcile.delete(id);
       reconciled.add(id);
       const original=envelope(prioritized,receiver);
       if(original.recipientId!==id||canDispatch(id,original)!==true){if(original.recipientId===id&&isGone(id)&&settleGone){await settleGone(original);check();touched.delete(id);reconciled.delete(id);return;}if(registeredOnly){known.delete(id);reconcileAfter.delete(id);priorityReconcile.delete(id);touched.delete(id);if(original.recipientId===id)notifySkipped(original,'drain');return;}throw fail('RECIPIENT_ADMISSION_REFUSED','Recipient changed before reconciliation');}
       const lease=getOwnership();if(!lease||lease.owner!=='push'||!Number.isInteger(lease.generation))return;
       metrics.dispatches++;
       let outcome;
       try{outcome=await dispatch(original,{owner:lease.owner,generation:lease.generation,signal:controller.signal});}catch(e){receiptError=e;errors.set(id,{at:now(),code:e.code??'DISPATCH_FAILURE',message:String(e.message).slice(0,250)});holdBack(id);await publish();}check();
       if(!receiptError){if(outcome?.settled===true){errors.delete(id);retryHold.delete(id);}if(priorityReconcile.get(id)?.size){touched.delete(id);reconciled.delete(id);}}
      }else if(!((unsettledHold.get(id)?.until??0)>now())){
       reconciled.add(id);const originals=await listStaged({recipientId:id,limit:1,unsettledOnly:true,afterIdentity:reconcileAfter.get(id)});check();
       if(!Array.isArray(originals)||originals.length>1)throw fail('INVALID_STAGED_SCAN','Bounded receipt scan required');
       if(originals.length){const original=envelope(originals[0],receiver);if(original.recipientId!==id||canDispatch(id,original)!==true){if(original.recipientId===id&&isGone(id)&&settleGone){await settleGone(original);check();touched.delete(id);return;}if(registeredOnly){known.delete(id);reconcileAfter.delete(id);priorityReconcile.delete(id);touched.delete(id);if(original.recipientId===id)notifySkipped(original,'drain');return;}throw fail('RECIPIENT_ADMISSION_REFUSED','Recipient changed before reconciliation');}const lease=getOwnership();if(!lease||lease.owner!=='push'||!Number.isInteger(lease.generation))return;
        reconcileAfter.set(id,key(original));metrics.dispatches++;
        let outcome;
        try{outcome=await dispatch(original,{owner:lease.owner,generation:lease.generation,signal:controller.signal});}catch(e){receiptError=e;errors.set(id,{at:now(),code:e.code??'DISPATCH_FAILURE',message:String(e.message).slice(0,250)});await publish();}check();
        if(!receiptError){
         if(outcome?.settled===true){unsettledHold.delete(id);}
         else{const still=await listStaged({recipientId:id,limit:1,unsettledOnly:true});check();if(Array.isArray(still)&&still.length){const n=(unsettledHold.get(id)?.n??-1)+1;unsettledHold.set(id,{n,until:now()+Math.min(unsettledHoldMaxMs,retryMs*2**Math.min(n,20))});}else unsettledHold.delete(id);}
        }
       }
      }
     }
     const query={recipientId:id,limit:1,...(separateUnsettled?{includeUnsettled:false}:{})};const rows=await listStaged(query);check();if(!Array.isArray(rows)||rows.length>1)throw fail('INVALID_STAGED_SCAN','Bounded recipient scan required');
     if(!rows.length){const originals=separateUnsettled?await listStaged({recipientId:id,limit:1,unsettledOnly:true}):[];check();if(!Array.isArray(originals)||originals.length>1)throw fail('INVALID_STAGED_SCAN','Bounded receipt scan required');if(!originals.length){known.delete(id);reconcileAfter.delete(id);priorityReconcile.delete(id);if(!receiptError){errors.delete(id);await publish();}}return;}
     const row=envelope(rows[0],receiver);if(row.recipientId!==id||canDispatch(id,row)!==true){if(row.recipientId===id&&isGone(id)&&settleGone){await settleGone(row);check();touched.delete(id);errors.delete(id);await publish();return;}if(registeredOnly){known.delete(id);reconcileAfter.delete(id);touched.delete(id);if(row.recipientId===id)notifySkipped(row,'drain');return;}throw fail('RECIPIENT_ADMISSION_REFUSED','Recipient changed before dispatch');}const lease=getOwnership();if(!lease||lease.owner!=='push'||!Number.isInteger(lease.generation))return;metrics.dispatches++;await dispatch(row,{owner:lease.owner,generation:lease.generation,signal:controller.signal});check();const next=await listStaged(query);check();if(next?.length&&key(next[0])===key(row))throw fail('DELIVERY_PROGRESS_HELD','Dispatch has not durably settled the staged row');touched.delete(id);if(!receiptError)errors.delete(id);await publish();
    })().catch(async e=>{errors.set(id,{at:now(),code:e.code??'DISPATCH_FAILURE',message:String(e.message).slice(0,250)});await publish();}).finally(()=>{active.delete(id);scheduler?.();});
    active.set(id,promise);metrics.maxActive=Math.max(metrics.maxActive,active.size);
   }
  }
  scheduler=schedule;schedule();return Promise.allSettled([...active.values()]);
 }
 async function catchUpCycle(signal){let mailReadable=true,completeMailEvidence=true;const checkCycle=()=>{check();if(signal.aborted)throw signal.reason;};
  for(let pages=0;pages<1024;pages++){checkCycle();const cursor=await loadCursor();checkCycle();const page=await catchUp({cursor,signal,limit:maxPage});checkCycle();if(!page)throw fail('INVALID_CATCHUP','Catch-up page required');const unreadable=page.mailReconcile?.unreadable;if(Array.isArray(unreadable)?unreadable.length>0:Boolean(unreadable))mailReadable=false;if(!page.mailReconcile||typeof page.mailReconcile.hasMore!=='boolean')completeMailEvidence=false;await ingest(page,signal);checkCycle();void drain();if(!page.hasMore){if(completeMailEvidence&&mailReadable&&page.mailReconcile.hasMore===false&&errors.has('mail')){errors.delete('mail');await publish();}return;}if(page.cursor===cursor)throw fail('CURSOR_STALLED','Catch-up cursor did not advance');}
  throw fail('CATCHUP_CAPACITY','Catch-up cycle page bound exceeded');
 }
 function catchUpAll(internal=false){
  check();if(catchUpWork)return catchUpWork;if(streamController||runPromise&&!internal)throw fail('STREAM_OWNED','Catch-up waits for stream rotation');
  const deadline=new AbortController(),signal=AbortSignal.any([controller.signal,deadline.signal]);let timer,abort;
  const timeout=new Promise((_,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});timer=setTimeout(()=>deadline.abort(fail('CATCHUP_TIMEOUT','Authenticated catch-up deadline exceeded')),catchUpTimeoutMs);});
  let drained=false,reported=false;const release=()=>{if(drained&&reported){catchUpWork=null;catchUpOwned=null;}};
  catchUpOwned=catchUpCycle(signal);const completed=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);drained=true;release();};catchUpOwned.then(completed,completed);
  catchUpWork=Promise.race([catchUpOwned,timeout]).catch(async e=>{if(!stopped){errors.set('stream',{at:now(),code:e.code??'CATCHUP_FAILURE',message:String(e.message).slice(0,250)});await publish();}throw e;}).finally(()=>{reported=true;release();});return catchUpWork;
 }
 function wake({skipOnWakeRefresh=false}={}){
  if(stopped)return false;
  lastTickAt=now();
  if(typeof resetTransport==='function'){try{resetTransport();}catch{}}
  if(!skipOnWakeRefresh&&typeof onWakeRefresh==='function'){try{Promise.resolve(onWakeRefresh()).catch(()=>{});}catch{}}
  if(sleepWakeController&&!sleepWakeController.signal.aborted){
   sleepWakeController.abort(fail('WAKE_RECOVERY','Wake recovery requested'));
  }
  if(streamController&&!streamController.signal.aborted){
   streamAbortAt=performance.now();
   streamController.abort(fail('WAKE_RECOVERY','Wake recovery stream rotation required'));
   return true;
  }
  pendingRefresh=true;
  return false;
 }
 function tick(){
  if(stopped)return;
  const at=now();
  const jumped=lastTickAt!==null&&(at<lastTickAt||at-lastTickAt>=effectiveWakeGapMs);
  lastTickAt=at;
  if(jumped){
   wake();
   if(known.size&&active.size<maxConcurrent)void drain();
   return;
  }
  if(known.size&&active.size<maxConcurrent)void drain();
  if(!streamController)return;
  const reference=Math.max(streamSince,lastPageAt??streamSince);
  if(!streamController.signal.aborted){
   if(at-streamSince>=effectiveMaxStreamLifetimeMs){
    streamAbortAt=performance.now();
    streamController.abort(fail('MAX_STREAM_LIFETIME','Maximum stream lifetime reached; authenticated catch-up required'));
   }else if(at<reference||at-reference>=quietCatchUpMs){
    streamAbortAt=performance.now();
    streamController.abort(fail('QUIET_STREAM_CATCHUP','Quiet stream authenticated catch-up required'));
   }
  }
  if(streamAbortAt!==null&&performance.now()-streamAbortAt>=catchUpTimeoutMs&&!errors.has('stream')){errors.set('stream',{at:now(),code:'STREAM_DRAIN_INCOMPLETE',message:'Cancelled stream work remains; catch-up held'});rotationObservation=publish().finally(()=>{rotationObservation=null;});}
 }
 function refresh(){if(stopped)return false;if(streamController&&!streamController.signal.aborted){streamAbortAt=performance.now();streamController.abort(fail('CAPABILITY_REFRESH','Authenticated capability refresh required'));return true;}pendingRefresh=true;return false;}
 function start(){
  if(runPromise)return runPromise;
  check();
  lastTickAt=now();
  retryTimer=setInterval(tick,retryMs);
  runPromise=(async()=>{
   while(!stopped){
    let rotated=false,loopError=null;
    try{
     if(!recovered){await recover();recovered=true;}
     pendingRefresh=false;
     await catchUpAll(true);
     if(pendingRefresh&&!stopped){pendingRefresh=false;await catchUpAll(true);}
     streamController=new AbortController();
     streamSince=now();
     streamAbortAt=null;
     const cursor=await loadCursor();
     check();
     const signal=AbortSignal.any([controller.signal,streamController.signal]);
     let onAbortRace=null;
     const abortPromise=new Promise((_,reject)=>{
      onAbortRace=()=>reject(signal.reason);
      if(signal.aborted)onAbortRace();
      else signal.addEventListener('abort',onAbortRace,{once:true});
     });
     abortPromise.catch(()=>{});
     let iter=null;
     try{
      const sourcePromise=Promise.resolve().then(()=>stream({cursor,signal}));
      sourcePromise.catch(()=>{});
      const source=await Promise.race([sourcePromise,abortPromise]);
      check();
      if(!source?.[Symbol.asyncIterator])throw fail('INVALID_STREAM','Async installation stream required');
      iter=source[Symbol.asyncIterator]();
      while(true){
       check();
       if(signal.aborted)throw signal.reason;
       const nextPromise=iter.next();
       nextPromise.catch(()=>{});
       const step=await Promise.race([nextPromise,abortPromise]);
       check();
       if(signal.aborted)throw signal.reason;
       if(step.done)break;
       authFailureStreak=0;
       await ingest(step.value,signal);
       void drain();
      }
     }catch(err){
      if(iter&&typeof iter.return==='function'){
       try{Promise.resolve(iter.return()).catch(()=>{});}catch{}
      }
      throw err;
     }finally{
      if(onAbortRace)signal.removeEventListener('abort',onAbortRace);
     }
     authFailureStreak=0;
     rotated=isRotationCode(streamController.signal.reason?.code);
     if(!stopped)metrics.reconnects++;
    }catch(e){
     if(stopped)break;
     loopError=e;
     recovered=false;
     const isStreamRotation=e===streamController?.signal.reason&&isRotationCode(e?.code);
     streamController=null;streamSince=null;streamAbortAt=null;
     if(isStreamRotation){rotated=true;authFailureStreak=0;}
     else{errors.set('stream',{at:now(),code:e.code??'STREAM_FAILURE',message:String(e.message).slice(0,250)});metrics.reconnects++;await publish();}
    }finally{
     if(rotated)recovered=false;
     streamController=null;streamSince=null;streamAbortAt=null;
    }
    if(!stopped&&!rotated){
     if(pendingRefresh){
      authFailureStreak=0;
     }else{
      let delayMs=retryMs;
      if(isAuthFailure(loopError)){authFailureStreak++;delayMs=Math.min(effectiveMaxAuthRetryMs,retryMs*2**Math.min(authFailureStreak-1,20));}
      else{authFailureStreak=0;}
      sleepWakeController=new AbortController();
      const sleepSignal=AbortSignal.any([controller.signal,sleepWakeController.signal]);
      try{await sleep(delayMs,sleepSignal);}
      catch(e){if(!stopped&&!(sleepWakeController.signal.aborted&&e===sleepWakeController.signal.reason))throw e;}
      finally{sleepWakeController=null;}
     }
    }
   }
  })();
  return runPromise;
 }
 async function stop(){let observation;if(!stopped){stopped=true;clearInterval(retryTimer);controller.abort(fail('RECEIVER_STOPPED','Receiver stopped'));round++;scheduler=null;observation=publish();}
  const pending=[mutations,...active.values()];if(catchUpOwned)pending.push(catchUpOwned);if(catchUpWork)pending.push(catchUpWork);if(rotationObservation)pending.push(rotationObservation);if(observation)pending.push(observation);if(runPromise)pending.push(runPromise);let timer;try{await Promise.race([Promise.allSettled(pending),new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('STOP_DRAIN_INCOMPLETE','Owned receiver work remains; ownership handoff held')),stopMs);})]);}finally{clearTimeout(timer);}}
 return {start,ingest:page=>{if(runPromise||catchUpOwned)throw fail('STREAM_OWNED','External ingestion waits for authenticated cycle');return ingest(page);},catchUp:()=>catchUpAll(),recover,drain,prioritize,refresh,wake,stop,stats:()=>({...metrics,active:active.size,recipients:known.size,errors:Object.fromEntries(errors)})};
}
module.exports={createReceiver,envelope,identityKey:key};
