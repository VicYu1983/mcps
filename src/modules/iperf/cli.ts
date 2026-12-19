/**
 * iperf3 模組核心：定位 CLI、執行量測、起 one-off server。
 *
 * 量測會產生實際流量，但不會寫入設備；所有參數都由命令層驗證後才進 argv。
 */
import { spawn } from 'node:child_process'
import { minimalChildEnv } from '../../core/cli.js'
import { ToolCli, platformNames, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

export interface IperfServer {
  /** 等 server 結束；逾時就返回，由呼叫端決定是否 kill。 */
  wait(timeoutMs: number): Promise<void>
  kill(): void
}

export type IperfServerStarter = (command: string, port: number) => IperfServer

export interface IperfCliOptions {
  /** 測試或進階設定直接指定執行檔。 */
  cliPath?: string
  /** 測試注入點。 */
  runner?: ToolRunner
  /** 測試注入點；預設 spawn `iperf3 -s -1`。 */
  serverStarter?: IperfServerStarter
}

export class IperfCli {
  readonly cli: ToolCli
  readonly #serverStarter: IperfServerStarter

  constructor(options: IperfCliOptions = {}) {
    this.cli = new ToolCli({
      envVar: 'IPERF3_BIN',
      toolDir: toolsDir('iperf3'),
      candidates: platformNames('iperf3'),
      pathNames: ['iperf3'],
      ...(options.cliPath ? { cliPath: options.cliPath } : {}),
      ...(options.runner ? { runner: options.runner } : {}),
    })
    this.#serverStarter = options.serverStarter ?? spawnServer
  }

  resolve(): string {
    return this.cli.resolve()
  }

  run(args: string[], options: Parameters<ToolCli['run']>[1]) {
    return this.cli.run(args, options)
  }

  startServer(port: number): IperfServer {
    return this.#serverStarter(this.resolve(), port)
  }
}

function spawnServer(command: string, port: number): IperfServer {
  const child = spawn(command, ['-s', '-1', '-p', String(port)], {
    stdio: 'ignore',
    windowsHide: true,
    env: minimalChildEnv(),
  })
  let exited = false
  const done = new Promise<void>((resolve) => {
    child.once('close', () => {
      exited = true
      resolve()
    })
    child.once('error', () => {
      exited = true
      resolve()
    })
  })

  return {
    async wait(timeoutMs: number) {
      if (exited) return
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs)
          timer.unref()
        }),
      ])
    },
    kill() {
      if (!exited) child.kill()
    },
  }
}
