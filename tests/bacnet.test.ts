/** bacnet 命令層：註冊、參數組裝、輸出解析、驗證與錯誤映射。全部注入 runner。 */
import { assert, run, test } from './helpers.js'
import { ToolboxError } from '../src/core/errors.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { type BacnetRunner, type BacnetRunResult } from '../src/modules/bacnet/index.js'
import { JobManager } from '../src/runtime/jobs.js'

interface Recorder {
  tool: string
  args: string[]
  timeoutMs: number
  networkInterface?: string
  localPort?: number
  env?: NodeJS.ProcessEnv
}

type Reply = Partial<BacnetRunResult> | ((tool: string, args: string[]) => Partial<BacnetRunResult>)

function harness(reply: Reply = {}) {
  const calls: Recorder[] = []
  const runner: BacnetRunner = async (command, args, options) => {
    const tool = command.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '')
    calls.push({
      tool,
      args,
      timeoutMs: options.timeoutMs,
      ...(options.networkInterface ? { networkInterface: options.networkInterface } : {}),
      ...(options.localPort ? { localPort: options.localPort } : {}),
      ...(options.env ? { env: options.env } : {}),
    })
    const extra = typeof reply === 'function' ? reply(tool, args) : reply
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 3, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { bacnet: { runner } })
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

test('註冊: 五個 bacnet_ 工具同時掛 MCP 與 Web，全部唯讀', () => {
  const context = harness()
  try {
    const mcp = context.registry.listFor('mcp').map((command) => command.name)
    const web = context.registry.listFor('web').map((command) => command.name)
    for (const name of ['bacnet_version', 'bacnet_help', 'bacnet_whois', 'bacnet_read_property', 'bacnet_epics']) {
      assert.ok(mcp.includes(name), `${name} 應該掛在 MCP 上`)
      assert.ok(web.includes(name), `${name} 應該給面板用`)
    }
    for (const command of context.modules.bacnet.commands) {
      assert.match(command.name, /^bacnet_/, `${command.name} 必須帶 bacnet_ 前綴`)
      assert.equal(command.annotations.readOnlyHint, true, `${command.name} 應宣告唯讀`)
      assert.equal(command.annotations.destructiveHint, false, `${command.name} 不得宣告破壞性`)
    }
    assert.ok(
      !mcp.some((name) => /write|bacwp/i.test(name)),
      '這個模組不包裝任何寫入工具',
    )
  } finally {
    context.close()
  }
})

test('version/help: 只查 CLI，不連設備', async () => {
  const context = harness((tool, args) => {
    if (args[0] === '--version') return { stdout: `${tool} 1.8.0\n` }
    return { stdout: `usage: ${tool} [options]\n` }
  })
  try {
    const version = await call(context, 'bacnet_version', { tool: 'bacrp' })
    assert.equal(version.structured.version, 'bacrp 1.8.0')
    const help = await call(context, 'bacnet_help', {})
    assert.deepEqual(context.calls.map((entry) => [entry.tool, entry.args]), [
      ['bacrp', ['--version']],
      ['bacwi', ['--help']],
    ])
    assert.match(String(help.structured.help), /usage: bacwi/)
  } finally {
    context.close()
  }
})

test('whois: 預設廣播、等待時間、解析 Total Devices', async () => {
  const context = harness({ stdout: 'I-Am 260001 192.168.1.10\nTotal Devices: 2\n' })
  try {
    const { structured } = await call(context, 'bacnet_whois', {})
    assert.deepEqual(context.calls[0]?.args, ['--timeout', '3000'])
    assert.equal(context.calls[0]?.tool, 'bacwi')
    assert.equal(context.calls[0]?.timeoutMs, 10_000)
    assert.equal(structured.totalDevices, 2)
    assert.match(String(structured.summary), /found 2 device/)
  } finally {
    context.close()
  }
})

test('whois: 實例範圍、directed mac、介面與本機埠都傳對', async () => {
  const context = harness({ stdout: 'Total Devices: 1\n' })
  try {
    const { structured } = await call(context, 'bacnet_whois', {
      deviceInstanceMin: 100,
      deviceInstanceMax: 200,
      mac: '192.168.1.42:47809',
      dnet: 5,
      interface: 'eth0',
      localPort: 47810,
      waitTimeoutMs: 1200,
      timeoutSec: 6,
    })
    assert.deepEqual(context.calls[0]?.args, ['100', '200', '--mac', '192.168.1.42:47809', '--dnet', '5', '--timeout', '1200'])
    assert.equal(context.calls[0]?.timeoutMs, 6000)
    assert.equal(context.calls[0]?.networkInterface, 'eth0')
    assert.equal(context.calls[0]?.localPort, 47810)
    assert.equal(context.calls[0]?.env?.BACNET_IFACE, 'eth0')
    assert.equal(context.calls[0]?.env?.BACNET_IP_PORT, '47810')
    assert.equal(structured.totalDevices, 1)
  } finally {
    context.close()
  }
})

test('whois: 沒有 Total Devices 仍成功，totalDevices=null', async () => {
  const context = harness({ stdout: 'no devices answered\n' })
  try {
    const { structured } = await call(context, 'bacnet_whois', {})
    assert.equal(structured.totalDevices, null)
    assert.match(String(structured.summary), /without a device count/)
  } finally {
    context.close()
  }
})

