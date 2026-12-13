/**
 * 案場地址簿：資料結構。
 *
 * 資料直接對應 Node-RED 案場整理的「地址簿」格式：
 *   comId / announceComId / intercom / publicAlarms / baMapping
 *
 * 所有集合都用 record：鍵是點位碼或 DI 名稱，值是序號或 B 碼。
 * 欄位大多給預設值，讓只填部分欄位的案場也能匯入（缺的留空）。
 */
import { z } from 'zod'

const NAME_MAX = 64
const CODE_MAX = 64
const VALUE_MAX = 128
const MAPPING_MAX = 20_000
const SITE_MAX = 100

export const SiteNameSchema = z.string().min(1).max(NAME_MAX)

const IntercomSchema = z.object({
  notePrefix: z.string().max(CODE_MAX).default(''),
  deviceId: z.string().max(CODE_MAX).default(''),
  tagName: z.string().max(VALUE_MAX).default(''),
  tabletIds: z.array(z.string().max(CODE_MAX)).max(64).default([]),
  alarmTypes: z.record(z.string().max(8), z.string().max(256)).default({}),
  typeTags: z.record(z.string().max(8), z.string().max(32)).default({}),
  alertMapping: z.record(z.string().max(CODE_MAX), z.string().max(CODE_MAX)).default({}),
  testFrames: z.record(z.string().max(CODE_MAX), z.string().max(VALUE_MAX)).default({}),
})

export const SiteSchema = z.object({
  comId: z.string().max(32).default(''),
  announceComId: z.string().max(32).default(''),
  // prefault（而非 default）：空物件先經過 IntercomSchema 解析，才會補上各欄位預設值。
  intercom: IntercomSchema.prefault({}),
  publicAlarms: z.record(z.string().max(CODE_MAX), z.unknown()).default({}),
  baMapping: z.record(z.string().max(CODE_MAX), z.number().int().nonnegative()).default({}),
})

export const BookSchema = z.record(SiteNameSchema, SiteSchema)

export type Site = z.infer<typeof SiteSchema>
export type Book = z.infer<typeof BookSchema>

export interface SiteSummary {
  name: string
  comId: string
  announceComId: string
  baCount: number
  alertCount: number
  testFrameCount: number
  alarmTypeCount: number
  tabletCount: number
}

export function summarizeSite(name: string, site: Site): SiteSummary {
  return {
    name,
    comId: site.comId,
    announceComId: site.announceComId,
    baCount: Object.keys(site.baMapping).length,
    alertCount: Object.keys(site.intercom.alertMapping).length,
    testFrameCount: Object.keys(site.intercom.testFrames).length,
    alarmTypeCount: Object.keys(site.intercom.alarmTypes).length,
    tabletCount: site.intercom.tabletIds.length,
  }
}

/** 匯入前的整體上限檢查；Zod 只能逐欄位管，集合大小在這裡擋。 */
export function assertBookLimits(book: Book): void {
  const sites = Object.keys(book)
  if (sites.length > SITE_MAX) {
    throw new Error(`too many sites: ${sites.length} > ${SITE_MAX}`)
  }
  for (const [name, site] of Object.entries(book)) {
    const ba = Object.keys(site.baMapping).length
    const alert = Object.keys(site.intercom.alertMapping).length
    if (ba > MAPPING_MAX) throw new Error(`${name}: baMapping has ${ba} entries (max ${MAPPING_MAX})`)
    if (alert > MAPPING_MAX) throw new Error(`${name}: alertMapping has ${alert} entries (max ${MAPPING_MAX})`)
  }
}

export const LIMITS = { NAME_MAX, CODE_MAX, VALUE_MAX, MAPPING_MAX, SITE_MAX } as const
