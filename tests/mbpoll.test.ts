/** mbpoll 命令層：註冊、TCP／RTU 參數、輸出解析、驗證與錯誤映射。全部注入 runner。 */
import { assert, run, test } from './helpers.js'
import { ToolboxError } from '../src/core/errors.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { type MbpollRunner, type MbpollRunResult } from '../src/modules/mbpoll/index.js'
import { JobManager } from '../src/runtime/jobs.js'

interface Recorder {
  command: string
  args: string[]
  timeoutMs: number
}

type Reply = Partial<MbpollRunResult> | ((args: string[]) => Partial<MbpollRunResult>)

function harness(reply: Reply = {}) {
  const calls: Recorder[] = []
  const runner: MbpollRunner = async (command, args, options) => {
    calls.push({ command, args, timeoutMs: options.timeoutMs })
    const extra = typeof reply === 'function' ? reply(args) : reply
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { mbpoll: { runner } })
  return {
    registry,
    calls,
    modules,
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

const SAMPLE = [
  'mbpoll 1.5-4 - ModBus(R) Master Simulator',
  'Protocol configuration: ModBus TCP',
  '-- Polling slave 1...',
  '[1]: \t2300',
  '[2]: \t125',
  '[3]: \t5000',
  '[4]: \t1',
].join('\n')

test('註冊: 四個 mbpoll_ 工具同時掛 MCP 與 Web，且全部唯讀', () => {
  const context = harness()
  try {
    const mcp = context.registry.listFor('mcp').map((command) => command.name)
    const web = context.registry.listFor('web').map((command) => command.name)
    for (const name of ['mbpoll_version', 'mbpoll_help', 'mbpoll_read_tcp', 'mbpoll_read_rtu']) {
      assert.ok(mcp.includes(name), `${name} 應該掛在 MCP 上`)
      assert.ok(web.includes(name), `${name} 應該給面板用`)
    }
    for (const command of context.modules.mbpoll.commands) {
      assert.match(command.name, /^mbpoll_/, `${command.name} 必須帶 mbpoll_ 前綴`)
      assert.equal(command.annotations.readOnlyHint, true, `${command.name} 應宣告唯讀`)
    }
  } finally {
    context.close()
  }
})

test('version/help: 不連設備', async () => {
  const context = harness((args) =>
    args[0] === '-V' ? { stdout: '1.5-4\n' } : { stdout: 'usage : mbpoll [ options ] device|host\n' },
  )
  try {
    const version = await call(context, 'mbpoll_version', {})
    assert.equal(version.structured.version, '1.5-4')
    const help = await call(context, 'mbpoll_help', {})
    assert.match(String(help.structured.help), /usage : mbpoll/)
    assert.deepEqual(context.calls.map((entry) => entry.args), [['-V'], ['-h']])
  } finally {
    context.close()
  }
})

test('read_tcp: 預設參數、只 poll 一次、解析 register 值', async () => {
  const context = harness({ stdout: SAMPLE })
  try {
    const { structured, text } = await call(context, 'mbpoll_read_tcp', { host: '127.0.0.1' })
    assert.deepEqual(context.calls[0]?.args, [
      '-m', 'tcp', '-p', '502',
      '-a', '1', '-r', '1', '-c', '1', '-t', '4', '-1', '-o', '3.00',
      '127.0.0.1',
    ])
    assert.equal(context.calls[0]?.timeoutMs, 8000, '外層逾時是裝置逾時 +5 秒')
    assert.deepEqual(structured.values, [
      { reference: 1, value: '2300' },
      { reference: 2, value: '125' },
      { reference: 3, value: '5000' },
      { reference: 4, value: '1' },
    ])
    assert.equal(structured.requested, 1)
    assert.match(String(structured.summary), /read 4\/1 holding_register/)
    assert.match(text, /\[3\]\t5000/)
  } finally {
    context.close()
  }
})

test('read_tcp: 自訂 slave/reference/count/float/zero_based 傳對旗標', async () => {
  const context = harness({ stdout: '[10]: \t1.5\n[12]: \t2.5\n' })
  try {
    const { structured } = await call(context, 'mbpoll_read_tcp', {
      host: 'meter.local',
      port: 1502,
      slave: 3,
      reference: 10,
      count: 2,
      dataType: 'holding_register_float',
      zeroBased: true,
      timeoutSec: 4,
    })
    assert.deepEqual(context.calls[0]?.args, [
      '-m', 'tcp', '-p', '1502',
      '-a', '3', '-r', '10', '-c', '2', '-t', '4:float', '-1', '-o', '4.00', '-0',
      'meter.local',
    ])
    assert.equal(structured.dataType, 'holding_register_float')
    assert.equal(structured.target, 'meter.local:1502')
    assert.equal(context.calls[0]?.timeoutMs, 9000)
  } finally {
    context.close()
  }
})

test('read_tcp: host 不接受協定或斜線，count 上限 125', async () => {
  const context = harness()
  try {
    for (const host of ['http://x', 'a/b', 'a b']) {
      const error = await rejection(call(context, 'mbpoll_read_tcp', { host }))
      assert.ok(error instanceof ToolboxError, `${host} 應被拒絕`)
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, 'host')
    }
    const tooMany = await rejection(call(context, 'mbpoll_read_tcp', { host: '127.0.0.1', count: 126 }))
    assert.ok(tooMany instanceof Error)
    assert.equal(context.calls.length, 0, '驗證失敗不應啟動 CLI')
  } finally {
    context.close()
  }
})

test('read_rtu: COM 埠不檢查檔案存在，序列參數完整', async () => {
  const context = harness({ stdout: '[1]: \t1\n[2]: \t0\n' })
  try {
    const { structured } = await call(context, 'mbpoll_read_rtu', {
      device: 'COM3',
      baudrate: 9600,
      parity: 'none',
      databits: 7,
      stopbits: 2,
      slave: 5,
      reference: 1,
      count: 2,
      dataType: 'coil',
      timeoutSec: 2,
    })
    assert.deepEqual(context.calls[0]?.args, [
      '-m', 'rtu', '-b', '9600', '-d', '7', '-s', '2', '-P', 'none',
      '-a', '5', '-r', '1', '-c', '2', '-t', '0', '-1', '-o', '2.00',
      'COM3',
    ])
    assert.equal(structured.transport, 'rtu')
    assert.equal((structured.values as unknown[]).length, 2)
  } finally {
    context.close()
  }
})

test('read_rtu: 拒絕非序列裝置路徑；不存在的 /dev 節點回 not-found', async () => {
  const context = harness()
  try {
    for (const device of ['C:\\temp\\x', 'ttyUSB0', '/tmp/socket']) {
      const error = await rejection(call(context, 'mbpoll_read_rtu', { device }))
      assert.ok(error instanceof ToolboxError, `${device} 應被拒絕`)
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, 'device')
    }
    const missing = await rejection(call(context, 'mbpoll_read_rtu', { device: '/dev/ttyUSB99' }))
    assert.ok(missing instanceof ToolboxError)
    assert.equal(missing.code, 'not-found')
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

test('錯誤映射: 連線被拒是 connect-failed，逾時是 timeout', async () => {
  const refused = harness({ exitCode: 1, stderr: 'mbpoll: Connection failed: Connection refused.\n' })
  try {
    const error = await rejection(call(refused, 'mbpoll_read_tcp', { host: '127.0.0.1', port: 1502 }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'connect-failed')
    assert.match(error.toClientMessage(), /Connection refused/)
  } finally {
    refused.close()
  }

  const slow = harness({ exitCode: null, timedOut: true })
  try {
    const error = await rejection(call(slow, 'mbpoll_read_tcp', { host: '127.0.0.1', timeoutSec: 2 }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'timeout')
  } finally {
    slow.close()
  }
})

void run()
