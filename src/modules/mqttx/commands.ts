/**
 * mqttx 模块：命令定义。
 *
 * 四个工具，对齐 2026-12-10 预览版，只做发布、单次订阅与 CLI 自检：
 *   mqttx_version          返回 CLI 版本，不连线
 *   mqttx_help             返回 CLI --help，不连线
 *   mqttx_publish          向 broker 发布一则有上限的讯息
 *   mqttx_subscribe_once   订阅一个主题，收到讯息或逾时后结束
 *
 * 刻意不包 bench / simulate / update / check：这些会大量发送或对外下载，
 * 不适合由 Agent 随手调用。这期只挂 MCP，面板之后再加。
 */
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { MQTT_VERSIONS, MqttxCli, type MqttVersion, type MqttxCliOptions, type MqttxRunResult } from './cli.js'

const VersionSchema = z.enum([...MQTT_VERSIONS])

const MAX_MESSAGE_LEN = 4096
const DEFAULT_PUBLISH_TIMEOUT_SEC = 15
const DEFAULT_SUBSCRIBE_TIMEOUT_SEC = 10
const MAX_TIMEOUT_SEC = 30

interface EndpointInput {
  host?: string | undefined
  port?: number | undefined
  mqttVersion?: MqttVersion | undefined
  username?: string | undefined
  password?: string | undefined
}

function endpointArgs(input: EndpointInput, version: MqttVersion): string[] {
  const args = [
    '-h',
    input.host ?? 'localhost',
    '-p',
    String(input.port ?? 1883),
    '-V',
    version,
    // 连不上就失败，不要无限重连把一次呼叫拖成数分钟。
    '--maximum-reconnect-times',
    '0',
  ]
  if (input.username) args.push('-u', input.username)
  if (input.password) args.push('-P', input.password)
  return args
}

/** timeout(s) 已经在 schema 限制 1..30；这里只负责换算成毫秒与预设值。 */
function timeoutOf(value: number | undefined, fallback: number): number {
  return Math.min(MAX_TIMEOUT_SEC, value ?? fallback)
}

function failure(result: MqttxRunResult, action: string, timeoutSec: number): ToolboxError {
  const text = result.stderr.trim()
  const marker = /✖\s*Error/u.test(text) || /Error:/i.test(text)
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const errorLine = lines.find((line) => /✖|Error:/i.test(line)) ?? lines[0] ?? `exit code ${result.exitCode}`
  if (marker) {
    const looksNetwork = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|Connection closed|connect/i.test(text)
    return new ToolboxError(looksNetwork ? 'connect-failed' : 'protocol-error', `${action} failed: ${errorLine}`, {
      details: { exitCode: result.exitCode, stderr: text },
    })
  }
  if (result.timedOut) {
    return new ToolboxError('timeout', `${action} timed out after ${timeoutSec} s`, {
      details: { exitCode: result.exitCode, stderr: text },
      hint: 'check the broker address and whether it is reachable from this machine',
    })
  }
  return new ToolboxError('internal', `${action} failed: ${errorLine}`, {
    details: { exitCode: result.exitCode, stderr: text },
  })
}

