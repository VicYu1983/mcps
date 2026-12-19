/** fetch-tool.mjs：下載、SHA256 校驗、寫入範圍限制。用 loopback HTTP 取代真實 GitHub。 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, run, test } from './helpers.js'

const scriptPath = fileURLToPath(new URL('../scripts/fetch-tool.mjs', import.meta.url))

interface LoopbackServer {
  baseUrl: string
  close: () => Promise<void>
}

async function serve(payload: Buffer, status = 200): Promise<LoopbackServer> {
  const server = http.createServer((request, response) => {
    if (request.url !== '/tool.exe') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(status, {
      'content-type': 'application/octet-stream',
      'content-length': payload.length,
    })
    response.end(payload)
  })
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    },
  }
}

interface FetchResult {
  status: number | null
  stdout: string
  stderr: string
}

/** 非同步 spawn：同一個 process 內的 loopback server 才能回應。 */
async function runFetch(args: string[]): Promise<FetchResult> {
  return await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), 30_000)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolvePromise({ status, stdout, stderr })
    })
  })
}

async function withTempDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-toolbox-fetch-'))
  try {
    await body(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('fetch-tool: 下載單一執行檔並驗證 SHA256', async () => {
  const payload = Buffer.from('fake-windows-binary')
  const sha256 = createHash('sha256').update(payload).digest('hex')
  const loopback = await serve(payload)
  try {
    await withTempDir(async (dir) => {
      const result = await runFetch(['--url', `${loopback.baseUrl}/tool.exe`, '--sha256', sha256, '--dir', dir])
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(await readFile(path.join(dir, 'tool.exe')), payload)
      const meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8')) as { sha256: string; asset: string }
      assert.equal(meta.sha256, sha256)
      assert.equal(meta.asset, 'tool.exe')
    })
  } finally {
    await loopback.close()
  }
})

test('fetch-tool: 雜湊不符會失敗且不留下檔案', async () => {
  const payload = Buffer.from('tampered')
  const wrongSha = createHash('sha256').update('expected').digest('hex')
  const loopback = await serve(payload)
  try {
    await withTempDir(async (dir) => {
      const result = await runFetch(['--url', `${loopback.baseUrl}/tool.exe`, '--sha256', wrongSha, '--dir', dir])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /sha256 mismatch/)
      await assert.rejects(readFile(path.join(dir, 'tool.exe')), /ENOENT/)
    })
  } finally {
    await loopback.close()
  }
})

test('fetch-tool: 拒絕寫到專案與系統暫存之外', async () => {
  const outside = path.resolve(process.cwd(), '..', 'mcp-toolbox-outside-dir')
  const result = await runFetch(['--url', 'https://example.com/tool.exe', '--sha256', 'a'.repeat(64), '--dir', outside])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /must stay inside/)
})

test('fetch-tool: 拒絕非 https（loopback 除外）與非法 SHA256', async () => {
  const remoteHttp = await runFetch(['--url', 'http://example.com/tool.exe', '--sha256', 'a'.repeat(64), '--dir', '.tools/x'])
  assert.equal(remoteHttp.status, 1)
  assert.match(remoteHttp.stderr, /must use https/)

  const badSha = await runFetch(['--url', 'https://example.com/tool.exe', '--sha256', 'not-hex', '--dir', '.tools/x'])
  assert.equal(badSha.status, 1)
  assert.match(badSha.stderr, /64 hex/)
})

await run()
