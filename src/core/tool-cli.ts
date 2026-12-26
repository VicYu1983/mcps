/**
 * 第三方 CLI 模組的共用外殼。
 *
 * 把「解析執行檔 → 執行 → 錯誤轉成 ToolboxError」集中一處，模組只負責
 * 組參數與解讀輸出。`.tools/<slug>/` 是夜間自動整合放下 release 的位置，
 * 找不到時才回退到 PATH；測試可注入 runner，不必真的安裝工具。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveToolBinary, runTool, type RunToolResult } from './cli.js'
import { ToolboxError } from './errors.js'

export interface ToolRunOptions {
  timeoutMs: number
  stdin?: string
  cwd?: string
  env?: Record<string, string>
  /** 非 0 退出時仍回傳結果，由呼叫方判讀（例如 CLI 用 exit code 表達語意）。 */
  allowNonZeroExit?: boolean
  /** 單一輸出串流上限，預設 1 MB。 */
  maxOutputBytes?: number
}

/** 可注入的執行器：測試用它替換真正的子行程。 */
export type ToolRunner = (command: string, args: string[], options: ToolRunOptions) => Promise<RunToolResult>

export interface ToolCliOptions {
  /** 環境變數名，例如 `IPERF3_BIN`；優先於其他來源。 */
  envVar: string
  /** `.tools/<slug>` 目錄（絕對路徑）。 */
  toolDir: string
  /** 候選檔名或相對路徑，依序嘗試。 */
  candidates: string[]
  /** 在 PATH 中尋找的名稱；省略時取 candidates 的 basename。 */
  pathNames?: string[]
  /** 測試或進階設定直接指定執行檔；不做存在檢查。 */
  cliPath?: string
  /** 測試注入點。 */
  runner?: ToolRunner
}

/** 專案根目錄：src/core 與 dist/core 往上兩層都是根。 */
export function projectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', '..')
}

/** `.tools/<slug>` 的絕對路徑。 */
export function toolsDir(slug: string): string {
  return path.join(projectRoot(), '.tools', slug)
}

/** 平台候選檔名：Windows 先找 .exe，再找無副檔名。 */
export function platformNames(name: string, extra: string[] = []): string[] {
  const names = process.platform === 'win32' ? [`${name}.exe`, name] : [name]
  return [...extra, ...names]
}

export class ToolCli {
  readonly #options: ToolCliOptions
  readonly #runner: ToolRunner
  #resolved: string | undefined

  constructor(options: ToolCliOptions) {
    this.#options = options
    this.#runner = options.runner ?? defaultRunner
  }

  /** 解析執行檔：cliPath → 環境變數 → `.tools` → PATH。 */
  resolve(): string {
    if (this.#resolved !== undefined) return this.#resolved
    if (this.#options.cliPath) {
      this.#resolved = this.#options.cliPath
      return this.#resolved
    }
    this.#resolved = resolveToolBinary({
      envVar: this.#options.envVar,
      toolDir: this.#options.toolDir,
      candidates: this.#options.candidates,
      ...(this.#options.pathNames ? { pathNames: this.#options.pathNames } : {}),
    })
    return this.#resolved
  }

  async run(args: string[], options: ToolRunOptions): Promise<RunToolResult> {
    const command = this.resolve()
    try {
      return await this.#runner(command, args, options)
    } catch (error) {
      if (error instanceof ToolboxError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('internal', `failed to run ${path.basename(command)}: ${message}`, {
        hint: `install the tool under ${this.#options.toolDir} or set ${this.#options.envVar}`,
        cause: error,
      })
    }
  }
}

const defaultRunner: ToolRunner = (command, args, options) =>
  runTool({
    command,
    args,
    timeoutMs: options.timeoutMs,
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.allowNonZeroExit !== undefined ? { allowNonZeroExit: options.allowNonZeroExit } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
  })

/** 取第一行非空、且看起來像錯誤的訊息；沒有就取第一行。 */
export function firstRelevantLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return (
    lines.find((line) => /error|failed|refused|timeout|denied|not permitted|invalid/i.test(line)) ??
    lines[0] ??
    ''
  )
}

/** 把文字截到上限，並回報原始長度。 */
export function limitText(text: string, limit: number): { text: string; truncated: boolean; totalChars: number } {
  if (text.length <= limit) return { text, truncated: false, totalChars: text.length }
  return { text: text.slice(0, limit), truncated: true, totalChars: text.length }
}

/** 非 0 退出碼轉成可讀的 ToolboxError。逾時由 runTool 直接拋 timeout。 */
export function cliFailure(result: RunToolResult, action: string, timeoutSec: number, code: string = 'protocol-error'): ToolboxError {
  const detail = firstRelevantLine(`${result.stderr}\n${result.stdout}`) || `exit code ${result.code}`
  return new ToolboxError(code, `${action} failed: ${detail}`, {
    hint:
      timeoutSec > 0
        ? `check the target, arguments and timeout (${timeoutSec} s); see details.stderr`
        : 'check the target, arguments and CLI installation',
    details: { exitCode: result.code, stderr: result.stderr.trim() },
  })
}
