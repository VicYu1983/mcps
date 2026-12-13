/**
 * 模块装配。
 *
 * 新模块在这里加一行即可：createXxxModule() → registry.register(...)。
 * 命令名冲突会在注册时立刻抛错（registry 检测），不会静默覆盖。
 */
import type { AnyCommand } from '../core/command.js'
import type { CommandRegistry } from '../core/registry.js'
import type { JobManager } from '../runtime/jobs.js'
import { createAddressBookModule, type AddressBookModuleOptions } from './addressbook/index.js'
import { createBacnetModule, type BacnetModuleOptions } from './bacnet/index.js'
import { createFdModule, type FdModuleOptions } from './fd/index.js'
import { createMbpollModule, type MbpollModuleOptions } from './mbpoll/index.js'
import { createMediamtxModule, type MediamtxModuleOptions } from './mediamtx/index.js'
import { createModbusModule, type ModbusModuleOptions } from './modbus/index.js'
import { createMqttxModule, type MqttxModuleOptions } from './mqttx/index.js'
import { createNetscanModule, type NetscanModuleOptions } from './netscan/index.js'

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
  registry.register(...(netscan.commands as AnyCommand[]))
  registry.register(...(modbus.commands as AnyCommand[]))
  registry.register(...(mqttx.commands as AnyCommand[]))
  registry.register(...(fd.commands as AnyCommand[]))
  registry.register(...(mediamtx.commands as AnyCommand[]))
  registry.register(...(mbpoll.commands as AnyCommand[]))
  registry.register(...(addressbook.commands as AnyCommand[]))
  registry.register(...(bacnet.commands as AnyCommand[]))
  return { netscan, modbus, mqttx, fd, mediamtx, mbpoll, addressbook, bacnet }
}
