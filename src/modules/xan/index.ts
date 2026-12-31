import path from 'node:path'
import os from 'node:os'
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises'
import { z } from 'zod'
import { defineCommand } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { platformNames, projectRoot, ToolCli, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

const VERSION = '0.61.0'
const LIMIT = 256 * 1024
const ROWS = 2000
const COLS = 128
const RESULTS = 100
const TIMEOUT = 10000
const readonly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const invalid = (message: string): never => { throw new ToolboxError('invalid-parameter', message) }
const malformed = (): never => { throw new ToolboxError('protocol-error', 'Xan join returned invalid or incomplete row correspondence') }

// Strict RFC-style comma-separated values; UTF-8 BOM and CRLF supported.
// Never infer numbers, normalize cell contents, or accept ragged records.
function parseCsv(source: string): string[][] {
  const text = source.replace(/^\uFEFF/, '')
  const records: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let closed = false
  let started = false
  function cell() {
    if (row.length >= COLS) invalid('CSV exceeds 128 columns')
    row.push(field); field = ''; closed = false; started = false
  }
  function record() {
    cell(); records.push(row); row = []
    if (records.length > ROWS + 1) invalid('CSV exceeds 2000 data records')
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ }
        else { quoted = false; closed = true }
      } else field += c
      continue
    }
    if (c === ',') { cell(); continue }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      record(); continue
    }
    if (closed) invalid('Unexpected character after closing CSV quote')
    if (c === '"') {
      if (started) invalid('Unexpected quote in unquoted CSV field')
      quoted = true; started = true
    } else { field += c; started = true }
  }
  if (quoted) invalid('Unclosed CSV quote')
  if (row.length || started || closed) record()
  return records
}

interface Row { key: string[]; token: string; values: string[]; index: number }
interface Table { columns: string[]; rows: Row[]; byToken: Map<string, Row> }

function parseTable(text: string, keys: string[], tokenFor: (key: string[]) => string): Table {
  if (Buffer.byteLength(text, 'utf8') > LIMIT) invalid('CSV exceeds 256 KiB')
  const records = parseCsv(text)
  const columns = records.shift()
  if (!columns || !columns.length || columns.some(c => !c || c !== c.trim() || c.length > 100 || /[\x00-\x1f]/.test(c)) ||
      new Set(columns).size !== columns.length) return invalid('CSV headers must be unique, nonblank and at most 100 characters')
  const indices = keys.map(k => columns.indexOf(k))
  if (indices.some(i => i < 0)) invalid('Every keyColumns entry must name an existing header in both tables')
  const byToken = new Map<string, Row>()
  const rows = records.map((values, i) => {
    if (values.length !== columns.length) invalid('CSV data record length differs from header')
    const key = indices.map(j => values[j]!)
    if (key.some(k => k.trim() === '' || k.length > 256)) invalid('Key fields must be nonblank and at most 256 characters')
    const token = tokenFor(key)
    if (byToken.has(token)) invalid('Duplicate compound key in one CSV; comparison refused')
    const entry = { key, token, values, index: i + 1 }
    byToken.set(token, entry)
    return entry
  })
  return { columns, rows, byToken }
}

