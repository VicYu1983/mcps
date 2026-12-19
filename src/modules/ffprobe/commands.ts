/**
 * ffprobe 模組：命令定義。
 *
 * 四個工具，與 2026-12-15 的 Python server 同名同語意：
 *   ffprobe_version             CLI 版本，不連線
 *   ffprobe_help                CLI 說明，不連線
 *   ffprobe_probe_stream        唯讀探測串流／檔案，回傳摘要
 *   ffprobe_probe_stream_json   同上，回傳 ffprobe 原始 JSON
 *
 * 不提供任何寫入或控制設備的能力。
 */
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { cliFailure, firstRelevantLine, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { FfprobeCli } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const ALLOWED_SCHEMES = new Set(['rtsp', 'rtsps', 'http', 'https', 'file', ''])

const TransportSchema = z.enum(['tcp', 'udp'])

const ProbeInput = {
  url: z
    .string()
    .min(1)
    .max(4096)
    .describe('RTSP/HTTP stream URL or local media file path, e.g. rtsp://192.168.1.10:554/stream1'),
  timeoutSec: z.number().int().min(1).max(60).optional().describe('Connect/read timeout in seconds (default 10, max 60)'),
  rtspTransport: TransportSchema.optional().describe('RTSP transport: tcp (default, more reliable) or udp (lower latency)'),
}

const StreamSchema = z.object({
  index: z.number().int().nullable(),
  type: z.string().nullable(),
  codec: z.string().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  fps: z.number().nullable(),
  pixFmt: z.string().nullable(),
  sampleRate: z.string().nullable(),
  channels: z.number().int().nullable(),
  bitRateKbps: z.number().int().nullable(),
})

const SummaryOutput = z.object({
  url: z.string(),
  streams: z.array(StreamSchema),
  formatName: z.string().nullable(),
  durationSec: z.number().nullable(),
  totalBitRateKbps: z.number().int().nullable(),
  durationMs: z.number().int(),
})

const RawOutput = z.object({
  url: z.string(),
  probe: z.record(z.string(), z.unknown()),
  durationMs: z.number().int(),
})

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function asInt(value: unknown): number | null {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? Math.round(number) : null
}

function asNumber(value: unknown): number | null {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) ? number : null
}

