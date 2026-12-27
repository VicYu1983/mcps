import { readFileSync,mkdtempSync,rmSync,statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connection,browseInput,readInput,pathInput,subscribeInput } from './model.js'
import type { ClientSession,DataValue,ReferenceDescription,ExpandedNodeId } from 'node-opcua-client'
const quiet=()=>{}
console.log=quiet;console.info=quiet;console.debug=quiet;console.warn=quiet;console.error=quiet
const sdk=await import('node-opcua-client')
const {OPCUACertificateManager}=await import('node-opcua-certificate-manager')
const {OPCUAClient,SecurityPolicy,MessageSecurityMode,UserTokenType,AttributeIds,DataType,TimestampsToReturn,NodeClass,BrowseDirection,resolveNodeId}=sdk
const raw=JSON.parse(readFileSync(0,'utf8')) as {action:string;input:unknown}
const schema=({discover:connection,server_info:connection,browse:browseInput,read:readInput,resolve_path:pathInput,subscribe_once:subscribeInput} as const)[raw.action as 'discover']
function clip(v:unknown,depth=0):unknown {
 if(v===null||v===undefined)return null
 if(typeof v==='string')return v.slice(0,2048)
 if(typeof v==='number')return Number.isFinite(v)?v:null
 if(typeof v==='boolean')return v
 if(typeof v==='bigint')return v.toString()
 if(v instanceof Date)return Number.isNaN(v.valueOf())?null:v.toISOString()
 if(Buffer.isBuffer(v)||ArrayBuffer.isView(v)){const a=Array.from(v as unknown as ArrayLike<unknown>);return {items:a.slice(0,128).map(x=>clip(x,depth+1)),length:a.length,truncated:a.length>128}}
 if(depth>=3)return '[nested value omitted]'
 if(Array.isArray(v))return {items:v.slice(0,128).map(x=>clip(x,depth+1)),length:v.length,truncated:v.length>128}
 if(typeof v==='object')return Object.fromEntries(Object.entries(v).filter(([k])=>!/(password|secret|token|credential|private.?key)/i.test(k)).slice(0,30).map(([k,x])=>[k,clip(x,depth+1)]))
 return null
}
function value(d:DataValue){return {value:clip(d.value?.value),dataType:DataType[d.value?.dataType??0]??'Unknown',statusCode:d.statusCode.toString(),good:d.statusCode.isGood(),sourceTimestamp:clip(d.sourceTimestamp),serverTimestamp:clip(d.serverTimestamp)}}
function local(id:ExpandedNodeId){return !id.namespaceUri&&!id.serverIndex}
function ref(r:ReferenceDescription,depth:number){return {nodeId:r.nodeId.toString(),name:r.browseName.toString(),displayName:r.displayName.text?.slice(0,300)??null,nodeClass:NodeClass[r.nodeClass]??String(r.nodeClass),depth,local:local(r.nodeId)}}
function safeUrl(s:unknown){if(typeof s!=='string')return null;try{const u=new URL(s);return u.protocol+'//'+(u.username||u.password?'[redacted]@':'')+u.host+u.pathname+(u.search?'?[redacted]':'')}catch{return '[invalid URL]'}}
async function run() {
 if(!schema)throw Error('Unsupported action')
 // Validate the same bounded inputs at the process boundary.
 const i=schema.parse(raw.input) as ReturnType<typeof connection.parse>&Record<string,unknown>
 const secure=i.security==='Basic256Sha256'
 const user=process.env.OPCUA_USERNAME,pass=process.env.OPCUA_PASSWORD,existing=process.env.OPCUA_PKI_DIR
 if((user||pass)&&(!secure||!user||!pass||!existing)&&raw.action!=='discover')throw Error('Credentials need explicitly trusted Basic256Sha256 PKI; no plaintext fallback')
 if(secure&&(!existing||!path.isAbsolute(existing)||!statSync(existing).isDirectory()))throw Error('Basic256Sha256 requires an existing OPCUA_PKI_DIR with trusted server certificates')
 const temp=secure?null:mkdtempSync(path.join(os.tmpdir(),'mcps-opcua-'))
 const root=secure?existing!:temp!
 const manager=new OPCUACertificateManager({rootFolder:root,automaticallyAcceptUnknownCertificate:false})
 const client=OPCUAClient.create({applicationName:'mcps-readonly',connectionStrategy:{maxRetry:0,initialDelay:500,maxDelay:500},endpointMustExist:true,
   securityMode:secure?MessageSecurityMode.SignAndEncrypt:MessageSecurityMode.None,securityPolicy:secure?SecurityPolicy.Basic256Sha256:SecurityPolicy.None,
   clientCertificateManager:manager,requireTrustedServerForUserName:true,keepSessionAlive:false,transportTimeout:i.timeoutSec*1000,defaultTransactionTimeout:i.timeoutSec*1000,
   requestedSessionTimeout:30000,transportSettings:{maxMessageSize:1024*1024,maxChunkCount:64}})
 let session:ClientSession|undefined
 try{
  await client.connect(i.url)
  if(raw.action==='discover'){const endpoints=await client.getEndpoints();return {count:endpoints.length,endpoints:endpoints.slice(0,50).map(e=>({endpointUrl:safeUrl(e.endpointUrl),securityMode:MessageSecurityMode[e.securityMode],securityPolicy:e.securityPolicyUri,serverName:e.server.applicationName.text,userTokenTypes:e.userIdentityTokens?.map(t=>UserTokenType[t.tokenType])??[]})),truncated:endpoints.length>50}}
  session=await client.createSession(user&&pass?{type:UserTokenType.UserName,userName:user,password:pass}:{type:UserTokenType.Anonymous})
  const read=async(id:string)=>value(await session!.read({nodeId:id,attributeId:AttributeIds.Value}))
  if(raw.action==='read')return {nodeId:i.nodeId,value:await read(String(i.nodeId))}
  if(raw.action==='server_info'){const ids=['ns=0;i=2255','ns=0;i=2254','ns=0;i=2259','ns=0;i=2257','ns=0;i=2260'];const vals=await session.read(ids.map(nodeId=>({nodeId,attributeId:AttributeIds.Value})));return Object.fromEntries(['namespaceArray','serverArray','state','startTime','buildInfo'].map((k,n)=>[k,value(vals[n]!)]))}
  if(raw.action==='browse'){
   const max=Number(i.maxNodes),depth=Number(i.depth);session.requestedMaxReferencesPerNode=Math.min(max,100)
   const q=[{id:String(i.nodeId),depth:0}],seen=new Set<string>([String(i.nodeId)]),rows=[]
   let truncated=false
   while(q.length&&rows.length<max){const n=q.shift()!;const res=await session.browse({nodeId:n.id,browseDirection:BrowseDirection.Forward,referenceTypeId:'i=33',includeSubtypes:true,nodeClassMask:0,resultMask:63})
    if(!res.statusCode.isGood())throw Error('Browse failed')
    try{for(const r of res.references??[]){if(rows.length>=max){truncated=true;break}const data=ref(r,n.depth+1);rows.push({...data,...(data.local&&r.nodeClass===NodeClass.Variable?{value:await read(data.nodeId)}:{})});if(data.local&&n.depth+1<depth&&!seen.has(data.nodeId)){seen.add(data.nodeId);q.push({id:data.nodeId,depth:n.depth+1})}}if(res.continuationPoint?.length)truncated=true}finally{if(res.continuationPoint?.length)await session.browseNext(res.continuationPoint,true).catch(()=>{})}
   }
   return {nodeId:i.nodeId,nodes:rows,truncated:truncated||q.length>0}
  }
  if(raw.action==='resolve_path'){
   const segments=i.path as {namespaceIndex:number,name:string}[]
   const translated=await session.translateBrowsePath({startingNode:resolveNodeId(String(i.startNodeId)),relativePath:{elements:segments.map(s=>({referenceTypeId:resolveNodeId('i=33'),isInverse:false,includeSubtypes:true,targetName:s}))}})
   const targets=(translated.targets??[]).filter(t=>t.remainingPathIndex===0xffffffff&&local(t.targetId))
   if(!translated.statusCode.isGood()||targets.length!==1)throw Error('Path missing, ambiguous or points to a remote server')
   const nodeId=targets[0]!.targetId.toString();return {nodeId,value:await read(nodeId)}
  }
  if(raw.action==='subscribe_once'){
   const sub=await session.createSubscription2({requestedPublishingInterval:250,requestedLifetimeCount:60,requestedMaxKeepAliveCount:5,maxNotificationsPerPublish:10,publishingEnabled:true,priority:0})
   const events:unknown[]=[]
   try{const m=await sub.monitor({nodeId:String(i.nodeId),attributeId:AttributeIds.Value},{samplingInterval:250,discardOldest:true,queueSize:10},TimestampsToReturn.Both)
    await new Promise<void>(resolve=>{const finish=()=>{clearTimeout(timer);resolve()};const timer=setTimeout(finish,Number(i.durationSec)*1000);m.on('changed',(d:DataValue)=>{if(events.length<Number(i.maxEvents))events.push(value(d));if(events.length>=Number(i.maxEvents))finish()})})
    return {nodeId:i.nodeId,events,count:events.length,note:'No event during the window does not prove the node is offline.'}
   }finally{await sub.terminate().catch(()=>{})}
  }
  throw Error('Unsupported action')
 }finally{
  if(session)await session.close(true).catch(()=>{})
  await client.disconnect().catch(()=>{});await manager.dispose().catch(()=>{})
  // Only clean up the exact temporary directory created above.
  if(temp&&path.dirname(path.resolve(temp))===path.resolve(os.tmpdir())&&path.basename(temp).startsWith('mcps-opcua-'))try{rmSync(temp,{recursive:true,force:true})}catch{}
 }
}
try{const data=await run();const serialized=JSON.stringify({ok:true,data});if(Buffer.byteLength(serialized)>512*1024)throw Error('Output too large');process.stdout.write(serialized+'\n')}catch{process.stdout.write(JSON.stringify({ok:false,error:'OPC UA diagnostic failed. Check endpoint, certificate trust, authentication, NodeId/path, bounds and timeout; no write was attempted.'})+'\n')}
