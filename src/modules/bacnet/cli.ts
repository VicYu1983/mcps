/**
 * bacnet 模組核心：定位並呼叫 bacnet-stack 附帶的三支唯讀 CLI。
 *
 *   bacwi    Who-Is 探索（列出回應 I-Am 的設備）
 *   bacrp    ReadProperty（讀單一物件屬性）
 *   bacepics EPICS 物件／屬性清單
 *
 * 不包裝 bacwp（WriteProperty）等寫入工具。跟 mqttx／mbpoll 一樣：
 * stdin 必須 ignore，逾時與輸出都有上限，介面／本機埠只透過環境變數注入。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolboxError } from '../../core/errors.js'

export const BACNET_TOOLS = ['bacwi', 'bacrp', 'bacepics'] as const
export type BacnetTool = (typeof BACNET_TOOLS)[number]

export interface BacnetRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
}

export interface BacnetRunOptions {
  timeoutMs: number
  signal?: AbortSignal
  /** 本機網路介面（BACNET_IFACE）。 */
  networkInterface?: string
  /** 本機 BACnet/IP UDP 埠（BACNET_IP_PORT）。 */
  localPort?: number
  /** 已合併 BACNET_* 的環境變數；測試可忽略。 */
  env?: NodeJS.ProcessEnv
}

/** 可注入的執行器：測試用它替換真正的子行程。 */
export type BacnetRunner = (
  command: string,
  args: string[],
  options: BacnetRunOptions,
) => Promise<BacnetRunResult>

export interface BacnetCliOptions {
  /** bacwi／bacrp／bacepics 所在目錄；未給時讀 BACNET_BIN_DIR。 */
  binDir?: string
  /** 測試注入點；預設 spawn 真正的 CLI。 */
  runner?: BacnetRunner
}

const MAX_OUTPUT_CHARS = 256 * 1024
const MAX_TIMEOUT_SEC = 30

function vendorDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // src/modules/bacnet 與 dist/modules/bacnet 往上三層都是專案根目錄。
  return path.resolve(here, '..', '..', '..', 'vendor', 'bacnet')
}

function toolNames(tool: BacnetTool): string[] {
  return process.platform === 'win32' ? [`${tool}.exe`, tool] : [tool]
}

/** vendor 下的 build 目錄常帶版本層，遞迴找執行檔。 */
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

export class BacnetCli {
  readonly #options: BacnetCliOptions
  readonly #runner: BacnetRunner
  readonly #resolved = new Map<BacnetTool, string>()

  constructor(options: BacnetCliOptions = {}) {
    this.#options = options
    this.#runner = options.runner ?? runProcess
  }

  get binDir(): string {
    return (this.#options.binDir || process.env.BACNET_BIN_DIR || '').trim()
  }

  /**
   * 解析單支 CLI：BACNET_BIN_DIR → vendor/bacnet → PATH 上的名稱。
   * 都找不到時回 PATH 名稱，讓 spawn 的 ENOENT 給出明確錯誤。
   */
  resolve(tool: BacnetTool): string {
    const cached = this.#resolved.get(tool)
    if (cached !== undefined) return cached
    const names = toolNames(tool)
    const configured = this.binDir
    let resolved: string
    if (configured) {
      resolved =
        names.map((name) => path.join(configured, name)).find((candidate) => existsSync(candidate)) ??
        path.join(configured, names[0]!)
    } else {
      resolved = findNamed(vendorDir(), names, 0) ?? names[names.length - 1]!
    }
    this.#resolved.set(tool, resolved)
    return resolved
  }

  async run(
    tool: BacnetTool,
    args: string[],
    options: { timeoutSec: number; signal?: AbortSignal; networkInterface?: string; localPort?: number },
  ): Promise<BacnetRunResult> {
    const timeoutMs = Math.min(MAX_TIMEOUT_SEC, Math.max(1, options.timeoutSec)) * 1000
    const env = mergeEnv(options.networkInterface, options.localPort)
    try {
      return await this.#runner(this.resolve(tool), args, {
        timeoutMs,
        signal: options.signal,
        env,
        ...(options.networkInterface ? { networkInterface: options.networkInterface } : {}),
        ...(options.localPort ? { localPort: options.localPort } : {}),
      })
    } catch (error) {
      if (error instanceof ToolboxError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('internal', `failed to start ${tool}: ${message}`, {
        hint: 'point BACNET_BIN_DIR at the directory containing bacwi/bacrp/bacepics',
        cause: error,
      })
    }
  }
}

function mergeEnv(networkInterface?: string, localPort?: number): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (networkInterface) env.BACNET_IFACE = networkInterface
  if (localPort) env.BACNET_IP_PORT = String(localPort)
  return env
}

function runProcess(command: string, args: string[], options: BacnetRunOptions): Promise<BacnetRunResult> {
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
      reject(missingCli(command, error))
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

    const finish = (result: BacnetRunResult) => {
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
      fail(missingCli(command, error))
    })
    child.on('close', (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - startedAt })
    })
  })
}

function missingCli(command: string, cause: unknown): ToolboxError {
  if (cause instanceof ToolboxError) return cause
  const message = cause instanceof Error ? cause.message : String(cause)
  return new ToolboxError('not-found', `BACnet CLI could not be started (${command}): ${message}`, {
    hint: 'build bacnet-stack and point BACNET_BIN_DIR at the build directory, or put bacwi/bacrp/bacepics on PATH',
    cause,
  })
}