test('read_property: 名稱轉小寫、數字編號轉字串、index 選用', async () => {
  const context = harness({ stdout: 'present-value = 21.5\n' })
  try {
    const { structured, text } = await call(context, 'bacnet_read_property', {
      deviceInstance: 260001,
      objectType: 'Analog-Input',
      objectInstance: 0,
      property: 'Present-Value',
      mac: '192.168.1.10',
    })
    assert.deepEqual(context.calls[0]?.args, [
      '260001', 'analog-input', '0', 'present-value', '--mac', '192.168.1.10', '--dnet', '0',
    ])
    assert.equal(structured.objectType, 'analog-input')
    assert.equal(structured.property, 'present-value')
    assert.equal(structured.index, null)
    assert.match(text, /present-value = 21\.5/)

    await call(context, 'bacnet_read_property', {
      deviceInstance: 1,
      objectType: 8,
      objectInstance: 2,
      property: 85,
      index: 3,
    })
    assert.deepEqual(context.calls[1]?.args, ['1', '8', '2', '85', '3'])
  } finally {
    context.close()
  }
})

test('epics: 預設 -v -d、30k 截斷、dnet 需搭配 mac', async () => {
  const big = 'x'.repeat(35_000)
  const context = harness({ stdout: big })
  try {
    const { structured } = await call(context, 'bacnet_epics', { deviceInstance: 42 })
    assert.deepEqual(context.calls[0]?.args, ['-v', '-d', '42'])
    assert.equal(structured.truncated, true)
    assert.equal(structured.totalChars, 35_000)
    assert.equal(String(structured.stdout).length, 30_000)
    assert.match(String(structured.summary), /truncated at 30000 of 35000/)

    await call(context, 'bacnet_epics', {
      deviceInstance: 42,
      deviceOnly: false,
      showValues: false,
      mac: '192.168.1.10',
      dnet: 7,
      localPort: 47811,
    })
    assert.deepEqual(context.calls[1]?.args, ['-t', '192.168.1.10', '-n', '7', '42'])
    assert.equal(context.calls[1]?.localPort, 47811, '本機埠以環境變數注入，不帶 -p')

    // 直連 IP 且未指定 dnet 時補 -n 0（Windows 建置必要）；使用者值優先。
    await call(context, 'bacnet_epics', { deviceInstance: 42, mac: '192.168.1.10' })
    assert.deepEqual(context.calls[2]?.args, ['-v', '-d', '-t', '192.168.1.10', '-n', '0', '42'])

    const error = await rejection(call(context, 'bacnet_epics', { deviceInstance: 42, dnet: 7 }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'invalid-parameter')
    assert.equal(error.field, 'mac')
    assert.equal(context.calls.length, 3, '驗證失敗不應啟動 CLI')
  } finally {
    context.close()
  }
})

test('驗證: 壞 mac、實例範圍、名稱格式、逾時都擋在 CLI 之前', async () => {
  const context = harness()
  try {
    const cases: Array<[string, unknown, string]> = [
      ['bacnet_whois', { mac: 'not a mac!' }, 'mac'],
      ['bacnet_whois', { deviceInstanceMax: 10 }, 'deviceInstanceMin'],
      ['bacnet_whois', { deviceInstanceMin: 20, deviceInstanceMax: 10 }, 'deviceInstanceMax'],
      ['bacnet_whois', { interface: 'eth 0' }, 'interface'],
      ['bacnet_read_property', { deviceInstance: 1, objectType: 'Analog Input', objectInstance: 0, property: 'x' }, 'objectType'],
      ['bacnet_read_property', { deviceInstance: 1, objectType: 'analog-input', objectInstance: 0, property: 'Bad Name' }, 'property'],
    ]
    for (const [name, input, field] of cases) {
      const error = await rejection(call(context, name, input))
      assert.ok(error instanceof ToolboxError, `${name} ${JSON.stringify(input)} 應被拒絕`)
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, field)
    }
    await rejection(call(context, 'bacnet_whois', { timeoutSec: 0 }))
    assert.equal(context.calls.length, 0, '驗證失敗不應啟動 CLI')
  } finally {
    context.close()
  }
})

test('錯誤映射: 逾時是 timeout，權限不足與一般失敗都是 protocol-error', async () => {
  const slow = harness({ exitCode: null, timedOut: true })
  try {
    const error = await rejection(call(slow, 'bacnet_read_property', {
      deviceInstance: 1,
      objectType: 'device',
      objectInstance: 1,
      property: 'object-name',
      timeoutSec: 2,
    }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'timeout')
    assert.equal(slow.calls[0]?.timeoutMs, 2000)
  } finally {
    slow.close()
  }

  const denied = harness({ exitCode: 1, stderr: 'Error: permission denied sending UDP\n' })
  try {
    const error = await rejection(call(denied, 'bacnet_whois', {}))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
    assert.match(error.toClientMessage(), /permission denied/)
  } finally {
    denied.close()
  }

  const failed = harness({ exitCode: 1, stderr: 'Error: destination unreachable\n' })
  try {
    const error = await rejection(call(failed, 'bacnet_whois', {}))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
    assert.match(error.toClientMessage(), /destination unreachable/)
  } finally {
    failed.close()
  }
})

void run()
