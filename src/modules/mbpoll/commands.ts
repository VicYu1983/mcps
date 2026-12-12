/**
 * mbpoll 模組：命令定義。
 *
 * 四個工具，全部唯讀，對齊 2026-12-12 的預覽版：
 *   mbpoll_version   回傳 CLI 版本，不連設備
 *   mbpoll_help      回傳 CLI -h，不連設備
 *   mbpoll_read_tcp  透過 Modbus TCP 單次讀取
 *   mbpoll_read_rtu  透過 Modbus RTU（RS-485）單次讀取
 *
 * 絕不傳 writevalues：這個模組沒有任何寫入或控制能力。要完整讀寫請用
 * Modbus 面板；這裡的價值是 mbpoll 對 RTU／序列埠的支援與 CLI 自檢。
 */
import { existsSync } from 'node:fs'
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { MbpollCli, type MbpollCliOptions, type MbpollRunResult } from './cli.js'

const DATA_TYPES = {
  coil: '0',
  discrete_input: '1',
  input_register: '3',
  holding_register: '4',
  input_register_int16: '3:int16',
  input_register_hex: '3:hex',
  input_register_int32: '3:int',
  input_register_float: '3:float',
  holding_register_int16: '4:int16',
  holding_register_hex: '4:hex',
  holding_register_int32: '4:int',
  holding_register_float: '4:float',
} as const

type DataType = keyof typeof DATA_TYPES
const DATA_TYPE_LIST = Object.keys(DATA_TYPES) as [DataType, ...DataType[]]
const DataTypeSchema = z.enum(DATA_TYPE_LIST)

const PARITIES = ['none', 'even', 'odd'] as const
const ParitySchema = z.enum([...PARITIES])

const HOST_RE = /^[A-Za-z0-9._-]+$/
const DEVICE_RE = /^(?:\/dev\/[A-Za-z0-9._/-]+|COM[1-9][0-9]{0,2})$/i

const VALUE_RE = /^\[(\d+)\]:\s*\t?\s*(.+?)\s*$/

interface Reading {
  reference: number
  value: string
}

function parseValues(stdout: string): Reading[] {
  const values: Reading[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = VALUE_RE.exec(line.trim())
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.push({ reference: Number(match[1]), value: match[2] })
    }
  }
  return values
}

function firstRelevantLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return lines.find((line) => /error|failed|refused|timeout|denied/i.test(line)) ?? lines[0] ?? ''
}

function timeoutError(action: string, seconds: number): ToolboxError {
  return new ToolboxError('timeout', `${action} did not finish within ${seconds} s`, {
    hint: 'check the device address, slave id, reference and RS-485 wiring',
  })
}

function failure(result: MbpollRunResult, action: string, timeoutSec: number): ToolboxError {
  if (result.timedOut) return timeoutError(action, timeoutSec + 5)
  const text = `${result.stderr}\n${result.stdout}`.trim()
  const detail = firstRelevantLine(text) || `exit code ${result.exitCode}`
  if (/connection failed|connection refused|no response|econnrefused|timed? ?out/i.test(text)) {
    return new ToolboxError('connect-failed', `${action} failed: ${detail}`, {
      details: { exitCode: result.exitCode, stderr: result.stderr.trim(), stdout: result.stdout.trim() },
    })
  }
  if (/permission denied|permission/i.test(text)) {
    return new ToolboxError('protocol-error', `${action} failed: ${detail}`, {
      hint: 'on Linux the user usually needs to be in the dialout group to open /dev/ttyUSB*',
      details: { exitCode: result.exitCode, stderr: result.stderr.trim() },
    })
  }
  return new ToolboxError('protocol-error', `${action} failed: ${detail}`, {
    details: { exitCode: result.exitCode, stderr: result.stderr.trim(), stdout: result.stdout.trim() },
  })
}

interface CommonRead {
  slave?: number | undefined
  reference?: number | undefined
  count?: number | undefined
  dataType?: DataType | undefined
  zeroBased?: boolean | undefined
  timeoutSec?: number | undefined
}

function commonArgs(input: CommonRead): string[] {
  const args = [
    '-a',
    String(input.slave ?? 1),
    '-r',
    String(input.reference ?? 1),
    '-c',
    String(input.count ?? 1),
    '-t',
    DATA_TYPES[input.dataType ?? 'holding_register'],
    '-1',
    '-o',
    (input.timeoutSec ?? 3).toFixed(2),
  ]
  if (input.zeroBased === true) args.push('-0')
  return args
}

