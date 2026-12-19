/**
 * nmap 模組核心：定位並呼叫 nmap CLI。
 *
 * 只允許私有／loopback／link-local 目標（/24 以內）與 TCP connect scan；
 * 不接受 UDP、OS 偵測、NSE 腳本或任意旗標拼接。
 */
import { ToolCli, platformNames, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

export interface NmapCliOptions {
  cliPath?: string
  runner?: ToolRunner
}

export class NmapCli {
  readonly cli: ToolCli

  constructor(options: NmapCliOptions = {}) {
    this.cli = new ToolCli({
      envVar: 'NMAP_BIN',
      toolDir: toolsDir('nmap'),
      candidates: platformNames('nmap'),
      pathNames: ['nmap'],
      ...(options.cliPath ? { cliPath: options.cliPath } : {}),
      ...(options.runner ? { runner: options.runner } : {}),
    })
  }

  resolve(): string {
    return this.cli.resolve()
  }

  run(args: string[], options: Parameters<ToolCli['run']>[1]) {
    return this.cli.run(args, options)
  }
}
