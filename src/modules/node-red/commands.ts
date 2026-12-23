/**
 * Node-RED 模組：命令定義。
 *
 * 十二個工具，與 2026-12-20 的 Python control server 同名同語意：
 *   node_red_version / help / admin_help       CLI 自檢，不連線
 *   node_red_diagnostics / flows_summary /
 *   node_red_list_nodes / get_flows            唯讀 Admin API
 *   node_red_validate_flows                    暫時 safe-mode 實例驗證
 *   node_red_deploy_flows / add_flow /
 *   node_red_delete_flow / trigger_inject      寫入類，全部要 confirm=true
 *
 * 安全限制寫死：API 只連 loopback／私有 IP；token 只從 NODE_RED_TOKEN；
 * 部署前備份並帶 rev；回傳的帳密欄位遮罩。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import type { RunToolResult } from '../../core/cli.js'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { isPrivateHost } from '../../core/private-ip.js'
import { cliFailure, firstRelevantLine, limitText, type ToolRunner } from '../../core/tool-cli.js'
import { NodeRedCli, type NodeRedValidator } from './cli.js'

const MAX_OUTPUT_CHARS = 30_000
const MAX_GET_FLOWS_CHARS = 200_000
const DEFAULT_BASE_URL = 'http://127.0.0.1:1880'
const MASKED = '***MASKED***'
const SECRET_KEY = /password|passwd|secret|token|credential|api[_-]?key|private[_-]?key/i

const BaseUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .optional()
  .describe('Running Node-RED base URL; loopback/private IP only (default http://127.0.0.1:1880)')
const TimeoutSchema = z
  .number()
  .int()
  .min(3)
  .max(120)
  .optional()
  .describe('Timeout in seconds, 3-120 (default 20)')
const ConfirmSchema = z
  .boolean()
  .optional()
  .describe('Must be true to actually execute; false or omitted only returns a preview')

const FlowsSummarySchema = z.object({
  totalNodes: z.number().int(),
  tabs: z.array(z.string()),
  nodeTypes: z.record(z.string(), z.number().int()),
})

interface FlowsSummary {
  totalNodes: number
  tabs: string[]
  nodeTypes: Record<string, number>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** 遞迴遮罩 password/secret/token/credentials 等欄位。 */
export function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => maskSecrets(entry))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY.test(key) && pyTruthy(entry)) out[key] = MASKED
      else out[key] = maskSecrets(entry)
    }
    return out
  }
  return value
}

export function summarizeFlows(flows: unknown[]): FlowsSummary {
  const counts = new Map<string, number>()
  const tabs: string[] = []
  for (const item of flows) {
    if (!isPlainObject(item)) continue
    const type = item.type === undefined ? '?' : String(item.type ?? '')
    counts.set(type, (counts.get(type) ?? 0) + 1)
    if (type === 'tab') {
      const label = item.label || item.id
      tabs.push(label === undefined || label === null || label === '' ? '?' : String(label))
    }
  }
  const nodeTypes: Record<string, number> = {}
  for (const [type, count] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    nodeTypes[type] = count
  }
  return { totalNodes: flows.length, tabs, nodeTypes }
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
  if (isIP(hostname) === 0) {
    throw new ToolboxError('invalid-parameter', 'base_url 只接受 IP 位址（不接受主機名稱）', {
      field: 'baseUrl',
    })
  }
  if (!isPrivateHost(hostname)) {
    throw new ToolboxError('invalid-parameter', '只允許 loopback／私有 IP 的 Node-RED，不連公網', {
      field: 'baseUrl',
    })
  }
  const port = url.port === '' ? 1880 : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolboxError('invalid-parameter', 'base_url 的埠號不合法', { field: 'baseUrl' })
  }
  const host = hostname.includes(':') ? `[${hostname}]` : hostname
  return `${url.protocol}//${host}:${port}`
}

function checkFlows(flows: unknown[], maxNodes: number, maxBytes: number, maxLabel: string): void {
  if (flows.length < 1 || flows.length > maxNodes) {
    throw new ToolboxError('invalid-parameter', `flows 需為 1-${maxNodes} 筆節點的陣列`, { field: 'flows' })
  }
  let serialized: string
  try {
    serialized = JSON.stringify(flows)
  } catch {
    throw new ToolboxError('invalid-parameter', 'flows 無法序列化為 JSON', { field: 'flows' })
  }
  if (serialized.length > maxBytes) {
    throw new ToolboxError('invalid-parameter', `flows 總大小超過 ${maxLabel} 上限`, { field: 'flows' })
  }
  for (let index = 0; index < flows.length; index += 1) {
    const node = flows[index]
    if (!isPlainObject(node) || typeof node.id !== 'string' || typeof node.type !== 'string') {
      throw new ToolboxError('invalid-parameter', `第 ${index} 筆節點缺少字串 id 或 type`, { field: 'flows' })
    }
  }
}

