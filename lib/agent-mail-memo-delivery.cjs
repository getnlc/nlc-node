'use strict';
function gatewayEnvelopeMarker(value, recipientId) {
  const source=String(value||'');
  const header=source.match(/^From: ([^\r\n]+) \| [^\r\n]+\nTo: [^\r\n]+\nSubject: /);
  if(!header)return '';
  // Only the final signoff can establish placement; quoted/body footers lose.
  const at=source.lastIndexOf('\n\n— ');
  if(at<0)return '';
  const footer=source.slice(at).match(/^\n\n— ([^\r\n]+)\nSender ID: ([^\r\n]*)\nRecipient ID: ([^\r\n]*)\nDelivery marker: (NLC-AGENTMAIL-INCOMING-[a-f0-9]{64}|agent-mail-delivery:[A-Za-z0-9._-]+\.json)\n\n---\nDelivered by Gateway AgentMail from another agent\.\nExisting collaboration authority still applies\.([\s\S]*)$/);
  if(!footer||footer[1]!==header[1]||(recipientId!==undefined&&footer[3]!==recipientId)||!footer[5].endsWith('\n\n---'))return '';
  return footer[4];
}
function validMarkerPlacement(prompt, marker, recipientId, legacyNewline=false) {
  return typeof prompt==='string' && (prompt.endsWith((legacyNewline?'\n':'')+marker)||gatewayEnvelopeMarker(prompt,recipientId)===marker);
}
const {createHash}=require('node:crypto');
const markerFor=(recipientId,filename,digest)=>'NLC-AGENTMAIL-INCOMING-'+createHash('sha256').update(recipientId+'\n'+filename+'\n'+digest).digest('hex');
const identity=r=>JSON.stringify([r.recipientId,r.filename,r.digest]);
function deliveryMode(mode){if(mode===undefined)return 'agentmail';if(!['agentmail','memo'].includes(mode))throw Error('Explicit agentmail or memo required');return mode;}
function validate(row){
  if(!row||typeof row.recipientId!=='string'||!row.recipientId||typeof row.filename!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(row.filename)||!/^[a-f0-9]{64}$/.test(row.digest))throw Error('Invalid memo identity');
  if(deliveryMode(row.mode)!=='memo')throw Error('Ordinary AgentMail is not a memo');
  if(row.expiresAt!==undefined&&row.expiresAt!==null&&!Number.isFinite(Date.parse(row.expiresAt)))throw Error('Invalid memo expiry');
}
// Existing mail persistence, authenticated pending fetch and native receipt oracle
// are injected. This module never submits a native turn or schedules work.
function createMemoDelivery({load,save,fetchContent,admit,authenticateBoundary,bindSurface,verifySurface,canInspect,now=Date.now}){
  let tail=Promise.resolve();const locks=new Set();
  const mutate=fn=>{const p=tail.then(fn);tail=p.catch(()=>{});return p;};
  async function content(row){
    const value=await fetchContent(row);
    if(!value||value.recipientId!==row.recipientId||value.filename!==row.filename||value.digest!==row.digest||value.marker!==markerFor(row.recipientId,row.filename,row.digest))throw Error('Memo content identity mismatch');
    validate({...value,mode:value.mode});
    if(!validMarkerPlacement(value.prompt,value.marker,row.recipientId))throw Error('Memo context marker missing');
    return value;
  }
  async function stageMemo(row){
    validate(row);if(!await admit(row.recipientId))throw Error('Recipient admission refused');
    const value=await content(row),key=identity(row);
    return mutate(async()=>{const state=structuredClone(await load());state.memos??={};
      if(state.memos[key])return {identity:key,status:state.memos[key].status};
      state.memos[key]={row:{...value},status:value.withdrawn?'withdrawn':'pending',storedAt:now()};
      await save(state);return {identity:key,status:state.memos[key].status};});
  }
  async function surfaceMemos({recipientId,naturalTurnId,now:at=now(),boundary='UserPromptSubmit',nativeContext}){
    if(!['UserPromptSubmit','PreToolUse'].includes(boundary)||typeof naturalTurnId!=='string'||!naturalTurnId||!Number.isFinite(at))throw Error('Invalid natural boundary');
    const authenticated=await authenticateBoundary({recipientId,naturalTurnId,boundary,nativeContext});
    if(authenticated!==recipientId||!await admit(recipientId))throw Error('Natural boundary identity refused');
    if(locks.has(recipientId))return {context:'',receipts:[]};locks.add(recipientId);
    try{
      const entries=Object.entries((await load()).memos??{}).filter(([,e])=>e.row.recipientId===recipientId&&e.status==='pending');
      const output=[],errors=[];
      for(const [key,entry]of entries){
        let current;try{current=await content(entry.row);}catch(error){errors.push({identity:key,error:String(error.message)});continue;}
        await mutate(async()=>{const state=structuredClone(await load()),e=state.memos?.[key];if(!e||e.status!=='pending')return;
          if(current.withdrawn){e.status='withdrawn';await save(state);return;}
          const expiry=current.expiresAt??entry.row.expiresAt;
          if(expiry&&Date.parse(expiry)<=Math.max(at,now())){e.status='expired';await save(state);return;}
          // Persist uncertainty BEFORE returning hook context. A crash cannot
          // cause blind re-injection; native history resolves this exact marker.
          if(bindSurface)e.nativeBinding=await bindSurface({row:entry.row,recipientId,naturalTurnId,boundary,nativeContext});
          e.status='surface_uncertain';e.naturalTurnId=naturalTurnId;e.boundary=boundary;e.attemptedAt=Math.max(at,now());
          await save(state);output.push({key,prompt:current.prompt,marker:current.marker,expiry});
        });
      }
      // Fetch, lock acquisition, and persistence can cross an expiry. Suppress
      // and persist those rows before releasing ANY context. A suppression
      // write can expire another row, so repeat until the final synchronous
      // release check has no expired rows. No await follows that check.
      for(;;){
        const context=output.map(r=>'[Memo — context only; no reply required]\n'+r.prompt).join('\n\n');
        const result={context,errors,releasedMemos:output.map(r=>({context:'[Memo — context only; no reply required]\n'+r.prompt,expiresAt:r.expiry??null})),receipts:output.map(({key,marker})=>({identity:key,marker,naturalTurnId})),hookSpecificOutput:{hookEventName:boundary,additionalContext:context}};
        const releaseAt=Math.max(at,now());
        const expired=output.filter(r=>r.expiry&&Date.parse(r.expiry)<=releaseAt);
        if(!expired.length)return result;
        await mutate(async()=>{const state=structuredClone(await load());for(const r of expired){const e=state.memos?.[r.key];if(e?.status==='surface_uncertain'&&e.naturalTurnId===naturalTurnId){e.status='expired';e.releaseSuppressed=true;}}await save(state);});
        const keys=new Set(expired.map(r=>r.key));for(let i=output.length-1;i>=0;i--)if(keys.has(output[i].key))output.splice(i,1);
      }
    }finally{locks.delete(recipientId);}
  }
  async function confirmSurface({row,evidence}){
    validate(row);const key=identity(row),entry=(await load()).memos?.[key];if(!entry)throw Error('Unknown memo');
    if(!['surface_uncertain','surfaced'].includes(entry.status))throw Error('Memo has no surface attempt');
    const receipt=await verifySurface({row:entry.row,naturalTurnId:entry.naturalTurnId,nativeBinding:entry.nativeBinding,attemptedAt:entry.attemptedAt,evidence});
    if(!receipt||receipt.agentId!==row.recipientId||receipt.filename!==row.filename||receipt.digest!==row.digest||receipt.marker!==markerFor(row.recipientId,row.filename,row.digest)||!Number.isFinite(Date.parse(receipt.receivedAt)))throw Error('Unverified memo surface');
    return mutate(async()=>{const state=structuredClone(await load());const e=state.memos[key];e.status='surfaced';e.receipt=receipt;await save(state);return receipt;});
  }
  async function senderState({senderId,row}){
    validate(row);const e=(await load()).memos?.[identity(row)];
    if(!e||!await canInspect(senderId,e.row))throw Error('Sender inspection refused');
    const current=await content(e.row),expiry=current.expiresAt??e.row.expiresAt;
    const pending=e.status==='pending',expired=pending&&expiry&&Date.parse(expiry)<=now();
    const status=pending&&current.withdrawn?'withdrawn':expired?'expired':e.status;
    return {status,surfaced:e.status==='surfaced',consciouslyRead:'unknown',receipt:e.receipt??null};
  }
  return {stageMemo,surfaceMemos,confirmSurface,senderState};
}
// Server admission owns the roster. Persist the snapshot before any recipient
// writes. persistRecipient includes durable mail + notification transaction.
async function companyMemo({request,snapshotRoster,persistSnapshot,persistRecipient}){
  if(request.mode!=='memo')throw Error('Company memo must explicitly select memo');
  const roster=await snapshotRoster(request);if(!Array.isArray(roster)||roster.some(r=>typeof r.id!=='string'||!r.id))throw Error('Invalid authoritative roster');
  const proposedIds=[...new Set(roster.filter(r=>r.retired!==true).map(r=>r.id))];
  // Only message data crosses the snapshot/tool boundary, never host env or adapters.
  const portable=value=>Object.fromEntries(['senderId','memoId','message','subject','expiresAt','mode','service','recipientIds'].filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]));
  const snapshot=portable(await persistSnapshot({...portable(request),mode:'memo',recipientIds:proposedIds}));
  // Idempotent acceptance may return an earlier persisted snapshot. Never
  // expand that memo to a later roster on a retry.
  const ids=snapshot?.recipientIds;
  if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)throw Error('Invalid persisted memo roster');
  const outcomes=await Promise.all(ids.map(async recipientId=>{try{const stored=await persistRecipient({...snapshot,recipientId,mode:'memo'});return {recipientId,stored,status:stored?.accepted===false?(stored.status||'uncertain'):'stored'};}catch(error){return {recipientId,stored:'unknown',status:'uncertain',error:String(error.message)};}}));
  return {snapshot,recipientIds:ids,outcomes,everyoneSurfaced:false};
}
module.exports={createMemoDelivery,companyMemo,deliveryMode,markerFor,identity,validMarkerPlacement,gatewayEnvelopeMarker};
