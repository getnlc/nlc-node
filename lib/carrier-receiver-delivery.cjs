'use strict';
// Composition inside the existing installation broker. Authenticated provider,
// native admission and natural-turn identity stay owned by existing adapters.
const {createReceiver}=require('./carrier-receiver.cjs');
const {createOwner}=require('./carrier-receiver-owner.cjs');
const {createState}=require('./carrier-receiver-state.cjs');
const {createMemoDelivery}=require('./agent-mail-memo-delivery.cjs');
const {createNaturalHook}=require('./carrier-memo-hook.cjs');
function createInstallation({stateFile,memoFile,provider,native,memoDependencies,resolveNativeIdentity,isBusy,onSkipped,receiverOptions={}}){
 if(stateFile===memoFile)throw Error('Delivery and memo mutation stores must be distinct');
 for(const name of ['stream','catchUp','admit'])if(typeof provider?.[name]!=='function')throw Error('Authenticated provider requires '+name);
 if(typeof native?.dispatch!=='function')throw Error('Existing native admission required');
 const state=createState(stateFile,undefined,{journal:true,sharedSnapshots:true}),memoState=createState(memoFile,{memos:{}},{journal:true,sharedSnapshots:true});
 const memo=createMemoDelivery({...memoDependencies,...memoState,admit:provider.admit});
 const admitNotification=provider.admitNotification??provider.admit;
 const canDispatch=native.admit??provider.admit;
 const owner=createOwner({...state,admit:admitNotification,canDispatch,stageMemo:memo.stageMemo,reconcile:native.reconcile,deliver:(row,lease)=>{
  return native.dispatch(row,lease);
 }});
 const receiver=createReceiver({...receiverOptions,...(typeof onSkipped==='function'?{onSkipped}:{}),...(typeof provider.resetTransport==='function'?{resetTransport:provider.resetTransport}:{}),separateUnsettled:typeof native.reconcile==='function',...(provider.validatePage?{validatePage:provider.validatePage}:{}),stream:provider.stream,catchUp:provider.catchUp,admit:admitNotification,canDispatch,isGone:native.gone,settleGone:owner.settleGone,isBusy,
  stage:owner.stage,loadCursor:()=>state.loadMetadata().cursor??null,
  // owner.stage atomically stores rows and cursor. This assertion completes the
  // receiver's split-store contract without a second cursor mutation.
  saveCursor:async cursor=>{if(state.loadMetadata().cursor!==cursor)throw Error('Uncommitted page cursor');},
  dispatch:(row,lease)=>owner.drain(row.recipientId,lease.owner,lease.generation,row,lease.signal),
  listStaged:async query=>state.listRows({...query,includeUnsettled:query.includeUnsettled??typeof native.reconcile==='function'}),
  getOwnership:()=>{const s=state.loadMetadata();return {owner:s.owner,generation:s.generation};},
  onObservation:owner.observe
 });
 const hook=createNaturalHook({memo,resolveNativeIdentity});
 return {receiver,memo,hook,state,memoState,
  settleGone:owner.settleGone,
  handoff:owner.handoff,
  async stop(){await receiver.stop();owner.stop();await native.stop?.();}
 };
}
module.exports={createInstallation};
