import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { platformNames, projectRoot, ToolCli, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

const VERSION = 'v4.55.1'
const LIMIT = 256 * 1024
const TIMEOUT = 10000
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const segment = z.union([
  z.string().min(1).max(80).regex(/^[\p{L}\p{N}_ .-]+$/u),
  z.number().int().min(0).max(10000),
])

async function resolveLocalFile(input: string): Promise<string> {
  let file = path.resolve(input)
  try {
    if (process.platform === 'win32' && file.startsWith('\\\\')) throw new Error('network path')
    file = await realpath(file)
    if (process.platform === 'win32' && file.startsWith('\\\\')) throw new Error('network path')
    const info = await stat(file)
    if (!info.isFile() || info.size > LIMIT) throw new Error('not a regular file or size exceeds 256 KiB')
    return file
  } catch (cause) {
    throw new ToolboxError('invalid-parameter', 'path must be an accessible local regular file of at most 256 KiB', { field: 'path', cause })
  }
}

export interface YqModuleOptions {
  cliPath?: string
  runner?: ToolRunner
}

export function createYqModule(options: YqModuleOptions = {}) {
  const names = platformNames('yq', process.platform === 'win32' ? ['yq_windows_amd64.exe'] : [])
  const cli = new ToolCli({
    envVar: 'YQ_BIN',
    toolDir: toolsDir('yq'),
    candidates: [...names, ...names.map(name => path.join(projectRoot(), 'vendor', 'yq', VERSION, name))],
    pathNames: names,
    ...options,
  })

  const version = defineCommand({
    name: 'yq_version',
    title: 'yq version',
    description: 'Return the installed yq CLI version.',
    input: z.object({}).strict(),
    output: z.object({ version: z.string() }),
    annotations: readOnly,
    render: (output) => 'yq ' + output.version,
    async handler() {
      const result = await cli.run(['--version'], { timeoutMs: TIMEOUT })
      const version = /\bversion\s+v?([\d.]+)\s*$/i.exec(result.stdout.trim())?.[1]
      if (version === undefined) throw new ToolboxError('protocol-error', 'yq returned no version')
      return { version }
    },
  })

  const read = defineCommand({
    name: 'yq_read',
    title: 'Read a YAML or JSON document',
    description: 'Offline, read-only inspection of a local YAML/JSON file (maximum 256 KiB). Returns one JSON array element per document. ' +
      'Optional pathSegments selects map keys or array indices, e.g. ["devices", 0, "name"]; missing values may be null. ' +
      'No arbitrary expression, external reads, environment operations, file writes or network requests.',
    input: z.object({
      path: z.string().min(1).max(1024).regex(/^[^\0]+$/),
      format: z.enum(['yaml', 'json']),
      pathSegments: z.array(segment).max(16).optional(),
    }).strict(),
    output: z.object({ documents: z.array(z.unknown()), count: z.number().int().nonnegative() }),
    annotations: readOnly,
    render: (output) => JSON.stringify(output.documents),
    async handler(input) {
      const file = await resolveLocalFile(input.path)
      const expression = '[' + '.' + (input.pathSegments ?? []).map(key => '[' + JSON.stringify(key) + ']').join('') + ']'
      const result = await cli.run([
        'eval-all', '--security-disable-env-ops', '--security-disable-file-ops',
        '--input-format', input.format, '--output-format', 'json', '--indent', '0', '--no-colors',
        expression, '--', file,
      ], { timeoutMs: TIMEOUT, maxOutputBytes: LIMIT })
      try {
        const documents = z.array(z.unknown()).parse(JSON.parse(result.stdout))
        return { documents, count: documents.length }
      } catch (cause) {
        throw new ToolboxError('protocol-error', 'yq returned malformed document data', { cause })
      }
    },
  })
  return { commands: [version, read], cli }
}
