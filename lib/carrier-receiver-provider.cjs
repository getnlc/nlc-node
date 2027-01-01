'use strict';
const http=require('node:http'),https=require('node:https'),crypto=require('node:crypto');

// SEA-safe persistent keep-alive HTTP/HTTPS transport built on Node's core http/https modules.
// Unlike globalThis.fetch (undici's 4s keepAliveTimeout), free sockets stay pooled across 30s-180s idle gaps without TIME_WAIT churn.
function createKeepAliveFetch({keepAliveMsecs=30000,maxSockets=6,maxFreeSockets=4,freeSocketTimeoutMs=180000,headerTimeoutMs=30000,bodyTimeoutMs=30000}={}){
 const httpAgent=new http.Agent({keepAlive:true,keepAliveMsecs,maxSockets,maxFreeSockets,timeout:freeSocketTimeoutMs});
 const httpsAgent=new https.Agent({keepAlive:true,keepAliveMsecs,maxSockets,maxFreeSockets,timeout:freeSocketTimeoutMs});
 const destroySocket=(sock,err)=>{if(sock&&!sock.destroyed){try{sock.destroy(err);}catch{}}};
 const destroyFreeSockets=agent=>{
  if(!agent||!agent.freeSockets)return;
  for(const list of Object.values(agent.freeSockets)){
   if(!Array.isArray(list))continue;
   for(const sock of [...list])destroySocket(sock);
  }
 };
 function keepAliveFetch(input,init={}){
  const url=input instanceof URL?input:new URL(String(input));
  const method=String(init.method||'GET').toUpperCase();
  const signal=init.signal;
  if(signal?.aborted)return Promise.reject(signal.reason);
  const effectiveHeaderTimeoutMs=init.headerTimeoutMs!==undefined?init.headerTimeoutMs:headerTimeoutMs;
  const effectiveBodyTimeoutMs=init.bodyTimeoutMs!==undefined?init.bodyTimeoutMs:bodyTimeoutMs;
  const bodyBuf=init.body==null?null:(Buffer.isBuffer(init.body)?init.body:Buffer.from(String(init.body),'utf8'));
  const headers={...(init.headers||{})};
  if(bodyBuf!==null&&headers['content-length']===undefined&&headers['Content-Length']===undefined)headers['content-length']=String(bodyBuf.length);
  const isHttps=url.protocol==='https:';
  const mod=isHttps?https:http;
  const agent=isHttps?httpsAgent:httpAgent;
  return new Promise((resolve,reject)=>{
   let settled=false,activeRes=null,headerTimer=null;
   const clearHeaderTimer=()=>{if(headerTimer!==null){clearTimeout(headerTimer);headerTimer=null;}};
   const req=mod.request(url,{method,headers,agent},(res)=>{
    clearHeaderTimer();
    activeRes=res;
    // Long-lived SSE streams must not inherit a short socket idle timeout.
    req.setTimeout(0);
    if(typeof res.setTimeout==='function')res.setTimeout(0);
    const cleanup=()=>{if(signal)signal.removeEventListener('abort',onAbort);};
    res.once('end',cleanup);res.once('close',cleanup);res.once('error',cleanup);
    const status=res.statusCode||0;
    const cancel=reason=>{
     cleanup();
     if(!res.readableEnded||!res.complete){
      destroySocket(res.socket,reason);
      if(!res.destroyed)res.destroy(reason);
      destroySocket(req.socket,reason);
      if(!req.destroyed)req.destroy(reason);
     }
    };
    const bodyIterable={
     async *[Symbol.asyncIterator](){
      if(signal?.aborted){cancel(signal.reason);throw signal.reason;}
      if(res.destroyed)throw res.errored||Error('Response stream closed');
      const iter=res[Symbol.asyncIterator]();
      let onAbortWait=null;
      const abortPromise=signal?new Promise((_,rej)=>{
       onAbortWait=()=>{cancel(signal.reason);rej(signal.reason);};
       if(signal.aborted)onAbortWait();
       else signal.addEventListener('abort',onAbortWait,{once:true});
      }):null;
      if(abortPromise)abortPromise.catch(()=>{});
      try{
       while(true){
        if(signal?.aborted)throw signal.reason;
        const nextPromise=iter.next();
        if(abortPromise)nextPromise.catch(()=>{});
        const step=abortPromise?await Promise.race([nextPromise,abortPromise]):await nextPromise;
        if(signal?.aborted)throw signal.reason;
        if(step.done)break;
        yield step.value;
       }
       if(signal?.aborted)throw signal.reason;
      }catch(err){
       if(signal?.aborted){
        Promise.resolve(iter.return?.()).catch(()=>{});
        throw signal.reason;
       }
       throw err;
      }finally{
       if(signal&&onAbortWait)signal.removeEventListener('abort',onAbortWait);
       cancel(signal?.aborted?signal.reason:undefined);
      }
     },
     cancel,
    };
    const text=()=>new Promise((resText,rejText)=>{
     if(signal?.aborted){cancel(signal.reason);return rejText(signal.reason);}
     if(res.destroyed)return rejText(res.errored||Error('Response stream closed'));
     let done=false,bodyTimer=null;
     const finish=(err,val)=>{
      if(done)return;
      done=true;
      if(bodyTimer!==null){clearTimeout(bodyTimer);bodyTimer=null;}
      if(signal)signal.removeEventListener('abort',onTextAbort);
      cleanup();
      if(err)rejText(err);else resText(val);
     };
     const onTextAbort=()=>{const reason=signal.reason;cancel(reason);finish(reason);};
     if(signal)signal.addEventListener('abort',onTextAbort,{once:true});
     if(Number.isFinite(effectiveBodyTimeoutMs)&&effectiveBodyTimeoutMs>0){
      bodyTimer=setTimeout(()=>{
       bodyTimer=null;
       const err=Object.assign(Error('Response body timeout after '+effectiveBodyTimeoutMs+'ms'),{code:'BODY_TIMEOUT',transient:true});
       destroySocket(res.socket,err);
       if(!res.destroyed)res.destroy(err);
       destroySocket(req.socket,err);
       if(!req.destroyed)req.destroy(err);
       finish(err);
      },Math.min(effectiveBodyTimeoutMs,2147483647));
      if(typeof bodyTimer.unref==='function')bodyTimer.unref();
     }
     const chunks=[];
     res.on('data',c=>chunks.push(c));
     res.once('error',err=>finish(signal?.aborted?signal.reason:err));
     res.once('end',()=>finish(null,Buffer.concat(chunks).toString('utf8')));
     res.once('close',()=>{if(!done)finish(signal?.aborted?signal.reason:(res.errored||Error('Response stream closed prematurely')));});
    });
    const json=async()=>JSON.parse(await text());
    const resHeaders=Object.defineProperty({...res.headers},'get',{value(name){const v=res.headers[String(name).toLowerCase()];return Array.isArray(v)?v.join(', '):(v??null);},enumerable:false});
    settled=true;
    resolve({ok:status>=200&&status<300,status,headers:resHeaders,body:bodyIterable,text,json});
   });
   const onAbort=()=>{
    clearHeaderTimer();
    const reason=signal.reason;
    destroySocket(activeRes?.socket,reason);
    if(activeRes&&!activeRes.destroyed)activeRes.destroy(reason);
    destroySocket(req.socket,reason);
    if(!req.destroyed)req.destroy(reason);
    if(!settled){settled=true;reject(reason);}
   };
   if(signal)signal.addEventListener('abort',onAbort,{once:true});
   if(Number.isFinite(effectiveHeaderTimeoutMs)&&effectiveHeaderTimeoutMs>0){
    headerTimer=setTimeout(()=>{
     headerTimer=null;
     const err=Object.assign(Error('Response header timeout after '+effectiveHeaderTimeoutMs+'ms'),{code:'HEADER_TIMEOUT',transient:true});
     if(signal)signal.removeEventListener('abort',onAbort);
     destroySocket(req.socket,err);
     if(!req.destroyed)req.destroy(err);
     if(!settled){settled=true;reject(err);}
    },Math.min(effectiveHeaderTimeoutMs,2147483647));
    if(typeof headerTimer.unref==='function')headerTimer.unref();
   }
   req.once('error',err=>{
    clearHeaderTimer();
    if(signal)signal.removeEventListener('abort',onAbort);
    if(!settled){settled=true;reject(signal?.aborted?signal.reason:err);}
   });
   if(bodyBuf!==null)req.end(bodyBuf);
   else req.end();
  });
 }
 keepAliveFetch.reset=()=>{try{destroyFreeSockets(httpAgent);}catch{}try{destroyFreeSockets(httpsAgent);}catch{}};
 keepAliveFetch.close=()=>{try{httpAgent.destroy();}catch{}try{httpsAgent.destroy();}catch{}};
 return keepAliveFetch;
}

