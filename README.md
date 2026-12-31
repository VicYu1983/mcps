# mcp-toolbox

MCP + Web 同构工具箱。**一份命令核心，同时驱动 MCP server 与 Web API**，两者永远一致。

当前实现：`addressbook`（案場地址簿：內建種子＋可寫覆寫，讀／寫／匯入／匯出，8 个工具）、`netscan`（IPv4 网段扫描，4 个工具）、`modbus`（Modbus TCP 读写台）、`mqttx`（包装官方 MQTTX CLI：发布／单次订阅，4 个工具）、`fd`（包装 fd CLI：唯讀檔案／目錄搜尋，2 个工具）、`mbpoll`（包装 mbpoll CLI：Modbus TCP／RTU 单次读取，4 个工具）、`mediamtx`（包装 MediaMTX CLI + Control API：验证配置文件与唯讀查询＋扫描本机录像档，9 个 MCP 工具，外加面板限定的设定产生器、停止／恢复串流、内建 WebRTC 播放页的 iframe 预览与支援 Range 的录像回放）、`bacnet`（包装 bacnet-stack 唯讀 CLI：Who-Is／ReadProperty／EPICS，5 个工具）、`iperf3`（包装 iperf3 CLI：限时 TCP／UDP 频宽量测与 loopback 自我测试，4 个工具）、`ffprobe`（包装 ffprobe：唯讀探测 RTSP／HTTP 串流与影音档，密码遮罩，4 个工具）、`snmp`（包装 net-snmp snmpget／snmpwalk：系统资讯、单 OID GET 与子树 WALK，community 不外泄，5 个工具）、`esphome`（包装 ESPHome CLI：版本、子指令说明、YAML 验证与 config hash，不编译／烧录／控制设备，4 个工具）、`nmap`（包装 Nmap：本机介面、私有 CIDR 清单、区网主机探索与单机 TCP 埠检查，6 个工具）、`go2rtc`（包装 go2rtc：API 资讯／串流清单／ONVIF 探索与只绑 loopback 的暂时实例设定验证，6 个工具）、`node-red`（Node-RED：CLI 自檢、Admin API 唯讀查詢、safe-mode 驗證與需 `confirm=true` 的部署／新增／刪除／觸發 inject，12 个工具）、`xknx`（KNX 唯讀：閘道掃描、群組唯讀讀取、離線 DPT 解碼與位址解析，6 个工具）与 `mosquitto`（Mosquitto 唯讀：版本／說明、設定驗證、$SYS、單次訂閱與 topic filter 比對，7 个工具），双传输（stdio + streamable HTTP）。Modbus MCP 端沿用 DSH 插件的单一 `modbus_poll` action-dispatch 介面；Web 面板仍通过同一命令核心调用。其余面板同样与 Agent 共用同一组命令。侧栏另有中央「使用教學」页：十七个模块各有概觀、前置条件、面板逐步操作、MCP 范例、排错与安全界限，每個面板顶栏的「教學」按钮可直接跳到对应章节。

## 为什么长这样

一份「命令表」定义全部能力，两条通道各自从它生成暴露面：

```
          ┌─────────────────┐        ┌──────────────┐
MCP 客户端 ─→ MCP 适配层    ─┐      │              │
          └─────────────────┘ ├──→ 命令表 + 领域模块 ──→ 硬件/网络/文件
          ┌─────────────────┐ │      │              │
浏览器    ─→ Web API 层     ─┘      └──────────────┘
          └─────────────────┘
```

好处：

- **不会漂移**：改一处，两边同时生效。
- **不用手写 JSON Schema**：Zod 直接交给 SDK 转，canonical JSON Schema、`required` 顶层数组、annotations 全部自动正确。
- **可独立使用**：不依赖任何桌面宿主，Claude Desktop / Cursor / Claude Code / Inspector 都能接。

## 目录

```
src/
├── core/
│   ├── command.ts      defineCommand()：zod schema + annotations + handler
│   ├── registry.ts     注册表（重名立即报错，稳定排序）
│   ├── cli.ts          外部 CLI 执行层：runTool／resolveToolBinary／最小環境
│   ├── tool-cli.ts     第三方 CLI 模块共用外壳（ToolCli、cliFailure、limitText）
│   ├── private-ip.ts   私有／loopback／link-local 位址检查（只连内网模块共用）
│   └── errors.ts       ToolboxError：一个错误码 → MCP / HTTP 两种形态
├── runtime/
│   ├── jobs.ts         JobManager：长时任务的 jobId + 轮询 + 超时 + 回收
│   └── server.ts       stdio + streamable HTTP 同时启动（单 McpServer 实例）
├── mcp/
│   └── adapt.ts        命令表 → MCP tools（含 callCommand，供非 MCP 入口复用）
├── modules/
│   ├── index.ts        模块装配：加新模块在这里加一行
│   ├── addressbook/
│   │   ├── schema.ts   案場結構（Zod）：comId／announceComId／intercom／baMapping
│   │   ├── store.ts    內建種子 + 可寫副本；原子寫入、.bak、序列化變更
│   │   ├── commands.ts 8 个 addressbook_* 工具（讀／寫／匯入／匯出）
│   │   └── index.ts    模块入口
│   ├── netscan/
│   │   ├── scanner.ts  扫描核心（纯逻辑，可注入 probe/arp，零框架依赖）
│   │   └── commands.ts 4 个 netscan_* 工具定义
│   ├── modbus/
│   │   ├── client.ts   Modbus TCP 协议核心（FC01–FC16 子集，零依赖）
│   │   ├── types.ts    型别／字序／比例编解码（面板与工具共用同一份）
│   │   ├── service.ts  连线状态、自动重连、读写、watch、扫站号、唯读锁
│   │   └── commands.ts MCP 的 modbus_poll + Web 命令与只给 Web 的锁开关
│   ├── mqttx/
│   │   ├── cli.ts      MQTTX CLI 定位与调用（stdin 隔离、结束码不可靠）
│   │   ├── commands.ts 4 个 mqttx_* 工具（发布／单次订阅／版本／说明）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── fd/
│   │   ├── cli.ts      fd CLI 定位与调用（stdin 隔离、在指定 cwd 内搜索）
│   │   ├── commands.ts fd_version / fd_search（唯讀、结果与耗时有上限）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── mbpoll/
│   │   ├── cli.ts      mbpoll CLI 定位与调用（stdin 隔离、可带 libmodbus 路径）
│   │   ├── commands.ts 4 个 mbpoll_* 工具（TCP／RTU 唯讀、版本、说明）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── mediamtx/
│   │   ├── cli.ts      MediaMTX CLI 定位与调用（版本／help／验证配置）
│   │   ├── api.ts      Control API v3 client（严格位址检验、唯讀 GET、帐密遮蔽）
│   │   ├── config-writer.ts 面板限定：结构字段→YAML、受管目录、验证／备份／原子替换
│   │   ├── commands.ts 8 个唯讀工具 + 1 个面板限定写入器
│   │   └── index.ts    模块入口（可注入 runner／fetcher 供测试）
│   ├── bacnet/
│   │   ├── cli.ts      bacwi／bacrp／bacepics 定位与调用（BACNET_IFACE／BACNET_IP_PORT）
│   │   ├── commands.ts 5 个 bacnet_* 工具（Who-Is／ReadProperty／EPICS／版本／说明）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── iperf/
│   │   ├── cli.ts      iperf3 定位、量测与 127.0.0.1 one-off server 生命周期
│   │   ├── commands.ts 4 个 iperf3_* 工具（版本／说明／限时量测／loopback 自我测试）
│   │   └── index.ts    模块入口（可注入 runner／serverStarter 供测试）
│   ├── ffprobe/
│   │   ├── cli.ts      ffprobe 定位与调用
│   │   ├── commands.ts 4 个 ffprobe_* 工具（唯讀探測、摘要解析与 URL 密码遮罩）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── snmp/
│   │   ├── cli.ts      snmpwalk／snmpget 定位与调用
│   │   ├── commands.ts 5 个 snmp_* 工具（版本／说明／系统资讯／GET／WALK）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── esphome/
│   │   ├── cli.ts      esphome 定位与调用（仅 version／--help／config／config-hash）
│   │   ├── commands.ts 4 个 esphome_* 工具（YAML 验证、hash、ANSI 清除、暂存档清理）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── nmap/
│   │   ├── cli.ts      nmap 定位与调用
│   │   ├── commands.ts 6 个 nmap_* 工具（私有 CIDR 验证、CIDR 正规化、埠清单）
│   │   └── index.ts    模块入口（可注入 runner 供测试）
│   ├── go2rtc/
│   │   ├── cli.ts      go2rtc 定位、暂时实例验证（只绑 127.0.0.1）
│   │   ├── commands.ts 6 个 go2rtc_* 工具（API 查询、来源白名单、密碼遮罩）
│   │   └── index.ts    模块入口（可注入 runner／validator／fetcher 供测试）
│   ├── node-red/
│   │   ├── cli.ts      node-red 定位、/tmp safe-mode 暂时实例验证、runtime 正规化
│   │   ├── commands.ts 12 个 node_red_* 工具（API 唯讀、confirm 控制、备份與 rev）
│   │   └── index.ts    模块入口（可注入 runner／validator／fetcher／token／backupDir）
│   ├── xknx/
│   │   ├── cli.ts      xknx 定位、同环境 Python 版本／DPT 解碼
│   │   ├── commands.ts 6 个 xknx_* 工具（唯讀群組讀取、闸道扫描、離線解碼與解析）
│   │   └── index.ts    模块入口（可注入 runner／pythonPath 供测试）
│   └── mosquitto/
│       ├── cli.ts      mosquitto／mosquitto_sub／mosquitto_pub 定位
│       ├── commands.ts 7 个 mosquitto_* 工具（只訂閱不發佈、環境變數帳密與密碼遮罩）
│       └── index.ts    模块入口（可注入 runner／env 供测试）
└── index.ts            入口与 CLI 参数

web/
├── index.html
└── assets/
    ├── app.js             模块导览、hash 路由、顶栏「教學」快捷键
    ├── guides.js          十七份教学内文（静态、对齐实际命令 schema）
    ├── view-guide.js      中央教学页（左侧索引 + 右侧长文）
    └── view-*.js          十七个模块面板

data/
└── address-book.json   內建案場種子（4 個案場；可寫副本 address-book.local.json 已 gitignore）

automation/
├── policy.mts          候選准入規則：授權、分類、可攜 asset、安全排除
├── github.mts          匿名 GitHub API（搜尋 + 最新 release，含速率退避）
├── run.mts             discover / fetch / status
├── manifest.json       已收錄工具的版本、sha256、executable
├── state/              seen 與 release 快取
└── reports/            每日候選報告（Markdown + JSON）
```

