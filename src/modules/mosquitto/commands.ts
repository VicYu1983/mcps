/**
 * Mosquitto 模組：命令定義。
 *
 * 七個工具，與 2026-12-22 的 Python server 同名同語意：
 *   mosquitto_version          mosquitto_sub 版本，不連線
 *   mosquitto_help             broker／sub／pub 說明，只看說明
 *   mosquitto_test_config      離線驗證 mosquitto.conf（--test-config）
 *   mosquitto_check_broker     訂閱 $SYS/broker/version 一筆確認 broker 活著
 *   mosquitto_broker_sys       讀取 $SYS/broker/ 系統主題
 *   mosquitto_subscribe_once   訂閱一個 topic filter 收指定筆數
 *   mosquitto_topic_match      離線檢查 topic filter 是否比對到 topic
 *
 * 安全限制寫死：只訂閱、不發佈（沒有發佈工具）；broker 只允許
 * loopback／私有／link-local IP；帳密只讀環境變數
 * MOSQUITTO_USERNAME／MOSQUITTO_PASSWORD，不回顯也不寫入記錄。
 */
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isIP } from 'node:net'
import { z } from 'zod'
import type { RunToolResult } from '../../core/cli.js'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { isPrivateHost } from '../../core/private-ip.js'
import {
  firstRelevantLine,
  limitText,
  type ToolCli,
  type ToolRunner,
  type ToolRunOptions,
} from '../../core/tool-cli.js'
import { MosquittoCli } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const DEFAULT_PORT = 1883
const DEFAULT_TIMEOUT_SEC = 10
const SYS_SUFFIX_RE = /^[A-Za-z0-9/._\-+#]{1,128}$/

const HostSchema = z
  .string()
  .min(1)
  .max(128)
  .describe('Broker private IP, e.g. 192.168.1.10 (loopback/private/link-local only)')
const PortSchema = z.number().int().min(1).max(65535).optional().describe('Broker port, 1-65535 (default 1883)')
const TimeoutSchema = z
  .number()
  .int()
  .min(1)
  .max(60)
  .optional()
  .describe('Wait timeout in seconds, 1-60 (default 10)')
const CafileSchema = z
  .string()
  .max(4096)
  .optional()
  .describe('Optional TLS CA certificate file path (for port 8883 with a self-signed certificate)')

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function combineOutput(stdout: string, stderr: string): string {
  const out = stdout.trim()
  const err = stderr.trim()
  if (err === '') return out
  return out === '' ? err : `${out}\n[stderr]\n${err}`
}

/** 把文字裡的密碼全部換成 ***（用 split/join，避免密碼含正規表示式字元）。 */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret === '') continue
    out = out.split(secret).join('***')
  }
  return out
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactText(value, secrets)
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, secrets))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = redactValue(entry, secrets)
    return out
  }
  return value
}

/** 錯誤訊息、hint、details 全部遮掉密碼（尤其是 runTool 逾時錯誤裡的 details.args）。 */
export function sanitizeError(error: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0 || !(error instanceof ToolboxError)) return error
  return new ToolboxError(error.code, redactText(error.message, secrets), {
    ...(error.field !== undefined ? { field: error.field } : {}),
    ...(error.details !== undefined
      ? { details: redactValue(error.details, secrets) as Record<string, unknown> }
      : {}),
    ...(error.hint !== undefined ? { hint: redactText(error.hint, secrets) } : {}),
  })
}

function expandHome(input: string): string {
  if (input === '~') return os.homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(os.homedir(), input.slice(2))
  return input
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function validateHost(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolboxError('invalid-parameter', 'host 需為非空字串（broker 私有 IP）', { field: 'host' })
  }
  const host = raw.trim()
  if (isIP(host) === 0) {
    throw new ToolboxError('invalid-parameter', 'host 只接受 IP 位址（不接受主機名稱），例如 192.168.1.10', {
      field: 'host',
    })
  }
  if (!isPrivateHost(host)) {
    throw new ToolboxError('invalid-parameter', '只允許 loopback／私有 IP 的 broker，不連公網', { field: 'host' })
  }
  return host
}

