/**
 * bacnet 模組：命令定義。
 *
 * 五個工具，全部唯讀／探索，工具名與 2026-12-13 的 Python server 一致：
 *   bacnet_version        CLI 版本，不連線
 *   bacnet_help           CLI --help，不連線
 *   bacnet_whois          Who-Is 探索（bacwi）
 *   bacnet_read_property  ReadProperty 單一屬性（bacrp）
 *   bacnet_epics          EPICS 清單（bacepics）
 *
 * 刻意不包裝 bacwp（WriteProperty）：這個模組沒有任何寫入或控制能力。
 */
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { BACNET_TOOLS, BacnetCli, type BacnetCliOptions, type BacnetRunResult, type BacnetTool } from './cli.js'

const INSTANCE_MIN = 0
const INSTANCE_MAX = 4_194_303
const MAX_EPICS_CHARS = 30_000

const MAC_RE = /^(?:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d{1,5})?|[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){1,5}|[0-9A-Fa-f]{1,2})$/
const NAME_RE = /^[a-z][a-z0-9-]*$/
const IFACE_RE = /^[A-Za-z0-9._-]{1,32}$/

const ToolSchema = z.enum(BACNET_TOOLS)
const NameOrIntSchema = z.union([z.string().min(1).max(64), z.number().int()])

const CommonInput = {
  mac: z
    .string()
    .max(64)
    .optional()
    .describe('Target MAC: IP[:port] (192.168.1.42:47808), Ethernet MAC (00:21:70:7e:32:bb) or MS/TP hex (05)'),
  dnet: z.number().int().min(0).max(65535).optional().describe('BACnet network number, 0-65535 (needed through routers)'),
  interface: z
    .string()
    .max(32)
    .optional()
    .describe('Local network interface name (BACNET_IFACE), for example eth0 or enp3s0'),
  localPort: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional()
    .describe('Local BACnet/IP UDP port (BACNET_IP_PORT); default 47808, change it to avoid a local clash'),
  timeoutSec: z.number().int().min(1).max(30).optional().describe('Overall timeout in seconds (default 10, max 30)'),
}

interface NormalizedCommon {
  mac?: string
  dnet?: number
  interface?: string
  localPort?: number
  timeoutSec: number
}

function validateCommon(input: {
  mac?: string | undefined
  dnet?: number | undefined
  interface?: string | undefined
  localPort?: number | undefined
  timeoutSec?: number | undefined
}): NormalizedCommon {
  const result: NormalizedCommon = { timeoutSec: input.timeoutSec ?? 10 }
  if (input.mac !== undefined) {
    const mac = input.mac.trim()
    if (!MAC_RE.test(mac)) {
      throw new ToolboxError('invalid-parameter', 'mac must be IP[:port], an Ethernet MAC, or 1-2 hex digits', {
        field: 'mac',
      })
    }
    result.mac = mac
  }
  if (input.dnet !== undefined) result.dnet = input.dnet
  if (input.interface !== undefined) {
    const iface = input.interface.trim()
    if (!IFACE_RE.test(iface)) {
      throw new ToolboxError('invalid-parameter', 'interface must be a local interface name such as eth0', {
        field: 'interface',
      })
    }
    result.interface = iface
  }
  if (input.localPort !== undefined) result.localPort = input.localPort
  return result
}

/** 物件型別／屬性能用小寫連字號名稱或 0-4194303 的整數編號。 */
function nameOrInt(value: string | number, field: string): string {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > INSTANCE_MAX) {
      throw new ToolboxError('invalid-parameter', `${field} number must be 0-${INSTANCE_MAX}`, { field })
    }
    return String(value)
  }
  const text = value.trim().toLowerCase()
  if (/^\d+$/.test(text)) return nameOrInt(Number(text), field)
  if (!NAME_RE.test(text)) {
    throw new ToolboxError('invalid-parameter', `${field} must be a lowercase hyphenated name or an integer`, {
      field,
    })
  }
  return text
}

function firstRelevantLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return lines.find((line) => /error|failed|refused|timeout|denied|not permitted/i.test(line)) ?? lines[0] ?? ''
}

function timeoutError(action: string, seconds: number): ToolboxError {
  return new ToolboxError('timeout', `${action} did not finish within ${seconds} s`, {
    hint: 'check the interface, target mac, device instance and firewall; bacrp retries until this timeout',
  })
}

