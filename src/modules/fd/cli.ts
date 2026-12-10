/**
 * fd 模块核心：定位并调用随包分发的 fd CLI。
 *
 * 两个不能省的细节：
 *   1. stdin 必须是 ignore —— 继承会吃掉 MCP 的 JSON-RPC 流。
 *   2. 搜索在指定 cwd 内进行；pattern 前用 "--" 隔开，避免被当成旗标。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolboxError } from '../../core/errors.js'

export interface FdRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
}

export interface FdRunOptions {
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
}

/** 可注入的执行器：测试用它替换真正的子进程。 */
export type FdRunner = (command: string, args: string[], options: FdRunOptions) => Promise<FdRunResult>

export interface FdCliOptions {
  /** 显式指定 CLI；未给时依序找 FD_CLI_PATH、vendor/fd、PATH 上的 fd。 */
  cliPath?: string
  runner?: FdRunner
}

const MAX_OUTPUT_CHARS = 512 * 1024

function vendorDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // src/modules/fd 与 dist/modules/fd 往上三层都是项目根目录。
  return path.resolve(here, '..', '..', '..', 'vendor', 'fd')
}

function findNamed(dir: string, name: string, depth: number): string | null {
  if (depth > 4) return null
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name === name) return full
    if (entry.isDirectory()) {
      const found = findNamed(full, name, depth + 1)
      if (found) return found
    }
  }
  return null
}

export class FdCli {
  readonly #options: FdCliOptions
  readonly #runner: FdRunner
  #resolved: string | undefined

  constructor(options: FdCliOptions = {}) {
    this.#options = options
    this.#runner = options.runner ?? runProcess
  }

  /** 解析 CLI 位置；都找不到时回 PATH 上的 fd，让 spawn 的 ENOENT 给出明确错误。 */
  resolve(): string {
    if (this.#resolved !== undefined) return this.#resolved
    const explicit = this.#options.cliPath || process.env.FD_CLI_PATH
    if (explicit) {
      this.#resolved = explicit
      return explicit
    }
    const vendored = findNamed(vendorDir(), process.platform === 'win32' ? 'fd.exe' : 'fd', 0)
    if (vendored) {
      this.#resolved = vendored
      return vendored
    }
    this.#resolved = process.platform === 'win32' ? 'fd.exe' : 'fd'
    return this.#resolved
  }

  async run(args: string[], options: FdRunOptions): Promise<FdRunResult> {
    try {
      return await this.#runner(this.resolve(), args, options)
    } catch (error) {
      if (error instanceof ToolboxError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('internal', `failed to start fd CLI: ${message}`, {
        hint: 'run npm run automate:fetch -- sharkdp/fd or set FD_CLI_PATH',
        cause: error,
      })
    }
  }
}

function runProcess(command: string, args: string[], options: FdRunOptions): Promise<FdRunResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    let child: ChildProcess
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        // 绝不继承 stdin：那是 MCP 的协议流。
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(new ToolboxError('not-found', `fd CLI could not be started (${command})`, { cause: error }))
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

    const onAbort = () => {
      timedOut = true
      child.kill()
    }

    const finish = (result: FdRunResult) => {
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

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, options.timeoutMs)
    timer.unref()

    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => {
      fail(
        new ToolboxError('not-found', `fd CLI could not be started (${command}): ${error.message}`, {
          hint: 'run npm run automate:fetch -- sharkdp/fd or point FD_CLI_PATH at fd',
          cause: error,
        }),
      )
    })
    child.on('close', (code) => {
      finish({ exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - startedAt })
    })
  })
}
