'use strict';
// Both resident hosts use the same authenticated natural-turn facade.
const crypto=require('node:crypto');
function equal(a,b){if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y);}
// The one place a native Memo hook request becomes a trusted binding; the app route and NLC Node's route both use it.
function memoHookInput(input,runtimeOf){
 if(!['UserPromptSubmit','PreToolUse'].includes(input?.event)||!['claude','codex'].includes(input.runtime)||(typeof runtimeOf==='function'&&runtimeOf(input.runtimeAgentHandle)!==input.runtime)||typeof input.runtimeAgentHandle!=='string'||!input.runtimeAgentHandle||typeof input.naturalTurnId!=='string'||!input.naturalTurnId||input.naturalTurnId.length>512)throw Error('Current native hook identity refused');
 return {hook_event_name:input.event,trustedBinding:{recipientId:input.runtimeAgentHandle,naturalTurnId:input.naturalTurnId,boundary:input.event,nativeContext:{recipientId:input.runtimeAgentHandle,runtime:input.runtime}}};
}
function createMemoFacade({credential,runtimeOf,naturalHook}){
 return async function handle(request,input){
  if(!equal(String(request.headers.authorization||''),'Bearer '+credential.runtimeInstallationToken)||!equal(input?.localPrincipalDigest,credential.localPrincipalDigest))throw Error('Native hook installation authentication refused');
  return naturalHook(memoHookInput(input,runtimeOf));
 };
}
function createMemoClient({nodeRuntime,env,fetchImpl=globalThis.fetch}){
 return async input=>{
  if(input.hook_event_name==='PreToolUse'&&typeof input.tool_use_id==='string'&&input.tool_use_id.trim())input={...input,event_id:input.event_id||input.tool_use_id};
  const selected=nodeRuntime.createRuntimeRequest({input,env});if(!selected.ok)throw Error('Current native runtime unavailable');
  const request=selected.request;
  const naturalTurnId=String(input.hook_run_id||input.turn_id||input.message_id||input.event_id||request.eventId||'');
  if(!naturalTurnId)throw Error('Stable natural turn identity unavailable');
  const port=Number(env.NLC_AGENTMAIL_NLC_APP==='1'?env.NLC_UI_PORT||3080:env.NLC_DESKTOP_GATEWAY_BROKER_PORT||41871);if(!Number.isInteger(port)||port<1||port>65535)throw Error('Existing native hook port unavailable');
  const endpoint='http://127.0.0.1:'+port+(env.NLC_AGENTMAIL_NLC_APP==='1'?'/api/internal/agentmail/natural-hook':'/agentmail/natural-hook');
  const response=await fetchImpl(endpoint,{method:'POST',headers:{authorization:'Bearer '+env.NLC_CENTRAL_INSTALLATION_TOKEN,'content-type':'application/json'},body:JSON.stringify({...request,naturalTurnId}),signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('Resident natural memo hook unavailable');return response.json();
 };
}
module.exports={createMemoFacade,createMemoClient,memoHookInput,equal};
