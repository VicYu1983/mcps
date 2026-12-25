import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { assert, run, test } from './helpers.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { createYqModule } from '../src/modules/yq/index.js'
import { JobManager } from '../src/runtime/jobs.js'
import { ToolboxError } from '../src/core/errors.js'
import type { ToolRunner, ToolRunOptions } from '../src/core/tool-cli.js'

function harness(stdout: string) {
  const calls: { args: string[]; options: ToolRunOptions }[] = []
  const runner: ToolRunner = async (_cmd, args, options) => {
    calls.push({ args, options })
    return { code: 0, stdout, stderr: '', durationMs: 1 }
  }
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const registry = new CommandRegistry()
  const modules = loadModules(registry, { jobs }, { yq: { cliPath: 'yq-test', runner } })
  return { calls, registry, call: (name: string, input: unknown) => callCommand(registry, name, input),
    close: () => { modules.modbus.service.close(); jobs.dispose() } }
}

test('yq version and shared registry', async () => {
  const h = harness('yq (https://github.com/mikefarah/yq/) version v4.55.1\n')
  try {
    for (const surface of ['mcp', 'web'] as const) {
      const names = h.registry.listFor(surface).map(c => c.name)
      assert.ok(names.includes('yq_version'))
      assert.ok(names.includes('yq_read'))
    }
    assert.equal((await h.call('yq_version', {})).structured.version, '4.55.1')
  } finally { h.close() }
})

test('yq fixed filter, bounded execution and rejects injected paths', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toolbox-yq-'))
  const file = path.join(dir, '-sample.yaml')
  await writeFile(file, 'devices: [{name: demo}]\n', 'utf8')
  const h = harness('["demo"]')
  try {
    const input = { path: file, format: 'yaml', pathSegments: ['devices', 0, 'name'] }
    const result = (await h.call('yq_read', input)).structured
    assert.deepEqual(result.documents, ['demo'])
    assert.equal(result.count, 1)
    const args = h.calls[0]!.args
    assert.ok(args.includes('--security-disable-env-ops'))
    assert.ok(args.includes('--security-disable-file-ops'))
    assert.ok(args.includes('[.["devices"][0]["name"]]'))
    assert.ok(!args.includes('-i'))
    assert.equal(h.calls[0]!.options.maxOutputBytes, 256 * 1024)
    await assert.rejects(h.call('yq_read', { ...input, pathSegments: ['x"] | load("secret")'] }))
    await assert.rejects(h.call('yq_read', { ...input, expression: 'system("whoami")' }))
    await assert.rejects(h.call('yq_read', { ...input, path: dir }))
    await writeFile(file, 'x'.repeat(256*1024+1), 'utf8')
    await assert.rejects(h.call('yq_read', input))
    assert.equal(h.calls.length, 1)
  } finally { h.close(); await rm(dir, { recursive: true, force: true }) }
})

test('yq malformed CLI output rejected', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toolbox-yq-'))
  const file = path.join(dir, 'sample.json')
  await writeFile(file, '{}')
  const h = harness('not-json')
  try {
    await assert.rejects(h.call('yq_read', { path: file, format: 'json' }),
      (err: unknown) => err instanceof ToolboxError && err.code === 'protocol-error')
  } finally { h.close(); await rm(dir, { recursive: true, force: true }) }
})

test('yq actual CLI via MCP stdio, YAML multidoc, JSON and read-only', async () => {
  let cliPath: string
  try { cliPath = createYqModule().cli.resolve() } catch (err) {
    if (!(err instanceof ToolboxError) || err.code !== 'not-found' || process.env.YQ_BIN) throw err
    process.stdout.write('       skip yq smoke test: CLI missing\n')
    return
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'toolbox-yq-'))
  const yaml = path.join(dir, 'site config.yaml')
  const json = path.join(dir, 'site.json')
  const source = 'devices:\n  - name: 測試\n    station: "01"\n---\ndevices:\n  - name: 二號\n    station: "02"\n'
  const client = new Client({ name: 'yq-stdio-test', version: '0.0.0' })
  try {
    await writeFile(yaml, source, 'utf8')
    await writeFile(json, '{"name":"測試","value":0}', 'utf8')
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/index.ts'], cwd: process.cwd(), env: { YQ_BIN: cliPath }, stderr: 'pipe',
    }))
    const { tools } = await client.listTools()
    assert.ok(tools.some(t => t.name === 'yq_read'))
    const v = await client.callTool({ name: 'yq_version', arguments: {} })
    assert.ok(!v.isError, JSON.stringify(v))
    const result = await client.callTool({ name: 'yq_read', arguments: {
      path: yaml, format: 'yaml', pathSegments: ['devices',0,'station'],
    } })
    assert.ok(!result.isError, JSON.stringify(result))
    assert.deepEqual((result.structuredContent as { documents: unknown[] }).documents, ['01','02'])
    const all = await client.callTool({ name: 'yq_read', arguments: { path: json, format: 'json' } })
    assert.ok(!all.isError, JSON.stringify(all))
    assert.deepEqual((all.structuredContent as { documents: unknown[] }).documents, [{ name: '測試', value: 0 }])
    assert.equal(await readFile(yaml, 'utf8'), source)
  } finally { await client.close().catch(() => {}); await rm(dir, { recursive: true, force: true }) }
})

void run()
