/**
 * 應用外殼。
 *
 * 職責：讀命令目錄 → 決定有哪些模組 → hash 路由 → 掛載對應面板。
 * 這裡刻意不含任何業務邏輯；新增一個模組只要在 MODULES 加一筆。
 *
 * 為什麼要讀目錄再渲染導覽？因為側欄要能誠實反映「伺服器上真的有什麼命令」。
 * 少寫一個模組時，面板會缺一頁，但 Agent 端的工具清單不會騙人 —— 兩邊都來自同一份 registry。
 */
import { fetchCatalog, ApiError } from './api.js';
import { h, clear, toast } from './dom.js';
import { createAddressBookView } from './view-addressbook.js';
import { createBacnetView } from './view-bacnet.js';
import { createFdView } from './view-fd.js';
import { createGuideView } from './view-guide.js';
import { GUIDE_STORE_KEY, GUIDES, GUIDE_ORDER } from './guides.js';
import { createMbpollView } from './view-mbpoll.js';
import { createMediamtxView } from './view-mediamtx.js';
import { createModbusView } from './view-modbus.js';
import { createMqttxView } from './view-mqttx.js';
import { createNetscanView } from './view-netscan.js';

/** 面板註冊表：command 前綴 → 模組。always=true 的頁面不依命令前綴顯示。 */
const MODULES = [
  {
    id: 'guide',
    icon: 'DOC',
    title: '使用教學',
    desc: '八個模組的概觀、前置條件、面板逐步操作、MCP 範例、排錯與安全界線。',
    always: true,
    create: createGuideView,
  },
  {
    id: 'addressbook',
    prefix: 'addressbook_',
    icon: 'ADR',
    title: '案場地址簿',
    desc: '內建＋外部覆寫的案場設定：comId、BA 點位、警報對照、測試訊框；可搜尋、新增、刪除與匯入，寫入保留 .bak。',
    create: createAddressBookView,
  },
  {
    id: 'netscan',
    prefix: 'netscan_',
    icon: 'NET',
    title: '網路掃描',
    desc: '從本機探測 IPv4 網段：TCP 連通性探測 + ARP 快取補充，找出存活主機與開放連接埠。',
    create: createNetscanView,
  },
  {
    id: 'fd',
    prefix: 'fd_',
    icon: 'FD',
    title: '檔案搜尋',
    desc: '包裝 fd CLI：以 regex 或 glob 在指定目錄列出檔案與資料夾。唯讀、不讀內容，結果與耗時都有上限。',
    create: createFdView,
  },
  {
    id: 'modbus',
    prefix: 'modbus_',
    icon: 'BUS',
    title: 'Modbus 讀寫',
    desc: 'Modbus TCP 讀寫台：五種資料型別、四種字序、工程比例、位元切換、輪詢與唯讀鎖定。',
    create: createModbusView,
  },
  {
    id: 'mbpoll',
    prefix: 'mbpoll_',
    icon: 'MBP',
    title: 'mbpoll 讀取',
    desc: '包裝 mbpoll CLI：以 Modbus TCP／RTU 單次讀取 FC1–FC4；只讀不寫，不送任何控制命令。',
    create: createMbpollView,
  },
  {
    id: 'bacnet',
    prefix: 'bacnet_',
    icon: 'BAC',
    title: 'BACnet 探索',
    desc: '包裝 bacnet-stack 的 bacwi／bacrp／bacepics：Who-Is 探索、ReadProperty、EPICS 清單；只讀不寫。',
    create: createBacnetView,
  },
  {
    id: 'mqttx',
    prefix: 'mqttx_',
    icon: 'MQ',
    title: 'MQTT 發布／訂閱',
    desc: '包裝官方 MQTTX CLI：發布訊息、單次訂閱、版本與說明；不提供壓測、模擬或自我更新。',
    create: createMqttxView,
  },
  {
    id: 'mediamtx',
    prefix: 'mediamtx_',
    icon: 'MTX',
    title: 'MediaMTX 監看',
    desc: '包裝 MediaMTX CLI 與 Control API：驗證設定檔、唯讀查詢路徑／錄影／設定、掃本機錄影檔回放；寫入設定檔與停止／恢復串流只在面板、且可還原。',
    create: createMediamtxView,
  },
];

const THEME_KEY = 'mcps.theme';

