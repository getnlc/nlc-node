'use strict';
// MC2-2026-11-18-19: an enrolled durable headless (cli) worker has no app thread, so no pipe and no plugin; the installation admits it by this worker selection.
// The same rule lives beside the desktop enrollment (scripts/desktop/claude-contact-source/nlc-agentmail-desktop-enroll.cjs); tests/headless-cli-worker-admission.test.cjs holds the two equal.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validWorkerSelection(selection,id){
  return UUID.test(id||'')&&selection?.agentId===id&&selection.roleKey==='worker'&&selection.jobScopeStatus==='active'&&selection.teamStatus==='active'
    &&selection.jobScopeLifecycle==='durable'&&selection.teamLifecycle==='durable'
    &&UUID.test(selection.headAgentId||'')&&['appointmentId','teamConcept','teamId'].every(key=>typeof selection[key]==='string'&&selection[key].length>0&&selection[key].length<=256)
    &&['jobScopeRevision','teamRevision'].every(key=>/^[a-f0-9]{64}$/i.test(selection[key]||''));
}
module.exports={validWorkerSelection};
