/**
 * 每日 CLI 候選流程（確定性部分）。
 *
 *   tsx automation/run.mts discover [--refresh]   搜尋 GitHub，寫出今日報告
 *   tsx automation/run.mts fetch <owner/repo>     下載報告中的候選，釘版本、記 sha256
 *   tsx automation/run.mts status                 已收錄工具與最新報告
 *
 * 這裡刻意不做的事：不執行下載的二進位、不寫模塊代碼、不 commit。
 * 模塊生成與驗證由 Agent 依報告進行。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getLatestRelease, searchRepositories, sleep } from './github.mts'
import {
  evaluate,
  formatBytes,
  precheck,
  type ReleaseAsset,
  type ReleaseInfo,
  type RepoSummary,
} from './policy.mts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const AUTOMATION_DIR = path.join(ROOT, 'automation')
const STATE_DIR = path.join(AUTOMATION_DIR, 'state')
const REPORT_DIR = path.join(AUTOMATION_DIR, 'reports')
const SEEN_FILE = path.join(STATE_DIR, 'seen.json')
const CACHE_FILE = path.join(STATE_DIR, 'release-cache.json')
const MANIFEST_FILE = path.join(AUTOMATION_DIR, 'manifest.json')
const VENDOR_DIR = path.join(ROOT, 'vendor')
const MODULES_DIR = path.join(ROOT, 'src', 'modules')

const QUERIES = [
  { id: 'general', q: 'topic:cli stars:>8000 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'format-json', q: 'topic:json stars:>5000 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'format-yaml', q: 'topic:yaml stars:>3000 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'search', q: 'topic:grep stars:>2000 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'hash', q: 'topic:hash stars:>3000 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'http', q: 'topic:http-client stars:>3000 pushed:>2025-12-01 archived:false fork:false' },
]

const QUERY_GAP_MS = 7000
const RELEASE_GAP_MS = 700
const RELEASE_CACHE_MS = 24 * 60 * 60 * 1000
const SHORTLIST_LIMIT = 20
const REJECTED_SKIP_DAYS = 14
const MAX_ASSET_BYTES = 60 * 1024 * 1024

interface SeenEntry {
  checkedAt: string
  decision: 'accepted' | 'rejected' | 'wrapped'
  reasons: string[]
}

interface SeenFile {
  version: 1
  repos: Record<string, SeenEntry>
}

interface CacheEntry {
  fetchedAt: string
  release: ReleaseInfo | null
}

interface CacheFile {
  version: 1
  repos: Record<string, CacheEntry>
}

interface ManifestTool {
  name: string
  repo: string
  version: string
  asset: string
  url: string
  sha256: string
  size: number
  executable: string | null
  license: string | null
  fetchedAt: string
}

interface ManifestFile {
  version: 1
  tools: ManifestTool[]
}

interface ReportCandidate {
  repo: RepoSummary
  release: ReleaseInfo
  category: string
  asset: ReleaseAsset
}

interface ReportRejected {
  repo: RepoSummary
  reasons: string[]
}

interface Report {
  generatedAt: string
  queries: { id: string; q: string; found: number; error?: string }[]
  candidates: ReportCandidate[]
  rejected: ReportRejected[]
}

function today(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function isFresh(iso: string, maxAgeMs: number): boolean {
  const at = Date.parse(iso)
  return Number.isFinite(at) && Date.now() - at < maxAgeMs
}

function moduleNames(): Set<string> {
  try {
    return new Set(
      readdirSync(MODULES_DIR, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name.toLowerCase()),
    )
  } catch {
    return new Set()
  }
}

function renderMarkdown(report: Report): string {
  const lines: string[] = []
  lines.push(`# CLI 候選報告 ${report.generatedAt.slice(0, 10)}`, '')
  lines.push(
    `查詢 ${report.queries.length} 組、通過 ${report.candidates.length} 個、未通過 ${report.rejected.length} 個。`,
    '',
  )
  lines.push('## 查詢')
  for (const query of report.queries) {
    const status = query.error ? `失敗：${query.error}` : `${query.found} 筆`
    lines.push(`- \`${query.id}\`：${query.q} → ${status}`)
  }
  lines.push('', '## 可包裝候選')
  if (report.candidates.length === 0) {
    lines.push('（今日沒有通過全部規則的候選）')
  } else {
    lines.push('| # | repo | ★ | 授權 | 分類 | Windows asset | 大小 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    report.candidates.forEach((candidate, index) => {
      const { repo, asset, category } = candidate
      lines.push(
        `| ${index + 1} | [${repo.fullName}](${repo.htmlUrl}) | ${repo.stars} | ${repo.license ?? '?'} | ${category} | \`${asset.name}\` | ${formatBytes(asset.size)} |`,
      )
    })
  }
  lines.push('', '## 未通過（節錄）')
  if (report.rejected.length === 0) {
    lines.push('（無）')
  } else {
    lines.push('| repo | ★ | 原因 |')
    lines.push('| --- | --- | --- |')
    for (const item of report.rejected.slice(0, 60)) {
      lines.push(`| ${item.repo.fullName} | ${item.repo.stars} | ${item.reasons.join('；')} |`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

async function discover(refresh: boolean): Promise<void> {
  await mkdir(STATE_DIR, { recursive: true })
  await mkdir(REPORT_DIR, { recursive: true })

  const seen = await readJson<SeenFile>(SEEN_FILE, { version: 1, repos: {} })
  const cache = await readJson<CacheFile>(CACHE_FILE, { version: 1, repos: {} })
  const wrapped = moduleNames()

  const found = new Map<string, RepoSummary>()
  const queryResults: Report['queries'] = []

  for (let index = 0; index < QUERIES.length; index += 1) {
    const query = QUERIES[index]!
    if (index > 0) await sleep(QUERY_GAP_MS)
    process.stdout.write(`搜尋 ${query.id} ... `)
    try {
      const repos = await searchRepositories(query.q)
      process.stdout.write(`${repos.length} 筆\n`)
      queryResults.push({ id: query.id, q: query.q, found: repos.length })
      for (const repo of repos) found.set(repo.fullName, repo)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stdout.write(`失敗：${message}\n`)
      queryResults.push({ id: query.id, q: query.q, found: 0, error: message })
    }
  }

  const rejected: ReportRejected[] = []
  const shortlist: RepoSummary[] = []
  for (const repo of found.values()) {
    if (wrapped.has(repo.name.toLowerCase())) continue
    const seenEntry = seen.repos[repo.fullName]
    if (seenEntry?.decision === 'rejected' && isFresh(seenEntry.checkedAt, REJECTED_SKIP_DAYS * 86400000)) {
      continue
    }
    const reasons = precheck(repo)
    if (reasons.length > 0) rejected.push({ repo, reasons })
    else shortlist.push(repo)
  }
  rejected.sort((a, b) => b.repo.stars - a.repo.stars)
  shortlist.sort((a, b) => b.stars - a.stars)

  const candidates: ReportCandidate[] = []
  for (const repo of shortlist.slice(0, SHORTLIST_LIMIT)) {
    const cached = cache.repos[repo.fullName]
    let release: ReleaseInfo | null
    if (!refresh && cached && isFresh(cached.fetchedAt, RELEASE_CACHE_MS)) {
      release = cached.release
    } else {
      process.stdout.write(`查 release ${repo.fullName} ... `)
      try {
        release = await getLatestRelease(repo.fullName)
        process.stdout.write(`${release?.tag ?? '無'}\n`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        process.stdout.write(`失敗：${message}\n`)
        rejected.push({ repo, reasons: [`查 release 失敗：${message}`] })
        await sleep(RELEASE_GAP_MS)
        continue
      }
      cache.repos[repo.fullName] = { fetchedAt: new Date().toISOString(), release }
      await writeJson(CACHE_FILE, cache)
      await sleep(RELEASE_GAP_MS)
    }
    const evaluation = evaluate(repo, release)
    if (evaluation.decision === 'accepted' && evaluation.asset && evaluation.category) {
      candidates.push({ repo, release: release!, category: evaluation.category, asset: evaluation.asset })
      seen.repos[repo.fullName] = { checkedAt: new Date().toISOString(), decision: 'accepted', reasons: [] }
    } else {
      rejected.push({ repo, reasons: evaluation.reasons })
      seen.repos[repo.fullName] = {
        checkedAt: new Date().toISOString(),
        decision: 'rejected',
        reasons: evaluation.reasons,
      }
    }
  }

  rejected.sort((a, b) => b.repo.stars - a.repo.stars)
  const report: Report = {
    generatedAt: new Date().toISOString(),
    queries: queryResults,
    candidates,
    rejected,
  }
  const date = today()
  const jsonPath = path.join(REPORT_DIR, `${date}.json`)
  const mdPath = path.join(REPORT_DIR, `${date}.md`)
  await writeJson(jsonPath, report)
  await writeFile(mdPath, renderMarkdown(report), 'utf8')
  await writeJson(SEEN_FILE, seen)

  process.stdout.write(`\n通過 ${candidates.length} 個候選：\n`)
  candidates.forEach((candidate, index) => {
    process.stdout.write(
      `  ${index + 1}. ${candidate.repo.fullName} ★${candidate.repo.stars} [${candidate.category}] ${candidate.asset.name} (${formatBytes(candidate.asset.size)})\n`,
    )
  })
  process.stdout.write(`\n報告：${path.relative(ROOT, mdPath)}\n資料：${path.relative(ROOT, jsonPath)}\n`)
}

function latestReportPath(): string {
  const files = readdirSync(REPORT_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()
  const latest = files.at(-1)
  if (!latest) throw new Error('還沒有報告，請先執行：npm run automate:discover')
  return path.join(REPORT_DIR, latest)
}

function findExecutables(dir: string, depth = 0): string[] {
  if (depth > 3) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...findExecutables(full, depth + 1))
    else if (/\.exe$/i.test(entry.name)) files.push(full)
  }
  return files
}

async function fetchTool(fullName: string, force: boolean): Promise<void> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
    throw new Error(`repo 名稱格式應為 owner/repo：${fullName}`)
  }
  const reportPath = latestReportPath()
  const report = await readJson<Report>(reportPath, {
    generatedAt: '',
    queries: [],
    candidates: [],
    rejected: [],
  })
  const candidate = report.candidates.find(
    (item) => item.repo.fullName.toLowerCase() === fullName.toLowerCase(),
  )
  if (!candidate) {
    throw new Error(`${fullName} 不在 ${path.basename(reportPath)} 的通過清單中；請重跑 discover 或確認名稱`)
  }
  if (!/^[A-Za-z0-9._-]+$/.test(candidate.repo.name)) {
    throw new Error(`repo 名稱含不支援的字元：${candidate.repo.name}`)
  }

  const { repo, release, asset } = candidate
  if (/(?:^|[-_.])(?:installer|setup|install)(?:[-_.]|$)|\.(?:msi|pkg|deb|rpm|dmg|apk|snap|appimage)$/i.test(asset.name)) {
    throw new Error(`拒絕下載安裝器或系統套件：${asset.name}`)
  }
  if (asset.size > MAX_ASSET_BYTES) {
    throw new Error(`asset ${formatBytes(asset.size)} 超過上限 ${formatBytes(MAX_ASSET_BYTES)}`)
  }

  const manifest = await readJson<ManifestFile>(MANIFEST_FILE, { version: 1, tools: [] })
  const existing = manifest.tools.find((tool) => tool.repo === repo.fullName)
  if (existing && existing.version === release.tag && !force) {
    process.stdout.write(`${repo.fullName} 已收錄 ${release.tag}（${existing.sha256}）；加 --force 可重新下載\n`)
    return
  }

  const targetDir = path.join(VENDOR_DIR, repo.name, release.tag)
  await mkdir(targetDir, { recursive: true })
  const archivePath = path.join(targetDir, asset.name)

  let bytes: Buffer
  if (existsSync(archivePath) && !force) {
    bytes = await readFile(archivePath)
  } else {
    process.stdout.write(`下載 ${asset.url}\n`)
    const response = await fetch(asset.url, {
      headers: { 'user-agent': 'mcp-toolbox-auto-cli/0.1', accept: '*/*' },
      signal: AbortSignal.timeout(120000),
    })
    if (!response.ok) throw new Error(`下載失敗：HTTP ${response.status} ${response.statusText}`)
    bytes = Buffer.from(await response.arrayBuffer())
    if (asset.size > 0 && bytes.length !== asset.size) {
      throw new Error(`大小不符：預期 ${asset.size}，實際 ${bytes.length}`)
    }
    await writeFile(archivePath, bytes)
  }
  if (bytes.length > MAX_ASSET_BYTES) {
    throw new Error(`下載內容 ${formatBytes(bytes.length)} 超過上限`)
  }
  const digest = sha256(bytes)

  if (!/\.exe$/i.test(asset.name)) {
    process.stdout.write(`解壓 ${path.basename(archivePath)}\n`)
    // Git Bash 的 GNU tar 會把 C: 當遠端主機；優先使用 Windows 內建 bsdtar（支援 zip）。
    const systemTar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    const tarBin = existsSync(systemTar) ? systemTar : 'tar'
    const result = spawnSync(tarBin, ['-xf', asset.name], {
      cwd: targetDir,
      windowsHide: true,
      timeout: 120000,
    })
    if (result.error || result.status !== 0) {
      const detail = result.error?.message ?? result.stderr?.toString() ?? `exit ${result.status}`
      throw new Error(`解壓失敗（保留原檔）：${detail}`)
    }
  }

  const executables = findExecutables(targetDir)
  const token = repo.name.toLowerCase().replace(/[^a-z0-9]/g, '')
  const preferred =
    executables.find((file) => path.basename(file, '.exe').toLowerCase().replace(/[^a-z0-9]/g, '') === token) ??
    executables.find((file) => path.basename(file).toLowerCase().includes(token)) ??
    executables[0] ??
    null

  const tool: ManifestTool = {
    name: repo.name,
    repo: repo.fullName,
    version: release.tag,
    asset: asset.name,
    url: asset.url,
    sha256: digest,
    size: bytes.length,
    executable: preferred ? path.relative(ROOT, preferred).split(path.sep).join('/') : null,
    license: repo.license,
    fetchedAt: new Date().toISOString(),
  }
  manifest.tools = manifest.tools.filter((item) => item.repo !== repo.fullName)
  manifest.tools.push(tool)
  manifest.tools.sort((a, b) => a.name.localeCompare(b.name))
  await writeJson(MANIFEST_FILE, manifest)

  process.stdout.write(`\n收錄 ${repo.fullName} ${release.tag}\n`)
  process.stdout.write(`  sha256    ${digest}\n`)
  process.stdout.write(`  executable ${tool.executable ?? '（找不到 .exe，請人工確認）'}\n`)
  if (tool.executable) {
    process.stdout.write(`  冒煙測試  ${path.relative(ROOT, preferred!).split(path.sep).join('/')} --version\n`)
  }
}

