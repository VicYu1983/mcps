/**
 * Mosquitto 模組核心：定位 broker／mosquitto_sub／mosquitto_pub 三支執行檔。
 *
 * 刻意不提供發佈工具；pub 只用於 mosquitto_help 顯示說明。
 * 帳密只從環境變數讀取（見 commands.ts），不寫進任何結果或錯誤訊息。
 */
import { runTool, type RunToolResult } from '../../core/cli.js'
import { ToolCli, platformNames, toolsDir, type ToolRunOptions, type ToolRunner } from '../../core/tool-cli.js'

export interface MosquittoCliOptions {
  brokerPath?: string
  subPath?: string
  pubPath?: string
  runner?: ToolRunner
}

export class MosquittoCli {
  readonly broker: ToolCli
  readonly sub: ToolCli
  readonly pub: ToolCli

  constructor(options: MosquittoCliOptions = {}) {
    const runner: ToolRunner = options.runner ?? defaultMosquittoRunner
    const toolDir = toolsDir('mosquitto')
    this.broker = new ToolCli({
      envVar: 'MOSQUITTO_BIN',
      toolDir,
      candidates: platformNames('mosquitto'),
      pathNames: ['mosquitto'],
      ...(options.brokerPath ? { cliPath: options.brokerPath } : {}),
      runner,
    })
    this.sub = new ToolCli({
      envVar: 'MOSQUITTO_SUB_BIN',
      toolDir,
      candidates: platformNames('mosquitto_sub'),
      pathNames: ['mosquitto_sub'],
      ...(options.subPath ? { cliPath: options.subPath } : {}),
      runner,
    })
    this.pub = new ToolCli({
      envVar: 'MOSQUITTO_PUB_BIN',
      toolDir,
      candidates: platformNames('mosquitto_pub'),
      pathNames: ['mosquitto_pub'],
      ...(options.pubPath ? { cliPath: options.pubPath } : {}),
      runner,
    })
  }
}

async function defaultMosquittoRunner(
  command: string,
  args: string[],
  options: ToolRunOptions,
): Promise<RunToolResult> {
  return runTool({
    command,
    args,
    timeoutMs: options.timeoutMs,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.allowNonZeroExit !== undefined ? { allowNonZeroExit: options.allowNonZeroExit } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
  })
}
