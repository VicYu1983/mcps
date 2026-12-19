#!/usr/bin/env node
/**
 * 下載 GitHub release 資產並驗證 SHA256，解壓到 `.tools/<slug>/`。
 *
 * 用法：
 *   node scripts/fetch-tool.mjs --url <https-url> --sha256 <64-hex> --dir .tools/<slug> [--force]
 *
 * 安全限制：
 *   - 只接受 https；http 僅限 loopback（本機測試）。
 *   - 只能寫入本專案目錄或系統暫存目錄內。
 *   - 下載上限 200 MB，先驗 SHA256，通過後才解壓。
 *   - 不執行任何第三方安裝/build 腳本。
 */
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'

const MAX_BYTES = 200 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const ARCHIVE_EXTENSIONS = ['.zip', '.tar', '.tar.gz', '.tgz', '.tar.xz', '.txz']

let partialFile = null

main().catch(async (error) => {
  await cleanupPartial()
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      sha256: { type: 'string' },
      dir: { type: 'string' },
      force: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    strict: true,
  })

  if (values.help === true) {
    printUsage()
    return
  }
  const url = requireValue(values.url, '--url')
  const sha256 = requireValue(values.sha256, '--sha256').toLowerCase()
  const dir = requireValue(values.dir, '--dir')

  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('--sha256 must be 64 hex characters')
  const parsedUrl = parseUrl(url)
  const targetDir = resolveTargetDir(dir)
  const assetName = sanitizeAssetName(parsedUrl)

  await prepareDir(targetDir, values.force === true)

  partialFile = path.join(targetDir, `.download-${assetName}`)
  console.error(`downloading ${parsedUrl.href}`)
  const digest = await download(parsedUrl, partialFile)
  if (digest !== sha256) {
    throw new Error(`sha256 mismatch: expected ${sha256}, got ${digest}`)
  }

  if (isArchive(assetName)) {
    extractArchive(partialFile, targetDir)
    await unlink(partialFile)
    partialFile = null
  } else {
    const finalPath = path.join(targetDir, assetName)
    await rename(partialFile, finalPath)
    partialFile = null
    await chmod(finalPath, 0o755).catch(() => {})
  }

  await writeFile(
    path.join(targetDir, 'meta.json'),
    `${JSON.stringify(
      {
        url: parsedUrl.href,
        sha256,
        asset: assetName,
        downloadedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  )

  console.error(`ok: installed under ${targetDir}`)
  for (const entry of await listFiles(targetDir)) console.log(entry)
}

function printUsage() {
  console.log(
    [
      'Usage: node scripts/fetch-tool.mjs --url <https-url> --sha256 <64-hex> --dir .tools/<slug> [--force]',
      '',
      'Downloads a pinned release asset, verifies its SHA256, and extracts it',
      'into the target directory. The SHA256 must come from the official release.',
    ].join('\n'),
  )
}

function requireValue(value, flag) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`missing ${flag}`)
  return value.trim()
}

function parseUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`--url is not a valid URL: ${raw}`)
  }
  if (url.protocol === 'https:') return url
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)
  if (url.protocol === 'http:' && loopback) return url
  throw new Error('--url must use https (http is allowed only for loopback testing)')
}

function resolveTargetDir(raw) {
  const resolved = path.resolve(process.cwd(), raw)
  const allowedRoots = [process.cwd(), os.tmpdir()].map((root) => path.resolve(root))
  const inside = allowedRoots.some((root) => {
    const relative = path.relative(root, resolved)
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
  })
  if (!inside) {
    throw new Error(`--dir must stay inside the project directory or the OS temp directory: ${resolved}`)
  }
  return resolved
}

function sanitizeAssetName(url) {
  const base = path.basename(decodeURIComponent(url.pathname))
  const name = base.replace(/[^\w.\-]+/g, '_')
  return name === '' || name === '.' || name === '..' ? 'asset.bin' : name
}

async function prepareDir(dir, force) {
  if (existsSync(dir)) {
    const info = await stat(dir)
    if (!info.isDirectory()) throw new Error(`--dir exists and is not a directory: ${dir}`)
    const entries = await readdir(dir)
    if (entries.length > 0 && !force) {
      throw new Error(`--dir is not empty (use --force to overwrite): ${dir}`)
    }
    return
  }
  await mkdir(dir, { recursive: true })
}

async function download(url, file) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status} ${response.statusText}`)
  if (response.body === null) throw new Error('download failed: empty response body')

  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > MAX_BYTES) throw new Error(`asset is larger than ${MAX_BYTES} bytes (${declared})`)

  const hash = createHash('sha256')
  let received = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length
      if (received > MAX_BYTES) {
        callback(new Error(`asset exceeds ${MAX_BYTES} bytes`))
        return
      }
      hash.update(chunk)
      callback(null, chunk)
    },
  })

  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(file))
  console.error(`downloaded ${received} bytes`)
  return hash.digest('hex')
}

function isArchive(assetName) {
  const lower = assetName.toLowerCase()
  return ARCHIVE_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function extractArchive(file, dir) {
  const tar = spawnSync('tar', ['-xf', file, '-C', dir], { encoding: 'utf8' })
  if (tar.status === 0) return

  if (file.toLowerCase().endsWith('.zip')) {
    const script =
      `Expand-Archive -LiteralPath '${file.replace(/'/g, "''")}' ` +
      `-DestinationPath '${dir.replace(/'/g, "''")}' -Force`
    const powershell = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
    })
    if (powershell.status === 0) return
    throw new Error(`extraction failed (tar: ${tar.stderr || tar.error?.message}; powershell: ${powershell.stderr})`)
  }
  throw new Error(`extraction failed: ${tar.stderr || tar.error?.message || 'unknown tar error'}`)
}

async function listFiles(root, prefix = '', depth = 0) {
  if (depth > 2) return []
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) files.push(...(await listFiles(root, relative, depth + 1)))
    else files.push(relative)
    if (files.length >= 25) break
  }
  return files.slice(0, 25)
}

async function cleanupPartial() {
  if (partialFile === null) return
  try {
    await unlink(partialFile)
  } catch {
    // already gone or never created
  }
  partialFile = null
}