function validateHost(host: string): string {
  const value = host.trim()
  if (value === '' || !HOST_RE.test(value)) {
    throw new ToolboxError('invalid-parameter', 'host must be an IP address or host name (no scheme, spaces or slashes)', {
      field: 'host',
    })
  }
  return value
}

function validateDevice(device: string): string {
  const value = device.trim()
  if (!DEVICE_RE.test(value)) {
    throw new ToolboxError('invalid-parameter', 'device must be /dev/ttyUSB0 or a COM port such as COM3', {
      field: 'device',
    })
  }
  if (value.startsWith('/') && !existsSync(value)) {
    throw new ToolboxError('not-found', `serial device not found: ${value}`, {
      field: 'device',
      hint: 'check the USB-RS485 adapter and its device node',
    })
  }
  return value
}

const ReadingSchema = z.object({
  reference: z.number().int(),
  value: z.string(),
})

const CommonInput = {
  slave: z.number().int().min(0).max(255).optional().describe('Modbus unit / slave id 0-255 (default 1)'),
  reference: z.number().int().min(0).max(65536).optional().describe('Start reference (1-based by default; default 1)'),
  count: z.number().int().min(1).max(125).optional().describe('How many values to read, 1-125 (default 1)'),
  dataType: DataTypeSchema.optional().describe(
    'coil, discrete_input, input_register or holding_register, optionally with an int16/hex/int32/float format (default holding_register)',
  ),
  zeroBased: z.boolean().optional().describe('true when reference is a 0-based PDU address (mbpoll -0)'),
  timeoutSec: z.number().int().min(1).max(10).optional().describe('Per-call timeout in seconds (default 3, max 10)'),
}

const ReadOutput = {
  ok: z.boolean(),
  transport: z.enum(['tcp', 'rtu']),
  target: z.string().describe('host:port for TCP, or the serial device for RTU'),
  dataType: DataTypeSchema,
  requested: z.number().int().describe('How many values were asked for'),
  values: z.array(ReadingSchema).describe('Values parsed from mbpoll stdout'),
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().int(),
  summary: z.string(),
}

function renderRead(output: z.output<z.ZodObject<typeof ReadOutput>>): string {
  const lines = output.values.map((reading) => `[${reading.reference}]\t${reading.value}`)
  const body = lines.length === 0 ? 'no values parsed from the CLI output' : lines.join('\n')
  return `${output.summary}\n\n${body}`
}

export interface MbpollModuleOptions extends MbpollCliOptions {}

export interface MbpollModule {
  commands: CommandDefinition[]
  cli: MbpollCli
}

