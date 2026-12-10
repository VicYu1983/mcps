/** mqttx 命令层：工具清单、参数限制、逾时语义、失败映射（含「exit 0 但 stderr 报错」）。 */
import { existsSync } from 'node:fs'
import { assert, run, test } from './helpers.js'
import { ToolboxError } from '../src/core/errors.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { MqttxCli, type MqttxRunResult, type MqttxRunner } from '../src/modules/mqttx/index.js'
import { JobManager } from '../src/runtime/jobs.js'

interface Recorder {
  command: string
  args: string[]
  timeoutMs: number
}

type Reply = Partial<MqttxRunResult> | ((args: string[]) => Partial<MqttxRunResult>)

function harness(reply: Reply = {}) {
  const calls: Recorder[] = []
  const runner: MqttxRunner = async (command, args, options) => {
    calls.push({ command, args, timeoutMs: options.timeoutMs })
    const extra = typeof reply === 'function' ? reply(args) : reply
    return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { mqttx: { runner } })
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

/** 期待 reject，并取回错误给断言用。 */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => assert.fail('expected rejection'),
    (error: unknown) => error,
  )
}

test('注册: 四个 mqttx_ 工具同时挂 MCP 与 Web', () => {
  const context = harness()
  try {
    const mcp = context.registry.listFor('mcp').map((command) => command.name)
    const web = context.registry.listFor('web').map((command) => command.name)
    for (const name of ['mqttx_version', 'mqttx_help', 'mqttx_publish', 'mqttx_subscribe_once']) {
      assert.ok(mcp.includes(name), `${name} 应该挂在 MCP 上`)
      assert.ok(web.includes(name), `${name} 应该给面板用`)
    }
    for (const name of context.modules.mqttx.commands.map((command) => command.name)) {
      assert.match(name, /^mqttx_/, `${name} 必须带 mqttx_ 前缀`)
    }
  } finally {
    context.close()
  }
})

test('version: 解析版本与 changelog，不传任何连线参数', async () => {
  const context = harness({ stdout: '1.13.3\nhttps://mqttx.app/changelogs/v1.13.3\n' })
  try {
    const { structured, text } = await call(context, 'mqttx_version', {})
    assert.equal(structured.version, '1.13.3')
    assert.equal(structured.changelog, 'https://mqttx.app/changelogs/v1.13.3')
    assert.deepEqual(context.calls[0]?.args, ['--version'])
    assert.match(text, /1\.13\.3/)
  } finally {
    context.close()
  }
})

test('publish: 预设 3.1.1、QoS 0，认证旗标齐全，密码不出现在结果里', async () => {
  const context = harness()
  try {
    const { structured, text } = await call(context, 'mqttx_publish', {
      host: 'broker.local',
      port: 1884,
      topic: 'home/sensor/temp',
      message: 'hello',
      qos: 1,
      username: 'user',
      password: 's3cret',
    })
    const args = context.calls[0]?.args ?? []
    assert.equal(args[0], 'pub')
    assert.equal(args[args.indexOf('-h') + 1], 'broker.local')
    assert.equal(args[args.indexOf('-p') + 1], '1884')
    assert.equal(args[args.indexOf('-t') + 1], 'home/sensor/temp')
    assert.equal(args[args.indexOf('-m') + 1], 'hello')
    assert.equal(args[args.indexOf('-q') + 1], '1')
    assert.equal(args[args.indexOf('-V') + 1], '3.1.1', '预设 MQTT 版本应为 3.1.1')
    assert.equal(args[args.indexOf('-u') + 1], 'user')
    assert.equal(args[args.indexOf('-P') + 1], 's3cret')
    assert.equal(structured.mqttVersion, '3.1.1')
    assert.ok(!text.includes('s3cret'), '密码不能出现在人读文本里')
    assert.ok(!JSON.stringify(structured).includes('s3cret'), '密码不能出现在结构化结果里')
  } finally {
    context.close()
  }
})

test('publish: 可显式指定 5.0，且 topic 带万用字符会被拒绝', async () => {
  const context = harness()
  try {
    await call(context, 'mqttx_publish', {
      topic: 'home/x',
      message: 'm',
      mqttVersion: '5.0',
    })
    const args = context.calls[0]?.args ?? []
    assert.equal(args[args.indexOf('-V') + 1], '5.0')

    const error = await rejection(call(context, 'mqttx_publish', { topic: 'home/#', message: 'm' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'invalid-parameter')
    assert.equal(error.field, 'topic')
  } finally {
    context.close()
  }
})

test('publish: message 超过 4096 字符被 schema 拒绝', async () => {
  const context = harness()
  try {
    const error = await rejection(call(context, 'mqttx_publish', { topic: 'home/x', message: 'x'.repeat(4097) }))
    assert.ok(error instanceof Error)
  } finally {
    context.close()
  }
})

test('subscribe: 逾时是正常结束，收到的讯息照常回传', async () => {
  const stdout =
    '✔ Connected\n✔ Subscribed to home/#\n' +
    'received_at: 2026-12-10T15:37:25.806Z, topic: home/x, qos: 0, size: 5B\nhello\n'
  const context = harness({ ok: false, exitCode: null, timedOut: true, stdout, durationMs: 10_000 })
  try {
    const { structured, text } = await call(context, 'mqttx_subscribe_once', { topic: 'home/#', timeoutSec: 10 })
    assert.equal(structured.ok, true)
    assert.equal(structured.timedOut, true)
    assert.equal(structured.received, 1)
    assert.match(String((structured.messages as string[])[0]), /hello/)
    assert.match(structured.summary as string, /within 10 s/)
    assert.match(text, /hello/)
    assert.equal(context.calls[0]?.timeoutMs, 10_000)
  } finally {
    context.close()
  }
})

test('失败映射: exit 0 但 stderr 有错误标记仍算失败', async () => {
  const context = harness({
    ok: true,
    exitCode: 0,
    stderr: '✖ Error: connect ECONNREFUSED 127.0.0.1:19999\n',
  })
  try {
    const error = await rejection(call(context, 'mqttx_publish', { topic: 'home/x', message: 'm' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'connect-failed')
    assert.match(error.toClientMessage(), /ECONNREFUSED/)
  } finally {
    context.close()
  }
})

test('subscribe: 逾时且 stderr 有错误标记时仍视为失败', async () => {
  const context = harness({ ok: false, exitCode: null, timedOut: true, stderr: '✖ Error: Unknown property\n' })
  try {
    const error = await rejection(call(context, 'mqttx_subscribe_once', { topic: 'home/x', timeoutSec: 3 }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
  } finally {
    context.close()
  }
})

test('真实 CLI: vendor 执行档存在时 --version 可执行', async () => {
  const cli = new MqttxCli()
  const command = cli.resolve()
  if (!existsSync(command)) {
    process.stdout.write('       (skip: MQTTX CLI not found)\n')
    return
  }
  const result = await cli.run(['--version'], 15)
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /^\d+\.\d+\.\d+/m)
})

void run()
