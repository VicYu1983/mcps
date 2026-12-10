/** mqttx 模块入口。模块只导出「一个创建函数 + 它声明的命令 + 可配合测试注入的 CLI 封装」。 */
export { createMqttxModule, type MqttxModule, type MqttxModuleOptions } from './commands.js'
export {
  MQTT_VERSIONS,
  MqttxCli,
  type MqttVersion,
  type MqttxCliOptions,
  type MqttxRunOptions,
  type MqttxRunResult,
  type MqttxRunner,
} from './cli.js'
