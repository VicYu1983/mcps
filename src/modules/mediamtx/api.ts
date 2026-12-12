/**
 * MediaMTX Control API 的唯讀 GET 封裝。
 *
 * 只允許 http GET：不送 POST / PATCH / DELETE，所以路徑、設定與錄影都只會
 * 被讀取，不會被改動。三個不可省的細節：
 *   1. api_address 只收 host:port，含協定或路徑一律拒絕（避免被拼成任意 URL）。
 *   2. 逾時、回應大小、JSON 解析都有上限；連不上要和「API 回傳壞掉」分開回報。
 *   3. 來源 URL 可能夾帶攝影機帳密，回傳前一律遮蔽。
 */
import { ToolboxError } from '../../core/errors.js'

export const DEFAULT_API_ADDRESS = '127.0.0.1:9997'
export const MAX_TIMEOUT_SEC = 30

const MAX_RESPONSE_BYTES = 1_000_000
const ADDRESS_RE = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?$/

export interface MediamtxFetcherResponse {
  status: number
  ok: boolean
  text(): Promise<string>
}

export interface MediamtxFetchInit {
  signal: AbortSignal
}

/** 可注入的 HTTP 客戶端：測試用本地假 API，不必開真的 MediaMTX。 */
export type MediamtxFetcher = (url: string, init: MediamtxFetchInit) => Promise<MediamtxFetcherResponse>

export interface MediamtxApiOptions {
  fetcher?: MediamtxFetcher
  maxTimeoutSec?: number
}

export interface MediamtxGetOptions {
  apiAddress?: string | undefined
  timeoutSec?: number | undefined
  signal?: AbortSignal | undefined
}

export interface MediamtxApiResult {
  apiAddress: string
  url: string
  data: unknown
  durationMs: number
}

/** 把 `rtsp://user:pass@host/...` 這類來源網址中的帳密換成 ***；其餘文字不動。 */
export function redactCredentials<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(
      /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+)(?::[^/@\s]*)?@/giu,
      '$1***:***@',
    ) as T
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactCredentials(entry)) as T
  }
  if (value !== null && typeof value === 'object') {
    const output: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      output[key] = redactCredentials(entry)
    }
    return output as T
  }
  return value
}

export function normalizeApiAddress(raw: string | undefined): string {
  const address = (raw ?? DEFAULT_API_ADDRESS).trim()
  if (!ADDRESS_RE.test(address)) {
    throw new ToolboxError(
      'invalid-parameter',
      `apiAddress must be host:port without a scheme or path, got ${JSON.stringify(address)}`,
      {
        field: 'apiAddress',
        hint: 'for example 127.0.0.1:9997',
      },
    )
  }
  const portMatch = /:(\d+)$/.exec(address)
  if (portMatch) {
    const port = Number(portMatch[1])
    if (port < 1 || port > 65535) {
      throw new ToolboxError('invalid-parameter', `apiAddress port must be 1-65535, got ${port}`, {
        field: 'apiAddress',
      })
    }
  }
  return address
}

function clampTimeout(value: number | undefined, max: number): number {
  const seconds = value === undefined ? 10 : value
  return Math.min(max, Math.max(1, seconds))
}

export class MediamtxApi {
  readonly #fetcher: MediamtxFetcher
  readonly #maxTimeoutSec: number

  constructor(options: MediamtxApiOptions = {}) {
    this.#fetcher = options.fetcher ?? ((url, init) => fetch(url, init))
    this.#maxTimeoutSec = options.maxTimeoutSec ?? MAX_TIMEOUT_SEC
  }

  async get(endpoint: string, options: MediamtxGetOptions = {}): Promise<MediamtxApiResult> {
    const apiAddress = normalizeApiAddress(options.apiAddress)
    const timeoutSec = clampTimeout(options.timeoutSec, this.#maxTimeoutSec)
    const url = `http://${apiAddress}/${endpoint.replace(/^\/+/, '')}`
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutSec * 1000)
    timer.unref()
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const startedAt = Date.now()

    let response: MediamtxFetcherResponse
    try {
      response = await this.#fetcher(url, { signal: controller.signal })
    } catch (error) {
      if (timedOut) {
        throw new ToolboxError('timeout', `MediaMTX API did not answer within ${timeoutSec} s`, {
          hint: 'check that MediaMTX is running and api: true is set in mediamtx.yml',
          details: { url },
          cause: error,
        })
      }
      if (options.signal?.aborted) {
        throw new ToolboxError('disconnected', 'MediaMTX API request was cancelled', { details: { url } })
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('connect-failed', `cannot reach the MediaMTX API at ${apiAddress}: ${message}`, {
        hint: 'start MediaMTX and enable its control API (api: true, apiAddress 127.0.0.1:9997)',
        details: { url },
        cause: error,
      })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    if (!response.ok) {
      const status = response.status
      if (status === 404) {
        throw new ToolboxError('not-found', `MediaMTX API returned HTTP 404 for ${endpoint}`, { details: { url } })
      }
      if (status === 401 || status === 403) {
        throw new ToolboxError('unauthorized', `MediaMTX API rejected the request with HTTP ${status}`, {
          details: { url },
        })
      }
      throw new ToolboxError('protocol-error', `MediaMTX API returned HTTP ${status}`, { details: { url } })
    }

    let text: string
    try {
      text = await response.text()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('protocol-error', `failed to read the MediaMTX API response: ${message}`, {
        details: { url },
        cause: error,
      })
    }
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new ToolboxError('protocol-error', 'MediaMTX API response exceeded the 1 MB limit', { details: { url } })
    }

    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      throw new ToolboxError('protocol-error', 'MediaMTX API response is not valid JSON', { details: { url } })
    }

    return { apiAddress, url, data, durationMs: Date.now() - startedAt }
  }
}