async function status(): Promise<void> {
  const manifest = await readJson<ManifestFile>(MANIFEST_FILE, { version: 1, tools: [] })
  process.stdout.write(`已收錄 ${manifest.tools.length} 個工具：\n`)
  for (const tool of manifest.tools) {
    const present = tool.executable ? existsSync(path.join(ROOT, tool.executable)) : false
    process.stdout.write(
      `  ${tool.name.padEnd(12)} ${tool.version.padEnd(10)} ${tool.repo} ${present ? 'OK' : '缺少 executable'}\n`,
    )
  }
  try {
    const report = latestReportPath()
    process.stdout.write(`最新報告：${path.relative(ROOT, report)}\n`)
  } catch {
    process.stdout.write('最新報告：無\n')
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)
  switch (command) {
    case 'discover':
      await discover(args.includes('--refresh'))
      return
    case 'fetch': {
      const repo = args.find((arg) => !arg.startsWith('--'))
      if (!repo) throw new Error('用法：tsx automation/run.mts fetch <owner/repo> [--force]')
      await fetchTool(repo, args.includes('--force'))
      return
    }
    case 'status':
      await status()
      return
    default:
      process.stdout.write(
        '用法：\n' +
          '  tsx automation/run.mts discover [--refresh]\n' +
          '  tsx automation/run.mts fetch <owner/repo> [--force]\n' +
          '  tsx automation/run.mts status\n',
      )
      if (!command) return
      process.exitCode = 1
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
