import path from 'node:path'
import { z } from 'zod'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { platformNames, projectRoot, ToolCli, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

const VERSION = 'v3.12.1'
const INPUT_LIMIT = 256 * 1024
const OUTPUT_LIMIT = 512 * 1024
const TIMEOUT = 10000
const MAX_ROWS = 2000
const MAX_RESULTS = 100
const readonly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

export interface DaselModuleOptions { cliPath?: string; runner?: ToolRunner }

export function createDaselModule(options: DaselModuleOptions = {}) {
  const names = platformNames('dasel', process.platform === 'win32' ? ['dasel_windows_amd64.exe'] : [])
  const cli = new ToolCli({ envVar: 'DASEL_BIN', toolDir: toolsDir('dasel'),
    candidates: [...names, ...names.map(name => path.join(projectRoot(), 'vendor', 'dasel', VERSION, name))],
    pathNames: names, ...options })
  const version = defineCommand({
    name: 'dasel_version', title: 'Dasel CLI version', description: 'Read the installed Dasel CLI version, offline.',
    input: z.object({}).strict(), output: z.object({ version: z.string() }), annotations: readonly,
    render: output => 'dasel ' + output.version,
    async handler() {
      const result = await cli.run(['version'], { timeoutMs: TIMEOUT, maxOutputBytes: 4096 })
      const v = /^v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i.exec(result.stdout.trim())?.[1]
      if (!v) throw new ToolboxError('protocol-error', 'dasel returned no version')
      return { version: v }
    },
  })

  const check = defineCommand({
    name: 'dasel_csv_check', title: 'Check compound keys in a CSV table',
    description: 'Offline CSV quality check using Dasel with a fixed CSV-to-JSON conversion. Supply comma-separated UTF-8 CSV text (max 256 KiB, 2000 data records) and 1–4 exact header names, e.g. bus, station, point. Headers must be unique, unquoted, nonblank and without surrounding whitespace; quoted values are supported. Preserves leading zeros; reports duplicate nonblank compound keys and blank-key data record indices (1-based, not physical line numbers). No paths, file writes, custom queries or network access.',
    input: z.object({
      csvText: z.string().min(1).max(INPUT_LIMIT).regex(/^[^\0]+$/),
      keyColumns: z.array(z.string().min(1).max(100)).min(1).max(4),
    }).strict(),
    output: z.object({
      columns: z.array(z.string()), rowCount: z.number().int().nonnegative(),
      duplicateGroupCount: z.number().int().nonnegative(),
      duplicateGroups: z.array(z.object({ key: z.array(z.string()), rows: z.array(z.number().int().positive()), rowCount:z.number().int().positive() })),
      blankKeyRowCount: z.number().int().nonnegative(), blankKeyRows: z.array(z.number().int().positive()), truncated: z.boolean(),
    }),
    annotations: readonly,
    render: o => JSON.stringify(o),
    async handler(input) {
      if (Buffer.byteLength(input.csvText, 'utf8') > INPUT_LIMIT) throw new ToolboxError('invalid-parameter', 'CSV exceeds 256 KiB')
      const text = input.csvText.replace(/^\uFEFF/, '')
      const first = text.split(/\r?\n/, 1)[0] ?? ''
      const columns = first.split(',')
      if (columns.length > 128 || columns.some(c => !c || c !== c.trim() || c.length > 100 || /["\r\n\x00-\x1f]/.test(c)) || new Set(columns).size !== columns.length) {
        throw new ToolboxError('invalid-parameter', 'CSV header must have unique, plain, nonblank column names')
      }
      if (new Set(input.keyColumns).size !== input.keyColumns.length || input.keyColumns.some(c => !columns.includes(c))) {
        throw new ToolboxError('invalid-parameter', 'keyColumns must name distinct existing CSV headers')
      }
      // Fixed query only. Explicit null-device config suppresses user home config; data on stdin, never argv.
      const result = await cli.run(['query', '--config', process.platform === 'win32' ? 'NUL' : '/dev/null',
        '-i', 'csv', '-o', 'json', '--compact'], { stdin: text, timeoutMs: TIMEOUT, maxOutputBytes: OUTPUT_LIMIT })
      let rows: Record<string, string>[]
      try { rows = z.array(z.record(z.string(), z.string())).max(MAX_ROWS).parse(JSON.parse(result.stdout)) }
      catch (error) { throw new ToolboxError('protocol-error', 'CSV output malformed or exceeds 2000 records', { cause: error }) }
      const groups = new Map<string, { key: string[]; rows: number[] }>()
      const blankKeyRows: number[] = []
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!
        if (Object.keys(row).length !== columns.length || columns.some(c => !Object.hasOwn(row, c))) {
          throw new ToolboxError('protocol-error', 'CSV output columns do not match the unique header')
        }
        const key = input.keyColumns.map(c => row[c]!)
        if (key.some(v => v.trim() === '')) { blankKeyRows.push(i + 1); continue }
        const encoded = JSON.stringify(key)
        const group = groups.get(encoded)
        if (group) group.rows.push(i + 1)
        else groups.set(encoded, { key, rows: [i + 1] })
      }
      const duplicates = [...groups.values()].filter(g => g.rows.length > 1)
      return {
        columns, rowCount: rows.length,
        duplicateGroupCount: duplicates.length,
        duplicateGroups: duplicates.slice(0, MAX_RESULTS).map(g => ({ key: g.key, rows: g.rows.slice(0, MAX_RESULTS), rowCount: g.rows.length })),
        blankKeyRowCount: blankKeyRows.length, blankKeyRows: blankKeyRows.slice(0, MAX_RESULTS),
        truncated: duplicates.length > MAX_RESULTS || duplicates.some(g => g.rows.length > MAX_RESULTS) || blankKeyRows.length > MAX_RESULTS,
      }
    },
  })
  return { commands: [version, check], cli }
}
