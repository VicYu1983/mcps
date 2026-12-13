/**
 * 案場地址簿模組：讀取、搜尋、匯入與維護案場設定。
 *
 * 資料不是硬編在程式裡，而是 data/address-book.json（內建）＋可寫副本：
 *   - 讀：ADDRESS_BOOK_FILE 或 data/address-book.local.json 優先，沒有才用內建
 *   - 寫：一律寫可寫副本，內建檔不會被改動
 *
 * 工具刻意分成「讀」與「寫」兩組，寫入類都標了 destructiveHint，
 * 讓 MCP 客戶端與 Web 面板可以在執行前要求確認。
 */
import { z } from 'zod'
import { defineCommand, type CommandDefinition } from '../../core/command.js'
import { ToolboxError } from '../../core/errors.js'
import { BookSchema, LIMITS, SiteNameSchema, SiteSchema, type SiteSummary } from './schema.js'
import { AddressBookStore, type AddressBookStoreOptions } from './store.js'

const BookInfoSchema = z.object({
  source: z.enum(['built-in', 'local', 'external']).describe('Where the current data came from'),
  loadedFrom: z.string().describe('Absolute path of the file currently loaded'),
  writePath: z.string().describe('Absolute path that writes go to'),
  localExists: z.boolean().describe('Whether the writable file already exists'),
  siteCount: z.number().int(),
})

const SiteSummarySchema = z.object({
  name: z.string(),
  comId: z.string(),
  announceComId: z.string(),
  baCount: z.number().int(),
  alertCount: z.number().int(),
  testFrameCount: z.number().int(),
  alarmTypeCount: z.number().int(),
  tabletCount: z.number().int(),
})

const VALID_MODES = ['merge', 'replace'] as const

export interface AddressBookModuleOptions extends AddressBookStoreOptions {
  /** 測試注入：直接給一個 store。 */
  store?: AddressBookStore
}

export interface AddressBookModule {
  commands: CommandDefinition[]
  store: AddressBookStore
}

function formatSummary(summary: SiteSummary): string {
  return (
    `${summary.name}\t${summary.comId}\t${summary.announceComId}\t` +
    `BA ${summary.baCount}\t警報 ${summary.alertCount}\t訊框 ${summary.testFrameCount}\t` +
    `類型 ${summary.alarmTypeCount}\t平板 ${summary.tabletCount}`
  )
}

function trimName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') {
    throw new ToolboxError('invalid-parameter', 'site name must not be empty', { field: 'name' })
  }
  return trimmed
}

