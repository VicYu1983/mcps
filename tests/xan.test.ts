import { readFile } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { assert, run, test } from './helpers.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { createXanModule } from '../src/modules/xan/index.js'
import { JobManager } from '../src/runtime/jobs.js'
import { ToolboxError } from '../src/core/errors.js'
import type { ToolRunner, ToolRunOptions } from '../src/core/tool-cli.js'

const leftCsv = '\uFEFFbus,station,note\r\nA,007,"old, note"\r\nB,007,stable\r\nA,7,distinct\r\nA,008,left\r\n'
const rightCsv = 'note,station,bus\n"new\nnote",007,A\nstable,007,B\ndistinct,7,A\nright,009,A\n'
const keyColumns = ['bus','station']
const input = { leftCsv,rightCsv,keyColumns }
const joined = 'l_key,l_row,r_key,r_row\nk1,1,k1,1\nk2,2,k2,2\nk3,3,k3,3\nk4,4,,\n,,k5,4\n'
function harness(output: string) {
  const calls: {args:string[]; options:ToolRunOptions; right?:string}[] = []
  const runner:ToolRunner = async (_exe,args,opts) => {
    const right = args[0] === 'join' ? await readFile(args.at(-1)!,'utf8') : undefined
    calls.push({args,options:opts,...(right===undefined?{}:{right})})
    return {code:0,stdout:output,stderr:'',durationMs:1}
  }
  const jobs = new JobManager({sweepIntervalMs:0})
  const registry = new CommandRegistry()
  const modules = loadModules(registry,{jobs},{xan:{cliPath:'xan-test',runner}})
  return {calls,registry,call:(name:string,args:unknown)=>callCommand(registry,name,args),
    close:()=>{modules.modbus.service.close();jobs.dispose()}}
}
function verify(o:unknown) {
  const r=o as {leftRows:number;rightRows:number;leftOnlyCount:number;rightOnlyCount:number;changedCount:number;unchangedCount:number;leftOnly:unknown[];rightOnly:unknown[];changed:unknown[];truncated:boolean}
  assert.equal(r.leftRows,4);assert.equal(r.rightRows,4)
  assert.equal(r.leftOnlyCount,1);assert.equal(r.rightOnlyCount,1);assert.equal(r.changedCount,1);assert.equal(r.unchangedCount,2)
  assert.deepEqual(r.leftOnly,[{key:['A','008'],leftRow:4,rightRow:null,changedColumns:[]}])
  assert.deepEqual(r.rightOnly,[{key:['A','009'],leftRow:null,rightRow:4,changedColumns:[]}])
  assert.deepEqual(r.changed,[{key:['A','007'],leftRow:1,rightRow:1,changedColumns:['note']}])
  assert.equal(r.truncated,false)
}
test('Xan registered on MCP and Web, version',async()=>{
  const h=harness('0.61.0\n')
  try {
    for(const surface of ['mcp','web'] as const) for(const name of ['xan_version','xan_csv_compare'])
      assert.ok(h.registry.listFor(surface).some(c=>c.name===name))
    assert.equal((await h.call('xan_version',{})).structured.version,'0.61.0')
  } finally {h.close()}
})
test('fixed full join, BOM, reordered columns, quoted data and leading zeros',async()=>{
  const h=harness(joined)
  try {
    verify((await h.call('xan_csv_compare',input)).structured)
    const call=h.calls[0]!
    assert.deepEqual(call.args.slice(0,-1),['join','--full','--drop-key','none','--prefix-left','l_','--prefix-right','r_','key','-','key'])
    assert.equal(call.options.stdin,'key,row\nk1,1\nk2,2\nk3,3\nk4,4\n')
    assert.equal(call.right,'key,row\nk1,1\nk2,2\nk3,3\nk5,4\n')
    assert.equal(call.options.timeoutMs,10000)
    await assert.rejects(readFile(call.args.at(-1)!,'utf8'))
  } finally {h.close()}
})
test('refuse ambiguous, malformed, missing, duplicate keys and arbitrary input',async()=>{
  const h=harness(joined)
  try {
    for(const bad of [
      {...input,leftCsv:'bus,station,station\nA,007,old'},
      {...input,leftCsv:'bus,station,note\nA,,x'},
      {...input,leftCsv:'bus,station,note\nA,007,x\nA,007,y'},
      {...input,leftCsv:'bus,station,note\nA,007'},
      {...input,leftCsv:'bus,station,note\nA,007,"bad'},
      {...input,leftCsv:'bus,station,note\nA,007,"bad"x'},
      {...input,keyColumns:['bus','missing']},
      {...input,keyColumns:['bus','bus']},
      {...input,rightCsv:'bus,station,other\nA,007,x'},
      {...input,leftCsv:'bus,station,note\nA,007,'+'測'.repeat(90000)},
      {...input,query:'arbitrary'},
      {...input,leftCsv:'bus,station,note\n'+Array.from({length:2001},(_,i)=>'B,'+i+',x\n').join('')},
    ]) await assert.rejects(h.call('xan_csv_compare',bad))
    assert.equal(h.calls.length,0)
  } finally {h.close()}
})
test('refuse incomplete or incorrect CLI join output',async()=>{
  for(const output of ['garbage',joined.replace('k4,4,,\n',''),joined.replace('k1,1,k1,1','k1,1,,'),
    joined.replace('k1,1,k1,1','k1,1,k2,2'),joined+'k1,1,k1,1\n']) {
    const h=harness(output)
    try {await assert.rejects(h.call('xan_csv_compare',input),(e:unknown)=>e instanceof ToolboxError&&e.code==='protocol-error')}
    finally {h.close()}
  }
})
test('real Xan via MCP stdio: exact key comparison and no inferred field additions',async()=>{
  let bin:string
  try {bin=createXanModule().cli.resolve()} catch(e) {
    if(!(e instanceof ToolboxError)||e.code!=='not-found'||process.env.XAN_BIN) throw e
    process.stdout.write('       skip xan smoke test: CLI missing\n');return
  }
  const client=new Client({name:'xan-test',version:'0.0.0'})
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:['--import','tsx','src/index.ts'],cwd:process.cwd(),env:{XAN_BIN:bin},stderr:'pipe'}))
    const tools=(await client.listTools()).tools
    assert.ok(tools.some(t=>t.name==='xan_csv_compare'))
    const v=await client.callTool({name:'xan_version',arguments:{}});assert.ok(!v.isError,JSON.stringify(v))
    assert.equal((v.structuredContent as {version:string}).version,'0.61.0')
    const r=await client.callTool({name:'xan_csv_compare',arguments:input});assert.ok(!r.isError,JSON.stringify(r));verify(r.structuredContent)
    const scope=await client.callTool({name:'xan_csv_compare',arguments:{leftCsv:'bus,station\nSIM-A,007\n',rightCsv:'bus,station\nSIM-B,007\n',keyColumns}})
    assert.ok(!scope.isError,JSON.stringify(scope))
    const s=scope.structuredContent as {leftOnlyCount:number;rightOnlyCount:number;changedCount:number;unchangedCount:number}
    assert.equal(s.leftOnlyCount,1);assert.equal(s.rightOnlyCount,1);assert.equal(s.changedCount,0);assert.equal(s.unchangedCount,0)
    const empty=await client.callTool({name:'xan_csv_compare',arguments:{leftCsv:'bus,station\n',rightCsv:'bus,station\n',keyColumns}})
    assert.ok(!empty.isError,JSON.stringify(empty));assert.equal((empty.structuredContent as {leftRows:number}).leftRows,0)
    const trunc=await client.callTool({name:'xan_csv_compare',arguments:{leftCsv:'bus,station\n'+Array.from({length:101},(_,i)=>'A,'+i+'\n').join(''),rightCsv:'bus,station\n',keyColumns}})
    assert.ok(!trunc.isError,JSON.stringify(trunc))
    const t=trunc.structuredContent as {leftOnlyCount:number;leftOnly:unknown[];truncated:boolean}
    assert.equal(t.leftOnlyCount,101);assert.equal(t.leftOnly.length,100);assert.equal(t.truncated,true)
    const bad=await client.callTool({name:'xan_csv_compare',arguments:{...input,leftCsv:'bus,station,note\nA,007,x\nA,007,y'}})
    assert.ok(bad.isError)
  } finally {await client.close().catch(()=>{})}
})
void run()
