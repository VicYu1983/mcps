/**
 * XKNX 模組：命令定義。
 *
 * 六個工具，與 2026-12-21 的 Python server 同名同語意：
 *   xknx_version        xknx 版本，不連線
 *   xknx_help           CLI 子指令說明，不執行
 *   xknx_scan_gateways  區網 KNX/IP 閘道 UDP 掃描
 *   xknx_group_read     經閘道唯讀讀取群組位址（只送讀取請求）
 *   xknx_decode_dpt     離線解碼 DPT hex
 *   xknx_parse_address  離線解析群組／個體位址
 *
 * 刻意不提供 group write／monitor：這個模組沒有寫入或控制 KNX 設備的能力。
 */
import { isIP } from 'node:net'
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { isPrivateHost } from '../../core/private-ip.js'
import { cliFailure, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { XknxCli } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const GROUP_ADDR_RE = /^\d{1,2}\/\d{1,2}\/\d{1,3}$/
const INDIVIDUAL_ADDR_RE = /^\d{1,2}\.\d{1,2}\.\d{1,3}$/
const VALUE_TYPE_RE = /^[A-Za-z0-9_.-]{1,64}$/

function combineOutput(stdout: string, stderr: string): string {
  const out = stdout.trim()
  const err = stderr.trim()
  if (err === '') return out
  return out === '' ? err : `${out}\n[stderr]\n${err}`
}

function validatePrivateIp(raw: unknown, field: string, allowPort: boolean): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolboxError('invalid-parameter', `${field} 需為非空字串`, { field })
  }
  const value = raw.trim()
  let host = value
  const separator = value.indexOf(':')
  if (separator >= 0) {
    host = value.slice(0, separator)
    const portText = value.slice(separator + 1)
    if (!allowPort) {
      throw new ToolboxError('invalid-parameter', `${field} 不可帶埠號`, { field })
    }
    if (!/^\d+$/.test(portText)) {
      throw new ToolboxError('invalid-parameter', `${field} 埠號不合法`, { field })
    }
    const port = Number(portText)
    if (port < 1 || port > 65535) {
      throw new ToolboxError('invalid-parameter', `${field} 埠號不合法`, { field })
    }
  }
  if (isIP(host) === 0) {
    throw new ToolboxError('invalid-parameter', `${field} 只接受 IP 位址（不接受主機名稱）`, { field })
  }
  if (!isPrivateHost(host)) {
    throw new ToolboxError('invalid-parameter', `只允許 loopback／私有 IP 的${field}，不連公網`, { field })
  }
  return value
}

function validateGroupAddress(raw: unknown): string {
  if (typeof raw !== 'string' || !GROUP_ADDR_RE.test(raw.trim())) {
    throw new ToolboxError('invalid-parameter', 'group_address 需為 1/2/3 形式', { field: 'groupAddress' })
  }
  const value = raw.trim()
  const [main, middle, sub] = value.split('/').map((part) => Number(part)) as [number, number, number]
  if (!(main >= 0 && main <= 31 && middle >= 0 && middle <= 7 && sub >= 0 && sub <= 255)) {
    throw new ToolboxError('invalid-parameter', '群組位址範圍：主 0-31／中 0-7／子 0-255', {
      field: 'groupAddress',
    })
  }
  return value
}

function validateIndividualAddress(raw: string): string {
  const value = raw.trim()
  if (!INDIVIDUAL_ADDR_RE.test(value)) {
    throw new ToolboxError('invalid-parameter', '個體位址需為 1.1.5 形式', { field: 'address' })
  }
  const [area, line, device] = value.split('.').map((part) => Number(part)) as [number, number, number]
  if (!(area >= 0 && area <= 15 && line >= 0 && line <= 15 && device >= 0 && device <= 255)) {
    throw new ToolboxError('invalid-parameter', '個體位址範圍：區域 0-15／線路 0-15／設備 0-255', {
      field: 'address',
    })
  }
  return value
}

export interface XknxModuleOptions {
  cliPath?: string
  runner?: ToolRunner
  pythonPath?: string
}

export interface XknxModule {
  commands: CommandDefinition[]
  cli: XknxCli
}

