/**
 * Node-RED 模組核心：定位 CLI、執行命令、以暫時 safe-mode 實例驗證 flows。
 *
 * 暫時實例只綁 127.0.0.1、使用 --safe --no-telemetry、查完即關；
 * 不讀取自訂 settings、不把 token 傳進暫時子程序。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { minimalChildEnv, runTool, type RunToolResult } from '../../core/cli.js'
import { ToolboxError } from '../../core/errors.js'
import { ToolCli, platformNames, toolsDir, type ToolRunOptions, type ToolRunner } from '../../core/tool-cli.js'

export interface NodeRedValidatorResult {
  loadedFlows: unknown[]
  warnings: string[]
  durationMs: number
}

export type NodeRedValidator = (
  command: string,
  flows: unknown[],
  timeoutSec: number,
) => Promise<NodeRedValidatorResult>

export interface NodeRedCliOptions {
  cliPath?: string
  runner?: ToolRunner
  validator?: NodeRedValidator
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function quoteCmdArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`
}

/**
 * Node-RED 在 Windows 上通常是 .cmd 包裝或 .js 入口。
 * 用 node 直接跑 red.js 最穩定；真的只有 .cmd/.bat 時才交給 cmd.exe。
 */
export function nodeRuntimeSpec(command: string, args: string[]): { command: string; args: string[] } {
  if (/\.(?:c|m)?js$/i.test(command)) {
    return { command: process.execPath, args: [command, ...args] }
  }
  if (/\.(?:cmd|bat)$/i.test(command)) {
    const sibling = path.resolve(path.dirname(command), '..', 'node-red', 'red.js')
    if (existsSync(sibling)) {
      return { command: process.execPath, args: [sibling, ...args] }
    }
    const comspec = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe'
    const line = [command, ...args].map(quoteCmdArg).join(' ')
    return { command: comspec, args: ['/d', '/s', '/c', line] }
  }
  return { command, args }
}

async function validateWithInstance(
  command: string,
  flows: unknown[],
  timeoutSec: number,
): Promise<NodeRedValidatorResult> {
  const startedAt = Date.now()
  const port = await freePort()
  const dir = await mkdtemp(path.join(os.tmpdir(), 'node-red-mcp-'))
  const flowsPath = path.join(dir, 'flows.json')
  const settingsPath = path.join(dir, 'settings.js')
  const settings =
    `module.exports={uiPort:${port},uiHost:'127.0.0.1',` +
    `flowFile:'flows.json',credentialSecret:false,` +
    `telemetry:{enabled:false},` +
    `logging:{console:{level:'warn'}}};`

  let child: ReturnType<typeof spawn> | null = null
  let exited = false
  let output = ''
  let closedPromise: Promise<void> = Promise.resolve()

  try {
    await writeFile(flowsPath, JSON.stringify(flows), 'utf8')
    await writeFile(settingsPath, settings, 'utf8')
    const spec = nodeRuntimeSpec(command, [
      '--safe',
      '--no-telemetry',
      '--userDir',
      dir,
      '--settings',
      settingsPath,
    ])
    child = spawn(spec.command, spec.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: minimalChildEnv(),
    })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    const collect = (chunk: string) => {
      output = (output + chunk).slice(-4000)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.once('close', () => {
      exited = true
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      exited = true
      output = `${output}\n${error.message}`.trim()
    })
    closedPromise = new Promise((resolve) => {
      child!.once('close', () => resolve())
      child!.once('error', () => resolve())
    })

    const base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + timeoutSec * 1000
    let last = ''
    while (Date.now() < deadline) {
      if (exited) {
        const exitCode = child.exitCode ?? -1
        throw new ToolboxError('protocol-error', `Node-RED 啟動失敗（exit ${exitCode}）：\n${output.slice(0, 4000)}`, {
          hint: 'check the flows and the local Node-RED installation',
          details: { output: output.slice(0, 4000) },
        })
      }
      try {
        const response = await fetch(`${base}/flows`, { signal: AbortSignal.timeout(3000) })
        const raw = await response.text()
        let data: unknown = {}
        try {
          data = raw === '' ? {} : JSON.parse(raw)
        } catch {
          data = { error: raw.slice(0, 500) }
        }
        if (response.status === 200 && Array.isArray(data)) {
          return {
            loadedFlows: data,
            warnings: [],
            durationMs: Date.now() - startedAt,
          }
        }
        last = JSON.stringify(data).slice(0, 500)
      } catch {
        /* 還沒起來 */
      }
      await sleep(300)
    }
    throw new ToolboxError('timeout', `逾時（${timeoutSec} 秒）等不到暫時實例回應：${last}`, {
      hint: 'increase timeoutSec or check local Node-RED startup output',
      details: { output: output.slice(0, 4000), last },
    })
  } catch (error) {
    if (error instanceof ToolboxError) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new ToolboxError('not-found', `Node-RED could not be started (${command}): ${message}`, {
      hint: 'install Node-RED under .tools/node-red or set NODE_RED_BIN',
      cause: error,
    })
  } finally {
    if (child !== null && !exited) {
      child.kill()
      await Promise.race([closedPromise, sleep(5000)])
      if (!exited) child.kill('SIGKILL')
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export class NodeRedCli {
  readonly cli: ToolCli
  readonly validator: NodeRedValidator

  constructor(options: NodeRedCliOptions = {}) {
    const runner: ToolRunner =
      options.runner ??
      (async (command, args, runOptions: ToolRunOptions): Promise<RunToolResult> => {
        const spec = nodeRuntimeSpec(command, args)
        return runTool({
          command: spec.command,
          args: spec.args,
          timeoutMs: runOptions.timeoutMs,
          ...(runOptions.cwd ? { cwd: runOptions.cwd } : {}),
          ...(runOptions.env ? { env: runOptions.env } : {}),
          ...(runOptions.allowNonZeroExit !== undefined ? { allowNonZeroExit: runOptions.allowNonZeroExit } : {}),
          ...(runOptions.maxOutputBytes !== undefined ? { maxOutputBytes: runOptions.maxOutputBytes } : {}),
        })
      })
    this.cli = new ToolCli({
      envVar: 'NODE_RED_BIN',
      toolDir: toolsDir('node-red'),
      candidates: [
        'node_modules/node-red/red.js',
        ...platformNames('node-red'),
        'node_modules/.bin/node-red.cmd',
        'node_modules/.bin/node-red',
      ],
      pathNames: ['node-red'],
      ...(options.cliPath ? { cliPath: options.cliPath } : {}),
      runner,
    })
    this.validator = options.validator ?? validateWithInstance
  }

  resolve(): string {
    return this.cli.resolve()
  }

  run(args: string[], options: ToolRunOptions): Promise<RunToolResult> {
    return this.cli.run(args, options)
  }

  validate(flows: unknown[], timeoutSec: number): Promise<NodeRedValidatorResult> {
    return this.validator(this.resolve(), flows, timeoutSec)
  }
}