## 用法

```bash
npm install
npm run build

node dist/index.js                          # stdio（被 MCP 客户端拉起）
node dist/index.js --http                   # stdio + HTTP
node dist/index.js --http-only --port 3777  # 只开 HTTP
node dist/index.js --http --open            # stdio + HTTP，并打开浏览器面板
```

Windows 用户可直接双击 `start.cmd`，细节见 [START.md](./START.md)。

HTTP 端点固定为 `http://127.0.0.1:<port>/mcp`，只绑 `127.0.0.1`，并校验 Host / Origin 防 DNS rebinding。
Web 面板与 `/api/*` 和 MCP 共用同一端口：`/` 是面板，`/mcp` 是 MCP。

MCP 客户端配置（Claude Desktop / Cursor 等）：

```json
{
  "mcpServers": {
    "mcp-toolbox": {
      "command": "node",
      "args": ["C:/Users/final/Documents/vic/mcps/dist/index.js"]
    }
  }
}
```

想在挂载 MCP 的同时自动打开面板、卸载时自动关闭，加上 `--http --open`：

```json
{
  "mcpServers": {
    "mcp-toolbox": {
      "command": "node",
      "args": [
        "C:/Users/final/Documents/vic/mcps/dist/index.js",
        "--http",
        "--open",
        "--port", "3777"
      ]
    }
  }
}
```

生命周期由 stdio 的 `end`/`close` 事件驱动：客户端卸载 → stdin 关闭 → HTTP 关闭、端口释放、进程退出。
用 `.\start.ps1 -Config` 可以直接打印这段配置。

## 工具