/** CLI 以 `received_at:` 开头输出每则讯息；用这个标记切块，保留原始内容。 */
function splitMessages(stdout: string): string[] {
  return stdout
    .split(/(?=received_at:)/)
    .slice(1)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

export interface MqttxModuleOptions extends MqttxCliOptions {}

export interface MqttxModule {
  commands: CommandDefinition[]
  cli: MqttxCli
}

export function createMqttxModule(options: MqttxModuleOptions = {}): MqttxModule {
  const cli = new MqttxCli(options)

  const version = defineCommand({
    name: 'mqttx_version',
    title: 'MQTTX CLI version',
    description:
      'Return the MQTTX CLI version (mqttx --version) without connecting to any broker. ' +
      'Use it as the safest first check that the CLI is installed and runnable.',
    input: z.object({}),
    output: z.object({
      version: z.string(),
      changelog: z.string().nullable().describe('Changelog URL printed by the CLI, when present'),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['--version'], 15, ctx.signal)
      if (!result.ok) throw failure(result, 'mqttx --version', 15)
      const [first, second] = result.stdout.trim().split(/\r?\n/)
      const value = first?.trim() ?? ''
      if (value === '') {
        throw new ToolboxError('protocol-error', 'mqttx --version returned no version string', {
          details: { stderr: result.stderr.trim() },
        })
      }
      const changelog = second?.trim() ?? ''
      return {
        version: value,
        changelog: changelog === '' ? null : changelog,
        summary: `MQTTX CLI ${value}${changelog === '' ? '' : ` (${changelog})`}`,
      }
    },
  })

  const help = defineCommand({
    name: 'mqttx_help',
    title: 'MQTTX CLI help',
    description:
      'Return the MQTTX CLI --help text without connecting to any broker. ' +
      'Useful when a command fails and you need to confirm the installed CLI supports a flag.',
    input: z.object({}),
    output: z.object({
      help: z.string(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.help,
    async handler(_input, ctx) {
      const result = await cli.run(['--help'], 15, ctx.signal)
      if (!result.ok) throw failure(result, 'mqttx --help', 15)
      const text = result.stdout.trim()
      return {
        help: text,
        summary: `MQTTX CLI help (${text.split(/\r?\n/).length} lines)`,
      }
    },
  })

  const publish = defineCommand({
    name: 'mqttx_publish',
    title: 'Publish one MQTT message',
    description:
      'Publish a single message to a broker topic with the MQTTX CLI. Publishes only, never subscribes. ' +
      'Defaults to localhost:1883, QoS 0 and MQTT 3.1.1 (best compatibility with field devices); pass mqttVersion "5.0" for newer brokers. ' +
      'Publish topics must not contain the wildcards # or +, and the payload is capped at 4096 characters. ' +
      'Credentials are forwarded to the CLI but never echoed back. ' +
      'Be careful with topics that control gates, locks or alarms: verify the topic and payload before publishing.',
    input: z.object({
      host: z.string().min(1).optional().describe('Broker host (default localhost)'),
      port: z.number().int().min(1).max(65535).optional().describe('Broker TCP port (default 1883)'),
      topic: z.string().min(1).describe('Publish topic; wildcards # and + are rejected'),
      message: z.string().max(MAX_MESSAGE_LEN).describe('Message payload, at most 4096 characters'),
      qos: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe('QoS 0/1/2 (default 0)'),
      mqttVersion: VersionSchema.optional().describe('MQTT version 3.1.1 (default), 5.0 or 3.1'),
      username: z.string().optional().describe('Optional broker username'),
      password: z.string().optional().describe('Optional broker password; never returned in the result'),
      timeoutSec: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SEC)
        .optional()
        .describe(`Timeout in seconds (default ${DEFAULT_PUBLISH_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC})`),
    }),
    output: z.object({
      ok: z.boolean(),
      topic: z.string(),
      host: z.string(),
      port: z.number().int(),
      qos: z.number().int(),
      mqttVersion: VersionSchema,
      exitCode: z.number().int().nullable(),
      durationMs: z.number().int(),
      stdout: z.string(),
      stderr: z.string(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    render: (output) => output.summary,
    async handler(input, ctx) {
      if (/[#+]/.test(input.topic)) {
        throw new ToolboxError('invalid-parameter', 'publish topic must not contain the wildcards # or +', {
          field: 'topic',
          hint: 'wildcards are only valid when subscribing; publish to a concrete topic',
        })
      }
      const host = input.host ?? 'localhost'
      const port = input.port ?? 1883
      const qos = input.qos ?? 0
      const mqttVersion = input.mqttVersion ?? cli.defaultVersion
      const timeoutSec = timeoutOf(input.timeoutSec, DEFAULT_PUBLISH_TIMEOUT_SEC)
      const args = [
        'pub',
        ...endpointArgs({ host, port, mqttVersion, username: input.username, password: input.password }, mqttVersion),
        '-t',
        input.topic,
        '-m',
        input.message,
        '-q',
        String(qos),
      ]
      const result = await cli.run(args, timeoutSec, ctx.signal)
      if (!result.ok) throw failure(result, `publish to ${input.topic}`, timeoutSec)
      return {
        ok: true,
        topic: input.topic,
        host,
        port,
        qos,
        mqttVersion,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        summary: `published ${input.message.length} char(s) to ${input.topic} on ${host}:${port} (qos ${qos}, MQTT ${mqttVersion}) in ${result.durationMs} ms`,
      }
    },
  })

  const subscribeOnce = defineCommand({
    name: 'mqttx_subscribe_once',
    title: 'Subscribe once and return messages',
    description:
      'Subscribe to a topic with the MQTTX CLI, wait until a message arrives or the timeout passes, then return what was received. ' +
      'Subscribes only, never publishes. The topic may use the wildcards # and +. ' +
      'A timeout is a normal end, not an error: check received/timedOut to tell "no message in the window" from a broker failure. ' +
      'Defaults to localhost:1883 and MQTT 3.1.1; credentials are never echoed back. ' +
      `Subscribe window is ${DEFAULT_SUBSCRIBE_TIMEOUT_SEC} s by default, max ${MAX_TIMEOUT_SEC} s.`,
    input: z.object({
      host: z.string().min(1).optional().describe('Broker host (default localhost)'),
      port: z.number().int().min(1).max(65535).optional().describe('Broker TCP port (default 1883)'),
      topic: z.string().min(1).describe('Topic filter to subscribe to; wildcards # and + are allowed'),
      mqttVersion: VersionSchema.optional().describe('MQTT version 3.1.1 (default), 5.0 or 3.1'),
      username: z.string().optional().describe('Optional broker username'),
      password: z.string().optional().describe('Optional broker password; never returned in the result'),
      timeoutSec: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SEC)
        .optional()
        .describe(`How long to wait in seconds (default ${DEFAULT_SUBSCRIBE_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC})`),
    }),
    output: z.object({
      ok: z.boolean(),
      topic: z.string(),
      host: z.string(),
      port: z.number().int(),
      mqttVersion: VersionSchema,
      received: z.number().int().describe('Number of messages seen during the window'),
      timedOut: z.boolean().describe('True when the window closed without the CLI exiting on its own'),
      messages: z.array(z.string()).describe('Raw message blocks as printed by the CLI'),
      stdout: z.string(),
      stderr: z.string(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) =>
      `${output.summary}${output.messages.length === 0 ? '' : `\n\n${output.messages.join('\n---\n')}`}`,
    async handler(input, ctx) {
      const host = input.host ?? 'localhost'
      const port = input.port ?? 1883
      const mqttVersion = input.mqttVersion ?? cli.defaultVersion
      const timeoutSec = timeoutOf(input.timeoutSec, DEFAULT_SUBSCRIBE_TIMEOUT_SEC)
      const args = [
        'sub',
        ...endpointArgs({ host, port, mqttVersion, username: input.username, password: input.password }, mqttVersion),
        '-t',
        input.topic,
      ]
      const result = await cli.run(args, timeoutSec, ctx.signal)
      const messages = splitMessages(result.stdout)
      const errored = /✖\s*Error/u.test(result.stderr) || /Error:/i.test(result.stderr)
      // sub 会一直等讯息：把逾时视为正常结束，回传等待期间收到的内容。
      if (!result.ok && !(result.timedOut && !errored)) {
        throw failure(result, `subscribe to ${input.topic}`, timeoutSec)
      }
      const window = result.timedOut ? `${timeoutSec} s` : `${result.durationMs} ms`
      const summary = messages.length === 0
        ? `subscribed to ${input.topic}; no message within ${window}`
        : `subscribed to ${input.topic}; ${messages.length} message(s) within ${window}`
      return {
        ok: true,
        topic: input.topic,
        host,
        port,
        mqttVersion,
        received: messages.length,
        timedOut: result.timedOut,
        messages,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        durationMs: result.durationMs,
        summary,
      }
    },
  })

  return { commands: [version, help, publish, subscribeOnce], cli }
}
