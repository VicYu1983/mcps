/** Node-RED 模組：註冊、CLI 自檢、Admin API 唯讀查詢、confirm 閘門、備份與 rev、遮罩與驗證。 */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, run, test } from './helpers.js'
import { ToolboxError, toToolboxError } from '../src/core/errors.js'
import type { RunToolResult } from '../src/core/cli.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import type { ToolRunner } from '../src/core/tool-cli.js'
import type { NodeRedValidator } from '../src/modules/node-red/index.js'
import { maskSecrets, summarizeFlows } from '../src/modules/node-red/index.js'
import { JobManager } from '../src/runtime/jobs.js'

type Reply = Partial<RunToolResult> | ((args: string[]) => Partial<RunToolResult>)
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

interface HarnessOptions {
  reply?: Reply
  fetcher?: Fetcher
  validator?: NodeRedValidator
  token?: string
  backupDir?: string
  now?: () => Date
}

interface FetchCall {
  url: string
  method: string
  headers: Headers
  body: string | undefined
}

function harness(options: HarnessOptions = {}) {
  const calls: Array<{ command: string; args: string[]; timeoutMs: number }> = []
  const runner: ToolRunner = async (command, args, runOptions) => {
    calls.push({ command, args, timeoutMs: runOptions.timeoutMs })
    const extra = typeof options.reply === 'function' ? options.reply(args) : (options.reply ?? {})
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const fetchCalls: FetchCall[] = []
  const fetcher: Fetcher = async (url, init) => {
    fetchCalls.push({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    })
    if (options.fetcher) return options.fetcher(url, init)
    return new Response('{}', { status: 200 })
  }
  const validated: Array<{ command: string; flows: unknown[]; timeoutSec: number }> = []
  const validator: NodeRedValidator = async (command, flows, timeoutSec) => {
    validated.push({ command, flows, timeoutSec })
    if (options.validator) return options.validator(command, flows, timeoutSec)
    return { loadedFlows: flows, warnings: [], durationMs: 7 }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(
    registry,
    { jobs },
    {
      nodeRed: {
        cliPath: 'fake-node-red',
        runner,
        fetcher,
        validator,
        token: options.token ?? 'test-token',
        ...(options.backupDir ? { backupDir: options.backupDir } : {}),
        now: options.now ?? (() => new Date(2026, 11, 23, 10, 11, 12)),
      },
    },
  )
  return {
    registry,
    modules,
    calls,
    fetchCalls,
    validated,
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

async function toolboxRejection(promise: Promise<unknown>): Promise<ToolboxError> {
  return toToolboxError(await rejection(promise))
}

const NODE_RED_TOOLS = [
  'node_red_version',
  'node_red_help',
  'node_red_admin_help',
  'node_red_diagnostics',
  'node_red_flows_summary',
  'node_red_list_nodes',
  'node_red_validate_flows',
  'node_red_get_flows',
  'node_red_deploy_flows',
  'node_red_add_flow',
  'node_red_delete_flow',
  'node_red_trigger_inject',
]

test('註冊：十二個 node_red_ 工具同時掛 MCP 與 Web，控制類標記 destructive', () => {
  const context = harness()
  try {
    for (const name of NODE_RED_TOOLS) {
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
    }
    const byName = new Map(context.registry.list().map((command) => [command.name, command]))
    for (const name of ['node_red_version', 'node_red_admin_help', 'node_red_get_flows', 'node_red_validate_flows']) {
      assert.equal(byName.get(name)?.annotations.readOnlyHint, true)
    }
    for (const name of ['node_red_deploy_flows', 'node_red_delete_flow', 'node_red_trigger_inject']) {
      assert.equal(byName.get(name)?.annotations.readOnlyHint, false)
      assert.equal(byName.get(name)?.annotations.destructiveHint, true)
    }
    assert.equal(byName.get('node_red_add_flow')?.annotations.readOnlyHint, false)
  } finally {
    context.close()
  }
})

test('maskSecrets：遞迴遮罩 password/secret/token/credential/api key，falsy 不遮', () => {
  const masked = maskSecrets({
    password: 'pw',
    secret: '',
    token: 0,
    nested: { passwd: 'x', apiKey: 'k1', api_key: 'k2', privateKey: 'pk', keep: 'v' },
    credentials: { user: 'a', pass: 'b' },
    list: [{ token: 't' }],
  })
  assert.deepEqual(masked, {
    password: '***MASKED***',
    secret: '',
    token: 0,
    nested: {
      passwd: '***MASKED***',
      apiKey: '***MASKED***',
      api_key: '***MASKED***',
      privateKey: '***MASKED***',
      keep: 'v',
    },
    credentials: '***MASKED***',
    list: [{ token: '***MASKED***' }],
  })
})

test('summarizeFlows：統計節點數、tab 名稱與型別計數', () => {
  const summary = summarizeFlows([
    { id: 't1', type: 'tab', label: 'Home' },
    { id: 'n1', type: 'inject' },
    { id: 'n2', type: 'inject' },
    { id: 'n3', type: 'debug' },
    { type: 'tab' },
    'not-an-object',
  ])
  assert.equal(summary.totalNodes, 6)
  assert.deepEqual(summary.tabs, ['Home', '?'])
  assert.equal(summary.nodeTypes.inject, 2)
  assert.equal(summary.nodeTypes.tab, 2)
  assert.equal(summary.nodeTypes.debug, 1)
  assert.deepEqual(Object.keys(summary.nodeTypes).sort(), ['debug', 'inject', 'tab'])
})

test('node_red_version／help／admin_help：執行 CLI 自檢，不連線', async () => {
  const context = harness({
    reply: (args) => ({
      stdout: args[0] === '--version' ? 'Node-RED v5.0.12\n' : args[0] === 'admin' ? 'admin help' : 'main help',
    }),
  })
  try {
    const version = await call(context, 'node_red_version', {})
    assert.equal(version.structured.version, 'Node-RED v5.0.12')
    assert.equal(version.structured.summary, 'Node-RED v5.0.12')
    await call(context, 'node_red_help', {})
    await call(context, 'node_red_admin_help', {})
    assert.deepEqual(context.calls[0]!.args, ['--version'])
    assert.deepEqual(context.calls[1]!.args, ['--help'])
    assert.deepEqual(context.calls[2]!.args, ['admin', '--help'])
    assert.equal(context.calls[0]!.timeoutMs, 15_000)
    assert.equal(context.fetchCalls.length, 0)
  } finally {
    context.close()
  }
})

test('Node-RED CLI：非 0 退出轉成 protocol-error', async () => {
  const context = harness({ reply: { code: 1, stderr: 'boom failed' } })
  try {
    const error = await toolboxRejection(call(context, 'node_red_help', {}))
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /boom failed/)
  } finally {
    context.close()
  }
})

test('baseUrl：只接受 loopback／私有 IP，重建 scheme/host/port 並丟掉帳密與路徑', async () => {
  const context = harness({
    fetcher: async () =>
      new Response(
        JSON.stringify({
          runtime: { version: '5.0.12', flows: { safe: false, started: true }, modules: { 'node-red': '5.0.12' } },
          nodejs: { version: 'v26.15.1', platform: 'win32' },
        }),
        { status: 200 },
      ),
  })
  try {
    const { structured } = await call(context, 'node_red_diagnostics', {
      baseUrl: 'http://user:pass@192.168.1.5:1880/some/path?x=1#frag',
    })
    assert.equal(context.fetchCalls[0]!.url, 'http://192.168.1.5:1880/diagnostics')
    assert.equal(context.fetchCalls[0]!.headers.get('authorization'), 'Bearer test-token')
    assert.equal(structured.nodeRedVersion, '5.0.12')
    assert.equal(structured.nodejsVersion, 'v26.15.1')
    assert.equal(structured.platform, 'win32')

    await call(context, 'node_red_diagnostics', { baseUrl: 'http://[::1]:1880' })
    assert.equal(context.fetchCalls[1]!.url, 'http://[::1]:1880/diagnostics')

    for (const baseUrl of [
      'http://8.8.8.8:1880',
      'http://localhost:1880',
      'ftp://127.0.0.1:1880',
      'http://example.com',
      'not a url',
    ]) {
      const error = await toolboxRejection(call(context, 'node_red_diagnostics', { baseUrl }))
      assert.equal(error.code, 'invalid-parameter', baseUrl)
      assert.equal(error.field, 'baseUrl')
    }
    assert.equal(context.fetchCalls.length, 2)

    const timeoutError = await toolboxRejection(call(context, 'node_red_diagnostics', { timeoutSec: 2 }))
    assert.equal(timeoutError.code, 'invalid-parameter')
  } finally {
    context.close()
  }
})

test('node_red_diagnostics：沒有 token 時不送 Authorization 標頭', async () => {
  const context = harness({
    token: '',
    fetcher: async () =>
      new Response(JSON.stringify({ runtime: { version: '5.0.12' }, nodejs: { version: 'v26', platform: 'win32' } }), {
        status: 200,
      }),
  })
  try {
    const { structured } = await call(context, 'node_red_diagnostics', {})
    assert.equal(context.fetchCalls[0]!.url, 'http://127.0.0.1:1880/diagnostics')
    assert.equal(context.fetchCalls[0]!.headers.get('authorization'), null)
    assert.equal(structured.nodeRedVersion, '5.0.12')
  } finally {
    context.close()
  }
})

test('node_red_flows_summary：只回摘要，不帶節點屬性', async () => {
  const context = harness({
    fetcher: async () =>
      new Response(
        JSON.stringify([
          { id: 't1', type: 'tab', label: 'Home', password: 'secret' },
          { id: 'n1', type: 'inject', password: 'secret2' },
          { id: 'n2', type: 'inject' },
          { id: 'n3', type: 'debug' },
        ]),
        { status: 200 },
      ),
  })
  try {
    const { structured, text } = await call(context, 'node_red_flows_summary', {})
    assert.equal(structured.totalNodes, 4)
    assert.deepEqual(structured.tabs, ['Home'])
    assert.equal((structured.nodeTypes as Record<string, number>).inject, 2)
    assert.ok(!text.includes('secret'))
    assert.ok(!JSON.stringify(structured).includes('secret'))
  } finally {
    context.close()
  }
})

test('node_red_list_nodes：依 module 彙整 node set、啟用數與型別', async () => {
  const context = harness({
    fetcher: async () =>
      new Response(
        JSON.stringify([
          { module: 'node-red', version: '5.0.12', enabled: true, types: ['inject', 'debug'] },
          { module: 'node-red', enabled: false, types: ['http in'] },
          { module: 'node-red-contrib-x', version: '1.0.0', enabled: true, types: ['x'] },
          { enabled: true },
        ]),
        { status: 200 },
      ),
  })
  try {
    const { structured } = await call(context, 'node_red_list_nodes', {})
    const modules = structured.modules as Record<
      string,
      { version: string | null; nodeSets: number; enabled: number; types: string[] }
    >
    assert.equal(structured.totalNodeSets, 4)
    assert.deepEqual(modules['node-red'], {
      version: '5.0.12',
      nodeSets: 2,
      enabled: 1,
      types: ['inject', 'debug', 'http in'],
    })
    assert.equal(modules['?']?.version, null)
    assert.equal(modules['?']?.nodeSets, 1)
  } finally {
    context.close()
  }
})

test('node_red_get_flows：GET /flows v2、遮罩密碼，超過 200000 字元只回摘要', async () => {
  const flows = [
    { id: 't1', type: 'tab', label: 'Home' },
    { id: 'n1', type: 'mqtt in', topic: 'site/#', password: 'top-secret', credentials: { user: 'u', pass: 'p' } },
  ]
  const context = harness({
    fetcher: async () => new Response(JSON.stringify({ flows, rev: 'rev-1' }), { status: 200 }),
  })
  try {
    const { structured, text } = await call(context, 'node_red_get_flows', {})
    assert.equal(structured.rev, 'rev-1')
    assert.equal(structured.truncated, false)
    assert.equal((structured.flowsSummary as { totalNodes: number }).totalNodes, 2)
    assert.ok(!text.includes('top-secret'))
    assert.ok(!JSON.stringify(structured).includes('top-secret'))
    assert.equal(context.fetchCalls[0]!.headers.get('node-red-api-version'), 'v2')
    assert.equal(context.fetchCalls[0]!.url, 'http://127.0.0.1:1880/flows')
  } finally {
    context.close()
  }

  const bigFlows = [{ id: 't1', type: 'tab', label: 'Big' }, { id: 'n1', type: 'inject', payload: 'x'.repeat(210_000) }]
  const big = harness({
    fetcher: async () => new Response(JSON.stringify({ flows: bigFlows, rev: 'rev-big' }), { status: 200 }),
  })
  try {
    const { structured } = await call(big, 'node_red_get_flows', {})
    assert.equal(structured.truncated, true)
    assert.equal(structured.flows, null)
    assert.equal(structured.rev, 'rev-big')
    assert.ok(Number(structured.totalChars) > 200_000)
  } finally {
    big.close()
  }
})

test('非 Node-RED 的 HTML 服務或缺少 flows 陣列時回 protocol-error，不假裝成功', async () => {
  const html = '<!doctype html><html><head><title>FUXA</title></head></html>'
  const notNodeRed = harness({
    fetcher: async () =>
      new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=UTF-8' } }),
  })
  const missingFlows = harness({
    fetcher: async () => new Response(JSON.stringify({ rev: 'r1' }), { status: 200 }),
  })
  try {
    for (const [context, name] of [
      [notNodeRed, 'node_red_diagnostics'],
      [notNodeRed, 'node_red_flows_summary'],
      [notNodeRed, 'node_red_list_nodes'],
      [notNodeRed, 'node_red_get_flows'],
    ] as const) {
      const error = await toolboxRejection(call(context, name, { baseUrl: 'http://127.0.0.1:1881' }))
      assert.equal(error.code, 'protocol-error', name)
      assert.match(error.message, /不是 JSON/, name)
      assert.match(String(error.details?.contentType), /text\/html/, name)
      assert.match(String(error.details?.body), /FUXA/, name)
    }
    const flowsError = await toolboxRejection(call(missingFlows, 'node_red_get_flows', {}))
    assert.equal(flowsError.code, 'protocol-error')
    assert.match(flowsError.message, /unexpected payload/)
  } finally {
    notNodeRed.close()
    missingFlows.close()
  }
})

test('node_red_get_flows：非 200 與連線失敗轉成明確錯誤', async () => {
  const notOk = harness({ fetcher: async () => new Response('{"error":"unauthorized"}', { status: 401 }) })
  const down = harness({
    fetcher: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  try {
    const httpError = await toolboxRejection(call(notOk, 'node_red_get_flows', {}))
    assert.equal(httpError.code, 'protocol-error')
    assert.match(httpError.message, /HTTP 401/)

    const netError = await toolboxRejection(call(down, 'node_red_get_flows', {}))
    assert.equal(netError.code, 'connect-failed')
    assert.match(netError.message, /ECONNREFUSED/)
  } finally {
    notOk.close()
    down.close()
  }
})

test('node_red_validate_flows：暫時 safe-mode 驗證、重複 id 與缺失 wires 警告', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'node-red-test-backup-'))
  try {
    const context = harness({ backupDir: temp })
    try {
      const goodFlows = [{ id: 't1', type: 'tab', label: 'Home', wires: [] }]
      const good = await call(context, 'node_red_validate_flows', { flows: goodFlows, timeoutSec: 25 })
      assert.equal(context.validated[0]!.timeoutSec, 25)
      assert.equal(context.validated[0]!.command, 'fake-node-red')
      assert.deepEqual(context.validated[0]!.flows, goodFlows)
      assert.equal(good.structured.loaded, true)
      assert.equal(good.structured.valid, true)
      assert.deepEqual(good.structured.warnings, [])
      assert.equal((good.structured.loadedSummary as { totalNodes: number }).totalNodes, 1)

      const badFlows = [
        { id: 't1', type: 'tab', label: 'Home' },
        { id: 't1', type: 'inject', wires: [['missing-node']] },
      ]
      const bad = await call(context, 'node_red_validate_flows', { flows: badFlows })
      assert.equal(bad.structured.valid, false)
      const warnings = bad.structured.warnings as string[]
      assert.ok(warnings.some((warning) => warning.includes('id 重複')))
      assert.ok(warnings.some((warning) => warning.includes('missing-node')))

      const empty = await toolboxRejection(call(context, 'node_red_validate_flows', { flows: [] }))
      assert.equal(empty.code, 'invalid-parameter')

      const missingId = await toolboxRejection(
        call(context, 'node_red_validate_flows', { flows: [{ type: 'inject' }] }),
      )
      assert.equal(missingId.code, 'invalid-parameter')
      assert.equal(context.validated.length, 2)
    } finally {
      context.close()
    }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('node_red_deploy_flows：未帶 confirm 只預覽；confirm=true 才備份、帶 rev 與部署標頭', async () => {
  const backupDir = await mkdtemp(path.join(os.tmpdir(), 'node-red-test-backup-'))
  const currentFlows = [
    { id: 't1', type: 'tab', label: 'Home', wires: [] },
    { id: 'n1', type: 'inject', z: 't1' },
  ]
  const newFlows = [
    { id: 't1', type: 'tab', label: 'Home', wires: [] },
    { id: 'n1', type: 'inject', z: 't1' },
    { id: 'n2', type: 'debug', z: 't1' },
  ]
  const context = harness({
    backupDir,
    now: () => new Date(2026, 11, 23, 10, 11, 12),
    fetcher: async (url, init) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/flows')) {
        return new Response(JSON.stringify({ flows: currentFlows, rev: 'rev-1' }), { status: 200 })
      }
      if (method === 'POST' && url.endsWith('/flows')) {
        return new Response(JSON.stringify({ rev: 'rev-2' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    },
  })
  try {
    const preview = await call(context, 'node_red_deploy_flows', {
      flows: newFlows,
      deploymentType: 'nodes',
    })
    assert.equal(preview.structured.deployed, false)
    assert.equal(preview.structured.currentRev, 'rev-1')
    assert.equal((preview.structured.current as { totalNodes: number }).totalNodes, 2)
    assert.equal((preview.structured.new as { totalNodes: number }).totalNodes, 3)
    assert.equal(context.fetchCalls.length, 1, '預覽不可 POST')
    assert.equal(existsSync(path.join(backupDir, 'flows-backup-20261223-101112.json')), false)

    const deployed = await call(context, 'node_red_deploy_flows', {
      flows: newFlows,
      deploymentType: 'nodes',
      confirm: true,
    })
    assert.equal(deployed.structured.deployed, true)
    assert.equal(deployed.structured.deploymentType, 'nodes')
    assert.equal(deployed.structured.currentRev, 'rev-1')
    assert.equal(deployed.structured.previousRev, 'rev-1')
    assert.equal(deployed.structured.newRev, 'rev-2')
    const backupPath = String(deployed.structured.backupPath)
    assert.equal(backupPath, path.join(backupDir, 'flows-backup-20261223-101112.json'))
    assert.deepEqual(JSON.parse(await readFile(backupPath, 'utf8')), currentFlows)

    const post = context.fetchCalls.find((entry) => entry.method === 'POST')
    assert.ok(post)
    assert.equal(post.headers.get('node-red-api-version'), 'v2')
    assert.equal(post.headers.get('node-red-deployment-type'), 'nodes')
    assert.equal(post.headers.get('authorization'), 'Bearer test-token')
    const body = JSON.parse(post.body ?? '{}') as { flows: unknown[]; rev?: string }
    assert.deepEqual(body.flows, newFlows)
    assert.equal(body.rev, 'rev-1')
  } finally {
    context.close()
    await rm(backupDir, { recursive: true, force: true })
  }
})

test('node_red_add_flow：預覽不呼叫 API；confirm=true 才 POST /flow 並遮罩回應', async () => {
  const context = harness({
    fetcher: async () =>
      new Response(JSON.stringify({ id: 'tab1', password: 'reply-secret' }), { status: 200 }),
  })
  try {
    const flow = { label: 'New tab', nodes: [{ id: 'n1', type: 'inject' }] }
    const preview = await call(context, 'node_red_add_flow', { flow })
    assert.equal(preview.structured.added, false)
    assert.equal(preview.structured.label, 'New tab')
    assert.equal(preview.structured.nodes, 1)
    assert.equal(context.fetchCalls.length, 0)

    const added = await call(context, 'node_red_add_flow', { flow, confirm: true })
    assert.equal(added.structured.added, true)
    const post = context.fetchCalls[0]!
    assert.equal(post.method, 'POST')
    assert.equal(post.url, 'http://127.0.0.1:1880/flow')
    assert.deepEqual(JSON.parse(post.body ?? '{}'), flow)
    assert.ok(!JSON.stringify(added.structured).includes('reply-secret'))
    assert.equal((added.structured.response as { password: string }).password, '***MASKED***')

    const bad = await toolboxRejection(
      call(context, 'node_red_add_flow', { flow: { label: 'no nodes' }, confirm: true }),
    )
    assert.equal(bad.code, 'invalid-parameter')
    assert.equal(bad.field, 'flow')
  } finally {
    context.close()
  }
})

test('node_red_delete_flow：先查 tab、預覽不刪，confirm=true 才 DELETE', async () => {
  const flows = [
    { id: 'tab1', type: 'tab', label: 'Main' },
    { id: 'n1', type: 'inject', z: 'tab1' },
    { id: 'n2', type: 'debug', z: 'tab1' },
    { id: 'n3', type: 'inject', z: 'other' },
  ]
  const context = harness({
    fetcher: async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ flows, rev: 'r1' }), { status: 200 })
      }
      return new Response(null, { status: 204 })
    },
  })
  try {
    const preview = await call(context, 'node_red_delete_flow', { flowId: 'tab1' })
    assert.equal(preview.structured.deleted, false)
    assert.equal(preview.structured.label, 'Main')
    assert.equal(preview.structured.nodesInTab, 2)
    assert.equal(context.fetchCalls.filter((entry) => entry.method === 'DELETE').length, 0)

    const deleted = await call(context, 'node_red_delete_flow', { flowId: 'tab1', confirm: true })
    assert.equal(deleted.structured.deleted, true)
    assert.equal(deleted.structured.flowId, 'tab1')
    const del = context.fetchCalls.find((entry) => entry.method === 'DELETE')
    assert.equal(del?.url, 'http://127.0.0.1:1880/flow/tab1')

    const missing = await toolboxRejection(call(context, 'node_red_delete_flow', { flowId: 'n1', confirm: true }))
    assert.equal(missing.code, 'not-found')

    const badId = await toolboxRejection(call(context, 'node_red_delete_flow', { flowId: 'tab/1' }))
    assert.equal(badId.code, 'invalid-parameter')
    assert.equal(badId.field, 'flowId')
  } finally {
    context.close()
  }
})

test('node_red_trigger_inject：預覽不觸發；只允許 type=inject 且 confirm=true', async () => {
  const flows = [
    { id: 'tab1', type: 'tab', label: 'Main' },
    { id: 'inj1', type: 'inject', name: 'Start pump', z: 'tab1' },
    { id: 'dbg1', type: 'debug', name: 'Pump status', z: 'tab1' },
  ]
  const context = harness({
    fetcher: async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ flows, rev: 'r1' }), { status: 200 })
      }
      return new Response('OK', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    },
  })
  try {
    const preview = await call(context, 'node_red_trigger_inject', { nodeId: 'inj1' })
    assert.equal(preview.structured.triggered, false)
    assert.equal(preview.structured.nodeName, 'Start pump')
    assert.equal(preview.structured.nodeType, 'inject')
    assert.equal(context.fetchCalls.filter((entry) => entry.method === 'POST').length, 0)

    const triggered = await call(context, 'node_red_trigger_inject', { nodeId: 'inj1', confirm: true })
    assert.equal(triggered.structured.triggered, true)
    assert.equal(triggered.structured.status, 200)
    const post = context.fetchCalls.find((entry) => entry.method === 'POST')
    assert.equal(post?.url, 'http://127.0.0.1:1880/inject/inj1')

    const wrongType = await toolboxRejection(
      call(context, 'node_red_trigger_inject', { nodeId: 'dbg1', confirm: true }),
    )
    assert.equal(wrongType.code, 'invalid-parameter')
    assert.match(wrongType.message, /不是 inject/)

    const missing = await toolboxRejection(
      call(context, 'node_red_trigger_inject', { nodeId: 'missing', confirm: true }),
    )
    assert.equal(missing.code, 'not-found')

    const badId = await toolboxRejection(call(context, 'node_red_trigger_inject', { nodeId: 'a b' }))
    assert.equal(badId.code, 'invalid-parameter')
  } finally {
    context.close()
  }
})

run()