| 工具 | 类型 | 说明 |
| --- | --- | --- |
| `netscan_list_interfaces` | 只读 | 本机非内部 IPv4 网段，链路本地排最后 |
| `netscan_start_scan` | 写 | 启动扫描，**立即返回 jobId** |
| `netscan_get_scan` | 只读 | 查进度/结果，分页（默认 50，上限 200） |
| `netscan_stop_scan` | 控制 | 中止并返回部分结果，幂等 |
| `modbus_poll` | action dispatch | 与 DSH 插件一致：`status`／`connect`／`disconnect`／`read`／`write`／`write-bit`／`watch`／`dump`／`scan-units`／`guard` |
| `modbus_set_guard` | 控制 | **只给 Web**：唯读锁定开关，Agent 的工具清单里没有这个名字 |
| `mqttx_version` | 只读 | MQTTX CLI 版本，不连线 |
| `mqttx_help` | 只读 | CLI `--help`，不连线 |
| `mqttx_publish` | 写 | 向 broker 发布一则消息：QoS 0/1/2、MQTT 3.1.1/5.0/3.1，payload 上限 4096 字符 |
| `mqttx_subscribe_once` | 只读 | 订阅一个主题，收到消息或超时后返回；超时是正常结束 |
| `fd_version` | 只读 | 内附 fd CLI 版本，不扫描任何目录 |
| `fd_search` | 只读 | 在指定目录列出符合 pattern 的档案／资料夹；不读内容，结果上限 200、逾时上限 20s |
| `mbpoll_version` | 只读 | mbpoll CLI 版本，不连设备 |
| `mbpoll_help` | 只读 | CLI `-h`，不连设备 |
| `mbpoll_read_tcp` | 只读 | Modbus TCP 单次读取 FC1–FC4：slave、起始位址、数量、型别、逾时 |
| `mbpoll_read_rtu` | 只读 | 序列埠单次读取：baudrate／parity／databits／stopbits 可调；Windows 接受 COM3 |
| `mediamtx_version` | 只读 | MediaMTX CLI 版本，不启动 server |
| `mediamtx_help` | 只读 | CLI `--help`，不启动 server |
| `mediamtx_validate_config` | 只读 | `--validate-conf=<path>` 验证 .yml/.yaml；无效时回 `valid: false`，不抛错 |
| `mediamtx_list_paths` | 只读 | GET `/v3/paths/list`：名称、ready、来源、读者数、已接收位元组 |
| `mediamtx_get_path` | 只读 | GET `/v3/paths/get/<name>`：单一路径的即时状态 |
| `mediamtx_list_recordings` | 只读 | GET `/v3/recordings/list`：每条路径的录影分段 |
| `mediamtx_list_recording_files` | 只读 | 扫本机 `recordings/` 目录：文件名、起始时间、推算长度、大小与可播放的 `urlPath`；不依赖 MediaMTX 是否在跑 |
| `mediamtx_get_global_config` | 只读 | GET `/v3/config/global/get`：当前生效的全域设定 |
| `mediamtx_list_path_configs` | 只读 | GET `/v3/config/paths/list`：设定档里的路径定义 |
| `mediamtx_write_config` | **只给 Web** | 结构字段产生 YAML，只写 `data/mediamtx`（或 `MEDIAMTX_CONFIG_DIR`）；写入前验证、旧档保留 `.bak`、预设不覆写 |
| `addressbook_list_sites` | 只读 | 列出案場與統計（comId、BA／警報／訊框筆數、平板數） |
| `addressbook_get_site` | 只读 | 單一案場完整設定；mapping 全文在 structuredContent |
| `addressbook_search` | 只读 | 以子字串搜尋 BA／警報對照，可限定案場，分頁回傳 |
| `addressbook_save_site` | 写 | 新增或更新案場；預設不覆寫，需 `overwrite: true` |
| `addressbook_delete_site` | 写（破坏性） | 刪除案場；保留上一版 `.bak` |
| `addressbook_import` | 写（破坏性） | `merge`／`replace` 匯入；`dryRun` 可先預覽 |
| `addressbook_export` | 只读 | 匯出整本地址簿，供備份或環境比對 |
| `addressbook_reload` | 只读 | 丟掉記憶體副本，重新讀取可寫檔／內建檔 |
| `bacnet_version` | 只读 | bacwi／bacrp／bacepics 版本，不连设备 |
| `bacnet_help` | 只读 | 上述 CLI 的 `--help`，不连设备 |
| `bacnet_whois` | 只读 | 广播／定向 Who-Is（bacwi）：实例范围、等待 I-Am 时间 |
| `bacnet_read_property` | 只读 | bacrp ReadProperty：设备实例、物件型别／实例、属性、阵列索引 |
| `bacnet_epics` | 只读 | bacepics 物件／属性清单；可只列 Device 物件，输出上限 30000 字符 |
| `iperf3_version` | 只读 | iperf3 CLI 版本，不连设备 |
| `iperf3_help` | 只读 | `iperf3 --help`，不连设备 |
| `iperf3_client_test` | 写入流量 | 对已跑 `iperf3 -s` 的主机做 1–30 秒 TCP／UDP 量测：Mbps、重传、jitter／遗失率；可反向、平行 1–8、bitrateMbps 上限 100000 |
| `iperf3_loopback_test` | 写入流量 | 起只绑 127.0.0.1 的暂时 server，对 loopback 做 1–10 秒自我测试后关闭 |
| `ffprobe_version` | 只读 | ffprobe 版本，不连设备 |
| `ffprobe_help` | 只读 | `ffprobe -h`，不连设备 |
| `ffprobe_probe_stream` | 只读 | 探测 RTSP／HTTP 串流或本机影音档，回传编解码、解析度、帧率、取样率／声道、位元率与容器格式；URL 密码遮罩 |
| `ffprobe_probe_stream_json` | 只读 | 同上但回传原始 ffprobe JSON；超过 30000 字符会拒绝，密码遮罩 |
| `snmp_version` | 只读 | snmpwalk 版本，不连设备 |
| `snmp_help` | 只读 | `snmpwalk -h`，不连设备（exit 1 视为成功） |
| `snmp_system_info` | 只读 | snmpget 五个系统 OID：sysDescr／sysName／sysUpTime／sysLocation／sysContact |
| `snmp_get` | 只读 | snmpget 单一数字 OID；版本 1／2c、community 默认 public |
| `snmp_walk` | 只读 | snmpwalk 一棵 OID 子树；输出上限 30000 字符 |
| `esphome_version` | 只读 | ESPHome CLI 版本，不连设备 |
| `esphome_help` | 只读 | `esphome --help` 或单一子指令 `--help`；只显示用法，不执行子指令 |
| `esphome_config_validate` | 只读 | `esphome config --no-defaults` 验证 YAML（yamlContent 写暂存档或 configPath）；不编译／烧录 |
| `esphome_config_hash` | 只读 | `esphome config-hash` 计算设定 hash；不使用 `--show-secrets` |
| `nmap_version` | 只读 | Nmap 版本，不扫描 |
| `nmap_help` | 只读 | `nmap --help`，不扫描 |
| `nmap_interface_list` | 只读 | `nmap --iflist` 本机网卡与路由，不送探测量 |
| `nmap_list_targets` | 只读 | `nmap -sL -n` 展开私有 CIDR 目标清单（最多 /24、IPv6 /120），不送探测量 |
| `nmap_host_discovery` | 只读（送探测） | `nmap -sn -n` 区网存活主机探索；只接受私有／loopback／link-local CIDR |
| `nmap_port_check` | 只读（送探测） | `nmap -sT -Pn -n` 单一设备 TCP 埠检查；1–50 个埠、单 IP（或 /32、/128） |
| `go2rtc_version` | 只读 | go2rtc 版本，不启动服务 |
| `go2rtc_help` | 只读 | `go2rtc --help`，不启动服务 |
| `go2rtc_api_info` | 只读 | GET `/api`：版本、revision、RTSP 监听位址；baseUrl 只允许 loopback／私有 IP，默认 `http://127.0.0.1:1984` |
| `go2rtc_list_streams` | 只读 | GET `/api/streams`：已设定串流、producers／consumers；URL 密码遮罩 |
| `go2rtc_onvif_discover` | 只读 | GET `/api/onvif`：触发 ONVIF WS-Discovery（multicast），需在区网主机上执行 |
| `go2rtc_validate_config` | 只读 | 以只绑 127.0.0.1 的暂时 go2rtc 实例验证 streams（1–64 笔）；只接受 rtsp／rtsps／onvif／http／https，拒绝 exec／ffmpeg |
| `node_red_version` | 只读 | Node-RED CLI 版本，不连線 |
| `node_red_help` | 只读 | `node-red --help`，不連線 |
| `node_red_admin_help` | 只读 | `node-red admin --help`，不連線 |
| `node_red_diagnostics` | 只读 | GET `/diagnostics`：Node-RED／Node.js 版本、flows 状态与模块版本；baseUrl 只允许 loopback／私有 IP |
| `node_red_flows_summary` | 只读 | GET `/flows` 摘要：节点总数、tab 名称与型别计数，不返回节点属性 |
| `node_red_list_nodes` | 只读 | GET `/nodes`：已安装节点模块、版本、启用数与型别 |
| `node_red_validate_flows` | 只读 | 用只绑 127.0.0.1 的暂时 `--safe` 实例验证 flows（1–500 节点／1 MB）；检查重复 id 与缺失 wires |
| `node_red_get_flows` | 只读 | GET `/flows` v2：完整 flows 与 rev；密码类栏位遮罩，超过 200000 字符只回摘要 |
| `node_red_deploy_flows` | 控制（需 confirm） | POST `/flows`：先备份目前 flows 并带 rev；`deploymentType` full／nodes／flows／reload，1–2000 节点／5 MB |
| `node_red_add_flow` | 控制（需 confirm） | POST `/flow` 新增单一 tab；未带 `confirm=true` 只回预览 |
| `node_red_delete_flow` | 控制（需 confirm） | DELETE `/flow/:id` 删除 tab；未带 `confirm=true` 只回预览 |
| `node_red_trigger_inject` | 控制（需 confirm） | POST `/inject/:id` 触发 inject 节点；只允许 type=inject |
| `xknx_version` | 只读 | xknx 版本，不连線 |
| `xknx_help` | 只读 | xknx 主指令或子指令（group／group read／scan）`--help`，不执行子指令 |
| `xknx_scan_gateways` | 只读（UDP） | `xknx scan` 区网 KNX/IP 闸道探索；1–30 秒，可选私有 localIp（不带埠号） |
| `xknx_group_read` | 只读 | `xknx group read` 经私有 IP 闸道唯讀读取一个群组位址（1/2/3）与可选 DPT 型别；不写入 |
| `xknx_decode_dpt` | 只读 | 離線解码 DPT raw hex（最多 32 位元组），例如 9.001 0C1A → 21.0 °C |
| `xknx_parse_address` | 只读 | 離線解析群组位址（1/2/3）或个体位址（1.1.5）成原始 16-bit 值 |
| `mosquitto_version` | 只读 | Mosquitto 版本（取自 `mosquitto_sub --help`），不连 broker |
| `mosquitto_help` | 只读 | broker（`-h`）／sub（`--help`）／pub（`--help`）说明，不启动 broker |
| `mosquitto_test_config` | 只读 | 離線执行 `mosquitto -c <path> --test-config` 验证设定档，不启动 broker |
| `mosquitto_check_broker` | 只读 | 訂閱 `$SYS/broker/version` 一笔确认 broker 活着；host 只允许 loopback／私有／link-local IP |
| `mosquitto_broker_sys` | 只读 | 訂閱 `$SYS/broker/<sysSuffix>`（默认 #，1–50 笔）：用户端数、讯息量、运行时间等 |
| `mosquitto_subscribe_once` | 只读 | 訂閱一个 topic filter 收 1–20 笔（QoS 0–2、可 retained-only）；超时回 `timeout` |
| `mosquitto_topic_match` | 只读 | 離線检查 topic filter（+／#）是否比对到具体 topic，含 `$` 系统主题例外 |
| `ripgrep_version` | 只读 | 顯示本機 ripgrep 版本 |
| `ripgrep_search_text` | 只读 | 搜尋本機檔案內容，回傳相對路徑、行號與文字預覽 |

### 为什么 start 不阻塞

MCP 客户端的 `tools/call` 超时不可控（Claude Desktop 常见 60s，Cursor 更短），而扫 4096 个地址可能超过两分钟。同步等待会在部分客户端超时，且超时后任务仍在后台跑，客户端却以为失败。改用 jobId 轮询后，任何客户端都可靠：

