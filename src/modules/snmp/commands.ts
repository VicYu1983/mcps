/**
 * net-snmp 模組：命令定義。
 *
 * 五個工具，與 2026-12-16 的 Python server 同名同語意：
 *   snmp_version      snmpwalk 版本，不連線
 *   snmp_help         snmpwalk -h 說明，不連線
 *   snmp_system_info  sysDescr / sysName / sysUpTime / sysLocation / sysContact
 *   snmp_get          唯讀 GET 單一 OID
 *   snmp_walk         唯讀 WALK 一棵 OID 子樹
 *
 * 刻意不提供 snmpset：這個模組沒有任何寫入或控制設備的能力。
 */
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import type { RunToolResult } from '../../core/cli.js'
import { cliFailure, firstRelevantLine, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { SnmpCli } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.\-]*$/
const OID_RE = /^\.?(\d+\.)*\d+$/
const SYSTEM_OIDS = [
  '1.3.6.1.2.1.1.1.0',
  '1.3.6.1.2.1.1.5.0',
  '1.3.6.1.2.1.1.3.0',
  '1.3.6.1.2.1.1.6.0',
  '1.3.6.1.2.1.1.4.0',
] as const

const VersionSchema = z.enum(['1', '2c'])

const CommonInput = {
  host: z.string().min(1).max(255).describe('Device IP or hostname, e.g. 192.168.1.1'),
  community: z.string().min(1).max(255).optional().describe('SNMP v1/v2c community (default public, read-only)'),
  version: VersionSchema.optional().describe('SNMP version: 1 or 2c (default 2c; v3 is not supported)'),
  port: z.number().int().min(1).max(65535).optional().describe('UDP port (default 161)'),
  timeoutSec: z.number().int().min(1).max(30).optional().describe('Per-query timeout in seconds (default 5, max 30)'),
}

const OutputSchema = z.object({
  host: z.string(),
  oid: z.string().nullable(),
  version: z.string(),
  output: z.string(),
  truncated: z.boolean(),
  totalChars: z.number().int(),
  durationMs: z.number().int(),
  summary: z.string(),
})

interface CommonQuery {
  host: string
  community: string
  version: '1' | '2c'
  port: number
  timeoutSec: number
  oid: string | null
}

function validateCommon(input: {
  host: string
  community?: string | undefined
  version?: '1' | '2c' | undefined
  port?: number | undefined
  timeoutSec?: number | undefined
}): Omit<CommonQuery, 'oid'> {
  const host = input.host.trim()
  if (!HOST_RE.test(host)) {
    throw new ToolboxError('invalid-parameter', 'host must be an IP address or hostname', { field: 'host' })
  }
  const community = input.community ?? 'public'
  if (
    community === '' ||
    community.startsWith('-') ||
    Object.values(community).some((char) => (char.codePointAt(0) ?? 0) < 33)
  ) {
    throw new ToolboxError('invalid-parameter', 'community must not be empty, contain whitespace/control characters, or start with a dash', {
      field: 'community',
    })
  }
  return {
    host,
    community,
    version: input.version ?? '2c',
    port: input.port ?? 161,
    timeoutSec: input.timeoutSec ?? 5,
  }
}

function validateOid(raw: string): string {
  const oid = raw.trim()
  if (!OID_RE.test(oid)) {
    throw new ToolboxError('invalid-parameter', 'oid must be a numeric OID such as 1.3.6.1.2.1.1.1.0', { field: 'oid' })
  }
  return oid.replace(/^\.+/, '')
}

function baseArgs(query: Omit<CommonQuery, 'oid'>): { args: string[]; target: string } {
  const args = [
    `-v${query.version}`,
    '-c',
    query.community,
    '-t',
    String(query.timeoutSec),
    '-r',
    '1',
    '-On',
  ]
  const target = query.port === 161 ? query.host : `${query.host}:${query.port}`
  return { args, target }
}

function failure(result: RunToolResult, action: string, timeoutSec: number): ToolboxError {
  const text = `${result.stderr}\n${result.stdout}`
  if (/timeout|no response/i.test(text)) {
    return new ToolboxError('timeout', `${action} timed out: ${firstRelevantLine(text)}`, {
      hint: 'check the device SNMP service, UDP port/firewall, community and version',
      details: { exitCode: result.code, stderr: result.stderr.trim() },
    })
  }
  return cliFailure(result, action, timeoutSec)
}

function formatOutput(stdout: string, stderr: string): string {
  const out = stdout.trimEnd()
  if (stderr.trim() === '') return out
  return out === '' ? stderr.trimEnd() : `${out}\n[stderr]\n${stderr.trimEnd()}`
}

export interface SnmpModuleOptions {
  walkPath?: string
  getPath?: string
  runner?: ToolRunner
}

export interface SnmpModule {
  commands: CommandDefinition[]
  cli: SnmpCli
}