const OUT_OF_BAND_EVENTS=new Set(['agent_binding_updated','agent_session_lease_updated','binding_updated','session_binding_updated','roster_updated','node_update_available']);
function sanitizeDiagToken(v,max=64){return typeof v==='string'&&/^[A-Za-z0-9._:-]{1,80}$/.test(v.trim())?v.trim().slice(0,max):null;}
function sanitizeBlockedDetail(raw,max=160){
 if(typeof raw!=='string')return null;
 const cleaned=raw
  .replace(/[\r\n\t]+/g,' ')
  .replace(/Bearer\s+[^\s"',;]+/gi,'Bearer [redacted]')
  .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/g,'[redacted]')
  .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g,'[redacted]')
  .replace(/\b(?:gh[pousr]_|github_pat_|npm_|glpat-|xox[baprs]-|AKIA|AIza)[A-Za-z0-9_-]{8,}\b/g,'[redacted]')
  .replace(/\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,}){0,2}\b/g,'[redacted]')
  .replace(/\b(?:token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*[^\s"',;}]+/gi,'$1=[redacted]')
  .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\\/\s"',;]+(?:[\\/][^\s"',;]+)*/gi,'[user-path]')
  .replace(/[^\x20-\x7E]/g,'')
  .replace(/\s+/g,' ')
  .trim();
 return cleaned?cleaned.slice(0,max):null;
}

const AUTH_REJECTION_RE=/\b(?:source_credential_invalid|local_principal_mismatch|not_entitled|entitlement_inactive|unauthorized|invalid_token|installation_revoked|revoked)\b/i;
function isAuthRejection(status,bodyText){
 if(status===401)return true;
 if(status!==403)return false;
 if(typeof bodyText!=='string'||!bodyText.trim())return false;
 try{
  const parsed=JSON.parse(bodyText);
  if(parsed&&typeof parsed==='object'){
   const fields=[parsed.error,parsed.reason,parsed.code,parsed.message].filter(v=>typeof v==='string');
   return fields.some(f=>AUTH_REJECTION_RE.test(f));
  }
 }catch{}
 return AUTH_REJECTION_RE.test(bodyText);
}
function parseCredential(raw){
 if(!raw||typeof raw!=='object')return null;
 const token=raw.installationToken||raw.runtimeInstallationToken||raw.NLC_CENTRAL_INSTALLATION_TOKEN;
 const digest=raw.localPrincipalDigest||raw.NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST;
 const urlRaw=raw.runtimeExchangeUrl||raw.NLC_CENTRAL_RUNTIME_EXCHANGE_URL;
 if(typeof token!=='string'||!token||typeof digest!=='string'||!/^[a-f0-9]{64}$/i.test(digest)||typeof urlRaw!=='string'||!urlRaw)return null;
 let base;
 try{base=new URL(urlRaw);}catch{return null;}
 if(base.protocol!=='https:'||!base.pathname.endsWith('/runtime/event'))return null;
 return {token,digest,base,key:base.toString()+'\0'+token+'\0'+digest};
}

function createProvider({credential,credentials,getCredentials,fetchImpl,admit,receiver='desktop',capabilities,onStreamEvent,onRoster,onSessionBindings,unboundSessionIds,maxBytes=256*1024,refusalCacheTtlMs=10*60*1000,rosterRefreshMs=15*60*1000,streamMaxMs=660000,now=Date.now}){
 const staticInputs=[...(Array.isArray(credentials)?credentials:[]),...(credential?[credential]:[])];
 const collectCandidates=()=>{
  const dynamicInputs=[];
  if(typeof getCredentials==='function'){
   try{const got=getCredentials();if(Array.isArray(got))dynamicInputs.push(...got);}catch{}
  }
  const dynamicKeys=new Set();
  const seen=new Set(),out=[];
  for(const raw of dynamicInputs){
   const parsed=parseCredential(raw);
   if(!parsed||seen.has(parsed.key))continue;
   seen.add(parsed.key);
   dynamicKeys.add(parsed.key);
   out.push(parsed);
   if(out.length>=16)break;
  }
  for(const raw of staticInputs){
   if(out.length>=16)break;
   const parsed=parseCredential(raw);
   if(!parsed||seen.has(parsed.key))continue;
   seen.add(parsed.key);
   out.push(parsed);
  }
  return {list:out,dynamicKeys};
 };
 const initialCandidates=collectCandidates().list;
 if(!initialCandidates.length||typeof admit!=='function')throw Error('Existing HTTPS installation credential required');
 let activeKey=initialCandidates[0].key;
 const candidateList=()=>{
  const {list,dynamicKeys}=collectCandidates();
  const baseList=list.length?list:initialCandidates;
  if(activeKey&&dynamicKeys.size>0&&!dynamicKeys.has(activeKey))activeKey=null;
  if(!activeKey||baseList.length<=1)return baseList;
  const idx=baseList.findIndex(c=>c.key===activeKey);
  if(idx<=0)return baseList;
  return [baseList[idx],...baseList.slice(0,idx),...baseList.slice(idx+1)];
 };
 const ownedTransport=fetchImpl==null?createKeepAliveFetch():null;
 const transport=fetchImpl??ownedTransport;
 const verified=new WeakMap();let mailCursor=null;
 // Central names an agent by its registration id; this installation may know the same agent by a local handle. The last authenticated roster is the only map between them.
 const localHandles=new Map();
 let registeredSet=null,cachedRosterRows=[],lastRosterAt=0,lastLocalCapsHash=null,lastAcceptedCapsHash=null,rosterDirty=false,lastHydratedUnboundKey=null,ackUnsupported=false,nackUnsupported=false;
 const hashJson=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
 const stamp=page=>JSON.stringify(page);
 const remember=(page,previous)=>verified.set(page,{previous:previous??null,stamp:stamp(page)});
 const validatePage=(page,previous)=>{const proof=verified.get(page);return !!proof&&proof.previous===(previous??null)&&proof.stamp===stamp(page);};
 const endpointFor=(cred,name)=>{const url=new URL(cred.base);url.pathname=url.pathname.replace(/\/runtime\/event$/,'/runtime/agentmail/'+name);url.search='';return url;};
 const headersFor=cred=>({'authorization':'Bearer '+cred.token,'x-nlc-installation-principal-digest':cred.digest,'x-nlc-agentmail-receiver':receiver});
 async function post(name,input,signal){
  const list=candidateList();
  for(let i=0;i<list.length;i++){
   const cred=list[i];
   if(signal?.aborted)throw signal.reason;
   const response=await transport(endpointFor(cred,name),{method:'POST',headers:{...headersFor(cred),'content-type':'application/json'},body:JSON.stringify(input),signal});
   if(signal?.aborted)throw signal.reason;
   if(!response.ok){
    let rawText='',why='',reason='';
    try{rawText=(await response.text?.())||'';const j=JSON.parse(rawText);why=typeof j?.error==='string'?j.error.slice(0,100):'';reason=typeof j?.reason==='string'?j.reason.slice(0,40):'';}catch{}
    if((isAuthRejection(response.status,rawText)||(response.status===403&&name==='roster'))&&i+1<list.length){
     if(activeKey===cred.key)activeKey=null;
     continue;
    }
    throw Object.assign(Error('Authenticated mail '+name+' refused (HTTP '+response.status+(why?': '+why:'')+')'),{status:response.status,...(response.status>=500||response.status===429?{transient:true}:{}),...(reason?{reason}:{})});
   }
   activeKey=cred.key;
   const text=await response.text();if(signal?.aborted)throw signal.reason;if(Buffer.byteLength(text)>maxBytes)throw Error('Mail response exceeds page bound');return JSON.parse(text);
  }
  throw Error('Existing HTTPS installation credential required');
 }
 async function sessionBindings(sessionIds,signal){
  const list=candidateList();
  const clean=Array.isArray(sessionIds)&&sessionIds.length>0?sessionIds.filter(id=>typeof id==='string'&&id.length>0).slice(0,200):[];
  for(let i=0;i<list.length;i++){
   const cred=list[i];
   if(signal?.aborted)throw signal.reason;
   const url=endpointFor(cred,'session-bindings');
   if(clean.length)url.searchParams.set('sessionIds',clean.join(','));
   const response=await transport(url,{method:'GET',headers:headersFor(cred),signal});
   if(signal?.aborted)throw signal.reason;
   if(response.status===404){try{await response.text?.();}catch{}activeKey=cred.key;return {ok:false,unsupported:true,bindings:[]};}
   if(response.status===403){
    let rawText='',why='';
    try{rawText=(await response.text?.())||'';const j=JSON.parse(rawText);why=typeof j?.error==='string'?j.error.slice(0,100):'';}catch{}
    if(isAuthRejection(403,rawText)){
     if(i+1<list.length){if(activeKey===cred.key)activeKey=null;continue;}
     throw Object.assign(Error('Authenticated mail session-bindings refused (HTTP 403'+(why?': '+why:'')+')'),{status:403});
    }
    return {ok:false,unsupported:true,bindings:[]};
   }
   if(!response.ok){
    let rawText='',why='';
    try{rawText=(await response.text?.())||'';const j=JSON.parse(rawText);why=typeof j?.error==='string'?j.error.slice(0,100):'';}catch{}
    if(response.status===401&&i+1<list.length){
     if(activeKey===cred.key)activeKey=null;
     continue;
    }
    throw Object.assign(Error('Authenticated mail session-bindings refused (HTTP '+response.status+(why?': '+why:'')+')'),{status:response.status,...(response.status>=500||response.status===429?{transient:true}:{})});
   }
   activeKey=cred.key;
   const text=await response.text();if(signal?.aborted)throw signal.reason;if(Buffer.byteLength(text)>maxBytes)throw Error('Mail response exceeds page bound');
   const parsed=JSON.parse(text);
   return {ok:parsed?.ok!==false,at:parsed?.at??null,bindings:Array.isArray(parsed?.bindings)?parsed.bindings:[]};
  }
  throw Error('Existing HTTPS installation credential required');
 }
 function invalidateRoster(){rosterDirty=true;}
 function getCachedRoster(){return cachedRosterRows.slice();}
 async function fetchRoster(signal){
  const roster=await post('roster',{},signal);
  if(!Array.isArray(roster.recipients))throw Error('Registered installation roster unavailable');
  const live=roster.recipients.filter(row=>row.retired!==true);
  cachedRosterRows=live.map(row=>({id:row.id,name:typeof row.name==='string'&&row.name.trim()?row.name.trim():(typeof row.displayName==='string'&&row.displayName.trim()?row.displayName.trim():row.id),agentHandle:row.agentHandle||null,runtime:row.runtime||null}));
  registeredSet=new Set(live.flatMap(row=>[row.id,row.agentHandle,...(Array.isArray(row.localHandles)?row.localHandles:[])].filter(id=>typeof id==='string')));
  localHandles.clear();for(const row of live)localHandles.set(row.id,[...new Set([row.agentHandle,...(Array.isArray(row.localHandles)?row.localHandles:[])].filter(h=>typeof h==='string'&&h&&h!==row.id))]);
  lastRosterAt=now();
  rosterDirty=false;
  return live;
 }
 async function sessionLeases(signal){
  const list=candidateList();
  for(let i=0;i<list.length;i++){
   const cred=list[i];
   if(signal?.aborted)throw signal.reason;
   const url=endpointFor(cred,'session-lease');
   const response=await transport(url,{method:'GET',headers:headersFor(cred),signal});
   if(signal?.aborted)throw signal.reason;
   if(response.status===404){try{await response.text?.();}catch{}activeKey=cred.key;return {ok:false,unsupported:true,leases:[]};}
   if(response.status===403){
    let rawText='',why='';
    try{rawText=(await response.text?.())||'';const j=JSON.parse(rawText);why=typeof j?.error==='string'?j.error.slice(0,100):'';}catch{}
    if(isAuthRejection(403,rawText)){
     if(i+1<list.length){if(activeKey===cred.key)activeKey=null;continue;}
     throw Object.assign(Error('Authenticated mail session-lease refused (HTTP 403'+(why?': '+why:'')+')'),{status:403});
    }
    return {ok:false,unsupported:true,leases:[]};
   }
   if(!response.ok){
    let rawText='',why='';
    try{rawText=(await response.text?.())||'';const j=JSON.parse(rawText);why=typeof j?.error==='string'?j.error.slice(0,100):'';}catch{}
    if(response.status===401&&i+1<list.length){if(activeKey===cred.key)activeKey=null;continue;}
    throw Object.assign(Error('Authenticated mail session-lease refused (HTTP '+response.status+(why?': '+why:'')+')'),{status:response.status,...(response.status>=500||response.status===429?{transient:true}:{})});
   }
   activeKey=cred.key;
   const text=await response.text();if(signal?.aborted)throw signal.reason;if(Buffer.byteLength(text)>maxBytes)throw Error('Mail response exceeds page bound');
   const parsed=JSON.parse(text);
   const leases=Array.isArray(parsed?.leases)?parsed.leases:(parsed?.lease?[parsed.lease]:[]);
   return {ok:parsed?.ok!==false,leases};
  }
  throw Error('Existing HTTPS installation credential required');
 }
 async function switchWakeLease({agentId,sessionId,runtime}={},signal){
  return post('session-lease',{action:'acquire',agentId,sessionId,...(runtime?{runtime}:{})},signal);
 }
 async function bindSession({sessionId,agentId,runtime,switchWake=true}={},signal){
  return post('bind-session',{sessionId,agentId,...(runtime?{runtime}:{}),switchWake:Boolean(switchWake)},signal);
 }
 async function catchUp({cursor,signal,limit=128}){let unreadableSeen=false,declared,declaredHash=null,sendCapabilities=false;
  if(typeof capabilities==='function'){
   let localCaps=capabilities();
   let localHash=hashJson(localCaps);
   const rawUnbound=typeof unboundSessionIds==='function'?unboundSessionIds():[];
   const unbound=Array.isArray(rawUnbound)?rawUnbound.filter(id=>typeof id==='string'&&id):[];
   const unboundKey=unbound.length?[...unbound].sort().join(','):'';
   const isInitialOrDirty=registeredSet===null||rosterDirty;
   const needRoster=isInitialOrDirty||localHash!==lastLocalCapsHash||(now()-lastRosterAt)>=rosterRefreshMs;
   if(needRoster){
    // Native local contacts may predate Central registration. Only the current
    // authenticated installation roster may advertise Central mail channels.
    const live=await fetchRoster(signal);
    let bindingsChanged=false,sessionBindingsApplied=false;
    if(typeof onSessionBindings==='function'&&(isInitialOrDirty||(unboundKey&&unboundKey!==lastHydratedUnboundKey))){
     try{
      const res=await sessionBindings(unbound.length?unbound:null,signal);
      lastHydratedUnboundKey=unboundKey;
      if(res.ok&&!res.unsupported){
       sessionBindingsApplied=true;
       if(await onSessionBindings(res.bindings)===true)bindingsChanged=true;
      }
     }catch(err){if(signal?.aborted)throw signal.reason;}
    }
    if(typeof onRoster==='function'){
     try{if(await onRoster(live,{sessionBindingsApplied})===true)bindingsChanged=true;}catch{}
    }
    if(bindingsChanged){
     localCaps=capabilities();
     localHash=hashJson(localCaps);
    }
    lastLocalCapsHash=localHash;
   }else if(typeof onSessionBindings==='function'&&unboundKey&&unboundKey!==lastHydratedUnboundKey){
    try{
     const res=await sessionBindings(unbound,signal);
     lastHydratedUnboundKey=unboundKey;
     if(res.ok&&!res.unsupported&&await onSessionBindings(res.bindings)===true){
      localCaps=capabilities();
      localHash=hashJson(localCaps);
      if(localCaps.some(row=>!registeredSet.has(row.id)))await fetchRoster(signal);
      lastLocalCapsHash=localHash;
     }
    }catch(err){if(signal?.aborted)throw signal.reason;}
   }
   declared=localCaps.filter(row=>registeredSet.has(row.id));
   declaredHash=hashJson(declared);
   sendCapabilities=declaredHash!==lastAcceptedCapsHash;
  }
  for(let scans=0;scans<128;scans++){
   const page=await post('catchup',{cursor,limit,mailCursor,...(sendCapabilities&&declared!==undefined?{capabilities:declared}:{})},signal);
   if(signal?.aborted)throw signal.reason;
   if(sendCapabilities){lastAcceptedCapsHash=declaredHash;sendCapabilities=false;}
   mailCursor=page.mailReconcile?.cursor??null;const unreadable=page.mailReconcile?.unreadable;if(Array.isArray(unreadable)?unreadable.length>0:Boolean(unreadable))unreadableSeen=true;
   if(page.mailReconcile?.hasMore&&page.cursor===cursor&&page.scanned===0)continue;
   if(page.mailReconcile?.hasMore)page.hasMore=true;
   if(unreadableSeen)page.mailReconcile={...page.mailReconcile,unreadable:true};remember(page,cursor);return page;
  }
  throw Error('Mail reconciliation cycle bound exceeded');
 }
 async function* stream({cursor,signal,maxStreamMs}={}){
  const effectiveMaxMs=maxStreamMs!==undefined?maxStreamMs:streamMaxMs;
  const lifetimeController=new AbortController();
  let lifetimeTimer=null;
  if(Number.isFinite(effectiveMaxMs)&&effectiveMaxMs>0){
   lifetimeTimer=setTimeout(()=>{
    lifetimeTimer=null;
    lifetimeController.abort(Object.assign(Error('Stream max lifetime reached'),{code:'MAX_STREAM_LIFETIME',transient:true}));
   },Math.min(effectiveMaxMs,2147483647));
   if(typeof lifetimeTimer.unref==='function')lifetimeTimer.unref();
  }
  const effectiveSignal=signal?AbortSignal.any([signal,lifetimeController.signal]):lifetimeController.signal;
  let response=null,activeCred=null,completed=false;
  try{
   const list=candidateList();
   for(let i=0;i<list.length;i++){
    const cred=list[i];
    if(effectiveSignal.aborted)throw effectiveSignal.reason;
    const candidateResp=await transport(endpointFor(cred,'stream'),{headers:{...headersFor(cred),...(cursor?{'last-event-id':cursor}:{})},signal:effectiveSignal});
    if(effectiveSignal.aborted)throw effectiveSignal.reason;
    if(candidateResp.ok&&candidateResp.body?.[Symbol.asyncIterator]){
     activeKey=cred.key;
     activeCred=cred;
     response=candidateResp;
     break;
    }
    let authRejected=false;
    if(!candidateResp.ok&&candidateResp.status===401){
     authRejected=true;
     try{if(typeof candidateResp.body?.cancel==='function')await candidateResp.body.cancel();else await candidateResp.text?.();}catch{}
    }else if(!candidateResp.ok&&candidateResp.status===403&&i+1<list.length){
     let errText='';
     try{if(typeof candidateResp.text==='function')errText=(await candidateResp.text())||'';else if(typeof candidateResp.body?.cancel==='function')await candidateResp.body.cancel();}catch{}
     authRejected=isAuthRejection(403,errText)||/Installation mail request refused/i.test(errText);
    }else{
     try{if(typeof candidateResp.body?.cancel==='function')await candidateResp.body.cancel();else await candidateResp.text?.();}catch{}
    }
    if(authRejected&&i+1<list.length){
     if(activeKey===cred.key)activeKey=null;
     continue;
    }
    throw Object.assign(Error('Authenticated mail stream unavailable'+(!candidateResp.ok&&candidateResp.status?' (HTTP '+candidateResp.status+')':'')),!candidateResp.ok&&candidateResp.status?{status:candidateResp.status}:{});
   }
   if(!response)throw Error('Authenticated mail stream unavailable');
   const decoder=new TextDecoder();let buffer='',previous=cursor??null;
   const iter=response.body[Symbol.asyncIterator]();
   let onAbortStream=null;
   const abortPromise=new Promise((_,rej)=>{
    onAbortStream=()=>rej(effectiveSignal.reason);
    if(effectiveSignal.aborted)onAbortStream();
    else effectiveSignal.addEventListener('abort',onAbortStream,{once:true});
   });
   abortPromise.catch(()=>{});
   try{
    while(true){
     if(effectiveSignal.aborted)throw effectiveSignal.reason;
     const nextPromise=iter.next();
     nextPromise.catch(()=>{});
     const step=await Promise.race([nextPromise,abortPromise]);
     if(effectiveSignal.aborted)throw effectiveSignal.reason;
     if(step.done)break;
     const bytes=step.value;
     buffer=(buffer+decoder.decode(bytes,{stream:true})).replace(/\r\n/g,'\n');
     let end;while((end=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);if(Buffer.byteLength(frame)>maxBytes)throw Error('Mail stream frame exceeds bound');if(!frame)continue;
      const fields={};for(const line of frame.split('\n')){if(!line||line.startsWith(':'))continue;const colon=line.indexOf(':');if(colon>=0){const name=line.slice(0,colon),value=line.slice(colon+1).replace(/^ /,'');if(fields[name]!==undefined)throw Error('Duplicate mail stream field');fields[name]=value;}}
      if(!Object.keys(fields).length)continue;
      if(OUT_OF_BAND_EVENTS.has(fields.event)){
       if(typeof onStreamEvent==='function'){
        let data=null;
        if(fields.data){try{data=JSON.parse(fields.data);}catch{data=null;}}
        try{const maybe=onStreamEvent({event:fields.event,id:fields.id??null,data,origin:activeCred?.base?.origin??null});if(maybe&&typeof maybe.then==='function')maybe.catch(()=>{});}catch{}
       }
       continue;
      }
      if(fields.event!=='mail'||!fields.data||!fields.id)throw Error('Invalid mail stream frame');const page=JSON.parse(fields.data);if(page.cursor!==fields.id)throw Error('Mail stream cursor mismatch');
      remember(page,previous);yield page;previous=page.cursor;
     }
     if(Buffer.byteLength(buffer)>maxBytes)throw Error('Mail stream frame exceeds bound');
    }
    buffer+=decoder.decode();if(buffer.trim())throw Error('Truncated mail stream frame');
    completed=true;
   }finally{
    if(!completed&&typeof iter.return==='function'){
     try{Promise.resolve(iter.return()).catch(()=>{});}catch{}
    }
    if(onAbortStream)effectiveSignal.removeEventListener('abort',onAbortStream);
   }
  }catch(err){
   if(!signal?.aborted&&!lifetimeController.signal.aborted){
    try{ownedTransport?.reset?.();}catch{}
   }
   throw err;
  }finally{
   if(lifetimeTimer!==null){clearTimeout(lifetimeTimer);lifetimeTimer=null;}
   if(!completed&&response?.body&&typeof response.body.cancel==='function'){
    try{response.body.cancel(effectiveSignal.aborted?effectiveSignal.reason:undefined);}catch{}
   }
  }
 }
 const isRouteUnsupported=err=>Boolean(err&&((err.status===404&&err.reason!=='mail_gone')||err.status===405||(err.status===403&&err.reason==='route_unavailable')));
 const mapNackToBlockedReason=reason=>{const r=String(reason||'').trim().toLowerCase();if(['no_live_session','agent_cannot_start_turn','sign_in_expired','payment_required','other'].includes(r))return r;return 'other';};
 const blockedFn=(input={},signalOrMeta=undefined)=>{const isSignal=Boolean(signalOrMeta&&typeof signalOrMeta==='object'&&('aborted' in signalOrMeta||typeof signalOrMeta.addEventListener==='function'));const signal=isSignal?signalOrMeta:signalOrMeta?.signal;const meta=!isSignal&&signalOrMeta&&typeof signalOrMeta==='object'?signalOrMeta:{};const runtime=sanitizeDiagToken(input.runtime??meta.runtime,64),wakeMethod=sanitizeDiagToken(input.wakeMethod??meta.wakeMethod,48),detail=sanitizeBlockedDetail(input.detail??meta.detail,160);return post('blocked',{recipientId:input.recipientId,reason:input.reason,clear:Boolean(input.clear),...(runtime?{runtime}:{}),...(wakeMethod?{wakeMethod}:{}),...(detail?{detail}:{})},signal);};
 const receivedFn=(row,signal)=>post('delivery-receipt',{...row,source:'native-history'},signal);
 async function deliveryAck(row,signal){
  if(ackUnsupported)return receivedFn(row,signal);
  try{return await post('delivery-ack',{...row,source:'native-history'},signal);}
  catch(err){if(isRouteUnsupported(err)){ackUnsupported=true;return receivedFn(row,signal);}throw err;}
 }
 async function deliveryNack(input={},signalOrMeta=undefined){
  const isSignal=Boolean(signalOrMeta&&typeof signalOrMeta==='object'&&('aborted' in signalOrMeta||typeof signalOrMeta.addEventListener==='function'));
  const signal=isSignal?signalOrMeta:signalOrMeta?.signal;
  const meta=!isSignal&&signalOrMeta&&typeof signalOrMeta==='object'?signalOrMeta:{};
  const fallbackToBlocked=meta.fallbackToBlocked!==false;
  const reason=sanitizeDiagToken(input.reason??meta.reason,64)||'delivery_nack';
  const runtime=sanitizeDiagToken(input.runtime??meta.runtime,64);
  const wakeMethod=sanitizeDiagToken(input.wakeMethod??meta.wakeMethod,48);
  const detail=sanitizeBlockedDetail(input.detail??meta.detail,160);
  const fallback=()=>fallbackToBlocked
   ?blockedFn({recipientId:input.recipientId,reason:mapNackToBlockedReason(reason),clear:false},{signal,runtime,wakeMethod,detail})
   :Promise.resolve({ok:false,unsupported:true});
  if(nackUnsupported)return fallback();
  try{
   return await post('delivery-nack',{
    recipientId:input.recipientId,
    ...(typeof input.filename==='string'&&input.filename?{filename:input.filename}:{}),
    ...(typeof input.digest==='string'&&input.digest?{digest:input.digest}:{}),
    ...(typeof input.messageId==='string'&&input.messageId?{messageId:input.messageId}:{}),
    reason,
    ...(runtime?{runtime}:{}),
    ...(wakeMethod?{wakeMethod}:{}),
    ...(detail?{detail}:{}),
   },signal);
  }catch(err){
   if(isRouteUnsupported(err)){nackUnsupported=true;return fallback();}
   throw err;
  }
 }
 function reloadCredentials(){activeKey=null;rosterDirty=true;}
 return {admit,catchUp,stream,validatePage,sessionBindings,sessionLeases,switchWakeLease,bindSession,fetchRoster,getCachedRoster,invalidateRoster,reloadCredentials,resetTransport:()=>ownedTransport?.reset?.(),blocked:blockedFn,deliveryAck,deliveryNack,localHandlesFor:id=>localHandles.get(id)||[],close:()=>ownedTransport?.close?.(),
  admitNotification:(id,row,page,previous)=>validatePage(page,previous)&&page.events.some(event=>event.recipientId===id&&event.eventId===row.eventId&&event.cursor===row.cursor&&event.filename===row.filename&&event.digest===row.digest&&(event.mode??'agentmail')===(row.mode??'agentmail')&&event.expiresAt===row.expiresAt),
  admitOriginal:async(row,content,signal)=>(await post('cross/admit',{recipientId:row.recipientId,messageId:content.crossMail.messageId,conversation:content.crossMail.conversation,digest:content.crossMail.digest},signal)).allowed===true,
  received:receivedFn,
  controlReply:async({control,body},signal)=>{if(control!=='central-only')throw Error('No Central reply route for the '+control+' control post');return post('central-only-result',body,signal);},
  content:(()=>{const held=new Map();return async(row,signal)=>{const key=[row?.recipientId,row?.filename,row?.digest].join('|');const cached=held.get(key);if(cached){if(cached.expiresAt>now())throw cached.error;held.delete(key);}try{return await post('content',row,signal);}catch(error){const permanent=error&&(error.reason==='recipient_refused'||error.reason==='mail_gone');const refusal=error&&(error.status===403||error.status===404||error.status===410);if(permanent||refusal){if(held.size>=1000){const t=now();for(const [k,v]of held)if(v.expiresAt<=t)held.delete(k);if(held.size>=1000)held.delete(held.keys().next().value);}held.set(key,{error,expiresAt:permanent?Infinity:now()+refusalCacheTtlMs});}throw error;}};})(),committed:(row,signal)=>post('committed',row,signal),roster:signal=>post('roster',{},signal)};
}
module.exports={createProvider,createKeepAliveFetch};