```jsonc
// 1
{ "name": "netscan_start_scan", "arguments": { "target": "192.168.0.0/24", "ports": "22,80,443" } }
// → { "jobId": "scan-1", "status": "running", "total": 254, "pollIntervalMs": 1500 }

// 2 每 ~1.5s 一次，直到 status 不是 running
{ "name": "netscan_get_scan", "arguments": { "jobId": "scan-1", "waitMs": 2000 } }
```

## 扫描原理

浏览器不能开 raw socket，全部探测在主进程完成：

1. 对每个目标的每个端口发起 TCP 连接。连接成功 = 端口开放；收到 `ECONNREFUSED` = 主机有回应但端口关闭。两者都算「存活」，所以没有开放端口的设备也能被发现。
2. 扫描后读 OS 的 ARP 表（Windows `arp -a`，其他 `arp -an`）。同一 L2 段上防火墙静默丢包的设备会留下 ARP 项，这些以 `via: "arp"` 加入结果。
3. 对存活主机做有超时上限的反向 DNS。

限制：单次最多 4096 个地址、32 个端口；同时只允许一个扫描（第二次启动回 `scan-running`）。

## 测试

```bash
npm run typecheck   # tsc --noEmit（src + tests）
npm test            # 236 个用例，24 个文件
```

| 文件 | 覆盖 |
| --- | --- |
| `tests/scanner.test.ts` | 地址/端口/ARP 解析、真实 TCP 探测、ARP 补漏、中止 |
| `tests/core.test.ts` | 注册表、错误模型、JobManager（成功/失败/取消/超时/回收） |
| `tests/mcp.test.ts` | InMemoryTransport 走真实 JSON-RPC：tools/list、schema、isError、轮询流程、并发限制 |
| `tests/modbus-client.test.ts` | FC01–FC16 帧、例外码、超时、并发配线 |
| `tests/modbus-commands.test.ts` | 连线、切块读取、写入验证、watch、扫站号、唯读锁定 |
| `tests/modbus-types.test.ts` | 型别／字序／比例编解码与边界值 |
| `tests/mqttx.test.ts` | CLI 包装：参数、超时语义、失败映射、密码不外泄；有 vendor 执行档时跑 `--version` 冒烟 |
| `tests/fd.test.ts` | 注册、旗标映射、NUL 输出解析、截断、无效路径／副档名、逾时与失败映射 |
| `tests/mbpoll.test.ts` | 注册、TCP／RTU 旗标、输出解析、host／装置／数量验证、失败映射 |
| `tests/mediamtx.test.ts` | 注册、CLI 参数、设定档验证、产生器路径防护／验证／备份／覆写、停止／恢复快照与失败回滚、录像目录扫描与档案白名单、`/media/recordings` 的 Range／HEAD／穿越防护、API URL 与错误映射、帐密遮蔽、真实本机 HTTP 假 API |
| `tests/addressbook.test.ts` | 內建種子、搜尋分頁、CRUD、merge／replace／dryRun、上限、`.bak` 與來源切換 |
| `tests/bacnet.test.ts` | 注册、Who-Is／ReadProperty／EPICS 参数、EPICS 截断、验证与错误映射 |
| `tests/iperf.test.ts` | 注册、版本／说明、client 参数与 JSON 摘要、UDP／反向／平行、loopback 暂时 server 清理、错误映射 |
| `tests/ffprobe.test.ts` | 注册、URL 验证与遮罩、RTSP 参数、摘要解析、原始 JSON 上限、失败遮罩 |
| `tests/snmp.test.ts` | 注册、版本／说明、system／get／walk 参数、community 不外泄、输出截断与逾时映射 |
| `tests/esphome.test.ts` | 注册、ANSI 清除、子指令白名单、暂存档写入与清理、configPath 验证、失败映射 |
| `tests/nmap.test.ts` | 注册、私有目标限制、CIDR 正规化、主机探索、埠检查、逾时与错误映射 |
| `tests/go2rtc.test.ts` | 注册、API 私有位址限制与密碼遮罩、暂时实例验证、来源白名单、失败映射 |
| `tests/node-red.test.ts` | 注册、CLI 自检、baseUrl／逾时验证、API 唯讀查询、confirm 预览与执行、备份／rev／标头、safe-mode 验证、遮罩与错误映射 |
| `tests/xknx.test.ts` | 注册、版本／说明、闸道扫描参数、群组唯讀读取、DPT hex 清理与解码、地址解析与范围检查 |
| `tests/mosquitto.test.ts` | 注册、版本／说明、设定验证、私有 host／port／timeout／cafile、环境变数帐密与密码遮罩、$SYS／订阅逾时、topic 比对规则 |
| `tests/cli.test.ts` / `tests/fetch-tool.test.ts` | 外部 CLI 执行层、最小环境、二进制解析与 SHA256 下载验证 |
| `tests/transport.test.ts` | 真实 HTTP 端点、404、DNS rebinding（需裸 http 才能伪造 Host）、真实 stdio 子进程 |

## Modbus 模块的几个决定

- **连接是模块状态，不是进程全局**：与 netscan 的 `currentJobId` 同一层级。测试才能并行创建多个互不干扰的实例，面板与 Agent 也共用同一个 `service`。
- **一次一台设备**：连到同一个 `host:port` 时只切换站号，不重开 socket；换设备才断开重连。
- **死掉的 socket 会自动重开**，结果带 `reconnected: true` 说明「这次是重连后拿到的」，而不是假装什么都没发生。
- **保留插件的工具介面**：MCP 客户端看到单一 `modbus_poll`，透过 `action` 选择操作；Web 面板使用同一组底层命令处理器，不重复实现协议逻辑。
- **读取自动切块**：`read`／`dump` 超过 125（暂存器）或 2000（位元）就分次请求，超过 1024／2048 才截断并回 `truncated`。32 位型别的切块对齐到值宽，浮点数不会被切成两半。
- **写入可以证明**：`write` 的 `verify: true` 写完读回比对；要等状态收敛就用 `modbus_poll` 的 `watch` action。两者都失败时回 `verified: false` 或 `matched: false`，不会只说「已写入」。
- **面板沿用插件操作方式**：已存装置、连线后读取、单次读／开始停止轮询、保持暂存器逐列写入与位元切换、线圈逐点切换；切换資料表或型别时清除旧结果，避免对旧数据显示的值执行写入。
- **唯读锁定只给面板**：`modbus_set_guard` 声明 `expose: { mcp: false }`，所以 MCP 的工具清单里没有它。Agent 能自己解锁的话，这个锁就形同虚设。
- **输入暂存器／离散输入一律拒写**：DSH 版把 `kind: "input"` 的写回落到 holding 位址，容易误导；这里直接报 `invalid-parameter`。

## MQTTX 模块的几个决定

- **包 CLI，不重写协议**：MQTT 5 的属性和交握细节很多，直接包官方 MQTTX CLI 最省事，也与原来的预览版一致。核心只负责「找到执行档、跑、判读结果」。
- **执行档不进 git**：默认找 `vendor/mqttx/mqttx-cli-win-x64.exe`（macOS/Linux 对应文件名），该目录已 gitignore；换机器时从官方 release 放入，或用环境变量 `MQTTX_CLI_PATH` 指定位置。
- **子进程 stdin 一律 `ignore`**：继承 stdin 会让 CLI 读走 MCP 的 JSON-RPC 流，server 会无声结束——这是预览版实际踩过的 bug。
- **结束码不可靠**：MQTTX 连线失败时 exit code 仍可能是 0，所以 stderr 出现 `✖ Error` 或 `Error:` 一律视为失败。
- **`sub` 超时是正常结束**：回传等待窗口内收到的消息，用 `received`／`timedOut` 区分「没收到」与「连不上」；超时且 stderr 有错误标记时才报错。
- **预设 MQTT 3.1.1**：弱电现场多数网关／感测器兼容性最好；需要时用 `mqttVersion: "5.0"` 覆盖。
- **只做安全子集**：不包 `bench`、`simulate`、`update`、`check`；发布主题禁 `#`／`+`，payload 上限 4096；密码只传给 CLI，不进入回传值。
- **面板与 MCP 共用同一个包装**：`view-mqttx.js` 只负责画 broker、主题与等待时间；发布与订阅仍调用同一组 `mqttx_*` 命令。面板会记住 broker、主题与 QoS（localStorage），但**不存密码、不存讯息内容**。

