/**
 * go2rtc 模組：命令定義。
 *
 * 六個工具，與 2026-12-19 的 Python server 同名同語意：
 *   go2rtc_version          CLI 版本，不連線
 *   go2rtc_help             CLI 說明，不啟動服務
 *   go2rtc_api_info         GET /api（版本、revision、RTSP 監聽位址）
 *   go2rtc_list_streams     GET /api/streams（已設定串流清單）
 *   go2rtc_onvif_discover   GET /api/onvif（ONVIF WS-Discovery）
 *   go2rtc_validate_config  以暫時實例驗證 streams 設定（只綁 127.0.0.1）
 *
 * 安全限制寫死：API 只連 loopback／私有／link-local IP，設定只接受
 * rtsp/rtsps/onvif/http/https 來源（不接受 exec/ffmpeg）；不提供 PTZ 或寫入。
 */
import { isIP } from 'node:net'
import { z } from 'zod'
import type { RunToolResult } from '../../core/cli.js'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { cliFailure, firstRelevantLine, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { Go2rtcCli, redact, type Go2rtcValidator } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const MAX_STREAMS = 64
const DEFAULT_BASE_URL = 'http://127.0.0.1:1984'
const ALLOWED_SCHEMES = new Set(['rtsp', 'rtsps', 'onvif', 'http', 'https'])
const API_PATHS = {
  go2rtc_api_info: '/api',
  go2rtc_list_streams: '/api/streams',
  go2rtc_onvif_discover: '/api/onvif',
} as const

const BaseUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .optional()
  .describe('已啟動的 go2rtc API 位址，只允許 loopback／私有 IP（預設 http://127.0.0.1:1984）')
const TimeoutSchema = z
  .number()
  .int()
  .min(3)
  .max(120)
  .optional()
  .describe('逾時秒數 3-120，預設 15')
const StreamsSchema = z
  .record(z.string(), z.string())
  .refine((streams) => {
    const names = Object.keys(streams)
    return names.length >= 1 && names.length <= MAX_STREAMS
  }, `streams 需為 1-${MAX_STREAMS} 筆「名稱 -> URL」的物件`)
  .describe('串流名稱 -> 來源 URL，例如 {"cam1": "rtsp://192.168.1.64:554/stream1"}')

const ApiOutputSchema = z.object({
  baseUrl: z.string(),
  path: z.string(),
  status: z.number().int(),
  body: z.string(),
  truncated: z.boolean(),
  totalChars: z.number().int(),
  durationMs: z.number().int(),
  summary: z.string(),
})

const ValidateOutputSchema = z.object({
  streams: z.array(z.string()),
  output: z.string(),
  truncated: z.boolean(),
  totalChars: z.number().int(),
  durationMs: z.number().int(),
  summary: z.string(),
})

function isPrivateHost(hostname: string): boolean {
  const family = isIP(hostname)
  if (family === 4) {
    const octets = hostname.split('.').map((part) => Number(part))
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
  if (family === 6) {
    const lower = hostname.toLowerCase()
    return (
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    )
  }
  return false
}

function validateBaseUrl(raw: string | undefined): string {
  const base = (raw ?? DEFAULT_BASE_URL).trim()
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new ToolboxError('invalid-parameter', 'base_url 需為 http(s)://IP:port 形式', { field: 'baseUrl' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ToolboxError('invalid-parameter', 'base_url 需為 http(s)://IP:port 形式', { field: 'baseUrl' })
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(hostname)
  if (family === 0) {
    throw new ToolboxError('invalid-parameter', 'base_url 只接受 IP 位址（不接受主機名稱）', {
      field: 'baseUrl',
    })
  }
  if (!isPrivateHost(hostname)) {
    throw new ToolboxError('invalid-parameter', '只允許 loopback／私有 IP 的 go2rtc，不連公網', {
      field: 'baseUrl',
    })
  }
  const port = url.port === '' ? 1984 : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolboxError('invalid-parameter', 'base_url 的埠號不合法', { field: 'baseUrl' })
  }
  const host = family === 6 ? `[${hostname}]` : hostname
  return `${url.protocol}//${host}:${port}`
}

function validateStreams(input: Record<string, string>): Record<string, string> {
  const entries = Object.entries(input)
  if (entries.length === 0 || entries.length > MAX_STREAMS) {
    throw new ToolboxError('invalid-parameter', `streams 需為 1-${MAX_STREAMS} 筆「名稱 -> URL」的物件`, {
      field: 'streams',
    })
  }
  for (const [name, url] of entries) {
    if (name === '' || name.length > 64 || /[\u0000-\u001f]/.test(name)) {
      throw new ToolboxError('invalid-parameter', `串流名稱不合法：${JSON.stringify(name)}`, { field: 'streams' })
    }
    let scheme: string
    try {
      scheme = new URL(url).protocol.replace(/:$/, '').toLowerCase()
    } catch {
      throw new ToolboxError('invalid-parameter', `串流 ${name} 的 URL 不合法`, { field: 'streams' })
    }
    if (!ALLOWED_SCHEMES.has(scheme)) {
      throw new ToolboxError(
        'invalid-parameter',
        `串流 ${name} 的來源 scheme「${scheme}」不允許，只接受 http/https/onvif/rtsps/rtsp` +
          '（不接受 exec/ffmpeg 等可執行指令的來源）',
        { field: 'streams' },
      )
    }
  }
  return input
}

function combineOutput(stdout: string, stderr: string): string {
  const out = stdout.trim()
  const err = stderr.trim()
  if (err === '') return out
  return out === '' ? err : `${out}\n[stderr]\n${err}`
}

export interface Go2rtcModuleOptions {
  cliPath?: string
  runner?: ToolRunner
  validator?: Go2rtcValidator
  /** 測試注入點；預設 globalThis.fetch。 */
  fetcher?: typeof fetch
}

export interface Go2rtcModule {
  commands: CommandDefinition[]
  cli: Go2rtcCli
}

export function createGo2rtcModule(options: Go2rtcModuleOptions = {}): Go2rtcModule {
  const cli = new Go2rtcCli(options)
  const fetcher = options.fetcher ?? globalThis.fetch

  async function simpleRun(args: string[], timeoutSec: number, action: string): Promise<RunToolResult> {
    const result = await cli.run(args, { timeoutMs: timeoutSec * 1000, allowNonZeroExit: true })
    if (result.code !== 0) throw cliFailure(result, action, timeoutSec)
    return result
  }

  async function apiGet(baseUrl: string, pathName: string, timeoutSec: number) {
    const startedAt = Date.now()
    let response: Response
    try {
      response = await fetcher(`${baseUrl}${pathName}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutSec * 1000),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('connect-failed', `連不上 ${baseUrl}${pathName}：${message}`, {
        hint: 'go2rtc 是否已啟動？確認 base_url 的 IP 與埠號',
        details: { baseUrl, path: pathName },
      })
    }
    const body = redact(await response.text()).trim()
    const durationMs = Date.now() - startedAt
    if (!response.ok) {
      throw new ToolboxError('protocol-error', `go2rtc GET ${pathName} failed: HTTP ${response.status}`, {
        details: { baseUrl, path: pathName, status: response.status, body: body.slice(0, 4000) },
      })
    }
    return { body, durationMs }
  }

  function apiCommand(name: keyof typeof API_PATHS) {
    const pathName = API_PATHS[name]
    return defineCommand({
      name,
      title:
        name === 'go2rtc_api_info'
          ? 'go2rtc API info'
          : name === 'go2rtc_list_streams'
            ? 'List go2rtc streams'
            : 'Discover ONVIF devices via go2rtc',
      description:
        name === 'go2rtc_api_info'
          ? 'Read an already running go2rtc instance\'s GET /api: version, revision and RTSP listen address. ' +
            'Confirms the service is up. base_url must be a loopback/private IP URL (default http://127.0.0.1:1984).'
          : name === 'go2rtc_list_streams'
            ? 'Read an already running go2rtc instance\'s GET /api/streams: configured streams, producers and ' +
              'current consumers. Passwords in URLs are masked. base_url must be loopback/private IP only.'
            : 'Trigger ONVIF device discovery via an already running go2rtc instance\'s GET /api/onvif ' +
              '(WS-Discovery multicast) to find cameras on the local subnet. Run it on a host on the same LAN. ' +
              'base_url must be loopback/private IP only.',
      input: z.object({
        baseUrl: BaseUrlSchema,
        timeoutSec: TimeoutSchema,
      }),
      output: ApiOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      render: (output) => output.body,
      async handler(input, ctx) {
        const baseUrl = validateBaseUrl(input.baseUrl)
        const timeoutSec = input.timeoutSec ?? 15
        ctx.log(`go2rtc GET ${baseUrl}${pathName} (${timeoutSec}s)`)
        const result = await apiGet(baseUrl, pathName, timeoutSec)
        const limited = limitText(result.body, MAX_OUTPUT_CHARS)
        return {
          baseUrl,
          path: pathName,
          status: 200,
          body: limited.text,
          truncated: limited.truncated,
          totalChars: limited.totalChars,
          durationMs: result.durationMs,
          summary: `go2rtc GET ${pathName} from ${baseUrl} ok (${limited.totalChars} chars)` +
            (limited.truncated ? ' (truncated)' : ''),
        }
      },
    })
  }

  const version = defineCommand({
    name: 'go2rtc_version',
    title: 'go2rtc version',
    description: 'Return the go2rtc version (go2rtc -version) without connecting to any device.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await simpleRun(['-version'], 15, 'go2rtc -version')
      const output = redact(combineOutput(result.stdout, result.stderr))
      const line = firstRelevantLine(output)
      if (line === '') {
        throw new ToolboxError('protocol-error', 'go2rtc -version returned no version string', {
          details: { stderr: redact(result.stderr.trim()) },
        })
      }
      ctx.log(`go2rtc version: ${line}`)
      return { version: line, summary: line }
    },
  })

  const help = defineCommand({
    name: 'go2rtc_help',
    title: 'go2rtc help',
    description: 'Return the go2rtc --help text. Only displays help; never starts a service.',
    input: z.object({}),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await simpleRun(['--help'], 15, 'go2rtc --help')
      const limited = limitText(redact(combineOutput(result.stdout, result.stderr)), MAX_OUTPUT_CHARS)
      ctx.log(`go2rtc help: ${limited.totalChars} chars`)
      return { text: limited.text, summary: `go2rtc help (${limited.totalChars} chars)` }
    },
  })

  const apiInfo = apiCommand('go2rtc_api_info')
  const listStreams = apiCommand('go2rtc_list_streams')
  const onvifDiscover = apiCommand('go2rtc_onvif_discover')

  const validateConfig = defineCommand({
    name: 'go2rtc_validate_config',
    title: 'Validate go2rtc streams config',
    description:
      'Validate whether streams config loads correctly using a temporary go2rtc instance bound to 127.0.0.1 ' +
      'that is stopped immediately afterwards, and return the loaded stream list. Only rtsp/rtsps/onvif/http/https ' +
      'sources are accepted (no exec/ffmpeg sources). It does not pull video or control any camera.',
    input: z.object({
      streams: StreamsSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: ValidateOutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.output,
    async handler(input, ctx) {
      const streams = validateStreams(input.streams)
      const timeoutSec = input.timeoutSec ?? 15
      ctx.log(`go2rtc validate ${Object.keys(streams).length} stream(s) via temporary instance`)
      const result = await cli.validate(streams, timeoutSec)
      const outputText = `設定載入成功，串流清單：\n${redact(result.body).trim()}`
      const limited = limitText(outputText, MAX_OUTPUT_CHARS)
      return {
        streams: Object.keys(streams),
        output: limited.text,
        truncated: limited.truncated,
        totalChars: limited.totalChars,
        durationMs: result.durationMs,
        summary:
          `go2rtc config ok: ${Object.keys(streams).length} stream(s) ` +
          `(${limited.totalChars} chars)` + (limited.truncated ? ' (truncated)' : ''),
      }
    },
  })

  return { commands: [version, help, apiInfo, listStreams, onvifDiscover, validateConfig], cli }
}
