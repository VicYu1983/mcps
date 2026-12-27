import { z } from 'zod'
import { connect } from 'mqtt'
import { isIP } from 'node:net'
import { statSync,readFileSync } from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { isPrivateHost } from '../../core/private-ip.js'

const offline={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
const online={...offline,openWorldHint:true}
const topicPart=/^[^\r\n\0#+/]+$/
const segment=(v:string)=>topicPart.test(v)&&v.length<=100&&v.trim()===v
const base=z.string().min(1).max(128).refine(v=>v.split('/').every(segment)).default('zigbee2mqtt')
const friendly=z.string().min(1).max(128).refine(v=>v.split('/').every(segment)&&!v.startsWith('bridge/')&&v!=='bridge'&&!/(?:^|\/)(?:set|get|availability)$/.test(v))
const conn=z.object({host:z.string().min(1).max(64).refine(v=>isIP(v)!==0&&isPrivateHost(v),'Broker must be a literal private IP'),port:z.number().int().min(1).max(65535).default(1883),
 baseTopic:base,timeoutSec:z.number().int().min(1).max(15).default(8),tls:z.boolean().default(false)}).strict()
type Conn=z.output<typeof conn>
type Message={topic:string,payload:Buffer,retained:boolean}
export interface Z2mModuleOptions { collect?:(input:Conn,topics:string[],limit:number)=>Promise<Message[]>;env?:()=>NodeJS.ProcessEnv }
function obj(v:unknown):Record<string,unknown>{return v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{}}
const str=(v:unknown)=>typeof v==='string'?v.slice(0,300):null
const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null
const bool=(v:unknown)=>typeof v==='boolean'?v:null
function json(m:Message){if(m.payload.length>256*1024)throw new ToolboxError('protocol-error','Zigbee2MQTT message exceeds 256 KiB');try{return JSON.parse(m.payload.toString('utf8')) as unknown}catch{throw new ToolboxError('protocol-error','Expected a valid Zigbee2MQTT JSON message')}}
function selected(v:unknown,keys:string[]){const r=obj(v);return Object.fromEntries(keys.map(k=>[k,typeof r[k]==='string'?str(r[k]):typeof r[k]==='number'?num(r[k]):bool(r[k])]).filter(([,value])=>value!==null))}
const out=z.object({received:z.boolean(),topic:z.string(),retained:z.boolean().nullable(),data:z.unknown(),note:z.string()})
function redactKey(value:unknown):boolean {return value!==undefined&&value!==null&&value!==''}
function configDiagnostics(text:string) {
 if(Buffer.byteLength(text)>256*1024)throw new ToolboxError('invalid-parameter','YAML exceeds 256 KiB')
 let parsed:unknown
 try{const doc=parseDocument(text,{uniqueKeys:true,strict:true});if(doc.errors.length)throw Error();parsed=doc.toJS({maxAliasCount:20})}catch{throw new ToolboxError('invalid-parameter','Invalid YAML or excessive aliases; no contents are echoed')}
 const c=obj(parsed),mqtt=obj(c.mqtt),serial=obj(c.serial),frontend=obj(c.frontend),advanced=obj(c.advanced),availability=obj(c.availability)
 const warnings:string[]=[]
 if(typeof mqtt.server!=='string'||!/^mqtts?:\/\//i.test(mqtt.server))warnings.push('mqtt.server is missing or does not use mqtt:// or mqtts://')
 if(typeof serial.port!=='string'||!serial.port)warnings.push('serial.port is missing or empty')
 if(c.permit_join===true)warnings.push('permit_join is enabled; confirm pairing window is intentional')
 if((c.frontend===true||frontend.enabled===true)&&!redactKey(frontend.auth_token))warnings.push('Frontend is enabled without a configured auth_token')
 if(!redactKey(advanced.network_key))warnings.push('No explicit network_key configured; confirm deployment settings')
 if(advanced.channel!==undefined&&(typeof advanced.channel!=='number'||!Number.isInteger(advanced.channel)||advanced.channel<11||advanced.channel>26))warnings.push('Zigbee channel should be an integer from 11 through 26')
 return {warnings,checks:{mqttServerConfigured:typeof mqtt.server==='string',serialPortConfigured:typeof serial.port==='string',
  mqttCredentialsConfigured:redactKey(mqtt.user)||redactKey(mqtt.password),frontendTokenConfigured:redactKey(frontend.auth_token),networkKeyConfigured:redactKey(advanced.network_key),
  availabilityEnabled:c.availability===true||availability.enabled===true,permitJoin:c.permit_join===true},note:'Static configuration observations only; secrets, URLs and keys are not returned.'}
}
export function createZ2mModule(options:Z2mModuleOptions={}) {
 const getEnv=options.env??(()=>process.env)
 const collect=options.collect??(async(input:Conn,topics:string[],limit:number):Promise<Message[]>=>{
  const env=getEnv(); const username=env.Z2M_MQTT_USERNAME,password=env.Z2M_MQTT_PASSWORD
  if((username||password)&&!input.tls&&!(input.host==='::1'||input.host.startsWith('127.')))throw new ToolboxError('invalid-parameter','Use TLS for broker credentials outside loopback')
  const messages:Message[]=[]
  return new Promise((resolve,reject)=>{
   const client=connect({host:input.host,port:input.port,protocol:input.tls?'mqtts':'mqtt',reconnectPeriod:0,connectTimeout:input.timeoutSec*1000,
    clean:true,protocolVersion:4,reschedulePings:false,...(username?{username}:{}),...(password?{password}:{}),rejectUnauthorized:true})
   let done=false
   const finish=(error?:Error)=>{if(done)return;done=true;clearTimeout(timer);client.end(true,{},()=>error?reject(error):resolve(messages))}
   const timer=setTimeout(()=>finish(),input.timeoutSec*1000)
   client.on('error',()=>finish(new ToolboxError('protocol-error','MQTT connection or subscription failed; check broker, TLS and permissions')))
   client.on('connect',()=>client.subscribe(topics,{qos:0},(err,granted)=>{if(err||granted?.some(g=>g.qos===128))finish(new ToolboxError('protocol-error','Broker denied the diagnostic subscription'))}))
   client.on('message',(topic,payload,packet)=>{
    if(payload.length>256*1024){finish(new ToolboxError('protocol-error','MQTT message exceeds 256 KiB'));return}
    // Only requested exact topics (or explicit availability wildcard) are accepted.
    if(!topics.some(t=>t===topic||t.endsWith('/+/availability')&&topic.startsWith(t.slice(0,-'+/availability'.length))&&topic.split('/').length===t.split('/').length&&topic.endsWith('/availability')))return
    if(messages.some(m=>m.topic===topic))return
    messages.push({topic,payload,retained:packet.retain})
    if(messages.length>=limit)finish()
   })
   client.on('close',()=>{if(!done)finish(new ToolboxError('protocol-error','MQTT connection closed before the diagnostic completed'))})
  })
 })
 const about=defineCommand({name:'z2m_about',title:'Zigbee2MQTT diagnostics guide',description:'Offline reference for bridge state, device interviews, availability and retained data; no commands are published.',input:z.object({}).strict(),output:z.object({topics:z.array(z.string()),notes:z.array(z.string())}),annotations:offline,render:o=>JSON.stringify(o),async handler(){return {topics:['bridge/state','bridge/info','bridge/devices','bridge/groups','<device>','<device>/availability'],notes:['Inspect bridge state → bridge info → devices → availability/state.','Retained values may be stale. No data does not prove offline.','This module never publishes to set, get or bridge/request.']}}})
 const parse=defineCommand({name:'z2m_parse_topic',title:'Parse Zigbee2MQTT topic',description:'Classify a concrete Zigbee2MQTT topic offline as state, availability, bridge data or control topic.',input:z.object({baseTopic:base,topic:z.string().min(1).max(256).refine(v=>v.split('/').every(segment))}).strict(),output:z.object({category:z.string(),relative:z.string(),readOnlyDiagnostic:z.boolean()}),annotations:offline,render:o=>JSON.stringify(o),async handler(i){
  if(!i.topic.startsWith(i.baseTopic+'/'))return {category:'outside-base',relative:'',readOnlyDiagnostic:false}
  const relative=i.topic.slice(i.baseTopic.length+1);let category='device-state',allowed=true
  if(relative.startsWith('bridge/request/')||relative.endsWith('/set')||relative.endsWith('/get')){category='control';allowed=false}
  else if(relative.startsWith('bridge/response/')){category='bridge-response';allowed=false}
  else if(relative.startsWith('bridge/')){category='bridge';allowed=['bridge/state','bridge/info','bridge/devices','bridge/groups'].includes(relative)}
  else if(relative.endsWith('/availability'))category='availability'
  return {category,relative,readOnlyDiagnostic:allowed}
 }})
 const validate=defineCommand({name:'z2m_validate_config',title:'Check Zigbee2MQTT YAML',description:'Offline static YAML checks for broker, serial, pairing, authentication, channel and availability; accepts exactly one of YAML text or local .yaml/.yml path. Does not disclose credentials or change configuration.',input:z.object({yamlText:z.string().max(256*1024).optional(),configPath:z.string().max(4096).optional()}).strict(),output:z.object({warnings:z.array(z.string()),checks:z.record(z.string(),z.boolean()),note:z.string()}),annotations:offline,render:o=>JSON.stringify(o),async handler(i){
  if((i.yamlText===undefined)===(i.configPath===undefined))throw new ToolboxError('invalid-parameter','Supply exactly one YAML text or local file')
  if(i.yamlText!==undefined)return configDiagnostics(i.yamlText)
  const f=i.configPath!;if(!path.isAbsolute(f)||/^[/\\]{2}/.test(f)||!/\.ya?ml$/i.test(f))throw new ToolboxError('invalid-parameter','Use an absolute local YAML path')
  let text:string;try{const stat=statSync(f);if(!stat.isFile()||stat.size>256*1024)throw Error();text=readFileSync(f,'utf8')}catch{throw new ToolboxError('invalid-parameter','Cannot read local YAML or file exceeds 256 KiB')}
  return configDiagnostics(text)
 }})
 function one(name:string,title:string,suffix:string,transform:(v:unknown)=>unknown){
  return defineCommand({name,title,description:'Subscribe once to the documented Zigbee2MQTT '+suffix+' status topic. No publish; no message means unknown, and retained values may be stale. Private literal IP only.',input:conn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){
   const topic=i.baseTopic+'/'+suffix;const [m]=await collect(i,[topic],1);if(!m)return {received:false,topic,retained:null,data:null,note:'No message within timeout; actual state unknown.'}
   return {received:true,topic,retained:m.retained,data:transform(json(m)),note:m.retained?'Retained snapshot; freshness not established.':'Received during this subscription; field status not independently verified.'}
  }})
 }
 const state=one('z2m_bridge_state','Bridge online state','bridge/state',v=>({state:typeof v==='string'?str(v):str(obj(v).state)}))
 const info=one('z2m_bridge_info','Bridge and coordinator info','bridge/info',v=>{const o=obj(v),coordinator=obj(o.coordinator),network=obj(o.network);return {version:str(o.version),coordinator:selected(coordinator,['type','ieee_address']),network:selected(network,['channel','pan_id']),permitJoin:bool(o.permit_join),restartRequired:bool(o.restart_required)}})
 const devices=one('z2m_list_devices','Paired devices','bridge/devices',v=>{if(!Array.isArray(v))throw new ToolboxError('protocol-error','Expected bridge/devices array');return {count:v.length,truncated:v.length>200,devices:v.slice(0,200).map(d=>{const o=obj(d);return {...selected(o,['friendly_name','type','supported','interview_completed','interviewing','interview_state','model_id','manufacturer']),definition:selected(o.definition,['model','vendor','description'])}})}})
 const groups=one('z2m_list_groups','Zigbee device groups','bridge/groups',v=>{if(!Array.isArray(v))throw new ToolboxError('protocol-error','Expected bridge/groups array');return {count:v.length,truncated:v.length>100,groups:v.slice(0,100).map(g=>({...selected(g,['id','friendly_name']),memberCount:Array.isArray(obj(g).members)?(obj(g).members as unknown[]).length:null}))}})
 const av=defineCommand({name:'z2m_availability',title:'Zigbee device availability',description:'Subscribe to single-level device availability topics for a bounded interval; missing reports remain unknown, not offline. Nested device names can be queried individually.',input:conn.extend({maxDevices:z.number().int().min(1).max(100).default(30)}).strict(),output:z.object({topic:z.string(),devices:z.array(z.object({topic:z.string(),state:z.string().nullable(),retained:z.boolean()})),note:z.string()}),annotations:online,render:o=>JSON.stringify(o),async handler(i){const topic=i.baseTopic+'/+/availability';const ms=await collect(i,[topic],i.maxDevices);return {topic,devices:ms.map(m=>{const v=json(m);return {topic:m.topic,state:typeof v==='string'?str(v):str(obj(v).state),retained:m.retained}}),note:'Only observed availability messages; a missing message or stale retained report is not proof of offline status.'}}})
 const device=defineCommand({name:'z2m_device_state',title:'Read one Zigbee device state',description:'Read a single device telemetry topic via subscription only. Do not query set/get or bridge request topics; fields are filtered to common weak-current telemetry.',input:conn.extend({friendlyName:friendly}).strict(),output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){const topic=i.baseTopic+'/'+i.friendlyName;const [m]=await collect(i,[topic],1);return {received:!!m,topic,retained:m?.retained??null,data:m?selected(json(m),['state','brightness','temperature','humidity','battery','linkquality','contact','occupancy','voltage','power','current','last_seen']):null,note:m?'Telemetry snapshot only; verify freshness and actual physical state.':'No message within timeout; actual state unknown.'}}})
 return {commands:[about,validate,state,info,devices,groups,av,device,parse]}
}
