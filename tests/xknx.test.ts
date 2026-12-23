/** xknx 模組：註冊、版本／說明、閘道掃描、群組唯讀讀取、離線 DPT 解碼與位址解析。 */
import { assert, run, test } from './helpers.js'
import { ToolboxError, toToolboxError } from '../src/core/errors.js'
import type { RunToolResult } from '../src/core/cli.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import type { ToolRunner } from '../src/core/tool-cli.js'
import { JobManager } from '../src/runtime/jobs.js'

interface Call {
  command: string
  args: string[]
  timeoutMs: number
  allowNonZeroExit: boolean | undefined
  env: Record<string, string> | undefined
}

type Reply = Partial<RunToolResult> | ((command: string, args: string[]) => Partial<RunToolResult>)

function harness(reply: Reply = {}) {
  const calls: Call[] = []
  const runner: ToolRunner = async (command, args, runOptions) => {
    calls.push({
      command,
      args,
      timeoutMs: runOptions.timeoutMs,
      allowNonZeroExit: runOptions.allowNonZeroExit,
      env: runOptions.env,
    })
    const extra = typeof reply === 'function' ? reply(command, args) : reply
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(
    registry,
    { jobs },
    { xknx: { cliPath: 'fake-xknx', pythonPath: 'fake-python', runner } },
  )
  return {
    registry,
    modules,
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

async function toolboxRejection(promise: Promise<unknown>): Promise<ToolboxError> {
  return toToolboxError(await rejection(promise))
}

const XKNX_TOOLS = [
  'xknx_version',
  'xknx_help',
  'xknx_scan_gateways',
  'xknx_group_read',
  'xknx_decode_dpt',
  'xknx_parse_address',
]

test('註冊：六個 xknx_ 工具同時掛 MCP 與 Web，全部唯讀', () => {
  const context = harness()
  try {
    for (const name of XKNX_TOOLS) {
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
      assert.equal(context.registry.require(name).annotations.readOnlyHint, true)
    }
    const names = context.registry.listFor('mcp').map((command) => command.name)
    assert.ok(!names.some((name) => /xknx_group_write/.test(name)))
    assert.ok(!names.some((name) => /xknx_monitor/.test(name)))
  } finally {
    context.close()
  }
})

test('xknx_version：透過同環境 Python 取得版本，不呼叫 xknx 子指令', async () => {
  const context = harness((command) =>
    command === 'fake-python' ? { stdout: '4.1.1\n' } : { code: 1, stderr: 'unexpected' },
  )
  try {
    const { structured, text } = await call(context, 'xknx_version', {})
    assert.equal(structured.version, 'xknx 4.1.1')
    assert.equal(text, 'xknx 4.1.1')
    assert.equal(context.calls[0]!.command, 'fake-python')
    assert.equal(context.calls[0]!.args[0], '-c')
    assert.match(context.calls[0]!.args[1]!, /xknx\.__version__/)
    assert.equal(context.calls[0]!.env?.PYTHONIOENCODING, 'utf-8')
    assert.equal(context.calls[0]!.timeoutMs, 15_000)
  } finally {
    context.close()
  }
})

test('xknx_version：Python 失敗或空輸出轉成 protocol-error', async () => {
  const failed = harness({ code: 3, stderr: 'ModuleNotFoundError: xknx' })
  const empty = harness({ stdout: '   \n' })
  try {
    const error = await toolboxRejection(call(failed, 'xknx_version', {}))
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /ModuleNotFoundError/)
    assert.equal(error.details?.exitCode, 3)

    const emptyError = await toolboxRejection(call(empty, 'xknx_version', {}))
    assert.equal(emptyError.code, 'protocol-error')
  } finally {
    failed.close()
    empty.close()
  }
})

test('xknx_help：主指令與子指令只顯示 --help，不執行', async () => {
  const context = harness({ stdout: 'usage: xknx ...' })
  try {
    await call(context, 'xknx_help', {})
    await call(context, 'xknx_help', { subcommand: 'group' })
    await call(context, 'xknx_help', { subcommand: 'group read' })
    await call(context, 'xknx_help', { subcommand: 'scan' })
    assert.deepEqual(context.calls[0]!.args, ['--help'])
    assert.deepEqual(context.calls[1]!.args, ['group', '--help'])
    assert.deepEqual(context.calls[2]!.args, ['group', 'read', '--help'])
    assert.deepEqual(context.calls[3]!.args, ['scan', '--help'])
    assert.equal(context.calls[0]!.timeoutMs, 15_000)
    assert.equal(context.calls[0]!.allowNonZeroExit, true)

    const bad = await toolboxRejection(call(context, 'xknx_help', { subcommand: 'group write' }))
    assert.equal(bad.code, 'invalid-parameter')
  } finally {
    context.close()
  }
})

test('xknx_help：非 0 退出轉成 protocol-error', async () => {
  const context = harness({ code: 2, stderr: 'usage: xknx scan' })
  try {
    const error = await toolboxRejection(call(context, 'xknx_help', { subcommand: 'scan' }))
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /usage: xknx scan/)
  } finally {
    context.close()
  }
})

test('xknx_scan_gateways：預設參數、localIp 私有位址限制與逾時', async () => {
  const context = harness({ stdout: 'Found KNX/IP gateway at 192.168.1.10:3671' })
  try {
    const first = await call(context, 'xknx_scan_gateways', {})
    assert.deepEqual(context.calls[0]!.args, ['scan', '--timeout', '5'])
    assert.equal(context.calls[0]!.timeoutMs, 20_000)
    assert.match(String(first.structured.output), /Found KNX\/IP gateway/)

    await call(context, 'xknx_scan_gateways', { timeoutSec: 10, localIp: '192.168.1.20' })
    assert.deepEqual(context.calls[1]!.args, ['scan', '--timeout', '10', '--local-ip', '192.168.1.20'])
    assert.equal(context.calls[1]!.timeoutMs, 25_000)

    for (const localIp of ['8.8.8.8', 'localhost', '192.168.1.20:3671']) {
      const error = await toolboxRejection(call(context, 'xknx_scan_gateways', { localIp }))
      assert.equal(error.code, 'invalid-parameter', localIp)
    }
    const tooLong = await toolboxRejection(call(context, 'xknx_scan_gateways', { timeoutSec: 31 }))
    assert.equal(tooLong.code, 'invalid-parameter')
    assert.equal(context.calls.length, 2)
  } finally {
    context.close()
  }
})

test('xknx_scan_gateways：非 0 退出轉成 protocol-error', async () => {
  const context = harness({ code: 1, stderr: 'No gateway replied' })
  try {
    const error = await toolboxRejection(call(context, 'xknx_scan_gateways', {}))
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /No gateway replied/)
  } finally {
    context.close()
  }
})

