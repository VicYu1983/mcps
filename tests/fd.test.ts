/** fd 命令层：注册、参数映射、结果解析、错误映射。全部注入 runner，不碰真二进位置。 */
import path from 'node:path'
import { assert, run, test } from './helpers.js'
import { ToolboxError } from '../src/core/errors.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import { type FdRunOptions, type FdRunResult, type FdRunner } from '../src/modules/fd/index.js'
import { JobManager } from '../src/runtime/jobs.js'

interface Recorder {
  command: string
  args: string[]
  options: FdRunOptions
}

type Reply = Partial<FdRunResult> | ((args: string[]) => Partial<FdRunResult>)

function harness(reply: Reply = {}) {
  const calls: Recorder[] = []
  const runner: FdRunner = async (command, args, options) => {
    calls.push({ command, args, options })
    const extra = typeof reply === 'function' ? reply(args) : reply
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { fd: { runner } })
  return {
    registry,
    calls,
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

test('注册: fd_version 与 fd_search 同时挂 MCP 与 Web', () => {
  const context = harness()
  try {
    const mcp = context.registry.listFor('mcp').map((command) => command.name)
    const web = context.registry.listFor('web').map((command) => command.name)
    for (const name of ['fd_version', 'fd_search']) {
      assert.ok(mcp.includes(name), `${name} 应该挂在 MCP 上`)
      assert.ok(web.includes(name), `${name} 应该挂在 Web 上`)
    }
  } finally {
    context.close()
  }
})

test('fd_version: 解析版本号', async () => {
  const context = harness({ stdout: 'fd 10.5.2\n' })
  try {
    const { structured } = await call(context, 'fd_version', {})
    assert.equal(structured.version, '10.5.2')
    assert.equal(context.calls.length, 1)
    assert.deepEqual(context.calls[0]!.args, ['--version'])
    assert.ok(path.isAbsolute(context.calls[0]!.options.cwd))
  } finally {
    context.close()
  }
})

test('fd_search: 默认参数与 NUL 输出解析', async () => {
  const context = harness({ stdout: 'a.txt\0dir/b.log\0' })
  try {
    const { structured } = await call(context, 'fd_search', { path: '.' })
    assert.deepEqual(structured.entries, ['a.txt', 'dir/b.log'])
    assert.equal(structured.count, 2)
    assert.equal(structured.truncated, false)
    assert.equal(structured.mode, 'regex')
    assert.equal(structured.type, 'any')
    assert.equal(structured.extension, null)
    assert.equal(structured.maxResults, 50)

    const callRecord = context.calls[0]!
    assert.deepEqual(callRecord.args.slice(0, 5), ['--color', 'never', '--print0', '--max-results', '50'])
    assert.ok(!callRecord.args.includes('--'))
    assert.equal(callRecord.options.cwd, path.resolve('.'))
    assert.equal(callRecord.options.timeoutMs, 10_000)
  } finally {
    context.close()
  }
})

test('fd_search: 所有旗标按预期映射，pattern 前有 --', async () => {
  const context = harness({ stdout: 'x.exe\0' })
  try {
    await call(context, 'fd_search', {
      path: '.',
      pattern: '-foo',
      mode: 'glob',
      type: 'file',
      extension: '.LOG',
      caseSensitive: true,
      maxDepth: 3,
      hidden: true,
      noIgnore: true,
      absolutePaths: true,
      maxResults: 10,
      timeoutSec: 5,
    })
    const record = context.calls[0]!
    assert.deepEqual(record.args, [
      '--color',
      'never',
      '--print0',
      '--max-results',
      '10',
      '--glob',
      '--case-sensitive',
      '--type',
      'file',
      '--extension',
      'LOG',
      '--max-depth',
      '3',
      '--hidden',
      '--no-ignore',
      '--absolute-path',
      '--',
      '-foo',
    ])
    assert.equal(record.options.timeoutMs, 5_000)
  } finally {
    context.close()
  }
})

test('fd_search: 达到上限时标记 truncated', async () => {
  const context = harness({ stdout: 'a\0b\0' })
  try {
    const { structured } = await call(context, 'fd_search', { path: '.', maxResults: 2 })
    assert.equal(structured.count, 2)
    assert.equal(structured.truncated, true)
  } finally {
    context.close()
  }
})

test('fd_search: 不存在的路径在启动子进程前就被拒绝', async () => {
  const context = harness()
  try {
    const error = await rejection(call(context, 'fd_search', { path: 'C:/definitely-not-a-real-dir-xyz' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'invalid-parameter')
    assert.equal(error.field, 'path')
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

test('fd_search: 非法 extension 与含 NUL 的 pattern 被拒绝', async () => {
  const context = harness()
  try {
    const badExtension = await rejection(call(context, 'fd_search', { path: '.', extension: 'a/b' }))
    assert.ok(badExtension instanceof ToolboxError)
    assert.equal(badExtension.code, 'invalid-parameter')
    assert.equal(badExtension.field, 'extension')

    const badPattern = await rejection(call(context, 'fd_search', { path: '.', pattern: 'a\0b' }))
    assert.ok(badPattern instanceof ToolboxError)
    assert.equal(badPattern.code, 'invalid-parameter')
    assert.equal(badPattern.field, 'pattern')
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
  }
})

test('fd_search: 逾时与非零退出码映射成明确错误', async () => {
  const timeoutContext = harness({ timedOut: true, exitCode: null })
  try {
    const error = await rejection(call(timeoutContext, 'fd_search', { path: '.', timeoutSec: 2 }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'timeout')
  } finally {
    timeoutContext.close()
  }

  const failContext = harness({ exitCode: 2, stderr: 'permission denied\n' })
  try {
    const error = await rejection(call(failContext, 'fd_search', { path: '.' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'internal')
    assert.match(error.message, /permission denied/)
    assert.equal(error.message.includes('2'), false)
  } finally {
    failContext.close()
  }
})

test('fd_version: 空输出视为 protocol-error', async () => {
  const context = harness({ stdout: '   \n' })
  try {
    const error = await rejection(call(context, 'fd_version', {}))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
  } finally {
    context.close()
  }
})

void run()
