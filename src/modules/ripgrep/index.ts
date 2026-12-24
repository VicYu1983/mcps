import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { cliFailure, limitText, platformNames, ToolCli, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

const DEFAULT_MAX_RESULTS = 50
const MAX_RESULTS = 200
const TIMEOUT_SEC = 10
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

const EncodedText = z.union([z.object({ text: z.string() }), z.object({ bytes: z.string() })])
const MatchRecord = z.object({
  data: z.object({ path: EncodedText, line_number: z.number().int().positive(), lines: EncodedText }),
})
const SearchMatch = z.object({
  file: z.string(),
  lineNumber: z.number().int().positive(),
  text: z.string(),
  textTruncated: z.boolean(),
})

function decodeText(value: z.infer<typeof EncodedText>): string {
  return 'text' in value ? value.text : Buffer.from(value.bytes, 'base64').toString('utf8')
}

function searchMatches(stdout: string, maxResults: number): { matches: z.infer<typeof SearchMatch>[]; truncated: boolean } {
  const matches: z.infer<typeof SearchMatch>[] = []
  try {
    for (const line of stdout.split(/\r?\n/)) {
      if (line === '') continue
      const record = JSON.parse(line)
      if (record.type !== 'match') continue
      if (matches.length === maxResults) return { matches, truncated: true }
      const { data } = MatchRecord.parse(record)
      const preview = limitText(decodeText(data.lines).replace(/\r?\n$/, ''), 500)
      matches.push({
        file: path.normalize(decodeText(data.path)),
        lineNumber: data.line_number,
        text: preview.text,
        textTruncated: preview.truncated,
      })
    }
  } catch (cause) {
    throw new ToolboxError('protocol-error', 'ripgrep returned invalid match data', { cause })
  }
  return { matches, truncated: false }
}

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
  if (info.isFile()) return { root: path.dirname(target), target: `.${path.sep}${path.basename(target)}` }
  throw new ToolboxError('invalid-parameter', 'search path must be a file or directory', { field: 'path' })
}

export interface RipgrepModuleOptions {
  cliPath?: string
  runner?: ToolRunner
}

export function createRipgrepModule(options: RipgrepModuleOptions = {}) {
  const cli = new ToolCli({
    envVar: 'RIPGREP_BIN',
    toolDir: toolsDir('ripgrep'),
    candidates: platformNames('rg'),
    ...options,
  })

  const version = defineCommand({
    name: 'ripgrep_version',
    title: 'ripgrep CLI version',
    description: 'Return the installed ripgrep CLI version without searching files.',
    input: z.object({}),
    output: z.object({ version: z.string() }),
    annotations: readOnly,
    render: (output) => `ripgrep ${output.version}`,
    async handler() {
      const result = await cli.run(['--version'], { timeoutMs: TIMEOUT_SEC * 1000 })
      const value = /^ripgrep\s+([^\s]+)/.exec(result.stdout)?.[1]
      if (value === undefined) throw new ToolboxError('protocol-error', 'ripgrep returned no version')
      return { version: value }
    },
  })

  const search = defineCommand({
    name: 'ripgrep_search_text',
    title: 'Search local text with ripgrep',
    description:
      'Search a local file or directory for text and return matching lines with relative paths and line numbers. ' +
      'Uses a literal pattern by default. Recursive searches respect ignore rules and skip hidden files and symlinks by default. ' +
      'Returns up to 200 matches and times out after 10 seconds. Narrow the scope or pattern for large searches.',
    input: z.object({
      path: z.string().min(1).max(1024).regex(/^[^\0]+$/).describe('Local file or directory to search'),
      pattern: z.string().min(1).max(512).regex(/^[^\0\r\n]+$/).describe('Single-line text or ripgrep regular expression'),
      regex: z.boolean().optional().describe('Treat the pattern as a regular expression. Defaults to false'),
      ignoreCase: z.boolean().optional().describe('Search case-insensitively. Defaults to false'),
      maxResults: z.number().int().min(1).max(MAX_RESULTS).optional().describe(`Defaults to ${DEFAULT_MAX_RESULTS}`),
    }),
    output: z.object({
      root: z.string(),
      count: z.number().int().nonnegative(),
      truncated: z.boolean(),
      matches: z.array(SearchMatch),
    }),
    annotations: readOnly,
    render: (output) => `${output.count} matching line(s) under ${output.root}${output.truncated ? ' (truncated)' : ''}`,
    async handler(input) {
      const { root, target } = await resolveTarget(input.path)
      const maxResults = input.maxResults ?? DEFAULT_MAX_RESULTS
      const args = ['--no-config', '--json', '--no-require-git', '--max-count', String(maxResults + 1)]
      if (!input.regex) args.push('--fixed-strings')
      if (input.ignoreCase) args.push('--ignore-case')
      args.push(`--regexp=${input.pattern}`, '--', target)
      const result = await cli.run(args, { cwd: root, timeoutMs: TIMEOUT_SEC * 1000, allowNonZeroExit: true })
      if (result.code !== 0 && result.code !== 1) {
        if (input.regex && result.stderr.includes('regex parse error')) {
          throw new ToolboxError('invalid-parameter', 'ripgrep could not parse the regular expression', { field: 'pattern' })
        }
        throw cliFailure(result, 'ripgrep search', TIMEOUT_SEC, 'job-failed')
      }
      const { matches, truncated } = searchMatches(result.stdout, maxResults)
      return { root, count: matches.length, truncated, matches }
    },
  })

  return { commands: [version, search], cli }
}
