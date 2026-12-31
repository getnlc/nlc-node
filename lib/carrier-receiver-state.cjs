'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
// Supporting snapshot adapter for the existing installation state directory.
// The approved single delivery owner supplies lifecycle exclusion, not this file.
function createState(file,initial={owner:'poll',generation:0,rows:{},memos:{}},options={}){
 if(options.journal)return createJournalState(file,initial,options);
 function load(){try{const state=JSON.parse(fs.readFileSync(file,'utf8'));if(!Number.isSafeInteger(state._revision)||state._revision<0)throw Error('Invalid state revision');return state;}catch(e){if(e.code==='ENOENT')return {...structuredClone(initial),_revision:0};throw e;}}
 function save(state){const current=load();if(state._revision!==current._revision)throw Error('Concurrent integration state revision');const next={...state,_revision:current._revision+1},temp=file+'.'+crypto.randomUUID()+'.tmp';fs.mkdirSync(path.dirname(file),{recursive:true});
  try{const fd=fs.openSync(temp,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(next));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(temp,file);if(process.platform!=='win32'){const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}}}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
  return next;
 }
 return {load,save};
}
// Same single-owner state adapter, with durable deltas between atomic snapshots.
// Native delivery still waits for each claim fsync and each settlement fsync.
function createJournalState(file,initial,{sharedSnapshots=false,checkpointEvery=1024,checkpointBytes=4*1024*1024,maxTerminalRows=200,maxTerminalAgeMs=24*60*60*1000,now=Date.now}={}){
 if(!Number.isInteger(checkpointEvery)||checkpointEvery<1||!Number.isSafeInteger(checkpointBytes)||checkpointBytes<1)throw Error('Invalid state checkpoint bound');
 const format='nlc-integration-state-v1',collections=new Set(['rows','memos']),terminalStatuses=new Set(['accepted','expired','undeliverable']);
 let cached,signature,validBytes=0,journal=false,entries=0,deltaBytes=0,index=new Map(),publicSnapshot;
 const hash=text=>crypto.createHash('sha256').update(text).digest('hex');
 const encode=body=>JSON.stringify({body,digest:hash(JSON.stringify(body))})+'\n';
 function terminalStamp(entry){
  if(typeof entry?.settledAt==='number'&&Number.isFinite(entry.settledAt))return entry.settledAt;
  if(typeof entry?.attemptedAt==='number'&&Number.isFinite(entry.attemptedAt))return entry.attemptedAt;
  if(entry?.row?.expiresAt){const p=Date.parse(entry.row.expiresAt);if(Number.isFinite(p))return p;}
  const m=/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)_/.exec(String(entry?.row?.filename||''));
  if(m)return Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6]);
  return 0;
 }
 function compactState(state){
  if(!state||!state.rows||typeof state.rows!=='object')return {state,pruned:0};
  const cutoff=now()-maxTerminalAgeMs;
  const active=[],terminal=[];
  let order=0;
  for(const [id,entry]of Object.entries(state.rows)){
   if(terminalStatuses.has(entry?.status))terminal.push({id,entry,ts:terminalStamp(entry),order:order++});
   else active.push([id,entry]);
  }
  if(!terminal.length)return {state,pruned:0};
  let kept=terminal.filter(item=>item.ts===0||item.ts>=cutoff);
  if(kept.length>maxTerminalRows){
   kept.sort((a,b)=>(b.ts-a.ts)||(b.order-a.order));
   kept=kept.slice(0,maxTerminalRows);
  }
  const pruned=terminal.length-kept.length;
  if(pruned<=0)return {state,pruned:0};
  const nextRows={};
  for(const [id,entry]of active)nextRows[id]=entry;
  kept.sort((a,b)=>a.order-b.order);
  for(const item of kept)nextRows[item.id]=item.entry;
  return {state:{...state,rows:nextRows},pruned};
 }
 function decode(line){const record=JSON.parse(line);if(!record||typeof record.digest!=='string'||record.digest!==hash(JSON.stringify(record.body)))throw Error('Corrupt integration journal record');return record.body;}
 function freeze(value){if(value&&typeof value==='object'&&!Object.isFrozen(value)){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
 function revision(state){if(!state||!Number.isSafeInteger(state._revision)||state._revision<0)throw Error('Invalid state revision');return state;}
 function stat(){try{const s=fs.statSync(file,{bigint:true});return {key:[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':'),size:Number(s.size)};}catch(e){if(e.code==='ENOENT')return {key:'absent',size:0};throw e;}}
 const memoRepair=e=>e?.status==='uncertain'&&e?.requeued===true&&e?.row?.mode==='memo'&&!e?.row?.sentMode&&e?.reason==='Authenticated mail content refused'; // Memos made by the first version; the owner repairs them
 const pending=e=>e?.status==='staged'||(e?.row?.mode!=='memo'||e?.reackOnly===true)&&['submitting','uncertain'].includes(e?.status)||memoRepair(e);
 function removeIndex(id,entry){const q=index.get(entry?.row?.recipientId);q?.delete(id);if(q&&!q.size)index.delete(entry.row.recipientId);}
 function addIndex(id,entry){if(!pending(entry))return;const recipient=entry.row.recipientId;let q=index.get(recipient);if(!q)index.set(recipient,q=new Map());q.set(id,entry);}
 function rebuild(){index=new Map();for(const [id,entry]of Object.entries(cached.rows??{}))addIndex(id,entry);}
 function apply(state,changes,nextRevision){
  if(!changes||typeof changes!=='object'||!changes.set||!Array.isArray(changes.remove)||!changes.collections)throw Error('Invalid integration journal changes');
  const next={...state,...changes.set,_revision:nextRevision};for(const id of changes.remove){if(id==='_revision')throw Error('Invalid journal revision removal');delete next[id];}
  for(const [name,patch]of Object.entries(changes.collections)){if(!collections.has(name)||!patch.set||!Array.isArray(patch.remove))throw Error('Invalid integration journal collection');const values={...(state[name]??{}),...patch.set};for(const id of patch.remove)delete values[id];next[name]=values;}
  return revision(next);
 }
 function current(){
  const s=stat();if(cached&&s.key===signature)return cached;
  publicSnapshot=undefined;
  if(s.key==='absent'){cached={...structuredClone(initial),_revision:0};signature=s.key;journal=false;validBytes=0;entries=0;deltaBytes=0;rebuild();return cached;}
  const bytes=fs.readFileSync(file),end=bytes.indexOf(10);let header;
  if(end>=0){try{header=JSON.parse(bytes.subarray(0,end).toString('utf8'));}catch{}}
  if(header?.body?.format===format){
   const first=decode(bytes.subarray(0,end).toString('utf8'));let state=revision(first.state);validBytes=bytes.lastIndexOf(10)+1;entries=0;deltaBytes=0;
   const tail=bytes.subarray(end+1,validBytes).toString('utf8');for(const line of tail.split('\n')){if(!line)continue;const record=decode(line);if(record.revision!==state._revision+1)throw Error('Invalid integration journal revision sequence');state=apply(state,record.changes,record.revision);entries++;deltaBytes+=Buffer.byteLength(line)+1;}
   cached=state;journal=true;
  }else{cached=revision(JSON.parse(bytes.toString('utf8')));journal=false;validBytes=s.size;entries=0;deltaBytes=0;}
  signature=s.key;rebuild();
  const compacted=compactState(cached);
  if(compacted.pruned>0)checkpoint(compacted.state);
  return cached;
 }
 function changesFor(state,previous){
  const changes={set:{},remove:[],collections:{}};
  for(const name of Object.keys(previous))if(name!=='_revision'&&!Object.hasOwn(state,name))changes.remove.push(name);
  for(const [name,value]of Object.entries(state)){if(name==='_revision')continue;
   const before=previous[name];if(value===before)continue;
   if(collections.has(name)&&value&&typeof value==='object'&&!Array.isArray(value)&&before&&typeof before==='object'&&!Array.isArray(before)){
    const patch={set:{},remove:[]};for(const id of Object.keys(before))if(!Object.hasOwn(value,id))patch.remove.push(id);
    for(const [id,entry]of Object.entries(value))if(entry!==before[id]&&JSON.stringify(entry)!==JSON.stringify(before[id]))patch.set[id]=entry;
    if(patch.remove.length||Object.keys(patch.set).length)changes.collections[name]=patch;
   }else if(JSON.stringify(value)!==JSON.stringify(before)){if(value===undefined)changes.remove.push(name);else changes.set[name]=value;}
  }
  return changes;
 }
 function checkpoint(state){const clean=compactState(state).state,text=encode({format,state:clean}),temp=file+'.'+crypto.randomUUID()+'.tmp';fs.mkdirSync(path.dirname(file),{recursive:true});
  try{const fd=fs.openSync(temp,'wx',0o600);try{fs.writeFileSync(fd,text);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(temp,file);if(process.platform!=='win32'){const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}}}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
  cached=decode(text).state;publicSnapshot=undefined;journal=true;entries=0;deltaBytes=0;validBytes=Buffer.byteLength(text);signature=stat().key;rebuild();
 }
 function commit(previous,changes,targeted=false){
  const nextRevision=previous._revision+1;
  const text=encode({revision:nextRevision,changes});
  if(!journal||entries+1>=checkpointEvery||deltaBytes+Buffer.byteLength(text)>checkpointBytes){checkpoint(apply(previous,changes,nextRevision));return targeted?nextRevision:expose();}
  if(stat().size!==validBytes){const recovery=fs.openSync(file,'r+');try{fs.ftruncateSync(recovery,validBytes);}finally{fs.closeSync(recovery);}}
  const fd=fs.openSync(file,'a');try{fs.writeFileSync(fd,text);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  for(const id of changes.collections.rows?.remove??[])removeIndex(id,previous.rows?.[id]);
  for(const [id,entry]of Object.entries(changes.collections.rows?.set??{})){
   const old=previous.rows?.[id],queue=index.get(entry?.row?.recipientId);
   if(pending(entry)&&old?.row?.recipientId===entry.row.recipientId&&queue?.has(id))queue.set(id,entry);
   else{removeIndex(id,old);addIndex(id,entry);}
  }
  if(targeted){const next={...previous,...changes.set,_revision:nextRevision};for(const id of changes.remove)delete next[id];for(const [id,entry]of Object.entries(changes.collections.rows?.set??{}))previous.rows[id]=entry;cached=next;}
  else cached=apply(previous,changes,nextRevision);
  publicSnapshot=undefined;entries++;deltaBytes+=Buffer.byteLength(text);validBytes+=Buffer.byteLength(text);signature=stat().key;
  if(Object.hasOwn(changes.set,'rows')||changes.remove.includes('rows'))rebuild();
  return targeted?nextRevision:expose();
 }
 function save(state){const previous=current();if(state._revision!==previous._revision)throw Error('Concurrent integration state revision');return commit(previous,JSON.parse(JSON.stringify(changesFor(state,previous))));}
 function saveEntry(id,entry,expectedRevision){const previous=current();if(expectedRevision!==previous._revision)throw Error('Concurrent integration state revision');if(!Object.hasOwn(previous.rows??{},id))throw Error('Unknown integration state entry');return commit(previous,JSON.parse(JSON.stringify({set:{},remove:[],collections:{rows:{set:{[id]:entry},remove:[]}}})),true);}
 function saveMetadata(patch,expectedRevision){const previous=current();if(expectedRevision!==previous._revision)throw Error('Concurrent integration state revision');const set={},remove=[];for(const [k,v]of Object.entries(patch||{})){if(k==='_revision'||collections.has(k))throw Error('Invalid integration metadata patch');if(v===undefined){if(Object.hasOwn(previous,k))remove.push(k);}else if(JSON.stringify(v)!==JSON.stringify(previous[k]))set[k]=v;}if(!remove.length&&!Object.keys(set).length)return previous._revision;return commit(previous,JSON.parse(JSON.stringify({set,remove,collections:{}})),true);}
 function expose(){current();if(!sharedSnapshots)return structuredClone(cached);return publicSnapshot??=freeze(structuredClone(cached));}
 function loadMetadata(){const state=current();return {_revision:state._revision,owner:state.owner,generation:state.generation,cursor:state.cursor,receiverObservation:state.receiverObservation&&structuredClone(state.receiverObservation)};}
 function getEntry(id){const entry=current().rows?.[id];return entry&&freeze(entry);}
 function listRows({recipientsOnly=false,recipientId,limit=Infinity,includeUnsettled=false,unsettledOnly=false,afterIdentity}={}){
  current();const output=[];const unresolved=e=>(e.row.mode!=='memo'||e.reackOnly===true)&&['submitting','uncertain'].includes(e.status),eligible=e=>unsettledOnly?unresolved(e):e.status==='staged'||memoRepair(e)||includeUnsettled&&unresolved(e);
  if(recipientsOnly){for(const [id,queue]of index){if([...queue.values()].some(eligible))output.push(id);if(output.length>=limit)break;}}
  else {const queue=index.get(recipientId);let passed=!afterIdentity||!queue?.has(afterIdentity);
   for(const [id,entry]of queue??[]){if(!passed){if(id===afterIdentity)passed=true;continue;}if(eligible(entry))output.push(freeze(entry.row));if(output.length>=limit)break;}
   if(afterIdentity&&queue?.has(afterIdentity)&&output.length<limit)for(const [id,entry]of queue){if(eligible(entry))output.push(freeze(entry.row));if(output.length>=limit||id===afterIdentity)break;}
  }
  return output;
 }
 return {load:expose,loadMetadata,getEntry,save,saveEntry,saveMetadata,listRows};
}
module.exports={createState};
