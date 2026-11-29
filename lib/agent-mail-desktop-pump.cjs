'use strict';
const {gatewayEnvelopeMarker,validMarkerPlacement}=require('./agent-mail-message-format.cjs');
const crypto=require('node:crypto');
function markerFor(owner,filename,digest) { return 'NLC-AGENTMAIL-INCOMING-'+crypto.createHash('sha256').update(owner+'\n'+filename+'\n'+digest).digest('hex'); }
function createPump({owner,load,save,pending,send,reconcile,acknowledge,now=Date.now}) {
  let busy=false;
  return {async tick() {
    if(busy) return; busy=true;
    try {
      const state=load(); state.messages ||= {};
      const page=await pending({after:state.pendingAfter || null});
      const rows=Array.isArray(page) ? page : page?.messages;
      if (!Array.isArray(rows)) throw Error('Invalid AgentMail pending page');
      const nextCursor=Array.isArray(page) ? null : page.nextCursor ?? null;
      if (nextCursor !== null && (typeof nextCursor !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/.test(nextCursor)
        || (state.pendingAfter && nextCursor <= state.pendingAfter))) throw Error('Invalid AgentMail page progression');
      state.lastPollErrors=Array.isArray(page.errors) ? [...page.errors] : [];
      for(const row of rows) {
        try {
        if(row.agentId!==owner || !/^[a-f0-9]{64}$/.test(row.digest) || row.marker!==markerFor(owner,row.filename,row.digest) || !validMarkerPlacement(row.prompt,row.marker,owner)) throw Error('Mismatched AgentMail delivery');
        const key=row.filename+':'+row.digest;
        let attempt=state.messages[key];
        if(attempt?.delivered) continue;
        // Reconcile even after a broker restart. An uncertain submission is never blindly resent.
        if(await reconcile(row.marker,attempt?.at || 0)) {
          await acknowledge(row);
          state.messages[key]={...attempt,delivered:true}; save(state); continue;
        }
        if(attempt) continue;
        attempt={at:now(),marker:row.marker,status:'submitting'};
        state.messages[key]=attempt; save(state);
        let submitted=false;
        try {
          await send(row.prompt);
          submitted=true;
          attempt.status='awaiting_transcript'; save(state);
          if(await reconcile(row.marker,attempt.at)) {
            await acknowledge(row); attempt.delivered=true; save(state);
          }
        } catch(e) {
          attempt.error=e.message; attempt.status='uncertain';
          if(!submitted && (e.notSubmitted===true || /connect ENOENT /.test(String(e.message)))) delete state.messages[key];
          save(state);
        }
        } catch (error) {
          state.lastPollErrors.push({filename:row?.filename || null,message:error.message});
          save(state);
        }
      }
      state.pendingAfter=nextCursor;
      state.lastPollAt=now(); save(state);
    } finally { busy=false; }
  }};
}

module.exports={createPump,markerFor};