function failure(result: BacnetRunResult, action: string, timeoutSec: number): ToolboxError {
  if (result.timedOut) return timeoutError(action, timeoutSec)
  const text = `${result.stderr}\n${result.stdout}`.trim()
  const detail = firstRelevantLine(text) || `exit code ${result.exitCode}`
  if (/permission denied|operation not permitted|not permitted/i.test(text)) {
    return new ToolboxError('protocol-error', `${action} failed: ${detail}`, {
      hint: 'BACnet/IP needs UDP send permission; check the interface name, firewall and sandbox restrictions',
      details: { exitCode: result.exitCode, stderr: result.stderr.trim() },
    })
  }
  return new ToolboxError('protocol-error', `${action} failed: ${detail}`, {
    details: { exitCode: result.exitCode, stderr: result.stderr.trim(), stdout: result.stdout.trim() },
  })
}

function limitText(text: string, limit: number): { text: string; truncated: boolean; totalChars: number } {
  if (text.length <= limit) return { text, truncated: false, totalChars: text.length }
  return { text: text.slice(0, limit), truncated: true, totalChars: text.length }
}

const CommonOutput = {
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().int(),
  summary: z.string(),
}

function renderCli(output: { summary: string; stdout: string; stderr: string }, body?: string): string {
  const text = (body ?? output.stdout).trim()
  const error = output.stderr.trim()
  return [output.summary, text === '' ? null : text, error === '' ? null : `stderr:\n${error}`]
    .filter((line) => line !== null)
    .join('\n')
}

export interface BacnetModuleOptions extends BacnetCliOptions {}

export interface BacnetModule {
  commands: CommandDefinition[]
  cli: BacnetCli
}

