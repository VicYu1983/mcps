/** mediamtx 命令層：註冊、CLI 參數、API URL／錯誤映射、帳密遮蔽。全部注入 runner／fetcher。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { assert, run, test } from './helpers.js'
import { ToolboxError } from '../src/core/errors.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import {
  type MediamtxFetcher,
  type MediamtxRunner,
  type MediamtxRunResult,
} from '../src/modules/mediamtx/index.js'
import { JobManager } from '../src/runtime/jobs.js'

interface Recorder {
  command: string
  args: string[]
  timeoutMs: number
}

type CliReply = Partial<MediamtxRunResult> | ((args: string[]) => Partial<MediamtxRunResult>)

function jsonResponse(payload: unknown, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(payload),
  }
}

function harness(reply: CliReply = {}, fetcher?: MediamtxFetcher) {
  const calls: Recorder[] = []
  const urls: string[] = []
  const runner: MediamtxRunner = async (command, args, options) => {
    calls.push({ command, args, timeoutMs: options.timeoutMs })
    const extra = typeof reply === 'function' ? reply(args) : reply
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...extra }
  }
  const usedFetcher: MediamtxFetcher =
    fetcher ??
    (async (url) => {
      urls.push(url)
      return jsonResponse({ itemCount: 0, pageCount: 1, items: [] })
    })
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { mediamtx: { cli: { runner }, api: { fetcher: usedFetcher } } })
  return {
    registry,
    calls,
    urls,
    modules,
    close: () => {
      modules.modbus.service.close()
      jobs.dispose()
    },
  }
}

type Harness = ReturnType<typeof harness>

function call(context: Harness, name: string, input: unknown) {
  return callCommand(context.registry, name, input)
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => assert.fail('expected rejection'),
    (error: unknown) => error,
  )
}

async function startApi(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ server: Server; address: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const info = server.address()
  if (info === null || typeof info === 'string') throw new Error('unexpected server address')
  return { server, address: `127.0.0.1:${info.port}` }
}

test('註冊: 八個 mediamtx_ 工具同時掛 MCP 與 Web', () => {
  const context = harness()
  try {
    const mcp = context.registry.listFor('mcp').map((command) => command.name)
    const web = context.registry.listFor('web').map((command) => command.name)
    for (const name of [
      'mediamtx_version',
      'mediamtx_help',
      'mediamtx_validate_config',
      'mediamtx_list_paths',
      'mediamtx_get_path',
      'mediamtx_list_recordings',
      'mediamtx_get_global_config',
      'mediamtx_list_path_configs',
    ]) {
      assert.ok(mcp.includes(name), `${name} 應該掛在 MCP 上`)
      assert.ok(web.includes(name), `${name} 應該給面板用`)
    }
    for (const command of context.modules.mediamtx.commands) {
      assert.match(command.name, /^mediamtx_/, `${command.name} 必須帶 mediamtx_ 前綴`)
      assert.equal(command.annotations.readOnlyHint, true, `${command.name} 應宣告唯讀`)
    }
  } finally {
    context.close()
  }
})

test('version/help: 只跑 CLI，不需 server', async () => {
  const context = harness((args) =>
    args[0] === '--version' ? { stdout: 'v1.22.1\n' } : { stdout: 'Usage: mediamtx [<confpath>] [flags]\n' },
  )
  try {
    const version = await call(context, 'mediamtx_version', {})
    assert.equal(version.structured.version, 'v1.22.1')
    assert.match(version.text, /v1\.22\.1/)
    const help = await call(context, 'mediamtx_help', {})
    assert.match(String(help.structured.help), /Usage: mediamtx/)
    assert.deepEqual(context.calls.map((entry) => entry.args), [['--version'], ['--help']])
  } finally {
    context.close()
  }
})

test('validate_config: 先擋副檔名與不存在的檔案，有效時回 valid=true', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mediamtx-test-'))
  const configPath = path.join(dir, 'mediamtx.yml')
  writeFileSync(configPath, 'api: true\n')
  const context = harness({ stdout: `${configPath}\nconfiguration file is valid\n` })
  try {
    const error = await rejection(call(context, 'mediamtx_validate_config', { configPath: path.join(dir, 'x.txt') }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'invalid-parameter')
    assert.equal(error.field, 'configPath')

    const missing = await rejection(call(context, 'mediamtx_validate_config', { configPath: path.join(dir, 'nope.yml') }))
    assert.ok(missing instanceof ToolboxError)
    assert.equal(missing.code, 'not-found')

    const { structured } = await call(context, 'mediamtx_validate_config', { configPath })
    assert.equal(structured.valid, true)
    assert.equal(context.calls.length, 1)
    assert.equal(context.calls[0]?.args[0], `--validate-conf=${path.resolve(configPath)}`)
  } finally {
    context.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('validate_config: CLI 回 exit 1 時是 valid=false，不是丟錯', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mediamtx-test-'))
  const configPath = path.join(dir, 'bad.yaml')
  writeFileSync(configPath, 'paths: [\n')
  const context = harness({ exitCode: 1, stdout: 'configuration file: bad.yaml\n', stderr: 'yaml: line 1: did not find expected\n' })
  try {
    const { structured } = await call(context, 'mediamtx_validate_config', { configPath })
    assert.equal(structured.valid, false)
    assert.equal(structured.exitCode, 1)
    assert.match(String(structured.summary), /not valid/)
  } finally {
    context.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('list_paths: URL、預設位址、表格渲染與來源帳密遮蔽', async () => {
  const fetcher: MediamtxFetcher = async (url) => {
    assert.equal(url, 'http://127.0.0.1:9997/v3/paths/list')
    return jsonResponse({
      itemCount: 1,
      pageCount: 1,
      items: [
        {
          name: 'cam1',
          ready: true,
          source: 'rtsp://admin:secret@10.0.0.8:554/stream1',
          readers: [{ type: 'webRTC' }],
          bytesReceived: 4096,
        },
      ],
    })
  }
  const context = harness({}, fetcher)
  try {
    const { structured, text } = await call(context, 'mediamtx_list_paths', {})
    assert.equal(structured.itemCount, 1)
    assert.equal(structured.redacted, true)
    assert.match(text, /cam1\tready/)
    assert.match(text, /4096 B/)
    const serialized = JSON.stringify(structured)
    assert.ok(!serialized.includes('secret'), '來源密碼不能出現在結構化結果')
    assert.match(serialized, /\*\*\*:\*\*\*@10\.0\.0\.8/)
  } finally {
    context.close()
  }
})

test('apiAddress: 含協定、路徑或空白一律拒絕，且不發出請求', async () => {
  let fetched = 0
  const context = harness({}, async () => {
    fetched += 1
    return jsonResponse({})
  })
  try {
    for (const apiAddress of ['http://127.0.0.1:9997', '127.0.0.1:9997/v3', '127.0.0.1 9997']) {
      const error = await rejection(call(context, 'mediamtx_list_paths', { apiAddress }))
      assert.ok(error instanceof ToolboxError, `${apiAddress} 應被拒絕`)
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, 'apiAddress')
    }
    assert.equal(fetched, 0)
  } finally {
    context.close()
  }
})

test('get_path: 名稱會被 URL 編碼', async () => {
  let requested = ''
  const fetcher: MediamtxFetcher = async (url) => {
    requested = url
    return jsonResponse({ name: 'cam 1/a', ready: false, readers: [] })
  }
  const context = harness({}, fetcher)
  try {
    const { structured } = await call(context, 'mediamtx_get_path', { name: 'cam 1/a' })
    assert.equal(requested, 'http://127.0.0.1:9997/v3/paths/get/cam%201%2Fa')
    assert.equal((structured.path as Record<string, unknown>).ready, false)
    assert.match(String(structured.summary), /not ready/)
  } finally {
    context.close()
  }
})

test('API 錯誤映射: 連不上是 connect-failed，404 是 not-found，非 JSON 是 protocol-error', async () => {
  const unreachable = harness({}, async () => {
    throw new Error('fetch failed: ECONNREFUSED 127.0.0.1:9997')
  })
  try {
    const error = await rejection(call(unreachable, 'mediamtx_list_paths', {}))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'connect-failed')
    assert.match(error.toClientMessage(), /api: true/)
  } finally {
    unreachable.close()
  }

  const notFound = harness({}, async () => jsonResponse({ error: 'path not found' }, 404))
  try {
    const error = await rejection(call(notFound, 'mediamtx_get_path', { name: 'nope' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'not-found')
  } finally {
    notFound.close()
  }

  const broken = harness({}, async () => ({ status: 200, ok: true, text: async () => '<html>not json</html>' }))
  try {
    const error = await rejection(call(broken, 'mediamtx_list_paths', {}))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
  } finally {
    broken.close()
  }
})

test('recordings/global config/path configs: 形狀檢查與遮蔽', async () => {
  const replies: Record<string, unknown> = {
    '/v3/recordings/list': { itemCount: 0, pageCount: 1, items: [] },
    '/v3/config/global/get': { logLevel: 'info', source: 'rtsp://u:p@10.0.0.8/s' },
    '/v3/config/paths/list': {
      itemCount: 1,
      pageCount: 1,
      items: [{ name: 'cam1', source: 'rtsp://user:pass@10.0.0.8/s1', record: true }],
    },
  }
  const fetcher: MediamtxFetcher = async (url) => {
    const endpoint = new URL(url).pathname
    return jsonResponse(replies[endpoint] ?? {})
  }
  const context = harness({}, fetcher)
  try {
    const recordings = await call(context, 'mediamtx_list_recordings', {})
    assert.equal(recordings.structured.itemCount, 0)

    const global = await call(context, 'mediamtx_get_global_config', {})
    assert.equal(global.structured.redacted, true)
    assert.ok(!JSON.stringify(global.structured).includes('u:p@'), '全域設定也要遮蔽帳密')

    const paths = await call(context, 'mediamtx_list_path_configs', {})
    assert.match(paths.text, /cam1/)
    assert.match(paths.text, /record/)
    assert.ok(!JSON.stringify(paths.structured).includes('user:pass'), '路徑設定不能帶出原始帳密')

    const broken = harness({}, async () => jsonResponse({ items: 'nope' }))
    try {
      const error = await rejection(call(broken, 'mediamtx_list_paths', {}))
      assert.ok(error instanceof ToolboxError)
      assert.equal(error.code, 'protocol-error')
    } finally {
      broken.close()
    }
  } finally {
    context.close()
  }
})

test('真實 HTTP: 預設 fetcher 打到本機假 API', async () => {
  const { server, address } = await startApi((request, response) => {
    assert.equal(request.method, 'GET')
    assert.equal(request.url, '/v3/paths/list')
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ itemCount: 1, pageCount: 1, items: [{ name: 'local', ready: true, readers: [] }] }))
  })
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs })
  try {
    const { structured, text } = await callCommand(registry, 'mediamtx_list_paths', { apiAddress: address })
    assert.equal(structured.itemCount, 1)
    assert.match(text, /local\tready/)
  } finally {
    modules.modbus.service.close()
    jobs.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

void run()
