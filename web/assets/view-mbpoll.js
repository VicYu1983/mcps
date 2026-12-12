/**
 * mbpoll 面板：Modbus TCP / RTU 單次讀取。
 *
 * 與 modbus 面板的差別：這裡是外部 mbpoll CLI 的唯讀包裝，
 * 只送 FC1–FC4 讀取（-1），永遠不帶寫入值；寫入請用 Modbus 讀寫台。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, clear, field, formatDuration, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const STORE_KEY = 'mcps.mbpoll.form/v1';

const DATA_TYPES = [
  { id: 'holding_register', label: '保持暫存器 16-bit（FC4）' },
  { id: 'holding_register_int16', label: '保持暫存器 有號 16-bit' },
  { id: 'holding_register_hex', label: '保持暫存器 十六進位' },
  { id: 'holding_register_int32', label: '保持暫存器 32-bit 整數' },
  { id: 'holding_register_float', label: '保持暫存器 32-bit 浮點' },
  { id: 'input_register', label: '輸入暫存器 16-bit（FC3）' },
  { id: 'input_register_int16', label: '輸入暫存器 有號 16-bit' },
  { id: 'input_register_hex', label: '輸入暫存器 十六進位' },
  { id: 'input_register_int32', label: '輸入暫存器 32-bit 整數' },
  { id: 'input_register_float', label: '輸入暫存器 32-bit 浮點' },
  { id: 'coil', label: '線圈（FC1）' },
  { id: 'discrete_input', label: '離散輸入（FC2）' },
];

const PARITIES = [
  { id: 'none', label: 'None' },
  { id: 'even', label: 'Even' },
  { id: 'odd', label: 'Odd' },
];

function readSaved() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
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

function numberInput(id, min, max, value, placeholder) {
  const node = h('input', {
    class: 'input',
    id,
    type: 'number',
    min: String(min),
    max: String(max),
    placeholder,
  });
  if (value !== undefined && value !== null && value !== '') node.value = String(value);
  return node;
}

function switchRow(label, input, hint) {
  return h(
    'div',
    { class: 'field' },
    h('label', {}, label),
    h('label', { class: 'switch' }, input, h('span', {}, hint)),
  );
}

export function createMbpollView({ setStatus }) {
  const saved = readSaved();
  const tcp = saved.tcp ?? {};
  const rtu = saved.rtu ?? {};

  // ---- CLI 自我檢查
  const cliState = h('span', { class: 'result-target empty' }, '尚未檢查');
  const versionButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '檢查版本');
  const helpButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '顯示說明');
  const cliBody = h(
    'div',
    { class: 'card-body' },
    h('div', { class: 'form-actions' }, versionButton, helpButton, h('span', { class: 'form-actions-spacer' }), cliState),
  );

  // ---- TCP
  const hostInput = h('input', {
    class: 'input',
    id: 'mb-tcp-host',
    placeholder: '192.168.1.50',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  hostInput.value = tcp.host ?? '127.0.0.1';
  const portInput = numberInput('mb-tcp-port', 1, 65535, tcp.port ?? 502);
  const tcpSlaveInput = numberInput('mb-tcp-slave', 0, 255, tcp.slave ?? 1);
  const tcpRefInput = numberInput('mb-tcp-reference', 0, 65535, tcp.reference ?? 1);
  const tcpCountInput = numberInput('mb-tcp-count', 1, 125, tcp.count ?? 1);
  const tcpTypeSelect = select(DATA_TYPES, tcp.dataType ?? 'holding_register', 'mb-tcp-type');
  const tcpTimeoutInput = numberInput('mb-tcp-timeout', 1, 10, tcp.timeoutSec ?? 3);
  const tcpZeroInput = h('input', { type: 'checkbox', checked: tcp.zeroBased === true });
  const tcpButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '讀取');
  const tcpState = h('span', { class: 'result-target empty' }, '尚未讀取');

  const tcpForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('位址', hostInput, 'IP 或主機名；不要帶 tcp:// 或路徑'),
      field('埠號', portInput, 'Modbus TCP 預設 502'),
      field('Slave ID', tcpSlaveInput, '0 – 255，預設 1'),
      field('起始位址', tcpRefInput, '0 – 65535'),
      switchRow('位址從 0 起算', tcpZeroInput, '設備手冊以 PDU 位址（0-based）標示時勾選'),
      field('數量', tcpCountInput, '1 – 125；float／int32 需要偶數'),
      field('資料型別', tcpTypeSelect, '對齊設備手冊的暫存器型別'),
      field('逾時 (秒)', tcpTimeoutInput, '1 – 10；這是裝置等待，外層再加 5 秒'),
    ),
    h('div', { class: 'form-actions' }, tcpButton, h('span', { class: 'form-actions-spacer' }), tcpState),
  );

  // ---- RTU
  const deviceInput = h('input', {
    class: 'input',
    id: 'mb-rtu-device',
    placeholder: 'COM3 或 /dev/ttyUSB0',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  deviceInput.value = rtu.device ?? '';
  const baudInput = numberInput('mb-rtu-baud', 1200, 921600, rtu.baudrate ?? 19200);
  const paritySelect = select(PARITIES, rtu.parity ?? 'even', 'mb-rtu-parity');
  const databitsSelect = select(
    [
      { id: '8', label: '8' },
      { id: '7', label: '7' },
    ],
    String(rtu.databits ?? 8),
    'mb-rtu-databits',
  );
  const stopbitsSelect = select(
    [
      { id: '1', label: '1' },
      { id: '2', label: '2' },
    ],
    String(rtu.stopbits ?? 1),
    'mb-rtu-stopbits',
  );
  const rtuSlaveInput = numberInput('mb-rtu-slave', 0, 255, rtu.slave ?? 1);
  const rtuRefInput = numberInput('mb-rtu-reference', 0, 65535, rtu.reference ?? 1);
  const rtuCountInput = numberInput('mb-rtu-count', 1, 125, rtu.count ?? 1);
  const rtuTypeSelect = select(DATA_TYPES, rtu.dataType ?? 'holding_register', 'mb-rtu-type');
  const rtuTimeoutInput = numberInput('mb-rtu-timeout', 1, 10, rtu.timeoutSec ?? 3);
  const rtuZeroInput = h('input', { type: 'checkbox', checked: rtu.zeroBased === true });
  const rtuButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '讀取');
  const rtuState = h('span', { class: 'result-target empty' }, '尚未讀取');

  const rtuForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('序列裝置', deviceInput, 'Windows 用 COM3；Linux 用 /dev/ttyUSB0（需 dialout 權限）'),
      field('鮑率', baudInput, '1200 – 921600，預設 19200'),
      field('同位元', paritySelect, '依設備手冊，預設 even'),
      field('資料位元', databitsSelect, '7 或 8'),
      field('停止位元', stopbitsSelect, '1 或 2'),
      field('Slave ID', rtuSlaveInput, '0 – 255，預設 1'),
      field('起始位址', rtuRefInput, '0 – 65535'),
      switchRow('位址從 0 起算', rtuZeroInput, '設備手冊以 PDU 位址（0-based）標示時勾選'),
      field('數量', rtuCountInput, '1 – 125'),
      field('資料型別', rtuTypeSelect, '對齊設備手冊的暫存器型別'),
      field('逾時 (秒)', rtuTimeoutInput, '1 – 10'),
    ),
    h('div', { class: 'form-actions' }, rtuButton, h('span', { class: 'form-actions-spacer' }), rtuState),
  );

  // ---- 結果
  const countTag = h('span', { class: 'live-tag' }, '0 值');
  const resultMeta = h('span', { class: 'field-hint' });
  const resultBody = h('div', { class: 'card-body result-body' });
  const resultCard = h(
    'section',
    { class: 'card', hidden: '' },
    h('header', { class: 'card-head' }, h('h2', {}, '讀取結果'), countTag, h('span', { class: 'card-head-spacer' }), resultMeta),
    resultBody,
  );

  const outputCard = createOutputCard({
    hint: '下面是 Agent 端 render() 收到的純文本；register 是原始值，工程單位請依設備手冊換算。',
  });

  const root = h(
    'div',
    { class: 'view' },
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'CLI 自我檢查')), cliBody),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'TCP 讀取')), tcpForm),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'RTU 讀取')), rtuForm),
    resultCard,
    outputCard.element,
  );

  function persist() {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({
          tcp: {
            host: hostInput.value.trim(),
            port: Number(portInput.value),
            slave: Number(tcpSlaveInput.value),
            reference: Number(tcpRefInput.value),
            count: Number(tcpCountInput.value),
            dataType: tcpTypeSelect.value,
            timeoutSec: Number(tcpTimeoutInput.value),
            zeroBased: tcpZeroInput.checked,
          },
          rtu: {
            device: deviceInput.value.trim(),
            baudrate: Number(baudInput.value),
            parity: paritySelect.value,
            databits: Number(databitsSelect.value),
            stopbits: Number(stopbitsSelect.value),
            slave: Number(rtuSlaveInput.value),
            reference: Number(rtuRefInput.value),
            count: Number(rtuCountInput.value),
            dataType: rtuTypeSelect.value,
            timeoutSec: Number(rtuTimeoutInput.value),
            zeroBased: rtuZeroInput.checked,
          },
        }),
      );
    } catch {
      /* 私密模式拒寫不影響操作 */
    }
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
    const values = Array.isArray(result.values) ? result.values : [];
    resultCard.hidden = false;
    countTag.textContent = `${values.length} 值`;
    const transport = String(result.transport ?? '').toUpperCase();
    resultMeta.textContent = `${transport} ${result.target} · ${result.dataType} · ${formatDuration(result.durationMs)}`;

    clear(resultBody);
    if (values.length === 0) {
      resultBody.append(
        h(
          'div',
          { class: 'banner banner-info' },
          '沒有解析到任何值。請確認 slave id、起始位址與資料型別是否和設備手冊一致；連線本身可能成功但回應內容為空。',
        ),
      );
      return;
    }
    resultBody.append(
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'result' },
          h('thead', {}, h('tr', {}, h('th', {}, '位址'), h('th', {}, '值'))),
          h(
            'tbody',
            {},
            values.map((entry) =>
              h(
                'tr',
                {},
                h('td', { class: 'mono dim' }, `[${entry.reference}]`),
                h('td', { class: 'mono' }, String(entry.value)),
              ),
            ),
          ),
        ),
      ),
    );
  }

  async function run(name, input, target, fields, label) {
    for (const node of Object.values(fields)) node.removeAttribute('aria-invalid');
    tcpButton.disabled = true;
    rtuButton.disabled = true;
    target.textContent = '讀取中…';
    target.className = 'result-target empty';
    setStatus('busy', `${label}…`);
    const began = performance.now();
    try {
      const { result, text } = await invokeCommand(name, input);
      outputCard.show(text, performance.now() - began);
      renderResult(result);
      target.textContent = `${result.values.length} 值 · ${formatDuration(result.durationMs)}`;
      target.className = 'result-target';
      setStatus('idle', `讀取 ${result.values.length} 值`, result.target);
      persist();
    } catch (error) {
      reportError(error, target, fields);
    } finally {
      tcpButton.disabled = false;
      rtuButton.disabled = false;
    }
  }

  const tcpFields = {
    host: hostInput,
    port: portInput,
    slave: tcpSlaveInput,
    reference: tcpRefInput,
    count: tcpCountInput,
    dataType: tcpTypeSelect,
    timeoutSec: tcpTimeoutInput,
    zeroBased: tcpZeroInput,
  };
  const rtuFields = {
    device: deviceInput,
    baudrate: baudInput,
    parity: paritySelect,
    databits: databitsSelect,
    stopbits: stopbitsSelect,
    slave: rtuSlaveInput,
    reference: rtuRefInput,
    count: rtuCountInput,
    dataType: rtuTypeSelect,
    timeoutSec: rtuTimeoutInput,
    zeroBased: rtuZeroInput,
  };

  async function checkVersion({ silent = false } = {}) {
    try {
      const { result, text } = await invokeCommand('mbpoll_version', {});
      outputCard.show(text);
      cliState.textContent = `mbpoll ${result.version}`;
      cliState.className = 'result-target';
      if (!silent) {
        setStatus('idle', `mbpoll ${result.version}`);
        toast(`mbpoll ${result.version}`, 'ok');
      }
    } catch (error) {
      cliState.textContent = 'CLI 無法執行';
      cliState.className = 'result-target';
      if (silent) setStatus('error', 'mbpoll CLI 無法執行');
      else reportError(error, null, {});
    }
  }

  async function showHelp() {
    setStatus('busy', '讀取 CLI 說明…');
    try {
      const { text } = await invokeCommand('mbpoll_help', {});
      outputCard.show(text);
      setStatus('idle', '已載入 CLI 說明');
    } catch (error) {
      reportError(error, null, {});
    }
  }

  versionButton.addEventListener('click', () => void checkVersion());
  helpButton.addEventListener('click', () => void showHelp());

  tcpForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const host = hostInput.value.trim();
    if (host === '') {
      toast('請填 Modbus TCP 位址', 'error');
      hostInput.focus();
      return;
    }
    void run(
      'mbpoll_read_tcp',
      {
        host,
        port: Number(portInput.value),
        slave: Number(tcpSlaveInput.value),
        reference: Number(tcpRefInput.value),
        count: Number(tcpCountInput.value),
        dataType: tcpTypeSelect.value,
        zeroBased: tcpZeroInput.checked,
        timeoutSec: Number(tcpTimeoutInput.value),
      },
      tcpState,
      tcpFields,
      `讀取 ${host}:${portInput.value}`,
    );
  });

  rtuForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const device = deviceInput.value.trim();
    if (device === '') {
      toast('請填序列裝置', 'error');
      deviceInput.focus();
      return;
    }
    void run(
      'mbpoll_read_rtu',
      {
        device,
        baudrate: Number(baudInput.value),
        parity: paritySelect.value,
        databits: Number(databitsSelect.value),
        stopbits: Number(stopbitsSelect.value),
        slave: Number(rtuSlaveInput.value),
        reference: Number(rtuRefInput.value),
        count: Number(rtuCountInput.value),
        dataType: rtuTypeSelect.value,
        zeroBased: rtuZeroInput.checked,
        timeoutSec: Number(rtuTimeoutInput.value),
      },
      rtuState,
      rtuFields,
      `讀取 ${device}`,
    );
  });

  for (const form of [tcpForm, rtuForm]) {
    form.addEventListener('input', persist);
    form.addEventListener('change', persist);
  }

  return {
    element: root,
    async mount() {
      setStatus('idle', '就緒', 'mbpoll');
      await checkVersion({ silent: true });
    },
  };
}
