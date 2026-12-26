import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { assert, run, test } from './helpers.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { createDaselModule } from '../src/modules/dasel/index.js'
import { JobManager } from '../src/runtime/jobs.js'
import { ToolboxError } from '../src/core/errors.js'
import type { ToolRunner, ToolRunOptions } from '../src/core/tool-cli.js'

const csv = '匯流排,站號,點位,說明\nA,01,003,"測試,第一組"\nA,01,003,重複\nB,01,003,另一組\nA,01,,空白\nA,1,003,不同站號\n'
const keys = ['匯流排','站號','點位']
const fixture = [
  {'匯流排':'A','站號':'01','點位':'003','說明':'測試,第一組'},
  {'匯流排':'A','站號':'01','點位':'003','說明':'重複'},
  {'匯流排':'B','站號':'01','點位':'003','說明':'另一組'},
  {'匯流排':'A','站號':'01','點位':'','說明':'空白'},
  {'匯流排':'A','站號':'1','點位':'003','說明':'不同站號'},
]
function harness(stdout: string) {
  const calls: {args: string[]; options: ToolRunOptions}[] = []
  const runner: ToolRunner = async (_cmd,args,options) => { calls.push({args,options}); return {code:0,stdout,stderr:'',durationMs:1} }
  const jobs = new JobManager({sweepIntervalMs:0})
  const registry = new CommandRegistry()
  const modules = loadModules(registry,{jobs},{dasel:{cliPath:'dasel-test',runner}})
  return {calls,registry,call:(name:string,input:unknown)=>callCommand(registry,name,input),
    close:()=>{modules.modbus.service.close();jobs.dispose()}}
}
test('dasel shared registration and version', async()=>{
  const h=harness('3.12.1\n')
  try {
    for(const surface of ['mcp','web'] as const) for(const name of ['dasel_version','dasel_csv_check'])
      assert.ok(h.registry.listFor(surface).some(c=>c.name===name))
    assert.equal((await h.call('dasel_version',{})).structured.version,'3.12.1')
  } finally {h.close()}
})
test('dasel fixed query, compound keys, leading zeros and blank keys', async()=>{
  const h=harness(JSON.stringify(fixture))
  try {
    const result=(await h.call('dasel_csv_check',{csvText:csv,keyColumns:keys})).structured
    assert.equal(result.rowCount,5)
    assert.deepEqual(result.duplicateGroups,[{key:['A','01','003'],rows:[1,2],rowCount:2}])
    assert.deepEqual(result.blankKeyRows,[4])
    assert.equal(result.truncated,false)
    assert.deepEqual(h.calls[0]!.args, ['query','--config',process.platform==='win32'?'NUL':'/dev/null','-i','csv','-o','json','--compact'])
    assert.equal(h.calls[0]!.options.stdin,csv)
    assert.equal(h.calls[0]!.options.maxOutputBytes,512*1024)
    await assert.rejects(h.call('dasel_csv_check',{csvText:'x,x\n1,2',keyColumns:['x']}))
    await assert.rejects(h.call('dasel_csv_check',{csvText:csv,keyColumns:['missing']}))
    await assert.rejects(h.call('dasel_csv_check',{csvText:csv,keyColumns:keys,query:'file("private")'}))
    await assert.rejects(h.call('dasel_csv_check',{csvText:'欄\n'+'測'.repeat(100000),keyColumns:['欄']}))
    assert.equal(h.calls.length,1)
  } finally {h.close()}
})
test('dasel malformed or incomplete result rejected', async()=>{
  for(const output of ['not json','[{"站號":"01"}]']) {
    const h=harness(output)
    try { await assert.rejects(h.call('dasel_csv_check',{csvText:csv,keyColumns:keys}),
      (e:unknown)=>e instanceof ToolboxError&&e.code==='protocol-error') }
    finally {h.close()}
  }
})
test('real Dasel via MCP stdio', async()=>{
  let bin:string
  try {bin=createDaselModule().cli.resolve()} catch(e) {
    if(!(e instanceof ToolboxError)||e.code!=='not-found'||process.env.DASEL_BIN) throw e
    process.stdout.write('       skip dasel smoke test: CLI missing\n');return
  }
  const client=new Client({name:'dasel-test',version:'0.0.0'})
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:['--import','tsx','src/index.ts'],cwd:process.cwd(),env:{DASEL_BIN:bin},stderr:'pipe'}))
    const {tools}=await client.listTools();assert.ok(tools.some(t=>t.name==='dasel_csv_check'))
    const v=await client.callTool({name:'dasel_version',arguments:{}});assert.ok(!v.isError,JSON.stringify(v))
    assert.equal((v.structuredContent as {version:string}).version,'3.12.1')
    const r=await client.callTool({name:'dasel_csv_check',arguments:{csvText:csv,keyColumns:keys}})
    assert.ok(!r.isError,JSON.stringify(r))
    const result=r.structuredContent as {rowCount:number;duplicateGroups:unknown[];blankKeyRows:number[]}
    assert.equal(result.rowCount,5);assert.deepEqual(result.duplicateGroups,[{key:['A','01','003'],rows:[1,2],rowCount:2}]);assert.deepEqual(result.blankKeyRows,[4])
    const bad=await client.callTool({name:'dasel_csv_check',arguments:{csvText:'a,b\n1,2,3',keyColumns:['a']}})
    assert.ok(bad.isError)
  } finally {await client.close().catch(()=>{})}
})
void run()
