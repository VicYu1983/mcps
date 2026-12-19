/** iperf3 模組：註冊、參數映射、JSON 摘要解析、loopback 與安全限制。 */
import { assert, run, test } from './helpers.js'
import { ToolboxError, toToolboxError } from '../src/core/errors.js'
import type { RunToolResult } from '../src/core/cli.js'
import type { ToolRunner } from '../src/core/tool-cli.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import type { IperfServer } from '../src/modules/iperf/index.js'
import { JobManager } from '../src/runtime/jobs.js'

interface Recorder {
  command: string
  args: string[]
  options: { timeoutMs: number; allowNonZeroExit?: boolean }
}

type Reply = Partial<RunToolResult> | ((args: string[]) => Partial<RunToolResult>)

function harness(reply: Reply = {}) {
  const calls: Recorder[] = []
  const runner: ToolRunner = async (command, args, options) => {
    calls.push({ command, args, options })
    const extra = typeof reply === 'function' ? reply(args) : reply
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const servers: Array<{ command: string; port: number; waited: boolean; killed: boolean }> = []
  const serverStarter = (command: string, port: number): IperfServer => {
    const state = { command, port, waited: false, killed: false }
    servers.push(state)
    return {
      async wait() {
        state.waited = true
      },
      kill() {
        state.killed = true
      },
    }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { iperf: { cliPath: 'fake-iperf3', runner, serverStarter } })
  return {
    registry,
    calls,
    servers,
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

const CLIENT_JSON = JSON.stringify({
  end: {
    sum_sent: { bits_per_second: 950_000_000, bytes: 123_456, seconds: 5.0, retransmits: 2 },
    sum_received: { bits_per_second: 900_000_000, bytes: 120_000, seconds: 5.0 },
  },
})

test('註冊：四個 iperf3_ 工具同時掛 MCP 與 Web', () => {
  const context = harness()
  try {
    const mcp = context.registry.listFor('mcp').map((command) => command.name)
    const web = context.registry.listFor('web').map((command) => command.name)
    for (const name of ['iperf3_version', 'iperf3_help', 'iperf3_client_test', 'iperf3_loopback_test']) {
      assert.ok(mcp.includes(name), `${name} 應在 MCP`)
      assert.ok(web.includes(name), `${name} 應在 Web`)
    }
    for (const command of context.modules.iperf.commands) assert.match(command.name, /^iperf3_/)
  } finally {
    context.close()
  }
})

test('iperf3_version：解析版本，不傳連線參數', async () => {
  const context = harness({ stdout: 'iperf 3.17.1 (cJSON 1.7.15)\n' })
  try {
    const { structured, text } = await call(context, 'iperf3_version', {})
    assert.equal(structured.version, 'iperf 3.17.1 (cJSON 1.7.15)')
    assert.deepEqual(context.calls[0]!.args, ['--version'])
    assert.match(text, /3\.17\.1/)
  } finally {
    context.close()
  }
})

test('iperf3_client_test：預設參數與 JSON 摘要', async () => {
  const context = harness({ stdout: CLIENT_JSON, durationMs: 4321 })
  try {
    const { structured, text } = await call(context, 'iperf3_client_test', { host: '192.168.1.10' })
    assert.deepEqual(context.calls[0]!.args, [
      '-c', '192.168.1.10', '-p', '5201', '-t', '5', '-J', '--connect-timeout', '5000',
    ])
    assert.equal(context.calls[0]!.options.timeoutMs, 20_000)
    assert.equal(structured.host, '192.168.1.10')
    assert.equal(structured.port, 5201)
    assert.equal(structured.durationSec, 5)
    const summary = structured.summary as any
    assert.equal(summary.sent?.mbps, 950)
    assert.equal(summary.sent?.retransmits, 2)
    assert.equal(summary.received?.mbps, 900)
    assert.equal(summary.udp, undefined)
    assert.match(text, /received: 900 Mbps/)
    assert.match(text, /retransmits 2/)
  } finally {
    context.close()
  }
})

test('iperf3_client_test：UDP、反向、平行與位元率映射', async () => {
  const udpJson = JSON.stringify({
    end: {
      sum_sent: { bits_per_second: 100_000_000 },
      sum: { bits_per_second: 98_000_000, jitter_ms: 0.42, lost_percent: 1.5, lost_packets: 3, packets: 200 },
    },
  })
  const context = harness({ stdout: udpJson })
  try {
    const { structured, text } = await call(context, 'iperf3_client_test', {
      host: '10.0.0.5',
      port: 5202,
      durationSec: 10,
      protocol: 'udp',
      reverse: true,
      parallel: 4,
      bitrateMbps: 100,
    })
    const args = context.calls[0]!.args
    assert.ok(args.includes('-u'))
    assert.ok(args.includes('-R'))
    assert.equal(args[args.indexOf('-P') + 1], '4')
    assert.equal(args[args.indexOf('-b') + 1], '100M')
    assert.equal(context.calls[0]!.options.timeoutMs, 25_000)
    const summary = structured.summary as any
    assert.equal(summary.udp?.mbps, 98)
    assert.equal(summary.udp?.jitterMs, 0.42)
    assert.equal(summary.udp?.lostPercent, 1.5)
    assert.match(text, /jitter 0.42 ms/)
  } finally {
    context.close()
  }
})

test('iperf3_client_test：JSON error 轉 connect-failed', async () => {
  const context = harness({ stdout: JSON.stringify({ error: 'unable to connect to server: Connection refused' }) })
  try {
    const error = await rejection(call(context, 'iperf3_client_test', { host: '192.168.1.10' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'connect-failed')
    assert.match(error.message, /Connection refused/)
  } finally {
    context.close()
  }
})

test('iperf3_client_test：host 以 - 開頭或超長在主機前被拒', async () => {
  const context = harness()
  try {
    for (const host of ['-c', 'evil host', 'a'.repeat(256)]) {
      const error = toToolboxError(await rejection(call(context, 'iperf3_client_test', { host })))
      assert.ok(error instanceof ToolboxError)
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, 'host')
    }
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

test('iperf3_loopback_test：起暫時 server、連 127.0.0.1、結束時 kill', async () => {
  const context = harness({ stdout: CLIENT_JSON })
  try {
    const { structured } = await call(context, 'iperf3_loopback_test', { port: 15201, durationSec: 2 })
    assert.equal(structured.host, '127.0.0.1')
    assert.equal(structured.port, 15201)
    assert.deepEqual(context.calls[0]!.args, [
      '-c', '127.0.0.1', '-p', '15201', '-t', '2', '-J', '--connect-timeout', '5000',
    ])
    assert.equal(context.servers.length, 1)
    assert.equal(context.servers[0]!.command, 'fake-iperf3')
    assert.equal(context.servers[0]!.port, 15201)
    assert.equal(context.servers[0]!.waited, true)
    assert.equal(context.servers[0]!.killed, true)
  } finally {
    context.close()
  }
})

run()
