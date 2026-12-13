/**
 * mediamtx 面板：設定檔驗證 + Control API 唯讀查詢 + WebRTC 播放頁預覽 + 停止／恢復。
 *
 * 查詢只送 GET；停止串流是面板限定：先 GET 快照、再 DELETE 執行期路徑，
 * 恢復時把快照 POST 回 add。API 需要 MediaMTX 正在跑且 api: true。
 * 預覽是用 iframe 嵌入 MediaMTX 內建播放頁（預設 :8889），面板不轉碼、不錄製。
 * 來源 URL 可能夾帶攝影機帳密，後端已把 userinfo 遮蔽成 ***:***，面板不再另做處理。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, clear, field, formatDuration, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const STORE_KEY = 'mcps.mediamtx.form/v1';
const DEFAULT_ADDRESS = '127.0.0.1:9997';
const DEFAULT_WEBRTC_ADDRESS = '127.0.0.1:8889';
const DEFAULT_CONFIG_PATH = 'C:/Users/final/Documents/vic/mcps/vendor/mediamtx/mediamtx.yml';
const DEFAULT_RTSP_ADDRESS = ':8554';
const DEFAULT_UCSD_SOURCE = 'rtsp://132.239.12.145/axis-media/media.amp';
const DEFAULT_VAISON_SOURCE = 'rtsp://176.139.87.16/axis-media/media.amp';
const LOG_LEVELS = [
  { id: 'debug', label: 'debug' },
  { id: 'info', label: 'info' },
  { id: 'warn', label: 'warn' },
  { id: 'error', label: 'error' },
];
const TRANSPORTS = [
  { id: 'tcp', label: 'TCP' },
  { id: 'udp', label: 'UDP' },
  { id: 'multicast', label: 'Multicast' },
];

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

function sourceLabel(value) {
  if (typeof value === 'string' && value !== '') return value;
  if (value && typeof value === 'object') {
    const type = typeof value.type === 'string' && value.type !== '' ? value.type : null;
    const id = typeof value.id === 'string' && value.id !== '' ? value.id : null;
    if (type && id) return `${type} (${id})`;
    if (type) return type;
  }
  return '—';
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
  configInput.value = saved.configPath || DEFAULT_CONFIG_PATH;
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

  // ---- 設定產生器（面板限定寫入）
  let generatorBusy = false;
  let previewYaml = null;
  let downloadReady = false;
  let targetExists = false;

  const genFileName = h('input', {
    class: 'input',
    id: 'mtx-gen-file',
    placeholder: 'site.yml',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  genFileName.value = 'site.yml';
  const genLogLevel = select(LOG_LEVELS, 'info', 'mtx-gen-log');
  const genApi = h('input', { type: 'checkbox' });
  genApi.checked = true;
  const genApiAddress = h('input', {
    class: 'input',
    id: 'mtx-gen-api',
    placeholder: DEFAULT_ADDRESS,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  genApiAddress.value = DEFAULT_ADDRESS;
  const genRtspAddress = h('input', {
    class: 'input',
    id: 'mtx-gen-rtsp',
    placeholder: DEFAULT_RTSP_ADDRESS,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  genRtspAddress.value = DEFAULT_RTSP_ADDRESS;

  function switchLabel(input, text) {
    return h('label', { class: 'switch' }, input, h('span', {}, text));
  }

  const transportBoxes = TRANSPORTS.map((entry) => {
    const input = h('input', { type: 'checkbox' });
    input.checked = entry.id === 'tcp';
    return { id: entry.id, input, label: switchLabel(input, entry.label) };
  });
  const genTransportWrap = h('div', { class: 'mtx-checks' }, ...transportBoxes.map((entry) => entry.label));

  const genPaths = h('div', { class: 'mtx-path-list' });
  const pathRows = [];
  let pathSeq = 0;

  const genAddPathButton = h('button', { class: 'btn btn-sm btn-ghost', type: 'button' }, '新增路徑');
  const genPathsHead = h(
    'div',
    { class: 'mtx-subhead' },
    h('h3', {}, '串流路徑'),
    h('span', { class: 'field-hint' }, '至少一條；名稱不可重複；前兩列預填公開測試串流（UCSD、Vaison，可能隨時失效）'),
    h('span', { class: 'card-head-spacer' }),
    genAddPathButton,
  );

  const genPreviewButton = h('button', { class: 'btn btn-ghost', type: 'submit' }, '預覽並驗證');
  const genWriteButton = h('button', { class: 'btn btn-primary', type: 'button' }, '寫入設定檔');
  const genDownloadButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '下載 YAML');
  genDownloadButton.disabled = true;
  const genOverwrite = h('input', { type: 'checkbox' });
  const genState = h('span', { class: 'result-target empty' }, '尚未預覽');
  const genWritten = h('div', { class: 'mtx-written', hidden: '' });
  const genPreviewCaption = h('strong', {}, 'YAML 預覽');
  const genPreview = h('pre', { class: 'message-block', hidden: '' });
  const genPreviewWrap = h(
    'div',
    { class: 'mtx-preview', hidden: '' },
    h(
      'div',
      { class: 'mtx-preview-head' },
      genPreviewCaption,
      h('span', { class: 'field-hint' }, '預覽會包含來源帳密，請勿截圖或分享。'),
    ),
    genPreview,
  );

  function syncButtons() {
    genPreviewButton.disabled = generatorBusy;
    genWriteButton.disabled = generatorBusy || (targetExists && !genOverwrite.checked);
    genDownloadButton.disabled = generatorBusy || !downloadReady;
  }

  function markDirty() {
    if (previewYaml === null) return;
    downloadReady = false;
    genPreviewCaption.textContent = 'YAML 預覽（內容已變更，請重新預覽）';
    syncButtons();
  }

  function syncRemoveButtons() {
    for (const row of pathRows) row.remove.disabled = pathRows.length <= 1;
  }

  function renumberPaths() {
    pathRows.forEach((row, index) => {
      row.indexNode.textContent = String(index + 1);
    });
  }

  function addPathRow(seed = {}) {
    const suffix = String(++pathSeq);
    const nameInput = h('input', {
      class: 'input',
      id: `mtx-gen-path-${suffix}-name`,
      placeholder: 'cam1',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    nameInput.value = seed.name ?? '';
    const sourceInput = h('input', {
      class: 'input',
      id: `mtx-gen-path-${suffix}-source`,
      placeholder: 'rtsp://user:pass@192.168.1.10:554/stream1',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    sourceInput.value = seed.source ?? '';
    const record = h('input', { type: 'checkbox' });
    const onDemand = h('input', { type: 'checkbox' });
    const remove = h('button', { class: 'btn btn-sm btn-ghost', type: 'button' }, '移除');
    const indexNode = h('span', { class: 'mtx-path-index' }, String(pathRows.length + 1));
    const row = h(
      'div',
      { class: 'mtx-path-row' },
      indexNode,
      field('名稱', nameInput),
      field('來源 URL', sourceInput),
      h('div', { class: 'mtx-path-flags' }, switchLabel(record, '錄影'), switchLabel(onDemand, '隨選連線')),
      remove,
    );
    const handle = { row, indexNode, nameInput, sourceInput, record, onDemand, remove };
    remove.addEventListener('click', () => {
      if (pathRows.length <= 1) return;
      const index = pathRows.indexOf(handle);
      if (index >= 0) pathRows.splice(index, 1);
      row.remove();
      renumberPaths();
      syncRemoveButtons();
      markDirty();
    });
    pathRows.push(handle);
    genPaths.append(row);
    renumberPaths();
    syncRemoveButtons();
    markDirty();
  }

  genAddPathButton.addEventListener('click', () => {
    addPathRow();
    const last = pathRows[pathRows.length - 1];
    last?.nameInput.focus();
  });

  function selectedTransports() {
    return transportBoxes.filter((entry) => entry.input.checked).map((entry) => entry.id);
  }

  function buildGeneratorInput(dryRun) {
    const fileName = genFileName.value.trim();
    if (!/\.(ya?ml)$/i.test(fileName)) {
      toast('檔名需以 .yml 或 .yaml 結尾', 'error');
      genFileName.focus();
      return null;
    }
    const rtspTransports = selectedTransports();
    if (rtspTransports.length === 0) {
      toast('至少選一種 RTSP 傳輸方式', 'error');
      transportBoxes[0]?.input.focus();
      return null;
    }
    const paths = [];
    for (const [index, row] of pathRows.entries()) {
      const name = row.nameInput.value.trim();
      const source = row.sourceInput.value.trim();
      if (name === '' || source === '') {
        toast(`第 ${index + 1} 條路徑的名稱與來源都要填`, 'error');
        (name === '' ? row.nameInput : row.sourceInput).focus();
        return null;
      }
      paths.push({ name, source, record: row.record.checked, sourceOnDemand: row.onDemand.checked });
    }
    return {
      fileName,
      logLevel: genLogLevel.value,
      api: genApi.checked,
      apiAddress: genApiAddress.value.trim(),
      rtspAddress: genRtspAddress.value.trim(),
      rtspTransports,
      paths,
      overwrite: genOverwrite.checked,
      dryRun,
    };
  }

  const generatorCore = h(
    'div',
    {},
    h(
      'p',
      { class: 'field-hint' },
      '只把下列欄位產生為 YAML，不接受任意 YAML 文字。寫入位置是伺服器端的受管目錄（預設 data/mediamtx，可用 MEDIAMTX_CONFIG_DIR 覆寫）；寫入前一定先跑 --validate-conf，既有檔會保留 .bak。表單內容不會存進瀏覽器。',
    ),
    h(
      'div',
      { class: 'grid-form' },
      field('檔名', genFileName, '只能寫在受管目錄內，例如 site.yml'),
      field('日誌等級', genLogLevel, '寫入 logLevel'),
      field('Control API', h('div', { class: 'mtx-checks' }, switchLabel(genApi, '啟用（api: true）')), '關閉後面板查詢會失效'),
      field('API 位址', genApiAddress, 'host:port，不帶 http://'),
      field('RTSP 位址', genRtspAddress, '預設 :8554；也可寫 127.0.0.1:8554'),
      field('RTSP 傳輸', genTransportWrap, '預設只開 TCP；UDP／Multicast 依現場網路加開'),
    ),
    genPathsHead,
    genPaths,
  );
  generatorCore.addEventListener('input', markDirty);
  generatorCore.addEventListener('change', markDirty);

  const generatorForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    generatorCore,
    genWritten,
    h(
      'div',
      { class: 'form-actions mtx-actions' },
      genPreviewButton,
      genWriteButton,
      genDownloadButton,
      switchLabel(genOverwrite, '允許覆寫（保留 .bak）'),
      h('span', { class: 'form-actions-spacer' }),
      genState,
    ),
    genPreviewWrap,
  );

  addPathRow({ name: 'ucsd-plaza', source: DEFAULT_UCSD_SOURCE });
  addPathRow({ name: 'vaison-romaine', source: DEFAULT_VAISON_SOURCE });

  async function runGenerator(dryRun) {
    const input = buildGeneratorInput(dryRun);
    if (input === null) return;
    if (!dryRun && genOverwrite.checked && !window.confirm('目標若已存在將被取代，舊檔會保留為 .bak。要繼續嗎？')) {
      return;
    }
    generatorBusy = true;
    genState.textContent = dryRun ? '驗證中…' : '寫入中…';
    genState.className = 'result-target empty';
    syncButtons();
    setStatus('busy', dryRun ? '驗證產生的 MediaMTX 設定…' : '寫入 MediaMTX 設定…');
    const began = performance.now();
    try {
      const { result, text } = await invokeCommand('mediamtx_write_config', input);
      outputCard.show(text, performance.now() - began);
      targetExists = result.targetExists === true;
      previewYaml = typeof result.yaml === 'string' ? result.yaml : '';
      downloadReady = true;
      genPreview.textContent = previewYaml;
      genPreview.hidden = false;
      genPreviewWrap.hidden = false;
      genPreviewCaption.textContent = 'YAML 預覽';
      if (dryRun) {
        clear(genWritten);
        genWritten.hidden = false;
        genWritten.append(
          h(
            'p',
            { class: 'field-hint' },
            `寫入位置：${result.path}${targetExists ? '（已存在，需勾選覆寫）' : '（尚未建立）'}`,
          ),
        );
        genState.textContent = targetExists ? '驗證通過；目標已存在，需勾選覆寫' : '驗證通過；尚未寫入';
        genState.className = 'result-target';
        setStatus('idle', targetExists ? '設定驗證通過，目標已存在' : '設定驗證通過，尚未寫入');
        toast(targetExists ? '設定有效；目標已存在，寫入前請勾選覆寫' : '設定有效，尚未寫入', 'ok');
      } else {
        targetExists = true;
        configInput.value = result.path;
        persist();
        clear(genWritten);
        genWritten.hidden = false;
        genWritten.append(
          h(
            'div',
            { class: 'banner banner-info' },
            result.overwritten ? `已覆寫 ${result.fileName}，舊檔保留為 .bak` : `已寫入 ${result.fileName}（${result.bytes} bytes）`,
          ),
          h(
            'p',
            { class: 'field-hint' },
            `檔案：${result.path}${result.backupPath ? ` · 備份：${result.backupPath}` : ''}`,
          ),
          h('p', { class: 'field-hint' }, '啟動 MediaMTX 時指定這個檔案；已啟動的實例需重啟才會改用新檔。'),
          h('pre', { class: 'message-block' }, `mediamtx "${result.path}"`),
        );
        genState.textContent = result.overwritten ? '已覆寫' : '已寫入';
        genState.className = 'result-target';
        setStatus('idle', result.summary);
        toast(result.overwritten ? '已覆寫設定檔（舊檔保留 .bak）' : '設定檔已寫入', 'ok');
      }
    } catch (error) {
      downloadReady = false;
      reportError(error, genState, {
        fileName: genFileName,
        apiAddress: genApiAddress,
        rtspAddress: genRtspAddress,
      });
    } finally {
      generatorBusy = false;
      syncButtons();
    }
  }

  genOverwrite.addEventListener('change', syncButtons);
  genWriteButton.addEventListener('click', () => {
    void runGenerator(false);
  });
  genDownloadButton.addEventListener('click', () => {
    if (!previewYaml) return;
    const blob = new Blob([previewYaml], { type: 'text/yaml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = h('a', { href: url, download: genFileName.value.trim() || 'mediamtx.yml' });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已下載 YAML', 'ok');
  });
  generatorForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void runGenerator(true);
  });
  syncButtons();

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

  // ---- 串流預覽（iframe 嵌入 MediaMTX WebRTC 播放頁）
  const previewAddressInput = h('input', {
    class: 'input',
    id: 'mtx-preview-address',
    placeholder: DEFAULT_WEBRTC_ADDRESS,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  previewAddressInput.value = saved.webRtcAddress ?? DEFAULT_WEBRTC_ADDRESS;
  const previewPathSelect = h('select', { class: 'input', id: 'mtx-preview-path' });
  const initialPreviewPath = saved.previewPath ?? 'ucsd-plaza';
  previewPathSelect.append(h('option', { value: initialPreviewPath }, initialPreviewPath));
  previewPathSelect.value = initialPreviewPath;
  const previewButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '載入預覽');
  const previewRefreshButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '重新整理清單');
  const previewStopButton = h('button', { class: 'btn btn-danger', type: 'button' }, '停止串流');
  const previewResumeButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '恢復串流');
  const previewState = h('span', { class: 'result-target empty' }, '尚未載入');
  const previewLink = h(
    'a',
    { class: 'btn btn-ghost', href: '#', target: '_blank', rel: 'noopener noreferrer', hidden: '' },
    '另開新頁',
  );
  const previewEmpty = h(
    'div',
    { class: 'mtx-preview-empty' },
    h('strong', {}, '尚未載入播放器'),
    h(
      'span',
      {},
      '填入 MediaMTX 的 WebRTC 位址、選好路徑後按「載入預覽」。畫面直接由 MediaMTX 的播放頁提供；面板不轉碼、不錄製。',
    ),
  );
  const previewFrame = h('iframe', {
    class: 'mtx-frame',
    title: 'MediaMTX 串流預覽',
    allow: 'autoplay; fullscreen',
    hidden: '',
  });
  const previewForm = h(
    'form',
    { class: 'card-body', novalidate: '' },
    h(
      'div',
      { class: 'grid-form' },
      field('WebRTC 位址', previewAddressInput, 'host:port，不帶 http:// 或路徑；預設 127.0.0.1:8889'),
      field('路徑名稱', previewPathSelect, '選項取自 Control API（上方 API 位址）的 path 清單；設定檔重啟後才會出現'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      previewButton,
      previewRefreshButton,
      previewStopButton,
      previewResumeButton,
      previewLink,
      h('span', { class: 'form-actions-spacer' }),
      previewState,
    ),
    h('div', { class: 'mtx-preview-stage' }, previewEmpty, previewFrame),
    h(
      'p',
      { class: 'field-hint mtx-preview-note' },
      'WebRTC 不支援含 B-frame 的 H.264，這類來源預覽會是黑畫面（MediaMTX 日誌會寫明）；' +
        '預填的 ucsd-plaza 與 vaison-romaine 為 baseline profile，可正常預覽。HLS 不受此限制。',
    ),
    h(
      'p',
      { class: 'field-hint mtx-preview-note' },
      '「停止串流」會刪掉 MediaMTX 的執行期路徑（斷開對來源的連線，錄影也停止）；' +
        '「恢復串流」用停止時的快照接回，只在本次 MediaMTX 執行期間有效，重啟後會回到設定檔內容。',
    ),
  );

  // ---- 錄影回放（直接掃本機錄影目錄，不靠 Control API 的錄影清單）
  const recPathSelect = h('select', { class: 'input', id: 'mtx-rec-path' });
  recPathSelect.append(h('option', { value: '' }, '全部路徑'));
  if (saved.recPath) recPathSelect.append(h('option', { value: saved.recPath }, saved.recPath));
  recPathSelect.value = saved.recPath ?? '';
  const recScanButton = h('button', { class: 'btn btn-primary', type: 'button' }, '掃描錄影');
  const recState = h('span', { class: 'result-target empty' }, '尚未掃描');
  const recMeta = h('span', { class: 'field-hint' }, '');
  const recTbody = h('tbody', {});
  const recTable = h(
    'table',
    { class: 'result', hidden: '' },
    h('thead', {}, h('tr', {}, ['路徑', '開始時間', '長度', '大小', '操作'].map((head) => h('th', {}, head)))),
    recTbody,
  );
  const recEmpty = h(
    'div',
    { class: 'mtx-preview-empty' },
    h('strong', {}, '尚未掃描錄影'),
    h('span', {}, '按「掃描錄影」列出 recordings 目錄裡的 .mp4 片段；選一片後直接在此播放或下載。'),
  );
  const recVideo = h('video', {
    class: 'mtx-rec-video',
    controls: '',
    preload: 'metadata',
    playsinline: '',
    hidden: '',
  });
  const recTitle = h('div', { class: 'mtx-rec-title', hidden: '' }, '');
  const recDownload = h('a', { class: 'btn btn-ghost', href: '#', download: '', hidden: '' }, '下載此片段');
  const recPlayState = h('span', { class: 'field-hint' }, '');
  const recCardBody = h(
    'div',
    { class: 'card-body' },
    h('div', { class: 'grid-form' }, field('路徑名稱', recPathSelect, '只列該路徑的目錄；選「全部路徑」會掃整個錄影根目錄')),
    h('div', { class: 'form-actions' }, recScanButton, h('span', { class: 'form-actions-spacer' }), recState),
    h('div', { class: 'table-wrap mtx-rec-list' }, recEmpty, recTable),
    recMeta,
    h('div', { class: 'mtx-rec-stage' }, recTitle, recVideo, h('div', { class: 'form-actions' }, recDownload, recPlayState)),
    h(
      'p',
      { class: 'field-hint mtx-preview-note' },
      '清單直接掃硬碟上的錄影檔，所以路徑被停止或改名後，舊片段一樣看得到；' +
        '播放走面板自己的 /media/recordings 端點（支援 Range，可拖放進度條），只在錄影目錄內讀檔。',
    ),
  );

  let recBusy = false;
  let recItems = [];

  function recStartTime(item) {
    if (typeof item.start !== 'string' || item.start === '') return item.fileName;
    const date = new Date(item.start);
    if (Number.isNaN(date.getTime())) return item.start;
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function renderRecPaths() {
    const chosen = recPathSelect.value;
    const names = [...new Set(recItems.map((item) => item.pathName))].sort();
    clear(recPathSelect);
    recPathSelect.append(h('option', { value: '' }, '全部路徑'));
    for (const name of names) recPathSelect.append(h('option', { value: name }, name));
    if (chosen && !names.includes(chosen)) recPathSelect.append(h('option', { value: chosen }, chosen));
    recPathSelect.value = chosen;
  }

  function playSegment(item) {
    recVideo.src = item.urlPath;
    recVideo.hidden = false;
    recTitle.hidden = false;
    recTitle.textContent = `${item.pathName} · ${recStartTime(item)}`;
    recDownload.href = item.urlPath;
    recDownload.setAttribute('download', item.fileName);
    recDownload.hidden = false;
    recPlayState.textContent = '載入中…';
    void recVideo.play().catch(() => {
      recPlayState.textContent = '已選取，按播放鍵開始';
    });
    recVideo.addEventListener(
      'loadedmetadata',
      () => {
        const total = Number.isFinite(recVideo.duration) ? formatDuration(recVideo.duration * 1000) : '未知';
        recPlayState.textContent = `長度 ${total} · ${bytes(item.bytes)}`;
      },
      { once: true },
    );
    recVideo.addEventListener(
      'error',
      () => {
        recPlayState.textContent = '播放器無法讀這個片段（可能還在錄或不是瀏覽器可解的編碼）';
      },
      { once: true },
    );
  }

  function renderRecTable() {
    clear(recTbody);
    if (recItems.length === 0) {
      recTable.hidden = true;
      recEmpty.hidden = false;
      return;
    }
    recTable.hidden = false;
    recEmpty.hidden = true;
    for (const item of recItems) {
      const playButton = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '播放');
      playButton.addEventListener('click', () => playSegment(item));
      const download = h(
        'a',
        { class: 'btn btn-ghost btn-sm', href: item.urlPath, download: item.fileName },
        '下載',
      );
      recTbody.append(
        h(
          'tr',
          {},
          h('td', { class: 'mono' }, item.pathName),
          h('td', { class: 'mono' }, recStartTime(item)),
          h('td', { class: 'mono' }, item.durationSec === null ? '進行中/未知' : seconds(item.durationSec)),
          h('td', { class: 'mono' }, bytes(item.bytes)),
          h('td', {}, playButton, download),
        ),
      );
    }
  }

  async function scanRecordings() {
    if (recBusy) return;
    recBusy = true;
    recScanButton.disabled = true;
    recState.className = 'result-target empty';
    recState.textContent = '掃描中…';
    try {
      const chosen = recPathSelect.value;
      const { result } = await invokeCommand('mediamtx_list_recording_files', chosen ? { pathName: chosen } : {});
      recItems = Array.isArray(result.items) ? result.items : [];
      renderRecPaths();
      renderRecTable();
      recState.className = 'result-target';
      recState.textContent = result.exists ? `${recItems.length} 片` : '目錄不存在';
      recMeta.textContent = result.exists
        ? `錄影根目錄 ${result.root} · 共 ${bytes(result.bytesTotal)}`
        : `找不到錄影目錄：${result.root}（可用環境變數 MEDIAMTX_RECORDINGS_DIR 指定）`;
      setStatus('idle', result.summary);
      persist();
    } catch (error) {
      reportError(error, recState, {});
    } finally {
      recBusy = false;
      recScanButton.disabled = false;
    }
  }

  recScanButton.addEventListener('click', () => void scanRecordings());
  recPathSelect.addEventListener('change', () => {
    persist();
    void scanRecordings();
  });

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
    h(
      'section',
      { class: 'card' },
      h(
        'header',
        { class: 'card-head' },
        h('h2', {}, '產生設定檔'),
        h('span', { class: 'live-tag' }, '面板限定'),
      ),
      generatorForm,
    ),
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, 'Control API（唯讀）')), queryForm),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '串流預覽'), h('span', { class: 'live-tag' }, 'iframe')),
      previewForm,
    ),
    h(
      'section',
      { class: 'card' },
      h('header', { class: 'card-head' }, h('h2', {}, '錄影回放'), h('span', { class: 'live-tag' }, '本機檔案')),
      recCardBody,
    ),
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
          webRtcAddress: previewAddressInput.value.trim(),
          previewPath: previewPathSelect.value.trim(),
          recPath: recPathSelect.value.trim(),
        }),
      );
    } catch {
      /* 私密模式拒寫不影響操作 */
    }
  }

  function syncNameField() {
    nameField.hidden = querySelect.value !== 'path';
  }

  const ADDRESS_PATTERN = /^[A-Za-z0-9.-]+:\d{1,5}$/;

  function fillPreviewPaths(entries, selected) {
    clear(previewPathSelect);
    const seen = new Set();
    for (const entry of entries) {
      if (typeof entry.name !== 'string' || entry.name === '' || seen.has(entry.name)) continue;
      seen.add(entry.name);
      previewPathSelect.append(
        h('option', { value: entry.name }, entry.ready === false ? `${entry.name}（未連線）` : entry.name),
      );
    }
    const chosen = typeof selected === 'string' && selected !== '' ? selected : previewPathSelect.value;
    if (chosen && !seen.has(chosen)) previewPathSelect.append(h('option', { value: chosen }, chosen));
    if (chosen) previewPathSelect.value = chosen;
  }

  let previewPathsBusy = false;
  async function refreshPreviewPaths({ silent = false } = {}) {
    if (previewPathsBusy) return;
    previewPathsBusy = true;
    previewRefreshButton.disabled = true;
    try {
      const { result } = await invokeCommand('mediamtx_list_paths', {
        apiAddress: apiInput.value.trim(),
        timeoutSec: Number(apiTimeoutInput.value),
      });
      const items = Array.isArray(result.items) ? result.items : [];
      fillPreviewPaths(
        items.map((item) => ({ name: item.name, ready: item.ready === true })),
        previewPathSelect.value,
      );
      if (!silent) {
        previewState.textContent = `路徑清單已更新（${items.length} 條）`;
        previewState.className = 'result-target';
        toast(`已更新路徑清單（${items.length} 條）`, 'ok');
      }
    } catch (error) {
      if (!silent) reportError(error, previewState, { apiAddress: apiInput, timeoutSec: apiTimeoutInput });
    } finally {
      previewPathsBusy = false;
      previewRefreshButton.disabled = false;
    }
  }

  function loadPreview() {
    const address = previewAddressInput.value.trim();
    const name = previewPathSelect.value.trim();
    previewAddressInput.removeAttribute('aria-invalid');
    previewPathSelect.removeAttribute('aria-invalid');
    if (!ADDRESS_PATTERN.test(address) || name === '') {
      if (!ADDRESS_PATTERN.test(address)) previewAddressInput.setAttribute('aria-invalid', 'true');
      if (name === '') previewPathSelect.setAttribute('aria-invalid', 'true');
      previewState.textContent = '位址或路徑格式錯誤';
      previewState.className = 'result-target';
      toast('WebRTC 位址需為 host:port，且要選擇路徑', 'error');
      return;
    }
    const url = `http://${address}/${encodeURIComponent(name)}/`;
    if (previewFrame.getAttribute('src') === url) previewFrame.src = 'about:blank';
    previewFrame.src = url;
    previewFrame.hidden = false;
    previewEmpty.hidden = true;
    previewLink.href = url;
    previewLink.hidden = false;
    previewState.textContent = '已載入；空白畫面表示 webrtc 未開或串流未 ready';
    previewState.className = 'result-target';
    setStatus('idle', `預覽 ${url}`);
    persist();
  }

  function previewingPath(name) {
    const src = previewFrame.getAttribute('src') ?? '';
    return src !== '' && src !== 'about:blank' && src.includes(`/${encodeURIComponent(name)}/`);
  }

  function unloadPreview() {
    previewFrame.src = 'about:blank';
    previewFrame.hidden = true;
    previewEmpty.hidden = false;
    previewLink.hidden = true;
  }

  let streamActionBusy = false;
  const STREAM_FIELDS = { apiAddress: apiInput, timeoutSec: apiTimeoutInput, name: previewPathSelect };

  async function stopStream() {
    const name = previewPathSelect.value.trim();
    previewPathSelect.removeAttribute('aria-invalid');
    if (name === '') {
      previewPathSelect.setAttribute('aria-invalid', 'true');
      toast('請先選擇要停止的路徑', 'error');
      return;
    }
    if (streamActionBusy) return;
    if (
      !window.confirm(
        `確定停止「${name}」？\n\nMediaMTX 會斷開對來源的連線，錄影也會停止。` +
          '停止期間可用「恢復串流」接回，重啟 MediaMTX 後以設定檔為準。',
      )
    ) {
      return;
    }
    streamActionBusy = true;
    previewStopButton.disabled = true;
    previewResumeButton.disabled = true;
    previewState.textContent = '停止中…';
    previewState.className = 'result-target empty';
    setStatus('busy', `停止 ${name}…`);
    try {
      const { result } = await invokeCommand('mediamtx_stop_path', {
        name,
        apiAddress: apiInput.value.trim(),
        timeoutSec: Number(apiTimeoutInput.value),
      });
      if (previewingPath(name)) unloadPreview();
      previewState.textContent = result.summary;
      previewState.className = 'result-target';
      outputCard.show(`${result.summary}\n\nresumeAvailable: ${result.resumeAvailable}\nrecord: ${result.record}`);
      setStatus('idle', `已停止 ${name}`, result.summary);
      toast(`已停止 ${name}`, 'ok');
    } catch (error) {
      reportError(error, previewState, STREAM_FIELDS);
    } finally {
      streamActionBusy = false;
      previewStopButton.disabled = false;
      previewResumeButton.disabled = false;
      void refreshPreviewPaths({ silent: true });
    }
  }

  async function resumeStream() {
    const name = previewPathSelect.value.trim();
    previewPathSelect.removeAttribute('aria-invalid');
    if (name === '') {
      previewPathSelect.setAttribute('aria-invalid', 'true');
      toast('請先選擇要恢復的路徑', 'error');
      return;
    }
    if (streamActionBusy) return;
    streamActionBusy = true;
    previewStopButton.disabled = true;
    previewResumeButton.disabled = true;
    previewState.textContent = '恢復中…';
    previewState.className = 'result-target empty';
    setStatus('busy', `恢復 ${name}…`);
    try {
      const { result } = await invokeCommand('mediamtx_resume_path', {
        name,
        apiAddress: apiInput.value.trim(),
        timeoutSec: Number(apiTimeoutInput.value),
      });
      previewState.textContent = result.summary;
      previewState.className = 'result-target';
      outputCard.show(`${result.summary}\n\nresumed: ${result.resumed}\nrecord: ${result.record}`);
      setStatus('idle', result.resumed ? `已恢復 ${name}` : `${name} 已在設定中`, result.summary);
      toast(result.resumed ? `已恢復 ${name}` : `${name} 已在設定中`, 'ok');
      if (result.resumed) loadPreview();
    } catch (error) {
      reportError(error, previewState, STREAM_FIELDS);
    } finally {
      streamActionBusy = false;
      previewStopButton.disabled = false;
      previewResumeButton.disabled = false;
      void refreshPreviewPaths({ silent: true });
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
            sourceLabel(item.source),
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
  previewForm.addEventListener('submit', (event) => {
    event.preventDefault();
    loadPreview();
  });
  previewRefreshButton.addEventListener('click', () => void refreshPreviewPaths());
  previewStopButton.addEventListener('click', () => void stopStream());
  previewResumeButton.addEventListener('click', () => void resumeStream());
  querySelect.addEventListener('change', () => {
    syncNameField();
    persist();
  });
  for (const node of [configInput, configTimeoutInput, apiInput, apiTimeoutInput, nameInput, previewAddressInput, previewPathSelect]) {
    node.addEventListener('change', persist);
  }

  return {
    element: root,
    async mount() {
      syncNameField();
      setStatus('idle', '就緒', 'mediamtx');
      await checkVersion({ silent: true });
      void refreshPreviewPaths({ silent: true });
      if (recItems.length === 0) void scanRecordings();
    },
  };
}
