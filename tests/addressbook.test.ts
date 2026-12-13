/** 案場地址簿：內建種子、可寫覆寫、搜尋、CRUD、匯入與持久化。 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, run, test } from './helpers.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { JobManager } from '../src/runtime/jobs.js'
import { AddressBookStore } from '../src/modules/addressbook/index.js'
import { toToolboxError, type ToolboxError } from '../src/core/errors.js'

const ROOT = path.resolve(import.meta.dirname ?? '.', '..')
const BUILTIN = path.join(ROOT, 'data', 'address-book.json')

interface Harness {
  registry: CommandRegistry
  close: () => void
  writePath: string
  dir: string
}

function writeFixture(dir: string, sites: Record<string, unknown>): string {
  const file = path.join(dir, 'builtin.json')
  writeFileSync(file, JSON.stringify(sites, null, 2), 'utf8')
  return file
}

function sampleSite(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    comId: '90000001',
    announceComId: '20040605',
    intercom: {
      alarmTypes: { A1: '火警' },
      alertMapping: { 'DI1-1': 'B101' },
      testFrames: { f1: '0102' },
    },
    baMapping: { '1F-01': 1, '1F-02': 2 },
    ...overrides,
  }
}

function harness(sites: Record<string, unknown>): Harness {
  const dir = mkdtempSync(path.join(tmpdir(), 'addressbook-'))
  const writePath = path.join(dir, 'writable.json')
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const builtinPath = writeFixture(dir, sites)
  loadModules(registry, { jobs }, { addressbook: { builtinPath, writePath } })
  return {
    registry,
    writePath,
    dir,
    close: () => {
      jobs.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function call(context: Harness, name: string, input: unknown = {}): Promise<unknown> {
  const { structured } = await callCommand(context.registry, name, input)
  return structured
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<ToolboxError> {
  try {
    await promise
  } catch (error) {
    // callCommand 直接抛 ZodError（不经过 MCP 适配层），统一归一成 ToolboxError 再比对。
    const toolboxError = toToolboxError(error)
    assert.equal(toolboxError.code, code, toolboxError.message)
    return toolboxError
  }
  assert.fail(`expected rejection with ${code}`)
}

test('內建種子: 讀取 data/address-book.json 的 4 個案場', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'addressbook-'))
  try {
    const store = new AddressBookStore({ builtinPath: BUILTIN, writePath: path.join(dir, 'writable.json') })
    const { info, sites } = await store.listSites()
    assert.equal(info.source, 'built-in')
    assert.equal(info.localExists, false)
    assert.deepEqual(
      sites.map((site) => site.name),
      ['家泰家悅', '御品園', '沐白', '福美富居'],
    )
    const first = sites.find((site) => site.name === '家泰家悅')!
    assert.equal(first.comId, '26011908')
    assert.equal(first.baCount, 475)
    assert.equal(first.tabletCount, 1)
    assert.equal(first.announceComId, '20040605')
    const mubai = sites.find((site) => site.name === '沐白')!
    assert.equal(mubai.alertCount, 1260)
    const exported = await store.exportBook()
    assert.equal(Object.keys(exported.sites).length, 4)
    assert.ok(Object.keys(exported.sites['沐白']!.intercom.testFrames).length > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('命令: 8 個工具全部掛上，MCP 與 Web 都看得到', () => {
  const context = harness({ 測試場: sampleSite() })
  try {
    const names = context.registry.list().map((command) => command.name)
    const expected = [
      'addressbook_list_sites',
      'addressbook_get_site',
      'addressbook_search',
      'addressbook_save_site',
      'addressbook_delete_site',
      'addressbook_import',
      'addressbook_export',
      'addressbook_reload',
    ]
    for (const name of expected) {
      assert.ok(names.includes(name), `${name} 未註冊`)
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
    }
    const save = context.registry.get('addressbook_save_site')!
    assert.equal(save.annotations?.readOnlyHint, false)
    const remove = context.registry.get('addressbook_delete_site')!
    assert.equal(remove.annotations?.destructiveHint, true)
  } finally {
    context.close()
  }
})

test('list/get: 摘要與完整設定', async () => {
  const context = harness({ 測試場: sampleSite() })
  try {
    const list = (await call(context, 'addressbook_list_sites')) as {
      source: string
      siteCount: number
      sites: Array<{ name: string; baCount: number; alertCount: number }>
    }
    assert.equal(list.source, 'built-in')
    assert.equal(list.siteCount, 1)
    assert.deepEqual(list.sites[0], {
      name: '測試場',
      comId: '90000001',
      announceComId: '20040605',
      baCount: 2,
      alertCount: 1,
      testFrameCount: 1,
      alarmTypeCount: 1,
      tabletCount: 0,
    })

    const got = (await call(context, 'addressbook_get_site', { name: '測試場' })) as {
      name: string
      site: { intercom: { alarmTypes: Record<string, string>; alertMapping: Record<string, string> } }
    }
    assert.equal(got.site.intercom.alarmTypes.A1, '火警')
    assert.equal(got.site.intercom.alertMapping['DI1-1'], 'B101')

    const missing = await rejectsWith(call(context, 'addressbook_get_site', { name: '不存在' }), 'not-found')
    assert.ok(Array.isArray((missing.details as { available?: unknown }).available))
  } finally {
    context.close()
  }
})

test('search: 子字串、範圍與分頁', async () => {
  const context = harness({
    甲場: sampleSite({ intercom: { alertMapping: { 'DI1-1': 'B-100' } } }),
    乙場: sampleSite({ baMapping: { 'B-100': 100 }, intercom: { alertMapping: { 'DI2': 'B-200' } } }),
  })
  try {
    const both = (await call(context, 'addressbook_search', { query: 'b-1' })) as {
      total: number
      results: Array<{ site: string; kind: string; key: string }>
    }
    assert.equal(both.total, 2)
    assert.deepEqual(
      both.results.map((row) => `${row.site}/${row.kind}/${row.key}`).sort(),
      ['乙場/ba/B-100', '甲場/alert/DI1-1'].sort(),
    )

    const alerts = (await call(context, 'addressbook_search', { query: '', scope: 'alert' })) as {
      total: number
      results: Array<{ kind: string }>
    }
    assert.equal(alerts.total, 2)
    assert.ok(alerts.results.every((row) => row.kind === 'alert'))

    const page = (await call(context, 'addressbook_search', {
      query: '',
      name: '甲場',
      limit: 1,
      offset: 0,
    })) as { total: number; hasMore: boolean; nextOffset: number | null; results: unknown[] }
    assert.equal(page.total, 3)
    assert.equal(page.results.length, 1)
    assert.equal(page.hasMore, true)
    assert.equal(page.nextOffset, 1)

    await rejectsWith(call(context, 'addressbook_search', { query: '', name: '不存在' }), 'not-found')
  } finally {
    context.close()
  }
})

test('save: 首次寫入落盤、預設不改既有、overwrite 才取代、保留 .bak', async () => {
  const context = harness({ 測試場: sampleSite() })
  try {
    const created = (await call(context, 'addressbook_save_site', {
      name: '新場',
      site: sampleSite({ comId: '90000002' }),
    })) as { created: boolean; source: string; localExists: boolean; siteCount: number }
    assert.equal(created.created, true)
    assert.equal(created.source, 'external')
    assert.equal(created.localExists, true)
    assert.equal(created.siteCount, 2)
    assert.ok(existsSync(context.writePath))
    assert.equal(existsSync(`${context.writePath}.bak`), false, '第一次寫入沒有舊檔可備份')

    await rejectsWith(
      call(context, 'addressbook_save_site', { name: '新場', site: sampleSite() }),
      'already-exists',
    )

    const updated = (await call(context, 'addressbook_save_site', {
      name: '新場',
      site: sampleSite({ comId: '90000003' }),
      overwrite: true,
    })) as { created: boolean }
    assert.equal(updated.created, false)
    assert.ok(existsSync(`${context.writePath}.bak`), '第二次寫入必須留下 .bak')

    const saved = JSON.parse(readFileSync(context.writePath, 'utf8')) as Record<string, { comId: string }>
    assert.equal(saved['新場']!.comId, '90000003')
    assert.ok(saved['測試場'], '其他案場不能被覆寫掉')

    const got = (await call(context, 'addressbook_get_site', { name: '新場' })) as {
      site: { comId: string; intercom: { tabletIds: unknown[] } }
    }
    assert.equal(got.site.comId, '90000003')
    assert.deepEqual(got.site.intercom.tabletIds, [], '缺漏欄位補空預設')
  } finally {
    context.close()
  }
})

test('save: 非法方案在寫入前被擋下', async () => {
  const context = harness({})
  try {
    const error = await rejectsWith(
      call(context, 'addressbook_save_site', {
        name: '壞資料',
        site: sampleSite({ baMapping: { A: -1 } }),
      }),
      'invalid-parameter',
    )
    assert.match(error.field ?? '', /^site/)
    assert.equal(existsSync(context.writePath), false, '驗證失敗不得寫檔')
  } finally {
    context.close()
  }
})

test('delete: 移除可寫檔中的案場，重複刪除回 not-found', async () => {
  const context = harness({ 甲場: sampleSite(), 乙場: sampleSite() })
  try {
    const deleted = (await call(context, 'addressbook_delete_site', { name: '乙場' })) as {
      deleted: { name: string; baCount: number }
      siteCount: number
    }
    assert.equal(deleted.deleted.name, '乙場')
    assert.equal(deleted.siteCount, 1)
    const saved = JSON.parse(readFileSync(context.writePath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(saved), ['甲場'])

    await rejectsWith(call(context, 'addressbook_delete_site', { name: '乙場' }), 'not-found')
    await rejectsWith(call(context, 'addressbook_delete_site', { name: '乙場' }), 'not-found')
  } finally {
    context.close()
  }
})

test('import: merge 保留其他案場、dryRun 不寫檔、replace 整本取代', async () => {
  const context = harness({ 甲場: sampleSite(), 乙場: sampleSite() })
  try {
    const dry = (await call(context, 'addressbook_import', {
      sites: { 丙場: sampleSite(), 甲場: sampleSite({ comId: '90000009' }) },
      dryRun: true,
    })) as { added: string[]; updated: string[]; removed: string[]; dryRun: boolean; siteCount: number }
    assert.equal(dry.dryRun, true)
    assert.deepEqual(dry.added, ['丙場'])
    assert.deepEqual(dry.updated, ['甲場'])
    assert.deepEqual(dry.removed, [])
    assert.equal(dry.siteCount, 3)
    assert.equal(existsSync(context.writePath), false, 'dryRun 不得寫檔')

    const merged = (await call(context, 'addressbook_import', {
      sites: { 丙場: sampleSite(), 甲場: sampleSite({ comId: '90000009' }) },
    })) as { added: string[]; updated: string[]; siteCount: number }
    assert.deepEqual(merged.added, ['丙場'])
    assert.deepEqual(merged.updated, ['甲場'])
    assert.equal(merged.siteCount, 3)
    const saved = JSON.parse(readFileSync(context.writePath, 'utf8')) as Record<string, { comId: string }>
    assert.deepEqual(Object.keys(saved).sort(), ['丙場', '乙場', '甲場'].sort())
    assert.equal(saved['甲場']!.comId, '90000009')

    const replaced = (await call(context, 'addressbook_import', {
      sites: { 丁場: sampleSite() },
      mode: 'replace',
    })) as { added: string[]; removed: string[]; siteCount: number }
    assert.deepEqual(replaced.added, ['丁場'])
    assert.deepEqual(replaced.removed.sort(), ['丙場', '乙場', '甲場'].sort())
    assert.equal(replaced.siteCount, 1)
  } finally {
    context.close()
  }
})

test('import: 超過案場上限回 invalid-data，且不寫檔', async () => {
  const context = harness({})
  try {
    const tooMany = Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [`場${index}`, sampleSite()]),
    )
    const error = await rejectsWith(call(context, 'addressbook_import', { sites: tooMany }), 'invalid-data')
    assert.match(error.message, /too many sites/)
    assert.equal(existsSync(context.writePath), false)
  } finally {
    context.close()
  }
})

test('export/reload: 匯出完整內容，重新載入會看到外部修改', async () => {
  const context = harness({ 甲場: sampleSite() })
  try {
    const exported = (await call(context, 'addressbook_export')) as {
      sites: Record<string, { baMapping: Record<string, number> }>
    }
    assert.equal(exported.sites['甲場']!.baMapping['1F-01'], 1)

    mkdirSync(path.dirname(context.writePath), { recursive: true })
    writeFileSync(
      context.writePath,
      JSON.stringify({ 外部場: sampleSite({ comId: '77777777' }) }, null, 2),
      'utf8',
    )
    const reloaded = (await call(context, 'addressbook_reload')) as { siteCount: number; source: string; localExists: boolean }
    assert.equal(reloaded.siteCount, 1)
    assert.equal(reloaded.source, 'external')
    assert.equal(reloaded.localExists, true)

    const list = (await call(context, 'addressbook_list_sites')) as { sites: Array<{ name: string }> }
    assert.deepEqual(list.sites.map((site) => site.name), ['外部場'])
  } finally {
    context.close()
  }
})

test('store: ADDRESS_BOOK_FILE 環境變數視為 external', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'addressbook-'))
  try {
    const builtinPath = writeFixture(dir, { 甲場: sampleSite() })
    const writePath = path.join(dir, 'from-env.json')
    const store = new AddressBookStore({
      builtinPath,
      env: { ADDRESS_BOOK_FILE: writePath },
    })
    assert.equal(store.writePath, path.resolve(writePath))
    const before = await store.info()
    assert.equal(before.source, 'built-in')
    await store.saveSite('乙場', sampleSite() as never)
    const after = await store.info()
    assert.equal(after.source, 'external')
    assert.equal(after.siteCount, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void run()
