import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { cliFailure, limitText, platformNames, projectRoot, ToolCli, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

const VERSION = '0.51.3'
const TIMEOUT_SEC = 10
const MAX_RESULTS = 100
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

const Position = z.object({ line: z.number().int().nonnegative(), column: z.number().int().nonnegative() })
const CliMatch = z.object({
  file: z.string(),
  text: z.string(),
  range: z.object({ start: Position, end: Position }),
})
const SearchMatch = z.object({
  file: z.string(),
  lineNumber: z.number().int().positive(),
  columnNumber: z.number().int().positive(),
  endLineNumber: z.number().int().positive(),
  endColumnNumber: z.number().int().positive(),
  text: z.string(),
  textTruncated: z.boolean(),
})

async function resolveTarget(input: string): Promise<{ root: string; target: string }> {
  let target = path.resolve(input)
  if (process.platform === 'win32' && target.startsWith('\\\\')) {
    throw new ToolboxError('invalid-parameter', 'search path must be on a local drive', { field: 'path' })
  }
  let info
  try {
    target = await realpath(target)
    if (process.platform === 'win32' && target.startsWith('\\\\')) {
      throw new ToolboxError('invalid-parameter', 'search path must resolve to a local drive', { field: 'path' })
    }
    info = await stat(target)
  } catch (cause) {
    if (cause instanceof ToolboxError) throw cause
    throw new ToolboxError('invalid-parameter', 'search path must be accessible', { field: 'path', cause })
  }
  if (info.isDirectory()) return { root: target, target: '.' }
  if (info.isFile()) return { root: path.dirname(target), target: '.' + path.sep + path.basename(target) }
  throw new ToolboxError('invalid-parameter', 'search path must be a file or directory', { field: 'path' })
}

function parseMatches(stdout: string, root: string, maxResults: number) {
  try {
    const records = z.array(CliMatch).parse(JSON.parse(stdout))
    const matches = records.slice(0, maxResults).map((record): z.infer<typeof SearchMatch> => {
      const relative = path.relative(root, path.resolve(root, record.file))
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('match path is outside search root')
      }
      const preview = limitText(record.text, 1000)
      return {
        file: relative,
        lineNumber: record.range.start.line + 1,
        columnNumber: record.range.start.column + 1,
        endLineNumber: record.range.end.line + 1,
        endColumnNumber: record.range.end.column + 1,
        text: preview.text,
        textTruncated: preview.truncated,
      }
    })
    return { matches, count: matches.length, truncated: records.length > maxResults }
  } catch (cause) {
    throw new ToolboxError('protocol-error', 'ast-grep returned invalid match data', { cause })
  }
}

export interface AstGrepModuleOptions {
  cliPath?: string
  runner?: ToolRunner
}

export function createAstGrepModule(options: AstGrepModuleOptions = {}) {
  const names = platformNames('ast-grep')
  const cli = new ToolCli({
    envVar: 'AST_GREP_BIN',
    toolDir: toolsDir('ast-grep'),
    candidates: [...names, ...names.map((name) => path.join(projectRoot(), 'vendor', 'ast-grep', VERSION, name))],
    pathNames: names,
    ...options,
  })

  const version = defineCommand({
    name: 'ast_grep_version',
    title: 'ast-grep CLI version',
    description: 'Return the installed ast-grep version without searching or modifying files.',
    input: z.object({}).strict(),
    output: z.object({ version: z.string() }),
    annotations: readOnly,
    render: (output) => 'ast-grep ' + output.version,
    async handler() {
      const result = await cli.run(['--version'], { timeoutMs: TIMEOUT_SEC * 1000 })
      const value = /^ast-grep\s+([^\s]+)/.exec(result.stdout.trim())?.[1]
      if (value === undefined) throw new ToolboxError('protocol-error', 'ast-grep returned no version')
      return { version: value }
    },
  })

  const search = defineCommand({
    name: 'ast_grep_search',
    title: 'Search code by syntax structure',
    description: 'Read-only structural code search using AST patterns and metavariables, not regular expressions. ' +
      'Search a local file or directory in one built-in language. Respects ignore rules and skips hidden files/symlinks by default. ' +
      'Native custom languages, rewrites, and interactive mode are not enabled. Returns bounded matches with one-based positions; timeout 10 seconds.',
    input: z.object({
      path: z.string().min(1).max(1024).regex(/^[^\0]+$/).describe('Local file or directory to search'),
      pattern: z.string().min(1).max(1024).regex(/^[^\0]+$/).describe('ast-grep AST pattern, e.g. console.log($ARG)'),
      language: z.enum(['typescript', 'javascript', 'tsx', 'python', 'json', 'yaml', 'rust', 'go', 'java', 'c', 'cpp', 'html', 'css']),
      maxResults: z.number().int().min(1).max(MAX_RESULTS).optional().describe('Defaults to 30'),
    }).strict(),
    output: z.object({
      root: z.string(),
      count: z.number().int().nonnegative(),
      truncated: z.boolean(),
      matches: z.array(SearchMatch),
    }),
    annotations: readOnly,
    render: (output) => String(output.count) + ' structural match(es)' + (output.truncated ? ' (truncated)' : ''),
    async handler(input) {
      const { root, target } = await resolveTarget(input.path)
      const args = [
        'run', '--pattern=' + input.pattern, '--lang=' + input.language,
        '--custom-languages=ignore', '--json=compact', '--color=never', '--threads=2', '--', target,
      ]
      const result = await cli.run(args, { cwd: root, timeoutMs: TIMEOUT_SEC * 1000, allowNonZeroExit: true })
      if (result.code !== 0 && result.code !== 1) throw cliFailure(result, 'ast-grep search', TIMEOUT_SEC, 'job-failed')
      if (result.code === 1 && result.stdout.trim() === '' && result.stderr.trim() === '') {
        return { root, count: 0, truncated: false, matches: [] }
      }
      return { root, ...parseMatches(result.stdout, root, input.maxResults ?? 30) }
    },
  })

  return { commands: [version, search], cli }
}
