/**
 * 模块装配。
 *
 * 新模块在这里加一行即可：createXxxModule() → registry.register(...)。
 * 命令名冲突会在注册时立刻抛错（registry 检测），不会静默覆盖。
 */
import type { AnyCommand } from '../core/command.js'
import type { CommandRegistry } from '../core/registry.js'
import type { JobManager } from '../runtime/jobs.js'
import { createAstGrepModule, type AstGrepModuleOptions } from './ast-grep/index.js'
import { createAddressBookModule, type AddressBookModuleOptions } from './addressbook/index.js'
import { createBacnetModule, type BacnetModuleOptions } from './bacnet/index.js'
import { createEsphomeModule, type EsphomeModuleOptions } from './esphome/index.js'
import { createFdModule, type FdModuleOptions } from './fd/index.js'
import { createFfprobeModule, type FfprobeModuleOptions } from './ffprobe/index.js'
import { createGo2rtcModule, type Go2rtcModuleOptions } from './go2rtc/index.js'
import { createIperfModule, type IperfModuleOptions } from './iperf/index.js'
import { createMbpollModule, type MbpollModuleOptions } from './mbpoll/index.js'
import { createMediamtxModule, type MediamtxModuleOptions } from './mediamtx/index.js'
import { createNmapModule, type NmapModuleOptions } from './nmap/index.js'
import { createModbusModule, type ModbusModuleOptions } from './modbus/index.js'
import { createMosquittoModule, type MosquittoModuleOptions } from './mosquitto/index.js'
import { createMqttxModule, type MqttxModuleOptions } from './mqttx/index.js'
import { createNetscanModule, type NetscanModuleOptions } from './netscan/index.js'
import { createNodeRedModule, type NodeRedModuleOptions } from './node-red/index.js'
import { createRipgrepModule, type RipgrepModuleOptions } from './ripgrep/index.js'
import { createSnmpModule, type SnmpModuleOptions } from './snmp/index.js'
import { createYqModule, type YqModuleOptions } from './yq/index.js'
import { createXanModule, type XanModuleOptions } from './xan/index.js'
import { createDaselModule, type DaselModuleOptions } from './dasel/index.js'
import { createXknxModule, type XknxModuleOptions } from './xknx/index.js'
import { createTsharkModule, type TsharkModuleOptions } from './tshark/index.js'
import { createOpcuaModule, type OpcuaModuleOptions } from './opcua/index.js'
import { createZ2mModule, type Z2mModuleOptions } from './z2m/index.js'
import { createOnvifModule, type OnvifModuleOptions } from './onvif/index.js'

export interface ModuleDeps {
  jobs: JobManager
}

export interface ModuleOverrides {
  netscan?: Omit<NetscanModuleOptions, 'jobs'>
  modbus?: ModbusModuleOptions
  mqttx?: MqttxModuleOptions
  fd?: FdModuleOptions
  mediamtx?: MediamtxModuleOptions
  mbpoll?: MbpollModuleOptions
  addressbook?: AddressBookModuleOptions
  bacnet?: BacnetModuleOptions
  iperf?: IperfModuleOptions
  ffprobe?: FfprobeModuleOptions
  snmp?: SnmpModuleOptions
  esphome?: EsphomeModuleOptions
  nmap?: NmapModuleOptions
  go2rtc?: Go2rtcModuleOptions
  nodeRed?: NodeRedModuleOptions
  xknx?: XknxModuleOptions
  mosquitto?: MosquittoModuleOptions
  ripgrep?: RipgrepModuleOptions
  astGrep?: AstGrepModuleOptions
  yq?: YqModuleOptions
  xan?: XanModuleOptions
  dasel?: DaselModuleOptions
  tshark?: TsharkModuleOptions
  opcua?: OpcuaModuleOptions
  z2m?: Z2mModuleOptions
  onvif?: OnvifModuleOptions
}

export interface LoadedModules {
  /** 供上层（例如 stop-all 或状态查询）拿到模块实例。 */
  netscan: ReturnType<typeof createNetscanModule>
  modbus: ReturnType<typeof createModbusModule>
  mqttx: ReturnType<typeof createMqttxModule>
  fd: ReturnType<typeof createFdModule>
  mediamtx: ReturnType<typeof createMediamtxModule>
  mbpoll: ReturnType<typeof createMbpollModule>
  addressbook: ReturnType<typeof createAddressBookModule>
  bacnet: ReturnType<typeof createBacnetModule>
  iperf: ReturnType<typeof createIperfModule>
  ffprobe: ReturnType<typeof createFfprobeModule>
  snmp: ReturnType<typeof createSnmpModule>
  esphome: ReturnType<typeof createEsphomeModule>
  nmap: ReturnType<typeof createNmapModule>
  go2rtc: ReturnType<typeof createGo2rtcModule>
  nodeRed: ReturnType<typeof createNodeRedModule>
  xknx: ReturnType<typeof createXknxModule>
  mosquitto: ReturnType<typeof createMosquittoModule>
  ripgrep: ReturnType<typeof createRipgrepModule>
  astGrep: ReturnType<typeof createAstGrepModule>
  yq: ReturnType<typeof createYqModule>
  xan: ReturnType<typeof createXanModule>
  dasel: ReturnType<typeof createDaselModule>
  tshark: ReturnType<typeof createTsharkModule>
  opcua: ReturnType<typeof createOpcuaModule>
  z2m: ReturnType<typeof createZ2mModule>
  onvif: ReturnType<typeof createOnvifModule>
}

