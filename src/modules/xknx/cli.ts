/**
 * XKNX 模組核心：定位 xknx CLI、呼叫其 Python 環境做唯讀查詢與離線解碼。
 *
 * 只包 version／help／scan／group read 與離線 decode；刻意不提供
 * group write 或 monitor，絕不對 KNX 匯流排寫入或控制設備。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { runTool, type RunToolResult } from '../../core/cli.js'
import { ToolboxError } from '../../core/errors.js'
import { ToolCli, platformNames, toolsDir, type ToolRunOptions, type ToolRunner } from '../../core/tool-cli.js'

const VERSION_SCRIPT = 'from xknx.__version__ import __version__; print(__version__)'

const DECODE_SCRIPT = `import sys
try:
    from xknx.dpt import DPTArray, DPTBase, DPTBinary
except Exception as exc:
    print(f"import xknx failed: {exc}", file=sys.stderr)
    sys.exit(3)
value_type = sys.argv[1]
hex_bytes = sys.argv[2]
try:
    raw = bytes.fromhex(hex_bytes)
    cls = DPTBase.parse_transcoder(value_type.strip())
    if cls is None:
        print(f"不認得的 DPT 型別：{value_type}", file=sys.stderr)
        sys.exit(2)
    try:
        value = cls.from_knx(DPTArray(tuple(raw)))
    except Exception:
        if len(raw) == 1 and raw[0] in (0, 1):
            value = cls.from_knx(DPTBinary(raw[0]))
        else:
            raise
except SystemExit:
    raise
except Exception as exc:
    print(str(exc), file=sys.stderr)
    sys.exit(2)
unit = getattr(cls, "unit", None)
print(f"DPT {value_type.strip()}（{cls.__name__}）位元組 {hex_bytes.upper()} 解碼為：{value}" + (f" {unit}" if unit else ""))`

function pythonEnv(extra: Record<string, string> | undefined): Record<string, string> {
  return { ...extra, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
}

function siblingPython(command: string): string | null {
  const dir = path.dirname(command)
  const names =
    process.platform === 'win32'
      ? ['python.exe', 'python3.exe']
      : ['python', 'python3']
  for (const name of names) {
    const candidate = path.join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export interface XknxCliOptions {
  cliPath?: string
  runner?: ToolRunner
  /** 測試或進階設定：xknx 套件所在的 Python 解譯器。 */
  pythonPath?: string
}

export class XknxCli {
  readonly cli: ToolCli
  readonly #runner: ToolRunner
  readonly #pythonPath: string | undefined

  constructor(options: XknxCliOptions = {}) {
    const runner: ToolRunner =
      options.runner ??
      ((command, args, runOptions: ToolRunOptions): Promise<RunToolResult> =>
        runTool({
          command,
          args,
          timeoutMs: runOptions.timeoutMs,
          ...(runOptions.cwd ? { cwd: runOptions.cwd } : {}),
          ...(runOptions.env ? { env: runOptions.env } : {}),
          ...(runOptions.allowNonZeroExit !== undefined ? { allowNonZeroExit: runOptions.allowNonZeroExit } : {}),
          ...(runOptions.maxOutputBytes !== undefined ? { maxOutputBytes: runOptions.maxOutputBytes } : {}),
        }))
    this.#runner = runner
    this.#pythonPath = options.pythonPath
    this.cli = new ToolCli({
      envVar: 'XKNX_BIN',
      toolDir: toolsDir('xknx'),
      candidates: ['venv/Scripts/xknx.exe', 'venv/bin/xknx', ...platformNames('xknx')],
      pathNames: ['xknx'],
      ...(options.cliPath ? { cliPath: options.cliPath } : {}),
      runner,
    })
  }

  resolve(): string {
    return this.cli.resolve()
  }

  run(args: string[], options: ToolRunOptions): Promise<RunToolResult> {
    return this.cli.run(args, { ...options, env: pythonEnv(options.env) })
  }

  #pythonCommand(): string {
    if (this.#pythonPath) return this.#pythonPath
    const found = siblingPython(this.resolve())
    if (found !== null) return found
    throw new ToolboxError('not-found', '找不到與 xknx 同環境的 Python 解譯器', {
      hint: 'install xknx into a venv under .tools/xknx or set XKNX_BIN to that environment\'s xknx executable',
    })
  }

  async #runPython(args: string[], timeoutSec: number): Promise<RunToolResult> {
    const command = this.#pythonCommand()
    try {
      return await this.#runner(command, ['-c', ...args], {
        timeoutMs: timeoutSec * 1000,
        allowNonZeroExit: true,
        env: pythonEnv(undefined),
      })
    } catch (error) {
      if (error instanceof ToolboxError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolboxError('internal', `failed to run Python for xknx: ${message}`, { cause: error })
    }
  }

  async version(): Promise<string> {
    const result = await this.#runPython([VERSION_SCRIPT], 15)
    if (result.code !== 0) {
      throw new ToolboxError('protocol-error', `xknx version failed: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`, {
        hint: 'check that xknx is installed in the Python environment beside XKNX_BIN',
        details: { exitCode: result.code, stderr: result.stderr.trim() },
      })
    }
    const version = result.stdout.trim()
    if (version === '') {
      throw new ToolboxError('protocol-error', 'xknx version returned no version string')
    }
    return `xknx ${version}`
  }

  async decodeDpt(valueType: string, hexBytes: string): Promise<string> {
    const result = await this.#runPython([DECODE_SCRIPT, valueType, hexBytes], 15)
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
      if (result.code === 2) {
        throw new ToolboxError('invalid-parameter', detail)
      }
      throw new ToolboxError('protocol-error', `xknx DPT decode failed: ${detail}`, {
        hint: 'check that xknx is installed in the Python environment beside XKNX_BIN',
        details: { exitCode: result.code, stderr: result.stderr.trim() },
      })
    }
    return result.stdout.trim()
  }
}