const els = {
  nav: document.getElementById('nav'),
  content: document.getElementById('content'),
  pageEyebrow: document.getElementById('page-eyebrow'),
  pageTitle: document.getElementById('page-title'),
  pageDesc: document.getElementById('page-desc'),
  topbarSide: document.getElementById('topbar-side'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  statusMeta: document.getElementById('status-meta'),
  brandSub: document.getElementById('brand-sub'),
  mcpLink: document.getElementById('mcp-link'),
};

let activeView = null;
let activeId = null;
let catalog = [];

/** 全域狀態列，面板透過它回報。 */
function setStatus(state, text, meta = '') {
  els.statusDot.dataset.state = state;
  els.statusText.textContent = text;
  els.statusMeta.textContent = meta;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* ignore */
  }
  const button = document.getElementById('theme-toggle');
  if (button) {
    button.textContent = theme === 'light' ? 'NIGHT' : 'DAY';
    button.setAttribute('aria-label', theme === 'light' ? '切換為深色主題' : '切換為淺色主題');
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f3efe4' : '#080c10');
}

function initTheme() {
  let theme = 'dark';
  try {
    theme = localStorage.getItem(THEME_KEY) ?? 'dark';
  } catch {
    /* ignore */
  }
  applyTheme(theme);
}

function renderNav() {
  clear(els.nav);
  for (const module of MODULES) {
    const tools = module.always ? [] : catalog.filter((command) => command.name.startsWith(module.prefix));
    if (!module.always && tools.length === 0) continue; // 伺服器沒掛這個模組就不顯示，避免點進去一片空白
    const count = module.always ? GUIDE_ORDER.length : tools.length;
    const item = h(
      'button',
      {
        class: 'nav-item',
        type: 'button',
        'data-module': module.id,
        'aria-label': module.title,
        ...(activeId === module.id ? { 'aria-current': 'page' } : {}),
      },
      h('span', { class: 'nav-icon' }, module.icon),
      h('span', { class: 'nav-label' }, module.title),
      h('span', { class: 'nav-badge' }, String(count).padStart(2, '0')),
    );
    item.addEventListener('click', () => {
      location.hash = `#/${module.id}`;
    });
    els.nav.append(item);
  }

  const total = catalog.length;
  els.brandSub.textContent = `${String(total).padStart(2, '0')} COMMANDS`;
}

function currentRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const id = raw.split('/')[0];
  const known = MODULES.find((module) => module.id === id);
  return known ?? MODULES[0];
}

function mount(module) {
  if (activeView?.unmount) activeView.unmount();
  clear(els.content);
  clear(els.topbarSide);

  const themeButton = h('button', {
    class: 'btn btn-sm btn-ghost',
    type: 'button',
    id: 'theme-toggle',
    title: '切換明暗主題',
    onclick: () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'),
  });
  els.topbarSide.append(themeButton);
  themeButton.textContent = document.documentElement.dataset.theme === 'light' ? 'NIGHT' : 'DAY';

  if (!module.always) {
    const guideButton = h(
      'button',
      { class: 'btn btn-sm btn-ghost', type: 'button', id: 'guide-link', title: '查看這個模組的教學' },
      '教學',
    );
    guideButton.addEventListener('click', () => {
      if (GUIDES[module.id]) {
        try {
          localStorage.setItem(GUIDE_STORE_KEY, module.id);
        } catch {
          /* 私密模式 */
        }
      }
      location.hash = '#/guide';
    });
    els.topbarSide.append(guideButton);
  }

  const tools = module.always ? catalog : catalog.filter((command) => command.name.startsWith(module.prefix));
  if (!module.always && tools.length === 0) {
    els.pageEyebrow.textContent = 'SYSTEM / MISSING';
    els.pageTitle.textContent = '模組未載入';
    els.pageDesc.textContent = '伺服器上找不到這個模組的命令。';
    document.title = 'MCP Toolbox · 模組未載入';
    clear(els.content);
    els.content.append(
      h(
        'div',
        { class: 'empty' },
        h('span', { class: 'empty-title' }, `${module.title} 的命令不在目錄裡`),
        `面板期待以 ${module.prefix} 開頭的命令。請確認 src/modules/index.ts 有掛載這個模組。`,
      ),
    );
    activeView = null;
    return;
  }

  els.pageEyebrow.textContent = module.always ? 'GUIDE / HANDBOOK' : `${module.id.toUpperCase()} / MODULE`;
  els.pageTitle.textContent = module.title;
  els.pageDesc.textContent = module.desc;
  document.title = `MCP Toolbox · ${module.title}`;

  activeView = module.create({ setStatus, catalog: tools });
  activeId = module.id;
  els.content.append(activeView.element);
  if (activeView.mount) activeView.mount();
  renderNav();
}

function route() {
  const module = currentRoute();
  mount(module);
}

async function boot() {
  initTheme();
  els.pageEyebrow.textContent = 'SYSTEM / BOOT';
  setStatus('busy', '讀取命令清單…');
  try {
    catalog = await fetchCatalog();
    setStatus('idle', `就緒 · ${catalog.length} 個命令`, location.host);
    els.mcpLink.href = `${location.origin}/mcp`;
    window.addEventListener('hashchange', route);
    route();
  } catch (error) {
    setStatus('error', '無法讀取命令清單');
    els.pageEyebrow.textContent = 'SYSTEM / OFFLINE';
    document.title = 'MCP Toolbox · 離線';
    clear(els.content);
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    els.content.append(
      h(
        'div',
        { class: 'empty' },
        h('span', { class: 'empty-title' }, '連不上 MCP Toolbox 的 Web 層'),
        message,
        h('br'),
        h('span', { class: 'field-hint' }, '請確認行程是以 --http 或 --http-only 啟動，且 port 與主機名相符。'),
      ),
    );
    els.pageTitle.textContent = '啟動失敗';
    els.pageDesc.textContent = '';
  }
}

// 面板忘了接住錯誤時，至少讓使用者看到。
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  if (reason instanceof ApiError) toast(reason.message, 'error');
});

void boot();