export function loadModules(
  registry: CommandRegistry,
  deps: ModuleDeps,
  overrides: ModuleOverrides = {},
): LoadedModules {
  const netscan = createNetscanModule({ jobs: deps.jobs, ...overrides.netscan })
  const modbus = createModbusModule({ ...overrides.modbus })
  const mqttx = createMqttxModule({ ...overrides.mqttx })
  const fd = createFdModule({ ...overrides.fd })
  const mediamtx = createMediamtxModule({ ...overrides.mediamtx })
  const mbpoll = createMbpollModule({ ...overrides.mbpoll })
  const addressbook = createAddressBookModule({ ...overrides.addressbook })
  const bacnet = createBacnetModule({ ...overrides.bacnet })
  const iperf = createIperfModule({ ...overrides.iperf })
  const ffprobe = createFfprobeModule({ ...overrides.ffprobe })
  const snmp = createSnmpModule({ ...overrides.snmp })
  const esphome = createEsphomeModule({ ...overrides.esphome })
  const nmap = createNmapModule({ ...overrides.nmap })
  const go2rtc = createGo2rtcModule({ ...overrides.go2rtc })
  const nodeRed = createNodeRedModule({ ...overrides.nodeRed })
  const xknx = createXknxModule({ ...overrides.xknx })
  const mosquitto = createMosquittoModule({ ...overrides.mosquitto })
  const ripgrep = createRipgrepModule(overrides.ripgrep)
  const astGrep = createAstGrepModule(overrides.astGrep)
  const yq = createYqModule(overrides.yq)
  const xan = createXanModule(overrides.xan)
  const dasel = createDaselModule(overrides.dasel)
  const tshark = createTsharkModule(overrides.tshark)
  const opcua = createOpcuaModule(overrides.opcua)
  const z2m = createZ2mModule(overrides.z2m)
  const onvif = createOnvifModule(overrides.onvif)
  registry.register(...(netscan.commands as AnyCommand[]))
  registry.register(...(modbus.commands as AnyCommand[]))
  registry.register(...(mqttx.commands as AnyCommand[]))
  registry.register(...(fd.commands as AnyCommand[]))
  registry.register(...(mediamtx.commands as AnyCommand[]))
  registry.register(...(mbpoll.commands as AnyCommand[]))
  registry.register(...(addressbook.commands as AnyCommand[]))
  registry.register(...(bacnet.commands as AnyCommand[]))
  registry.register(...(iperf.commands as AnyCommand[]))
  registry.register(...(ffprobe.commands as AnyCommand[]))
  registry.register(...(snmp.commands as AnyCommand[]))
  registry.register(...(esphome.commands as AnyCommand[]))
  registry.register(...(nmap.commands as AnyCommand[]))
  registry.register(...(go2rtc.commands as AnyCommand[]))
  registry.register(...(nodeRed.commands as AnyCommand[]))
  registry.register(...(xknx.commands as AnyCommand[]))
  registry.register(...(mosquitto.commands as AnyCommand[]))
  registry.register(...(ripgrep.commands as AnyCommand[]))
  registry.register(...(astGrep.commands as AnyCommand[]))
  registry.register(...(yq.commands as AnyCommand[]))
  registry.register(...(xan.commands as AnyCommand[]))
  registry.register(...(dasel.commands as AnyCommand[]))
  registry.register(...(tshark.commands as AnyCommand[]))
  registry.register(...(opcua.commands as AnyCommand[]))
  registry.register(...(z2m.commands as AnyCommand[]))
  registry.register(...(onvif.commands as AnyCommand[]))
  return {
    netscan,
    modbus,
    mqttx,
    fd,
    mediamtx,
    mbpoll,
    addressbook,
    bacnet,
    iperf,
    ffprobe,
    snmp,
    esphome,
    nmap,
    go2rtc,
    nodeRed,
    xknx,
    mosquitto,
    ripgrep,
    astGrep,
    yq,
    xan,
    dasel,
    tshark,
    opcua,
    z2m,
    onvif,
  }
}