## FD 模块的几个决定

- **只做名稱列舉，不讀內容**：`fd_search` 回傳路徑清單，不讀檔案內容，也不跟隨符號連結目錄。對 Agent 來說這是最低風險的檔案探索能力。
- **二進位由 automation 取得**：`npm run automate:fetch -- sharkdp/fd` 下載官方 Windows x64 zip、解壓、記 sha256；`vendor/` 已 gitignore，換機器重跑一次即可。
- **`--print0` 解析**：用 NUL 分隔結果，檔名含換行也不會切錯；pattern 前加 `--`，開頭是 `-` 的字串不會被當成旗標。
- **雙重上限**：結果預設 50、最多 200；總輸出 256 KB；逾時預設 10s、最多 20s。達到上限回 `truncated: true`，不假裝完整。
- **不包 `--exec` / `--list-details`**：前者會執行任意命令，後者會呼叫外部 `ls`。這兩個能力不屬於唯讀搜尋。
- **面板只畫參數**：`view-fd.js` 把模式、類型、深度、上限可視化，送出仍呼叫 `fd_search`；表單存 localStorage，結果不存。

## mbpoll 模組的幾個決定

- **只讀，永不帶寫入值**：四個工具固定加 `-1`（poll once），命令列不接受 writevalues；要寫入請用 Modbus 讀寫台（`modbus_poll`），那條路徑有讀回驗證與唯讀鎖。
- **與 Modbus 面板刻意重疊**：mbpoll 的價值是「跟設備手冊／現場工具說同一種語言」；Modbus 面板則是長連線、切塊、watch 的整合介面。兩者共用同一份現場，但用途不同。
- **`-t 4:float` 這種組合直接映射**：`dataType` 十二種（FC1–FC4 × int16／hex／int32／float 組合），後端組出 `-t <code>[:suffix]`；面板只提供有意義的組合。
- **驗證在跑 CLI 之前**：host 不准帶 scheme／斜線／空白；RTU 裝置只接受 `COM1–999` 或 `/dev/...`；`count` 上限 125、`timeoutSec` 上限 10，外層再多加 5 秒。
- **執行檔與 libmodbus**：預設找 `vendor/mbpoll` 下的執行檔，也可用 `MBPOLL_BIN` 指定；Windows 版需要 libmodbus DLL 時，用 `MBPOLL_LIB_DIR` 指向它的資料夾（會併進 `LD_LIBRARY_PATH`）。
- **常見失敗有對應代碼**：`Connection refused` → `connect-failed`；外層逾時 → `timeout`；Linux 序列埠權限不足 → hint 提示加入 `dialout` 群組。
- **面板分 TCP／RTU 兩張表單**：各自記住 host／device 與序列參數；讀取值以 raw register 呈現，工程單位換算仍以設備手冊為準。

## MediaMTX 模組的幾個決定

- **CLI 自我檢查與 API 查詢分開**：版本、`--help`、設定檔驗證只讀本機檔案與執行檔，不需要 server 在跑；只有 `list_*`／`get_*` 需要 Control API。
- **設定檔驗證不丟錯**：檔案格式不對或不存在，會在跑 CLI 前以 `invalid-parameter`／`not-found` 擋下；CLI 判斷內容無效時則回 `valid: false` 與原始輸出，讓呼叫端自己決定怎麼處理。
- **MCP 端點只用 HTTP GET**：掛在 MCP 上的 v3 工具全部唯讀，不碰 PTZ；唯一會改動執行期狀態的是面板限定的停止／恢復（見下一條）。`apiAddress` 只接受 `host:port`（可帶 `[::1]`），帶 scheme、路徑或空白一律拒絕，避免 SSRF 式的寫法。
- **帳密一定遮蔽**：來源 URL 可能夾帶攝影機帳密，API 回傳在離開模組前會把 userinfo 換成 `***:***`；全域設定與路徑設定比照辦理。需要真實值時請直接讀本機 `mediamtx.yml`。
- **預設 `127.0.0.1:9997`**：MediaMTX 的 Control API 預設關閉，需在設定檔開 `api: true`；連不上時的錯誤訊息會提示這一條。
- **執行檔解析**：`MEDIAMTX_BIN` → `vendor/mediamtx` 深層搜尋 → PATH；只跑 `--version`／`--help`／`--validate-conf`，不啟動 server、不執行升級檢查。
- **設定產生器只給面板**：`mediamtx_write_config` 不掛 MCP，Agent 看不到；它只接受結構化欄位（日誌等級、API／RTSP 位址、傳輸方式、paths），不接收任意 YAML。檔名只能是單純的 `.yml`／`.yaml`，寫入位置固定在受管目錄 `data/mediamtx`（可用 `MEDIAMTX_CONFIG_DIR` 覆寫），不能帶路徑或跳出目錄。
- **先驗證再替換**：產生器先在受管目錄寫暫存檔，跑 `--validate-conf`；通過才 rename 到目標。既有檔預設拒絕，明確帶 `overwrite` 才替換，並先把舊檔複製成 `.bak`；驗證失敗不留下目標檔或暫存檔。
- **停止／恢復只給面板**：`mediamtx_stop_path`／`mediamtx_resume_path` 不掛 MCP。停止時先 GET 路徑設定快照（含原始來源，只存伺服器記憶體、絕不回傳），再 DELETE 執行期路徑——MediaMTX 斷開來源，該路徑的錄影也停；恢復把快照原樣 POST 回 `v3/config/paths/add`。兩者只影響本次 MediaMTX 執行，重啟後以設定檔為準；刪除失敗時會丟棄剛存的快照，避免恢復時接回半套狀態。
- **回放走磁碟掃描，不走 API**：MediaMTX v1.22.1 沒有 `readRecordings`，`GET /v3/recordings/list` 也只列「目前仍設定中且開著錄影」的路徑——路徑被停止或改名後，檔還在硬碟卻查不到。因此 `mediamtx_list_recording_files` 直接掃 `recordings/`（可用 `MEDIAMTX_RECORDINGS_DIR` 覆寫），只認 MediaMTX 預設檔名範本 `%Y-%m-%d_%H-%M-%S-%f_%z`，解析不出時間的檔案一律略過；長度用同一路徑下一片的起點推算，最新一片（可能還在錄）為 `null`。
- **媒體端點只開一個口子**：`GET／HEAD /media/recordings/<path>/<file>.mp4` 由面板自己服務，支援 `Range`（206／416／`Accept-Ranges`）讓 `<video>` 能拖進度。檔案路徑必須經 `resolveRecordingFile`：目錄名與檔名都要符合白名單、解析後仍需在錄影根目錄內，並用 `realpath` 檢查擋下符號連結與目錄穿越；不提供列目錄，也不服務錄影以外的任何檔案。沒設定錄影目錄時這個路由完全不掛。
- **面板一次畫六塊**：CLI 自檢、設定檔驗證、設定產生器、唯讀查詢、串流預覽、錄影回放；查詢結果依端點渲染成表格（paths／recordings／path configs）或 JSON（單一路徑／全域設定）。
- **預覽是 iframe，不是播放器實作**：面板用 iframe 嵌入 MediaMTX 內建的 WebRTC 播放頁（預設 `http://127.0.0.1:8889/<path>/`），自己不轉碼、不代理、不錄製；影像能力完全取決於 MediaMTX 的 `webrtc` 設定與該路徑是否 ready。
- **WebRTC 不收 B-frame**：MediaMTX 的 WebRTC 播放不支援含 B-frame 的 H.264，Wowza 公開測試流即屬此類，預覽會黑畫面並在日誌寫明；實際攝影機多為 baseline／main profile 可正常播放，HLS（`:8888`）不受此限。面板與教學頁都標註了這點。
- **公開測試串流預填兩條**：設定產生器的路徑列預填 `ucsd-plaza`、`vaison-romaine`；兩條都是 Axis 攝影機的 baseline H.264，2026-12-13 以 MediaMTX v1.22.1 實測 ready，WebRTC 預覽可播。公開流可能隨時失效，用不到就按「移除」。

## 地址簿模組的幾個決定

