/**
 * BACnet 面板：Who-Is 探索、ReadProperty、EPICS 清單與 CLI 自我檢查。
 *
 * 全部沿用 Agent 端的五個唯讀命令；面板不提供任何寫入入口。
 * 真正的行為取決於本機是否編譯了 bacnet-stack（bacwi/bacrp/bacepics），
 * 找不到時 CLI 頁籤會直接顯示可行動的錯誤，而不是讓整個面板掛掉。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, clear, field, formatDuration, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const STORE_KEY = 'mcps.bacnet.form/v1';

const TOOLS = [
  { id: 'bacwi', label: 'bacwi · Who-Is' },
  { id: 'bacrp', label: 'bacrp · ReadProperty' },
  { id: 'bacepics', label: 'bacepics · EPICS' },
];

function readSaved() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

function numberInput(id, min, max, value, placeholder, step) {
  const node = h('input', {
    class: 'input',
    id,
    type: 'number',
    min: String(min),
    max: String(max),
    placeholder,
    ...(step ? { step: String(step) } : {}),
  });
  if (value !== undefined && value !== null && value !== '') node.value = String(value);
  return node;
}

function textInput(id, placeholder, value) {
  const node = h('input', { class: 'input', id, placeholder, autocomplete: 'off', spellcheck: 'false' });
  node.value = value ?? '';
  return node;
}

function select(options, value, id) {
  const node = h('select', { class: 'input', id });
  for (const option of options) {
    const item = h('option', { value: option.id }, option.label);
    if (option.id === value) item.selected = true;
    node.append(item);
  }
  return node;
}

function numberOrUndefined(input) {
  const raw = input.value.trim();
  return raw === '' ? undefined : Number(raw);
}

function textOrUndefined(input) {
  const raw = input.value.trim();
  return raw === '' ? undefined : raw;
}

export function createBacnetView({ setStatus }) {
  const saved = readSaved();

  // ---- 共用連線參數
  const macInput = textInput('bac-mac', '192.168.1.42:47808（留空＝Who-Is 自動找）', saved.mac ?? '');
  const dnetInput = numberInput('bac-dnet', 0, 65535, saved.dnet, '0＝本地直連；跨路由器填網路號');
  const ifaceInput = textInput('bac-iface', 'eth0 / enp3s0（留空＝系統預設）', saved.interface ?? '');
  const localPortInput = numberInput('bac-local-port', 1, 65535, saved.localPort ?? 47808, '47808');
  const timeoutInput = numberInput('bac-timeout', 1, 30, saved.timeoutSec ?? 10, '1 – 30');
  const commonFields = {
    mac: macInput,
    dnet: dnetInput,
    interface: ifaceInput,
    localPort: localPortInput,
    timeoutSec: timeoutInput,
  };

  const commonForm = h(
    'div',
    { class: 'card-body' },
    h(
      'div',
      { class: 'grid-form' },
      field('目標 MAC', macInput, 'IP[:port] 或乙太網 MAC；留空時 bacwi 會廣播，bacrp 會先 Who-Is'),
      field('網路號 dnet', dnetInput, '留空時直連 IP 會自動用 0（本地連線）；跨路由器填實際網路號'),
      field('本機介面', ifaceInput, '注入 BACNET_IFACE；Windows 通常留空'),
      field('本機 UDP 埠', localPortInput, '注入 BACNET_IP_PORT；47808 被占用時改這裡'),
      field('逾時 (秒)', timeoutInput, '1 – 30；bacrp 會重試到逾時為止'),
    ),
  );

  // ---- Who-Is
  const minInput = numberInput('bac-inst-min', 0, 4_194_303, saved.deviceInstanceMin, '最低實例（留空＝全部）');
  const maxInput = numberInput('bac-inst-max', 0, 4_194_303, saved.deviceInstanceMax, '最高實例（需搭配最低）');
  const whoisWaitInput = numberInput('bac-whois-wait', 100, 20_000, saved.waitTimeoutMs ?? 3000, '預設 3000 ms', 100);
  const whoisButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '廣播 Who-Is');
  const whoisState = h('span', { class: 'result-target empty' }, '尚未探索');
  const whoisForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('最低實例', minInput, '0 – 4194303'),
      field('最高實例', maxInput, '留空時只送單一實例下限；最高需搭配最低'),
      field('等待 I-Am', whoisWaitInput, '100 – 20000 ms'),
    ),
    h('div', { class: 'form-actions' }, whoisButton, h('span', { class: 'form-actions-spacer' }), whoisState),
  );

  // ---- ReadProperty
  const readDeviceInput = numberInput('bac-read-device', 0, 4_194_303, saved.readDevice ?? 260001, '260001');
  const readTypeInput = textInput('bac-read-type', 'analog-input / 0', saved.readType ?? 'analog-input');
  const readInstanceInput = numberInput('bac-read-instance', 0, 4_194_303, saved.readInstance ?? 0, '0');
  const readPropertyInput = textInput('bac-read-property', 'present-value / 85', saved.readProperty ?? 'present-value');
  const readIndexInput = numberInput('bac-read-index', 0, 4_194_303, saved.readIndex, '選填');
  const readButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '讀取屬性');
  const readState = h('span', { class: 'result-target empty' }, '尚未讀取');
  const readForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('設備實例', readDeviceInput, '0 – 4194303'),
      field('物件型別', readTypeInput, '小寫連字號名稱或數字編號，如 analog-input / 0'),
      field('物件實例', readInstanceInput, '0 – 4194303'),
      field('屬性', readPropertyInput, '如 present-value / 85、object-name / 77'),
      field('陣列索引', readIndexInput, '選填；讀陣列元素時填'),
    ),
    h('div', { class: 'form-actions' }, readButton, h('span', { class: 'form-actions-spacer' }), readState),
  );

  // ---- EPICS
  const epicsDeviceInput = numberInput('bac-epics-device', 0, 4_194_303, saved.epicsDevice ?? 260001, '260001');
  const deviceOnlyInput = h('input', { id: 'bac-epics-device-only', type: 'checkbox', checked: saved.deviceOnly !== false });
  const showValuesInput = h('input', { id: 'bac-epics-values', type: 'checkbox', checked: saved.showValues !== false });
  const epicsButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '產生 EPICS');
  const epicsState = h('span', { class: 'result-target empty' }, '尚未產生');
  const epicsForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('設備實例', epicsDeviceInput, '0 – 4194303'),
      h(
        'div',
        { class: 'field' },
        h('label', { for: 'bac-epics-device-only' }, '範圍'),
        h('label', { class: 'switch' }, deviceOnlyInput, h('span', {}, '只列 Device 物件（較快）')),
      ),
      h(
        'div',
        { class: 'field' },
        h('label', { for: 'bac-epics-values' }, '數值'),
        h('label', { class: 'switch' }, showValuesInput, h('span', {}, '顯示真實值（-v）')),
      ),
    ),
    h('div', { class: 'form-actions' }, epicsButton, h('span', { class: 'form-actions-spacer' }), epicsState),
  );

  // ---- CLI
  const cliToolSelect = select(TOOLS, saved.cliTool ?? 'bacwi', 'bac-cli-tool');
  const cliState = h('span', { class: 'result-target empty' }, '尚未檢查');
  const versionButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '檢查版本');
  const helpButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '顯示說明');
  const cliForm = h(
    'div',
    { class: 'card-body' },
    h('div', { class: 'grid-form' }, field('CLI', cliToolSelect, 'bacnet-stack 附帶的唯讀工具')),
    h(
      'div',
      { class: 'form-actions' },
      versionButton,
      helpButton,
      h('span', { class: 'form-actions-spacer' }),
      cliState,
    ),
  );

  // ---- 結果
  const resultTag = h('span', { class: 'live-tag' }, '—');
  const resultMeta = h('span', { class: 'field-hint' });
  const resultBody = h('div', { class: 'card-body result-body' });
  const resultCard = h(
    'section',
    { class: 'card', hidden: '' },
    h('header', { class: 'card-head' }, h('h2', {}, '解析摘要'), resultTag, h('span', { class: 'card-head-spacer' }), resultMeta),
    resultBody,
  );

  const outputCard = createOutputCard({
    hint: '下面是 Agent 端 render() 收到的純文本，與 CLI 原始輸出幾乎相同；面板不會額外改寫內容。',
  });

  // ---- 頁籤
  const tabs = [
    { id: 'whois', label: 'Who-Is 探索', hint: '對網段廣播，列出回應 I-Am 的設備。', content: whoisForm },
    { id: 'read', label: '讀取屬性', hint: 'bacrp 單一屬性 ReadProperty；沒有 mac 時會先用 Who-Is 綁定。', content: readForm },
    { id: 'epics', label: 'EPICS 清單', hint: 'bacepics 物件／屬性清單；輸出上限 30000 字元。', content: epicsForm },
    { id: 'cli', label: 'CLI 檢查', hint: '只查版本與說明，不連任何設備。', content: cliForm },
  ];
  const tabBar = h('div', { class: 'bac-tabs', role: 'tablist' });
  const tabHint = h('p', { class: 'field-hint bac-tab-hint' });
  const tabBody = h('div', { class: 'bac-tab-panels' });
  const tabButtons = new Map();
  let activeTab = tabs.some((tab) => tab.id === saved.tab) ? saved.tab : 'whois';

  for (const tab of tabs) {
    const button = h('button', { class: 'bac-tab', type: 'button', role: 'tab', 'data-tab': tab.id }, tab.label);
    button.addEventListener('click', () => showTab(tab.id));
    tabButtons.set(tab.id, button);
    tabBar.append(button);
    tabBody.append(tab.content);
  }

  function showTab(id) {
    activeTab = id;
    for (const tab of tabs) {
      const selected = tab.id === id;
      tabButtons.get(tab.id).dataset.active = String(selected);
      tabButtons.get(tab.id).setAttribute('aria-selected', String(selected));
      tab.content.hidden = !selected;
      if (selected) tabHint.textContent = tab.hint;
    }
    persist();
  }

  const root = h(
    'div',
    { class: 'view' },
    h(
      'div',
      { class: 'banner banner-info' },
      '唯讀模組：只送 Who-Is、ReadProperty 與 EPICS，不含任何寫入或控制命令。請只在獲授權的網路探測。',
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '連線參數'), h('span', { class: 'card-head-spacer' }), h('span', { class: 'field-hint' }, '各頁籤共用')),
      commonForm,
    ),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, '探索與讀取')), tabBar, tabBody, tabHint),
    resultCard,
    outputCard.element,
  );

  function persist() {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({
          tab: activeTab,
          mac: macInput.value.trim(),
          dnet: dnetInput.value === '' ? '' : Number(dnetInput.value),
          interface: ifaceInput.value.trim(),
          localPort: Number(localPortInput.value),
          timeoutSec: Number(timeoutInput.value),
          deviceInstanceMin: minInput.value === '' ? '' : Number(minInput.value),
          deviceInstanceMax: maxInput.value === '' ? '' : Number(maxInput.value),
          waitTimeoutMs: Number(whoisWaitInput.value),
          readDevice: Number(readDeviceInput.value),
          readType: readTypeInput.value.trim(),
          readInstance: Number(readInstanceInput.value),
          readProperty: readPropertyInput.value.trim(),
          readIndex: readIndexInput.value === '' ? '' : Number(readIndexInput.value),
          epicsDevice: Number(epicsDeviceInput.value),
          deviceOnly: deviceOnlyInput.checked,
          showValues: showValuesInput.checked,
          cliTool: cliToolSelect.value,
        }),
      );
    } catch {
      /* 私密模式拒寫不影響操作 */
    }
  }

  function commonInput() {
    return {
      ...(textOrUndefined(macInput) ? { mac: textOrUndefined(macInput) } : {}),
      ...(numberOrUndefined(dnetInput) !== undefined ? { dnet: numberOrUndefined(dnetInput) } : {}),
      ...(textOrUndefined(ifaceInput) ? { interface: textOrUndefined(ifaceInput) } : {}),
      ...(numberOrUndefined(localPortInput) !== undefined ? { localPort: numberOrUndefined(localPortInput) } : {}),
      ...(numberOrUndefined(timeoutInput) !== undefined ? { timeoutSec: numberOrUndefined(timeoutInput) } : {}),
    };
  }

  function reportError(error, target, fields) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    if (target) {
      target.textContent = '失敗';
      target.className = 'result-target';
    }
    for (const node of Object.values(fields)) node.removeAttribute('aria-invalid');
    if (error instanceof ApiError && error.field) fields[error.field]?.setAttribute('aria-invalid', 'true');
    outputCard.show(`[${error?.code ?? 'error'}] ${message}`, undefined, 'error');
    setStatus('error', message);
    toast(`${error?.code ?? 'error'}: ${message}`, 'error');
  }

  function renderResult(result) {
    resultCard.hidden = false;
    resultTag.textContent = result.totalDevices !== undefined && result.totalDevices !== null
      ? `${result.totalDevices} 台設備`
      : result.truncated
        ? '輸出已截斷'
        : '完成';
    resultMeta.textContent = `${result.summary ?? ''} · ${formatDuration(result.durationMs)}`;

    clear(resultBody);
    if (result.totalDevices !== undefined) {
      resultBody.append(
        h(
          'div',
          { class: 'bac-kv' },
          h('span', { class: 'bac-kv-label' }, 'Total Devices'),
          h('strong', { class: 'mono' }, result.totalDevices === null ? '未回報' : String(result.totalDevices)),
        ),
      );
    }
    if (result.truncated) {
      resultBody.append(
        h(
          'div',
          { class: 'banner banner-info' },
          `原始輸出 ${result.totalChars} 字元，已截斷到 ${String(result.stdout).length} 字元。完整清單請縮小範圍或改用 CLI。`,
        ),
      );
    }
    const raw = String(result.stdout ?? '').trim();
    resultBody.append(
      raw === ''
        ? h('div', { class: 'banner banner-info' }, 'CLI 沒有輸出內容。請確認目標、實例與介面是否正確。')
        : h('pre', { class: 'bac-pre', tabindex: '0' }, raw),
    );
  }

  async function run(name, input, target, fields, label, summary) {
    for (const node of Object.values(fields)) node.removeAttribute('aria-invalid');
    target.textContent = `${label}…`;
    target.className = 'result-target empty';
    setStatus('busy', `${label}…`);
    const began = performance.now();
    try {
      const { result, text } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - began);
      renderResult(result);
      target.textContent = summary(result);
      target.className = 'result-target';
      setStatus('idle', summary(result), String(input.mac ?? ''));
      persist();
    } catch (error) {
      reportError(error, target, fields);
    }
  }

  // ---- CLI 自我檢查
  async function checkVersion({ silent = false } = {}) {
    const tool = cliToolSelect.value;
    try {
      const { result, text } = await invokeCommand('bacnet_version', { tool });
      outputCard.show(text);
      cliState.textContent = result.version;
      cliState.className = 'result-target';
      if (!silent) {
        setStatus('idle', result.version);
        toast(result.version, 'ok');
      }
    } catch (error) {
      cliState.textContent = 'CLI 無法執行';
      cliState.className = 'result-target';
      if (silent) setStatus('error', 'BACnet CLI 未就緒（請設 BACNET_BIN_DIR）');
      else reportError(error, null, {});
    }
  }

  async function showHelp() {
    setStatus('busy', '讀取 CLI 說明…');
    try {
      const { text } = await invokeCommand('bacnet_help', { tool: cliToolSelect.value });
      outputCard.show(text);
      setStatus('idle', '已載入 CLI 說明');
    } catch (error) {
      reportError(error, null, {});
    }
  }

  versionButton.addEventListener('click', () => void checkVersion());
  helpButton.addEventListener('click', () => void showHelp());
  cliToolSelect.addEventListener('change', () => void checkVersion({ silent: true }));

  whoisForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const min = numberOrUndefined(minInput);
    const max = numberOrUndefined(maxInput);
    void run(
      'bacnet_whois',
      {
        ...(min !== undefined ? { deviceInstanceMin: min } : {}),
        ...(max !== undefined ? { deviceInstanceMax: max } : {}),
        ...(numberOrUndefined(whoisWaitInput) !== undefined ? { waitTimeoutMs: numberOrUndefined(whoisWaitInput) } : {}),
        ...commonInput(),
      },
      whoisState,
      { deviceInstanceMin: minInput, deviceInstanceMax: maxInput, waitTimeoutMs: whoisWaitInput, ...commonFields },
      textOrUndefined(macInput) ? `Directed Who-Is ${textOrUndefined(macInput)}` : 'Broadcast Who-Is',
      (result) => (result.totalDevices === null ? '完成（未回報數量）' : `${result.totalDevices} 台設備`),
    );
  });

  readForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(
      'bacnet_read_property',
      {
        deviceInstance: Number(readDeviceInput.value),
        objectType: readTypeInput.value.trim(),
        objectInstance: Number(readInstanceInput.value),
        property: readPropertyInput.value.trim(),
        ...(numberOrUndefined(readIndexInput) !== undefined ? { index: numberOrUndefined(readIndexInput) } : {}),
        ...commonInput(),
      },
      readState,
      {
        deviceInstance: readDeviceInput,
        objectType: readTypeInput,
        objectInstance: readInstanceInput,
        property: readPropertyInput,
        index: readIndexInput,
        ...commonFields,
      },
      'ReadProperty',
      (result) => `${result.objectType} ${result.objectInstance} ${result.property}`,
    );
  });

  epicsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(
      'bacnet_epics',
      {
        deviceInstance: Number(epicsDeviceInput.value),
        deviceOnly: deviceOnlyInput.checked,
        showValues: showValuesInput.checked,
        ...commonInput(),
      },
      epicsState,
      { deviceInstance: epicsDeviceInput, ...commonFields },
      'EPICS',
      (result) => (result.truncated ? '完成（已截斷）' : `完成 · ${result.totalChars} 字元`),
    );
  });

  for (const node of [
    ...Object.values(commonFields),
    minInput,
    maxInput,
    whoisWaitInput,
    readDeviceInput,
    readTypeInput,
    readInstanceInput,
    readPropertyInput,
    readIndexInput,
    epicsDeviceInput,
    deviceOnlyInput,
    showValuesInput,
    cliToolSelect,
  ]) {
    node.addEventListener('input', persist);
    node.addEventListener('change', persist);
  }

  showTab(activeTab);

  return {
    element: root,
    async mount() {
      setStatus('idle', '就緒', 'BACnet');
      await checkVersion({ silent: true });
    },
  };
}
