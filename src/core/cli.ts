/**
 * 外部 CLI 工具的統一執行層。
 *
 * 夜間自動整合會把第三方 release 執行檔放進 `.tools/<slug>/`，模組透過
 * 這裡呼叫。集中一處處理：執行檔解析、逾時、輸出上限、環境變數清理。
 * 第三方程式只拿得到最小環境（PATH/SystemRoot/TEMP 等），絕不繼承 token。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { ToolboxError } from './errors.js'

export interface ResolveBinaryOptions {
  /** 環境變數名，例如 `MBPOLL_BIN`；優先於其他來源。 */
  envVar: string
  /** `.tools/<slug>` 目錄。 */
  toolDir: string
  /** 候選檔名或相對路徑，依序嘗試；可涵蓋 release 壓縮檔的巢狀目錄。 */
  candidates: string[]
  /** 在 PATH 中尋找的名稱；省略時取 candidates 的 basename。 */
  pathNames?: string[]
}

/** 解析第三方執行檔：環境變數 → `.tools` 目錄 → PATH。找不到就拋 not-found。 */
export function resolveToolBinary(options: ResolveBinaryOptions): string {
  const fromEnv = process.env[options.envVar]
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    if (existsSync(fromEnv)) return fromEnv
    throw new ToolboxError('not-found', `${options.envVar} points to a missing file: ${fromEnv}`, {
      hint: `unset ${options.envVar} or point it at an existing executable`,
    })
  }

  for (const candidate of options.candidates) {
    const full = path.resolve(options.toolDir, candidate)
    if (existsSync(full)) return full
  }

  const pathNames = options.pathNames ?? options.candidates.map((entry) => path.basename(entry))
  const fromPath = findOnPath(pathNames)
  if (fromPath !== null) return fromPath

  throw new ToolboxError(
    'not-found',
    `external tool binary not found: ${options.candidates.join(', ') || options.envVar}`,
    {
      hint:
        `run "node scripts/fetch-tool.mjs" to install it under ${options.toolDir}, ` +
        `or set ${options.envVar} to the executable path`,
    },
  )
}

function findOnPath(names: string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((entry) => entry !== '')
  for (const dir of dirs) {
    for (const name of names) {
      for (const candidate of executableNames(name)) {
        const full = path.join(dir, candidate)
        if (existsSync(full)) return full
      }
    }
  }
  return null
}

function executableNames(name: string): string[] {
  if (process.platform !== 'win32') return [name]
  if (path.extname(name) !== '') return [name]
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((entry) => entry !== '')
  return [name, ...extensions.map((extension) => name + extension.toLowerCase())]
}

const BASE_ENV_KEYS = [
  'PATH',
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'PATHEXT',
  'ComSpec',
  'HOME',
  'USERPROFILE',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
]

/** 只保留執行外部程式所需的最小環境，杜絕 token 外洩。 */
export function minimalChildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const seen = new Set<string>()
  for (const key of BASE_ENV_KEYS) {
    const upper = key.toUpperCase()
    if (seen.has(upper)) continue
    const value = process.env[key] ?? process.env[upper]
    if (value !== undefined) {
      env[key] = value
      seen.add(upper)
    }
  }
  for (const [key, value] of Object.entries(extra)) env[key] = value
  return env
}

export interface RunToolOptions {
  /** 執行檔絕對路徑，通常來自 resolveToolBinary()。 */
  command: string
  args?: string[]
  /** Optional UTF-8 stdin, limited to 1 MiB; never passed in argv. */
  stdin?: string
  /** 逾時上限，預設 10 秒；逾時會終止子程序。 */
  timeoutMs?: number
  /** 每個輸出串流的上限，預設 1 MB；超過即終止並報錯。 */
  maxOutputBytes?: number
  cwd?: string
  /** 額外環境變數（合併在最小環境之上）。 */
  env?: Record<string, string>
  /** 非 0 退出時仍回傳結果，由呼叫方判讀（部分工具用 exit code 表達語意）。 */
  allowNonZeroExit?: boolean
}

export interface RunToolResult {
  code: number
  stdout: string
  stderr: string
  durationMs: number
}

/** 執行第三方 CLI 並收集輸出；錯誤一律轉成 ToolboxError。 */
export async function runTool(options: RunToolOptions): Promise<RunToolResult> {
  if (options.stdin !== undefined && Buffer.byteLength(options.stdin, 'utf8') > 1024 * 1024) {
    throw new ToolboxError('invalid-parameter', 'CLI stdin exceeds 1 MiB')
  }
  const timeoutMs = options.timeoutMs ?? 10_000
  const maxOutputBytes = options.maxOutputBytes ?? 1_000_000
  const startedAt = Date.now()
  const displayName = path.basename(options.command)

  return await new Promise<RunToolResult>((resolvePromise, rejectPromise) => {
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: minimalChildEnv(options.env),
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdinError: Error | undefined
    let settled = false
    let abortReason: 'timeout' | 'output-limit' | null = null

    const timer = setTimeout(() => {
      abortReason = 'timeout'
      child.kill()
    }, timeoutMs)

    const settle = (callback: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback()
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > maxOutputBytes) {
        abortReason = abortReason ?? 'output-limit'
        child.kill()
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes > maxOutputBytes) {
        abortReason = abortReason ?? 'output-limit'
        child.kill()
        return
      }
      stderrChunks.push(chunk)
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      settle(() => {
        if (error.code === 'ENOENT') {
          rejectPromise(
            new ToolboxError('not-found', `executable not found: ${options.command}`, {
              hint: 'install it with scripts/fetch-tool.mjs or set the module\'s *_BIN env var',
              cause: error,
            }),
          )
          return
        }
        rejectPromise(new ToolboxError('job-failed', `failed to run ${displayName}: ${error.message}`, { cause: error }))
      })
    })

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', error => { stdinError = error; child.kill() })
      child.stdin.end(options.stdin, 'utf8')
    }

    child.on('close', (code) => {
      settle(() => {
        if (abortReason === 'timeout') {
          rejectPromise(
            new ToolboxError('timeout', `${displayName} timed out after ${timeoutMs} ms`, {
              details: { timeoutMs, args: options.args ?? [] },
            }),
          )
          return
        }
        if (abortReason === 'output-limit') {
          rejectPromise(
            new ToolboxError('job-failed', `${displayName} produced more than ${maxOutputBytes} bytes on one stream`, {
              details: { maxOutputBytes },
            }),
          )
          return
        }
        if (stdinError) {
          rejectPromise(new ToolboxError('job-failed', 'CLI could not consume stdin', { cause: stdinError }))
          return
        }
        const exitCode = code ?? -1
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const stderr = Buffer.concat(stderrChunks).toString('utf8')
        if (exitCode !== 0 && options.allowNonZeroExit !== true) {
          rejectPromise(
            new ToolboxError('job-failed', `${displayName} exited with code ${exitCode}`, {
              details: { exitCode, stderr: stderr.slice(-2000) },
            }),
          )
          return
        }
        resolvePromise({ code: exitCode, stdout, stderr, durationMs: Date.now() - startedAt })
      })
    })
  })
}