- **內建當種子，可寫副本當工作檔**：讀取順序是 `ADDRESS_BOOK_FILE` → `data/address-book.local.json` → 內建 `data/address-book.json`；寫入永遠只寫可寫副本，內建檔不會被改動。例外的部署方式（外部檔案）用 `ADDRESS_BOOK_FILE` 指定。
- **原子寫入與 `.bak`**：先寫 `*.tmp` 再 rename，成功前不覆蓋舊檔；上一版複製成 `.bak`。同一 store 的變更走 promise 佇列，兩個請求同時寫不會互相蓋掉。
- **Zod 補預設，匯入可以只填部分欄位**：缺漏的 `intercom` 子欄位、`publicAlarms`、`baMapping` 都補空值；`baMapping` 的值必須是非負整數。整體上限（100 案場、每場 20,000 mapping）在寫入前檢查。
- **摘要與全文分開**：`addressbook_list_sites` 只回統計，`addressbook_get_site` 的完整 mapping 放在 structuredContent；文字 render 只給摘要，避免把 1,260 筆警報對照整包塞進 Agent 的上下文。
- **破壞性操作有標記**：`delete`／`import` 帶 `destructiveHint`，匯入支援 `dryRun`；MCP 客戶端與 Web 面板都能在執行前要求確認。內建檔本身還是最後一道保險。
- **面板以案場為單位**：左側清單、右側五個分頁（摘要／BA／警報／測試訊框／原始 JSON）；mapping 先在前端篩選、最多渲染 300 列，完整內容留在 JSON 分頁。匯出用瀏覽器下載，匯入提供預覽與套用兩個按鈕。

## BACnet 模組的幾個決定

- **只包唯讀 CLI**：`bacwi`（Who-Is）、`bacrp`（ReadProperty）、`bacepics`（EPICS）三支，刻意不包 `bacwp`（WriteProperty）或任何寫入／控制工具。模組層沒有任何寫入能力，不是靠參數開關隱藏。
- **參數與 2026-12-13 的 Python server 對齊**：工具名、`mac`／`dnet`／`interface`／`localPort`／`timeoutSec` 欄位、物件型別與屬性的「名稱或數字」雙格式，以及 `totalDevices`、`truncated` 等輸出欄位都保持一致，方便兩邊替換。
- **執行檔解析順序**：`BACNET_BIN_DIR` → `vendor/bacnet`（遞迴找 build 目錄）→ PATH；Windows 會先試 `bacwi.exe` 等。這台機器沒有預編譯的 Windows binary，需自行用 CMake 編譯 bacnet-stack 1.8.0，再把 `BACNET_BIN_DIR` 指向 build 目錄；找不到時錯誤訊息會直接提示這兩條路徑。
- **介面與本機埠只走環境變數**：`BACNET_IFACE`／`BACNET_IP_PORT` 在 spawn 前併入環境，不寫進命令列字串；本機 47808 被占用時改 `localPort` 即可。
- **`bacrp` 沒有等待旗標**：它會重試到自己放棄或外層逾時，所以 `timeoutSec` 是唯一的上限（1–30 秒）；逾時回 `timeout`，權限不足（UDP send denied）回 `protocol-error` 並提示防火牆／介面。
- **直連 IP 自動補 `--dnet 0`**：Windows 的 1.8.0 建置在只給 `--mac` 時會等到 TSM timeout；`read_property`／`epics` 在沒有明確 dnet 時補上 0（CLI 文件定義 0＝本地連線），使用者指定的 dnet 仍然優先。此行為已用本機 `bacserv` 模擬設備驗證（Who-Is 找到 12345、ReadProperty 讀回 `"SimpleServer"`、EPICS 列出 Device 物件）。`bacepics` 的本機埠只走 `BACNET_IP_PORT` 環境變數，不帶 `-p`：實測 `-p` 會讓後續要求對不上而卡到內建 10 秒 APDU timeout。
- **EPICS 一律截斷**：輸出超過 30000 字元就截斷並標 `truncated: true`、`totalChars`；完整清單請縮小 `deviceOnly` 範圍或直接用 CLI，避免把整包物件樹塞進 Agent 上下文。
- **面板分四個頁籤共用一組連線參數**：MAC／dnet／介面／本機埠／逾時只填一次，Who-Is、ReadProperty、EPICS、CLI 檢查共用；掛載時靜默跑 `bacnet_version`，CLI 未就緒只在狀態列提示，不讓整個面板失敗。

## iperf3／ffprobe／SNMP／ESPHome／Nmap／go2rtc 模組的幾個決定

- **共用 CLI 外殼**：六個模組都走 `src/core/tool-cli.ts`（`ToolCli`、`cliFailure`、`limitText`），執行檔解析順序一律是模組 `*_BIN` 環境變數 → `.tools/<slug>/` → PATH；子程序環境用 `minimalChildEnv()`，不繼承宿主 token 或敏感變數。
- **iperf3 只做限時量測**：client 秒數 1–30、loopback 1–10、平行串流 1–8、bitrate 上限 100000 Mbps；host 不接受 `-` 開頭或空白。loopback 只起 `iperf3 -s -1` 暫時 server、client 固定連 `127.0.0.1`，結束一定回收子程序；量測摘要有解析才回成功，JSON `error` 轉 `connect-failed`。
- **ffprobe 一律唯讀且遮罩密碼**：只接受 rtsp／rtsps／http／https／file 或本機路徑，逾時 1–60 秒；`rtspTransport` 只影響 RTSP(S)。摘要與錯誤輸出都會把 URL 密碼換成 `***`；原始 JSON 模式在序列化超過 30000 字元時直接拒絕，避免悄悄截斷成無效 JSON。
- **SNMP 沒有 snmpset**：只包 `snmpget`／`snmpwalk`，版本限 1／2c（不支援 v3），community 只作 argv 傳入、不出現在結果或摘要；OID 只接受數字格式且去前導點。系統資訊一次查五個系統 OID，walk 逾時比 get 多 25 秒、輸出上限 30000 字元；文字含 timeout／no response 轉 `timeout`。
- **ESPHome 不編譯也不讀密鑰**：只提供 version、`--help`、`config --no-defaults`、`config-hash`；子指令說明走白名單且只執行 `<command> --help`，不執行該子指令。`yamlContent` 會寫入系統暫存目錄、以該目錄為 cwd 執行後立即刪除；`configPath` 必須存在且為 `.yaml`/`.yml`。輸出清除 ANSI 控制碼，不使用 `--show-secrets`。
- **Nmap 安全限制寫死**：目標只接受私有／loopback／link-local IP 或 CIDR，範圍最大 /24（IPv4）／/120（IPv6）；`nmap_port_check` 只接受單一 IP（或 /32、/128）與 1–50 個埠。只提供 `-sL`、`-sn`、`-sT -Pn -n` 子集，不提供 UDP、OS／版本偵測、NSE 腳本或輸出檔；目標會正規化成網路位址（例如 `192.168.1.5/24` → `192.168.1.0/24`），不帶斜線時維持單一 IP。
- **go2rtc 只連私有位址且不控制設備**：API 查詢的 `baseUrl` 必須是 http(s) + loopback／私有／link-local IP（不接受主機名稱），預設 `http://127.0.0.1:1984`；錯誤與回應中的 URL 密碼遮罩。`go2rtc_validate_config` 只接受 `rtsp`／`rtsps`／`onvif`／`http`／`https` 來源（拒絕 `exec`／`ffmpeg` 等可執行指令），以只綁 `127.0.0.1` 的暫時實例驗證設定，查完即關閉，不拉流也不提供 PTZ／寫入。

## Node-RED／xknx／Mosquitto 模組的幾個決定

