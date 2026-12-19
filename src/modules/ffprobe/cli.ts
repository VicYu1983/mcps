/**
 * ffprobe 模組核心：定位並呼叫 FFmpeg 的 ffprobe。
 *
 * 只做唯讀探測；RTSP URL 的密碼在回傳與錯誤訊息中都會遮罩。
 */
import { ToolCli, platformNames, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

export interface FfprobeCliOptions {
  cliPath?: string
  runner?: ToolRunner
}

export class FfprobeCli {
  readonly cli: ToolCli

  constructor(options: FfprobeCliOptions = {}) {
    this.cli = new ToolCli({
      envVar: 'FFPROBE_BIN',
      toolDir: toolsDir('ffprobe'),
      candidates: platformNames('ffprobe'),
      pathNames: ['ffprobe'],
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