export function createAddressBookModule(options: AddressBookModuleOptions = {}): AddressBookModule {
  const store = options.store ?? new AddressBookStore(options)

  const listSites = defineCommand({
    name: 'addressbook_list_sites',
    title: 'List sites in the address book',
    description:
      'List every site in the address book with identifiers and mapping counts (BA points, alert mappings, test frames). ' +
      `The book is seeded from data/address-book.json and can be overridden by ADDRESS_BOOK_FILE; writes go to a local copy. ` +
      `Limits: ${LIMITS.SITE_MAX} sites. Use addressbook_get_site for one site's full configuration.`,
    input: z.object({}),
    output: z.object({
      ...BookInfoSchema.shape,
      sites: z.array(SiteSummarySchema),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    render: (output) => {
      const header = `address book: ${output.siteCount} site(s), source ${output.source} (${output.loadedFrom})`
      const rows = output.sites.map((site) => formatSummary(site as SiteSummary))
      return [header, ...rows].join('\n')
    },
    async handler() {
      const { info, sites } = await store.listSites()
      return { ...info, sites }
    },
  })

  const getSite = defineCommand({
    name: 'addressbook_get_site',
    title: 'Get one site configuration',
    description:
      'Return the full configuration of one site: comId, announceComId, intercom settings, alarm types, ' +
      'test frames and both mappings (baMapping: point code -> index; intercom.alertMapping: DI/DO key -> B code). ' +
      'The structured content contains every mapping entry; the text form only summarizes them. ' +
      'Use addressbook_search to look up a single point without loading the whole site.',
    input: z.object({
      name: SiteNameSchema.describe('Exact site name as returned by addressbook_list_sites'),
    }),
    output: z.object({
      name: z.string(),
      ...BookInfoSchema.shape,
      site: SiteSchema,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    render: (output) => {
      const site = output.site
      const alarmTypes = Object.entries(site.intercom.alarmTypes)
        .map(([code, label]) => `${code}=${label}`)
        .join('、')
      const frames = Object.entries(site.intercom.testFrames)
        .map(([key, frame]) => `${key}=${frame}`)
        .join('、')
      return [
        `${output.name}（comId ${site.comId || '-'} / announceComId ${site.announceComId || '-'}）`,
        `來源 ${output.source}（${output.loadedFrom}）；寫入位置 ${output.writePath}`,
        `BA 點位 ${Object.keys(site.baMapping).length}；警報對照 ${Object.keys(site.intercom.alertMapping).length}；` +
          `測試訊框 ${Object.keys(site.intercom.testFrames).length}；平板 ${site.intercom.tabletIds.length}`,
        `intercom: notePrefix=${site.intercom.notePrefix || '-'} deviceId=${site.intercom.deviceId || '-'} tagName=${site.intercom.tagName || '-'}`,
        `警報類型：${alarmTypes || '-'}`,
        `測試訊框：${frames || '-'}`,
        '完整 baMapping / alertMapping 在 structuredContent。',
      ].join('\n')
    },
    async handler(input) {
      const name = trimName(input.name)
      const { info, site } = await store.getSite(name)
      return { name, ...info, site }
    },
  })

  const search = defineCommand({
    name: 'addressbook_search',
    title: 'Search BA and alert mappings',
    description:
      'Search point entries by substring, case-insensitive. scope "ba" searches baMapping (point code <-> index), ' +
      '"alert" searches intercom.alertMapping (DI/DO key <-> B code), "both" searches both. ' +
      'Omit name to search every site. Results are paged; use nextOffset to continue.',
    input: z.object({
      query: z.string().max(128).describe('Substring to match against keys and values; empty matches everything'),
      name: SiteNameSchema.optional().describe('Limit the search to one site'),
      scope: z.enum(['ba', 'alert', 'both']).optional().describe('Which mapping to search (default both)'),
      limit: z.number().int().min(1).max(200).optional().describe('Results per page (default 50)'),
      offset: z.number().int().min(0).optional().describe('Skip this many matches (default 0)'),
    }),
    output: z.object({
      total: z.number().int(),
      hasMore: z.boolean(),
      nextOffset: z.number().int().nullable(),
      results: z.array(
        z.object({
          site: z.string(),
          kind: z.enum(['ba', 'alert']),
          key: z.string(),
          value: z.union([z.string(), z.number()]),
        }),
      ),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    render: (output) => {
      const header =
        output.total === 0
          ? 'no matching entries'
          : `${output.total} matching entry/entries, showing ${output.results.length}`
      const rows = output.results.map((row) => `${row.site}\t${row.kind}\t${row.key}\t${row.value}`)
      const more = output.hasMore ? `\n... more results; pass offset=${output.nextOffset}` : ''
      return [header, ...rows].join('\n') + more
    },
    async handler(input) {
      const name = input.name === undefined ? undefined : trimName(input.name)
      const page = await store.search(input.query, {
        ...(name !== undefined ? { name } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
      })
      return page
    },
  })

  const saveSite = defineCommand({
    name: 'addressbook_save_site',
    title: 'Create or update a site',
    description:
      'Write one site configuration to the writable address book file. ' +
      'By default an existing site is not replaced: pass overwrite=true to replace it. ' +
      'Missing optional fields are filled with empty defaults; values are validated before writing. ' +
      'The built-in data/address-book.json is never modified. A .bak copy of the previous writable file is kept.',
    input: z.object({
      name: SiteNameSchema.describe('Site name; this is the key in the address book'),
      site: SiteSchema,
      overwrite: z.boolean().optional().describe('Replace the site when it already exists (default false)'),
    }),
    output: z.object({
      name: z.string(),
      created: z.boolean(),
      ...BookInfoSchema.shape,
    }),
    annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
    render: (output) =>
      `site "${output.name}" ${output.created ? 'created' : 'updated'}; ` +
      `${output.siteCount} site(s) now in ${output.writePath}`,
    async handler(input) {
      const name = trimName(input.name)
      const { info, created } = await store.saveSite(name, input.site, {
        overwrite: input.overwrite === true,
      })
      return { name, created, ...info }
    },
  })

  const deleteSite = defineCommand({
    name: 'addressbook_delete_site',
    title: 'Delete a site',
    description:
      'Remove one site from the writable address book file and keep a .bak copy of the previous file. ' +
      'This is destructive: clients should confirm before calling it. ' +
      'The built-in data/address-book.json is never modified.',
    input: z.object({
      name: SiteNameSchema.describe('Exact site name to delete'),
    }),
    output: z.object({
      name: z.string(),
      deleted: SiteSummarySchema,
      ...BookInfoSchema.shape,
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
    render: (output) =>
      `deleted site "${output.name}" (BA ${output.deleted.baCount}, 警報 ${output.deleted.alertCount}); ` +
      `${output.siteCount} site(s) left in ${output.writePath}`,
    async handler(input) {
      const name = trimName(input.name)
      const { info, deleted } = await store.deleteSite(name)
      return { name, deleted, ...info }
    },
  })

  const importBook = defineCommand({
    name: 'addressbook_import',
    title: 'Import sites into the address book',
    description:
      'Import a JSON object mapping site name -> site configuration. ' +
      'mode "merge" (default) adds new sites and updates sites with the same name, keeping the rest; ' +
      'mode "replace" replaces the whole book and removes sites that are absent from the input. ' +
      'Use dryRun=true to preview added/updated/removed without writing. ' +
      'The input is validated before writing; a .bak copy of the previous writable file is kept.',
    input: z.object({
      sites: BookSchema.describe('Object mapping site name -> configuration'),
      mode: z.enum(VALID_MODES).optional().describe('merge (default) or replace'),
      dryRun: z.boolean().optional().describe('Preview the outcome without writing'),
    }),
    output: z.object({
      mode: z.enum(VALID_MODES),
      dryRun: z.boolean(),
      added: z.array(z.string()),
      updated: z.array(z.string()),
      removed: z.array(z.string()),
      ...BookInfoSchema.shape,
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: true },
    render: (output) => {
      const action = output.dryRun ? 'dry run' : 'imported'
      return (
        `${action} (${output.mode}): +${output.added.length} added, ~${output.updated.length} updated, ` +
        `-${output.removed.length} removed; ${output.siteCount} site(s) in ${output.writePath}`
      )
    },
    async handler(input) {
      const mode = input.mode ?? 'merge'
      const { info, outcome, dryRun } = await store.importBook(input.sites, {
        mode,
        dryRun: input.dryRun === true,
      })
      return {
        mode,
        dryRun,
        added: outcome.added,
        updated: outcome.updated,
        removed: outcome.removed,
        ...info,
      }
    },
  })

  const exportBook = defineCommand({
    name: 'addressbook_export',
    title: 'Export the whole address book',
    description:
      'Return the complete address book currently in use (all sites and mappings) so it can be backed up or moved. ' +
      'Use it before a replace import, or to diff two environments.',
    input: z.object({}),
    output: z.object({
      ...BookInfoSchema.shape,
      sites: BookSchema,
    }),
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    render: (output) => {
      const names = Object.keys(output.sites)
      return `address book: ${names.length} site(s) from ${output.loadedFrom}\n${names.join('\n')}`
    },
    async handler() {
      const { info, sites } = await store.exportBook()
      return { ...info, sites }
    },
  })

  const reload = defineCommand({
    name: 'addressbook_reload',
    title: 'Reload the address book from disk',
    description:
      'Discard the in-memory copy and read the writable file (or the built-in file when it does not exist) again. ' +
      'Use it after editing ADDRESS_BOOK_FILE outside this toolbox. Reading does not modify anything.',
    input: z.object({}),
    output: BookInfoSchema,
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    render: (output) => `reloaded ${output.siteCount} site(s) from ${output.loadedFrom} (source ${output.source})`,
    async handler() {
      return store.reload()
    },
  })

  return {
    commands: [listSites, getSite, search, saveSite, deleteSite, importBook, exportBook, reload],
    store,
  }
}