export function createBacnetModule(options: BacnetModuleOptions = {}): BacnetModule {
  const cli = new BacnetCli(options)

  const version = defineCommand({
    name: 'bacnet_version',
    title: 'BACnet CLI version',
    description:
      'Return the version of bacwi, bacrp or bacepics (--version) without connecting to any BACnet device. ' +
      'Use it as the safest first check that the CLI binaries are installed and runnable.',
    input: z.object({
      tool: ToolSchema.optional().describe('CLI to query: bacwi (default), bacrp or bacepics'),
    }),
    output: z.object({ tool: ToolSchema, version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(input, ctx) {
      const tool = input.tool ?? 'bacwi'
      const result = await cli.run(tool, ['--version'], { timeoutSec: 10, signal: ctx.signal })
      if (result.timedOut) throw timeoutError(`${tool} --version`, 10)
      if (result.exitCode !== 0) throw failure(result, `${tool} --version`, 10)
      const value = (result.stdout.trim() || result.stderr.trim()).split(/\r?\n/)[0] ?? ''
      if (value === '') throw new ToolboxError('protocol-error', `${tool} --version returned no version string`)
      return { tool, version: value, summary: value }
    },
  })

  const help = defineCommand({
    name: 'bacnet_help',
    title: 'BACnet CLI help',
    description:
      'Return the --help text of bacwi, bacrp or bacepics without connecting to any BACnet device. ' +
      'Useful to confirm the installed binaries support the flags this module relies on.',
    input: z.object({
      tool: ToolSchema.optional().describe('CLI to query: bacwi (default), bacrp or bacepics'),
    }),
    output: z.object({ tool: ToolSchema, help: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.help,
    async handler(input, ctx) {
      const tool = input.tool ?? 'bacwi'
      const result = await cli.run(tool, ['--help'], { timeoutSec: 10, signal: ctx.signal })
      if (result.timedOut) throw timeoutError(`${tool} --help`, 10)
      if (result.exitCode !== 0) throw failure(result, `${tool} --help`, 10)
      const text = result.stdout.trim() || result.stderr.trim()
      if (text === '') throw new ToolboxError('protocol-error', `${tool} --help returned no usage text`)
      return { tool, help: text, summary: `${tool} help (${text.split(/\r?\n/).length} lines)` }
    },
  })

  const whois = defineCommand({
    name: 'bacnet_whois',
    title: 'Discover BACnet devices (Who-Is)',
    description:
      'Send a BACnet Who-Is discovery (bacwi) and list devices that answer I-Am. ' +
      'Optionally limit the device instance range or use a directed Who-Is with mac. ' +
      'This is exploration only; it never writes to or controls a device. ' +
      'Broadcast Who-Is is the default, so confirm the network is safe to probe before running it.',
    input: z.object({
      deviceInstanceMin: z
        .number()
        .int()
        .min(INSTANCE_MIN)
        .max(INSTANCE_MAX)
        .optional()
        .describe('Lowest device instance to ask for (omit for all devices)'),
      deviceInstanceMax: z
        .number()
        .int()
        .min(INSTANCE_MIN)
        .max(INSTANCE_MAX)
        .optional()
        .describe('Highest device instance; requires deviceInstanceMin'),
      waitTimeoutMs: z
        .number()
        .int()
        .min(100)
        .max(20_000)
        .optional()
        .describe('How long bacwi waits for I-Am replies in milliseconds (default 3000)'),
      ...CommonInput,
    }),
    output: z.object({
      totalDevices: z.number().int().nullable(),
      ...CommonOutput,
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => renderCli(output),
    async handler(input, ctx) {
      const common = validateCommon(input)
      if (input.deviceInstanceMax !== undefined && input.deviceInstanceMin === undefined) {
        throw new ToolboxError('invalid-parameter', 'deviceInstanceMax requires deviceInstanceMin', {
          field: 'deviceInstanceMin',
        })
      }
      if (
        input.deviceInstanceMin !== undefined &&
        input.deviceInstanceMax !== undefined &&
        input.deviceInstanceMax < input.deviceInstanceMin
      ) {
        throw new ToolboxError('invalid-parameter', 'deviceInstanceMax must not be smaller than deviceInstanceMin', {
          field: 'deviceInstanceMax',
        })
      }
      const args: string[] = []
      if (input.deviceInstanceMin !== undefined) args.push(String(input.deviceInstanceMin))
      if (input.deviceInstanceMax !== undefined) args.push(String(input.deviceInstanceMax))
      if (common.mac) args.push('--mac', common.mac)
      if (common.dnet !== undefined) args.push('--dnet', String(common.dnet))
      args.push('--timeout', String(input.waitTimeoutMs ?? 3000))

      const target = common.mac ? `directed Who-Is ${common.mac}` : 'broadcast Who-Is'
      const result = await cli.run('bacwi', args, {
        timeoutSec: common.timeoutSec,
        signal: ctx.signal,
        ...(common.interface ? { networkInterface: common.interface } : {}),
        ...(common.localPort ? { localPort: common.localPort } : {}),
      })
      if (result.timedOut) throw timeoutError(`bacwi (${target})`, common.timeoutSec)
      if (result.exitCode !== 0) throw failure(result, `bacwi (${target})`, common.timeoutSec)
      const match = /Total Devices:\s*(\d+)/.exec(result.stdout)
      const totalDevices = match?.[1] !== undefined ? Number(match[1]) : null
      const summary =
        totalDevices === null
          ? `bacwi (${target}) finished without a device count in ${result.durationMs} ms`
          : `bacwi (${target}) found ${totalDevices} device(s) in ${result.durationMs} ms`
      return {
        totalDevices,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        summary,
      }
    },
  })

  const readProperty = defineCommand({
    name: 'bacnet_read_property',
    title: 'Read a BACnet property (ReadProperty)',
    description:
      'Read one property of one BACnet object with bacrp (ReadProperty), for example analog-input 0 present-value ' +
      'or device object-name. objectType and property accept lowercase hyphenated names or numeric codes. ' +
      'Read-only: this tool cannot write a property or control a device. ' +
      'When mac is omitted, bacrp binds the device with Who-Is first.',
    input: z.object({
      deviceInstance: z.number().int().min(INSTANCE_MIN).max(INSTANCE_MAX).describe('Target device instance'),
      objectType: NameOrIntSchema.describe('Object type name (analog-input) or code (0, 1, 3, 8)'),
      objectInstance: z.number().int().min(INSTANCE_MIN).max(INSTANCE_MAX).describe('Object instance'),
      property: NameOrIntSchema.describe('Property name (present-value) or code (85, 77, 117)'),
      index: z.number().int().min(INSTANCE_MIN).max(INSTANCE_MAX).optional().describe('Array index (optional)'),
      ...CommonInput,
    }),
    output: z.object({
      deviceInstance: z.number().int(),
      objectType: z.string(),
      objectInstance: z.number().int(),
      property: z.string(),
      index: z.number().int().nullable(),
      ...CommonOutput,
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => renderCli(output),
    async handler(input, ctx) {
      const common = validateCommon(input)
      const objectType = nameOrInt(input.objectType, 'objectType')
      const property = nameOrInt(input.property, 'property')
      const args = [
        String(input.deviceInstance),
        objectType,
        String(input.objectInstance),
        property,
        ...(input.index !== undefined ? [String(input.index)] : []),
      ]
      // Windows 的 1.8.0 建置在直連 IP 時必須帶 --dnet 0（0 代表本地連線），
      // 否則 bacrp 會等到 TSM timeout；使用者指定的 dnet 仍然優先。
      if (common.mac) {
        args.push('--mac', common.mac, '--dnet', String(common.dnet ?? 0))
      } else if (common.dnet !== undefined) {
        args.push('--dnet', String(common.dnet))
      }

      const target = `${objectType} ${input.objectInstance} ${property} on device ${input.deviceInstance}`
      const result = await cli.run('bacrp', args, {
        timeoutSec: common.timeoutSec,
        signal: ctx.signal,
        ...(common.interface ? { networkInterface: common.interface } : {}),
        ...(common.localPort ? { localPort: common.localPort } : {}),
      })
      if (result.timedOut) throw timeoutError(`bacrp (${target})`, common.timeoutSec)
      if (result.exitCode !== 0) throw failure(result, `bacrp (${target})`, common.timeoutSec)
      return {
        deviceInstance: input.deviceInstance,
        objectType,
        objectInstance: input.objectInstance,
        property,
        index: input.index ?? null,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        summary: `read ${target} in ${result.durationMs} ms`,
      }
    },
  })

  const epics = defineCommand({
    name: 'bacnet_epics',
    title: 'Read a BACnet EPICS list',
    description:
      'Generate an EPICS object/property list for a BACnet device with bacepics (read-only). ' +
      'deviceOnly=true lists only the Device object (faster); false walks every object and can take longer. ' +
      'Output is capped at 30000 characters and marks truncated when it exceeds that. ' +
      'This tool cannot write to or control a device.',
    input: z.object({
      deviceInstance: z.number().int().min(INSTANCE_MIN).max(INSTANCE_MAX).describe('Target device instance'),
      deviceOnly: z.boolean().optional().describe('Only list Device object properties (default true)'),
      showValues: z.boolean().optional().describe('Show real values instead of "?" (default true)'),
      ...CommonInput,
    }),
    output: z.object({
      deviceInstance: z.number().int(),
      deviceOnly: z.boolean(),
      showValues: z.boolean(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      ...CommonOutput,
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => renderCli(output),
    async handler(input, ctx) {
      const common = validateCommon(input)
      const deviceOnly = input.deviceOnly ?? true
      const showValues = input.showValues ?? true
      const args: string[] = []
      if (showValues) args.push('-v')
      if (deviceOnly) args.push('-d')
      // 本機埠走 BACNET_IP_PORT 環境變數；bacepics 的 -p 會讓後續要求對不上而卡到內建 APDU timeout。
      if (common.mac) {
        args.push('-t', common.mac)
        args.push('-n', String(common.dnet ?? 0))
      } else if (common.dnet !== undefined) {
        throw new ToolboxError('invalid-parameter', 'bacepics needs mac (-t) when dnet (-n) is given', {
          field: 'mac',
        })
      }
      args.push(String(input.deviceInstance))

      const target = `device ${input.deviceInstance}`
      const result = await cli.run('bacepics', args, {
        timeoutSec: common.timeoutSec,
        signal: ctx.signal,
        ...(common.interface ? { networkInterface: common.interface } : {}),
        ...(common.localPort ? { localPort: common.localPort } : {}),
      })
      if (result.timedOut) throw timeoutError(`bacepics (${target})`, common.timeoutSec)
      if (result.exitCode !== 0) throw failure(result, `bacepics (${target})`, common.timeoutSec)
      const limited = limitText(result.stdout, MAX_EPICS_CHARS)
      return {
        deviceInstance: input.deviceInstance,
        deviceOnly,
        showValues,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        exitCode: result.exitCode,
        stdout: limited.text,
        stderr: result.stderr,
        durationMs: result.durationMs,
        summary:
          `EPICS for ${target}${deviceOnly ? ' (device object only)' : ''} in ${result.durationMs} ms` +
          (limited.truncated ? `; output truncated at ${MAX_EPICS_CHARS} of ${limited.totalChars} chars` : ''),
      }
    },
  })

  return { commands: [version, help, whois, readProperty, epics], cli }
}
