/** ESPHome 模組：註冊、子指令白名單、YAML 暫存檔、ANSI 清除與失敗處理。 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, run, test } from './helpers.js'
import { ToolboxError, toToolboxError } from '../src/core/errors.js'
import type { RunToolResult } from '../src/core/cli.js'
import { CommandRegistry } from '../src/core/registry.js'
import { callCommand } from '../src/mcp/adapt.js'
import { loadModules } from '../src/modules/index.js'
import type { ToolRunOptions, ToolRunner } from '../src/core/tool-cli.js'
import { JobManager } from '../src/runtime/jobs.js'

type Reply = Partial<RunToolResult> | ((args: string[], options: ToolRunOptions) => Partial<RunToolResult>)

function harness(reply: Reply = {}) {
  const calls: Array<{ command: string; args: string[]; options: ToolRunOptions }> = []
  const runner: ToolRunner = async (command, args, options) => {
    calls.push({ command, args, options })
    const extra = typeof reply === 'function' ? reply(args, options) : reply
    return { code: 0, stdout: '', stderr: '', durationMs: 1, ...extra }
  }
  const registry = new CommandRegistry()
  const jobs = new JobManager({ sweepIntervalMs: 0 })
  const modules = loadModules(registry, { jobs }, { esphome: { cliPath: 'fake-esphome', runner } })
  return {
    registry,
    calls,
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

test('註冊：四個 esphome_ 工具同時掛 MCP 與 Web', () => {
  const context = harness()
  try {
    for (const name of [
      'esphome_version',
      'esphome_help',
      'esphome_config_validate',
      'esphome_config_hash',
    ]) {
      assert.ok(context.registry.listFor('mcp').some((command) => command.name === name))
      assert.ok(context.registry.listFor('web').some((command) => command.name === name))
    }
  } finally {
    context.close()
  }
})

test('esphome_version：清除 ANSI 控制碼', async () => {
  const context = harness({ stdout: '\x1b[32mVersion: 2025.1.0\x1b[0m\n' })
  try {
    const { structured } = await call(context, 'esphome_version', {})
    assert.equal(structured.version, 'Version: 2025.1.0')
    assert.deepEqual(context.calls[0]!.args, ['version'])
  } finally {
    context.close()
  }
})

test('esphome_help：子指令只查 --help，不接受白名單外的值', async () => {
  const context = harness({ stdout: 'Usage: esphome compile [OPTIONS]\n' })
  try {
    const { structured } = await call(context, 'esphome_help', { command: 'compile' })
    assert.match(String(structured.text), /Usage: esphome compile/)
    assert.deepEqual(context.calls[0]!.args, ['compile', '--help'])
    const error = toToolboxError(await rejection(call(context, 'esphome_help', { command: 'rm -rf' })))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'invalid-parameter')
    assert.equal(context.calls.length, 1)
  } finally {
    context.close()
  }
})

test('esphome_config_validate：yamlContent 寫入暫存檔、cwd 指向暫存目錄、結束後刪除', async () => {
  let seenFile = ''
  let seenContent = ''
  let seenCwd = ''
  const context = harness((args, options) => {
    const file = args[args.length - 1]!
    seenFile = file
    seenCwd = options.cwd ?? ''
    seenContent = readFileSync(file, 'utf8')
    return { stdout: `INFO Configuration is valid!\n`, stderr: '' }
  })
  try {
    const { structured } = await call(context, 'esphome_config_validate', {
      yamlContent: 'esphome:\n  name: test\n',
      timeoutSec: 30,
    })
    assert.deepEqual(context.calls[0]!.args.slice(0, 2), ['config', '--no-defaults'])
    assert.equal(seenContent, 'esphome:\n  name: test\n')
    assert.equal(path.basename(seenFile), 'config.yaml')
    assert.equal(seenCwd, path.dirname(seenFile))
    assert.equal(context.calls[0]!.options.timeoutMs, 30_000)
    assert.equal(existsSync(seenCwd), false, '暫存目錄應已刪除')
    assert.match(String(structured.output), /Configuration is valid/)
    assert.match(String(structured.summary), /esphome config ok/)
  } finally {
    context.close()
  }
})

test('esphome_config_hash：configPath 直接使用實際檔案', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'esphome-test-'))
  const file = path.join(dir, 'device.yaml')
  writeFileSync(file, 'esphome:\n  name: demo\n', 'utf8')
  const context = harness({ stdout: 'a1b2c3d4\n' })
  try {
    const { structured } = await call(context, 'esphome_config_hash', { configPath: file })
    assert.deepEqual(context.calls[0]!.args, ['config-hash', file])
    assert.equal(structured.output, 'a1b2c3d4')
  } finally {
    context.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('esphome config：二選一驗證與檔案存在性檢查', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'esphome-test-'))
  const wrongExt = path.join(dir, 'device.txt')
  writeFileSync(wrongExt, 'x', 'utf8')
  const context = harness()
  try {
    const missing = await rejection(
      call(context, 'esphome_config_validate', { configPath: path.join(dir, 'missing.yaml') }),
    )
    assert.ok(missing instanceof ToolboxError)
    assert.equal(missing.code, 'not-found')

    const both = await rejection(
      call(context, 'esphome_config_validate', { yamlContent: 'a: 1', configPath: path.join(dir, 'x.yaml') }),
    )
    assert.ok(both instanceof ToolboxError)
    assert.equal(both.code, 'invalid-parameter')

    const neither = await rejection(call(context, 'esphome_config_validate', {}))
    assert.ok(neither instanceof ToolboxError)
    assert.equal(neither.code, 'invalid-parameter')

    const ext = await rejection(call(context, 'esphome_config_validate', { configPath: wrongExt }))
    assert.ok(ext instanceof ToolboxError)
    assert.equal(ext.code, 'invalid-parameter')
    assert.equal(context.calls.length, 0)
  } finally {
    context.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('esphome_config_validate：失敗時移除 ANSI 並回傳行號訊息', async () => {
  const context = harness({
    code: 1,
    stdout: '\x1b[31mERROR\x1b[0m Configuration is invalid. [esphome] line 3\n',
    stderr: 'details\n',
  })
  try {
    const error = await rejection(call(context, 'esphome_config_validate', { yamlContent: 'bad: [' }))
    assert.ok(error instanceof ToolboxError)
    assert.equal(error.code, 'protocol-error')
    assert.match(error.message, /Configuration is invalid/)
    assert.ok(!error.message.includes('\x1b'))
    assert.ok(!JSON.stringify(error.details).includes('\x1b'))
  } finally {
    context.close()
  }
})

run()
