'use strict';
// Contained integration seam. Persistence and existing native delivery are injected.
const TERMINAL_STATUSES=new Set(['accepted','expired','undeliverable']);
// 24h Central mail expiry + 5m clock-skew grace for uncertain rows that carry no explicit expiresAt.
const DEFAULT_UNCERTAIN_TTL_MS=24*60*60*1000+5*60*1000;
const DEFAULT_OBSERVATION_HEARTBEAT_MS=5*60*1000;
function semanticObservation(obs){
 if(!obs||typeof obs!=='object')return null;
 const errs={};
 for(const k of Object.keys(obs.errors||{}).sort()){
  const e=obs.errors[k];
  errs[k]=e&&typeof e==='object'?{code:e.code??null,message:e.message??null}:e;
 }
 return JSON.stringify({version:obs.version??null,owner:obs.owner??null,generation:obs.generation??null,stopped:Boolean(obs.stopped),errors:errs});
}
function filenameStampMs(filename){
 const m=/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)_/.exec(String(filename||''));
 return m?Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6]):NaN;
}
function createOwner({load,loadMetadata,getEntry,save,saveEntry,saveMetadata,deliver,reconcile,stageMemo,admit,canDispatch=admit,now=Date.now,jobWakeGapMs=5000,uncertainTtlMs=DEFAULT_UNCERTAIN_TTL_MS,observationHeartbeatMs=DEFAULT_OBSERVATION_HEARTBEAT_MS,sleep=ms=>new Promise(r=>setTimeout(r,ms))}) {
  let mutations=Promise.resolve(),active=true;
  const check=()=>{if(!active)throw Error('Stopped delivery owner');};
  const mutate=fn=>{const result=mutations.then(()=>{check();return fn();});mutations=result.catch(()=>{});return result;};
  const key=r=>JSON.stringify([r.recipientId,r.filename,r.digest]);
  const leaseState=()=>typeof loadMetadata==='function'?loadMetadata():load();
  const readEntry=(id,state)=>typeof getEntry==='function'?getEntry(id):state.rows[id];
  const isUncertainExpired=entry=>{
    if(entry?.row?.expiresAt&&Date.parse(entry.row.expiresAt)<=now())return true;
    if(!entry?.row?.expiresAt&&Number.isFinite(uncertainTtlMs)&&uncertainTtlMs>0){
      const since=Number.isFinite(entry?.attemptedAt)?entry.attemptedAt:(Number.isFinite(entry?.firstSeenAt)?entry.firstSeenAt:(Number.isFinite(entry?.updatedAt)?entry.updatedAt:filenameStampMs(entry?.row?.filename)));
      if(Number.isFinite(since)&&now()-since>uncertainTtlMs)return true;
    }
    return false;
  };
  async function validate(r,page,previous){
    if(!r||typeof r.recipientId!=='string'||typeof r.filename!=='string'||! /^[a-f0-9]{64}$/.test(r.digest)||!['agentmail','memo'].includes(r.mode??'agentmail'))throw Error('Invalid delivery envelope');
    if(!await admit(r.recipientId,r,page,previous))throw Error('Recipient admission refused');
    if(r.expiresAt!==undefined&&r.expiresAt!==null&&!Number.isFinite(Date.parse(r.expiresAt)))throw Error('Invalid expiry');
  }
  async function stage(page){
    return mutate(async()=>{
      const state=load(); if(!page||!Array.isArray(page.events)||typeof page.cursor!=='string')throw Error('Invalid stream page');
      // an empty page that moves nothing needs no clone, diff or fsync of the whole delivery state.
      if(page.events.length===0&&page.cursor===(state.cursor??null))return;
      for(const row of page.events)await validate(row,page,state.cursor??null);
      check();
      const next=structuredClone(state);next.rows??={};
      const seenAt=now();
      for(const row of page.events){const id=key(row);const existing=next.rows[id];if(!existing)next.rows[id]={row:{...row,mode:row.mode??'agentmail'},status:'staged',firstSeenAt:seenAt};else if(existing.status==='accepted')next.rows[id]={...existing,row:{...existing.row,...row,mode:row.mode??existing.row.mode??'agentmail'},status:'uncertain',reackOnly:true};}
      // One durable transaction: notifications first, cursor only with their state.
      next.cursor=page.cursor;await save(next);
    });
  }
  async function handoff(expectedOwner,newOwner,generation){
    return mutate(async()=>{const state=load();if(state.owner!==expectedOwner||!['poll','push'].includes(newOwner)||generation!==state.generation+1)throw Error('Invalid handoff checkpoint');
      if(Object.values(state.rows??{}).some(r=>['submitting','uncertain'].includes(r.status)&&!isUncertainExpired(r)))throw Error('Unsettled delivery prevents handoff');
      await save({...state,owner:newOwner,generation});
    });
  }
  const recipientLocks=new Set();
  // after a usage-limit reset every held system job wake of one recipient used to be submitted in the same second. They now go at least jobWakeGapMs apart.
  const lastWake=new Map(),isWake=r=>/^decision-[a-f0-9]{64}\.json$/.test(String(r&&r.filename||''));
  async function drain(recipientId,owner,generation,requestedRow,signal){
    if(recipientLocks.has(recipientId))return;recipientLocks.add(recipientId);
    try{
      const requestedId=requestedRow&&key(requestedRow);
      for(const [id,entry] of requestedRow?[[requestedId,readEntry(requestedId,typeof getEntry==='function'?undefined:load())]]:Object.entries(load().rows??{})){
        if(!entry)continue;
        if(entry.row.recipientId!==recipientId||requestedRow&&key(requestedRow)!==id)continue;
        if(['uncertain','submitting'].includes(entry.status)){
          if(!entry.reackOnly&&isUncertainExpired(entry)){check();await update(id,'expired',{reason:'MAIL_EXPIRED_UNCERTAIN'});if(requestedRow)return {settled:true};continue;}
          if((entry.row.mode==='memo'&&!entry.reackOnly)||typeof reconcile!=='function')continue;
          const current=leaseState();if(current.owner!==owner||current.generation!==generation)throw Error('Delivery owner changed');
          check();const receipt=await reconcile(entry.row);check();
          let settled=false;
          if(receipt?.status==='received'){await update(id,'accepted');settled=true;}
          else if(receipt?.status==='expired'&&!entry.reackOnly){await update(id,'expired',{reason:receipt.reason||'MAIL_EXPIRED_UNCERTAIN'});settled=true;}
          else if(receipt?.status==='uncertain'&&receipt.reason&&entry.reason!==receipt.reason)await update(id,entry.status,{reason:receipt.reason});
          // The history was read and positively lacks the mail: it was never injected. Back to the queue once, never twice (never re-stage reackOnly rows).
          else if(receipt?.status==='absent'&&entry.requeued!==true&&!entry.reackOnly){await update(id,'staged',{requeued:true});settled=true;}
          if(requestedRow)return {settled};
          continue;
        }
        if(entry.status!=='staged')continue;
        check();if(!await canDispatch(entry.row.recipientId,entry.row)){check();if(requestedRow)return;continue;}check();
        if(entry.row.expiresAt&&Date.parse(entry.row.expiresAt)<=now()){await update(id,'expired');continue;}
        if(jobWakeGapMs>0&&isWake(entry.row)){const wait=(lastWake.get(recipientId)||0)+jobWakeGapMs-now();if(wait>0){await sleep(wait);check();}}
        const claimed=await mutate(async()=>{const current=leaseState();if(current.owner!==owner||current.generation!==generation)throw Error('Delivery owner changed');const actual=readEntry(id,current);if(actual.status!=='staged')return false;await writeEntry(current,id,{...actual,status:'submitting'});return true;});
        if(!claimed)continue;
        // Claim persistence can cross expiry. No native call has happened yet.
        if(entry.row.expiresAt&&Date.parse(entry.row.expiresAt)<=now()){await update(id,'expired');continue;}
        try{check();if(signal?.aborted)throw Error('Delivery receiver stopped');let delivered;if(entry.row.mode==='memo')await stageMemo(entry.row);else delivered=await deliver(entry.row,{owner,generation,signal});if(isWake(entry.row)&&delivered?.status!=='suppressed'&&!delivered?.skipped)lastWake.set(recipientId,now());check();await update(id,'accepted',delivered?.status==='suppressed'?{suppressionReason:delivered.reason}:{});}
        catch(error){check();if(error?.notSubmitted===true)await update(id,'staged');else await update(id,'uncertain',{reason:String(error?.code||error?.message||'unknown').slice(0,120)});throw error;}
        if(requestedRow)return;
      }
    }finally{recipientLocks.delete(recipientId);}
  }
  // The recipient no longer exists: nothing can ever deliver or reconcile this event. Settle it once; its original stays in the journal.
  async function settleGone(row,reason){const id=key(row);return mutate(async()=>{const state=leaseState();const actual=readEntry(id,state);if(!actual||!['staged','submitting','uncertain'].includes(actual.status))return;await writeEntry(state,id,{...actual,status:'undeliverable',settledAt:now(),...(reason?{reason:String(reason).slice(0,160)}:{})});});}
  function writeEntry(state,id,entry){return typeof saveEntry==='function'?saveEntry(id,entry,state._revision):save({...state,rows:{...state.rows,[id]:entry}});}
  async function update(id,status,extra={}){return mutate(async()=>{const state=leaseState();const stamp=TERMINAL_STATUSES.has(status)?{settledAt:now()}:{};const nextEntry={...readEntry(id,state),status,...stamp,...extra};if(status==='accepted')delete nextEntry.reackOnly;await writeEntry(state,id,nextEntry);});}
  function observe(observation){
    return mutate(async()=>{
      const state=leaseState();
      if(observation.owner!==state.owner||observation.generation!==state.generation)throw Error('Receiver observation owner changed');
      const prev=state.receiverObservation;
      if(prev&&semanticObservation(prev)===semanticObservation(observation)&&(observation.observedAt-(prev.observedAt||0))<observationHeartbeatMs){
        return;
      }
      const clean=structuredClone(observation);
      if(typeof saveMetadata==='function')await saveMetadata({receiverObservation:clean},state._revision);
      else await save({...load(),receiverObservation:clean});
    });
  }
  return {stage,handoff,drain,observe,settleGone,stop(){active=false;}};
}
module.exports={createOwner};