export interface XanModuleOptions { cliPath?: string; runner?: ToolRunner }
export function createXanModule(options: XanModuleOptions = {}) {
  const names = platformNames('xan')
  const cli = new ToolCli({ envVar: 'XAN_BIN', toolDir: toolsDir('xan'),
    candidates: [...names, ...names.map(n => path.join(projectRoot(), 'vendor', 'xan', VERSION, n))], pathNames: names, ...options })
  const version = defineCommand({
    name: 'xan_version', title: 'Xan CLI version', description: 'Read installed Xan version offline.',
    input: z.object({}).strict(), output: z.object({ version: z.string() }), annotations: readonly,
    render: o => o.version,
    async handler() {
      const r = await cli.run(['--version'], { timeoutMs: TIMEOUT, maxOutputBytes: 4096 })
      const version = /^(?:xan\s+)?v?(\d+\.\d+\.\d+)$/i.exec(r.stdout.trim())?.[1]
      if (!version) throw new ToolboxError('protocol-error', 'Xan returned no version')
      return { version }
    },
  })
  const item = z.object({ key: z.array(z.string()), leftRow: z.number().int().positive().nullable(),
    rightRow: z.number().int().positive().nullable(), changedColumns: z.array(z.string()) })
  const compare = defineCommand({
    name: 'xan_csv_compare', title: 'Compare two CSV tables by exact compound key',
    description: 'Offline full outer CSV comparison. Pass two CSV texts (each max 256 KiB and 2000 rows) and 1–4 exact header names, e.g. bus, station, point. Same unique column set, column order may differ. Preserves leading zeros and case; refuses blank or duplicate keys, ragged/malformed CSV and differing column sets. Reports left-only, right-only, changed and unchanged file records, not proof of actual installation/removal. No paths, user file writes, expressions or network calls.',
    input: z.object({ leftCsv: z.string().min(1).max(LIMIT).regex(/^[^\0]+$/),
      rightCsv: z.string().min(1).max(LIMIT).regex(/^[^\0]+$/),
      keyColumns: z.array(z.string().min(1).max(100)).min(1).max(4) }).strict(),
    output: z.object({ keyColumns: z.array(z.string()), leftRows: z.number(), rightRows: z.number(),
      leftOnlyCount: z.number(), rightOnlyCount: z.number(), changedCount: z.number(), unchangedCount: z.number(),
      leftOnly: z.array(item), rightOnly: z.array(item), changed: z.array(item), truncated: z.boolean() }),
    annotations: readonly, render: o => JSON.stringify(o),
    async handler(input) {
      if (new Set(input.keyColumns).size !== input.keyColumns.length) invalid('keyColumns must be distinct')
      // One opaque token per exact tuple, shared across both inputs. No original
      // values or paths are passed to the CLI, even in its bounded scratch file.
      const tokens = new Map<string, string>()
      const tokenFor = (key: string[]) => {
        const encoded = JSON.stringify(key)
        const existing = tokens.get(encoded)
        if (existing !== undefined) return existing
        const token = 'k' + (tokens.size + 1)
        tokens.set(encoded, token)
        return token
      }
      const left = parseTable(input.leftCsv, input.keyColumns, tokenFor)
      const right = parseTable(input.rightCsv, input.keyColumns, tokenFor)
      if (left.columns.length !== right.columns.length || left.columns.some(c => !right.columns.includes(c))) {
        invalid('Both CSV tables must have the same column names')
      }
      const payload = (table: Table) => 'key,row\n' + table.rows.map(r => r.token + ',' + r.index + '\n').join('')
      const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-xan-'))
      const rightFile = path.join(dir, 'right.csv')
      let output: string
      let written = false
      try {
        await writeFile(rightFile, payload(right), { flag: 'wx', mode: 0o600 }); written = true
        const r = await cli.run(['join', '--full', '--drop-key', 'none', '--prefix-left', 'l_', '--prefix-right', 'r_',
          'key', '-', 'key', rightFile], { stdin: payload(left), timeoutMs: TIMEOUT, maxOutputBytes: 256 * 1024 })
        output = r.stdout
      } finally {
        if (written) await unlink(rightFile)
        await rmdir(dir)
      }
      // Validate every emitted match; no truncation or malformed result can be
      // interpreted as a successful comparison.
      const lines = output.trimEnd().split(/\r?\n/)
      if (lines.shift() !== 'l_key,l_row,r_key,r_row') malformed()
      const usedL = new Set<string>(), usedR = new Set<string>()
      type Entry = z.infer<typeof item>
      const leftOnly: Entry[] = [], rightOnly: Entry[] = [], changed: Entry[] = []
      let unchangedCount = 0
      for (const line of lines) {
        const parts = line.split(',')
        if (parts.length !== 4) malformed()
        const [lt, li, rt, ri] = parts as [string,string,string,string]
        const l = lt ? left.byToken.get(lt) : undefined
        const r = rt ? right.byToken.get(rt) : undefined
        if ((!lt && li) || (!rt && ri) ||
            (lt && (!l || String(l.index) !== li || usedL.has(lt))) ||
            (rt && (!r || String(r.index) !== ri || usedR.has(rt))) ||
            (!l && !r) || (l && r && lt !== rt) ||
            (l && !r && right.byToken.has(lt)) || (r && !l && left.byToken.has(rt))) malformed()
        if (l) usedL.add(lt)
        if (r) usedR.add(rt)
        const key = (l ?? r)!.key
        const entry: Entry = { key, leftRow: l?.index ?? null, rightRow: r?.index ?? null, changedColumns: [] }
        if (!r) leftOnly.push(entry)
        else if (!l) rightOnly.push(entry)
        else {
          entry.changedColumns = left.columns.filter((c,i) => l.values[i] !== r.values[right.columns.indexOf(c)])
          if (entry.changedColumns.length) changed.push(entry)
          else unchangedCount++
        }
      }
      if (usedL.size !== left.rows.length || usedR.size !== right.rows.length) malformed()
      const order = (a: Entry,b: Entry) => (a.leftRow ?? a.rightRow!) - (b.leftRow ?? b.rightRow!)
      return { keyColumns: input.keyColumns, leftRows: left.rows.length, rightRows: right.rows.length,
        leftOnlyCount:leftOnly.length, rightOnlyCount:rightOnly.length, changedCount:changed.length, unchangedCount,
        leftOnly:leftOnly.sort(order).slice(0,RESULTS), rightOnly:rightOnly.sort(order).slice(0,RESULTS),
        changed:changed.sort(order).slice(0,RESULTS), truncated:[leftOnly,rightOnly,changed].some(a=>a.length>RESULTS) }
    },
  })
  return { commands: [version, compare], cli }
}
