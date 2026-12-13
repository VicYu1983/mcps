/**
 * mediamtx 模組：命令定義。
 *
 * 九個唯讀工具，與 2026-12-11 的預覽版對齊：
 *   mediamtx_version              回傳 CLI 版本，不需 server 在跑
 *   mediamtx_help                 回傳 CLI --help，不需 server 在跑
 *   mediamtx_validate_config      驗證 .yml／.yaml 設定檔，不啟動 server
 *   mediamtx_list_paths           讀取所有串流路徑的即時狀態
 *   mediamtx_get_path             讀取單一路徑的即時狀態
 *   mediamtx_list_recordings      讀取錄影清單
 *   mediamtx_list_recording_files 掃本機錄影目錄，列出硬碟上的片段（回放用）
 *   mediamtx_get_global_config    讀取目前生效的全域設定
 *   mediamtx_list_path_configs    讀取設定檔中的路徑設定
 *
 * 另有三個面板限定工具（不掛 MCP）：
 *   mediamtx_write_config   只把結構化欄位產生為 YAML，寫進受管目錄，寫入前一定先驗證
 *   mediamtx_stop_path      先 GET 快照路徑設定，再 DELETE 執行期路徑（斷開來源、錄影停止）
 *   mediamtx_resume_path    把停止時的快照 POST 回 v3/config/paths/add
 *
 * 停止／恢復是唯一會改動執行期狀態的 API 呼叫，而且只存在模組記憶體裡：
 * 快照含原始來源（可能夾帶攝影機帳密），只留在伺服器端、絕不回傳；
 * MediaMTX 重啟後快照失效，設定檔中定義的路徑本來就會自動回來。
 * 其餘 API 工具仍只送 HTTP GET，所有回傳資料離開前都遮蔽成 ***:***@。
 */
import { statSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import {
  DEFAULT_API_ADDRESS,
  MediamtxApi,
  type MediamtxApiOptions,
  normalizeApiAddress,
  redactCredentials,
} from './api.js'
import { MediamtxCli, type MediamtxCliOptions, type MediamtxRunResult } from './cli.js'
import { resolveConfigDir, writeConfigFile } from './config-writer.js'
import {
  MEDIA_URL_PREFIX,
  resolveRecordingsDir,
  scanRecordings,
  type RecordingFile,
} from './recordings.js'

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

const RecordingFileSchema = z.object({
  pathName: z.string(),
  fileName: z.string(),
  start: z.string().nullable(),
  durationSec: z.number().nullable(),
  bytes: z.number().int(),
  modifiedAt: z.string(),
  urlPath: z.string(),
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

const ConfigPathSchema = z.object({
  name: z.string().min(1).max(64).describe('Path name, for example cam1'),
  source: z
    .string()
    .min(1)
    .max(2048)
    .describe('rtsp:// or rtsps:// source URL, or "publisher" to accept a publisher'),
  record: z.boolean().optional().describe('Record this path continuously (default false)'),
  sourceOnDemand: z.boolean().optional().describe('Connect to the source only when a reader is present'),
})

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

function sourceLabel(value: unknown): string {
  if (typeof value === 'string' && value !== '') return value
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const type = typeof record.type === 'string' && record.type !== '' ? record.type : null
    const id = typeof record.id === 'string' && record.id !== '' ? record.id : null
    if (type && id) return `${type} (${id})`
    if (type) return type
  }
  return '—'
}

function pathLine(item: Record<string, unknown>): string {
  const name = typeof item.name === 'string' ? item.name : '?'
  const ready = item.ready === true || item.available === true || item.online === true
  const readers = Array.isArray(item.readers) ? item.readers.length : 0
  const source = sourceLabel(item.source)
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
  /** 面板產生器可寫入的目錄；預設 data/mediamtx，或環境變數 MEDIAMTX_CONFIG_DIR。 */
  configDir?: string
  /** 錄影回放讀取的目錄；預設 recordings，或環境變數 MEDIAMTX_RECORDINGS_DIR。 */
  recordingsDir?: string
}

export interface MediamtxModule {
  commands: CommandDefinition[]
  cli: MediamtxCli
  api: MediamtxApi
  /** 絕對路徑：web 層把這裡當成 /media/recordings 的唯一可服務根目錄。 */
  recordingsDir: string
}

export function createMediamtxModule(options: MediamtxModuleOptions = {}): MediamtxModule {
  const cli = new MediamtxCli(options.cli)
  const api = new MediamtxApi(options.api)
  /** 回放卡片的掃描根目錄；開模組就解析好，web 層直接拿同一個絕對路徑。 */
  const recordingsDir = resolveRecordingsDir(options.recordingsDir)
  /** 停止時的路徑快照；含原始來源，只在記憶體、不回傳，MediaMTX 重啟後自然失效。 */
  const stoppedPaths = new Map<string, { config: Record<string, unknown>; stoppedAt: string }>()
  const stoppedKey = (apiAddress: string, name: string): string => `${apiAddress}|${name}`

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

  const listRecordingFiles = defineCommand({
    name: 'mediamtx_list_recording_files',
    title: 'List recording files on disk',
    description:
      'Scan the local recordings folder for MediaMTX .mp4 segments and return file name, start time, derived duration, size and a playback URL. ' +
      'Read-only directory scan: it also finds footage left by paths that are stopped or renamed, which the Control API recording list no longer reports. ' +
      `Each item is served back by the panel under ${MEDIA_URL_PREFIX}/<path>/<file> with HTTP Range support.`,
    input: z.object({
      pathName: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('Only this path name (default: every folder in the recordings root)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe('Maximum segments to return, newest first (default 200)'),
    }),
    output: z.object({
      ok: z.boolean(),
      root: z.string(),
      exists: z.boolean(),
      pathCount: z.number().int(),
      itemCount: z.number().int(),
      bytesTotal: z.number().int(),
      items: z.array(RecordingFileSchema),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => {
      if (output.items.length === 0) return output.summary
      const lines = output.items.map((item) => {
        const span = item.durationSec === null ? 'ongoing/unknown' : `${item.durationSec.toFixed(1)} s`
        return `${item.pathName}  ${item.start ?? item.fileName}  ${span}  ${formatBytes(item.bytes)}`
      })
      return `${output.summary}\n\n${lines.join('\n')}`
    },
    async handler(input) {
      const started = Date.now()
      const scan = scanRecordings(recordingsDir, { pathName: input.pathName, limit: input.limit })
      const summary = scan.exists
        ? `${scan.items.length} segment(s) across ${scan.pathCount} path(s), ${formatBytes(scan.bytesTotal)} in ${scan.root} (${Date.now() - started} ms)`
        : `no recordings folder at ${scan.root}`
      return { ok: true, ...scan, itemCount: scan.items.length, summary }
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

  const writeConfig = defineCommand({
    name: 'mediamtx_write_config',
    title: 'Generate a MediaMTX configuration file',
    description:
      'Panel-only helper that renders a MediaMTX .yml file from structured fields (log level, API, RTSP address, transports and paths). ' +
      'It never accepts raw YAML. The file is written only inside the managed config directory (data/mediamtx by default, or MEDIAMTX_CONFIG_DIR), ' +
      'validated with --validate-conf before it replaces anything, and an existing file is kept as .bak only when overwrite is explicitly enabled. ' +
      'Use dryRun to preview and validate without writing.',
    input: z.object({
      fileName: z.string().min(1).max(80).describe('Plain .yml/.yaml file name; folders and traversal are rejected'),
      logLevel: z.enum(['debug', 'info', 'warn', 'error']).optional(),
      api: z.boolean().optional().describe('Enable the control API (default true)'),
      apiAddress: z.string().min(1).max(255).optional().describe('Control API host:port (default 127.0.0.1:9997)'),
      rtspAddress: z.string().min(1).max(255).optional().describe('RTSP listen address (default :8554)'),
      rtspTransports: z.array(z.enum(['udp', 'multicast', 'tcp'])).min(1).max(3).optional(),
      paths: z.array(ConfigPathSchema).min(1).max(20),
      overwrite: z.boolean().optional().describe('Allow replacing an existing file; the old file is kept as .bak'),
      dryRun: z.boolean().optional().describe('Only render and validate; do not write anything'),
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      ok: z.boolean(),
      dryRun: z.boolean(),
      fileName: z.string(),
      path: z.string(),
      targetExists: z.boolean(),
      created: z.boolean(),
      overwritten: z.boolean(),
      backupPath: z.string().nullable(),
      bytes: z.number().int(),
      validationMs: z.number().int(),
      yaml: z.string(),
      summary: z.string(),
    }),
    expose: { mcp: false, web: true },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    render: (output) => {
      const lines = [
        output.summary,
        `target: ${output.path}`,
        output.dryRun ? 'dry run: no file was written' : `written: ${output.bytes} bytes`,
      ]
      if (output.backupPath !== null) lines.push(`backup: ${output.backupPath}`)
      lines.push(`start with: mediamtx ${JSON.stringify(output.path)}`)
      return lines.join('\n')
    },
    async handler(input, ctx) {
      const timeoutSec = input.timeoutSec ?? 10
      return writeConfigFile(input, {
        configDir: resolveConfigDir(options.configDir),
        validate: (configPath) => cli.run([`--validate-conf=${configPath}`], timeoutSec, ctx.signal),
      })
    },
  })

  const stopPath = defineCommand({
    name: 'mediamtx_stop_path',
    title: 'Stop a MediaMTX stream (panel only)',
    description:
      'Panel-only control that disconnects MediaMTX from the source of one path: it snapshots the runtime path config ' +
      '(GET v3/config/paths/get), keeps it in server memory and then deletes the path (DELETE v3/config/paths/delete). ' +
      'Recording of that path stops as a consequence. The snapshot contains the raw source and never leaves the server; ' +
      'the response only reports the path name and whether resume is available. Runtime changes disappear when MediaMTX restarts.',
    input: z.object({
      name: z.string().min(1).max(256).describe('Path name, for example cam1'),
      apiAddress: ApiAddressSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      ok: z.boolean(),
      name: z.string(),
      apiAddress: z.string(),
      stopped: z.boolean(),
      resumeAvailable: z.boolean(),
      record: z.boolean(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    expose: { mcp: false, web: true },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    render: (output) => output.summary,
    async handler(input, ctx) {
      const name = input.name.trim()
      if (name === '') {
        throw new ToolboxError('invalid-parameter', 'name must not be empty', { field: 'name' })
      }
      const apiAddress = normalizeApiAddress(input.apiAddress)
      const key = stoppedKey(apiAddress, name)
      let config: Record<string, unknown>
      try {
        const snapshot = await api.get(`v3/config/paths/get/${encodeURIComponent(name)}`, {
          apiAddress,
          timeoutSec: input.timeoutSec,
          signal: ctx.signal,
        })
        config = asRecord(snapshot.data, `path config ${JSON.stringify(name)}`)
      } catch (error) {
        if (error instanceof ToolboxError && error.code === 'not-found') {
          throw new ToolboxError(
            'not-found',
            `path ${JSON.stringify(name)} is not configured on ${apiAddress}; nothing to stop`,
            {
              field: 'name',
              hint: 'refresh the path list; runtime paths disappear from the config API after a stop',
            },
          )
        }
        throw error
      }
      stoppedPaths.set(key, { config, stoppedAt: new Date().toISOString() })
      let response
      try {
        response = await api.delete(`v3/config/paths/delete/${encodeURIComponent(name)}`, {
          apiAddress,
          timeoutSec: input.timeoutSec,
          signal: ctx.signal,
        })
      } catch (error) {
        stoppedPaths.delete(key)
        throw error
      }
      const record = config.record === true
      return {
        ok: true,
        name,
        apiAddress,
        stopped: true,
        resumeAvailable: true,
        record,
        durationMs: response.durationMs,
        summary:
          `path ${name} stopped on ${apiAddress} (source disconnected` +
          `${record ? ', recording stopped' : ''}); resume is available until MediaMTX restarts`,
      }
    },
  })

  const resumePath = defineCommand({
    name: 'mediamtx_resume_path',
    title: 'Resume a stopped MediaMTX stream (panel only)',
    description:
      'Panel-only control that re-adds a path previously stopped by mediamtx_stop_path, using the snapshot kept in server memory ' +
      '(POST v3/config/paths/add). The raw source in the snapshot is never returned. If the path is still configured the call is a no-op; ' +
      'if no snapshot exists (for example after a MediaMTX restart) it fails with not-found and asks for a restart instead.',
    input: z.object({
      name: z.string().min(1).max(256).describe('Path name, for example cam1'),
      apiAddress: ApiAddressSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      ok: z.boolean(),
      name: z.string(),
      apiAddress: z.string(),
      resumed: z.boolean(),
      record: z.boolean(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    expose: { mcp: false, web: true },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    render: (output) => output.summary,
    async handler(input, ctx) {
      const name = input.name.trim()
      if (name === '') {
        throw new ToolboxError('invalid-parameter', 'name must not be empty', { field: 'name' })
      }
      const apiAddress = normalizeApiAddress(input.apiAddress)
      const key = stoppedKey(apiAddress, name)
      const cached = stoppedPaths.get(key)
      if (cached === undefined) {
        let durationMs = 0
        try {
          const probe = await api.get(`v3/config/paths/get/${encodeURIComponent(name)}`, {
            apiAddress,
            timeoutSec: input.timeoutSec,
            signal: ctx.signal,
          })
          durationMs = probe.durationMs
        } catch (error) {
          if (error instanceof ToolboxError && error.code === 'not-found') {
            throw new ToolboxError(
              'not-found',
              `path ${JSON.stringify(name)} is not configured and no stopped snapshot is cached on ${apiAddress}`,
              {
                field: 'name',
                hint:
                  'only paths stopped from this panel in this MediaMTX run can be resumed; ' +
                  'restart MediaMTX to restore paths defined in its configuration file',
              },
            )
          }
          throw error
        }
        return {
          ok: true,
          name,
          apiAddress,
          resumed: false,
          record: false,
          durationMs,
          summary: `path ${name} is already configured on ${apiAddress}; nothing to resume`,
        }
      }
      const response = await api.post(`v3/config/paths/add/${encodeURIComponent(name)}`, {
        apiAddress,
        timeoutSec: input.timeoutSec,
        signal: ctx.signal,
        body: cached.config,
      })
      stoppedPaths.delete(key)
      const record = cached.config.record === true
      return {
        ok: true,
        name,
        apiAddress,
        resumed: true,
        record,
        durationMs: response.durationMs,
        summary: `path ${name} resumed on ${apiAddress}${record ? ' with recording' : ''}`,
      }
    },
  })

  return {
    commands: [
      version,
      help,
      validateConfig,
      listPaths,
      getPath,
      listRecordings,
      listRecordingFiles,
      getGlobalConfig,
      listPathConfigs,
      writeConfig,
      stopPath,
      resumePath,
    ],
    cli,
    api,
    recordingsDir,
  }
}
