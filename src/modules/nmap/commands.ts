/**
 * nmap 模組：命令定義。
 *
 * 六個工具，與 2026-12-18 的 Python server 同名同語意：
 *   nmap_version         CLI 版本，不掃描
 *   nmap_help            CLI 說明，不掃描
 *   nmap_interface_list  本機網卡與路由（--iflist）
 *   nmap_list_targets    展開 CIDR 目標（-sL -n），不送探測封包
 *   nmap_host_discovery  區網主機探索（-sn -n）
 *   nmap_port_check      單一設備 TCP 連接埠檢查（-sT -Pn -n）
 *
 * 安全限制寫死在程式碼：只接受私有／loopback／link-local IP 或 /24 以內
 * CIDR；只做 TCP connect scan；不提供 UDP、OS 偵測、NSE 或版本偵測。
 */
import { isIP } from 'node:net'
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import type { RunToolResult } from '../../core/cli.js'
import { ToolboxError } from '../../core/errors.js'
import { cliFailure, firstRelevantLine, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { NmapCli } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const MAX_PORTS = 50

const TargetSchema = z
  .string()
  .min(1)
  .max(64)
  .describe('Private IP or CIDR (/24 max), e.g. 192.168.1.0/24, 10.0.0.5, 127.0.0.1; public addresses and hostnames are rejected')
const TimeoutSchema = z.number().int().min(5).max(300).optional().describe('Timeout in seconds (default 60, max 300)')

const OutputSchema = z.object({
  target: z.string().nullable(),
  ports: z.array(z.number().int()).nullable(),
  output: z.string(),
  truncated: z.boolean(),
  totalChars: z.number().int(),
  durationMs: z.number().int(),
  summary: z.string(),
})

function expandIpv6(address: string): number[] | null {
  let text = address.toLowerCase()
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':')
    const parts = text.slice(lastColon + 1).split('.').map((part) => Number(part))
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return null
    }
    const high = ((parts[0]! << 8) | parts[1]!).toString(16)
    const low = ((parts[2]! << 8) | parts[3]!).toString(16)
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] === '' ? [] : halves[0]!.split(':')
  const tail = halves.length === 1 || halves[1] === '' ? [] : halves[1]!.split(':')
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null
  const parts = halves.length === 1 ? head : [...head, ...Array<string>(missing).fill('0'), ...tail]
  const groups = parts.map((part) => Number.parseInt(part, 16))
  if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) {
    return null
  }
  return groups
}

function formatIpv6(groups: number[]): string {
  let bestStart = -1
  let bestLength = 0
  for (let index = 0; index < groups.length; ) {
    if (groups[index] !== 0) {
      index += 1
      continue
    }
    let end = index
    while (end < groups.length && groups[end] === 0) end += 1
    if (end - index > bestLength && end - index > 1) {
      bestStart = index
      bestLength = end - index
    }
    index = end
  }
  const hex = groups.map((group) => group.toString(16))
  if (bestStart === -1) return hex.join(':')
  const left = hex.slice(0, bestStart).join(':')
  const right = hex.slice(bestStart + bestLength).join(':')
  return `${left}::${right}`
}

