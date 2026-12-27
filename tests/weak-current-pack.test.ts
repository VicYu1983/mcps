import { assert,run,test } from './helpers.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules, type ModuleOverrides } from '../src/modules/index.js'
import { JobManager } from '../src/runtime/jobs.js'
import { mkdtemp,writeFile,rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createServer as netServer } from 'node:net'
import { createServer as httpServer } from 'node:http'
import { parser,generate } from 'mqtt-packet'
import { OPCUAServer } from 'node-opcua-server'
import { OPCUACertificateManager } from 'node-opcua-certificate-manager'
import { DataType,Variant,SecurityPolicy,MessageSecurityMode } from 'node-opcua-client'
import type { ToolRunner } from '../src/core/tool-cli.js'
import { ToolboxError } from '../src/core/errors.js'

function ctx(overrides:ModuleOverrides={}){
 const registry=new CommandRegistry(),jobs=new JobManager({sweepIntervalMs:0})
 const modules=loadModules(registry,{jobs},overrides)
 return {registry,modules,call:async(n:string,i:unknown={})=>(await callCommand(registry,n,i)).structured,close(){modules.modbus.service.close();jobs.dispose()}}
}
async function listen(server:ReturnType<typeof netServer>|ReturnType<typeof httpServer>){await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});const a=server.address();if(typeof a!=='object'||!a)throw Error('no address');return a.port}
function close(server:ReturnType<typeof netServer>|ReturnType<typeof httpServer>){return new Promise<void>((resolve,reject)=>{server.close(e=>e?reject(e):resolve())})}
function capture(){
 const header=Buffer.alloc(24);header.writeUInt32LE(0xa1b2c3d4);header.writeUInt16LE(2,4);header.writeUInt16LE(4,6);header.writeUInt32LE(65535,16);header.writeUInt32LE(1,20)
 const eth=Buffer.from('00112233445566778899aabb0800','hex')
 function tcp(payload:Buffer,sport:number,dport:number,reverse=false){const ip=Buffer.alloc(20);ip[0]=0x45;ip.writeUInt16BE(ip.length+20+payload.length,2);ip[8]=64;ip[9]=6;ip.set(reverse?[192,0,2,2]:[192,0,2,1],12);ip.set(reverse?[192,0,2,1]:[192,0,2,2],16);const t=Buffer.alloc(20);t.writeUInt16BE(sport);t.writeUInt16BE(dport,2);t.writeUInt32BE(1,4);t.writeUInt32BE(1,8);t[12]=0x50;t[13]=0x18;t.writeUInt16BE(1024,14);return Buffer.concat([eth,ip,t,payload])}
 const packets=[tcp(Buffer.from('000100000006010300010001','hex'),45500,502),tcp(Buffer.from('00010000000501030200eb','hex'),502,45500,true)]
 return Buffer.concat([header,...packets.flatMap((p,i)=>{const r=Buffer.alloc(16);r.writeUInt32LE(1700000000+i);r.writeUInt32LE(p.length,8);r.writeUInt32LE(p.length,12);return [r,p]})])
}

test('all 37 new tools on MCP and web, no write/publish/movement commands',()=>{
 const h=ctx()
 try{for(const surface of ['mcp','web'] as const){const tools=h.registry.listFor(surface).filter(c=>/^(tshark|opcua|z2m|onvif)_/.test(c.name));assert.equal(tools.length,37);assert.ok(tools.every(t=>t.annotations.readOnlyHint===true&&!t.annotations.destructiveHint))}}finally{h.close()}
})

