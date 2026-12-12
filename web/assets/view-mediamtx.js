/**
 * mediamtx 面板：設定檔驗證 + Control API 唯讀查詢。
 *
 * 只送 GET；API 需要 MediaMTX 正在跑且 api: true。
 * 來源 URL 可能夾帶攝影機帳密，後端已把 userinfo 遮蔽成 ***:***，面板不再另做處理。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, clear, field, formatDuration, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const STORE_KEY = 'mcps.mediamtx.form/v1';
const DEFAULT_ADDRESS = '127.0.0.1:9997';

const QUERIES = [
  { id: 'paths', label: '所有路徑狀態', command: 'mediamtx_list_paths' },
  { id: 'path', label: '單一路徑狀態', command: 'mediamtx_get_path' },
  { id: 'recordings', label: '錄影清單', command: 'mediamtx_list_recordings' },
  { id: 'global', label: '全域設定', command: 'mediamtx_get_global_config' },
  { id: 'path-configs', label: '路徑設定', command: 'mediamtx_list_path_configs' },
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

function bytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`;
  return `${(value / 1024 ** 3).toFixed(2)} GiB`;
}

function seconds(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return formatDuration(value * 1000);
}

function cell(value) {
  return value === undefined || value === null || value === '' ? '—' : String(value);
}

export function createMediamtxView({ setStatus }) {
  const saved = readSaved();

  // ---- CLI 自我檢查
  const cliState = h('span', { class: 'result-target empty' }, '尚未檢查');
  const versionButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '檢查版本');
  const helpButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '顯示說明');
  const cliBody = h(
    'div',
    { class: 'card-body' },
    h('div', { class: 'form-actions' }, versionButton, helpButton, h('span', { class: 'form-actions-spacer' }), cliState),
  );

  // ---- 設定檔驗證
  const configInput = h('input', {
    class: 'input',
    id: 'mtx-config',
    placeholder: '例如 C:\\mediamtx\\mediamtx.yml',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  configInput.value = saved.configPath ?? '';
  const configTimeoutInput = h('input', {
    class: 'input',
    id: 'mtx-config-timeout',
    type: 'number',
    min: '1',
    max: '30',
    value: String(saved.configTimeoutSec ?? 10),
  });
  const validateButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '驗證設定檔');
  const validateState = h('span', { class: 'result-target empty' }, '尚未驗證');
  const validateForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('設定檔路徑', configInput, '只讀取檔案並執行 --validate-conf；不啟動 server、不連攝影機'),
      field('逾時 (秒)', configTimeoutInput, '1 – 30'),
    ),
    h('div', { class: 'form-actions' }, validateButton, h('span', { class: 'form-actions-spacer' }), validateState),
  );

  // ---- Control API
  const apiInput = h('input', {
    class: 'input',
    id: 'mtx-api',
    placeholder: DEFAULT_ADDRESS,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  apiInput.value = saved.apiAddress ?? DEFAULT_ADDRESS;
  const querySelect = select(QUERIES, saved.query ?? 'paths', 'mtx-query');
  const nameInput = h('input', {
    class: 'input',
    id: 'mtx-name',
    placeholder: 'cam1',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  nameInput.value = saved.name ?? '';
  const nameField = field('路徑名稱', nameInput, '單一路徑查詢必填；其他查詢忽略此欄');
  const apiTimeoutInput = h('input', {
    class: 'input',
    id: 'mtx-api-timeout',
    type: 'number',
    min: '1',
    max: '30',
    value: String(saved.apiTimeoutSec ?? 10),
  });
  const queryButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '查詢');
  const queryState = h('span', { class: 'result-target empty' }, '尚未查詢');
  const queryForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('API 位址', apiInput, 'host:port，不帶 http:// 或路徑；預設 127.0.0.1:9997'),
      field('查詢', querySelect, '全部都是 HTTP GET'),
      nameField,
      field('逾時 (秒)', apiTimeoutInput, '1 – 30'),
    ),
    h('div', { class: 'form-actions' }, queryButton, h('span', { class: 'form-actions-spacer' }), queryState),
  );

  // ---- 結果
  const resultTitle = h('h2', {}, '查詢結果');
  const countTag = h('span', { class: 'live-tag' }, '');
  const resultMeta = h('span', { class: 'field-hint' });
  const resultBody = h('div', { class: 'card-body result-body' });
  const resultCard = h(
    'section',
    { class: 'card', hidden: '' },
    h('header', { class: 'card-head' }, resultTitle, countTag, h('span', { class: 'card-head-spacer' }), resultMeta),
    resultBody,
  );

  const outputCard = createOutputCard({
    hint: '下面是 Agent 端 render() 收到的純文本；API 回傳的來源帳密已遮蔽成 ***:***。',
  });

  const root = h(
    'div',
    { class: 'view' },
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'CLI 自我檢查')), cliBody),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, '設定檔驗證')), validateForm),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'Control API（唯讀）')), queryForm),
    resultCard,
    outputCard.element,
  );

  function persist() {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({
          configPath: configInput.value.trim(),
          configTimeoutSec: Number(configTimeoutInput.value),
          apiAddress: apiInput.value.trim(),
          apiTimeoutSec: Number(apiTimeoutInput.value),
          query: querySelect.value,
          name: nameInput.value,
        }),
      );
    } catch {
      /* 私密模式拒寫不影響操作 */
    }
  }

  function syncNameField() {
    nameField.hidden = querySelect.value !== 'path';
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

  function showJson(title, tag, meta, value) {
    resultTitle.textContent = title;
    countTag.textContent = tag;
    resultMeta.textContent = meta;
    resultCard.hidden = false;
    clear(resultBody);
    resultBody.append(h('pre', { class: 'message-block' }, JSON.stringify(value, null, 2)));
  }

  function showTable(title, tag, meta, heads, rows, emptyText) {
    resultTitle.textContent = title;
    countTag.textContent = tag;
    resultMeta.textContent = meta;
    resultCard.hidden = false;
    clear(resultBody);
    if (rows.length === 0) {
      resultBody.append(h('div', { class: 'empty' }, h('span', { class: 'empty-title' }, '沒有資料'), emptyText));
      return;
    }
    resultBody.append(
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'result' },
          h('thead', {}, h('tr', {}, heads.map((head) => h('th', {}, head)))),
          h(
            'tbody',
            {},
            rows.map((row) => h('tr', {}, row.map((entry) => h('td', { class: 'mono' }, cell(entry))))),
          ),
        ),
      ),
    );
  }

  function metaOf(result) {
    const parts = [result.apiAddress, formatDuration(result.durationMs)];
    if (result.redacted) parts.push('帳密已遮蔽');
    return parts.filter(Boolean).join(' · ');
  }

  function renderResult(query, result) {
    const items = Array.isArray(result.items) ? result.items : [];
    if (query === 'paths') {
      showTable(
        '路徑狀態',
        `${items.length} 條`,
        metaOf(result),
        ['名稱', '狀態', '來源', '讀者', '已接收'],
        items.map((item) => {
          const ready = item.ready === true || item.available === true || item.online === true;
          return [
            item.name ?? '?',
            ready ? 'ready' : 'down',
            item.source ?? '—',
            Array.isArray(item.readers) ? item.readers.length : 0,
            bytes(item.bytesReceived),
          ];
        }),
        'MediaMTX 目前沒有任何路徑。確認設定檔的 paths 與來源是否已連上。',
      );
      return;
    }
    if (query === 'path-configs') {
      showTable(
        '路徑設定',
        `${items.length} 條`,
        metaOf(result),
        ['名稱', '來源', '錄影'],
        items.map((item) => [item.name ?? '?', item.source ?? '—', item.record === true ? 'on' : 'off']),
        '設定檔裡沒有 paths 定義，或 API 還沒載入設定。',
      );
      return;
    }
    if (query === 'recordings') {
      const rows = [];
      for (const item of items) {
        const name = item.name ?? '?';
        const segments = Array.isArray(item.segments) ? item.segments : [item];
        for (const segment of segments) {
          rows.push([name, segment.start ?? '—', seconds(segment.duration), bytes(segment.size)]);
        }
      }
      showTable(
        '錄影清單',
        `${rows.length} 段`,
        metaOf(result),
        ['路徑', '開始', '長度', '大小'],
        rows,
        '目前沒有錄影；確認路徑設定與 record 開關。',
      );
      return;
    }
    if (query === 'global') {
      showJson('全域設定', 'JSON', metaOf(result), result.config);
      return;
    }
    showJson('路徑狀態', 'JSON', metaOf(result), result.path);
  }

  async function validate() {
    const configPath = configInput.value.trim();
    if (configPath === '') {
      toast('請填設定檔路徑', 'error');
      configInput.focus();
      return;
    }
    configInput.removeAttribute('aria-invalid');
    validateButton.disabled = true;
    validateState.textContent = '驗證中…';
    validateState.className = 'result-target empty';
    setStatus('busy', '驗證 MediaMTX 設定檔…');
    const began = performance.now();
    try {
      const { result, text } = await invokeCommand('mediamtx_validate_config', {
        configPath,
        timeoutSec: Number(configTimeoutInput.value),
      });
      outputCard.show(text, performance.now() - began);
      resultTitle.textContent = '驗證結果';
      countTag.textContent = result.valid ? 'valid' : 'invalid';
      resultMeta.textContent = result.configPath;
      resultCard.hidden = false;
      clear(resultBody);
      resultBody.append(
        h(
          'div',
          { class: result.valid ? 'banner banner-info' : 'banner banner-error' },
          result.summary,
        ),
        h('pre', { class: 'message-block' }, [result.stdout, result.stderr].filter((line) => line !== '').join('\n') || '（CLI 沒有輸出）'),
      );
      validateState.textContent = result.valid ? '設定檔有效' : '設定檔無效';
      validateState.className = 'result-target';
      setStatus(result.valid ? 'idle' : 'error', result.summary);
      toast(result.valid ? '設定檔有效' : '設定檔無效', result.valid ? 'ok' : 'error');
      persist();
    } catch (error) {
      reportError(error, validateState, { configPath: configInput, timeoutSec: configTimeoutInput });
    } finally {
      validateButton.disabled = false;
    }
  }

  async function query() {
    const apiAddress = apiInput.value.trim();
    if (apiAddress === '') {
      toast('請填 API 位址', 'error');
      apiInput.focus();
      return;
    }
    const entry = QUERIES.find((item) => item.id === querySelect.value) ?? QUERIES[0];
    const input = { apiAddress, timeoutSec: Number(apiTimeoutInput.value) };
    if (entry.id === 'path') {
      const name = nameInput.value.trim();
      if (name === '') {
        toast('單一路徑查詢需要路徑名稱', 'error');
        nameInput.focus();
        return;
      }
      input.name = name;
    }

    apiInput.removeAttribute('aria-invalid');
    nameInput.removeAttribute('aria-invalid');
    queryButton.disabled = true;
    queryState.textContent = '查詢中…';
    queryState.className = 'result-target empty';
    setStatus('busy', `查詢 MediaMTX：${entry.label}…`);
    const began = performance.now();
    try {
      const { result, text } = await invokeCommand(entry.command, input);
      outputCard.show(text, performance.now() - began);
      renderResult(entry.id, result);
      queryState.textContent = `${entry.label} · ${formatDuration(result.durationMs)}`;
      queryState.className = 'result-target';
      setStatus('idle', `MediaMTX ${entry.label}`, result.summary);
      persist();
    } catch (error) {
      reportError(error, queryState, { apiAddress: apiInput, name: nameInput, timeoutSec: apiTimeoutInput });
    } finally {
      queryButton.disabled = false;
    }
  }

  async function checkVersion({ silent = false } = {}) {
    try {
      const { result, text } = await invokeCommand('mediamtx_version', {});
      outputCard.show(text);
      cliState.textContent = `MediaMTX ${result.version}`;
      cliState.className = 'result-target';
      if (!silent) {
        setStatus('idle', `MediaMTX ${result.version}`);
        toast(`MediaMTX ${result.version}`, 'ok');
      }
    } catch (error) {
      cliState.textContent = 'CLI 無法執行';
      cliState.className = 'result-target';
      if (silent) setStatus('error', 'MediaMTX CLI 無法執行');
      else reportError(error, null, {});
    }
  }

  async function showHelp() {
    setStatus('busy', '讀取 CLI 說明…');
    try {
      const { text } = await invokeCommand('mediamtx_help', {});
      outputCard.show(text);
      setStatus('idle', '已載入 CLI 說明');
    } catch (error) {
      reportError(error, null, {});
    }
  }

  versionButton.addEventListener('click', () => void checkVersion());
  helpButton.addEventListener('click', () => void showHelp());
  validateForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void validate();
  });
  queryForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void query();
  });
  querySelect.addEventListener('change', () => {
    syncNameField();
    persist();
  });
  for (const node of [configInput, configTimeoutInput, apiInput, apiTimeoutInput, nameInput]) {
    node.addEventListener('change', persist);
  }

  return {
    element: root,
    async mount() {
      syncNameField();
      setStatus('idle', '就緒', 'mediamtx');
      await checkVersion({ silent: true });
    },
  };
}