function networkAddress(address: string, family: 4 | 6, prefix: number): string {
  if (family === 4) {
    const octets = address.split('.').map((part) => Number(part))
    const value =
      (((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0)
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    const network = (value & mask) >>> 0
    return [24, 16, 8, 0].map((shift) => Math.floor(network / 2 ** shift) % 256).join('.')
  }
  const groups = expandIpv6(address)
  if (groups === null) return address
  for (let index = 0; index < 8; index += 1) {
    const bits = prefix - index * 16
    if (bits <= 0) groups[index] = 0
    else if (bits < 16) groups[index] = groups[index]! & ((0xffff << (16 - bits)) & 0xffff)
  }
  return formatIpv6(groups)
}

function isPrivateAddress(address: string, family: 4 | 6): boolean {
  if (family === 4) {
    const octets = address.split('.').map((part) => Number(part))
    const [a, b] = octets
    if (a === undefined || b === undefined) return false
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a === 127 ||
      (a === 169 && b === 254)
    )
  }
  const groups = expandIpv6(address)
  if (groups === null) return false
  if (groups.every((group, index) => (index === 7 ? group === 1 : group === 0))) return true
  const first = groups[0]!
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80
}

function validateTarget(raw: string, single = false): string {
  const target = raw.trim()
  if (target === '' || target.startsWith('-')) {
    throw new ToolboxError('invalid-parameter', 'target must be a private IP or CIDR', { field: 'target' })
  }
  const slash = target.indexOf('/')
  const address = slash === -1 ? target : target.slice(0, slash)
  const prefixText = slash === -1 ? undefined : target.slice(slash + 1)
  const family = isIP(address)
  if (family !== 4 && family !== 6) {
    throw new ToolboxError('invalid-parameter', `target is not a valid IP/CIDR: ${raw}`, { field: 'target' })
  }
  const maxPrefix = family === 4 ? 32 : 128
  let prefix = maxPrefix
  if (prefixText !== undefined) {
    if (!/^\d+$/.test(prefixText)) {
      throw new ToolboxError('invalid-parameter', `target CIDR prefix is invalid: ${raw}`, { field: 'target' })
    }
    prefix = Number(prefixText)
    if (prefix < 0 || prefix > maxPrefix) {
      throw new ToolboxError('invalid-parameter', `target CIDR prefix is out of range: ${raw}`, { field: 'target' })
    }
  }
  if (single && prefix !== maxPrefix) {
    throw new ToolboxError('invalid-parameter', 'target must be a single IP address for this tool', { field: 'target' })
  }
  if (prefix < maxPrefix - 8) {
    throw new ToolboxError('invalid-parameter', 'CIDR range is too large; /24 (IPv4) or /120 (IPv6) is the maximum', {
      field: 'target',
    })
  }
  if (!isPrivateAddress(address, family)) {
    throw new ToolboxError('invalid-parameter', 'only private, loopback or link-local targets are allowed; public networks are rejected', {
      field: 'target',
    })
  }
  if (slash === -1) {
    return family === 6 ? formatIpv6(expandIpv6(address)!) : address
  }
  return `${networkAddress(address, family, prefix)}/${prefix}`
}

function validatePorts(ports: number[]): string {
  if (ports.length === 0 || ports.length > MAX_PORTS) {
    throw new ToolboxError('invalid-parameter', `ports must contain 1-${MAX_PORTS} TCP ports`, { field: 'ports' })
  }
  return ports.join(',')
}

export interface NmapModuleOptions {
  cliPath?: string
  runner?: ToolRunner
}

export interface NmapModule {
  commands: CommandDefinition[]
  cli: NmapCli
}

export function createNmapModule(options: NmapModuleOptions = {}): NmapModule {
  const cli = new NmapCli(options)

  function buildOutput(
    result: RunToolResult,
    action: string,
    target: string | null,
    ports: number[] | null,
    note = '',
  ): z.output<typeof OutputSchema> {
    const combined = result.stderr.trim() === '' ? result.stdout : `${result.stdout}\n[stderr]\n${result.stderr}`
    const limited = limitText(combined.trim(), MAX_OUTPUT_CHARS)
    const noun = limited.truncated ? ' (truncated)' : ''
    return {
      target,
      ports,
      output: limited.text,
      truncated: limited.truncated,
      totalChars: limited.totalChars,
      durationMs: result.durationMs,
      summary: `${action} ok${note} · ${limited.totalChars} chars${noun}`,
    }
  }

  async function simpleRun(
    args: string[],
    timeoutSec: number,
    action: string,
    target: string | null,
    ports: number[] | null,
  ): Promise<z.output<typeof OutputSchema>> {
    const result = await cli.run(args, { timeoutMs: timeoutSec * 1000, allowNonZeroExit: true })
    if (result.code !== 0) throw cliFailure(result, action, timeoutSec)
    return buildOutput(result, action, target, ports)
  }

  const version = defineCommand({
    name: 'nmap_version',
    title: 'Nmap version',
    description: 'Return the Nmap version without scanning any device.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['--version'], { timeoutMs: 15_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'nmap --version', 15)
      const line = firstRelevantLine(result.stdout)
      if (line === '') {
        throw new ToolboxError('protocol-error', 'nmap --version returned no version string', {
          details: { stderr: result.stderr.trim() },
        })
      }
      ctx.log(`nmap version: ${line}`)
      return { version: line, summary: line }
    },
  })

  const help = defineCommand({
    name: 'nmap_help',
    title: 'Nmap help',
    description: 'Return the nmap --help text. Only displays help; never runs a scan.',
    input: z.object({}),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await cli.run(['--help'], { timeoutMs: 15_000, allowNonZeroExit: true })
      if (result.code !== 0) throw cliFailure(result, 'nmap --help', 15)
      const limited = limitText(result.stdout.trim(), MAX_OUTPUT_CHARS)
      ctx.log(`nmap help: ${limited.totalChars} chars`)
      return { text: limited.text, summary: `nmap help (${limited.totalChars} chars)` }
    },
  })

  const interfaceList = defineCommand({
    name: 'nmap_interface_list',
    title: 'List local interfaces and routes',
    description:
      'List local network interfaces and routes (nmap --iflist) to confirm which subnet this host is on. ' +
      'Sends no packets to other devices.',
    input: z.object({}),
    output: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.output,
    async handler(_input, ctx) {
      ctx.log('nmap --iflist')
      const result = await cli.run(['--iflist'], { timeoutMs: 15_000, allowNonZeroExit: true })
      // Windows without the Npcap driver can hit a delay-load failure (0xC06D007E)
      // after printing the interface table. Keep the usable partial output.
      const npcapDelayLoad = (result.code >>> 0) === 0xc06d007e && /INTERFACES/.test(result.stdout)
      if (result.code !== 0 && !npcapDelayLoad) {
        throw cliFailure(result, 'nmap interface list', 15)
      }
      return buildOutput(
        result,
        'nmap interface list',
        null,
        null,
        npcapDelayLoad ? ' (partial: Npcap driver unavailable)' : '',
      )
    },
  })

  const listTargets = defineCommand({
    name: 'nmap_list_targets',
    title: 'List targets in a private CIDR',
    description:
      'Expand a private CIDR target list (nmap -sL -n) without sending probe packets. ' +
      'Use it before scanning to confirm the exact IPs that will be touched. Max /24 (IPv4) or /120 (IPv6).',
    input: z.object({
      target: TargetSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.output,
    async handler(input, ctx) {
      const target = validateTarget(input.target)
      const timeoutSec = input.timeoutSec ?? 60
      ctx.log(`nmap -sL -n ${target}`)
      return await simpleRun(['-sL', '-n', target], timeoutSec, 'nmap list targets', target, null)
    },
  })

  const hostDiscovery = defineCommand({
    name: 'nmap_host_discovery',
    title: 'Discover hosts on a local subnet',
    description:
      'Local subnet host discovery (nmap -sn -n ping scan): finds live IPs such as cameras, NVRs, ' +
      'access controllers or PLCs. Does not scan ports. Only private, loopback or link-local targets up to /24.',
    input: z.object({
      target: TargetSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => output.output,
    async handler(input, ctx) {
      const target = validateTarget(input.target)
      const timeoutSec = input.timeoutSec ?? 60
      ctx.log(`nmap -sn -n ${target}`)
      return await simpleRun(['-sn', '-n', target], timeoutSec, 'nmap host discovery', target, null)
    },
  })

  const portCheck = defineCommand({
    name: 'nmap_port_check',
    title: 'Check TCP ports on one device',
    description:
      'Check TCP ports on a single private device (nmap -sT -Pn -n connect scan), for example ' +
      '554 RTSP, 502 Modbus TCP, 1883 MQTT, 80/443 web, 8000/37777 camera admin. ' +
      'Target must be a single private IP; 1-50 ports. No UDP, version detection or NSE scripts.',
    input: z.object({
      target: z.string().min(1).max(64).describe('Single private IP, e.g. 192.168.1.64'),
      ports: z
        .array(z.number().int().min(1).max(65535))
        .min(1)
        .max(MAX_PORTS)
        .describe('TCP port list, e.g. [80, 554, 8000]'),
      timeoutSec: TimeoutSchema,
    }),
    output: OutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => output.output,
    async handler(input, ctx) {
      const target = validateTarget(input.target, true)
      const portsArg = validatePorts(input.ports)
      const timeoutSec = input.timeoutSec ?? 60
      ctx.log(`nmap -sT -Pn -n -p ${portsArg} ${target}`)
      return await simpleRun(
        ['-sT', '-Pn', '-n', '-p', portsArg, target],
        timeoutSec,
        'nmap port check',
        target,
        input.ports,
      )
    },
  })

  return { commands: [version, help, interfaceList, listTargets, hostDiscovery, portCheck], cli }
}
