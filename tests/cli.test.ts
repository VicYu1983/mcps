/** 外部 CLI 執行層：逾時、輸出上限、環境清洗、執行檔解析。 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, run, test } from './helpers.js'
import { minimalChildEnv, resolveToolBinary, runTool } from '../src/core/cli.js'
import { ToolboxError } from '../src/core/errors.js'

const stubPath = fileURLToPath(new URL('./fixtures/stub-cli.mjs', import.meta.url))

async function withTempDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-toolbox-cli-'))
  try {
    await body(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function isToolboxError(error: unknown, code: string): error is ToolboxError {
  return error instanceof ToolboxError && error.code === code
}

test('runTool: 成功執行並帶回 stdout 與參數', async () => {
  const result = await runTool({ command: process.execPath, args: [stubPath, 'ok', 'a', 'b'], timeoutMs: 5_000 })
  assert.equal(result.code, 0)
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, args: ['a', 'b'] })
})

test('runTool: 非 0 退出轉成 job-failed，除非 allowNonZeroExit', async () => {
  await assert.rejects(
    runTool({ command: process.execPath, args: [stubPath, 'fail'], timeoutMs: 5_000 }),
    (error) => isToolboxError(error, 'job-failed') && (error.details?.exitCode as number) === 3,
  )
  const result = await runTool({
    command: process.execPath,
    args: [stubPath, 'fail'],
    timeoutMs: 5_000,
    allowNonZeroExit: true,
  })
  assert.equal(result.code, 3)
  assert.match(result.stderr, /stub failure/)
})

test('runTool: 逾時會終止子程序並報 timeout', async () => {
  await assert.rejects(
    runTool({ command: process.execPath, args: [stubPath, 'sleep'], timeoutMs: 200 }),
    (error) => isToolboxError(error, 'timeout'),
  )
})

test('runTool: 輸出超過上限會終止並報錯', async () => {
  await assert.rejects(
    runTool({ command: process.execPath, args: [stubPath, 'spam'], timeoutMs: 10_000, maxOutputBytes: 64_000 }),
    (error) => isToolboxError(error, 'job-failed') && /more than/.test(error.message),
  )
})

test('runTool: 第三方程式看不到 GITHUB_TOKEN', async () => {
  const previous = process.env.GITHUB_TOKEN
  process.env.GITHUB_TOKEN = 'secret-token'
  try {
    const result = await runTool({ command: process.execPath, args: [stubPath, 'env'], timeoutMs: 5_000 })
    assert.equal(result.stdout, 'absent')
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previous
  }
})

test('runTool: 執行檔不存在報 not-found', async () => {
  await assert.rejects(
    runTool({ command: path.join(os.tmpdir(), 'definitely-missing-mcp-toolbox.exe') }),
    (error) => isToolboxError(error, 'not-found'),
  )
})

test('minimalChildEnv: 只保留白名單變數', () => {
  const env = minimalChildEnv({ EXTRA: '1' })
  assert.equal(env.EXTRA, '1')
  assert.equal(env.GITHUB_TOKEN, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
})

test('resolveToolBinary: 環境變數優先，其次 .tools 目錄', async () => {
  await withTempDir(async (dir) => {
    const previous = process.env.MCP_TOOLBOX_TEST_BIN
    process.env.MCP_TOOLBOX_TEST_BIN = process.execPath
    try {
      const fromEnv = resolveToolBinary({ envVar: 'MCP_TOOLBOX_TEST_BIN', toolDir: dir, candidates: ['missing.exe'] })
      assert.equal(fromEnv, process.execPath)
    } finally {
      if (previous === undefined) delete process.env.MCP_TOOLBOX_TEST_BIN
      else process.env.MCP_TOOLBOX_TEST_BIN = previous
    }

    const binary = path.join(dir, 'fake.exe')
    await writeFile(binary, '')
    const fromDir = resolveToolBinary({ envVar: 'MCP_TOOLBOX_TEST_BIN_UNSET', toolDir: dir, candidates: ['fake.exe'] })
    assert.equal(fromDir, binary)
  })
})

test('resolveToolBinary: 環境變數指向不存在的檔案會報錯', async () => {
  await withTempDir(async (dir) => {
    process.env.MCP_TOOLBOX_TEST_BIN_BROKEN = path.join(dir, 'nope.exe')
    try {
      assert.throws(
        () => resolveToolBinary({ envVar: 'MCP_TOOLBOX_TEST_BIN_BROKEN', toolDir: dir, candidates: [] }),
        (error) => isToolboxError(error, 'not-found'),
      )
    } finally {
      delete process.env.MCP_TOOLBOX_TEST_BIN_BROKEN
    }
  })
})

test('resolveToolBinary: 完全找不到時報 not-found', async () => {
  await withTempDir(async (dir) => {
    assert.throws(
      () =>
        resolveToolBinary({
          envVar: 'MCP_TOOLBOX_TEST_BIN_NONE',
          toolDir: dir,
          candidates: ['mcp-toolbox-missing-tool-xyz'],
        }),
      (error) => isToolboxError(error, 'not-found'),
    )
  })
})

test('runTool: optional bounded UTF-8 stdin and default EOF', async () => {
  const code = 'process.stdin.setEncoding("utf8"); process.stdin.on("data", s => process.stdout.write(s))'
  const input = '測試,01\n'
  const result = await runTool({ command: process.execPath, args: ['-e',code], stdin: input, timeoutMs: 5000 })
  assert.equal(result.stdout,input)
  await assert.rejects(runTool({ command: process.execPath, args: ['-e',code], stdin: 'x'.repeat(1024*1024+1) }), e => isToolboxError(e,'invalid-parameter'))
})

await run()