export function createSnmpModule(options: SnmpModuleOptions = {}): SnmpModule {
  const cli = new SnmpCli(options)

  const version = defineCommand({
    name: 'snmp_version',
    title: 'net-snmp version',
    description: 'Return the snmpwalk version without connecting to any device.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      // net-snmp prints -V to stderr and some Windows builds reject --version.
      const result = await cli.walk.run(['-V'], { timeoutMs: 10_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'snmpwalk -V', 10)
      const versionText = result.stdout.trim() !== '' ? result.stdout : result.stderr
      const line = firstRelevantLine(versionText)
      if (line === '') {
        throw new ToolboxError('protocol-error', 'snmpwalk -V returned no version string', {
          details: { stderr: result.stderr.trim() },
        })
      }
      ctx.log(`net-snmp version: ${line}`)
      return { version: line, summary: line }
    },
  })

  const help = defineCommand({
    name: 'snmp_help',
    title: 'net-snmp help',
    description: 'Return the snmpwalk -h text without connecting to any device (snmpwalk exits 1 after printing help, which is treated as success).',
    input: z.object({}),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await cli.walk.run(['-h'], { timeoutMs: 10_000, allowNonZeroExit: true })
      if (result.code !== 0 && result.code !== 1) throw cliFailure(result, 'snmpwalk -h', 10)
      const limited = limitText(formatOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      ctx.log(`snmpwalk help: ${limited.totalChars} chars`)
      return { text: limited.text, summary: `net-snmp help (${limited.totalChars} chars)` }
    },
  })

  const systemInfo = defineCommand({
    name: 'snmp_system_info',
    title: 'SNMP system info',
    description:
      'Read-only query of the system group: sysDescr (model/firmware), sysName, sysUpTime, ' +
      'sysLocation and sysContact. Use it to confirm a switch/UPS identity and uptime. ' +
      'Does not write anything to the device.',
    input: z.object(CommonInput),
    output: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => (output.output === '' ? output.summary : `${output.summary}\n\n${output.output}`),
    async handler(input, ctx) {
      const query = validateCommon(input)
      const { args, target } = baseArgs(query)
      ctx.log(`snmpget ${target} system group`)
      const result = await cli.get.run([...args, target, ...SYSTEM_OIDS], {
        timeoutMs: (query.timeoutSec + 10) * 1000,
        allowNonZeroExit: true,
      })
      if (result.code !== 0) throw failure(result, 'snmpget system info', query.timeoutSec)
      const limited = limitText(formatOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      return {
        host: query.host,
        oid: null,
        version: query.version,
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `SNMP ${query.version} system info from ${query.host}` + (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  const get = defineCommand({
    name: 'snmp_get',
    title: 'SNMP GET single OID',
    description:
      'Read-only GET of one numeric OID, e.g. 1.3.6.1.2.1.2.2.1.10.1 (ifInOctets port 1). ' +
      'Use it for a specific counter or status; use snmp_walk for a subtree.',
    input: z.object({
      ...CommonInput,
      oid: z.string().min(1).max(255).describe('Numeric OID, e.g. 1.3.6.1.2.1.1.1.0'),
    }),
    output: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => (output.output === '' ? output.summary : `${output.summary}\n\n${output.output}`),
    async handler(input, ctx) {
      const query = verifyOid(validateCommon(input), input.oid)
      const { args, target } = baseArgs(query)
      ctx.log(`snmpget ${target} ${query.oid}`)
      const result = await cli.get.run([...args, target, query.oid!], {
        timeoutMs: (query.timeoutSec + 10) * 1000,
        allowNonZeroExit: true,
      })
      if (result.code !== 0) throw failure(result, 'snmpget', query.timeoutSec)
      const limited = limitText(formatOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      return {
        host: query.host,
        oid: query.oid,
        version: query.version,
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `SNMP ${query.version} GET ${query.oid} from ${query.host}` + (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  const walk = defineCommand({
    name: 'snmp_walk',
    title: 'SNMP WALK a subtree',
    description:
      'Read-only WALK of an OID subtree, e.g. 1.3.6.1.2.1.2.2.1.2 (all interface names) or ' +
      '1.3.6.1.2.1.1 (system group). Output is capped at 30000 characters; narrow the subtree if truncated.',
    input: z.object({
      ...CommonInput,
      oid: z.string().min(1).max(255).describe('Numeric subtree OID, e.g. 1.3.6.1.2.1.2.2.1.2'),
    }),
    output: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => (output.output === '' ? output.summary : `${output.summary}\n\n${output.output}`),
    async handler(input, ctx) {
      const query = verifyOid(validateCommon(input), input.oid)
      const { args, target } = baseArgs(query)
      ctx.log(`snmpwalk ${target} ${query.oid}`)
      const result = await cli.walk.run([...args, target, query.oid!], {
        timeoutMs: (query.timeoutSec + 25) * 1000,
        allowNonZeroExit: true,
      })
      if (result.code !== 0) throw failure(result, 'snmpwalk', query.timeoutSec)
      const limited = limitText(formatOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      return {
        host: query.host,
        oid: query.oid,
        version: query.version,
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `SNMP ${query.version} WALK ${query.oid} on ${query.host}` + (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  return { commands: [version, help, systemInfo, get, walk], cli }
}

function verifyOid(query: Omit<CommonQuery, 'oid'>, oid: string): CommonQuery {
  return { ...query, oid: validateOid(oid) }
}
