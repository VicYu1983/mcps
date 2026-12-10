/**
 * GitHub 匿名 API：搜尋 repo、取最新 release。
 *
 * 不帶 token 也能跑：搜尋 10 次/分鐘、其餘 60 次/小時。
 * 一天一次遠低於上限；run.mts 另外用 24 小時快取避免重複查詢。
 */
import type { ReleaseInfo, RepoSummary } from './policy.mts'

const API = 'https://api.github.com'
const HEADERS = {
  accept: 'application/vnd.github+json',
  'user-agent': 'mcp-toolbox-auto-cli/0.1',
  'x-github-api-version': '2022-11-28',
}

interface RawRepo {
  full_name: string
  name: string
  html_url: string
  description: string | null
  stargazers_count: number
  license: { spdx_id: string | null } | null
  topics?: string[]
  archived: boolean
  fork: boolean
  pushed_at: string
  language: string | null
}

interface RawSearchResponse {
  total_count: number
  items: RawRepo[]
}

interface RawRelease {
  tag_name: string
  published_at: string | null
  assets: { name: string; size: number; browser_download_url: string }[]
}

export class GitHubNotFoundError extends Error {}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) })
  if (response.status === 404) throw new GitHubNotFoundError(url)
  if (!response.ok) {
    const remaining = response.headers.get('x-ratelimit-remaining')
    const reset = Number(response.headers.get('x-ratelimit-reset') ?? 0)
    if ((response.status === 403 || response.status === 429) && remaining === '0') {
      const waitMs = Math.max(0, reset * 1000 - Date.now()) + 1000
      if (waitMs <= 70000) {
        await sleep(waitMs)
        return getJson<T>(url)
      }
      throw new Error(`GitHub 速率限制，請在 ${new Date(reset * 1000).toISOString()} 之後重試`)
    }
    const body = await response.text()
    throw new Error(`GitHub ${response.status} ${response.statusText}: ${body.slice(0, 300)}`)
  }
  return (await response.json()) as T
}

export async function searchRepositories(query: string, perPage = 30): Promise<RepoSummary[]> {
  const params = new URLSearchParams({
    q: query,
    sort: 'stars',
    order: 'desc',
    per_page: String(perPage),
  })
  const data = await getJson<RawSearchResponse>(`${API}/search/repositories?${params.toString()}`)
  return data.items.map((item) => ({
    fullName: item.full_name,
    name: item.name,
    htmlUrl: item.html_url,
    description: item.description,
    stars: item.stargazers_count,
    license: item.license?.spdx_id ?? null,
    topics: item.topics ?? [],
    archived: item.archived,
    fork: item.fork,
    pushedAt: item.pushed_at,
    language: item.language,
  }))
}

export async function getLatestRelease(fullName: string): Promise<ReleaseInfo | null> {
  try {
    const release = await getJson<RawRelease>(`${API}/repos/${fullName}/releases/latest`)
    return {
      tag: release.tag_name,
      publishedAt: release.published_at,
      assets: release.assets.map((asset) => ({
        name: asset.name,
        size: asset.size,
        url: asset.browser_download_url,
      })),
    }
  } catch (error) {
    if (error instanceof GitHubNotFoundError) return null
    throw error
  }
}
