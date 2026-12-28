/**
 * 候選 CLI 的准入政策。
 *
 * 只做本地規則判斷，不發網路請求。規則刻意保守：
 * 寧可少收，也不要把需要登入、互動式或會寫檔的工具自動包進來。
 */

export interface RepoSummary {
  fullName: string
  name: string
  htmlUrl: string
  description: string | null
  stars: number
  license: string | null
  topics: string[]
  archived: boolean
  fork: boolean
  pushedAt: string
  language: string | null
}

export interface ReleaseAsset {
  name: string
  size: number
  url: string
}

export interface ReleaseInfo {
  tag: string
  publishedAt: string | null
  assets: ReleaseAsset[]
}

export interface Evaluation {
  decision: 'accepted' | 'rejected'
  reasons: string[]
  category: string | null
  asset: ReleaseAsset | null
}

/** 自動收錄只接受這些授權；其餘（含 GPL 系列）只出現在報告裡，不自動包裝。 */
const ALLOWED_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'MPL-2.0',
  'Unlicense',
  '0BSD',
  'CC0-1.0',
  'Zlib',
  'BSL-1.0',
])

export const DISCOVERY_QUERIES = [
  { id: 'document-pdf', q: 'pdf cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'document-ocr', q: 'ocr cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'spreadsheet', q: 'spreadsheet cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'tabular', q: 'csv cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'config-validation', q: 'schema cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'diff', q: 'diff cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'file-duplicates', q: 'duplicate files cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'file-metadata', q: 'metadata cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
  { id: 'file-integrity', q: 'checksum cli in:name,description,topics stars:>=100 pushed:>2025-12-01 archived:false fork:false' },
] as const

export const MAX_ASSET_BYTES = 60 * 1024 * 1024

interface CategoryRule {
  id: string
  label: string
  pattern: RegExp
}

/** 白名單分類：只收非互動、可安全以 request/response 包裝的工具。 */
const CATEGORY_RULES: readonly CategoryRule[] = [
  { id: 'document', label: '文件理解', pattern: /\b(pdf|ocr|docx|document (?:extraction|text|conversion)|text extraction|optical character recognition)\b/i },
  { id: 'spreadsheet', label: '試算表/表格', pattern: /\b(xlsx|xls|spreadsheet|csv|tsv|tabular)\b/i },
  { id: 'validation', label: '設定與語法驗證', pattern: /\b(schema|lint|linter|syntax validation|config validation|configuration validation)\b/i },
  { id: 'diff', label: '版本與內容比對', pattern: /\b(diff|diffing|comparison|compare)\b/i },
  { id: 'file-analysis', label: '檔案分析', pattern: /\b(duplicate files|file duplicates|deduplicat(?:e|ion|or)|metadata|file inventory)\b/i },
  { id: 'format', label: '格式處理', pattern: /\b(json|jsonl|yaml|toml|csv|tsv|xml|ini)\b/i },
  { id: 'search', label: '文字搜尋', pattern: /\b(grep|regexp?|search(es|er)?|find|finder)\b/i },
  {
    id: 'hash',
    label: '雜湊/編碼',
    pattern: /\b(hash|checksum|digest|sha-?(1|256|512)|blake[0-9]?|md5|crc(32)?|base64|hex(adecimal)?|encode|decode)\b/i,
  },
  { id: 'stats', label: '檔案/程式碼分析', pattern: /\b(count|counts|counting|statistics|stats|lines? of code|loc)\b.*\b(code|files?|lines?)\b/i },
  { id: 'disk', label: '磁碟/檔案分析', pattern: /\b(disk|du|df|storage|disk usage|directory size|file size|filesystem)\b/i },
  { id: 'network', label: '網路診斷', pattern: /\b(dns|http|https|tls|tcp|udp|port|ping|socket|certificate|resolve|curl|wget|requests?)\b/i },
  { id: 'convert', label: '轉換/格式化', pattern: /\b(convert|transform|format|prettify|beautify|minify|encode|decode)\b/i },
]

/** 互動式/TUI：無法用一次性 request/response 包裝。 */
const INTERACTIVE =
  /\b(tui|terminal (user )?interface|interactive|pager|editor|fuzzy|file manager|dashboard|repl|prompt)\b/i

/** 需要帳號、API key 或登入才能用。 */
const AUTH =
  /\b(api[ -]?key|access token|auth(?:entication|orization)?|log[ -]?in|sign[ -]?in|account|credential|subscription|license key)\b/i

/** 會執行任意命令、當服務跑、碰到敏感資料，或不適合自動包裝。 */
const UNSAFE =
  /\b(benchmark|load test|test(?:s|ing)?|fuzz(er|ing)?|pentest|exploit|vulnerabilit(y|ies)|scanner|proxy|vpn|daemon|kubernetes|docker|cloud|deploy(?:ment|ments)?|migrations?|agentic|vlm|ai|llm|gpt|openai|installer|password|secret|vault|wallet|blockchain)\b/i

/** 函式庫/SDK/框架不是獨立 CLI。 */
const LIBRARY = /\b(library|sdk|framework|bindings?|plugin|extension)\b/i

const WINDOWS_TOKENS = [
  /x86_64-pc-windows-msvc/i,
  /(?:windows|win(?:32|64)?)[-_ .]?(?:x64|amd64|x86_64)/i,
  /(?:x64|amd64|x86_64)[-_ .]?(?:windows|win(?:32|64))/i,
  /windows_amd64/i,
]

const PORTABLE_EXT = /\.(zip|tar\.gz|tgz|tar\.xz|exe)$/i
const NON_PORTABLE = /\.(msi|pkg|deb|rpm|dmg|apk|snap|appimage)$/i
const CHECKSUM_ASSET = /(?:^|[-_.])(?:sha(?:256|512)?sums?|checksums?)(?:[-_.]|$)|\.(?:sig|asc|sha256|sha512|pem)$/i
const INSTALLER_ASSET = /(?:^|[-_.])(?:installer|setup|install)(?:[-_.]|$)/i
const UNWANTED_ARCH = /(?:^|[-_.])(?:aarch64|arm64|armv7|i686|i386|32bit|debug|symbols|darwin|linux|macos|osx)(?:[-_.]|$)/i

export function classify(text: string): { id: string; label: string } | null {
  for (const rule of CATEGORY_RULES) {
    if (rule.pattern.test(text)) return { id: rule.id, label: rule.label }
  }
  return null
}

/** 每類各取一個再循環，避免熱門類別霸佔 release 配額。 */
export function rankShortlist(repos: readonly RepoSummary[]): RepoSummary[] {
  const buckets = CATEGORY_RULES.map(rule => repos
    .filter(repo => classify([repo.name, repo.description ?? '', ...repo.topics].join(' '))?.id === rule.id)
    .sort((a, b) => b.stars - a.stars || a.fullName.localeCompare(b.fullName)))
  const result: RepoSummary[] = []
  for (let index = 0; buckets.some(bucket => index < bucket.length); index += 1) {
    for (const bucket of buckets) {
      if (bucket[index]) result.push(bucket[index]!)
    }
  }
  return result
}

export function pickWindowsAsset(assets: readonly ReleaseAsset[]): ReleaseAsset | null {
  const ranked: { asset: ReleaseAsset; rank: number }[] = []
  for (const asset of assets) {
    const name = asset.name
    if (
      NON_PORTABLE.test(name) ||
      CHECKSUM_ASSET.test(name) ||
      INSTALLER_ASSET.test(name) ||
      UNWANTED_ARCH.test(name)
    ) {
      continue
    }
    if (!PORTABLE_EXT.test(name)) continue
    let tokenRank = -1
    for (let index = 0; index < WINDOWS_TOKENS.length; index += 1) {
      if (WINDOWS_TOKENS[index]!.test(name)) {
        tokenRank = index
        break
      }
    }
    if (tokenRank < 0) continue
    const extRank = /\.exe$/i.test(name) ? 0 : /\.zip$/i.test(name) ? 1 : 2
    ranked.push({ asset, rank: tokenRank * 10 + extRank })
  }
  ranked.sort((a, b) => a.rank - b.rank || a.asset.size - b.asset.size)
  return ranked[0]?.asset ?? null
}

function baseReasons(repo: RepoSummary): string[] {
  const reasons: string[] = []
  const text = [repo.name, repo.description ?? '', ...repo.topics].join(' ')
  if (repo.archived) reasons.push('repo 已封存')
  if (repo.fork) reasons.push('fork 專案')
  if (!repo.license) reasons.push('缺少授權資訊')
  else if (!ALLOWED_LICENSES.has(repo.license)) reasons.push(`授權 ${repo.license} 不在白名單`)
  if (!classify(text)) reasons.push('不在白名單分類')
  if (AUTH.test(text)) reasons.push('描述/主題暗示需要帳號或 API key')
  if (UNSAFE.test(text)) reasons.push('描述/主題屬於高風險類別')
  if (INTERACTIVE.test(text)) reasons.push('看起來是互動式/TUI 工具')
  if (LIBRARY.test(text)) reasons.push('看起來是函式庫/SDK，不是獨立 CLI')
  return reasons
}

/** 抓 release 前的預篩：省下 GitHub API 配額。 */
export function precheck(repo: RepoSummary): string[] {
  return baseReasons(repo)
}

export function evaluate(repo: RepoSummary, release: ReleaseInfo | null): Evaluation {
  const reasons = baseReasons(repo)
  const text = [repo.name, repo.description ?? '', ...repo.topics].join(' ')
  const category = classify(text)
  if (!release) reasons.push('沒有 GitHub Release')
  const asset = release ? pickWindowsAsset(release.assets) : null
  if (release && !asset) reasons.push('沒有 Windows x64 可攜 asset')
  if (asset && asset.size > MAX_ASSET_BYTES) reasons.push(`asset ${formatBytes(asset.size)} 超過上限 ${formatBytes(MAX_ASSET_BYTES)}`)
  return {
    decision: reasons.length === 0 ? 'accepted' : 'rejected',
    reasons,
    category: category?.label ?? null,
    asset,
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
