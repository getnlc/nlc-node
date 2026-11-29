'use strict';
// Existing authenticated runtime hook integration seam; no send/wake dependency.
function createNaturalHook({resolveNativeIdentity,memo}) {
 if(typeof resolveNativeIdentity!=='function'||typeof memo?.surfaceMemos!=='function')throw Error('Existing native identity and memo surface required');
 return async function naturalHook(input){
  const boundary=input?.hook_event_name;
  if(!['UserPromptSubmit','PreToolUse'].includes(boundary))throw Error('Not a natural memo boundary');
  const binding=await resolveNativeIdentity(input);
  if(!binding?.recipientId||!binding.naturalTurnId||binding.boundary!==boundary)throw Error('Native memo binding unavailable');
  const surface=await memo.surfaceMemos({recipientId:binding.recipientId,naturalTurnId:binding.naturalTurnId,boundary,nativeContext:binding.nativeContext});
  // Surface uncertainty is retained until the existing native history oracle
  // proves this context. Hook return alone is not a sender read receipt.
  return {hookSpecificOutput:{hookEventName:boundary,additionalContext:surface.context},releasedMemos:surface.releasedMemos??[],surfaceReceipts:surface.receipts,errors:surface.errors??[]};
 };
}
module.exports={createNaturalHook};
