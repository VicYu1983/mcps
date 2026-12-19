/**
 * go2rtc 模組核心：定位 CLI、以暫時實例驗證設定、讀取 Control API。
 *
 * 暫時實例只綁 127.0.0.1，查完即關；不提供 PTZ 或任何寫入設備的操作。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { minimalChildEnv } from '../../core/cli.js'
import { ToolboxError } from '../../core/errors.js'
import { ToolCli, platformNames, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

const MAX_OUTPUT_CHARS = 30_000

export interface Go2rtcValidatorResult {
  body: string
  durationMs: number
}

/** 用暫時 go2rtc 實例驗證 streams 設定；預設真的 spawn，測試可注入。 */
export type Go2rtcValidator = (
  command: string,
  streams: Record<string, string>,
  timeoutSec: number,
) => Promise<Go2rtcValidatorResult>

export interface Go2rtcCliOptions {
  cliPath?: string
  runner?: ToolRunner
  validator?: Go2rtcValidator
}

export function redact(text: string): string {
  return text.replace(/(:\/\/[^:/@\s]+:)[^@\s]+(@)/g, '$1***$2')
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

async function validateWithInstance(
  command: string,
  streams: Record<string, string>,
  timeoutSec: number,
): Promise<Go2rtcValidatorResult> {
  const [apiPort, rtspPort, webrtcPort] = await Promise.all([freePort(), freePort(), freePort()])
  const config = {
    api: { listen: `127.0.0.1:${apiPort}` },
    rtsp: { listen: `127.0.0.1:${rtspPort}` },
    webrtc: { listen: `127.0.0.1:${webrtcPort}` },
    streams,
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'go2rtc-mcp-'))
  const file = path.join(dir, 'go2rtc.json')
  const startedAt = Date.now()
  let child: ReturnType<typeof spawn> | null = null
  let exited = false
  let output = ''

  try {
    await writeFile(file, JSON.stringify(config), 'utf8')
    child = spawn(command, ['-c', file], {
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

    const base = `http://127.0.0.1:${apiPort}`
    const deadline = Date.now() + timeoutSec * 1000
    let last = ''
    while (Date.now() < deadline) {
      if (exited) {
        throw new ToolboxError('protocol-error', `go2rtc exited before the temporary instance was ready: ${redact(output).trim() || 'no output'}`, {
          hint: 'check the streams and sources; the temporary instance only binds 127.0.0.1',
          details: { output: redact(output).slice(0, 4000) },
        })
      }
      try {
        const response = await fetch(`${base}/api/streams`, { signal: AbortSignal.timeout(3000) })
        const body = await response.text()
        last = body.slice(0, 500)
        if (response.status === 200) {
          return { body: redact(body).slice(0, MAX_OUTPUT_CHARS), durationMs: Date.now() - startedAt }
        }
      } catch {
        /* 還沒起來 */
      }
      await sleep(300)
    }
    throw new ToolboxError('timeout', `temporary go2rtc instance did not respond within ${timeoutSec} s`, {
      hint: 'check the streams and sources; see the captured output',
      details: { output: redact(output).slice(0, 4000), last },
    })
  } catch (error) {
    if (error instanceof ToolboxError) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new ToolboxError('not-found', `go2rtc could not be started (${command}): ${message}`, {
      hint: 'download go2rtc into .tools/go2rtc or set GO2RTC_BIN',
      cause: error,
    })
  } finally {
    if (child !== null && !exited) child.kill()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export class Go2rtcCli {
  readonly cli: ToolCli
  readonly validator: Go2rtcValidator

  constructor(options: Go2rtcCliOptions = {}) {
    this.cli = new ToolCli({
      envVar: 'GO2RTC_BIN',
      toolDir: toolsDir('go2rtc'),
      candidates: platformNames('go2rtc'),
      pathNames: ['go2rtc'],
      ...(options.cliPath ? { cliPath: options.cliPath } : {}),
      ...(options.runner ? { runner: options.runner } : {}),
    })
    this.validator = options.validator ?? validateWithInstance
  }

  resolve(): string {
    return this.cli.resolve()
  }

  run(args: string[], options: Parameters<ToolCli['run']>[1]) {
    return this.cli.run(args, options)
  }

  validate(streams: Record<string, string>, timeoutSec: number): Promise<Go2rtcValidatorResult> {
    return this.validator(this.resolve(), streams, timeoutSec)
  }
}
