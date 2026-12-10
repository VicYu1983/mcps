/**
 * fd 模块：命令定义。
 *
 * 只做唯讀的檔案/目錄搜尋，不讀檔案內容。兩個工具：
 *   fd_version   回傳 CLI 版本，不掃描
 *   fd_search    在指定目錄列出符合 pattern 的項目，結果有硬上限
 *
 * 刻意不包 --exec / --list-details：前者會執行任意命令，後者會呼叫外部 ls。
 */
import { statSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { FdCli, type FdCliOptions, type FdRunResult } from './cli.js'

const SEARCH_MODES = ['regex', 'glob', 'fixed'] as const
const ENTRY_TYPES = ['any', 'file', 'directory', 'symlink', 'executable', 'empty'] as const

const DEFAULT_MAX_RESULTS = 50
const MAX_RESULTS_LIMIT = 200
const DEFAULT_TIMEOUT_SEC = 10
const MAX_TIMEOUT_SEC = 20
const MAX_ENTRY_CHARS = 2048
const MAX_RESULT_CHARS = 256 * 1024

const ModeSchema = z.enum([...SEARCH_MODES])
const TypeSchema = z.enum([...ENTRY_TYPES])

function resolveRoot(input: string | undefined): string {
  const root = path.resolve(input ?? '.')
  let stats
  try {
    stats = statSync(root)
  } catch {
    throw new ToolboxError('invalid-parameter', `search path does not exist: ${root}`, { field: 'path' })
  }
  if (!stats.isDirectory()) {
    throw new ToolboxError('invalid-parameter', `search path is not a directory: ${root}`, { field: 'path' })
  }
  return root
}

/** fd -e 不接受前导点；统一去掉并限制字元，避免變成奇怪的路徑。 */
function normalizeExtension(value: string | undefined): string | null {
  if (value === undefined) return null
  const extension = value.trim().replace(/^\.+/, '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(extension)) {
    throw new ToolboxError(
      'invalid-parameter',
      'extension must be 1-32 letters, digits, dots, dashes or underscores',
      { field: 'extension' },
    )
  }
  return extension
}

interface ParsedOutput {
  entries: string[]
  truncated: boolean
}

/** 用 --print0 输出，避免檔名含换行时切错；同时限制数量与总字元数。 */
function parseEntries(stdout: string, maxResults: number): ParsedOutput {
  const raw = stdout
    .split('\0')
    .map((entry) => entry.replace(/\r/g, ''))
    .filter((entry) => entry !== '')
  let truncated = raw.length >= maxResults
  const entries: string[] = []
  let used = 0
  for (const entry of raw) {
    if (entry.length > MAX_ENTRY_CHARS) {
      truncated = true
      continue
    }
    if (used + entry.length + 1 > MAX_RESULT_CHARS) {
      truncated = true
      break
    }
    entries.push(entry)
    used += entry.length + 1
  }
  return { entries, truncated }
}

function failure(result: FdRunResult, action: string, timeoutSec: number): ToolboxError {
  if (result.timedOut) {
    return new ToolboxError('timeout', `${action} timed out after ${timeoutSec} s`, {
      hint: 'narrow the search path, add filters, or lower maxResults',
      details: { stderr: result.stderr.trim() },
    })
  }
  const detail = result.stderr.trim().split(/\r?\n/)[0] ?? `exit code ${result.exitCode}`
  return new ToolboxError('internal', `${action} failed: ${detail}`, {
    details: { exitCode: result.exitCode, stderr: result.stderr.trim() },
  })
}

export interface FdModuleOptions extends FdCliOptions {}

export interface FdModule {
  commands: CommandDefinition[]
  cli: FdCli
}

export function createFdModule(options: FdModuleOptions = {}): FdModule {
  const cli = new FdCli(options)

  const version = defineCommand({
    name: 'fd_version',
    title: 'fd CLI version',
    description:
      'Return the bundled fd CLI version (fd --version) without searching anything. ' +
      'Use it as the safest first check that the CLI is installed and runnable.',
    input: z.object({}),
    output: z.object({
      version: z.string(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) => output.summary,
    async handler(_input, ctx) {
      const result = await cli.run(['--version'], {
        cwd: process.cwd(),
        timeoutMs: 10000,
        signal: ctx.signal,
      })
      if (result.timedOut || result.exitCode !== 0) throw failure(result, 'fd --version', 10)
      const line = result.stdout.trim().split(/\r?\n/)[0] ?? ''
      const value = line.replace(/^fd\s+/i, '').trim()
      if (value === '') {
        throw new ToolboxError('protocol-error', 'fd --version returned no version string', {
          details: { stderr: result.stderr.trim() },
        })
      }
      return { version: value, summary: `fd ${value}` }
    },
  })

  const search = defineCommand({
    name: 'fd_search',
    title: 'Find files and directories with fd',
    description:
      'List files and directories under a root that match a pattern, using the bundled fd CLI. ' +
      'This is a read-only name/path search: it does not read file contents and never executes anything. ' +
      'Pattern is a regex by default; switch mode to "glob" or "fixed" for literal/glob matching. ' +
      'Results are capped (default 50, max 200) and the call times out after 10 s by default (max 20 s). ' +
      'Hidden files are skipped unless hidden=true; .gitignore rules are respected unless noIgnore=true. ' +
      'Use absolutePaths=true when the caller needs full paths.',
    input: z.object({
      path: z.string().min(1).max(1024).optional().describe('搜索根目录（絕對或相對目前工作目錄；預設 .）'),
      pattern: z.string().max(256).optional().describe('檔名 pattern；省略代表全部。可含空白，不需自行轉義 shell'),
      mode: ModeSchema.optional().describe('regex（預設）、glob 或 fixed 字面比對'),
      type: TypeSchema.optional().describe('any（預設）、file、directory、symlink、executable、empty'),
      extension: z.string().max(32).optional().describe('副檔名過濾，例如 log 或 .json（前導點可省略）'),
      caseSensitive: z.boolean().optional().describe('true 區分大小寫；false 忽略；省略為 smart case'),
      maxDepth: z.number().int().min(1).max(32).optional().describe('最大遞迴深度（預設不限）'),
      hidden: z.boolean().optional().describe('包含隱藏檔（預設 false）'),
      noIgnore: z.boolean().optional().describe('忽略 .gitignore/.fdignore（預設 false）'),
      absolutePaths: z.boolean().optional().describe('輸出絕對路徑（預設相對搜尋根目錄）'),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(MAX_RESULTS_LIMIT)
        .optional()
        .describe(`結果上限（預設 ${DEFAULT_MAX_RESULTS}，最大 ${MAX_RESULTS_LIMIT}）`),
      timeoutSec: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SEC)
        .optional()
        .describe(`逾時秒數（預設 ${DEFAULT_TIMEOUT_SEC}，最大 ${MAX_TIMEOUT_SEC}）`),
    }),
    output: z.object({
      ok: z.boolean(),
      root: z.string(),
      pattern: z.string(),
      mode: ModeSchema,
      type: TypeSchema,
      extension: z.string().nullable(),
      maxDepth: z.number().int().nullable(),
      maxResults: z.number().int(),
      hidden: z.boolean(),
      noIgnore: z.boolean(),
      absolutePaths: z.boolean(),
      count: z.number().int(),
      truncated: z.boolean(),
      entries: z.array(z.string()),
      exitCode: z.number().int().nullable(),
      durationMs: z.number().int(),
      stderr: z.string(),
      summary: z.string(),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    render: (output) =>
      output.entries.length === 0 ? output.summary : `${output.summary}\n\n${output.entries.join('\n')}`,
    async handler(input, ctx) {
      const root = resolveRoot(input.path)
      const pattern = input.pattern ?? ''
      if (pattern.includes('\0')) {
        throw new ToolboxError('invalid-parameter', 'pattern must not contain NUL characters', { field: 'pattern' })
      }
      const mode = input.mode ?? 'regex'
      const type = input.type ?? 'any'
      const extension = normalizeExtension(input.extension)
      const maxDepth = input.maxDepth ?? null
      const hidden = input.hidden ?? false
      const noIgnore = input.noIgnore ?? false
      const absolutePaths = input.absolutePaths ?? false
      const maxResults = input.maxResults ?? DEFAULT_MAX_RESULTS
      const timeoutSec = input.timeoutSec ?? DEFAULT_TIMEOUT_SEC

      const args = ['--color', 'never', '--print0', '--max-results', String(maxResults)]
      if (mode === 'glob') args.push('--glob')
      else if (mode === 'fixed') args.push('--fixed-strings')
      if (input.caseSensitive === true) args.push('--case-sensitive')
      else if (input.caseSensitive === false) args.push('--ignore-case')
      if (type !== 'any') args.push('--type', type)
      if (extension !== null) args.push('--extension', extension)
      if (maxDepth !== null) args.push('--max-depth', String(maxDepth))
      if (hidden) args.push('--hidden')
      if (noIgnore) args.push('--no-ignore')
      if (absolutePaths) args.push('--absolute-path')
      // "--" 之后 pattern 一律视为位置参数，开头的 '-' 不会被当成旗标。
      if (pattern !== '') args.push('--', pattern)

      const result = await cli.run(args, { cwd: root, timeoutMs: timeoutSec * 1000, signal: ctx.signal })
      if (result.timedOut || result.exitCode !== 0) throw failure(result, `fd search in ${root}`, timeoutSec)

      const parsed = parseEntries(result.stdout, maxResults)
      const truncated = parsed.truncated || parsed.entries.length >= maxResults
      const noun = parsed.entries.length === 1 ? 'entry' : 'entries'
      const patternNote = pattern === '' ? '' : ` matching ${JSON.stringify(pattern)}`
      const summary =
        `found ${parsed.entries.length} ${noun}${patternNote} under ${root} in ${result.durationMs} ms` +
        (truncated ? ' (truncated)' : '')

      return {
        ok: true,
        root,
        pattern,
        mode,
        type,
        extension,
        maxDepth,
        maxResults,
        hidden,
        noIgnore,
        absolutePaths,
        count: parsed.entries.length,
        truncated,
        entries: parsed.entries,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stderr: result.stderr.trim(),
        summary,
      }
    },
  })

  return { commands: [version, search], cli }
}