test('TShark fixed offline argv, filters, valid capture header and output limits',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'mcps-tshark-test-')),p=path.join(dir,'synthetic.pcap'),bad=path.join(dir,'bad.pcap')
 await writeFile(p,capture());await writeFile(bad,'not a capture')
 const calls:string[][]=[];const runner:ToolRunner=async(_c,args)=>{calls.push(args);return {code:0,stdout:args.includes('-G')?'Modbus\tModbus\tmodbus\n':args.includes('-q')?'Protocol hierarchy\n':args.includes('-T')?'1\n2\n':'TShark (Wireshark) 5.0.1',stderr:'',durationMs:1}}
 const h=ctx({tshark:{cliPath:'mock-tshark',capinfosPath:'mock-capinfos',runner}})
 try{for(const name of ['tshark_version','tshark_help','tshark_list_interfaces','tshark_list_protocols'])await h.call(name,{})
  assert.equal((await h.call('tshark_check_filter',{pcapPath:p,displayFilter:'modbus'})).matches,2)
  const scan=await h.call('tshark_weak_current_scan',{pcapPath:p});assert.equal((scan.protocols as unknown[]).length,10)
  await h.call('tshark_pcap_summary',{pcapPath:p});await h.call('tshark_expert_info',{pcapPath:p});await h.call('tshark_read_pcap',{pcapPath:p,fields:['frame.number']})
  assert.ok(calls.filter(a=>a.includes('-r')).every(a=>a[0]==='-n'&&!a.includes('-i')&&!a.includes('-w')))
  const count=calls.length;await assert.rejects(h.call('tshark_read_pcap',{pcapPath:bad}));await assert.rejects(h.call('tshark_read_pcap',{pcapPath:p,fields:['mqtt.msg']}));assert.equal(calls.length,count)
 }finally{h.close();await rm(dir,{recursive:true,force:true})}
})

test('TShark real binary on synthetic Modbus capture if installed',async()=>{
 const h=ctx();const dir=await mkdtemp(path.join(os.tmpdir(),'mcps-tshark-real-')),p=path.join(dir,'synthetic.pcap')
 try{try{h.modules.tshark.cli.resolve()}catch(e){if(e instanceof ToolboxError&&e.code==='not-found'){process.stdout.write('skip real TShark: optional binary absent\n');return}throw e}
  await writeFile(p,capture());const version=await h.call('tshark_version');assert.match(String(version.text),/TShark/i)
  const matched=await h.call('tshark_check_filter',{pcapPath:p,displayFilter:'modbus'});assert.equal(matched.matches,2)
  const m=await h.call('tshark_read_pcap',{pcapPath:p,displayFilter:'modbus',fields:['frame.number','modbus.func_code','modbus.regval_uint16']});assert.equal(m.matchedRows,2)
  assert.ok(JSON.stringify(m).includes('235'))
  const summary=await h.call('tshark_pcap_summary',{pcapPath:p});assert.match(String(summary.statistics),/modbus|mbtcp/i)
  const scan=await h.call('tshark_weak_current_scan',{pcapPath:p});assert.ok((scan.protocols as {label:string,count:number}[]).some(p=>p.label==='Modbus'&&p.count===2))
  await h.call('tshark_expert_info',{pcapPath:p});await assert.rejects(h.call('tshark_check_filter',{pcapPath:p,displayFilter:'modbus &&&'}))
 }finally{h.close();await rm(dir,{recursive:true,force:true})}
})

test('Zigbee2MQTT all diagnostics via mock loopback broker, never publish',async()=>{
 const state:Record<string,unknown>={'bridge/state':{state:'online'},'bridge/info':{version:'2.14.4',coordinator:{type:'zstack'},config:{mqtt:{password:'secret-test'}}},'bridge/devices':[{friendly_name:'demo',supported:true,interview_completed:false}], 'bridge/groups':[{id:1,friendly_name:'group',members:[{}]}],'demo/availability':{state:'offline'},'demo':{temperature:25,linkquality:42,password:'secret-test'}}
 const packets:string[]=[];const sockets=new Set<import('node:net').Socket>()
 const broker=netServer(s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));const p=parser({protocolVersion:4});s.on('data',data=>p.parse(data));p.on('error',()=>s.destroy());p.on('packet',packet=>{packets.push(packet.cmd);if(packet.cmd==='connect')s.write(generate({cmd:'connack',returnCode:0,sessionPresent:false}));if(packet.cmd==='subscribe'){
  s.write(generate({cmd:'suback',messageId:packet.messageId,granted:packet.subscriptions.map(()=>0)}))
  for(const sub of packet.subscriptions){const rel=sub.topic.replace(/^zigbee2mqtt\//,'');for(const [k,value] of Object.entries(state))if(k===rel||rel==='+/availability'&&k.endsWith('/availability'))s.write(generate({cmd:'publish',topic:'zigbee2mqtt/'+k,payload:Buffer.from(JSON.stringify(value)),qos:0,retain:true,dup:false}))}
 }})})
 const port=await listen(broker),h=ctx({z2m:{env:()=>({})}}),c={host:'127.0.0.1',port,timeoutSec:2}
 try{await h.call('z2m_about');assert.equal((await h.call('z2m_parse_topic',{topic:'zigbee2mqtt/demo/set'})).readOnlyDiagnostic,false)
 const config=await h.call('z2m_validate_config',{yamlText:'mqtt:\n  server: mqtt://example\n  password: super-secret\nserial:\n  port: COM1\npermit_join: true\nfrontend:\n  enabled: true\n'});assert.ok(!JSON.stringify(config).includes('super-secret'));assert.ok((config.warnings as string[]).some(x=>x.includes('permit_join')))
 for(const n of ['z2m_bridge_state','z2m_bridge_info','z2m_list_devices','z2m_list_groups']){const r=await h.call(n,c);assert.equal(r.received,true);assert.ok(!JSON.stringify(r).includes('secret-test'))}
 const r=await h.call('z2m_device_state',{...c,friendlyName:'demo'});assert.equal((r.data as {temperature:number}).temperature,25);assert.equal(r.retained,true)
 const av=await h.call('z2m_availability',{...c,maxDevices:1});assert.equal((av.devices as {state:string}[])[0]?.state,'offline')
 const none=await h.call('z2m_device_state',{...c,timeoutSec:1,friendlyName:'unknown'});assert.equal(none.received,false)
 await assert.rejects(h.call('z2m_device_state',{...c,friendlyName:'demo/set'}));await assert.rejects(h.call('z2m_bridge_state',{...c,host:'8.8.8.8'}));assert.ok(!packets.includes('publish'))
 }finally{h.close();for(const s of sockets)s.destroy();await close(broker)}
})

