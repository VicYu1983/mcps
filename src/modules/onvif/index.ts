import { z } from 'zod'
import { SaxesParser } from 'saxes'
import { isIP } from 'node:net'
import { randomBytes,createHash } from 'node:crypto'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { isPrivateHost } from '../../core/private-ip.js'

type X={name:string,uri:string,text:string,attrs:Record<string,string>,children:X[]}
const SOAP='http://www.w3.org/2003/05/soap-envelope'
const NS={device:'http://www.onvif.org/ver10/device/wsdl',media:'http://www.onvif.org/ver10/media/wsdl',ptz:'http://www.onvif.org/ver20/ptz/wsdl'} as const
type Service=keyof typeof NS
const defaultPath={device:'/onvif/device_service',media:'/onvif/media_service',ptz:'/onvif/ptz_service'} as const
const offline={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},online={...offline,openWorldHint:true}
const conn=z.object({host:z.string().max(64).refine(v=>isIP(v)!==0&&isPrivateHost(v),'Only literal private, link-local or loopback IPs are accepted'),port:z.number().int().min(1).max(65535).optional(),
 servicePath:z.string().min(2).max(256).refine(v=>/^\/[a-zA-Z0-9_./~%-]+$/.test(v)&&!v.includes('//')&&!v.includes('..')&&!v.includes('%'),'Use an absolute service path without a query or encoded segments').optional(),timeoutSec:z.number().int().min(1).max(15).default(8),useHttps:z.boolean().default(false)}).strict()
