/**
 * 錄影回放的檔案端點：`GET /media/recordings/<path>/<file>.mp4`。
 *
 * 只做三件事：限定在錄影目錄內（ realpath 檢查，擋下符號連結與目錄穿越）、
 * 只服務 MediaMTX 命名規則的 .mp4 片段、支援 HTTP Range 讓 <video> 能 seek。
 * 沒有列目錄、沒有寫入、不提供錄影目錄以外的任何檔案。
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { MEDIA_URL_PREFIX, resolveRecordingFile } from '../modules/mediamtx/recordings.js'

const RANGE_RE = /^bytes=(\d*)-(\d*)$/

export interface MediaHandlerOptions {
  /** 錄影根目錄（MediaMTX 的 recordPath 對應的本機目錄）。 */
  recordingsDir: string
  log?: (message: string) => void
}

function sendStatus(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  response.end(message)
}

export function createMediaHandler(options: MediaHandlerOptions) {
  const root = options.recordingsDir
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`))
  const prefix = `${MEDIA_URL_PREFIX}/`

  return async function handleMedia(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (!pathname.startsWith(prefix)) return false

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.setHeader('allow', 'GET, HEAD')
      sendStatus(response, 405, 'use GET')
      return true
    }

    const segments = pathname.slice(prefix.length).split('/')
    const [rawPathName = '', rawFileName = ''] = segments
    const filePath =
      segments.length === 2 && rawPathName !== '' && rawFileName !== ''
        ? resolveRecordingFile(root, decodeURIComponent(rawPathName), decodeURIComponent(rawFileName))
        : null
    if (filePath === null) {
      sendStatus(response, 404, 'recording not found')
      return true
    }

    let size: number
    try {
      size = (await stat(filePath)).size
    } catch (error) {
      log(`[media] stat failed: ${error instanceof Error ? error.message : String(error)}`)
      sendStatus(response, 404, 'recording not found')
      return true
    }

    const base = {
      'accept-ranges': 'bytes',
      'content-type': 'video/mp4',
      'cache-control': 'no-store',
    } as const
    const range = request.headers.range
    const match = typeof range === 'string' ? RANGE_RE.exec(range.trim()) : null

    if (match === null) {
      response.writeHead(200, { ...base, 'content-length': size })
      if (request.method === 'HEAD') {
        response.end()
        return true
      }
      createReadStream(filePath).pipe(response)
      return true
    }

    const rawStart = match[1] ?? ''
    const rawEnd = match[2] ?? ''
    let start = rawStart === '' ? size - Number(rawEnd) : Number(rawStart)
    let end = rawStart === '' || rawEnd === '' ? size - 1 : Number(rawEnd)
    start = Number.isFinite(start) ? Math.max(start, 0) : size
    end = Math.min(end, size - 1)

    if (start >= size || end < start) {
      response.writeHead(416, { 'content-range': `bytes */${size}` })
      response.end()
      return true
    }

    response.writeHead(206, {
      ...base,
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${size}`,
    })
    if (request.method === 'HEAD') {
      response.end()
      return true
    }
    createReadStream(filePath, { start, end }).pipe(response)
    return true
  }
}
