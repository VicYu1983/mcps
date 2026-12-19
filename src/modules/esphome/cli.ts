/**
 * ESPHome 模組核心：定位並呼叫 esphome CLI 的唯讀／安全子指令。
 *
 * 只包 version / --help / config --no-defaults / config-hash；
 * 不包 compile、upload、run、logs，也不使用 --show-secrets。
 */
import { ToolCli, platformNames, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

export interface EsphomeCliOptions {
  cliPath?: string
  runner?: ToolRunner
}

export class EsphomeCli {
  readonly cli: ToolCli

  constructor(options: EsphomeCliOptions = {}) {
    this.cli = new ToolCli({
      envVar: 'ESPHOME_BIN',
      toolDir: toolsDir('esphome'),
      candidates: platformNames('esphome'),
      pathNames: ['esphome'],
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
