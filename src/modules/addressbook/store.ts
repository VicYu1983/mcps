/**
 * 案場地址簿儲存層。
 *
 * 讀取順序：
 *   1. 可寫檔（ADDRESS_BOOK_FILE，或預設 data/address-book.local.json）
 *   2. 內建 data/address-book.json
 *
 * 寫入永遠只寫可寫檔，內建檔保持原樣；可寫檔不存在時，第一次寫入會從
 * 目前載入的內容整份落盤。這樣「內建當種子、外部當覆寫」不會互相污染。
 *
 * 寫入採原子替換（temp + rename）並保留上一版 .bak，避免中途斷電留下半個 JSON。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolboxError } from '../../core/errors.js'
import {
  BookSchema,
  SiteSchema,
  summarizeSite,
  assertBookLimits,
  type Book,
  type Site,
  type SiteSummary,
} from './schema.js'

export type BookSource = 'built-in' | 'local' | 'external'

export interface AddressBookStoreOptions {
  /** 內建資料檔；預設 <專案根>/data/address-book.json。 */
  builtinPath?: string
  /** 可寫檔；預設 ADDRESS_BOOK_FILE，未設定時為 data/address-book.local.json。 */
  writePath?: string
  /** 測試注入環境變數。 */
  env?: NodeJS.ProcessEnv
}

export interface BookInfo {
  source: BookSource
  /** 目前內容實際來自哪個檔案。 */
  loadedFrom: string
  /** 寫入會落到哪個檔案。 */
  writePath: string
  /** 可寫檔是否已存在（false 表示目前是內建種子）。 */
  localExists: boolean
  siteCount: number
}

export interface ImportOutcome {
  added: string[]
  updated: string[]
  removed: string[]
  siteCount: number
}

