/**
 * mqttx 模块核心：定位并调用官方 MQTTX CLI。
 *
 * 不自己实现 MQTT 协议，而是包装 emqx/MQTTX 的 CLI。三个不能省的细节：
 *   1. 子进程 stdin 必须是 ignore——继承会吃掉 MCP 的 JSON-RPC 流，server 会无声结束。
 *   2. MQTTX 连线失败时 exit code 仍可能是 0，成败要看 stderr 的错误标记。
 *   3. 密码只作为 argv 传给 CLI，不进入返回值与日志。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolboxError } from '../../core/errors.js'

export const MQTT_VERSIONS = ['3.1.1', '5.0', '3.1'] as const
export type MqttVersion = (typeof MQTT_VERSIONS)[number]

export interface MqttxRunResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
}

export interface MqttxRunOptions {
  timeoutMs: number
  signal?: AbortSignal
}

/** 可注入的执行器：测试用它替换真正的子进程，核心逻辑不必依赖 78 MB 的执行档。 */
export type MqttxRunner = (command: string, args: string[], options: MqttxRunOptions) => Promise<MqttxRunResult>

export interface MqttxCliOptions {
  /** 显式指定 CLI；未给时依序找 MQTTX_CLI_PATH、vendor/mqttx、PATH 上的 mqttx。 */
  cliPath?: string
  /** 预设 MQTT 版本；3.1.1 对现场旧设备兼容性最好。 */
  defaultVersion?: MqttVersion
  /** 单次呼叫的硬上限，秒。 */
  maxTimeoutSec?: number
  /** 测试注入点；预设 spawn 真正的 CLI。 */
  runner?: MqttxRunner
}

const MAX_OUTPUT_CHARS = 256 * 1024

const VENDOR_BINARIES: Readonly<Record<string, readonly string[]>> = {
  win32: ['mqttx-cli-win-x64.exe'],
  darwin: ['mqttx-cli-macos-arm64', 'mqttx-cli-macos-x64'],
  linux: ['mqttx-cli-linux-x64'],
}

function vendorDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // src/modules/mqttx 与 dist/modules/mqttx 往上三层都是项目根目录。
  return path.resolve(here, '..', '..', '..', 'vendor', 'mqttx')
}

/** CLI 把错误写到 stderr；exit code 不可靠，所以两种标记都算失败。 */
function hasErrorMarker(stderr: string): boolean {
  return /✖\s*Error/u.test(stderr) || /Error:/i.test(stderr)
}

export class MqttxCli {
  readonly #options: MqttxCliOptions
  readonly #runner: MqttxRunner
  #resolved: string | undefined

  constructor(options: MqttxCliOptions = {}) {
    this.#options = options
    this.#runner = options.runner ?? runProcess
  }

  get defaultVersion(): MqttVersion {
    return this.#options.defaultVersion ?? '3.1.1'
  }

  get maxTimeoutSec(): number {
    return this.#options.maxTimeoutSec ?? 30
  }

  /** 解析 CLI 位置；都找不到时回 PATH 上的 mqttx，让 spawn 的 ENOENT 给出明确错误。 */
  resolve(): string {
    if (this.#resolved !== undefined) return this.#resolved
    const explicit = this.#options.cliPath || process.env.MQTTX_CLI_PATH
    if (explicit) {
      this.#resolved = explicit
      return explicit
    }
    for (const name of VENDOR_BINARIES[process.platform] ?? []) {
      const candidate = path.join(vendorDir(), name)
      if (existsSync(candidate)) {
        this.#resolved = candidate
        return candidate
      }
    }
    this.#resolved = process.platform === 'win32' ? 'mqttx.exe' : 'mqttx'
    return this.#resolved
  }

  async run(args: string[], timeoutSec: number, signal?: AbortSignal): Promise<MqttxRunResult> {
    const timeoutMs = Math.min(this.maxTimeoutSec, Math.max(1, timeoutSec)) * 1000
    let raw: MqttxRunResult
    try {
      raw = await this.#runner(this.resolve(), args, { timeoutMs, signal })
    } catch (error) {
      if (error instanceof ToolboxError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('internal', `failed to start MQTTX CLI: ${message}`, {
        hint: 'set MQTTX_CLI_PATH to the MQTTX CLI executable',
        cause: error,
      })
    }
    const failed = raw.timedOut || raw.exitCode !== 0 || hasErrorMarker(raw.stderr)
    return { ...raw, ok: raw.ok && !failed }
  }
}

function runProcess(command: string, args: string[], options: MqttxRunOptions): Promise<MqttxRunResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let child: ChildProcess

    try {
      child = spawn(command, args, {
        // 绝不继承 stdin：那是 MCP 的协议流，子进程读一口就会把 server 弄死。
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(new ToolboxError('not-found', `MQTTX CLI could not be started (${command})`, { cause: error }))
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

    const finish = (result: MqttxRunResult) => {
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
        new ToolboxError('not-found', `MQTTX CLI could not be started (${command}): ${error.message}`, {
          hint: 'install the MQTTX CLI or point MQTTX_CLI_PATH at it',
          cause: error,
        }),
      )
    })
    child.on('close', (code) => {
      finish({ ok: true, exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - startedAt })
    })
  })
}
