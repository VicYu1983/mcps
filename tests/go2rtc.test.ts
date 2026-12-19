/** go2rtc 模組：註冊、API 私有位址限制與遮罩、設定驗證與來源白名單。 */
import { assert, run, test } from './helpers.js'
import { ToolboxError, toToolboxError } from '../src/core/errors.js'
import type { RunToolResult } from '../src/core/cli.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import type { ToolRunOptions, ToolRunner } from '../src/core/tool-cli.js'
import type { Go2rtcValidator } from '../src/modules/go2rtc/index.js'
import { JobManager } from '../src/runtime/jobs.js'

interface FetchCall {
  url: string
  accept: string | null
  hasSignal: boolean
}

type Reply = Partial<RunToolResult> | ((args: string[]) => Partial<RunToolResult>)

interface HarnessOptions {
  reply?: Reply
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>
  validator?: Go2rtcValidator
}

function harness(options: HarnessOptions = {}) {
  const calls: Array<{ command: string; args: string[]; timeoutMs: number }> = []
  const runner: ToolRunner = async (command, args, runOptions) => {
    calls.push({ command, args, timeoutMs: runOptions.timeoutMs })
    const extra = typeof options.reply === 'function' ? options.reply(args) : (options.reply ?? {})
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const fetchCalls: FetchCall[] = []
  const rawFetcher = options.fetcher
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    fetchCalls.push({
      url,
      accept: new Headers(init?.headers).get('accept'),
      hasSignal: init?.signal instanceof AbortSignal,
    })
    if (rawFetcher) return rawFetcher(url, init)
    return new Response('{"version":"1.9.9"}', { status: 200 })
  }
  const validated: Array<{ streams: Record<string, string>; timeoutSec: number }> = []
  const rawValidator = options.validator
  const validator: Go2rtcValidator = async (command, streams, timeoutSec) => {
    validated.push({ streams, timeoutSec })
    if (rawValidator) return rawValidator(command, streams, timeoutSec)
    return { body: JSON.stringify({ streams }), durationMs: 5 }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(
    registry,
    { jobs },
    { go2rtc: { cliPath: 'fake-go2rtc', runner, fetcher, validator } },
  )
  return {
    registry,
    calls,
    fetchCalls,
    validated,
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

test('註冊：六個 go2rtc_ 工具同時掛 MCP 與 Web', () => {
  const context = harness()
  try {
    for (const name of [
      'go2rtc_version',
      'go2rtc_help',
      'go2rtc_api_info',
      'go2rtc_list_streams',
      'go2rtc_onvif_discover',
      'go2rtc_validate_config',
    ]) {
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
    }
  } finally {
    context.close()
  }
})

test('go2rtc_version：執行 -version（版本輸出可能在 stderr）', async () => {
  const context = harness({ reply: { stderr: 'go2rtc version 1.9.9\n' } })
  try {
    const { structured } = await call(context, 'go2rtc_version', {})
    assert.equal(structured.version, 'go2rtc version 1.9.9')
    assert.deepEqual(context.calls[0]!.args, ['-version'])
  } finally {
    context.close()
  }
})

test('go2rtc_api_info：預設 127.0.0.1:1984，密碼在 body 中遮罩', async () => {
  const body = JSON.stringify({
    version: '1.9.9',
    streams: ['rtsp://admin:s3cret@192.168.1.64:554/stream1'],
  })
  const context = harness({
    fetcher: async () => new Response(body, { status: 200 }),
  })
  try {
    const { structured, text } = await call(context, 'go2rtc_api_info', {})
    assert.equal(context.fetchCalls[0]!.url, 'http://127.0.0.1:1984/api')
    assert.equal(context.fetchCalls[0]!.accept, 'application/json')
    assert.equal(context.fetchCalls[0]!.hasSignal, true)
    assert.equal(structured.path, '/api')
    assert.equal(structured.status, 200)
    assert.match(String(structured.body), /admin:\*\*\*@192\.168\.1\.64/)
    assert.ok(!text.includes('s3cret'))
    assert.ok(!JSON.stringify(structured).includes('s3cret'))
  } finally {
    context.close()
  }
})

test('go2rtc_list_streams／onvif_discover：使用對應 API 路徑與私有 IP', async () => {
  const context = harness({
    fetcher: async (url) => new Response(url.endsWith('/api/onvif') ? '["cam1"]' : '{"cam1":{}}', { status: 200 }),
  })
  try {
    await call(context, 'go2rtc_list_streams', { baseUrl: 'http://192.168.1.10:1984' })
    await call(context, 'go2rtc_onvif_discover', { baseUrl: 'https://192.168.1.10', timeoutSec: 20 })
    assert.equal(context.fetchCalls[0]!.url, 'http://192.168.1.10:1984/api/streams')
    assert.equal(context.fetchCalls[1]!.url, 'https://192.168.1.10:1984/api/onvif')
  } finally {
    context.close()
  }
})

test('go2rtc API：拒絕公網 IP、主機名稱與非 http(s) scheme', async () => {
  const context = harness()
  try {
    for (const baseUrl of [
      'http://8.8.8.8:1984',
      'http://localhost:1984',
      'ftp://127.0.0.1:1984',
      'http://example.com',
    ]) {
      const error = await rejection(call(context, 'go2rtc_api_info', { baseUrl }))
      assert.ok(error instanceof ToolboxError, `${baseUrl} 應被拒絕`)
      assert.equal(error.code, 'invalid-parameter')
    }
    assert.equal(context.fetchCalls.length, 0)
  } finally {
    context.close()
  }
})

test('go2rtc API：非 200 與連線失敗轉成明確錯誤', async () => {
  const notOk = harness({
    fetcher: async () => new Response('rtsp://u:pw@10.0.0.5/stream', { status: 503 }),
  })
  const down = harness({
    fetcher: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  try {
    const httpError = await rejection(call(notOk, 'go2rtc_api_info', {}))
    assert.ok(httpError instanceof ToolboxError)
    assert.equal(httpError.code, 'protocol-error')
    assert.match(httpError.message, /HTTP 503/)
    assert.ok(!JSON.stringify(httpError.details).includes('pw@'))

    const netError = await rejection(call(down, 'go2rtc_api_info', {}))
    assert.ok(netError instanceof ToolboxError)
    assert.equal(netError.code, 'connect-failed')
    assert.match(netError.message, /ECONNREFUSED/)
  } finally {
    notOk.close()
    down.close()
  }
})

test('go2rtc_validate_config：呼叫暫時實例驗證、遮罩密碼與列出名稱', async () => {
  const context = harness({
    validator: async (_command, streams, timeoutSec) => ({
      body: JSON.stringify({ cam1: 'rtsp://admin:pw123@192.168.1.64:554/stream1' }),
      durationMs: 42,
    }),
  })
  try {
    const { structured, text } = await call(context, 'go2rtc_validate_config', {
      streams: { cam1: 'rtsp://admin:pw123@192.168.1.64:554/stream1' },
      timeoutSec: 20,
    })
    assert.equal(context.validated[0]!.timeoutSec, 20)
    assert.equal(context.validated[0]!.streams.cam1, 'rtsp://admin:pw123@192.168.1.64:554/stream1')
    assert.deepEqual(structured.streams, ['cam1'])
    assert.match(String(structured.output), /設定載入成功/)
    assert.match(String(structured.output), /admin:\*\*\*@/)
    assert.ok(!text.includes('pw123'))
    assert.ok(!JSON.stringify(structured).includes('pw123'))
  } finally {
    context.close()
  }
})

test('go2rtc_validate_config：來源白名單拒 exec/ffmpeg 與非法數量', async () => {
  const context = harness()
  try {
    const badSources = [
      { cam1: 'exec:ffmpeg -i /dev/video0' },
      { cam1: 'ffmpeg:device?video=0' },
      { cam1: 'ftp://192.168.1.64/stream' },
      { cam1: 'not a url' },
      { '': 'rtsp://192.168.1.64/stream1' },
    ]
    for (const streams of badSources) {
      const error = toToolboxError(await rejection(call(context, 'go2rtc_validate_config', { streams })))
      assert.ok(error instanceof ToolboxError)
      assert.equal(error.code, 'invalid-parameter')
    }
    const empty = toToolboxError(
      await rejection(call(context, 'go2rtc_validate_config', { streams: {} })),
    )
    assert.ok(empty instanceof ToolboxError)
    assert.equal(empty.code, 'invalid-parameter')

    const many = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`cam${index}`, 'rtsp://192.168.1.64/stream']),
    )
    const tooMany = toToolboxError(
      await rejection(call(context, 'go2rtc_validate_config', { streams: many })),
    )
    assert.ok(tooMany instanceof ToolboxError)
    assert.equal(tooMany.code, 'invalid-parameter')
    assert.equal(context.validated.length, 0)
  } finally {
    context.close()
  }
})

run()