test('ONVIF all fixed Get operations via local SOAP server, secret masking, no controls',async()=>{
 const actions:string[]=[],bodies:string[]=[]
 const responses:Record<string,string>={GetSystemDateAndTime:'<t:SystemDateAndTime><tt:UTCDateTime><tt:Time><tt:Hour>10</tt:Hour><tt:Minute>0</tt:Minute><tt:Second>0</tt:Second></tt:Time><tt:Date><tt:Year>2026</tt:Year><tt:Month>12</tt:Month><tt:Day>27</tt:Day></tt:Date></tt:UTCDateTime></t:SystemDateAndTime>',GetDeviceInformation:'<t:Manufacturer>Demo</t:Manufacturer><t:Model>Camera</t:Model>',GetCapabilities:'<t:Capabilities><tt:Media><tt:XAddr>http://127.0.0.1/onvif/media_service</tt:XAddr></tt:Media></t:Capabilities>',GetProfiles:'<t:Profiles token="p1"><tt:Name>Main</tt:Name><tt:VideoEncoderConfiguration><tt:Encoding>H264</tt:Encoding><tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution></tt:VideoEncoderConfiguration></t:Profiles>',GetStreamUri:'<t:MediaUri><tt:Uri>rtsp://alice:secret@127.0.0.1/stream?token=token-secret</tt:Uri></t:MediaUri>',GetSnapshotUri:'<t:MediaUri><tt:Uri>http://127.0.0.1/snapshot</tt:Uri></t:MediaUri>',GetStatus:'<t:PTZStatus><tt:Position><tt:PanTilt x="0.1" y="0.2"/><tt:Zoom x="0.3"/></tt:Position></t:PTZStatus>'}
 const server=httpServer(async(req,res)=>{let text='';for await(const chunk of req)text+=chunk;const action=/<t:(Get\w+)>/.exec(text)?.[1]??'';actions.push(action);bodies.push(text);const ns=req.url?.includes('/media')?'http://www.onvif.org/ver10/media/wsdl':req.url?.includes('/ptz')?'http://www.onvif.org/ver20/ptz/wsdl':'http://www.onvif.org/ver10/device/wsdl';res.writeHead(200,{'content-type':'application/soap+xml'});res.end('<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:t="'+ns+'" xmlns:tt="http://www.onvif.org/ver10/schema"><s:Body><t:'+action+'Response>'+responses[action]+'</t:'+action+'Response></s:Body></s:Envelope>')})
 const port=await listen(server),h=ctx({onvif:{env:()=>({ONVIF_USERNAME:'test',ONVIF_PASSWORD:'fake-password'})}}),c={host:'127.0.0.1',port}
 try{await h.call('onvif_about');const d=await h.call('onvif_parse_discovery',{xml:'<ProbeMatches><ProbeMatch><XAddrs>http://192.0.2.1/onvif/device</XAddrs></ProbeMatch></ProbeMatches>'});assert.equal((d.data as {count:number}).count,1);await assert.rejects(h.call('onvif_parse_discovery',{xml:'<!DOCTYPE x SYSTEM "http://127.0.0.1"><x/>'}))
 for(const n of ['onvif_check_endpoint','onvif_system_datetime','onvif_device_info','onvif_capabilities','onvif_profiles'])await h.call(n,c)
 const uri=await h.call('onvif_stream_uri',{...c,profileToken:'p1'});assert.equal((uri.data as {uri:string}).uri,'rtsp://[redacted]@127.0.0.1/stream?[redacted]')
 await h.call('onvif_snapshot_uri',{...c,profileToken:'p1'});await h.call('onvif_ptz_status',{...c,profileToken:'p1'})
 assert.ok(bodies.some(v=>v.includes('PasswordDigest')));assert.ok(bodies.every(v=>!v.includes('fake-password')));assert.ok(actions.every(a=>a.startsWith('Get')));await assert.rejects(h.call('onvif_device_info',{host:'8.8.8.8'}));await assert.rejects(h.call('onvif_device_info',{...c,servicePath:'/../x'}))
 }finally{h.close();await close(server)}
})

