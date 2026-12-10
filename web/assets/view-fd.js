/**
 * fd 面板：唯讀的檔案/目錄搜尋。
 *
 * 與其他面板同一個原則：所有動作都通過 invokeCommand() 打到同一份命令處理器，
 * 表單只是 fd_search input 的可視化編輯。panel 不讀本機檔案，只顯示命令結果。
 */
import { invokeCommand, ApiError } from './api.js';
import { h, clear, field, formatDuration, toast } from './dom.js';
import { createOutputCard } from './output-card.js';

const STORE_KEY = 'mcps.fd.form/v1';
const MODES = [
  { id: 'regex', label: 'Regex（預設）' },
  { id: 'glob', label: 'Glob' },
  { id: 'fixed', label: '固定字串' },
];
const TYPES = [
  { id: 'any', label: '全部' },
  { id: 'file', label: '檔案' },
  { id: 'directory', label: '資料夾' },
  { id: 'symlink', label: '符號連結' },
  { id: 'executable', label: '可執行檔' },
  { id: 'empty', label: '空檔案/資料夾' },
];
const CASES = [
  { id: 'smart', label: '智慧（預設）' },
  { id: 'sensitive', label: '區分大小寫' },
  { id: 'insensitive', label: '忽略大小寫' },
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

function switchRow(label, input, hint) {
  return h(
    'div',
    { class: 'field' },
    h('label', {}, label),
    h('label', { class: 'switch' }, input, h('span', {}, hint)),
  );
}

export function createFdView({ setStatus }) {
  const saved = readSaved();

  const pathInput = h('input', {
    class: 'input',
    id: 'fd-path',
    placeholder: '例如 C:\\logs 或 .',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  pathInput.value = saved.path ?? '.';

  const patternInput = h('input', {
    class: 'input',
    id: 'fd-pattern',
    placeholder: '例如 \\.log$ 或 *.json（可留空）',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  patternInput.value = saved.pattern ?? '';

  const modeSelect = select(MODES, saved.mode ?? 'regex', 'fd-mode');
  const typeSelect = select(TYPES, saved.type ?? 'any', 'fd-type');
  const caseSelect = select(CASES, saved.case ?? 'smart', 'fd-case');

  const extensionInput = h('input', {
    class: 'input',
    id: 'fd-extension',
    placeholder: '例如 log（可留空）',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  extensionInput.value = saved.extension ?? '';

  const maxDepthInput = h('input', {
    class: 'input',
    id: 'fd-max-depth',
    type: 'number',
    min: '1',
    max: '32',
    placeholder: '不限',
  });
  maxDepthInput.value = saved.maxDepth ?? '';

  const maxResultsInput = h('input', {
    class: 'input',
    id: 'fd-max-results',
    type: 'number',
    min: '1',
    max: '200',
    value: String(saved.maxResults ?? 50),
  });
  const timeoutInput = h('input', {
    class: 'input',
    id: 'fd-timeout',
    type: 'number',
    min: '1',
    max: '20',
    value: String(saved.timeoutSec ?? 10),
  });

  const hiddenInput = h('input', { type: 'checkbox', checked: saved.hidden === true });
  const noIgnoreInput = h('input', { type: 'checkbox', checked: saved.noIgnore === true });
  const absoluteInput = h('input', { type: 'checkbox', checked: saved.absolutePaths === true });

  const searchButton = h('button', { class: 'btn btn-primary', type: 'submit' }, '開始搜尋');
  const resetButton = h('button', { class: 'btn btn-ghost', type: 'button' }, '重設');
  const formEl = h('form', { class: 'card-body', novalidate: '' });

  formEl.append(
    h(
      'div',
      { class: 'grid-form' },
      field('搜尋根目錄', pathInput, '絕對路徑，或相對於 server 啟動目錄。只做唯讀列舉。'),
      field('檔名 pattern', patternInput, '留空代表全部；pattern 不需自己加 shell 引號。'),
      field('比對模式', modeSelect, 'regex 以檔名比對；glob 例如 *.log；固定字串不解析符號。'),
      field('項目類型', typeSelect, '只用中繼資料，不讀檔案內容。'),
      field('副檔名', extensionInput, '例如 log、json；前導點可省略。'),
      field('大小寫', caseSelect, '智慧模式：pattern 含大寫才區分。'),
      field('最大深度', maxDepthInput, '1 – 32；留空表示不限。'),
      field('結果上限', maxResultsInput, '1 – 200，達到上限會標記 truncated。'),
      field('逾時 (秒)', timeoutInput, '1 – 20；掃描太大目錄時調低結果上限更快。'),
      switchRow('包含隱藏檔', hiddenInput, '以 . 開頭的檔案與資料夾'),
      switchRow('忽略 ignore 規則', noIgnoreInput, '不看 .gitignore / .fdignore'),
      switchRow('輸出絕對路徑', absoluteInput, '否則相對搜尋根目錄'),
    ),
    h(
      'div',
      { class: 'form-actions' },
      searchButton,
      resetButton,
      h('span', { class: 'form-actions-spacer' }),
      h('span', { class: 'field-hint' }, '唯讀：不讀內容、不執行 --exec、不跟隨符號連結目錄。'),
    ),
  );

  // ---- 結果
  const countTag = h('span', { class: 'live-tag' }, '0 筆');
  const truncatedTag = h('span', { class: 'live-tag', hidden: '' }, '已截斷');
  const copyButton = h('button', { class: 'btn btn-sm btn-ghost', type: 'button', disabled: '' }, '複製全部');
  const resultMeta = h('span', { class: 'field-hint' });
  const resultBody = h('div', { class: 'card-body result-body' });
  const resultCard = h(
    'section',
    { class: 'card', hidden: '' },
    h(
      'header',
      { class: 'card-head' },
      h('h2', {}, '搜尋結果'),
      countTag,
      truncatedTag,
      h('span', { class: 'card-head-spacer' }),
      resultMeta,
      copyButton,
    ),
    resultBody,
  );

  const outputCard = createOutputCard({
    hint: '下面這段就是 Agent 端 render() 收到的純文本 —— 面板與 Agent 共用同一個處理器。',
  });

  const root = h(
    'div',
    { class: 'view' },
    h('section', { class: 'card' }, h('header', { class: 'card-head' }, h('h2', {}, '搜尋設定')), formEl),
    resultCard,
    outputCard.element,
  );

  let entries = [];

  function clearErrors() {
    for (const node of [pathInput, patternInput, extensionInput, maxDepthInput, maxResultsInput, timeoutInput]) {
      node.removeAttribute('aria-invalid');
    }
  }

  function reportError(error) {
    const message = error instanceof ApiError ? error.message : String(error?.message ?? error);
    const code = error instanceof ApiError ? error.code : 'unknown';
    toast(`${code}: ${message}`, 'error');
    if (error instanceof ApiError && error.field) {
      const map = {
        path: pathInput,
        pattern: patternInput,
        extension: extensionInput,
        maxDepth: maxDepthInput,
        maxResults: maxResultsInput,
        timeoutSec: timeoutInput,
      };
      map[error.field]?.setAttribute('aria-invalid', 'true');
    }
  }

  function renderResult(result) {
    entries = Array.isArray(result.entries) ? result.entries : [];
    resultCard.hidden = false;
    countTag.textContent = `${entries.length} 筆`;
    truncatedTag.hidden = !result.truncated;
    copyButton.disabled = entries.length === 0;
    resultMeta.textContent = `${result.root} · ${formatDuration(result.durationMs)}`;

    clear(resultBody);
    if (entries.length === 0) {
      resultBody.append(
        h(
          'div',
          { class: 'empty' },
          h('span', { class: 'empty-title' }, '沒有符合的項目'),
          result.truncated
            ? '結果已達上限，試著加上副檔名、深度或更精確的 pattern。'
            : '確認根目錄與 pattern；隱藏檔與 ignore 規則預設會被略過。',
        ),
      );
      return;
    }

    const rows = entries.map((entry, index) =>
      h(
        'tr',
        {},
        h('td', { class: 'mono dim' }, String(index + 1)),
        h('td', { class: 'mono', style: { wordBreak: 'break-all' } }, entry),
      ),
    );
    resultBody.append(
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          { class: 'result' },
          h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, '路徑'))),
          h('tbody', {}, rows),
        ),
      ),
    );
  }

  function buildInput() {
    const input = {
      path: pathInput.value.trim() || '.',
      maxResults: Number(maxResultsInput.value) || 50,
      timeoutSec: Number(timeoutInput.value) || 10,
      hidden: hiddenInput.checked,
      noIgnore: noIgnoreInput.checked,
      absolutePaths: absoluteInput.checked,
    };
    const pattern = patternInput.value;
    if (pattern !== '') input.pattern = pattern;
    if (modeSelect.value !== 'regex') input.mode = modeSelect.value;
    if (typeSelect.value !== 'any') input.type = typeSelect.value;
    const extension = extensionInput.value.trim();
    if (extension !== '') input.extension = extension;
    const maxDepth = Number(maxDepthInput.value);
    if (Number.isFinite(maxDepth) && maxDepth > 0) input.maxDepth = maxDepth;
    if (caseSelect.value === 'sensitive') input.caseSensitive = true;
    else if (caseSelect.value === 'insensitive') input.caseSensitive = false;
    return input;
  }

  function persist() {
    try {
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({
          path: pathInput.value,
          pattern: patternInput.value,
          mode: modeSelect.value,
          type: typeSelect.value,
          case: caseSelect.value,
          extension: extensionInput.value,
          maxDepth: maxDepthInput.value,
          maxResults: Number(maxResultsInput.value) || 50,
          timeoutSec: Number(timeoutInput.value) || 10,
          hidden: hiddenInput.checked,
          noIgnore: noIgnoreInput.checked,
          absolutePaths: absoluteInput.checked,
        }),
      );
    } catch {
      /* 私密模式等情況直接忽略 */
    }
  }

  async function onSubmit(event) {
    event.preventDefault();
    clearErrors();
    searchButton.disabled = true;
    searchButton.textContent = '搜尋中…';
    setStatus('busy', 'fd 搜尋中…');
    const startedAt = performance.now();
    try {
      const { result, text } = await invokeCommand('fd_search', buildInput());
      outputCard.show(text, performance.now() - startedAt, 'ok');
      renderResult(result);
      setStatus(
        result.truncated ? 'busy' : 'idle',
        `fd：${result.count} 筆${result.truncated ? '（已截斷）' : ''}`,
        result.root,
      );
      if (result.truncated) toast('結果達到上限，已截斷', 'info');
      persist();
    } catch (error) {
      setStatus('error', 'fd 搜尋失敗');
      reportError(error);
    } finally {
      searchButton.disabled = false;
      searchButton.textContent = '開始搜尋';
    }
  }

  resetButton.addEventListener('click', () => {
    try {
      localStorage.removeItem(STORE_KEY);
    } catch {
      /* ignore */
    }
    pathInput.value = '.';
    patternInput.value = '';
    modeSelect.value = 'regex';
    typeSelect.value = 'any';
    caseSelect.value = 'smart';
    extensionInput.value = '';
    maxDepthInput.value = '';
    maxResultsInput.value = '50';
    timeoutInput.value = '10';
    hiddenInput.checked = false;
    noIgnoreInput.checked = false;
    absoluteInput.checked = false;
    entries = [];
    resultCard.hidden = true;
    setStatus('idle', '表單已重設');
    clearErrors();
  });

  copyButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(entries.join('\n'));
      toast(`已複製 ${entries.length} 筆路徑`, 'ok');
    } catch {
      toast('瀏覽器拒絕存取剪貼簿', 'error');
    }
  });

  formEl.addEventListener('submit', onSubmit);
  formEl.addEventListener('input', persist);

  return {
    element: root,
    mount() {
      setStatus('idle', '就緒', 'fd');
    },
  };
}