type Conn=z.output<typeof conn>
const token=z.string().min(1).max(256).refine(v=>!/[\x00-\x1f]/.test(v))
const out=z.object({data:z.unknown(),note:z.string()})
const result=(data:unknown,note='Read-only response from the specified endpoint; field operation not verified.')=>({data,note})
function fail(msg:string):never{throw new ToolboxError('protocol-error',msg)}
function parseXml(xml:string):X {
 if(Buffer.byteLength(xml)>512*1024||/<!DOCTYPE|<!ENTITY/i.test(xml))throw new ToolboxError('invalid-parameter','XML exceeds limit or has forbidden DTD/entity declarations')
 const root:X={name:'',uri:'',text:'',attrs:{},children:[]};const stack=[root];let count=0
 try{
  const parser=new SaxesParser({xmlns:true})
  parser.on('error',()=>{throw Error()})
  parser.on('doctype',()=>{throw Error()})
  parser.on('opentag',t=>{if(++count>12000||stack.length>40)throw Error();const attrs:Record<string,string>=Object.create(null);for(const a of Object.values(t.attributes))attrs[a.local]=a.value;const x:X={name:t.local,uri:t.uri,text:'',attrs,children:[]};stack.at(-1)!.children.push(x);stack.push(x)})
  const add=(t:string)=>{const cur=stack.at(-1)!;if(cur.text.length+t.length>128*1024)throw Error();cur.text+=t}
  parser.on('text',add);parser.on('cdata',add);parser.on('closetag',()=>{stack.pop()})
  parser.write(xml).close()
  if(root.children.length!==1||stack.length!==1)throw Error()
  return root.children[0]!
 }catch{throw new ToolboxError('protocol-error','Malformed or excessively complex XML response')}
}
function child(x:X|undefined,n:string){return x?.children.find(c=>c.name===n)}
function all(x:X|undefined,n:string):X[] {if(!x)return [];return [...(x.name===n?[x]:[]),...x.children.flatMap(c=>all(c,n))]}
const txt=(x:X|undefined,n?:string)=>{const v=n?child(x,n):x;return v?v.text.trim().slice(0,1024):null}
const numeric=(x:X|undefined,n:string)=>{const t=txt(x,n);return t!==null&&t!==''&&Number.isFinite(Number(t))?Number(t):null}
const cap=(v:string|undefined)=>v===undefined?null:v.slice(0,256)
const escape=(s:string)=>s.replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[k]!))
function maskUri(raw:string|null){if(!raw)return null;try{const u=new URL(raw);if(!['http:','https:','rtsp:','rtsps:','onvif:'].includes(u.protocol))return '[unsupported URI]';const query=u.search?'?[redacted]':'';return u.protocol+'//'+(u.username||u.password?'[redacted]@':'')+u.host+u.pathname+query}catch{return '[invalid URI]'}}
function security(env:NodeJS.ProcessEnv){
 const user=env.ONVIF_USERNAME, password=env.ONVIF_PASSWORD
 if(!user&&!password)return ''
 if(!user||!password)throw new ToolboxError('invalid-parameter','Both ONVIF_USERNAME and ONVIF_PASSWORD must be set for authentication')
 const nonce=randomBytes(16), created=new Date().toISOString()
 const digest=createHash('sha1').update(nonce).update(created).update(password).digest('base64')
 return '<wsse:Security s:mustUnderstand="1" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd"><wsse:UsernameToken><wsse:Username>'+escape(user)+'</wsse:Username><wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">'+digest+'</wsse:Password><wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">'+nonce.toString('base64')+'</wsse:Nonce><wsu:Created>'+created+'</wsu:Created></wsse:UsernameToken></wsse:Security>'
}
export interface OnvifModuleOptions { fetcher?:typeof fetch;env?:()=>NodeJS.ProcessEnv }
export function createOnvifModule(options:OnvifModuleOptions={}) {
 const transport=options.fetcher??fetch, env=options.env??(()=>process.env)
 async function request(i:Conn,service:Service,action:string,inner='',unauth=false):Promise<X>{
  if(!/^Get(?:SystemDateAndTime|DeviceInformation|Capabilities|Profiles|StreamUri|SnapshotUri|Status)$/.test(action))throw new ToolboxError('invalid-parameter','Only the fixed ONVIF Get operations are available')
  const host=i.host.includes(':')?'['+i.host+']':i.host;const url=(i.useHttps?'https':'http')+'://'+host+':'+(i.port??(i.useHttps?443:80))+(i.servicePath??defaultPath[service])
  const auth=unauth?'':security(env()),namespace=NS[service]
  const body='<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="'+SOAP+'" xmlns:t="'+namespace+'" xmlns:tt="http://www.onvif.org/ver10/schema"><s:Header>'+auth+'</s:Header><s:Body><t:'+action+'>'+inner+'</t:'+action+'></s:Body></s:Envelope>'
  let response:Response
  try{response=await transport(url,{method:'POST',body,headers:{'content-type':'application/soap+xml; charset=utf-8; action="'+namespace+'/'+action+'"'},redirect:'error',signal:AbortSignal.timeout(i.timeoutSec*1000)})}
  catch{throw new ToolboxError('protocol-error','ONVIF connection, TLS or timeout failure; check the selected service path, port and certificate')}
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw new ToolboxError('protocol-error','ONVIF HTTP status '+response.status+'; verify service and ONVIF authorization')}
  if(!response.body)fail('Empty ONVIF response')
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0
  try{while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>512*1024){await reader.cancel();fail('ONVIF response exceeds 512 KiB')}chunks.push(value)}}catch(e){if(e instanceof ToolboxError)throw e;fail('ONVIF response interrupted')}
  const xml=parseXml(Buffer.concat(chunks).toString('utf8'))
  if(xml.name!=='Envelope'||![SOAP,'http://schemas.xmlsoap.org/soap/envelope/'].includes(xml.uri))fail('Not an ONVIF SOAP envelope')
  const sb=child(xml,'Body');if(child(sb,'Fault'))fail('Camera returned SOAP Fault; check authentication, endpoint and camera clock')
  const payload=child(sb,action+'Response');if(!payload||payload.uri!==namespace)fail('Expected ONVIF '+action+'Response namespace was not found')
  return payload
 }
 function dateInfo(x:X){const dt=all(x,'UTCDateTime')[0],d=child(dt,'Date'),t=child(dt,'Time');const values=[numeric(d,'Year'),numeric(d,'Month'),numeric(d,'Day'),numeric(t,'Hour'),numeric(t,'Minute'),numeric(t,'Second')]
  let utc:string|null=null,skew:number|null=null
  if(values.every(n=>n!==null&&Number.isInteger(n))){const [y,m,day,h,min,s]=values as number[];if(y!>=1970&&y!<=9999&&m!>=1&&m!<=12&&day!>=1&&day!<=31&&h!>=0&&h!<=23&&min!>=0&&min!<=59&&s!>=0&&s!<=59){const stamp=new Date(Date.UTC(y!,m!-1,day!,h,min,s));if(stamp.getUTCMonth()===m!-1&&stamp.getUTCDate()===day){utc=stamp.toISOString();skew=Math.round((stamp.getTime()-Date.now())/1000)}}}
  return {utc,clockSkewSec:skew,timeZone:txt(all(x,'TimeZone')[0],'TZ'),daylightSavings:txt(all(x,'SystemDateAndTime')[0],'DaylightSavings')}
 }
 const about=defineCommand({name:'onvif_about',title:'ONVIF camera diagnostics guide',description:'Offline diagnostic sequence for camera time, capabilities, profiles and stream URI. This module performs only fixed Get queries, not PTZ movements or device settings.',input:z.object({}).strict(),output:out,annotations:offline,render:o=>JSON.stringify(o),async handler(){return result({ports:{http:80,https:443,rtsp:554,wsDiscoveryUdp:3702},order:['go2rtc_onvif_discover','onvif_check_endpoint','onvif_device_info','onvif_capabilities','onvif_profiles','onvif_stream_uri','ffprobe_probe_stream']},'Discovery does not prove routed service access or live recording. Media v1 queries; Media2-only products may require manufacturer tools.')}})
 const discovery=defineCommand({name:'onvif_parse_discovery',title:'Parse ONVIF discovery response',description:'Parse pasted WS-Discovery ProbeMatch XML offline, extracting endpoint addresses and scopes without following URLs. DTD and external entities rejected.',input:z.object({xml:z.string().min(1).max(512*1024)}).strict(),output:out,annotations:offline,render:o=>JSON.stringify(o),async handler({xml}){
  const matches=all(parseXml(xml),'ProbeMatch');return result({count:matches.length,matches:matches.slice(0,100).map(m=>({endpoint:txt(child(m,'EndpointReference'),'Address'),xaddrs:(txt(m,'XAddrs')??'').split(/\s+/).filter(Boolean).map(maskUri),scopes:(txt(m,'Scopes')??'').split(/\s+/).filter(Boolean).map(maskUri)}))},'Pasted discovery evidence only; advertised URLs not contacted.')
 }})
 const check=defineCommand({name:'onvif_check_endpoint',title:'Verify ONVIF SOAP endpoint',description:'Check service reachability by requiring a valid ONVIF GetSystemDateAndTime SOAP response, not just a TCP-open port. No authentication sent for this initial check.',input:conn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){return result({soapConfirmed:true,...dateInfo(await request(i,'device','GetSystemDateAndTime','',true))},'SOAP endpoint verified; does not establish authenticated media access.')}})
 const time=defineCommand({name:'onvif_system_datetime',title:'Camera clock and timezone',description:'Read ONVIF system UTC date and clock skew using GetSystemDateAndTime; no setting changes.',input:conn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){return result(dateInfo(await request(i,'device','GetSystemDateAndTime','',true)))}})
 const device=defineCommand({name:'onvif_device_info',title:'Camera manufacturer and model',description:'Read manufacturer, model and firmware from ONVIF GetDeviceInformation. Does not change device configuration.',input:conn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){const x=await request(i,'device','GetDeviceInformation');return result(Object.fromEntries(['Manufacturer','Model','FirmwareVersion','SerialNumber','HardwareId'].map(k=>[k,txt(x,k)])))}})
 const capabilities=defineCommand({name:'onvif_capabilities',title:'Camera service capabilities',description:'Read device/media/PTZ/event service addresses via GetCapabilities; never follows advertised addresses.',input:conn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){const x=await request(i,'device','GetCapabilities','<t:Category>All</t:Category>');const c=child(x,'Capabilities');return result(Object.fromEntries(['Device','Media','PTZ','Events','Imaging','Analytics'].map(k=>[k,maskUri(txt(child(c,k),'XAddr'))])))}})
 const profiles=defineCommand({name:'onvif_profiles',title:'Camera video profiles',description:'Read Media v1 profiles and video encoder settings (resolution, fps, bitrate, token). No stream is opened; Media2-only devices may not support this query.',input:conn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){const x=await request(i,'media','GetProfiles');const p=all(x,'Profiles');return result({count:p.length,profiles:p.slice(0,100).map(m=>{const v=child(m,'VideoEncoderConfiguration'),r=child(v,'Resolution'),rate=child(v,'RateControl');return {token:cap(m.attrs.token),name:txt(m,'Name'),encoding:txt(v,'Encoding'),width:numeric(r,'Width'),height:numeric(r,'Height'),fps:numeric(rate,'FrameRateLimit'),bitrateKbps:numeric(rate,'BitrateLimit')}})})}})
 const pconn=conn.extend({profileToken:token}).strict()
 const stream=defineCommand({name:'onvif_stream_uri',title:'Discover camera stream URI',description:'Read Media v1 RTSP stream URI for a profile token; credentials and query parameters are masked. No stream playback or connection.',input:pconn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){const x=await request(i,'media','GetStreamUri','<t:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></t:StreamSetup><t:ProfileToken>'+escape(i.profileToken)+'</t:ProfileToken>');return result({uri:maskUri(txt(all(x,'MediaUri')[0],'Uri'))})}})
 const snapshot=defineCommand({name:'onvif_snapshot_uri',title:'Discover camera snapshot URI',description:'Read Media v1 snapshot URI for a profile token. Redacts userinfo/query and does not download imagery.',input:pconn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){const x=await request(i,'media','GetSnapshotUri','<t:ProfileToken>'+escape(i.profileToken)+'</t:ProfileToken>');return result({uri:maskUri(txt(all(x,'MediaUri')[0],'Uri'))})}})
 const ptz=defineCommand({name:'onvif_ptz_status',title:'Read current PTZ status',description:'Read current PTZ position and movement status using GetStatus; no movement, stop or preset operations are available.',input:pconn,output:out,annotations:online,render:o=>JSON.stringify(o),async handler(i){const x=await request(i,'ptz','GetStatus','<t:ProfileToken>'+escape(i.profileToken)+'</t:ProfileToken>');const p=all(x,'PTZStatus')[0],pos=child(p,'Position'),pan=child(pos,'PanTilt'),zoom=child(pos,'Zoom'),move=child(p,'MoveStatus');return result({pan:cap(pan?.attrs.x),tilt:cap(pan?.attrs.y),zoom:cap(zoom?.attrs.x),panTiltStatus:txt(move,'PanTilt'),zoomStatus:txt(move,'Zoom'),utcTime:txt(p,'UtcTime')})}})
 return {commands:[about,discovery,check,time,device,capabilities,profiles,stream,snapshot,ptz]}
}