function flowWarnings(flows: unknown[]): string[] {
  const warnings: string[] = []
  const ids = flows.map((node) => (node as { id: string }).id)
  const counts = new Map<string, number>()
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id)
  if (duplicates.length > 0) warnings.push(`id 重複：${JSON.stringify(duplicates)}`)
  const idSet = new Set(ids)
  for (const raw of flows) {
    const node = raw as Record<string, unknown>
    const wires = node.wires
    if (!Array.isArray(wires)) continue
    for (const group of wires) {
      if (!Array.isArray(group)) continue
      for (const target of group) {
        if (typeof target !== 'string' || !idSet.has(target)) {
          warnings.push(`節點 ${String(node.id)} 的 wires 指向不存在的 ${String(target)}`)
        }
      }
    }
  }
  return warnings
}

function combineOutput(stdout: string, stderr: string): string {
  const out = stdout.trim()
  const err = stderr.trim()
  if (err === '') return out
  return out === '' ? err : `${out}\n[stderr]\n${err}`
}

function strOrNull(value: unknown): string | null {
  return value === undefined || value === null ? null : String(value)
}

function extractFlows(data: unknown, pathName: string): unknown[] {
  if (Array.isArray(data)) return data
  if (isPlainObject(data) && Array.isArray(data.flows)) return data.flows
  throw new ToolboxError('protocol-error', `Node-RED GET ${pathName} returned unexpected payload`, {
    details: { path: pathName },
  })
}

interface ApiResponse {
  status: number
  data: unknown
}

interface RequestOptions {
  body?: unknown
  headers?: Record<string, string>
}

export interface NodeRedModuleOptions {
  cliPath?: string
  runner?: ToolRunner
  validator?: NodeRedValidator
  /** 測試注入點；預設 globalThis.fetch。 */
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>
  /** 測試或進階設定；預設讀 NODE_RED_TOKEN。 */
  token?: string
  /** 測試或進階設定；預設讀 NODE_RED_BACKUP_DIR 或 ~/.node-red-mcp-backups。 */
  backupDir?: string
  now?: () => Date
}

export interface NodeRedModule {
  commands: CommandDefinition[]
  cli: NodeRedCli
}

