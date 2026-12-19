/** nmap 模組：註冊、私有目標限制、CIDR 正規化、埠清單與錯誤映射。 */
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
  const modules = loadModules(registry, { jobs }, { nmap: { cliPath: 'fake-nmap', runner } })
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

test('註冊：六個 nmap_ 工具同時掛 MCP 與 Web', () => {
  const context = harness()
  try {
    for (const name of [
      'nmap_version',
      'nmap_help',
      'nmap_interface_list',
      'nmap_list_targets',
      'nmap_host_discovery',
      'nmap_port_check',
    ]) {
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
    }
  } finally {
    context.close()
  }
})

test('nmap_version：解析版本，不掃描', async () => {
  const context = harness({ stdout: 'Nmap version 7.95 ( https://nmap.org )\n' })
  try {
    const { structured } = await call(context, 'nmap_version', {})
    assert.match(String(structured.version), /^Nmap version 7\.95/)
    assert.deepEqual(context.calls[0]!.args, ['--version'])
  } finally {
    context.close()
  }
})

test('nmap_interface_list：Npcap 延遲載入錯誤但已印出介面清單時保留部分結果', async () => {
  const context = harness({
    code: -1066598274,
    stdout: 'Starting Nmap\n************************INTERFACES************************\neth0 192.168.0.69/24\n',
    stderr: 'WARNING: Could not import all necessary Npcap functions.\n',
  })
  try {
    const { structured } = await call(context, 'nmap_interface_list', {})
    assert.match(String(structured.output), /192\.168\.0\.69\/24/)
    assert.match(String(structured.summary), /partial: Npcap driver unavailable/)
    assert.deepEqual(context.calls[0]!.args, ['--iflist'])
  } finally {
    context.close()
  }
})

test('nmap_list_targets：CIDR 正規化與逾時映射', async () => {
  const context = harness({ stdout: 'Nmap scan report for 192.168.1.10\n' })
  try {
    const { structured } = await call(context, 'nmap_list_targets', {
      target: '192.168.1.99/24',
      timeoutSec: 30,
    })
    assert.deepEqual(context.calls[0]!.args, ['-sL', '-n', '192.168.1.0/24'])
    assert.equal(context.calls[0]!.timeoutMs, 30_000)
    assert.equal(structured.target, '192.168.1.0/24')
    assert.equal(structured.ports, null)
  } finally {
    context.close()
  }
})

test('nmap_list_targets：IPv6 /120 正規化與 IPv6 link-local 接受', async () => {
  const context = harness({ stdout: 'ok\n' })
  try {
    const { structured } = await call(context, 'nmap_list_targets', {
      target: 'fd00:0:0:1::1234/120',
    })
    assert.equal(context.calls[0]!.args[2], 'fd00:0:0:1::1200/120')
    assert.equal(structured.target, 'fd00:0:0:1::1200/120')

    await call(context, 'nmap_host_discovery', { target: 'fe80::1' })
    assert.equal(context.calls[1]!.args[2], 'fe80::1')
  } finally {
    context.close()
  }
})

test('nmap_host_discovery：-sn -n 與私有位址', async () => {
  const context = harness({ stdout: 'Nmap scan report for 10.0.0.5\nHost is up.\n' })
  try {
    const { structured, text } = await call(context, 'nmap_host_discovery', { target: '10.0.0.5' })
    assert.deepEqual(context.calls[0]!.args, ['-sn', '-n', '10.0.0.5'])
    assert.equal(context.calls[0]!.timeoutMs, 60_000)
    assert.match(text, /Host is up/)
    assert.equal(structured.target, '10.0.0.5')
  } finally {
    context.close()
  }
})

test('nmap_port_check：埠清單、-sT -Pn -n 與單一 IP 正規化', async () => {
  const context = harness({ stdout: 'PORT    STATE SERVICE\n554/tcp open  rtsp\n' })
  try {
    const { structured } = await call(context, 'nmap_port_check', {
      target: '192.168.1.64/32',
      ports: [80, 554, 8000, 37777],
      timeoutSec: 45,
    })
    assert.deepEqual(context.calls[0]!.args, [
      '-sT', '-Pn', '-n', '-p', '80,554,8000,37777', '192.168.1.64/32',
    ])
    assert.equal(context.calls[0]!.timeoutMs, 45_000)
    assert.deepEqual(structured.ports, [80, 554, 8000, 37777])
    assert.equal(structured.target, '192.168.1.64/32')
  } finally {
    context.close()
  }
})

test('nmap 安全限制：拒絕公網、主機名稱、過大 CIDR、多 IP 與超過 50 埠', async () => {
  const context = harness()
  try {
    const invalidTargets = [
      '8.8.8.8',
      'example.com',
      '192.168.0.0/16',
      '172.16.0.0/16',
      '-oN',
      '::/0',
    ]
    for (const target of invalidTargets) {
      const error = await rejection(call(context, 'nmap_host_discovery', { target }))
      assert.ok(error instanceof ToolboxError, `${target} 應被拒絕`)
      assert.equal(error.code, 'invalid-parameter')
    }
    for (const target of ['192.168.1.0/24', '192.168.1.64/31']) {
      const error = await rejection(
        call(context, 'nmap_port_check', { target, ports: [80, 443] }),
      )
      assert.ok(error instanceof ToolboxError)
      assert.equal(error.code, 'invalid-parameter')
    }
    const manyPorts = Array.from({ length: 51 }, (_, index) => 1000 + index)
    const tooMany = toToolboxError(
      await rejection(call(context, 'nmap_port_check', { target: '192.168.1.64', ports: manyPorts })),
    )
    assert.ok(tooMany instanceof ToolboxError)
    assert.equal(tooMany.code, 'invalid-parameter')
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

test('nmap 失敗：非 0 退出轉成可讀 ToolboxError', async () => {
  const context = harness({ code: 1, stderr: 'Failed to resolve "bad" (network error)\n' })
  try {
    const error = await rejection(call(context, 'nmap_host_discovery', { target: '192.168.1.1' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /Failed to resolve/)
  } finally {
    context.close()
  }
})

run()