test('xknx_group_read：唯讀讀取參數、DPT 型別與私有 gateway 驗證', async () => {
  const context = harness({ stdout: 'Group address 1/2/3 = 21.0 °C' })
  try {
    await call(context, 'xknx_group_read', { gateway: '192.168.1.10:3671', groupAddress: '1/2/3' })
    assert.deepEqual(context.calls[0]!.args, ['group', 'read', '--gateway', '192.168.1.10:3671', '1/2/3'])
    assert.equal(context.calls[0]!.timeoutMs, 15_000)
    assert.equal(context.calls[0]!.allowNonZeroExit, true)

    await call(context, 'xknx_group_read', {
      gateway: '10.0.0.5',
      groupAddress: '0/7/255',
      valueType: ' temperature ',
      timeoutSec: 30,
    })
    assert.deepEqual(context.calls[1]!.args, [
      'group',
      'read',
      '--gateway',
      '10.0.0.5',
      '--type',
      'temperature',
      '0/7/255',
    ])
    assert.equal(context.calls[1]!.timeoutMs, 30_000)

    for (const gateway of ['8.8.8.8', 'gw.local', '192.168.1.10:0', '192.168.1.10:70000', '192.168.1.10:abc']) {
      const error = await toolboxRejection(
        call(context, 'xknx_group_read', { gateway, groupAddress: '1/2/3' }),
      )
      assert.equal(error.code, 'invalid-parameter', gateway)
    }
    for (const groupAddress of ['32/0/0', '1/8/0', '1/0/256', '1/2', '1.2.3', '']) {
      const error = await toolboxRejection(
        call(context, 'xknx_group_read', { gateway: '192.168.1.10', groupAddress }),
      )
      assert.equal(error.code, 'invalid-parameter', groupAddress)
    }
    for (const valueType of ['9.001; rm', 'temperature celsius', 'a'.repeat(65)]) {
      const error = await toolboxRejection(
        call(context, 'xknx_group_read', { gateway: '192.168.1.10', groupAddress: '1/2/3', valueType }),
      )
      assert.equal(error.code, 'invalid-parameter', valueType)
    }
    const shortTimeout = await toolboxRejection(
      call(context, 'xknx_group_read', { gateway: '192.168.1.10', groupAddress: '1/2/3', timeoutSec: 2 }),
    )
    assert.equal(shortTimeout.code, 'invalid-parameter')
    assert.equal(context.calls.length, 2)
  } finally {
    context.close()
  }
})

test('xknx_group_read：非 0 退出轉成 protocol-error', async () => {
  const context = harness({ code: 1, stderr: 'Timeout reading group address' })
  try {
    const error = await toolboxRejection(
      call(context, 'xknx_group_read', { gateway: '192.168.1.10', groupAddress: '1/2/3' }),
    )
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /Timeout reading group address/)
  } finally {
    context.close()
  }
})