export function createXknxModule(options: XknxModuleOptions = {}): XknxModule {
  const cli = new XknxCli(options)

  const version = defineCommand({
    name: 'xknx_version',
    title: 'XKNX version',
    description: 'Return the installed xknx library/CLI version without connecting to any device.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const text = await cli.version()
      ctx.log(`xknx version: ${text}`)
      return { version: text, summary: text }
    },
  })

  const help = defineCommand({
    name: 'xknx_help',
    title: 'XKNX help',
    description:
      'Return xknx CLI help for the main command or one subcommand (group, "group read" or scan). ' +
      'Only displays help; never runs the subcommand.',
    input: z.object({
      subcommand: z
        .enum(['', 'group', 'group read', 'scan'])
        .optional()
        .describe('Subcommand help to display; empty string for the main help'),
    }),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(input, ctx) {
      const subcommand = input.subcommand ?? ''
      const args = subcommand === '' ? ['--help'] : [...subcommand.split(' '), '--help']
      ctx.log(`xknx ${args.join(' ')}`)
      const result = await cli.run(args, { timeoutMs: 15_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, `xknx ${args.join(' ')}`, 15)
      const limited = limitText(combineOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      return { text: limited.text, summary: `xknx help (${limited.totalChars} chars)` }
    },
  })

  const scanGateways = defineCommand({
    name: 'xknx_scan_gateways',
    title: 'Scan KNX/IP gateways',
    description:
      'Scan the local network for KNX/IP gateways (xknx scan, UDP discovery). Run it on a host on the same ' +
      'LAN as the gateways. Optional localIp must be a private IP; timeout 1-30 s (default 5).',
    input: z.object({
      timeoutSec: z.number().int().min(1).max(30).optional().describe('Scan duration in seconds, 1-30 (default 5)'),
      localIp: z.string().max(64).optional().describe('Optional local private IP address to bind the scan'),
    }),
    output: z.object({
      output: z.string(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => output.output,
    async handler(input, ctx) {
      const timeoutSec = input.timeoutSec ?? 5
      const args = ['scan', '--timeout', String(timeoutSec)]
      let localIp: string | undefined
      if (input.localIp !== undefined && input.localIp !== '') {
        localIp = validatePrivateIp(input.localIp, 'local_ip', false)
        args.push('--local-ip', localIp)
      }
      ctx.log(`xknx scan (${timeoutSec}s, localIp=${localIp ?? 'auto'})`)
      const result = await cli.run(args, { timeoutMs: (timeoutSec + 15) * 1000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'xknx scan', timeoutSec + 15)
      const outputText = combineOutput(result.stdout, result.stderr) || '（無輸出）'
      const limited = limitText(outputText, MAX_OUTPUT_CHARS)
      return {
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `xknx scan via ${localIp ?? 'auto'} (${limited.totalChars} chars)` +
          (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  const groupRead = defineCommand({
    name: 'xknx_group_read',
    title: 'Read KNX group address',
    description:
      'Read one group address value through a KNX/IP gateway (xknx group read). Sends only a read request ' +
      'telegram; never writes or controls devices. gateway must be a private IP with optional port; ' +
      'valueType is an optional DPT such as temperature, 9.001, switch or percent.',
    input: z.object({
      gateway: z.string().min(1).max(128).describe('Gateway private IP, optionally with port, e.g. 192.168.1.10:3671'),
      groupAddress: z.string().min(1).max(32).describe('KNX group address, e.g. 1/2/3'),
      valueType: z.string().max(128).optional().describe('Optional DPT value type, e.g. temperature or 9.001'),
      timeoutSec: z.number().int().min(3).max(120).optional().describe('Timeout in seconds, 3-120 (default 15)'),
    }),
    output: z.object({
      output: z.string(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => output.output,
    async handler(input, ctx) {
      const gateway = validatePrivateIp(input.gateway, 'gateway', true)
      const groupAddress = validateGroupAddress(input.groupAddress)
      const timeoutSec = input.timeoutSec ?? 15
      const args = ['group', 'read', '--gateway', gateway]
      if (input.valueType !== undefined && input.valueType !== '') {
        const valueType = input.valueType.trim()
        if (!VALUE_TYPE_RE.test(valueType)) {
          throw new ToolboxError('invalid-parameter', 'value_type 不合法，例如 temperature 或 9.001', {
            field: 'valueType',
          })
        }
        args.push('--type', valueType)
      }
      args.push(groupAddress)
      ctx.log(`xknx group read ${groupAddress} via ${gateway} (${timeoutSec}s)`)
      const result = await cli.run(args, { timeoutMs: timeoutSec * 1000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'xknx group read', timeoutSec)
      const outputText = combineOutput(result.stdout, result.stderr) || '（無輸出）'
      const limited = limitText(outputText, MAX_OUTPUT_CHARS)
      return {
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `xknx read ${groupAddress} via ${gateway} (${limited.totalChars} chars)` +
          (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  const decodeDpt = defineCommand({
    name: 'xknx_decode_dpt',
    title: 'Decode KNX DPT bytes',
    description:
      'Offline decode of KNX DPT raw bytes (hex), e.g. 9.001 temperature 0C1A -> 21.0. For 1-bit types ' +
      '(such as 1.001 switch) pass a single byte 00 or 01. Pure local computation; never connects to a device.',
    input: z.object({
      valueType: z.string().min(1).max(128).describe('DPT value type, e.g. 9.001, temperature, 5.001, 1.001'),
      hexBytes: z.string().max(256).describe('Raw bytes as hex, e.g. 0C1A (spaces allowed)'),
    }),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(input, ctx) {
      const valueType = input.valueType.trim()
      if (valueType === '') {
        throw new ToolboxError('invalid-parameter', 'value_type 需為非空字串，例如 9.001', { field: 'valueType' })
      }
      const cleaned = input.hexBytes.trim().replace(/[\s:,-]/g, '')
      if (
        cleaned === '' ||
        cleaned.length % 2 !== 0 ||
        cleaned.length > 64 ||
        !/^[0-9a-fA-F]+$/.test(cleaned)
      ) {
        throw new ToolboxError('invalid-parameter', 'hex_bytes 需為偶數長度 hex（最多 32 位元組），例如 0C1A', {
          field: 'hexBytes',
        })
      }
      ctx.log(`xknx decode DPT ${valueType} (${cleaned.length / 2} byte(s))`)
      const text = await cli.decodeDpt(valueType, cleaned)
      return { text, summary: text }
    },
  })

  const parseAddress = defineCommand({
    name: 'xknx_parse_address',
    title: 'Parse KNX address',
    description:
      'Offline parse a KNX group address (1/2/3) or individual address (1.1.5) into its raw 16-bit value ' +
      'and segments. Pure computation; never connects to a device.',
    input: z.object({
      kind: z.enum(['group', 'individual']).describe('group = group address; individual = individual address'),
      address: z.string().min(1).max(32).describe('Address, e.g. 1/2/3 or 1.1.5'),
    }),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(input) {
      let text: string
      if (input.kind === 'group') {
        const value = validateGroupAddress(input.address)
        const [main, middle, sub] = value.split('/').map((part) => Number(part)) as [number, number, number]
        const raw = main * 2048 + middle * 256 + sub
        const addr = `${main}/${middle}/${sub}`
        text =
          `群組位址 ${addr}：主群組 ${main}／中群組 ${middle}／子群組 ${sub}，` +
          `原始 16-bit 值 ${raw}（0x${raw.toString(16).toUpperCase().padStart(4, '0')}）`
      } else {
        const value = validateIndividualAddress(input.address)
        const [area, line, device] = value.split('.').map((part) => Number(part)) as [number, number, number]
        const raw = area * 4096 + line * 256 + device
        const addr = `${area}.${line}.${device}`
        text =
          `個體位址 ${addr}：區域 ${area}／線路 ${line}／設備 ${device}，` +
          `原始 16-bit 值 ${raw}（0x${raw.toString(16).toUpperCase().padStart(4, '0')}）`
      }
      return { text, summary: text }
    },
  })

  return { commands: [version, help, scanGateways, groupRead, decodeDpt, parseAddress], cli }
}