test('OPC UA offline NodeId and endpoint validation',async()=>{const h=ctx({opcua:{worker:async(action,input)=>({action,input})}});try{const v=await h.call('opcua_version');assert.match(String(v.version),/^2\./);await h.call('opcua_help');const p=await h.call('opcua_parse_nodeid',{nodeId:'ns=2;s=AHU.Temp'});assert.equal(p.canonical,'ns=2;s=AHU.Temp');await assert.rejects(h.call('opcua_parse_nodeid',{nodeId:'ns=65536;i=1'}));await assert.rejects(h.call('opcua_read',{url:'opc.tcp://8.8.8.8:4840',nodeId:'i=1'}));await assert.rejects(h.call('opcua_read',{url:'opc.tcp://user:password@127.0.0.1:4840',nodeId:'i=1'}));await assert.rejects(h.call('opcua_read',{url:'opc.tcp://127.0.0.1:4840',nodeId:'i=1',write:1}))}finally{h.close()}})

test('OPC UA real client against loopback server, browse/read/resolve/subscription',async()=>{
 const temp=await mkdtemp(path.join(os.tmpdir(),'mcps-opcua-test-'));const probe=netServer();const port=await listen(probe);await close(probe)
 const manager=new OPCUACertificateManager({rootFolder:temp,automaticallyAcceptUnknownCertificate:false})
 const server=new OPCUAServer({port,host:'127.0.0.1',hostname:'127.0.0.1',resourcePath:'/UA/mcps',securityPolicies:[SecurityPolicy.None],securityModes:[MessageSecurityMode.None],allowAnonymous:true,serverCertificateManager:manager})
 const h=ctx();try{
  await server.initialize();const addressSpace=server.engine.addressSpace!,ns=addressSpace.getOwnNamespace()
  const root=ns.addObject({organizedBy:addressSpace.rootFolder.objects,browseName:'DemoAHU'})
  const variable=ns.addVariable({componentOf:root,browseName:'Temperature',nodeId:'s=DemoAHU.Temp',dataType:'Double',value:{get:()=>new Variant({dataType:DataType.Double,value:23.5})}})
  await server.start();const url='opc.tcp://127.0.0.1:'+port+'/UA/mcps',i={url,timeoutSec:10},nodeId=variable.nodeId.toString()
  const discovery=await h.call('opcua_discover',i);assert.ok((discovery.data as {count:number}).count>0)
  await h.call('opcua_server_info',i)
  const r=await h.call('opcua_read',{...i,nodeId});assert.equal((r.data as {value:{value:number,good:boolean}}).value.value,23.5);assert.equal((r.data as {value:{good:boolean}}).value.good,true)
  const b=await h.call('opcua_browse',{...i,nodeId:root.nodeId.toString(),depth:1,maxNodes:10});assert.ok(JSON.stringify(b).includes('Temperature'))
  const found=await h.call('opcua_resolve_path',{...i,startNodeId:root.nodeId.toString(),path:[{namespaceIndex:ns.index,name:'Temperature'}]});assert.equal((found.data as {nodeId:string}).nodeId,nodeId)
  const s=await h.call('opcua_subscribe_once',{...i,nodeId,durationSec:2,maxEvents:3});assert.ok((s.data as {count:number}).count>=1)
 }finally{h.close();await server.shutdown(0).catch(()=>{});await manager.dispose().catch(()=>{});await rm(temp,{recursive:true,force:true})}
})
void run()