export function createNodeRedModule(options: NodeRedModuleOptions = {}): NodeRedModule {
  const cli = new NodeRedCli(options)
  const fetcher = options.fetcher ?? globalThis.fetch
  const token = options.token ?? process.env.NODE_RED_TOKEN ?? ''
  const envBackup = process.env.NODE_RED_BACKUP_DIR
  const backupDir =
    options.backupDir ??
    (envBackup !== undefined && envBackup.trim() !== ''
      ? envBackup
      : path.join(os.homedir(), '.node-red-mcp-backups'))
  const now = options.now ?? (() => new Date())

  async function simpleRun(args: string[], timeoutSec: number, action: string): Promise<RunToolResult> {
    const result = await cli.run(args, { timeoutMs: timeoutSec * 1000, allowNonZeroExit: true })
    if (result.code !== 0) throw cliFailure(result, action, timeoutSec)
    return result
  }

  async function apiRequest(
    method: string,
    base: string,
    pathName: string,
    timeoutSec: number,
    requestOptions: RequestOptions = {},
  ): Promise<ApiResponse> {
    const headers: Record<string, string> = { Accept: 'application/json', ...requestOptions.headers }
    if (token !== '') headers.Authorization = `Bearer ${token}`
    let body: string | undefined
    if (requestOptions.body !== undefined) {
      body = JSON.stringify(requestOptions.body)
      headers['Content-Type'] = 'application/json'
    }
    let response: Response
    try {
      response = await fetcher(`${base}${pathName}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(timeoutSec * 1000),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const name = error instanceof Error ? error.name : ''
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new ToolboxError('timeout', `Node-RED ${method} ${pathName} 逾時（${timeoutSec} 秒）`, {
          hint: '確認 Node-RED 已啟動且 base_url 可達',
          details: { baseUrl: base, path: pathName, timeoutSec },
        })
      }
      throw new ToolboxError('connect-failed', `連不上 ${base}${pathName}：${message}（Node-RED 是否已啟動？）`, {
        hint: '確認 Node-RED 已啟動、base_url 的 IP／埠號正確',
        details: { baseUrl: base, path: pathName },
      })
    }
    const raw = await response.text()
    if (raw.trim() === '') return { status: response.status, data: {} }
    try {
      return { status: response.status, data: JSON.parse(raw) }
    } catch {
      const contentType = response.headers.get('content-type') ?? ''
      if (response.ok && /text\/html|application\/xhtml/i.test(contentType)) {
        throw new ToolboxError(
          'protocol-error',
          `Node-RED ${method} ${pathName} 回傳的不是 JSON（baseUrl 可能指到其他 Web 服務）`,
          {
            hint: '確認 baseUrl 指向 Node-RED 的 Admin API 位址，而不是其他 Web UI',
            details: {
              baseUrl: base,
              path: pathName,
              status: response.status,
              contentType,
              body: limitText(raw, 1000).text,
            },
          },
        )
      }
      if (response.ok) return { status: response.status, data: { text: raw.slice(0, 2000) } }
      return { status: response.status, data: { error: raw.slice(0, 2000) } }
    }
  }

  function apiFailure(action: string, response: ApiResponse): ToolboxError {
    const serialized = JSON.stringify(maskSecrets(response.data)) ?? ''
    return new ToolboxError('protocol-error', `Node-RED ${action} failed: HTTP ${response.status}`, {
      details: {
        status: response.status,
        response: limitText(serialized, 4000).text,
      },
    })
  }

  async function getFlowsV2(
    base: string,
    timeoutSec: number,
  ): Promise<{ status: number; flows: unknown[] | null; rev: string | null; data: unknown }> {
    const response = await apiRequest('GET', base, '/flows', timeoutSec, {
      headers: { 'Node-RED-API-Version': 'v2' },
    })
    if (response.status === 200) {
      if (Array.isArray(response.data)) {
        return { status: response.status, flows: response.data, rev: null, data: response.data }
      }
      if (isPlainObject(response.data)) {
        if (!Array.isArray(response.data.flows)) {
          throw new ToolboxError('protocol-error', 'Node-RED GET /flows returned unexpected payload', {
            hint: 'GET /flows v2 應回 { flows: [...], rev }；確認 baseUrl 指向 Node-RED 的 Admin API',
            details: { path: '/flows' },
          })
        }
        const flows = response.data.flows
        const rev =
          response.data.rev === undefined || response.data.rev === null ? null : String(response.data.rev)
        return { status: response.status, flows, rev, data: response.data }
      }
      throw new ToolboxError('protocol-error', 'Node-RED GET /flows returned unexpected payload', {
        details: { path: '/flows' },
      })
    }
    return { status: response.status, flows: null, rev: null, data: response.data }
  }

  const version = defineCommand({
    name: 'node_red_version',
    title: 'Node-RED version',
    description: 'Return the Node-RED version (node-red --version) without connecting to any device.',
    input: z.object({}),
    output: z.object({ version: z.string(), text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await simpleRun(['--version'], 15, 'node-red --version')
      const limited = limitText(combineOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      if (limited.text === '') {
        throw new ToolboxError('protocol-error', 'node-red --version returned no output', {
          details: { stderr: result.stderr.trim() },
        })
      }
      const line = firstRelevantLine(limited.text)
      ctx.log(`Node-RED version: ${line}`)
      return { version: line, text: limited.text, summary: line }
    },
  })

  const help = defineCommand({
    name: 'node_red_help',
    title: 'Node-RED help',
    description: 'Return node-red --help. Only displays help; never starts a service.',
    input: z.object({}),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await simpleRun(['--help'], 15, 'node-red --help')
      const limited = limitText(combineOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      ctx.log(`Node-RED help: ${limited.totalChars} chars`)
      return { text: limited.text, summary: `Node-RED help (${limited.totalChars} chars)` }
    },
  })

  const adminHelp = defineCommand({
    name: 'node_red_admin_help',
    title: 'Node-RED admin help',
    description:
      'Return node-red admin --help (the admin subcommand list). Only displays help; never connects to a service.',
    input: z.object({}),
    output: z.object({ text: z.string(), summary: z.string() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.text,
    async handler(_input, ctx) {
      const result = await simpleRun(['admin', '--help'], 15, 'node-red admin --help')
      const limited = limitText(combineOutput(result.stdout, result.stderr), MAX_OUTPUT_CHARS)
      ctx.log(`Node-RED admin help: ${limited.totalChars} chars`)
      return { text: limited.text, summary: `Node-RED admin help (${limited.totalChars} chars)` }
    },
  })

  const diagnostics = defineCommand({
    name: 'node_red_diagnostics',
    title: 'Node-RED diagnostics',
    description:
      'Read an already running Node-RED GET /diagnostics summary: version, flows state (safe/started), ' +
      'Node.js version and module versions. baseUrl must be a loopback/private IP URL (default http://127.0.0.1:1880).',
    input: z.object({ baseUrl: BaseUrlSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      nodeRedVersion: z.string().nullable(),
      flows: z.unknown(),
      modules: z.unknown(),
      nodejsVersion: z.string().nullable(),
      platform: z.string().nullable(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) =>
      JSON.stringify(
        {
          nodeRedVersion: output.nodeRedVersion,
          flows: output.flows,
          modules: output.modules,
          nodejsVersion: output.nodejsVersion,
          platform: output.platform,
        },
        null,
        2,
      ),
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      ctx.log(`Node-RED GET ${base}/diagnostics (${timeoutSec}s)`)
      const response = await apiRequest('GET', base, '/diagnostics', timeoutSec)
      if (response.status !== 200) throw apiFailure('GET /diagnostics', response)
      if (
        !isPlainObject(response.data) ||
        (!isPlainObject(response.data.runtime) && !isPlainObject(response.data.nodejs))
      ) {
        throw new ToolboxError('protocol-error', 'Node-RED GET /diagnostics returned unexpected payload', {
          hint: '診斷回應應含 runtime／nodejs 物件；確認 baseUrl 指向 Node-RED 的 Admin API',
          details: { path: '/diagnostics' },
        })
      }
      const runtime = isPlainObject(response.data.runtime) ? response.data.runtime : {}
      const nodejs = isPlainObject(response.data.nodejs) ? response.data.nodejs : {}
      const nodeRedVersion = strOrNull(runtime.version)
      return {
        nodeRedVersion,
        flows: runtime.flows ?? null,
        modules: runtime.modules ?? null,
        nodejsVersion: strOrNull(nodejs.version),
        platform: strOrNull(nodejs.platform),
        summary: `Node-RED ${nodeRedVersion ?? '?'} diagnostics`,
      }
    },
  })

  const flowsSummary = defineCommand({
    name: 'node_red_flows_summary',
    title: 'Node-RED flows summary',
    description:
      'Read an already running Node-RED GET /flows and summarize it: total nodes, tab names and node type ' +
      'counts. Never returns full node properties. baseUrl must be loopback/private IP only.',
    input: z.object({ baseUrl: BaseUrlSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      totalNodes: z.number().int(),
      tabs: z.array(z.string()),
      nodeTypes: z.record(z.string(), z.number().int()),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) =>
      JSON.stringify(
        { totalNodes: output.totalNodes, tabs: output.tabs, nodeTypes: output.nodeTypes },
        null,
        2,
      ),
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      ctx.log(`Node-RED GET ${base}/flows summary (${timeoutSec}s)`)
      const response = await apiRequest('GET', base, '/flows', timeoutSec)
      if (response.status !== 200) throw apiFailure('GET /flows', response)
      const summary = summarizeFlows(extractFlows(response.data, '/flows'))
      return {
        ...summary,
        summary: `Node-RED flows: ${summary.totalNodes} node(s), ${summary.tabs.length} tab(s)`,
      }
    },
  })

  const listNodes = defineCommand({
    name: 'node_red_list_nodes',
    title: 'List Node-RED installed nodes',
    description:
      'Read an already running Node-RED GET /nodes: installed node modules, versions, enabled state and ' +
      'node types. baseUrl must be loopback/private IP only.',
    input: z.object({ baseUrl: BaseUrlSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      modules: z.record(
        z.string(),
        z.object({
          version: z.string().nullable(),
          nodeSets: z.number().int(),
          enabled: z.number().int(),
          types: z.array(z.string()),
        }),
      ),
      totalNodeSets: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) =>
      JSON.stringify({ modules: output.modules, totalNodeSets: output.totalNodeSets }, null, 2),
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      ctx.log(`Node-RED GET ${base}/nodes (${timeoutSec}s)`)
      const response = await apiRequest('GET', base, '/nodes', timeoutSec)
      if (response.status !== 200) throw apiFailure('GET /nodes', response)
      if (!Array.isArray(response.data)) {
        throw new ToolboxError('protocol-error', 'Node-RED GET /nodes returned unexpected payload', {
          details: { path: '/nodes' },
        })
      }
      const modules: Record<
        string,
        { version: string | null; nodeSets: number; enabled: number; types: string[] }
      > = {}
      for (const item of response.data) {
        if (!isPlainObject(item)) continue
        const mod = item.module === undefined || item.module === null || item.module === '' ? '?' : String(item.module)
        const entry = (modules[mod] ??= {
          version: strOrNull(item.version),
          nodeSets: 0,
          enabled: 0,
          types: [],
        })
        entry.nodeSets += 1
        if (item.enabled) entry.enabled += 1
        if (Array.isArray(item.types)) {
          for (const type of item.types) entry.types.push(String(type))
        }
      }
      const summary = `Node-RED nodes: ${Object.keys(modules).length} module(s), ${response.data.length} node set(s)`
      return { modules, totalNodeSets: response.data.length, summary }
    },
  })

  const validateFlows = defineCommand({
    name: 'node_red_validate_flows',
    title: 'Validate Node-RED flows in safe mode',
    description:
      'Validate whether flows JSON loads in a temporary Node-RED instance bound to 127.0.0.1 with --safe ' +
      '(loaded but not started) and stopped immediately afterwards. Also checks duplicate ids and wires to ' +
      'missing nodes. 1-500 nodes / 1 MB max; custom settings are not accepted.',
    input: z.object({
      flows: z
        .array(z.record(z.string(), z.unknown()))
        .min(1)
        .max(500)
        .describe('Node-RED flows array (exported flows.json), each entry needs string id and type'),
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      loaded: z.boolean(),
      safeMode: z.string(),
      submittedNodes: z.number().int(),
      loadedNodes: z.number().int(),
      loadedSummary: FlowsSummarySchema,
      warnings: z.array(z.string()),
      valid: z.boolean(),
      durationMs: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) =>
      JSON.stringify(
        {
          loaded: output.loaded,
          safeMode: output.safeMode,
          submittedNodes: output.submittedNodes,
          loadedNodes: output.loadedNodes,
          summary: output.loadedSummary,
          warnings: output.warnings,
        },
        null,
        2,
      ),
    async handler(input, ctx) {
      const flows = input.flows as unknown[]
      checkFlows(flows, 500, 1_000_000, '1 MB')
      const timeoutSec = input.timeoutSec ?? 20
      const structuralWarnings = flowWarnings(flows)
      ctx.log(`Node-RED safe-mode validation (${flows.length} node(s), ${timeoutSec}s)`)
      const result = await cli.validate(flows, timeoutSec)
      const warnings = [...structuralWarnings, ...result.warnings]
      const loadedSummary = summarizeFlows(result.loadedFlows)
      const valid = warnings.length === 0
      return {
        loaded: true,
        safeMode: 'flows 已載入但未執行',
        submittedNodes: flows.length,
        loadedNodes: result.loadedFlows.length,
        loadedSummary,
        warnings,
        valid,
        durationMs: result.durationMs,
        summary:
          `Node-RED flows loaded in safe mode: ${result.loadedFlows.length} node(s)` +
          (valid ? '' : `, ${warnings.length} warning(s)`),
      }
    },
  })

  const getFlows = defineCommand({
    name: 'node_red_get_flows',
    title: 'Get Node-RED flows',
    description:
      'Read the complete flows and rev from an already running Node-RED (GET /flows, v2) for editing and ' +
      'redeploying. password/secret/token/credentials fields are masked. Payloads over 200000 chars return ' +
      'summary only. baseUrl must be loopback/private IP only.',
    input: z.object({ baseUrl: BaseUrlSchema, timeoutSec: TimeoutSchema }),
    output: z.object({
      rev: z.string().nullable(),
      flowsSummary: FlowsSummarySchema,
      flows: z.array(z.unknown()).nullable(),
      truncated: z.boolean(),
      totalChars: z.number().int(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    render: (output) => {
      if (output.truncated || output.flows === null) {
        return (
          `flows 太大（${output.totalChars} 字元），只回摘要：\n` +
          JSON.stringify({ rev: output.rev, summary: output.flowsSummary }, null, 2)
        )
      }
      return JSON.stringify(
        { rev: output.rev, summary: output.flowsSummary, flows: output.flows },
        null,
        2,
      )
    },
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      ctx.log(`Node-RED GET ${base}/flows v2 (${timeoutSec}s)`)
      const response = await getFlowsV2(base, timeoutSec)
      if (response.status !== 200 || response.flows === null) {
        throw apiFailure('GET /flows', response)
      }
      const flowsSummary = summarizeFlows(response.flows)
      const masked = maskSecrets(response.flows) as unknown[]
      const serialized = JSON.stringify({ rev: response.rev, summary: flowsSummary, flows: masked })
      const totalChars = serialized.length
      if (totalChars > MAX_GET_FLOWS_CHARS) {
        return {
          rev: response.rev,
          flowsSummary,
          flows: null,
          truncated: true,
          totalChars,
          summary: `flows 太大（${totalChars} 字元），只回摘要`,
        }
      }
      return {
        rev: response.rev,
        flowsSummary,
        flows: masked,
        truncated: false,
        totalChars,
        summary: `Node-RED flows: ${flowsSummary.totalNodes} node(s), rev ${response.rev ?? '(none)'}`,
      }
    },
  })

  const deployFlows = defineCommand({
    name: 'node_red_deploy_flows',
    title: 'Deploy Node-RED flows',
    description:
      'Deploy a complete flows array via Admin API POST /flows. Must include confirm=true to actually deploy; ' +
      'otherwise only returns a preview summary. Automatically backs up the current flows and sends rev to ' +
      'avoid overwriting concurrent changes. WARNING: redeploying masked secrets from node_red_get_flows turns ' +
      'them into literal "***MASKED***" values. 1-2000 nodes / 5 MB max.',
    input: z.object({
      flows: z
        .array(z.record(z.string(), z.unknown()))
        .min(1)
        .max(2000)
        .describe('Complete flows array to deploy'),
      deploymentType: z
        .enum(['full', 'nodes', 'flows', 'reload'])
        .optional()
        .describe('Deployment type (default full)'),
      confirm: ConfirmSchema,
      baseUrl: BaseUrlSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      deployed: z.boolean(),
      deploymentType: z.string(),
      currentRev: z.string().nullable(),
      previousRev: z.string().nullable(),
      newRev: z.string().nullable(),
      current: FlowsSummarySchema.nullable(),
      new: FlowsSummarySchema,
      backupPath: z.string().nullable(),
      note: z.string().nullable(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    render: (output) =>
      JSON.stringify(
        {
          deployed: output.deployed,
          deploymentType: output.deploymentType,
          currentRev: output.currentRev,
          previousRev: output.previousRev,
          newRev: output.newRev,
          current: output.current,
          new: output.new,
          backupPath: output.backupPath,
          note: output.note,
        },
        null,
        2,
      ),
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      const flows = input.flows as unknown[]
      checkFlows(flows, 2000, 5_000_000, '5 MB')
      const deploymentType = input.deploymentType ?? 'full'
      ctx.log(`Node-RED deploy preview/fetch (${deploymentType}, ${flows.length} node(s))`)
      const current = await getFlowsV2(base, timeoutSec)
      if (current.status !== 200 || current.flows === null) throw apiFailure('GET /flows', current)
      const currentSummary = summarizeFlows(current.flows)
      const newSummary = summarizeFlows(flows)
      if (input.confirm !== true) {
        return {
          deployed: false,
          deploymentType,
          currentRev: current.rev,
          previousRev: null,
          newRev: null,
          current: currentSummary,
          new: newSummary,
          backupPath: null,
          note: 'confirm 不是 true，未部署。確認無誤後帶 confirm=true 再呼叫。',
          summary: `deploy preview (${deploymentType}): ${currentSummary.totalNodes} -> ${newSummary.totalNodes} node(s), not deployed`,
        }
      }
      await mkdir(backupDir, { recursive: true })
      const date = now()
      const pad = (value: number) => String(value).padStart(2, '0')
      const stamp =
        `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
        `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
      const backupPath = path.join(backupDir, `flows-backup-${stamp}.json`)
      await writeFile(backupPath, JSON.stringify(current.flows, null, 2), 'utf8')
      ctx.log(`Node-RED backup written: ${backupPath}`)
      const body: Record<string, unknown> = { flows }
      if (current.rev) body.rev = current.rev
      const response = await apiRequest('POST', base, '/flows', timeoutSec, {
        body,
        headers: {
          'Node-RED-API-Version': 'v2',
          'Node-RED-Deployment-Type': deploymentType,
        },
      })
      if (response.status !== 200 && response.status !== 204) {
        const failure = apiFailure('POST /flows', response)
        throw new ToolboxError('protocol-error', failure.message, {
          hint: `備份已保留：${backupPath}`,
          details: { ...failure.details, deployed: false, backupPath },
        })
      }
      const newRev =
        isPlainObject(response.data) && response.data.rev !== undefined && response.data.rev !== null
          ? String(response.data.rev)
          : null
      return {
        deployed: true,
        deploymentType,
        currentRev: current.rev,
        previousRev: current.rev,
        newRev,
        current: currentSummary,
        new: newSummary,
        backupPath,
        note: null,
        summary: `deployed ${deploymentType}: ${newSummary.totalNodes} node(s), backup ${backupPath}`,
      }
    },
  })

  const addFlow = defineCommand({
    name: 'node_red_add_flow',
    title: 'Add Node-RED flow tab',
    description:
      'Add a single tab via POST /flow without overwriting existing flows. Must include confirm=true to ' +
      'execute; otherwise only returns a preview. The flow object needs at least label and a nodes array.',
    input: z.object({
      flow: z.record(z.string(), z.unknown()).describe('Single tab object containing label and nodes array'),
      confirm: ConfirmSchema,
      baseUrl: BaseUrlSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      added: z.boolean(),
      label: z.string().nullable(),
      nodes: z.number().int().nullable(),
      response: z.unknown(),
      note: z.string().nullable(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    render: (output) =>
      JSON.stringify(
        {
          added: output.added,
          label: output.label,
          nodes: output.nodes,
          response: output.response,
          note: output.note,
        },
        null,
        2,
      ),
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      const flow = input.flow as Record<string, unknown>
      if (!Array.isArray(flow.nodes)) {
        throw new ToolboxError('invalid-parameter', 'flow 需為物件，至少含 label 與 nodes 陣列', {
          field: 'flow',
        })
      }
      const label = flow.label === undefined || flow.label === null ? null : String(flow.label)
      const nodeCount = flow.nodes.length
      if (input.confirm !== true) {
        return {
          added: false,
          label,
          nodes: nodeCount,
          response: null,
          note: 'confirm 不是 true，未新增。',
          summary: `add flow preview: ${label ?? '(no label)'} (${nodeCount} node(s)), not added`,
        }
      }
      ctx.log(`Node-RED POST /flow (${label ?? '(no label)'}, ${nodeCount} node(s))`)
      const response = await apiRequest('POST', base, '/flow', timeoutSec, { body: flow })
      if (response.status !== 200 && response.status !== 204) throw apiFailure('POST /flow', response)
      return {
        added: true,
        label,
        nodes: nodeCount,
        response: maskSecrets(response.data),
        note: null,
        summary: `added flow ${label ?? '(no label)'} (${nodeCount} node(s))`,
      }
    },
  })

  const deleteFlow = defineCommand({
    name: 'node_red_delete_flow',
    title: 'Delete Node-RED flow tab',
    description:
      'Delete a single tab via DELETE /flow/:id. Must include confirm=true to execute; otherwise only returns ' +
      'a preview of which tab would be deleted.',
    input: z.object({
      flowId: z.string().min(1).max(128).describe('Tab id'),
      confirm: ConfirmSchema,
      baseUrl: BaseUrlSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      deleted: z.boolean(),
      flowId: z.string(),
      label: z.string().nullable(),
      nodesInTab: z.number().int().nullable(),
      note: z.string().nullable(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    render: (output) =>
      JSON.stringify(
        {
          deleted: output.deleted,
          flowId: output.flowId,
          label: output.label,
          nodesInTab: output.nodesInTab,
          note: output.note,
        },
        null,
        2,
      ),
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      const flowId = input.flowId
      if (!/^[\p{L}\p{N}_.-]+$/u.test(flowId)) {
        throw new ToolboxError('invalid-parameter', 'flow_id 格式不正確', { field: 'flowId' })
      }
      ctx.log(`Node-RED delete flow lookup ${flowId}`)
      const current = await getFlowsV2(base, timeoutSec)
      if (current.status !== 200 || current.flows === null) throw apiFailure('GET /flows', current)
      const tab = current.flows.find(
        (node): node is Record<string, unknown> =>
          isPlainObject(node) && node.id === flowId && node.type === 'tab',
      )
      if (tab === undefined) {
        throw new ToolboxError('not-found', `找不到 id=${flowId} 的 tab，未刪除。`, { field: 'flowId' })
      }
      const label = tab.label === undefined || tab.label === null ? null : String(tab.label)
      const nodesInTab = current.flows.filter(
        (node) => isPlainObject(node) && node.z === flowId,
      ).length
      if (input.confirm !== true) {
        return {
          deleted: false,
          flowId,
          label,
          nodesInTab,
          note: 'confirm 不是 true，未刪除。',
          summary: `delete flow preview: ${label ?? flowId} (${nodesInTab} node(s)), not deleted`,
        }
      }
      ctx.log(`Node-RED DELETE /flow/${flowId}`)
      const response = await apiRequest('DELETE', base, `/flow/${encodeURIComponent(flowId)}`, timeoutSec)
      if (response.status !== 200 && response.status !== 204) throw apiFailure('DELETE /flow', response)
      return {
        deleted: true,
        flowId,
        label,
        nodesInTab,
        note: null,
        summary: `deleted flow ${label ?? flowId} (${nodesInTab} node(s))`,
      }
    },
  })

  const triggerInject = defineCommand({
    name: 'node_red_trigger_inject',
    title: 'Trigger Node-RED inject node',
    description:
      'Trigger an inject node via POST /inject/:id (same as clicking it in the editor). Must include ' +
      'confirm=true to execute; otherwise only returns a preview. WARNING: if the flow drives real equipment, ' +
      'triggering may cause actual output.',
    input: z.object({
      nodeId: z.string().min(1).max(128).describe('Inject node id'),
      confirm: ConfirmSchema,
      baseUrl: BaseUrlSchema,
      timeoutSec: TimeoutSchema,
    }),
    output: z.object({
      triggered: z.boolean(),
      nodeId: z.string(),
      nodeName: z.string().nullable(),
      nodeType: z.string().nullable(),
      status: z.number().int().nullable(),
      note: z.string().nullable(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    render: (output) =>
      JSON.stringify(
        {
          triggered: output.triggered,
          nodeId: output.nodeId,
          nodeName: output.nodeName,
          nodeType: output.nodeType,
          status: output.status,
          note: output.note,
        },
        null,
        2,
      ),
    async handler(input, ctx) {
      const base = validateBaseUrl(input.baseUrl)
      const timeoutSec = input.timeoutSec ?? 20
      const nodeId = input.nodeId
      if (!/^[\p{L}\p{N}_.-]+$/u.test(nodeId)) {
        throw new ToolboxError('invalid-parameter', 'node_id 格式不正確', { field: 'nodeId' })
      }
      ctx.log(`Node-RED inject lookup ${nodeId}`)
      const current = await getFlowsV2(base, timeoutSec)
      let node: Record<string, unknown> | null = null
      if (current.status === 200 && current.flows !== null) {
        const found = current.flows.find(
          (item): item is Record<string, unknown> => isPlainObject(item) && item.id === nodeId,
        )
        node = found ?? null
      }
      const nodeName = node && node.name !== undefined && node.name !== null ? String(node.name) : null
      const nodeType = node && node.type !== undefined && node.type !== null ? String(node.type) : null
      if (input.confirm !== true) {
        return {
          triggered: false,
          nodeId,
          nodeName,
          nodeType,
          status: null,
          note: 'confirm 不是 true，未觸發。流程若接真實設備，觸發可能造成實際輸出。',
          summary: `trigger inject preview: ${nodeName ?? nodeId}, not triggered`,
        }
      }
      if (current.status !== 200 || current.flows === null) throw apiFailure('GET /flows', current)
      if (node === null) {
        throw new ToolboxError('not-found', `目前 flows 裡找不到 id=${nodeId} 的節點，未觸發。`, {
          field: 'nodeId',
        })
      }
      if (node.type !== 'inject') {
        throw new ToolboxError(
          'invalid-parameter',
          `節點 ${nodeId} 型別是 ${String(node.type)}，不是 inject，未觸發。`,
          { field: 'nodeId' },
        )
      }
      ctx.log(`Node-RED POST /inject/${nodeId}`)
      const response = await apiRequest('POST', base, `/inject/${encodeURIComponent(nodeId)}`, timeoutSec, {
        body: {},
      })
      if (response.status !== 200 && response.status !== 204) throw apiFailure('POST /inject', response)
      return {
        triggered: true,
        nodeId,
        nodeName,
        nodeType,
        status: response.status,
        note: null,
        summary: `triggered inject node ${nodeName ?? nodeId}`,
      }
    },
  })

  return {
    commands: [
      version,
      help,
      adminHelp,
      diagnostics,
      flowsSummary,
      listNodes,
      validateFlows,
      getFlows,
      deployFlows,
      addFlow,
      deleteFlow,
      triggerInject,
    ],
    cli,
  }
}
