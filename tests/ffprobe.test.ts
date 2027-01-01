/** ffprobe 模組：註冊、URL 驗證與密碼遮罩、摘要解析、錯誤遮罩。 */
import { readFileSync } from 'node:fs'
import { assert, run, test } from './helpers.js'
import { ToolboxError } from '../src/core/errors.js'
import type { RunToolResult } from '../src/core/cli.js'
import type { ToolRunner } from '../src/core/tool-cli.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { JobManager } from '../src/runtime/jobs.js'

type Reply = Partial<RunToolResult> | ((args: string[]) => Partial<RunToolResult>)

function harness(reply: Reply = {}) {
  const calls: Array<{ command: string; args: string[]; timeoutMs: number }> = []
  const runner: ToolRunner = async (command, args, options) => {
    calls.push({ command, args, timeoutMs: options.timeoutMs })
    const extra = typeof reply === 'function' ? reply(args) : reply
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { ffprobe: { cliPath: 'fake-ffprobe', runner } })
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

const PROBE = JSON.stringify({
  streams: [
    {
      index: 0,
      codec_type: 'video',
      codec_name: 'h264',
      width: 1920,
      height: 1080,
      avg_frame_rate: '25/1',
      pix_fmt: 'yuv420p',
      bit_rate: '2_000_000'.replace(/_/g, ''),
    },
    {
      index: 1,
      codec_type: 'audio',
      codec_name: 'aac',
      sample_rate: '16000',
      channels: 1,
      bit_rate: '64000',
    },
  ],
  format: { format_name: 'rtsp', duration: '12.345', bit_rate: '2064000' },
})

test('註冊：四個 ffprobe_ 工具同時掛 MCP 與 Web', () => {
  const context = harness()
  try {
    const mcp = context.registry.listFor('mcp').map((command) => command.name)
    for (const name of [
      'ffprobe_version',
      'ffprobe_help',
      'ffprobe_probe_stream',
      'ffprobe_probe_stream_json',
    ]) {
      assert.ok(mcp.includes(name), `${name} 應在 MCP`)
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
    }
  } finally {
    context.close()
  }
})

test('ffprobe_version：解析第一行', async () => {
  const context = harness({ stdout: 'ffprobe version 8.1.2 Copyright (c) 2007-2025\nbuilt with gcc\n' })
  try {
    const { structured } = await call(context, 'ffprobe_version', {})
    assert.match(String(structured.version), /^ffprobe version 8\.1\.2/)
    assert.deepEqual(context.calls[0]!.args, ['-version'])
  } finally {
    context.close()
  }
})

test('ffprobe_probe_stream：RTSP 參數、摘要欄位與密碼遮罩', async () => {
  const context = harness({ stdout: PROBE, durationMs: 321 })
  const url = 'rtsp://admin:s3cret@192.168.1.10:554/stream1'
  try {
    const { structured, text } = await call(context, 'ffprobe_probe_stream', {
      url,
      timeoutSec: 12,
      rtspTransport: 'udp',
    })
    const args = context.calls[0]!.args
    assert.deepEqual(args.slice(0, 6), [
      '-v', 'error', '-rtsp_transport', 'udp', '-timeout', '12000000',
    ])
    assert.deepEqual(args.slice(-5), ['-show_format', '-show_streams', '-of', 'json', url])
    assert.equal(context.calls[0]!.timeoutMs, 17_000)
    assert.equal(structured.url, 'rtsp://admin:***@192.168.1.10:554/stream1')
    const out = structured as any
    assert.equal(out.streams.length, 2)
    assert.equal(out.streams[0].width, 1920)
    assert.equal(out.streams[0].fps, 25)
    assert.equal(out.streams[0].bitRateKbps, 2000)
    assert.equal(out.streams[1].sampleRate, '16000')
    assert.equal(structured.formatName, 'rtsp')
    assert.equal(structured.durationSec, 12.35)
    assert.equal(structured.totalBitRateKbps, 2064)
    assert.ok(!text.includes('s3cret'), '輸出不能含密碼')
    assert.ok(!JSON.stringify(structured).includes('s3cret'))
  } finally {
    context.close()
  }
})

test('ffprobe_probe_stream_json：保留原始 JSON 並遮罩結果 URL', async () => {
  const context = harness({ stdout: PROBE })
  try {
    const { structured, text } = await call(context, 'ffprobe_probe_stream_json', {
      url: 'rtsps://user:pass@cam.local:322/stream',
    })
    assert.equal(structured.url, 'rtsps://user:***@cam.local:322/stream')
    assert.equal(((structured as any).probe.streams as unknown[]).length, 2)
    assert.ok(!text.includes('pass'))
    const args = context.calls[0]!.args
    assert.ok(args.includes('-rtsp_transport'))
    assert.equal(args[args.length - 1], 'rtsps://user:pass@cam.local:322/stream')
  } finally {
    context.close()
  }
})

test('探測失敗：stderr 中的密碼與 URL 都會遮罩', async () => {
  const url = 'rtsp://admin:hunter2@192.168.1.10:554/stream1'
  const context = harness({
    code: 1,
    stderr: `rtsp://admin:hunter2@192.168.1.10:554/stream1: Connection refused (password hunter2)`,
  })
  try {
    const error = await rejection(call(context, 'ffprobe_probe_stream', { url }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
    assert.ok(!error.message.includes('hunter2'))
    assert.match(error.message, /\*\*\*/)
    assert.ok(!JSON.stringify(error.details).includes('hunter2'))
  } finally {
    context.close()
  }
})

test('URL 驗證：拒絕 ftp scheme、控制字元與 - 開頭，且不執行子程序', async () => {
  const context = harness()
  try {
    for (const url of ['ftp://192.168.1.10/file', 'rtsp://host/bad\nline', '-i', '   ']) {
      const error = await rejection(call(context, 'ffprobe_probe_stream', { url }))
      assert.ok(error instanceof ToolboxError)
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, 'url')
    }
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

test('ffprobe_probe_stream_json：超過 30000 字元拒絕', async () => {
  const context = harness({ stdout: JSON.stringify({ streams: [{ data: 'x'.repeat(31_000) }] }) })
  try {
    const error = await rejection(call(context, 'ffprobe_probe_stream_json', { url: 'rtsp://192.168.1.10/s' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /30000/)
  } finally {
    context.close()
  }
})

test('ffprobe Web URL input starts empty and has no embedded RTSP credentials', () => {
  const source = readFileSync(new URL('../web/assets/view-ffprobe.js', import.meta.url), 'utf8')
  assert.ok(/id: 'ffprobe-url',\s*value: '',\s*placeholder: '例如 rtsp:\/\/camera\.example\.invalid\/stream'/.test(source), 'URL input must start empty with a non-operational example')
  assert.ok(!/rtsps?:\/\/[^\s/@]+:[^\s/@]+@/i.test(source), 'Web asset must not contain embedded RTSP credentials')
})

run()