function validatePort(port: number | undefined): number {
  const value = port ?? DEFAULT_PORT
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ToolboxError('invalid-parameter', 'port 需為 1-65535 的整數', { field: 'port' })
  }
  return value
}

function validateTimeout(timeout: number | undefined): number {
  const value = timeout ?? DEFAULT_TIMEOUT_SEC
  if (!Number.isInteger(value) || value < 1 || value > 60) {
    throw new ToolboxError('invalid-parameter', 'timeoutSec 需為 1-60 的整數', { field: 'timeoutSec' })
  }
  return value
}

function validateCount(count: number | undefined, fallback: number, hi: number): number {
  const value = count ?? fallback
  if (!Number.isInteger(value) || value < 1 || value > hi) {
    throw new ToolboxError('invalid-parameter', `count 需為 1-${hi} 的整數`, { field: 'count' })
  }
  return value
}

export function validateTopicFilter(raw: unknown, field = 'topic'): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ToolboxError('invalid-parameter', `${field} 需為非空字串`, { field })
  }
  const topic = raw.trim()
  if (topic.length > 256 || topic.includes('\n') || topic.includes('\0')) {
    throw new ToolboxError('invalid-parameter', `${field} 需為 256 字以內的單行字串`, { field })
  }
  const levels = topic.split('/')
  for (let index = 0; index < levels.length; index += 1) {
    const level = levels[index] ?? ''
    if (level.includes('#') && (level !== '#' || index !== levels.length - 1)) {
      throw new ToolboxError('invalid-parameter', '# 只能單獨出現在最後一層，例如 site/#', { field })
    }
    if (level.includes('+') && level !== '+') {
      throw new ToolboxError('invalid-parameter', '+ 只能單獨佔一層，例如 site/+/temp', { field })
    }
  }
  return topic
}

function validatePublishTopic(raw: unknown): string {
  const topic = validateTopicFilter(raw, 'topic')
  if (topic.includes('+') || topic.includes('#')) {
    throw new ToolboxError('invalid-parameter', '實際發佈的 topic 不可含 +／# 萬用字元', { field: 'topic' })
  }
  return topic
}

/** MQTT 規範：$ 開頭的系統主題不會被 # 或 + 開頭的 filter 比對到。 */
export function topicMatch(topicFilter: string, topic: string): boolean {
  const fLevels = topicFilter.split('/')
  const tLevels = topic.split('/')
  if (topic.startsWith('$') && (fLevels[0] === '#' || fLevels[0] === '+')) return false
  for (let index = 0; index < fLevels.length; index += 1) {
    const level = fLevels[index] ?? ''
    if (level === '#') return true
    if (index >= tLevels.length) return false
    if (level !== '+' && level !== tLevels[index]) return false
  }
  return fLevels.length === tLevels.length
}

export interface MosquittoModuleOptions {
  brokerPath?: string
  subPath?: string
  pubPath?: string
  runner?: ToolRunner
  /** 測試注入點；預設在每次呼叫時讀 process.env。 */
  env?: () => NodeJS.ProcessEnv
}

export interface MosquittoModule {
  commands: CommandDefinition[]
  cli: MosquittoCli
}

