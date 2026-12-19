/**
 * net-snmp 模組核心：定位並呼叫 snmpwalk / snmpget。
 *
 * 只提供 GET / WALK，不包裝 snmpset。community 只進 argv 與 env，不寫進回傳。
 */
import { ToolCli, platformNames, toolsDir, type ToolRunner } from '../../core/tool-cli.js'

export interface SnmpCliOptions {
  walkPath?: string
  getPath?: string
  runner?: ToolRunner
}

export class SnmpCli {
  readonly walk: ToolCli
  readonly get: ToolCli

  constructor(options: SnmpCliOptions = {}) {
    const runner = options.runner ? { runner: options.runner } : {}
    this.walk = new ToolCli({
      envVar: 'SNMPWALK_BIN',
      toolDir: toolsDir('net-snmp'),
      candidates: platformNames('snmpwalk'),
      pathNames: ['snmpwalk'],
      ...(options.walkPath ? { cliPath: options.walkPath } : {}),
      ...runner,
    })
    this.get = new ToolCli({
      envVar: 'SNMPGET_BIN',
      toolDir: toolsDir('net-snmp'),
      candidates: platformNames('snmpget'),
      pathNames: ['snmpget'],
      ...(options.getPath ? { cliPath: options.getPath } : {}),
      ...runner,
    })
  }
}
