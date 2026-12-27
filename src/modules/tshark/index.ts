import { z } from 'zod'
import { statSync, openSync, readSync, closeSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { ToolCli, toolsDir, platformNames, limitText, type ToolRunner } from '../../core/tool-cli.js'

export interface TsharkModuleOptions { cliPath?: string; capinfosPath?: string; runner?: ToolRunner }
const annotations = {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false}
const pcap = z.string().min(1).max(4096).describe('Existing local .pcap or .pcapng file (max 100 MiB)')
const filter = z.string().max(512).refine(v=>!/[\0\r\n]/.test(v)).describe('Wireshark display filter; not a capture filter')
const fields = ['frame.number','frame.time_relative','frame.len','frame.protocols','ip.src','ip.dst','ipv6.src','ipv6.dst','tcp.srcport','tcp.dstport','udp.srcport','udp.dstport','modbus.func_code','modbus.regval_uint16','mqtt.topic','mqtt.msgtype','bacnet.apdu_type','tcp.analysis.retransmission'] as const
const protocols = [
 ['Modbus','modbus || mbtcp'],['MQTT','mqtt'],['BACnet','bacnet || bvlc'],['KNX/IP','kip'],
 ['RTSP','rtsp'],['SNMP','snmp'],['WS-Discovery（UDP 3702 候選）','udp.port == 3702'],
 ['ARP','arp'],['DHCP','dhcp || dhcpv6'],['LLDP','lldp']
] as const
function localCapture(file:string) {
 if(!path.isAbsolute(file)||/^[/\\]{2}/.test(file)||!(/\.pcap(?:ng)?$/i.test(file))) throw new ToolboxError('invalid-parameter','Choose an absolute local .pcap or .pcapng path')
 let actual:string
 try { actual=realpathSync(file); const fs=statSync(actual); if(!fs.isFile()||fs.size<4||fs.size>100*1024*1024||/^[/\\]{2}/.test(actual)) throw Error() } catch { throw new ToolboxError('invalid-parameter','Capture file is missing, outside local storage, or exceeds 100 MiB') }
 const fd=openSync(actual,'r'); const magic=Buffer.alloc(4)
 try {readSync(fd,magic,0,4,0)} finally {closeSync(fd)}
 if(!['d4c3b2a1','a1b2c3d4','4d3cb2a1','a1b23c4d','0a0d0d0a'].includes(magic.toString('hex'))) throw new ToolboxError('invalid-parameter','Not a recognized PCAP/PCAPNG header')
 return actual
}
const textOut=z.object({text:z.string(),truncated:z.boolean(),totalChars:z.number().int().nonnegative()})
const render=(r:{text:string})=>r.text
const textResult=(s:string)=>limitText(s,30000)
export function createTsharkModule(options:TsharkModuleOptions={}) {
 const dir=toolsDir('tshark')
 const make=(name:string,envVar:string,p?:string)=>new ToolCli({envVar,toolDir:dir,
  candidates:platformNames(name,process.platform==='win32'?[path.join('portable','App','Wireshark',name+'.exe'),path.join(process.env.ProgramFiles??'C:\\Program Files','Wireshark',name+'.exe')]:[]),
  pathNames:platformNames(name),...(p?{cliPath:p}:{}),...(options.runner?{runner:options.runner}:{})})
 const cli=make('tshark','TSHARK_BIN',options.cliPath), capinfos=make('capinfos','CAPINFOS_BIN',options.capinfosPath)
 async function run(args:string[], timeoutMs=30000, maxOutputBytes=512*1024) {
  try {return (await cli.run(args,{timeoutMs,maxOutputBytes})).stdout} catch(e) {
   if(e instanceof ToolboxError && e.code==='not-found') throw new ToolboxError('not-found','TShark not installed. Install official Wireshark/TShark separately or set TSHARK_BIN; no capture driver is required for saved files.')
   throw e
  }
 }
 function readArgs(file:string){return ['-n','-r',localCapture(file)]}
 function fieldArgs(names:readonly string[]) {return ['-T','fields','-E','separator=/t','-E','occurrence=f',...names.flatMap(n=>['-e',n])]}
 const version=defineCommand({name:'tshark_version',title:'TShark version',description:'Read installed Wireshark TShark CLI version; no packet capture.',input:z.object({}).strict(),output:textOut,annotations,render,async handler(){return textResult(await run(['-v'],10000,32768))}})
 const help=defineCommand({name:'tshark_help',title:'TShark help',description:'Show TShark local CLI help without performing packet capture.',input:z.object({}).strict(),output:textOut,annotations,render,async handler(){return textResult(await run(['-h'],10000))}})
 const interfaces=defineCommand({name:'tshark_list_interfaces',title:'TShark interfaces',description:'List installed capture interfaces by name only; never starts a capture.',input:z.object({}).strict(),output:textOut,annotations,render,async handler(){return textResult(await run(['-D'],10000))}})
 const list=defineCommand({name:'tshark_list_protocols',title:'TShark protocol names',description:'List recognized dissector names, optionally filtered by a plain keyword; offline.',input:z.object({search:z.string().max(80).optional()}).strict(),output:textOut,annotations,render,async handler({search}){const lines=(await run(['-G','protocols'],15000,1024*1024)).split(/\r?\n/);return textResult(lines.filter(l=>!search||l.toLowerCase().includes(search.toLowerCase())).join('\n'))}})
 const summary=defineCommand({name:'tshark_pcap_summary',title:'Saved capture summary',description:'Summarize a local capture file, protocol hierarchy and IP conversations without DNS lookups or live capture. Capinfos is optional.',input:z.object({pcapPath:pcap}).strict(),output:z.object({captureInfo:z.string().nullable(),statistics:z.string(),truncated:z.boolean()}),annotations,render:o=>JSON.stringify(o),async handler({pcapPath}){
  const a=readArgs(pcapPath); const stats=textResult(await run([...a,'-q','-z','io,phs','-z','conv,ip']))
  let info:string|null=null;try{info=textResult((await capinfos.run([a[2]!],{timeoutMs:10000,maxOutputBytes:65536})).stdout).text}catch(e){if(!(e instanceof ToolboxError)||e.code!=='not-found')throw e}
  return {captureInfo:info,statistics:stats.text,truncated:stats.truncated}
 }})
 const read=defineCommand({name:'tshark_read_pcap',title:'Read saved capture fields',description:'Read a bounded number of selected metadata or protocol fields from saved PCAP using an optional display filter. No network capture, DNS or payload dump. Captures may contain sensitive addresses.',input:z.object({pcapPath:pcap,displayFilter:filter.optional(),fields:z.array(z.enum(fields)).min(1).max(12).default(['frame.number','frame.time_relative','frame.protocols']),maxFrames:z.number().int().min(1).max(1000).default(100)}).strict(),output:z.object({fields:z.array(z.string()),rows:z.array(z.array(z.string())),matchedRows:z.number().int(),limitReached:z.boolean()}),annotations,render:o=>JSON.stringify(o),async handler(i){
  const result=await run([...readArgs(i.pcapPath),...(i.displayFilter?['-Y',i.displayFilter]:[]),...fieldArgs(i.fields)],30000,512*1024)
  const rows=result.split(/\r?\n/).filter(l=>l!=='').map(l=>l.split('\t'))
  return {fields:i.fields,rows:rows.slice(0,i.maxFrames),matchedRows:rows.length,limitReached:rows.length>i.maxFrames}
 }})
 const check=defineCommand({name:'tshark_check_filter',title:'Check display filter',description:'Validate display filter against a saved capture and count matching frames; output cap or error is not a zero count.',input:z.object({pcapPath:pcap,displayFilter:filter.min(1)}).strict(),output:z.object({matches:z.number().int().nonnegative()}),annotations,render:o=>JSON.stringify(o),async handler(i){return {matches:(await run([...readArgs(i.pcapPath),'-Y',i.displayFilter,...fieldArgs(['frame.number'])])).split(/\r?\n/).filter(s=>/^\d+$/.test(s.trim())).length}}})
 const scan=defineCommand({name:'tshark_weak_current_scan',title:'Weak-current protocols in saved capture',description:'Scan a saved pcap for ten weak-current protocol/discovery categories. Counts overlap; UDP 3702 is only a WS-Discovery candidate. No capture or payload output.',input:z.object({pcapPath:pcap}).strict(),output:z.object({protocols:z.array(z.object({label:z.string(),filter:z.string(),count:z.number().int(),exampleFrames:z.array(z.string())})),note:z.string()}),annotations,render:o=>JSON.stringify(o),async handler(i){
  const a=readArgs(i.pcapPath);const results=[]
  for(const [label,f] of protocols){const frames=(await run([...a,'-Y',f,...fieldArgs(['frame.number'])],4000)).split(/\r?\n/).filter(s=>/^\d+$/.test(s.trim()));results.push({label,filter:f,count:frames.length,exampleFrames:frames.slice(0,5)})}
  return {protocols:results,note:'Counts may overlap; zero only means no decoded matching packets in this file, not absence from the live network.'}
 }})
 const expert=defineCommand({name:'tshark_expert_info',title:'Saved capture expert diagnostics',description:'Read bounded Wireshark expert severity and group fields (retransmission, malformed etc.) from saved capture; no packet contents.',input:z.object({pcapPath:pcap,maxFrames:z.number().int().min(1).max(500).default(100)}).strict(),output:z.object({rows:z.array(z.array(z.string())),matchedRows:z.number().int(),limitReached:z.boolean()}),annotations,render:o=>JSON.stringify(o),async handler(i){const rows=(await run([...readArgs(i.pcapPath),'-Y','_ws.expert',...fieldArgs(['frame.number','_ws.expert.severity','_ws.expert.group'])])).split(/\r?\n/).filter(Boolean).map(l=>l.split('\t'));return {rows:rows.slice(0,i.maxFrames),matchedRows:rows.length,limitReached:rows.length>i.maxFrames}}})
 return {commands:[version,help,interfaces,list,summary,read,check,scan,expert],cli}
}
