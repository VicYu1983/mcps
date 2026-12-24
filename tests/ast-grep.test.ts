import path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { mkdtemp, rm, rmdir, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import { assert, run, test } from './helpers.js'
import { ToolboxError } from '../src/core/errors.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { createAstGrepModule } from '../src/modules/ast-grep/index.js'
import { JobManager } from '../src/runtime/jobs.js'
import type { ToolRunner, ToolRunOptions } from '../src/core/tool-cli.js'

const match = (text: string, line = 2) => ({
  file: 'sample.ts', text, range: { start: { line, column: 1 }, end: { line, column: 15 } },
})

function harness(reply: { code?: number; stdout?: string; stderr?: string } = {}) {
  const calls: { args: string[]; options: ToolRunOptions }[] = []
  const runner: ToolRunner = async (_command, args, options) => {
    calls.push({ args, options })
    return { code: 0, stdout: '[]', stderr: '', durationMs: 1, ...reply }
  }
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const registry = new CommandRegistry()
  const modules = loadModules(registry, { jobs }, { astGrep: { cliPath: 'ast-grep-test', runner } })
  return {
    calls, registry,
    call: (name: string, input: unknown) => callCommand(registry, name, input),
    close: () => { modules.modbus.service.close(); jobs.dispose() },
  }
}

test('ast-grep shares MCP and Web registration, version parsed', async () => {
  const h = harness({ stdout: 'ast-grep 0.51.3\n' })
  try {
    for (const surface of ['mcp', 'web'] as const) {
      const names = h.registry.listFor(surface).map((command) => command.name)
      assert.ok(names.includes('ast_grep_version'))
      assert.ok(names.includes('ast_grep_search'))
    }
    assert.equal((await h.call('ast_grep_version', {})).structured.version, '0.51.3')
    assert.deepEqual(h.calls[0]!.args, ['--version'])
  } finally { h.close() }
})

test('ast-grep normalizes output, bounds results and uses read-only argv', async () => {
  const h = harness({ stdout: JSON.stringify([match('x'.repeat(1200)), match('second')]) })
  try {
    const { structured } = await h.call('ast_grep_search', { path: '.', language: 'typescript', pattern: '--rewrite', maxResults: 1 })
    assert.equal(structured.count, 1)
    assert.equal(structured.truncated, true)
    const matches = structured.matches as Array<{ lineNumber: number; columnNumber: number; text: string; textTruncated: boolean }>
    assert.equal(matches[0]!.lineNumber, 3)
    assert.equal(matches[0]!.columnNumber, 2)
    assert.equal(matches[0]!.text.length, 1000)
    assert.equal(matches[0]!.textTruncated, true)
    assert.deepEqual(h.calls[0]!.args, ['run', '--pattern=--rewrite', '--lang=typescript', '--custom-languages=ignore',
      '--json=compact', '--color=never', '--threads=2', '--', '.'])
    assert.equal(h.calls[0]!.options.timeoutMs, 10000)
  } finally { h.close() }
})

test('ast-grep no match is successful, bad path/extra flags rejected before spawn', async () => {
  const h = harness({ code: 1, stdout: '[]' })
  try {
    const input = { path: '.', pattern: 'notPresent($A)', language: 'typescript' }
    assert.equal((await h.call('ast_grep_search', input)).structured.count, 0)
    await assert.rejects(h.call('ast_grep_search', { ...input, rewrite: 'bad' }))
    await assert.rejects(h.call('ast_grep_search', { ...input, path: 'C:/__not_a_real_path_ast_grep_xyz' }))
    assert.equal(h.calls.length, 1)
  } finally { h.close() }
})

test('ast-grep malformed JSON and outside-root matches rejected', async () => {
  for (const stdout of ['not json', JSON.stringify([{ ...match('x'), file: '../outside.ts' }])]) {
    const h = harness({ stdout })
    try {
      await assert.rejects(h.call('ast_grep_search', { path: '.', pattern: 'x', language: 'typescript' }),
        (error: unknown) => error instanceof ToolboxError && error.code === 'protocol-error')
    } finally { h.close() }
  }
})

test('ast-grep actual CLI through MCP stdio stays read-only', async () => {
  let cliPath: string
  try { cliPath = createAstGrepModule().cli.resolve() }
  catch (error) {
    if (!(error instanceof ToolboxError) || error.code !== 'not-found' || process.env.AST_GREP_BIN) throw error
    process.stdout.write('       skip ast-grep smoke test: CLI missing\n')
    return
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'toolbox-ast-grep-'))
  const target = path.join(root, '-site sample.ts')
  const source = 'const message = "hello";\nconsole.log(message);\nconsole.log("world");\n'
  const client = new Client({ name: 'ast-grep-stdio-test', version: '0.0.0' })
  try {
    await writeFile(target, source, 'utf8')
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/index.ts'],
      cwd: process.cwd(), env: { AST_GREP_BIN: cliPath }, stderr: 'pipe',
    }))
    const { tools } = await client.listTools()
    assert.ok(tools.some((tool) => tool.name === 'ast_grep_search'))
    const version = await client.callTool({ name: 'ast_grep_version', arguments: {} })
    assert.ok(!version.isError, JSON.stringify(version))
    const found = await client.callTool({ name: 'ast_grep_search', arguments: {
      path: target, pattern: 'console.log($ARG)', language: 'typescript', maxResults: 1,
    } })
    assert.ok(!found.isError, JSON.stringify(found))
    const output = found.structuredContent as { count: number; truncated: boolean; matches: Array<{ lineNumber: number; file: string }> }
    assert.equal(output.count, 1)
    assert.equal(output.truncated, true)
    assert.equal(output.matches[0]!.lineNumber, 2)
    assert.equal(output.matches[0]!.file, '-site sample.ts')
    const none = await client.callTool({ name: 'ast_grep_search', arguments: { path: target, pattern: 'notHere($A)', language: 'typescript' } })
    assert.ok(!none.isError, JSON.stringify(none))
    assert.equal((none.structuredContent as { count: number }).count, 0)
    assert.equal(await readFile(target, 'utf8'), source)
  } finally {
    await client.close().catch(() => {})
    await rm(target, { force: true })
    await rmdir(root)
  }
})

void run()
