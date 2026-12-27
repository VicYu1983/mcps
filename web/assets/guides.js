/**
 * 使用教學內容。
 *
 * 每個模組一份：概觀、前置條件、面板逐步操作、MCP 範例、排錯、安全界線。
 * 內容以實際的 input schema 為準；改命令參數時，這裡也要一起改。
 * 範例只示範安全、唯讀或低風險的呼叫；寫入類範例一律標明後果。
 */

export const GUIDE_STORE_KEY = 'mcps.guide.selected';

export const GUIDE_ORDER = [
  'addressbook',
  'netscan',
  'fd',
  'modbus',
  'mbpoll',
  'bacnet',
  'mqttx',
  'mediamtx',
  'iperf3',
  'ffprobe',
  'snmp',
  'esphome',
  'nmap',
  'go2rtc',
  'node-red',
  'xknx',
  'mosquitto',
  'tshark',
  'opcua',
  'z2m',
  'onvif',
];

export const GUIDES = {
  addressbook: {
    icon: 'ADR',
    prefix: 'addressbook_',
    title: '案場地址簿',
    tagline: '內建＋外部覆寫的案場設定，可搜尋、匯入與匯出',
    overview:
      '地址簿把每個案場的 comId、BA 點位對照、警報對照與測試訊框集中成一份 JSON。' +
      '讀取優先序固定：ADDRESS_BOOK_FILE（若設定）→ data/address-book.local.json（面板寫入的位置）→ 內建的 data/address-book.json。' +
      '寫入永遠只落在可寫檔，內建檔不會被改；每次寫入前都會保留一份 .bak。',
    prerequisites: [
      '不需要任何外部 CLI；模組直接讀寫 JSON 檔。',
      '想改讀其他檔案時，設定環境變數 ADDRESS_BOOK_FILE（絕對路徑最保險）。',
      '預設寫入位置是 data/address-book.local.json；第一次儲存時若不存在會自動建立。',
      '單一檔案最多 100 個案場；單一對照表最多 20000 筆。',
    ],
    steps: [
      {
        title: '先列出案場',
        body: '開啟面板後會自動載入清單，每一列顯示 comId、BA 點位數、警報對照數與測試訊框數。若清單是空的，確認資料檔位置與 ADDRESS_BOOK_FILE 是否指到預期檔案。',
      },
      {
        title: '搜尋單一點位',
        body: '搜尋框以子字串、不分大小寫比對；scope 可選 ba（點位代碼 ↔ 索引）、alert（DI/DO ↔ B code）或 both。留空案場名表示搜尋全部案場。',
      },
      {
        title: '新增或修改案場',
        body: '儲存時預設「不覆蓋」既有案場；要更新同名的既有案場必須勾選覆蓋。欄位會先驗證再寫入，空白的選填欄位會補成空預設值。',
      },
      {
        title: '匯入前先預演',
        body: '匯入支援 merge（預設，新增並更新同名案場）與 replace（整本取代，未出現在輸入中的案場會被移除）。replace 之前務必先開 dryRun 預演，或先匯出備份。',
      },
      {
        title: '匯出與重載',
        body: '匯出會回傳目前實際生效的整本內容，適合備份或比對環境。若有人手動改了檔案，用重載丟掉記憶體副本、重新從磁碟讀取。',
      },
    ],
    examples: [
      {
        tool: 'addressbook_list_sites',
        note: '列出所有案場與統計數字',
        input: {},
      },
      {
        tool: 'addressbook_search',
        note: '在全部案場的 BA 對照中找「A101」',
        input: { query: 'A101', scope: 'ba', limit: 50 },
      },
      {
        tool: 'addressbook_import',
        note: '先預演 replace，確認會增修刪哪些案場（不寫檔）',
        input: {
          mode: 'replace',
          dryRun: true,
          sites: {
            範例案場: {
              comId: 'C001',
              announceComId: 'C001',
              baMapping: { 'A101': 1 },
            },
          },
        },
      },
    ],
    troubleshooting: [
      {
        symptom: '找不到案場，或修改後重啟又變回舊資料',
        fix: '確認寫入位置（面板會顯示 writePath）。若設了 ADDRESS_BOOK_FILE，所有寫入都進那個檔案；沒設才是 data/address-book.local.json。',
      },
      {
        symptom: '儲存失敗並提示 already exists',
        fix: '同名案場已存在。要覆蓋請明確帶 overwrite=true；這是刻意防止誤蓋的預設。',
      },
      {
        symptom: '匯入 replace 後案場變少',
        fix: 'replace 會移除輸入中沒有的案場。之後改用 merge，或先 dryRun 預演、先用匯出備份。',
      },
      {
        symptom: '檔案被拒絕，提示格式或長度錯誤',
        fix: '確認最外層是「案場名 → 設定」的物件；單一欄位長度與 100 / 20000 筆上限見前置條件。',
      },
    ],
    safety: [
      '刪除與 replace 匯入是破壞性操作；呼叫前先確認案場名，並保留 .bak 或匯出備份。',
      '內建 data/address-book.json 永遠不會被修改，可把它當成最後的還原來源。',
      '面板與 Agent 共用同一份可寫檔；多人同時編輯時，儲存前先重載確認目前內容。',
    ],
  },

  netscan: {
    icon: 'NET',
    prefix: 'netscan_',
    title: '網路掃描',
    tagline: '從本機探測 IPv4 網段，找出存活主機與開放埠',
    overview:
      '掃描器以 TCP 連通性探測為主、ARP 快取為輔，回報存活主機與開放的連接埠。' +
      '一次只允許一個掃描；結果是背景 job，用 jobId 輪詢，掃描中就陸續帶出部分結果。' +
      '單次最多 4096 個位址，逾時、併發數與結果分頁都有上限。',
    prerequisites: [
      '只掃描你有權探測的網段；掃描會產生實際流量，可能觸發 IDS 或資安告警。',
      '目標可用 CIDR（192.168.1.0/24）、範圍（startIp + endIp）、萬用字元（192.168.1.*）或單一 IP 指定。',
      '連接埠最多 32 個；可給陣列、單一數字或逗號字串。',
      '解析主機名預設開啟；大量位址時關掉 resolveNames 可明顯加快。',
      '本機防火牆或交換器的連接埠隔離會讓「有主機但沒有開放埠」或完全掃不到。',
    ],
    steps: [
      {
        title: '確認本機介面',
        body: '先看介面清單，確認目前使用的 IP 與網段。includeLinkLocal 預設包含 169.254.x.x；若只想看可路由位址可關掉。',
      },
      {
        title: '設定目標與埠',
        body: '填入目標網段與要檢查的埠（例如 80、443、502、47808）。timeoutMs 預設 700 ms；內網可降到 300–500，跨網段則拉高。',
      },
      {
        title: '啟動後輪詢',
        body: '啟動會立刻回傳 jobId 與 pollIntervalMs（約 1.5 秒）。面板會自動輪詢並增量顯示；Agent 端請用 netscan_get_scan，掃描中也可帶 waitMs 阻塞等待。',
      },
      {
        title: '分頁與停止',
        body: '主機結果一次最多 200 筆，用 offset / nextOffset 翻頁。要提前結束用 netscan_stop_scan，已找到的結果會保留；它對沒在跑的掃描是安全的。',
      },
    ],
    examples: [
      {
        tool: 'netscan_list_interfaces',
        note: '先確認本機介面與網段',
        input: { includeLinkLocal: false },
      },
      {
        tool: 'netscan_start_scan',
        note: '掃描一個 /24 的常見工控埠',
        input: {
          target: '192.168.1.0/24',
          ports: [80, 443, 502, 47808],
          timeoutMs: 500,
          concurrency: 48,
          resolveNames: false,
        },
      },
      {
        tool: 'netscan_get_scan',
        note: '帶 waitMs 等待最多 10 秒後回報進度；之後用 nextOffset 翻頁',
        input: { jobId: 'scan-…', limit: 200, offset: 0, waitMs: 10_000 },
      },
      {
        tool: 'netscan_stop_scan',
        note: '提前停止並取得部分結果',
        input: { jobId: 'scan-…' },
      },
    ],
    troubleshooting: [
      {
        symptom: '啟動時回報 scan-running',
        fix: '同時只能有一個掃描。先用 netscan_get_scan 看舊 job 進度，或 netscan_stop_scan 停掉再開。',
      },
      {
        symptom: '掃描完成但存活主機是 0',
        fix: '確認目標網段與本機介面相符、沒有 VLAN 隔離；把 timeoutMs 拉高、降低 concurrency 再試。有些主機不回應 TCP 但仍在 ARP 表中。',
      },
      {
        symptom: '要求被拒絕，提示位址數量超過上限',
        fix: '單次上限 4096 個位址。把 CIDR 切小（例如 /20 拆成兩個 /21），或改用範圍縮小。',
      },
      {
        symptom: '主機清單只顯示一部分',
        fix: '結果是分頁的。用回傳的 nextOffset 繼續讀，直到 hasMore=false。',
      },
    ],
    safety: [
      '只掃描已獲授權的網段；對生產網段大量探測可能造成告警或負載。',
      '掃描本身會建立大量 TCP 連線，請避開辦公或醫療等對流量敏感的時段。',
      '結果只用於盤點；不要用掃描結果對未授權設備做進一步嘗試。',
    ],
  },

  fd: {
    icon: 'FD',
    prefix: 'fd_',
    title: '檔案搜尋',
    tagline: '用 fd 以 regex 或 glob 找檔名，唯讀、不讀內容',
    overview:
      '包裝 fd CLI 的檔名／路徑搜尋。pattern 預設是 regex，可切換 glob 或 fixed 字面比對；' +
      '只列出名稱，不讀檔內容、不執行任何東西。結果數量與執行時間都有上限，超過會標記 truncated。',
    prerequisites: [
      'fd 執行檔可由 FD_CLI_PATH 指定，或放在 PATH／隨附位置。',
      '搜尋根目錄預設是伺服器的工作目錄；面板可填相對或絕對路徑。',
      '預設跳過隱藏檔並遵守 .gitignore／.fdignore；要搜尋被忽略的檔案需開 noIgnore。',
      '單次最多 200 筆結果，逾時預設 10 秒、最大 20 秒。',
    ],
    steps: [
      {
        title: '選根目錄與 pattern',
        body: '根目錄留空表示目前工作目錄。pattern 可含空白，不需要自行處理 shell 轉義。找副檔名建議用 mode=glob（如 *.log）或 regex（如 \\.log$）。',
      },
      {
        title: '決定類型與深度',
        body: 'type 可限定 file、directory、symlink、executable 或 empty。maxDepth 限制遞迴深度，大型目錄樹建議先限制在 2–4 層。',
      },
      {
        title: '控制輸出',
        body: 'maxResults 預設 50。需要完整路徑給其他工具用時開 absolutePaths；結果被截斷時面板會提示。',
      },
    ],
    examples: [
      {
        tool: 'fd_search',
        note: '在 logs 下找 .log 檔（regex）',
        input: { path: 'logs', pattern: '\\.log$', mode: 'regex', type: 'file', maxResults: 100 },
      },
      {
        tool: 'fd_search',
        note: '找所有 JSON 設定檔，包含被 gitignore 的檔案',
        input: { path: '.', pattern: '*.json', mode: 'glob', type: 'file', noIgnore: true },
      },
      {
        tool: 'fd_search',
        note: '只找空的目錄，限制深度三層',
        input: { path: 'data', type: 'empty', maxDepth: 3 },
      },
    ],
    troubleshooting: [
      {
        symptom: '明明有檔案卻搜不到',
        fix: '預設跳過隱藏檔並遵守 ignore 規則。試著開 hidden=true 或 noIgnore=true；pattern 若含 regex 符號，改用 mode=fixed。',
      },
      {
        symptom: '結果比預期少，且 truncated=true',
        fix: '已達 maxResults 上限。縮小 pattern 或路徑，或把上限調到 200。',
      },
      {
        symptom: '回報 not-found 或權限錯誤',
        fix: '確認路徑存在且伺服器行程有讀取權限。Windows 路徑含磁碟機代號時建議用絕對路徑。',
      },
      {
        symptom: '搜尋很慢或逾時',
        fix: '縮小根目錄、加 maxDepth、關閉 noIgnore，或把 timeoutSec 拉高（最大 20 秒）。',
      },
    ],
    safety: [
      '這是唯讀的檔名搜尋：不讀內容、不執行檔案，也不會修改任何東西。',
      '避免直接搜尋整個磁碟或系統目錄，容易拖慢機器並撞到逾時上限。',
      '結果可能包含敏感檔名；分享輸出前先確認內容。',
    ],
  },

  modbus: {
    icon: 'BUS',
    prefix: 'modbus_',
    title: 'Modbus 讀寫',
    tagline: 'Modbus TCP 讀寫台：型別、字序、比例、輪詢與唯讀鎖',
    overview:
      '面板提供完整的 Modbus TCP 讀寫：holding／input 暫存器、coil／discrete 位元、u16/i16/u32/i32/f32、' +
      '四種 32 位元字序、scale/offset 工程值換算、單筆與批次寫入、位元切換、寫後回讀驗證、輪詢等待與 slave id 掃描。' +
      'Agent 端只掛一個 modbus_poll 動作分派工具；細分命令只給 Web 面板，唯讀鎖也只有面板能解除。',
    prerequisites: [
      '目標設備的 IP、TCP 埠（預設 502）與 unit id（預設 1）必須正確。',
      '先 connect 才能 read／write；閒置後 socket 若被關閉，下一次讀寫會自動重連並標記 reconnected=true。',
      '唯讀鎖預設開啟：面板可以在「連線」頁籤解除，Agent 只能查狀態，不能解鎖。',
      '寫入會立即生效。register 位址是 0-based PDU 位址；若設備手冊是 1-based，請自行減 1。',
      '單次讀取上限 1024 個暫存器或 2048 個位元；大量資料請用 dump 分塊。',
    ],
    steps: [
      {
        title: '連線與確認狀態',
        body: '在連線頁籤填 host、port、unitId 與 timeoutMs 後按連線。狀態列會顯示目前連線與唯讀鎖狀態；換設備時直接重新連線即可。',
      },
      {
        title: '讀取並解碼',
        body: '選 kind（holding／input／coil／discrete）、起始位址與數量，再選資料型別與字序。32 位元型別會自動對齊寬度，不會被拆成兩次請求；scale/offset 在讀取後套用。',
      },
      {
        title: '寫入後驗證',
        body: '單筆用 value、批次用 values，或指定 bit 0–15 切換 holding 暫存器中的一位。建議勾選 verify，讓工具寫完立刻回讀；verified=false 表示設備沒有保留該值。',
      },
      {
        title: '用 watch 證明變化',
        body: 'watch 會輪詢一個位址直到值等於 expect 或逾時。這是驗證寫入最可靠的方式：不要只看送出成功就假設設備已改變。',
      },
      {
        title: '掃 unit id 與 dump',
        body: 'scan-units 用獨立 socket 探測 from..to 的 slave id，有回應（含 Modbus exception）即視為存在。dump 以 chunk 分塊讀取大範圍，避免超過單次上限。',
      },
    ],
    examples: [
      {
        tool: 'modbus_poll',
        note: '連線到設備（action=connect）',
        input: { action: 'connect', host: '192.168.1.50', port: 502, unitId: 1, timeoutMs: 3000 },
      },
      {
        tool: 'modbus_poll',
        note: '讀 holding register 0 起 4 筆，16 位元整數',
        input: { action: 'read', kind: 'holding', start: 0, count: 4, type: 'u16' },
      },
      {
        tool: 'modbus_poll',
        note: '寫入單一暫存器並回讀驗證（會立即改變設備）',
        input: { action: 'write', kind: 'holding', address: 10, value: 235, verify: true },
      },
      {
        tool: 'modbus_poll',
        note: '等待暫存器 10 變成 235（最多 5 秒）',
        input: { action: 'watch', kind: 'holding', start: 10, expect: 235, timeoutMs: 5000, intervalMs: 200 },
      },
      {
        tool: 'modbus_poll',
        note: '查看唯讀鎖與最近寫入紀錄',
        input: { action: 'guard' },
      },
    ],
    troubleshooting: [
      {
        symptom: 'connect 逾時或 connection refused',
        fix: '確認 IP／port、設備是否允許遠端連線、防火牆與單元 id。先用 ping 與 netscan 確認主機與 502 埠存在。',
      },
      {
        symptom: '讀寫被拒絕，提示 read-only guard',
        fix: '唯讀鎖是開著的。請在 Web 面板的連線頁籤關閉；Agent 刻意無權解鎖。',
      },
      {
        symptom: 'illegal data address 或數值明顯偏移',
        fix: '多數手冊用 1-based 位址，本工具用 0-based PDU 位址，請減 1。也確認 kind 與設備的暫存器區塊相符。',
      },
      {
        symptom: '32 位元浮點數值不合理',
        fix: '字序不對。依設備手冊切換 wordOrder（ABCD／CDAB／BADC／DCBA）；f32 寫入驗證使用相對容差。',
      },
      {
        symptom: '寫入回報成功但設備沒變',
        fix: '勾選 verify 或改用 watch。部分設備需要寫入多個暫存器或特定命令才會生效，請對照設備文件。',
      },
    ],
    safety: [
      '寫入會立即影響現場設備。對馬達、閥門、門禁等控制點位寫入前，先確認位址、值域與現場狀態。',
      '保持唯讀鎖開啟，除非本次工作確定需要寫入；完成後把鎖開回去。',
      '優先用 verify 或 watch 證明結果，不要以「封包送出」當成成功。',
      '不要對 unit id 0（廣播）寫入，可能一次改動整個匯流排上的設備。',
    ],
  },

  mbpoll: {
    icon: 'MBP',
    prefix: 'mbpoll_',
    title: 'mbpoll 讀取',
    tagline: '用 mbpoll 對 Modbus TCP／RTU 做單次唯讀讀取',
    overview:
      '包裝 mbpoll CLI 的單次讀取：TCP 或 RTU（RS-485），支援 FC1–FC4。' +
      '這個模組刻意不傳任何寫入值，因此無法寫暫存器或控制設備。' +
      '若需要寫入、比例換算或輪詢，請改用 Modbus 面板。',
    prerequisites: [
      'mbpoll 執行檔可用 MBPOLL_BIN 指定；Windows 版需要對應的 libmodbus DLL，可用 MBPOLL_LIB_DIR 指向所在資料夾。',
      'TCP 需要目標 host 與 port（預設 502）。',
      'RTU 需要本機序列埠（COM3 或 /dev/ttyUSB0）與開啟權限；鮑率、同位元、資料位元、停止位必須與設備手冊一致。',
      'reference 預設 1-based；若設備用 0-based PDU 位址，開啟 zeroBased。',
      '單次最多 125 筆，逾時上限 10 秒。',
    ],
    steps: [
      {
        title: '先確認 CLI 可執行',
        body: '用版本與說明頁籤確認 mbpoll 能跑。若版本失敗，通常是找不到執行檔或缺少 DLL。',
      },
      {
        title: '選 TCP 或 RTU',
        body: 'TCP 填 host／port；RTU 填序列埠與通訊參數。Windows 序列埠格式像 COM3。',
      },
      {
        title: '設定 slave、reference、count',
        body: 'slave 是 unit id（預設 1），reference 是起始位址（預設 1），count 是筆數（1–125）。' +
          'dataType 可加格式後綴，例如 holding_register_int16、input_register_float、holding_register_hex。',
      },
    ],
    examples: [
      {
        tool: 'mbpoll_version',
        note: '確認 CLI 與 DLL 就緒',
        input: {},
      },
      {
        tool: 'mbpoll_read_tcp',
        note: '讀 4 筆 holding register（16 位元整數）',
        input: {
          host: '192.168.1.50',
          port: 502,
          slave: 1,
          reference: 1,
          count: 4,
          dataType: 'holding_register_int16',
        },
      },
      {
        tool: 'mbpoll_read_rtu',
        note: '透過 COM3 讀取，通訊參數需與設備一致',
        input: {
          device: 'COM3',
          baudrate: 19200,
          parity: 'even',
          databits: 8,
          stopbits: 1,
          slave: 1,
          reference: 1,
          count: 2,
          dataType: 'input_register',
        },
      },
    ],
    troubleshooting: [
      {
        symptom: 'mbpoll_version 失敗或 not-found',
        fix: '設定 MBPOLL_BIN 指向執行檔；Windows 另確認 libmodbus DLL 與執行檔放在同一個資料夾，或用 MBPOLL_LIB_DIR 指定。',
      },
      {
        symptom: '讀到 0 筆或數值全空',
        fix: '確認 slave id、reference 與 zeroBased 設定；先用設備商的除錯軟體確認位址。TCP 也要確認 port 與 unit id。',
      },
      {
        symptom: 'RTU 開啟序列埠失敗',
        fix: '序列埠可能被其他程式占用，或目前使用者沒有權限。關閉其他 Modbus 工具後再試；Linux 需加入 dialout 群組。',
      },
      {
        symptom: 'timeout 或回應 CRC 錯誤',
        fix: '鮑率、同位元、資料位元、停止位或 slave id 不一致。逐項對照設備手冊，並縮短線路或檢查終端電阻。',
      },
    ],
    safety: [
      '全程只讀：模組不傳寫入值，不會改變設備狀態。',
      'RTU 匯流排上若已有主站輪詢，額外讀取可能造成衝突；先確認匯流排使用狀況。',
      '讀取結果可能包含製程資訊，分享前先確認是否敏感。',
    ],
  },

  bacnet: {
    icon: 'BAC',
    prefix: 'bacnet_',
    title: 'BACnet 探索',
    tagline: 'Who-Is、ReadProperty 與 EPICS，全部唯讀',
    overview:
      '包裝 bacnet-stack 的 bacwi／bacrp／bacepics：廣播或定向 Who-Is、讀取單一屬性、產生 EPICS 清單。' +
      '模組刻意不包裝 bacwp（WriteProperty），因此沒有任何寫入或控制能力。' +
      '本機介面與 UDP 埠以 BACNET_IFACE／BACNET_IP_PORT 環境變數注入，不透過命令列旗標。',
    prerequisites: [
      '需要 Windows／Linux 版 bacwi、bacrp、bacepics。設定 BACNET_BIN_DIR 指向所在資料夾，或放在 vendor/bacnet 下由模組自動尋找；也可用 PATH。',
      'BACnet/IP 使用 UDP 47808；本機埠被占用時用 localPort 換一個（例如 47809）。',
      '跨網段或跨路由器需要正確的 dnet（網路號）；直連 IP 未指定 dnet 時，模組會自動補 0（Windows 建置必要）。',
      '介面名稱（interface）會注入 BACNET_IFACE；Windows 通常留空，Linux 常見 eth0／enp3s0。',
      '廣播 Who-Is 需要網段允許廣播；VLAN 或 BBMD 環境可能只回部分設備。',
    ],
    steps: [
      {
        title: '先檢查 CLI',
        body: 'CLI 檢查頁籤會自動查版本；顯示 bacwi.exe 1.8.0 之類字串代表執行檔就緒。失敗時面板會提示設定 BACNET_BIN_DIR。',
      },
      {
        title: 'Who-Is 探索',
        body: '留空 MAC 是廣播 Who-Is；填 MAC 則送定向 Who-Is。可限制 deviceInstanceMin／Max，等待 I-Am 的時間用 waitTimeoutMs（預設 3000 ms）。',
      },
      {
        title: '讀取屬性',
        body: '填設備實例、物件型別、物件實例與屬性。名稱用小寫連字號（analog-input、present-value），也可用數字編號（0、85）。讀陣列元素時填 index。',
      },
      {
        title: '產生 EPICS',
        body: 'deviceOnly=true 只列 Device 物件（快）；關掉會走訪所有物件，可能較久。輸出上限 30000 字元，超過會標記截斷。',
      },
    ],
    examples: [
      {
        tool: 'bacnet_whois',
        note: '廣播搜尋，等待 3 秒',
        input: { waitTimeoutMs: 3000 },
      },
      {
        tool: 'bacnet_whois',
        note: '定向 Who-Is 到指定設備，限實例範圍',
        input: { mac: '192.168.1.42:47808', deviceInstanceMin: 100, deviceInstanceMax: 200 },
      },
      {
        tool: 'bacnet_read_property',
        note: '讀取類比輸入 0 的 present-value',
        input: {
          deviceInstance: 260001,
          objectType: 'analog-input',
          objectInstance: 0,
          property: 'present-value',
          mac: '192.168.1.42',
        },
      },
      {
        tool: 'bacnet_epics',
        note: '只列 Device 物件，附真實值',
        input: { deviceInstance: 260001, deviceOnly: true, showValues: true, mac: '192.168.1.42' },
      },
    ],
    troubleshooting: [
      {
        symptom: 'CLI 無法執行或 not-found',
        fix: '設定 BACNET_BIN_DIR 指向 bacwi/bacrp/bacepics 所在資料夾，或確認 vendor/bacnet/build/Release 存在。Windows 版需要對應的 Visual C++ 執行檔。',
      },
      {
        symptom: 'bacrp 一直等到 TSM timeout',
        fix: '直連 IP 時必須帶 --dnet 0；模組已在有 mac 且未給 dnet 時自動補上。若仍失敗，確認 UDP 47808 沒有被其他 BACnet 工具占用。',
      },
      {
        symptom: 'permission denied sending UDP',
        fix: '本機防火牆或沙箱阻擋 UDP 送出。放行該執行檔，或改用有權限的介面與埠。',
      },
      {
        symptom: 'bacepics 卡住或 APDU timeout',
        fix: '不要用 CLI 的 -p 指定本機埠；模組一律用 BACNET_IP_PORT 環境變數。確認 localPort 未被占用，且設備支援 EPICS 走訪。',
      },
      {
        symptom: '廣播只找到部分設備',
        fix: 'VLAN 不轉發廣播，或設備走 BBMD。改用定向 Who-Is（mac）或指定 dnet；必要時檢查 BBMD 設定。',
      },
    ],
    safety: [
      '五個工具全部唯讀：不含 WriteProperty，無法改變設備狀態。',
      '廣播 Who-Is 會在網段產生流量；只在獲授權的網路執行，避開對流量敏感的時段。',
      'EPICS 可能揭露設備點位與版本資訊，分享輸出前先確認。',
    ],
  },

  mqttx: {
    icon: 'MQ',
    prefix: 'mqttx_',
    title: 'MQTT 發布／訂閱',
    tagline: '官方 MQTTX CLI：單次發布與單次訂閱',
    overview:
      '包裝 MQTTX CLI 的四個工具：版本、說明、發布一則訊息、訂閱並等待一則訊息。' +
      '發布與訂閱分開，發布主題不允許萬用字元；帳密只傳給 CLI，不會出現在任何回傳結果。' +
      '不提供壓測、模擬或自我更新。',
    prerequisites: [
      'MQTTX 執行檔可用 MQTTX_CLI_PATH 指定，或放在 PATH／隨附位置。',
      '需要 broker 的 host 與 port（預設 localhost:1883）。',
      'MQTT 版本預設 3.1.1（對現場設備相容性最好）；較新的 broker 可選 5.0 或 3.1。',
      '發布訊息上限 4096 字元；發布主題不可含 # 或 +。',
      '訂閱逾時是正常結束，不是錯誤；預設等待 10 秒，最長 30 秒。',
      '目前未包裝 TLS／憑證選項；需要 TLS 時請用 CLI 或補模組。',
    ],
    steps: [
      {
        title: '確認 CLI 與 broker',
        body: '先查版本，再用 subscribe_once 訂閱一個測試主題，確認能連上 broker、帳密與 MQTT 版本正確。',
      },
      {
        title: '發布訊息',
        body: '填 host／port、topic、message 與 QoS。發布前再次確認主題與內容：有些主題會直接觸發開關、門鎖或警報。',
      },
      {
        title: '單次訂閱',
        body: '訂閱允許 + 與 # 萬用字元。時間窗內若沒有訊息，結果會是 received=0、timedOut=true，這是正常情況。',
      },
    ],
    examples: [
      {
        tool: 'mqttx_publish',
        note: '發布一則 QoS 1 訊息',
        input: {
          host: '192.168.1.20',
          port: 1883,
          topic: 'site/cam1/status',
          message: '{"online":true}',
          qos: 1,
        },
      },
      {
        tool: 'mqttx_subscribe_once',
        note: '用萬用字元等待 10 秒，收集警報主題訊息',
        input: { host: '192.168.1.20', topic: 'site/+/alarm', timeoutSec: 10 },
      },
      {
        tool: 'mqttx_version',
        note: '確認 CLI 可執行',
        input: {},
      },
    ],
    troubleshooting: [
      {
        symptom: '訂閱回報沒收到訊息，但 broker 明明有資料',
        fix: '先確認主題拼法與萬用字元層級（+ 只配一層、# 配多層）。時間窗太短也會漏訊息，可把 timeoutSec 拉到 30。',
      },
      {
        symptom: '發布被拒絕，提示萬用字元',
        fix: '發布必須用具體主題。萬用字元只允許出現在訂閱。',
      },
      {
        symptom: '連線失敗或 not authorized',
        fix: '確認帳密、MQTT 版本與 broker 是否要求 TLS。此模組沒有 TLS 選項；必要時改用 CLI。',
      },
      {
        symptom: '訊息超過長度上限',
        fix: 'payload 上限 4096 字元。較大的內容請改傳檔案路徑或參考，不要整包塞進 MQTT。',
      },
    ],
    safety: [
      '發布到控制主題可能立即改變現場設備；送出前確認 topic、payload 與 QoS。',
      '帳密不會出現在回傳結果，但請避免把密碼貼進共享的對話或日誌。',
      '訂閱可能取得敏感資料；分享輸出前先確認內容。',
    ],
  },

  mediamtx: {
    icon: 'MTX',
    prefix: 'mediamtx_',
    title: 'MediaMTX 監看',
    tagline: '唯讀查詢與錄影回放，外加面板限定的設定產生器與停止／恢復',
    overview:
      '包裝 MediaMTX CLI 與 Control API：檢查版本、驗證設定檔、列出串流路徑、單一路徑狀態、錄影清單、' +
      '全域設定與路徑設定。九個 MCP 工具全部唯讀，API 類只送 HTTP GET。' +
      '面板另有 mediamtx_write_config：只把結構化欄位產生為 YAML，寫入受管目錄，寫入前一定先驗證；' +
      'mediamtx_stop_path／mediamtx_resume_path：停止時先快照路徑設定再刪除執行期路徑，恢復時把快照 POST 回去；' +
      '「串流預覽」卡片用 iframe 嵌入 MediaMTX 內建 WebRTC 播放頁，' +
      '「錄影回放」卡片掃本機錄影目錄列出片段，經面板支援 Range 的 /media/recordings 端點直接播放或下載。' +
      'API 回傳的來源 URL 帳密一律遮蔽成 ***:***@；停止時的快照只留在伺服器記憶體，不會回傳。',
    prerequisites: [
      'CLI 類工具需要 mediamtx 執行檔，可用 MEDIAMTX_BIN 指定；API 類工具不需要執行檔。',
      'API 類工具要求 MediaMTX 正在執行，且設定中 api: true；預設位址 127.0.0.1:9997。',
      'MediaMTX 不在本機時，apiAddress 填可達的 host:port；API 有認證時請確認網路層可達。',
      '設定檔驗證只接受 .yml／.yaml，且只讀檔、不啟動 server。',
      '設定產生器需要可執行的 mediamtx，才能用 --validate-conf 驗證暫存檔；寫入位置預設 data/mediamtx，可用 MEDIAMTX_CONFIG_DIR 覆寫。',
      '串流預覽需要 MediaMTX 的 webrtc 有開（預設 :8889）；iframe 直接載入 MediaMTX 的播放頁，面板不經手影像。',
      '錄影回放讀的是面板所在機器的錄影目錄（預設工作目錄下的 recordings/，可用 MEDIAMTX_RECORDINGS_DIR 覆寫），與 MediaMTX 是否在跑無關。',
      'JSON 輸出在 render 階段上限 20000 字元；完整資料仍在 structuredContent。',
    ],
    steps: [
      {
        title: '驗證設定檔',
        body: '修改 mediamtx.yml 後先用 validate_config 檢查；valid=false 會附上 CLI 的錯誤訊息，且不會啟動 server。',
      },
      {
        title: '產生設定檔',
        body: '在「產生設定檔」卡片填檔名、API／RTSP 位址、傳輸方式與串流路徑，先按「預覽並驗證」，確認 YAML 後再寫入。路徑列預填兩條公開 RTSP 測試串流（ucsd-plaza、vaison-romaine，2026-12-13 實測可拉流且 WebRTC 預覽可播，可能隨時失效），可直接拿來驗證流程；用不到就按「移除」。檔名只能是單純的 .yml／.yaml，不能帶路徑；既有檔預設不覆寫，勾選覆寫才會替換並保留 .bak。',
      },
      {
        title: '看即時路徑',
        body: 'list_paths 列出所有路徑的 ready 狀態、來源、讀取人數與流量。單一路徑用 get_path 看 tracks 與讀取者細節。',
      },
      {
        title: '在面板看畫面',
        body: '「串流預覽」卡片用 iframe 嵌入 MediaMTX 內建的 WebRTC 播放頁：填 WebRTC 位址（預設 127.0.0.1:8889），路徑名稱改成下拉選單、選項自動取自 Control API 的路徑清單（可按「重新整理清單」更新；設定檔重啟後新路徑才會出現），選好後按「載入預覽」，也可按「另開新頁」單獨播放。畫面直接由 MediaMTX 提供，面板不轉碼、不錄製；遠端使用時把 127.0.0.1 換成實際可達的位址。',
      },
      {
        title: '停止／恢復串流',
        body: '選好路徑後按「停止串流」（會先跳確認）：面板先向 Control API 取得該路徑的設定快照，存在伺服器記憶體，再刪除執行期路徑——MediaMTX 會斷開對來源的連線，錄影也跟著停止。「恢復串流」把快照原樣 POST 回去，路徑重新拉流。兩者都只影響本次 MediaMTX 執行：重啟後以設定檔為準（設定檔有定義的路徑會自動回來）；重啟後按「恢復串流」會提示沒有快照。快照含原始來源帳密，只留在伺服器端，輸出與畫面都不會顯示。',
      },
      {
        title: '回放錄影',
        body: '「錄影回放」卡片直接掃本機的 recordings 目錄（預設工作目錄下的 recordings/，可用環境變數 MEDIAMTX_RECORDINGS_DIR 改），列出每片 MP4 的開始時間、推算長度與檔案大小，按「播放」就在卡片內播放、可按「下載」存檔。檔案走面板自己的 /media/recordings/<路徑>/<檔案> 端點，支援 HTTP Range，所以進度條可以拖；這個端點只讀錄影目錄以內、符合 MediaMTX 檔名規則的 .mp4，目錄外的路徑一律 404，也不提供列出目錄以外的檔案。因為是掃硬碟，路徑被停止或改名後，舊片段仍然看得到。',
      },
      {
        title: '錄影與設定',
        body: 'list_recordings 顯示 MediaMTX 目前還認得的錄影片段（路徑已停止或改名後就查不到，改用书「錄影回放」的磁碟掃描）；get_global_config 與 list_path_configs 顯示目前生效的設定。來源帳密會被遮蔽。',
      },
    ],
    examples: [
      {
        tool: 'mediamtx_version',
        note: '確認 CLI 可執行',
        input: {},
      },
      {
        tool: 'mediamtx_validate_config',
        note: '驗證設定檔，不啟動 server',
        input: { configPath: 'C:/mediamtx/mediamtx.yml' },
      },
      {
        tool: 'mediamtx_list_paths',
        note: '查詢執行中實例的所有串流路徑',
        input: { apiAddress: '127.0.0.1:9997', timeoutSec: 10 },
      },
      {
        tool: 'mediamtx_list_recording_files',
        note: '掃本機錄影目錄，拿可播放的片段清單',
        input: { pathName: 'cam1', limit: 50 },
      },
      {
        tool: 'mediamtx_get_path',
        note: '查詢單一路徑 cam1 的即時狀態',
        input: { name: 'cam1', apiAddress: '127.0.0.1:9997' },
      },
    ],
    troubleshooting: [
      {
        symptom: 'API 連線被拒絕',
        fix: '確認 MediaMTX 正在執行，且 mediamtx.yml 有 api: true 與正確的 apiAddress。預設只綁 127.0.0.1，遠端查詢需調整綁定位址。',
      },
      {
        symptom: '設定檔驗證被拒絕',
        fix: '路徑必須存在且副檔名是 .yml 或 .yaml。Windows 路徑用絕對路徑最保險。',
      },
      {
        symptom: '看不到攝影機的真實帳密',
        fix: '這是刻意的：所有來源 URL 的 userinfo 都會遮蔽。需要真實值時直接在本機讀 mediamtx.yml，不要透過 API。',
      },
      {
        symptom: '輸出只顯示部分內容',
        fix: 'render 文字上限 20000 字元；完整 JSON 在 structuredContent，或縮小查詢範圍（例如單一路徑）。',
      },
      {
        symptom: '恢復串流沒有生效',
        fix: '只有本次 MediaMTX 執行中、由面板停止的路徑才有快照。MediaMTX 重啟後快照失效，設定檔定義的路徑本來就會自動回來；路徑仍在設定中時（例如只做過恢復）會回 resumed: false，不會重複新增。',
      },
      {
        symptom: '預覽畫面空白',
        fix: '先確認 MediaMTX 執行中且 webrtc: true（預設 :8889）、位址與路徑名稱正確、該路徑 ready。若 MediaMTX 日誌出現「WebRTC doesn\'t support H264 streams with B-frames」，代表來源含 B-frame，WebRTC 無法播放（Wowza 公開測試流即屬此類）；改用 baseline／main profile 的攝影機，或以 HLS（:8888）收看。遠端瀏覽時 127.0.0.1 要換成 MediaMTX 實際可達的位址，並確認 webrtcAddress 不是只綁 loopback。',
      },
      {
        symptom: '錄影回放列不出片段',
        fix: '面板掃的是伺服器本機的錄影目錄，不是 MediaMTX 的記憶體狀態。確認 recordPath 落在這個目錄（預設工作目錄下的 recordings/，可用 MEDIAMTX_RECORDINGS_DIR 改）、子目錄名就是路徑名稱、檔名符合 MediaMTX 預設範本；自訂 recordPath 範本導致檔名不同時會被略過。顯示「目錄不存在」表示根目錄不對。',
      },
      {
        symptom: '按下播放沒有畫面',
        fix: '播放端點只服務錄影目錄內、檔名符合範本的 .mp4；還在錄的片段可能尚未寫入可播放的 moov。先按「掃描錄影」重新整理，或改用「下載」把檔案存下來用播放器開，確認該檔本身可播。',
      },
      {
        symptom: '寫入時說目標已存在',
        fix: '預設不覆寫任何既有檔。確認要替換後勾選「允許覆寫」；舊檔會保留成同名 .bak。',
      },
      {
        symptom: '產生的設定被 MediaMTX 拒絕',
        fix: '多半是來源 URL、位址或檔名不符合白名單。看錯誤訊息修正後重新預覽；驗證失敗時不會留下目標檔或暫存檔。',
      },
    ],
    safety: [
      '九個 MCP 工具全部唯讀：API 呼叫都是 GET，錄影回放只掃目錄與讀檔案，不會新增、修改或刪除路徑、設定與錄影檔。',
      '媒體端點只服務錄影根目錄以內、檔名符合 MediaMTX 範本的 .mp4，並用 realpath 檢查擋下目錄穿越與符號連結；不提供列目錄，也不提供錄影以外的檔案。',
      '設定產生器只在面板出現（Agent 看不到），且只寫入受管目錄；檔名不能帶路徑，不能寫到任意位置。',
      '寫入前一定先跑 --validate-conf；既有檔需明確勾選覆寫才會替換，並保留 .bak。',
      '帳密會被遮蔽，但輸出與 YAML 預覽仍可能包含串流位址；分享前先確認。',
      '串流預覽只嵌入 MediaMTX 提供的播放頁，面板不代理、不轉碼、不錄製畫面；播放權限仍由 MediaMTX 的認證設定決定。',
      '設定檔驗證與產生器都不會啟動或重啟 MediaMTX；新檔要用啟動參數指定，或自行重啟實例。',
    ],
  },

  iperf3: {
    icon: 'IPF',
    prefix: 'iperf3_',
    title: 'iperf3 頻寬量測',
    tagline: '限時 TCP／UDP 頻寬測試與本機 loopback 自我測試',
    overview:
      '包裝 esnet iperf3 CLI：版本、說明、對已跑 iperf3 -s 的目標做限時量測，以及起一台只綁 127.0.0.1 的 one-off server 做自我測試。' +
      '量測不是寫入指令，但會產生實際流量；時間與位元率都有上限。',
    prerequisites: [
      '需要 iperf3 執行檔：放到 .tools/iperf3/、設定 IPERF3_BIN，或讓 PATH 找得到 iperf3。',
      '目標主機需先執行 iperf3 -s，且控制埠（預設 5201）可連通。',
      'client 量測秒數 1–30（預設 5）；loopback 1–10（預設 2）；平行串流 1–8。',
      'UDP 量測建議填 bitrateMbps（上限 100000），否則可能以極高流量送出。',
    ],
    steps: [
      {
        title: '先確認工具可用',
        body: '按「版本」與「說明」：只執行 iperf3 --version／--help，不連任何設備。',
      },
      {
        title: '對目標量測',
        body: '填入目標主機、埠、秒數與協定。反向（-R）改由 server 送給 client。送出後面板顯示 Mbps、重傳次數，UDP 另有 jitter 與遺失率。',
      },
      {
        title: 'loopback 自我測試',
        body: '使用 127.0.0.1 與本機埠（1024–65535，預設 15201）；系統會起暫時 server、跑完即結束，不連外。',
      },
    ],
    examples: [
      { tool: 'iperf3_version', note: '不連線，確認 CLI 版本', input: {} },
      {
        tool: 'iperf3_client_test',
        note: '5 秒 TCP 上行量測（需先有 iperf3 -s）',
        input: { host: '192.168.1.10', port: 5201, durationSec: 5, protocol: 'tcp' },
      },
      {
        tool: 'iperf3_loopback_test',
        note: '只在本機 127.0.0.1 自我測試',
        input: { port: 15201, durationSec: 2 },
      },
    ],
    troubleshooting: [
      {
        symptom: '回傳 connect-failed 或 no JSON summary',
        fix: '確認目標已執行 iperf3 -s、控制埠 5201（或指定埠）未被防火牆阻擋，且目標位址正確。',
      },
      {
        symptom: '找不到執行檔（not-found）',
        fix: '把 iperf3 放進 .tools/iperf3/ 或設定 IPERF3_BIN；可用 scripts/fetch-tool.mjs 安裝。',
      },
      {
        symptom: '量測結果明顯偏低或 UDP 掉包嚴重',
        fix: 'UDP 請設定合理的 bitrateMbps；TCP 可降低平行串流數或縮短時間，並先排除 Wi-Fi 與交換器瓶頸。',
      },
    ],
    safety: [
      '量測會產生實際網路流量，只對自己有權測試的設備與網段使用。',
      'loopback 測試只綁 127.0.0.1，不連外；client 測試的目標由呼叫端指定，請確認授權。',
      '輸出上限 30000 字元；JSON 摘要以外的原始輸出可能被截斷。',
    ],
  },

  ffprobe: {
    icon: 'FFP',
    prefix: 'ffprobe_',
    title: 'ffprobe 串流探測',
    tagline: '唯讀讀取 RTSP／HTTP 串流與影音檔規格',
    overview:
      '包裝 FFprobe：版本、說明、串流摘要與原始 JSON 探測。摘要列出每條軌道的編解碼、解析度、幀率、取樣率／聲道與位元率，以及容器格式。' +
      'URL 中的密碼在結果與錯誤訊息中都會被遮罩。',
    prerequisites: [
      '需要 ffprobe 執行檔：放到 .tools/ffprobe/、設定 FFPROBE_BIN，或讓 PATH 找得到 ffprobe。',
      'URL 只接受 rtsp／rtsps／http／https／file 或本機路徑；不可以 - 開頭。',
      '逾時 1–60 秒（預設 10）；RTSP 傳輸可選 tcp（預設）或 udp。',
      '探測 RTSP 只會建立一次唯讀播放連線並讀取串流資訊，不對設備寫入或控制。',
    ],
    steps: [
      {
        title: '確認工具版本',
        body: '按「版本」與「說明」：只執行 ffprobe -version／-h，不連線任何設備。',
      },
      {
        title: '輸入 URL',
        body: '貼上 rtsp://、rtsps://、http(s):// 或本機檔案路徑。含帳密的 URL 可照貼，結果會把密碼換成 ***。',
      },
      {
        title: '摘要或原始 JSON',
        body: '「摘要探測」回傳整理後的欄位；「原始 JSON」回傳 ffprobe 的完整輸出，上限 30000 字元，超過會提示改用摘要。',
      },
    ],
    examples: [
      { tool: 'ffprobe_version', note: '確認 ffprobe 版本', input: {} },
      {
        tool: 'ffprobe_probe_stream',
        note: '唯讀探測攝影機主串流',
        input: { url: 'rtsp://192.168.1.10:554/stream1', timeoutSec: 10, rtspTransport: 'tcp' },
      },
      {
        tool: 'ffprobe_probe_stream_json',
        note: '需要完整欄位時使用',
        input: { url: 'rtsp://user:***@192.168.1.10:554/stream1' },
      },
    ],
    troubleshooting: [
      {
        symptom: '探測失敗並顯示逾時或連線錯誤',
        fix: '確認 URL、帳密、RTSP 路徑與網路可達性；必要時把 rtspTransport 改為 udp 或把 timeoutSec 拉高。',
      },
      {
        symptom: '原始 JSON 超過 30000 字元被拒絕',
        fix: '改用 ffprobe_probe_stream 取得摘要；真的需要原始 JSON 可先縮小探測範圍或改在本機直接執行 ffprobe。',
      },
      {
        symptom: '錯誤訊息中出現 *** 而不是原始 URL',
        fix: '這是刻意的密碼遮罩；用原始 URL 在本機重試才能看到完整錯誤。',
      },
    ],
    safety: [
      '只提供唯讀探測，不對設備寫入、改參數或控制。',
      'URL 密碼會在結果與錯誤訊息中遮罩；但仍請避免把含帳密的 URL 貼到公開場合。',
      '原始 JSON 與說明輸出都有 30000 字元上限，逾時最多 60 秒。',
    ],
  },

  snmp: {
    icon: 'SNM',
    prefix: 'snmp_',
    title: 'SNMP 唯讀查詢',
    tagline: 'snmpget／snmpwalk 的系統資訊、GET 與 WALK',
    overview:
      '包裝 net-snmp 的 snmpwalk 與 snmpget，只做唯讀查詢：系統資訊（sysDescr／sysName／sysUpTime／sysLocation／sysContact）、單一 OID GET 與子樹 WALK。' +
      '刻意不提供 snmpset；版本只支援 v1 與 v2c（不支援 v3 認證）。community 只作為 argv 傳入，不會出現在回傳結果。',
    prerequisites: [
      '需要 net-snmp 的 snmpwalk／snmpget：放到 .tools/net-snmp/、設定 SNMPWALK_BIN／SNMPGET_BIN，或讓 PATH 找得到。',
      '版本只接受 1 或 2c（預設 2c）；community 預設 public，不可含控制字元或以 - 開頭。',
      'OID 只接受數字格式（可省略前導點），例如 1.3.6.1.2.1.1.1.0。',
      '單次查詢逾時 1–30 秒；輸出上限 30000 字元。',
    ],
    steps: [
      {
        title: '確認工具版本與說明',
        body: '「版本」執行 snmpwalk --version；「說明」執行 snmpwalk -h（exit code 1 視為正常）。兩者都不連線。',
      },
      {
        title: '填連線設定',
        body: '填入設備 IP／主機名稱、版本、埠與逾時；community 留空即用 public。',
      },
      {
        title: '讀取系統資訊或指定 OID',
        body: '「讀取系統資訊」一次查五個系統 OID；GET 讀單一 OID；WALK 讀整棵子樹，太大時改用較小子樹避免被截斷。',
      },
    ],
    examples: [
      { tool: 'snmp_version', note: '確認 net-snmp CLI 版本', input: {} },
      {
        tool: 'snmp_system_info',
        note: '查交換器／UPS 的基本身分與開機時間',
        input: { host: '192.168.1.1', version: '2c', community: 'public' },
      },
      {
        tool: 'snmp_get',
        note: '讀單一介面計數器',
        input: { host: '192.168.1.1', oid: '1.3.6.1.2.1.2.2.1.10.1' },
      },
      {
        tool: 'snmp_walk',
        note: '列出所有介面名稱',
        input: { host: '192.168.1.1', oid: '1.3.6.1.2.1.2.2.1.2', timeoutSec: 10 },
      },
    ],
    troubleshooting: [
      {
        symptom: '查詢逾時或 no response',
        fix: '確認設備已啟用 SNMP、版本（v1／v2c）與 community 相符、UDP 161（或指定埠）沒有被防火牆阻擋。',
      },
      {
        symptom: '輸出被標記 truncated',
        fix: 'WALK 的子樹太大。改用更精確的 OID 子樹，或分次 WALK；輸出硬上限為 30000 字元。',
      },
      {
        symptom: '提示 version 或 oid 不合法',
        fix: '版本只接受 1／2c；OID 需為數字與點的組合（例如 1.3.6.1.2.1.1.1.0）。',
      },
    ],
    safety: [
      '只有唯讀 GET／WALK，沒有 snmpset 或任何寫入設備的操作。',
      'community string 不寫進回傳結果或命令摘要；但它在協定上等同明文密碼，請避免在公用場合張貼。',
      '請只查詢自己有權管理的設備；輸出最多 30000 字元、單次查詢逾時上限 30 秒。',
    ],
  },

  esphome: {
    icon: 'ESP',
    prefix: 'esphome_',
    title: 'ESPHome 設定檢查',
    tagline: '版本、子指令說明、YAML 驗證與 config hash',
    overview:
      '包裝 ESPHome CLI 的唯讀／安全操作：版本、子指令說明、以 config --no-defaults 驗證 YAML、以 config-hash 計算設定 hash。' +
      '不提供 compile／upload／run／logs，也不使用 --show-secrets；錯誤輸出會指出 YAML 行號與原因，方便燒錄前先確認設定。',
    prerequisites: [
      '需要 esphome 執行檔：設定 ESPHOME_BIN 或讓 PATH 找得到 esphome（通常由 pip 安裝）。',
      '驗證方式二選一：本機 .yaml／.yml 路徑（可解析同目錄 secrets.yaml），或直接貼上 YAML 內容（上限 100000 字元，!secret 無法解析）。',
      '逾時 5–180 秒（預設 60）；輸出上限 30000 字元，ANSI 控制碼會先清除。',
      '說明工具只顯示 --help，不會執行被查詢的子指令（例如 compile、upload）。',
    ],
    steps: [
      {
        title: '版本與說明',
        body: '「版本」執行 esphome version；「查看說明」可選單一子指令（例如 compile 或 upload）只顯示用法，不執行。',
      },
      {
        title: '選擇輸入方式',
        body: '有實際檔案時選「本機 YAML 檔案路徑」；貼上內容時系統會寫入暫存檔、執行完即刪除。',
      },
      {
        title: '驗證或算 hash',
        body: '「驗證設定」執行 esphome config --no-defaults；「計算 config hash」執行 esphome config-hash，可與裝置上執行的設定比對。',
      },
    ],
    examples: [
      { tool: 'esphome_version', note: '確認 ESPHome CLI 版本', input: {} },
      { tool: 'esphome_help', note: '只看 compile 的用法，不編譯', input: { command: 'compile' } },
      {
        tool: 'esphome_config_validate',
        note: '驗證既有 YAML 檔（可讀取同目錄 secrets.yaml）',
        input: { configPath: 'C:/esphome/living-room.yaml', timeoutSec: 60 },
      },
      {
        tool: 'esphome_config_hash',
        note: '貼上內容計算 hash',
        input: { yamlContent: 'esphome:\n  name: demo\n', timeoutSec: 60 },
      },
    ],
    troubleshooting: [
      {
        symptom: '找不到執行檔（not-found）',
        fix: '設定 ESPHOME_BIN 指向 esphome 執行檔，或確認已用 pip 安裝 esphome 且 PATH 可找到。',
      },
      {
        symptom: '提示設定檔不存在或不是 .yaml/.yml',
        fix: 'configPath 必須是實際存在的檔案且副檔名為 .yaml 或 .yml；Windows 路徑建議用絕對路徑。',
      },
      {
        symptom: 'YAML 內含 !secret 但驗證失敗',
        fix: '貼上內容模式沒有 secrets.yaml；改用 configPath 指向實際設定檔，讓 ESPHome 讀取同目錄的 secrets.yaml。',
      },
    ],
    safety: [
      '只提供版本、說明、驗證與 hash；刻意不提供 compile、upload、run、logs 等編譯／燒錄／控制功能。',
      '不使用 --show-secrets，輸出維持 ESPHome 預設遮罩；但仍請避免把含敏感資訊的設定貼到公開場合。',
      '貼上的 YAML 只寫入系統暫存目錄，執行完立即刪除；驗證與 hash 都不會連線或改動設備。',
    ],
  },

  nmap: {
    icon: 'NMP',
    prefix: 'nmap_',
    title: 'Nmap 區網探索',
    tagline: '私有網段的主機探索與單一設備 TCP 埠檢查',
    overview:
      '包裝 Nmap CLI 的唯讀／安全操作：版本、說明、本機介面與路由（--iflist）、CIDR 目標展開（-sL -n）、區網主機探索（-sn -n）與單一設備 TCP connect scan（-sT -Pn -n）。' +
      '安全限制寫死：目標只接受私有／loopback／link-local IP 或 /24（IPv6 /120）以內 CIDR；不提供 UDP、OS 偵測、版本偵測或 NSE 腳本。',
    prerequisites: [
      '需要 nmap 執行檔：放到 .tools/nmap/、設定 NMAP_BIN，或讓 PATH 找得到 nmap。',
      '目標只接受私有／loopback／link-local 網段；公網位址與主機名稱一律拒絕。',
      'CIDR 最大 /24（IPv4）或 /120（IPv6）；埠檢查只接受單一 IP 與 1–50 個 TCP 埠。',
      '逾時 5–300 秒（預設 60）；輸出上限 30000 字元。',
    ],
    steps: [
      {
        title: '確認本機介面與工具',
        body: '先按「版本」、「說明」與「本機介面」：--iflist 只列本機網卡與路由，不送封包。',
      },
      {
        title: '先展開目標清單',
        body: '填入 CIDR 後按「列出目標清單」：-sL -n 只展開會碰到的 IP，不送探測封包，適合掃描前確認範圍。',
      },
      {
        title: '探索或檢查埠',
        body: '「區網主機探索」用 -sn -n 找存活主機；「檢查 TCP 埠」用 -sT -Pn -n 對單一設備量測指定埠（例如 80、554、502、1883、8000、37777）。',
      },
    ],
    examples: [
      { tool: 'nmap_version', note: '確認 Nmap 版本，不掃描', input: {} },
      { tool: 'nmap_interface_list', note: '列出本機介面與路由', input: {} },
      { tool: 'nmap_list_targets', note: '展開 /24 會掃到的 IP 清單（不送封包）', input: { target: '192.168.1.0/24' } },
      { tool: 'nmap_host_discovery', note: '找區網存活設備', input: { target: '192.168.1.0/24', timeoutSec: 60 } },
      {
        tool: 'nmap_port_check',
        note: '檢查一台攝影機／控制器的常見 TCP 埠',
        input: { target: '192.168.1.64', ports: [80, 554, 8000, 37777] },
      },
    ],
    troubleshooting: [
      {
        symptom: '要求被拒絕：只允許私有／loopback／link-local',
        fix: '目標必須是 10/8、172.16/12、192.168/16、127/8、169.254/16（或 IPv6 ULA／link-local／::1）；不支援公網與主機名稱。',
      },
      {
        symptom: 'CIDR 範圍太大',
        fix: '最大 /24（IPv4）或 /120（IPv6）。把網段切小，例如 /23 拆成兩個 /24 分別掃。',
      },
      {
        symptom: '找不到存活主機或埠全關',
        fix: '確認目標網段與本機介面相符、沒有 VLAN 隔離或防火牆；部分設備會擋 ping 但仍有開放埠，可直接用埠檢查。',
      },
      {
        symptom: '埠檢查被拒：target 需為單一 IP',
        fix: 'nmap_port_check 只接受單一 IP（或 /32）；不要填 CIDR。埠最多 50 個。',
      },
    ],
    safety: [
      '只掃描自己有權管理的網段；掃描會對目標送封包，可能觸發 IDS 或資安告警。',
      '只提供 TCP connect scan；不提供 UDP、OS 偵測、版本偵測、NSE 腳本或漏洞掃描，也不會寫入設備。',
      '私有網段限制、/24 上限、50 埠上限與逾時上限都寫死在程式碼，呼叫端無法放寬。',
    ],
  },

  go2rtc: {
    icon: 'G2R',
    prefix: 'go2rtc_',
    title: 'go2rtc 串流閘道',
    tagline: '讀取 API／串流清單、ONVIF 探索與 streams 設定驗證',
    overview:
      '包裝 go2rtc（RTSP／ONVIF 攝影機串流閘道）：版本、說明、讀取已啟動實例的 /api、/api/streams 與 /api/onvif，以及用只綁 127.0.0.1 的暫時實例驗證 streams 設定。' +
      'API 只允許 loopback／私有 IP；設定驗證只接受 rtsp／rtsps／onvif／http／https 來源，拒絕 exec／ffmpeg 等可執行指令來源；URL 密碼會遮罩。',
    prerequisites: [
      '需要 go2rtc 執行檔：放到 .tools/go2rtc/、設定 GO2RTC_BIN，或讓 PATH 找得到 go2rtc。',
      'API 查詢需要一個已啟動的 go2rtc；baseUrl 只接受 loopback／私有／link-local IP，預設 http://127.0.0.1:1984。',
      '設定驗證的 streams 為 1–64 筆「名稱 → URL」，URL scheme 只接受 http／https／onvif／rtsps／rtsp。',
      '逾時 3–120 秒（預設 15）；輸出上限 30000 字元。',
    ],
    steps: [
      {
        title: '版本與說明',
        body: '按「版本」執行 go2rtc -version；按「說明」執行 go2rtc --help。兩者都不啟動服務。',
      },
      {
        title: '讀取已啟動實例',
        body: '填入 baseUrl 與逾時，然後按「API 資訊」、「串流清單」或「ONVIF 探索」。後者走 /api/onvif（WS-Discovery multicast），需在與攝影機同一區網的主機上執行。',
      },
      {
        title: '驗證 streams 設定',
        body: '在文字框輸入 JSON（名稱 → URL）。系統會起暫時 go2rtc（api／rtsp／webrtc 都只綁 127.0.0.1），查完 /api/streams 後立即關閉；不會真的拉流，也不會控制攝影機。',
      },
    ],
    examples: [
      { tool: 'go2rtc_version', note: '確認 go2rtc 版本，不啟動服務', input: {} },
      { tool: 'go2rtc_api_info', note: '讀取本機 go2rtc 的 /api', input: { baseUrl: 'http://127.0.0.1:1984', timeoutSec: 15 } },
      { tool: 'go2rtc_list_streams', note: '列出已設定串流與生產者／消費者', input: { baseUrl: 'http://127.0.0.1:1984' } },
      { tool: 'go2rtc_onvif_discover', note: '在區網主機上觸發 ONVIF 探索', input: { baseUrl: 'http://192.168.1.10:1984' } },
      {
        tool: 'go2rtc_validate_config',
        note: '用暫時實例驗證 streams 設定能否載入',
        input: { streams: { cam1: 'rtsp://192.168.1.64:554/stream1' }, timeoutSec: 15 },
      },
    ],
    troubleshooting: [
      {
        symptom: '連不上 API（connect-failed）',
        fix: '確認該主機的 go2rtc 已啟動、baseUrl 的 IP 與埠正確、API 監聽位址允許連線；不可使用主機名稱或公網 IP。',
      },
      {
        symptom: '提示 scheme 不允許',
        fix: '只接受 rtsp／rtsps／onvif／http／https；exec、ffmpeg 等可執行指令來源會被拒絕，這是刻意的安全限制。',
      },
      {
        symptom: '設定驗證逾時或暫時實例啟動失敗',
        fix: '檢查 streams 名稱與 URL 是否正確、來源是否可解析；錯誤輸出中的 URL 密碼已遮罩。必要時把 timeoutSec 拉高（最多 120 秒）。',
      },
      {
        symptom: 'ONVIF 探索找不到攝影機',
        fix: '探索使用 multicast，需在與攝影機同一區網的主機上執行；跨 VLAN／VPN 通常收不到回應。',
      },
    ],
    safety: [
      'API 只連 loopback／私有／link-local IP；設定驗證的暫時實例只綁 127.0.0.1 且查完即關閉。',
      '不提供 PTZ 或任何寫入／控制攝影機的操作；設定驗證不拉流、不錄影。',
      '只接受 rtsp／rtsps／onvif／http／https 來源，拒絕 exec／ffmpeg 等可執行指令。',
      '結果與錯誤訊息中的 URL 密碼會遮罩；輸出上限 30000 字元。',
    ],
  },

  'node-red': {
    icon: 'NRE',
    prefix: 'node_red_',
    title: 'Node-RED 流程控制',
    tagline: 'CLI 自檢、Admin API 唯讀查詢、safe-mode 驗證與 confirm 控制',
    overview:
      '包裝 Node-RED：版本／help／admin help、讀取已啟動實例的 /diagnostics、/flows、/nodes，' +
      '用只綁 127.0.0.1 的暫時 safe-mode 實例驗證 flows，以及部署／新增 tab／刪除 tab／觸發 inject。' +
      '所有控制類都要 confirm=true 才會執行；部署前自動備份目前 flows 並帶 rev，密碼類欄位遮罩為 ***MASKED***。',
    prerequisites: [
      '需要 Node-RED：放到 .tools/node-red/（node_modules/node-red/red.js）、設定 NODE_RED_BIN，或讓 PATH 找得到 node-red。',
      'API 查詢與控制需要一個已啟動的 Node-RED；baseUrl 只接受 loopback／私有 IP，預設 http://127.0.0.1:1880。',
      '若 Node-RED 啟用認證，設定環境變數 NODE_RED_TOKEN（Bearer token）；面板不提供 token 欄位。',
      '備份目錄可用 NODE_RED_BACKUP_DIR 指定，預設 ~/.node-red-mcp-backups；逾時 3–120 秒（預設 20）。',
    ],
    steps: [
      {
        title: '版本與說明',
        body: '按「版本」、「說明」或「admin 說明」只執行 CLI 自檢，不啟動也不連線 Node-RED。',
      },
      {
        title: '唯讀查詢',
        body: '填入 baseUrl 與逾時，按「診斷資訊」、「flows 摘要」、「已安裝節點」或「完整 flows」。完整 flows 的密碼欄位會遮罩；超過 200000 字元只回摘要。',
      },
      {
        title: '安全模式驗證',
        body: '在 flows JSON 貼上陣列後按「安全模式驗證」：系統會起只綁 127.0.0.1、--safe 的暫時實例載入但不執行，查完立即關閉，並檢查重複 id 與指向不存在節點的 wires。',
      },
      {
        title: '預覽後再控制',
        body: '部署、新增、刪除、觸發都先不勾 confirm 送出，確認預覽內容；勾選 confirm 再送一次才會真的呼叫 API。部署會先備份目前 flows 並帶 GET /flows 取得的 rev。',
      },
    ],
    examples: [
      { tool: 'node_red_version', note: '確認 Node-RED 版本，不連線', input: {} },
      { tool: 'node_red_flows_summary', note: '讀取本機 Node-RED 的 flows 摘要', input: { baseUrl: 'http://127.0.0.1:1880', timeoutSec: 20 } },
      {
        tool: 'node_red_validate_flows',
        note: '用暫時 safe-mode 實例驗證 flows 能否載入',
        input: { flows: [{ id: 'tab1', type: 'tab', label: 'Main', wires: [] }] },
      },
      {
        tool: 'node_red_deploy_flows',
        note: '先確認預覽（不含 confirm）；確認後再帶 confirm=true 真正部署',
        input: { flows: [{ id: 'tab1', type: 'tab', label: 'Main', wires: [] }], deploymentType: 'full' },
      },
    ],
    troubleshooting: [
      {
        symptom: '找不到 node-red 執行檔或啟動失敗',
        fix: '確認 .tools/node-red/node_modules/node-red/red.js 存在、NODE_RED_BIN 指向正確執行檔，或 node-red 在 PATH 中。',
      },
      {
        symptom: 'HTTP 401／403 或連不上 baseUrl',
        fix: '確認 Node-RED 已啟動、baseUrl 的 IP 與埠號正確；需要認證時設定 NODE_RED_TOKEN，且不可使用主機名稱或公網 IP。',
      },
      {
        symptom: '部署後密碼變成 ***MASKED***',
        fix: 'get_flows 會遮罩敏感欄位；把遮罩後的 flows 原樣部署回去會把字面 ***MASKED*** 寫入設定。部署前請在備份或原始流程補回真正密碼。',
      },
      {
        symptom: '安全模式驗證逾時',
        fix: '先確認 flows 是合法 JSON 陣列且每個節點有字串 id／type；必要時把 timeoutSec 拉高（最多 120 秒）。',
      },
    ],
    safety: [
      'API 只連 loopback／私有 IP；token 只從 NODE_RED_TOKEN 讀取，不寫進結果。',
      '控制類（deploy／add／delete／trigger_inject）一律要 confirm=true；未帶只回預覽，不呼叫寫入 API。',
      '部署前先備份目前 flows 並帶 rev 防止覆蓋同時發生的修改；1–2000 個節點／5 MB 上限。',
      'trigger inject 可能讓接真實設備的流程產生實際輸出；delete 與 deploy 前務必先看預覽。',
      '輸出上限 30000 字元（get_flows 超過 200000 字元只回摘要）；密碼類欄位遮罩為 ***MASKED***。',
    ],
  },

  xknx: {
    icon: 'KNX',
    prefix: 'xknx_',
    title: 'xknx KNX 唯讀',
    tagline: 'KNX/IP 閘道掃描、群組唯讀讀取與離線 DPT／位址解析',
    overview:
      '包裝 xknx：版本、CLI 子指令說明、區網 KNX/IP 閘道 UDP 掃描、經閘道唯讀讀取群組位址，' +
      '以及離線 DPT hex 解碼與群組／個體位址解析。只提供讀取與離線計算，刻意不提供 group write 或 monitor。',
    prerequisites: [
      '需要 xknx：放到 .tools/xknx/（venv/Scripts/xknx.exe 或 venv/bin/xknx）、設定 XKNX_BIN，或讓 PATH 找得到 xknx。',
      '版本與 DPT 解碼會使用與 xknx 同環境的 Python（或由 XKNX_BIN 相鄰的 python 執行檔）。',
      'group_read 的 gateway 只接受私有 IP（可帶埠號，通常 3671）；scan 的 localIp 只接受不帶埠號的私有 IP。',
      '逾時：scan 1–30 秒（預設 5）、group read 3–120 秒（預設 15）；輸出上限 30000 字元。',
    ],
    steps: [
      {
        title: '版本與說明',
        body: '按「版本」取得 xknx 版本；選擇子指令後按「說明」只看 --help，不會執行子指令。',
      },
      {
        title: '掃描閘道',
        body: '按「掃描閘道」用 UDP multicast 找區網 KNX/IP 閘道；跨 VLAN 或 VPN 收不到時，改用 group read 直接指定閘道 IP。',
      },
      {
        title: '唯讀群組讀取',
        body: '填入閘道 IP（可帶 :3671）、群組位址（例如 1/2/3）與選填 DPT 型別（例如 9.001 或 temperature），按「讀取群組位址」。只送出讀取請求。',
      },
      {
        title: '離線解碼與位址解析',
        body: 'DPT 解碼輸入型別與 hex（例如 9.001 與 0C1A）；位址解析可選 group（1/2/3）或 individual（1.1.5），回傳原始 16-bit 值。兩者都不連線。',
      },
    ],
    examples: [
      { tool: 'xknx_version', note: '確認 xknx 版本，不連線', input: {} },
      { tool: 'xknx_help', note: '查看 group read 子指令說明', input: { subcommand: 'group read' } },
      { tool: 'xknx_decode_dpt', note: '離線解碼 9.001 溫度 0C1A → 21.0 °C', input: { valueType: '9.001', hexBytes: '0C1A' } },
      { tool: 'xknx_parse_address', note: '解析群組位址 1/2/3 的原始 16-bit 值', input: { kind: 'group', address: '1/2/3' } },
      {
        tool: 'xknx_group_read',
        note: '經閘道唯讀讀取群組位址（只送讀取請求）',
        input: { gateway: '192.168.1.10:3671', groupAddress: '1/2/3', valueType: 'temperature', timeoutSec: 15 },
      },
    ],
    troubleshooting: [
      {
        symptom: '找不到 xknx 或同環境 Python',
        fix: '確認 .tools/xknx/venv 內的 xknx 與 python 存在，或設定 XKNX_BIN 指向該環境的 xknx 執行檔。',
      },
      {
        symptom: '掃描不到閘道',
        fix: 'scan 使用 UDP multicast；需在與閘道同一區網的主機上執行。跨 VLAN 時直接用 group_read 指定閘道私有 IP。',
      },
      {
        symptom: '提示不認得的 DPT 型別或 hex 格式錯誤',
        fix: 'valueType 可填 9.001、temperature 等；hexBytes 需為偶數長度 hex（最多 32 位元組），可含空白、冒號、逗號或連字號。',
      },
      {
        symptom: 'group read 逾時',
        fix: '確認閘道 IP／埠號、KNX 匯流排連線與群組位址正確；必要時把 timeoutSec 拉高（最多 120 秒）。',
      },
    ],
    safety: [
      '只提供 version／help／scan／group read／decode／parse，刻意不提供 group write 或 monitor。',
      'group read 只送讀取請求，不寫入匯流排、不控制 KNX 設備。',
      'gateway 與 localIp 只接受私有／loopback IP，不連公網，不接受主機名稱。',
      'decode 與 parse 是純離線計算；輸出上限 30000 字元。',
    ],
  },

  mosquitto: {
    icon: 'MOS',
    prefix: 'mosquitto_',
    title: 'Mosquitto 唯讀訂閱',
    tagline: 'broker 檢查、$SYS 系統主題、單次訂閱與設定／topic 比對',
    overview:
      '包裝 Eclipse Mosquitto：版本、broker／sub／pub 說明、離線驗證 mosquitto.conf、訂閱 $SYS/broker/version 確認 broker 活著、' +
      '讀取 $SYS 系統主題、訂閱單一 topic filter 收指定筆數，以及離線比對 topic filter。只訂閱、不發佈。',
    prerequisites: [
      '需要 Mosquitto：mosquitto／mosquitto_sub／mosquitto_pub 放到 .tools/mosquitto/，或用 MOSQUITTO_BIN／MOSQUITTO_SUB_BIN／MOSQUITTO_PUB_BIN 指定。',
      'broker host 只接受 IP 位址的 loopback／私有／link-local 位址（例如 192.168.1.10、127.0.0.1），不接受主機名稱。',
      '需要帳密時設定環境變數 MOSQUITTO_USERNAME／MOSQUITTO_PASSWORD；面板不提供帳密欄位，密碼也不會出現在結果中。',
      'port 1–65535（預設 1883）、timeoutSec 1–60（預設 10）；TLS 可用 cafile 指定 CA 憑證檔。',
    ],
    steps: [
      {
        title: '版本與說明',
        body: '按「版本」讀 mosquitto_sub --help 的版本行；選 which（sub／broker／pub）後按「說明」只看 help，不啟動 broker、不連線。',
      },
      {
        title: '離線驗證設定檔',
        body: '輸入 mosquitto.conf 路徑後按「驗證設定檔」：執行 mosquitto -c <path> --test-config，只驗證不啟動 broker。',
      },
      {
        title: '檢查 broker 與 $SYS',
        body: '填入私有 IP、埠號、逾時與選填 cafile，按「檢查 broker」訂閱 $SYS/broker/version 一筆；按「讀取 $SYS」可指定後綴（例如 clients/connected、uptime）與筆數。',
      },
      {
        title: '單次訂閱與離線比對',
        body: '填 topic filter（可含 +／#）、筆數、QoS 與 retained-only 後按「訂閱收訊息」；要確認 filter 規則時用下方「離線比對 topic filter」，不連 broker。',
      },
    ],
    examples: [
      { tool: 'mosquitto_version', note: '確認 Mosquitto 版本，不連 broker', input: {} },
      { tool: 'mosquitto_test_config', note: '離線驗證 mosquitto.conf', input: { configPath: 'C:/Program Files/mosquitto/mosquitto.conf' } },
      { tool: 'mosquitto_check_broker', note: '訂閱 $SYS/broker/version 確認 broker 活著', input: { host: '192.168.1.10', port: 1883, timeoutSec: 10 } },
      { tool: 'mosquitto_broker_sys', note: '讀取 $SYS/broker/clients/connected', input: { host: '192.168.1.10', sysSuffix: 'clients/connected', count: 1 } },
      { tool: 'mosquitto_subscribe_once', note: '訂閱一個 topic filter 收 1 筆訊息', input: { host: '192.168.1.10', topic: 'site/+/temp', count: 1, qos: 0 } },
      { tool: 'mosquitto_topic_match', note: '離線檢查 filter 是否比對到 topic', input: { topicFilter: 'site/+/temp', topic: 'site/pump1/temp' } },
    ],
    troubleshooting: [
      {
        symptom: '提示找不到執行檔或 version 沒有輸出',
        fix: '確認 .tools/mosquitto/ 下有 mosquitto、mosquitto_sub、mosquitto_pub，或設定對應的 *_BIN 環境變數。',
      },
      {
        symptom: 'broker 無回應或 subscribe 逾時',
        fix: '確認 broker 已啟動、host／port 正確、帳密（MOSQUITTO_USERNAME／MOSQUITTO_PASSWORD）與 ACL 允許訂閱；$SYS 可能被停用或 ACL 擋下。',
      },
      {
        symptom: 'mosquitto_test_config 失敗',
        fix: '依照錯誤輸出修正 mosquitto.conf（語法、憑證路徑、port 等）；details.output 有完整輸出。',
      },
      {
        symptom: 'topic_match 回不會比對',
        fix: '+ 只能單獨佔一層、# 只能單獨在最後一層；$ 開頭的系統主題不會被 # 或 + 開頭的 filter 比對到，需以 $SYS/... 開頭。',
      },
    ],
    safety: [
      '只提供訂閱與唯讀查詢，刻意不提供發佈工具，不會對控制類 topic 寫入或控制設備。',
      'broker 只允許 loopback／私有／link-local IP；不接受主機名稱或公網 broker。',
      '帳密只從環境變數 MOSQUITTO_USERNAME／MOSQUITTO_PASSWORD 讀取，不經呼叫參數；錯誤訊息與輸出會遮掉密碼。',
      'test_config 只驗證設定檔，不啟動 broker；輸出上限 30000 字元。',
    ],
  },
  tshark: {
  "icon": "TSH",
  "prefix": "tshark_",
  "title": "TShark 封包分析",
  "tagline": "讀取已儲存封包、協定分佈與異常資訊",
  "overview": "用 Wireshark 的命令列解碼引擎分析本地 PCAP / PCAPNG；不啟動即時擷取。先統計協定，再以 display filter 與欄位定位實際通訊。",
  "prerequisites": [
    "Wireshark/TShark CLI（vic-worknote 的 .tools/tshark/portable/App/Wireshark 已核對官方 5.0.1；其他電腦可使用 TSHARK_BIN / CAPINFOS_BIN）。",
    "既有且經授權的本地 .pcap 或 .pcapng；每檔最多 100 MiB。"
  ],
  "examples": [
    {
      "tool": "tshark_version",
      "note": "確認本機版本",
      "input": {}
    },
    {
      "tool": "tshark_weak_current_scan",
      "note": "分析自行提供的合成檔案；請替換檔案路徑",
      "input": {
        "pcapPath": "C:/demo/sample.pcap"
      }
    },
    {
      "tool": "tshark_read_pcap",
      "note": "Modbus 功能碼與暫存器欄位",
      "input": {
        "pcapPath": "C:/demo/sample.pcap",
        "displayFilter": "modbus",
        "fields": [
          "frame.number",
          "modbus.func_code",
          "modbus.regval_uint16"
        ]
      }
    }
  ],
  "safety": [
    "只讀本地封包檔，不啟動擷取、不注入封包；關閉 DNS 名稱解析。",
    "PCAP 可能包含地址、認證資料或隱私；勿外傳。零筆只代表這份封包中的解碼結果。"
  ],
  "steps": [
    {
      "title": "確認版本",
      "body": "選 tshark_version；先驗證本地分析器是否取得。"
    },
    {
      "title": "協定分佈",
      "body": "選 tshark_weak_current_scan 或 tshark_pcap_summary，填入檔案絕對路徑。"
    },
    {
      "title": "比對請求與回應",
      "body": "用 tshark_read_pcap 選欄位與 modbus 或 mqtt 等 displayFilter；用 tshark_expert_info 查異常分組。"
    }
  ],
  "troubleshooting": [
    {
      "symptom": "找不到 CLI",
      "fix": "核對本地可攜版或 TSHARK_BIN；不需為離線分析另安裝 Npcap。"
    },
    {
      "symptom": "查不到特定協定",
      "fix": "先用 tshark_list_protocols 確認 dissector 名稱，檢查封包是否完整／加密。"
    }
  ]
},
  opcua: {
  "icon": "OPC",
  "prefix": "opcua_",
  "title": "OPC UA 唯讀診斷",
  "tagline": "NodeId、品質碼、時間戳與訂閱",
  "overview": "NodeOPCUA 客戶端在獨立限時程序執行。協助對照閘道、PLC、SCADA 的命名空間與節點狀態；不提供寫入或方法呼叫。",
  "prerequisites": [
    "已授權的私有 IP OPC UA endpoint（opc.tcp://IP:port）。",
    "正式案場使用 Basic256Sha256 SignAndEncrypt 與預先信任的 OPCUA_PKI_DIR；帳密僅讀環境變數 OPCUA_USERNAME / OPCUA_PASSWORD。None 僅用匿名、經允許的測試端點。"
  ],
  "examples": [
    {
      "tool": "opcua_parse_nodeid",
      "note": "離線 NodeId 格式",
      "input": {
        "nodeId": "ns=2;s=DemoAHU.Temp"
      }
    },
    {
      "tool": "opcua_read",
      "note": "本機模擬端點，需已啟動測試 Server",
      "input": {
        "url": "opc.tcp://127.0.0.1:4840",
        "nodeId": "ns=2;s=DemoAHU.Temp"
      }
    }
  ],
  "safety": [
    "只讀、只連明確指定私有 IP；NodeId 受限、瀏覽/訂閱/輸出有界。",
    "不自動信任未知憑證，不將密碼送到未驗證／無加密端點。"
  ],
  "steps": [
    {
      "title": "探索與命名空間",
      "body": "opcua_discover 看安全政策、opcua_server_info 核對 NamespaceArray。"
    },
    {
      "title": "找點位",
      "body": "opcua_browse 或 opcua_resolve_path 尋找指定 NodeId。"
    },
    {
      "title": "判斷讀值",
      "body": "opcua_read 檢查品質和兩種時間戳，opcua_subscribe_once 短時間觀察資料變化。"
    }
  ],
  "troubleshooting": [
    {
      "symptom": "安全政策不相容",
      "fix": "先檢查 endpoint 與憑證信任；不要關閉正式設備安全。"
    },
    {
      "symptom": "沒收到變化事件",
      "fix": "短時間無事件不代表離線，確認 server status、更新條件與時間戳。"
    }
  ]
},
  z2m: {
  "icon": "Z2M",
  "prefix": "z2m_",
  "title": "Zigbee2MQTT 診斷",
  "tagline": "橋接狀態、設備配對、群組與遙測",
  "overview": "使用 MQTT 客戶端訂閱固定 Zigbee2MQTT 診斷主題，檢查 bridge、interview、availability 與單一設備遙測。",
  "prerequisites": [
    "MQTT broker 私有 IP、授權診斷訂閱所需主題。",
    "帳密僅讀 Z2M_MQTT_USERNAME / Z2M_MQTT_PASSWORD；非 loopback 使用帳密須 TLS，必要時依本機信任憑證配置。"
  ],
  "examples": [
    {
      "tool": "z2m_parse_topic",
      "note": "離線識別控制主題",
      "input": {
        "topic": "zigbee2mqtt/demo/set"
      }
    },
    {
      "tool": "z2m_device_state",
      "note": "本機模擬 broker 範例",
      "input": {
        "host": "127.0.0.1",
        "friendlyName": "demo"
      }
    }
  ],
  "safety": [
    "不發佈、不觸發 set/get、bridge/request 或配對。",
    "保留 retained 標記；沒有資料或舊資料都不等於設備離線。"
  ],
  "steps": [
    {
      "title": "先查橋接",
      "body": "z2m_bridge_state 和 z2m_bridge_info。"
    },
    {
      "title": "再查設備",
      "body": "z2m_list_devices、z2m_list_groups 與 z2m_availability。"
    },
    {
      "title": "看單點",
      "body": "z2m_device_state 填 friendlyName；z2m_validate_config 可離線檢查 YAML。"
    }
  ],
  "troubleshooting": [
    {
      "symptom": "無 retained 訊息",
      "fix": "等待新回報或核對 baseTopic、ACL、availability 設定。"
    },
    {
      "symptom": "無法配對／interview",
      "fix": "查看設備清單狀態，使用原廠／管理工具修正，不由診斷程式控制。"
    }
  ]
},
  onvif: {
  "icon": "ONV",
  "prefix": "onvif_",
  "title": "ONVIF 攝影機查詢",
  "tagline": "SOAP 服務、攝影機時鐘、Profile 與串流 URI",
  "overview": "固定 ONVIF Get* SOAP 診斷，先確認 ONVIF 端點再查攝影機資訊、Media v1 Profiles、串流 URI 和 PTZ 狀態。",
  "prerequisites": [
    "明確指定的私有 IP 與 ONVIF 服務路徑／埠。",
    "帳密由 ONVIF_USERNAME / ONVIF_PASSWORD 環境變數送 WS-Security PasswordDigest；HTTPS 不停用憑證驗證。"
  ],
  "examples": [
    {
      "tool": "onvif_about",
      "note": "離線診斷流程",
      "input": {}
    },
    {
      "tool": "onvif_profiles",
      "note": "僅本機模擬設備範例",
      "input": {
        "host": "127.0.0.1",
        "port": 8000
      }
    }
  ],
  "safety": [
    "只有 Get 操作，無 PTZ 移動、回復原廠或設定寫入。",
    "不追蹤對方公告網址／HTTP redirect，遮罩 URI 使用者資訊及查詢字串；沒有播放或儲存影像。"
  ],
  "steps": [
    {
      "title": "確認通訊",
      "body": "onvif_check_endpoint 及 onvif_system_datetime 確認 SOAP 與時間。"
    },
    {
      "title": "設備和服務",
      "body": "onvif_device_info、onvif_capabilities、onvif_profiles。"
    },
    {
      "title": "串流資訊",
      "body": "使用 Profile token 讀取 onvif_stream_uri 或 onvif_snapshot_uri，再依法授權用 ffprobe 確認串流。"
    }
  ],
  "troubleshooting": [
    {
      "symptom": "有開埠但非 ONVIF",
      "fix": "確認廠牌啟用了 ONVIF、使用正確路徑，必要時先查時間。"
    },
    {
      "symptom": "Media2 或 Digest-only",
      "fix": "此版使用 Media v1 與 WS-Security；依廠商支援情形使用原廠工具。"
    }
  ]
},
};