- **Node-RED 控制一律 confirm 閘門**：`node_red_deploy_flows`／`node_red_add_flow`／`node_red_delete_flow`／`node_red_trigger_inject` 未帶 `confirm: true` 只回預覽（差異摘要、即將刪除的 tab 或 inject 節點），不呼叫寫入 API。部署前先把目前 flows 寫到備份目錄（`NODE_RED_BACKUP_DIR`，預設 `~/.node-red-mcp-backups`，檔名 `flows-backup-YYYYMMDD-HHMMSS.json`），POST 時帶 GET `/flows` v2 取得的 `rev` 與 `Node-RED-Deployment-Type` 標頭，避免覆蓋同時發生的修改。
- **Node-RED 遮罩與 safe-mode 驗證**：`password`／`passwd`／`secret`／`token`／`credential`／`api_key`／`private_key` 等 truthy 欄位遮罩為 `***MASKED***`；`node_red_validate_flows` 啟動只綁 `127.0.0.1`、`--safe --no-telemetry` 的暫時實例，用隨機 free port，查完一定關閉並刪除暫存目錄。**注意**：把 `node_red_get_flows` 的遮罩結果原樣部署回去，會把密碼變成字面 `***MASKED***`，部署前務必補回真值。
- **Node-RED 執行檔與 runtime 正規化**：解析順序 `NODE_RED_BIN` → `.tools/node-red/`（`node_modules/node-red/red.js` 等）→ PATH；`.js` 入口用 `process.execPath` 執行，`.cmd`／`.bat` 找不到 sibling `red.js` 時才交給 `ComSpec /d /s /c`。API `baseUrl` 只接受 http(s) + IP（loopback／私有／link-local），會重建 scheme／host／port 並丟掉帳密與路徑；token 只從環境變數 `NODE_RED_TOKEN` 讀取。
- **xknx 維持唯讀**：只包 version／help／scan／group read／decode／parse，刻意不提供 group write 或 monitor；`group read` 只送讀取請求。gateway 只接受私有 IP（可帶埠號），scan 的 localIp 不帶埠號；群組位址範圍主 0–31／中 0–7／子 0–255，個體位址區域 0–15／線路 0–15／設備 0–255。DPT 解碼與版本透過同環境 Python（`XKNX_BIN` 相鄰的 python 或注入 `pythonPath`）呼叫 `xknx` 套件，解碼前在 TS 先驗證 hex 為偶數長度、最多 32 位元組。
- **Mosquitto 只訂閱不發佈**：沒有發佈工具，`mosquitto_pub` 只用於 `mosquitto_help` 顯示說明。broker 只接受 IP 位址的 loopback／私有／link-local 位址；帳密只讀環境變數 `MOSQUITTO_USERNAME`／`MOSQUITTO_PASSWORD`，不經呼叫參數、不寫入結果。任何 `ToolboxError`（尤其 `runTool` 逾時錯誤的 `details.args` 可能含 `-P <password>`）與命令輸出都會先做密碼遮罩。`mosquitto_subscribe_once` 遇 exit 27 或輸出只剩 `Timed out` 轉成 `timeout`；`mosquitto_broker_sys` 的 `sysSuffix` 先過 `[A-Za-z0-9/._\\-+#]{1,128}` 再驗 topic filter。
- **三個模組的測試注入點**：Node-RED 可注入 `runner`／`validator`／`fetcher`／`token`／`backupDir`／`now`；xknx 可注入 `runner`／`pythonPath`；Mosquitto 可注入 `runner`／`env`。`.tools/` 目錄已 gitignore，執行檔不放進版控。

## ripgrep 文字搜尋

