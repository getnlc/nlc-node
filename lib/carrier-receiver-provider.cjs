'use strict';
const http=require('node:http'),https=require('node:https'),crypto=require('node:crypto');

// SEA-safe persistent keep-alive HTTP/HTTPS transport built on Node's core http/https modules.
// Unlike globalThis.fetch (undici's 4s keepAliveTimeout), free sockets stay pooled across 30s-180s idle gaps without TIME_WAIT churn.
function createKeepAliveFetch({keepAliveMsecs=30000,maxSockets=6,maxFreeSockets=4,freeSocketTimeoutMs=180000}={}){
 const httpAgent=new http.Agent({keepAlive:true,keepAliveMsecs,maxSockets,maxFreeSockets,timeout:freeSocketTimeoutMs});
 const httpsAgent=new https.Agent({keepAlive:true,keepAliveMsecs,maxSockets,maxFreeSockets,timeout:freeSocketTimeoutMs});
 function keepAliveFetch(input,init={}){
  const url=input instanceof URL?input:new URL(String(input));
  const method=String(init.method||'GET').toUpperCase();
  const signal=init.signal;
  if(signal?.aborted)return Promise.reject(signal.reason);
  const bodyBuf=init.body==null?null:(Buffer.isBuffer(init.body)?init.body:Buffer.from(String(init.body),'utf8'));
  const headers={...(init.headers||{})};
  if(bodyBuf!==null&&headers['content-length']===undefined&&headers['Content-Length']===undefined)headers['content-length']=String(bodyBuf.length);
  const isHttps=url.protocol==='https:';
  const mod=isHttps?https:http;
  const agent=isHttps?httpsAgent:httpAgent;
  return new Promise((resolve,reject)=>{
   let settled=false,activeRes=null;
   const req=mod.request(url,{method,headers,agent},(res)=>{
    activeRes=res;
    // Long-lived SSE streams must not inherit a short socket idle timeout.
    req.setTimeout(0);
    if(typeof res.setTimeout==='function')res.setTimeout(0);
    const cleanup=()=>{if(signal)signal.removeEventListener('abort',onAbort);};
    res.once('end',cleanup);res.once('close',cleanup);res.once('error',cleanup);
    const status=res.statusCode||0;
    const cancel=()=>{
     cleanup();
     if(!res.readableEnded||!res.complete){
      if(!res.destroyed)res.destroy();
      if(!req.destroyed)req.destroy();
     }
    };
    const bodyIterable={
     async *[Symbol.asyncIterator](){
      if(signal?.aborted){cancel();throw signal.reason;}
      if(res.destroyed)throw res.errored||Error('Response stream closed');
      try{
       for await(const chunk of res){
        if(signal?.aborted)throw signal.reason;
        yield chunk;
       }
       if(signal?.aborted)throw signal.reason;
      }catch(err){
       if(signal?.aborted)throw signal.reason;
       throw err;
      }finally{
       cancel();
      }
     },
     cancel,
    };
    const text=()=>new Promise((resText,rejText)=>{
     if(signal?.aborted){cancel();return rejText(signal.reason);}
     if(res.destroyed)return rejText(res.errored||Error('Response stream closed'));
     let done=false;
     const finish=(err,val)=>{if(done)return;done=true;cleanup();if(err)rejText(err);else resText(val);};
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
    const reason=signal.reason;
    if(activeRes&&!activeRes.destroyed)activeRes.destroy(reason);
    if(!req.destroyed)req.destroy(reason);
    if(!settled){settled=true;reject(reason);}
   };
   if(signal)signal.addEventListener('abort',onAbort,{once:true});
   req.once('error',err=>{
    if(signal)signal.removeEventListener('abort',onAbort);
    if(!settled){settled=true;reject(signal?.aborted?signal.reason:err);}
   });
   if(bodyBuf!==null)req.end(bodyBuf);
   else req.end();
  });
 }
 keepAliveFetch.close=()=>{try{httpAgent.destroy();}catch{}try{httpsAgent.destroy();}catch{}};
 return keepAliveFetch;
}

function createProvider({credential,fetchImpl,admit,receiver='desktop',capabilities,maxBytes=256*1024,refusalCacheTtlMs=10*60*1000,rosterRefreshMs=15*60*1000,now=Date.now}){
 const token=credential?.installationToken||credential?.runtimeInstallationToken||credential?.NLC_CENTRAL_INSTALLATION_TOKEN;
 const digest=credential?.localPrincipalDigest||credential?.NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST;
 const base=new URL(credential?.runtimeExchangeUrl||credential?.NLC_CENTRAL_RUNTIME_EXCHANGE_URL);
 if(base.protocol!=='https:'||!token||!/^[a-f0-9]{64}$/i.test(digest)||!base.pathname.endsWith('/runtime/event')||typeof admit!=='function')throw Error('Existing HTTPS installation credential required');
 const ownedTransport=fetchImpl==null?createKeepAliveFetch():null;
 const transport=fetchImpl??ownedTransport;
 const verified=new WeakMap();let mailCursor=null;
 // Central names an agent by its registration id; this installation may know the same agent by a local handle. The last authenticated roster is the only map between them.
 const localHandles=new Map();
 let registeredSet=null,lastRosterAt=0,lastLocalCapsHash=null,lastAcceptedCapsHash=null;
 const hashJson=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
 const stamp=page=>JSON.stringify(page);
 const remember=(page,previous)=>verified.set(page,{previous:previous??null,stamp:stamp(page)});
 const validatePage=(page,previous)=>{const proof=verified.get(page);return !!proof&&proof.previous===(previous??null)&&proof.stamp===stamp(page);};
 const endpoint=name=>{const url=new URL(base);url.pathname=url.pathname.replace(/\/runtime\/event$/,'/runtime/agentmail/'+name);url.search='';return url;};
 const headers={'authorization':'Bearer '+token,'x-nlc-installation-principal-digest':digest,'x-nlc-agentmail-receiver':receiver};
 async function post(name,input,signal){
  if(signal?.aborted)throw signal.reason;
  const response=await transport(endpoint(name),{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(input),signal});
  if(signal?.aborted)throw signal.reason;
  if(!response.ok){let why='',reason='';try{const j=JSON.parse(await response.text());why=typeof j?.error==='string'?j.error.slice(0,100):'';reason=typeof j?.reason==='string'?j.reason.slice(0,40):'';}catch{}throw Object.assign(Error('Authenticated mail '+name+' refused (HTTP '+response.status+(why?': '+why:'')+')'),{status:response.status,...(response.status>=500||response.status===429?{transient:true}:{}),...(reason?{reason}:{})});}
  const text=await response.text();if(signal?.aborted)throw signal.reason;if(Buffer.byteLength(text)>maxBytes)throw Error('Mail response exceeds page bound');return JSON.parse(text);
 }
 async function catchUp({cursor,signal,limit=128}){let unreadableSeen=false,declared,declaredHash=null,sendCapabilities=false;
  if(typeof capabilities==='function'){
   const localCaps=capabilities();
   const localHash=hashJson(localCaps);
   const needRoster=registeredSet===null||localHash!==lastLocalCapsHash||(now()-lastRosterAt)>=rosterRefreshMs;
   if(needRoster){
    // Native local contacts may predate Central registration. Only the current
    // authenticated installation roster may advertise Central mail channels.
    const roster=await post('roster',{},signal);
    if(!Array.isArray(roster.recipients))throw Error('Registered installation roster unavailable');
    const live=roster.recipients.filter(row=>row.retired!==true);
    registeredSet=new Set(live.flatMap(row=>[row.id,row.agentHandle,...(Array.isArray(row.localHandles)?row.localHandles:[])].filter(id=>typeof id==='string')));
    localHandles.clear();for(const row of live)localHandles.set(row.id,[...new Set([row.agentHandle,...(Array.isArray(row.localHandles)?row.localHandles:[])].filter(h=>typeof h==='string'&&h&&h!==row.id))]);
    lastRosterAt=now();
    lastLocalCapsHash=localHash;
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
 async function* stream({cursor,signal}){
  const response=await transport(endpoint('stream'),{headers:{...headers,...(cursor?{'last-event-id':cursor}:{})},signal});
  if(!response.ok||!response.body?.[Symbol.asyncIterator]){
   try{if(typeof response.body?.cancel==='function')await response.body.cancel();else await response.text?.();}catch{}
   throw Error('Authenticated mail stream unavailable');
  }
  const decoder=new TextDecoder();let buffer='',previous=cursor??null;
  for await(const bytes of response.body){
   buffer=(buffer+decoder.decode(bytes,{stream:true})).replace(/\r\n/g,'\n');
   let end;while((end=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);if(Buffer.byteLength(frame)>maxBytes)throw Error('Mail stream frame exceeds bound');if(!frame||frame.startsWith(':'))continue;
    const fields={};for(const line of frame.split('\n')){const colon=line.indexOf(':');if(colon>=0){const name=line.slice(0,colon),value=line.slice(colon+1).replace(/^ /,'');if(fields[name]!==undefined)throw Error('Duplicate mail stream field');fields[name]=value;}}
    if(fields.event!=='mail'||!fields.data||!fields.id)throw Error('Invalid mail stream frame');const page=JSON.parse(fields.data);if(page.cursor!==fields.id)throw Error('Mail stream cursor mismatch');
    remember(page,previous);yield page;previous=page.cursor;
   }
   if(Buffer.byteLength(buffer)>maxBytes)throw Error('Mail stream frame exceeds bound');
  }
  buffer+=decoder.decode();if(buffer.trim())throw Error('Truncated mail stream frame');
 }
 return {admit,catchUp,stream,validatePage,localHandlesFor:id=>localHandles.get(id)||[],close:()=>ownedTransport?.close?.(),
  admitNotification:(id,row,page,previous)=>validatePage(page,previous)&&page.events.some(event=>event.recipientId===id&&event.eventId===row.eventId&&event.cursor===row.cursor&&event.filename===row.filename&&event.digest===row.digest&&(event.mode??'agentmail')===(row.mode??'agentmail')&&event.expiresAt===row.expiresAt),
  admitOriginal:async(row,content,signal)=>(await post('cross/admit',{recipientId:row.recipientId,messageId:content.crossMail.messageId,conversation:content.crossMail.conversation,digest:content.crossMail.digest},signal)).allowed===true,
  received:(row,signal)=>post('delivery-receipt',{...row,source:'native-history'},signal),
  controlReply:async({control,body},signal)=>{if(control!=='central-only')throw Error('No Central reply route for the '+control+' control post');return post('central-only-result',body,signal);},
  content:(()=>{const held=new Map();return async(row,signal)=>{const key=[row?.recipientId,row?.filename,row?.digest].join('|');const cached=held.get(key);if(cached){if(cached.expiresAt>now())throw cached.error;held.delete(key);}try{return await post('content',row,signal);}catch(error){const permanent=error&&(error.reason==='recipient_refused'||error.reason==='mail_gone');const refusal=error&&(error.status===403||error.status===404||error.status===410);if(permanent||refusal){if(held.size>=1000){const t=now();for(const [k,v]of held)if(v.expiresAt<=t)held.delete(k);if(held.size>=1000)held.delete(held.keys().next().value);}held.set(key,{error,expiresAt:permanent?Infinity:now()+refusalCacheTtlMs});}throw error;}};})(),committed:(row,signal)=>post('committed',row,signal),roster:signal=>post('roster',{},signal)};
}
module.exports={createProvider,createKeepAliveFetch};
