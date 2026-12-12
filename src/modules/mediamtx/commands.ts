/**
 * mediamtx 模組：命令定義。
 *
 * 八個工具，全部唯讀，與 2026-12-11 的預覽版對齊：
 *   mediamtx_version              回傳 CLI 版本，不需 server 在跑
 *   mediamtx_help                 回傳 CLI --help，不需 server 在跑
 *   mediamtx_validate_config      驗證 .yml／.yaml 設定檔，不啟動 server
 *   mediamtx_list_paths           讀取所有串流路徑的即時狀態
 *   mediamtx_get_path             讀取單一路徑的即時狀態
 *   mediamtx_list_recordings      讀取錄影清單
 *   mediamtx_get_global_config    讀取目前生效的全域設定
 *   mediamtx_list_path_configs    讀取設定檔中的路徑設定
 *
 * API 類工具只送 HTTP GET，不新增／修改／刪除任何東西。來源 URL 可能夾帶
 * 攝影機帳密，所有回傳資料在離開前都會把 userinfo 遮蔽成 ***:***@。
 */
import { statSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { DEFAULT_API_ADDRESS, MediamtxApi, type MediamtxApiOptions, redactCredentials } from './api.js'
import { MediamtxCli, type MediamtxCliOptions, type MediamtxRunResult } from './cli.js'

const ItemSchema = z.record(z.string(), z.unknown())
const TimeoutSchema = z
  .number()
  .int()
  .min(1)
  .max(30)
  .optional()
  .describe('Timeout in seconds (default 10, max 30)')
const ApiAddressSchema = z
  .string()
  .min(1)
  .max(255)
  .optional()
  .describe(`MediaMTX control API address host:port (default ${DEFAULT_API_ADDRESS})`)

const MAX_JSON_RENDER = 20_000

function timeoutError(action: string, seconds: number): ToolboxError {
  return new ToolboxError('timeout', `${action} did not finish within ${seconds} s`, {
    hint: 'check MEDIAMTX_BIN and the configuration file path',
  })
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? ''
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolboxError('protocol-error', `${label} is not a JSON object`)
  }
  return value as Record<string, unknown>
}

interface ListPayload {
  items: Record<string, unknown>[]
  itemCount: number
  pageCount: number
}

function listPayload(value: unknown, label: string): ListPayload {
  const record = asRecord(value, label)
  if (!Array.isArray(record.items)) {
    throw new ToolboxError('protocol-error', `${label} does not contain an items array`)
  }
  const items = record.items
    .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => redactCredentials(entry))
  const itemCount = typeof record.itemCount === 'number' ? record.itemCount : items.length
  const pageCount = typeof record.pageCount === 'number' ? record.pageCount : 1
  return { items, itemCount, pageCount }
}

function pretty(value: unknown): string {
  const text = JSON.stringify(value, null, 2)
  return text.length > MAX_JSON_RENDER ? `${text.slice(0, MAX_JSON_RENDER)}\n... (truncated)` : text
}

function pathLine(item: Record<string, unknown>): string {
  const name = typeof item.name === 'string' ? item.name : '?'
  const ready = item.ready === true || item.available === true || item.online === true
  const readers = Array.isArray(item.readers) ? item.readers.length : 0
  const source = typeof item.source === 'string' && item.source !== '' ? item.source : '—'
  const bytes = typeof item.bytesReceived === 'number' ? `${item.bytesReceived} B` : '—'
  return `${name}\t${ready ? 'ready' : 'down'}\t${source}\t${readers} reader(s)\t${bytes}`
}

function pathConfigLine(item: Record<string, unknown>): string {
  const name = typeof item.name === 'string' ? item.name : '?'
  const source = typeof item.source === 'string' && item.source !== '' ? item.source : '—'
  return `${name}\t${source}\t${item.record === true ? 'record' : ''}`
}

function cliFailure(result: MediamtxRunResult, action: string): ToolboxError {
  const detail = firstLine(result.stderr) || firstLine(result.stdout) || `exit code ${result.exitCode}`
  return new ToolboxError('internal', `${action} failed: ${detail}`, {
    details: { exitCode: result.exitCode, stderr: result.stderr.trim() },
  })
}

