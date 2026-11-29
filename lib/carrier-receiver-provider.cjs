'use strict';
function createProvider({credential,fetchImpl=globalThis.fetch,admit,receiver='desktop',capabilities,maxBytes=256*1024}){
 const token=credential?.installationToken||credential?.runtimeInstallationToken||credential?.NLC_CENTRAL_INSTALLATION_TOKEN;
 const digest=credential?.localPrincipalDigest||credential?.NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST;
 const base=new URL(credential?.runtimeExchangeUrl||credential?.NLC_CENTRAL_RUNTIME_EXCHANGE_URL);
 if(base.protocol!=='https:'||!token||!/^[a-f0-9]{64}$/i.test(digest)||!base.pathname.endsWith('/runtime/event')||typeof admit!=='function')throw Error('Existing HTTPS installation credential required');
 const verified=new WeakMap();let mailCursor=null;
 // Central names an agent by its registration id; this installation may know the same agent by a local handle. The last authenticated roster is the only map between them.
 const localHandles=new Map();
 const stamp=page=>JSON.stringify(page);
 const remember=(page,previous)=>verified.set(page,{previous:previous??null,stamp:stamp(page)});
 const validatePage=(page,previous)=>{const proof=verified.get(page);return !!proof&&proof.previous===(previous??null)&&proof.stamp===stamp(page);};
 const endpoint=name=>{const url=new URL(base);url.pathname=url.pathname.replace(/\/runtime\/event$/,'/runtime/agentmail/'+name);url.search='';return url;};
 const headers={'authorization':'Bearer '+token,'x-nlc-installation-principal-digest':digest,'x-nlc-agentmail-receiver':receiver};
 async function post(name,input,signal){
  if(signal?.aborted)throw signal.reason;
  const response=await fetchImpl(endpoint(name),{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(input),signal});
  if(signal?.aborted)throw signal.reason;
  if(!response.ok){let why='',reason='';try{const j=JSON.parse(await response.text());why=typeof j?.error==='string'?j.error.slice(0,100):'';reason=typeof j?.reason==='string'?j.reason.slice(0,40):'';}catch{}throw Object.assign(Error('Authenticated mail '+name+' refused (HTTP '+response.status+(why?': '+why:'')+')'),{status:response.status,...(response.status>=500||response.status===429?{transient:true}:{}),...(reason?{reason}:{})});}
  const text=await response.text();if(signal?.aborted)throw signal.reason;if(Buffer.byteLength(text)>maxBytes)throw Error('Mail response exceeds page bound');return JSON.parse(text);
 }
 async function catchUp({cursor,signal,limit=128}){let unreadableSeen=false,declared;
  if(typeof capabilities==='function'){
   // Native local contacts may predate Central registration. Only the current
   // authenticated installation roster may advertise Central mail channels.
   const roster=await post('roster',{},signal);
   if(!Array.isArray(roster.recipients))throw Error('Registered installation roster unavailable');
   const live=roster.recipients.filter(row=>row.retired!==true),registered=new Set(live.flatMap(row=>[row.id,row.agentHandle,...(Array.isArray(row.localHandles)?row.localHandles:[])].filter(id=>typeof id==='string')));
   localHandles.clear();for(const row of live)localHandles.set(row.id,[...new Set([row.agentHandle,...(Array.isArray(row.localHandles)?row.localHandles:[])].filter(h=>typeof h==='string'&&h&&h!==row.id))]);
   declared=capabilities().filter(row=>registered.has(row.id));
  }
  for(let scans=0;scans<128;scans++){
   const page=await post('catchup',{cursor,limit,mailCursor,...(declared!==undefined?{capabilities:declared}:{})},signal);if(signal?.aborted)throw signal.reason;mailCursor=page.mailReconcile?.cursor??null;const unreadable=page.mailReconcile?.unreadable;if(Array.isArray(unreadable)?unreadable.length>0:Boolean(unreadable))unreadableSeen=true;
   if(page.mailReconcile?.hasMore&&page.cursor===cursor&&page.scanned===0)continue;
   if(page.mailReconcile?.hasMore)page.hasMore=true;
   if(unreadableSeen)page.mailReconcile={...page.mailReconcile,unreadable:true};remember(page,cursor);return page;
  }
  throw Error('Mail reconciliation cycle bound exceeded');
 }
 async function* stream({cursor,signal}){
  const response=await fetchImpl(endpoint('stream'),{headers:{...headers,...(cursor?{'last-event-id':cursor}:{})},signal});
  if(!response.ok||!response.body?.[Symbol.asyncIterator])throw Error('Authenticated mail stream unavailable');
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
 return {admit,catchUp,stream,validatePage,localHandlesFor:id=>localHandles.get(id)||[],
  admitNotification:(id,row,page,previous)=>validatePage(page,previous)&&page.events.some(event=>event.recipientId===id&&event.eventId===row.eventId&&event.cursor===row.cursor&&event.filename===row.filename&&event.digest===row.digest&&(event.mode??'agentmail')===(row.mode??'agentmail')&&event.expiresAt===row.expiresAt),
  admitOriginal:async(row,content,signal)=>(await post('cross/admit',{recipientId:row.recipientId,messageId:content.crossMail.messageId,conversation:content.crossMail.conversation,digest:content.crossMail.digest},signal)).allowed===true,
  received:(row,signal)=>post('delivery-receipt',{...row,source:'native-history'},signal),
  controlReply:async({control,body},signal)=>{if(control!=='central-only')throw Error('No Central reply route for the '+control+' control post');return post('central-only-result',body,signal);},
  content:(()=>{const held=new Map();return async(row,signal)=>{const key=[row?.recipientId,row?.filename,row?.digest].join('|');if(held.has(key))throw held.get(key);try{return await post('content',row,signal);}catch(error){if(error&&(error.reason==='recipient_refused'||error.reason==='mail_gone')){if(held.size>=1000)held.clear();held.set(key,error);}throw error;}};})(),committed:(row,signal)=>post('committed',row,signal),roster:signal=>post('roster',{},signal)};
}
module.exports={createProvider};
