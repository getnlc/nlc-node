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
 maxRecipients=256,maxConcurrent=4,maxPage=128,maxPageBytes=256*1024,retryMs=1000,stopMs=5000,quietCatchUpMs=60000,catchUpTimeoutMs=30000,wait,separateUnsettled=false,registeredOnly=false,onObservation=async()=>{},now=Date.now}={}){
 if(!['desktop','node'].includes(receiver))throw Error('Choose the maintained desktop or node receiver.');
 for(const [name,fn] of Object.entries({stream,catchUp,stage,loadCursor,saveCursor,admit,dispatch,listStaged,getOwnership}))if(typeof fn!=='function')throw Error('Receiver requires '+name);
 if(!Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>16||!Number.isInteger(maxRecipients)||maxRecipients<1||maxRecipients>4096||!Number.isInteger(maxPage)||maxPage<1||maxPage>1024)throw Error('Invalid receiver resource bound');
 if(!Number.isFinite(retryMs)||retryMs<1||!Number.isFinite(stopMs)||stopMs<1||!Number.isInteger(maxPageBytes)||maxPageBytes<1)throw Error('Invalid receiver timing/body bound');
 if(!Number.isSafeInteger(quietCatchUpMs)||quietCatchUpMs<1||!Number.isSafeInteger(catchUpTimeoutMs)||catchUpTimeoutMs<1||catchUpTimeoutMs>2147483647)throw Error('Invalid receiver catch-up timing bound');
 const controller=new AbortController(),known=new Set(),active=new Map(),errors=new Map(),reconcileAfter=new Map();let stopped=false,mutations=Promise.resolve(),runPromise,recovered=false,round=0,scheduler,retryTimer;
 const metrics={pages:0,events:0,dispatches:0,reconnects:0,maxActive:0,maxRecipients:0};let lastPageAt=null,streamController=null,streamSince=null,streamAbortAt=null,catchUpWork=null,catchUpOwned=null,rotationObservation=null;
 const publish=async()=>{const snapshot=Object.fromEntries(errors);delete snapshot.observation;try{const lease=getOwnership();await onObservation({version:1,owner:lease?.owner,generation:lease?.generation,observedAt:now(),lastPageAt,stopped,errors:snapshot});errors.delete('observation');return true;}catch(e){errors.set('observation',{at:now(),code:'OBSERVATION_PERSISTENCE_FAILURE',message:String(e.message).slice(0,250)});return false;}};
 const check=()=>{if(stopped)throw fail('RECEIVER_STOPPED','Receiver stopped');};
 // A recipient whose dispatch keeps failing is retried after retryMs, then 2x, 4x ... up to holdMaxMs (default 30 s), not on every tick; a new event for it, or a success, clears the hold. Before this, one stuck row cost the installation one authenticated /content call per second.
 const holdMaxMs=Number(process.env.NLC_AGENTMAIL_RETRY_HOLD_MAX_MS)>=retryMs?Number(process.env.NLC_AGENTMAIL_RETRY_HOLD_MAX_MS):30000,retryHold=new Map();
 const holdBack=id=>{const n=(retryHold.get(id)?.n??-1)+1;retryHold.set(id,{n,until:now()+Math.min(holdMaxMs,retryMs*2**Math.min(n,20))});},held=id=>{const h=retryHold.get(id);return !!h&&h.until>now();};
 const sleep=wait||((ms,signal)=>new Promise((resolve,reject)=>{const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);resolve();};const abort=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(signal.reason);};const timer=setTimeout(done,ms);signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();}));
 function add(id){if(!recipientValid(id,receiver))throw fail('INVALID_RECIPIENT','Invalid staged recipient');if(!known.has(id)&&known.size>=maxRecipients)throw fail('RECIPIENT_CAPACITY','Installation recipient bound exceeded');known.add(id);retryHold.delete(id);
  // A new event for this recipient starts its unsettled originals again from the first: the cursor only moves forward through them, so without this reset a row passed once is never looked at again (TM1, 29 Nov 2026: 79 delivered posts stayed uncertain for hours).
  reconcileAfter.delete(id);unsettledHold.delete(id);metrics.maxRecipients=Math.max(metrics.maxRecipients,known.size);}
 async function recover(){check();const rows=await listStaged({recipientsOnly:true,limit:maxRecipients+1});check();if(!Array.isArray(rows)||rows.length>maxRecipients)throw fail('RECIPIENT_CAPACITY','Durable recipient scan exceeds bound');for(const row of rows)add(typeof row==='string'?row:row.recipientId);}
 function ingest(page,signal){const checkPage=()=>{check();if(signal?.aborted)throw signal.reason;};const operation=mutations.then(async()=>{
  checkPage();const previous=await loadCursor();checkPage();
  if(!page||!Array.isArray(page.events)||page.events.length>maxPage||typeof page.cursor!=='string'||!page.cursor||page.cursor.length>512||Buffer.byteLength(JSON.stringify(page))>maxPageBytes)throw fail('INVALID_NOTIFICATION_PAGE','Notification page exceeds contract');
  if(validatePage(page,previous)!==true)throw fail('CURSOR_REFUSED','Server cursor/page validation refused');
  const events=page.events.map(row=>envelope(row,receiver));for(const row of events){const allowed=admit(row.recipientId,row,page,previous);if(allowed!==true)throw fail('RECIPIENT_ADMISSION_REFUSED','Authenticated notification admission required');}
  // Check bounded recipient bookkeeping before committing any page.
  const kept=registeredOnly?events.filter(row=>canDispatch(row.recipientId,row)===true):events;const ids=new Set([...known,...kept.map(r=>r.recipientId)]);if(ids.size>maxRecipients)throw fail('RECIPIENT_CAPACITY','Installation recipient bound exceeded');
  checkPage();await stage(registeredOnly?Object.defineProperty({...page,events:kept},'fullPage',{value:page}):page);checkPage(); // an already-started durable write retains its result on cancellation
  await saveCursor(page.cursor,{expected:previous});checkPage();
  for(const row of kept)add(row.recipientId);metrics.pages++;metrics.events+=kept.length;lastPageAt=now();const unreadable=page.mailReconcile?.unreadable;if(Array.isArray(unreadable)?unreadable.length>0:Boolean(unreadable))errors.set('mail',{at:now(),code:'MAIL_RECONCILIATION_UNREADABLE',message:'Authenticated mail reconciliation reported unreadable originals'});errors.delete('stream');await publish();
 });mutations=operation.catch(()=>{});return operation;}
 // An original whose reconcile stays 'uncertain' does not throw, so no failure hold ever engaged: each uncertain original cost one authenticated /content call per second. Hold that recipient's reconcile with a doubling gap (retryMs, 2x, 4x ...), capped at unsettledHoldMaxMs (default 30 s).
 const unsettledHoldMaxMs=Number(process.env.NLC_AGENTMAIL_UNCERTAIN_HOLD_MAX_MS)>=retryMs?Number(process.env.NLC_AGENTMAIL_UNCERTAIN_HOLD_MAX_MS):30000,unsettledHold=new Map();
 function drain(){check();const sweep=++round,touched=new Set(),reconciled=new Set();
  function schedule(){
   if(stopped||sweep!==round)return;
   for(const id of [...known]){
    if(active.size>=maxConcurrent)break;if(active.has(id)||touched.has(id)||held(id))continue;if(errors.has(id))holdBack(id);else retryHold.delete(id);touched.add(id);known.delete(id);known.add(id);
    // Native delivery admits busy recipients; active transport ownership stays serialized.
    const promise=(async()=>{
     let receiptError;
     if(separateUnsettled&&!reconciled.has(id)&&!((unsettledHold.get(id)?.until??0)>now())){
      reconciled.add(id);const originals=await listStaged({recipientId:id,limit:1,unsettledOnly:true,afterIdentity:reconcileAfter.get(id)});check();
      if(!Array.isArray(originals)||originals.length>1)throw fail('INVALID_STAGED_SCAN','Bounded receipt scan required');
      if(originals.length){const original=envelope(originals[0],receiver);if(original.recipientId!==id||canDispatch(id,original)!==true){if(original.recipientId===id&&isGone(id)&&settleGone){await settleGone(original);check();touched.delete(id);return;}if(registeredOnly){known.delete(id);reconcileAfter.delete(id);touched.delete(id);return;}throw fail('RECIPIENT_ADMISSION_REFUSED','Recipient changed before reconciliation');}const lease=getOwnership();if(!lease||lease.owner!=='push'||!Number.isInteger(lease.generation))return;
       reconcileAfter.set(id,key(original));metrics.dispatches++;
       try{await dispatch(original,{owner:lease.owner,generation:lease.generation,signal:controller.signal});}catch(e){receiptError=e;errors.set(id,{at:now(),code:e.code??'DISPATCH_FAILURE',message:String(e.message).slice(0,250)});await publish();}check();
       if(!receiptError){const still=await listStaged({recipientId:id,limit:1,unsettledOnly:true});check();if(Array.isArray(still)&&still.length){const n=(unsettledHold.get(id)?.n??-1)+1;unsettledHold.set(id,{n,until:now()+Math.min(unsettledHoldMaxMs,retryMs*2**Math.min(n,20))});}else unsettledHold.delete(id);}
      }
     }
     const query={recipientId:id,limit:1,...(separateUnsettled?{includeUnsettled:false}:{})};const rows=await listStaged(query);check();if(!Array.isArray(rows)||rows.length>1)throw fail('INVALID_STAGED_SCAN','Bounded recipient scan required');
     if(!rows.length){const originals=separateUnsettled?await listStaged({recipientId:id,limit:1,unsettledOnly:true}):[];check();if(!Array.isArray(originals)||originals.length>1)throw fail('INVALID_STAGED_SCAN','Bounded receipt scan required');if(!originals.length){known.delete(id);reconcileAfter.delete(id);if(!receiptError){errors.delete(id);await publish();}}return;}
     const row=envelope(rows[0],receiver);if(row.recipientId!==id||canDispatch(id,row)!==true){if(row.recipientId===id&&isGone(id)&&settleGone){await settleGone(row);check();touched.delete(id);errors.delete(id);await publish();return;}if(registeredOnly){known.delete(id);reconcileAfter.delete(id);touched.delete(id);return;}throw fail('RECIPIENT_ADMISSION_REFUSED','Recipient changed before dispatch');}const lease=getOwnership();if(!lease||lease.owner!=='push'||!Number.isInteger(lease.generation))return;metrics.dispatches++;await dispatch(row,{owner:lease.owner,generation:lease.generation,signal:controller.signal});check();const next=await listStaged(query);check();if(next?.length&&key(next[0])===key(row))throw fail('DELIVERY_PROGRESS_HELD','Dispatch has not durably settled the staged row');touched.delete(id);if(!receiptError)errors.delete(id);await publish();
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
 function tick(){if(stopped)return;if(known.size&&active.size<maxConcurrent)void drain();if(!streamController)return;
  const at=now(),reference=Math.max(streamSince,lastPageAt??streamSince);
  if(!streamController.signal.aborted&&(at<reference||at-reference>=quietCatchUpMs)){streamAbortAt=performance.now();streamController.abort(fail('QUIET_STREAM_CATCHUP','Quiet stream authenticated catch-up required'));}
  if(streamAbortAt!==null&&performance.now()-streamAbortAt>=catchUpTimeoutMs&&!errors.has('stream')){errors.set('stream',{at:now(),code:'STREAM_DRAIN_INCOMPLETE',message:'Cancelled stream work remains; catch-up held'});rotationObservation=publish().finally(()=>{rotationObservation=null;});}
 }
 function start(){if(runPromise)return runPromise;check();retryTimer=setInterval(tick,retryMs);runPromise=(async()=>{while(!stopped){let rotated=false;try{if(!recovered){await recover();recovered=true;}await catchUpAll(true);streamController=new AbortController();streamSince=now();streamAbortAt=null;const cursor=await loadCursor();check();const signal=AbortSignal.any([controller.signal,streamController.signal]);const source=await stream({cursor,signal});check();if(!source?.[Symbol.asyncIterator])throw fail('INVALID_STREAM','Async installation stream required');for await(const page of source){check();if(signal.aborted)throw signal.reason;await ingest(page,signal);void drain();}rotated=streamController.signal.reason?.code==='QUIET_STREAM_CATCHUP';if(!stopped)metrics.reconnects++;}catch(e){if(stopped)break;recovered=false;if(e===streamController?.signal.reason&&e?.code==='QUIET_STREAM_CATCHUP')rotated=true;else{errors.set('stream',{at:now(),code:e.code??'STREAM_FAILURE',message:String(e.message).slice(0,250)});metrics.reconnects++;await publish();}}finally{if(rotated)recovered=false;streamController=null;streamSince=null;streamAbortAt=null;}if(!stopped&&!rotated)try{await sleep(retryMs,controller.signal);}catch(e){if(!stopped)throw e;}}})();return runPromise;}
 async function stop(){let observation;if(!stopped){stopped=true;clearInterval(retryTimer);controller.abort(fail('RECEIVER_STOPPED','Receiver stopped'));round++;scheduler=null;observation=publish();}
  const pending=[mutations,...active.values()];if(catchUpOwned)pending.push(catchUpOwned);if(catchUpWork)pending.push(catchUpWork);if(rotationObservation)pending.push(rotationObservation);if(observation)pending.push(observation);if(runPromise)pending.push(runPromise);let timer;try{await Promise.race([Promise.allSettled(pending),new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('STOP_DRAIN_INCOMPLETE','Owned receiver work remains; ownership handoff held')),stopMs);})]);}finally{clearTimeout(timer);}}
 return {start,ingest:page=>{if(runPromise||catchUpOwned)throw fail('STREAM_OWNED','External ingestion waits for authenticated cycle');return ingest(page);},catchUp:()=>catchUpAll(),recover,drain,stop,stats:()=>({...metrics,active:active.size,recipients:known.size,errors:Object.fromEntries(errors)})};
}
function createNativeAdmission({resolveRecipient,loadState,saveState,fetchRow,acknowledge,getOwnership,transport,pumpModule,isBusy=()=>false,now=Date.now}={}){
 // Production uses the SAME installed adapters and state as polling. Tests can
 // inject actual copied modules plus transport boundaries without a model wake.
 if(!transport)throw fail('NATIVE_ADMISSION_REFUSED','Native admission needs the transport its host supplies');pumpModule??=require('./agent-mail-desktop-pump.cjs');
 for(const [name,fn]of Object.entries({resolveRecipient,loadState,saveState,fetchRow,acknowledge,getOwnership}))if(typeof fn!=='function')throw Error('Admission requires '+name);
 const locks=new Map();let stopped=false;const controller=new AbortController();
 function binding(id){const config=resolveRecipient(id);if(!config||config.enabled!==true||config.taskId!==id||config.agentId!==id||config.runtime&&config.runtime!=='codex'||typeof config.pipe!=='string'||!config.pipe||typeof config.plugin!=='string'||!config.plugin)throw fail('NATIVE_ADMISSION_REFUSED','Current native task/agent binding required');return config;}
 const admit=id=>{try{binding(id);return true;}catch{return false;}};
 async function dispatchAttempt(event,{owner,generation,signal}={},submission){
  envelope(event);if(event.mode==='memo')throw fail('MEMO_NATIVE_REFUSED','Memo belongs to natural-turn surface');if(event.expiresAt&&Date.parse(event.expiresAt)<=now())throw fail('NATIVE_EVENT_EXPIRED','Expired notification held by expiry owner');const id=event.recipientId;if(locks.has(id))throw fail('RECIPIENT_DISPATCH_INFLIGHT','Recipient already has an owned native dispatch');
  const check=()=>{if(stopped||signal?.aborted)throw fail('NATIVE_ADMISSION_STOPPED','Native admission stopped');const lease=getOwnership();if(!lease||lease.owner!==owner||lease.generation!==generation)throw fail('DELIVERY_OWNER_CHANGED','Native admission owner changed');binding(id);};
  const work=(async()=>{check();const config=binding(id);const row=await fetchRow(event,{config,signal});check();if(!row||row.agentId!==id||row.filename!==event.filename||row.digest!==event.digest||row.marker!==pumpModule.markerFor(id,row.filename,row.digest))throw fail('NATIVE_ROW_MISMATCH','Authenticated pending row differs from notification');
   // A streamed single-row fetch must not rewrite the fallback poller's cursor.
   const pollCursor=loadState(id)?.pendingAfter;
   const pump=pumpModule.createPump({owner:id,assertActive:check,load:()=>loadState(id),save:state=>saveState(id,{...state,pendingAfter:pollCursor}),pending:async()=>({messages:[row],nextCursor:null}),now,
    send:(prompt,observation)=>{check();if(event.expiresAt&&Date.parse(event.expiresAt)<=now())throw Object.assign(fail('NATIVE_EVENT_EXPIRED','Notification expired before submission'),{notSubmitted:true});submission.started=true;return transport.appCall({...config,callId:observation.callId},'send_message_to_thread',{threadId:id,prompt},{signal:signal?AbortSignal.any([controller.signal,signal]):controller.signal});},
    reconcile:(marker,at,actual)=>{check();return transport.reconcileTranscript(config,marker,at,undefined,actual);},
    acknowledge:actual=>{check();return acknowledge(actual,{config,signal});}});
   await pump.tick();check();const attempt=loadState(id)?.messages?.[row.filename+':'+row.digest];if(!attempt?.delivered)throw fail('NATIVE_OUTCOME_UNCERTAIN','Original native attempt held awaiting exact receipt');return {status:'received',identity:key(event),attempt,receipt:attempt.receipt};
  })();locks.set(id,work);try{return await work;}finally{locks.delete(id);}
 }
 async function dispatch(event,lease){
  const submission={started:false};
  try{return await dispatchAttempt(event,lease,submission);}
  catch(error){
   delete error.notSubmitted;
   // Only an absent durable attempt AND no transport invocation establish
   // non-submission. Existing/new reservations and unreadable storage stay
   // uncertain, even when the immediate failure is an admission refusal.
   if(!submission.started&&error.code!=='RECIPIENT_DISPATCH_INFLIGHT'){
    try{const state=loadState(event.recipientId);const attempt=state?.messages?.[event.filename+':'+event.digest];if(!attempt&&state&&typeof state==='object')error.notSubmitted=true;}catch{}
   }
   throw error;
  }
 }
 return {admit,dispatch,isBusy,async stop(){stopped=true;controller.abort(fail('NATIVE_ADMISSION_STOPPED','Native admission stopped'));await Promise.allSettled([...locks.values()]);}};
}
module.exports={createReceiver,createNativeAdmission,envelope,identityKey:key};