/** 遮罩 URL 中的密碼：scheme://user:pass@host → scheme://user:***@host */
export function maskUrl(url: string): string {
  if (!url.includes('://')) return url
  try {
    const parsed = new URL(url)
    if (parsed.password === '') return url
    return `${parsed.protocol}//${parsed.username}:***@${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return url.replace(/(:\/\/[^:/@\s]+:)[^@\s]+(@)/, '$1***$2')
  }
}

function maskSecrets(text: string, url: string): string {
  let masked = text.split(url).join(maskUrl(url))
  try {
    const password = new URL(url).password
    if (password !== '') masked = masked.split(password).join('***')
  } catch {
    /* 本機路徑或非標準 URL */
  }
  return masked
}

function fps(rate: string | null): number | null {
  if (rate === null || rate === '') return null
  const [numeratorText, denominatorText] = rate.split('/')
  const numerator = Number(numeratorText)
  const denominator = denominatorText === undefined ? 1 : Number(denominatorText)
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null
  const value = numerator / denominator
  return value === 0 ? null : Math.round(value * 100) / 100
}

function summarize(probe: Record<string, unknown>, maskedUrl: string, durationMs: number): z.output<typeof SummaryOutput> {
  const rawStreams = Array.isArray(probe.streams) ? probe.streams : []
  const streams = rawStreams.map((item) => {
    const stream = asRecord(item)
    const type = asString(stream.codec_type)
    const bitRate = asInt(stream.bit_rate)
    return {
      index: asInt(stream.index),
      type,
      codec: asString(stream.codec_name),
      width: type === 'video' ? asInt(stream.width) : null,
      height: type === 'video' ? asInt(stream.height) : null,
      fps: type === 'video' ? fps(asString(stream.avg_frame_rate) ?? asString(stream.r_frame_rate)) : null,
      pixFmt: type === 'video' ? asString(stream.pix_fmt) : null,
      sampleRate: type === 'audio' ? asString(stream.sample_rate) : null,
      channels: type === 'audio' ? asInt(stream.channels) : null,
      bitRateKbps: bitRate === null ? null : Math.round(bitRate / 1000),
    }
  })

  const format = asRecord(probe.format)
  const duration = asNumber(format.duration)
  const totalBitRate = asInt(format.bit_rate)
  return {
    url: maskedUrl,
    streams,
    formatName: asString(format.format_name),
    durationSec: duration === null ? null : Math.round(duration * 100) / 100,
    totalBitRateKbps: totalBitRate === null ? null : Math.round(totalBitRate / 1000),
    durationMs,
  }
}

function validateUrl(raw: string): string {
  const url = raw.trim()
  if (url === '' || url.startsWith('-')) {
    throw new ToolboxError('invalid-parameter', 'url is required and must not start with a dash', { field: 'url' })
  }
  if (/[\u0000-\u001f]/.test(url)) {
    throw new ToolboxError('invalid-parameter', 'url must not contain control characters', { field: 'url' })
  }
  const scheme = url.includes('://') ? (url.split('://', 1)[0] ?? '').toLowerCase() : ''
  if (!ALLOWED_SCHEMES.has(scheme)) {
    throw new ToolboxError('invalid-parameter', `unsupported scheme: ${scheme} (rtsp/rtsps/http/https/file or a local path)`, {
      field: 'url',
    })
  }
  return url
}

function probeArgs(url: string, timeoutSec: number, transport: 'tcp' | 'udp'): string[] {
  const args = ['-v', 'error']
  if (/^rtsps?:\/\//i.test(url)) {
    args.push('-rtsp_transport', transport, '-timeout', String(timeoutSec * 1_000_000))
  }
  args.push('-show_format', '-show_streams', '-of', 'json', url)
  return args
}

export interface FfprobeModuleOptions {
  cliPath?: string
  runner?: ToolRunner
}

export interface FfprobeModule {
  commands: CommandDefinition[]
  cli: FfprobeCli
}

export function createFfprobeModule(options: FfprobeModuleOptions = {}): FfprobeModule {
  const cli = new FfprobeCli(options)

  const version = defineCommand({
    name: 'ffprobe_version',
    title: 'ffprobe version',
    description: 'Return the ffprobe version without connecting to any device.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['-version'], { timeoutMs: 10_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'ffprobe -version', 10)
      const line = firstRelevantLine(result.stdout)
      if (line === '') {
        throw new ToolboxError('protocol-error', 'ffprobe -version returned no version string', {
          details: { stderr: result.stderr.trim() },
        })
      }
      ctx.log(`ffprobe version: ${line}`)
      return { version: line, summary: line }
    },
  })

  const help = defineCommand({
    name: 'ffprobe_help',
    title: 'ffprobe help',
    description: 'Return the ffprobe -h text (truncated to the output limit) without connecting to any device.',
    input: z.object({}),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await cli.run(['-h'], { timeoutMs: 10_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'ffprobe -h', 10)
      const limited = limitText(result.stdout.trim(), MAX_OUTPUT_CHARS)
      ctx.log(`ffprobe help: ${limited.totalChars} chars`)
      return { text: limited.text, summary: `ffprobe help (${limited.totalChars} chars)` }
    },
  })

  const probe = defineCommand({
    name: 'ffprobe_probe_stream',
    title: 'Probe a stream or media file',
    description:
      'Read-only probe of an RTSP/HTTP stream or local media file. Returns each stream\'s codec, ' +
      'resolution, frame rate, bitrate and audio channels, plus container format and total bitrate. ' +
      'Useful to confirm a camera main/sub stream matches NVR or recording settings. ' +
      'URL passwords are masked in results and errors. It does not write to or control the device.',
    input: z.object(ProbeInput),
    output: SummaryOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => {
      const lines = output.streams.map(
        (stream) =>
          `#${stream.index ?? '?'} ${stream.type ?? '?'} ${stream.codec ?? '?'}` +
          (stream.width !== null && stream.height !== null ? ` ${stream.width}x${stream.height}` : '') +
          (stream.fps !== null ? ` @${stream.fps}fps` : '') +
          (stream.bitRateKbps !== null ? ` ${stream.bitRateKbps} kbps` : '') +
          (stream.sampleRate !== null ? ` ${stream.sampleRate} Hz` : '') +
          (stream.channels !== null ? ` ${stream.channels} ch` : ''),
      )
      return (
        `${output.url}\nformat: ${output.formatName ?? 'unknown'}` +
        (output.durationSec !== null ? `, ${output.durationSec}s` : '') +
        (output.totalBitRateKbps !== null ? `, ${output.totalBitRateKbps} kbps` : '') +
        `\n${lines.join('\n')}`
      )
    },
    async handler(input, ctx) {
      const url = validateUrl(input.url)
      const timeoutSec = input.timeoutSec ?? 10
      const transport = input.rtspTransport ?? 'tcp'
      ctx.log(`ffprobe ${maskUrl(url)} (${transport}, ${timeoutSec}s)`)
      const result = await cli.run(probeArgs(url, timeoutSec, transport), {
        timeoutMs: (timeoutSec + 5) * 1000,
        allowNonZeroExit: true,
      })
      if (result.code !== 0) {
        const detail = firstRelevantLine(maskSecrets(`${result.stderr}\n${result.stdout}`, url)) || `exit code ${result.code}`
        throw new ToolboxError('protocol-error', `ffprobe probe failed: ${detail}`, {
          hint: 'check the URL, credentials, RTSP path and network reachability',
          details: { exitCode: result.code, stderr: maskSecrets(result.stderr.trim(), url) },
        })
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(result.stdout)
      } catch {
        throw new ToolboxError('protocol-error', 'ffprobe returned invalid JSON', {
          details: { stdout: result.stdout.slice(0, 2000) },
        })
      }
      return summarize(asRecord(parsed), maskUrl(url), result.durationMs)
    },
  })

  const probeJson = defineCommand({
    name: 'ffprobe_probe_stream_json',
    title: 'Probe a stream (raw JSON)',
    description:
      'Same read-only probe as ffprobe_probe_stream, but returns the raw ffprobe JSON ' +
      '(-show_format -show_streams) for callers that need every field. URL passwords are masked.',
    input: z.object(ProbeInput),
    output: RawOutput,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => `${output.url}\n${JSON.stringify(output.probe, null, 2).slice(0, MAX_OUTPUT_CHARS)}`,
    async handler(input, ctx) {
      const url = validateUrl(input.url)
      const timeoutSec = input.timeoutSec ?? 10
      const transport = input.rtspTransport ?? 'tcp'
      ctx.log(`ffprobe json ${maskUrl(url)} (${transport}, ${timeoutSec}s)`)
      const result = await cli.run(probeArgs(url, timeoutSec, transport), {
        timeoutMs: (timeoutSec + 5) * 1000,
        allowNonZeroExit: true,
      })
      if (result.code !== 0) {
        const detail = firstRelevantLine(maskSecrets(`${result.stderr}\n${result.stdout}`, url)) || `exit code ${result.code}`
        throw new ToolboxError('protocol-error', `ffprobe probe failed: ${detail}`, {
          hint: 'check the URL, credentials, RTSP path and network reachability',
          details: { exitCode: result.code, stderr: maskSecrets(result.stderr.trim(), url) },
        })
      }
      let parsedValue: unknown
      try {
        parsedValue = JSON.parse(result.stdout)
      } catch {
        throw new ToolboxError('protocol-error', 'ffprobe returned invalid JSON', {
          details: { stdout: result.stdout.slice(0, 2000) },
        })
      }
      const probe = asRecord(parsedValue)
      const serialized = JSON.stringify(probe)
      if (serialized.length > MAX_OUTPUT_CHARS) {
        throw new ToolboxError(
          'protocol-error',
          `ffprobe JSON output is ${serialized.length} chars; limit is ${MAX_OUTPUT_CHARS}`,
          { hint: 'use ffprobe_probe_stream for the compact summary' },
        )
      }
      return { url: maskUrl(url), probe, durationMs: result.durationMs }
    },
  })

  return { commands: [version, help, probe, probeJson], cli }
}