export function createMbpollModule(options: MbpollModuleOptions = {}): MbpollModule {
  const cli = new MbpollCli(options)

  const version = defineCommand({
    name: 'mbpoll_version',
    title: 'mbpoll version',
    description:
      'Return the mbpoll CLI version (mbpoll -V) without connecting to any device. ' +
      'Use it as the safest first check that the CLI is installed and runnable.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['-V'], 10, ctx.signal)
      if (result.timedOut) throw timeoutError('mbpoll -V', 10)
      if (result.exitCode !== 0) throw failure(result, 'mbpoll -V', 10)
      const value = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/)[0] ?? ''
      if (value === '') {
        throw new ToolboxError('protocol-error', 'mbpoll -V returned no version string')
      }
      return { version: value, summary: `mbpoll ${value}` }
    },
  })

  const help = defineCommand({
    name: 'mbpoll_help',
    title: 'mbpoll help',
    description:
      'Return the mbpoll -h usage text without connecting to any device. ' +
      'Useful to confirm the installed CLI supports the flags this module relies on.',
    input: z.object({}),
    output: z.object({ help: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.help,
    async handler(_input, ctx) {
      const result = await cli.run(['-h'], 10, ctx.signal)
      if (result.timedOut) throw timeoutError('mbpoll -h', 10)
      if (result.exitCode !== 0) throw failure(result, 'mbpoll -h', 10)
      const text = result.stdout.trim() || result.stderr.trim()
      if (text === '') throw new ToolboxError('protocol-error', 'mbpoll -h returned no usage text')
      return { help: text, summary: `mbpoll help (${text.split(/\r?\n/).length} lines)` }
    },
  })

  const readTcp = defineCommand({
    name: 'mbpoll_read_tcp',
    title: 'Read Modbus TCP values with mbpoll',
    description:
      'Read coils, discrete inputs, input registers or holding registers once over Modbus TCP (mbpoll -m tcp -1). ' +
      'This tool never passes write values: it cannot write a register or control a device. ' +
      'Defaults: port 502, slave 1, reference 1, count 1, holding_register. ' +
      'display formats: append _int16/_hex/_int32/_float for registers. ' +
      'Use the Modbus panel when you also need writes, scaling or polling.',
    input: z.object({
      host: z.string().min(1).max(255).describe('Modbus TCP host or IP, for example 192.168.1.50'),
      port: z.number().int().min(1).max(65535).optional().describe('TCP port (default 502)'),
      ...CommonInput,
    }),
    output: z.object(ReadOutput),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: renderRead,
    async handler(input, ctx) {
      const host = validateHost(input.host)
      const port = input.port ?? 502
      const dataType = input.dataType ?? 'holding_register'
      const timeoutSec = input.timeoutSec ?? 3
      const args = ['-m', 'tcp', '-p', String(port), ...commonArgs(input), host]
      const result = await cli.run(args, timeoutSec + 5, ctx.signal)
      if (result.timedOut) throw timeoutError(`mbpoll read ${host}:${port}`, timeoutSec + 5)
      if (result.exitCode !== 0) throw failure(result, `mbpoll read ${host}:${port}`, timeoutSec)
      const values = parseValues(result.stdout)
      const requested = input.count ?? 1
      return {
        ok: true,
        transport: 'tcp' as const,
        target: `${host}:${port}`,
        dataType,
        requested,
        values,
        exitCode: result.exitCode,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        durationMs: result.durationMs,
        summary: `read ${values.length}/${requested} ${dataType} value(s) from ${host}:${port} (unit ${input.slave ?? 1}) in ${result.durationMs} ms`,
      }
    },
  })

  const readRtu = defineCommand({
    name: 'mbpoll_read_rtu',
    title: 'Read Modbus RTU values with mbpoll',
    description:
      'Read coils, discrete inputs, input registers or holding registers once over Modbus RTU / RS-485 (mbpoll -m rtu -1). ' +
      'This tool never passes write values: it cannot write a register or control a device. ' +
      'The serial device must exist on this machine and the user must have permission to open it. ' +
      'Defaults: 19200 baud, 8 data bits, parity even, 1 stop bit, slave 1, reference 1, count 1, holding_register. ' +
      'Baud rate, parity, slave id and reference must all match the device manual.',
    input: z.object({
      device: z.string().min(1).max(255).describe('Serial device, for example /dev/ttyUSB0 or COM3'),
      baudrate: z.number().int().min(1200).max(921600).optional().describe('Baud rate (default 19200)'),
      parity: ParitySchema.optional().describe('Parity none, even or odd (default even)'),
      databits: z.union([z.literal(7), z.literal(8)]).optional().describe('Data bits 7 or 8 (default 8)'),
      stopbits: z.union([z.literal(1), z.literal(2)]).optional().describe('Stop bits 1 or 2 (default 1)'),
      ...CommonInput,
    }),
    output: z.object(ReadOutput),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: renderRead,
    async handler(input, ctx) {
      const device = validateDevice(input.device)
      const dataType = input.dataType ?? 'holding_register'
      const timeoutSec = input.timeoutSec ?? 3
      const args = [
        '-m',
        'rtu',
        '-b',
        String(input.baudrate ?? 19200),
        '-d',
        String(input.databits ?? 8),
        '-s',
        String(input.stopbits ?? 1),
        '-P',
        input.parity ?? 'even',
        ...commonArgs(input),
        device,
      ]
      const result = await cli.run(args, timeoutSec + 5, ctx.signal)
      if (result.timedOut) throw timeoutError(`mbpoll read ${device}`, timeoutSec + 5)
      if (result.exitCode !== 0) throw failure(result, `mbpoll read ${device}`, timeoutSec)
      const values = parseValues(result.stdout)
      const requested = input.count ?? 1
      return {
        ok: true,
        transport: 'rtu' as const,
        target: device,
        dataType,
        requested,
        values,
        exitCode: result.exitCode,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        durationMs: result.durationMs,
        summary: `read ${values.length}/${requested} ${dataType} value(s) from ${device} at ${input.baudrate ?? 19200} baud (unit ${input.slave ?? 1}) in ${result.durationMs} ms`,
      }
    },
  })

  return { commands: [version, help, readTcp, readRtu], cli }
}
