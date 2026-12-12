/**
 * mbpoll 模組核心：定位並呼叫官方 mbpoll CLI。
 *
 * 與 mqttx／fd 相同的硬規則：子行程 stdin 必須 ignore，逾時與輸出都有上限。
 * 另外 libmodbus 可能不在系統函式庫路徑（官方 .deb 不內含），所以支援
 * MBPOLL_LIB_DIR 注入 LD_LIBRARY_PATH。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolboxError } from '../../core/errors.js'

export interface MbpollRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
}

export interface MbpollRunOptions {
  timeoutMs: number
  signal?: AbortSignal
  /** 已合併 MBPOLL_LIB_DIR 的環境變數；測試可忽略。 */
  env?: NodeJS.ProcessEnv
}

/** 可注入的執行器：測試用它替換真正的子行程。 */
export type MbpollRunner = (
  command: string,
  args: string[],
  options: MbpollRunOptions,
) => Promise<MbpollRunResult>

export interface MbpollCliOptions {
  /** 顯式指定 CLI；未給時依序找 MBPOLL_BIN、vendor/mbpoll、PATH 上的 mbpoll。 */
  cliPath?: string
  /** libmodbus 所在目錄；未給時讀 MBPOLL_LIB_DIR。 */
  libDir?: string
  /** 測試注入點；預設 spawn 真正的 CLI。 */
  runner?: MbpollRunner
}

const MAX_OUTPUT_CHARS = 256 * 1024
const MAX_TIMEOUT_SEC = 30

function vendorDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // src/modules/mbpoll 與 dist/modules/mbpoll 往上三層都是專案根目錄。
  return path.resolve(here, '..', '..', '..', 'vendor', 'mbpoll')
}

function findNamed(dir: string, names: readonly string[], depth: number): string | null {
  if (depth > 5) return null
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

export class MbpollCli {
  readonly #options: MbpollCliOptions
  readonly #runner: MbpollRunner
  #resolved: string | undefined

  constructor(options: MbpollCliOptions = {}) {
    this.#options = options
    this.#runner = options.runner ?? runProcess
  }

  get libDir(): string {
    return this.#options.libDir || process.env.MBPOLL_LIB_DIR || ''
  }

  /** 解析 CLI 位置；都找不到時回 PATH 上的名稱，讓 spawn 的 ENOENT 給出明確錯誤。 */
  resolve(): string {
    if (this.#resolved !== undefined) return this.#resolved
    const explicit = this.#options.cliPath || process.env.MBPOLL_BIN
    if (explicit) {
      this.#resolved = explicit
      return explicit
    }
    const names = process.platform === 'win32' ? ['mbpoll.exe', 'mbpoll'] : ['mbpoll']
    const vendored = findNamed(vendorDir(), names, 0)
    if (vendored) {
      this.#resolved = vendored
      return vendored
    }
    this.#resolved = process.platform === 'win32' ? 'mbpoll.exe' : 'mbpoll'
    return this.#resolved
  }

  async run(args: string[], timeoutSec: number, signal?: AbortSignal): Promise<MbpollRunResult> {
    const timeoutMs = Math.min(MAX_TIMEOUT_SEC, Math.max(1, timeoutSec)) * 1000
    const env = { ...process.env }
    if (this.libDir) {
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${this.libDir}${path.delimiter}${env.LD_LIBRARY_PATH}` : this.libDir
    }
    try {
      return await this.#runner(this.resolve(), args, { timeoutMs, signal, env })
    } catch (error) {
      if (error instanceof ToolboxError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('internal', `failed to start mbpoll: ${message}`, {
        hint: 'set MBPOLL_BIN to the mbpoll executable (and MBPOLL_LIB_DIR for libmodbus if needed)',
        cause: error,
      })
    }
  }
}

function runProcess(command: string, args: string[], options: MbpollRunOptions): Promise<MbpollRunResult> {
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
        ...(options.env ? { env: options.env } : {}),
      })
    } catch (error) {
      reject(new ToolboxError('not-found', `mbpoll could not be started (${command})`, { cause: error }))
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

    const finish = (result: MbpollRunResult) => {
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
        new ToolboxError('not-found', `mbpoll could not be started (${command}): ${error.message}`, {
          hint: 'install mbpoll or point MBPOLL_BIN at it',
          cause: error,
        }),
      )
    })
    child.on('close', (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - startedAt })
    })
  })
}