`ripgrep` 可離線搜尋日誌、設定檔和原始碼，授權為 MIT 或 Unlicense。執行檔依序從 `RIPGREP_BIN`、專案的 `.tools/ripgrep/rg.exe`（macOS／Linux 為 `rg`）與 `PATH` 尋找。可從 [ripgrep 官方發行頁](https://github.com/BurntSushi/ripgrep/releases) 取得可攜版。

呼叫 `ripgrep_search_text` 時，傳入本機檔案或目錄與搜尋文字，例如 `{"path":"src","pattern":"defineCommand","maxResults":10}`。預設使用字面比對並區分大小寫。可設定 `regex: true` 使用正規表示式，或設定 `ignoreCase: true` 忽略大小寫。遞迴搜尋遵循忽略規則，並跳過隱藏項目及符號連結。

搜尋預設回傳最多 50 行，上限 200 行。每行預覽最多 500 字元，截斷時附 `textTruncated`。若搜尋逾時或子程序輸出超過上限，可縮小搜尋目錄或使用更精確的樣式。

## 自动收錄候選 CLI

`automation/` 是「每天找一個實用、開源、免登入的 CLI」的確定性管線：

```bash
npm run automate:discover                 # 匿名搜尋 GitHub，寫 automation/reports/<date>.md|json
npm run automate:fetch -- sharkdp/fd      # 下載今日報告中的候選，釘版本並記 sha256
npm run automate:status                   # 已收錄工具與最新報告
```

規則（`automation/policy.mts`）：

- 優先 Agent 通用工作能力：PDF／OCR、試算表／CSV、語法與設定驗證、文件／版本比對、重複檔案辨識、檔案中繼資料及完整性檢查；九組針對性搜尋，星數至少 100，依類別交錯挑選候選。
- 搜尋只讀公開 GitHub metadata；工具仍需人工／Agent 核對官方授權與 release，確認無需帳號及可離線使用；同功能不重複整合。
- 只包裝明確的唯讀、限量查詢／檢查功能（不批次刪除、移動或覆寫檔案）；60 MiB 資產上限同時在探索與下載階段檢查。
- `npm run automate:discover -- --refresh` 可依新政策重新檢查先前拒絕的候選及 release，仍遵守原本准入限制。

- 授權白名單：MIT / Apache-2.0 / BSD / ISC / MPL-2.0 / Unlicense 等；GPL 系列只進報告。
- 只收 Windows x64 **可攜** asset（zip / tar / 單一 exe）；installer、msi、deb、rpm 一律拒絕。
- 排除互動式／TUI、需要登入或 API key、以及 benchmark、測試執行器、服務與雲端類工具。
- 一天最多一個模塊；下載後只做 `--version` / `--help` 冒煙，不自動執行其他子命令。
- 模塊生成、測試與分支提交是下一步的人工／Agent 工作；管線不直接改 `master`。

## 加一个模块

1. 建 `src/modules/<name>/`：`scanner.ts`（或等价的核心逻辑，不碰传输）+ `commands.ts`。
2. 在 `commands.ts` 里用 `defineCommand()` 声明工具，名字一律 `<name>_<动作>_<对象>`，**必须带前缀**（所有模块共用一个命名空间）。
3. 在 `src/modules/index.ts` 里 `createXxxModule()` → `registry.register(...)`。
4. 若某个命令只能给其中一侧用（例如面板专属的开关），加 `expose: { mcp: false }` 或 `{ web: false }`；适配层用 `registry.listFor('mcp' | 'web')` 过滤，不要各自判断。
5. 写测试。MCP 与 HTTP 两侧不用改任何代码。

**工具粒度原则**：每个模块 3~6 个工具；資料維護類（如地址簿）可到 8 個，但每個都要有明確用途。Agent 需要的是「能力」，不是「API 全集」——純 UI 操作不必暴露给 Agent，摊平几十个工具会直接拉低选择准确率。

## 未做的部分

- **Web 前端**：`/api/commands` 与十七个面板（`view-addressbook.js`、`view-netscan.js`、`view-fd.js`、`view-modbus.js`、`view-mbpoll.js`、`view-mqttx.js`、`view-mediamtx.js`、`view-bacnet.js`、`view-iperf3.js`、`view-ffprobe.js`、`view-snmp.js`、`view-esphome.js`、`view-nmap.js`、`view-go2rtc.js`、`view-node-red.js`、`view-xknx.js`、`view-mosquitto.js`）已实现；中央教学页（`guides.js` + `view-guide.js`）覆盖十七个模块，但另新增四個弱電診斷面板與其教學，使用共用參數 JSON 編輯器。
- **鉴权**：本地单用户场景不需要；若要远程部署，必须在 HTTP 层加 OAuth 2.1 或 token 校验。
- **其他模块**：serial-485 / 案场检查器等可按同一模式迁移。

## ast-grep 程式碼結構搜尋

[ast-grep 0.51.3（MIT）](https://github.com/ast-grep/ast-grep/releases/tag/0.51.3) 可離線依語法樹搜尋程式碼，不需帳號或 API key。Windows 可透過收錄管線安裝：npm run automate:fetch -- ast-grep/ast-grep。也可將執行檔放入 .tools/ast-grep 或指定 AST_GREP_BIN。

- ast_grep_version：讀取 CLI 版本。
- ast_grep_search：輸入 path、pattern、language，選填 maxResults（預設 30，上限 100）。例如搜尋 TypeScript 檔案中的 console.log($ARG)；language 為 typescript。
- 回傳檔案相對路徑、1-based 起訖行列（結束位置為不包含的邊界）及最多 1000 字的匹配文字。10 秒逾時與輸出大小上限；大量匹配請縮小搜尋範圍。
- 只讀搜尋，固定 JSON 輸出，不提供 rewrite、interactive、update-all 或原生自訂語言執行。遵循 ast-grep 預設忽略規則，不遞迴追蹤符號連結。
- 共用命令註冊表，MCP 與 Web API 同步支援。

### yq (v4.55.1)
- Upstream: https://github.com/mikefarah/yq/releases/tag/v4.55.1 (MIT).
- Install through the accepted automation report: `npm run automate:fetch -- mikefarah/yq`.
- `yq_version`: installed CLI version. `yq_read`: read a local YAML/JSON file as JSON documents, optionally selecting a path such as `["devices",0,"name"]`. No arbitrary expressions or write-back. File and output limits: 256 KiB; timeout: 10 seconds. Environment and file expression operators are disabled.
- Example MCP input: `{"path":"C:/demo/config.yaml","format":"yaml","pathSegments":["devices",0,"name"]}`. YAML files may contain multiple documents; results are returned in file order. The same commands are available through the shared Web API.
- Binary location: pinned `vendor/yq/v4.55.1/yq_windows_amd64.exe`, `.tools/yq/`, or set `YQ_BIN`. No account or network access is needed for use.

### Dasel (v3.12.1)
- [Official release](https://github.com/TomWright/dasel/releases/tag/v3.12.1), MIT; accepted Windows x64 release via `npm run automate:fetch -- TomWright/dasel`.
- `dasel_version` reports the installed version. `dasel_csv_check` accepts CSV text and 1–4 exact compound-key headers; example: `{"csvText":"bus,station,point\nA,01,003\nA,01,003\nB,01,003","keyColumns":["bus","station","point"]}`.
- Groups duplicate nonblank keys by exact string values, preserving leading zeros and separate buses; reports blank-key data record numbers. Unique plain headers required; quoted field values supported. Data record indices are 1-based (not physical line numbers).
- Fixed offline CSV-to-JSON conversion; no arbitrary expressions, paths, network or write-back. 256 KiB input, 512 KiB CLI output, 2000 rows, 10-second timeout; up to 100 groups/indices returned with full counts and truncation flag. Uses existing shared MCP/Web commands. Binary under `vendor/dasel/v3.12.1/dasel_windows_amd64.exe`, `.tools/dasel/`, or `DASEL_BIN`.


### Xan (0.61.0)
- [Official release](https://github.com/medialab/xan/releases/tag/0.61.0), Unlicense OR MIT; policy-approved Windows x64 ZIP fetched via `npm run automate:fetch -- medialab/xan`. Official published and companion SHA-256: `5f7bef4dcffbfb3a3a937ac180ed76cdf966cb13647251beffddb84d01c1ae54`. [MIT notice](https://github.com/medialab/xan/blob/0.61.0/LICENSE-MIT) and [Unlicense](https://github.com/medialab/xan/blob/0.61.0/UNLICENSE) retained alongside the local binary.
- `xan_version` reads the installed CLI version. `xan_csv_compare` compares two CSV texts by 1–4 exact compound-key headers (e.g. bus, station, point), preserving leading zeros, case and quoted cell values. Same unique column set required; columns may be reordered. UTF-8 BOM supported; blank/duplicate keys, malformed CSV and schema mismatch rejected.
- Uses fixed offline full outer join with opaque exact-key tokens; the CLI scratch file contains only tokens and record indices and is removed. Returns left-only, right-only, changed columns and unchanged counts; row numbers are 1-based data record indices, not physical lines. Left-only/right-only means file differences, not proof of installation/removal without confirmed equivalent export scope.
- 256 KiB per input (Web API enforces a 256 KiB combined JSON request limit), 2000 data rows, 128 columns, 10-second CLI timeout; up to 100 results per difference category with full counts and truncation flag. No user paths, arbitrary queries, network or original-file changes. Shared MCP/Web registry. Binary under `vendor/xan/0.61.0/xan.exe`, `.tools/xan/`, or `XAN_BIN`.

## 2026-12-27 弱電工具包整合（手動任務）

已讀取 Vic 提供的 13 組（2026/12/14–26）Python 參考工具，重用相同架構的 9 組既有模組：iperf3、ffprobe、net-snmp、ESPHome、Nmap、go2rtc、Node-RED（含既有操控版）、XKNX、Mosquitto。新增 **4 個 TypeScript 模組、37 個唯讀命令**；共用 MCP / Web API 登錄及 Web 四個診斷面板，保留既有操作。沒有執行附件 Python、安裝系統驅動或複製現場資料。

| 模組 | 工具與用途 |
| --- | --- |
| TShark | tshark_version/help/list_interfaces/list_protocols/pcap_summary/read_pcap/weak_current_scan/expert_info/check_filter：只分析已儲存且授權的封包，不擷取、注入或解析任意 payload。 |
| OPC UA | opcua_version/help/discover/server_info/browse/read/resolve_path/subscribe_once/parse_nodeid：節點樹、品質碼、時間戳及有界唯讀訂閱。 |
| Zigbee2MQTT | z2m_about/validate_config/bridge_state/bridge_info/list_devices/list_groups/availability/device_state/parse_topic：設定檔靜態檢查與固定主題訂閱，無 publish。 |
| ONVIF | onvif_about/parse_discovery/check_endpoint/system_datetime/device_info/capabilities/profiles/stream_uri/snapshot_uri/ptz_status：固定 SOAP Get*，Media v1、WS-Security PasswordDigest、禁止導向或 DTD，遮罩 URI 憑證。 |

### 安裝及安全界線

- TShark 5.0.1 使用 [Wireshark 官方可攜版](https://www.wireshark.org/download/win64/) 。本機已將 App/Wireshark 解出於 Git 忽略的 .tools/tshark/portable/App/Wireshark，官方 SHA-256 d27292221b0135bd4749e7b3ccb0d3527927d14d096154fdf5135f71825e1790 與 Wireshark Foundation Authenticode 簽章均吻合。GPL-2.0-or-later 外部工具、不隨本 MIT 專案散布；不是每日自動發現白名單新增，既有每日政策不變。其他電腦可自行安裝官方 Wireshark/TShark，或以 TSHARK_BIN / CAPINFOS_BIN 指定可用檔案；離線讀檔不需安裝 Npcap。僅接受本地 pcap/pcapng、有效檔頭、最多 100 MiB，輸出數量／位元組上限；範例 `{"pcapPath":"C:/demo/sample.pcap","displayFilter":"modbus","fields":["frame.number","modbus.func_code","modbus.regval_uint16"]}`。
- OPC UA 使用 node-opcua-client 2.198.5，執行獨立有界 worker。None 僅匿名。正式 endpoint 建議 Basic256Sha256 SignAndEncrypt；OPCUA_PKI_DIR 由現場管理者預先配置可信憑證，若須帳密用環境變數 OPCUA_USERNAME / OPCUA_PASSWORD，未信任／無加密的連線不送密碼。禁止寫入、method call、公網或任意主機名。Read 狀態不等於現場動作結果。
- Zigbee2MQTT 使用 mqtt 5.18.1、yaml 2.9.1；固定診斷 topic 不發佈。Z2M_MQTT_USERNAME/PASSWORD 只由環境讀取；非 loopback 帳密須 TLS。設備狀態僅回傳允許的常用欄位；無 retained／新訊息不代表 offline。Availability 預設只收單層裝置名。
- ONVIF 使用 saxes 6.0.0 解析有界 XML，阻擋 DTD/ENTITY、限制深度、私有 IP 且禁止 redirect。ONVIF_USERNAME/PASSWORD 由環境變數讀取。GetSystemDateAndTime 初始探測不送帳密；其他 Get 操作可送 PasswordDigest。HTTPS 依系統信任設定。Media2-only、HTTP Digest-only 或個別廠商差異需相容工具。未下載影像或連實際攝影機。
- 網路命令限使用者已授權的測試／案場端點。範例使用本地合成封包、loopback MQTT、SOAP 與 OPC UA 測試伺服器，不碰實際設備。PCAP 可能含憑證與隱私，不應轉傳給不適當讀者。
- 參考官方資料：[TShark 手冊](https://www.wireshark.org/docs/man-pages/tshark.html)、[NodeOPCUA client](https://github.com/node-opcua/node-opcua/tree/master/packages/node-opcua-client)、[Zigbee2MQTT MQTT Topics](https://www.zigbee2mqtt.io/guide/usage/mqtt_topics_and_messages.html)、[ONVIF specifications](https://www.onvif.org/profiles/specifications/)。
