/**
 * mediamtx 模組核心：定位並呼叫官方 MediaMTX CLI。
 *
 * 只包「查版本、查說明、驗證設定檔」這三個本機操作；Control API 的唯讀
 * GET 在 api.ts。跟 mqttx／fd 一樣的兩個硬規則：
 *   1. 子行程 stdin 必須 ignore——繼承會吃掉 MCP 的 JSON-RPC 流。
 *   2. 逾時與輸出都有上限，避免一次呼叫把 server 拖住。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolboxError } from '../../core/errors.js'

export interface MediamtxRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
}

export interface MediamtxRunOptions {
  timeoutMs: number
  signal?: AbortSignal
}

/** 可注入的執行器：測試用它替換真正的子行程。 */
export type MediamtxRunner = (
  command: string,
  args: string[],
  options: MediamtxRunOptions,
) => Promise<MediamtxRunResult>

export interface MediamtxCliOptions {
  /** 顯式指定 CLI；未給時依序找 MEDIAMTX_BIN、vendor/mediamtx、PATH 上的 mediamtx。 */
  cliPath?: string
  /** 測試注入點；預設 spawn 真正的 CLI。 */
  runner?: MediamtxRunner
}

const MAX_OUTPUT_CHARS = 256 * 1024
const MAX_TIMEOUT_SEC = 30

function vendorDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // src/modules/mediamtx 與 dist/modules/mediamtx 往上三層都是專案根目錄。
  return path.resolve(here, '..', '..', '..', 'vendor', 'mediamtx')
}

/** vendor 下的 release 常帶版本目錄，遞迴找執行檔。 */
function findNamed(dir: string, names: readonly string[], depth: number): string | null {
  if (depth > 4) return null
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && names.includes(entry.name)) return full
    if (entry.isDirectory()) {
      const found = findNamed(full, names, depth + 1)
      if (found) return found
    }
  }
  return null
}

export class MediamtxCli {
  readonly #options: MediamtxCliOptions
  readonly #runner: MediamtxRunner
  #resolved: string | undefined

  constructor(options: MediamtxCliOptions = {}) {
    this.#options = options
    this.#runner = options.runner ?? runProcess
  }

  /** 解析 CLI 位置；都找不到時回 PATH 上的名稱，讓 spawn 的 ENOENT 給出明確錯誤。 */
  resolve(): string {
    if (this.#resolved !== undefined) return this.#resolved
    const explicit = this.#options.cliPath || process.env.MEDIAMTX_BIN
    if (explicit) {
      this.#resolved = explicit
      return explicit
    }
    const names = process.platform === 'win32' ? ['mediamtx.exe', 'mediamtx'] : ['mediamtx']
    const vendored = findNamed(vendorDir(), names, 0)
    if (vendored) {
      this.#resolved = vendored
      return vendored
    }
    this.#resolved = process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx'
    return this.#resolved
  }

  async run(args: string[], timeoutSec: number, signal?: AbortSignal): Promise<MediamtxRunResult> {
    const timeoutMs = Math.min(MAX_TIMEOUT_SEC, Math.max(1, timeoutSec)) * 1000
    try {
      return await this.#runner(this.resolve(), args, { timeoutMs, signal })
    } catch (error) {
      if (error instanceof ToolboxError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('internal', `failed to start MediaMTX CLI: ${message}`, {
        hint: 'set MEDIAMTX_BIN to the MediaMTX executable',
        cause: error,
      })
    }
  }
}

function runProcess(
  command: string,
  args: string[],
  options: MediamtxRunOptions,
): Promise<MediamtxRunResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let child: ChildProcess

    try {
      child = spawn(command, args, {
        // 絕不繼承 stdin：那是 MCP 的協議流。
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(new ToolboxError('not-found', `MediaMTX CLI could not be started (${command})`, { cause: error }))
      return
    }

    const collect = (chunk: string, current: string): string =>
      current.length >= MAX_OUTPUT_CHARS ? current : (current + chunk).slice(0, MAX_OUTPUT_CHARS)

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout = collect(chunk, stdout)
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr = collect(chunk, stderr)
    })

    const finish = (result: MediamtxRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      reject(error)
    }
    const onAbort = () => {
      timedOut = true
      child.kill()
    }

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, options.timeoutMs)
    timer.unref()

    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => {
      fail(
        new ToolboxError('not-found', `MediaMTX CLI could not be started (${command}): ${error.message}`, {
          hint: 'download a MediaMTX release or point MEDIAMTX_BIN at it',
          cause: error,
        }),
      )
    })
    child.on('close', (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - startedAt })
    })
  })
}