test('xknx_decode_dpt：清理 hex、呼叫 Python 解碼，離線不碰網路', async () => {
  const context = harness((_command, args) => ({
    stdout: `DPT ${args[2]}（DPT temperature）位元組 ${String(args[3]).toUpperCase()} 解碼為：21.0 °C\n`,
  }))
  try {
    const { structured, text } = await call(context, 'xknx_decode_dpt', {
      valueType: '9.001',
      hexBytes: '0c 1a',
    })
    assert.equal(structured.text, 'DPT 9.001（DPT temperature）位元組 0C1A 解碼為：21.0 °C')
    assert.equal(text, structured.text)
    assert.equal(context.calls[0]!.command, 'fake-python')
    assert.equal(context.calls[0]!.args[0], '-c')
    assert.match(context.calls[0]!.args[1]!, /DPTBase/)
    assert.equal(context.calls[0]!.args[2], '9.001')
    assert.equal(context.calls[0]!.args[3], '0c1a')
    assert.equal(context.calls[0]!.env?.PYTHONUTF8, '1')

    await call(context, 'xknx_decode_dpt', { valueType: '1.001', hexBytes: '0c:1A' })
    assert.equal(context.calls[1]!.args[3], '0c1A')
    await call(context, 'xknx_decode_dpt', { valueType: '5.001', hexBytes: '80,00' })
    assert.equal(context.calls[2]!.args[3], '8000')

    for (const hexBytes of ['ABC', 'GG', '', '0c 1a zz', '00'.repeat(33), '0x0C1A']) {
      const error = await toolboxRejection(call(context, 'xknx_decode_dpt', { valueType: '9.001', hexBytes }))
      assert.equal(error.code, 'invalid-parameter', hexBytes)
      assert.equal(error.field, 'hexBytes')
    }
    const emptyType = await toolboxRejection(call(context, 'xknx_decode_dpt', { valueType: '   ', hexBytes: '0C1A' }))
    assert.equal(emptyType.code, 'invalid-parameter')
    assert.equal(emptyType.field, 'valueType')
    assert.equal(context.calls.length, 3)
  } finally {
    context.close()
  }
})

test('xknx_decode_dpt：不認得的 DPT 是 invalid-parameter，環境錯誤是 protocol-error', async () => {
  const unknown = harness({ code: 2, stderr: '不認得的 DPT 型別：bad' })
  const broken = harness({ code: 3, stderr: 'import xknx failed: missing' })
  try {
    const invalid = await toolboxRejection(
      call(unknown, 'xknx_decode_dpt', { valueType: 'bad', hexBytes: '0C1A' }),
    )
    assert.equal(invalid.code, 'invalid-parameter')
    assert.match(invalid.message, /不認得的 DPT 型別/)
    const envError = await toolboxRejection(
      call(broken, 'xknx_decode_dpt', { valueType: '9.001', hexBytes: '0C1A' }),
    )
    assert.equal(envError.code, 'protocol-error')
  } finally {
    unknown.close()
    broken.close()
  }
})

test('xknx_parse_address：群組與個體位址原始 16-bit 值與範圍檢查', async () => {
  const context = harness()
  try {
    const group = await call(context, 'xknx_parse_address', { kind: 'group', address: '1/2/3' })
    assert.equal(
      group.text,
      '群組位址 1/2/3：主群組 1／中群組 2／子群組 3，原始 16-bit 值 2563（0x0A03）',
    )
    const groupMax = await call(context, 'xknx_parse_address', { kind: 'group', address: '31/7/255' })
    assert.match(groupMax.text, /65535（0xFFFF）/)
    const groupZero = await call(context, 'xknx_parse_address', { kind: 'group', address: '0/0/0' })
    assert.match(groupZero.text, /原始 16-bit 值 0（0x0000）/)

    const individual = await call(context, 'xknx_parse_address', { kind: 'individual', address: '1.1.5' })
    assert.equal(
      individual.text,
      '個體位址 1.1.5：區域 1／線路 1／設備 5，原始 16-bit 值 4357（0x1105）',
    )
    const individualMax = await call(context, 'xknx_parse_address', {
      kind: 'individual',
      address: '15.15.255',
    })
    assert.match(individualMax.text, /65535（0xFFFF）/)

    for (const address of ['32/0/0', '1/8/0', '1/0/256', '1/2', '1.2.3', 'abc']) {
      const error = await toolboxRejection(call(context, 'xknx_parse_address', { kind: 'group', address }))
      assert.equal(error.code, 'invalid-parameter', address)
    }
    for (const address of ['16.0.0', '1.16.0', '1.1.256', '1/1/5', '1.1', 'abc']) {
      const error = await toolboxRejection(call(context, 'xknx_parse_address', { kind: 'individual', address }))
      assert.equal(error.code, 'invalid-parameter', address)
    }
    const badKind = await toolboxRejection(call(context, 'xknx_parse_address', { kind: 'other', address: '1/2/3' }))
    assert.equal(badKind.code, 'invalid-parameter')
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

run()
