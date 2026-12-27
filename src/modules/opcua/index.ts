import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { runTool } from '../../core/cli.js'
import { connection,nodeId,parseNodeId,browseInput,readInput,pathInput,subscribeInput } from './model.js'
const offline={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
const online={...offline,openWorldHint:true}
const output=z.object({data:z.unknown(),note:z.string()})
export interface OpcuaModuleOptions { worker?:(action:string,input:unknown)=>Promise<unknown> }
export function createOpcuaModule(options:OpcuaModuleOptions={}) {
 const worker=options.worker??(async(action:string,input:unknown)=>{
  const i=input as {timeoutSec:number,durationSec?:number,security:string}
  const dev=import.meta.url.endsWith('.ts'),file=fileURLToPath(new URL(dev?'./worker.ts':'./worker.js',import.meta.url))
  const env:Record<string,string>={}
  if(i.security==='Basic256Sha256'&&action!=='discover')for(const k of ['OPCUA_USERNAME','OPCUA_PASSWORD','OPCUA_PKI_DIR'])if(process.env[k])env[k]=process.env[k]!
  if(i.security==='Basic256Sha256'&&process.env.OPCUA_PKI_DIR)env.OPCUA_PKI_DIR=process.env.OPCUA_PKI_DIR
  let r
  try{r=await runTool({command:process.execPath,args:[...(dev?['--import','tsx']:[]),file],stdin:JSON.stringify({action,input}),env,timeoutMs:Math.min(45000,(2*i.timeoutSec+(i.durationSec??0)+8)*1000),maxOutputBytes:600*1024})}
  catch{throw new ToolboxError('protocol-error','OPC UA diagnostic worker failed or exceeded its bounded timeout; no write attempted')}
  let v;try{v=JSON.parse(r.stdout)}catch{throw new ToolboxError('protocol-error','OPC UA worker did not return a valid JSON response')}
  if(v?.ok!==true)throw new ToolboxError('protocol-error','OPC UA diagnostic failed: verify the endpoint, node, server trust and bounded timeout. For credentials use a trusted Basic256Sha256 PKI directory; plaintext fallback is refused.')
  return v.data
 })
 const about=defineCommand({name:'opcua_help',title:'OPC UA diagnostic guide',description:'Offline usage for endpoint discovery, node browsing, value quality and bounded subscriptions. No write or method-call operations.',input:z.object({}).strict(),output,annotations:offline,render:o=>JSON.stringify(o),async handler(){return {data:{protocol:'opc.tcp',typicalPort:4840,exampleNodeId:'ns=2;s=AHU1.Temp',order:['opcua_discover','opcua_server_info','opcua_browse','opcua_read','opcua_subscribe_once'],security:'Anonymous None for permitted test endpoints; Basic256Sha256 SignAndEncrypt needs existing trusted OPCUA_PKI_DIR. Credentials via environment only with encrypted trusted server.'},note:'Match namespace indexes to the actual server; use secure endpoints in production.'}}})
 const version=defineCommand({name:'opcua_version',title:'OPC UA client version',description:'Read the installed NodeOPCUA TypeScript client package version locally.',input:z.object({}).strict(),output:z.object({version:z.string()}),annotations:offline,render:o=>'NodeOPCUA '+o.version,async handler(){return {version:createRequire(import.meta.url)('node-opcua-client/package.json').version}}})
 const parse=defineCommand({name:'opcua_parse_nodeid',title:'Parse OPC UA NodeId',description:'Validate numeric, string, GUID or base64 ByteString NodeId offline without a server connection.',input:z.object({nodeId:z.string().min(1).max(512)}).strict(),output:z.object({namespace:z.number().int(),kind:z.string(),identifier:z.union([z.string(),z.number()]),canonical:z.string()}),annotations:offline,render:o=>JSON.stringify(o),async handler(i){return parseNodeId(i.nodeId)}})
 function command<T extends z.ZodObject>(name:string,title:string,description:string,input:T,action:string){
  return defineCommand({name,title,description,input,output,annotations:online,render:o=>JSON.stringify(o),async handler(i){return {data:await worker(action,i),note:'Read-only query to specified private OPC UA endpoint; data quality and timestamps matter. No write or method call.'}}})
 }
 const discover=command('opcua_discover','Discover OPC UA endpoints','Read endpoint URLs, security policies and identity token types from a private literal OPC UA endpoint. Advertised addresses are not followed.',connection,'discover')
 const info=command('opcua_server_info','Read OPC UA server information','Read server namespace array, state, start time and build information with quality and timestamps via OPC UA.',connection,'server_info')
 const browse=command('opcua_browse','Browse OPC UA node tree','Browse bounded hierarchical references and read observed variable values; skips remote nodes, marks truncated results.',browseInput,'browse')
 const read=command('opcua_read','Read OPC UA node value','Read one NodeId Value attribute including data type, StatusCode and source/server timestamps; no write.',readInput,'read')
 const resolve=command('opcua_resolve_path','Resolve OPC UA browse path','Translate from a start NodeId through exact namespace-index/name components, require a unique local target, then read its value.',pathInput,'resolve_path')
 const subscribe=command('opcua_subscribe_once','OPC UA bounded data changes','Observe one variable subscription for 1–10 seconds or a bounded number of changes, then close the subscription and session.',subscribeInput,'subscribe_once')
 return {commands:[version,about,parse,discover,info,browse,read,resolve,subscribe]}
}