export function createMosquittoModule(options: MosquittoModuleOptions = {}): MosquittoModule {
  const cli = new MosquittoCli({
    ...(options.brokerPath ? { brokerPath: options.brokerPath } : {}),
    ...(options.subPath ? { subPath: options.subPath } : {}),
    ...(options.pubPath ? { pubPath: options.pubPath } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
  })
  const getEnv = options.env ?? (() => process.env)

  /** 每次呼叫時才讀環境變數；帳密只留在這個函式與子程序 argv。 */
  function credentials(): { username: string; password: string; secrets: string[] } {
    const env = getEnv()
    const username = env.MOSQUITTO_USERNAME ?? ''
    const password = env.MOSQUITTO_PASSWORD ?? ''
    return { username, password, secrets: password === '' ? [] : [password] }
  }

  function subArgs(
    input: {
      host?: string | undefined
      port?: number | undefined
      timeoutSec?: number | undefined
      cafile?: string | undefined
    },
    topic: string,
    count: number,
  ): { args: string[]; timeoutSec: number; secrets: string[]; host: string; port: number } {
    const host = validateHost(input.host)
    const port = validatePort(input.port)
    const timeoutSec = validateTimeout(input.timeoutSec)
    const { username, password, secrets } = credentials()
    const args = [
      '-h',
      host,
      '-p',
      String(port),
      '-t',
      topic,
      '-C',
      String(count),
      '-W',
      String(timeoutSec),
      '-v',
      '-I',
      'muse-mosquitto-mcp-',
    ]
    if (username !== '') {
      args.push('-u', username)
      if (password !== '') args.push('-P', password)
    }
    if (input.cafile !== undefined && input.cafile !== '') {
      if (typeof input.cafile !== 'string') {
        throw new ToolboxError('invalid-parameter', 'cafile 檔案不存在', { field: 'cafile' })
      }
      const file = expandHome(input.cafile.trim())
      if (!isFile(file)) {
        throw new ToolboxError('invalid-parameter', 'cafile 檔案不存在', { field: 'cafile' })
      }
      args.push('--cafile', file)
    }
    return { args, timeoutSec, secrets, host, port }
  }

  async function runCli(
    target: ToolCli,
    args: string[],
    runOptions: ToolRunOptions,
    secrets: readonly string[],
  ): Promise<RunToolResult> {
    try {
      return await target.run(args, runOptions)
    } catch (error) {
      throw sanitizeError(error, secrets)
    }
  }

  async function runSub(
    args: string[],
    timeoutSec: number,
    secrets: readonly string[],
  ): Promise<RunToolResult> {
    return runCli(cli.sub, args, { timeoutMs: (timeoutSec + 10) * 1000, allowNonZeroExit: true }, secrets)
  }

  function timeoutResult(input: {
    topic: string
    timeoutSec: number
    output: string
    secrets: readonly string[]
    exitCode?: number
  }): ToolboxError {
    return new ToolboxError(
      'timeout',
      `逾時（${input.timeoutSec} 秒）內 topic「${input.topic}」無訊息：設備可能沒在發佈、topic 寫錯，或 broker 帳密／ACL 擋下`,
      {
        hint: '確認 broker IP／埠號／帳密與防火牆，以及設備是否正在發佈這個 topic',
        details: {
          topic: input.topic,
          timeoutSec: input.timeoutSec,
          ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
          output: limitText(redactText(input.output, input.secrets), 4000).text,
        },
      },
    )
  }

  const version = defineCommand({
    name: 'mosquitto_version',
    title: 'Mosquitto version',
    description: 'Return the installed Mosquitto version (from mosquitto_sub --help) without connecting to any broker.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const secrets = credentials().secrets
      const result = await runCli(
        cli.sub,
        ['--help'],
        { timeoutMs: 15_000, allowNonZeroExit: true },
        secrets,
      )
      const output = redactText(combineOutput(result.stdout, result.stderr), secrets).trim()
      if (output === '') {
        throw new ToolboxError('protocol-error', 'mosquitto_sub --help returned no output', {
          hint: 'install Mosquitto under .tools/mosquitto or set MOSQUITTO_SUB_BIN',
          details: { exitCode: result.code },
        })
      }
      const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
      const versionLine = lines.find((line) => /version/i.test(line)) ?? lines[0] ?? ''
      ctx.log(`Mosquitto version: ${versionLine}`)
      return { version: versionLine, summary: versionLine }
    },
  })

  const help = defineCommand({
    name: 'mosquitto_help',
    title: 'Mosquitto help',
    description:
      'Return Mosquitto help for one binary: broker (mosquitto -h), sub (mosquitto_sub --help, default) or ' +
      'pub (mosquitto_pub --help). Only displays help; never starts a broker or connects to a broker.',
    input: z.object({
      which: z.enum(['broker', 'sub', 'pub']).optional().describe('Which binary help to show; default sub'),
    }),
    output: z.object({
      which: z.string(),
      text: z.string(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(input, ctx) {
      const which = input.which ?? 'sub'
      const bins: Record<'broker' | 'sub' | 'pub', { cli: ToolCli; args: string[]; label: string }> = {
        broker: { cli: cli.broker, args: ['-h'], label: 'mosquitto -h' },
        sub: { cli: cli.sub, args: ['--help'], label: 'mosquitto_sub --help' },
        pub: { cli: cli.pub, args: ['--help'], label: 'mosquitto_pub --help' },
      }
      const entry = bins[which]
      ctx.log(entry.label)
      const secrets = credentials().secrets
      const result = await runCli(
        entry.cli,
        entry.args,
        { timeoutMs: 15_000, allowNonZeroExit: true },
        secrets,
      )
      const output = redactText(combineOutput(result.stdout, result.stderr), secrets).trim()
      if (output === '') {
        throw new ToolboxError('protocol-error', `${entry.label} returned no output`, {
          hint: 'install Mosquitto under .tools/mosquitto or set MOSQUITTO_BIN / MOSQUITTO_SUB_BIN / MOSQUITTO_PUB_BIN',
          details: { exitCode: result.code },
        })
      }
      const limited = limitText(output, MAX_OUTPUT_CHARS)
      return {
        which,
        text: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        summary: `${entry.label} (${limited.totalChars} chars)` + (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  const testConfig = defineCommand({
    name: 'mosquitto_test_config',
    title: 'Validate mosquitto.conf',
    description:
      'Offline validate a mosquitto.conf with mosquitto -c <path> --test-config. Does not start the broker or ' +
      'connect to any device. Validate before restarting the broker after editing the config.',
    input: z.object({
      configPath: z.string().min(1).max(4096).describe('mosquitto.conf path, e.g. /etc/mosquitto/mosquitto.conf'),
    }),
    output: z.object({
      configPath: z.string(),
      output: z.string(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.output,
    async handler(input, ctx) {
      if (typeof input.configPath !== 'string' || input.configPath.trim() === '') {
        throw new ToolboxError('invalid-parameter', 'configPath 需為非空字串', { field: 'configPath' })
      }
      const configPath = expandHome(input.configPath.trim())
      if (!isFile(configPath)) {
        throw new ToolboxError('invalid-parameter', `設定檔不存在：${configPath}`, { field: 'configPath' })
      }
      ctx.log(`mosquitto --test-config ${configPath}`)
      const result = await runCli(
        cli.broker,
        ['-c', configPath, '--test-config'],
        { timeoutMs: 15_000, allowNonZeroExit: true },
        credentials().secrets,
      )
      const raw = combineOutput(result.stdout, result.stderr).trim()
      let text = raw
      if (result.code === 0 && !text.includes('OK')) {
        text = text === '' ? '設定檔驗證通過（Configuration file is OK）' : `${text}\n設定檔驗證通過（Configuration file is OK）`
      }
      const limited = limitText(text || '（無輸出）', MAX_OUTPUT_CHARS)
      if (result.code !== 0) {
        throw new ToolboxError(
          'protocol-error',
          `mosquitto --test-config failed: ${firstRelevantLine(text) || `exit code ${result.code}`}`,
          {
            hint: '修正設定檔內容後再執行 mosquitto_test_config',
            details: { exitCode: result.code, configPath, output: limited.text },
          },
        )
      }
      return {
        configPath,
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `mosquitto config ok: ${configPath} (${limited.totalChars} chars)`,
      }
    },
  })

  const checkBroker = defineCommand({
    name: 'mosquitto_check_broker',
    title: 'Check Mosquitto broker is alive',
    description:
      'Check whether the broker is alive: subscribe to $SYS/broker/version for one message and report the ' +
      'broker version. Subscribe only; never publishes. host must be a loopback/private IP.',
    input: z.object({
      host: HostSchema,
      port: PortSchema,
      timeoutSec: TimeoutSchema,
      cafile: CafileSchema,
    }),
    output: z.object({
      host: z.string(),
      port: z.number().int(),
      output: z.string(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => output.output,
    async handler(input, ctx) {
      const { args, timeoutSec, secrets, host, port } = subArgs(input, '$SYS/broker/version', 1)
      ctx.log(`mosquitto check broker ${host}:${port} (${timeoutSec}s)`)
      const result = await runSub(args, timeoutSec, secrets)
      const output = redactText(combineOutput(result.stdout, result.stderr), secrets).trim()
      if (result.code !== 0 || output === '') {
        const message =
          output ||
          'broker 無回應（逾時內沒收到 $SYS/broker/version，請確認 IP／埠號／帳密與防火牆）'
        throw new ToolboxError('timeout', message, {
          hint: '確認 broker 已啟動、host／port 正確、帳密與 ACL 允許訂閱 $SYS/broker/version',
          details: {
            host,
            port,
            timeoutSec,
            exitCode: result.code,
            output: limitText(output, 4000).text,
          },
        })
      }
      const text = `broker 有回應：${output}`
      const limited = limitText(text, MAX_OUTPUT_CHARS)
      return {
        host,
        port,
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `Mosquitto broker ${host}:${port} responded (${limited.totalChars} chars)`,
      }
    },
  })

  const brokerSys = defineCommand({
    name: 'mosquitto_broker_sys',
    title: 'Read Mosquitto $SYS topics',
    description:
      'Read broker $SYS topics: version, connected clients, message counters, uptime, etc. to judge broker ' +
      'load and whether devices are connected. Subscribe only; never publishes. host must be loopback/private IP.',
    input: z.object({
      host: HostSchema,
      port: PortSchema,
      sysSuffix: z
        .string()
        .max(128)
        .optional()
        .describe('Part after $SYS/broker/, default # (all), or clients/connected, uptime, messages/received'),
      count: z.number().int().min(1).max(50).optional().describe('Maximum messages to collect, 1-50 (default 15)'),
      timeoutSec: TimeoutSchema,
      cafile: CafileSchema,
    }),
    output: z.object({
      host: z.string(),
      port: z.number().int(),
      topic: z.string(),
      count: z.number().int(),
      timedOut: z.boolean(),
      output: z.string(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => output.output,
    async handler(input, ctx) {
      const rawSuffix = input.sysSuffix ?? '#'
      if (typeof rawSuffix !== 'string' || !SYS_SUFFIX_RE.test(rawSuffix.trim())) {
        throw new ToolboxError('invalid-parameter', 'sysSuffix 不合法，例如 #、clients/connected、uptime', {
          field: 'sysSuffix',
        })
      }
      const suffix = rawSuffix.trim()
      const topic = validateTopicFilter(`$SYS/broker/${suffix}`, 'sysSuffix')
      const count = validateCount(input.count, 15, 50)
      const { args, timeoutSec, secrets, host, port } = subArgs(input, topic, count)
      ctx.log(`mosquitto $SYS ${topic} from ${host}:${port}, count=${count}, ${timeoutSec}s`)
      const result = await runSub(args, timeoutSec, secrets)
      const output = redactText(combineOutput(result.stdout, result.stderr), secrets).trim()
      if (result.code !== 0) {
        const message = output || '（逾時內無 $SYS 訊息）'
        throw new ToolboxError(result.code === 27 || output === '' ? 'timeout' : 'protocol-error', message, {
          hint: '確認 broker 已啟用 $SYS、帳密與 ACL 允許訂閱，且 host／port 正確',
          details: {
            host,
            port,
            topic,
            count,
            timeoutSec,
            exitCode: result.code,
            output: limitText(output, 4000).text,
          },
        })
      }
      const timedOut = output === ''
      const text = timedOut ? '（逾時內無 $SYS 訊息）' : output
      const limited = limitText(text, MAX_OUTPUT_CHARS)
      return {
        host,
        port,
        topic,
        count,
        timedOut,
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `$SYS ${topic} from ${host}:${port}: ${timedOut ? 'no message' : `${limited.totalChars} chars`}` +
          (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  const subscribeOnce = defineCommand({
    name: 'mosquitto_subscribe_once',
    title: 'Subscribe to one MQTT topic',
    description:
      'Subscribe to one topic filter (may include +/# wildcards) and stop after the requested message count to ' +
      'verify sensors/ESPHome/Node-RED are publishing to the broker. Subscribe only; never publishes or ' +
      'controls devices. host must be loopback/private IP.',
    input: z.object({
      host: HostSchema,
      topic: z.string().min(1).max(256).describe('Topic filter, e.g. site/+/temp, tele/+/SENSOR, homeassistant/#'),
      count: z.number().int().min(1).max(20).optional().describe('Stop after this many messages, 1-20 (default 1)'),
      qos: z.number().int().min(0).max(2).optional().describe('QoS 0-2 (default 0)'),
      retainedOnly: z
        .boolean()
        .optional()
        .describe('Only receive retained messages (last state left by a device after coming online)'),
      port: PortSchema,
      timeoutSec: TimeoutSchema,
      cafile: CafileSchema,
    }),
    output: z.object({
      host: z.string(),
      port: z.number().int(),
      topic: z.string(),
      qos: z.number().int(),
      count: z.number().int(),
      output: z.string(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => output.output,
    async handler(input, ctx) {
      const topic = validateTopicFilter(input.topic)
      const qos = input.qos ?? 0
      if (!Number.isInteger(qos) || qos < 0 || qos > 2) {
        throw new ToolboxError('invalid-parameter', 'qos 只接受 0、1、2', { field: 'qos' })
      }
      const count = validateCount(input.count, 1, 20)
      const { args, timeoutSec, secrets, host, port } = subArgs(input, topic, count)
      args.push('-q', String(qos))
      if (input.retainedOnly === true) args.push('--retained-only')
      ctx.log(`mosquitto_sub ${topic} from ${host}:${port}, count=${count}, qos=${qos}, ${timeoutSec}s`)
      const result = await runSub(args, timeoutSec, secrets)
      const output = redactText(combineOutput(result.stdout, result.stderr), secrets).trim()
      const stripped = output.replace('[stderr]', '').replace('Timed out', '').trim()
      if (result.code === 27 || stripped === '') {
        throw timeoutResult({ topic, timeoutSec, output, secrets, exitCode: result.code })
      }
      if (result.code !== 0) {
        throw new ToolboxError(
          'protocol-error',
          `mosquitto_sub failed: ${firstRelevantLine(output) || `exit code ${result.code}`}`,
          {
            hint: '確認 broker IP／埠號／帳密、ACL 與 topic filter',
            details: {
              host,
              port,
              topic,
              qos,
              count,
              exitCode: result.code,
              output: limitText(output, 4000).text,
            },
          },
        )
      }
      const limited = limitText(output, MAX_OUTPUT_CHARS)
      return {
        host,
        port,
        topic,
        qos,
        count,
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary: `mosquitto_sub ${topic}: ${limited.totalChars} chars` + (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  const topicMatchCommand = defineCommand({
    name: 'mosquitto_topic_match',
    title: 'Match MQTT topic filter',
    description:
      'Offline check whether a topic filter matches a concrete topic using +/# wildcard rules, e.g. ' +
      'filter=site/+/temp, topic=site/pump1/temp. Never connects to a broker.',
    input: z.object({
      topicFilter: z.string().min(1).max(256).describe('Subscription filter, may contain +/#'),
      topic: z.string().min(1).max(256).describe('Concrete published topic; must not contain wildcards'),
    }),
    output: z.object({
      topicFilter: z.string(),
      topic: z.string(),
      matched: z.boolean(),
      message: z.string(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.message,
    async handler(input, ctx) {
      const topicFilter = validateTopicFilter(input.topicFilter, 'topicFilter')
      const topic = validatePublishTopic(input.topic)
      const matched = topicMatch(topicFilter, topic)
      const message = `filter「${topicFilter}」${matched ? '會' : '不會'}比對到 topic「${topic}」`
      ctx.log(`mosquitto topic match: ${matched}`)
      return { topicFilter, topic, matched, message, summary: message }
    },
  })

  return {
    commands: [version, help, testConfig, checkBroker, brokerSys, subscribeOnce, topicMatchCommand],
    cli,
  }
}
