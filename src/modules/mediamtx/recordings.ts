/**
 * 錄影檔的唯讀盤點。
 *
 * MediaMTX 的 `recordPath` 預設把片段寫成 `recordings/<path>/<時間>.mp4`，
 * 但 Control API 的 `/v3/recordings/list` 只列「目前設定中且開著錄影」的路徑——
 * 路徑被停掉或改名後，檔還在硬碟上卻查不到。回放卡片因此直接掃目錄，
 * 并且只回傳檔名與時間，不讀內容、不寫入、不刪除。
 *
 * 檔名來自 MediaMTX 的預設範本 `%Y-%m-%d_%H-%M-%S-%f_%z`，
 * 例如 `2026-12-13_19-41-33-325799_+0800.mp4`；解析不出時間的檔名一律略過。
 */
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { ToolboxError } from '../../core/errors.js'

export const DEFAULT_RECORDINGS_DIR = 'recordings'
export const MEDIA_URL_PREFIX = '/media/recordings'

const PATH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const FILE_RE =
  /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d{1,9})_([+-]\d{2}:?\d{2})?\.mp4$/i
const MAX_ITEMS = 1000
/** 相鄰片段差距超過這個門檻視為「中間沒錄」，不当成長度。 */
const MAX_GAP_SEC = 24 * 60 * 60

export interface RecordingFile {
  pathName: string
  fileName: string
  /** ISO 字串；檔名沒有時區時視為本機時間。 */
  start: string | null
  /** 由下一片段的起點推算，最後一片（可能還在錄）為 null。 */
  durationSec: number | null
  bytes: number
  modifiedAt: string
  urlPath: string
}

export interface RecordingScan {
  root: string
  exists: boolean
  pathCount: number
  items: RecordingFile[]
  bytesTotal: number
}

export function resolveRecordingsDir(override?: string): string {
  const dir = (override ?? process.env.MEDIAMTX_RECORDINGS_DIR ?? DEFAULT_RECORDINGS_DIR).trim()
  if (dir === '') {
    throw new ToolboxError('invalid-parameter', 'MEDIAMTX_RECORDINGS_DIR must not be empty')
  }
  return path.resolve(dir)
}

function parseStart(fileName: string): { ms: number; iso: string } | null {
  const match = FILE_RE.exec(fileName)
  if (match === null) return null
  const [, date, hh, mm, ss, fraction, offset] = match
  const micro = (fraction ?? '').padEnd(6, '0').slice(0, 6)
  const zone = offset === undefined ? '' : `${offset.slice(0, 3)}:${offset.slice(-2)}`
  const iso = `${date}T${hh}:${mm}:${ss}.${micro}${zone}`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? { ms, iso } : null
}

export function scanRecordings(root: string, options: { pathName?: string; limit?: number } = {}): RecordingScan {
  const dir = path.resolve(root)
  if (options.pathName !== undefined && !PATH_NAME_RE.test(options.pathName.trim())) {
    throw new ToolboxError('invalid-parameter', 'pathName must be a plain path name without folders', {
      field: 'pathName',
    })
  }
  const wanted = options.pathName?.trim()
  const limit = Math.min(options.limit ?? 200, MAX_ITEMS)
  if (!existsSync(dir)) {
    return { root: dir, exists: false, pathCount: 0, items: [], bytesTotal: 0 }
  }

  const folders = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && PATH_NAME_RE.test(entry.name))
    .map((entry) => entry.name)
    .filter((name) => wanted === undefined || name === wanted)

  const collected: Array<RecordingFile & { ms: number | null }> = []
  for (const pathName of folders) {
    const folder = path.join(dir, pathName)
    for (const fileName of readdirSync(folder)) {
      if (!FILE_RE.test(fileName)) continue
      const filePath = path.join(folder, fileName)
      let info
      try {
        info = lstatSync(filePath)
      } catch {
        continue
      }
      if (!info.isFile() || info.isSymbolicLink()) continue
      const started = parseStart(fileName)
      collected.push({
        pathName,
        fileName,
        start: started?.iso ?? null,
        ms: started?.ms ?? null,
        durationSec: null,
        bytes: statSync(filePath).size,
        modifiedAt: info.mtime.toISOString(),
        urlPath: `${MEDIA_URL_PREFIX}/${encodeURIComponent(pathName)}/${encodeURIComponent(fileName)}`,
      })
    }
  }

  // 依起點排序後，用「下一片的起點」推算長度；同一 path 才算相鄰。
  collected.sort((a, b) => {
    if (a.pathName !== b.pathName) return a.pathName.localeCompare(b.pathName)
    return (a.ms ?? 0) - (b.ms ?? 0)
  })
  for (let index = 0; index < collected.length - 1; index += 1) {
    const current = collected[index]!
    const next = collected[index + 1]!
    if (current.pathName !== next.pathName || current.ms === null || next.ms === null) continue
    const gap = (next.ms - current.ms) / 1000
    if (gap > 0 && gap <= MAX_GAP_SEC) current.durationSec = Math.round(gap * 10) / 10
  }

  const items = collected
    .sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0) || b.modifiedAt.localeCompare(a.modifiedAt))
    .slice(0, limit)
    .map(({ ms: _ms, ...rest }) => rest)

  return {
    root: dir,
    exists: true,
    pathCount: new Set(items.map((item) => item.pathName)).size,
    items,
    bytesTotal: items.reduce((sum, item) => sum + item.bytes, 0),
  }
}

/**
 * 把請求路徑解析成錄影檔的絕對路徑；任何越界、符號連結或非 mp4 一律拒絕。
 * 回傳 null 表示這個路徑不該被服務。
 */
export function resolveRecordingFile(root: string, pathName: string, fileName: string): string | null {
  if (!PATH_NAME_RE.test(pathName) || !FILE_RE.test(fileName)) return null
  const dir = path.resolve(root)
  const candidate = path.resolve(dir, pathName, fileName)
  if (!candidate.startsWith(dir + path.sep)) return null
  let realRoot: string
  let realFile: string
  try {
    realRoot = realpathSync(dir)
    realFile = realpathSync(candidate)
  } catch {
    return null
  }
  if (!realFile.startsWith(realRoot + path.sep)) return null
  return statSync(realFile).isFile() ? realFile : null
}
