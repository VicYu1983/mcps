/**
 * iperf3 模組：命令定義。
 *
 * 四個工具，與 2026-12-14 的 Python server 同名同語意：
 *   iperf3_version        CLI 版本，不連線
 *   iperf3_help           CLI 說明，不連線
 *   iperf3_client_test    對已跑 iperf3 -s 的主機做限時量測
 *   iperf3_loopback_test  本機 one-off server + client 自我測試
 *
 * 量測不是寫入指令，但會佔用頻寬；只對有權測試的設備與網段使用。
 */
import { z } from 'zod'
import type { RunToolResult } from '../../core/cli.js'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { cliFailure, firstRelevantLine, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { IperfCli, type IperfServerStarter } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const HOST_RE = /^[A-Za-z0-9._:\-\[\]]{1,255}$/

const RateSchema = z.object({
  mbps: z.number(),
  bytes: z.number().optional(),
  seconds: z.number().optional(),
  retransmits: z.number().optional(),
})

const UdpSchema = z.object({
  mbps: z.number(),
  jitterMs: z.number().nullable().optional(),
  lostPercent: z.number().nullable().optional(),
  lostPackets: z.number().nullable().optional(),
  packets: z.number().nullable().optional(),
})

const SummarySchema = z.object({
  sent: RateSchema.optional(),
  received: RateSchema.optional(),
  udp: UdpSchema.optional(),
})

const ClientOutput = z.object({
  host: z.string(),
  port: z.number().int(),
  protocol: z.enum(['tcp', 'udp']),
  durationSec: z.number().int(),
  summary: SummarySchema,
  durationMs: z.number().int(),
})

const LoopbackOutput = z.object({
  host: z.string(),
  port: z.number().int(),
  durationSec: z.number().int(),
  summary: SummarySchema,
  durationMs: z.number().int(),
})

const ProtocolSchema = z.enum(['tcp', 'udp'])

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function rate(value: unknown): z.output<typeof RateSchema> | undefined {
  const record = asRecord(value)
  const bits = asNumber(record.bits_per_second)
  if (bits === undefined) return undefined
  const item: z.output<typeof RateSchema> = { mbps: round(bits / 1e6) }
  const bytes = asNumber(record.bytes)
  const seconds = asNumber(record.seconds)
  const retransmits = asNumber(record.retransmits)
  if (bytes !== undefined) item.bytes = bytes
  if (seconds !== undefined) item.seconds = round(seconds)
  if (retransmits !== undefined) item.retransmits = retransmits
  return item
}

function summarize(data: Record<string, unknown>): z.output<typeof SummarySchema> | null {
  const end = asRecord(data.end)
  const summary: z.output<typeof SummarySchema> = {}
  const sent = rate(end.sum_sent)
  const received = rate(end.sum_received)
  if (sent) summary.sent = sent
  if (received) summary.received = received

  const udp = asRecord(end.sum)
  const udpBits = asNumber(udp.bits_per_second)
  if (udpBits !== undefined && asNumber(udp.jitter_ms) !== undefined) {
    const item: z.output<typeof UdpSchema> = { mbps: round(udpBits / 1e6) }
    const jitter = asNumber(udp.jitter_ms)
    const lostPercent = asNumber(udp.lost_percent)
    const lostPackets = asNumber(udp.lost_packets)
    const packets = asNumber(udp.packets)
    if (jitter !== undefined) item.jitterMs = jitter
    if (lostPercent !== undefined) item.lostPercent = lostPercent
    if (lostPackets !== undefined) item.lostPackets = lostPackets
    if (packets !== undefined) item.packets = packets
    summary.udp = item
  }

  return summary.sent || summary.received || summary.udp ? summary : null
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function clientArgs(
  host: string,
  port: number,
  durationSec: number,
  protocol: 'tcp' | 'udp',
  reverse: boolean,
  parallel: number,
  bitrateMbps: number | undefined,
): string[] {
  const args = ['-c', host, '-p', String(port), '-t', String(durationSec), '-J', '--connect-timeout', '5000']
  if (protocol === 'udp') args.push('-u')
  if (reverse) args.push('-R')
  if (parallel > 1) args.push('-P', String(parallel))
  if (bitrateMbps !== undefined) args.push('-b', `${bitrateMbps}M`)
  return args
}

function renderSummary(summary: z.output<typeof SummarySchema>): string {
  const lines: string[] = []
  if (summary.sent) {
    lines.push(
      `sent: ${summary.sent.mbps} Mbps` +
        (summary.sent.retransmits !== undefined ? ` (retransmits ${summary.sent.retransmits})` : ''),
    )
  }
  if (summary.received) lines.push(`received: ${summary.received.mbps} Mbps`)
  if (summary.udp) {
    lines.push(
      `udp: ${summary.udp.mbps} Mbps` +
        (summary.udp.jitterMs !== undefined ? `, jitter ${summary.udp.jitterMs} ms` : '') +
        (summary.udp.lostPercent !== undefined ? `, lost ${summary.udp.lostPercent}%` : ''),
    )
  }
  return lines.join('\n')
}

function parseSummaryOrThrow(stdout: string, action: string, timeoutSec: number, resultCode: number | null): z.output<typeof SummarySchema> {
  const data = parseJson(stdout)
  if (data === null) {
    throw new ToolboxError('protocol-error', `${action} returned no JSON summary`, {
      details: { exitCode: resultCode, stdout: stdout.slice(0, 2000) },
    })
  }
  if (typeof data.error === 'string' && data.error.trim() !== '') {
    throw new ToolboxError('connect-failed', `${action} failed: ${data.error}`, {
      hint: 'start iperf3 -s on the target and allow the control port through the firewall',
    })
  }
  const summary = summarize(data)
  if (summary === null) {
    throw new ToolboxError('protocol-error', `${action} returned JSON without throughput data`, {
      details: { exitCode: resultCode, stdout: stdout.slice(0, 2000) },
    })
  }
  return summary
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface IperfModuleOptions {
  cliPath?: string
  runner?: ToolRunner
  serverStarter?: IperfServerStarter
}

export interface IperfModule {
  commands: CommandDefinition[]
  cli: IperfCli
}

export function createIperfModule(options: IperfModuleOptions = {}): IperfModule {
  const cli = new IperfCli(options)

  const version = defineCommand({
    name: 'iperf3_version',
    title: 'iperf3 version',
    description:
      'Return the iperf3 version (iperf3 --version) without connecting to any device. ' +
      'Use it as the safest first check that the CLI is installed and runnable.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['--version'], { timeoutMs: 10_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'iperf3 --version', 10)
      const line = firstRelevantLine(result.stdout)
      if (line === '') {
        throw new ToolboxError('protocol-error', 'iperf3 --version returned no version string', {
          details: { stderr: result.stderr.trim() },
        })
      }
      ctx.log(`iperf3 version: ${line}`)
      return { version: line, summary: line }
    },
  })

  const help = defineCommand({
    name: 'iperf3_help',
    title: 'iperf3 help',
    description: 'Return the iperf3 --help text without connecting to any device.',
    input: z.object({}),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await cli.run(['--help'], { timeoutMs: 10_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'iperf3 --help', 10)
      const limited = limitText(result.stdout.trim(), MAX_OUTPUT_CHARS)
      ctx.log(`iperf3 help: ${limited.totalChars} chars`)
      return { text: limited.text, summary: `iperf3 help (${limited.totalChars} chars)` }
    },
  })

  const clientTest = defineCommand({
    name: 'iperf3_client_test',
    title: 'iperf3 bandwidth test',
    description:
      'Run a timed TCP or UDP bandwidth test against a host that already runs "iperf3 -s". ' +
      'Returns sent/received Mbps and retransmits, or UDP jitter and loss. ' +
      'This generates real network traffic; only test devices and networks you are authorized to test. ' +
      'The target must be reachable and its control port open (default 5201).',
    input: z.object({
      host: z.string().min(1).max(255).describe('Target IP or hostname; it must already run iperf3 -s'),
      port: z.number().int().min(1).max(65535).optional().describe('Server port (default 5201)'),
      durationSec: z.number().int().min(1).max(30).optional().describe('Test duration in seconds (default 5, max 30)'),
      protocol: ProtocolSchema.optional().describe('tcp (default) or udp for jitter/loss'),
      reverse: z.boolean().optional().describe('true sends from the server to the client (-R)'),
      parallel: z.number().int().min(1).max(8).optional().describe('Parallel streams 1-8 (default 1)'),
      bitrateMbps: z.number().positive().max(100_000).optional().describe('Target bitrate in Mbps (recommended for UDP)'),
    }),
    output: ClientOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    render: (output) =>
      `iperf3 ${output.host}:${output.port} ${output.protocol} ${output.durationSec}s\n` +
      renderSummary(output.summary),
    async handler(input, ctx) {
      const host = input.host.trim()
      if (!HOST_RE.test(host) || host.startsWith('-')) {
        throw new ToolboxError('invalid-parameter', 'host must be an IP address or hostname', { field: 'host' })
      }
      const port = input.port ?? 5201
      const durationSec = input.durationSec ?? 5
      const protocol = input.protocol ?? 'tcp'
      const reverse = input.reverse ?? false
      const parallel = input.parallel ?? 1
      const bitrateMbps = input.bitrateMbps
      const timeoutSec = durationSec + 15
      const args = clientArgs(host, port, durationSec, protocol, reverse, parallel, bitrateMbps)
      ctx.log(`iperf3 ${args.join(' ')}`)
      const result = await cli.run(args, { timeoutMs: timeoutSec * 1000, allowNonZeroExit: true })
      const summary = parseSummaryOrThrow(result.stdout, 'iperf3 client test', timeoutSec, result.code)
      return { host, port, protocol, durationSec, summary, durationMs: result.durationMs }
    },
  })

  const loopbackTest = defineCommand({
    name: 'iperf3_loopback_test',
    title: 'iperf3 loopback self-test',
    description:
      'Start a one-off iperf3 server on 127.0.0.1 and run a short client test against it. ' +
      'Verifies that the CLI and the local network stack work without touching external devices. ' +
      'The temporary server binds to loopback only and exits after the test.',
    input: z.object({
      port: z.number().int().min(1024).max(65535).optional().describe('Local test port (default 15201)'),
      durationSec: z.number().int().min(1).max(10).optional().describe('Test duration in seconds (default 2, max 10)'),
    }),
    output: LoopbackOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    render: (output) =>
      `iperf3 loopback 127.0.0.1:${output.port} ${output.durationSec}s\n` + renderSummary(output.summary),
    async handler(input, ctx) {
      const port = input.port ?? 15201
      const durationSec = input.durationSec ?? 2
      const timeoutSec = durationSec + 15
      ctx.log(`iperf3 loopback on port ${port}`)
      const server = cli.startServer(port)
      let result: RunToolResult
      try {
        await sleep(700)
        result = await cli.run(clientArgs('127.0.0.1', port, durationSec, 'tcp', false, 1, undefined), {
          timeoutMs: timeoutSec * 1000,
          allowNonZeroExit: true,
        })
      } finally {
        await server.wait(5_000)
        server.kill()
      }
      const summary = parseSummaryOrThrow(result.stdout, 'iperf3 loopback test', timeoutSec, result.code)
      return { host: '127.0.0.1', port, durationSec, summary, durationMs: result.durationMs }
    },
  })

  return { commands: [version, help, clientTest, loopbackTest], cli }
}
