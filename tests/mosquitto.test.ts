/** Mosquitto 模組：註冊、版本／說明、設定驗證、私有 broker 限制、環境變數帳密與密碼遮罩。 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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

type Reply =
  | Partial<RunToolResult>
  | ((command: string, args: string[]) => Partial<RunToolResult>)

interface HarnessOptions {
  reply?: Reply
  env?: Record<string, string>
}

function harness(options: HarnessOptions = {}) {
  const env: Record<string, string | undefined> = { ...options.env }
  const calls: Call[] = []
  const runner: ToolRunner = async (command, args, runOptions) => {
    calls.push({
      command,
      args,
      timeoutMs: runOptions.timeoutMs,
      allowNonZeroExit: runOptions.allowNonZeroExit,
      env: runOptions.env,
    })
    const extra =
      typeof options.reply === 'function' ? options.reply(command, args) : (options.reply ?? {})
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(
    registry,
    { jobs },
    {
      mosquitto: {
        brokerPath: 'fake-broker',
        subPath: 'fake-sub',
        pubPath: 'fake-pub',
        runner,
        env: () => env,
      },
    },
  )
  return {
    registry,
    modules,
    calls,
    env,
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

const MOSQUITTO_TOOLS = [
  'mosquitto_version',
  'mosquitto_help',
  'mosquitto_test_config',
  'mosquitto_check_broker',
  'mosquitto_broker_sys',
  'mosquitto_subscribe_once',
  'mosquitto_topic_match',
]

test('註冊：七個 mosquitto_ 工具同時掛 MCP 與 Web，全部唯讀且沒有發佈工具', () => {
  const context = harness()
  try {
    for (const name of MOSQUITTO_TOOLS) {
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
      assert.equal(context.registry.require(name).annotations.readOnlyHint, true)
      assert.equal(context.registry.require(name).annotations.destructiveHint, false)
    }
    const names = context.registry.list().map((command) => command.name)
    assert.ok(!names.some((name) => /mosquitto_(publish|pub)/.test(name)))
    assert.ok(!names.some((name) => name.includes('mqttx_pub') && name.startsWith('mosquitto_')))
  } finally {
    context.close()
  }
})

test('mosquitto_version：從 mosquitto_sub --help 找版本行，不連 broker', async () => {
  const context = harness({
    reply: {
      stdout: 'mosquitto_sub is a simple MQTT client\nmosquitto_sub version 2.1.4 running on libmosquitto 2.1.4\n\nUsage: ...',
    },
  })
  try {
    const { structured, text } = await call(context, 'mosquitto_version', {})
    assert.equal(structured.version, 'mosquitto_sub version 2.1.4 running on libmosquitto 2.1.4')
    assert.equal(text, structured.version)
    assert.equal(context.calls[0]!.command, 'fake-sub')
    assert.deepEqual(context.calls[0]!.args, ['--help'])
    assert.equal(context.calls[0]!.timeoutMs, 15_000)
    assert.equal(context.calls[0]!.allowNonZeroExit, true)
  } finally {
    context.close()
  }
})

test('mosquitto_version：空輸出轉成 protocol-error', async () => {
  const context = harness({ reply: { stdout: '', stderr: '' } })
  try {
    const error = await toolboxRejection(call(context, 'mosquitto_version', {}))
    assert.equal(error.code, 'protocol-error')
  } finally {
    context.close()
  }
})

test('mosquitto_help：broker／sub／pub 分別呼叫對應執行檔，接受非 0 退出但有輸出', async () => {
  const context = harness({
    reply: (command, args) => ({
      code: command === 'fake-broker' ? 0 : 1,
      stdout: `${command} ${args.join(' ')} help text`,
    }),
  })
  try {
    const sub = await call(context, 'mosquitto_help', {})
    assert.equal(context.calls[0]!.command, 'fake-sub')
    assert.deepEqual(context.calls[0]!.args, ['--help'])
    assert.equal(context.calls[0]!.timeoutMs, 15_000)
    assert.equal(sub.structured.which, 'sub')
    assert.match(String(sub.structured.text), /fake-sub --help help text/)

    const broker = await call(context, 'mosquitto_help', { which: 'broker' })
    assert.equal(context.calls[1]!.command, 'fake-broker')
    assert.deepEqual(context.calls[1]!.args, ['-h'])
    assert.equal(broker.structured.which, 'broker')

    const pub = await call(context, 'mosquitto_help', { which: 'pub' })
    assert.equal(context.calls[2]!.command, 'fake-pub')
    assert.deepEqual(context.calls[2]!.args, ['--help'])
    assert.equal(pub.structured.which, 'pub')

    const bad = await toolboxRejection(call(context, 'mosquitto_help', { which: 'other' }))
    assert.equal(bad.code, 'invalid-parameter')
  } finally {
    context.close()
  }
})

test('mosquitto_help：空輸出轉成 protocol-error', async () => {
  const context = harness({ reply: { code: 1, stdout: '', stderr: '' } })
  try {
    const error = await toolboxRejection(call(context, 'mosquitto_help', { which: 'sub' }))
    assert.equal(error.code, 'protocol-error')
  } finally {
    context.close()
  }
})

test('mosquitto_test_config：驗證設定檔、補上通過訊息、失敗輸出放 details', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mosquitto-test-config-'))
  try {
    const conf = path.join(temp, 'mosquitto.conf')
    await writeFile(conf, 'listener 1883 127.0.0.1\n', 'utf8')

    const ok = harness({ reply: { code: 0, stdout: 'Parsed config' } })
    try {
      const result = await call(ok, 'mosquitto_test_config', { configPath: conf })
      assert.equal(ok.calls[0]!.command, 'fake-broker')
      assert.deepEqual(ok.calls[0]!.args, ['-c', conf, '--test-config'])
      assert.equal(ok.calls[0]!.timeoutMs, 15_000)
      assert.match(String(result.structured.output), /Parsed config/)
      assert.match(String(result.structured.output), /設定檔驗證通過（Configuration file is OK）/)
    } finally {
      ok.close()
    }

    const alreadyOk = harness({ reply: { code: 0, stdout: 'Configuration file is OK' } })
    try {
      const result = await call(alreadyOk, 'mosquitto_test_config', { configPath: conf })
      assert.doesNotMatch(String(result.structured.output), /設定檔驗證通過/)
    } finally {
      alreadyOk.close()
    }

    const bad = harness({ reply: { code: 1, stderr: 'Error: Unable to open config file' } })
    try {
      const error = await toolboxRejection(call(bad, 'mosquitto_test_config', { configPath: conf }))
      assert.equal(error.code, 'protocol-error')
      assert.match(error.message, /Unable to open config file/)
      assert.match(String(error.details?.output), /Unable to open config file/)
      assert.equal(error.details?.exitCode, 1)
    } finally {
      bad.close()
    }

    const missing = harness()
    try {
      const error = await toolboxRejection(
        call(missing, 'mosquitto_test_config', { configPath: path.join(temp, 'nope.conf') }),
      )
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, 'configPath')
      assert.equal(missing.calls.length, 0)
    } finally {
      missing.close()
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('mosquitto_check_broker：訂閱 $SYS/broker/version 一筆、環境變數帳密與 cafile 參數', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mosquitto-test-ca-'))
  try {
    const cafile = path.join(temp, 'ca.pem')
    await writeFile(cafile, 'dummy', 'utf8')
    const context = harness({
      env: { MOSQUITTO_USERNAME: 'alice', MOSQUITTO_PASSWORD: 's3cr3t-pw' },
      reply: { code: 0, stdout: 'mosquitto version 2.1.4\n' },
    })
    try {
      const result = await call(context, 'mosquitto_check_broker', {
        host: '192.168.1.10',
        port: 8883,
        timeoutSec: 7,
        cafile,
      })
      assert.equal(context.calls[0]!.command, 'fake-sub')
      assert.deepEqual(context.calls[0]!.args, [
        '-h',
        '192.168.1.10',
        '-p',
        '8883',
        '-t',
        '$SYS/broker/version',
        '-C',
        '1',
        '-W',
        '7',
        '-v',
        '-I',
        'muse-mosquitto-mcp-',
        '-u',
        'alice',
        '-P',
        's3cr3t-pw',
        '--cafile',
        cafile,
      ])
      assert.equal(context.calls[0]!.timeoutMs, 17_000)
      assert.equal(context.calls[0]!.allowNonZeroExit, true)
      assert.equal(context.calls[0]!.env, undefined, '帳密不可放進子程序環境')
      assert.equal(result.structured.host, '192.168.1.10')
      assert.equal(result.structured.port, 8883)
      assert.match(String(result.structured.output), /^broker 有回應：mosquitto version 2\.1\.4/)
    } finally {
      context.close()
    }

    const usernameOnly = harness({
      env: { MOSQUITTO_USERNAME: 'alice' },
      reply: { code: 0, stdout: 'mosquitto version 2.1.4' },
    })
    try {
      await call(usernameOnly, 'mosquitto_check_broker', { host: '127.0.0.1' })
      const args = usernameOnly.calls[0]!.args
      assert.ok(args.includes('-u'))
      assert.ok(!args.includes('-P'))
      assert.equal(args[args.indexOf('-p') + 1], '1883')
      assert.equal(args[args.indexOf('-W') + 1], '10')
    } finally {
      usernameOnly.close()
    }

    const passwordOnly = harness({
      env: { MOSQUITTO_PASSWORD: 'only-password' },
      reply: { code: 0, stdout: 'mosquitto version 2.1.4' },
    })
    try {
      await call(passwordOnly, 'mosquitto_check_broker', { host: '10.0.0.5' })
      const args = passwordOnly.calls[0]!.args
      assert.ok(!args.includes('-u'))
      assert.ok(!args.includes('-P'))
      assert.ok(!args.includes('only-password'))
    } finally {
      passwordOnly.close()
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('mosquitto_check_broker：拒絕公網／主機名稱、非法埠號與不存在的 cafile', async () => {
  const context = harness()
  try {
    for (const host of ['8.8.8.8', 'localhost', '192.168.1.10:1883', 'example.com', ' ']) {
      const error = await toolboxRejection(call(context, 'mosquitto_check_broker', { host }))
      assert.equal(error.code, 'invalid-parameter', host)
    }
    for (const [field, input] of [
      ['port', { port: 0, host: '192.168.1.10' }],
      ['port', { port: 65536, host: '192.168.1.10' }],
      ['timeoutSec', { timeoutSec: 61, host: '192.168.1.10' }],
      ['timeoutSec', { timeoutSec: 0, host: '192.168.1.10' }],
    ] as const) {
      const error = await toolboxRejection(call(context, 'mosquitto_check_broker', input))
      assert.equal(error.code, 'invalid-parameter', `${field}=${JSON.stringify(input)}`)
    }
    const missingCa = await toolboxRejection(
      call(context, 'mosquitto_check_broker', { host: '192.168.1.10', cafile: 'C:/definitely-not-here-ca.pem' }),
    )
    assert.equal(missingCa.code, 'invalid-parameter')
    assert.equal(missingCa.field, 'cafile')
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

test('mosquitto_check_broker：沒有回應轉成 timeout', async () => {
  const context = harness({ reply: { code: 27, stderr: 'Timed out' } })
  try {
    const error = await toolboxRejection(call(context, 'mosquitto_check_broker', { host: '127.0.0.1' }))
    assert.equal(error.code, 'timeout')
    assert.equal(error.details?.exitCode, 27)
  } finally {
    context.close()
  }

  const empty = harness({ reply: { code: 1, stdout: '', stderr: '' } })
  try {
    const error = await toolboxRejection(call(empty, 'mosquitto_check_broker', { host: '127.0.0.1' }))
    assert.equal(error.code, 'timeout')
    assert.match(error.message, /broker 無回應/)
  } finally {
    empty.close()
  }
})

test('密碼遮罩：錯誤訊息／details.args 與命令輸出都不含 MOSQUITTO_PASSWORD', async () => {
  const password = 's3cr3t-pw'
  const throwing = harness({
    env: { MOSQUITTO_USERNAME: 'alice', MOSQUITTO_PASSWORD: password },
    reply: () => {
      throw new ToolboxError('timeout', `mosquitto_sub timed out with ${password}`, {
        hint: `hint mentions ${password}`,
        details: { args: ['-u', 'alice', '-P', password], message: `secret=${password}` },
      })
    },
  })
  try {
    const error = await toolboxRejection(call(throwing, 'mosquitto_check_broker', { host: '127.0.0.1' }))
    assert.equal(error.code, 'timeout')
    const serialized = JSON.stringify({
      message: error.message,
      hint: error.hint,
      details: error.details,
      client: error.toClientMessage(),
    })
    assert.ok(!serialized.includes(password), '密碼不可出現在任何錯誤欄位')
    assert.ok(serialized.includes('***'))
    assert.ok(serialized.includes('alice'))
  } finally {
    throwing.close()
  }

  const echoing = harness({
    env: { MOSQUITTO_PASSWORD: password },
    reply: { code: 0, stdout: `broker text with ${password} inside` },
  })
  try {
    const result = await call(echoing, 'mosquitto_check_broker', { host: '127.0.0.1' })
    assert.ok(!JSON.stringify(result).includes(password))
    assert.match(String(result.structured.output), /broker text with \*\*\* inside/)
  } finally {
    echoing.close()
  }
})

test('mosquitto_broker_sys：sysSuffix 正規表示式、預設 #、count 與逾時結果', async () => {
  const context = harness({ reply: { code: 0, stdout: '$SYS/broker/uptime 123 seconds\n' } })
  try {
    const first = await call(context, 'mosquitto_broker_sys', { host: '192.168.1.10' })
    const args = context.calls[0]!.args
    assert.equal(args[args.indexOf('-t') + 1], '$SYS/broker/#')
    assert.equal(args[args.indexOf('-C') + 1], '15')
    assert.equal(first.structured.topic, '$SYS/broker/#')
    assert.equal(first.structured.count, 15)
    assert.equal(first.structured.timedOut, false)
    assert.match(String(first.structured.output), /\$SYS\/broker\/uptime/)

    await call(context, 'mosquitto_broker_sys', {
      host: '192.168.1.10',
      sysSuffix: 'clients/connected',
      count: 50,
      timeoutSec: 5,
    })
    const customArgs = context.calls[1]!.args
    assert.equal(customArgs[customArgs.indexOf('-t') + 1], '$SYS/broker/clients/connected')
    assert.equal(customArgs[customArgs.indexOf('-C') + 1], '50')
    assert.equal(customArgs[customArgs.indexOf('-W') + 1], '5')

    for (const sysSuffix of ['bad suffix', 'x?y', 'a/#/b', 'a b/c', '']) {
      const error = await toolboxRejection(call(context, 'mosquitto_broker_sys', { host: '192.168.1.10', sysSuffix }))
      assert.equal(error.code, 'invalid-parameter', sysSuffix)
    }
    for (const count of [0, 51]) {
      const error = await toolboxRejection(call(context, 'mosquitto_broker_sys', { host: '192.168.1.10', count }))
      assert.equal(error.code, 'invalid-parameter')
    }
    assert.equal(context.calls.length, 2)
  } finally {
    context.close()
  }

  const empty = harness({ reply: { code: 0, stdout: '', stderr: '' } })
  try {
    const result = await call(empty, 'mosquitto_broker_sys', { host: '192.168.1.10' })
    assert.equal(result.structured.timedOut, true)
    assert.equal(result.structured.output, '（逾時內無 $SYS 訊息）')
  } finally {
    empty.close()
  }

  const timedOut = harness({ reply: { code: 27, stderr: 'Timed out' } })
  try {
    const error = await toolboxRejection(call(timedOut, 'mosquitto_broker_sys', { host: '192.168.1.10' }))
    assert.equal(error.code, 'timeout')
    assert.equal(error.details?.exitCode, 27)
  } finally {
    timedOut.close()
  }
})

test('mosquitto_subscribe_once：topic filter、QoS、count、retained-only 與逾時判斷', async () => {
  const context = harness({ reply: { code: 0, stdout: 'site/pump1/temp 23.5\n' } })
  try {
    const result = await call(context, 'mosquitto_subscribe_once', {
      host: '127.0.0.1',
      topic: 'site/+/temp',
    })
    const args = context.calls[0]!.args
    assert.equal(args[args.indexOf('-t') + 1], 'site/+/temp')
    assert.equal(args[args.indexOf('-C') + 1], '1')
    assert.equal(args[args.indexOf('-W') + 1], '10')
    assert.equal(args[args.indexOf('-q') + 1], '0')
    assert.ok(!args.includes('--retained-only'))
    assert.equal(context.calls[0]!.timeoutMs, 20_000)
    assert.equal(result.structured.topic, 'site/+/temp')
    assert.equal(result.structured.qos, 0)
    assert.equal(result.structured.count, 1)
    assert.equal(result.structured.output, 'site/pump1/temp 23.5')

    await call(context, 'mosquitto_subscribe_once', {
      host: '192.168.1.10',
      topic: 'homeassistant/#',
      count: 5,
      qos: 2,
      retainedOnly: true,
      timeoutSec: 4,
      port: 1884,
    })
    const custom = context.calls[1]!.args
    assert.equal(custom[custom.indexOf('-p') + 1], '1884')
    assert.equal(custom[custom.indexOf('-C') + 1], '5')
    assert.equal(custom[custom.indexOf('-W') + 1], '4')
    assert.equal(custom[custom.indexOf('-q') + 1], '2')
    assert.ok(custom.includes('--retained-only'))
    assert.equal(context.calls[1]!.timeoutMs, 14_000)

    for (const topic of ['site/#/temp', 'site/a+', 'site/+a', '', 'a\nb', 'x'.repeat(257)]) {
      const error = await toolboxRejection(
        call(context, 'mosquitto_subscribe_once', { host: '127.0.0.1', topic }),
      )
      assert.equal(error.code, 'invalid-parameter', JSON.stringify(topic))
    }
    for (const input of [
      { qos: 3 },
      { qos: -1 },
      { count: 0 },
      { count: 21 },
    ]) {
      const error = await toolboxRejection(
        call(context, 'mosquitto_subscribe_once', {
          host: '127.0.0.1',
          topic: 'site/#',
          ...input,
        }),
      )
      assert.equal(error.code, 'invalid-parameter', JSON.stringify(input))
    }
    assert.equal(context.calls.length, 2)
  } finally {
    context.close()
  }
})

test('mosquitto_subscribe_once：exit 27 或只剩 Timed out 視為逾時，其他錯誤轉 protocol-error', async () => {
  const exit27 = harness({ reply: { code: 27, stderr: 'Timed out' } })
  const onlyTimedOut = harness({ reply: { code: 0, stderr: 'Timed out' } })
  const refused = harness({ reply: { code: 5, stderr: 'Connection Refused: not authorised.' } })
  try {
    const timeoutError = await toolboxRejection(
      call(exit27, 'mosquitto_subscribe_once', { host: '127.0.0.1', topic: 'site/#' }),
    )
    assert.equal(timeoutError.code, 'timeout')
    assert.match(timeoutError.message, /topic「site\/#」無訊息/)
    assert.equal(timeoutError.details?.exitCode, 27)

    const strippedError = await toolboxRejection(
      call(onlyTimedOut, 'mosquitto_subscribe_once', { host: '127.0.0.1', topic: 'site/#' }),
    )
    assert.equal(strippedError.code, 'timeout')

    const protocolError = await toolboxRejection(
      call(refused, 'mosquitto_subscribe_once', { host: '127.0.0.1', topic: 'site/#' }),
    )
    assert.equal(protocolError.code, 'protocol-error')
    assert.match(protocolError.message, /not authorised/)
  } finally {
    exit27.close()
    onlyTimedOut.close()
    refused.close()
  }
})

test('mosquitto_topic_match：離線 +／# 規則與 $SYS 系統主題例外', async () => {
  const context = harness()
  try {
    const cases: Array<[string, string, boolean]> = [
      ['site/+/temp', 'site/pump1/temp', true],
      ['site/+/temp', 'site/temp', false],
      ['site/+/temp', 'site/pump1/humidity', false],
      ['site/#', 'site/a/b/c', true],
      ['site/#', 'site', true],
      ['#', 'any/topic', true],
      ['+/+', 'a/b', true],
      ['a/b', 'a/b', true],
      ['a/b', 'a/c', false],
      ['a/+', 'a/b/c', false],
      ['#', '$SYS/broker/version', false],
      ['+/broker/version', '$SYS/broker/version', false],
      ['$SYS/#', '$SYS/broker/version', true],
      ['$SYS/broker/+', '$SYS/broker/uptime', true],
    ]
    for (const [topicFilter, topic, expected] of cases) {
      const { structured, text } = await call(context, 'mosquitto_topic_match', { topicFilter, topic })
      assert.equal(structured.matched, expected, `${topicFilter} vs ${topic}`)
      assert.equal(structured.message, `filter「${topicFilter}」${expected ? '會' : '不會'}比對到 topic「${topic}」`)
      assert.equal(text, structured.message)
    }
    assert.equal(context.calls.length, 0, 'topic match 不執行任何 CLI')

    for (const topicFilter of ['site/#/temp', 'site/a+', 'site/+a', '', 'a\nb']) {
      const error = await toolboxRejection(
        call(context, 'mosquitto_topic_match', { topicFilter, topic: 'site/temp' }),
      )
      assert.equal(error.code, 'invalid-parameter', JSON.stringify(topicFilter))
    }
    for (const topic of ['site/+/temp', 'site/#', 'a\nb']) {
      const error = await toolboxRejection(
        call(context, 'mosquitto_topic_match', { topicFilter: 'site/#', topic }),
      )
      assert.equal(error.code, 'invalid-parameter', JSON.stringify(topic))
    }
  } finally {
    context.close()
  }
})

run()
