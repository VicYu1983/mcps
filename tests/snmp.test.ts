/** net-snmp 模組：註冊、參數映射、community 不外洩、逾時與失敗映射。 */
import { assert, run, test } from './helpers.js'
import { ToolboxError, toToolboxError } from '../src/core/errors.js'
import type { RunToolResult } from '../src/core/cli.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import type { ToolRunOptions, ToolRunner } from '../src/core/tool-cli.js'
import { JobManager } from '../src/runtime/jobs.js'

type Reply = Partial<RunToolResult> | ((args: string[]) => Partial<RunToolResult>)

function harness(reply: Reply = {}) {
  const calls: Array<{ command: string; args: string[]; timeoutMs: number }> = []
  const runner: ToolRunner = async (command, args, options: ToolRunOptions) => {
    calls.push({ command, args, timeoutMs: options.timeoutMs })
    const extra = typeof reply === 'function' ? reply(args) : reply
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { snmp: { walkPath: 'fake-snmpwalk', getPath: 'fake-snmpget', runner } })
  return {
    registry,
    calls,
    close: () => {
      modules.modbus.service.close()
      jobs.dispose()
    },
  }
}

type Harness = ReturnType<typeof harness>

function call(context: Harness, name: string, input: unknown) {
  return callCommand(context.registry, name, input)
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => assert.fail('expected rejection'),
    (error: unknown) => error,
  )
}

const SYSTEM_OIDS = [
  '1.3.6.1.2.1.1.1.0',
  '1.3.6.1.2.1.1.5.0',
  '1.3.6.1.2.1.1.3.0',
  '1.3.6.1.2.1.1.6.0',
  '1.3.6.1.2.1.1.4.0',
]

test('註冊：五個 snmp_ 工具同時掛 MCP 與 Web', () => {
  const context = harness()
  try {
    for (const name of ['snmp_version', 'snmp_help', 'snmp_system_info', 'snmp_get', 'snmp_walk']) {
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
    }
  } finally {
    context.close()
  }
})

test('snmp_version：執行 snmpwalk -V（版本輸出可能在 stderr）', async () => {
  const context = harness({ stderr: 'NET-SNMP version: 5.9.3\n' })
  try {
    const { structured } = await call(context, 'snmp_version', {})
    assert.equal(structured.version, 'NET-SNMP version: 5.9.3')
    assert.equal(context.calls[0]!.command, 'fake-snmpwalk')
    assert.deepEqual(context.calls[0]!.args, ['-V'])
  } finally {
    context.close()
  }
})

test('snmp_help：exit code 1 與 stderr 說明視為正常', async () => {
  const context = harness({ code: 1, stderr: 'USAGE: snmpwalk [OPTIONS] AGENT OID\n' })
  try {
    const { structured } = await call(context, 'snmp_help', {})
    assert.match(String(structured.text), /snmpwalk \[OPTIONS\]/)
    assert.equal(context.calls[0]!.command, 'fake-snmpwalk')
  } finally {
    context.close()
  }
})

test('snmp_system_info：版本／community／埠／OID 映射，community 不出現在結果', async () => {
  const context = harness({ stdout: 'SNMPv2-MIB::sysDescr.0 = STRING: Switch X\n', durationMs: 45 })
  try {
    const { structured, text } = await call(context, 'snmp_system_info', {
      host: '192.168.1.1',
      community: 's3cret-ro',
      version: '1',
      port: 1161,
      timeoutSec: 2,
    })
    const args = context.calls[0]!.args
    assert.deepEqual(args.slice(0, 8), ['-v1', '-c', 's3cret-ro', '-t', '2', '-r', '1', '-On'])
    assert.equal(args[8], '192.168.1.1:1161')
    assert.deepEqual(args.slice(9), SYSTEM_OIDS)
    assert.equal(context.calls[0]!.timeoutMs, 12_000)
    assert.equal(structured.host, '192.168.1.1')
    assert.equal(structured.oid, null)
    assert.equal(structured.version, '1')
    assert.ok(!text.includes('s3cret-ro'))
    assert.ok(!JSON.stringify(structured).includes('s3cret-ro'))
  } finally {
    context.close()
  }
})

test('snmp_get：預設 v2c／public／port 161，OID 去前導點', async () => {
  const context = harness({ stdout: '1.3.6.1.2.1.2.2.1.10.1 = Counter32: 12345\n' })
  try {
    const { structured } = await call(context, 'snmp_get', {
      host: '10.0.0.1',
      oid: '.1.3.6.1.2.1.2.2.1.10.1',
    })
    assert.equal(context.calls[0]!.command, 'fake-snmpget')
    const args = context.calls[0]!.args
    assert.equal(args[0], '-v2c')
    assert.equal(args[1], '-c')
    assert.equal(args[2], 'public')
    assert.equal(args[8], '10.0.0.1')
    assert.equal(args[9], '1.3.6.1.2.1.2.2.1.10.1')
    assert.equal(context.calls[0]!.timeoutMs, 15_000)
    assert.equal(structured.oid, '1.3.6.1.2.1.2.2.1.10.1')
  } finally {
    context.close()
  }
})

test('snmp_walk：使用 snmpwalk、逾時增加 25 秒，輸出截斷', async () => {
  const context = harness({ stdout: `${'x'.repeat(35_000)}\n`, stderr: 'warning\n' })
  try {
    const { structured } = await call(context, 'snmp_walk', {
      host: '192.168.1.1',
      oid: '1.3.6.1.2.1.2.2.1.2',
      timeoutSec: 3,
    })
    assert.equal(context.calls[0]!.command, 'fake-snmpwalk')
    assert.equal(context.calls[0]!.args[8], '192.168.1.1')
    assert.equal(context.calls[0]!.args[9], '1.3.6.1.2.1.2.2.1.2')
    assert.equal(context.calls[0]!.timeoutMs, 28_000)
    assert.equal(structured.truncated, true)
    const out = structured as any
    assert.equal(out.output.length, 30_000)
    assert.ok(out.totalChars > 35_000)
    assert.match(String(out.summary), /truncated/)
  } finally {
    context.close()
  }
})

test('SNMP 失敗：逾時關鍵字轉成 timeout 錯誤碼', async () => {
  const context = harness({ code: 2, stderr: 'Timeout: No Response from 192.168.1.1.\n' })
  try {
    const error = await rejection(call(context, 'snmp_get', { host: '192.168.1.1', oid: '1.3.6.1.2.1.1.1.0' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'timeout')
  } finally {
    context.close()
  }
})

test('SNMP 驗證：拒絕 v3、非法 host／community／OID，不執行子程序', async () => {
  const context = harness()
  try {
    const invalid: Array<Record<string, unknown>> = [
      { host: '192.168.1.1', oid: '1.2.3', version: '3' },
      { host: '-evil', oid: '1.2.3' },
      { host: '192.168.1.1', oid: '1.2.3', community: '-c' },
      { host: '192.168.1.1', oid: '1.2.3', community: 'bad value' },
      { host: '192.168.1.1', oid: 'sysDescr.0' },
      { host: '192.168.1.1', oid: '1.2.3', port: 0 },
      { host: '192.168.1.1', oid: '1.2.3', timeoutSec: 31 },
    ]
    for (const input of invalid) {
      const error = toToolboxError(await rejection(call(context, 'snmp_get', input)))
      assert.ok(error instanceof ToolboxError)
      assert.equal(error.code, 'invalid-parameter')
    }
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

run()