export interface MediamtxModuleOptions {
  cli?: MediamtxCliOptions
  api?: MediamtxApiOptions
}

export interface MediamtxModule {
  commands: CommandDefinition[]
  cli: MediamtxCli
  api: MediamtxApi
}

export function createMediamtxModule(options: MediamtxModuleOptions = {}): MediamtxModule {
  const cli = new MediamtxCli(options.cli)
  const api = new MediamtxApi(options.api)

  const version = defineCommand({
    name: 'mediamtx_version',
    title: 'MediaMTX version',
    description:
      'Return the installed MediaMTX version (mediamtx --version) without starting a server or connecting to any camera. ' +
      'Use it as the safest first check that the executable is present and runnable.',
    input: z.object({}),
    output: z.object({ version: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['--version'], 15, ctx.signal)
      if (result.timedOut) throw timeoutError('mediamtx --version', 15)
      if (result.exitCode !== 0) throw cliFailure(result, 'mediamtx --version')
      const value = firstLine(result.stdout).trim()
      if (value === '') {
        throw new ToolboxError('protocol-error', 'mediamtx --version returned no version string', {
          details: { stderr: result.stderr.trim() },
        })
      }
      return { version: value, summary: `MediaMTX ${value}` }
    },
  })

  const help = defineCommand({
    name: 'mediamtx_help',
    title: 'MediaMTX CLI help',
    description:
      'Return the MediaMTX --help text without starting a server. Useful to confirm that the installed ' +
      'executable supports --validate-conf before validating a config file.',
    input: z.object({}),
    output: z.object({ help: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.help,
    async handler(_input, ctx) {
      const result = await cli.run(['--help'], 15, ctx.signal)
      if (result.timedOut) throw timeoutError('mediamtx --help', 15)
      if (result.exitCode !== 0) throw cliFailure(result, 'mediamtx --help')
      const text = result.stdout.trim()
      return { help: text, summary: `MediaMTX help (${text.split(/\r?\n/).length} lines)` }
    },
  })

  const validateConfig = defineCommand({
    name: 'mediamtx_validate_config',
    title: 'Validate a MediaMTX configuration file',
    description:
      'Validate a local MediaMTX .yml/.yaml configuration file (mediamtx --validate-conf=<path>). ' +
      'This only reads the file: it does not start a server and does not connect to any camera. ' +
      'Returns valid=false with the CLI output when the file is invalid; a missing file or wrong extension is rejected before running.',
    input: z.object({
      configPath: z.string().min(1).max(1024).describe('Absolute or relative path to a .yml/.yaml file'),
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      ok: z.boolean(),
      configPath: z.string(),
      valid: z.boolean(),
      exitCode: z.number().int().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => {
      const details = [output.stdout.trim(), output.stderr.trim()].filter((line) => line !== '').join('\n')
      return details === '' ? output.summary : `${output.summary}\n\n${details}`
    },
    async handler(input, ctx) {
      const resolved = path.resolve(input.configPath)
      if (!/\.(ya?ml)$/i.test(resolved)) {
        throw new ToolboxError('invalid-parameter', 'configPath must end with .yml or .yaml', {
          field: 'configPath',
        })
      }
      let isFile = false
      try {
        isFile = statSync(resolved).isFile()
      } catch {
        /* 落到下面的 not-found */
      }
      if (!isFile) {
        throw new ToolboxError('not-found', `configuration file not found: ${resolved}`, { field: 'configPath' })
      }
      const timeoutSec = input.timeoutSec ?? 10
      const result = await cli.run([`--validate-conf=${resolved}`], timeoutSec, ctx.signal)
      if (result.timedOut) throw timeoutError('mediamtx --validate-conf', timeoutSec)
      const valid = result.exitCode === 0
      const detail = firstLine(valid ? result.stdout : result.stderr) || firstLine(result.stdout)
      return {
        ok: true,
        configPath: resolved,
        valid,
        exitCode: result.exitCode,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        durationMs: result.durationMs,
        summary: valid
          ? `${path.basename(resolved)} is a valid MediaMTX configuration`
          : `${path.basename(resolved)} is not valid${detail === '' ? '' : `: ${detail}`}`,
      }
    },
  })

  const listPaths = defineCommand({
    name: 'mediamtx_list_paths',
    title: 'List MediaMTX paths',
    description:
      'List every stream path known to a running MediaMTX instance: name, ready/available state, source URL, reader count and bytes received. ' +
      'Read-only HTTP GET against the control API; requires MediaMTX to be running with api: true. ' +
      'Credentials embedded in source URLs are redacted to ***:*** before they are returned.',
    input: z.object({ apiAddress: ApiAddressSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      ok: z.boolean(),
      apiAddress: z.string(),
      url: z.string(),
      itemCount: z.number().int(),
      pageCount: z.number().int(),
      items: z.array(ItemSchema),
      durationMs: z.number().int(),
      redacted: z.boolean(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => {
      const rows = output.items.slice(0, 50).map((item) => pathLine(item))
      const more = output.items.length > rows.length ? `\n... ${output.items.length - rows.length} more` : ''
      return rows.length === 0 ? output.summary : `${output.summary}\n\nname\tstate\tsource\treaders\treceived\n${rows.join('\n')}${more}`
    },
    async handler(input, ctx) {
      const response = await api.get('v3/paths/list', {
        apiAddress: input.apiAddress,
        timeoutSec: input.timeoutSec,
        signal: ctx.signal,
      })
      const payload = listPayload(response.data, 'v3/paths/list')
      return {
        ok: true,
        apiAddress: response.apiAddress,
        url: response.url,
        itemCount: payload.itemCount,
        pageCount: payload.pageCount,
        items: payload.items,
        durationMs: response.durationMs,
        redacted: true,
        summary: `${payload.itemCount} path(s) on ${response.apiAddress} in ${response.durationMs} ms`,
      }
    },
  })

  const getPath = defineCommand({
    name: 'mediamtx_get_path',
    title: 'Get one MediaMTX path',
    description:
      'Read the live state of a single MediaMTX path: ready state, source, tracks, readers and traffic counters. ' +
      'Read-only HTTP GET; requires MediaMTX to be running with api: true. Credentials in the source URL are redacted.',
    input: z.object({
      name: z.string().min(1).max(256).describe('Path name, for example cam1'),
      apiAddress: ApiAddressSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      ok: z.boolean(),
      name: z.string(),
      apiAddress: z.string(),
      url: z.string(),
      path: ItemSchema,
      durationMs: z.number().int(),
      redacted: z.boolean(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => `${output.summary}\n\n${pretty(output.path)}`,
    async handler(input, ctx) {
      const name = input.name.trim()
      if (name === '') {
        throw new ToolboxError('invalid-parameter', 'name must not be empty', { field: 'name' })
      }
      const response = await api.get(`v3/paths/get/${encodeURIComponent(name)}`, {
        apiAddress: input.apiAddress,
        timeoutSec: input.timeoutSec,
        signal: ctx.signal,
      })
      const pathState = redactCredentials(asRecord(response.data, `path ${JSON.stringify(name)}`))
      const ready = pathState.ready === true || pathState.available === true || pathState.online === true
      const readers = Array.isArray(pathState.readers) ? pathState.readers.length : 0
      return {
        ok: true,
        name,
        apiAddress: response.apiAddress,
        url: response.url,
        path: pathState,
        durationMs: response.durationMs,
        redacted: true,
        summary: `path ${name} is ${ready ? 'ready' : 'not ready'} with ${readers} reader(s) on ${response.apiAddress}`,
      }
    },
  })

  const listRecordings = defineCommand({
    name: 'mediamtx_list_recordings',
    title: 'List MediaMTX recordings',
    description:
      'List the recordings known to a running MediaMTX instance, including per-path segments with start time, duration and size. ' +
      'Read-only HTTP GET; requires MediaMTX to be running with api: true.',
    input: z.object({ apiAddress: ApiAddressSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      ok: z.boolean(),
      apiAddress: z.string(),
      url: z.string(),
      itemCount: z.number().int(),
      pageCount: z.number().int(),
      items: z.array(ItemSchema),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) =>
      output.items.length === 0
        ? output.summary
        : `${output.summary}\n\n${pretty(output.items)}`,
    async handler(input, ctx) {
      const response = await api.get('v3/recordings/list', {
        apiAddress: input.apiAddress,
        timeoutSec: input.timeoutSec,
        signal: ctx.signal,
      })
      const payload = listPayload(response.data, 'v3/recordings/list')
      return {
        ok: true,
        apiAddress: response.apiAddress,
        url: response.url,
        itemCount: payload.itemCount,
        pageCount: payload.pageCount,
        items: payload.items,
        durationMs: response.durationMs,
        summary: `${payload.itemCount} recording path(s) on ${response.apiAddress} in ${response.durationMs} ms`,
      }
    },
  })

  const getGlobalConfig = defineCommand({
    name: 'mediamtx_get_global_config',
    title: 'Get the MediaMTX global config',
    description:
      'Read the global configuration currently used by a running MediaMTX instance (log level, timeouts, queue sizes, API flags). ' +
      'Read-only HTTP GET; requires MediaMTX to be running with api: true. Strings that contain credentials are redacted.',
    input: z.object({ apiAddress: ApiAddressSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      ok: z.boolean(),
      apiAddress: z.string(),
      url: z.string(),
      config: ItemSchema,
      durationMs: z.number().int(),
      redacted: z.boolean(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => `${output.summary}\n\n${pretty(output.config)}`,
    async handler(input, ctx) {
      const response = await api.get('v3/config/global/get', {
        apiAddress: input.apiAddress,
        timeoutSec: input.timeoutSec,
        signal: ctx.signal,
      })
      const config = redactCredentials(asRecord(response.data, 'v3/config/global/get'))
      return {
        ok: true,
        apiAddress: response.apiAddress,
        url: response.url,
        config,
        durationMs: response.durationMs,
        redacted: true,
        summary: `global config from ${response.apiAddress} (${Object.keys(config).length} keys)`,
      }
    },
  })

  const listPathConfigs = defineCommand({
    name: 'mediamtx_list_path_configs',
    title: 'List MediaMTX path configs',
    description:
      'List the path definitions from the MediaMTX configuration (source URL, record flag and related settings). ' +
      'Read-only HTTP GET; requires MediaMTX to be running with api: true. ' +
      'Camera credentials embedded in source URLs are redacted to ***:***; read mediamtx.yml locally if you need the real values.',
    input: z.object({ apiAddress: ApiAddressSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      ok: z.boolean(),
      apiAddress: z.string(),
      url: z.string(),
      itemCount: z.number().int(),
      pageCount: z.number().int(),
      items: z.array(ItemSchema),
      durationMs: z.number().int(),
      redacted: z.boolean(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => {
      const rows = output.items.slice(0, 50).map((item) => pathConfigLine(item))
      const more = output.items.length > rows.length ? `\n... ${output.items.length - rows.length} more` : ''
      return rows.length === 0
        ? output.summary
        : `${output.summary}\n\nname\tsource\trecord\n${rows.join('\n')}${more}`
    },
    async handler(input, ctx) {
      const response = await api.get('v3/config/paths/list', {
        apiAddress: input.apiAddress,
        timeoutSec: input.timeoutSec,
        signal: ctx.signal,
      })
      const payload = listPayload(response.data, 'v3/config/paths/list')
      return {
        ok: true,
        apiAddress: response.apiAddress,
        url: response.url,
        itemCount: payload.itemCount,
        pageCount: payload.pageCount,
        items: payload.items,
        durationMs: response.durationMs,
        redacted: true,
        summary: `${payload.itemCount} path config(s) on ${response.apiAddress} (credentials redacted)`,
      }
    },
  })

  return {
    commands: [version, help, validateConfig, listPaths, getPath, listRecordings, getGlobalConfig, listPathConfigs],
    cli,
    api,
  }
}
