import { z } from 'zod'
import { isIP } from 'node:net'
import { isPrivateHost } from '../../core/private-ip.js'
import { ToolboxError } from '../../core/errors.js'
export function parseNodeId(raw:string) {
 const m=/^(?:ns=(\d{1,5});)?([isgb])=(.+)$/.exec(raw)
 if(!m||/[\x00-\x1f]/.test(raw)||raw.length>512) throw new ToolboxError('invalid-parameter','Use ns=2;i=123, ns=2;s=Name, ns=2;g=UUID or ns=2;b=base64')
 const namespace=Number(m[1]??0),kind=m[2]!,value=m[3]!
 if(namespace>65535)throw new ToolboxError('invalid-parameter','Namespace index must be 0-65535')
 if(kind==='i'&&(!/^\d{1,10}$/.test(value)||Number(value)>4294967295))throw new ToolboxError('invalid-parameter','Numeric NodeId must be UInt32')
 if(kind==='g'&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))throw new ToolboxError('invalid-parameter','Invalid GUID NodeId')
 if(kind==='b'&&(!/^[A-Za-z0-9+/]+={0,2}$/.test(value)||Buffer.from(value,'base64').toString('base64')!==value))throw new ToolboxError('invalid-parameter','Invalid canonical base64 NodeId')
 return {namespace,kind,identifier:kind==='i'?Number(value):value,canonical:'ns='+namespace+';'+kind+'='+(kind==='i'?Number(value):value)}
}
export function endpoint(raw:string):string {
 let u:URL;try{u=new URL(raw)}catch{throw new ToolboxError('invalid-parameter','Invalid OPC UA endpoint')}
 const host=u.hostname.replace(/^\[|\]$/g,'')
 if(u.protocol!=='opc.tcp:'||!isIP(host)||!isPrivateHost(host)||u.username||u.password||u.search||u.hash||!u.port||Number(u.port)<1||Number(u.port)>65535||u.pathname.length>200||/[\x00-\x20]/.test(raw))throw new ToolboxError('invalid-parameter','Use a literal private opc.tcp://IP:port endpoint, no credentials/query')
 return u.href
}
export const connection=z.object({url:z.string().min(1).max(320).transform(endpoint),timeoutSec:z.number().int().min(2).max(12).default(8),security:z.enum(['None','Basic256Sha256']).default('None')}).strict()
export const nodeId=z.string().max(512).transform(v=>parseNodeId(v).canonical)
export const browseInput=connection.extend({nodeId:nodeId.default('ns=0;i=85'),depth:z.number().int().min(1).max(3).default(1),maxNodes:z.number().int().min(1).max(100).default(40)}).strict()
export const readInput=connection.extend({nodeId}).strict()
export const pathInput=connection.extend({startNodeId:nodeId.default('ns=0;i=84'),path:z.array(z.object({namespaceIndex:z.number().int().min(0).max(65535),name:z.string().min(1).max(100)}).strict()).min(1).max(8)}).strict()
export const subscribeInput=connection.extend({nodeId,durationSec:z.number().int().min(1).max(10).default(5),maxEvents:z.number().int().min(1).max(50).default(10)}).strict()
