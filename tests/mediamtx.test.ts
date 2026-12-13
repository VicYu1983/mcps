/** mediamtx 命令層：註冊、CLI 參數、API URL／錯誤映射、帳密遮蔽。全部注入 runner／fetcher。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
  resolveRecordingFile,
  scanRecordings,
} from '../src/modules/mediamtx/index.js'
import { createMediaHandler } from '../src/web/media.js'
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

function harness(
  reply: CliReply = {},
  fetcher?: MediamtxFetcher,
  options: { configDir?: string; recordingsDir?: string } = {},
) {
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
  const modules = loadModules(registry, { jobs }, {
    mediamtx: {
      ...(options.configDir === undefined ? {} : { configDir: options.configDir }),
      ...(options.recordingsDir === undefined ? {} : { recordingsDir: options.recordingsDir }),
      cli: { runner },
      api: { fetcher: usedFetcher },
    },
  })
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

test('註冊: 九個唯讀工具掛 MCP，三個面板限定控制不掛 MCP', () => {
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
      'mediamtx_list_recording_files',
      'mediamtx_get_global_config',
      'mediamtx_list_path_configs',
    ]) {
      assert.ok(mcp.includes(name), `${name} 應該掛在 MCP 上`)
      assert.ok(web.includes(name), `${name} 應該給面板用`)
    }
    assert.equal(context.modules.mediamtx.commands.length, 12)
    const panelOnly = ['mediamtx_write_config', 'mediamtx_stop_path', 'mediamtx_resume_path']
    for (const command of context.modules.mediamtx.commands) {
      assert.match(command.name, /^mediamtx_/, `${command.name} 必須帶 mediamtx_ 前綴`)
      if (panelOnly.includes(command.name)) {
        assert.equal(command.annotations.readOnlyHint, false)
        assert.equal(command.expose?.mcp, false, `${command.name} 刻意不給 Agent 使用`)
        assert.ok(web.includes(command.name), `${command.name} 要給面板用`)
        assert.ok(!mcp.includes(command.name))
        assert.equal(
          command.annotations.destructiveHint,
          command.name !== 'mediamtx_resume_path',
          `${command.name} 的 destructiveHint`,
        )
      } else {
        assert.equal(command.annotations.readOnlyHint, true, `${command.name} 應宣告唯讀`)
      }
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

test('write_config dryRun: 產生 YAML、跑驗證，但不建立任何檔案', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mediamtx-writer-'))
  const managed = path.join(root, 'managed')
  const context = harness(
    (args) =>
      args[0]?.startsWith('--validate-conf=')
        ? { stdout: 'configuration file is valid\n' }
        : {},
    undefined,
    { configDir: managed },
  )
  try {
    const { structured, text } = await call(context, 'mediamtx_write_config', {
      fileName: 'site.yml',
      logLevel: 'info',
      api: true,
      apiAddress: '127.0.0.1:9997',
      rtspAddress: ':8554',
      rtspTransports: ['tcp'],
      paths: [
        {
          name: 'cam1',
          source: 'rtsp://user:p%40ss@10.0.0.8:554/s?x=1&y=2',
          record: true,
          sourceOnDemand: false,
        },
      ],
      dryRun: true,
    })
    const yaml = String(structured.yaml)
    assert.equal(structured.dryRun, true)
    assert.equal(structured.targetExists, false)
    assert.equal(structured.created, false)
    assert.equal(structured.backupPath, null)
    assert.equal(structured.path, path.join(managed, 'site.yml'))
    assert.match(yaml, /^# Generated by MCP Toolbox/m)
    assert.match(yaml, /logLevel: info/)
    assert.match(yaml, /rtspTransports: \[tcp\]/)
    assert.match(yaml, /"cam1":/)
    assert.ok(yaml.includes(`source: ${JSON.stringify('rtsp://user:p%40ss@10.0.0.8:554/s?x=1&y=2')}`))
    assert.match(yaml, /record: true/)
    assert.match(text, /dry run: no file was written/)
    assert.ok(!existsSync(managed), 'dryRun 不應建立受管目錄或檔案')
    assert.equal(context.calls.length, 1)
    assert.match(context.calls[0]?.args[0] ?? '', /^--validate-conf=.*site\.yml$/)
  } finally {
    context.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('write_config: 驗證後才寫入、預設不覆寫、覆寫前保留 .bak', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mediamtx-writer-'))
  const managed = path.join(root, 'managed')
  const context = harness(
    () => ({ stdout: 'configuration file is valid\n' }),
    undefined,
    { configDir: managed },
  )
  const base = {
    fileName: 'site.yml',
    rtspAddress: ':8554',
    rtspTransports: ['tcp'],
    paths: [{ name: 'cam1', source: 'rtsp://user:pass@10.0.0.8:554/s1' }],
  }
  try {
    const first = await call(context, 'mediamtx_write_config', { ...base, logLevel: 'info' })
    assert.equal(first.structured.created, true)
    assert.equal(first.structured.overwritten, false)
    assert.equal(first.structured.backupPath, null)
    const target = path.join(managed, 'site.yml')
    assert.equal(readFileSync(target, 'utf8'), String(first.structured.yaml))
    assert.match(readFileSync(target, 'utf8'), /logLevel: info/)

    const preview = await call(context, 'mediamtx_write_config', { ...base, logLevel: 'debug', dryRun: true })
    assert.equal(preview.structured.targetExists, true, 'dryRun 只回報衝突，不丟錯')
    assert.equal(preview.structured.dryRun, true)

    const blocked = await rejection(call(context, 'mediamtx_write_config', { ...base, logLevel: 'debug' }))
    assert.ok(blocked instanceof ToolboxError)
    assert.equal(blocked.code, 'already-exists')
    assert.equal(blocked.field, 'fileName')
    assert.match(readFileSync(target, 'utf8'), /logLevel: info/, '未勾覆寫時內容不能變')

    const replaced = await call(context, 'mediamtx_write_config', { ...base, logLevel: 'debug', overwrite: true })
    assert.equal(replaced.structured.created, false)
    assert.equal(replaced.structured.overwritten, true)
    assert.equal(replaced.structured.backupPath, `${target}.bak`)
    assert.match(readFileSync(target, 'utf8'), /logLevel: debug/)
    assert.match(readFileSync(`${target}.bak`, 'utf8'), /logLevel: info/)
    assert.equal(
      readdirSync(managed).filter((name) => name.includes('.tmp.')).length,
      0,
      '暫存檔不能留在受管目錄',
    )
  } finally {
    context.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('write_config: CLI 驗證失敗時不留下目標檔或暫存檔', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mediamtx-writer-'))
  const managed = path.join(root, 'managed')
  const context = harness(
    () => ({ exitCode: 1, stderr: 'unknown field "bogus"\n' }),
    undefined,
    { configDir: managed },
  )
  try {
    const error = await rejection(
      call(context, 'mediamtx_write_config', {
        fileName: 'bad.yml',
        paths: [{ name: 'cam1', source: 'rtsp://10.0.0.8/s1' }],
      }),
    )
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'invalid-parameter')
    assert.equal(error.field, 'paths')
    assert.match(error.message, /rejected by MediaMTX/)
    assert.ok(!existsSync(path.join(managed, 'bad.yml')))
    assert.equal(readdirSync(managed).length, 0)
  } finally {
    context.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('write_config: 檔名、路徑名稱、來源與位址都有白名單限制', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mediamtx-writer-'))
  const context = harness({}, undefined, { configDir: path.join(root, 'managed') })
  const base = {
    fileName: 'site.yml',
    paths: [{ name: 'cam1', source: 'rtsp://10.0.0.8/s1' }],
    dryRun: true,
  }
  try {
    const cases: Array<{ input: Record<string, unknown>; field: string }> = [
      { input: { ...base, fileName: '../escape.yml' }, field: 'fileName' },
      { input: { ...base, fileName: 'nested/site.yml' }, field: 'fileName' },
      { input: { ...base, fileName: 'site.txt' }, field: 'fileName' },
      { input: { ...base, paths: [{ name: '../../x', source: 'rtsp://10.0.0.8/s1' }] }, field: 'paths.0.name' },
      {
        input: {
          ...base,
          paths: [
            { name: 'cam1', source: 'rtsp://10.0.0.8/s1' },
            { name: 'cam1', source: 'rtsp://10.0.0.8/s2' },
          ],
        },
        field: 'paths.1.name',
      },
      { input: { ...base, paths: [{ name: 'cam1', source: 'file:///etc/passwd' }] }, field: 'paths.0.source' },
      { input: { ...base, rtspAddress: 'http://127.0.0.1:8554' }, field: 'rtspAddress' },
    ]
    for (const entry of cases) {
      const error = await rejection(call(context, 'mediamtx_write_config', entry.input))
      assert.ok(error instanceof ToolboxError)
      assert.equal(error.code, 'invalid-parameter')
      assert.equal(error.field, entry.field)
    }
    assert.equal(context.calls.length, 0, '輸入不合格時不應呼叫 CLI')
  } finally {
    context.close()
    rmSync(root, { recursive: true, force: true })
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

interface FakePathApi {
  fetcher: MediamtxFetcher
  calls: Array<{ method: string; endpoint: string; body?: unknown }>
  paths: Map<string, string>
}

function fakePathApi(initial: Record<string, Record<string, unknown>>): FakePathApi {
  const paths = new Map(Object.entries(initial).map(([name, config]) => [name, JSON.stringify(config)]))
  const calls: FakePathApi['calls'] = []
  const fetcher: MediamtxFetcher = async (url, init) => {
    const endpoint = new URL(url).pathname
    const method = init.method ?? 'GET'
    calls.push({ method, endpoint, body: init.body === undefined ? undefined : JSON.parse(init.body) })
    const get = /^\/v3\/config\/paths\/get\/(.+)$/.exec(endpoint)
    if (method === 'GET' && get) {
      const stored = paths.get(decodeURIComponent(get[1] ?? ''))
      return stored === undefined ? jsonResponse({ error: 'path not found' }, 404) : jsonResponse(JSON.parse(stored))
    }
    const del = /^\/v3\/config\/paths\/delete\/(.+)$/.exec(endpoint)
    if (method === 'DELETE' && del) {
      return paths.delete(decodeURIComponent(del[1] ?? ''))
        ? jsonResponse({ status: 'ok' })
        : jsonResponse({ error: 'path not found' }, 404)
    }
    const add = /^\/v3\/config\/paths\/add\/(.+)$/.exec(endpoint)
    if (method === 'POST' && add) {
      const name = decodeURIComponent(add[1] ?? '')
      if (paths.has(name)) return jsonResponse({ error: 'path already exists' }, 400)
      paths.set(name, JSON.stringify(init.body === undefined ? null : JSON.parse(init.body)))
      return jsonResponse({ status: 'ok' })
    }
    return jsonResponse({ error: 'unexpected request' }, 500)
  }
  return { fetcher, calls, paths }
}

test('stop/resume: 快照留在記憶體、輸出不含帳密、可原樣接回', async () => {
  const raw = {
    name: 'cam1',
    source: 'rtsp://admin:secret@10.0.0.8:554/stream1',
    record: true,
    sourceOnDemand: false,
  }
  const fake = fakePathApi({ cam1: raw })
  const context = harness({}, fake.fetcher)
  try {
    const stopped = await call(context, 'mediamtx_stop_path', { name: 'cam1' })
    assert.equal(stopped.structured.stopped, true)
    assert.equal(stopped.structured.record, true)
    assert.equal(fake.paths.has('cam1'), false)
    assert.deepEqual(
      fake.calls.map((entry) => `${entry.method} ${entry.endpoint}`),
      ['GET /v3/config/paths/get/cam1', 'DELETE /v3/config/paths/delete/cam1'],
    )
    assert.ok(!JSON.stringify(stopped.structured).includes('secret'), '快照不能回傳來源帳密')
    assert.ok(!String(stopped.text).includes('secret'))

    const resumed = await call(context, 'mediamtx_resume_path', { name: 'cam1' })
    assert.equal(resumed.structured.resumed, true)
    const post = fake.calls.find((entry) => entry.method === 'POST')
    assert.deepEqual(post?.body, raw, '接回時要原樣送回快照')
    assert.equal(fake.paths.has('cam1'), true)
    assert.ok(!JSON.stringify(resumed.structured).includes('secret'))

    const twice = await call(context, 'mediamtx_resume_path', { name: 'cam1' })
    assert.equal(twice.structured.resumed, false)
    assert.match(String(twice.structured.summary), /already configured/)
  } finally {
    context.close()
  }
})

test('stop/resume: 未設定或沒有快照時給出可行動的錯誤', async () => {
  const fake = fakePathApi({})
  const context = harness({}, fake.fetcher)
  try {
    const stopMissing = await rejection(call(context, 'mediamtx_stop_path', { name: 'nope' }))
    assert.ok(stopMissing instanceof ToolboxError)
    assert.equal(stopMissing.code, 'not-found')
    assert.equal(stopMissing.field, 'name')
    assert.ok(!fake.calls.some((entry) => entry.method === 'DELETE'), '找不到快照時不能刪任何東西')

    const resumeMissing = await rejection(call(context, 'mediamtx_resume_path', { name: 'nope' }))
    assert.ok(resumeMissing instanceof ToolboxError)
    assert.equal(resumeMissing.code, 'not-found')
    assert.match(resumeMissing.toClientMessage(), /restart MediaMTX/)
  } finally {
    context.close()
  }
})

test('stop: API 刪除失敗時丟掉剛存下的快照，恢復不會誤接', async () => {
  const raw = { name: 'cam1', source: 'rtsp://admin:secret@10.0.0.8:554/stream1', record: false }
  const fake = fakePathApi({ cam1: raw })
  let deletes = 0
  const flaky: MediamtxFetcher = async (url, init) => {
    if (init.method === 'DELETE') {
      deletes += 1
      return jsonResponse({ error: 'internal error' }, 500)
    }
    return fake.fetcher(url, init)
  }
  const context = harness({}, flaky)
  try {
    const error = await rejection(call(context, 'mediamtx_stop_path', { name: 'cam1' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
    assert.equal(deletes, 1)
    const resumed = await call(context, 'mediamtx_resume_path', { name: 'cam1' })
    assert.equal(resumed.structured.resumed, false, '刪除失敗後不該留下可接回的假快照')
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

test('真實 HTTP: 停止送 DELETE、恢復送帶 JSON 的 POST', async () => {
  const log: string[] = []
  let posted: string | null = null
  const source = 'rtsp://u:p@10.0.0.8/s1'
  const { server, address } = await startApi((request, response) => {
    log.push(`${request.method} ${request.url}`)
    if (request.method === 'GET' && request.url === '/v3/config/paths/get/cam1') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ name: 'cam1', source, record: false }))
    } else if (request.method === 'DELETE' && request.url === '/v3/config/paths/delete/cam1') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"status":"ok"}')
    } else if (request.method === 'POST' && request.url === '/v3/config/paths/add/cam1') {
      let body = ''
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      request.on('end', () => {
        posted = body
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"status":"ok"}')
      })
    } else {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{"error":"not found"}')
    }
  })
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs })
  try {
    const stopped = await callCommand(registry, 'mediamtx_stop_path', { name: 'cam1', apiAddress: address })
    assert.equal(stopped.structured.stopped, true)
    const resumed = await callCommand(registry, 'mediamtx_resume_path', { name: 'cam1', apiAddress: address })
    assert.equal(resumed.structured.resumed, true)
    assert.equal(posted, JSON.stringify({ name: 'cam1', source, record: false }), 'POST 內容要是停止時的原始快照')
    assert.deepEqual(log, [
      'GET /v3/config/paths/get/cam1',
      'DELETE /v3/config/paths/delete/cam1',
      'POST /v3/config/paths/add/cam1',
    ])
  } finally {
    modules.modbus.service.close()
    jobs.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

const SEG_A = '2026-12-13_10-00-00-000000_+0800.mp4'
const SEG_B = '2026-12-13_10-00-30-000000_+0800.mp4'
const SEG_C = '2026-12-13_11-00-00-000000_+0800.mp4'

test('錄影掃描: 只認 MediaMTX 檔名、用下一片推算長度、新片排最前', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mtx-rec-'))
  try {
    mkdirSync(path.join(root, 'cam1'))
    mkdirSync(path.join(root, 'cam2'))
    mkdirSync(path.join(root, 'not a path'))
    writeFileSync(path.join(root, 'cam1', SEG_A), 'a'.repeat(10))
    writeFileSync(path.join(root, 'cam1', SEG_B), 'b'.repeat(20))
    writeFileSync(path.join(root, 'cam1', 'manual-cut.mp4'), 'x')
    writeFileSync(path.join(root, 'cam2', SEG_C), 'z'.repeat(5))
    writeFileSync(path.join(root, 'not a path', SEG_C), 'ignored')

    const scan = scanRecordings(root)
    assert.equal(scan.exists, true)
    assert.deepEqual(
      scan.items.map((item) => `${item.pathName}/${item.fileName}`),
      [`cam2/${SEG_C}`, `cam1/${SEG_B}`, `cam1/${SEG_A}`],
    )
    assert.equal(scan.bytesTotal, 35)
    assert.equal(scan.items[2]?.durationSec, 30, '相鄰片段之間推算出 30 秒')
    assert.equal(scan.items[1]?.durationSec, null, '同路徑最後一片不推算')
    assert.equal(scan.items[0]?.durationSec, null, '不同路徑不算相鄰')
    assert.ok(scan.items[2]?.urlPath.startsWith('/media/recordings/cam1/'))

    assert.equal(scanRecordings(root, { pathName: 'cam1' }).items.length, 2)
    assert.equal(scanRecordings(root, { limit: 1 }).items.length, 1)
    assert.equal(scanRecordings(path.join(root, 'missing')).exists, false)
    assert.throws(
      () => scanRecordings(root, { pathName: '../cam1' }),
      (error: unknown) => (error as ToolboxError).code === 'invalid-parameter',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('錄影檔案解析: 目錄穿越、非範本檔名與不存在一律回 null', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mtx-rec-'))
  try {
    mkdirSync(path.join(root, 'cam1'))
    writeFileSync(path.join(root, 'cam1', SEG_A), 'data')
    writeFileSync(path.join(root, 'secret.txt'), 'nope')
    assert.equal(resolveRecordingFile(root, 'cam1', SEG_A), path.join(root, 'cam1', SEG_A))
    assert.equal(resolveRecordingFile(root, 'cam1', 'manual-cut.mp4'), null)
    assert.equal(resolveRecordingFile(root, '../', 'secret.txt'), null)
    assert.equal(resolveRecordingFile(root, 'cam1', '..%2F..%2Fsecret.txt'), null)
    assert.equal(resolveRecordingFile(root, 'cam1', '2026-12-13_10-00-00-000000_+0800.mkv'), null)
    assert.equal(resolveRecordingFile(root, 'cam1', 'nope.mp4'), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('list_recording_files: 輸出檔名、時間與可播放 URL', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mtx-rec-'))
  mkdirSync(path.join(root, 'cam1'))
  writeFileSync(path.join(root, 'cam1', SEG_A), 'a'.repeat(10))
  try {
    const context = harness({}, undefined, { recordingsDir: root })
    try {
      const result = await call(context, 'mediamtx_list_recording_files', {})
      assert.equal(result.structured.exists, true)
      assert.equal(result.structured.itemCount, 1)
      const items = result.structured.items as Array<Record<string, unknown>>
      assert.equal(items[0]?.fileName, SEG_A)
      assert.equal(items[0]?.urlPath, `/media/recordings/cam1/${encodeURIComponent(SEG_A)}`)
      assert.match(result.text, /1 segment\(s\) across 1 path/)
      const empty = await call(context, 'mediamtx_list_recording_files', { pathName: 'cam-missing' })
      assert.equal(empty.structured.itemCount, 0)
    } finally {
      context.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('媒體端點: 完整 200、Range 206/416、HEAD 與目錄外 404', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mtx-media-'))
  mkdirSync(path.join(root, 'cam1'))
  const payload = Buffer.from('0123456789abcdef')
  writeFileSync(path.join(root, 'cam1', SEG_A), payload)
  writeFileSync(path.join(root, 'secret.txt'), 'nope')
  const handler = createMediaHandler({ recordingsDir: root, log: () => {} })
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    void handler(request, response, url.pathname).then((handled) => {
      if (!handled) {
        response.writeHead(404, { 'content-type': 'text/plain' })
        response.end('no route')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const fileUrl = `http://127.0.0.1:${port}/media/recordings/cam1/${encodeURIComponent(SEG_A)}`
  try {
    const full = await fetch(fileUrl)
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('accept-ranges'), 'bytes')
    assert.equal(full.headers.get('content-type'), 'video/mp4')
    assert.equal(Buffer.from(await full.arrayBuffer()).toString(), payload.toString())

    const partial = await fetch(fileUrl, { headers: { range: 'bytes=4-7' } })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), `bytes 4-7/${payload.length}`)
    assert.equal(Buffer.from(await partial.arrayBuffer()).toString(), '4567')

    const suffix = await fetch(fileUrl, { headers: { range: 'bytes=-4' } })
    assert.equal(suffix.status, 206)
    assert.equal(Buffer.from(await suffix.arrayBuffer()).toString(), 'cdef')

    const openEnd = await fetch(fileUrl, { headers: { range: `bytes=${payload.length - 1}-` } })
    assert.equal(openEnd.status, 206)
    assert.equal(Buffer.from(await openEnd.arrayBuffer()).toString(), 'f')

    const unsatisfiable = await fetch(fileUrl, { headers: { range: 'bytes=99-120' } })
    assert.equal(unsatisfiable.status, 416)
    assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${payload.length}`)

    const head = await fetch(fileUrl, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(payload.length))

    const outside = await fetch(
      `http://127.0.0.1:${port}/media/recordings/cam1/${encodeURIComponent('../secret.txt')}`,
    )
    assert.equal(outside.status, 404)
    const shallow = await fetch(`http://127.0.0.1:${port}/media/recordings/secret.txt`)
    assert.equal(shallow.status, 404)
    const posted = await fetch(fileUrl, { method: 'POST', body: 'x' })
    assert.equal(posted.status, 405)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})

void run()