/** 從編譯後位置往上找 package.json，確保 cwd 不影響資料檔定位。 */
function projectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(path.join(dir, 'package.json'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return process.cwd()
}

export class AddressBookStore {
  readonly #builtinPath: string
  readonly #writePath: string
  readonly #external: boolean
  #book: Book | null = null
  #loadedFrom: string | null = null
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: AddressBookStoreOptions = {}) {
    const root = projectRoot()
    this.#builtinPath = path.resolve(options.builtinPath ?? path.join(root, 'data', 'address-book.json'))
    const env = options.env ?? process.env
    const configured = (options.writePath ?? env.ADDRESS_BOOK_FILE ?? '').trim()
    this.#external = options.writePath !== undefined || configured !== ''
    this.#writePath = path.resolve(configured === '' ? path.join(root, 'data', 'address-book.local.json') : configured)
  }

  get writePath(): string {
    return this.#writePath
  }

  get builtinPath(): string {
    return this.#builtinPath
  }

  async info(): Promise<BookInfo> {
    return this.#withLock(() => {
      const book = this.#ensureLoaded()
      return this.#infoFor(book)
    })
  }

  async listSites(): Promise<{ info: BookInfo; sites: SiteSummary[] }> {
    return this.#withLock(() => {
      const book = this.#ensureLoaded()
      const sites = Object.entries(book).map(([name, site]) => summarizeSite(name, site))
      return { info: this.#infoFor(book), sites }
    })
  }

  async getSite(name: string): Promise<{ info: BookInfo; site: Site }> {
    return this.#withLock(() => {
      const book = this.#ensureLoaded()
      const site = book[name]
      if (!site) {
        throw new ToolboxError('not-found', `site ${JSON.stringify(name)} is not in the address book`, {
          field: 'name',
          details: { available: Object.keys(book) },
          hint: 'call addressbook_list_sites to see available site names',
        })
      }
      return { info: this.#infoFor(book), site: structuredClone(site) }
    })
  }

  async exportBook(): Promise<{ info: BookInfo; sites: Book }> {
    return this.#withLock(() => {
      const book = this.#ensureLoaded()
      return { info: this.#infoFor(book), sites: structuredClone(book) }
    })
  }

  async reload(): Promise<BookInfo> {
    return this.#withLock(() => {
      this.#book = null
      this.#loadedFrom = null
      return this.#infoFor(this.#ensureLoaded())
    })
  }

  async saveSite(name: string, site: Site, options: { overwrite?: boolean } = {}): Promise<{ info: BookInfo; created: boolean }> {
    return this.#withLock(() => {
      const book = this.#ensureLoaded()
      const parsed = this.#parseSite(name, site)
      const exists = Object.prototype.hasOwnProperty.call(book, name)
      if (exists && options.overwrite !== true) {
        throw new ToolboxError('already-exists', `site ${JSON.stringify(name)} already exists`, {
          field: 'name',
          hint: 'pass overwrite=true to replace it, or choose another name',
        })
      }
      book[name] = parsed
      this.#persist(book)
      return { info: this.#infoFor(book), created: !exists }
    })
  }

  async deleteSite(name: string): Promise<{ info: BookInfo; deleted: SiteSummary }> {
    return this.#withLock(() => {
      const book = this.#ensureLoaded()
      const site = book[name]
      if (!site) {
        throw new ToolboxError('not-found', `site ${JSON.stringify(name)} is not in the address book`, {
          field: 'name',
          details: { available: Object.keys(book) },
        })
      }
      const summary = summarizeSite(name, site)
      delete book[name]
      this.#persist(book)
      return { info: this.#infoFor(book), deleted: summary }
    })
  }

  async importBook(
    sites: Book,
    options: { mode: 'merge' | 'replace'; dryRun?: boolean },
  ): Promise<{ info: BookInfo; outcome: ImportOutcome; dryRun: boolean }> {
    return this.#withLock(() => {
      const current = this.#ensureLoaded()
      const incoming = this.#parseBook(sites)
      const before = new Set(Object.keys(current))
      const after = new Set(Object.keys(incoming))
      const added = [...after].filter((name) => !before.has(name))
      const updated = [...after].filter((name) => before.has(name))
      const removed = options.mode === 'replace' ? [...before].filter((name) => !after.has(name)) : []
      const next: Book = options.mode === 'replace' ? incoming : { ...current, ...incoming }
      const outcome: ImportOutcome = { added, updated, removed, siteCount: Object.keys(next).length }

      if (!options.dryRun) {
        assertBookLimits(next)
        this.#book = next
        this.#persist(next)
      }
      // dryRun 的 info 要反映「如果現在寫入」的案場數，否則預覽的 siteCount 與 outcome 對不上。
      return { info: this.#infoFor(options.dryRun ? next : (this.#book ?? current)), outcome, dryRun: Boolean(options.dryRun) }
    })
  }

  async search(
    query: string,
    options: { name?: string; scope?: 'ba' | 'alert' | 'both'; limit?: number; offset?: number } = {},
  ): Promise<{
    total: number
    hasMore: boolean
    nextOffset: number | null
    results: Array<{ site: string; kind: 'ba' | 'alert'; key: string; value: string | number }>
  }> {
    return this.#withLock(() => {
      const book = this.#ensureLoaded()
      const needle = query.trim().toLowerCase()
      const scope = options.scope ?? 'both'
      const limit = options.limit ?? 50
      const offset = options.offset ?? 0

      const names = options.name === undefined ? Object.keys(book) : [options.name]
      if (options.name !== undefined && !book[options.name]) {
        throw new ToolboxError('not-found', `site ${JSON.stringify(options.name)} is not in the address book`, {
          field: 'name',
          details: { available: Object.keys(book) },
        })
      }

      const matches: Array<{ site: string; kind: 'ba' | 'alert'; key: string; value: string | number }> = []
      for (const name of names) {
        const site = book[name]!
        if (scope === 'ba' || scope === 'both') {
          for (const [key, value] of Object.entries(site.baMapping)) {
            if (needle === '' || key.toLowerCase().includes(needle) || String(value).toLowerCase().includes(needle)) {
              matches.push({ site: name, kind: 'ba', key, value })
            }
          }
        }
        if (scope === 'alert' || scope === 'both') {
          for (const [key, value] of Object.entries(site.intercom.alertMapping)) {
            if (needle === '' || key.toLowerCase().includes(needle) || value.toLowerCase().includes(needle)) {
              matches.push({ site: name, kind: 'alert', key, value })
            }
          }
        }
      }

      const page = matches.slice(offset, offset + limit)
      const nextOffset = offset + page.length < matches.length ? offset + page.length : null
      return { total: matches.length, hasMore: nextOffset !== null, nextOffset, results: page }
    })
  }

  #withLock<T>(operation: () => T): Promise<T> {
    const run = this.#queue.then(operation, operation)
    this.#queue = run.catch(() => undefined)
    return run
  }

  #ensureLoaded(): Book {
    if (this.#book) return this.#book
    const file = [this.#writePath, this.#builtinPath].find((candidate) => existsSync(candidate))
    if (!file) {
      throw new ToolboxError('not-found', 'address book data file not found', {
        details: { writePath: this.#writePath, builtinPath: this.#builtinPath },
        hint: 'restore data/address-book.json or set ADDRESS_BOOK_FILE to a JSON file',
      })
    }
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      throw new ToolboxError('internal', `cannot read ${file}: ${(error as Error).message}`)
    }
    const book = this.#parseBookText(text, file)
    this.#book = book
    this.#loadedFrom = file
    return book
  }

  #parseBookText(text: string, file: string): Book {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      throw new ToolboxError('invalid-data', `${file} is not valid JSON: ${(error as Error).message}`, {
        details: { path: file },
      })
    }
    return this.#parseBook(raw)
  }

  #parseBook(value: unknown): Book {
    const parsed = BookSchema.safeParse(value)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const where = issue && issue.path.length > 0 ? issue.path.join('.') : '(root)'
      throw new ToolboxError('invalid-data', `${where}: ${issue?.message ?? 'invalid address book'}`, {
        field: issue && issue.path.length > 0 ? issue.path.join('.') : undefined,
        details: { issues: parsed.error.issues.slice(0, 20) },
      })
    }
    try {
      assertBookLimits(parsed.data)
    } catch (error) {
      throw new ToolboxError('invalid-data', (error as Error).message)
    }
    return parsed.data
  }

  #parseSite(name: string, site: Site): Site {
    if (name.trim() === '') {
      throw new ToolboxError('invalid-parameter', 'site name must not be empty', { field: 'name' })
    }
    const parsed = SiteSchema.safeParse(site)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new ToolboxError('invalid-parameter', `site: ${issue?.message ?? 'invalid site'}`, {
        field: 'site',
        details: { issues: parsed.error.issues.slice(0, 20) },
      })
    }
    return parsed.data
  }

  #infoFor(book: Book): BookInfo {
    const loadedFrom = this.#loadedFrom ?? this.#builtinPath
    const localExists = existsSync(this.#writePath)
    const source: BookSource =
      loadedFrom === this.#writePath && this.#external ? 'external' : loadedFrom === this.#writePath ? 'local' : 'built-in'
    return {
      source,
      loadedFrom,
      writePath: this.#writePath,
      localExists,
      siteCount: Object.keys(book).length,
    }
  }

  #persist(book: Book): void {
    const directory = path.dirname(this.#writePath)
    mkdirSync(directory, { recursive: true })
    const temporary = `${this.#writePath}.${process.pid}.tmp`
    const payload = `${JSON.stringify(book, null, 2)}\n`
    try {
      writeFileSync(temporary, payload, 'utf8')
      if (existsSync(this.#writePath)) copyFileSync(this.#writePath, `${this.#writePath}.bak`)
      renameSync(temporary, this.#writePath)
    } catch (error) {
      throw new ToolboxError('internal', `cannot write ${this.#writePath}: ${(error as Error).message}`, {
        details: { path: this.#writePath },
      })
    }
    this.#loadedFrom = this.#writePath
  }
}
